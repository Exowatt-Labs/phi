/**
 * Router-v5 trajectory trigger (switch `jevTrajectory`, params.swe.trajectory): Switchyard's escalation judge answered by
 * Jev with the screened, digest-pinned question set eval/jev/latch/questions-sy-v1.json (SY-JEV-SCREEN, 5351812; port of
 * NVIDIA-NeMo/Switchyard @ 1a0d119, Apache-2.0). Ported from scripts/jev-latch-sy.ts (verdictOf, latchStep rule sy637)
 * so src never imports scripts:
 *   verdict present: counts iff escalate (SY_escalate > doomedCut) && fresh evidence (SY_new_evidence > newEvidenceCut)
 *   && category ≠ none; same held category → streak+1, else 1; a non-counting verdict resets the streak;
 *   verdict absent (Jev failed, deadline, mismatch): streak and category preserved, no escalation this step;
 *   latch when the streak reaches `confirmations`; the latch is permanent for the request (no more steps are judged).
 * SWE declared deviation: the screen's dev cut was fitted on τ² (t = 0, the floor); the SWE arm declares doomedCut 0.5.
 *
 * Call site: extensions/experimental-continuation-gate.ts, asked in the background at each settled tool step (state built
 * only by tagSwebenchLiveTrajectory); a latch becomes a ladder flag (class visible_error, source trajectory).
 */

import type { ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import type { JevAnswer, JevQuestion, JevQuestionSet } from "../layers/jev/client.ts";
import { RouterV41ContractError } from "./parse.ts";
import { GATE_CHECKS, type GateVerdict, type SweJevParams } from "./types.ts";

export const TRAJECTORY_TRIGGER_REVISION = "trajectory-trigger/sy-jev-v1" as const;
export const SY_NONE = "none";

/** File digest: canonical JSON of the question file with every `digest` key removed (scripts/jev-checker-screen.ts). */
export function questionFileDigest(v: unknown): string {
  const strip = (x: unknown): unknown => Array.isArray(x) ? x.map(strip)
    : x !== null && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "digest").map(([k, y]) => [k, strip(y)])) : x;
  return digestOf(strip(v));
}

/** The Jev question set (id → jev) of the frozen SY file, refused unless its file digest equals the params pin. */
export function trajectoryQuestions(file: unknown, swe: SweJevParams): JevQuestionSet {
  const d = questionFileDigest(file);
  if (d !== swe.trajectory.questionSetDigest) throw new RouterV41ContractError("params.swe.trajectory.questionSetDigest", `pin ${swe.trajectory.questionSetDigest} != file ${d}`);
  const qs = (file as { questions?: { id: string; jev: JevQuestion }[] }).questions ?? [];
  const ids = qs.map((q) => q.id).sort();
  if (ids.join(",") !== "SY_category,SY_escalate,SY_new_evidence") throw new RouterV41ContractError("trajectory questions", `unexpected ids ${ids.join(",")}`);
  return Object.freeze(Object.fromEntries(qs.map((q) => [q.id, q.jev])));
}

export interface TrajectoryVerdict {
  readonly doomed: number;
  /** Switchyard label with the a_..f_ prefix stripped ("none" included). */
  readonly category: string;
  readonly newEvidence: number;
}

/** Raw answers → verdict; null = judge unavailable (missing or mistyped answer). Category = argmax, ties to Jev's choice. */
export function trajectoryVerdictOf(answers: Readonly<Record<string, JevAnswer>> | null | undefined): TrajectoryVerdict | null {
  if (!answers) return null;
  const e = answers.SY_escalate;
  const c = answers.SY_category;
  const n = answers.SY_new_evidence;
  if (e?.type !== "noul" || !Number.isFinite(e.noul) || n?.type !== "noul" || !Number.isFinite(n.noul) || c?.type !== "choice") return null;
  const probs = Object.entries(c.probabilities);
  if (probs.length === 0) return null;
  const best = Math.max(...probs.map(([, p]) => p));
  const top = probs.filter(([, p]) => p === best).map(([k]) => k);
  const key = top.includes(c.choice) ? c.choice : top.sort()[0]!;
  return Object.freeze({ doomed: e.noul, category: key.replace(/^[a-f]_/, ""), newEvidence: n.noul });
}

export interface TrajectoryState {
  readonly streak: number;
  readonly category: string | null;
  readonly latched: boolean;
  /** Steps judged (verdict present or not). */
  readonly steps: number;
  readonly unavailable: number;
}

export function initialTrajectoryState(): TrajectoryState {
  return Object.freeze({ streak: 0, category: null, latched: false, steps: 0, unavailable: 0 });
}

export type TrajectoryStep =
  | { readonly kind: "latched_already"; readonly state: TrajectoryState }
  | { readonly kind: "unavailable"; readonly state: TrajectoryState }
  | { readonly kind: "reading"; readonly state: TrajectoryState; readonly counted: boolean; readonly verdict: TrajectoryVerdict }
  | { readonly kind: "latch"; readonly state: TrajectoryState; readonly verdict: TrajectoryVerdict; readonly category: string; readonly streak: number };

/** Pure Switchyard latch step (rule sy637). */
export function stepTrajectory(s: TrajectoryState, v: TrajectoryVerdict | null, swe: SweJevParams): TrajectoryStep {
  if (s.latched) return { kind: "latched_already", state: s };
  const steps = s.steps + 1;
  if (v === null) return { kind: "unavailable", state: Object.freeze({ ...s, steps, unavailable: s.unavailable + 1 }) };
  const p = swe.trajectory;
  const counted = v.doomed > p.doomedCut && v.newEvidence > p.newEvidenceCut && v.category !== SY_NONE;
  if (!counted) return { kind: "reading", counted, verdict: v, state: Object.freeze({ ...s, steps, streak: 0, category: null }) };
  const streak = s.category === v.category ? s.streak + 1 : 1;
  const latched = streak >= p.confirmations;
  const state = Object.freeze({ ...s, steps, streak, category: v.category, latched });
  return latched ? { kind: "latch", state, verdict: v, category: v.category, streak } : { kind: "reading", counted, verdict: v, state };
}

/** Ladder flag for a latch: check trajectory_judge, source trajectory, class visible_error (GATE_CHECKS). */
export function trajectoryLadderVerdict(latch: Extract<TrajectoryStep, { kind: "latch" }>, toolCallIds: readonly string[], swe: SweJevParams): Extract<GateVerdict, { kind: "flag" }> {
  const spec = GATE_CHECKS.trajectory_judge;
  return Object.freeze({
    kind: "flag", failureClass: spec.failureClass, source: "trajectory",
    evidence: Object.freeze({
      checkId: spec.id, checkVersion: `${TRAJECTORY_TRIGGER_REVISION}/${swe.trajectory.questionSetDigest}`, heldToolCallIds: Object.freeze([...toolCallIds]),
      score: latch.verdict.doomed, threshold: swe.trajectory.doomedCut,
      fields: Object.freeze({ category: latch.category, streak: latch.streak, newEvidence: latch.verdict.newEvidence, stepsJudged: latch.state.steps }),
    }),
  });
}

export const TRAJECTORY_NOTE_CUSTOM_TYPE = "phi-router.v5.trajectory-note.v1" as const;

const CATEGORY_TEXT: Readonly<Record<string, string>> = Object.freeze({
  repetition: "repeating the same actions or the same failing call",
  false_progress: "moving on while the latest results show a failure",
  drift: "drifting away from the issue",
  desperation: "giving up or flailing",
  capability_gap: "repeatedly getting a hard step almost right",
});

/** Appended note after a trajectory escalation (nothing was held; every call above executed). */
export function buildTrajectoryNote(category: string, streak: number, from: ExactAction, to: ExactAction): { readonly content: string; readonly digest: string } {
  const spec = (a: ExactAction) => `${a.providerId}/${a.modelId}@${a.effort}`;
  const lines = [
    `[Router handoff note ${TRAJECTORY_NOTE_CUSTOM_TYPE}: appended context for the model now handling this conversation; the conversation above is unchanged.]`,
    `The model changed from ${spec(from)} to ${spec(to)} because a trajectory check judged the run likely stuck: ${CATEGORY_TEXT[category] ?? category} (${streak} consecutive fresh readings).`,
    "Every tool call above was executed; its result is in the conversation. Nothing was held or undone.",
    "Next: re-read the issue and the latest tool output, state what is actually failing, and change approach rather than retrying the same step.",
  ];
  const content = lines.join("\n");
  return Object.freeze({ content, digest: digestOf({ kind: TRAJECTORY_NOTE_CUSTOM_TYPE, content }) });
}
