/**
 * OWNER: router-v5 `serving` (health + named fallback). Pure state machine; the Phi wiring is serving-phi.ts.
 *
 * Health is tracked per (provider, model) — every effort of a model shares it — and per provider (gateway):
 *  - model breaker: `failureThreshold` consecutive counted failures (or one deterministic `model_not_served` /
 *    `auth_or_quota`) open it for `cooldownMs`; then one half-open probe (the next call of the action, e.g. after a
 *    return to the intended action; marked in flight when its provider request starts, startServingCall): success closes
 *    it, a failure re-opens it for a fresh cooldown, a call without a serving outcome releases it (releaseProbe). Any
 *    success closes it.
 *  - gateway breaker: `gatewayFailureThreshold` consecutive gateway-scope failures (unreachable, timeout, deadline)
 *    across any model of the provider open it: every pool entry of that provider is then unhealthy. A provider answer
 *    (success or a model-scope error) resets it — the gateway is reachable.
 * On a failure: breaker still closed → `retry_same` (capped backoff); else `fallback_outage` to the nearest healthy pool
 * entry relative to the router's intended action, never trading rank for cost: the nearest rank at or above the intended
 * rank, then below it, nearest first; the intended action's family only breaks rank ties (other families only with
 * `allowCrossFamilyFallback`); none → `all_unhealthy` (clean failure). Before that pick, dominated candidates are removed
 * (dominanceFilter: another eligible candidate ranks at or above and costs no more on every gateway-card price on both
 * tiers, strictly less on one); an emptied filter keeps the unfiltered list (`dominance_filter_empty`). At a quiescent boundary a stand-in returns to the intended action once its breaker allows a
 * probe (`fallback_return`), and an intended action whose breaker is open is replaced before it is called.
 *
 * The serving layer never touches LadderState: while a stand-in is applied the ladder reads `logicalAction` (the
 * intended action), so a fallback is neither an escalation nor a reason to stop at target.
 *
 * Refusals (switch servingRefusalFallback; decideOnRefusal): a provider refusal is deterministic in the request and the
 * declined content stays in context, so retrying or returning to the refused target refuses again. The target is
 * excluded for the rest of the task (cleared on a new task or a compaction, clearRefusals): the refused (provider, model)
 * for a per-model safety decline, its whole family for a provider / gateway content policy (serving-errors.ts
 * RefusalScope). `fallback_refusal` takes the cheapest healthy non-excluded ranked entry ranked at or above the intended
 * action (no upper cap; ties: nearest rank, then pool order), else the highest-ranked healthy one below it in any family
 * (ties: cheapest, then pool order); no `fallback_return` and no outage fallback into an excluded target; an applied action that is excluded (a ladder move) is
 * substituted at the next quiescent boundary. Health is never touched by a refusal.
 */

import { EFFORT_LEVELS, type Digest, type ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { sameAction } from "../continuity/switch-policy.ts";
import type { PriceTier } from "./ev-switching.ts";
import { realizedPair, type PoolCostOptions } from "./pool-cost.ts";
import { DETERMINISTIC_FAILURE_KINDS, type RefusalScope, type ServingFailureKind, type ServingFailureScope, type ServingOutcome } from "./serving-errors.ts";
import type { BandScorer } from "./serving-online.ts";
import type { ServingJsonValue, ServingParams, ServingReasonCode } from "./serving-types.ts";
import { pickServingTarget, type TargetWindowCheck, type TargetWindowGate, type TargetWindowVerdict } from "./target-window.ts";
import { tokenRatioK, type TokenRatioParams } from "./token-ratio.ts";
import type { ActionPool } from "./types.ts";

/** Minimal ranked-pool entry (types.ts PoolEntry is structurally compatible). */
export interface ServingCandidate {
  readonly action: ExactAction;
  readonly rank: number | null;
  readonly family: string;
  /** Gateway card $/M tokens (PoolEntry); used only to order refusal fallbacks and log their price ratio. */
  readonly priceIn?: number | null;
  readonly priceOut?: number | null;
  /** Pool τ² realized output tokens per call (PoolEntry); the dominance volume when no SWE table applies (pool-cost.ts realizedPair). */
  readonly outputTokensPerCall?: number | null;
  /** Real model name behind the alias (PoolEntry.modelName); used only to map an out-of-pool action onto the pool. */
  readonly modelName?: string;
}

/** Served model name per `provider/model` (gateway price card servedBy; serving-aliases.ts). */
export type ServedNames = Readonly<Record<string, string>>;

export type BreakerName = "closed" | "open" | "half_open";

export interface Breaker {
  readonly state: BreakerName;
  readonly consecutive: number;
  readonly openedAtMs: number | null;
  readonly opens: number;
  readonly lastFailure: ServingFailureKind | null;
  /** Gateway breakers only: models (`provider/model`) seen in the current failure streak and whether any was unreachable. */
  readonly streakModels?: readonly string[];
  readonly streakUnreachable?: boolean;
}

export interface ServingState {
  /** key `provider/model`. */
  readonly models: Readonly<Record<string, Breaker>>;
  /** key `provider`. */
  readonly gateways: Readonly<Record<string, Breaker>>;
  /** The router's own action (start / ladder / down-switch); null before the first observation. */
  readonly intended: ExactAction | null;
  /** The stand-in currently applied for `intended`; null when the intended action itself is applied. */
  readonly substitute: ExactAction | null;
  /** Consecutive serving re-issues (retry_same + fallback_outage / fallback_refusal after a failed call); reset by a successful response or a new request. */
  readonly reissues: number;
  /** Re-issues in the current request, never reset by a success (REISSUE_REQUEST_BACKSTOP); absent = 0. */
  readonly requestReissues?: number;
  /** Same-model retry wait spent in the current request (REQUEST_WAIT_BUDGET_MS); absent = 0. */
  readonly requestWaitMs?: number;
  /** Consecutive same-action retries (reset by a success or a switch). */
  readonly sameRetries: number;
  /** Last ladder-latched action seen (LadderState.latchedAction); a change is a router switch even when Phi's model did not move. */
  readonly latched: ExactAction | null;
  /** Families excluded after a family-scope refusal in the current task (switch servingRefusalFallback); absent = none. */
  readonly refusedFamilies?: readonly string[];
  /** `provider/model` keys excluded after a model-scope refusal in the current task; absent = none. */
  readonly refusedModels?: readonly string[];
}

export type ServingFailure = Extract<ServingOutcome, { kind: "failure" }>;
/** A not-serving outcome classified `refusal` (serving-errors.ts). */
export type ServingRefusal = Extract<ServingOutcome, { kind: "not_serving" }>;
export type RefusalExhaustedWhy = "no_other_family_candidate" | "reissue_cap" | "refused_unranked";

/** Decisions on provider failures and at boundaries (health-driven). */
export type OutageDecision =
  | { readonly reason: "retry_same"; readonly from: ExactAction; readonly to: ExactAction; readonly attempt: number; readonly backoffMs: number; readonly failure: ServingFailure; readonly health: Record<string, ServingJsonValue> }
  | { readonly reason: "fallback_outage"; readonly from: ExactAction; readonly to: ExactAction; readonly intended: ExactAction; readonly crossFamily: boolean; readonly failure: ServingFailure | null; readonly reissue: boolean; readonly health: Record<string, ServingJsonValue> }
  | { readonly reason: "fallback_return"; readonly from: ExactAction; readonly to: ExactAction; readonly probe: boolean; readonly health: Record<string, ServingJsonValue> }
  | { readonly reason: "all_unhealthy"; readonly from: ExactAction; readonly intended: ExactAction; readonly gatewayDown: boolean; readonly why: "no_healthy_candidate" | "reissue_cap" | "intended_unranked"; readonly failure: ServingFailure | null; readonly message: string; readonly health: Record<string, ServingJsonValue> };

/** Decisions on provider refusals (switch servingRefusalFallback). */
export type RefusalDecision =
  /** `refusal` null: a pre-call substitution of an action in an already-refused family (nothing failed in this call). */
  | { readonly reason: "fallback_refusal"; readonly from: ExactAction; readonly to: ExactAction; readonly intended: ExactAction; readonly refusedFamily: string; readonly scope: RefusalScope; readonly excludedFamilies: readonly string[]; readonly excludedModels: readonly string[]; readonly refusal: { readonly detail: string } | null; readonly reissue: boolean; readonly health: Record<string, ServingJsonValue> }
  /** excluded*: the task's exclusions including this refusal (committed although nothing is switched to). */
  | { readonly reason: "refusal_exhausted"; readonly from: ExactAction; readonly intended: ExactAction; readonly refusedFamily: string | null; readonly why: RefusalExhaustedWhy; readonly excludedFamilies: readonly string[]; readonly excludedModels: readonly string[]; readonly refusal: { readonly detail: string } | null; readonly message: string; readonly health: Record<string, ServingJsonValue> };

export type ServingDecision = OutageDecision | RefusalDecision;

export const SERVING_NOTE_CUSTOM_TYPE = "phi-router.v5.serving-note.v1" as const;

const CLOSED: Breaker = Object.freeze({ state: "closed", consecutive: 0, openedAtMs: null, opens: 0, lastFailure: null });

export function initialServingState(): ServingState {
  return Object.freeze({ models: Object.freeze({}), gateways: Object.freeze({}), intended: null, substitute: null, reissues: 0, sameRetries: 0, latched: null });
}

export const modelKey = (a: ExactAction): string => `${a.providerId}/${a.modelId}`;
export const formatAction = (a: ExactAction): string => `${a.providerId}/${a.modelId}@${a.effort}`;

/** A new request (user turn): per-request counters reset (the ladder latch resets with the request); health and the stand-in carry over. */
export function startServingRequest(state: ServingState): ServingState {
  return Object.freeze({ ...state, reissues: 0, requestReissues: 0, requestWaitMs: 0, sameRetries: 0, latched: null });
}

/**
 * A new task whose start is in force: serving's intended action restarts at the applied action (`current`, the start)
 * with no stand-in, so a stand-in for the previous task's action is never returned from; health carries over (an
 * unhealthy start is still replaced before the call).
 */
export function startServingTask(state: ServingState, current: ExactAction | undefined): ServingState {
  return Object.freeze({ ...state, intended: current ?? null, substitute: null, latched: null, sameRetries: 0 });
}

/**
 * A new task whose start was refused, a transient cause (Phi still on serving's stand-in): the stand-in now stands in for the
 * resolved start, not the previous task's (possibly escalated) intended action. No stand-in → unchanged.
 */
export function retargetStandIn(state: ServingState, start: ExactAction): ServingState {
  if (state.substitute === null) return state;
  return Object.freeze({ ...state, intended: start, substitute: sameAction(state.substitute, start) ? null : state.substitute, latched: null, sameRetries: 0 });
}

/**
 * Sync with the applied action at a hook: the current action is the stand-in → unchanged; anything else was applied by
 * the router (start, ladder, down-switch) or the operator → it becomes the intended action and the stand-in is dropped.
 * `latched` (LadderState.latchedAction) catches a ladder switch whose target equals the stand-in (Phi's model unchanged).
 * Only an action serving itself applied is a stand-in: a latch that differs from the applied action (not applied, or
 * the user selected another action) never turns the applied action into one, so serving never "returns" from it.
 */
export function observeApplied(state: ServingState, current: ExactAction | undefined, latched?: ExactAction | null): ServingState {
  if (current === undefined) return state;
  if (latched !== undefined && latched !== null && (state.latched === null || !sameAction(latched, state.latched))) {
    // A latch not seen before (a ladder move, or the task's latch re-seen after the per-request reset): it is the intended
    // action only while serving's own stand-in for it is applied; when it is applied itself, it is the intended action too.
    const standIn = state.substitute !== null && sameAction(current, state.substitute) && !sameAction(current, latched);
    return Object.freeze({ ...state, latched, intended: standIn ? latched : current, substitute: standIn ? current : null, sameRetries: 0 });
  }
  if (state.substitute !== null && sameAction(current, state.substitute)) return state;
  if (state.intended !== null && state.substitute === null && sameAction(current, state.intended)) return state;
  return Object.freeze({ ...state, intended: current, substitute: null, sameRetries: 0 });
}

/** The action the ladder and other router modules reason about: the intended action while a stand-in is applied. */
export function logicalAction(state: ServingState, current: ExactAction): ExactAction;
export function logicalAction(state: ServingState, current: ExactAction | undefined): ExactAction | undefined;
export function logicalAction(state: ServingState, current: ExactAction | undefined): ExactAction | undefined {
  if (current !== undefined && state.substitute !== null && state.intended !== null && sameAction(current, state.substitute)) return state.intended;
  return current;
}

type Availability = "closed" | "probe" | "open";

function availability(b: Breaker | undefined, now: number, params: ServingParams): Availability {
  if (b === undefined || b.state === "closed") return "closed";
  if (b.state === "half_open") return "open"; // a probe is already in flight
  return now - (b.openedAtMs ?? 0) >= params.cooldownMs ? "probe" : "open";
}

/** Health of an action for fallback (`usable`) and for a return probe (`probeable`). */
export function healthOf(state: ServingState, action: ExactAction, now: number, params: ServingParams): { readonly usable: boolean; readonly probeable: boolean; readonly why: string } {
  const gw = availability(state.gateways[action.providerId], now, params);
  const m = availability(state.models[modelKey(action)], now, params);
  if (gw === "open") return { usable: false, probeable: false, why: "gateway_open" };
  if (m === "open") return { usable: false, probeable: false, why: "model_open" };
  if (gw === "probe" || m === "probe") return { usable: false, probeable: true, why: gw === "probe" ? "gateway_cooled" : "model_cooled" };
  return { usable: true, probeable: true, why: "healthy" };
}

const GATEWAY_COUNTED: readonly ServingFailureKind[] = Object.freeze(["gateway_unreachable", "timeout", "deadline"]);

function failBreaker(b: Breaker | undefined, kind: ServingFailureKind, threshold: number, immediate: boolean, now: number): Breaker {
  const cur = b ?? CLOSED;
  if (cur.state !== "closed") {
    // A failed probe (half-open) or a straggler while open: (re-)open for a fresh cooldown.
    return Object.freeze({ state: "open", consecutive: 0, openedAtMs: now, opens: cur.state === "half_open" ? cur.opens + 1 : cur.opens, lastFailure: kind });
  }
  const consecutive = cur.consecutive + 1;
  if (immediate || consecutive >= threshold) return Object.freeze({ state: "open", consecutive: 0, openedAtMs: now, opens: cur.opens + 1, lastFailure: kind });
  return Object.freeze({ ...cur, consecutive, lastFailure: kind });
}

const closeBreaker = (b: Breaker | undefined): Breaker => (b === undefined ? CLOSED : Object.freeze({ ...b, state: "closed", consecutive: 0, openedAtMs: null, streakModels: [], streakUnreachable: false }));

/**
 * Whole-gateway vs model-specific: a gateway breaker opens after `threshold` consecutive gateway-scope failures only when
 * the streak includes a connection-level failure (base URL unreachable) or spans at least two distinct models. Stalls
 * (timeout / deadline) of one model alone stay model-specific, so one slow model never marks every model down.
 */
function failGateway(b: Breaker | undefined, kind: ServingFailureKind, model: string, threshold: number, now: number): Breaker {
  const cur = b ?? CLOSED;
  if (cur.state !== "closed") return failBreaker(cur, kind, threshold, false, now);
  const streakModels = [...new Set([...(cur.streakModels ?? []), model])];
  const streakUnreachable = (cur.streakUnreachable ?? false) || kind === "gateway_unreachable";
  const consecutive = cur.consecutive + 1;
  if (consecutive >= threshold && (streakUnreachable || streakModels.length >= 2)) {
    return Object.freeze({ state: "open", consecutive: 0, openedAtMs: now, opens: cur.opens + 1, lastFailure: kind, streakModels: [], streakUnreachable: false });
  }
  return Object.freeze({ ...cur, consecutive, lastFailure: kind, streakModels, streakUnreachable });
}

/**
 * Health update for one finished call of `action` (always committed, whatever the decision). `forceOpen` (online health,
 * serving-online.ts shouldOpenOnFailRate): this failure opens the model breaker at once, in addition to the
 * consecutive-failure rule.
 */
export function recordOutcome(state: ServingState, action: ExactAction, outcome: ServingOutcome, now: number, params: ServingParams, opts: { readonly forceOpen?: boolean } = {}): ServingState {
  const mk = modelKey(action);
  const pk = action.providerId;
  if (outcome.kind === "not_serving") return state;
  if (outcome.kind === "ok") {
    return Object.freeze({
      ...state,
      models: Object.freeze({ ...state.models, [mk]: closeBreaker(state.models[mk]) }),
      gateways: Object.freeze({ ...state.gateways, [pk]: closeBreaker(state.gateways[pk]) }),
      sameRetries: 0,
      reissues: 0,
    });
  }
  const model = failBreaker(state.models[mk], outcome.failure, params.failureThreshold, DETERMINISTIC_FAILURE_KINDS.includes(outcome.failure) || opts.forceOpen === true, now);
  const gateway = GATEWAY_COUNTED.includes(outcome.failure)
    ? failGateway(state.gateways[pk], outcome.failure, mk, params.gatewayFailureThreshold, now)
    : closeBreaker(state.gateways[pk]); // the provider answered: its gateway is reachable
  return Object.freeze({
    ...state,
    models: Object.freeze({ ...state.models, [mk]: model }),
    gateways: Object.freeze({ ...state.gateways, [pk]: gateway }),
  });
}

export function backoffMs(attempt: number, params: ServingParams): number {
  return Math.min(params.backoffMaxMs, params.backoffBaseMs * 2 ** Math.max(0, attempt - 1));
}

/** Longest provider "try again in N" wait honoured before a same-model retry. */
export const RETRY_HINT_MAX_MS = 10_000;
/** Loop backstop: re-issues per request, whatever successes reset the consecutive cap. */
export const REISSUE_REQUEST_BACKSTOP = 50;

/** Total same-model retry wait per request; once spent, a capacity error fails over without waiting. */
export const REQUEST_WAIT_BUDGET_MS = 30_000;

/**
 * Wait before a same-model retry: the capped exponential backoff, or the provider's hint (≤ RETRY_HINT_MAX_MS and ≤ what
 * is left of the request's wait budget) when longer.
 */
function retryWaitMs(attempt: number, failure: ServingFailure, params: ServingParams, state: ServingState): number {
  const left = Math.max(0, REQUEST_WAIT_BUDGET_MS - (state.requestWaitMs ?? 0));
  return Math.max(backoffMs(attempt, params), Math.min(failure.retryAfterMs ?? 0, RETRY_HINT_MAX_MS, left));
}

const reissueCapped = (state: ServingState, params: ServingParams): boolean =>
  state.reissues >= params.maxReissuesPerRequest || (state.requestReissues ?? 0) >= REISSUE_REQUEST_BACKSTOP;

export interface FallbackChoice {
  readonly entry: ServingCandidate | null;
  readonly crossFamily: boolean;
  /** Every pool entry not chosen before the pick, with the reason (nearest-first order). */
  readonly skipped: readonly { readonly action: string; readonly why: string }[];
  readonly anchorRanked: boolean;
  /** Target window checks (params.v6.switches.targetContextCheck); absent when no gate was given. */
  readonly window?: { readonly checks: readonly TargetWindowCheck[]; readonly pickUnknown: boolean };
  /** Dominated candidates removed before the pick (absent when none was removed or the filter was off). */
  readonly dominance?: DominanceResult;
}

/** One candidate removed by the dominance filter, with its first dominator in preference order. */
export interface DominanceRemoval {
  readonly action: string;
  readonly by: string;
  /**
   * `realized_volume`: both output volumes known (pool-cost realizedPair); `unknown_volume_margin`: either unknown → the
   * dominator's output price must be ≤ UNKNOWN_VOLUME_OUTPUT_FACTOR × the removed entry's.
   */
  readonly basis: "realized_volume" | "unknown_volume_margin";
  /** k(removed → dominator) applied to the context-sized prices (1 within a family). */
  readonly k: number;
  readonly source: string;
}
/** `emptied`: every eligible candidate was dominated (a cycle of pairwise volume sources) → the unfiltered list was used. */
export interface DominanceResult { readonly removed: readonly DominanceRemoval[]; readonly emptied: boolean }
/** Gateway card v2 prices of one model: short tier and the long (request-wide > 272K) tier; long null = unknown. */
export interface DominancePrices { readonly short: PriceTier; readonly long: PriceTier | null }
/**
 * Inputs of the outage-fallback dominance filter: `volumes` (pool-cost realizedPair options), `card` (gateway price card v2
 * prices per `provider/model`; a missing model = unknown prices), `tokenRatio` (token-ratio.ts params; null = k unknown
 * across families).
 */
export interface DominanceInputs {
  readonly volumes: PoolCostOptions;
  readonly card: Readonly<Record<string, DominancePrices>> | null;
  readonly tokenRatio: TokenRatioParams | null;
}
/**
 * With an unknown output volume on either side, the dominator's output price must be at most this fraction of the removed
 * entry's: a 10% margin instead of assuming equal volumes. Chosen over the sub-minimum realized means (< 100 calls) because
 * those exist only in the per-action SWE tables (router:v6-full), not in the v1 table or the pool's τ² values the other arms
 * use; it keeps astra (output $55) removed against sol / luna ($11) on every arm, and no longer lets luna fall to sol on
 * cacheRead alone when neither volume is known.
 */
export const UNKNOWN_VOLUME_OUTPUT_FACTOR = 0.9;
/**
 * Outage fallback: dominance inputs (or a lazy getter); null = outage order with no inputs (prices unknown, nothing removed).
 * `false` = the refusal path's skipped-list call: the pre-dominance order (same family first, at or above then below) and no filter.
 */
export type DominanceCost = DominanceInputs | (() => DominanceInputs) | null | false;
/**
 * Default volume rule: the pool's τ² values, and a same-model effort pair whose volume falls with effort is unknown (as the v6
 * cost guard), so small-n τ² noise (opus@high 204 < opus@medium 248) never makes one effort of a model dominate another.
 */
export const DOMINANCE_VOLUME_DEFAULT: PoolCostOptions = Object.freeze({ requireMonotoneEffortTokens: true });

/**
 * Whether `by` dominates `e`: rank ≥ e's and an expected per-call card cost no higher at every context size and token mix,
 * strictly lower somewhere. Context-sized prices (input, cacheRead, cacheWrite) compare as k × price(by) ≤ price(e), k =
 * k(e's model → by's model) from token-ratio.ts (1 within a family; unknown across families → no dominance). Output compares
 * as volume × output price in each model's own tokens (no k, as the EV gate: it converts context-sized terms only), volume
 * from pool-cost realizedPair (one source per pair); either side unknown → UNKNOWN_VOLUME_OUTPUT_FACTOR margin. Any card
 * price unknown on either side → no dominance.
 * Price tiers: the gateway applies the long tier to the whole request above 272K input tokens, counted in each model's own
 * units, and the context is not known here. So the comparison must hold on every tier pairing that can occur: short/short
 * and long/long within a family (same tokenizer, same threshold); across families also short/long and long/short (k moves
 * one side across the threshold first). An unknown long tier on either side → no dominance. (Short-tier-only dominance is
 * wrong on the pinned card: luna is below opus per token on short, but its long-tier cacheRead × 0.5974 exceeds opus's.)
 */
export function dominates(pool: readonly ServingCandidate[], e: ServingCandidate & { rank: number }, by: ServingCandidate & { rank: number }, inputs: DominanceInputs): Omit<DominanceRemoval, "action" | "by"> | null {
  if (by.rank < e.rank || inputs.card === null) return null;
  const pe = inputs.card[modelKey(e.action)], pb = inputs.card[modelKey(by.action)];
  if (pe === undefined || pb === undefined || pe.long === null || pb.long === null) return null;
  const sameFamily = e.family === by.family;
  const k = sameFamily ? 1 : inputs.tokenRatio === null ? null : tokenRatioK(inputs.tokenRatio, modelKey(e.action), modelKey(by.action)).k;
  if (k === null) return null;
  // realizedPair reads only action + outputTokensPerCall of the entries (structurally a ServingCandidate).
  const v = realizedPair(pool as unknown as ActionPool, e.action, by.action, inputs.volumes);
  const known = v.current !== null && v.proposal !== null;
  const tiers: readonly (readonly [PriceTier, PriceTier])[] = sameFamily ? [[pe.short, pb.short], [pe.long, pb.long]]
    : [[pe.short, pb.short], [pe.short, pb.long], [pe.long, pb.short], [pe.long, pb.long]];
  for (const [te, tb] of tiers) {
    const pairs: readonly (readonly [number, number])[] = [
      [k * tb.input, te.input], [k * tb.cacheRead, te.cacheRead], [k * tb.cacheWrite, te.cacheWrite],
      known ? [v.proposal! * tb.output, v.current! * te.output] : [tb.output, UNKNOWN_VOLUME_OUTPUT_FACTOR * te.output],
    ];
    if (!pairs.every(([b, a]) => b <= a) || !pairs.some(([b, a]) => b < a)) return null;
  }
  return { basis: known ? "realized_volume" : "unknown_volume_margin", k, source: v.source };
}

const VERDICT_ORDER: Readonly<Record<TargetWindowVerdict, number>> = Object.freeze({ fits: 2, unknown: 1, exceeds: 0 });

/**
 * Whether `d` may remove `u` as far as the target window is concerned (`checkOf`, the window gate; absent → always): d's
 * verdict at least as good, and when both are `unknown` (the serving rule then prefers the larger window) d's window known
 * and at least u's (an unknown u window counts as the smallest).
 */
function windowEligible(checkOf: ((a: ExactAction) => TargetWindowCheck) | undefined, d: ExactAction, u: ExactAction): boolean {
  if (checkOf === undefined) return true;
  const cd = checkOf(d), cu = checkOf(u);
  if (VERDICT_ORDER[cd.verdict] !== VERDICT_ORDER[cu.verdict]) return VERDICT_ORDER[cd.verdict] > VERDICT_ORDER[cu.verdict];
  if (cd.verdict !== "unknown") return true;
  return cd.window !== null && (cu.window === null || cd.window >= cu.window);
}

/**
 * Remove every candidate dominated by another eligible candidate (dominates; windowEligible). Order is kept. Every candidate
 * dominated → the input list (`emptied`).
 */
function dominanceFilter<T extends { readonly e: ServingCandidate & { rank: number } }>(pool: readonly ServingCandidate[], usable: readonly T[], opts: DominanceInputs, checkOf?: (a: ExactAction) => TargetWindowCheck): { readonly kept: readonly T[]; readonly result: DominanceResult | undefined } {
  const removed: DominanceRemoval[] = [];
  const kept = usable.filter((u) => {
    for (const d of usable) {
      if (d === u || !windowEligible(checkOf, d.e.action, u.e.action)) continue;
      const why = dominates(pool, u.e, d.e, opts);
      if (why !== null) { removed.push({ action: formatAction(u.e.action), by: formatAction(d.e.action), ...why }); return false; }
    }
    return true;
  });
  if (removed.length === 0) return { kept: usable, result: undefined };
  return kept.length === 0 ? { kept: usable, result: { removed, emptied: true } } : { kept, result: { removed, emptied: false } };
}

/** Serving-health field of the dominance filter (only when it removed something, so other rows are unchanged). */
function dominanceHealth(d: DominanceResult | undefined): Record<string, ServingJsonValue> {
  return d === undefined ? {} : { dominance: { removed: d.removed.map((r) => ({ ...r })), emptied: d.emptied, ...(d.emptied ? { reason: "dominance_filter_empty" } : {}) } };
}

/** Serving-health field of the target window checks (only with a gate, so other rows are unchanged). */
function windowHealth(w: FallbackChoice["window"]): Record<string, ServingJsonValue> {
  return w === undefined ? {} : { targetWindow: { checks: w.checks.map((c) => ({ ...c })), pickUnknown: w.pickUnknown, ...(w.pickUnknown ? { reason: "target_window_unknown" } : {}) } };
}

/**
 * Nearest healthy pool entry relative to `anchor` (the intended action): same family first, then (switch on) other
 * families; within a family equal-or-higher rank (nearest first, then list order), then lower (nearest first).
 * Entries of the anchor's or a failed (provider, model), unranked entries and unhealthy entries are skipped.
 * `scorer` (online health): inside one rank band the entries are reordered by ascending P(bad) (stable, so ties keep
 * the order above). Above the anchor's rank a band spans `rankBand` from its nearest entry (every member is at least
 * the intended rank); below it only equal ranks share a band, so health never picks a lower rank over a higher one.
 * `keepAnchor` (an out-of-pool action mapped onto `anchor`, another deployment): the anchor's model is a candidate too,
 * the anchor entry first among equal ranks.
 * `gate` (target window check): every usable entry is checked in that order; the first known fit wins, else the largest-
 * window unknown one (target-window.ts pickServingTarget); a known overflow is skipped (`target_window_exceeded`).
 * `dominance`: outage order — the nearest rank at or above the anchor's, then below it, nearest first; the anchor's family
 * breaks rank ties (online-health bands reorder within a band) — after removing dominated usable entries (dominanceFilter;
 * logged in `dominance`, not in `skipped`). `false`: the refusal path's skipped list — the older order (same family at or
 * above then below, then other families) and no filter.
 */
export function selectFallback(
  pool: readonly ServingCandidate[], anchor: ExactAction, state: ServingState, now: number, params: ServingParams, exclude: readonly ExactAction[] = [], scorer?: BandScorer, keepAnchor = false, gate?: TargetWindowGate, dominance: DominanceCost = null,
): FallbackChoice {
  const anchorEntry = pool.find((e) => sameAction(e.action, anchor));
  if (anchorEntry === undefined || anchorEntry.rank === null) return { entry: null, crossFamily: false, skipped: [], anchorRanked: false };
  const r = anchorEntry.rank;
  const excluded = new Set([...(keepAnchor ? [] : [modelKey(anchor)]), ...exclude.map(modelKey)]);
  const first = (e: ServingCandidate) => (keepAnchor && e === anchorEntry ? 0 : 1);
  const order = (es: readonly (ServingCandidate & { rank: number })[]) => [
    ...es.filter((e) => e.rank >= r).sort((a, b) => a.rank - b.rank || first(a) - first(b) || pool.indexOf(a) - pool.indexOf(b)),
    ...es.filter((e) => e.rank < r).sort((a, b) => b.rank - a.rank || pool.indexOf(a) - pool.indexOf(b)),
  ];
  const ranked = pool.filter((e): e is ServingCandidate & { rank: number } => e.rank !== null);
  const banded = (es: readonly (ServingCandidate & { rank: number })[]) => (scorer === undefined ? es : rerankBands(es, r, scorer, excluded));
  const same = banded(order(ranked.filter((e) => e.family === anchorEntry.family)));
  const other = banded(order(ranked.filter((e) => e.family !== anchorEntry.family)));
  const fam = (e: ServingCandidate) => (e.family === anchorEntry.family ? 0 : 1);
  // Cross-family off: only the family is eligible, so its order (and online-health bands) is exactly `same`; the other
  // families follow only to be logged as skipped.
  const nearest = !params.allowCrossFamilyFallback ? same : banded([
    ...ranked.filter((e) => e.rank >= r).sort((a, b) => a.rank - b.rank || first(a) - first(b) || fam(a) - fam(b) || pool.indexOf(a) - pool.indexOf(b)),
    ...ranked.filter((e) => e.rank < r).sort((a, b) => b.rank - a.rank || fam(a) - fam(b) || pool.indexOf(a) - pool.indexOf(b)),
  ]);
  const groups: readonly (readonly [readonly (ServingCandidate & { rank: number })[], boolean | null])[] =
    dominance === false || !params.allowCrossFamilyFallback ? [[same, false], [other, true]] : [[nearest, null]];
  // `at`: position in the preference order, so `skipped` keeps its meaning (entries passed over before the pick).
  const skippedAt: { readonly at: number; readonly s: { action: string; why: string } }[] = [];
  const usable: { readonly e: ServingCandidate & { rank: number }; readonly cross: boolean; readonly at: number }[] = [];
  let at = 0;
  for (const [group, groupCross] of groups) {
    for (const e of group) {
      const cross = groupCross ?? e.family !== anchorEntry.family;
      at += 1;
      if (excluded.has(modelKey(e.action))) { if (!sameAction(e.action, anchor)) skippedAt.push({ at, s: { action: formatAction(e.action), why: "failed_model" } }); continue; }
      if (cross && !params.allowCrossFamilyFallback) { skippedAt.push({ at, s: { action: formatAction(e.action), why: "cross_family_disallowed" } }); continue; }
      const h = healthOf(state, e.action, now, params);
      if (!h.usable) { skippedAt.push({ at, s: { action: formatAction(e.action), why: h.why } }); continue; }
      usable.push({ e, cross, at });
    }
  }
  const checked = new Map<string, TargetWindowCheck>();
  const gated: TargetWindowGate | undefined = gate === undefined ? undefined : (t) => {
    const k = formatAction(t);
    if (!checked.has(k)) checked.set(k, gate(t));
    return checked.get(k)!;
  };
  const opts = dominance === false || dominance === null ? null : typeof dominance === "function" ? (usable.length > 1 ? dominance() : null) : dominance;
  const dom = opts === null ? { kept: usable, result: undefined } : dominanceFilter(pool, usable, opts, gated);
  const domRow = dom.result === undefined ? {} : { dominance: dom.result };
  if (gated === undefined) {
    const p = dom.kept[0];
    const skipped = skippedAt.filter((x) => p === undefined || x.at < p.at).map((x) => x.s);
    return p === undefined ? { entry: null, crossFamily: false, skipped, anchorRanked: true, ...domRow } : { entry: p.e, crossFamily: p.cross, skipped, anchorRanked: true, ...domRow };
  }
  const skipped = skippedAt.map((x) => x.s);
  const w = pickServingTarget(gated, dom.kept, (u) => u.e.action);
  w.checks.forEach((c, i) => { if (dom.kept[i] !== w.pick && c.verdict !== "fits") skipped.push({ action: c.target, why: c.verdict === "exceeds" ? "target_window_exceeded" : "target_window_unknown" }); });
  const window = { checks: w.checks, pickUnknown: w.windowUnknown };
  return w.pick === null ? { entry: null, crossFamily: false, skipped, anchorRanked: true, window, ...domRow } : { entry: w.pick.e, crossFamily: w.pick.cross, skipped, anchorRanked: true, window, ...domRow };
}

/** Reorder each rank band of a nearest-first list by ascending score (excluded models are left in place, unscored). */
function rerankBands<T extends ServingCandidate & { rank: number }>(es: readonly T[], anchorRank: number, scorer: BandScorer, excluded: ReadonlySet<string>): T[] {
  const out: T[] = [];
  let i = 0;
  while (i < es.length) {
    const head = es[i]!;
    if (excluded.has(modelKey(head.action))) { out.push(head); i += 1; continue; } // a failed / anchor model never heads a band
    const upper = head.rank >= anchorRank;
    let j = i + 1;
    while (j < es.length && (es[j]!.rank >= anchorRank) === upper && (upper ? es[j]!.rank - head.rank <= scorer.rankBand : es[j]!.rank === head.rank)) j += 1;
    const band = es.slice(i, j);
    if (band.length > 1) {
      const scored = band.map((e, k) => ({ e, k, s: excluded.has(modelKey(e.action)) ? Number.POSITIVE_INFINITY : scorer.score(e.action) }));
      scored.sort((x, y) => x.s - y.s || x.k - y.k);
      out.push(...scored.map((x) => x.e));
    } else {
      out.push(...band);
    }
    i = j;
  }
  return out;
}

function healthSummary(state: ServingState, extra: Record<string, ServingJsonValue> = {}): Record<string, ServingJsonValue> {
  const b = (x: Breaker) => ({ state: x.state, consecutive: x.consecutive, opens: x.opens, lastFailure: x.lastFailure });
  return {
    models: Object.fromEntries(Object.entries(state.models).map(([k, v]) => [k, b(v)])),
    gateways: Object.fromEntries(Object.entries(state.gateways).map(([k, v]) => [k, b(v)])),
    reissues: state.reissues,
    ...extra,
  };
}

export function allUnhealthyMessage(from: ExactAction, intended: ExactAction, gatewayDown: boolean, why: string, failure: ServingFailure | null, tried: readonly string[]): string {
  const cause = gatewayDown
    ? `the ${from.providerId} gateway is unreachable`
    : why === "reissue_cap" ? "the retry budget is spent" : why === "intended_unranked" ? `${formatAction(intended)} is not a ranked params.pool entry, so no alternative is named` : "no healthy alternative model is available";
  const err = failure === null ? "" : ` Last error (${failure.failure}): ${failure.detail}`;
  const triedText = tried.length === 0 ? "" : ` Unavailable: ${tried.join(", ")}.`;
  return `Router serving: ${formatAction(from)} failed and ${cause}.${err}${triedText} The task stopped here; retry later or switch models with /model.`;
}

/**
 * Decision after a failed call of `failed` (health already updated with recordOutcome). Pure: commit the result with
 * commitDecision once the action is applied (or immediately for retry_same / all_unhealthy).
 */
export function decideOnFailure(
  state: ServingState, failed: ExactAction, failure: ServingFailure, now: number, pool: readonly ServingCandidate[] | undefined, params: ServingParams, scorer?: BandScorer, servedNames?: ServedNames, gate?: TargetWindowGate, dominance: DominanceCost = null,
): OutageDecision {
  const intended = logicalAction(state, failed);
  if (reissueCapped(state, params)) {
    return { reason: "all_unhealthy", from: failed, intended, gatewayDown: false, why: "reissue_cap", failure,
      message: allUnhealthyMessage(failed, intended, false, "reissue_cap", failure, []), health: healthSummary(state) };
  }
  const h = healthOf(state, failed, now, params);
  if (h.usable) {
    // Wait budget spent: a capacity error fails over at once when a healthy alternative exists (else the plain retry).
    if (failure.failure === "capacity" && (state.requestWaitMs ?? 0) >= REQUEST_WAIT_BUDGET_MS) {
      const fb = fallbackFor(state, failed, intended, failure, now, pool ?? [], params, true, scorer, servedNames, gate, dominance);
      if (fb.reason === "fallback_outage") return { ...fb, health: { ...fb.health, waitBudgetSpent: true } };
    }
    const attempt = state.sameRetries + 1;
    return { reason: "retry_same", from: failed, to: failed, attempt, backoffMs: retryWaitMs(attempt, failure, params, state), failure, health: healthSummary(state) };
  }
  return fallbackFor(state, failed, intended, failure, now, pool ?? [], params, true, scorer, servedNames, gate, dominance);
}

/** Model-line form of a served name: version suffixes dropped (claude-opus-5-5 / claude-opus-5 → claude-opus). */
function modelLine(name: string): string {
  let n = name.toLowerCase();
  for (let prev = ""; prev !== n;) { prev = n; n = n.replace(/[-.](v?\d+(:\d+)?)$/, ""); }
  return n;
}

/** Comparable served name: deployment date / `-v1:0` suffixes dropped. */
const servedKey = (name: string): string => name.toLowerCase().replace(/-v\d+(:\d+)?$/, "").replace(/-\d{8}$/, "");

export interface PoolAnchor {
  readonly entry: ServingCandidate & { readonly rank: number };
  /** `served_model`: same served model name; `model_line`: same model line (another version). */
  readonly via: "served_model" | "model_line";
  /** Same provider and served model: the same deployment, so the anchor's model is no fallback candidate. */
  readonly sameServed: boolean;
}

/**
 * Pool anchor for an action outside the ranked pool (e.g. a gateway alias claude-opus-5): the ranked entry of the
 * same served model (gateway card servedBy, else PoolEntry.modelName, else the model id), else of the same model line.
 * When the action's own provider has ranked entries (e.g. exowatt-1m, the 1M-window route) only those are candidates, so
 * an action is never mapped onto another provider's smaller window. Ties: same provider first, then pool order; within
 * the matched model the same effort, else the nearest effort (ties: the higher).
 * Null = the action is ranked, or nothing matches (today's `intended_unranked`).
 */
export function poolAnchorFor(pool: readonly ServingCandidate[], action: ExactAction, servedNames: ServedNames): PoolAnchor | null {
  const all = pool.filter((e): e is ServingCandidate & { rank: number } => e.rank !== null);
  if (all.some((e) => sameAction(e.action, action))) return null;
  const sameProvider = all.filter((e) => e.action.providerId === action.providerId);
  const ranked = sameProvider.length > 0 ? sameProvider : all;
  const effortIdx = (e: ExactAction["effort"]) => EFFORT_LEVELS.indexOf(e);
  const effortGap = (e: ServingCandidate) => Math.abs(effortIdx(e.action.effort) - effortIdx(action.effort));
  const nameOf = (a: ExactAction, e?: ServingCandidate) => servedKey(servedNames[modelKey(a)] ?? e?.modelName ?? a.modelId);
  const own = nameOf(action, pool.find((e) => modelKey(e.action) === modelKey(action)));
  const pick = (via: PoolAnchor["via"], match: (n: string) => boolean): PoolAnchor | null => {
    const hits = ranked.filter((e) => match(nameOf(e.action, e)));
    if (hits.length === 0) return null;
    const best = [...hits].sort((x, y) => Number(y.action.providerId === action.providerId) - Number(x.action.providerId === action.providerId) || pool.indexOf(x) - pool.indexOf(y))[0]!;
    const sameModel = hits.filter((e) => modelKey(e.action) === modelKey(best.action));
    const entry = [...sameModel].sort((x, y) => effortGap(x) - effortGap(y) || effortIdx(y.action.effort) - effortIdx(x.action.effort) || pool.indexOf(x) - pool.indexOf(y))[0]!;
    return { entry, via, sameServed: via === "served_model" && entry.action.providerId === action.providerId };
  };
  return pick("served_model", (n) => n === own) ?? pick("model_line", (n) => modelLine(n) === modelLine(own));
}

function fallbackFor(
  state: ServingState, from: ExactAction, intended: ExactAction, failure: ServingFailure | null, now: number, pool: readonly ServingCandidate[], params: ServingParams, reissue: boolean, scorer?: BandScorer, servedNames?: ServedNames, gate?: TargetWindowGate, dominance: DominanceCost = null,
): OutageDecision {
  const mapped = servedNames === undefined ? null : poolAnchorFor(pool, intended, servedNames);
  const anchor = mapped?.entry.action ?? intended;
  const choice = selectFallback(withoutRefused(pool, anchor, state.refusedFamilies ?? [], state.refusedModels ?? []), anchor, state, now, params, [from], scorer, mapped !== null && !mapped.sameServed, gate, dominance);
  const anchorRow: Record<string, ServingJsonValue> = mapped === null ? {} : { poolAnchor: { action: formatAction(mapped.entry.action), via: mapped.via, sameServed: mapped.sameServed } };
  if (choice.entry !== null) {
    return { reason: "fallback_outage", from, to: choice.entry.action, intended, crossFamily: choice.crossFamily, failure, reissue,
      health: healthSummary(state, { skipped: choice.skipped.map((s) => ({ ...s })), crossFamilyAllowed: params.allowCrossFamilyFallback, ...anchorRow, ...windowHealth(choice.window), ...dominanceHealth(choice.dominance) }) };
  }
  const gw = state.gateways[from.providerId];
  const gatewayDown = gw !== undefined && gw.state !== "closed";
  const why = choice.anchorRanked ? "no_healthy_candidate" : "intended_unranked";
  const tried = [formatAction(from), ...choice.skipped.filter((s) => s.why !== "cross_family_disallowed").map((s) => s.action)];
  return { reason: "all_unhealthy", from, intended, gatewayDown, why, failure,
    message: allUnhealthyMessage(from, intended, gatewayDown, why, failure, tried),
    health: healthSummary(state, { skipped: choice.skipped.map((s) => ({ ...s })), crossFamilyAllowed: params.allowCrossFamilyFallback, ...anchorRow, ...windowHealth(choice.window), ...dominanceHealth(choice.dominance) }) };
}

/**
 * Decision at a quiescent boundary (tool batch settled, or a new user turn), before the next model call:
 *  - a stand-in is applied and the intended action may be probed again → fallback_return;
 *  - the intended action itself is applied but its breaker (or gateway) is open → fallback_outage (no re-issue: nothing
 *    failed in this call; the stand-in is applied before the call is made);
 *  - otherwise null.
 * Call observeApplied first. `gate` (target window check): a return is a proposal, so it waits (null) unless the intended
 * action is known to fit; a pre-call stand-in follows the serving rule (selectFallback).
 */
export function decideAtBoundary(
  state: ServingState, current: ExactAction, now: number, pool: readonly ServingCandidate[] | undefined, params: ServingParams, scorer?: BandScorer, servedNames?: ServedNames, gate?: TargetWindowGate, dominance: DominanceCost = null,
): OutageDecision | null {
  // Sticky: never return to an intended action that refused in this task (the declined content is still in context).
  const intendedRefused = state.intended !== null && refusedScopeOf(state, pool ?? [], state.intended) !== null;
  if (!intendedRefused && state.substitute !== null && state.intended !== null && sameAction(current, state.substitute)) {
    const h = healthOf(state, state.intended, now, params);
    if (!h.usable && !h.probeable) return null;
    const w = gate?.(state.intended);
    if (w !== undefined && w.verdict !== "fits") return null;
    return { reason: "fallback_return", from: current, to: state.intended, probe: !h.usable, health: healthSummary(state, { intendedHealth: h.why, ...(w === undefined ? {} : windowHealth({ checks: [w], pickUnknown: false })) }) };
  }
  const h = healthOf(state, current, now, params);
  if (h.usable || h.probeable) return null; // a cooled-down intended action is called as its own probe
  const last = state.models[modelKey(current)]?.lastFailure ?? state.gateways[current.providerId]?.lastFailure ?? null;
  const failure: ServingFailure | null = last === null ? null : { kind: "failure", failure: last, scope: GATEWAY_COUNTED.includes(last) && state.gateways[current.providerId]?.state !== "closed" ? "gateway" : "model", detail: `breaker ${h.why}` };
  return fallbackFor(state, current, logicalAction(state, current), failure, now, pool ?? [], params, false, scorer, servedNames, gate, dominance);
}

/** Family of an action from the pool: its exact entry, else any entry of the same (provider, model); null = not pooled. */
export function familyOf(pool: readonly ServingCandidate[], action: ExactAction): string | null {
  return (pool.find((e) => sameAction(e.action, action)) ?? pool.find((e) => modelKey(e.action) === modelKey(action)))?.family ?? null;
}

/** The pool without excluded families / models (the anchor entry is kept so ranks stay anchored). */
function withoutRefused(pool: readonly ServingCandidate[], anchor: ExactAction, families: readonly string[], models: readonly string[]): readonly ServingCandidate[] {
  return families.length === 0 && models.length === 0 ? pool : pool.filter((e) => sameAction(e.action, anchor) || (!families.includes(e.family) && !models.includes(modelKey(e.action))));
}

/** Why `action` is excluded in the current task (`model` before `family`), or null. */
function refusedScopeOf(state: ServingState, pool: readonly ServingCandidate[], action: ExactAction): RefusalScope | null {
  if ((state.refusedModels ?? []).includes(modelKey(action))) return "model";
  const fam = familyOf(pool, action);
  return fam !== null && (state.refusedFamilies ?? []).includes(fam) ? "family" : null;
}

/** Drop the task's refusal exclusions (a new task or a compaction: the declined content may be gone from context). */
export function clearRefusals(state: ServingState): ServingState {
  if ((state.refusedFamilies ?? []).length === 0 && (state.refusedModels ?? []).length === 0) return state;
  const { refusedFamilies: _f, refusedModels: _m, ...rest } = state;
  return Object.freeze(rest);
}

export function refusalExhaustedMessage(from: ExactAction, why: RefusalExhaustedWhy, tried: readonly string[]): string {
  const cause = why === "reissue_cap" ? "the retry budget is spent"
    : why === "refused_unranked" ? `${formatAction(from)} is not a ranked params.pool entry, so no alternative is named`
    : "no other ranked action outside the refused model / family is available";
  const triedText = tried.length === 0 ? "" : ` Unavailable: ${tried.join(", ")}.`;
  return `Router serving: the provider declined the request on ${formatAction(from)} (content policy / safety refusal) and ${cause}.${triedText} The task stopped here; edit the request or switch models with /model.`;
}

const blendedPrice = (e: ServingCandidate | undefined): number => (e?.priceIn == null || e.priceOut == null ? Number.POSITIVE_INFINITY : e.priceIn + e.priceOut);
const entryOf = (pool: readonly ServingCandidate[], a: ExactAction): ServingCandidate | undefined => pool.find((e) => sameAction(e.action, a)) ?? pool.find((e) => modelKey(e.action) === modelKey(a));

/** to / from gateway-card price ratios ("unknown" when either price is missing). */
function priceRatio(pool: readonly ServingCandidate[], from: ExactAction, to: ExactAction): Record<string, ServingJsonValue> {
  const f = entryOf(pool, from), t = entryOf(pool, to);
  const r = (a: number | null | undefined, b: number | null | undefined): ServingJsonValue => (a == null || b == null || b === 0 ? "unknown" : Math.round((a / b) * 1000) / 1000);
  return { in: r(t?.priceIn, f?.priceIn), out: r(t?.priceOut, f?.priceOut) };
}

/**
 * The task's exclusions after a refusal of `from`: its family (family scope) or its (provider, model) (model scope). An
 * unpooled action (family null) excludes its model, the narrowest scope that is known.
 */
function refusalExclusions(state: ServingState, from: ExactAction, family: string | null, scope: RefusalScope): { readonly excludedFamilies: readonly string[]; readonly excludedModels: readonly string[] } {
  return {
    excludedFamilies: [...new Set([...(state.refusedFamilies ?? []), ...(scope === "family" && family !== null ? [family] : [])])],
    excludedModels: [...new Set([...(state.refusedModels ?? []), ...(scope === "model" || family === null ? [modelKey(from)] : [])])],
  };
}

function refusalDecision(
  state: ServingState, from: ExactAction, refusedFamily: string, scope: RefusalScope, refusal: { readonly detail: string } | null, reissue: boolean, now: number, pool: readonly ServingCandidate[], params: ServingParams, scorer?: BandScorer, gate?: TargetWindowGate,
): RefusalDecision {
  const intended = logicalAction(state, from);
  const { excludedFamilies, excludedModels } = refusalExclusions(state, from, refusedFamily, scope);
  const ranked = (a: ExactAction) => pool.some((e) => sameAction(e.action, a) && e.rank !== null);
  const anchor = ranked(intended) ? intended : from;
  const info = { detail: refusal?.detail ?? null, family: refusedFamily, scope, excludedFamilies: [...excludedFamilies], excludedModels: [...excludedModels] };
  if (!ranked(anchor)) {
    return { reason: "refusal_exhausted", from, intended, refusedFamily, why: "refused_unranked", excludedFamilies, excludedModels, refusal, message: refusalExhaustedMessage(from, "refused_unranked", []), health: healthSummary(state, { refusal: info }) };
  }
  const usablePool = withoutRefused(pool, anchor, excludedFamilies, excludedModels);
  // Skipped / unhealthy candidates for the row and the exhausted message (outage order); the pick itself is below.
  const choice = selectFallback(usablePool, anchor, state, now, { ...params, allowCrossFamilyFallback: true }, [from], scorer, false, undefined, false);
  const anchorRank = pool.find((e) => sameAction(e.action, anchor))!.rank!;
  const blocked = new Set([modelKey(anchor), modelKey(from)]);
  const eligible = usablePool.filter((e): e is ServingCandidate & { rank: number } =>
    e.rank !== null && !blocked.has(modelKey(e.action)) && healthOf(state, e.action, now, params).usable);
  const idx = (e: ServingCandidate) => usablePool.indexOf(e);
  // At or above the intended rank: cheapest (no upper cap), ties nearest rank, then pool order.
  const above = eligible.filter((e) => e.rank >= anchorRank)
    .sort((a, b) => blendedPrice(a) - blendedPrice(b) || a.rank - b.rank || idx(a) - idx(b));
  // None: the strongest entry below, any family, ties cheapest, then pool order.
  const below = eligible.filter((e) => e.rank < anchorRank)
    .sort((a, b) => b.rank - a.rank || blendedPrice(a) - blendedPrice(b) || idx(a) - idx(b));
  // Target window gate: same preference order; first known fit, else the largest-window unknown (pickServingTarget).
  const w = gate === undefined ? null : pickServingTarget(gate, [...above, ...below], (e) => e.action);
  const pick = w === null ? above[0] ?? below[0] ?? null : w.pick;
  const pickedBy = w === null ? (above.length > 0 ? "cheapest_at_or_above" : pick === null ? "none" : "highest_below")
    : pick === null ? "none" : above.includes(pick) ? "cheapest_at_or_above" : "highest_below";
  const health = healthSummary(state, { refusal: info, skipped: choice.skipped.map((x) => ({ ...x })), pickedBy,
    ...(w === null ? {} : windowHealth({ checks: w.checks, pickUnknown: w.windowUnknown })) });
  if (pick !== null) {
    return { reason: "fallback_refusal", from, to: pick.action, intended, refusedFamily, scope, excludedFamilies, excludedModels, refusal, reissue,
      health: { ...health, priceRatio: priceRatio(pool, from, pick.action) } };
  }
  const tried = choice.skipped.filter((x) => x.why !== "failed_model").map((x) => `${x.action} (${x.why})`);
  return { reason: "refusal_exhausted", from, intended, refusedFamily, why: "no_other_family_candidate", excludedFamilies, excludedModels, refusal, message: refusalExhaustedMessage(from, "no_other_family_candidate", tried), health };
}

/**
 * Decision after a provider refusal of `refused` (switch servingRefusalFallback). `scope`: what the refusal excludes
 * (serving-errors.ts detectProviderRefusal). Health is not updated (recordOutcome ignores not-serving outcomes). Commit
 * with commitDecision once the switch is applied.
 */
export function decideOnRefusal(state: ServingState, refused: ExactAction, refusal: ServingRefusal, now: number, pool: readonly ServingCandidate[] | undefined, params: ServingParams, scorer?: BandScorer, scope: RefusalScope = "family", gate?: TargetWindowGate): RefusalDecision {
  const p = pool ?? [];
  const family = familyOf(p, refused);
  const detail = { detail: refusal.detail };
  const intended = logicalAction(state, refused);
  if (family === null) {
    return { reason: "refusal_exhausted", from: refused, intended, refusedFamily: null, why: "refused_unranked", ...refusalExclusions(state, refused, null, scope), refusal: detail,
      message: refusalExhaustedMessage(refused, "refused_unranked", []), health: healthSummary(state, { refusal: { detail: detail.detail, family: null, scope } }) };
  }
  if (reissueCapped(state, params)) {
    return { reason: "refusal_exhausted", from: refused, intended, refusedFamily: family, why: "reissue_cap", ...refusalExclusions(state, refused, family, scope), refusal: detail,
      message: refusalExhaustedMessage(refused, "reissue_cap", []), health: healthSummary(state, { refusal: { detail: detail.detail, family, scope } }) };
  }
  return refusalDecision(state, refused, family, scope, detail, true, now, p, params, scorer, gate);
}

/**
 * Pre-call check at a quiescent boundary, before decideAtBoundary (call observeApplied first): the applied action is
 * excluded in the current task (a ladder move into a refused model / family) → `fallback_refusal` (no re-issue: nothing
 * failed), or `refusal_exhausted` (the call goes ahead); otherwise null. Always null with no refusal in the task.
 */
export function decideRefusedAtBoundary(state: ServingState, current: ExactAction, now: number, pool: readonly ServingCandidate[] | undefined, params: ServingParams, scorer?: BandScorer, gate?: TargetWindowGate): RefusalDecision | null {
  const p = pool ?? [];
  const scope = refusedScopeOf(state, p, current);
  const fam = familyOf(p, current);
  return scope === null || fam === null ? null : refusalDecision(state, current, fam, scope, null, false, now, p, params, scorer, gate);
}

const exclusionFields = (d: { readonly excludedFamilies: readonly string[]; readonly excludedModels: readonly string[] }) =>
  ({ ...(d.excludedFamilies.length > 0 ? { refusedFamilies: [...d.excludedFamilies] } : {}), ...(d.excludedModels.length > 0 ? { refusedModels: [...d.excludedModels] } : {}) });

/** Commit a decision. `applied` = the native switch succeeded (always true for retry_same / all_unhealthy / refusal_exhausted). */
export function commitDecision(state: ServingState, d: ServingDecision, applied: boolean, now: number, params: ServingParams): ServingState {
  switch (d.reason) {
    case "retry_same":
      return Object.freeze({ ...state, reissues: state.reissues + 1, requestReissues: (state.requestReissues ?? 0) + 1, requestWaitMs: (state.requestWaitMs ?? 0) + d.backoffMs, sameRetries: state.sameRetries + 1 });
    case "all_unhealthy":
      return state;
    case "fallback_outage":
      if (!applied) return state;
      return Object.freeze({ ...state, intended: d.intended, substitute: sameAction(d.to, d.intended) ? null : d.to, sameRetries: 0, reissues: state.reissues + (d.reissue ? 1 : 0), requestReissues: (state.requestReissues ?? 0) + (d.reissue ? 1 : 0) });
    case "fallback_refusal": {
      // The refused target stays excluded whether or not the switch applied: the declined content is in context either way.
      const excl = exclusionFields(d);
      if (!applied) return Object.freeze({ ...state, ...excl });
      return Object.freeze({ ...state, ...excl, intended: d.intended, substitute: sameAction(d.to, d.intended) ? null : d.to, sameRetries: 0, reissues: state.reissues + (d.reissue ? 1 : 0), requestReissues: (state.requestReissues ?? 0) + (d.reissue ? 1 : 0) });
    }
    case "refusal_exhausted":
      // Nothing to switch to, but the refused target stays excluded for the task (a later boundary or outage never re-enters it).
      return Object.freeze({ ...state, ...exclusionFields(d) });
    case "fallback_return":
      // A probe return does not mark the breaker: the probe is in flight only once its call starts (startServingCall), so a
      // run that ends right after the return leaves the intended action probeable.
      if (!applied) return state;
      return Object.freeze({ ...state, intended: d.to, substitute: null, sameRetries: 0 });
  }
}

/** Which breakers of an action a call marked as its half-open probe (startServingCall). */
export interface ProbeMark {
  readonly model: boolean;
  readonly gateway: boolean;
}

/**
 * A provider call of `action` starts: each of its breakers (model, gateway) that allows a probe is marked half-open (the
 * probe is in flight; no other call probes it). recordOutcome settles it; a call without a serving outcome releases it.
 */
export function startServingCall(state: ServingState, action: ExactAction, now: number, params: ServingParams): { readonly state: ServingState; readonly probe: ProbeMark | null } {
  const mk = modelKey(action);
  const m = availability(state.models[mk], now, params) === "probe";
  const g = availability(state.gateways[action.providerId], now, params) === "probe";
  if (!m && !g) return { state, probe: null };
  const half = (b: Breaker): Breaker => Object.freeze({ ...b, state: "half_open" as const });
  return {
    state: Object.freeze({
      ...state,
      models: m ? Object.freeze({ ...state.models, [mk]: half(state.models[mk]!) }) : state.models,
      gateways: g ? Object.freeze({ ...state.gateways, [action.providerId]: half(state.gateways[action.providerId]!) }) : state.gateways,
    }),
    probe: { model: m, gateway: g },
  };
}

/**
 * The probe call of `action` ended without a serving outcome (user abort, refusal, context overflow: recordOutcome leaves
 * health alone) or never settled: the breakers it marked go back to open with their original open time, so the action is
 * probeable again rather than unavailable for ever.
 */
export function releaseProbe(state: ServingState, action: ExactAction, probe: ProbeMark): ServingState {
  const mk = modelKey(action);
  const back = (b: Breaker | undefined, marked: boolean): Breaker | undefined => (marked && b?.state === "half_open" ? Object.freeze({ ...b, state: "open" as const }) : b);
  const m = back(state.models[mk], probe.model);
  const g = back(state.gateways[action.providerId], probe.gateway);
  if (m === state.models[mk] && g === state.gateways[action.providerId]) return state;
  return Object.freeze({
    ...state,
    models: m === undefined ? state.models : Object.freeze({ ...state.models, [mk]: m }),
    gateways: g === undefined ? state.gateways : Object.freeze({ ...state.gateways, [action.providerId]: g }),
  });
}

export interface ServingNote {
  readonly customType: typeof SERVING_NOTE_CUSTOM_TYPE;
  readonly content: string;
  readonly digest: Digest;
}

/** Continuation note queued (deliverAs steer) so the failed turn is re-issued even when Phi's own retry does not apply. */
export function servingNote(d: Extract<ServingDecision, { reason: "retry_same" | "fallback_outage" | "fallback_refusal" }>): ServingNote {
  const content = d.reason === "retry_same"
    ? `[router serving] The previous model call failed with a transient provider error (${d.failure.failure}) before producing any output; nothing from it ran. Continue the task from where it stopped.`
    : d.reason === "fallback_refusal"
      ? `[router serving] The previous model call on ${formatAction(d.from)} was declined by the provider (content policy / safety refusal); any partial output of that call was discarded and none of its tool calls ran. `
        + `The conversation continues on ${formatAction(d.to)} for the rest of this task. Continue the task from where it stopped.`
      : `[router serving] The previous model call on ${formatAction(d.from)} failed (${d.failure?.failure ?? "unhealthy"}) before producing any output; nothing from it ran. `
        + `The conversation continues on ${formatAction(d.to)}. Continue the task from where it stopped.`;
  return { customType: SERVING_NOTE_CUSTOM_TYPE, content, digest: digestOf({ kind: SERVING_NOTE_CUSTOM_TYPE, content }) };
}

/** Reason code of a decision (closed set). */
export const reasonOf = (d: ServingDecision): ServingReasonCode => d.reason;
