import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, getModel, streamSimple } from "@earendil-works/pi-ai/compat";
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

	function turn(overThreshold: boolean, withToolCall = true): AssistantMessage {
		const model = session.model!;
		const tokens = overThreshold ? (model.contextWindow ?? 200_000) : 1;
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
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}

	async function prepare(message: AssistantMessage) {
		const hook = session.agent.prepareNextTurnWithContext!;
		return hook({ message, toolResults: [], context: session.agent.state, newMessages: [] });
	}

	it("compacts at a tool-calling turn boundary and replaces messages", async () => {
		const compactedMessages = [
			{ role: "user", content: [{ type: "text", text: "summary" }], timestamp: Date.now() },
		] as typeof session.agent.state.messages;
		session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "long" }], timestamp: Date.now() },
		];
		const spy = vi
			.spyOn(
				session as unknown as { _runAutoCompaction: (reason: "threshold", willRetry: boolean) => Promise<boolean> },
				"_runAutoCompaction",
			)
			.mockImplementation(async () => {
				session.agent.state.messages = compactedMessages;
				return false;
			});
		const snapshot = await prepare(turn(true));
		expect(spy).toHaveBeenCalledWith("threshold", false);
		expect(snapshot?.context?.messages).toEqual(compactedMessages);
	});

	it("does not compact below threshold", async () => {
		const spy = vi.spyOn(
			session as unknown as { _runAutoCompaction: (reason: "threshold", willRetry: boolean) => Promise<boolean> },
			"_runAutoCompaction",
		);
		await prepare(turn(false));
		expect(spy).not.toHaveBeenCalled();
	});

	it("does not compact a final turn without tool calls", async () => {
		const spy = vi.spyOn(
			session as unknown as { _runAutoCompaction: (reason: "threshold", willRetry: boolean) => Promise<boolean> },
			"_runAutoCompaction",
		);
		await prepare(turn(true, false));
		expect(spy).not.toHaveBeenCalled();
	});

	it("does not compact when disabled", async () => {
		settingsManager.applyOverrides({ compaction: { enabled: false } });
		const spy = vi.spyOn(
			session as unknown as { _runAutoCompaction: (reason: "threshold", willRetry: boolean) => Promise<boolean> },
			"_runAutoCompaction",
		);
		await prepare(turn(true));
		expect(spy).not.toHaveBeenCalled();
	});
});
