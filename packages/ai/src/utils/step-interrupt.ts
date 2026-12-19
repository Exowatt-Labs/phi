import type { AssistantMessage, TextContent } from "../types.ts";

/**
 * phi: step interrupts. `Agent.interruptStep()` (pi-agent-core) cuts the current step (one assistant
 * stream plus its tool batch) off so the user's queued message goes in now, within the same run.
 *
 * This is the `errorMessage` of an assistant message such an interrupt cut off (stop reason
 * "aborted"), and the first line of the result of a tool call it cut off. It lives here so provider
 * transforms can recognize the message; pi-agent-core re-exports it.
 */
export const STEP_INTERRUPTED_MESSAGE = "Interrupted: the user sent a message";

/** Appended to the replayed text of an assistant message cut off by a step interrupt. */
export const STEP_INTERRUPTED_REPLAY_MARKER = "[cut off: the user sent a message]";

/**
 * Whether an assistant message was cut off by a step interrupt, not by a run abort (Escape) or an
 * error. Both aborts have stop reason "aborted"; only a step interrupt sets
 * `STEP_INTERRUPTED_MESSAGE` as the error message, and the run goes on after it.
 */
export function isStepInterruptedAssistantMessage(
	message: { stopReason?: unknown; errorMessage?: unknown } | undefined,
): boolean {
	return message?.stopReason === "aborted" && message.errorMessage === STEP_INTERRUPTED_MESSAGE;
}

/**
 * The text of an assistant message cut off by a step interrupt, as it is replayed: its non-empty text
 * blocks without signatures. Thinking (readable, redacted or signed), tool calls and provider reasoning
 * items are dropped: they are incomplete, and signed items are only valid with the rest of the
 * response. Returns undefined when no text remains (the message is then not replayed at all).
 *
 * With `marker`, `STEP_INTERRUPTED_REPLAY_MARKER` ends the last block (once), so the model knows the
 * reply was cut off and the user's next message refers to it.
 */
export function stepInterruptedReplayText(
	message: AssistantMessage,
	options: { marker?: boolean } = {},
): TextContent[] | undefined {
	const blocks: TextContent[] = [];
	for (const block of message.content ?? []) {
		if (block.type === "text" && block.text.trim() !== "") blocks.push({ type: "text", text: block.text });
	}
	const last = blocks.at(-1);
	if (!last) return undefined;
	if (options.marker && !last.text.endsWith(STEP_INTERRUPTED_REPLAY_MARKER)) {
		last.text = `${last.text.trimEnd()}\n\n${STEP_INTERRUPTED_REPLAY_MARKER}`;
	}
	return blocks;
}
