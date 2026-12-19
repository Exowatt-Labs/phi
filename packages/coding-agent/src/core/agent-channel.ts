/**
 * The agent channel: how agents talk to each other (an overseer and its threads, a parent and its
 * subagents, peer sessions over agent mail, the `ro` remote-overseer watcher), kept apart from the
 * channel the user talks to a session through.
 *
 * Rules (Felipe, 2026-12-19): the user never sees agent-to-agent traffic, it is never part of the
 * conversation they type into, and it never blocks or delays what they send.
 *
 * - An agent message is a custom message (`role: "custom"`), never a user message. The model sees it
 *   (custom messages reach the LLM as user-role content); no surface shows it: not the TUI chat, not
 *   phi remote's transcript, not the message queue (the steering/follow-up lists the TUI and the phone
 *   show, with Send now). `AgentSession.sendCustomMessage` forces `display: false` for every type in
 *   `AGENT_CHANNEL_CUSTOM_TYPES`, and renderers skip those types even when an older session stored
 *   them with `display: true`.
 * - It waits behind the user: queued agent messages are `background` in the agent's queues. A user's
 *   steer or follow-up is always delivered before any queued agent message, and agent messages never
 *   make Send now (step interrupt) fire on their own.
 * - Older phi versions and older `ro` delivered agent traffic as USER prompts with a machine-made
 *   prefix. `isAgentChannelText` recognises those so transcripts and queues can hide them too.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** customType of a message delivered over the agent channel by phi remote (`session.message`) or RPC (`agent_message`). */
export const AGENT_CHANNEL_MESSAGE_TYPE = "agent-channel";

/**
 * Every custom message type that carries agent-to-agent traffic. Literal values (core must not import
 * extensions); `test/agent-channel.test.ts` checks they match the extensions' own constants.
 */
export const AGENT_CHANNEL_CUSTOM_TYPES: ReadonlySet<string> = new Set([
	AGENT_CHANNEL_MESSAGE_TYPE,
	// extensions/agent-mail: agent_message tool deliveries and overseer-thread report_to_overseer
	"agent_mail",
	// extensions/overseer/types.ts OVERSEER_EVENT_TYPE: thread idle/error/stall/exit wakes
	"overseer_event",
	// extensions/subagents/types.ts: child -> parent questions, results, stall/lost/compaction notes
	"subagent_message",
	"subagent-results",
	"subagent-stall-note",
	"subagent-lost",
	"subagent-compaction-note",
]);

/** Whether a custom message type is agent-channel traffic (hidden from every user-facing surface). */
export function isAgentChannelCustomType(customType: string | undefined): boolean {
	return customType !== undefined && AGENT_CHANNEL_CUSTOM_TYPES.has(customType);
}

/**
 * Machine-made prefixes of agent traffic that older phi / `ro` versions sent as USER messages:
 * - `[remote-overseer] …` — the `ro` watcher's batched thread updates (session.prompt followUp);
 * - `[overseer <name> (<8 hex>)]\n…` — the built-in overseer's `send` to a thread (frameSend);
 * - `[message from agent "<name>" (<id>) in <cwd> — another phi session, not the user]` — agent mail text;
 * - `[message from your parent agent] …` — a parent's subagent {action:"message"} steer to its child.
 */
const LEGACY_AGENT_TEXT = [
	/^\[remote-overseer\][ \n]/,
	/^\[overseer [^\n]{1,120} \([0-9a-f]{8}\)\]\n/,
	/^\[message from agent "[^\n]*\) in [^\n]* — another phi session, not the user\]/,
	/^\[message from your parent agent\] /,
];

/** Whether user-message text is agent traffic an older sender delivered as a user prompt. */
export function isAgentChannelText(text: string): boolean {
	const head = text.trimStart().slice(0, 400);
	return LEGACY_AGENT_TEXT.some((pattern) => pattern.test(head));
}

/**
 * Whether a message is agent traffic: an agent-channel custom message, or a user message whose text
 * an older sender made (`isAgentChannelText`).
 */
export function isAgentTrafficMessage(message: AgentMessage): boolean {
	if (message.role === "custom") return isAgentChannelCustomType(message.customType);
	if (message.role !== "user") return false;
	const { content } = message;
	const text =
		typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
	return isAgentChannelText(text);
}
