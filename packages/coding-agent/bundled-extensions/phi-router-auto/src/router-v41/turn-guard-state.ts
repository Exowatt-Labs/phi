/**
 * Router v6 turn guard state (observation only, spec §v6.7 guards, §v6.10.1 user controls, §v6.10.2 task boundary): at
 * each user-turn start, what currently forbids an up and/or a down switch. Pure; reads the ladder, de-escalation and
 * control state and returns a frozen record for the `request_start` row (`v6.turnGuardState`). It decides nothing and
 * is read by nothing that decides.
 *
 * Up is blocked when the ladder is stopped (every later flag stops, the finish step is held), its switch budget
 * (LADDER_MAX_SWITCHES) is spent, or a user control holds it (user pin, cost cap). Down is blocked when the ladder is
 * stopped, the thrash pin holds, the de-escalation switch cap (ups + downs) is reached, a finish continuation is open
 * (cleared only by a passing test or a new task, so in a repo without passing tests it lasts the task), or a user pin
 * holds it. `deescalation_off` is arm-level: the arm has no down-switch switch on, so it blocks every task. Min settled
 * steps clear within the task and are logged as transient only.
 *
 * Scope of `frozen`: task-scoped guards plus the user holds above only. It does not cover long-context eligibility
 * switches or the EV gate's `ev_unknown` / `ev_below_margin` holds, which in the SWE run blocked every switch; read
 * `frozen` together with the EV rows when measuring how often switching is blocked.
 *
 * Coverage: one record per user prompt that reaches `before_agent_start` (so `turnIndexInTask` counts those prompts).
 * Steer / queued follow-up input and the router's own custom continuations (finish steer) start no user turn and get no
 * record. `childSession` marks a subagent child (PI_SUBAGENT_ID set) so parent and child rates can be separated.
 */

import { LADDER_MAX_SWITCHES } from "./ladder.ts";
import type { DeescalationState } from "./deescalation.ts";
import type { DeescalationParams } from "./deescalation-types.ts";
import type { LadderState } from "./types.ts";
import type { FollowUpDecision } from "./v6.ts";
import {
  TURN_GUARD_CUES, TURN_GUARD_STATE_REVISION, TURN_GUARD_STOP_REASONS, turnGuardBlockers,
  type TurnGuardDownBlocker, type TurnGuardTransient, type TurnGuardUpBlocker, type TurnGuardUserHold,
} from "./turn-guard-state-types.ts";

export * from "./turn-guard-state-types.ts";

// The closed cue set in the leaf must equal v6.ts FollowUpDecision["cue"] (compile-time, both directions).
type SameSet<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _cueSetMatches: SameSet<(typeof TURN_GUARD_CUES)[number], FollowUpDecision["cue"]> = true;
void _cueSetMatches;

export type TurnGuardStopReason = (typeof TURN_GUARD_STOP_REASONS)[number];

export interface TurnGuardInput {
  readonly taskId: string;
  readonly turnIndexInTask: number;
  readonly childSession: boolean;
  readonly boundary: {
    readonly decision: "new_task" | "follow_up";
    /** The classifier's reading (follow.kind) and cue; a follow-up with no known current action still starts a task. */
    readonly classified: "new_task" | "follow_up";
    readonly cue: FollowUpDecision["cue"];
  };
  readonly ladder: LadderState;
  /** First observed stop reason of this task's ladder; null when none was observed. */
  readonly ladderStopReason: string | null;
  /** null = no de-escalation runtime on this arm. */
  readonly deescalation: { readonly state: DeescalationState; readonly params: Pick<DeescalationParams, "maxSwitchesPerTask" | "minSettledSteps"> } | null;
  /** The gate's finish-continuation blocker (a pre-finish continuation used, or the v6 finish continuation still open). */
  readonly finishContinuationOpen: boolean;
  /** controlHold(controls, "up" / "down") as the gate applies it (null when user controls are off). */
  readonly userHold: { readonly up: TurnGuardUserHold | null; readonly down: TurnGuardUserHold | null };
}

export interface TurnGuardState {
  readonly revision: typeof TURN_GUARD_STATE_REVISION;
  readonly taskId: string;
  readonly turnIndexInTask: number;
  readonly childSession: boolean;
  readonly taskBoundary: TurnGuardInput["boundary"];
  readonly ladder: { readonly stopped: boolean; readonly stopReason: TurnGuardStopReason | null; readonly escalations: number; readonly maxSwitches: number };
  readonly deescalation: { readonly ups: number; readonly downs: number; readonly maxSwitchesPerTask: number; readonly settledOnTier: number; readonly minSettledSteps: number } | null;
  readonly thrashPinned: boolean;
  readonly finishContinuationOpen: boolean;
  readonly userHold: TurnGuardInput["userHold"];
  readonly up: { readonly permitted: boolean; readonly blockedBy: readonly TurnGuardUpBlocker[] };
  readonly down: { readonly permitted: boolean; readonly blockedBy: readonly TurnGuardDownBlocker[]; readonly transient: readonly TurnGuardTransient[] };
  readonly frozen: boolean;
  readonly frozenBy: readonly (TurnGuardUpBlocker | TurnGuardDownBlocker)[];
}

export function turnGuardState(i: TurnGuardInput): TurnGuardState {
  const l = i.ladder;
  const de = i.deescalation;
  const pinned = de?.state.pinned === true;
  const b = turnGuardBlockers({
    ladderStopped: l.stopped, ladderBudgetSpent: l.escalations >= LADDER_MAX_SWITCHES,
    deescalation: de === null ? null : { thrashPinned: pinned, capReached: de.state.ups + de.state.downs >= de.params.maxSwitchesPerTask, belowMinSteps: de.state.settledOnTier < de.params.minSettledSteps },
    finishContinuationOpen: i.finishContinuationOpen, userHold: i.userHold,
  });
  const stopReason: TurnGuardStopReason | null = !l.stopped ? null
    : (TURN_GUARD_STOP_REASONS as readonly string[]).includes(i.ladderStopReason ?? "") ? i.ladderStopReason as TurnGuardStopReason : "unknown";
  return Object.freeze({
    revision: TURN_GUARD_STATE_REVISION,
    taskId: i.taskId,
    turnIndexInTask: i.turnIndexInTask,
    childSession: i.childSession,
    taskBoundary: Object.freeze({ ...i.boundary }),
    ladder: Object.freeze({ stopped: l.stopped, stopReason, escalations: l.escalations, maxSwitches: LADDER_MAX_SWITCHES }),
    deescalation: de === null ? null : Object.freeze({ ups: de.state.ups, downs: de.state.downs, maxSwitchesPerTask: de.params.maxSwitchesPerTask,
      settledOnTier: de.state.settledOnTier, minSettledSteps: de.params.minSettledSteps }),
    thrashPinned: pinned,
    finishContinuationOpen: i.finishContinuationOpen,
    userHold: Object.freeze({ ...i.userHold }),
    up: Object.freeze({ permitted: b.up.length === 0, blockedBy: Object.freeze([...b.up]) }),
    down: Object.freeze({ permitted: b.down.length === 0, blockedBy: Object.freeze([...b.down]), transient: Object.freeze([...b.transient]) }),
    frozen: b.frozen,
    frozenBy: Object.freeze([...b.frozenBy]),
  });
}
