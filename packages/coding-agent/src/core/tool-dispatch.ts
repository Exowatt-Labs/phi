/**
 * Loading tools mid-session without changing the request's tool list.
 *
 * Problem: tool declarations and the system prompt come before the messages in the cached prompt
 * prefix. On a Claude model without native mid-conversation tool changes (for example Bedrock
 * Converse behind a gateway), declaring one more tool rewrites the whole cache.
 *
 * Solution: the transcript still records the load as `toolsAdded`, but the request is projected.
 * The new definitions are written as text where the load happened, and the model calls those tools
 * through one dispatcher tool that is declared from the first request. The reply is renamed to the
 * loaded tool before anything else sees it, so hooks, UIs and the session file only know the real
 * tool. A compaction or new context window starts with a snapshot of the current tools, which
 * declares them normally: the cache is rewritten at that point anyway.
 */

import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	getCurrentTools,
	getToolStateChanges,
	type Model,
	type SystemMessage,
	type TextContent,
	type Tool,
	type ToolCall,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const TOOL_DISPATCH_NAME = "call_loaded_tool";

/** Constant: its text is part of the cached prefix. */
export const toolDispatchTool: AgentTool = {
	name: TOOL_DISPATCH_NAME,
	label: "Call loaded tool",
	description:
		"Call a tool that was loaded during this conversation. Loaded tools are not in your tool list: each is described in a <loaded_tools> block, with its name, description and input_schema, right after it was loaded. Only use this for tools from such a block; call every other tool directly.",
	parameters: Type.Object({
		name: Type.String({ description: "Exact name of the loaded tool." }),
		arguments: Type.Object(
			{},
			{ additionalProperties: true, description: "Arguments for the tool, matching its input_schema." },
		),
	}),
	// Well-formed calls are renamed to the loaded tool before execution (see unwrapDispatchedCalls).
	async execute() {
		throw new Error(
			`${TOOL_DISPATCH_NAME} needs "name", the exact name of a loaded tool, and "arguments", an object matching its input_schema.`,
		);
	},
};

/**
 * Whether loaded tools reach the model through the dispatcher: Claude models on the Messages API
 * whose transport cannot change tools mid-conversation. Matches id and name because gateway aliases
 * are bare (`opus`).
 */
export function dispatchesLoadedTools(model: Model<Api> | undefined): boolean {
	if (model?.api !== "anthropic-messages") return false;
	const compat = (model as Model<"anthropic-messages">).compat;
	if (compat?.supportsMidConvoSystemMessages && compat.supportsMidConvoToolChanges) return false;
	return /claude|opus|sonnet|haiku|fable/i.test(`${model.id} ${model.name}`);
}

/** Whether a declaration is this dispatcher and not an extension tool that happens to share its name. */
function isToolDispatch(tool: Tool | undefined): boolean {
	return tool?.name === TOOL_DISPATCH_NAME && tool.description === toolDispatchTool.description;
}

/** Text that replaces the tool changes of one system message. */
function renderToolChanges(added: readonly Tool[], removed: readonly string[]): string {
	const blocks: string[] = [];
	if (added.length > 0) {
		const definitions = added.map((tool) =>
			JSON.stringify({ name: tool.name, description: tool.description, input_schema: tool.parameters }),
		);
		blocks.push(
			`<loaded_tools>\nThese tools are available now. Call them with ${TOOL_DISPATCH_NAME}.\n${definitions.join("\n")}\n</loaded_tools>`,
		);
	}
	if (removed.length > 0) {
		blocks.push(`<unloaded_tools>\nNo longer available: ${removed.join(", ")}\n</unloaded_tools>`);
	}
	return blocks.join("\n\n");
}

interface DispatchPlan {
	/** Tools in the request's tool list. */
	declared: Set<string>;
	/** Text for the system messages whose tool changes are not declared, by message index. */
	updates: Map<number, string>;
}

/**
 * Split the transcript's tool changes into declared ones and ones written as text. Undefined when
 * the transcript does not declare the dispatcher.
 *
 * Changes to tools that were themselves loaded as text stay text. Removing or redefining a declared
 * tool changes the tool list, so everything up to that point is declared with it. Depends only on
 * the transcript, so a resumed session sends the same bytes.
 */
function planDispatch(messages: readonly AgentMessage[]): DispatchPlan | undefined {
	const current = new Map<string, Tool>();
	let declared = new Map<string, Tool>();
	let updates = new Map<number, string>();
	messages.forEach((message, index) => {
		if (message.role !== "system") return;
		const added = message.toolsAdded ?? [];
		const removed = (message.toolsRemoved ?? []).map((tool) => tool.name);
		if (added.length === 0 && removed.length === 0) return;
		for (const name of removed) current.delete(name);
		for (const tool of added) current.set(tool.name, tool);
		const addedNames = new Set(added.map((tool) => tool.name));
		if (
			!isToolDispatch(declared.get(TOOL_DISPATCH_NAME)) ||
			[...removed, ...addedNames].some((name) => declared.has(name) || name === TOOL_DISPATCH_NAME)
		) {
			declared = new Map(current);
			updates = new Map();
			return;
		}
		updates.set(
			index,
			renderToolChanges(
				added,
				removed.filter((name) => !addedNames.has(name)),
			),
		);
	});
	return isToolDispatch(declared.get(TOOL_DISPATCH_NAME))
		? { declared: new Set(declared.keys()), updates }
		: undefined;
}

/**
 * Active tools that the next request describes as text, so the system prompt must not list them.
 * The agent loop adds the changes from the transcript's tools to `active` before that request.
 */
export function getUndeclaredTools(messages: readonly AgentMessage[], active: readonly Tool[]): string[] {
	const changes = getToolStateChanges(getCurrentTools([...messages]), active.map(toToolDeclaration));
	const plan = planDispatch([...messages, { role: "system", content: "", ...changes, timestamp: 0 }]);
	return plan ? active.flatMap((tool) => (plan.declared.has(tool.name) ? [] : [tool.name])) : [];
}

/**
 * Write undeclared tool changes as text and send dispatched calls the way the model made them.
 * Returns the same array when the request does not declare the dispatcher.
 */
export function projectDispatchedTools(messages: AgentMessage[]): AgentMessage[] {
	const plan = planDispatch(messages);
	if (!plan) return messages;
	const projected: AgentMessage[] = [];
	messages.forEach((message, index) => {
		if (message.role === "assistant") {
			projected.push(wrapDispatchedCalls(message));
			return;
		}
		const update = plan.updates.get(index);
		if (update === undefined || message.role !== "system") {
			projected.push(message);
			return;
		}
		const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
		projected.push(rest satisfies SystemMessage);
		const block: TextContent = { type: "text", text: update };
		// Extend the tool result that loaded the tools; a separate user message would follow it anyway.
		let previousIndex = projected.length - 2;
		while (projected[previousIndex]?.role === "system") previousIndex--;
		const previous = projected[previousIndex];
		if (previous?.role === "toolResult") {
			projected[previousIndex] = { ...previous, content: [...previous.content, block] };
		} else {
			projected.push({ role: "user", content: [block], timestamp: message.timestamp });
		}
	});
	return projected;
}

function wrapDispatchedCalls(message: AssistantMessage): AssistantMessage {
	if (!message.content.some((part) => part.type === "toolCall" && part.dispatched)) return message;
	return {
		...message,
		content: message.content.map((part) => {
			if (part.type !== "toolCall" || !part.dispatched) return part;
			const { dispatched, ...call } = part;
			const input = dispatched === true ? { name: part.name, arguments: part.arguments } : dispatched;
			return { ...call, name: TOOL_DISPATCH_NAME, arguments: input };
		}),
	};
}

function unwrapCall(call: ToolCall, streaming = false): ToolCall {
	if (call.name !== TOOL_DISPATCH_NAME || call.argumentsError) return call;
	const { name } = call.arguments;
	let args = call.arguments.arguments;
	if (args === undefined) {
		// `name` may still be streaming. In a finished call the tool simply takes no arguments.
		if (streaming) return call;
		args = {};
	}
	// `name` is complete once a later key follows it; when it comes last, wait for the finished call.
	if (streaming && Object.keys(call.arguments).at(-1) === "name") return call;
	// Models sometimes send nested objects as JSON text.
	if (typeof args === "string") {
		try {
			args = JSON.parse(args);
		} catch {
			return call;
		}
	}
	if (typeof name !== "string" || !name || name === TOOL_DISPATCH_NAME) return call;
	if (typeof args !== "object" || args === null || Array.isArray(args)) return call;
	const input = { name, arguments: args as ToolCall["arguments"] };
	// Replay must repeat the model's own bytes, also for JSON text, omitted arguments and key order.
	const reproducible = JSON.stringify(input) === JSON.stringify(call.arguments);
	return { ...call, ...input, dispatched: reproducible ? true : call.arguments };
}

function unwrapMessage(message: AssistantMessage, streaming: boolean): AssistantMessage {
	if (!message.content.some((part) => part.type === "toolCall" && part.name === TOOL_DISPATCH_NAME)) return message;
	return {
		...message,
		content: message.content.map((part) => (part.type === "toolCall" ? unwrapCall(part, streaming) : part)),
	};
}

/** Rename dispatcher calls in a finished message. Returns the same object when there are none. */
export function unwrapDispatchedCalls(message: AssistantMessage): AssistantMessage {
	return unwrapMessage(message, false);
}

/**
 * Renames dispatcher calls in the stream of one assistant message. Clients name a call when it
 * starts, so the start of a dispatcher call is held back until its tool is known. The deltas carry
 * the dispatcher's own JSON, so they are emptied; `partial` and `toolcall_end` have the arguments.
 */
export class DispatchedCallStream {
	/** Dispatcher calls by content index, and whether their start was sent. */
	private readonly calls = new Map<number, boolean>();
	/** Finished dispatcher calls by content index; later snapshots of the message still carry the raw call. */
	private readonly finished = new Map<number, ToolCall>();

	private projectPartial(message: AssistantMessage): AssistantMessage {
		const partial = unwrapMessage(message, true);
		if (this.finished.size === 0) return partial;
		return { ...partial, content: partial.content.map((part, index) => this.finished.get(index) ?? part) };
	}

	/** Events to send in place of `event`. */
	project(event: AssistantMessageEvent): AssistantMessageEvent[] {
		if (!("partial" in event)) return [event];
		const partial = this.projectPartial(event.partial);
		if (event.type !== "toolcall_start" && event.type !== "toolcall_delta" && event.type !== "toolcall_end") {
			return [partial === event.partial ? event : { ...event, partial }];
		}
		const { contentIndex } = event;
		const original = event.partial.content[contentIndex];
		if (!this.calls.has(contentIndex)) {
			if (original?.type !== "toolCall" || original.name !== TOOL_DISPATCH_NAME) {
				return [partial === event.partial ? event : { ...event, partial }];
			}
			this.calls.set(contentIndex, false);
		}
		const started = this.calls.get(contentIndex) === true;
		if (event.type === "toolcall_end") {
			const toolCall = unwrapCall(event.toolCall);
			this.finished.set(contentIndex, toolCall);
			const finished = this.projectPartial(event.partial);
			this.calls.set(contentIndex, true);
			const end: AssistantMessageEvent = { ...event, partial: finished, toolCall };
			return started ? [end] : [{ type: "toolcall_start", contentIndex, partial: finished }, end];
		}
		const call = partial.content[contentIndex];
		if (started) return event.type === "toolcall_delta" ? [{ ...event, delta: "", partial }] : [];
		if (call?.type !== "toolCall" || call.name === TOOL_DISPATCH_NAME) return [];
		this.calls.set(contentIndex, true);
		return [{ type: "toolcall_start", contentIndex, partial }];
	}
}
