/**
 * Router v7 switch-cost/v1 (docs/spec/router-v7.md §v7.5): the no-raise cost comparison (§v7.8.2 step 6), the
 * remaining-calls-v1 horizon, and the check that gates a move to a CHEAPER action while the cache is warm or unknown.
 * Reuses v6's pricing arithmetic only (ev-switching `perCallUsd` / price vectors, pool-cost `realizedPair`, token-ratio k);
 * none of its ΔP / EV gate. Pure; every input is returned on the record. Unknown anything → `unknown` (the caller holds).
 */

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { canonicalAction, type EffortCollapseParams } from "./effort-collapse.ts";
import { compareNoRaise as noRaise } from "./no-raise.ts";
import { perCallUsd } from "./ev-shared.ts";
import type { PriceTier, PriceVector } from "./ev-switching.ts";
import { realizedPair, type RealizedTokenTableV2 } from "./pool-cost.ts";
import { modelKeyOf, parseTokenRatioParams, tokenRatioK, TOKEN_RATIO_REVISION, type TokenRatioParams } from "./token-ratio.ts";
import type { ActionPool } from "./types.ts";
import { RouterV7ContractError, V7_SWITCH_COST_REVISION, type V7Tier } from "./v7-types.ts";

const fail = (where: string, why: string): never => { throw new RouterV7ContractError(where, why); };
const specOf = (a: ExactAction): string => `${a.providerId}/${a.modelId}@${a.effort}`;

// ---------------------------------------------------------------- remaining-calls-v1

export const REMAINING_CALLS_SCHEMA = "phi-router.remaining-calls.v1" as const;
export const REMAINING_CALLS_REVISION = "remaining-calls/v1" as const;

export interface RemainingCallsBucket {
  readonly callsSoFarMin: number;
  /** null = open-ended. */
  readonly callsSoFarMax: number | null;
  readonly turns: number;
  readonly mean: number;
  readonly p25: number;
  readonly median: number;
  readonly p75: number;
  readonly p90: number;
}
export interface RemainingCallsTable {
  readonly revision: typeof REMAINING_CALLS_REVISION;
  readonly digest: string;
  readonly minTurns: number;
  readonly cohort: { readonly turns: number; readonly calls: number; readonly until: string };
  readonly overall: { readonly n: number; readonly mean: number; readonly median: number; readonly p75: number; readonly p90: number };
  readonly buckets: readonly RemainingCallsBucket[];
}

/** Digest of the table: canonical JSON with the `digest` key removed (the tier-of-action convention). */
export function remainingCallsDigest(raw: unknown): string {
  const { digest: _d, ...rest } = raw as Record<string, unknown>;
  return digestOf(rest);
}

const TABLE_KEYS = ["schema", "revision", "generatedAt", "command", "definition", "cohort", "privacy", "heldOut", "minTurns", "overall", "buckets", "digest"] as const;

/** Fail-closed parser of eval/catalogue/remaining-calls-v1.json; its digest must equal the params pin. */
export function parseRemainingCallsTable(raw: unknown, pin: string): RemainingCallsTable {
  const w = "remaining-calls";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(w, "not an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(TABLE_KEYS as readonly string[]).includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  for (const k of TABLE_KEYS) if (!Object.hasOwn(o, k)) fail(w, `missing key ${JSON.stringify(k)}`);
  const d = remainingCallsDigest(raw);
  if (d !== pin) fail(`${w}.digest`, `file ${d} != params pin ${pin}`);
  if (o.digest !== d) fail(`${w}.digest`, `stated ${String(o.digest)} != content ${d}`);
  if (o.schema !== REMAINING_CALLS_SCHEMA) fail(`${w}.schema`, `must be ${REMAINING_CALLS_SCHEMA}`);
  if (o.revision !== REMAINING_CALLS_REVISION) fail(`${w}.revision`, `must be ${REMAINING_CALLS_REVISION}`);
  const nat = (v: unknown, at: string): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : fail(at, "not a non-negative integer"));
  const pos = (v: unknown, at: string): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fail(at, "not a non-negative number"));
  const minTurns = nat(o.minTurns, `${w}.minTurns`);
  const c = o.cohort as Record<string, unknown>;
  const ov = o.overall as Record<string, unknown>;
  if (!Array.isArray(o.buckets) || o.buckets.length === 0) fail(`${w}.buckets`, "must be a non-empty array");
  const buckets = (o.buckets as Record<string, unknown>[]).map((b, i): RemainingCallsBucket => {
    const at = `${w}.buckets[${i}]`;
    const max = b.callsSoFarMax === null ? null : nat(b.callsSoFarMax, `${at}.callsSoFarMax`);
    return Object.freeze({ callsSoFarMin: nat(b.callsSoFarMin, `${at}.callsSoFarMin`), callsSoFarMax: max, turns: nat(b.turns, `${at}.turns`), mean: pos(b.mean, `${at}.mean`),
      p25: nat(b.p25, `${at}.p25`), median: nat(b.median, `${at}.median`), p75: nat(b.p75, `${at}.p75`), p90: nat(b.p90, `${at}.p90`) });
  });
  if (buckets[0]!.callsSoFarMin !== 0) fail(`${w}.buckets`, "buckets must start at callsSoFar 0");
  buckets.forEach((b, i) => {
    if (b.callsSoFarMax !== null && b.callsSoFarMax < b.callsSoFarMin) fail(`${w}.buckets[${i}]`, "max < min");
    const next = buckets[i + 1];
    if (next !== undefined && (b.callsSoFarMax === null || next.callsSoFarMin !== b.callsSoFarMax + 1)) fail(`${w}.buckets[${i + 1}]`, "buckets must be contiguous");
    if (next === undefined && b.callsSoFarMax !== null) fail(`${w}.buckets[${i}]`, "the last bucket must be open-ended");
  });
  return Object.freeze({
    revision: REMAINING_CALLS_REVISION, digest: d, minTurns,
    cohort: Object.freeze({ turns: nat(c?.turns, `${w}.cohort.turns`), calls: nat(c?.calls, `${w}.cohort.calls`), until: String(c?.until ?? "") }),
    overall: Object.freeze({ n: nat(ov?.n, `${w}.overall.n`), mean: pos(ov?.mean, `${w}.overall.mean`), median: nat(ov?.median, `${w}.overall.median`), p75: nat(ov?.p75, `${w}.overall.p75`), p90: nat(ov?.p90, `${w}.overall.p90`) }),
    buckets: Object.freeze(buckets),
  });
}

export interface Horizon { readonly value: number; readonly n: number | null; readonly source: string }

/** E[remaining calls] = the median of the bucket holding callsSoFar (thin buckets back off downwards); no table → fallbackMedian. */
export function remainingCallsHorizon(t: RemainingCallsTable | null, callsSoFar: number, fallbackMedian: number): Horizon {
  if (t === null) return { value: fallbackMedian, n: null, source: "params.v7.switchCost.remainingCalls.fallbackMedian (no table)" };
  const k = Math.max(0, Math.floor(callsSoFar));
  let i = t.buckets.findIndex((b) => k >= b.callsSoFarMin && (b.callsSoFarMax === null || k <= b.callsSoFarMax));
  while (i > 0 && t.buckets[i]!.turns < t.minTurns) i -= 1;
  const b = t.buckets[i]!;
  return { value: b.median, n: b.turns, source: `${t.revision} callsSoFar ${b.callsSoFarMin}${b.callsSoFarMax === b.callsSoFarMin ? "" : `-${b.callsSoFarMax ?? "inf"}`} median n=${b.turns}` };
}

/** The pinned token-ratio-v1 file (`params.groups`, `params.ratios`) as TokenRatioParams. */
export function tokenRatioFromTable(raw: unknown): TokenRatioParams {
  const p = (raw as { params?: { groups?: unknown; ratios?: unknown } } | null)?.params;
  return parseTokenRatioParams({ revision: TOKEN_RATIO_REVISION, groups: p?.groups, ratios: p?.ratios, evidenceRef: "eval/catalogue/token-ratio-v1/token-ratio-v1.json" }, "token-ratio-v1");
}

// ---------------------------------------------------------------- no-raise comparison

export type CostVerdict = "cheaper" | "not_cheaper" | "unknown";
export interface CostComparison {
  readonly from: string;
  readonly to: string;
  readonly verdict: CostVerdict;
  /** k(from → to): the context `from` counted as 1 token, billed by `to`. */
  readonly k: number | null;
  readonly effortRank: { readonly from: number; readonly to: number };
  readonly why: string;
}


/**
 * `to` is CHEAPER than `from` (§v7.5, §v7.8.2 step 6). Delegates to the single implementation, no-raise.ts
 * (cheaper := strictlyCheaper): tier order decides across tierOfAction tiers; within one tier (or an unknown tier)
 * every card price × k ≤ on both price tiers with one strict, effort rank only on the same model line. Unknown price
 * or k → unknown. The same served action → not_cheaper.
 */
export function compareNoRaise(from: ExactAction, to: ExactAction, prices: (a: ExactAction) => PriceVector | null, tokenRatio: TokenRatioParams | null, collapse: EffortCollapseParams | null,
  tierOf: (a: ExactAction) => V7Tier | "unknown"): CostComparison {
  const cf = canonicalAction(collapse, from), ct = canonicalAction(collapse, to);
  const effortRank = { from: EFFORT_LEVELS.indexOf(cf.effort), to: EFFORT_LEVELS.indexOf(ct.effort) };
  const pf = prices(from), pt = prices(to);
  const lookup = { get: (line: string) => (line === modelKeyOf(to) ? pt ?? undefined : line === modelKeyOf(from) ? pf ?? undefined : undefined) };
  const r = noRaise(to, from, { prices: lookup, tokenRatio, collapse, parentEffort: null, tierOf: (a) => tierOf({ providerId: a.providerId, modelId: a.modelId, effort: a.effort ?? cf.effort }) });
  const verdict: CostVerdict = r.strictlyCheaper === true ? "cheaper" : r.notCostlier === null ? "unknown" : "not_cheaper";
  return { from: specOf(from), to: specOf(to), effortRank, verdict, k: r.k, why: r.why };
}

// ---------------------------------------------------------------- switch-cost check

export interface SwitchCostInput {
  readonly from: ExactAction;
  readonly to: ExactAction;
  /** Prompt tokens of the last served call on `from` (input + cacheRead + cacheWrite), counted by contextUnitModel. */
  readonly contextTokens: number | null;
  readonly contextUnitModel: string | null;
  /** Calls already made in the current turn (0 at a turn start). */
  readonly callsSoFar: number;
  readonly prices: { readonly from: PriceVector | null; readonly to: PriceVector | null; readonly source: string };
  readonly tokenRatio: TokenRatioParams | null;
  readonly pool: ActionPool;
  /** realized-effort-tokens-swe-v4 (null = unavailable: the pool's τ² values). */
  readonly realized: RealizedTokenTableV2 | null;
  readonly remainingCalls: RemainingCallsTable | null;
  readonly fallbackMedian: number;
  /** Request-wide long tier above this many prompt tokens (gateway card v2: 272K). */
  readonly longTierAboveTokens: number;
}

export type SwitchCostVerdict = "pass" | "exceeds" | "unknown";
export interface SwitchCostRecord {
  readonly revision: typeof V7_SWITCH_COST_REVISION;
  readonly from: string;
  readonly to: string;
  readonly verdict: SwitchCostVerdict;
  readonly reason: "switch_cost_passes" | "switch_cost_exceeds_saving" | "switch_cost_unknown";
  readonly contextTokensFrom: number | null;
  readonly contextUnitModel: string | null;
  readonly k: number | null;
  readonly contextTokensTo: number | null;
  readonly tierFrom: "short" | "long" | null;
  readonly tierTo: "short" | "long" | null;
  readonly prices: { readonly from: PriceTier | null; readonly to: PriceTier | null; readonly source: string };
  readonly outputTokens: { readonly from: number | null; readonly to: number | null; readonly source: string };
  readonly horizon: Horizon;
  readonly perCallFromUsd: number | null;
  readonly perCallToUsd: number | null;
  readonly switchCostUsd: number | null;
  readonly expectedSavingUsd: number | null;
  readonly why: string;
}

/**
 * switchCost = ctx_B × cacheWrite(B) − ctx_A × cacheRead(A) for the next call (ctx_B = ctx_A × k); expectedSaving =
 * E[remaining calls] × (perCall(A) − perCall(B)), perCall = ctx × cacheRead + realized output × output. Passes only when
 * expectedSaving > switchCost.
 */
export function switchCostCheck(i: SwitchCostInput): SwitchCostRecord {
  const horizon = remainingCallsHorizon(i.remainingCalls, i.callsSoFar, i.fallbackMedian);
  const kr = i.tokenRatio === null ? { k: null, why: "no token-ratio table" } : tokenRatioK(i.tokenRatio, i.contextUnitModel, modelKeyOf(i.to));
  const kFrom = i.tokenRatio === null ? { k: null, why: "no token-ratio table" } : tokenRatioK(i.tokenRatio, i.contextUnitModel, modelKeyOf(i.from));
  const ctxA = i.contextTokens === null || kFrom.k === null ? null : i.contextTokens * kFrom.k;
  const ctxB = i.contextTokens === null || kr.k === null ? null : Math.round(i.contextTokens * kr.k);
  const tierOf = (c: number | null) => (c === null ? null : c > i.longTierAboveTokens ? "long" as const : "short" as const);
  const tierFrom = tierOf(ctxA), tierTo = tierOf(ctxB);
  const pA = tierFrom === null || i.prices.from === null ? null : i.prices.from[tierFrom];
  const pB = tierTo === null || i.prices.to === null ? null : i.prices.to[tierTo];
  const out = realizedPair(i.pool, i.from, i.to, { realizedPerAction: i.realized, requireMonotoneEffortTokens: true });
  const unknowns: string[] = [];
  if (i.contextTokens === null) unknowns.push("context size unknown");
  if (kr.k === null) unknowns.push(`k → ${modelKeyOf(i.to)}: ${kr.why}`);
  if (kFrom.k === null) unknowns.push(`k → ${modelKeyOf(i.from)}: ${kFrom.why}`);
  if (i.prices.from === null || i.prices.to === null) unknowns.push(`price unknown (${i.prices.source})`);
  if (out.current === null || out.proposal === null) unknowns.push(`output volume unknown (${out.source})`);
  const perA = ctxA === null || pA === null || out.current === null ? null : perCallUsd(pA, ctxA, out.current, null);
  const perB = ctxB === null || pB === null || out.proposal === null ? null : perCallUsd(pB, ctxB, out.proposal, null);
  const switchCost = ctxA === null || ctxB === null || pA === null || pB === null ? null : (ctxB * pB.cacheWrite - ctxA * pA.cacheRead) / 1_000_000;
  const saving = perA === null || perB === null ? null : horizon.value * (perA - perB);
  const verdict: SwitchCostVerdict = unknowns.length > 0 || switchCost === null || saving === null ? "unknown" : saving > switchCost ? "pass" : "exceeds";
  const reason = verdict === "pass" ? "switch_cost_passes" as const : verdict === "exceeds" ? "switch_cost_exceeds_saving" as const : "switch_cost_unknown" as const;
  const why = verdict === "unknown" ? `fails closed (hold): ${unknowns.join("; ")}`
    : `saving ${horizon.value} × (${perA!.toFixed(6)} − ${perB!.toFixed(6)}) = ${saving!.toFixed(6)} ${verdict === "pass" ? ">" : "≤"} switch cost ${switchCost!.toFixed(6)} USD`;
  return Object.freeze({
    revision: V7_SWITCH_COST_REVISION, from: specOf(i.from), to: specOf(i.to), verdict, reason,
    contextTokensFrom: i.contextTokens, contextUnitModel: i.contextUnitModel, k: kr.k, contextTokensTo: ctxB, tierFrom, tierTo,
    prices: { from: pA, to: pB, source: i.prices.source }, outputTokens: { from: out.current, to: out.proposal, source: out.source },
    horizon, perCallFromUsd: perA, perCallToUsd: perB, switchCostUsd: switchCost, expectedSavingUsd: saving, why,
  });
}
