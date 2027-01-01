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
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Model,
	SystemMessage,
	TextContent,
	Tool,
	ToolCall,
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
	const current = new Set<string>();
	let declared = new Set<string>();
	let updates = new Map<number, string>();
	messages.forEach((message, index) => {
		if (message.role !== "system") return;
		const added = message.toolsAdded ?? [];
		const removed = (message.toolsRemoved ?? []).map((tool) => tool.name);
		if (added.length === 0 && removed.length === 0) return;
		for (const name of removed) current.delete(name);
		for (const tool of added) current.add(tool.name);
		const addedNames = new Set(added.map((tool) => tool.name));
		if (
			!declared.has(TOOL_DISPATCH_NAME) ||
			[...removed, ...addedNames].some((name) => declared.has(name) || name === TOOL_DISPATCH_NAME)
		) {
			declared = new Set(current);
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
	return declared.has(TOOL_DISPATCH_NAME) ? { declared, updates } : undefined;
}

/** Active tools that the next request describes as text, so the system prompt must not list them. */
export function getUndeclaredTools(messages: readonly AgentMessage[], active: readonly string[]): string[] {
	const plan = planDispatch(messages);
	if (!plan) return [];
	const names = new Set(active);
	// Dropping a declared tool changes the tool list, which then declares everything.
	if ([...plan.declared].some((name) => !names.has(name))) return [];
	return active.filter((name) => !plan.declared.has(name));
}

/** Write undeclared tool changes as text and send dispatched calls the way the model made them. */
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
			const { dispatched: _dispatched, ...call } = part;
			return { ...call, name: TOOL_DISPATCH_NAME, arguments: { name: part.name, arguments: part.arguments } };
		}),
	};
}

function unwrapCall(call: ToolCall): ToolCall {
	if (call.name !== TOOL_DISPATCH_NAME || call.argumentsError) return call;
	const { name } = call.arguments;
	let args = call.arguments.arguments;
	// Models sometimes send nested objects as JSON text.
	if (typeof args === "string") {
		try {
			args = JSON.parse(args);
		} catch {
			return call;
		}
	}
	// While the call streams, `arguments` appears only after `name` is complete.
	if (typeof name !== "string" || !name || name === TOOL_DISPATCH_NAME) return call;
	if (typeof args !== "object" || args === null || Array.isArray(args)) return call;
	return { ...call, name, arguments: args as ToolCall["arguments"], dispatched: true };
}

/** Rename dispatcher calls to the tool they call. Returns the same object when there are none. */
export function unwrapDispatchedCalls(message: AssistantMessage): AssistantMessage {
	if (!message.content.some((part) => part.type === "toolCall" && part.name === TOOL_DISPATCH_NAME)) return message;
	return { ...message, content: message.content.map((part) => (part.type === "toolCall" ? unwrapCall(part) : part)) };
}

/** {@link unwrapDispatchedCalls} for the messages a stream event carries. */
export function unwrapDispatchedEvent(event: AssistantMessageEvent): AssistantMessageEvent {
	if (!("partial" in event)) return event;
	const partial = unwrapDispatchedCalls(event.partial);
	if (partial === event.partial) return event;
	return event.type === "toolcall_end"
		? { ...event, partial, toolCall: unwrapCall(event.toolCall) }
		: { ...event, partial };
}
