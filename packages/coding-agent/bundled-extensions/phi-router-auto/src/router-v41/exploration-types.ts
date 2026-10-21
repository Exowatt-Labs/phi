/**
 * Logged exploration contract (human approval 2026-10-09: routing thresholds and start tables learn in BATCH from
 * logged data, never online). Types and frozen closed sets only (no imports from parse.ts, so parse.ts can import
 * this file). Behaviour: exploration.ts; fail-closed parsing: parse.ts (`parseExplorationParams`, record field
 * `exploration`). Consumer: scripts/router-refit/ (inverse-propensity / doubly-robust estimates).
 *
 * Absent section = off (rate 0). A rate > 0 is live exploration on the arm it is declared in, which SPEC §31 lists
 * under "ask before": declare it only in a benchmark arm with explicit approval.
 */

/** Decision points where an alternative may be drawn. `start` = request-start action; up/down/effort = threshold actions. */
export const EXPLORATION_DECISIONS = ["start", "up", "down", "effort"] as const;
export type ExplorationDecision = (typeof EXPLORATION_DECISIONS)[number];

/** Upper bound on `rate`: the policy's own choice stays the majority action, so propensities stay ≥ 0.5 for it. */
export const EXPLORATION_MAX_RATE = 0.5;

/** params.exploration (additive; absent from every earlier params file, so their digests are unchanged). */
export interface ExplorationParams {
  /** Probability of replacing the policy's choice with a uniformly random allowed alternative; 0 = off. */
  readonly rate: number;
  /** Seed of the deterministic per-decision draw (sha256 of seed, decision, unit key). */
  readonly seed: string;
  readonly eligibleDecisions: readonly ExplorationDecision[];
}

/**
 * Decision-row field `exploration` (optional on every row kind): what the policy chose, what was taken, and the
 * logging-policy propensity of the taken action. propensity = 1 when not eligible (or no alternative), else
 * 1 − rate for the policy's choice and rate / (n − 1) for each of the n − 1 alternatives.
 */
export interface ExplorationRecord {
  readonly decision: ExplorationDecision;
  /** Stable unit of the draw (e.g. `${requestKey}:${stepIndex}` or the task id at start). */
  readonly unitKey: string;
  readonly policyChoice: string;
  /** Allowed actions, sorted. */
  readonly allowed: readonly string[];
  readonly taken: string;
  readonly explored: boolean;
  readonly eligible: boolean;
  readonly propensity: number;
  readonly rate: number;
  readonly seed: string;
}
