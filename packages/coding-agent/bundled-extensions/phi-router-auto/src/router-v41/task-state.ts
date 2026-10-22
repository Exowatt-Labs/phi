/**
 * Deterministic task state per settled step (EV switching, docs/research/2026-10-09-ev-switching-and-fsm-offline.md).
 * Pure; reads only visible tool calls/results (swe-step-context.ts SettledStep), so the live router (v6Branch →
 * branchSteps) and the offline analysis (scripts/ev-fsm-offline.ts) label the same steps the same way.
 *
 * States, first match wins:
 *   - implement: the step made a successful edit/write (swe-step-context isEditCall, not an error result);
 *   - verify:    the step ran a test command and every test command in it passed (v6.ts stepTestPassed);
 *   - diagnose:  the step ran a failing test, or shows a rule failure (ruleStepFailure ≠ none);
 *   - otherwise (no edit, no test, no failure — reads, searches, scratch runs):
 *       explore    before the first edit of the task;
 *       diagnose   after an edit while the latest test/failure evidence since the last edit is a failure;
 *       verify     after an edit while the latest evidence since the last edit is a passing test;
 *       implement  after an edit with no evidence since it.
 *   - finish: the closing text-only assistant turn (no tool call); never a settled tool step, so `taskStateOf` never
 *     returns it — callers label it at agent end.
 * Progress features (offline + live, no model): `noProgress` = the step (no edit, no passing test) repeats an earlier identical call or shows the
 * same rule failure kind as the previous failing step, with no edit in between (repeatSinceEdit / swe-step-context
 * sameFailureAgain); `stuckStreak` counts consecutive noProgress steps.
 */

import { callKey, isEditCall, ruleStepFailure, sameFailureAgain, type SettledStep } from "../layers/jev/swe-step-context.ts";
import type { TestSignalsMode } from "../layers/jev/test-signals.ts";
import { stepTestPassed, stepTestResult, testCallPassed } from "./v6.ts";

export const TASK_STATE_REVISION = "task-state/v1" as const;
export const TASK_STATES = ["explore", "implement", "diagnose", "verify", "finish"] as const;
export type TaskState = (typeof TASK_STATES)[number];
export const isTaskState = (x: unknown): x is TaskState => typeof x === "string" && (TASK_STATES as readonly string[]).includes(x);

export interface StepStateLabel {
  readonly index: number;
  readonly state: Exclude<TaskState, "finish">;
  readonly edited: boolean;
  /** true pass / false fail / null no test ran. */
  readonly test: boolean | null;
  readonly failureKind: string;
  readonly noProgress: boolean;
  readonly stuckStreak: number;
  /** Consecutive steps (ending here) in implement/verify with no failure: a "steady progress" stretch. */
  readonly steadyStreak: number;
}

const edited = (s: SettledStep): boolean => s.calls.some((c) => isEditCall(c) && c.isError !== true);
/** Some call of step i repeats an identical earlier call with no successful edit in between (a re-run after an edit is progress). */
function repeatSinceEdit(steps: readonly SettledStep[], i: number): boolean {
  const keys = new Set(steps[i]!.calls.map(callKey));
  for (let j = i - 1; j >= 0; j--) {
    // Walk step j's calls latest first: a successful edit after the identical call is an edit in between.
    for (const c of [...steps[j]!.calls].reverse()) {
      if (keys.has(callKey(c))) return true;
      if (isEditCall(c) && c.isError !== true) return false;
    }
  }
  return false;
}
const testResult = (s: SettledStep, mode: TestSignalsMode): boolean | null => {
  if (mode === "general") return stepTestResult(s);
  const r = s.calls.map((c) => testCallPassed(c)).filter((x): x is boolean => x !== null);
  return r.length === 0 ? null : stepTestPassed(s);
};

/** Labels every settled step of one task (steps in episode order). */
export function labelTaskStates(steps: readonly SettledStep[], mode: TestSignalsMode = "legacy"): StepStateLabel[] {
  const out: StepStateLabel[] = [];
  let anyEdit = false;
  /** Latest test/failure evidence since the last edit: "fail" | "pass" | null. */
  let since: "fail" | "pass" | null = null;
  let stuck = 0;
  let steady = 0;
  steps.forEach((s, i) => {
    const e = edited(s);
    const t = testResult(s, mode);
    const f = ruleStepFailure(s, mode).kind;
    let state: StepStateLabel["state"];
    if (e) state = "implement";
    else if (t === true) state = "verify";
    else if (t === false || f !== "none") state = "diagnose";
    else if (!anyEdit) state = "explore";
    else state = since === "fail" ? "diagnose" : since === "pass" ? "verify" : "implement";
    if (e) { anyEdit = true; since = null; }
    if (t === true) since = "pass";
    if (t === false || (f !== "none" && t !== true)) since = anyEdit ? "fail" : since;
    const noProgress = !e && t !== true && (repeatSinceEdit(steps, i) || sameFailureAgain(steps, i, mode));
    stuck = noProgress ? stuck + 1 : 0;
    steady = (state === "implement" || state === "verify") && f === "none" && t !== false ? steady + 1 : 0;
    out.push(Object.freeze({ index: s.index, state, edited: e, test: t, failureKind: f, noProgress, stuckStreak: stuck, steadyStreak: steady }));
  });
  return out;
}

/** State of the latest settled step (null when there is none). */
export function currentTaskState(steps: readonly SettledStep[], mode: TestSignalsMode = "legacy"): StepStateLabel | null {
  return labelTaskStates(steps, mode).at(-1) ?? null;
}
