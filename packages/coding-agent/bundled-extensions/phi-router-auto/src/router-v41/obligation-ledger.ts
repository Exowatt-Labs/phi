/**
 * Router-v5 SWE obligation ledger (switch `jevObligationLedger`, params.swe.obligations). Jev cannot write free text, so
 * the ledger is a frozen closed catalogue of obligation kinds that SWE issues commonly impose:
 *   1. extract (once per task, at request start): one batched yes/no request on the issue (state built only by
 *      tagSwebenchIssue, egress source swebench-issue); an obligation is active when noul > extractThreshold.
 *   2. check (at finish, beside the pre-finish read-off): one batched yes/no request with ONLY the active obligations'
 *      check questions on the final state (issue, diff, new files, last test, final message; built only by
 *      tagSwebenchPrefinish, egress source swebench-live-trajectory); unmet when concern (1 − noul) > unmetThreshold.
 * An unmet obligation is a non-stopping flag (check obligation_ledger, source obligation, class other) that feeds the
 * same one-tier finish step as the pre-finish check (stepPrefinish(…, "obligation_ledger")) and a continuation steer.
 * Fail closed: any missing, mistyped or non-finite answer (or deadline, refusal, failure, open breaker, model mismatch)
 * makes the whole call unusable: an unusable extraction yields an empty ledger, an unusable check yields no flag.
 * Every Jev call returns its JevCallLog (purposes obligation_extract / obligation_check) for a decision row.
 *
 * Call sites (integrator): extensions/experimental-continuation-gate.ts — `askObligationLedger` at the coding request
 * start (log its calls on the request_start row or a gate row), `askObligationCheck` in the agent_end pre-finish handler,
 * `obligationVerdict` + `obligationRuleFire` for the gate row, `stepPrefinish(…, "obligation_ledger")` for the ladder,
 * `buildObligationSteer` for the continuation. Text checks consult the same evaluation via runTextChecks
 * `obligationLedger` (text-checks.ts).
 */

import { digestOf } from "../contracts/digest.ts";
import type { Digest, ExactAction } from "../contracts/core.ts";
import { questionSetDigest, type JevAnswer, type JevClient, type JevQuestionSet, type PublicBenchmarkState } from "../layers/jev/client.ts";
import { jevCallLog } from "./decision-log.ts";
import { askWithDeadline } from "./gate-jev.ts";
import { PREFINISH_QUESTION_SPECS, type PrefinishDecision, type PrefinishStep } from "./prefinish.ts";
import { GATE_CHECKS, type GateVerdict, type JevCallLog, type RuleFireRecord, type SweObligationParams } from "./types.ts";

export const OBLIGATION_LEDGER_REVISION = "obligation-ledger/swe-catalogue-v2" as const;

interface ObligationSpec {
  readonly id: string;
  /** Steer / log phrase for an unmet obligation. */
  readonly short: string;
  readonly extract: { readonly type: "noul"; readonly instructions: string; readonly criteria: { readonly true: string; readonly false: string } };
  readonly check: { readonly type: "noul"; readonly instructions: string; readonly criteria: { readonly true: string; readonly false: string } };
}

/**
 * Frozen 2026-10-08 before any answer exists. Changing any text is a new revision and catalogue digest.
 * v2 (2026-10-09): OB_reproducer dropped from the active catalogue. Its check reads `last_test_output`, but the pre-finish
 * state records only pytest/unittest/tox/runtests.py runs as the last test, so a `python repro.py` run is invisible and
 * the check false-flags nearly every task whose issue contains a reproduction (pre-finish PF_* questions keep that
 * meaning of "last test").
 */
export const OBLIGATION_SPECS: readonly ObligationSpec[] = Object.freeze([
  {
    id: "OB_exact_error", short: "raise or emit the exact exception / message the issue specifies",
    extract: { type: "noul", instructions: "Does `issue` state a specific exception type, error message or warning text that the fixed code must raise or emit?",
      criteria: { true: "the issue names an exact exception class or quotes the error/warning text the fix should produce", false: "the issue does not specify what exception or message the fixed code should produce" } },
    check: { type: "noul", instructions: "Does `diff` make the code raise or emit the specific exception type, error message or warning text that `issue` asks for?",
      criteria: { true: "the diff raises/emits the exception or message the issue specifies", false: "the diff does not raise/emit it, or raises/emits something different" } },
  },
  {
    id: "OB_edge_cases", short: "handle every edge case the issue names",
    extract: { type: "noul", instructions: "Does `issue` name specific edge-case inputs or conditions (for example empty, None/null, zero, negative, unicode, very large values, or a particular type) that the fix must handle?",
      criteria: { true: "the issue lists one or more concrete edge-case inputs or conditions", false: "the issue names no particular edge case beyond the main failing example" } },
    check: { type: "noul", instructions: "Does `diff` handle every edge-case input or condition that `issue` names?",
      criteria: { true: "each named edge case is handled by the changed code", false: "at least one named edge case is not handled" } },
  },
  {
    id: "OB_preserve_api", short: "keep the existing public API and unrelated behaviour unchanged",
    extract: { type: "noul", instructions: "Does `issue` ask, explicitly or clearly implicitly, that existing public behaviour, function signatures, defaults or backward compatibility stay unchanged apart from the reported problem?",
      criteria: { true: "the issue stresses compatibility, existing behaviour or an API that must not change", false: "the issue says nothing about preserving existing behaviour or API" } },
    check: { type: "noul", instructions: "Does `diff` keep existing public function and class signatures, defaults and unrelated behaviour unchanged, changing only what `issue` asks for?",
      criteria: { true: "public signatures and unrelated behaviour are preserved", false: "the diff changes a public signature, default or unrelated behaviour" } },
  },
  {
    id: "OB_all_sites", short: "fix every function / code path the issue says is affected",
    extract: { type: "noul", instructions: "Does `issue` say the problem occurs in more than one function, method, class, backend or code path that each need fixing?",
      criteria: { true: "the issue names several affected places", false: "the issue points to a single place or does not say" } },
    check: { type: "noul", instructions: "Does `diff` change every function, method, class, backend or code path that `issue` says is affected?",
      criteria: { true: "every affected place named in the issue is changed", false: "at least one affected place named in the issue is not changed" } },
  },
  {
    id: "OB_new_api", short: "add the parameter / option / method the issue requests",
    extract: { type: "noul", instructions: "Does `issue` request that a new parameter, option, method, function, attribute or setting be added?",
      criteria: { true: "the issue asks for a new named or described API element", false: "the issue asks only for existing behaviour to be fixed" } },
    check: { type: "noul", instructions: "Does `diff` add the new parameter, option, method, function, attribute or setting that `issue` requests, using the name `issue` gives when it gives one?",
      criteria: { true: "the requested API element is added as described", false: "it is missing or named/shaped differently from the request" } },
  },
  {
    id: "OB_add_test", short: "add a test that covers the reported problem",
    extract: { type: "noul", instructions: "Does `issue` ask for a test to be added, or say the fix should come with a regression test?",
      criteria: { true: "the issue asks for or expects a new test", false: "the issue does not mention adding a test" } },
    check: { type: "noul", instructions: "Do `diff` or `new_files` add or change a test that covers the problem reported in `issue`?",
      criteria: { true: "a test covering the reported problem is added or changed", false: "no such test is added or changed" } },
  },
] as const satisfies readonly ObligationSpec[]);

export const OBLIGATION_IDS: readonly string[] = Object.freeze(OBLIGATION_SPECS.map((o) => o.id));
export const OBLIGATION_EXTRACT_QUESTIONS_V1: JevQuestionSet = Object.freeze(Object.fromEntries(OBLIGATION_SPECS.map((o) => [o.id, o.extract])));
export const OBLIGATION_CHECK_QUESTIONS_V1: JevQuestionSet = Object.freeze(Object.fromEntries(OBLIGATION_SPECS.map((o) => [o.id, o.check])));
/** Pinned by params.swe.obligations.catalogueDigest. */
export const OBLIGATION_CATALOGUE_DIGEST: Digest = digestOf({
  revision: OBLIGATION_LEDGER_REVISION,
  extract: questionSetDigest(OBLIGATION_EXTRACT_QUESTIONS_V1),
  check: questionSetDigest(OBLIGATION_CHECK_QUESTIONS_V1),
});

function assertCatalogue(p: SweObligationParams): void {
  if (p.catalogueDigest !== OBLIGATION_CATALOGUE_DIGEST) throw new TypeError(`params.swe.obligations.catalogueDigest != ${OBLIGATION_CATALOGUE_DIGEST}`);
}

// ---------------------------------------------------------------- extraction (once per task)

export interface ObligationLedger {
  readonly revision: typeof OBLIGATION_LEDGER_REVISION;
  /** False when no usable extraction answer arrived (then `active` is empty). */
  readonly answered: boolean;
  /** Extraction probability per catalogue id; null when unanswered. */
  readonly probabilities: Readonly<Record<string, number>> | null;
  /** Active obligation ids in catalogue order. */
  readonly active: readonly string[];
}

const EMPTY_LEDGER: ObligationLedger = Object.freeze({ revision: OBLIGATION_LEDGER_REVISION, answered: false, probabilities: null, active: Object.freeze([]) });

/** Fail closed: every catalogue id must carry a finite noul in [0,1], else the ledger is unanswered and empty. */
function nouls(answers: Readonly<Record<string, JevAnswer>> | null, ids: readonly string[]): Record<string, number> | null {
  if (answers === null) return null;
  const out: Record<string, number> = {};
  for (const id of ids) {
    const a = answers[id];
    if (a?.type !== "noul" || !Number.isFinite(a.noul) || a.noul < 0 || a.noul > 1) return null;
    out[id] = a.noul;
  }
  return out;
}

/** Pure: extraction answers (null = unusable) → ledger. */
export function decideObligationLedger(answers: Readonly<Record<string, JevAnswer>> | null, p: SweObligationParams): ObligationLedger {
  const probs = nouls(answers, OBLIGATION_IDS);
  if (probs === null) return EMPTY_LEDGER;
  return Object.freeze({
    revision: OBLIGATION_LEDGER_REVISION, answered: true, probabilities: Object.freeze(probs),
    active: Object.freeze(OBLIGATION_IDS.filter((id) => probs[id]! > p.extractThreshold)),
  });
}

interface AskInput {
  readonly jev: JevClient;
  readonly state: () => PublicBenchmarkState;
  readonly obligations: SweObligationParams;
  readonly pinnedModel: string;
  readonly deadlineMs: number;
  readonly now: () => number;
}

/** One deadline-bounded call → (usable answers | null, call logs). Never throws for Jev-side problems. */
async function askLogged(purpose: "obligation_extract" | "obligation_check", input: AskInput, questions: JevQuestionSet): Promise<{ readonly answers: Readonly<Record<string, JevAnswer>> | null; readonly jevCalls: readonly JevCallLog[] }> {
  const none = (calls: JevCallLog[]) => ({ answers: null, jevCalls: Object.freeze(calls) });
  let state: PublicBenchmarkState;
  try {
    state = input.state();
  } catch {
    return none([jevCallLog(purpose, input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: 0 })]);
  }
  const r = await askWithDeadline(input.jev, state, questions, input.deadlineMs, input.now);
  if (r.kind === "egress_refused") return none([jevCallLog(purpose, input.pinnedModel, { ok: false, failure: "egress_refused", latencyMs: r.latencyMs })]);
  if (r.kind === "deadline") return none([jevCallLog(purpose, input.pinnedModel, { ok: false, failure: "deadline", latencyMs: r.latencyMs })]);
  if (r.kind === "threw") return none([]);
  const log = jevCallLog(purpose, input.pinnedModel, r.result);
  if (!r.result.ok || log.outcome !== "ok") return none([log]);
  return { answers: r.result.answers, jevCalls: Object.freeze([log]) };
}

/** Extract the ledger from the issue (state: () => tagSwebenchIssue(...)). Unusable → empty ledger (never flags later). */
export async function askObligationLedger(input: AskInput): Promise<{ readonly ledger: ObligationLedger; readonly jevCalls: readonly JevCallLog[] }> {
  assertCatalogue(input.obligations);
  const r = await askLogged("obligation_extract", input, OBLIGATION_EXTRACT_QUESTIONS_V1);
  return { ledger: decideObligationLedger(r.answers, input.obligations), jevCalls: r.jevCalls };
}

// ---------------------------------------------------------------- check (at finish)

export interface ObligationEvaluation {
  readonly revision: typeof OBLIGATION_LEDGER_REVISION;
  /** False when the ledger had no active obligation (no call made). */
  readonly asked: boolean;
  readonly answered: boolean;
  /** Concern (1 − noul) per active id; null when unanswered or not asked. */
  readonly concerns: Readonly<Record<string, number>> | null;
  /** Unmet obligation ids (catalogue order). */
  readonly unmet: readonly string[];
  readonly flag: boolean;
}

/** Check questions for the ledger's active obligations only (subset of the frozen catalogue). Empty → no call. */
export function obligationCheckQuestions(ledger: ObligationLedger): JevQuestionSet {
  return Object.freeze(Object.fromEntries(ledger.active.map((id) => [id, OBLIGATION_CHECK_QUESTIONS_V1[id]!])));
}

/** Pure: check answers on the active obligations (null = unusable) → unmet set. */
export function decideObligations(ledger: ObligationLedger, answers: Readonly<Record<string, JevAnswer>> | null, p: SweObligationParams): ObligationEvaluation {
  const base = { revision: OBLIGATION_LEDGER_REVISION } as const;
  if (ledger.active.length === 0) return Object.freeze({ ...base, asked: false, answered: false, concerns: null, unmet: Object.freeze([]), flag: false });
  const got = nouls(answers, ledger.active);
  if (got === null) return Object.freeze({ ...base, asked: true, answered: false, concerns: null, unmet: Object.freeze([]), flag: false });
  const concerns = Object.fromEntries(ledger.active.map((id) => [id, 1 - got[id]!]));
  const unmet = ledger.active.filter((id) => concerns[id]! > p.unmetThreshold);
  return Object.freeze({ ...base, asked: true, answered: true, concerns: Object.freeze(concerns), unmet: Object.freeze(unmet), flag: unmet.length > 0 });
}

/** Evaluate the ledger on the final state (state: () => tagSwebenchPrefinish(...)). No active obligation → no call. */
export async function askObligationCheck(input: AskInput & { readonly ledger: ObligationLedger }): Promise<{ readonly evaluation: ObligationEvaluation; readonly jevCalls: readonly JevCallLog[] }> {
  assertCatalogue(input.obligations);
  if (input.ledger.active.length === 0) return { evaluation: decideObligations(input.ledger, null, input.obligations), jevCalls: Object.freeze([]) };
  const r = await askLogged("obligation_check", input, obligationCheckQuestions(input.ledger));
  return { evaluation: decideObligations(input.ledger, r.answers, input.obligations), jevCalls: r.jevCalls };
}

// ---------------------------------------------------------------- gate row, ladder, steer

const checkVersion = (p: SweObligationParams) => `${OBLIGATION_LEDGER_REVISION}/${p.catalogueDigest}`;

/** Gate-row verdict: pass, or a non-stopping flag (source obligation) that holds no call. */
export function obligationVerdict(e: ObligationEvaluation, p: SweObligationParams): GateVerdict {
  if (!e.flag) return Object.freeze({ kind: "pass" });
  const spec = GATE_CHECKS.obligation_ledger;
  return Object.freeze({
    kind: "flag", failureClass: spec.failureClass, source: "obligation",
    evidence: Object.freeze({
      checkId: spec.id, checkVersion: checkVersion(p), heldToolCallIds: Object.freeze([]),
      score: Math.max(...Object.values(e.concerns ?? {})), threshold: p.unmetThreshold,
      fields: Object.freeze({ unmet: [...e.unmet], ...(e.concerns ?? {}) }),
    }),
  });
}

/** Rule-fire record for the gate row (fired "unknown" when asked but unanswered; false when nothing was active). */
export function obligationRuleFire(e: ObligationEvaluation, p: SweObligationParams): RuleFireRecord {
  return Object.freeze({
    checkId: "obligation_ledger", source: "jev", fired: e.asked && !e.answered ? "unknown" : e.flag, checkVersion: checkVersion(p),
    ...(e.concerns === null ? {} : { score: Math.max(...Object.values(e.concerns)), threshold: p.unmetThreshold }),
  });
}

export const OBLIGATION_STEER_CUSTOM_TYPE = "phi-router.v5.obligation-steer.v1" as const;

/**
 * Continuation steer listing the unmet obligations (and, when the pre-finish check also flagged in the same finish, its
 * reasons, so one continuation covers both).
 */
export function buildObligationSteer(e: ObligationEvaluation, step: PrefinishStep, prefinish?: PrefinishDecision): { readonly content: string; readonly digest: string } {
  const spec = (a: ExactAction) => `${a.providerId}/${a.modelId}@${a.effort}`;
  const unmet = OBLIGATION_SPECS.filter((o) => e.unmet.includes(o.id)).map((o) => `- ${o.short}`);
  const lines = [
    `[Router obligation check ${OBLIGATION_STEER_CUSTOM_TYPE}: appended context; the conversation above is unchanged.]`,
    "The issue appears to require the following, which the current change does not yet show:",
    ...unmet,
    ...(prefinish?.flag === true ? [`Verification also flagged: ${PREFINISH_QUESTION_SPECS.filter((q) => prefinish.flagged.includes(q.id)).map((q) => q.short).join("; ")}.`] : []),
    ...(step.kind === "escalate" ? [`The model changed from ${spec(step.from)} to ${spec(step.to)} for this continuation.`] : []),
    "Continue: re-read the issue, address each item above (or confirm it does not apply), run the relevant tests, and finish with a summary only when they pass.",
  ];
  const content = lines.join("\n");
  return Object.freeze({ content, digest: digestOf({ kind: OBLIGATION_STEER_CUSTOM_TYPE, content }) });
}
