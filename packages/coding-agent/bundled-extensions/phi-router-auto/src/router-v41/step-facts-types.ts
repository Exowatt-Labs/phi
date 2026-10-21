/**
 * Router-v5 step facts + fact policy + fault locator contract (human design 2026-10-09: Jev answers only visible facts;
 * fixed code extracts candidates → one batched Jev call per decision point → plain-code policy with thresholds tuned
 * on a dev split). Types and frozen closed sets only (no imports from parse.ts, so parse.ts can import this file).
 * Behaviour: step-facts.ts (read-off), fact-policy.ts (policy), fault-locator.ts (faulty-step pointer).
 * Target-design note (retire difficulty / quality judging): an arm built on these modules declares switches.jevStartTier
 * and switches.jevPrefinish OFF (start-tier demand scoring and "is the fix correct" read-offs are measured negatives,
 * docs/research/2026-10-09-jev-for-open-questions.md rows 9–11); the code stays for earlier arms.
 */

import type { Digest } from "../contracts/core.ts";

/** Switches (each default off/absent). jevStepFacts needs params.stepFacts; factPolicy and faultLocator need jevStepFacts. */
export const STEP_FACT_SWITCHES = ["jevStepFacts", "factPolicy", "faultLocator"] as const;
export type StepFactSwitch = (typeof STEP_FACT_SWITCHES)[number];

export const STEP_PHASES = ["explore", "diagnose", "plan", "edit", "test", "finish"] as const;
export type StepPhase = (typeof STEP_PHASES)[number];

export const STEP_FAILURE_KINDS = ["test_failure", "build_or_import", "env_or_tooling", "syntax", "logic_assertion", "none"] as const;
export type StepFailureKind = (typeof STEP_FAILURE_KINDS)[number];

/** Policy proposals. `up`/`down` feed the ladder / de-escalation APIs; `effort_*` change effort on the same model. */
export const FACT_POLICY_PROPOSALS = ["stay", "up", "down_reading", "effort_up", "effort_down"] as const;
export type FactPolicyProposalKind = (typeof FACT_POLICY_PROPOSALS)[number];

export const FACT_POLICY_REASONS = [
  "none", "repeated_failure", "repeat_without_progress", "mechanical_routine", "reasoning_phase", "mechanical_phase",
  "unavailable", "effort_cap", "effort_min_steps", "no_effort_neighbor",
] as const;
export type FactPolicyReason = (typeof FACT_POLICY_REASONS)[number];

/** params.stepFacts (additive; absent from every earlier params file, so their digests are unchanged). */
export interface StepFactsParams {
  /** File digest of eval/jev/step-facts/questions-sf-v1.json (canonical JSON, `digest` keys removed). */
  readonly questionSetDigest: Digest;
  /** Deadline of one step-facts call. */
  readonly deadlineMs: number;
  /** Ask the de-escalation questions (params.deescalation.jev) in the same request. */
  readonly mergeDeescalation: boolean;
  readonly policy: FactPolicyParams;
  /** Fault locator (switch faultLocator); present iff declared. */
  readonly faultLocator?: FaultLocatorParams;
}

/** How a failure / repeat fact is sourced: Jev read-off, deterministic rule, or both AND-ed / OR-ed. */
export const FACT_SOURCES = ["jev", "rule", "jev_and_rule", "jev_or_rule"] as const;
export type FactSource = (typeof FACT_SOURCES)[number];

export interface FactPolicyParams {
  readonly failureSource: FactSource;
  readonly repeatSource: FactSource;
  /** A failure fact counts when SF_failure_shown > failureCut and SF_failure_expected ≤ expectedCut. */
  readonly failureCut: number;
  readonly expectedCut: number;
  /** A repeat fact counts when SF_repeat_no_progress > repeatCut. */
  readonly repeatCut: number;
  /** K: consecutive counting failure facts (fresh = each its own step; a non-failure step resets; unavailable preserves). */
  readonly failureConfirmations: number;
  /** K for repeat-without-progress facts. */
  readonly repeatConfirmations: number;
  /** A phase is read when its probability ≥ phaseCut (else the step's phase is `unknown`). */
  readonly phaseCut: number;
  /** Phases where a routine DE reading may count toward a down-switch (others block it). */
  readonly downPhases: readonly StepPhase[];
  /** Effort changes on the same model (pool entries); K consecutive steps in the phase set; cap per task; spacing. */
  readonly effort: {
    readonly upPhases: readonly StepPhase[];
    readonly downPhases: readonly StepPhase[];
    readonly confirmations: number;
    readonly maxChangesPerTask: number;
    readonly minStepsBetween: number;
  };
}

export interface FaultLocatorParams {
  /** FAULT_LOCATOR_TEMPLATE_DIGEST (fault-locator.ts). */
  readonly templateDigest: Digest;
  readonly deadlineMs: number;
  /** 1 = oldest-first only; 2 = also newest-first, probabilities averaged. */
  readonly orders: 1 | 2;
  /** Name the step in the note only when its averaged probability ≥ minProbability. */
  readonly minProbability: number;
}

export type StepFactsJsonValue = string | number | boolean | null | readonly StepFactsJsonValue[] | { readonly [k: string]: StepFactsJsonValue };

/** Body of the decision-log row kind `step_facts` (header from types.ts DecisionLogHeader). */
export interface StepFactsRecordBody {
  readonly kind: "step_facts";
  /** `facts` = per settled step read-off + policy; `fault_locator` = the faulty-step pointer on an up-switch. */
  readonly stage: "facts" | "fault_locator";
  /** Read facts (null when unavailable) and the deterministic context summary (counts and codes only, no text). */
  readonly facts: Readonly<Record<string, StepFactsJsonValue>> | null;
  readonly policy: { readonly proposal: FactPolicyProposalKind; readonly reason: FactPolicyReason; readonly fields: Readonly<Record<string, StepFactsJsonValue>> } | null;
  /** Jev call logs (types.ts JevCallLog; purposes step_facts / fault_locate). */
  readonly jevCalls: readonly unknown[];
}
