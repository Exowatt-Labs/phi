/**
 * Router v6 cold-point shadow (log only, never decides; always on in v6 runtimes, $0, no Jev). At a cold point — a
 * follow-up user turn after the current model's prompt-cache TTL, a new task, a subagent spawn — this computes what a
 * start on the start table's tie-band-cheapest action would have cost against staying, and returns one
 * `router_v6_coldpoint_shadow/v1` record (shape: coldpoint-shadow-types.ts). Pure: tables are loaded by the caller.
 *
 * - TTL: provider family of the current model read from the gateway backend (observed on its last call when known, else
 *   the price card's `servedBy`); openai 25 min, anthropic 5 min, unknown family → 5 min.
 * - Candidate: pool actions (effort-collapsed to the canonical rung) whose declared quality (pool-ranking-v1, FrontierCode
 *   equivalent) is within ±3 points of the start-table action's, cheapest on the gateway card.
 * - Projection: the next E calls on the gateway card, cost(E) = fixed + E × perCall per side (fixed = the first call's
 *   cache-write premium over a read unless that side's prefix is warm; perCall = context read + realized output tokens,
 *   pool-cost realizedPair). Both terms are logged so a report can re-price at the turn's actual calls. E at record time =
 *   the mean observed calls per closed user turn in this session (the type's when ≥ 3 turns of it, else all types when ≥ 3),
 *   else the EV calibration's SWE dev mean (labelled fallback). Context in each side's tokenizer units (token-ratio);
 *   unknown unit or pair → unknown. Context growth across the E calls is not modelled.
 * - ΔP: the calibration cell's Newcombe CI between current and candidate, labelled; never used.
 */

import { EFFORT_LEVELS, type EffortLevel, type ExactAction } from "../contracts/core.ts";
import { canonicalAction, type EffortCollapseParams } from "./effort-collapse.ts";
import { cacheTtlFor, familyOfBackend, newcombeDiff, specOf } from "./ev-shared.ts";
import type { EvCalibration, EvParams, PriceTier } from "./ev-switching.ts";
import { realizedPair, type PoolCostOptions } from "./pool-cost.ts";
import { modelKeyOf, tokenRatioK, type TokenRatioParams } from "./token-ratio.ts";
import type { ActionPool } from "./types.ts";
import { COLDPOINT_SHADOW_SCHEMA, COLDPOINT_TIE_BAND_POINTS, type ColdpointKind } from "./coldpoint-shadow-types.ts";

/** Prompt-cache TTL per provider family (CACHE-TTL-V1 real-session evidence, branch slice-c-cachettl @1ef3a7b8). */
export const COLDPOINT_FAMILY_TTL_MS: Readonly<Record<string, number>> = Object.freeze({ openai: 1_500_000, anthropic: 300_000 });
export const COLDPOINT_UNKNOWN_FAMILY_TTL_MS = 300_000;

/** `long` = the card's long tier; equal to `short` when the card declares flat pricing or the window cannot reach the tier; null = unknown. */
export interface CardModel { readonly short: PriceTier; readonly long: PriceTier | null; readonly servedBy: readonly string[]; readonly contextWindow: number | null }
export interface ColdpointCard { readonly models: Readonly<Record<string, CardModel>>; readonly longTierAboveTokens: number; readonly source: string }

/** Gateway price card v2 JSON → per `<provider>/<model>` short/long prices, servedBy and context window. */
export function parseGatewayCard(raw: unknown, source: string): ColdpointCard {
  const o = raw as { tierRule?: { thresholdTokens?: unknown }; providers?: Record<string, { models?: unknown[] }> };
  const models: Record<string, CardModel> = {};
  const tier = (c: Record<string, unknown>): PriceTier | null => {
    const v = [c.input, c.output, c.cacheRead, c.cacheWrite];
    return v.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0) ? { input: v[0] as number, output: v[1] as number, cacheRead: v[2] as number, cacheWrite: v[3] as number } : null;
  };
  for (const [provider, p] of Object.entries(o.providers ?? {})) {
    for (const m of p.models ?? []) {
      const r = m as { id?: unknown; servedBy?: unknown; contextWindow?: unknown; longTier?: { basis?: unknown }; cost?: Record<string, unknown> & { tiers?: Record<string, unknown>[] } };
      if (typeof r.id !== "string" || r.cost === undefined) continue;
      const short = tier(r.cost);
      if (short === null) continue;
      const basis = r.longTier?.basis;
      const long = r.cost.tiers?.[0] !== undefined ? tier(r.cost.tiers[0]) : basis === "provider-flat" || basis === "unreachable" ? short : null;
      models[`${provider}/${r.id}`] = Object.freeze({
        short, long, servedBy: Array.isArray(r.servedBy) ? r.servedBy.filter((x): x is string => typeof x === "string") : [],
        contextWindow: typeof r.contextWindow === "number" && r.contextWindow > 0 ? r.contextWindow : null,
      });
    }
  }
  const t = o.tierRule?.thresholdTokens;
  return Object.freeze({ models: Object.freeze(models), longTierAboveTokens: typeof t === "number" && t > 0 ? t : 272_000, source });
}

/** pool-ranking-v1 JSON → declared quality score per `exowatt/<model>@<effort>` (gateway aliases). */
export function parseRanking(raw: unknown, provider = "exowatt"): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const e of (raw as { entries?: unknown[] }).entries ?? []) {
    const r = e as { id?: unknown; quality?: { score?: unknown } };
    if (typeof r.id === "string" && typeof r.quality?.score === "number" && Number.isFinite(r.quality.score)) out.set(`${provider}/${r.id}`, r.quality.score);
  }
  return out;
}

/** The one family that appears as a whole `/`- or `.`-delimited token of a gateway backend id (shared with the EV cache TTL). */
export { familyOfBackend };

export interface ColdpointTtl { readonly ttlMs: number; readonly source: string; readonly family: string | null }

/** Prompt-cache TTL of `modelKey` (`<provider>/<model>`): observed backend first, else the card's servedBy; unknown → 5 min. */
export function cacheTtlForModel(modelKey: string | null, card: ColdpointCard | null, observedBackend: string | null = null): ColdpointTtl {
  const families = Object.keys(COLDPOINT_FAMILY_TTL_MS);
  const unknownTtl = (why: string): ColdpointTtl => ({ ttlMs: COLDPOINT_UNKNOWN_FAMILY_TTL_MS, family: null, source: `unknown family → ${COLDPOINT_UNKNOWN_FAMILY_TTL_MS} ms (${why})` });
  if (modelKey === null) return unknownTtl("current model unknown");
  const observed = observedBackend !== null && observedBackend !== "";
  const backends = observed ? [observedBackend!] : card?.models[modelKey]?.servedBy ?? [];
  if (backends.length === 0) return unknownTtl(card === null ? "gateway card unavailable" : `no servedBy for ${modelKey} on the gateway card`);
  const fams = [...new Set(backends.map((b) => familyOfBackend(b, families)))];
  if (fams.length !== 1 || fams[0] === null) return unknownTtl(`backend ${backends.join(",")} names no single family`);
  const family = fams[0]!;
  return { ttlMs: COLDPOINT_FAMILY_TTL_MS[family]!, family, source: `family ${family} from ${observed ? "observed gateway backend" : "gateway card servedBy"} ${backends.join(",")}` };
}

/**
 * TTL of `action`'s cache, one source with the EV warm return: an arm declaring params.v6.ev.warmReturn.cacheTtl reads it through
 * ev-switching cacheTtlFor (params families and backend map; source "params.v6.ev.warmReturn.cacheTtl …"); otherwise
 * cacheTtlForModel (COLDPOINT_FAMILY_TTL_MS over the runtime card's servedBy).
 */
export function coldpointCacheTtl(action: ExactAction | null, card: ColdpointCard | null, ev: EvParams | null, observedBackend: string | null = null): ColdpointTtl {
  if (action !== null && ev?.warmReturn?.cacheTtl !== undefined) {
    const t = cacheTtlFor(action, ev, observedBackend);
    return { ttlMs: t.ttlMs, source: t.source, family: t.family };
  }
  return cacheTtlForModel(action === null ? null : modelKeyOf(action), card, observedBackend);
}

/** Phi `--model` argument `provider/model:effort` (or `@effort`) → exact action; anything else (no effort, bad effort) → null. */
export function parsePhiModelArg(arg: string): ExactAction | null {
  const m = /^([^/\s]+)\/([^:@/\s]+)[:@]([a-z]+)$/.exec(arg);
  return m === null || !(EFFORT_LEVELS as readonly string[]).includes(m[3]!) ? null : { providerId: m[1]!, modelId: m[2]!, effort: m[3] as EffortLevel };
}

/** Tables the shadow reads (each may be null = unavailable; the affected fields are then unknown). */
export interface ColdpointTables {
  readonly card: ColdpointCard | null;
  readonly ranking: ReadonlyMap<string, number> | null;
  readonly pool: ActionPool | null;
  readonly collapse: EffortCollapseParams | null;
  readonly realized: PoolCostOptions;
  readonly calibration: EvCalibration | null;
  readonly calibrationSource: string;
  readonly tokenRatio: TokenRatioParams | null;
  readonly tokenRatioSource: string;
  /** z of the ΔP CI (EV params z when declared, else 1.645). */
  readonly z: number;
  /** Long-context safety margin (params.v6.longContext.safetyMarginTokens); null = none declared. */
  readonly marginTokens: number | null;
}

const CHEAPEST_BY = "gateway card short tier (output, input, cacheRead, cacheWrite), then realized output tokens per call, then pool order";

/** Tie-band-cheapest action of the start-table action (see header). */
export function tieBandCandidate(start: ExactAction | null, t: ColdpointTables): { readonly action: ExactAction | null; readonly band: readonly ExactAction[]; readonly startQuality: number | null; readonly why: string } {
  const none = (why: string, startQuality: number | null = null) => ({ action: null, band: [], startQuality, why });
  if (start === null) return none("start-table action unknown");
  if (t.ranking === null) return none("declared ranking unavailable");
  if (t.pool === null) return none("no params.pool");
  if (t.card === null) return none("gateway card unavailable");
  const s = canonicalAction(t.collapse, start);
  const q0 = t.ranking.get(specOf(s)) ?? null;
  if (q0 === null) return none(`${specOf(s)} has no declared quality`);
  const seen = new Map<string, { a: ExactAction; i: number; price: PriceTier; out: number | null }>();
  t.pool.forEach((e, i) => {
    const a = canonicalAction(t.collapse, e.action);
    const k = specOf(a), q = t.ranking!.get(k), price = t.card!.models[modelKeyOf(a)]?.short;
    if (seen.has(k) || q === undefined || price === undefined || Math.abs(q - q0) > COLDPOINT_TIE_BAND_POINTS + 1e-9) return;
    seen.set(k, { a, i, price, out: realizedPair(t.pool!, a, a, t.realized).current });
  });
  const band = [...seen.values()].sort((x, y) => x.price.output - y.price.output || x.price.input - y.price.input || x.price.cacheRead - y.price.cacheRead
    || x.price.cacheWrite - y.price.cacheWrite || (x.out ?? Infinity) - (y.out ?? Infinity) || x.i - y.i);
  if (band.length === 0) return none(`no priced pool action within ±${COLDPOINT_TIE_BAND_POINTS} of ${specOf(s)} (${q0})`, q0);
  return { action: band[0]!.a, band: band.map((x) => x.a), startQuality: q0, why: `cheapest of ${band.length} within ±${COLDPOINT_TIE_BAND_POINTS} points of ${specOf(s)} (${q0})` };
}

/** Calls observed in one closed user turn of this session (parent process), with the task type in force. */
export interface ObservedTurnCalls { readonly taskType: string | null; readonly calls: number }
export const COLDPOINT_MIN_OBSERVED_TURNS = 3;

/**
 * E = mean calls per user turn: observed in this session (the type's turns when ≥ 3, else all turns when ≥ 3); else the EV
 * calibration's remaining calls at steps-so-far bucket 0 (SWE dev, labelled fallback); else unknown.
 */
export function callsPerTurn(observed: readonly ObservedTurnCalls[], cal: EvCalibration | null, calSource: string, taskType: string | null): { readonly value: number | null; readonly source: string } {
  const mean = (xs: readonly ObservedTurnCalls[]) => xs.reduce((a, x) => a + x.calls, 0) / xs.length;
  const ofType = taskType === null ? [] : observed.filter((x) => x.taskType === taskType);
  if (ofType.length >= COLDPOINT_MIN_OBSERVED_TURNS) return { value: mean(ofType), source: `observed: mean calls over ${ofType.length} closed turns of type ${taskType} in this session` };
  if (observed.length >= COLDPOINT_MIN_OBSERVED_TURNS) return { value: mean(observed), source: `observed: mean calls over ${observed.length} closed turns (all types) in this session` };
  if (cal === null) return { value: null, source: `unknown (< ${COLDPOINT_MIN_OBSERVED_TURNS} observed turns; ${calSource})` };
  const b0 = cal.stepsBuckets[0] ?? 0;
  for (const t of taskType === null ? ["*"] : [taskType, "*"]) {
    const cell = cal.remainingCalls.cells.find((c) => c.taskType === t && c.state === "*" && c.bucket === b0);
    if (cell !== undefined && cell.n >= cal.minCellN && Number.isFinite(cell.mean)) return { value: cell.mean, source: `fallback (< ${COLDPOINT_MIN_OBSERVED_TURNS} observed turns): ${calSource} remainingCalls ${t}/*/steps≥${b0} mean n=${cell.n} (SWE dev)` };
  }
  return { value: cal.remainingCalls.fallback.median, source: `fallback (< ${COLDPOINT_MIN_OBSERVED_TURNS} observed turns): ${calSource} remainingCalls fallback MEDIAN n=${cal.remainingCalls.fallback.n} (no qualifying mean cell)` };
}

export interface ColdpointContext {
  readonly tokens: number | null;
  /** `<provider>/<model>` whose tokenizer counted `tokens`; null = unknown (or a model-neutral estimate when `estimate`). */
  readonly unitModel: string | null;
  readonly estimate: boolean;
  readonly why: string;
}

function contextIn(ctx: ColdpointContext, a: ExactAction | null, t: ColdpointTables): { readonly tokens: number | null; readonly why: string } {
  if (a === null || ctx.tokens === null) return { tokens: null, why: a === null ? "action unknown" : "context size unknown" };
  if (ctx.estimate) return { tokens: ctx.tokens, why: "model-neutral estimate (not converted)" };
  const to = modelKeyOf(a);
  if (ctx.unitModel === null) return { tokens: null, why: "context token unit unknown" };
  if (t.tokenRatio === null) return ctx.unitModel === to ? { tokens: ctx.tokens, why: "same model" } : { tokens: null, why: `no token-ratio table (${t.tokenRatioSource})` };
  const k = tokenRatioK(t.tokenRatio, ctx.unitModel, to);
  return { tokens: k.k === null ? null : ctx.tokens * k.k, why: k.why };
}

/** Projected cost of E calls from a side's logged terms (0 calls cost nothing); null when a term is unknown. */
export function costAtCalls(side: { readonly fixedUsd: number | null; readonly perCallUsd: number | null }, calls: number | null): number | null {
  if (side.fixedUsd === null || side.perCallUsd === null || calls === null) return null;
  return calls <= 0 ? 0 : side.fixedUsd + calls * side.perCallUsd;
}

function sideCost(a: ExactAction | null, ctxTokens: number | null, warm: boolean, out: number | null, calls: number | null, t: ColdpointTables) {
  const tier = ctxTokens === null || t.card === null ? null : ctxTokens > t.card.longTierAboveTokens ? "long" as const : "short" as const;
  const price = a === null || tier === null ? null : t.card!.models[modelKeyOf(a)]?.[tier] ?? null;
  const fixedUsd = price === null || ctxTokens === null ? null : (ctxTokens * ((warm ? price.cacheRead : price.cacheWrite) - price.cacheRead)) / 1_000_000;
  const perCallUsd = price === null || ctxTokens === null || out === null ? null : (ctxTokens * price.cacheRead + out * price.output) / 1_000_000;
  return { usd: costAtCalls({ fixedUsd, perCallUsd }, calls), warm, tier, outputTokensPerCall: out, fixedUsd, perCallUsd };
}

/**
 * Gateway-card cost of one served call from its usage buckets (request-wide long tier: input + cacheRead + cacheWrite above
 * the card threshold); null when the model, a bucket or the tier price is unknown.
 */
export function cardCallUsd(card: ColdpointCard | null, modelKey: string | null, usage: unknown, tier: "request_wide" | "short" = "request_wide"): number | null {
  if (card === null || modelKey === null) return null;
  const u = usage as { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown } | null | undefined;
  const b = [u?.input, u?.output, u?.cacheRead, u?.cacheWrite];
  if (!b.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0)) return null;
  const [input, output, cacheRead, cacheWrite] = b as number[];
  const m = card.models[modelKey];
  const price = m === undefined ? null : tier === "request_wide" && input! + cacheRead! + cacheWrite! > card.longTierAboveTokens ? m.long : m.short;
  return price === null ? null : (input! * price.input + output! * price.output + cacheRead! * price.cacheRead + cacheWrite! * price.cacheWrite) / 1_000_000;
}

const MIN_POWERED_N = 30;

/** ΔP label between current (from) and candidate (to): the calibration cell's Newcombe CI; never used to decide. */
export function deltaPLabel(cal: EvCalibration | null, z: number, taskType: string | null, from: ExactAction | null, to: ExactAction | null) {
  const unknownOut = (cell: string) => ({ label: "unknown" as const, point: null, lo: null, hi: null, z: null, cell, counts: null, usedInDecision: false as const });
  if (from === null || to === null) return unknownOut("action unknown");
  const f = specOf(from), tt = specOf(to);
  if (f === tt) return unknownOut("candidate is the current action");
  if (cal === null) return unknownOut("no calibration");
  for (const type of taskType === null ? ["*"] : [taskType, "*"]) {
    for (const flip of [false, true]) {
      const c = cal.deltaP.find((x) => x.taskType === type && x.state === "*" && (flip ? x.from === tt && x.to === f : x.from === f && x.to === tt));
      if (c === undefined) continue;
      const [kF, nF, kT, nT] = flip ? [c.kTo, c.nTo, c.kFrom, c.nFrom] : [c.kFrom, c.nFrom, c.kTo, c.nTo];
      if (nF <= 0 || nT <= 0) continue;
      const iv = newcombeDiff(kT, nT, kF, nF, z);
      const under = Math.min(nF, nT) < MIN_POWERED_N || (iv.lo <= 0 && iv.hi >= 0);
      return { label: under ? "deltap_underpowered" as const : "deltap_measured" as const, point: iv.d, lo: iv.lo, hi: iv.hi, z, cell: `${type}/*`, counts: `to ${kT}/${nT} from ${kF}/${nF}`, usedInDecision: false as const };
    }
  }
  return unknownOut("no calibration cell for this pair");
}

/**
 * Session spend so far. sessionUsdAt / unknownCostCallsAt: Phi's usage.cost.total (local models.json prices; context only).
 * cardUsdAt: the same calls priced from their usage buckets on the gateway card (+ settled subagent children whose usage
 * buckets are reported); cardUnknownAt counts this process's calls that could not be card-priced; childCardUsdAt is the
 * children's part; callsAt counts this process's assistant calls. Children: childUnknownAt could not be card-priced
 * (childUnknownPhiUsdAt = Phi's own cost of those that report one, childUnknownNoPhiAt = those with none), and
 * childTierApproxAt were priced at the short tier because their buckets sum several (or an unknown number of) turns.
 */
export interface ColdpointSpend {
  readonly sessionUsdAt: number | null; readonly unknownCostCallsAt: number | null;
  readonly cardUsdAt: number; readonly cardUnknownAt: number; readonly childCardUsdAt: number; readonly callsAt: number;
  readonly childUnknownAt: number; readonly childUnknownPhiUsdAt: number; readonly childUnknownNoPhiAt: number; readonly childTierApproxAt: number;
}

export interface ColdpointInput {
  readonly kind: Extract<ColdpointKind, "followup_after_ttl" | "followup_idle_unknown" | "new_task" | "subagent_spawn">;
  readonly childSession: boolean;
  readonly inChildProcess: boolean;
  readonly idleMs: number | null;
  readonly ttl: ColdpointTtl;
  readonly cacheState: "expired" | "warm" | "no_prior_call" | "child_cold";
  /** Action the unit runs on (stay side). */
  readonly current: ExactAction | null;
  readonly startTable: { readonly action: ExactAction | null; readonly taskType: string | null; readonly source: string };
  readonly context: ColdpointContext;
  readonly spend: ColdpointSpend;
  /** Closed user turns of this session with their observed calls (E at record time). */
  readonly observedTurns: readonly ObservedTurnCalls[];
  readonly subagent: { readonly toolCallId: string; readonly index: number; readonly routed: boolean; readonly hold: string | null } | null;
}

/** The shadow record without computeMs (the caller times the whole computation and adds it). */
export function buildColdpointRecord(input: ColdpointInput, t: ColdpointTables): Record<string, unknown> {
  const spec = (a: ExactAction | null) => (a === null ? null : specOf(a));
  const cand = tieBandCandidate(input.startTable.action, t);
  const calls = callsPerTurn(input.observedTurns, t.calibration, t.calibrationSource, input.startTable.taskType);
  const stayCtx = contextIn(input.context, input.current, t), candCtx = contextIn(input.context, cand.action, t);
  const pair = t.pool === null || input.current === null || cand.action === null ? { current: null, proposal: null, source: t.pool === null ? "no params.pool" : "action unknown" }
    : realizedPair(t.pool, input.current, cand.action, t.realized);
  const same = input.current !== null && cand.action !== null && specOf(input.current) === specOf(cand.action);
  const stayWarm = input.cacheState === "warm";
  const sameModel = input.current !== null && cand.action !== null && modelKeyOf(input.current) === modelKeyOf(cand.action);
  const keptAcross = sameModel && t.pool !== null && [input.current!, cand.action!].every((a) => t.pool!.find((e) => specOf(e.action) === specOf(a))?.effortSwitchCache === "kept");
  const stay = sideCost(input.current, stayCtx.tokens, stayWarm, pair.current, calls.value, t);
  const candidate = same ? stay : sideCost(cand.action, candCtx.tokens, stayWarm && (same || keptAcross), pair.proposal, calls.value, t);
  const savingUsd = stay.usd === null || candidate.usd === null ? null : stay.usd - candidate.usd;
  const window = cand.action === null || t.card === null ? null : t.card.models[modelKeyOf(cand.action)]?.contextWindow ?? null;
  const fits = window === null || candCtx.tokens === null ? null : candCtx.tokens + (t.marginTokens ?? 0) <= window;
  return {
    schema: COLDPOINT_SHADOW_SCHEMA, kind: input.kind, childSession: input.childSession, inChildProcess: input.inChildProcess,
    spend: { ...input.spend },
    idleMs: input.idleMs, ttlMs: input.ttl.ttlMs, ttlSource: input.ttl.source.slice(0, 600), family: input.ttl.family, cacheState: input.cacheState,
    current: spec(input.current),
    startTable: { action: spec(input.startTable.action), taskType: input.startTable.taskType, source: input.startTable.source.slice(0, 600) },
    candidate: { action: spec(cand.action), bandPoints: COLDPOINT_TIE_BAND_POINTS, startQuality: cand.startQuality, band: cand.band.map(specOf), cheapestBy: CHEAPEST_BY, why: cand.why.slice(0, 600) },
    projection: {
      calls, context: { tokens: input.context.tokens, unitModel: input.context.unitModel, estimate: input.context.estimate, stayTokens: stayCtx.tokens, candidateTokens: candCtx.tokens,
        why: `${input.context.why}; stay: ${stayCtx.why}; candidate: ${candCtx.why}`.slice(0, 600) },
      stay, candidate, savingUsd, outputTokensSource: pair.source.slice(0, 600), priceSource: t.card?.source ?? "gateway card unavailable",
    },
    deltaP: deltaPLabel(t.calibration, t.z, input.startTable.taskType, input.current, cand.action),
    windowFit: { windowTokens: window, marginTokens: t.marginTokens, contextTokens: candCtx.tokens, fits,
      why: window === null ? "candidate window unknown" : candCtx.tokens === null ? "candidate context unknown" : "context + margin ≤ window" },
    subagent: input.subagent === null ? null : { ...input.subagent },
  };
}
