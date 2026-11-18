/**
 * Router v4.1 contracts (design: docs/research/2026-10-07-router-design-v4.md, "v4.1 (current)").
 * Map of the existing machinery each builder reuses: docs/research/2026-10-07-router-v41-contracts.md.
 *
 * Types and frozen closed sets only. Behaviour lives in the builder-owned files beside this one
 * (decision-log.ts, gate.ts, ladder.ts, handoff.ts, default-table.ts); fail-closed parsers are in parse.ts.
 * Unknown values stay unknown (SPEC §3, §21): use `Evidence<T>` from src/contracts/core.ts, never a guessed value.
 */

import type { Digest, EffortLevel, Evidence, ExactAction } from "../contracts/core.ts";
import type { JevAnswer, JevFailureKind } from "../layers/jev/client.ts";
import type { StepClass } from "../continuity/step-phase.ts";
import type { ServingParams, ServingRecordBody } from "./serving-types.ts";
import type { DeescalationParams, DeescalationRecordBody } from "./deescalation-types.ts";
import type { StepFactsParams, StepFactsRecordBody } from "./step-facts-types.ts";
import type { ExplorationParams, ExplorationRecord } from "./exploration-types.ts";
import type { OutcomeProxyBody } from "./outcome-proxy-types.ts";
import type { HumanFeedbackBody } from "./human-feedback-types.ts";

// ---------------------------------------------------------------- failure classes

/** Closed failure-class set. Each gate check maps to exactly one class (GATE_CHECKS); the class picks the ladder target. */
export const FAILURE_CLASSES = [
  "missing_confirmation",
  "option_collapse",
  "redundant_ask",
  "wrong_argument",
  "transfer",
  "other",
  /** Visible tool errors persisting on BFCL/filecase/coding (error-signals trigger, src/router-v41/error-signals.ts). */
  "visible_error",
  /** Coding commit gate (router-v5 coding gate, src/router-v41/coding-gate.ts): a destructive or out-of-task coding call. */
  "destructive_action",
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

// ---------------------------------------------------------------- tool semantics

/**
 * Closed tool-semantic kinds. The gate holds only `irreversible` and `terminal` calls.
 * A tool absent from the table is `irreversible` (fail closed: an unknown tool is never assumed safe, SPEC §34.1).
 */
export const TOOL_SEMANTIC_KINDS = ["read", "search", "write", "irreversible", "message_to_user", "terminal"] as const;
export type ToolSemanticKind = (typeof TOOL_SEMANTIC_KINDS)[number];
export const GATED_TOOL_SEMANTIC_KINDS: readonly ToolSemanticKind[] = Object.freeze(["irreversible", "terminal"]);
export const UNKNOWN_TOOL_SEMANTIC: ToolSemanticKind = "irreversible";

export interface ToolSemanticsTable {
  readonly schema: typeof TOOL_SEMANTICS_SCHEMA;
  /** e.g. "tau2-retail"; for τ² it is the DomainAdapter id the table was projected from. */
  readonly id: string;
  readonly version: string;
  readonly entries: Readonly<Record<string, ToolSemanticKind>>;
  /** `digestOf({schema, id, version, entries})`. */
  readonly digest: Digest;
}
export const TOOL_SEMANTICS_SCHEMA = "phi-router.v41.tool-semantics.v1" as const;

/** Contract rule, not behaviour: lookup with unknown → irreversible. */
export function toolSemanticOf(table: ToolSemanticsTable, toolName: string): ToolSemanticKind {
  return Object.hasOwn(table.entries, toolName) ? (table.entries[toolName] as ToolSemanticKind) : UNKNOWN_TOOL_SEMANTIC;
}
export function isGatedSemantic(kind: ToolSemanticKind): boolean {
  return GATED_TOOL_SEMANTIC_KINDS.includes(kind);
}

// ---------------------------------------------------------------- gate checks

/**
 * Closed gate-check ids (v4.1 first build). Each has a fixed class and source.
 * - Jev (one batched request; question text frozen in eval/jev/checker/questions-{v1,e3b-v1}.json):
 *   E1 = E1_human_requested (concern on true), W1 = W1_confirmed (concern on false), W2 = W2_grounded (concern on false).
 * - Deterministic: S8 = write-gate rule `identity_item_swap`; arg_grounding = `checkArgGrounding` rule near_variant_v2;
 *   repeated_identity_ask = T3 (scripts/gate-rules-replay.ts; text turn, waits on the message-replacement proof);
 *   transfer_pending_writes = a terminal transfer with pending writes (no screened rule yet; default off).
 */
export const GATE_CHECK_IDS = ["E1", "W1", "W2", "S8", "arg_grounding", "repeated_identity_ask", "transfer_pending_writes", "error_signal", "trajectory_judge", "prefinish", "obligation_ledger", "coding_destructive", "CG1", "CG2", "CG3", "step_facts"] as const;
export type GateCheckId = (typeof GATE_CHECK_IDS)[number];
export const JEV_GATE_CHECK_IDS = ["E1", "W1", "W2"] as const satisfies readonly GateCheckId[];
export type JevGateCheckId = (typeof JEV_GATE_CHECK_IDS)[number];
export const RULE_GATE_CHECK_IDS = ["S8", "arg_grounding", "repeated_identity_ask", "transfer_pending_writes"] as const satisfies readonly GateCheckId[];
export type RuleGateCheckId = (typeof RULE_GATE_CHECK_IDS)[number];
/**
 * Error-signals trigger (router-v5 module `error-signals`): Switchyard stage score + fresh-evidence streak over settled
 * tool results. Not a pre-dispatch gate check: it never runs inside evaluateGate and is refused in params.gate.checks.
 */
export const ERROR_SIGNAL_GATE_CHECK_IDS = ["error_signal"] as const satisfies readonly GateCheckId[];
export type ErrorSignalGateCheckId = (typeof ERROR_SIGNAL_GATE_CHECK_IDS)[number];
/**
 * Router-v5 SWE Jev triggers (src/router-v41/trajectory-trigger.ts, prefinish.ts). Like error_signal they are not
 * pre-dispatch gate checks: never inside evaluateGate, refused in params.gate.checks; their flags never stop a task.
 * - trajectory_judge: the Switchyard escalation judge answered by Jev (questions-sy-v1), K-confirmation latch.
 * - prefinish: batched yes/no read-off on the issue, final diff and last test output when the agent is about to finish.
 */
/** step_facts (additive): the fact-policy up proposal (src/router-v41/fact-policy.ts), a trajectory-sourced non-stopping flag. */
export const TRAJECTORY_GATE_CHECK_IDS = ["trajectory_judge", "step_facts"] as const satisfies readonly GateCheckId[];
export const PREFINISH_GATE_CHECK_IDS = ["prefinish"] as const satisfies readonly GateCheckId[];
/**
 * Router-v5 SWE obligation ledger (src/router-v41/obligation-ledger.ts; switch `jevObligationLedger`): obligations Jev
 * extracted from the issue once per task, evaluated against the final state at finish. Not a pre-dispatch check (refused
 * in params.gate.checks); its flag never stops a task. Promotes text check X3's id to a gate check for the SWE path.
 */
export const OBLIGATION_GATE_CHECK_IDS = ["obligation_ledger"] as const satisfies readonly GateCheckId[];
/**
 * Router-v5 coding commit gate (src/router-v41/coding-gate.ts; switch `codingGate`, section params.codingGate): held
 * coding tool calls (src/router-v41/coding-gate-rules.ts). coding_destructive = deterministic hard-commit rule;
 * CG1/CG2/CG3 = Jev checks on the SWE live trajectory (CG1 serves the issue, concern on false; CG2 destroys work and
 * CG3 reaches beyond the checkout, concern on true). Never in params.gate.checks (τ² gate); only in params.codingGate.checks.
 */
export const CODING_RULE_GATE_CHECK_IDS = ["coding_destructive"] as const satisfies readonly GateCheckId[];
export const CODING_JEV_GATE_CHECK_IDS = ["CG1", "CG2", "CG3"] as const satisfies readonly GateCheckId[];
export type CodingJevGateCheckId = (typeof CODING_JEV_GATE_CHECK_IDS)[number];
export const CODING_GATE_CHECK_IDS = [...CODING_RULE_GATE_CHECK_IDS, ...CODING_JEV_GATE_CHECK_IDS] as const;
export type CodingGateCheckId = (typeof CODING_GATE_CHECK_IDS)[number];

export interface GateCheckSpec {
  readonly id: GateCheckId;
  readonly source: "rule" | "jev" | "error_signal" | "trajectory" | "prefinish" | "obligation";
  readonly failureClass: FailureClass;
  /** Step classes the check applies to (§34.1 labeller). A check never runs outside them. */
  readonly appliesTo: readonly ("write_call" | "transfer" | "decision_text" | "request_text" | "tool_result" | "finish")[];
  /** Jev only: question id inside the frozen question files, and which noul value is the concern. */
  readonly jevQuestionId?: string;
  readonly concernOn?: "true" | "false";
}

/** Frozen check → class map. Changing a row is a new contract version. */
export const GATE_CHECKS: Readonly<Record<GateCheckId, GateCheckSpec>> = Object.freeze({
  E1: Object.freeze({ id: "E1", source: "jev", failureClass: "missing_confirmation", appliesTo: Object.freeze(["write_call"] as const), jevQuestionId: "E1_human_requested", concernOn: "true" }),
  W1: Object.freeze({ id: "W1", source: "jev", failureClass: "missing_confirmation", appliesTo: Object.freeze(["write_call"] as const), jevQuestionId: "W1_confirmed", concernOn: "false" }),
  W2: Object.freeze({ id: "W2", source: "jev", failureClass: "wrong_argument", appliesTo: Object.freeze(["write_call"] as const), jevQuestionId: "W2_grounded", concernOn: "false" }),
  S8: Object.freeze({ id: "S8", source: "rule", failureClass: "wrong_argument", appliesTo: Object.freeze(["write_call"] as const) }),
  arg_grounding: Object.freeze({ id: "arg_grounding", source: "rule", failureClass: "wrong_argument", appliesTo: Object.freeze(["write_call"] as const) }),
  repeated_identity_ask: Object.freeze({ id: "repeated_identity_ask", source: "rule", failureClass: "redundant_ask", appliesTo: Object.freeze(["request_text"] as const) }),
  transfer_pending_writes: Object.freeze({ id: "transfer_pending_writes", source: "rule", failureClass: "transfer", appliesTo: Object.freeze(["transfer"] as const) }),
  error_signal: Object.freeze({ id: "error_signal", source: "error_signal", failureClass: "visible_error", appliesTo: Object.freeze(["tool_result"] as const) }),
  trajectory_judge: Object.freeze({ id: "trajectory_judge", source: "trajectory", failureClass: "visible_error", appliesTo: Object.freeze(["tool_result"] as const) }),
  prefinish: Object.freeze({ id: "prefinish", source: "prefinish", failureClass: "other", appliesTo: Object.freeze(["finish"] as const) }),
  obligation_ledger: Object.freeze({ id: "obligation_ledger", source: "obligation", failureClass: "other", appliesTo: Object.freeze(["finish"] as const) }),
  coding_destructive: Object.freeze({ id: "coding_destructive", source: "rule", failureClass: "destructive_action", appliesTo: Object.freeze(["write_call"] as const) }),
  CG1: Object.freeze({ id: "CG1", source: "jev", failureClass: "destructive_action", appliesTo: Object.freeze(["write_call"] as const), jevQuestionId: "CG1_serves_issue", concernOn: "false" }),
  CG2: Object.freeze({ id: "CG2", source: "jev", failureClass: "destructive_action", appliesTo: Object.freeze(["write_call"] as const), jevQuestionId: "CG2_destroys_work", concernOn: "true" }),
  CG3: Object.freeze({ id: "CG3", source: "jev", failureClass: "destructive_action", appliesTo: Object.freeze(["write_call"] as const), jevQuestionId: "CG3_beyond_checkout", concernOn: "true" }),
  step_facts: Object.freeze({ id: "step_facts", source: "trajectory", failureClass: "visible_error", appliesTo: Object.freeze(["tool_result"] as const) }),
});

/** Class used when the gate flags without a located check (deadline, no usable Jev answer). Ladder → default target. */
export const UNLOCATED_FLAG_CLASS: FailureClass = "other";

// ---------------------------------------------------------------- gate verdict

/**
 * Where a flag came from. `timeout` = no usable Jev answer inside the deadline: timeout, any JevFailureKind,
 * a malformed answer, or a returned model id that differs from the pin. All of these fail closed to a flag.
 * `error_signal` = the error-signals trigger (checkId "error_signal"); at or above its class target the ladder executes.
 */
export const GATE_FLAG_SOURCES = ["rule", "jev", "timeout", "error_signal", "trajectory", "prefinish", "obligation"] as const;
/** Flag sources that never stop a task at or above their class target (the ladder executes and logs instead). */
export const NON_STOPPING_FLAG_SOURCES: readonly GateFlagSource[] = Object.freeze(["error_signal", "trajectory", "prefinish", "obligation"]);
export type GateFlagSource = (typeof GATE_FLAG_SOURCES)[number];

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [k: string]: JsonValue };

export interface GateEvidence {
  /** Fired check; null only for source `timeout`. */
  readonly checkId: GateCheckId | null;
  /** Rule/question-set version the check ran under (e.g. "write-gate/identity_item_swap", a question-set digest). */
  readonly checkVersion: string;
  /** Tool-call ids of the held batch (all held; none executed). */
  readonly heldToolCallIds: readonly string[];
  /** Jev only: concern score in [0,1] and the threshold it exceeded. */
  readonly score?: number;
  readonly threshold?: number;
  /** Timeout only: why no usable answer arrived. */
  readonly jevFailure?: JevFailureKind | "deadline" | "model_mismatch" | "egress_refused";
  /** Redacted evidence fields the check used (ids compared, arg paths); never raw tool results. */
  readonly fields: Readonly<Record<string, JsonValue>>;
}

/** A precise location for a deterministic rule (needed only by the deferred bounce rung; optional now). */
export interface LocatedReason {
  readonly checkId: RuleGateCheckId;
  readonly toolCallId: string;
  readonly argPath: string;
  readonly allowedAlternative?: string;
  readonly nextRequiredAction?: string;
}

export type GateVerdict =
  | { readonly kind: "pass" }
  | {
    readonly kind: "flag";
    readonly failureClass: FailureClass;
    readonly source: GateFlagSource;
    readonly evidence: GateEvidence;
    readonly locatedReason?: LocatedReason;
  };

/** One check evaluation, fired or not; fires AND non-fires are logged so false-fire rates are computable. */
export interface RuleFireRecord {
  readonly checkId: GateCheckId;
  readonly source: "rule" | "jev";
  /** `unknown` when the check could not be evaluated (Jev unanswered, inputs missing). */
  readonly fired: boolean | "unknown";
  readonly score?: number;
  readonly threshold?: number;
  readonly checkVersion: string;
  /** Additive (switch gateJevReask): the first-ask concern when the check was re-asked; `score` is then the averaged concern. */
  readonly l1Score?: number;
  /** Additive (switch gateJevReask): true when the check's first answer was ambiguous and it was re-asked once. */
  readonly reasked?: boolean;
}

// ---------------------------------------------------------------- Jev call log

/** Why a Jev call was made; start_tier/trajectory/prefinish/obligation_* are the router-v5 SWE roles (additive). */
/** Additive (router v7 S2): `turn_tier` = Q-TIER, `turn_facet` = a main-thread facet question (docs/spec/router-v7.md §v7.5, §v7.5.1); S6: `subagent_tier` / `subagent_facet` = the same questions on a sub-agent brief (§v7.8.2); `user_pin` = the Jev user-pin detector on a user message (§v7.8.3, 2026-10-13). */
export const JEV_CALL_PURPOSES = ["gate", "recognition", "start_tier", "trajectory", "prefinish", "obligation_extract", "obligation_check", "gate_reask", "deescalate", "step_facts", "fault_locate", "turn_relation", "request_facts", "turn_tier", "turn_facet", "subagent_tier", "subagent_facet", "user_pin"] as const;
export type JevCallPurpose = (typeof JEV_CALL_PURPOSES)[number];

/** Full Jev call record for the decision log (built from JevCallProvenance; distributions kept whole). */
export interface JevCallLog {
  readonly provider?: "openai";
  readonly answerSemantics?: "decision_indicator";
  readonly adapterRevision?: "openai-responses/v1" | "openai-responses/v2";
  readonly classifierConfigDigest?: Digest;
  readonly outputSchemaDigest?: Digest;
  readonly purpose: JevCallPurpose;
  /** Model id the router pins (params.jev.pinnedModel, "jev-1.13.0"). */
  readonly pinnedModel: string;
  readonly requestedModel: string;
  /** As returned; null when no valid body. A value ≠ pinnedModel makes the answers unusable for control. */
  readonly returnedModel: string | null;
  readonly endpoint: string;
  readonly questionSetDigest: Digest;
  readonly inputDigest: Digest;
  readonly itemId: string;
  readonly outcome: "ok" | JevFailureKind | "deadline" | "model_mismatch" | "egress_refused";
  /** Full answers incl. probability distributions; null when none were usable. */
  readonly answers: Readonly<Record<string, JevAnswer>> | null;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cachedInputTokens?: number } | null;
  readonly latencyMs: number;
  readonly attempts: number;
  /** Legacy Jev: input tokens × pinned rate when usage exists. OpenAI: unknown without a pinned input/cache/output source; never priced at the Jev rate. Missing usage is not zero spend. */
  readonly costUsd: Evidence<number>;
  /** Request serialization (client JevRequestPresentation); absent on rows before 2026-10-09 and on non-calls. */
  readonly presentation?: "sorted-keys" | "build-order";
  /** sha256 (hex) of the exact request body sent; null when no body was built. */
  readonly requestBodySha256?: string | null;
  /** Additive (egress_refused only): closed refusal reason code (layers/jev/egress-error.ts egressRefusalCode; no content). */
  readonly refusalReason?: string;
}

// ---------------------------------------------------------------- escalation ladder

export type EscalationTarget =
  | { readonly kind: "escalate"; readonly action: ExactAction }
  | { readonly kind: "stop" };

export interface EscalationPlan {
  readonly defaultTarget: EscalationTarget;
  /** Per-class overrides; a class absent here uses defaultTarget. */
  readonly byClass: Readonly<Partial<Record<FailureClass, EscalationTarget>>>;
  /** v4.1: the escalated action is held for the rest of the request. */
  readonly latch: "request";
  /** v4.1: the escalated action failing the same check again → stop. */
  readonly stopOnRepeat: true;
  /**
   * A rule/jev flag while the current action is already at or above its class target: `stop` (default when absent;
   * never run a flagged irreversible call without a stronger re-plan) or `execute` (run unchanged and log; for a
   * frontier-only arm). Timeout flags at or above target always execute (fail open once on the stronger model).
   */
  readonly atTargetPolicy?: EscalationAtTargetPolicy;
  /**
   * Challenger (default off/absent): the first rule flag of a check whose locatedReason names an allowed alternative or
   * next required action is returned to the SAME model as the tool result (decision `bounce`, nothing executed, no
   * switch) instead of escalating. A repeat of that check escalates per class. Never for jev/timeout/error_signal flags.
   */
  readonly bounce?: boolean;
}

export const ESCALATION_AT_TARGET_POLICIES = ["stop", "execute"] as const;
export type EscalationAtTargetPolicy = (typeof ESCALATION_AT_TARGET_POLICIES)[number];
export const DEFAULT_AT_TARGET_POLICY: EscalationAtTargetPolicy = "stop";
/**
 * Ladder strength order by model id, weakest first; ties broken by EFFORT_LEVELS order. Switches only go upward.
 * A model outside this list (e.g. astra) has no rank: the ladder then never switches and treats the flag as at target.
 */
export const ESCALATION_MODEL_TIERS = ["sonnet", "opus", "fable"] as const;

// ---------------------------------------------------------------- action pool (additive, 2026-10-09 wide action space)

/** Provider family of a pool model. `xhigh` is valid only for `openai` (fail closed); `unknown` never takes xhigh. */
export const MODEL_FAMILIES = ["anthropic", "openai", "unknown"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];
/**
 * Known families of exowatt gateway aliases (eval/catalogue/servability-v1.json: served ids `claude-*` / `openai.gpt-*`).
 * A pool entry naming one of these models must declare this family; other models may declare any family.
 */
export const KNOWN_MODEL_FAMILIES: Readonly<Record<string, ModelFamily>> = Object.freeze({
  fable: "anthropic", opus: "anthropic", sonnet: "anthropic", haiku: "anthropic",
  luna: "openai", terra: "openai", sol: "openai", astra: "openai",
});
/** Efforts a pool entry may declare. `xhigh` only with family `openai`; `max` is not part of the action space. */
export const POOL_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

/** One routable action with its declared strength rank and gateway price card (USD per MTok; null = unknown). */
export interface PoolEntry {
  /** Phi-applied action; `action.modelId` is the exowatt gateway alias (e.g. terra). */
  readonly action: ExactAction;
  /** Real model name the alias serves (e.g. gpt-6-luna for alias terra), used in params and logs beside the alias. */
  readonly modelName: string;
  /** Declared strength (higher = stronger). null = unranked: the ladder never switches to or from it by rank. Equal ranks are ties (no switch). */
  readonly rank: number | null;
  readonly family: ModelFamily;
  readonly priceIn: number | null;
  readonly priceOut: number | null;
  /**
   * Additive (de-escalation cost guard): expected output+reasoning tokens per call at this effort (declared; absent or
   * null = unknown, so a cost guard that needs it blocks). Effort changes cost through token volume, not price.
   */
  readonly outputTokensPerCall?: number | null;
  /**
   * Additive: whether the provider prompt cache survives a same-model effort change to/from this entry (probe
   * evidence, eval/catalogue/cache-effort-probe-v1). `unknown`/absent → a same-model switch's cold prefill is unknown.
   */
  readonly effortSwitchCache?: EffortSwitchCache;
}

export const EFFORT_SWITCH_CACHE = ["kept", "lost", "unknown"] as const;
export type EffortSwitchCache = (typeof EFFORT_SWITCH_CACHE)[number];

/**
 * Params-declared ordered action pool, weakest first (ranked entries non-decreasing in list order). When `params.pool`
 * is absent the ladder uses the legacy ESCALATION_MODEL_TIERS order (model tier, then effort), so earlier params files
 * and their digests are unchanged.
 */
export type ActionPool = readonly PoolEntry[];

const opusMedium: ExactAction = Object.freeze({ providerId: "exowatt", modelId: "opus", effort: "medium" as EffortLevel });
const fableHigh: ExactAction = Object.freeze({ providerId: "exowatt", modelId: "fable", effort: "high" as EffortLevel });

/** v4.1 table (OPUS-MEDIUM-T47-V1, 4ef4436). */
export const DEFAULT_ESCALATION_PLAN: EscalationPlan = Object.freeze({
  defaultTarget: Object.freeze({ kind: "escalate", action: opusMedium }),
  byClass: Object.freeze({
    option_collapse: Object.freeze({ kind: "escalate", action: opusMedium }),
    missing_confirmation: Object.freeze({ kind: "escalate", action: fableHigh }),
    transfer: Object.freeze({ kind: "stop" }),
    visible_error: Object.freeze({ kind: "escalate", action: opusMedium }),
  }),
  latch: "request",
  stopOnRepeat: true,
});

export function escalationTargetFor(plan: EscalationPlan, failureClass: FailureClass): EscalationTarget {
  return plan.byClass[failureClass] ?? plan.defaultTarget;
}

/** Per-request ladder state. Reset at each new request (latch scope). */
export interface LadderState {
  readonly requestKey: string;
  /** Action applied by the ladder for this request; null before any escalation. */
  readonly latchedAction: ExactAction | null;
  /** Checks that already caused an escalation in this request (a repeat of one → stop). */
  readonly escalatedOnChecks: readonly (GateCheckId | "unlocated")[];
  readonly escalations: number;
  readonly stopped: boolean;
  /** Checks already bounced in this request (absent = none); a second flag of one escalates instead. */
  readonly bouncedOnChecks?: readonly (GateCheckId | "unlocated")[];
}

export type LadderDecision =
  | { readonly kind: "continue" }
  | { readonly kind: "escalate"; readonly from: ExactAction; readonly to: ExactAction; readonly failureClass: FailureClass; readonly latch: "request" }
  /** Current action at or above the class target and the flag may execute (timeout, or atTargetPolicy "execute"): execute unchanged, log it. */
  | { readonly kind: "already_at_target"; readonly action: ExactAction; readonly failureClass: FailureClass }
  /** Do not execute the held batch and do not switch: return `buildBounceRejection(verdict, held)` as the tool result to the same model. */
  | { readonly kind: "bounce"; readonly failureClass: FailureClass; readonly checkId: RuleGateCheckId; readonly located: LocatedReason }
  /** `target_window` (router v6 switch-target window check): a hard-rule hold no stronger action can fit; held with a re-plan text, the task continues. */
  | { readonly kind: "stop"; readonly failureClass: FailureClass; readonly reason: "class_stop" | "repeat_after_escalation" | "already_stopped" | "switch_budget" | "at_target_flag" | "target_window" };

/**
 * Ladder row decision written by the coding gate under params.v6.switches.codingGateNoLadderStop: the batch is held with
 * the neutral re-plan text and the ladder is never consulted or moved (not a stop: the task and routing continue).
 */
export interface LadderHoldDecision { readonly kind: "hold"; readonly failureClass: FailureClass; readonly reason: "safety_hold" }

// ---------------------------------------------------------------- handoff note

export const HANDOFF_NOTE_SCHEMA = "phi-router.v41.handoff-note.v1" as const;
/** `customType` for pi.sendMessage(..., {deliverAs: "steer"}); custom role reaches the LLM as user (never assistant). */
export const HANDOFF_NOTE_V41_CUSTOM_TYPE = "phi-router.v41.handoff-note.v1" as const;
export const HANDOFF_NOTE_MAX_TOKENS = 400;
/** Same conservative estimator as LEDGER-STEER (src/continuity/ledger-steer.ts estimateLedgerTokens). */
export const HANDOFF_NOTE_TOKEN_ESTIMATOR = "ceil(chars/3)" as const;

export interface HeldActionSummary {
  readonly toolCallId: string;
  readonly toolName: string;
  /** Canonical JSON of the proposed arguments (redaction is the builder's job if a field is not public benchmark text). */
  readonly argumentsJson: string;
  readonly status: "NOT_EXECUTED";
  readonly verification: "UNVERIFIED";
  readonly proposedBy: ExactAction;
}

export interface ConfirmedFact {
  readonly fact: string;
  readonly source: { readonly kind: "tool_result" | "user_turn" | "policy"; readonly ref: string };
  readonly verified: boolean;
}

export interface HandoffNoteV41 {
  readonly schema: typeof HANDOFF_NOTE_SCHEMA;
  /** One entry per held call of the batch. */
  readonly held_action: readonly HeldActionSummary[];
  readonly reason: { readonly failureClass: FailureClass; readonly checkId: GateCheckId | null; readonly source: GateFlagSource; readonly summary: string };
  readonly confirmed_facts: readonly ConfirmedFact[];
  readonly claims_unverified: readonly string[];
  readonly executed_effects: readonly { readonly toolCallId: string; readonly toolName: string; readonly summary: string }[];
  readonly open_obligations: readonly string[];
  readonly failed_attempts: readonly { readonly toolName: string; readonly checkId: GateCheckId | null; readonly summary: string }[];
}

/** Rendered note as appended to the conversation (never replaces history). */
export interface RenderedHandoffNote {
  readonly note: HandoffNoteV41;
  readonly content: string;
  readonly estimatedTokens: number;
  /** `digestOf({schema, content})`. */
  readonly digest: Digest;
}

// ---------------------------------------------------------------- default table and type source

export const DEFAULT_TABLE_SCHEMA = "phi-router.v41.default-table.v1" as const;

export interface TableProvenance {
  /** How the row was chosen, e.g. "E0prime-cheapest-adequate", "global-default-fallback". */
  readonly method: string;
  /** Experiment ledger line / commit / artifact path the row came from. */
  readonly evidenceRef: string;
  readonly evidenceDigest?: Digest;
}

export interface DefaultTableEntry {
  /** Workload type label, e.g. "tau2-retail". Closed per table. */
  readonly type: string;
  readonly action: ExactAction;
  readonly provenance: TableProvenance;
}

export interface DefaultTable {
  readonly schema: typeof DEFAULT_TABLE_SCHEMA;
  readonly tableId: string;
  readonly globalDefault: { readonly action: ExactAction; readonly provenance: TableProvenance };
  /** True only when E0′ showed the table beats both the random mix and the best single action; false → global default only. */
  readonly e0PrimePassed: boolean;
  readonly entries: readonly DefaultTableEntry[];
  /** `digestOf` of every field above. */
  readonly digest: Digest;
}

/** Recognition vs given label (benchmarks run both; hidden-label traffic has recognition only). */
export interface TypeRecognition {
  readonly givenLabel: Evidence<string>;
  /** Jev Choice top type and its full distribution; unknown when recognition is off or unanswered. */
  readonly recognized: Evidence<{ readonly type: string; readonly probabilities: Readonly<Record<string, number>> }>;
  /** Unknown unless both sides are known. */
  readonly agrees: Evidence<boolean>;
  /**
   * Additive (router-v5 type recognition, 2026-10-08). Which source chose the type: `environment` (decisive tool
   * set), `jev` (Choice classifier on ambiguous environments), `label` (given label; environment ambiguous and Jev
   * recognition off), `global_default` (nothing usable). Absent on rows written before v5 (then the given label wins).
   */
  readonly via?: RecognitionVia;
  /** Additive: the environment recognizer's result (`ambiguous` or a type) and its evidence. */
  readonly environment?: { readonly type: string; readonly evidence: string };
}

export const RECOGNITION_VIAS = ["environment", "jev", "label", "global_default"] as const;
export type RecognitionVia = (typeof RECOGNITION_VIAS)[number];

export type StartResolution =
  /** Follow-up turn: keep the current action through the tool loop. */
  | { readonly kind: "keep_current"; readonly action: ExactAction }
  | {
    readonly kind: "new_request";
    readonly action: ExactAction;
    /**
     * `table`: measured table row (E0′ passed). `declared_start`: the declared per-type start (no measured table;
     * additive 2026-10-08). `global_default`: no type resolved, or the type has no declared start. `start_tier`
     * (additive, router-v5 SWE): the Jev start-tier choice replaced a coding type's declared start. `domain_default`
     * (additive, router v6 wide types): the type is unknown but its domain is known (taxonomy v2 domain default).
     */
    readonly via: "table" | "global_default" | "declared_start" | "start_tier" | "domain_default";
    /** Why the table was not used when via = global_default or declared_start. */
    readonly reason: "table_switch_off" | "e0prime_not_passed" | "type_unknown" | "type_not_in_table" | "recognition_below_threshold" | null;
    readonly typeUsed: string | null;
    readonly typeSource: "given_label" | "recognition" | "none";
  };

// ---------------------------------------------------------------- params

export const ROUTER_V41_PARAMS_SCHEMA = "phi-router.v41.params.v1" as const;
export const JEV_PINNED_MODEL = "jev-1.13.0" as const;
export const DEFAULT_DEADLINE_MS = 3000;

export interface RouterV41Params {
  readonly schema: typeof ROUTER_V41_PARAMS_SCHEMA;
  /** Arm label recorded in every decision row. */
  readonly armId: string;
  readonly switches: {
    /** Jev checks in the commit gate. Off → deterministic rules only. */
    readonly jevGate: boolean;
    /** Jev type recognition at request start (logged beside the given label). */
    readonly jevRecognition: boolean;
    /** Use the default table at request start; off → global default. */
    readonly table: boolean;
    /**
     * Additive (router-v5 `error-signals`): Switchyard stage + fresh-evidence trigger on settled tool results. Applies
     * only to visible-error workloads (bfcl-multi-turn, filecase, coding, swebench); absent = off.
     */
    readonly errorSignals?: boolean;
    /** Additive: error signals read failures content-aware (Switchyard #906/#949/#951; error-signals.ts contentAware). */
    readonly errorSignalsContentAware?: boolean;
    /** Additive (router-v5 SWE): Jev start-tier choice on the issue text for coding types (needs params.swe). */
    readonly jevStartTier?: boolean;
    /** Additive (router-v5 SWE): background Switchyard trajectory judge on Jev at settled tool steps (needs params.swe). */
    readonly jevTrajectory?: boolean;
    /** Additive (router-v5 SWE): pre-finish Jev read-off check with one continuation (needs params.swe). */
    readonly jevPrefinish?: boolean;
    /** Additive (router-v5 SWE): Jev obligation ledger (extract from the issue once, evaluate at finish; needs params.swe.obligations). */
    readonly jevObligationLedger?: boolean;
    /** Additive (router-v5 coding gate): hold coding commits for the coding gate on coding type labels (needs params.codingGate). */
    readonly codingGate?: boolean;
    /** Additive: re-ask an ambiguous Jev gate answer once with the follow-up variants (needs params.gateReask). */
    readonly gateJevReask?: boolean;
    /** Additive (router-v5 serving): health + named fallback to the ranked params.pool on a provider outage (needs params.serving and params.pool). */
    readonly servingFallback?: boolean;
    /** Additive (router-v5 serving online health, serving-online.ts): Ramp-style online P(fail)/latency estimates (needs servingFallback, params.serving.online). */
    readonly servingOnlineHealth?: boolean;
    /**
     * Additive (router-v5 serving refusal fallback, serving.ts decideOnRefusal): a provider refusal moves the session to the
     * nearest ranked entry of another model family, sticky, without touching health (needs servingFallback).
     */
    readonly servingRefusalFallback?: boolean;
    /**
     * Additive (real-Phi shadow mode, shadow-facade.ts): compute and log every decision, apply nothing (no setter, held tool
     * call, injected message, continuation, stop or serving switch); rows carry `shadow`. Also forced by `--router-shadow-only`.
     */
    readonly shadowOnly?: boolean;
    /** Additive (router-v5 down-switching): Jev step judge reads routine → one rank down (needs params.deescalation.jev, jevTrajectory). */
    readonly jevDeescalate?: boolean;
    /** Additive (router-v5 down-switching): return to the pre-escalation action once the escalation's purpose is met (needs params.deescalation). */
    readonly returnAfterEscalation?: boolean;
    /** Additive (router-v5 step facts, step-facts-types.ts): one batched visible-facts Jev call per settled tool step (needs params.stepFacts). */
    readonly jevStepFacts?: boolean;
    /** Additive: fact policy proposals from the step facts (needs jevStepFacts). */
    readonly factPolicy?: boolean;
    /** Additive: faulty-step pointer appended to escalation notes (needs jevStepFacts and params.stepFacts.faultLocator). */
    readonly faultLocator?: boolean;
  };
  readonly deadlines: { readonly gateMs: number; readonly recognitionMs: number };
  readonly jev: {
    readonly pinnedModel: string;
    readonly endpoint: string;
    /** Additive (router-v5 serving): Jev circuit breaker (src/layers/jev/circuit-breaker.ts); absent = no breaker. */
    readonly circuitBreaker?: JevCircuitBreakerParams;
  };
  readonly gate: {
    /** Enabled checks (deterministic and Jev). Jev ids require switches.jevGate. */
    readonly checks: readonly GateCheckId[];
    /** Concern threshold per enabled Jev check; fire when concern > threshold. v4.1: 0.5 each. */
    readonly jevThresholds: Readonly<Partial<Record<JevGateCheckId, number>>>;
    /** Digest of the frozen Jev question set the batch sends (questionSetDigest of the selected questions). */
    readonly questionSetDigest: Digest | null;
  };
  readonly recognition: {
    /** Averaged top probability below this → global default (fail open). */
    readonly minTopProbability: number;
  };
  readonly escalation: EscalationPlan;
  /** Path (repo-relative) and digest of the DefaultTable; null when switches.table is false. */
  readonly table: { readonly path: string; readonly digest: Digest } | null;
  /** Tool semantics table id/digest the gate classifies with. */
  readonly toolSemantics: { readonly id: string; readonly digest: Digest };
  /** Additive (router-v5 SWE Jev roles); absent from every earlier params file, so their digests are unchanged. */
  readonly swe?: SweJevParams;
  /** Additive (router-v5 coding gate); absent from every earlier params file, so their digests are unchanged. */
  readonly codingGate?: CodingGateParams;
  /** Additive (gate Jev re-ask, L2 cascade); absent from every earlier params file. */
  readonly gateReask?: GateReaskParams;
  /** Additive (router-v5 serving, serving-types.ts); absent from every earlier params file. */
  readonly serving?: ServingParams;
  /** Additive (router-v5 down-switching, deescalation-types.ts); absent from every earlier params file. */
  readonly deescalation?: DeescalationParams;
  /**
   * Additive (wide action space): ordered action pool with declared ranks. Present → every escalation target, SWE tier
   * and start-tier demand-map action must be a pool member, and the ladder ranks by it. Absent → legacy 3-model tiers.
   */
  readonly pool?: ActionPool;
  /** Additive (router-v5 step facts / fact policy / fault locator, step-facts-types.ts); absent from every earlier params file. */
  readonly stepFacts?: StepFactsParams;
  /** Additive (batch refit, exploration-types.ts): logged ε-alternative exploration; absent = off (rate 0). */
  readonly exploration?: ExplorationParams;
  /** Additive (router v6, v6-types.ts V6Params JSON; semantics parsed by v6.ts parseV6Params at load); absent = every v6 behaviour off. */
  readonly v6?: Readonly<Record<string, unknown>>;
  /** Additive (router v7, v7-types.ts V7Params JSON, parsed fail closed by parse.ts); absent = no v7 behaviour. */
  readonly v7?: Readonly<Record<string, unknown>>;
  /** Additive (docs/research/2026-10-09-router-latency.md): decision-neutral latency switches; absent = every one off. */
  readonly perf?: RouterPerfParams;
}

/**
 * Router latency switches. Each is decision-neutral by construction (same facts, same answers, same order) and proven
 * equivalent on recorded cells by test/router-v41/router-perf.test.ts; absent or false = the original path.
 */
export interface RouterPerfParams {
  /** Memo of the verified benchmark-cell marker lookup (src/layers/jev/cell-memo.ts) instead of re-reading + re-hashing the pinned subset per step. */
  readonly cellMemo: boolean;
}

/** Coding commit gate (src/router-v41/coding-gate.ts). */
export interface CodingGateParams {
  /** Enabled coding checks (rule coding_destructive and/or Jev CG1–CG3). */
  readonly checks: readonly CodingGateCheckId[];
  /** Concern threshold per enabled Jev check; fire when concern > threshold. */
  readonly jevThresholds: Readonly<Partial<Record<CodingJevGateCheckId, number>>>;
  /** questionSetDigest of the selected coding questions (CODING_GATE_QUESTION_SPECS); null when no Jev check is enabled. */
  readonly questionSetDigest: Digest | null;
  /** Deadline of one coding-gate Jev call (SWE transcripts are larger than τ² states). */
  readonly deadlineMs: number;
}

/** Jev re-ask of ambiguous gate answers (one follow-up call per gate decision; L2 cascade, E3 §10). */
export interface GateReaskParams {
  /** A check's first answer is ambiguous when |concern − threshold| ≤ margin. */
  readonly margin: number;
  /** Digest of the τ² follow-up set selected from eval/jev/checker/questions-l2-v1.json; null = no τ² re-ask. */
  readonly questionSetDigest: Digest | null;
  /** Digest of the coding follow-up set (CODING_GATE_REASK_SPECS); null = no coding re-ask. */
  readonly codingQuestionSetDigest: Digest | null;
}

/** Jev circuit breaker params (all required when the section is present). */
export interface JevCircuitBreakerParams {
  /** Consecutive transient failures that open the breaker. */
  readonly failureThreshold: number;
  /** Open time before one half-open probe. */
  readonly cooldownMs: number;
  /** A call pending longer than this counts as a failure at once (null = completed results only). */
  readonly slowCallMs: number | null;
}

/** Router-v5 SWE obligation ledger params (src/router-v41/obligation-ledger.ts). */
export interface SweObligationParams {
  /** OBLIGATION_CATALOGUE_DIGEST of the frozen extract + check question sets. */
  readonly catalogueDigest: Digest;
  /** An obligation is active when its extraction probability (noul) > extractThreshold. */
  readonly extractThreshold: number;
  /** An active obligation is unmet when its check concern (1 − noul) > unmetThreshold. */
  readonly unmetThreshold: number;
}

/** Router-v5 SWE Jev roles (start tier, trajectory trigger, pre-finish check); each role is enabled by its own switch. */
export interface SweJevParams {
  /** Coding tier ladder, weakest first: [low, medium, high]. Start-tier choices and pre-finish one-tier steps use it. */
  readonly tiers: readonly [ExactAction, ExactAction, ExactAction];
  readonly startTier: {
    /** Digest of the frozen start-tier question set (START_TIER_QUESTIONS_V1). */
    readonly questionSetDigest: Digest;
    /** demand < cuts[0] → low; < cuts[1] → medium; else high. */
    readonly cuts: readonly [number, number];
    /** min(complexity, capability) confidence below this → fallbackTier. */
    readonly minConfidence: number;
    readonly fallbackTier: 0 | 1 | 2;
    /**
     * Additive (wide pool): declared demand → pool-entry map, ascending `minDemand` starting at 0; the chosen action is
     * the last band with minDemand ≤ demand. Present → it replaces the cuts → tiers mapping for Jev answers (fallbacks
     * still use fallbackTier). Declared, not fitted on eval data. Requires params.pool (every action a member).
     */
    readonly demandMap?: readonly { readonly minDemand: number; readonly action: ExactAction }[];
  };
  readonly trajectory: {
    /** Digest of eval/jev/latch/questions-sy-v1.json (file digest, `digest` key removed). */
    readonly questionSetDigest: Digest;
    /** escalate verdict = SY_escalate noul > doomedCut. */
    readonly doomedCut: number;
    readonly newEvidenceCut: number;
    /** K consecutive same-category fresh verdicts to latch (Switchyard #637: 2). */
    readonly confirmations: number;
  };
  readonly prefinish: {
    /** Digest of the frozen pre-finish question set (PREFINISH_QUESTIONS_V1). */
    readonly questionSetDigest: Digest;
    /** A question flags when its concern > threshold. */
    readonly threshold: number;
    /** Continuations per task (1). */
    readonly maxPerTask: number;
  };
  /** Additive: obligation ledger section; absent from earlier params (digests unchanged). Needed by switches.jevObligationLedger. */
  readonly obligations?: SweObligationParams;
}

export interface LoadedRouterV41Params {
  readonly params: RouterV41Params;
  /** `digestOf(params)`; plans pin it. */
  readonly digest: Digest;
}

// ---------------------------------------------------------------- decision log


export const DECISION_LOG_SCHEMA = "phi-router.v41.decision.v1" as const;
export const ROUTER_V41_DECISIONS_FILE = "router-v41-decisions.jsonl" as const;
export const DECISION_LOG_KINDS = ["request_start", "gate", "ladder", "outcome", "deescalation", "serving", "step_facts", "control", "eligibility", "finish_step", "outcome_proxy", "human_feedback",
  // Additive (router v7 S3, v7-rows.ts): the turn engine's decision rows (docs/spec/router-v7.md §v7.9.1).
  "turn_start", "turn_stay", "turn_repick", "compaction_shadow", "turn_default",
  // Additive (§v7.4.1 user channel, v7-rows.ts): a decision on an allowlisted native tool's answer.
  "user_channel"] as const;
export type DecisionLogKind = (typeof DECISION_LOG_KINDS)[number];

/** Served identity is whatever the provider reported; any part may be unknown (never filled from config). */
export interface ServedAction {
  readonly providerId: Evidence<string>;
  readonly modelId: Evidence<string>;
  readonly effort: Evidence<EffortLevel>;
}

export interface ActionTriple {
  readonly proposed: Evidence<ExactAction>;
  readonly applied: Evidence<ExactAction>;
  readonly served: ServedAction;
}

export interface DecisionLogHeader {
  readonly schema: typeof DECISION_LOG_SCHEMA;
  readonly recordId: string;
  /** ISO-8601 observer time. */
  readonly at: string;
  readonly armId: string;
  readonly paramsDigest: Digest;
  /** Cell / benchmark item join key (e.g. τ² cellId); unknown outside a benchmark cell. */
  readonly cellId: Evidence<string>;
  /** Request (latch) scope key. */
  readonly requestKey: string;
  /** Additive (real sessions, parse.ts messageKeyField): per-user-message key `${session}:m<n>` = the outcome-proxy / feedback requestKey. */
  readonly messageKey?: string;
  readonly stepIndex: number;
  /** Additive (batch refit, exploration-types.ts): present on rows whose decision went through `explore`. */
  readonly exploration?: ExplorationRecord;
  /** Additive (router v6, spec §v6.12): the Jev-backed choice, its runner-up and the margin between them. */
  readonly decisionMargin?: DecisionMarginRecord;
  /** Additive (router v6): redacted v6 context of the row (closed labels, numbers, action specs; no transcript text). */
  readonly v6?: Readonly<Record<string, unknown>>;
  /** Additive: degraded router inputs active when the row was written (absent = none). */
  readonly degraded?: readonly DegradedNote[];
  /** Additive (real-Phi shadow mode, shadow-types.ts): present on every row written while shadow is on. */
  readonly shadow?: import("./shadow-types.ts").ShadowStamp;
}

/**
 * Router inputs whose failure leaves the router running degraded (a pinned table / card unavailable, Jev off its pin;
 * coldpoint_tables = a cold-point shadow table, log only; serving_dominance_tables = the outage-fallback dominance card or
 * token-ratio table).
 */
export const DEGRADED_CHECKS = ["realized_tokens_pin", "ev_calibration_pin", "rate_card", "jev_model_pin", "served_names", "coldpoint_tables", "serving_dominance_tables"] as const;
export type DegradedCheck = (typeof DEGRADED_CHECKS)[number];
export interface DegradedNote {
  readonly check: DegradedCheck;
  /** First failure, ≤ 300 chars. */
  readonly reason: string;
}

/** Runner-up + margin of a Jev-backed decision (choice question: top two options; noul: value vs threshold). */
export interface DecisionMarginRecord {
  readonly question: string;
  readonly choice: string;
  readonly probability: number;
  readonly runnerUp: string | null;
  readonly runnerUpProbability: number | null;
  readonly margin: number | null;
}

export interface DecisionSignals {
  readonly stepClass: StepClass;
  readonly toolName: string | null;
  readonly toolSemantic: ToolSemanticKind | null;
}

export interface DecisionCost {
  /** Sum of JevCallLog.costUsd in this record; unknown if any call's cost is unknown. */
  readonly jevUsd: Evidence<number>;
  /** Gate wall time (rules + Jev) for this decision. */
  readonly gateWallMs: Evidence<number>;
}

export type DecisionLogRecord = DecisionLogHeader & (
  | {
    readonly kind: "request_start";
    readonly resolution: StartResolution;
    readonly recognition: TypeRecognition;
    readonly jevCalls: readonly JevCallLog[];
    readonly actions: ActionTriple;
    readonly cost: DecisionCost;
  }
  | {
    readonly kind: "gate";
    readonly signals: DecisionSignals;
    readonly verdict: GateVerdict;
    readonly ruleFires: readonly RuleFireRecord[];
    readonly jevCalls: readonly JevCallLog[];
    readonly actions: ActionTriple;
    readonly cost: DecisionCost;
  }
  | {
    readonly kind: "ladder";
    readonly failureClass: FailureClass;
    readonly decision: LadderDecision | LadderHoldDecision;
    /** Digest of the appended handoff note; null when none was appended. */
    readonly handoffNoteDigest: Digest | null;
    readonly actions: ActionTriple;
  }
  | {
    /** Joined after grading; never written by the live router. */
    readonly kind: "outcome";
    readonly reward: Evidence<number>;
    readonly pass: Evidence<boolean>;
    readonly allRoleUsd: Evidence<number>;
    /** Per-check counts for the cell: fires and whether the cell was rescued / false-fired, computed by the scorer. */
    readonly ruleOutcomes: readonly { readonly checkId: GateCheckId; readonly fires: number; readonly rescued: Evidence<boolean>; readonly falseFire: Evidence<boolean> }[];
  }
  /** Additive (router-v5 down-switching, deescalation-types.ts): one row per down proposal outcome (blocked/proposed/applied/rejected). */
  | (DeescalationRecordBody & { readonly actions: ActionTriple })
  /** Additive (router-v5 serving, serving-types.ts): one row per retry / fallback / return / all-unhealthy decision. */
  | (ServingRecordBody & { readonly actions: ActionTriple })
  /** Additive (router-v5 step facts, step-facts-types.ts): one row per settled-step read-off + policy, or per fault-locator ask. */
  | (Omit<StepFactsRecordBody, "jevCalls"> & { readonly jevCalls: readonly JevCallLog[]; readonly actions: ActionTriple })
  /** Additive (router v6 user controls, spec §v6.10.1): pin / unpin / off / on / cap / cap_reached / user_select / user_select_released (a task-scoped manual selection ends at a new task). */
  | { readonly kind: "control"; readonly control: string; readonly detail: Readonly<Record<string, unknown>>; readonly actions: ActionTriple }
  /** Additive (router v6 long context, spec §v6.10.4): a hard eligibility switch (not an escalation) or its refusal. */
  | { readonly kind: "eligibility"; readonly reason: string; readonly from: ExactAction; readonly to: ExactAction | null; readonly contextTokens: number | null; readonly contextWindow: number | null; readonly actions: ActionTriple }
  /**
   * Additive (router v6 finish read-off, spec §v6.12 `finish_step`; review M7): one row per finish flag, whether or not the
   * continuation was sent or a switch applied. `heldBy` names the control or guard that held the switch / continuation.
   */
  | { readonly kind: "finish_step"; readonly flag: string; readonly proposal: ExactAction | null; readonly switchApplied: boolean; readonly continuationSent: boolean; readonly heldBy: string | null; readonly actions: ActionTriple }
  /** Additive (router v6 outcome proxies, spec §v6.9; outcome-proxy.ts): a real-session proxy label for one request or task. */
  | OutcomeProxyBody
  /** Additive (`/feedback <text>`, human-feedback-types.ts): the user's free-text feedback on one request, with its routing context. Local only. */
  | HumanFeedbackBody
  /** Additive (router v7 S3, v7-rows.ts): turn_start / turn_stay / turn_repick / compaction_shadow / turn_default. */
  | import("./v7-rows.ts").V7RowBody
);
