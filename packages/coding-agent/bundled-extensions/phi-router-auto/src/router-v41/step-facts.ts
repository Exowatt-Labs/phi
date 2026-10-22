/**
 * Router-v5 step facts (switch `jevStepFacts`, params.stepFacts): ONE batched Jev call per settled tool step asking
 * only visible facts about that step (phase, failure shown, failure expected, failure kind, repeat without progress;
 * eval/jev/step-facts/questions-sf-v1.json, digest-pinned), optionally merged with the de-escalation questions
 * (questions-de-v1, DE_routine / DE_on_track) in the same request. Deterministic context (last calls, exit codes, files
 * touched, repeat counter) is computed by src/layers/jev/swe-step-context.ts inside the egress-guarded builder
 * tagSwebenchStepFacts. Fail closed: a missing or mistyped answer → facts unavailable (never imputed).
 *
 * Call site (integrator): extensions/experimental-continuation-gate.ts at each settled tool step on the SWE path, in
 * place of the Switchyard trajectory call when the new arm declares jevStepFacts; the facts go to fact-policy.ts.
 */

import type { JevAnswer, JevClient, JevQuestion, JevQuestionSet, PublicBenchmarkState } from "../layers/jev/client.ts";
import { jevCallLog } from "./decision-log.ts";
import { DEESCALATION_QUESTION_IDS, deescalationReadingOf, mergeQuestionSets, type DeescalationReading } from "./deescalation.ts";
import { askWithDeadline } from "./gate-jev.ts";
import { RouterV41ContractError } from "./parse.ts";
import { questionFileDigest } from "./trajectory-trigger.ts";
import { STEP_FAILURE_KINDS, STEP_PHASES, type StepFactsParams, type StepFailureKind, type StepPhase } from "./step-facts-types.ts";
import type { JevCallLog } from "./types.ts";

export const STEP_FACTS_REVISION = "step-facts/sf-v1" as const;
export const STEP_FACT_QUESTION_IDS = ["SF_failure_expected", "SF_failure_kind", "SF_failure_shown", "SF_phase", "SF_repeat_no_progress"] as const;

/** The SF question set (id → jev) of the frozen file, refused unless its file digest equals the params pin. */
export function stepFactQuestions(file: unknown, p: Pick<StepFactsParams, "questionSetDigest">): JevQuestionSet {
  const d = questionFileDigest(file);
  if (d !== p.questionSetDigest) throw new RouterV41ContractError("params.stepFacts.questionSetDigest", `pin ${p.questionSetDigest} != file ${d}`);
  const qs = (file as { questions?: { id: string; jev: JevQuestion }[] }).questions ?? [];
  const ids = qs.map((q) => q.id).sort();
  if (ids.join(",") !== STEP_FACT_QUESTION_IDS.join(",")) throw new RouterV41ContractError("step-fact questions", `unexpected ids ${ids.join(",")}`);
  const phase = qs.find((q) => q.id === "SF_phase")!.jev;
  const kind = qs.find((q) => q.id === "SF_failure_kind")!.jev;
  if (phase.type !== "choice" || Object.keys(phase.criteria).sort().join(",") !== [...STEP_PHASES].sort().join(",")) throw new RouterV41ContractError("SF_phase", "options must be STEP_PHASES");
  if (kind.type !== "choice" || Object.keys(kind.criteria).sort().join(",") !== [...STEP_FAILURE_KINDS].sort().join(",")) throw new RouterV41ContractError("SF_failure_kind", "options must be STEP_FAILURE_KINDS");
  return Object.freeze(Object.fromEntries(qs.map((q) => [q.id, q.jev])));
}

export interface StepFacts {
  /** Argmax phase (ties → Jev's choice) and its probability; full distribution kept. */
  readonly phase: StepPhase;
  readonly phaseProbability: number;
  readonly phaseProbabilities: Readonly<Record<StepPhase, number>>;
  readonly failureShown: number;
  readonly failureExpected: number;
  readonly failureKind: StepFailureKind;
  readonly failureKindProbability: number;
  readonly repeatNoProgress: number;
  /** DE readings when the DE questions were merged and answered; null otherwise. */
  readonly deescalation: DeescalationReading | null;
}

function argmax<K extends string>(a: Extract<JevAnswer, { type: "choice" }>, keys: readonly K[]): { key: K; p: number } | null {
  const probs = a.probabilities;
  if (keys.some((k) => !Number.isFinite(probs[k]))) return null;
  const best = Math.max(...keys.map((k) => probs[k]!));
  const top = keys.filter((k) => probs[k] === best);
  const key = (top as readonly string[]).includes(a.choice) ? (a.choice as K) : [...top].sort()[0]!;
  return { key, p: best };
}

const noul = (a: JevAnswer | undefined): number | null => (a?.type === "noul" && Number.isFinite(a.noul) ? a.noul : null);

/** Raw answers → facts; null = unavailable (any SF answer missing or mistyped). DE parsed only when `withDe`. */
export function stepFactsOf(answers: Readonly<Record<string, JevAnswer>> | null | undefined, withDe = false): StepFacts | null {
  if (!answers) return null;
  const ph = answers.SF_phase;
  const fk = answers.SF_failure_kind;
  const shown = noul(answers.SF_failure_shown);
  const expected = noul(answers.SF_failure_expected);
  const repeat = noul(answers.SF_repeat_no_progress);
  if (ph?.type !== "choice" || fk?.type !== "choice" || shown === null || expected === null || repeat === null) return null;
  const p = argmax(ph, STEP_PHASES);
  const k = argmax(fk, STEP_FAILURE_KINDS);
  if (p === null || k === null) return null;
  return Object.freeze({
    phase: p.key, phaseProbability: p.p,
    phaseProbabilities: Object.freeze(Object.fromEntries(STEP_PHASES.map((x) => [x, ph.probabilities[x]!]))) as Record<StepPhase, number>,
    failureShown: shown, failureExpected: expected, failureKind: k.key, failureKindProbability: k.p, repeatNoProgress: repeat,
    deescalation: withDe ? deescalationReadingOf(answers) : null,
  });
}

/** The per-step request: SF questions, plus the DE questions when merged (disjoint ids; DE ids checked). */
export function stepFactsRequest(sf: JevQuestionSet, de: JevQuestionSet | null): JevQuestionSet {
  if (de === null) return sf;
  const ids = Object.keys(de).sort().join(",");
  if (ids !== [...DEESCALATION_QUESTION_IDS].sort().join(",")) throw new RouterV41ContractError("merged DE questions", `unexpected ids ${ids}`);
  return mergeQuestionSets(sf, de);
}

export interface AskStepFactsInput {
  readonly jev: JevClient;
  /** () => tagSwebenchStepFacts({ branch }) — throwing (egress refused) is logged, never rethrown. */
  readonly state: () => PublicBenchmarkState;
  readonly questions: JevQuestionSet;
  readonly withDe: boolean;
  readonly pinnedModel: string;
  readonly deadlineMs: number;
  readonly now: () => number;
}

/** One deadline-bounded call → (facts | null, call logs, raw answers). Never throws for Jev-side problems. */
export async function askStepFacts(input: AskStepFactsInput): Promise<{ readonly facts: StepFacts | null; readonly answers: Readonly<Record<string, JevAnswer>> | null; readonly jevCalls: readonly JevCallLog[] }> {
  const none = (calls: JevCallLog[]) => ({ facts: null, answers: null, jevCalls: Object.freeze(calls) });
  let state: PublicBenchmarkState;
  try {
    state = input.state();
  } catch {
    return none([jevCallLog("step_facts", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: 0 })]);
  }
  const r = await askWithDeadline(input.jev, state, input.questions, input.deadlineMs, input.now);
  if (r.kind === "egress_refused") return none([jevCallLog("step_facts", input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs })]);
  if (r.kind === "deadline") return none([jevCallLog("step_facts", input.pinnedModel, { ok: false, failure: "deadline", latencyMs: r.latencyMs })]);
  if (r.kind === "threw") return none([]);
  const log = jevCallLog("step_facts", input.pinnedModel, r.result);
  if (!r.result.ok || log.outcome !== "ok") return none([log]);
  return { facts: stepFactsOf(r.result.answers, input.withDe), answers: r.result.answers, jevCalls: Object.freeze([log]) };
}

/** Redacted facts for the decision row (numbers and closed labels only). */
export function stepFactsFields(f: StepFacts | null, context: { readonly repeat_count: number; readonly exit_codes: readonly (number | null)[]; readonly ran_tests: boolean } | null): Readonly<Record<string, string | number | boolean | null | readonly (number | null)[]>> | null {
  if (f === null && context === null) return null;
  return Object.freeze({
    revision: STEP_FACTS_REVISION,
    ...(f === null ? { available: false } : {
      available: true, phase: f.phase, phaseProbability: f.phaseProbability, failureShown: f.failureShown, failureExpected: f.failureExpected,
      failureKind: f.failureKind, failureKindProbability: f.failureKindProbability, repeatNoProgress: f.repeatNoProgress,
      deRoutine: f.deescalation?.routine ?? null, deOnTrack: f.deescalation?.onTrack ?? null,
    }),
    ...(context === null ? {} : { repeatCount: context.repeat_count, exitCodes: [...context.exit_codes], ranTests: context.ran_tests }),
  });
}
