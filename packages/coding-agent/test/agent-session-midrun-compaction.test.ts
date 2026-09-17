import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

describe("AgentSession mid-run compaction", () => {
	let session: AgentSession;
	let settingsManager: SettingsManager;
	let tempDir: string;

	beforeEach(async () => {
		tempDir = join(tmpdir(), `pi-midrun-compaction-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({ streamFn: streamSimple, initialState: { model, systemPrompt: "Test", tools: [] } });
		settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const registry = await createModelRegistry(authStorage, tempDir);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(registry),
			resourceLoader: createTestResourceLoader(),
		});
	});

	afterEach(() => {
		session.dispose();
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
	});

	function turn(
		overThreshold: boolean,
		options: { withToolCall?: boolean; stopReason?: AssistantMessage["stopReason"]; tokens?: number } = {},
	): AssistantMessage {
		const withToolCall = options.withToolCall ?? true;
		const model = session.model!;
		const tokens = options.tokens ?? (overThreshold ? (model.contextWindow ?? 200_000) : 1);
		return {
			role: "assistant",
			content: withToolCall
				? [{ type: "toolCall", id: "call-1", name: "test", arguments: {} }]
				: [{ type: "text", text: "done" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: tokens,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: tokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			// Providers report tool-calling turns as "toolUse"; the real loop
			// context is what the hook receives, so include the message in it.
			stopReason: options.stopReason ?? "toolUse",
			timestamp: Date.now(),
		};
	}

	async function prepare(message: AssistantMessage, extraContextMessages: AgentMessage[] = []) {
		const hook = session.agent.prepareNextTurnWithContext!;
		const contextMessages: AgentMessage[] = [
			{ role: "user", content: [{ type: "text", text: "long" }], timestamp: Date.now() },
			message,
			...extraContextMessages,
		];
		return hook({
			message,
			toolResults: [],
			context: { ...session.agent.state, messages: contextMessages },
			newMessages: [],
		});
	}

	function spyOnAutoCompaction(implementation?: () => Promise<boolean>) {
		return vi
			.spyOn(
				session as unknown as { _runAutoCompaction: (reason: "threshold", willRetry: boolean) => Promise<boolean> },
				"_runAutoCompaction",
			)
			.mockImplementation(implementation ?? (async () => false));
	}

	it("compacts at a toolUse turn boundary and replaces messages", async () => {
		const compactedMessages = [
			{ role: "user", content: [{ type: "text", text: "summary" }], timestamp: Date.now() },
		] as typeof session.agent.state.messages;
		const spy = spyOnAutoCompaction(async () => {
			session.agent.state.messages = compactedMessages;
			return false;
		});
		const snapshot = await prepare(turn(true));
		expect(spy).toHaveBeenCalledWith("threshold", false);
		expect(snapshot?.context?.messages).toEqual(compactedMessages);
	});

	it("keeps an active deferred tool across compaction and later turns", async () => {
		const deferredTool: AgentTool = {
			name: "mcp_demo_ping",
			label: "Demo Ping",
			description: "Deferred MCP test tool",
			autoActivateOnCall: true,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "pong" }], details: {} }),
		};
		session.agent.state.tools = [deferredTool];
		spyOnAutoCompaction(async () => {
			session.agent.state.messages = [
				{ role: "user", content: [{ type: "text", text: "summary" }], timestamp: Date.now() },
			];
			return true;
		});

		const compacted = await prepare(turn(true));
		expect(compacted?.context?.tools?.map((tool) => tool.name)).toEqual(["mcp_demo_ping"]);
		expect(session.getActiveToolNames()).toEqual(["mcp_demo_ping"]);

		const laterTurn = await prepare(turn(false));
		expect(laterTurn?.context?.tools?.map((tool) => tool.name)).toEqual(["mcp_demo_ping"]);
	});

	it("does not alias the loop context to the agent's internal state array", async () => {
		spyOnAutoCompaction(async () => {
			session.agent.state.messages = [
				{ role: "user", content: [{ type: "text", text: "summary" }], timestamp: Date.now() },
			];
			return true;
		});
		const snapshot = await prepare(turn(true));
		const loopMessages = snapshot?.context?.messages;
		expect(loopMessages).toEqual(session.agent.state.messages);
		// A shared array would double-append every subsequent message: the loop
		// pushes streamed partials into its context while message_end pushes into
		// agent state.
		loopMessages?.push({ role: "user", content: [{ type: "text", text: "loop-only" }], timestamp: Date.now() });
		expect(session.agent.state.messages).toHaveLength(1);
	});

	it('compacts "stop" turns that carry tool calls (gateway behavior)', async () => {
		const spy = spyOnAutoCompaction();
		await prepare(turn(true, { stopReason: "stop" }));
		expect(spy).toHaveBeenCalledWith("threshold", false);
	});

	it('compacts "length" turns that carry tool calls (loop continues with failed calls)', async () => {
		const spy = spyOnAutoCompaction();
		await prepare(turn(true, { stopReason: "length" }));
		expect(spy).toHaveBeenCalledWith("threshold", false);
	});

	it("counts trailing tool results the last usage cannot include yet", async () => {
		const spy = spyOnAutoCompaction();
		const model = session.model!;
		const settings = settingsManager.getCompactionSettings();
		const threshold = (model.contextWindow ?? 200_000) - settings.reserveTokens;
		// Usage alone is safely under the threshold...
		const message = turn(false, { tokens: Math.max(1, threshold - 10_000) });
		// ...but the turn's tool results add far more than the remaining headroom.
		const bigToolResult: AgentMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "test",
			content: [{ type: "text", text: "x".repeat(80_000) }],
			isError: false,
			timestamp: Date.now(),
		};
		await prepare(message, [bigToolResult]);
		expect(spy).toHaveBeenCalledWith("threshold", false);
	});

	it("does not compact below threshold", async () => {
		const spy = spyOnAutoCompaction();
		await prepare(turn(false));
		expect(spy).not.toHaveBeenCalled();
	});

	it("does not compact a final turn without tool calls", async () => {
		const spy = spyOnAutoCompaction();
		await prepare(turn(true, { withToolCall: false, stopReason: "stop" }));
		expect(spy).not.toHaveBeenCalled();
	});

	it("does not compact when disabled", async () => {
		settingsManager.applyOverrides({ compaction: { enabled: false } });
		const spy = spyOnAutoCompaction();
		await prepare(turn(true));
		expect(spy).not.toHaveBeenCalled();
	});

	it("does not compact without grounding usage data", async () => {
		const spy = spyOnAutoCompaction();
		await prepare(turn(true, { tokens: 0 }));
		expect(spy).not.toHaveBeenCalled();
	});
});
