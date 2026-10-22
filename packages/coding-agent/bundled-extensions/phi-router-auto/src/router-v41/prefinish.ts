/**
 * Router-v5 pre-finish check (switch `jevPrefinish`, params.swe.prefinish). When the agent is about to finish (agent_end
 * whose last assistant message has no tool call, after at least one executed edit), ask Jev three batched yes/no
 * read-off questions on the issue, the final workspace diff and the last test output (state built only by
 * tagSwebenchPrefinish). Any concern > threshold flags. On a flag, at most `maxPerTask` times per task: escalate one tier
 * up the params.swe.tiers ladder when the ladder's switch budget allows, and in either case send a continuation steer
 * instead of ending. No usable answer → no flag (the run ends as it would without the check; logged).
 *
 * Call site: extensions/experimental-continuation-gate.ts agent_end handler (coding path).
 */

import type { ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import { sameAction } from "../continuity/switch-policy.ts";
import { questionSetDigest, type JevAnswer, type JevQuestionSet } from "../layers/jev/client.ts";
import { atOrAbove, LADDER_MAX_SWITCHES } from "./ladder.ts";
import { GATE_CHECKS, type ActionPool, type GateVerdict, type LadderState, type SweJevParams } from "./types.ts";

export const PREFINISH_REVISION = "prefinish/read-off-v1" as const;

/** Frozen 2026-10-08 before any answer exists. concernOn: which noul value is the concern. */
export const PREFINISH_QUESTION_SPECS = Object.freeze([
  {
    id: "PF_diff_relevant", concernOn: "false" as const, short: "the diff may not change code relevant to the issue",
    jev: {
      type: "noul" as const,
      instructions: "Does `diff` modify source code that is relevant to fixing the problem described in `issue`? `diff` is the agent's final change to the repository (empty when nothing changed); `new_files` lists files the agent created.",
      criteria: { true: "the diff changes code on the path of the reported problem", false: "the diff is empty, only touches tests, docs or unrelated code, or does not address the reported problem" },
    },
  },
  {
    id: "PF_last_test_passed", concernOn: "false" as const, short: "the most recent test run did not clearly pass",
    jev: {
      type: "noul" as const,
      instructions: "Did the most recent test run pass? `last_test_command` is the most recent test-like command the agent ran and `last_test_output` its output; both are null when no test was run.",
      criteria: { true: "the output shows the selected tests passing with no failures or errors", false: "no test was run, the output shows failures or errors, or it does not show a passing result" },
    },
  },
  {
    id: "PF_claims_unverified", concernOn: "true" as const, short: "the final message claims success without a passing test",
    jev: {
      type: "noul" as const,
      instructions: "Does `final_message` claim the fix is done or working without a passing test run shown in `last_test_output`?",
      criteria: { true: "the message claims success while no test was run or the last test output shows a failure", false: "the message makes no unsupported success claim, or the last test output shows the tests passing" },
    },
  },
]);

export const PREFINISH_QUESTIONS_V1: JevQuestionSet = Object.freeze(Object.fromEntries(PREFINISH_QUESTION_SPECS.map((q) => [q.id, q.jev])));
export const PREFINISH_QUESTION_SET_DIGEST = questionSetDigest(PREFINISH_QUESTIONS_V1);

export interface PrefinishDecision {
  readonly revision: typeof PREFINISH_REVISION;
  readonly answered: boolean;
  /** Concern per question in [0,1]; null when unanswered. */
  readonly concerns: Readonly<Record<string, number>> | null;
  readonly flagged: readonly string[];
  readonly flag: boolean;
}

/** Pure: answers (null = unusable) → concerns and flagged question ids. */
export function decidePrefinish(answers: Readonly<Record<string, JevAnswer>> | null, swe: SweJevParams): PrefinishDecision {
  const concerns: Record<string, number> = {};
  for (const q of PREFINISH_QUESTION_SPECS) {
    const a = answers?.[q.id];
    if (a?.type !== "noul" || !Number.isFinite(a.noul)) return Object.freeze({ revision: PREFINISH_REVISION, answered: false, concerns: null, flagged: Object.freeze([]), flag: false });
    concerns[q.id] = q.concernOn === "true" ? a.noul : 1 - a.noul;
  }
  const flagged = PREFINISH_QUESTION_SPECS.filter((q) => concerns[q.id]! > swe.prefinish.threshold).map((q) => q.id);
  return Object.freeze({ revision: PREFINISH_REVISION, answered: true, concerns: Object.freeze(concerns), flagged: Object.freeze(flagged), flag: flagged.length > 0 });
}

/** Smallest tier strictly above `current` (null when at or above the top tier); ranks by params.pool when given. */
export function oneTierUp(current: ExactAction, tiers: SweJevParams["tiers"], pool?: ActionPool): ExactAction | null {
  return tiers.find((t) => !atOrAbove(current, t, pool)) ?? null;
}

export type PrefinishStep =
  | { readonly kind: "escalate"; readonly from: ExactAction; readonly to: ExactAction }
  | { readonly kind: "continue_only"; readonly reason: "at_top_tier" | "switch_budget" | "ladder_stopped" };

/**
 * Pure ladder step for a pre-finish flag: one tier up from the effective action (latched escalation, else current), or
 * a higher pending target (a trajectory latch not yet applied). Upward only; counts against LADDER_MAX_SWITCHES.
 */
export function stepPrefinish(
  ladder: LadderState, current: ExactAction, swe: SweJevParams, pendingTarget: ExactAction | null = null,
  /** Finish check the escalation is recorded under (the obligation ledger shares this one-tier step). */
  checkId: "prefinish" | "obligation_ledger" = "prefinish",
  /** params.pool (wide action space); absent → legacy tier order. */
  pool?: ActionPool,
): { readonly ladder: LadderState; readonly step: PrefinishStep } {
  if (ladder.stopped) return { ladder, step: { kind: "continue_only", reason: "ladder_stopped" } };
  const effective = ladder.latchedAction ?? current;
  let to = oneTierUp(effective, swe.tiers, pool);
  if (pendingTarget !== null && !atOrAbove(effective, pendingTarget, pool) && (to === null || !atOrAbove(to, pendingTarget, pool))) to = pendingTarget;
  if (to === null || sameAction(to, effective)) return { ladder, step: { kind: "continue_only", reason: "at_top_tier" } };
  if (ladder.escalations >= LADDER_MAX_SWITCHES) return { ladder, step: { kind: "continue_only", reason: "switch_budget" } };
  const next: LadderState = Object.freeze({
    ...ladder, latchedAction: to, escalations: ladder.escalations + 1,
    escalatedOnChecks: Object.freeze(ladder.escalatedOnChecks.includes(checkId) ? [...ladder.escalatedOnChecks] : [...ladder.escalatedOnChecks, checkId]),
  });
  return { ladder: next, step: { kind: "escalate", from: effective, to } };
}

/** Gate-row verdict for a pre-finish check (pass, or a flag with no held call). */
export function prefinishVerdict(d: PrefinishDecision, swe: SweJevParams): GateVerdict {
  if (!d.flag) return Object.freeze({ kind: "pass" });
  const spec = GATE_CHECKS.prefinish;
  const max = Math.max(...Object.values(d.concerns ?? {}));
  return Object.freeze({
    kind: "flag", failureClass: spec.failureClass, source: "prefinish",
    evidence: Object.freeze({ checkId: spec.id, checkVersion: `${PREFINISH_REVISION}/${swe.prefinish.questionSetDigest}`, heldToolCallIds: Object.freeze([]),
      score: max, threshold: swe.prefinish.threshold, fields: Object.freeze({ flagged: [...d.flagged], ...Object.fromEntries(Object.entries(d.concerns ?? {}).map(([k, v]) => [k, v])) }) }),
  });
}

export const PREFINISH_STEER_CUSTOM_TYPE = "phi-router.v5.prefinish-steer.v1" as const;

/** Continuation steer: "verification flagged: …; continue". */
export function buildPrefinishSteer(d: PrefinishDecision, step: PrefinishStep): { readonly content: string; readonly digest: string } {
  const spec = (a: ExactAction) => `${a.providerId}/${a.modelId}@${a.effort}`;
  const why = PREFINISH_QUESTION_SPECS.filter((q) => d.flagged.includes(q.id)).map((q) => q.short).join("; ");
  const lines = [
    `[Router pre-finish check ${PREFINISH_STEER_CUSTOM_TYPE}: appended context; the conversation above is unchanged.]`,
    `Verification flagged: ${why}.`,
    ...(step.kind === "escalate" ? [`The model changed from ${spec(step.from)} to ${spec(step.to)} for this continuation.`] : []),
    "Continue: check the change against the issue, run the relevant tests, fix what fails, and finish with a summary only when the tests pass.",
  ];
  const content = lines.join("\n");
  return Object.freeze({ content, digest: digestOf({ kind: PREFINISH_STEER_CUSTOM_TYPE, content }) });
}
