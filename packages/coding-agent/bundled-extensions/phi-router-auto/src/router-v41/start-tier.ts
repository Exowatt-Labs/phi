/**
 * Router-v5 SWE start-tier choice (switch `jevStartTier`, params.swe.startTier). One typed Jev request on the issue text
 * (state built only by tagSwebenchIssue), pi-jev style: complexity, capability_deserved and needs_deep_reasoning,
 * verbatim from src/layers/jev/route-policy.ts JEV_ROUTE_QUESTIONS_V1 (adapted from pi-jev-model-router @ b5be75f, MIT).
 * Demand = pi-jev router.ts formula (0.55·complexity + 0.45·capability; +0.75 if deep ≥ 0.65; −0.25 if ≤ 0.2; clamp
 * [0,3]); tier = demand vs params cuts → params.swe.tiers [low, medium, high]. Low confidence (min of the two score
 * confidences < minConfidence) or no usable answer → fallbackTier. Proposal only: not evidence of routing quality.
 *
 * Call site: extensions/experimental-continuation-gate.ts routerV41Start (coding types only; logged on request_start).
 */

import type { ExactAction } from "../contracts/core.ts";
import { questionSetDigest, type JevAnswer, type JevClient, type JevQuestionSet, type PublicBenchmarkState } from "../layers/jev/client.ts";
import { JEV_ROUTE_QUESTIONS_V1 } from "../layers/jev/route-policy.ts";
import { jevCallLog } from "./decision-log.ts";
import { askWithDeadline } from "./gate-jev.ts";
import type { JevCallLog, SweJevParams } from "./types.ts";

export const START_TIER_QUESTIONS_V1: JevQuestionSet = Object.freeze({
  complexity: JEV_ROUTE_QUESTIONS_V1.complexity,
  capability_deserved: JEV_ROUTE_QUESTIONS_V1.capability_deserved,
  needs_deep_reasoning: JEV_ROUTE_QUESTIONS_V1.needs_deep_reasoning,
});
export const START_TIER_QUESTION_SET_DIGEST = questionSetDigest(START_TIER_QUESTIONS_V1);
export const START_TIER_REVISION = "start-tier/pi-jev-demand-v1" as const;

export interface StartTierSignals {
  readonly complexity: number;
  readonly capability: number;
  readonly deepReasoning: number;
  readonly confidence: number;
  readonly demand: number;
}

export interface StartTierDecision {
  readonly revision: typeof START_TIER_REVISION;
  /** Index into params.swe.tiers; when `band` is set, the demand-map band index instead. */
  readonly tier: number;
  /** Additive: demand-map band index when params.swe.startTier.demandMap chose the action (absent otherwise). */
  readonly band?: number;
  readonly action: ExactAction;
  /** `jev`: demand mapped to a tier; `low_confidence` / `unavailable`: fallbackTier. */
  readonly via: "jev" | "low_confidence" | "unavailable";
  readonly signals: StartTierSignals | null;
  readonly reason: string;
}

export function startTierSignals(answers: Readonly<Record<string, JevAnswer>> | null): StartTierSignals | null {
  if (answers === null) return null;
  const c = answers.complexity;
  const b = answers.capability_deserved;
  const d = answers.needs_deep_reasoning;
  if (c?.type !== "score" || b?.type !== "score" || d?.type !== "noul") return null;
  let demand = 0.55 * c.score + 0.45 * b.score;
  if (d.noul >= 0.65) demand += 0.75;
  else if (d.noul <= 0.2) demand -= 0.25;
  demand = Math.max(0, Math.min(3, demand));
  return Object.freeze({ complexity: c.score, capability: b.score, deepReasoning: d.noul, confidence: Math.min(c.confidence, b.confidence), demand });
}

/** Pure: answers (null = no usable Jev answer) → tier and exact action. */
export function decideStartTier(answers: Readonly<Record<string, JevAnswer>> | null, swe: SweJevParams): StartTierDecision {
  const p = swe.startTier;
  const signals = startTierSignals(answers);
  const out = (tier: number, via: StartTierDecision["via"], reason: string): StartTierDecision =>
    Object.freeze({ revision: START_TIER_REVISION, tier, action: swe.tiers[tier as 0 | 1 | 2], via, signals, reason });
  if (signals === null) return out(p.fallbackTier, "unavailable", "no usable Jev answer");
  if (signals.confidence < p.minConfidence) return out(p.fallbackTier, "low_confidence", `confidence ${signals.confidence.toFixed(3)} < ${p.minConfidence}`);
  if (p.demandMap !== undefined) {
    // Declared demand → pool-entry map (wide action space): the last band whose minDemand ≤ demand (bands start at 0).
    let band = 0;
    p.demandMap.forEach((b, i) => { if (b.minDemand <= signals.demand) band = i; });
    return Object.freeze({ revision: START_TIER_REVISION, tier: band, band, action: p.demandMap[band]!.action, via: "jev", signals,
      reason: `demand ${signals.demand.toFixed(3)} → demandMap[${band}] (minDemand ${p.demandMap[band]!.minDemand})` });
  }
  const tier = signals.demand < p.cuts[0] ? 0 : signals.demand < p.cuts[1] ? 1 : 2;
  return out(tier, "jev", `demand ${signals.demand.toFixed(3)} vs cuts [${p.cuts.join(", ")}]`);
}

/** One start-tier request under the deadline; refusals, deadlines, failures and model mismatches → fallbackTier. */
export async function askStartTier(input: {
  readonly jev: JevClient;
  readonly state: () => PublicBenchmarkState;
  readonly swe: SweJevParams;
  readonly pinnedModel: string;
  readonly deadlineMs: number;
  readonly now: () => number;
}): Promise<{ readonly decision: StartTierDecision; readonly jevCalls: readonly JevCallLog[] }> {
  if (START_TIER_QUESTION_SET_DIGEST !== input.swe.startTier.questionSetDigest) throw new TypeError(`params.swe.startTier.questionSetDigest != ${START_TIER_QUESTION_SET_DIGEST}`);
  const fallback = (calls: JevCallLog[]) => ({ decision: decideStartTier(null, input.swe), jevCalls: Object.freeze(calls) });
  let state: PublicBenchmarkState;
  try {
    state = input.state();
  } catch {
    return fallback([jevCallLog("start_tier", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: 0 })]);
  }
  const r = await askWithDeadline(input.jev, state, START_TIER_QUESTIONS_V1, input.deadlineMs, input.now);
  if (r.kind === "egress_refused") return fallback([jevCallLog("start_tier", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs })]);
  if (r.kind === "deadline") return fallback([jevCallLog("start_tier", input.pinnedModel, { ok: false, failure: "deadline", latencyMs: r.latencyMs })]);
  if (r.kind === "threw") return fallback([]);
  const log = jevCallLog("start_tier", input.pinnedModel, r.result);
  if (!r.result.ok || log.outcome !== "ok") return fallback([log]);
  return { decision: decideStartTier(r.result.answers, input.swe), jevCalls: Object.freeze([log]) };
}
