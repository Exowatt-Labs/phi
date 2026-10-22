/**
 * Router-v5 `serving` contract (health + named fallback): params section, closed reason codes and the decision-log
 * row body. Types and frozen closed sets only (no imports from parse.ts, so parse.ts and types.ts can import this file
 * without a cycle). Behaviour: src/router-v41/serving.ts (pure) and src/router-v41/serving-phi.ts (Phi wiring).
 * Human direction 2026-10-09: "add the feature to handle a model outage by routing to the next best alternative."
 */

import type { Digest, Evidence, ExactAction } from "../contracts/core.ts";
import type { NotServingReason, ServingFailureKind, ServingFailureScope } from "./serving-errors.ts";

/**
 * Closed reason codes of a serving row.
 * - `retry_same`: transient failure, breaker still closed → the same action is re-issued after a capped backoff.
 * - `fallback_outage`: the action's (provider, model) or its gateway is unhealthy → nearest healthy pool entry applied.
 * - `fallback_return`: the intended action's breaker allows a probe again → returned to it at a quiescent boundary.
 * - `all_unhealthy`: no healthy candidate (or the per-request re-issue cap is spent) → clean user-visible failure.
 * Additive (switch `servingRefusalFallback`; never emitted without it):
 * - `fallback_refusal`: the provider declined the request (content policy / safety classifier) → the nearest healthy ranked
 *   entry of another model family, sticky for the session; health untouched. Also taken before a call when the applied
 *   action is in a family that already refused in this session.
 * - `refusal_exhausted`: a refusal with no healthy ranked entry outside the refused families (or the re-issue cap spent,
 *   or the refused action unranked) → no switch, truthful user-visible failure.
 */
export const SERVING_REASON_CODES = ["retry_same", "fallback_outage", "fallback_return", "all_unhealthy", "fallback_refusal", "refusal_exhausted"] as const;
export type ServingReasonCode = (typeof SERVING_REASON_CODES)[number];
/** Reasons whose row names no target (`to` null). */
export const SERVING_NO_TARGET_REASONS: readonly ServingReasonCode[] = Object.freeze(["all_unhealthy", "refusal_exhausted"]);

/** Where the serving decision was taken (Phi hook). */
export const SERVING_HOOKS = ["message_end", "turn_end", "before_agent_start", "deadline"] as const;
export type ServingHook = (typeof SERVING_HOOKS)[number];

/** params.serving (additive; absent from every earlier params file, so their digests are unchanged). */
export interface ServingParams {
  /** Consecutive counted failures of one (provider, model) that open its breaker (deterministic kinds open at once). */
  readonly failureThreshold: number;
  /** Consecutive gateway-scope failures (unreachable / timeout / deadline) across one provider that open its gateway breaker. */
  readonly gatewayFailureThreshold: number;
  /** Open time before one half-open probe (the next call of the action, e.g. after a return to it; in flight from its request start). */
  readonly cooldownMs: number;
  /** Same-model retry backoff: base · 2^(attempt−1), capped. */
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  /** Stall deadline per model call: no stream progress for this long → abort and count a `deadline` failure. null = off. */
  readonly callDeadlineMs: number | null;
  /** Serving re-issues (retries + fallbacks) per request; past it the request fails cleanly (no infinite loop). */
  readonly maxReissuesPerRequest: number;
  /**
   * Cross-family fallback (e.g. anthropic → openai) mid-conversation. Default off: switching family mid-conversation is
   * not yet verified in Phi; every candidate set that skips other-family entries says so in the row.
   */
  readonly allowCrossFamilyFallback: boolean;
  /**
   * Additive (online serving health, switch `servingOnlineHealth`; human-approved 2026-10-09: serving health learns
   * online, routing-quality thresholds do not). Absent from every earlier params file (digests unchanged).
   */
  readonly online?: ServingOnlineParams;
}

/** How fallback candidates of one rank band are ordered by P(bad): posterior expected value, or one seeded Thompson draw. */
export const SERVING_ONLINE_ORDERS = ["expected", "thompson"] as const;
export type ServingOnlineOrder = (typeof SERVING_ONLINE_ORDERS)[number];

/**
 * params.serving.online (Ramp-style online health, docs/research/2026-10-05-ramp-router-deep-dive.md): per (provider,
 * model) provider-failure Beta posterior (+ one per provider for gateway-scope failures) and per (provider, model, effort)
 * Normal-Inverse-Gamma posteriors on log time-to-first-token and log total latency; both forget with a half-life.
 * P(bad) = P(fail) + (1 − P(fail))·P(total > lateAfterMs). Every field required (fail closed).
 */
export interface ServingOnlineParams {
  /** Observations of a key before its estimates override the declared priors (ordering, deadline, breaker). */
  readonly minObservations: number;
  /** Beta prior on the provider-failure rate: mean and pseudo-count weight; counts decay with this half-life. */
  readonly failure: { readonly priorMean: number; readonly priorWeight: number; readonly halfLifeMs: number };
  /** NIG prior: μ0 = ln(prior ms), κ0 = priorWeight, α0 = 2, β0 = priorLogSd²·(α0 − 1); statistics decay with this half-life. */
  readonly latency: { readonly priorTtftMs: number; readonly priorTotalMs: number; readonly priorLogSd: number; readonly priorWeight: number; readonly halfLifeMs: number };
  /** Deadline D of P(late) = P(total latency > D). */
  readonly lateAfterMs: number;
  readonly order: ServingOnlineOrder;
  /** Seed of the Thompson draws (PRNG keyed on (seed, draw index); recorded in the row). */
  readonly seed: number;
  /**
   * Rank band of the reordering. Above the intended rank, entries within `rankBand` of the nearest candidate are reordered
   * by P(bad) (each is at least the intended rank); below it only equal ranks are, so a lower-rank entry is never picked
   * over a higher one on health alone. 0 = equal ranks only.
   */
  readonly rankBand: number;
  /** Per-model stall deadline = clamp(quantile of the TTFT posterior predictive × factor, minMs, maxMs); null = params.callDeadlineMs only. */
  readonly deadline: { readonly quantile: number; readonly factor: number; readonly minMs: number; readonly maxMs: number } | null;
  /** A failure opens the model breaker at once when the model's posterior mean P(fail) reaches this (trusted keys only); null = off. */
  readonly breakerOpenFailProbability: number | null;
  /** Load at start and atomically write after each update the per-process snapshot (serving-health.json). */
  readonly persist: boolean;
}

export type ServingJsonValue = string | number | boolean | null | readonly ServingJsonValue[] | { readonly [k: string]: ServingJsonValue };

/** Body of the decision-log row kind `serving` (header from types.ts DecisionLogHeader). */
export interface ServingRecordBody {
  readonly kind: "serving";
  readonly hook: ServingHook;
  readonly reason: ServingReasonCode;
  /** The provider failure that triggered the row; null for `fallback_return` and the refusal reasons (refusal detail in `health.refusal`). */
  readonly failure: {
    readonly kind: ServingFailureKind;
    readonly scope: ServingFailureScope;
    /** First line of the provider error text, ≤ 200 chars (no transcript text). */
    readonly detail: string;
  } | null;
  /** The router's intended action (start / ladder) the serving layer stands in for. */
  readonly intended: ExactAction | null;
  readonly from: ExactAction | null;
  /** Applied target (retry_same: same as from; all_unhealthy / refusal_exhausted: null). */
  readonly to: ExactAction | null;
  readonly crossFamily: boolean;
  /** Same-model retry attempt (retry_same) and the backoff waited before the re-issue. */
  readonly attempt: number | null;
  readonly backoffMs: number | null;
  /** Health readings: breaker states, re-issues used, candidates skipped and why. Redacted. */
  readonly health: Readonly<Record<string, ServingJsonValue>>;
  /** Digest of the continuation note queued for the re-issue; null when none. */
  readonly noteDigest: Digest | null;
  /**
   * Additive (message_end / deadline rows only): the call that failed or was refused. Its identity never fills the row's
   * served triple, which describes a call that served on the row's applied action (none yet at this hook → unknown).
   */
  readonly failedAttempt?: ServingFailedAttempt;
}

/** The failed / refused call of a message_end or deadline serving row. */
export interface ServingFailedAttempt {
  /** The exact action the call was issued under. */
  readonly action: ExactAction;
  /** Provider-reported model of the call (assistant message responseModel); unknown when the message has none. */
  readonly servedBy: Evidence<string>;
}

/** Not-serving errors are logged in the session only (no decision row): they are never health signals. */
export type ServingIgnoredReason = NotServingReason;
