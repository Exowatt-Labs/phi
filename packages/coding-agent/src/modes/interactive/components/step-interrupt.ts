import { STEP_INTERRUPTED_MESSAGE } from "@earendil-works/pi-agent-core";

/**
 * What the TUI shows, in muted text, under an assistant reply or a tool call that a step interrupt
 * (Send now) cut off. Not an error: the run went on with the user's message.
 */
export const STEP_INTERRUPT_LABEL = "Interrupted: you sent a message";

type DisplayContent = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

/**
 * A step-interrupted tool result's content without its leading `STEP_INTERRUPTED_MESSAGE` line, so
 * the row shows the call's own output and the label says it was interrupted. Assumes
 * `isStepInterruptedToolResult(result)`.
 */
export function withoutStepInterruptPrefix(content: DisplayContent): DisplayContent {
	const [first, ...rest] = content;
	const text = first?.text?.slice(STEP_INTERRUPTED_MESSAGE.length).replace(/^\n\n/, "") ?? "";
	return text ? [{ type: "text", text }, ...rest] : rest;
}
