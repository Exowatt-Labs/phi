/**
 * Router-v5 fact policy (switch `factPolicy`, params.stepFacts.policy): plain code over the per-step facts
 * (step-facts.ts) and the deterministic step context, proposing stay / up / effort_up / effort_down and supplying the
 * de-escalation reading. It never changes the semantics of the ladder or de-escalation APIs; it feeds them:
 *   - up        → `factPolicyLadderVerdict` → a non-stopping trajectory-sourced flag (check `step_facts`) for stepLadder;
 *   - down      → `deescalationInputs` → deescalation.noteReading(state, reading, de, blocked) where `blocked` is true
 *                 unless the step is mechanical (phase ∈ downPhases), shows no counting failure and is no repeat;
 *   - effort_*  → a same-model effort neighbor in params.pool (`effortNeighbor`); the integrator applies it like a
 *                 switch at the next quiescent boundary.
 * Rules (thresholds in params, fitted on a dev split; docs/research/2026-10-09-jev-step-facts-screen.md):
 *   failure fact counts iff failure source agrees (jev: SF_failure_shown > failureCut and SF_failure_expected ≤
 *   expectedCut; rule: swe-step-context ruleStepFailure ≠ none; params.failureSource combines them);
 *   failure streak +1 on a counting failure; a step that RAN something (phase diagnose/test) and shows no failure resets
 *   it; other phases leave it; unavailable facts preserve every streak (fail closed: no proposal on unknown);
 *   repeat streak +1 on a counting repeat (SF_repeat_no_progress > repeatCut, per repeatSource), any other reading resets;
 *   up when failure streak ≥ failureConfirmations or repeat streak ≥ repeatConfirmations; latched once per request
 *   (`noteFactPolicyDeescalated` re-arms it after an applied down-switch);
 *   effort: K consecutive known phases in upPhases → effort_up; in effort.downPhases → effort_down; capped per task and
 *   spaced by minStepsBetween steps.
 */

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";
import type { RuleFailureKind } from "../layers/jev/swe-step-context.ts";
import type { DeescalationReading } from "./deescalation.ts";
import type { StepFacts } from "./step-facts.ts";
import type { FactPolicyParams, FactPolicyProposalKind, FactPolicyReason, FactSource, StepPhase } from "./step-facts-types.ts";
import { GATE_CHECKS, type ActionPool, type GateVerdict } from "./types.ts";

export const FACT_POLICY_REVISION = "fact-policy/v1" as const;

export interface FactPolicyState {
  readonly steps: number;
  readonly failureStreak: number;
  readonly repeatStreak: number;
  readonly upFired: boolean;
  /** Consecutive known-phase steps in the effort up / down phase sets. */
  readonly effortUpRun: number;
  readonly effortDownRun: number;
  readonly effortChanges: number;
  /** Steps since the last effort change (null = none yet). */
  readonly stepsSinceEffort: number | null;
}

export function initialFactPolicyState(): FactPolicyState {
  return Object.freeze({ steps: 0, failureStreak: 0, repeatStreak: 0, upFired: false, effortUpRun: 0, effortDownRun: 0, effortChanges: 0, stepsSinceEffort: null });
}

/** Deterministic inputs for the step (swe-step-context.ts). */
export interface StepRuleInputs {
  readonly ruleFailure: RuleFailureKind;
  readonly repeatCount: number;
  /**
   * Router v6 rule-only fallback (review M1): the step ran a test command and it passed (v6.ts stepTestPassed). With no
   * counting failure it resets the failure streak like a diagnose/test phase reading (§v6.6 "a passing test resets it").
   * Absent (Jev path, v5) → unchanged behaviour.
   */
  readonly testPassed?: boolean;
}

export interface FactPolicyStep {
  readonly state: FactPolicyState;
  readonly proposal: FactPolicyProposalKind;
  readonly reason: FactPolicyReason;
  /** Phase read at this step (null when unavailable or below phaseCut). */
  readonly phase: StepPhase | null;
  readonly failureCounted: boolean | null;
  readonly repeatCounted: boolean | null;
  /** True when this step may count toward a down-switch (mechanical, no failure, no repeat). */
  readonly downAllowed: boolean;
}

const combine = (src: FactSource, jev: boolean, rule: boolean): boolean =>
  src === "jev" ? jev : src === "rule" ? rule : src === "jev_and_rule" ? jev && rule : jev || rule;

/** Pure policy step. `facts === null` (unavailable) preserves streaks and proposes stay(unavailable). */
export function stepFactPolicy(s: FactPolicyState, facts: StepFacts | null, rule: StepRuleInputs, p: FactPolicyParams): FactPolicyStep {
  const steps = s.steps + 1;
  const since = s.stepsSinceEffort === null ? null : s.stepsSinceEffort + 1;
  if (facts === null) {
    return { state: Object.freeze({ ...s, steps, stepsSinceEffort: since }), proposal: "stay", reason: "unavailable", phase: null, failureCounted: null, repeatCounted: null, downAllowed: false };
  }
  const phase = facts.phaseProbability >= p.phaseCut ? facts.phase : null;
  const jevFailure = facts.failureShown > p.failureCut && facts.failureExpected <= p.expectedCut;
  const failureCounted = combine(p.failureSource, jevFailure, rule.ruleFailure !== "none");
  const repeatCounted = combine(p.repeatSource, facts.repeatNoProgress > p.repeatCut, rule.repeatCount >= 1);
  const ran = phase === "diagnose" || phase === "test" || rule.testPassed === true;
  const failureStreak = failureCounted ? s.failureStreak + 1 : ran ? 0 : s.failureStreak;
  const repeatStreak = repeatCounted ? s.repeatStreak + 1 : 0;
  const effortUpRun = phase !== null && p.effort.upPhases.includes(phase) ? s.effortUpRun + 1 : 0;
  const effortDownRun = phase !== null && p.effort.downPhases.includes(phase) ? s.effortDownRun + 1 : 0;
  const downAllowed = phase !== null && p.downPhases.includes(phase) && !failureCounted && !repeatCounted;
  const base = { steps, failureStreak, repeatStreak, upFired: s.upFired, effortUpRun, effortDownRun, effortChanges: s.effortChanges, stepsSinceEffort: since };
  const out = (st: FactPolicyState, proposal: FactPolicyProposalKind, reason: FactPolicyReason): FactPolicyStep =>
    ({ state: Object.freeze(st), proposal, reason, phase, failureCounted, repeatCounted, downAllowed });
  if (!s.upFired && (failureStreak >= p.failureConfirmations || repeatStreak >= p.repeatConfirmations)) {
    const reason: FactPolicyReason = failureStreak >= p.failureConfirmations ? "repeated_failure" : "repeat_without_progress";
    return out({ ...base, upFired: true, failureStreak: 0, repeatStreak: 0 }, "up", reason);
  }
  const effortWanted: FactPolicyProposalKind | null = effortUpRun >= p.effort.confirmations && !failureCounted ? "effort_up"
    : effortDownRun >= p.effort.confirmations && !failureCounted && !repeatCounted ? "effort_down" : null;
  if (effortWanted !== null) {
    if (s.effortChanges >= p.effort.maxChangesPerTask) return out(base, "stay", "effort_cap");
    if (since !== null && since < p.effort.minStepsBetween) return out(base, "stay", "effort_min_steps");
    return out(base, effortWanted, effortWanted === "effort_up" ? "reasoning_phase" : "mechanical_phase");
  }
  if (downAllowed && facts.deescalation !== null) return out(base, "down_reading", "mechanical_routine");
  return out(base, "stay", "none");
}

/** State after an effort change was applied (counts it, restarts the spacing and both runs). */
export function noteEffortApplied(s: FactPolicyState): FactPolicyState {
  return Object.freeze({ ...s, effortChanges: s.effortChanges + 1, stepsSinceEffort: 0, effortUpRun: 0, effortDownRun: 0 });
}

/** State after an applied down-switch: the up latch re-arms and streaks restart on the new tier. */
export function noteFactPolicyDeescalated(s: FactPolicyState): FactPolicyState {
  return Object.freeze({ ...s, upFired: false, failureStreak: 0, repeatStreak: 0 });
}

/**
 * Inputs for deescalation.noteReading: the DE reading from the merged call, and `blocked` (passed as its
 * `trajectoryCounted` argument) = the step is not mechanical, shows a counting failure or a repeat, or facts are absent.
 */
export function deescalationInputs(step: FactPolicyStep, facts: StepFacts | null): { readonly reading: DeescalationReading | null; readonly blocked: boolean } {
  return { reading: facts?.deescalation ?? null, blocked: !step.downAllowed };
}

/** Ladder flag for an up proposal: check step_facts, source trajectory (non-stopping), class visible_error. */
export function factPolicyLadderVerdict(step: FactPolicyStep, toolCallIds: readonly string[], fields: Readonly<Record<string, string | number | boolean | null>> = {}): Extract<GateVerdict, { kind: "flag" }> {
  if (step.proposal !== "up") throw new TypeError("factPolicyLadderVerdict needs an up proposal");
  const spec = GATE_CHECKS.step_facts;
  return Object.freeze({
    kind: "flag", failureClass: spec.failureClass, source: "trajectory",
    evidence: Object.freeze({
      checkId: spec.id, checkVersion: FACT_POLICY_REVISION, heldToolCallIds: Object.freeze([...toolCallIds]),
      fields: Object.freeze({ reason: step.reason, phase: step.phase, ...fields }),
    }),
  });
}

/**
 * Same model (provider + model id), next effort level up/down that the pool declares (EFFORT_LEVELS order); null when
 * the current action is not in the pool or no such entry exists. Effort changes cost through token volume, so the
 * integrator still runs its cost/cache guard before applying.
 */
export function effortNeighbor(pool: ActionPool, current: ExactAction, direction: "up" | "down"): ExactAction | null {
  if (!pool.some((e) => e.action.providerId === current.providerId && e.action.modelId === current.modelId && e.action.effort === current.effort)) return null;
  const ci = EFFORT_LEVELS.indexOf(current.effort);
  const same = pool.filter((e) => e.action.providerId === current.providerId && e.action.modelId === current.modelId)
    .map((e) => ({ a: e.action, i: EFFORT_LEVELS.indexOf(e.action.effort) }))
    .filter((x) => (direction === "up" ? x.i > ci : x.i < ci))
    .sort((x, y) => (direction === "up" ? x.i - y.i : y.i - x.i));
  return same[0]?.a ?? null;
}
