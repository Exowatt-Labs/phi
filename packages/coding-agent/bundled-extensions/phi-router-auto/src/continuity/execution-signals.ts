/**
 * Per-tool-turn execution signals extracted from a retained trajectory.
 *
 * This module only observes: it derives the SPEC §19/§19.2 Stage execution
 * dimensions from an already-captured trace and reuses the inspectable
 * classifiers in `src/optimization/continuity/stage.ts`. It chooses no action,
 * proposes no switch, and never infers error origin from message text.
 *
 * Contract authority: SPEC.md §29 stage 6; docs/spec/continuity-and-caching.md
 * §17.1 (a tool turn is quiescent only once every declared call has settled),
 * §19 (signal list and mandatory error classification) and §19.2 (Stage
 * dimensions, hold semantics, heuristics are not calibrated probabilities).
 */

import type { Coverage, Digest, Evidence, ExactAction } from "../contracts/core.ts";
import { isKnown, known, notApplicable, unknown } from "../contracts/core.ts";
import { isDigest } from "../contracts/digest.ts";
import {
  classifyExecutionError,
  decideStage,
  emptyStageHold,
  type ClassifiedExecutionError,
  type ErrorClassification,
  type RawExecutionError,
  type StageConfig,
  type StageDecision,
  type StageHoldState,
} from "../optimization/continuity/stage.ts";

export const EXECUTION_SIGNALS_REVISION = "continuity-execution-signals/v1" as const;

/**
 * Frozen severity map over the §19 error classifications. These are declared
 * heuristic weights for the Stage dimension input, not calibrated failure
 * probabilities, and they deliberately keep non-model origins below the
 * model-attributed weight (§19: an environment failure does not by itself
 * justify a stronger task model).
 */
export const ERROR_SEVERITY_WEIGHTS: Readonly<Record<ErrorClassification, number>> = Object.freeze({
  model_action_failure: 0.7,
  tool_protocol_failure: 0.4,
  environment_dependency: 0.3,
  evaluator_failure: 0.3,
  retryable_provider_failure: 0.2,
  unknown: 0.4,
});

/** Repeat count at which the spinning dimension saturates at 1. Frozen parameter. */
export const SPIN_SATURATION_REPEATS = 2;

/**
 * Trace-wide count of most recent settled tool results carried on every row as
 * `recentToolResults` (additive field for the Switchyard stage-router port,
 * `src/continuity/switchyard-stage.ts`). Policies may window at or below it.
 */
export const RECENT_TOOL_RESULTS_WINDOW = 5;

/** One settled tool result as seen by a windowed policy; derived only from existing trace records. */
export interface RecentToolResult {
  readonly toolName: string;
  readonly isError: boolean;
  /** `ERROR_SEVERITY_WEIGHTS` of the producer-declared classification; 0 for a clean result. */
  readonly errorSeverity: number;
  readonly argumentsDigest: Evidence<Digest>;
}

/** Stage configuration used when a caller supplies none; mirrors the inspected baseline defaults. */
export const DEFAULT_SIGNAL_STAGE_CONFIG: StageConfig = Object.freeze({
  ambiguityHalfWidth: 0.05,
  capableHoldInvocations: 2,
});

/** Declared side-effect class of a tool, supplied by the trace adapter, never guessed from the name here. */
export type ToolEffect = "read" | "write" | "unknown";

/** Verifier/test outcome carried by a tool result, when the harness exposes one (§19.2 hold release). */
export type VerifierSignal = "clean_pass" | "fail" | "none";

export interface ToolCallEvent {
  readonly kind: "tool_call";
  readonly toolCallId: string;
  readonly toolName: string;
  /** Stable digest of the call arguments; unknown disables repeat/spin detection for this call. */
  readonly argumentsDigest: Evidence<Digest>;
}

export interface ToolResultEvent {
  readonly kind: "tool_result";
  readonly toolCallId: string;
  readonly isError: boolean;
  /** Producer-declared error origin; required whenever `isError` is true (§19). */
  readonly error: RawExecutionError | null;
  /**
   * The result body itself carried an error shape (`src/continuity/tool-body-error.ts`)
   * although the producer may not have flagged it. Measurement only: it never
   * enters `errorCountInTurn`, `errorSeverity`, classification or Stage. Absent on
   * traces captured before the field existed (treated as false).
   */
  readonly bodyError?: boolean;
  readonly resultBytes: Evidence<number>;
  readonly effect: ToolEffect;
  readonly verifier: VerifierSignal;
}

export interface AssistantTurnCompletedEvent {
  readonly kind: "assistant_turn_completed";
  /** Action observed on this turn's completion record; served identity may still be unknown. */
  readonly action: Evidence<ExactAction>;
  readonly totalTokens: Evidence<number>;
}

/** A compaction/context-policy event observed before the next tool turn closes (§19.2 override). */
export interface CompactionObservedEvent {
  readonly kind: "compaction_observed";
}

export type ExecutionTraceEvent =
  | ToolCallEvent
  | ToolResultEvent
  | AssistantTurnCompletedEvent
  | CompactionObservedEvent;

export interface ExecutionTrace {
  readonly traceId: string;
  /** Agent identity for Stage hold keying; null when the harness exposes none. */
  readonly agentId: string | null;
  readonly events: readonly ExecutionTraceEvent[];
}

/**
 * Whole-trace counts available only offline. An online policy at turn k cannot
 * read these; they exist so the offline predictiveness table can regress a
 * signal at k against work actually remaining.
 */
export interface SignalLookahead {
  readonly remainingToolCalls: number;
  readonly remainingToolTurns: number;
  readonly remainingAssistantTurns: number;
}

export interface SignalRow {
  readonly revision: typeof EXECUTION_SIGNALS_REVISION;
  readonly traceId: string;
  /** 1-based index of the settled tool turn this row describes. */
  readonly toolTurnIndex: number;
  /** Assistant turns completed up to and including the turn that closed this batch. */
  readonly assistantTurnDepth: number;
  readonly toolCallsInTurn: number;
  readonly toolCallsSoFar: number;
  readonly tokensSoFar: Evidence<number>;
  readonly toolResultBytesInTurn: Evidence<number>;
  readonly maxToolResultBytesInTurn: Evidence<number>;
  readonly errorCountInTurn: number;
  /**
   * Settled results in this turn whose body carried an error shape (additive,
   * measurement-only field; see `ToolResultEvent.bodyError`). Not part of any
   * policy input: `errorCountInTurn`, `errorSeverity`, adequacy and Stage are
   * computed exactly as before.
   */
  readonly bodyErrorCount: number;
  readonly errorSeverity: number;
  readonly classifiedErrors: readonly ClassifiedExecutionError[];
  readonly modelAttributedErrorCount: number;
  /** Consecutive settled tool turns, ending at this one, that contained at least one error. */
  readonly consecutiveErrorTurns: number;
  /** Tool calls settled since the last errored result; `not_applicable` when no error has occurred. */
  readonly callsSinceLastError: Evidence<number>;
  readonly repeatedToolCallsInTurn: number;
  readonly maxIdenticalCallRepeats: number;
  readonly spinning: number;
  readonly exploring: number;
  readonly productionIntensity: number;
  readonly activityCoverage: Coverage;
  readonly repeatCoverage: Coverage;
  readonly actionInForce: Evidence<ExactAction>;
  readonly compactionInTurn: boolean;
  readonly cleanVerifierPassInTurn: boolean;
  /** Carried open batches: the prior assistant turn ended with unsettled calls (§17.1). */
  readonly carriedUnsettledTurns: number;
  readonly stage: StageDecision;
  readonly lookahead: SignalLookahead;
  /**
   * The last `RECENT_TOOL_RESULTS_WINDOW` settled tool results trace-wide,
   * oldest first, ending with this turn's batch (settlement order). Additive.
   */
  readonly recentToolResults: readonly RecentToolResult[];
}

export interface ExtractExecutionSignalsOptions {
  readonly stageConfig?: StageConfig;
}

interface OpenCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly argumentsDigest: Evidence<Digest>;
}

interface SettledCall extends OpenCall {
  readonly isError: boolean;
  readonly bodyError: boolean;
  /** Retained verbatim so Stage classifies the same producer-declared origin this row reports. */
  readonly rawError: RawExecutionError | null;
  readonly classified: ClassifiedExecutionError | null;
  readonly resultBytes: Evidence<number>;
  readonly effect: ToolEffect;
  readonly verifier: VerifierSignal;
}

/** A row before the whole-trace tool-turn total is known. */
type SignalRowDraft = Omit<SignalRow, "lookahead"> & {
  readonly lookahead: Omit<SignalLookahead, "remainingToolTurns">;
};

function repeatKey(call: OpenCall): string | null {
  return isKnown(call.argumentsDigest) ? `${call.toolName}\u0000${call.argumentsDigest.value}` : null;
}

function sumEvidence(values: readonly Evidence<number>[], missingReason: string): Evidence<number> {
  let total = 0;
  for (const value of values) {
    if (!isKnown(value)) return unknown(missingReason);
    if (!Number.isFinite(value.value) || value.value < 0) throw new RangeError("token/byte counts must be finite and non-negative");
    total += value.value;
  }
  return known(total, "trace_sum");
}

function maxEvidence(values: readonly Evidence<number>[], missingReason: string): Evidence<number> {
  let best: number | null = null;
  for (const value of values) {
    if (!isKnown(value)) return unknown(missingReason);
    best = best === null ? value.value : Math.max(best, value.value);
  }
  return best === null ? notApplicable("turn settled no tool results") : known(best, "trace_max");
}

function validateEvent(event: ExecutionTraceEvent): void {
  if (event.kind === "tool_call") {
    if (event.toolCallId.length === 0) throw new TypeError("tool_call requires a non-empty toolCallId");
    if (event.toolName.length === 0) throw new TypeError("tool_call requires a non-empty toolName");
    if (isKnown(event.argumentsDigest) && !isDigest(event.argumentsDigest.value)) {
      throw new TypeError("known argumentsDigest must be a sha256 digest");
    }
    return;
  }
  if (event.kind === "tool_result") {
    if (event.toolCallId.length === 0) throw new TypeError("tool_result requires a non-empty toolCallId");
    if (event.isError && event.error === null) {
      throw new TypeError("an errored tool_result requires a producer-declared error origin (SPEC §19)");
    }
    if (!event.isError && event.error !== null) {
      throw new TypeError("a non-error tool_result must not carry an error origin");
    }
  }
}

/**
 * Derive one row per settled tool turn. A turn is only emitted once every tool
 * call it declared has settled; an assistant turn that ends with calls still in
 * flight is carried forward rather than treated as quiescent (§17.1).
 *
 * Throws on a structurally invalid trace (duplicate call IDs, a result for an
 * unknown or already-settled call) so a malformed capture is reported rather
 * than silently producing a plausible row.
 */
export function extractExecutionSignals(
  trace: ExecutionTrace,
  options: ExtractExecutionSignalsOptions = {},
): readonly SignalRow[] {
  if (trace.traceId.length === 0) throw new TypeError("trace requires a non-empty traceId");
  const stageConfig = options.stageConfig ?? DEFAULT_SIGNAL_STAGE_CONFIG;

  const totalToolCalls = trace.events.filter((event) => event.kind === "tool_call").length;
  const totalAssistantTurns = trace.events.filter((event) => event.kind === "assistant_turn_completed").length;

  const drafts: SignalRowDraft[] = [];
  const seenCallIds = new Set<string>();
  const repeatCounts = new Map<string, number>();
  const openCalls = new Map<string, OpenCall>();
  const batch: SettledCall[] = [];
  const turnTokens: Evidence<number>[] = [];
  const settledHistory: RecentToolResult[] = [];

  let assistantTurnDepth = 0;
  let toolCallsSoFar = 0;
  let toolTurnIndex = 0;
  let consecutiveErrorTurns = 0;
  let callsSinceLastError: number | null = null;
  let compactionPending = false;
  let carriedUnsettledTurns = 0;
  let emittedToolTurns = 0;
  let stageHold: StageHoldState = emptyStageHold();

  for (const event of trace.events) {
    validateEvent(event);

    if (event.kind === "compaction_observed") {
      compactionPending = true;
      continue;
    }

    if (event.kind === "tool_call") {
      if (seenCallIds.has(event.toolCallId)) throw new TypeError(`tool call ${event.toolCallId} was declared twice`);
      seenCallIds.add(event.toolCallId);
      openCalls.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        argumentsDigest: event.argumentsDigest,
      });
      continue;
    }

    if (event.kind === "tool_result") {
      const open = openCalls.get(event.toolCallId);
      if (open === undefined) {
        throw new TypeError(`tool result ${event.toolCallId} has no open declaring call; ownership is unknown`);
      }
      openCalls.delete(event.toolCallId);
      const classified = event.error === null ? null : classifyExecutionError(event.error);
      batch.push({
        ...open,
        isError: event.isError,
        bodyError: event.bodyError === true,
        rawError: event.error,
        classified,
        resultBytes: event.resultBytes,
        effect: event.effect,
        verifier: event.verifier,
      });
      toolCallsSoFar += 1;
      if (event.isError) {
        callsSinceLastError = 0;
      } else if (callsSinceLastError !== null) {
        callsSinceLastError += 1;
      }
      continue;
    }

    // assistant_turn_completed
    assistantTurnDepth += 1;
    turnTokens.push(event.totalTokens);
    if (batch.length === 0) {
      // A text-only turn is not a tool turn; compaction stays pending for the next one.
      continue;
    }
    if (openCalls.size > 0) {
      carriedUnsettledTurns += 1;
      continue;
    }

    toolTurnIndex += 1;
    emittedToolTurns += 1;

    const settled = [...batch];
    batch.length = 0;
    for (const call of settled) {
      settledHistory.push(Object.freeze({
        toolName: call.toolName,
        isError: call.isError,
        errorSeverity: call.classified === null ? 0 : ERROR_SEVERITY_WEIGHTS[call.classified.classification],
        argumentsDigest: call.argumentsDigest,
      }));
    }

    let repeatedToolCallsInTurn = 0;
    let maxIdenticalCallRepeats = 0;
    let unknownRepeatKeys = 0;
    for (const call of settled) {
      const key = repeatKey(call);
      if (key === null) {
        unknownRepeatKeys += 1;
        continue;
      }
      const priorRepeats = repeatCounts.get(key) ?? 0;
      if (priorRepeats > 0) repeatedToolCallsInTurn += 1;
      maxIdenticalCallRepeats = Math.max(maxIdenticalCallRepeats, priorRepeats);
      repeatCounts.set(key, priorRepeats + 1);
    }
    const repeatCoverage: Coverage = unknownRepeatKeys === 0
      ? "complete"
      : unknownRepeatKeys === settled.length ? "unknown" : "partial";

    const classifiedErrors = settled.flatMap((call) => (call.classified === null ? [] : [call.classified]));
    const errorCountInTurn = settled.filter((call) => call.isError).length;
    const bodyErrorCount = settled.filter((call) => call.bodyError).length;
    const modelAttributedErrorCount = classifiedErrors.filter((error) => error.attributionSupportsModelInadequacy).length;
    consecutiveErrorTurns = errorCountInTurn > 0 ? consecutiveErrorTurns + 1 : 0;

    const errorSeverity = classifiedErrors.reduce(
      (worst, error) => Math.max(worst, ERROR_SEVERITY_WEIGHTS[error.classification]),
      0,
    );
    const spinning = Math.min(1, maxIdenticalCallRepeats / SPIN_SATURATION_REPEATS);

    const reads = settled.filter((call) => call.effect === "read").length;
    const writes = settled.filter((call) => call.effect === "write").length;
    const knownEffects = reads + writes;
    const exploring = knownEffects === 0 ? 0 : reads / knownEffects;
    const productionIntensity = knownEffects === 0 ? 0 : writes / knownEffects;
    const activityCoverage: Coverage = knownEffects === settled.length
      ? "complete"
      : knownEffects === 0 ? "unknown" : "partial";

    const cleanVerifierPassInTurn = settled.some((call) => call.verifier === "clean_pass");
    const compactionInTurn = compactionPending;
    compactionPending = false;

    const stage = decideStage(
      {
        agentId: trace.agentId,
        dimensions: { severity: errorSeverity, spinning, exploring, productionIntensity },
        errors: settled.flatMap((call) => (call.rawError === null ? [] : [call.rawError])),
        repeatedFailures: consecutiveErrorTurns,
        compaction: compactionInTurn,
        cleanPassingTest: cleanVerifierPassInTurn,
        hasToolSignals: true,
      },
      stageHold,
      stageConfig,
    );
    stageHold = stage.nextHold;

    drafts.push({
      revision: EXECUTION_SIGNALS_REVISION,
      traceId: trace.traceId,
      toolTurnIndex,
      assistantTurnDepth,
      toolCallsInTurn: settled.length,
      toolCallsSoFar,
      tokensSoFar: sumEvidence(turnTokens, "at least one assistant turn reported unknown usage"),
      toolResultBytesInTurn: sumEvidence(
        settled.map((call) => call.resultBytes),
        "at least one tool result reported unknown size",
      ),
      maxToolResultBytesInTurn: maxEvidence(
        settled.map((call) => call.resultBytes),
        "at least one tool result reported unknown size",
      ),
      errorCountInTurn,
      bodyErrorCount,
      errorSeverity,
      classifiedErrors,
      modelAttributedErrorCount,
      consecutiveErrorTurns,
      callsSinceLastError: callsSinceLastError === null
        ? notApplicable("no error has been observed in this trace")
        : known(callsSinceLastError, "trace_count"),
      repeatedToolCallsInTurn,
      maxIdenticalCallRepeats,
      spinning,
      exploring,
      productionIntensity,
      activityCoverage,
      repeatCoverage,
      actionInForce: event.action,
      compactionInTurn,
      cleanVerifierPassInTurn,
      carriedUnsettledTurns,
      stage,
      lookahead: {
        remainingToolCalls: totalToolCalls - toolCallsSoFar,
        remainingAssistantTurns: totalAssistantTurns - assistantTurnDepth,
      },
      recentToolResults: Object.freeze(settledHistory.slice(-RECENT_TOOL_RESULTS_WINDOW)),
    });
  }

  const totalToolTurns = emittedToolTurns;
  return drafts.map((draft) => Object.freeze({
    ...draft,
    lookahead: Object.freeze({
      remainingToolCalls: draft.lookahead.remainingToolCalls,
      remainingAssistantTurns: draft.lookahead.remainingAssistantTurns,
      remainingToolTurns: totalToolTurns - draft.toolTurnIndex,
    }),
  }));
}
