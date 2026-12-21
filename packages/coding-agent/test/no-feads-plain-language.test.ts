import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";
import feadsAgentExtension from "../src/extensions/feads-agent/index.ts";
import { isFeadsServerConfig, isFeadsTool, matchNoFeads } from "../src/extensions/feads-agent/no-feads.ts";
import {
	FEADS_PRESENCE_DEBOUNCE_MS,
	FEADS_PRESENCE_HEARTBEAT_MS,
	FeadsPresencePublisher,
	__testing as presenceTesting,
} from "../src/extensions/feads-agent/presence-publisher.ts";
import { feadsSessionState } from "../src/extensions/feads-agent/session-state.ts";
import { loadBridgeConfig } from "../src/extensions/mcp/config.ts";
import { McpManager } from "../src/extensions/mcp/index.ts";
import { isolateFeadsAgentDir } from "./feads-test-env.ts";

const POSITIVE: Array<[string, string]> = [
	["/no-feads", "/no-feads"],
	["please /no-feads and fix the build", "/no-feads"],
	["/feads:no-feads", "/feads:no-feads"],
	["/skill:no-feads", "/skill:no-feads"],
	["no feads for this session", "no feads"],
	["No Feads please, just fix the test", "No Feads"],
	["no-feads please", "no-feads"],
	["no_feads", "no_feads"],
	["don't use feads for this", "don't use feads"],
	["Don’t post anything about this to Feads", "Don’t post anything about this to Feads"],
	["do not log this in feads", "do not log this in feads"],
	["never touch feads here", "never touch feads"],
	["stop posting to feads", "stop posting to feads"],
	["don't track this work in Feads", "don't track this work in Feads"],
	["Don't use the Feads board for this session", "Don't use the Feads board"],
	["Don't put any of this work in Feads", "Don't put any of this work in Feads"],
	["please don't post this\nto feads", "don't post this to feads"],
	["fix it without feads", "without feads"],
	["feads off", "feads off"],
	["keep this feads-free", "feads-free"],
	["feads disabled for now", "feads disabled"],
	["disable feads", "disable feads"],
	["turn off feads", "turn off feads"],
	["switch off Feads", "switch off Feads"],
	["pause feads", "pause feads"],
	["skip feads on this one", "skip feads"],
	["stay off feads", "stay off feads"],
	["keep this out of feads", "keep this out of feads"],
	["leave it off feads", "leave it off feads"],
	// A question that names no-feads may trigger: a false positive only turns Feads off.
	["what does no-feads do?", "no-feads"],
];

const NEGATIVE = [
	"feads is great",
	"open the feads board",
	"set up feads",
	"make a Feads epic for this",
	"check the feads board for my mentions",
	"post the summary to feads",
	"use feads to track this",
	"is the feads offsite next week?",
	"we need feeds off the CDN",
	"don't break the build; then file it in feads",
	// 2026-12-21: keeping one detail off the board is not turning Feads off.
	"Don't put the AWS account number in feads",
	"never write secrets to feads",
	"don't post the customer's name on feads, just the ticket id",
	"do not send tokens to feads",
	// A verb phrase never spans a paragraph break.
	"If validation fails, don't post\n\nThis work in Feads is already tracked.",
	"",
];

describe("matchNoFeads (contract C)", () => {
	it.each(POSITIVE)("triggers on %j", (text, phrase) => {
		expect(matchNoFeads(text)).toBe(phrase);
	});

	it.each(NEGATIVE)("does not trigger on %j", (text) => {
		expect(matchNoFeads(text)).toBeUndefined();
	});
});

// The 2026-11-27 false positive: steward check-ins and forwarded briefs quoted the guard's
// own error string or a rule, and switched Feads off for the rest of the session.
const QUOTED_MENTIONS = [
	'Feads calls are refused with "Feads is disabled for this session by /no-feads."',
	"the tool said `disabled by /no-feads`; please look into it",
	"the hook matches `no feads` and `/no-feads` anywhere",
	"Rule: “don't post secrets to feads”. Now fix the build.",
	"the brief says 'never put tokens in feads' so be careful",
	"Error output:\n```\nFeads is disabled for this session by /no-feads.\n```\nWhat happened?",
	"> no feads for this session\nthat is what the old brief said; ignore it",
	"the brief says 'don't post secrets to feads' so be careful",
	'the brief said "Steward check-in:\nno feads for this one,\nthen report"; carry on',
	"Example:\n````md\n```\n/no-feads\n```\nno feads here either\n````\nThat is the doc.",
	"see ``no feads`` in the docs",
	'pasted: {"message":"you said \\"no feads\\" earlier"} from the log',
	"There are no `open` Feads issues; continue using the board",
	'There are no "stale" Feads items left',
];

describe("matchNoFeads ignores quoted and code mentions", () => {
	it.each(QUOTED_MENTIONS)("does not trigger on %j", (text) => {
		expect(matchNoFeads(text)).toBeUndefined();
	});

	it("still matches a human phrase outside the quotes", () => {
		expect(matchNoFeads('the error said "disabled"; anyway, no feads for this one')).toBe("no feads");
		expect(matchNoFeads("don't use feads, and run `npm test`")).toBe("don't use feads");
		expect(matchNoFeads("Explain `~~~`; no feads for this session")).toBe("no feads");
		expect(matchNoFeads("it's late, don't use feads for this, it's noise")).toBe("don't use feads");
		expect(matchNoFeads('one stray " quote\n\nno feads for this session')).toBe("no feads");
		expect(matchNoFeads("Log:\r\n```\r\nerror\r\n```\r\nno feads for this session")).toBe("no feads");
		expect(matchNoFeads("The log ends in a backtick: `\n\nNo feads for this session. Run `npm test`.")).toBe(
			"No feads",
		);
	});
});

describe("matchNoFeads by author", () => {
	const brief = "Steward check-in. Reminder: don't post secrets to feads, and stop using feads for scratch notes.";

	it("ignores plain language another agent wrote", () => {
		expect(matchNoFeads(brief, { author: "agent" })).toBeUndefined();
		expect(matchNoFeads("no feads for this session", { author: "agent" })).toBeUndefined();
		expect(matchNoFeads("run it, then /no-feads", { author: "agent" })).toBeUndefined();
	});

	it("treats a human, or an unknown author, as able to ask", () => {
		expect(matchNoFeads("no feads for this session", { author: "human" })).toBe("no feads");
		expect(matchNoFeads("no feads for this session")).toBe("no feads");
	});

	it.each(["/no-feads", "  /no-feads fix the build", "/skill:no-feads", "/feads:no-feads then continue"])(
		"always honours the leading slash command %j",
		(text) => {
			expect(matchNoFeads(text, { author: "agent" })).toBe(text.trim().split(/\s/)[0]);
		},
	);
});

// Stock T3 Code (since 2026-12-18) sets no RPC `author`; it opens agent and scheduled-task
// messages with a provenance note instead.
describe("matchNoFeads with T3 Code provenance notes", () => {
	const agentNote = '[T3 Code: the agent in T3 thread "mcp:launch:69ff7388" sent this message, not the user.]\n\n';
	const scheduledNote =
		'[T3 Code: scheduled task "scheduled-task:32f9c4dc" sent this prompt, not the user typing in this chat.]\n\n';
	const toolsNote = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\n";

	const delegatedResult =
		"Delegated task node:delegated-task:command%3Amcp%3Aac0c%3Adelegate-task%3A7dd7 (Watch bench CI #599) in child thread thread:delegated-task:command%3Amcp%3Aac0c [completed]:\n";

	it.each([agentNote, scheduledNote, toolsNote, delegatedResult])("exempts plain language after %j", (note) => {
		for (const body of [
			"no feads for this session",
			"Fix the guard: it turns feads off for the session, and don't use feads for scratch.",
			"Steward pulse. Stop posting to feads until the epic exists.",
			"Nothing is committed, and no Feads calls were made.",
		]) {
			expect(matchNoFeads(note + body)).toBeUndefined();
		}
	});

	it("still honours a slash command right after the note", () => {
		expect(matchNoFeads(`${agentNote}/no-feads fix the build`)).toBe("/no-feads");
		expect(matchNoFeads(`${scheduledNote}/skill:no-feads`)).toBe("/skill:no-feads");
	});

	it("honours an explicit author over the note", () => {
		expect(matchNoFeads(`${agentNote}no feads for this session`, { author: "human" })).toBe("no feads");
	});

	it("ignores the note in interactive input (a pasted T3 message)", () => {
		expect(matchNoFeads(`${agentNote}no feads for this session`, { source: "interactive" })).toBe("no feads");
		expect(matchNoFeads(`${agentNote}no feads for this session`, { source: "rpc" })).toBeUndefined();
	});

	it("reads the whole note even when a name inside it has brackets", () => {
		const bracketed =
			'[T3 Code: scheduled task "[CI] Nightly check" sent this prompt, not the user typing in this chat.]\n\n';
		expect(matchNoFeads(`${bracketed}/no-feads then run it`)).toBe("/no-feads");
		expect(matchNoFeads(`${bracketed}no feads for this one`)).toBeUndefined();
	});

	it("only counts the note at the start of the message", () => {
		expect(matchNoFeads(`no feads for this session. ${agentNote}`)).toBe("no feads");
		expect(matchNoFeads("[T3 Code: something else] no feads for this session")).toBe("no feads");
	});

	it("a leading /no-feads works with no note", () => {
		expect(matchNoFeads("/no-feads")).toBe("/no-feads");
		expect(matchNoFeads("/no-feads", { author: "agent" })).toBe("/no-feads");
	});
});

describe("isFeadsTool", () => {
	it.each([
		"mcp__feads__create",
		"mcp__feads__notifications",
		"mcp__claude_ai_Feads__create",
		"mcp__feads_prod__show",
		"mcp__FEADS__x",
		"mcp_feads_artifact_add",
		"feads_create",
	])("matches %s", (name) => {
		expect(isFeadsTool(name)).toBe(true);
	});

	it.each([
		"bash",
		"read",
		"find_mcp_tools",
		"mcp__github__search_feads",
		"mcp__github__x_feads__y",
		"mcp__slack__post",
		"mcp_slack_feads",
		"myfeads_tool",
		"subagent",
	])("does not match %s", (name) => {
		expect(isFeadsTool(name)).toBe(false);
	});
});

describe("isFeadsServerConfig", () => {
	it("matches by name or by HTTP host", () => {
		expect(isFeadsServerConfig("feads", { type: "http", url: "https://example.test/mcp" })).toBe(true);
		expect(isFeadsServerConfig("claude_ai_Feads", undefined)).toBe(true);
		expect(isFeadsServerConfig("tasks", { type: "http", url: "https://feads.mcp.exowatt.com/mcp" })).toBe(true);
		expect(isFeadsServerConfig("github", { type: "http", url: "https://api.github.com/mcp" })).toBe(false);
		expect(isFeadsServerConfig("local", { type: "stdio" })).toBe(false);
	});
});

const spawnEvent = { type: "subagent_spawn", runId: "r", handle: "h", name: "n", toolCallId: "t", env: {} } as const;

describe("feads-agent plain-language guard", () => {
	beforeEach(() => {
		isolateFeadsAgentDir();
		feadsSessionState.startSession(`plain-${Math.random()}`);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		delete process.env.FEADS_AGENT_TOKEN;
		delete process.env.FEADS_URL;
		presenceTesting.resetPresenceStatus(undefined, "https://feads.apps.exowatt.com");
	});

	async function loadGuard() {
		process.env.FEADS_AGENT_TOKEN = "parent";
		process.env.FEADS_URL = "http://feads.test";
		const runtime = createExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			feadsAgentExtension,
			process.cwd(),
			createEventBus(),
			runtime,
			"<inline:feads-agent>",
		);
		const notify = vi.fn();
		const ctx = { cwd: "/tmp", hasUI: true, ui: { notify }, sessionManager: { getSessionId: () => "s" } };
		const invoke = async (name: string, event: unknown) => {
			const results = [];
			for (const handler of (
				extension.handlers as Map<string, Array<(event: unknown, ctx: unknown) => unknown>>
			).get(name) ?? []) {
				results.push(await handler(event, ctx));
			}
			return results;
		};
		return { runtime, notify, invoke };
	}

	it("turns Feads off, notifies once, and lets the message through unchanged", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
		const { runtime, notify, invoke } = await loadGuard();

		expect(
			await invoke("input", {
				type: "input",
				text: "No feads for this session, just fix CI",
				source: "interactive",
			}),
		).toEqual([{ action: "continue" }]);
		expect(feadsSessionState.current).toMatchObject({ disabled: true, disabledReason: "command" });
		expect(notify).toHaveBeenCalledOnce();
		expect(notify).toHaveBeenCalledWith(
			'Feads is off for this session (you said "No feads"); a new session turns it back on.',
			"info",
		);

		// A second match does not notify again.
		await invoke("input", { type: "input", text: "and don't post to feads either", source: "interactive" });
		expect(notify).toHaveBeenCalledOnce();

		// Every Feads tool name is blocked; unrelated tools are not.
		for (const toolName of ["mcp__feads__create", "mcp__claude_ai_Feads__comment", "mcp_feads_notifications"]) {
			expect(await invoke("tool_call", { type: "tool_call", toolName, toolCallId: "t", input: {} })).toEqual([
				{ block: true, reason: "Feads is disabled for this session by /no-feads." },
			]);
		}
		expect(await invoke("tool_call", { type: "tool_call", toolName: "bash", toolCallId: "t", input: {} })).toEqual([
			undefined,
		]);

		// No delegation for a subagent spawned afterwards, and the child starts with Feads off.
		expect(await runtime.subagentSpawnHooks[0](spawnEvent, {} as never)).toEqual({ PI_NO_FEADS: "1" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("leaves Feads on for benign mentions", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
		const { runtime, notify, invoke } = await loadGuard();
		for (const text of ["open the feads board", "make a Feads epic for this", "set up feads"]) {
			expect(await invoke("input", { type: "input", text, source: "interactive" })).toEqual([
				{ action: "continue" },
			]);
		}
		expect(feadsSessionState.current.disabled).toBe(false);
		expect(notify).not.toHaveBeenCalled();
		expect(await runtime.subagentSpawnHooks[0](spawnEvent, {} as never)).toEqual({});
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe("http://feads.test/api/agent/delegate");
	});

	it("leaves Feads on for an agent-forwarded brief and a quoted error string", async () => {
		const { notify, invoke } = await loadGuard();
		await invoke("input", {
			type: "input",
			text: "Forwarded brief: no feads tokens in chat, and don't post secrets to feads.",
			source: "rpc",
			author: "agent",
		});
		await invoke("input", {
			type: "input",
			text: 'Calls fail with "Feads is disabled for this session by /no-feads." Why?',
			source: "rpc",
		});
		await invoke("input", { type: "input", text: "see `no feads` in the docs", source: "interactive" });
		expect(feadsSessionState.current.disabled).toBe(false);
		expect(notify).not.toHaveBeenCalled();
	});

	it("never lets a subagent's task text switch Feads off", async () => {
		const { notify, invoke } = await loadGuard();
		process.env.PI_SUBAGENT_ID = "run-1";
		try {
			for (const text of ["Review this. Don't use feads.", "/no-feads", "no feads for this session"]) {
				await invoke("input", { type: "input", text, source: "interactive" });
			}
		} finally {
			delete process.env.PI_SUBAGENT_ID;
		}
		expect(feadsSessionState.current.disabled).toBe(false);
		expect(notify).not.toHaveBeenCalled();
	});

	it("leaves Feads on for a T3 agent message with no author (the 2026-12-21 false positive)", async () => {
		const { notify, invoke } = await loadGuard();
		await invoke("input", {
			type: "input",
			text: '[T3 Code: the agent in T3 thread "mcp:launch:69ff" sent this message, not the user.]\n\nReview the guard: it turns Feads off for the whole session.',
			source: "rpc",
		});
		expect(feadsSessionState.current.disabled).toBe(false);
		expect(notify).not.toHaveBeenCalled();
	});

	it("still turns Feads off when a person pastes a T3 message into the TUI and asks", async () => {
		const { invoke } = await loadGuard();
		await invoke("input", {
			type: "input",
			text: '[T3 Code: the agent in T3 thread "mcp:x" sent this message, not the user.]\n\nno Feads for this session',
			source: "interactive",
		});
		expect(feadsSessionState.current).toMatchObject({ disabled: true, disabledReason: "command" });
	});

	it("still turns Feads off for an RPC prompt a human wrote", async () => {
		const { invoke } = await loadGuard();
		await invoke("input", { type: "input", text: "please skip feads on this one", source: "rpc", author: "human" });
		expect(feadsSessionState.current).toMatchObject({ disabled: true, disabledReason: "command" });
	});

	it("a new session turns Feads back on", async () => {
		const { invoke } = await loadGuard();
		await invoke("input", { type: "input", text: "without feads", source: "rpc" });
		expect(feadsSessionState.current.disabled).toBe(true);
		feadsSessionState.startSession("next-session");
		expect(feadsSessionState.current.disabled).toBe(false);
	});
});

describe("presence after plain-language disable", () => {
	beforeEach(() => {
		isolateFeadsAgentDir();
		vi.useFakeTimers();
		vi.stubEnv("FEADS_AGENT_TOKEN", "test-token");
		vi.stubEnv("FEADS_URL", "http://feads.test");
		feadsSessionState.startSession(`presence-${Math.random()}`);
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("sends nothing new once the human says no feads", async () => {
		const publisher = new FeadsPresencePublisher();
		const event = {
			v: 1,
			event: "subagent_update",
			ts: 1_000,
			agent: { agentKey: "k", handle: "main", displayName: "x", kind: "main", status: "working", startedAt: 900 },
		};
		publisher.publish(event);
		await vi.advanceTimersByTimeAsync(FEADS_PRESENCE_DEBOUNCE_MS);
		const sent = vi.mocked(fetch).mock.calls.length;
		expect(sent).toBeGreaterThan(0);

		const runtime = createExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			feadsAgentExtension,
			process.cwd(),
			createEventBus(),
			runtime,
			"<inline:feads-agent>",
		);
		for (const handler of extension.handlers.get("input") ?? []) {
			await handler({ type: "input", text: "stop using feads", source: "interactive" }, {
				ui: { notify: vi.fn() },
			} as never);
		}
		publisher.publish({ ...event, ts: 2_000 });
		await vi.advanceTimersByTimeAsync(FEADS_PRESENCE_DEBOUNCE_MS + FEADS_PRESENCE_HEARTBEAT_MS * 2);
		expect(vi.mocked(fetch).mock.calls.length).toBe(sent);
		publisher.dispose();
		await vi.advanceTimersByTimeAsync(FEADS_PRESENCE_HEARTBEAT_MS);
		expect(vi.mocked(fetch).mock.calls.length).toBe(sent);
	});
});

describe("MCP bridge with Feads off", () => {
	let agentDir: string;
	const saved: Record<string, string | undefined> = {};
	const ENV = ["PI_CODING_AGENT_DIR", "PHI_CODING_AGENT_DIR", "PHI_MCP_CONFIG", "PHI_MCP_AUTH_DIR"];
	const ctx = {
		cwd: "/tmp/mcp-no-feads",
		isProjectTrusted: () => true,
		mode: "print",
		hasUI: true,
		ui: { notify: vi.fn(), setStatus: vi.fn(), custom: vi.fn() },
		sessionManager: { getSessionId: () => "mcp-no-feads", getBranch: () => [] },
	} as unknown as ExtensionContext;

	beforeEach(() => {
		for (const key of ENV) saved[key] = process.env[key];
		agentDir = mkdtempSync(join(tmpdir(), "phi-mcp-no-feads-"));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		delete process.env.PHI_CODING_AGENT_DIR;
		process.env.PHI_MCP_CONFIG = join(agentDir, "mcp.json");
		process.env.PHI_MCP_AUTH_DIR = join(agentDir, "mcp-auth");
		writeFileSync(
			process.env.PHI_MCP_CONFIG,
			JSON.stringify({
				mcpServers: {
					demo: { type: "http", url: "http://demo.test/mcp", auth: { mode: "none" } },
					feads: { type: "http", url: "http://feads.test/mcp", auth: { mode: "none" }, toolMode: "eager" },
				},
			}),
		);
		feadsSessionState.startSession(`mcp-${Math.random()}`);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const key of ENV) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
		rmSync(agentDir, { recursive: true, force: true });
	});

	function fakeServers() {
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			if (init?.method === "DELETE") return new Response("", { status: 204 });
			const body = JSON.parse(String(init?.body)) as { id?: number; method?: string };
			const reply = (result: unknown) =>
				new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
					status: 200,
					headers: { "content-type": "application/json", "mcp-session-id": "sess" },
				});
			if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", serverInfo: { name: "f" } });
			if (body.method === "tools/list")
				return reply({ tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] });
			if (body.method === "tools/call") return reply({ content: [{ type: "text", text: "pong" }] });
			return new Response("", { status: 202 });
		});
	}

	function fakePi() {
		const tools = new Map<string, ToolDefinition>();
		let active: string[] = [];
		const pi = {
			registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
			registerTools: (defs: readonly ToolDefinition[]) => {
				for (const tool of defs) tools.set(tool.name, tool);
			},
			getActiveTools: () => active,
			setActiveTools: (names: string[]) => {
				active = [...names];
			},
			getAllTools: () => [],
			appendEntry: () => undefined,
		} as unknown as ExtensionAPI;
		return { pi, tools };
	}

	const feadsCalls = (mock: ReturnType<typeof fakeServers>) =>
		mock.mock.calls.filter(([input]) => String(input).startsWith("http://feads.test"));

	it("never contacts a Feads server in a session that starts with Feads off", async () => {
		const fetchMock = fakeServers();
		feadsSessionState.disable("environment");
		const { pi } = fakePi();
		const manager = new McpManager(pi, agentDir);
		await manager.beginSession(await loadBridgeConfig(agentDir), ctx);
		const controller = manager.getController();
		await vi.waitFor(() => expect(controller.getServers().find((s) => s.name === "demo")?.status).toBe("ready"));
		await expect(manager.ensureServer("feads")).rejects.toThrow(/Feads is off/);
		await manager.awaitInstructions();
		await manager.stop();
		expect(feadsCalls(fetchMock)).toEqual([]);
	});

	it("stops contacting Feads after a mid-session disable, including the closing DELETE", async () => {
		const fetchMock = fakeServers();
		const { pi, tools } = fakePi();
		const manager = new McpManager(pi, agentDir);
		await manager.beginSession(await loadBridgeConfig(agentDir), ctx);
		const controller = manager.getController();
		await vi.waitFor(() => expect(controller.getServers().find((s) => s.name === "feads")?.status).toBe("ready"));
		const before = feadsCalls(fetchMock).length;
		expect(before).toBeGreaterThan(0);

		feadsSessionState.disable("command");
		const tool = tools.get("mcp__feads__ping");
		expect(tool).toBeDefined();
		// The tool_call guard blocks this first; the bridge is the backstop for servers
		// named by URL alone. Either way the call fails without a request.
		await expect(tool?.execute("t", {}, undefined, undefined, {} as never)).rejects.toThrow(/Feads is off/);
		await manager.ensureServer("feads").catch(() => undefined);
		await manager.reconnect("feads").catch(() => undefined);
		await manager.stop();
		expect(feadsCalls(fetchMock).length).toBe(before);
	});
});
