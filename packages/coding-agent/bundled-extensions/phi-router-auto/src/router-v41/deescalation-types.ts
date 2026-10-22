/**
 * Router-v5 downward switching (de-escalation) contract: params section, closed reason codes and the decision-log row
 * body. Types and frozen closed sets only (no imports from parse.ts, so parse.ts can import this file without a cycle).
 * Behaviour: src/router-v41/deescalation.ts; ladder side: `applyDeescalationToLadder` in ladder.ts; fail-closed
 * parsing: parse.ts ("deescalation" section). Human direction 2026-10-09: "I also want to be able to switch down".
 */

import type { Digest, ExactAction } from "../contracts/core.ts";

/** Switches (each default off/absent); both require params.deescalation. */
export const DEESCALATION_SWITCHES = ["jevDeescalate", "returnAfterEscalation"] as const;
export type DeescalationSwitch = (typeof DEESCALATION_SWITCHES)[number];

/** What proposed the down-switch. */
export const DEESCALATION_TRIGGERS = ["jev_routine", "escalation_resolved"] as const;
export type DeescalationTrigger = (typeof DEESCALATION_TRIGGERS)[number];

/**
 * Closed reason codes of a de-escalation row. `proposed` = every guard passed (pending the next quiescent boundary);
 * `applied` / `apply_rejected` = the boundary outcome; the rest name the guard that blocked a fired trigger.
 */
export const DEESCALATION_REASON_CODES = [
  "proposed",
  "applied",
  "apply_rejected",
  "superseded",
  "ladder_stopped",
  "gate_hold",
  "pending_escalation",
  "finish_continuation",
  "thrash_pinned",
  "switch_cap",
  "min_steps",
  "at_floor",
  "no_rank",
  "cost_unknown",
  "cost_exceeds_savings",
  // router v6 EV gate (params.v6.switches.evSwitching; ev-switching.ts): EV ≤ margin, or a cost term unknown.
  "ev_below_margin",
  "ev_unknown",
  // router v6 target window check (params.v6.switches.targetContextCheck; target-window.ts).
  "target_window_exceeded",
  "target_window_unknown",
] as const;
export type DeescalationReasonCode = (typeof DEESCALATION_REASON_CODES)[number];

export const DEESCALATION_DECISION_KINDS = ["proposed", "blocked", "applied", "rejected"] as const;
export type DeescalationDecisionKind = (typeof DEESCALATION_DECISION_KINDS)[number];

/** `start`: never below the request's start action. `bottom`: down to the lowest ranked action. */
export const DEESCALATION_FLOORS = ["start", "bottom"] as const;
export type DeescalationFloor = (typeof DEESCALATION_FLOORS)[number];

/** params.deescalation (additive; absent from every earlier params file, so their digests are unchanged). */
export interface DeescalationParams {
  /** N: settled tool steps on the current tier (since the last switch) before any down-switch. */
  readonly minSettledSteps: number;
  /** Total model switches per task (upward ladder switches + down-switches); a down-switch never exceeds it. */
  readonly maxSwitchesPerTask: number;
  readonly floor: DeescalationFloor;
  /**
   * Cost guard (cold prefill of the new model, src/continuity/gate-costs.ts): switch down only if the conservative
   * forecast savings over `horizonCalls` exceed the cold prefill by more than `minSavingsUsd`. Unknown → blocked.
   */
  readonly cost: { readonly horizonCalls: number; readonly minSavingsUsd: number };
  /** Required by switch jevDeescalate (needs jevTrajectory: the questions ride the per-step trajectory call). */
  readonly jev?: DeescalationJevParams;
}

export interface DeescalationJevParams {
  /** File digest of eval/jev/latch/questions-de-v1.json (canonical JSON, `digest` keys removed). */
  readonly questionSetDigest: Digest;
  /** A reading counts when DE_routine noul ≥ routineThreshold and DE_on_track noul ≥ onTrackThreshold. */
  readonly routineThreshold: number;
  readonly onTrackThreshold: number;
  /** K consecutive counting readings on the current tier (mirrors the trajectory latch's K = 2). */
  readonly confirmations: number;
}

export type DeescalationJsonValue = string | number | boolean | null | readonly DeescalationJsonValue[] | { readonly [k: string]: DeescalationJsonValue };

/** Body of the decision-log row kind `deescalation` (header from types.ts DecisionLogHeader). */
export interface DeescalationRecordBody {
  readonly kind: "deescalation";
  readonly trigger: DeescalationTrigger;
  readonly decision: {
    readonly kind: DeescalationDecisionKind;
    readonly reason: DeescalationReasonCode;
    readonly from: ExactAction;
    /** null when no target exists (at_floor / no_rank). */
    readonly to: ExactAction | null;
  };
  /** Guard readings (steps on tier, streak, switches, cost guard amounts); redacted, no transcript text. */
  readonly guards: Readonly<Record<string, DeescalationJsonValue>>;
  readonly handoffNoteDigest: Digest | null;
}
