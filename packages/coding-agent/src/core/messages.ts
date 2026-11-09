/**
 * Custom message types and transformers for the coding agent.
 *
 * Extends the base AgentMessage type with coding-agent specific message types,
 * and provides a transformer to convert them to LLM-compatible messages.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, Message, TextContent, UserMessage } from "@earendil-works/pi-ai";

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;

export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;

export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/**
 * Message type for bash executions via the ! command.
 */
export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	timestamp: number;
	/** If true, this message is excluded from LLM context (!! prefix) */
	excludeFromContext?: boolean;
}

/**
 * Message type for extension-injected messages via sendMessage().
 * These are custom messages that extensions can inject into the conversation.
 */
export interface CustomMessage<T = unknown> {
	role: "custom";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: T;
	/** When true, the message participates in LLM context only until the next assistant message exists; afterwards it is dropped from context (but stays in the session for display/forensics). */
	ephemeral?: boolean;
	timestamp: number;
}

export interface BranchSummaryMessage {
	role: "branchSummary";
	summary: string;
	fromId: string | null;
	timestamp: number;
}

export interface CompactionSummaryMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	timestamp: number;
}

// Extend CustomAgentMessages via declaration merging
declare module "@earendil-works/pi-agent-core" {
	interface CustomAgentMessages {
		bashExecution: BashExecutionMessage;
		custom: CustomMessage;
		branchSummary: BranchSummaryMessage;
		compactionSummary: CompactionSummaryMessage;
	}
}

/**
 * Convert a BashExecutionMessage to user message text for LLM context.
 */
export function bashExecutionToText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command}\`\n`;
	if (msg.output) {
		text += `\`\`\`\n${msg.output}\n\`\`\``;
	} else {
		text += "(no output)";
	}
	if (msg.cancelled) {
		text += "\n\n(command cancelled)";
	} else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated && msg.fullOutputPath) {
		text += `\n\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
	}
	return text;
}

export function createBranchSummaryMessage(summary: string, fromId: string, timestamp: string): BranchSummaryMessage {
	return {
		role: "branchSummary",
		summary,
		fromId,
		timestamp: new Date(timestamp).getTime(),
	};
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
): CompactionSummaryMessage {
	return {
		role: "compactionSummary",
		summary: summary,
		tokensBefore,
		timestamp: new Date(timestamp).getTime(),
	};
}

/** Convert CustomMessageEntry to AgentMessage format */
export function createCustomMessage(
	customType: string,
	content: string | (TextContent | ImageContent)[],
	display: boolean,
	details: unknown | undefined,
	timestamp: string,
	ephemeral = false,
): CustomMessage {
	return {
		role: "custom",
		customType,
		content,
		display,
		details,
		...(ephemeral ? { ephemeral: true } : {}),
		timestamp: new Date(timestamp).getTime(),
	};
}

/**
 * Transform AgentMessages (including custom types) to LLM-compatible Messages.
 *
 * This is used by:
 * - Agent's transormToLlm option (for prompt calls and queued messages)
 * - Compaction's generateSummary (for summarization)
 * - Custom extensions and tools
 */
export function convertToLlm(messages: AgentMessage[]): Message[] {
	const converted = messages
		.map((m, index): Message | undefined => {
			switch (m.role) {
				case "bashExecution":
					// Skip messages excluded from context (!! prefix)
					if (m.excludeFromContext) {
						return undefined;
					}
					return {
						role: "user",
						content: [{ type: "text", text: bashExecutionToText(m) }],
						timestamp: m.timestamp,
					};
				case "custom": {
					if (m.ephemeral === true && messages.slice(index + 1).some((later) => later.role === "assistant")) {
						return droppedEphemeral(m);
					}
					const content = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
					return {
						role: "user",
						content,
						timestamp: m.timestamp,
					};
				}
				case "branchSummary":
					return {
						role: "user",
						content: [{ type: "text" as const, text: BRANCH_SUMMARY_PREFIX + m.summary + BRANCH_SUMMARY_SUFFIX }],
						timestamp: m.timestamp,
					};
				case "compactionSummary":
					return {
						role: "user",
						content: [
							{ type: "text" as const, text: COMPACTION_SUMMARY_PREFIX + m.summary + COMPACTION_SUMMARY_SUFFIX },
						],
						timestamp: m.timestamp,
					};
				case "system":
				case "user":
				case "assistant":
				case "toolResult":
					return m;
				default:
					// biome-ignore lint/correctness/noSwitchDeclarations: fine
					const _exhaustiveCheck: never = m;
					return undefined;
			}
		})
		.filter((m) => m !== undefined);
	return keepTurnSeparators(converted);
}

/** Marks where an ephemeral message was dropped so `keepTurnSeparators` can tell if it was load-bearing. */
const DROPPED_EPHEMERAL = Symbol("dropped-ephemeral");
type DroppedEphemeral = UserMessage & { [DROPPED_EPHEMERAL]: { display: boolean } };

function droppedEphemeral(m: CustomMessage): DroppedEphemeral {
	return {
		role: "user",
		content: [{ type: "text", text: `[${m.customType} note delivered here; omitted from history]` }],
		timestamp: m.timestamp,
		[DROPPED_EPHEMERAL]: { display: m.display },
	};
}

function isDroppedEphemeral(m: Message): m is DroppedEphemeral {
	return (m as Partial<DroppedEphemeral>)[DROPPED_EPHEMERAL] !== undefined;
}

/**
 * Drops ephemeral messages that a later reply has made stale, except where one was the only
 * thing between two replies: a note that woke a turn (`triggerTurn`) is often the sole
 * message before that reply. Dropping it would put two assistant messages back to back,
 * which providers join into one, and Anthropic then rejects the joined thinking blocks as
 * modified on every later request. That one note is kept as a one-line placeholder.
 * System messages do not count as separators: they are hoisted or collapsed on the wire.
 */
function keepTurnSeparators(messages: Message[]): Message[] {
	const result: Message[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (!isDroppedEphemeral(message)) {
			result.push(message);
			continue;
		}
		// A run of dropped notes (system messages between them included) is decided once,
		// at its first note, and keeps one placeholder only when it separates two replies.
		let end = index;
		const run: DroppedEphemeral[] = [];
		for (; end < messages.length; end++) {
			const candidate = messages[end];
			if (isDroppedEphemeral(candidate)) run.push(candidate);
			else if (candidate.role !== "system") break;
		}
		let previous = result.length - 1;
		while (previous >= 0 && result[previous].role === "system") previous--;
		if (result[previous]?.role === "assistant" && messages[end]?.role === "assistant") {
			// Prefer the note the user saw (the one that woke the turn) over hidden ones.
			const chosen = run.findLast((note) => note[DROPPED_EPHEMERAL].display) ?? run[run.length - 1];
			const { [DROPPED_EPHEMERAL]: _marker, ...placeholder } = chosen;
			result.push(placeholder);
		}
		// Keep the run's system messages in place.
		for (let inner = index; inner < end; inner++) {
			if (!isDroppedEphemeral(messages[inner])) result.push(messages[inner]);
		}
		index = end - 1;
	}
	return result;
}
