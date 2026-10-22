/**
 * OWNER: gate builder. Commit gate (design v4.1 step 2; SPEC §34.2–34.3): tool-semantics hold before any
 * irreversible/terminal call, deterministic guards, one batched Jev request under a 3 s deadline, fail closed.
 *
 * Reuse (do not re-implement):
 * - hold point: `pi.on("tool_call")` → `writeGateAtToolCall` in extensions/experimental-continuation-gate.ts
 *   (batch cache, `heldCallIds`, held-call reconciliation, `not_executed` rows); the v4.1 gate is a new decision
 *   inside that path, not a new hook.
 * - S8: `proposedBatchSignal(...).identityItemSwap` / rule `identity_item_swap` (src/continuity/write-gate.ts).
 * - arg_grounding: `checkArgGrounding(batch, ctx, "near_variant_v2")` (src/continuity/arg-grounding.ts) over
 *   `writeVerifyContextFromBranch` (src/continuity/write-verify.ts).
 * - repeated_identity_ask: T3 ported to gate-rules.ts `repeatedIdentityAsk` (text turn; not evaluated on a held batch).
 * - step class: `classifyStep` + domain adapters (src/continuity/step-phase.ts, domain-adapters/*).
 * - Jev: `createJevClient` + `tagTau2Trajectory` (src/layers/jev/); question text from
 *   eval/jev/checker/questions-v1.json (W1_confirmed, W2_grounded) and questions-e3b-v1.json (E1_human_requested);
 *   concern scoring as `concernOf` in scripts/jev-checker-screen.ts.
 */

import { EFFORT_LEVELS, type ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import type { StepEvent, DomainAdapter } from "../continuity/step-phase.ts";
import type { WriteVerifyContext } from "../continuity/write-verify.ts";
import {
  JevEgressRefused, asJevState, questionSetDigest, tagSwebenchLiveTrajectory, tagTau2LiveTrajectory,
  type JevAnswer, type JevClient, type JevQuestion, type JevQuestionSet, type PublicBenchmarkState, type Tau2LiveCellContext,
} from "../layers/jev/client.ts";
import { classifyCodingBatch, codingDestructiveRule, codingWorkFromBranch, describeCodingWork, CODING_RULE_VERSION, type CodingBatchClassification, type CodingRuleContext } from "./coding-gate-rules.ts";
import { CODING_GATE_REVISION, isCodingGateType, selectCodingGateQuestions, selectCodingReaskQuestions } from "./coding-gate.ts";
import { jevCallLog } from "./decision-log.ts";
import { askWithDeadline, concernOf } from "./gate-jev.ts";
import { averagedConcern, isAmbiguous, type ReaskSelection } from "./gate-reask.ts";
import { argGroundingRule, identityItemSwapRule, RULE_CHECK_VERSIONS, transferPendingWritesRule, type RuleResult } from "./gate-rules.ts";
import { RouterV41ContractError, toolSemanticsDigest } from "./parse.ts";
import {
  CODING_JEV_GATE_CHECK_IDS, GATE_CHECK_IDS, GATE_CHECKS, JEV_GATE_CHECK_IDS, TOOL_SEMANTICS_SCHEMA, UNLOCATED_FLAG_CLASS,
  escalationTargetFor, isGatedSemantic, toolSemanticOf,
  type EscalationPlan, type EscalationTarget,
  type CodingJevGateCheckId, type GateCheckId, type GateEvidence, type GateVerdict, type JevCallLog, type JevGateCheckId, type JsonValue,
  type RouterV41Params, type RuleFireRecord, type RuleGateCheckId, type ToolSemanticKind, type ToolSemanticsTable,
} from "./types.ts";

export interface HeldCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: unknown;
}

export interface GateInput {
  readonly requestKey: string;
  readonly stepIndex: number;
  /** The whole proposed batch; the gate holds all or none (§34.2: no partial execution). Must be non-empty. */
  readonly batch: readonly HeldCall[];
  /** Events strictly before the proposed batch (the pending assistant step is NOT included). */
  readonly history: readonly StepEvent[];
  readonly verifyContext: WriteVerifyContext;
  /**
   * Tagged public-benchmark trajectory for Jev. When null and `live` is given, the state is built from the live branch
   * with `tagTau2LiveTrajectory`; when neither yields a state → Jev checks are unanswered → timeout flag (fail closed).
   */
  readonly trajectory: PublicBenchmarkState | null;
  /** Live τ² native-cell branch (SPEC §5, c5fc682); the pending message is the one declaring `batch[0].toolCallId`. */
  readonly live?: {
    readonly cell: Tau2LiveCellContext;
    readonly branch: readonly unknown[];
    /** Pinned public τ² policy text, or null to omit it (as in the E3/E3b states). */
    readonly policy: string | readonly string[] | null;
    /** Defaults to process.env (the native-cell run flag `TAU2_LIVE_CELL_ENV`). */
    readonly env?: Readonly<Record<string, string | undefined>>;
  };
  readonly currentAction: ExactAction;
  /**
   * Coding path (router-v5 coding gate; required when deps.typeLabel is a coding label and switches.codingGate is on):
   * the task checkout the rules classify against, and the live Phi branch of THIS SWE cell for the Jev state
   * (tagSwebenchLiveTrajectory; the pending message is the one declaring batch[0].toolCallId).
   */
  readonly coding?: CodingRuleContext & {
    readonly branch: readonly unknown[];
    /** Defaults to process.env (the SWE cell marker SWEBENCH_CELL_ENV). */
    readonly env?: Readonly<Record<string, string | undefined>>;
  };
}

export interface GateDeps {
  readonly params: RouterV41Params;
  readonly semantics: ToolSemanticsTable;
  readonly adapter: DomainAdapter;
  /** null when switches.jevGate is false. */
  readonly jev: JevClient | null;
  /** Frozen selected questions; its questionSetDigest must equal params.gate.questionSetDigest. */
  readonly questions: JevQuestionSet | null;
  readonly now: () => number;
  /** Request type label (recognized or given). A coding label with switches.codingGate routes to the coding path. */
  readonly typeLabel?: string | null;
  /**
   * τ² follow-up set for switches.gateJevReask (`selectGateReaskQuestions(params, questions-l2-v1.json)`); null/absent
   * while the re-ask is on and params.gateReask.questionSetDigest is set → an ambiguous answer fails closed (timeout).
   * The coding follow-up set is built from params (`selectCodingReaskQuestions`).
   */
  readonly reask?: ReaskSelection | null;
}

export interface GateEvaluation {
  readonly verdict: GateVerdict;
  /** Every enabled check that applied, fired or not. */
  readonly ruleFires: readonly RuleFireRecord[];
  readonly jevCalls: readonly JevCallLog[];
  readonly wallMs: number;
  /** Coding path only: the rules' classification of the batch (categories/verbs per call; no paths or arguments). */
  readonly coding?: CodingBatchClassification;
}

// ---------------------------------------------------------------- tool semantics

export const TOOL_SEMANTICS_PROJECTION_VERSION = "adapter-projection-v1" as const;

/** Project a §34.1 domain adapter: read→read, write→irreversible (τ² DB writes cannot be undone), transfer→terminal. */
export function toolSemanticsFromAdapter(adapter: DomainAdapter): ToolSemanticsTable {
  const entries: Record<string, ToolSemanticKind> = {};
  const put = (names: readonly string[], kind: ToolSemanticKind): void => {
    for (const n of names) {
      if (Object.hasOwn(entries, n)) throw new RouterV41ContractError(`toolSemantics.entries.${n}`, `tool listed in two adapter lists of ${adapter.id}`);
      entries[n] = kind;
    }
  };
  put(adapter.readTools, "read");
  put(adapter.writeTools, "irreversible");
  put(adapter.transferTools, "terminal");
  const body = { schema: TOOL_SEMANTICS_SCHEMA, id: adapter.id, version: `${adapter.version}+${TOOL_SEMANTICS_PROJECTION_VERSION}`, entries: Object.freeze(entries) };
  return Object.freeze({ ...body, digest: toolSemanticsDigest(body) });
}

/** True when any call in the batch is gated (irreversible/terminal; unknown tools count as irreversible). */
export function batchNeedsGate(semantics: ToolSemanticsTable, batch: readonly HeldCall[]): boolean {
  return batch.some((c) => isGatedSemantic(toolSemanticOf(semantics, c.toolName)));
}

// ---------------------------------------------------------------- questions

/** sha256 over canonical JSON (keys sorted, `digest` dropped) of the frozen question files (scripts/jev-checker-screen.ts). */
export const GATE_QUESTION_FILE_DIGESTS: readonly string[] = Object.freeze([
  "sha256:df640c0d849c2537d37743c1976568ea9201e2aab780e1e961fa7751d9dd043c", // questions-v1.json (W1, W2)
  "sha256:d2424bf7f93b109cda188f89d112a63c69f65ce474bf1a1736b0b846b55850c5", // questions-e3b-v1.json (E1)
]);
/** `questionSetDigest` of the v4.1 default batch {E1_human_requested, W1_confirmed, W2_grounded}; params pin this. */
export const V41_GATE_QUESTION_SET_DIGEST = "sha256:5dc853e9ef7103990c16c47b32499db25ed86368338c966ca068728023c73418" as const;

function fileDigest(v: unknown): string {
  const strip = (x: unknown): unknown => Array.isArray(x) ? x.map(strip)
    : x !== null && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "digest").map(([k, y]) => [k, strip(y)])) : x;
  return digestOf(strip(v));
}

interface FrozenQuestion { readonly id: string; readonly appliesTo: readonly string[]; readonly concernOn: string; readonly jev: JevQuestion }

function enabledJevChecks(params: RouterV41Params): JevGateCheckId[] {
  if (!params.switches.jevGate) return [];
  return JEV_GATE_CHECK_IDS.filter((c) => params.gate.checks.includes(c));
}

/** Build the batched Jev question set for the enabled Jev checks from the frozen question files. */
export function selectGateQuestions(params: RouterV41Params, questionFiles: readonly unknown[]): JevQuestionSet {
  const checks = enabledJevChecks(params);
  if (checks.length === 0) throw new RouterV41ContractError("gate.checks", "no Jev check is enabled");
  const byId = new Map<string, FrozenQuestion>();
  questionFiles.forEach((f, i) => {
    if (!GATE_QUESTION_FILE_DIGESTS.includes(fileDigest(f))) throw new RouterV41ContractError(`questionFiles[${i}]`, "not a pinned frozen question file");
    for (const q of (f as { questions: FrozenQuestion[] }).questions) {
      if (byId.has(q.id)) throw new RouterV41ContractError(`questionFiles[${i}].${q.id}`, "duplicate question id across files");
      byId.set(q.id, q);
    }
  });
  const out: Record<string, JevQuestion> = {};
  for (const c of checks) {
    const spec = GATE_CHECKS[c];
    const q = byId.get(spec.jevQuestionId!);
    if (q === undefined) throw new RouterV41ContractError(`gate.${c}`, `question ${spec.jevQuestionId} not found in the question files`);
    if (q.jev.type !== "noul" || q.concernOn !== spec.concernOn || !spec.appliesTo.every((k) => q.appliesTo.includes(k))) {
      throw new RouterV41ContractError(`gate.${c}`, `question ${q.id} does not match the check spec (noul, concernOn ${spec.concernOn}, appliesTo ${spec.appliesTo.join(",")})`);
    }
    out[q.id] = q.jev;
  }
  const qs = Object.freeze(out);
  const d = questionSetDigest(qs);
  if (d !== params.gate.questionSetDigest) throw new RouterV41ContractError("gate.questionSetDigest", `params pin ${String(params.gate.questionSetDigest)}, selected questions digest ${d}`);
  return qs;
}

// ---------------------------------------------------------------- evaluation

type JevFailureCause = NonNullable<GateEvidence["jevFailure"]>;
type JevCheckId = JevGateCheckId | CodingJevGateCheckId;
type JevOutcome =
  | { readonly kind: "answered"; readonly concerns: ReadonlyMap<JevCheckId, number>; readonly state: PublicBenchmarkState }
  | { readonly kind: "unusable"; readonly failure: JevFailureCause; readonly cause: string };
type AskOutcome =
  | { readonly kind: "answered"; readonly answers: Readonly<Record<string, JevAnswer>> }
  | { readonly kind: "unusable"; readonly failure: JevFailureCause; readonly cause: string };

const JEV_CHECK_VERSION = (params: RouterV41Params): string => `jev-questions/${String(params.gate.questionSetDigest)}`;
const CODING_JEV_CHECK_VERSION = (params: RouterV41Params): string => `${CODING_GATE_REVISION}/${String(params.codingGate?.questionSetDigest ?? null)}`;

/** Where the Jev phase reads its question set, state and deadline from (τ² gate or coding gate). */
interface JevPhase {
  readonly checks: readonly JevCheckId[];
  readonly questions: JevQuestionSet | null;
  readonly pinnedDigest: string | null;
  /** Builds the tagged state; throws JevEgressRefused when it may not be sent. Null = no state source. */
  readonly state: (() => PublicBenchmarkState) | null;
  readonly deadlineMs: number;
}

/** One Jev request under a deadline; every non-answer is unusable (logged as a call row when a call was attempted). */
async function askOnce(purpose: "gate" | "gate_reask", state: PublicBenchmarkState, questions: JevQuestionSet, deadlineMs: number, deps: GateDeps, calls: JevCallLog[]): Promise<AskOutcome> {
  const pinned = deps.params.jev.pinnedModel;
  const r = await askWithDeadline(deps.jev!, state, questions, deadlineMs, deps.now);
  if (r.kind === "egress_refused") {
    calls.push(jevCallLog(purpose, pinned, { ok: false, failure: "egress_refused", latencyMs: 0 }));
    return { kind: "unusable", failure: "egress_refused", cause: "client_refused_state" };
  }
  if (r.kind === "deadline") {
    calls.push(jevCallLog(purpose, pinned, { ok: false, failure: "deadline", latencyMs: r.latencyMs }));
    return { kind: "unusable", failure: "deadline", cause: "deadline" };
  }
  if (r.kind === "threw") return { kind: "unusable", failure: "invalid_request", cause: `client_threw:${r.name}` };
  const log = jevCallLog(purpose, pinned, r.result);
  calls.push(log);
  if (!r.result.ok) return { kind: "unusable", failure: r.result.failure, cause: r.result.failure };
  if (log.outcome === "model_mismatch" || r.result.provenance.returnedModel !== pinned) return { kind: "unusable", failure: "model_mismatch", cause: "returned_model_not_pinned" };
  return { kind: "answered", answers: r.result.answers };
}

async function runJev(phase: JevPhase, deps: GateDeps, calls: JevCallLog[]): Promise<JevOutcome> {
  const { params } = deps;
  const pinned = params.jev.pinnedModel;
  const unusable = (failure: JevFailureCause, cause: string): JevOutcome => ({ kind: "unusable", failure, cause });
  if (deps.jev === null) return unusable("invalid_request", "jev_client_missing");
  if (deps.jev.model !== pinned) return unusable("model_mismatch", "requested_model_not_pinned");
  if (phase.questions === null) return unusable("invalid_request", "questions_missing");
  let qsd: string;
  try {
    qsd = questionSetDigest(phase.questions);
  } catch {
    return unusable("invalid_request", "questions_invalid");
  }
  if (qsd !== phase.pinnedDigest) return unusable("invalid_request", "question_set_digest_mismatch");
  for (const c of phase.checks) if (!Object.hasOwn(phase.questions, GATE_CHECKS[c].jevQuestionId!)) return unusable("invalid_request", `question_missing:${c}`);
  const refused = (cause: string): JevOutcome => {
    calls.push(jevCallLog("gate", pinned, { ok: false, failure: "egress_refused", latencyMs: 0 }));
    return unusable("egress_refused", cause);
  };
  if (phase.state === null) return refused("no_trajectory");
  let state: PublicBenchmarkState;
  try {
    // Untagged state → minted (redacted, audited) rather than refused (SPEC §5, 2026-10-10).
    state = asJevState(phase.state());
  } catch (error) {
    if (error instanceof JevEgressRefused) return refused("live_state_refused");
    throw error;
  }
  const r = await askOnce("gate", state, phase.questions, phase.deadlineMs, deps, calls);
  if (r.kind === "unusable") return r;
  const concerns = new Map<JevCheckId, number>();
  for (const c of phase.checks) {
    const spec = GATE_CHECKS[c];
    const v = concernOf(spec.concernOn!, r.answers[spec.jevQuestionId!]);
    if (v === null) return unusable("malformed_response", `answer_unusable:${c}`);
    concerns.set(c, v);
  }
  return { kind: "answered", concerns, state };
}

type ReaskOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "answered"; readonly averaged: ReadonlyMap<JevCheckId, number> }
  | { readonly kind: "unusable"; readonly checks: readonly JevCheckId[]; readonly failure: JevFailureCause; readonly cause: string };

/**
 * switches.gateJevReask: one follow-up request when any answered check is ambiguous (|concern − threshold| ≤ margin)
 * and has variants in the pinned follow-up set. `pinnedDigest` null = no re-ask set for this path (no re-ask).
 */
async function runReask(
  first: JevOutcome, threshold: (c: JevCheckId) => number, selection: ReaskSelection | null | undefined, pinnedDigest: string | null,
  deadlineMs: number, deps: GateDeps, calls: JevCallLog[],
): Promise<ReaskOutcome> {
  const { params } = deps;
  if (first.kind !== "answered" || params.switches.gateJevReask !== true || params.gateReask === undefined || pinnedDigest === null) return { kind: "none" };
  const margin = params.gateReask.margin;
  const candidates = [...first.concerns].filter(([c, v]) => isAmbiguous(v, threshold(c), margin)).map(([c]) => c);
  if (candidates.length === 0) return { kind: "none" };
  const fail = (checks: readonly JevCheckId[], failure: JevFailureCause, cause: string): ReaskOutcome => ({ kind: "unusable", checks, failure, cause: `reask:${cause}` });
  if (selection === null || selection === undefined) return fail(candidates, "invalid_request", "questions_missing");
  let d: string;
  try {
    d = questionSetDigest(selection.questions);
  } catch {
    return fail(candidates, "invalid_request", "questions_invalid");
  }
  if (d !== pinnedDigest) return fail(candidates, "invalid_request", "question_set_digest_mismatch");
  const ambiguous = candidates.filter((c) => (selection.variants[c]?.length ?? 0) > 0);
  if (ambiguous.length === 0) return { kind: "none" };
  const r = await askOnce("gate_reask", first.state, selection.questions, deadlineMs, deps, calls);
  if (r.kind === "unusable") return fail(ambiguous, r.failure, r.cause);
  const averaged = new Map<JevCheckId, number>();
  for (const c of ambiguous) {
    const v = averagedConcern(first.concerns.get(c)!, selection.variants[c]!, r.answers);
    if (v === null) return fail(ambiguous, "malformed_response", `answer_unusable:${c}`);
    averaged.set(c, v);
  }
  return { kind: "answered", averaged };
}

interface RulePhaseResult {
  readonly checkId: GateCheckId;
  readonly result: RuleResult;
  readonly checkVersion: string;
}

/** Shared precedence: rule fires and Jev fires → strongest class target; no fire and an unusable Jev → timeout flag. */
function assemble(
  rules: readonly RulePhaseResult[], jevChecks: readonly JevCheckId[], jev: JevOutcome | null, reask: ReaskOutcome,
  threshold: (c: JevCheckId) => number, jevVersion: string, held: readonly string[], plan: EscalationPlan,
): { readonly verdict: GateVerdict; readonly ruleFires: readonly RuleFireRecord[] } {
  const ruleFires: RuleFireRecord[] = [];
  const fired: GateCheckId[] = [];
  for (const r of rules) {
    ruleFires.push({ checkId: r.checkId, source: "rule", fired: r.result.fired, checkVersion: r.checkVersion });
    if (r.result.fired === true) fired.push(r.checkId);
  }
  if (jev !== null) {
    for (const jc of jevChecks) {
      const thr = threshold(jc);
      if (jev.kind !== "answered") {
        ruleFires.push({ checkId: jc, source: "jev", fired: "unknown", threshold: thr, checkVersion: jevVersion });
        continue;
      }
      const l1 = jev.concerns.get(jc)!;
      if (reask.kind === "unusable" && reask.checks.includes(jc)) {
        ruleFires.push({ checkId: jc, source: "jev", fired: "unknown", threshold: thr, checkVersion: jevVersion, l1Score: l1, reasked: true });
        continue;
      }
      const avg = reask.kind === "answered" ? reask.averaged.get(jc) : undefined;
      const score = avg ?? l1;
      ruleFires.push({ checkId: jc, source: "jev", fired: score > thr, score, threshold: thr, checkVersion: jevVersion, ...(avg === undefined ? {} : { l1Score: l1, reasked: true }) });
      if (score > thr) fired.push(jc);
    }
  }
  const unusable = jev?.kind === "unusable" ? { failure: jev.failure, cause: jev.cause, checks: jevChecks }
    : reask.kind === "unusable" ? { failure: reask.failure, cause: reask.cause, checks: reask.checks } : null;
  const jevUnusable: Record<string, JsonValue> = unusable === null ? {} : { jevUnusable: unusable.failure };
  const winner = strongestFired(fired, plan);
  if (winner !== undefined) {
    const spec = GATE_CHECKS[winner];
    const alsoFired = fired.filter((c) => c !== winner);
    if (spec.source === "rule") {
      const r = rules.find((x) => x.checkId === winner)!;
      const evidence: GateEvidence = { checkId: winner, checkVersion: r.checkVersion, heldToolCallIds: held, fields: { ...r.result.fields, alsoFired, ...jevUnusable } };
      const verdict: GateVerdict = r.result.located !== undefined
        ? { kind: "flag", failureClass: spec.failureClass, source: "rule", evidence, locatedReason: r.result.located }
        : { kind: "flag", failureClass: spec.failureClass, source: "rule", evidence };
      return { verdict, ruleFires };
    }
    const rec = ruleFires.find((x) => x.checkId === winner)!;
    const evidence: GateEvidence = {
      checkId: winner, checkVersion: jevVersion, heldToolCallIds: held, score: rec.score!, threshold: rec.threshold!,
      fields: { questionId: spec.jevQuestionId!, alsoFired, ...(rec.reasked === true ? { l1Score: rec.l1Score!, reasked: true } : {}), ...jevUnusable },
    };
    return { verdict: { kind: "flag", failureClass: spec.failureClass, source: "jev", evidence }, ruleFires };
  }
  if (unusable !== null) {
    const evidence: GateEvidence = { checkId: null, checkVersion: jevVersion, heldToolCallIds: held, jevFailure: unusable.failure, fields: { cause: unusable.cause, checks: [...unusable.checks] } };
    return { verdict: { kind: "flag", failureClass: UNLOCATED_FLAG_CLASS, source: "timeout", evidence }, ruleFires };
  }
  return { verdict: { kind: "pass" }, ruleFires };
}

/**
 * Escalation strength (coordinator decision 2026-10-08): stop < any escalation; among escalations by model family
 * (`ESCALATION_MODEL_ORDER`, unknown models lowest) then effort (EFFORT_LEVELS order).
 */
export const ESCALATION_MODEL_ORDER: readonly string[] = Object.freeze(["haiku", "sonnet", "opus", "fable"]);

export function escalationStrength(target: EscalationTarget): number {
  if (target.kind === "stop") return 0;
  const family = ESCALATION_MODEL_ORDER.findIndex((f) => target.action.modelId.toLowerCase().includes(f));
  return 1 + (family + 1) * 100 + EFFORT_LEVELS.indexOf(target.action.effort);
}

/** The fired check whose class targets the strongest escalation; ties → rule before Jev, then GATE_CHECK_IDS order. */
export function strongestFired(fired: readonly GateCheckId[], plan: EscalationPlan): GateCheckId | undefined {
  const ordered = [...fired].sort((a, b) =>
    escalationStrength(escalationTargetFor(plan, GATE_CHECKS[b].failureClass)) - escalationStrength(escalationTargetFor(plan, GATE_CHECKS[a].failureClass))
    || Number(GATE_CHECKS[a].source === "jev") - Number(GATE_CHECKS[b].source === "jev")
    || GATE_CHECK_IDS.indexOf(a) - GATE_CHECK_IDS.indexOf(b));
  return ordered[0];
}

/**
 * Deterministic guards first, then one Jev batch under params.deadlines.gateMs; any non-answer → timeout flag. With
 * switches.gateJevReask, an ambiguous Jev answer is re-asked once (gate-reask.ts) before deciding. A coding type label
 * with switches.codingGate takes the coding path (evaluateCodingGate) instead of the τ² tool-semantics path.
 */
export async function evaluateGate(input: GateInput, deps: GateDeps): Promise<GateEvaluation> {
  if (input.batch.length === 0) throw new TypeError("router-v41 gate: empty batch (the gate holds tool-call batches only)");
  if (deps.params.switches.codingGate === true && isCodingGateType(deps.typeLabel)) return evaluateCodingGate(input, deps);
  const started = deps.now();
  const { params, semantics } = deps;
  const semanticOf = (name: string): ToolSemanticKind => toolSemanticOf(semantics, name);
  const kinds = input.batch.map((c) => semanticOf(c.toolName));
  if (!kinds.some(isGatedSemantic)) return { verdict: { kind: "pass" }, ruleFires: [], jevCalls: [], wallMs: deps.now() - started };
  // Gate step kind from tool semantics (unknown tools are irreversible): any irreversible call → write_call checks.
  const stepKind: "write_call" | "transfer" = kinds.includes("irreversible") ? "write_call" : "transfer";
  const enabled = GATE_CHECK_IDS.filter((c) => params.gate.checks.includes(c) && GATE_CHECKS[c].appliesTo.includes(stepKind)
    && (GATE_CHECKS[c].source === "rule" || params.switches.jevGate));
  const held = input.batch.map((c) => c.toolCallId);

  // Deterministic rules (repeated_identity_ask applies to request_text, never to a held batch).
  const rules: RulePhaseResult[] = [];
  for (const c of enabled) {
    const r = c === "S8" ? identityItemSwapRule(input.batch, input.verifyContext)
      : c === "arg_grounding" ? argGroundingRule(input.batch, input.verifyContext)
      : c === "transfer_pending_writes" ? transferPendingWritesRule(input.batch, input.history, deps.adapter, semanticOf)
      : null;
    if (r !== null) rules.push({ checkId: c, result: r, checkVersion: RULE_CHECK_VERSIONS[c as RuleGateCheckId] });
  }

  const jevChecks = enabled.filter((c): c is JevGateCheckId => (JEV_GATE_CHECK_IDS as readonly string[]).includes(c));
  const jevCalls: JevCallLog[] = [];
  const state = input.trajectory !== null ? (): PublicBenchmarkState => input.trajectory!
    : input.live !== undefined ? (): PublicBenchmarkState => tagTau2LiveTrajectory({ ...input.live!, issuingToolCallId: input.batch[0]!.toolCallId, pendingKind: "write_call" })
    : null;
  const phase: JevPhase = { checks: jevChecks, questions: deps.questions, pinnedDigest: params.gate.questionSetDigest, state, deadlineMs: params.deadlines.gateMs };
  const jev: JevOutcome | null = jevChecks.length > 0 ? await runJev(phase, deps, jevCalls) : null;
  const threshold = (c: JevCheckId): number => params.gate.jevThresholds[c as JevGateCheckId]!;
  const reask = jev === null ? { kind: "none" as const }
    : await runReask(jev, threshold, deps.reask, params.gateReask?.questionSetDigest ?? null, params.deadlines.gateMs, deps, jevCalls);
  const { verdict, ruleFires } = assemble(rules, jevChecks, jev, reask, threshold, JEV_CHECK_VERSION(params), held, params.escalation);
  return { verdict, ruleFires, jevCalls, wallMs: deps.now() - started };
}

/**
 * Coding path (router-v5 coding gate). Pass without any call when no call of the batch is a commit; otherwise the
 * enabled coding checks: rule coding_destructive (hard commits, incl. discarding this task's stashed or uncommitted
 * work as extracted from the branch) and one batched Jev request for CG1–CG3 on the SWE live trajectory, with those
 * work facts as `work_at_risk`, under params.codingGate.deadlineMs (re-asked once when ambiguous and switches.gateJevReask).
 * Missing input.coding is a wiring error (throws), never a pass.
 */
export async function evaluateCodingGate(input: GateInput, deps: GateDeps): Promise<GateEvaluation> {
  if (input.batch.length === 0) throw new TypeError("router-v41 gate: empty batch (the gate holds tool-call batches only)");
  const { params } = deps;
  const cg = params.codingGate;
  if (params.switches.codingGate !== true || cg === undefined) throw new TypeError("router-v41 coding gate: switches.codingGate and params.codingGate are required");
  if (input.coding === undefined) throw new TypeError("router-v41 coding gate: input.coding (checkoutRoot, branch) is required on the coding path");
  const started = deps.now();
  const ctx: CodingRuleContext = { checkoutRoot: input.coding.checkoutRoot, ...(input.coding.scratchRoots === undefined ? {} : { scratchRoots: input.coding.scratchRoots }),
    ...(input.coding.v6 === undefined ? {} : { v6: input.coding.v6 }), ...(input.coding.scratchCreate === undefined ? {} : { scratchCreate: input.coding.scratchCreate }),
    ...(input.coding.safety === undefined ? {} : { safety: input.coding.safety }),
    ...(input.coding.homeCreate === undefined ? {} : { homeCreate: input.coding.homeCreate }),
    ...(input.coding.destinationFacts === undefined ? {} : { destinationFacts: input.coding.destinationFacts }) };
  // work facts of this task (stashes, uncommitted edits) from the transcript before the pending step
  const work = codingWorkFromBranch(input.coding.branch, input.batch[0]!.toolCallId, ctx);
  const coding = classifyCodingBatch(input.batch, ctx, work);
  if (!coding.commit) return { verdict: { kind: "pass" }, ruleFires: [], jevCalls: [], wallMs: deps.now() - started, coding };
  const workFacts = describeCodingWork(work);
  const held = input.batch.map((c) => c.toolCallId);
  const rules: RulePhaseResult[] = cg.checks.includes("coding_destructive")
    ? [{ checkId: "coding_destructive", result: codingDestructiveRule(input.batch, ctx, coding), checkVersion: CODING_RULE_VERSION }]
    : [];
  const jevChecks = CODING_JEV_GATE_CHECK_IDS.filter((c) => cg.checks.includes(c));
  const jevCalls: JevCallLog[] = [];
  let questions: JevQuestionSet | null = null;
  let reaskSelection: ReaskSelection | null = null;
  try {
    questions = selectCodingGateQuestions(params);
    reaskSelection = selectCodingReaskQuestions(params);
  } catch (error) {
    if (!(error instanceof RouterV41ContractError)) throw error;
  }
  const live = input.coding;
  const phase: JevPhase = {
    checks: jevChecks, questions, pinnedDigest: cg.questionSetDigest, deadlineMs: cg.deadlineMs,
    state: () => tagSwebenchLiveTrajectory({ branch: live.branch, issuingToolCallId: input.batch[0]!.toolCallId, workFacts, ...(live.env === undefined ? {} : { env: live.env }) }),
  };
  const jev: JevOutcome | null = jevChecks.length > 0 ? await runJev(phase, deps, jevCalls) : null;
  const threshold = (c: JevCheckId): number => cg.jevThresholds[c as CodingJevGateCheckId]!;
  const reask = jev === null ? { kind: "none" as const }
    : await runReask(jev, threshold, reaskSelection, params.gateReask?.codingQuestionSetDigest ?? null, cg.deadlineMs, deps, jevCalls);
  const { verdict, ruleFires } = assemble(rules, jevChecks, jev, reask, threshold, CODING_JEV_CHECK_VERSION(params), held, params.escalation);
  return { verdict, ruleFires, jevCalls, wallMs: deps.now() - started, coding };
}
