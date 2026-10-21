/**
 * Router v6 expected-value switching gate (human decision 2026-10-09; switch `params.v6.switches.evSwitching`, section
 * `params.v6.ev`; default off — absent switch/section leaves every existing digest and behaviour unchanged).
 *
 * For a proposed switch (up, down, return; serving fallback is excluded) from → to:
 *
 *   EV = ΔP·V + (C_stay_remaining − C_switch_remaining) − C_cache_rewrite;   switch iff EV > marginUsd.
 *
 * - C_cache_rewrite = contextTokens × cacheWrite(to) (gateway-v2; long tier when contextTokens > longTierThresholdTokens);
 *   0 when the switch keeps the prompt cache (same-model effort change with probe evidence `kept`).
 * - C_*_remaining = E[remaining calls] × perCall(action); perCall = contextTokens × cacheRead + realized median output
 *   tokens × output (+ fresh input tokens × cacheWrite when params.freshInputTerm, an extension recorded in the doc).
 * - E[remaining calls]: calibration cells (taskType, state, steps-so-far bucket) backed off to (*, state, bucket),
 *   (*, *, bucket), then the declared fallback; a cell is used only with n ≥ calibration.minCellN.
 * - ΔP = P(solve | to) − P(solve | from) from calibration outcome counts at (taskType, state, from→to), backed off to
 *   (*, state, …) and (*, *, …). Conservative: the Newcombe (Wilson hybrid) LOWER bound of pTo − pFrom at z, i.e. the
 *   lower bound of the gain for an up and the upper bound of the loss for a down/return. Unknown → params.unknownDeltaP
 *   (declared 0, as decided).
 * - V (λ, $/solved task) is a TUNABLE parameter with no committed default (human decision 2026-10-09): resolved per
 *   decision as the runtime `/router value <$>` override, else the first matching params.valueOverrides entry (task type
 *   and/or tier label; null = any), else params.valuePerSolveUsd; null everywhere → `ev_unknown` (V undeclared).
 * - ΔP estimate (params.deltaPEstimate): `bounds` = the conservative Newcombe bound above; `point` = the point estimate
 *   pTo − pFrom of the same cell (human decision 2026-10-09: both variants are enforced arms).
 * - Any unknown cost term → `ev_unknown` (not ok; fail closed like the §v6.7 cost guard).
 * - evAtV (shadow, log only): the same EV at each V of EV_SHADOW_V_GRID (EV is linear in V), null when a cost term is unknown.
 * - params.fallThrough (optional; absent ⇒ off): ev-fallthrough.ts.
 * - params.deltaPDown (optional; absent ⇒ the rule above for every direction): `zero_unless_significant` = for a DOWN move,
 *   ΔP = the cell's point estimate only when its two-sided Newcombe interval at z excludes 0, else 0 (the ΔP record says
 *   which); and the DOWN cell lookup tries (type, state), (*, state), (type, *), then (*, *). Up and return moves unchanged.
 * - params.tokenRatio (optional; absent ⇒ off): contextTokens is counted by the model that served the last usage
 *   (`contextUnitModel`, default `from`); each side's context-sized terms (cache read per call, cache rewrite, long tier, warm
 *   prefix comparison) use contextTokens × k(unit → that side's model) (token-ratio.ts). Unknown k on either side → the
 *   affected terms are unknown → `ev_unknown`.
 * - params.warmReturn (optional; absent ⇒ off): a move back to an action used within windowMs (age from the last call on
 *   that action) whose model is listed in `restores` (the provider keeps the per-effort prefix cache across an effort
 *   detour: cache-effort-probe-v2/v3 E1→E2→E1) pays the cache write only on the context added since that call:
 *   C_cache_rewrite = max(0, contextTokens − prefixTokens(last call on `to`)) × cacheWrite(to). Scope same_model only (the
 *   probes measured same-model effort round trips; a cross-model return stays a cold rewrite).
 * - params.warmReturn.cacheTtl (optional; absent ⇒ windowMs for every model): the window is the prompt-cache TTL of the
 *   TARGET's provider family, read from the gateway backend observed on the cached call (toLastUse.servedBackend) when
 *   known, else from its mapped backend(s) (`backends`, gateway price card `servedBy`), never from Phi's alias. Unmapped
 *   model, a backend outside every declared family, or backends that disagree → CACHE_TTL_UNKNOWN_FAMILY_MS.
 * Every computation returns all terms (`EvRecord`) for the decision row. The gate is always enforced (no shadow mode,
 * human decision 2026-10-09); the extension exempts only a hard rule hold on a risky action (logged, never blocked).
 */

import type { ExactAction } from "../contracts/core.ts";
import { isTaskState, TASK_STATES, type TaskState } from "./task-state.ts";
import { modelKeyOf, parseTokenRatioParams, tokenRatioK, tokenRatioParamsJson, type TokenRatioParams, type UnitUnknownCause } from "./token-ratio.ts";

export const EV_SWITCHING_REVISION = "ev-switching/v1" as const;
export const EV_CALIBRATION_SCHEMA = "phi-router.ev-calibration.v1" as const;
export const EV_DIRECTIONS = ["up", "down", "return"] as const;
export type EvDirection = (typeof EV_DIRECTIONS)[number];

export const EV_DELTA_P_ESTIMATES = ["bounds", "point"] as const;
/** params.fallThrough values (ev-fallthrough.ts); absent = "off". */
export const EV_FALL_THROUGH_MODES = ["off", "next_model_up"] as const;
export type EvFallThroughMode = (typeof EV_FALL_THROUGH_MODES)[number];
/** params.deltaPDown values; absent = the deltaPEstimate rule for down moves too. */
export const EV_DELTA_P_DOWN_MODES = ["zero_unless_significant"] as const;
export type EvDeltaPDownMode = (typeof EV_DELTA_P_DOWN_MODES)[number];
export const EV_WARM_RETURN_REVISION = "warm-return/v1" as const;
export const EV_WARM_RETURN_SCOPES = ["same_model"] as const;
export const EV_CACHE_TTL_REVISION = "cache-ttl/v1" as const;
/** TTL used when the target's provider family is unknown or has no declared TTL: the conservative 5 minutes. */
export const CACHE_TTL_UNKNOWN_FAMILY_MS = 300_000;
/** params.warmReturn.cacheTtl (absent = windowMs for every model): see the header. */
export interface EvCacheTtlParams {
  readonly revision: typeof EV_CACHE_TTL_REVISION;
  /** Provider family (as read from a gateway backend) → prompt-cache TTL in ms. */
  readonly familyTtlMs: Readonly<Record<string, number>>;
  /** `<provider>/<model>` → the gateway backend(s) serving it (e.g. bedrock_mantle/openai.gpt-6.1-sol). */
  readonly backends: Readonly<Record<string, readonly string[]>>;
  /** Where `backends` came from (file + sha256). */
  readonly backendSource: string;
  readonly evidenceRef: string;
}
/** params.warmReturn (absent = off): see the header. */
export interface EvWarmReturnParams {
  readonly revision: typeof EV_WARM_RETURN_REVISION;
  /** Provider cache window: the return is warm only when the last call on the target is at most this old (replaced by cacheTtl when present). */
  readonly windowMs: number;
  /** `<provider>/<model>` whose per-effort prefix cache was measured to survive an effort detour. */
  readonly restores: readonly string[];
  readonly scope: (typeof EV_WARM_RETURN_SCOPES)[number];
  readonly evidenceRef: string;
  /** Per-family TTL of the target's cache (absent = windowMs; not emitted). */
  readonly cacheTtl?: EvCacheTtlParams;
}
/** V grid of the shadow `evAtV` term logged with every EV record (live per-decision V sensitivity). */
export const EV_SHADOW_V_GRID = Object.freeze([1, 2, 5, 10, 20, 50]);
export type EvDeltaPEstimate = (typeof EV_DELTA_P_ESTIMATES)[number];

/** A V override: applies when every non-null key matches the decision (first match wins). */
export interface EvValueOverride {
  readonly taskType: string | null;
  /** Tier label supplied by the caller (e.g. the tiers pipeline); null = any. */
  readonly tier: string | null;
  readonly valuePerSolveUsd: number;
}

export interface EvParams {
  readonly revision: typeof EV_SWITCHING_REVISION;
  /** V = λ in USD per solved task; null = not declared (must come from an override or `/router value`). */
  readonly valuePerSolveUsd: number | null;
  /**
   * Optional provenance of `valuePerSolveUsd` when it is a declared starting default (router:v6-full, human decision
   * 2026-10-09: "declared starting default, to be refined from usage"). Absent on arms that declare V as an experiment value.
   */
  readonly valueProvenance?: string;
  readonly valueOverrides: readonly EvValueOverride[];
  readonly deltaPEstimate: EvDeltaPEstimate;
  readonly marginUsd: number;
  /** z of the one-sided bound on ΔP (1.645 ≈ 95%). */
  readonly z: number;
  /** ΔP used when no calibration cell qualifies (declared 0). */
  readonly unknownDeltaP: number;
  /** E[remaining calls] when no calibration cell qualifies. */
  readonly remainingCallsFallback: number;
  readonly longTierThresholdTokens: number;
  /** Add fresh (uncached) input per call at the cache-write price to perCall (not in the decided formula; default false). */
  readonly freshInputTerm: boolean;
  /** Pinned calibration file (repo-relative path + sha256 of its bytes). */
  readonly calibration: { readonly path: string; readonly sha256: string };
  /** Up-step candidate choice (ev-fallthrough.ts); absent = off (not re-emitted). */
  readonly fallThrough?: EvFallThroughMode;
  /** Down-move ΔP rule (header); absent = the deltaPEstimate rule (not re-emitted). */
  readonly deltaPDown?: EvDeltaPDownMode;
  /** Warm return pricing (header); absent = off (not re-emitted). */
  readonly warmReturn?: EvWarmReturnParams;
  /** Cross-model token units of contextTokens (header; token-ratio.ts); absent = off (not re-emitted). */
  readonly tokenRatio?: TokenRatioParams;
}

export interface RemainingCallsCell {
  readonly taskType: string;
  readonly state: TaskState | "*";
  /** Lower bound of the steps-so-far bucket (calibration.stepsBuckets) or "*". */
  readonly bucket: number | "*";
  readonly n: number;
  readonly median: number;
  readonly mean: number;
}

export interface DeltaPCell {
  readonly taskType: string;
  readonly state: TaskState | "*";
  readonly from: string;
  readonly to: string;
  readonly kFrom: number;
  readonly nFrom: number;
  readonly kTo: number;
  readonly nTo: number;
  readonly source: string;
}

export interface EvCalibration {
  readonly schema: typeof EV_CALIBRATION_SCHEMA;
  readonly generatedAt: string;
  readonly minCellN: number;
  /** Ascending lower bounds of steps-so-far buckets, first = 0. */
  readonly stepsBuckets: readonly number[];
  readonly remainingCalls: { readonly fallback: { readonly median: number; readonly n: number; readonly source: string }; readonly cells: readonly RemainingCallsCell[] };
  readonly deltaP: readonly DeltaPCell[];
  /** Median fresh (input + cacheWrite) tokens per call by action spec (used only with params.freshInputTerm). */
  readonly freshInputTokensPerCall: Readonly<Record<string, number>>;
}

export interface PriceTier { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number }
export interface PriceVector { readonly short: PriceTier; readonly long: PriceTier }

export interface EvInput {
  readonly direction: EvDirection;
  readonly from: ExactAction;
  readonly to: ExactAction;
  /** Task type the router resolved (null → "*" cells only). */
  readonly taskType: string | null;
  readonly state: TaskState | null;
  readonly stepsSoFar: number;
  readonly contextTokens: number | null;
  /** The switch keeps the prompt cache (same-model effort change with `kept` evidence). */
  readonly cacheKept: boolean;
  readonly prices: { readonly from: PriceVector | null; readonly to: PriceVector | null; readonly source: string };
  /** Realized median output tokens per call (pool-cost realizedPair: one source for both sides). */
  readonly outputTokensPerCall: { readonly from: number | null; readonly to: number | null; readonly source: string };
  /** Tier label for params.valueOverrides (null = none known). */
  readonly tier?: string | null;
  /** Runtime `/router value` override (null/absent = none). */
  readonly valueOverrideUsd?: number | null;
  /** Last served call on the TARGET action in this session (params.warmReturn): its age and prompt tokens; null = never used. */
  readonly toLastUse?: {
    readonly ageMs: number; readonly promptTokens: number;
    /** Gateway backend that served that call (x-litellm-model-name, params.v6.switches.servedIdentity); absent/null = not observed. */
    readonly servedBackend?: string | null;
  } | null;
  /**
   * params.tokenRatio: `<provider>/<model>` whose tokenizer counted contextTokens (the model that served the last usage).
   * Absent → `from`'s model (the caller asserts the context was produced on `from`); null → unknown (ev_unknown).
   */
  readonly contextUnitModel?: string | null;
  /** params.tokenRatio, with contextUnitModel null: why the unit is unknown (words tokenRatio.why only; absent = generic). */
  readonly contextUnitUnknown?: UnitUnknownCause | null;
  /**
   * ΔP cell action for `to` when `to` is a provider variant of a pooled action that serves the same model (switch-target
   * window check: exowatt-1m/opus@medium → exowatt/opus@medium); absent = `to`. Logged in `sources`.
   */
  readonly deltaPBasisTo?: ExactAction;
  /** The same for `from` (a move away from a provider variant). */
  readonly deltaPBasisFrom?: ExactAction;
}

export type EvReason = "ev_above_margin" | "ev_below_margin" | "ev_unknown";

export interface EvRecord {
  readonly revision: typeof EV_SWITCHING_REVISION;
  /** EV > margin (the gate's verdict). */
  readonly ok: boolean;
  /** Always true from computeEv (no shadow mode); false only on the extension's logged risky-action exemption. */
  readonly enforced: boolean;
  readonly reason: EvReason;
  readonly direction: EvDirection;
  readonly from: string;
  readonly to: string;
  readonly ev: number | null;
  readonly marginUsd: number;
  /** V used (null = undeclared) and where it came from. */
  readonly valuePerSolveUsd: number | null;
  readonly valueSource: string;
  readonly deltaP: {
    readonly used: number; readonly point: number | null; readonly bound: "lower_of_gain" | "upper_of_loss"; readonly estimate: EvDeltaPEstimate; readonly z: number; readonly cell: string; readonly counts: string | null;
    /** Only with params.deltaPDown on a down move: the rule, the interval and whether it excluded 0. */
    readonly down?: { readonly rule: EvDeltaPDownMode; readonly lo: number | null; readonly hi: number | null; readonly significant: boolean };
  };
  readonly remainingCalls: { readonly value: number; readonly cell: string; readonly n: number | null };
  readonly contextTokens: number | null;
  readonly tier: "short" | "long" | null;
  readonly perCallStayUsd: number | null;
  readonly perCallSwitchUsd: number | null;
  readonly stayRemainingUsd: number | null;
  readonly switchRemainingUsd: number | null;
  readonly cacheRewriteUsd: number | null;
  readonly cacheKept: boolean;
  readonly taskType: string | null;
  readonly state: TaskState | null;
  readonly stepsSoFar: number;
  readonly sources: string;
  /** Shadow: EV at each V of EV_SHADOW_V_GRID (keys are the V values); null when a cost term is unknown. Never decides. */
  readonly evAtV: Readonly<Record<string, number>> | null;
  /** Present only with params.warmReturn: whether the cache term was priced warm, and why. */
  readonly warmReturn?: {
    readonly warm: boolean; readonly why: string; readonly ageMs: number | null; readonly prefixTokens: number | null;
    /** Window in effect for the target's cache (params windowMs, or its family TTL with cacheTtl) and where it came from. */
    readonly windowMs: number; readonly windowSource: string;
    /** Only with params.warmReturn.cacheTtl: the family read and the backend it was read from. */
    readonly family?: string | null; readonly backend?: string | null;
  };
  /** Present only with params.tokenRatio: the unit of contextTokens and the k applied per side (null = unknown). `tier` is the stay side's. */
  readonly tokenRatio?: {
    readonly revision: TokenRatioParams["revision"]; readonly unitModel: string | null; readonly unitSource: "input" | "from (caller default)";
    readonly kStay: number | null; readonly kSwitch: number | null; readonly contextTokensStay: number | null; readonly contextTokensSwitch: number | null;
    readonly tierSwitch: "short" | "long" | null; readonly why: string;
  };
}

export const specOf = (a: ExactAction): string => `${a.providerId}/${a.modelId}@${a.effort}`;

// ---------------------------------------------------------------- intervals

/** Wilson score interval of k/n at z. */
export function wilson(k: number, n: number, z: number): { readonly p: number; readonly lo: number; readonly hi: number } {
  if (n <= 0) return { p: Number.NaN, lo: 0, hi: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { p, lo: Math.max(0, c - h), hi: Math.min(1, c + h) };
}

/** Newcombe hybrid score interval of p1 − p2 (independent samples). */
export function newcombeDiff(k1: number, n1: number, k2: number, n2: number, z: number): { readonly d: number; readonly lo: number; readonly hi: number } {
  const a = wilson(k1, n1, z), b = wilson(k2, n2, z);
  const d = a.p - b.p;
  return { d, lo: d - Math.sqrt((a.p - a.lo) ** 2 + (b.hi - b.p) ** 2), hi: d + Math.sqrt((a.hi - a.p) ** 2 + (b.p - b.lo) ** 2) };
}

// ---------------------------------------------------------------- calibration lookups

export function bucketOf(c: EvCalibration, stepsSoFar: number): number {
  let b = c.stepsBuckets[0] ?? 0;
  for (const x of c.stepsBuckets) if (stepsSoFar >= x) b = x;
  return b;
}

export function expectedRemainingCalls(c: EvCalibration | null, p: EvParams, taskType: string | null, state: TaskState | null, stepsSoFar: number): EvRecord["remainingCalls"] {
  if (c === null) return { value: p.remainingCallsFallback, cell: "params.remainingCallsFallback (no calibration)", n: null };
  const b = bucketOf(c, stepsSoFar);
  const tries: [string, TaskState | "*", number | "*"][] = [];
  if (taskType !== null && state !== null) tries.push([taskType, state, b]);
  if (state !== null) tries.push(["*", state, b]);
  tries.push(["*", "*", b]);
  for (const [t, s, k] of tries) {
    const cell = c.remainingCalls.cells.find((x) => x.taskType === t && x.state === s && x.bucket === k);
    if (cell !== undefined && cell.n >= c.minCellN) return { value: cell.median, cell: `${t}/${s}/steps≥${k}`, n: cell.n };
  }
  return { value: c.remainingCalls.fallback.median, cell: `fallback (${c.remainingCalls.fallback.source})`, n: c.remainingCalls.fallback.n };
}

export function deltaPFor(c: EvCalibration | null, p: EvParams, taskType: string | null, state: TaskState | null, from: string, to: string, direction: EvDirection): EvRecord["deltaP"] {
  const bound = direction === "up" ? "lower_of_gain" as const : "upper_of_loss" as const;
  const unknownOut = (why: string): EvRecord["deltaP"] => ({ used: p.unknownDeltaP, point: null, bound, estimate: p.deltaPEstimate, z: p.z, cell: `unknown (${why})`, counts: null });
  if (c === null) return unknownOut("no calibration");
  const downRule = direction === "down" ? p.deltaPDown : undefined;
  const tries: [string, TaskState | "*"][] = [];
  if (taskType !== null && state !== null) tries.push([taskType, state]);
  if (state !== null) tries.push(["*", state]);
  // deltaPDown: the task type's own all-states cell before the catch-all.
  if (downRule !== undefined && taskType !== null) tries.push([taskType, "*"]);
  tries.push(["*", "*"]);
  for (const [t, s] of tries) {
    for (const flip of [false, true]) {
      const cell = c.deltaP.find((x) => x.taskType === t && x.state === s && (flip ? x.from === to && x.to === from : x.from === from && x.to === to));
      if (cell === undefined) continue;
      const [kF, nF, kT, nT] = flip ? [cell.kTo, cell.nTo, cell.kFrom, cell.nFrom] : [cell.kFrom, cell.nFrom, cell.kTo, cell.nTo];
      if (nF < c.minCellN || nT < c.minCellN) continue;
      // Signed ΔP = pTo − pFrom; its LOWER bound is the conservative value in both directions (gain LB for an up, loss UB for a down).
      const iv = newcombeDiff(kT, nT, kF, nF, p.z);
      const base = { point: iv.d, bound, estimate: p.deltaPEstimate, z: p.z, cell: `${t}/${s}`, counts: `to ${kT}/${nT} from ${kF}/${nF} (${cell.source})` };
      if (downRule === undefined) return { used: p.deltaPEstimate === "point" ? iv.d : iv.lo, ...base };
      // zero_unless_significant: the point only when the interval excludes 0 (either side), else 0.
      const significant = iv.lo > 0 || iv.hi < 0;
      return { used: significant ? iv.d : 0, ...base, down: { rule: downRule, lo: iv.lo, hi: iv.hi, significant } };
    }
  }
  return unknownOut("no qualifying cell");
}

// ---------------------------------------------------------------- EV

const tierOf = (ctx: number, p: EvParams): "short" | "long" => (ctx > p.longTierThresholdTokens ? "long" : "short");

export function perCallUsd(price: PriceTier, contextTokens: number, outputTokens: number, freshTokens: number | null): number {
  return (contextTokens * price.cacheRead + outputTokens * price.output + (freshTokens ?? 0) * price.cacheWrite) / 1_000_000;
}

/** V for one decision: runtime override > first matching params.valueOverrides > params.valuePerSolveUsd > null. */
export function resolveValue(p: EvParams, taskType: string | null, tier: string | null, runtimeUsd: number | null | undefined): { readonly usd: number | null; readonly source: string } {
  if (typeof runtimeUsd === "number") return { usd: runtimeUsd, source: "/router value (runtime)" };
  const o = p.valueOverrides.find((x) => (x.taskType === null || x.taskType === taskType) && (x.tier === null || x.tier === tier));
  if (o !== undefined) return { usd: o.valuePerSolveUsd, source: `params.valueOverrides (taskType ${o.taskType ?? "*"}, tier ${o.tier ?? "*"})` };
  if (p.valuePerSolveUsd !== null) return { usd: p.valuePerSolveUsd, source: p.valueProvenance === undefined ? "params.valuePerSolveUsd" : `params.valuePerSolveUsd (default: ${p.valueProvenance})` };
  return { usd: null, source: "undeclared (no params value, override or /router value)" };
}

/** Pure EV computation (all terms returned; unknown cost or undeclared V → not ok). */
export function computeEv(input: EvInput, p: EvParams, c: EvCalibration | null): EvRecord {
  const V = resolveValue(p, input.taskType, input.tier ?? null, input.valueOverrideUsd);
  const from = specOf(input.from), to = specOf(input.to);
  const dpTo = input.deltaPBasisTo === undefined ? to : specOf(input.deltaPBasisTo);
  const dpFrom = input.deltaPBasisFrom === undefined ? from : specOf(input.deltaPBasisFrom);
  const dp = deltaPFor(c, p, input.taskType, input.state, dpFrom, dpTo, input.direction);
  const rc = expectedRemainingCalls(c, p, input.taskType, input.state, input.stepsSoFar);
  const ctx = input.contextTokens;
  const tr = tokenRatioOf(input, p);
  const ctxStay = tr === null ? ctx : tr.contextTokensStay;
  const ctxSwitch = tr === null ? ctx : tr.contextTokensSwitch;
  const tier = ctxStay === null ? null : tierOf(ctxStay, p);
  const tierTo = tr === null ? tier : ctxSwitch === null ? null : tierOf(ctxSwitch, p);
  const pf = tier === null ? null : input.prices.from?.[tier] ?? null;
  const pt = tierTo === null ? null : input.prices.to?.[tierTo] ?? null;
  const of = input.outputTokensPerCall.from, ot = input.outputTokensPerCall.to;
  const fresh = (a: string): number | null => (p.freshInputTerm ? c?.freshInputTokensPerCall[a] ?? null : null);
  const freshMissing = p.freshInputTerm && (fresh(from) === null || fresh(to) === null);
  const perStay = ctxStay === null || pf === null || of === null || freshMissing ? null : perCallUsd(pf, ctxStay, of, fresh(from));
  const perSwitch = ctxSwitch === null || pt === null || ot === null || freshMissing ? null : perCallUsd(pt, ctxSwitch, ot, fresh(to));
  const wr = warmReturnOf(tr === null ? input : { ...input, contextTokens: ctxSwitch }, p);
  const rewrite = input.cacheKept ? 0 : ctxSwitch === null || pt === null ? null : (Math.max(0, ctxSwitch - (wr?.warm === true ? wr.prefixTokens! : 0)) * pt.cacheWrite) / 1_000_000;
  const stayRem = perStay === null ? null : rc.value * perStay;
  const swRem = perSwitch === null ? null : rc.value * perSwitch;
  const costTerm = stayRem === null || swRem === null || rewrite === null ? null : (stayRem - swRem) - rewrite;
  const ev = costTerm === null || V.usd === null ? null : dp.used * V.usd + costTerm;
  const evAtV = costTerm === null ? null : Object.freeze(Object.fromEntries(EV_SHADOW_V_GRID.map((v) => [String(v), dp.used * v + costTerm])));
  const reason: EvReason = ev === null ? "ev_unknown" : ev > p.marginUsd ? "ev_above_margin" : "ev_below_margin";
  return Object.freeze({
    revision: EV_SWITCHING_REVISION, ok: reason === "ev_above_margin", enforced: true, reason, direction: input.direction, from, to, ev, marginUsd: p.marginUsd, valuePerSolveUsd: V.usd, valueSource: V.source,
    deltaP: dp, remainingCalls: rc, contextTokens: ctx, tier, perCallStayUsd: perStay, perCallSwitchUsd: perSwitch, stayRemainingUsd: stayRem, switchRemainingUsd: swRem,
    cacheRewriteUsd: rewrite, cacheKept: input.cacheKept, taskType: input.taskType, state: input.state, stepsSoFar: input.stepsSoFar,
    sources: `${dpTo === to ? "" : `ΔP basis ${dpTo} (same model as ${to}); `}${dpFrom === from ? "" : `ΔP basis ${dpFrom} (same model as ${from}); `}prices ${input.prices.source}; output tokens ${input.outputTokensPerCall.source}${p.freshInputTerm ? "; fresh input calibration" : ""}`.slice(0, 400),
    evAtV,
    ...(wr === null ? {} : { warmReturn: Object.freeze(wr) }),
    ...(tr === null ? {} : { tokenRatio: Object.freeze({ ...tr, tierSwitch: tierTo }) }),
  });
}

/** params.tokenRatio conversion of contextTokens to each side's units (null when the param is absent). */
function tokenRatioOf(input: EvInput, p: EvParams): Omit<NonNullable<EvRecord["tokenRatio"]>, "tierSwitch"> | null {
  const t = p.tokenRatio;
  if (t === undefined) return null;
  const given = input.contextUnitModel !== undefined;
  const unit = given ? input.contextUnitModel! : modelKeyOf(input.from);
  const cause = input.contextUnitUnknown ?? null;
  const stay = tokenRatioK(t, unit, modelKeyOf(input.from), cause), sw = tokenRatioK(t, unit, modelKeyOf(input.to), cause);
  const ctx = input.contextTokens;
  const conv = (k: number | null) => (ctx === null || k === null ? null : ctx * k);
  return { revision: t.revision, unitModel: unit, unitSource: given ? "input" : "from (caller default)", kStay: stay.k, kSwitch: sw.k,
    contextTokensStay: conv(stay.k), contextTokensSwitch: conv(sw.k), why: `stay: ${stay.why}; switch: ${sw.why}` };
}

/**
 * Provider family of a gateway backend id: the one declared family that appears as a whole `/`- or `.`-delimited token
 * (bedrock_mantle/openai.gpt-6.1-sol, bedrock/converse/global.anthropic.claude-opus-5-5, openrouter/openai/gpt-6.1-sol);
 * none or several → null.
 */
export function familyOfBackend(backend: string, families: readonly string[]): string | null {
  const tokens = new Set(backend.split(/[/.]/));
  const hit = families.filter((f) => tokens.has(f));
  return hit.length === 1 ? hit[0]! : null;
}

/**
 * Prompt-cache TTL of `to`'s cache (needs params.warmReturn). `observedBackend` (the gateway backend that served the
 * cached call, when observed) takes precedence over the static `backends` mapping.
 */
export function cacheTtlFor(to: ExactAction, p: EvParams, observedBackend: string | null = null): { readonly ttlMs: number; readonly source: string; readonly family: string | null; readonly backend: string | null } {
  const w = p.warmReturn;
  if (w === undefined) throw new TypeError("cacheTtlFor needs params.warmReturn");
  const c = w.cacheTtl;
  if (c === undefined) return { ttlMs: w.windowMs, source: "params.v6.ev.warmReturn.windowMs (no cacheTtl: one window for every model)", family: null, backend: null };
  const key = `${to.providerId}/${to.modelId}`;
  const unknown = (why: string, backend: string | null = null) => ({ ttlMs: CACHE_TTL_UNKNOWN_FAMILY_MS, source: `unknown family → conservative ${CACHE_TTL_UNKNOWN_FAMILY_MS} ms (${why})`, family: null, backend });
  const observed = observedBackend !== null && observedBackend !== "";
  const backends = observed ? [observedBackend!] : c.backends[key];
  if (backends === undefined) return unknown(`no gateway backend mapping for ${key}`);
  const joined = backends.join(",");
  const via = observed ? "observed gateway backend" : "gateway backend";
  const fams = [...new Set(backends.map((b) => familyOfBackend(b, Object.keys(c.familyTtlMs))))];
  if (fams.length !== 1 || fams[0] === null) return unknown(`${via} of ${key} names no single declared family: ${joined}`, joined);
  const family = fams[0]!, ttl = c.familyTtlMs[family]!;
  return { ttlMs: ttl, family, backend: joined, source: `params.v6.ev.warmReturn.cacheTtl family ${family} (${via} ${joined})` };
}

/** params.warmReturn verdict for one EV input (null when the param is absent). */
export function warmReturnOf(input: Pick<EvInput, "from" | "to" | "cacheKept" | "toLastUse"> & { readonly contextTokens?: number | null }, p: EvParams): NonNullable<EvRecord["warmReturn"]> | null {
  const w = p.warmReturn;
  if (w === undefined) return null;
  const last = input.toLastUse ?? null;
  const ttl = cacheTtlFor(input.to, p, last?.servedBackend ?? null);
  const base = { ageMs: last?.ageMs ?? null, prefixTokens: last?.promptTokens ?? null, windowMs: ttl.ttlMs, windowSource: ttl.source,
    ...(w.cacheTtl === undefined ? {} : { family: ttl.family, backend: ttl.backend }) };
  const no = (why: string) => ({ warm: false, why, ...base });
  if (input.cacheKept) return no("cache kept (no rewrite)");
  if (last === null) return no("target not used before in this session");
  if (input.from.providerId !== input.to.providerId || input.from.modelId !== input.to.modelId) return no("cross-model return (scope same_model: not measured)");
  if (!w.restores.includes(`${input.to.providerId}/${input.to.modelId}`)) return no(`${input.to.providerId}/${input.to.modelId} return restore not measured`);
  if (!(last.ageMs >= 0 && last.ageMs <= ttl.ttlMs)) return no(`last call on the target ${Math.round(last.ageMs)} ms ago > window ${ttl.ttlMs} ms`);
  const ctx = input.contextTokens ?? null;
  if (ctx !== null && ctx < last.promptTokens) return no(`context ${ctx} tokens < last prompt on the target ${last.promptTokens} tokens (compacted or another branch): prefix not reusable`);
  return { warm: true, why: `same-model return within ${ttl.ttlMs} ms: prefix of the last call on the target read warm`, ...base };
}

/** Remaining calls at which the switch breaks even on cost alone (ΔP = 0): rewrite / (perCallStay − perCallSwitch); null when it never does. */
export function breakEvenCalls(r: Pick<EvRecord, "perCallStayUsd" | "perCallSwitchUsd" | "cacheRewriteUsd">): number | null {
  if (r.perCallStayUsd === null || r.perCallSwitchUsd === null || r.cacheRewriteUsd === null) return null;
  const d = r.perCallStayUsd - r.perCallSwitchUsd;
  return d > 0 ? r.cacheRewriteUsd / d : null;
}

// ---------------------------------------------------------------- params / calibration parsing (fail closed)

const fail = (w: string, why: string): never => { throw new TypeError(`${w}: ${why}`); };
const num = (v: unknown, w: string, lo: number, hi: number): number => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : fail(w, `must be a number in [${lo}, ${hi}]`));
function exact(v: unknown, w: string, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(w, "must be an object");
  const o = v as Record<string, unknown>;
  for (const k of keys) if (!Object.hasOwn(o, k)) fail(w, `missing ${k}`);
  for (const k of Object.keys(o)) if (!keys.includes(k) && !optional.includes(k)) fail(w, `unknown key ${JSON.stringify(k)}`);
  return o;
}

export const EV_PARAM_KEYS = ["revision", "valuePerSolveUsd", "valueOverrides", "deltaPEstimate", "marginUsd", "z", "unknownDeltaP", "remainingCallsFallback", "longTierThresholdTokens", "freshInputTerm", "calibration"] as const;

export function parseEvParams(raw: unknown, where = "params.v6.ev"): EvParams {
  const o = exact(raw, where, EV_PARAM_KEYS, ["valueProvenance", "fallThrough", "warmReturn", "tokenRatio", "deltaPDown"]);
  if (Object.hasOwn(o, "deltaPDown") && !(EV_DELTA_P_DOWN_MODES as readonly unknown[]).includes(o.deltaPDown)) fail(`${where}.deltaPDown`, `must be one of ${EV_DELTA_P_DOWN_MODES.join(",")}`);
  const tokenRatio = Object.hasOwn(o, "tokenRatio") ? parseTokenRatioParams(o.tokenRatio, `${where}.tokenRatio`) : undefined;
  if (Object.hasOwn(o, "fallThrough") && !(EV_FALL_THROUGH_MODES as readonly unknown[]).includes(o.fallThrough)) fail(`${where}.fallThrough`, `must be one of ${EV_FALL_THROUGH_MODES.join(",")}`);
  let warmReturn: EvWarmReturnParams | undefined;
  if (Object.hasOwn(o, "warmReturn")) {
    const w = exact(o.warmReturn, `${where}.warmReturn`, ["revision", "windowMs", "restores", "scope", "evidenceRef"], ["cacheTtl"]);
    if (w.revision !== EV_WARM_RETURN_REVISION) fail(`${where}.warmReturn.revision`, `must be ${EV_WARM_RETURN_REVISION}`);
    if (!(EV_WARM_RETURN_SCOPES as readonly unknown[]).includes(w.scope)) fail(`${where}.warmReturn.scope`, `must be one of ${EV_WARM_RETURN_SCOPES.join(",")}`);
    if (!Array.isArray(w.restores) || w.restores.length === 0 || w.restores.some((x) => typeof x !== "string" || !/^[^/\s]+\/[^/@\s]+$/.test(x))) fail(`${where}.warmReturn.restores`, "must be a non-empty array of <provider>/<model>");
    if (typeof w.evidenceRef !== "string" || w.evidenceRef === "") fail(`${where}.warmReturn.evidenceRef`, "must be a non-empty string");
    warmReturn = Object.freeze({ revision: EV_WARM_RETURN_REVISION, windowMs: num(w.windowMs, `${where}.warmReturn.windowMs`, 1, 3_600_000), restores: Object.freeze([...(w.restores as string[])]),
      scope: w.scope as EvWarmReturnParams["scope"], evidenceRef: w.evidenceRef as string,
      ...(Object.hasOwn(w, "cacheTtl") ? { cacheTtl: parseCacheTtl(w.cacheTtl, `${where}.warmReturn.cacheTtl`) } : {}) });
  }
  if (Object.hasOwn(o, "valueProvenance") && (typeof o.valueProvenance !== "string" || o.valueProvenance === "" || o.valuePerSolveUsd === null)) {
    fail(`${where}.valueProvenance`, "must be a non-empty string, and only with a declared valuePerSolveUsd");
  }
  if (o.revision !== EV_SWITCHING_REVISION) fail(`${where}.revision`, `must be ${EV_SWITCHING_REVISION}`);
  if (typeof o.freshInputTerm !== "boolean") fail(`${where}.freshInputTerm`, "must be a boolean");
  if (!(EV_DELTA_P_ESTIMATES as readonly unknown[]).includes(o.deltaPEstimate)) fail(`${where}.deltaPEstimate`, `must be one of ${EV_DELTA_P_ESTIMATES.join(",")}`);
  if (!Array.isArray(o.valueOverrides)) fail(`${where}.valueOverrides`, "must be an array");
  const overrides = (o.valueOverrides as unknown[]).map((x, i): EvValueOverride => {
    const w = `${where}.valueOverrides[${i}]`;
    const r = exact(x, w, ["taskType", "tier", "valuePerSolveUsd"]);
    for (const k of ["taskType", "tier"] as const) if (r[k] !== null && (typeof r[k] !== "string" || r[k] === "")) fail(`${w}.${k}`, "must be null or a non-empty string");
    if (r.taskType === null && r.tier === null) fail(w, "an override must match a task type or a tier (the base V is valuePerSolveUsd)");
    return Object.freeze({ taskType: r.taskType as string | null, tier: r.tier as string | null, valuePerSolveUsd: num(r.valuePerSolveUsd, `${w}.valuePerSolveUsd`, 0, 1e6) });
  });
  const cal = exact(o.calibration, `${where}.calibration`, ["path", "sha256"]);
  if (typeof cal.path !== "string" || cal.path === "") fail(`${where}.calibration.path`, "must be a non-empty string");
  if (typeof cal.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(cal.sha256)) fail(`${where}.calibration.sha256`, "must be 64 hex chars");
  return Object.freeze({
    revision: EV_SWITCHING_REVISION, valuePerSolveUsd: o.valuePerSolveUsd === null ? null : num(o.valuePerSolveUsd, `${where}.valuePerSolveUsd`, 0, 1e6),
    ...(typeof o.valueProvenance === "string" ? { valueProvenance: o.valueProvenance } : {}),
    valueOverrides: Object.freeze(overrides), deltaPEstimate: o.deltaPEstimate as EvDeltaPEstimate, marginUsd: num(o.marginUsd, `${where}.marginUsd`, -1e6, 1e6),
    z: num(o.z, `${where}.z`, 0, 10), unknownDeltaP: num(o.unknownDeltaP, `${where}.unknownDeltaP`, -1, 1), remainingCallsFallback: num(o.remainingCallsFallback, `${where}.remainingCallsFallback`, 0, 1e5),
    longTierThresholdTokens: num(o.longTierThresholdTokens, `${where}.longTierThresholdTokens`, 1, 1e9), freshInputTerm: o.freshInputTerm as boolean,
    calibration: Object.freeze({ path: cal.path as string, sha256: cal.sha256 as string }),
    ...(Object.hasOwn(o, "fallThrough") ? { fallThrough: o.fallThrough as EvFallThroughMode } : {}),
    ...(Object.hasOwn(o, "deltaPDown") ? { deltaPDown: o.deltaPDown as EvDeltaPDownMode } : {}),
    ...(warmReturn === undefined ? {} : { warmReturn }),
    ...(tokenRatio === undefined ? {} : { tokenRatio }),
  });
}

const LOWER_ID = /^[a-z][a-z0-9-]*$/;
/** Keys of a map-valued param (every key allowed; `exact` still rejects a non-object). */
const mapKeys = (v: unknown): string[] => (typeof v === "object" && v !== null ? Object.keys(v) : []);
function parseCacheTtl(raw: unknown, where: string): EvCacheTtlParams {
  const c = exact(raw, where, ["revision", "familyTtlMs", "backends", "backendSource", "evidenceRef"]);
  if (c.revision !== EV_CACHE_TTL_REVISION) fail(`${where}.revision`, `must be ${EV_CACHE_TTL_REVISION}`);
  const fam = exact(c.familyTtlMs, `${where}.familyTtlMs`, [], mapKeys(c.familyTtlMs));
  if (Object.keys(fam).length === 0) fail(`${where}.familyTtlMs`, "must declare at least one family");
  const familyTtlMs: Record<string, number> = {};
  for (const [k, v] of Object.entries(fam)) {
    if (!LOWER_ID.test(k)) fail(`${where}.familyTtlMs`, `family ${JSON.stringify(k)} must be a lower-case id`);
    familyTtlMs[k] = num(v, `${where}.familyTtlMs.${k}`, 1, 86_400_000);
  }
  const be = exact(c.backends, `${where}.backends`, [], mapKeys(c.backends));
  if (Object.keys(be).length === 0) fail(`${where}.backends`, "must map at least one model");
  const backends: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(be)) {
    if (!/^[^/\s]+\/[^/@\s]+$/.test(k)) fail(`${where}.backends`, `key ${JSON.stringify(k)} must be <provider>/<model>`);
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string" || x === "")) fail(`${where}.backends.${k}`, "must be a non-empty array of backend ids");
    backends[k] = Object.freeze([...(v as string[])]);
  }
  for (const k of ["backendSource", "evidenceRef"] as const) if (typeof c[k] !== "string" || c[k] === "") fail(`${where}.${k}`, "must be a non-empty string");
  return Object.freeze({ revision: EV_CACHE_TTL_REVISION, familyTtlMs: Object.freeze(familyTtlMs), backends: Object.freeze(backends), backendSource: c.backendSource as string, evidenceRef: c.evidenceRef as string });
}

const cacheTtlJson = (c: EvCacheTtlParams): Record<string, unknown> => ({ ...c, familyTtlMs: { ...c.familyTtlMs }, backends: Object.fromEntries(Object.entries(c.backends).map(([k, v]) => [k, [...v]])) });

export function evParamsJson(p: EvParams): Record<string, unknown> {
  return { ...p, valueOverrides: p.valueOverrides.map((x) => ({ ...x })), calibration: { ...p.calibration },
    ...(p.warmReturn === undefined ? {} : { warmReturn: { ...p.warmReturn, restores: [...p.warmReturn.restores], ...(p.warmReturn.cacheTtl === undefined ? {} : { cacheTtl: cacheTtlJson(p.warmReturn.cacheTtl) }) } }),
    ...(p.tokenRatio === undefined ? {} : { tokenRatio: tokenRatioParamsJson(p.tokenRatio) }) };
}

export function parseEvCalibration(raw: unknown, where = "ev calibration"): EvCalibration {
  const o = raw as Record<string, unknown>;
  if (typeof o !== "object" || o === null || o.schema !== EV_CALIBRATION_SCHEMA) fail(`${where}.schema`, `must be ${EV_CALIBRATION_SCHEMA}`);
  const minCellN = num(o.minCellN, `${where}.minCellN`, 1, 1e6);
  const buckets = Array.isArray(o.stepsBuckets) ? (o.stepsBuckets as unknown[]).map((x, i) => num(x, `${where}.stepsBuckets[${i}]`, 0, 1e5)) : fail(`${where}.stepsBuckets`, "must be an array");
  if (buckets.length === 0 || buckets[0] !== 0 || buckets.some((x, i) => i > 0 && x <= buckets[i - 1]!)) fail(`${where}.stepsBuckets`, "must start at 0 and ascend");
  const rc = o.remainingCalls as Record<string, unknown> | undefined;
  const fb = rc?.fallback as Record<string, unknown> | undefined;
  if (rc === undefined || fb === undefined || !Array.isArray(rc.cells)) fail(`${where}.remainingCalls`, "needs fallback and cells");
  const st = (v: unknown, w: string): TaskState | "*" => (v === "*" || isTaskState(v) ? v as TaskState | "*" : fail(w, `must be * or one of ${TASK_STATES.join(",")}`));
  const cells = (rc!.cells as Record<string, unknown>[]).map((x, i): RemainingCallsCell => {
    const w = `${where}.remainingCalls.cells[${i}]`;
    return Object.freeze({ taskType: String(x.taskType), state: st(x.state, `${w}.state`), bucket: x.bucket === "*" ? "*" : num(x.bucket, `${w}.bucket`, 0, 1e5),
      n: num(x.n, `${w}.n`, 0, 1e9), median: num(x.median, `${w}.median`, 0, 1e5), mean: num(x.mean, `${w}.mean`, 0, 1e5) });
  });
  if (!Array.isArray(o.deltaP)) fail(`${where}.deltaP`, "must be an array");
  const dps = (o.deltaP as Record<string, unknown>[]).map((x, i): DeltaPCell => {
    const w = `${where}.deltaP[${i}]`;
    const k = (f: string) => num(x[f], `${w}.${f}`, 0, 1e9);
    const r = { kFrom: k("kFrom"), nFrom: k("nFrom"), kTo: k("kTo"), nTo: k("nTo") };
    if (r.kFrom > r.nFrom || r.kTo > r.nTo) fail(w, "k > n");
    return Object.freeze({ taskType: String(x.taskType), state: st(x.state, `${w}.state`), from: String(x.from), to: String(x.to), ...r, source: String(x.source ?? "") });
  });
  const fresh = (o.freshInputTokensPerCall ?? {}) as Record<string, unknown>;
  return Object.freeze({
    schema: EV_CALIBRATION_SCHEMA, generatedAt: String(o.generatedAt ?? ""), minCellN, stepsBuckets: Object.freeze(buckets),
    remainingCalls: Object.freeze({ fallback: Object.freeze({ median: num(fb!.median, `${where}.remainingCalls.fallback.median`, 0, 1e5), n: num(fb!.n, `${where}.remainingCalls.fallback.n`, 0, 1e9), source: String(fb!.source ?? "") }), cells: Object.freeze(cells) }),
    deltaP: Object.freeze(dps),
    freshInputTokensPerCall: Object.freeze(Object.fromEntries(Object.entries(fresh).map(([a, v]) => [a, num(v, `${where}.freshInputTokensPerCall.${a}`, 0, 1e9)]))),
  });
}
