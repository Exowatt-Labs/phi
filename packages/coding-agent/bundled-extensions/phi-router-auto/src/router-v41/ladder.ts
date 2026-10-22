/**
 * OWNER: ladder+handoff builder. Escalation ladder (design v4.1 step 3): class → target (EscalationPlan),
 * latch for the request, stop when the escalated action fails the same check.
 *
 * Intended call site (arms/integration builder): `escalateHeldBatch` in extensions/experimental-continuation-gate.ts.
 * After the v4.1 gate flags a fully held batch: `stepLadder(state, verdict, currentApplied, params.escalation)`.
 * - `escalate`: build + render the handoff note (handoff.ts), apply `decision.to` with
 *   `createTransactionalApplication` (src/continuity/experimental-boundary.ts) under the gate's control-mutation
 *   cause (src/engine/control-mutation-cause.ts), then append the note via `handoffSteerMessage`.
 * - `already_at_target`: execute the held batch unchanged; log the decision.
 * - `bounce` (plan.bounce only): do not execute the held batch and do not switch; return
 *   `buildBounceRejection(verdict, heldCalls)` (bounce.ts) as the tool result for each held call to the same model;
 *   the model's next batch is gated again (a repeat of the check escalates per class).
 * - `stop`: do not execute the held batch; ask the user / hand off and end the request (no further steps resume it).
 * - `continue`: the gate passed.
 * Reset with `initialLadderState` at each new request (latch scope = request).
 */

import type { ExactAction } from "../contracts/core.ts";
import { effortFirstUp, poolNeighbor, rankAtOrAbove } from "./pool.ts";
import {
  DEFAULT_AT_TARGET_POLICY,
  escalationTargetFor,
  NON_STOPPING_FLAG_SOURCES,
  type ActionPool,
  type EscalationPlan,
  type GateVerdict,
  type LadderDecision,
  type LadderState,
} from "./types.ts";

/** At most two model switches per request (cheap → opus@medium → fable@high is the longest default path). */
export const LADDER_MAX_SWITCHES = 2;

type StopReason = Extract<LadderDecision, { kind: "stop" }>["reason"];

export function initialLadderState(requestKey: string): LadderState {
  return Object.freeze({ requestKey, latchedAction: null, escalatedOnChecks: Object.freeze([]), escalations: 0, stopped: false });
}

/**
 * True when `current` is at or above `target`: by params.pool rank when a pool is given (unknown/unranked/tie → true),
 * else the legacy ESCALATION_MODEL_TIERS order (model tier, then effort). See pool.ts rankAtOrAbove.
 */
export function atOrAbove(current: ExactAction, target: ExactAction, pool?: ActionPool): boolean {
  return rankAtOrAbove(current, target, pool);
}

/**
 * Pure transition. pass → continue (state unchanged). flag, in order:
 * 1. request already stopped → stop(already_stopped) (stop is final);
 * 2. class target is `stop` → stop(class_stop);
 * 2b. (challenger, plan.bounce) first rule flag of a check with a located alternative/next action → bounce (nothing
 *    executed, no switch, no budget spent; the check is recorded in bouncedOnChecks so a repeat falls through to 3-6);
 * 3. rule/jev flag whose check already escalated in this request → stop(repeat_after_escalation)
 *    (timeouts never count as repeats);
 * 4. current at or above the class target (switches only go upward, never a downgrade while latched):
 *    timeout or a non-stopping source (error_signal, trajectory, prefinish) → already_at_target (fail open on the
 *    stronger model; nothing is held); rule/jev → plan.atTargetPolicy
 *    ("stop" default → stop(at_target_flag); "execute" → already_at_target);
 * 5. switch budget (LADDER_MAX_SWITCHES) spent → stop(switch_budget);
 * 6. otherwise escalate to the class target and latch it for the request; with `opts.effortFirstUp` (router v6, §v6.6)
 *    the same model's next higher-ranked effort (pool.ts effortFirstUp) is taken first when the pool has one;
 *    with `opts.tierChain` (router v6 tiers: `pool` is the task's tier chain) the target is the chain's next member
 *    (effort-first, then the next tier's selected action) and the class target is not used; no next member → at target.
 */
export function stepLadder(
  state: LadderState,
  verdict: GateVerdict,
  current: ExactAction,
  plan: EscalationPlan,
  /** params.pool (wide action space); absent → legacy tier order. */
  pool?: ActionPool,
  /** Router v6 only; v4.1/v5 arms omit it (unchanged behaviour). */
  opts?: { readonly effortFirstUp?: boolean; readonly tierChain?: boolean },
): { readonly state: LadderState; readonly decision: LadderDecision } {
  if (verdict.kind === "pass") return { state, decision: Object.freeze({ kind: "continue" }) };
  const failureClass = verdict.failureClass;
  const stop = (reason: StopReason) => ({
    state: state.stopped ? state : Object.freeze({ ...state, stopped: true }),
    decision: Object.freeze({ kind: "stop" as const, failureClass, reason }),
  });
  if (state.stopped) return stop("already_stopped");
  const target = escalationTargetFor(plan, failureClass);
  if (target.kind === "stop") return stop("class_stop");
  const timeout = verdict.source === "timeout";
  const checkKey: LadderState["escalatedOnChecks"][number] = verdict.evidence.checkId ?? "unlocated";
  const bounced = state.bouncedOnChecks ?? [];
  const located = verdict.locatedReason;
  if (
    plan.bounce === true && verdict.source === "rule" && located !== undefined && !bounced.includes(checkKey) && !state.escalatedOnChecks.includes(checkKey) &&
    [located.allowedAlternative, located.nextRequiredAction].some((t) => t !== undefined && t.trim() !== "")
  ) {
    return {
      state: Object.freeze({ ...state, bouncedOnChecks: Object.freeze([...bounced, checkKey]) }),
      decision: Object.freeze({ kind: "bounce" as const, failureClass, checkId: located.checkId, located }),
    };
  }
  if (!timeout && state.escalatedOnChecks.includes(checkKey)) return stop("repeat_after_escalation");
  const chainUp = opts?.tierChain === true && pool !== undefined ? (effortFirstUp(pool, current) ?? poolNeighbor(pool, current, "up")?.action ?? null) : undefined;
  if (chainUp === null || (chainUp === undefined && atOrAbove(current, target.action, pool))) {
    if (!timeout && !NON_STOPPING_FLAG_SOURCES.includes(verdict.source) && (plan.atTargetPolicy ?? DEFAULT_AT_TARGET_POLICY) === "stop") return stop("at_target_flag");
    return { state, decision: Object.freeze({ kind: "already_at_target" as const, action: current, failureClass }) };
  }
  if (state.escalations >= LADDER_MAX_SWITCHES) return stop("switch_budget");
  const to = chainUp ?? (opts?.effortFirstUp === true && pool !== undefined ? effortFirstUp(pool, current) : null) ?? target.action;
  return {
    state: Object.freeze({
      requestKey: state.requestKey,
      latchedAction: to,
      escalatedOnChecks: Object.freeze(state.escalatedOnChecks.includes(checkKey) ? [...state.escalatedOnChecks] : [...state.escalatedOnChecks, checkKey]),
      escalations: state.escalations + 1,
      stopped: false,
      ...(state.bouncedOnChecks !== undefined ? { bouncedOnChecks: state.bouncedOnChecks } : {}),
    }),
    decision: Object.freeze({ kind: "escalate" as const, from: current, to, failureClass, latch: "request" as const }),
  };
}

// ---------------------------------------------------------------- down path (router-v5 de-escalation, additive)

/**
 * Ladder state after an applied down-switch (src/router-v41/deescalation.ts decides; the extension applies it at a
 * quiescent boundary). The request latch moves to the lower action, so later flags are judged against it (a repeat
 * flag climbs again instead of reading as already at target), and the unwound checks leave `escalatedOnChecks`, so a
 * repeat of one escalates again rather than stopping (the de-escalation thrash guard then pins the task). The upward
 * switch counter and `stopped` are unchanged: the upward budget (LADDER_MAX_SWITCHES) is never refunded. A stopped
 * ladder is returned unchanged (a stopped request never switches).
 */
export function applyDeescalationToLadder(state: LadderState, to: ExactAction, unwound: readonly LadderState["escalatedOnChecks"][number][]): LadderState {
  if (state.stopped) return state;
  return Object.freeze({
    ...state,
    latchedAction: to,
    escalatedOnChecks: Object.freeze(state.escalatedOnChecks.filter((c) => !unwound.includes(c))),
  });
}
