/**
 * §34.5 conditional switch-down (mechanism e): the switch-down proposal is not
 * applied until a declared phase predicate holds. Thin over the T46 labeller
 * (`./step-phase.ts`); it adds no phase logic of its own beyond negating
 * `pending_write_intent`. Only a predicate value of exactly `true` releases;
 * `false` and `unknown` both defer (unknown never means "safe").
 *
 * Pure: the Phi session branch → `StepEvent[]` conversion keeps only the
 * labeller's allowlisted keys, so grader fields can never reach it. Custom
 * (steer / handoff-note) messages are derived context and are skipped.
 */

import {
  STEP_PHASE_LABELLER_VERSION, phasesOf, type DomainAdapter, type PhaseValue, type StepEvent, type StepToolCall,
} from "./step-phase.ts";

export const SWITCH_DOWN_REQUIRE_PHASES = ["post_option_presentation", "post_first_write", "no_pending_write_intent"] as const;
export type SwitchDownRequirePhase = (typeof SWITCH_DOWN_REQUIRE_PHASES)[number];

export const CONDITIONAL_SWITCH_DOWN_VERSION = "conditional-switch-down-v1" as const;

export interface ConditionalSwitchDownDecision {
  readonly release: boolean;
  readonly requirePhase: SwitchDownRequirePhase;
  readonly phaseValue: PhaseValue;
  readonly predicateVersion: typeof CONDITIONAL_SWITCH_DOWN_VERSION;
  readonly labellerVersion: typeof STEP_PHASE_LABELLER_VERSION;
  readonly adapterId: string;
  readonly adapterDigest: string;
  /** Number of labelled events; the step index the predicate was evaluated at. */
  readonly historyLength: number;
}

/** Value of the declared predicate over the history (the last event is the current step). */
export function requirePhaseValue(requirePhase: SwitchDownRequirePhase, history: readonly StepEvent[], adapter: DomainAdapter): PhaseValue {
  const phases = phasesOf(history, adapter);
  switch (requirePhase) {
    case "post_option_presentation": return phases.post_option_presentation;
    case "post_first_write": return phases.post_first_write;
    case "no_pending_write_intent": {
      const p = phases.pending_write_intent;
      return p === "unknown" ? "unknown" : !p;
    }
  }
}

export function decideConditionalSwitchDown(
  requirePhase: SwitchDownRequirePhase, history: readonly StepEvent[], adapter: DomainAdapter,
): ConditionalSwitchDownDecision {
  const phaseValue = requirePhaseValue(requirePhase, history, adapter);
  return Object.freeze({
    release: phaseValue === true,
    requirePhase,
    phaseValue,
    predicateVersion: CONDITIONAL_SWITCH_DOWN_VERSION,
    labellerVersion: STEP_PHASE_LABELLER_VERSION,
    adapterId: adapter.id,
    adapterDigest: adapter.digest,
    historyLength: history.length,
  });
}

/** A tool result observed at `tool_result` that may not be on the branch yet. */
export interface PendingToolResult {
  readonly toolCallId: string;
  readonly toolName: string | null;
  readonly isError: boolean | null;
  readonly text: string;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")
    .map((b) => b.text).join("\n");
}

/**
 * Phi session branch (`sessionManager.getBranch()`) → labeller history, plus
 * results observed at `tool_result` that are not on the branch yet (Phi
 * appends the closing result after the event), appended in order, deduplicated
 * by tool-call id.
 */
export function stepEventsFromBranch(branch: readonly unknown[], pending: readonly PendingToolResult[] = []): StepEvent[] {
  const out: StepEvent[] = [];
  const seen = new Set<string>();
  for (const raw of branch) {
    const entry = raw as { type?: unknown; message?: { role?: unknown; content?: unknown; toolCallId?: unknown; toolName?: unknown; isError?: unknown } } | null;
    const m = entry?.message;
    if (entry?.type !== "message" || m === undefined || m === null) continue;
    if (m.role === "user") {
      out.push({ kind: "user", text: textOf(m.content) });
    } else if (m.role === "assistant") {
      const calls: StepToolCall[] = [];
      for (const b of Array.isArray(m.content) ? m.content as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }[] : []) {
        if (b?.type !== "toolCall" || typeof b.name !== "string") continue;
        calls.push({ ...(typeof b.id === "string" ? { id: b.id } : {}), name: b.name, ...(b.arguments === undefined ? {} : { arguments: b.arguments }) });
      }
      out.push({ kind: "assistant", text: textOf(m.content), toolCalls: calls });
    } else if (m.role === "toolResult") {
      const id = typeof m.toolCallId === "string" ? m.toolCallId : undefined;
      if (id !== undefined) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      out.push({
        kind: "tool_result",
        ...(id === undefined ? {} : { toolCallId: id }),
        toolName: typeof m.toolName === "string" ? m.toolName : null,
        isError: typeof m.isError === "boolean" ? m.isError : null,
        text: textOf(m.content),
      });
    }
  }
  for (const r of pending) {
    if (seen.has(r.toolCallId)) continue;
    seen.add(r.toolCallId);
    out.push({ kind: "tool_result", toolCallId: r.toolCallId, toolName: r.toolName, isError: r.isError, text: r.text });
  }
  return out;
}
