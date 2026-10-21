/**
 * Live T18 signal source: records Phi's live tool events as an
 * `ExecutionTrace` and runs `extractExecutionSignals` at each quiescent
 * boundary, returning the row for the batch that just settled.
 *
 * Order mapping (documented discrepancy): Phi emits the issuing assistant
 * `message_end` *before* its tools run, while the T18 trace closes a batch
 * with the `assistant_turn_completed` that follows its results. The recorder
 * therefore defers a tool-declaring assistant turn's completion event until
 * the batch settles (or until the next assistant message, whichever is first)
 * so the extractor sees calls → results → turn, and the row's
 * `actionInForce` is the issuing action.
 *
 * Truthfulness: Phi tool results declare no error origin, so every live error
 * is `{ origin: "unknown", retryable: null }` (severity 0.4, never
 * model-attributed); effect is `unknown`; verifier is `none`. A result body
 * carrying an explicit error shape (`tool-body-error.ts`) is recorded as
 * `bodyError` for measurement only; it does not become an error origin.
 */

import { known, unknown, type Evidence, type ExactAction } from "../contracts/core.ts";
import { digestOf } from "../contracts/digest.ts";
import type { UnitUnknownCause } from "../router-v41/token-ratio.ts";
import {
  extractExecutionSignals,
  type AssistantTurnCompletedEvent,
  type ExecutionTraceEvent,
  type SignalRow,
} from "./execution-signals.ts";
import { isToolBodyError } from "./tool-body-error.ts";

export type LiveSignalResult =
  | { readonly kind: "row"; readonly row: SignalRow }
  | { readonly kind: "none"; readonly reason: string };

export class LiveSignalRecorder {
  readonly #traceId: string;
  readonly #agentId: string | null;
  readonly #events: ExecutionTraceEvent[] = [];
  #pendingTurn: AssistantTurnCompletedEvent | null = null;
  #lastEmittedToolTurn = 0;
  #lastContextTokens: number | null = null;
  #lastContextUnitModel: string | null = null;
  #lastContextUnitUnknown: UnitUnknownCause | null = null;

  constructor(traceId: string, agentId: string | null = null) {
    if (traceId.length === 0) throw new TypeError("traceId must be non-empty");
    this.#traceId = traceId;
    this.#agentId = agentId;
  }

  /** Latest observed context size (assistant usage total), or null when unknown. */
  contextTokens(): number | null {
    return this.#lastContextTokens;
  }

  /** `<provider>/<model>` of the message that sized contextTokens() (its tokenizer is the unit), or null when unknown. */
  contextUnitModel(): string | null {
    return this.#lastContextUnitModel;
  }

  /** Why contextUnitModel() is null while contextTokens() is known (token-ratio callers), else null. */
  contextUnitUnknownCause(): UnitUnknownCause | null {
    return this.#lastContextUnitUnknown;
  }

  /**
   * `keepContext` (params.v6.ev.tokenRatio callers): the message does not size the context (error / aborted / zero usage,
   * Phi's rule), so contextTokens() and contextUnitModel() keep the previous message's values; the turn is still traced.
   */
  observeAssistantMessage(toolCallIds: readonly string[], action: ExactAction | undefined, totalTokens: number | null, unitModel: string | null = null, keepContext = false, unitUnknown: UnitUnknownCause | null = null): void {
    this.#flushPending();
    if (!keepContext) {
      // Stale context must never price a switch: absent/invalid usage resets to unknown.
      this.#lastContextTokens = totalTokens !== null && Number.isFinite(totalTokens) && totalTokens >= 0 ? totalTokens : null;
      this.#lastContextUnitModel = this.#lastContextTokens === null ? null : unitModel;
      this.#lastContextUnitUnknown = this.#lastContextTokens === null || unitModel !== null ? null : unitUnknown;
    }
    const event: AssistantTurnCompletedEvent = {
      kind: "assistant_turn_completed",
      action: action === undefined ? unknown("no current exact action at message_end") : known(action, "phi message_end ctx.model/thinkingLevel"),
      totalTokens: totalTokens === null ? unknown("assistant usage absent") : known(totalTokens, "phi assistant usage.totalTokens"),
    };
    if (toolCallIds.length === 0) this.#events.push(event);
    else this.#pendingTurn = event;
  }

  observeToolCall(toolCallId: string, toolName: string, input: unknown): void {
    let argumentsDigest: Evidence<ReturnType<typeof digestOf>>;
    try {
      argumentsDigest = known(digestOf(input ?? null), "phi tool_call input");
    } catch {
      argumentsDigest = unknown("tool_call input is not canonical JSON");
    }
    this.#events.push({ kind: "tool_call", toolCallId, toolName, argumentsDigest });
  }

  observeToolResult(toolCallId: string, isError: boolean, content: unknown): void {
    let bytes: Evidence<number>;
    try {
      bytes = known(Buffer.byteLength(JSON.stringify(content ?? null), "utf8"), "phi tool_result content JSON bytes");
    } catch {
      bytes = unknown("tool_result content not serializable");
    }
    this.#events.push({
      kind: "tool_result",
      toolCallId,
      isError,
      bodyError: isToolBodyError(content),
      error: isError ? { origin: "unknown", retryable: null } : null,
      resultBytes: bytes,
      effect: "unknown",
      verifier: "none",
    });
  }

  observeCompaction(): void {
    this.#events.push({ kind: "compaction_observed" });
  }

  /** Close the settled batch and return its signal row; call only at quiescence. */
  closeSettledTurn(): LiveSignalResult {
    this.#flushPending();
    let rows: readonly SignalRow[];
    try {
      rows = extractExecutionSignals({ traceId: this.#traceId, agentId: this.#agentId, events: this.#events });
    } catch (error) {
      return { kind: "none", reason: `signal extraction failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    const last = rows.at(-1);
    if (last === undefined || last.toolTurnIndex <= this.#lastEmittedToolTurn) {
      return { kind: "none", reason: "no newly settled tool turn in the live trace" };
    }
    this.#lastEmittedToolTurn = last.toolTurnIndex;
    return { kind: "row", row: last };
  }

  #flushPending(): void {
    if (this.#pendingTurn === null) return;
    this.#events.push(this.#pendingTurn);
    this.#pendingTurn = null;
  }
}
