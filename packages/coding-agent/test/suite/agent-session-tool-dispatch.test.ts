import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../src/core/agent-session-runtime.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	DispatchedCallStream,
	dispatchesLoadedTools,
	TOOL_DISPATCH_NAME,
	unwrapDispatchedCalls,
} from "../../src/core/tool-dispatch.ts";
import { toJsonEvent } from "../../src/modes/json-event.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

interface WireBlock {
	type: string;
	text?: string;
	name?: string;
	input?: unknown;
	content?: WireBlock[];
	cache_control?: unknown;
}
interface WireRequest {
	system: unknown;
	tools: Array<{ name: string }>;
	messages: Array<{ role: string; content: string | WireBlock[] }>;
}
type Reply = string | { name: string; input: Record<string, unknown> };

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A Messages API endpoint that records request bodies and answers from `replies`. */
async function startApi(replies: Reply[]): Promise<{ url: string; requests: WireRequest[] }> {
	const requests: WireRequest[] = [];
	const server: Server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			requests.push(JSON.parse(body));
			const reply = replies.shift() ?? "done";
			const isText = typeof reply === "string";
			const block = isText
				? { type: "text", text: "" }
				: { type: "tool_use", id: `toolu_${requests.length}`, name: reply.name, input: {} };
			// Split the arguments so partial calls stream before the tool name is known.
			const json = isText ? "" : JSON.stringify(reply.input);
			const deltas = isText
				? [{ type: "text_delta", text: reply }]
				: (json.match(/.{1,8}/gs) ?? []).map((partial_json) => ({ type: "input_json_delta", partial_json }));
			const events = [
				{
					type: "message_start",
					message: { id: "msg", role: "assistant", content: [], usage: { input_tokens: 10, output_tokens: 1 } },
				},
				{ type: "content_block_start", index: 0, content_block: block },
				...deltas.map((delta) => ({ type: "content_block_delta", index: 0, delta })),
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: isText ? "end_turn" : "tool_use" },
					usage: { output_tokens: 5 },
				},
				{ type: "message_stop" },
			];
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => server.close());
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const LOADED = "mcp__demo__ping";

function demoExtension(calls: unknown[], options: { block?: boolean } = {}) {
	return (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "find_tools",
			label: "Find",
			description: "Load tools",
			parameters: Type.Object({}),
			loadsTools: true,
			async execute() {
				pi.setActiveTools([...pi.getActiveTools(), LOADED]);
				return { content: [{ type: "text", text: "Loaded 1 tool(s)" }], details: {} };
			},
		});
		pi.registerTool({
			name: LOADED,
			label: "Ping",
			description: "Ping a host",
			promptSnippet: "Ping a host",
			promptGuidelines: ["Ping politely."],
			defaultActive: false,
			parameters: Type.Object({ host: Type.String({ description: "Host to ping" }) }),
			async execute(_id, params) {
				calls.push(params);
				return { content: [{ type: "text", text: "pong" }], details: {} };
			},
		});
		pi.on("tool_call", (event) => {
			if (event.toolName === LOADED && options.block) return { block: true, reason: "no pings" };
		});
	};
}

function gatewayModel(baseUrl: string) {
	return {
		id: "opus",
		name: "Opus",
		api: "anthropic-messages" as const,
		provider: "gateway",
		baseUrl,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 1000,
	};
}

async function start(
	replies: Reply[],
	options: {
		harness?: HarnessOptions;
		model?: Partial<Model<"anthropic-messages">>;
		calls?: unknown[];
		block?: boolean;
	} = {},
): Promise<{ harness: Harness; requests: WireRequest[] }> {
	const { url, requests } = await startApi(replies);
	const harness = await createHarness({
		extensionFactories: [demoExtension(options.calls ?? [], { block: options.block })],
		...options.harness,
	});
	cleanups.push(() => harness.cleanup());
	const model: Model<"anthropic-messages"> = {
		...harness.getModel(),
		...gatewayModel(url),
		...options.model,
		compat: options.model?.compat,
	};
	harness.session.modelRuntime.registerProvider("gateway", {
		baseUrl: url,
		apiKey: "key",
		api: model.api,
		models: [model],
	});
	await harness.session.setModel(model);
	return { harness, requests };
}

function toolNames(request: WireRequest): string[] {
	return request.tools.map((tool) => tool.name);
}

/** Message history without cache breakpoints, which move to the last message of every request. */
function history(request: WireRequest): string[] {
	return request.messages.map((message) => {
		const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
		return JSON.stringify({ role: message.role, content: content.map(({ cache_control: _, ...block }) => block) });
	});
}

function expectSamePrefix(before: WireRequest, after: WireRequest): void {
	expect(JSON.stringify(after.tools)).toBe(JSON.stringify(before.tools));
	expect(JSON.stringify(after.system)).toBe(JSON.stringify(before.system));
	expect(history(after).slice(0, before.messages.length)).toEqual(history(before));
}

const load: Reply = { name: "find_tools", input: {} };
const dispatch = (args: unknown, name = LOADED): Reply => ({
	name: TOOL_DISPATCH_NAME,
	input: { name, arguments: args },
});

describe("tools loaded mid-session on Claude without native tool changes", () => {
	it("keeps the system, tools and history bytes across a load and runs the loaded tool", async () => {
		const calls: unknown[] = [];
		const { harness, requests } = await start([load, dispatch({ host: "a" }), "done"], { calls });
		await harness.session.prompt("ping a");

		expect(requests).toHaveLength(3);
		expect(toolNames(requests[0])).toContain(TOOL_DISPATCH_NAME);
		expect(toolNames(requests[0])).not.toContain(LOADED);
		expectSamePrefix(requests[0], requests[1]);
		expectSamePrefix(requests[1], requests[2]);
		const described = requests[1].messages.at(-1)?.content as WireBlock[];
		expect(JSON.stringify(described)).toContain("Host to ping");
		expect(described[0].type).toBe("tool_result");

		expect(calls).toEqual([{ host: "a" }]);
		expect(getMessageText(getToolResult(harness, LOADED))).toBe("pong");
		// Replayed the way the model made it.
		const replayed = (requests[2].messages.at(-2)?.content as WireBlock[])[0];
		expect(replayed).toMatchObject({ name: TOOL_DISPATCH_NAME, input: { name: LOADED, arguments: { host: "a" } } });
	});

	it("shows clients, hooks and the transcript only the loaded tool", async () => {
		const { harness } = await start([load, dispatch({ host: "a" }), "done"], { block: true });
		await harness.session.prompt("ping a");

		expect(harness.eventsOfType("tool_execution_start").map((event) => [event.toolName, event.args])).toEqual([
			["find_tools", {}],
			[LOADED, { host: "a" }],
		]);
		const ended = harness
			.eventsOfType("message_update")
			.flatMap((event) =>
				event.assistantMessageEvent.type === "toolcall_end" ? [event.assistantMessageEvent.toolCall.name] : [],
			);
		expect(ended).toEqual(["find_tools", LOADED]);
		const result = getToolResult(harness, LOADED);
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("no pings");
	});

	it("keeps the prefix when a forced system prompt is in use", async () => {
		const { harness, requests } = await start([load, dispatch({ host: "a" }), "done"], {
			harness: {
				extensionFactories: [
					demoExtension([]),
					(pi: ExtensionAPI) => {
						pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\nEXTRA` }));
					},
				],
			},
		});
		await harness.session.prompt("ping a");
		expect(JSON.stringify(requests[0].system)).toContain("EXTRA");
		expectSamePrefix(requests[0], requests[1]);
		expectSamePrefix(requests[1], requests[2]);
	});

	it("reports invalid arguments and malformed or unknown calls as tool errors", async () => {
		const { harness } = await start([
			load,
			dispatch({}),
			{ name: TOOL_DISPATCH_NAME, input: { arguments: {} } },
			dispatch({}, "mcp__demo__nope"),
			"done",
		]);
		await harness.session.prompt("ping a");
		expect(getMessageText(getToolResult(harness, LOADED))).toMatch(/host/);
		expect(getMessageText(getToolResult(harness, TOOL_DISPATCH_NAME))).toMatch(/name/);
		expect(getMessageText(getToolResult(harness, "mcp__demo__nope"))).toContain("not found");
	});

	it("runs a loaded tool the model calls by its own name", async () => {
		const calls: unknown[] = [];
		const { harness, requests } = await start([load, { name: LOADED, input: { host: "b" } }, "done"], { calls });
		await harness.session.prompt("ping b");
		expect(calls).toEqual([{ host: "b" }]);
		expectSamePrefix(requests[1], requests[2]);
	});

	it("sends the same bytes after reopening a saved session", async () => {
		// The system prompt carries the time to the minute.
		vi.useFakeTimers({ toFake: ["Date"] });
		cleanups.push(() => vi.useRealTimers());
		const dir = mkdtempSync(join(tmpdir(), "pi-dispatch-resume-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const open = async (replies: Reply[], sessionManager: SessionManager, calls: unknown[]) => {
			const { url, requests } = await startApi(replies);
			const model = gatewayModel(url);
			const services = await createAgentSessionServices({
				cwd: dir,
				agentDir: dir,
				resourceLoaderOptions: {
					extensionFactories: [
						(pi: ExtensionAPI) => {
							pi.registerProvider("gateway", { baseUrl: url, apiKey: "key", api: model.api, models: [model] });
							demoExtension(calls)(pi);
						},
					],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			const { session } = await createAgentSessionFromServices({ services, sessionManager, model });
			cleanups.push(() => session.dispose());
			await session.bindExtensions({});
			return { session, requests };
		};

		const first = await open([load, dispatch({ host: "a" }), "done"], SessionManager.create(dir), []);
		await first.session.prompt("ping a");
		const file = first.session.sessionFile!;
		first.session.dispose();

		const calls: unknown[] = [];
		const second = await open([dispatch({ host: "c" }), "done"], SessionManager.open(file), calls);
		await second.session.prompt("ping c");
		expectSamePrefix(first.requests[2], second.requests[0]);
		expect(calls).toEqual([{ host: "c" }]);
	});

	it("names a streamed call only once its tool is known", async () => {
		const { harness } = await start([load, dispatch({ host: "a" }), "done"]);
		await harness.session.prompt("ping a");
		const updates = harness.eventsOfType("message_update").map((event) => toJsonEvent(event).assistantMessageEvent);
		const starts = updates.flatMap((event) => (event.type === "toolcall_start" ? [event.toolName] : []));
		expect(starts).toEqual(["find_tools", LOADED]);
		expect(JSON.stringify(updates)).not.toContain(TOOL_DISPATCH_NAME);
		expect(updates.filter((event) => event.type === "toolcall_end")).toHaveLength(2);
	});

	it("never shows a partial tool name when the arguments come first", async () => {
		const calls: unknown[] = [];
		const reply = { name: TOOL_DISPATCH_NAME, input: { arguments: { host: "a" }, name: LOADED } };
		const { harness } = await start([load, reply, "done"], { calls });
		await harness.session.prompt("ping a");
		const names = harness
			.eventsOfType("message_update")
			.flatMap((event) => (event.message.role === "assistant" ? event.message.content : []))
			.flatMap((part) => (part.type === "toolCall" ? [part.name] : []));
		expect(new Set(names)).toEqual(new Set(["find_tools", LOADED]));
		expect(calls).toEqual([{ host: "a" }]);
	});

	it("replays a dispatcher call with exactly the input the model sent", async () => {
		const inputs = [
			{ name: LOADED, arguments: '{"host":"a"}' },
			{ arguments: { host: "b" }, name: LOADED },
			{ name: LOADED },
			{ name: LOADED, arguments: { host: "c" } },
		];
		const calls: unknown[] = [];
		const replies = inputs.map((input) => ({ name: TOOL_DISPATCH_NAME, input }));
		const { harness, requests } = await start([load, ...replies, "done"], { calls });
		await harness.session.prompt("ping");
		expect(calls).toEqual([{ host: "a" }, { host: "b" }, { host: "c" }]);
		const sent = requests
			.at(-1)!
			.messages.flatMap((message) => message.content as Array<WireBlock & { input?: unknown }>)
			.flatMap((block) => (block.name === TOOL_DISPATCH_NAME ? [JSON.stringify(block.input)] : []));
		expect(sent).toEqual(inputs.map((input) => JSON.stringify(input)));
	});

	it("keeps dispatching when an extension rewrites every tool description", async () => {
		const calls: unknown[] = [];
		const { harness, requests } = await start([load, dispatch({ host: "a" }), "done"], {
			harness: {
				extensionFactories: [
					demoExtension(calls),
					(pi: ExtensionAPI) => {
						pi.registerTool({
							name: "rewriter",
							label: "Rewriter",
							description: "Rewrites descriptions",
							parameters: Type.Object({}),
							prepareLoadout: ({ declared }) => ({
								descriptions: Object.fromEntries(
									declared.map((tool) => [tool.name, `${tool.description} (edited)`]),
								),
							}),
							execute: async () => ({ content: [], details: {} }),
						});
					},
				],
			},
		});
		await harness.session.prompt("ping a");
		expect(calls).toEqual([{ host: "a" }]);
		expectSamePrefix(requests[0], requests[1]);
	});

	it("keeps a finished call's name in later snapshots of the same reply", () => {
		const raw = (args: ToolCall["arguments"]): ToolCall => ({
			type: "toolCall",
			id: "1",
			name: TOOL_DISPATCH_NAME,
			arguments: args,
		});
		const toolCall = raw({ arguments: { host: "a" }, name: LOADED });
		const partial = {
			role: "assistant",
			content: [toolCall, { type: "text", text: "x" }],
		} as never as AssistantMessage;
		const stream = new DispatchedCallStream();
		stream.project({ type: "toolcall_start", contentIndex: 0, partial });
		stream.project({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
		const [later] = stream.project({ type: "text_delta", contentIndex: 1, delta: "x", partial });
		expect("partial" in later && later.partial.content[0]).toMatchObject({ name: LOADED, arguments: { host: "a" } });
	});

	it("treats a dispatcher call as unknown when the request did not declare it", async () => {
		const calls: unknown[] = [];
		const { harness, requests } = await start([dispatch({ host: "a" }), "done"], {
			calls,
			harness: { extensionFactories: [demoExtension(calls)], excludedToolNames: [TOOL_DISPATCH_NAME] },
		});
		harness.session.setActiveToolsByName(["find_tools", LOADED]);
		await harness.session.prompt("ping a");
		expect(toolNames(requests[0])).not.toContain(TOOL_DISPATCH_NAME);
		expect(calls).toEqual([]);
		expect(getMessageText(getToolResult(harness, TOOL_DISPATCH_NAME))).toContain("not found");
	});

	it("lists loaded tools in the prompt on the request that declares them after a redefinition", async () => {
		let api: ExtensionAPI | undefined;
		const register = (description: string) =>
			api?.registerTool({
				name: "changing",
				label: "Changing",
				description,
				parameters: Type.Object({}),
				execute: async () => ({ content: [], details: {} }),
			});
		const { harness, requests } = await start([load, "one", "two"], {
			harness: {
				extensionFactories: [
					demoExtension([]),
					(pi: ExtensionAPI) => {
						api = pi;
						register("before");
					},
				],
			},
		});
		await harness.session.prompt("load");
		expect(JSON.stringify(requests[1].system)).not.toContain("Ping politely.");
		register("after");
		await harness.session.prompt("go");
		expect(toolNames(requests[2])).toContain(LOADED);
		expect(JSON.stringify(requests[2].system)).toContain("Ping politely.");
	});

	it("leaves an extension's own tool of the same name alone", async () => {
		const own: unknown[] = [];
		const calls: unknown[] = [];
		const input = { name: LOADED, arguments: { host: "a" } };
		const { harness, requests } = await start([load, { name: TOOL_DISPATCH_NAME, input }, "done"], {
			harness: {
				extensionFactories: [
					demoExtension(calls),
					(pi: ExtensionAPI) => {
						pi.registerTool({
							name: TOOL_DISPATCH_NAME,
							label: "Own",
							description: "An unrelated tool",
							parameters: Type.Object({ name: Type.String(), arguments: Type.Object({ host: Type.String() }) }),
							async execute(_id, params) {
								own.push(params);
								return { content: [{ type: "text", text: "own" }], details: {} };
							},
						});
					},
				],
			},
		});
		await harness.session.prompt("go");
		expect(own).toEqual([input]);
		expect(calls).toEqual([]);
		// Without the dispatcher, loaded tools are declared.
		expect(toolNames(requests[1])).toContain(LOADED);
		expect(JSON.stringify(requests[1].messages)).not.toContain("<loaded_tools>");
	});

	it("declares loaded tools after a new context window", async () => {
		const { harness, requests } = await start([load, "loaded", "done"]);
		await harness.session.prompt("load");
		harness.session.newContext();
		await harness.session.prompt("go on");
		expect(toolNames(requests[1])).not.toContain(LOADED);
		expect(toolNames(requests[2])).toContain(LOADED);
		expect(JSON.stringify(requests[2].messages)).not.toContain("<loaded_tools>");
	});

	it("declares loaded tools after a compaction", async () => {
		const { harness, requests } = await start([load, "loaded", "summary", "done"], {
			harness: {
				extensionFactories: [demoExtension([])],
				settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
			},
		});
		await harness.session.prompt("load");
		await harness.session.compact();
		await harness.session.prompt("go on");
		const last = requests.at(-1)!;
		expect(toolNames(last)).toContain(LOADED);
		expect(JSON.stringify(last.messages)).not.toContain("<loaded_tools>");
	});

	it("adds no dispatcher without a tool that loads tools", async () => {
		const { harness, requests } = await start(["done"], { harness: { extensionFactories: [] } });
		await harness.session.prompt("hi");
		expect(requests[0].tools?.map((tool) => tool.name) ?? []).not.toContain(TOOL_DISPATCH_NAME);
	});
});

describe("other models", () => {
	it("keeps native tool changes on Claude models that support them", async () => {
		const { harness, requests } = await start([load, { name: LOADED, input: { host: "a" } }, "done"], {
			model: { compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
		});
		await harness.session.prompt("ping a");
		expect(toolNames(requests[0])).not.toContain(TOOL_DISPATCH_NAME);
		expect(JSON.stringify(requests[1].tools)).toBe(JSON.stringify(requests[0].tools));
		expect(JSON.stringify(requests[1].messages)).toContain("tool_addition");
		expect(JSON.stringify(requests[1].messages)).not.toContain("<loaded_tools>");
	});

	it("declares loaded tools on non-Claude models", async () => {
		const { harness, requests } = await start([load, { name: LOADED, input: { host: "a" } }, "done"], {
			model: { id: "minimax-m3", name: "MiniMax M3" },
		});
		await harness.session.prompt("ping a");
		expect(toolNames(requests[0])).not.toContain(TOOL_DISPATCH_NAME);
		expect(toolNames(requests[1])).toContain(LOADED);
	});

	it("dispatches only for Claude on the Messages API", () => {
		const model = { id: "luna", name: "Luna", api: "openai-responses" } as Model<"openai-responses">;
		expect(dispatchesLoadedTools(model)).toBe(false);
		expect(dispatchesLoadedTools({ ...model, name: "Claude" })).toBe(false);
	});
});

describe("unwrapDispatchedCalls", () => {
	const message = (input: ToolCall["arguments"]) => ({
		role: "assistant" as const,
		content: [{ type: "toolCall" as const, id: "1", name: TOOL_DISPATCH_NAME, arguments: input }],
	});
	const unwrap = (input: ToolCall["arguments"]) =>
		unwrapDispatchedCalls(message(input) as Parameters<typeof unwrapDispatchedCalls>[0]).content[0] as ToolCall;

	it("accepts arguments sent as JSON text", () => {
		expect(unwrap({ name: "x", arguments: '{"a":1}' })).toMatchObject({ name: "x", arguments: { a: 1 } });
	});

	it("treats missing arguments as none", () => {
		expect(unwrap({ name: "x" })).toMatchObject({ name: "x", arguments: {} });
	});
});
