/**
 * Closed code sets of the router v6 turn guard state (turn-guard-state.ts) and the one blocker derivation shared by the
 * builder and the fail-closed parser (parse.ts), so a row's blocker lists always match its flags. No imports.
 */

export const TURN_GUARD_STATE_REVISION = "router-v6-turn-guard-state/v1" as const;
/** Canonical order; a row lists its blockers in this order without duplicates. */
export const TURN_GUARD_UP_BLOCKERS = ["ladder_stopped", "ladder_switch_budget", "router_off", "user_pin", "cost_cap"] as const;
/** `deescalation_off` is arm-level (no down-switch switch on), not a task guard: it blocks every task of the session. */
export const TURN_GUARD_DOWN_BLOCKERS = [
  "ladder_stopped", "thrash_pinned", "deescalation_switch_cap", "finish_open_until_test_pass", "router_off", "user_pin", "deescalation_off",
] as const;
export const TURN_GUARD_TRANSIENT = ["min_steps"] as const;
export const TURN_GUARD_BOUNDARY = ["new_task", "follow_up"] as const;
/** v6.ts FollowUpDecision cue (checked against that type in turn-guard-state.ts). */
export const TURN_GUARD_CUES = [
  "first_task", "explicit_new_task", "other_repo_path", "idle_gap_no_reference", "default_follow_up", "jev_q1_new_task", "turn_cues_new_task", "jev_q1_stay",
] as const;
/** v6.ts controlHold codes; `down` never carries cost_cap. */
export const TURN_GUARD_USER_HOLDS = ["router_off", "user_pin", "cost_cap"] as const;
/** Ladder stop reasons (types.ts LadderDecision stop) plus `unknown` when the stop row was not observed. */
export const TURN_GUARD_STOP_REASONS = ["class_stop", "repeat_after_escalation", "already_stopped", "switch_budget", "at_target_flag", "unknown"] as const;

export type TurnGuardUpBlocker = (typeof TURN_GUARD_UP_BLOCKERS)[number];
export type TurnGuardDownBlocker = (typeof TURN_GUARD_DOWN_BLOCKERS)[number];
export type TurnGuardTransient = (typeof TURN_GUARD_TRANSIENT)[number];
export type TurnGuardUserHold = (typeof TURN_GUARD_USER_HOLDS)[number];

export interface TurnGuardFlags {
  readonly ladderStopped: boolean;
  readonly ladderBudgetSpent: boolean;
  /** null = no de-escalation runtime on this arm. */
  readonly deescalation: { readonly thrashPinned: boolean; readonly capReached: boolean; readonly belowMinSteps: boolean } | null;
  readonly finishContinuationOpen: boolean;
  readonly userHold: { readonly up: TurnGuardUserHold | null; readonly down: TurnGuardUserHold | null };
}

export interface TurnGuardBlockers {
  readonly up: readonly TurnGuardUpBlocker[];
  readonly down: readonly TurnGuardDownBlocker[];
  readonly transient: readonly TurnGuardTransient[];
  readonly frozen: boolean;
  readonly frozenBy: readonly (TurnGuardUpBlocker | TurnGuardDownBlocker)[];
}

/** Flags → blocker lists in canonical order; frozen iff both directions are blocked; frozenBy = up then down, deduplicated. */
export function turnGuardBlockers(f: TurnGuardFlags): TurnGuardBlockers {
  const up: TurnGuardUpBlocker[] = [];
  if (f.ladderStopped) up.push("ladder_stopped");
  if (f.ladderBudgetSpent) up.push("ladder_switch_budget");
  if (f.userHold.up !== null) up.push(f.userHold.up);
  const down: TurnGuardDownBlocker[] = [];
  if (f.ladderStopped) down.push("ladder_stopped");
  if (f.deescalation?.thrashPinned === true) down.push("thrash_pinned");
  if (f.deescalation?.capReached === true) down.push("deescalation_switch_cap");
  if (f.finishContinuationOpen) down.push("finish_open_until_test_pass");
  if (f.userHold.down === "router_off" || f.userHold.down === "user_pin") down.push(f.userHold.down);
  if (f.deescalation === null) down.push("deescalation_off");
  const transient: TurnGuardTransient[] = f.deescalation?.belowMinSteps === true ? ["min_steps"] : [];
  const frozen = up.length > 0 && down.length > 0;
  return { up, down, transient, frozen, frozenBy: frozen ? [...new Set<TurnGuardUpBlocker | TurnGuardDownBlocker>([...up, ...down])] : [] };
}
