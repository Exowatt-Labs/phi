import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_CHANNEL_MESSAGE_TYPE } from "../src/core/agent-channel.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

// phi agent channel (2026-12-19): RPC `agent_message` delivers another agent's message hidden from the user.

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

vi.mock("../src/modes/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

type Line = Record<string, unknown>;

function lines(): Line[] {
	return rpcIo.outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Line);
}

function response(id: string): Line | undefined {
	return lines().find((line) => line.type === "response" && line.id === id);
}

function customStarts(): Array<Record<string, unknown>> {
	return lines().flatMap((line) => {
		const message = line.message as Record<string, unknown> | undefined;
		return line.type === "message_start" && message?.role === "custom" ? [message] : [];
	});
}

async function startRpc(options: { holdFirstReply?: Promise<void> } = {}) {
	rpcIo.outputLines = [];
	rpcIo.lineHandler = undefined;
	const tempDir = join(tmpdir(), `pi-rpc-agent-message-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });
	const model = getModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Test model not found");
	const requests: string[][] = [];
	let calls = 0;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: "Test", tools: [] },
		convertToLlm,
		streamFn: (_model, context) => {
			requests.push(
				context.messages
					.filter((m) => m.role === "user")
					.map((m) =>
						typeof m.content === "string"
							? m.content
							: m.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					),
			);
			const hold = calls++ === 0 ? options.holdFirstReply : undefined;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(async () => {
				stream.push({ type: "start", partial: assistantMessage("") });
				await hold;
				stream.push({ type: "done", reason: "stop", message: assistantMessage("done") });
			});
			return stream;
		},
	});
	const sessionManager = SessionManager.inMemory();
	const settingsManager = SettingsManager.create(tempDir, tempDir);
	const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: tempDir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader: createTestResourceLoader(),
	});
	const runtimeHost = {
		session,
		newSession: vi.fn(async () => ({ cancelled: true })),
		switchSession: vi.fn(async () => ({ cancelled: true })),
		fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
		dispose: vi.fn(async () => {}),
		setRebindSession: vi.fn(),
	} as unknown as AgentSessionRuntime;
	void runRpcMode(runtimeHost);
	await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
	return {
		session,
		sessionManager,
		requests,
		send: (command: Record<string, unknown>) => rpcIo.lineHandler?.(JSON.stringify(command)),
		cleanup: async () => {
			try {
				await session.abort();
			} catch {
				// ignore test cleanup failures
			}
			session.dispose();
			if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
		},
	};
}

describe("RPC agent_message", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
	});

	it("starts a turn when idle with a hidden agent-channel message", async () => {
		const rpc = await startRpc();
		try {
			rpc.send({ id: "a1", type: "agent_message", message: "thread t1 finished", from: "overseer" });
			await vi.waitFor(() =>
				expect(response("a1")).toEqual({ id: "a1", type: "response", command: "agent_message", success: true }),
			);
			await vi.waitFor(() => expect(lines().some((line) => line.type === "agent_settled")).toBe(true));

			expect(customStarts()).toEqual([
				expect.objectContaining({
					customType: AGENT_CHANNEL_MESSAGE_TYPE,
					content: "thread t1 finished",
					display: false,
					details: { from: "overseer" },
				}),
			]);
			expect(rpc.requests).toEqual([["thread t1 finished"]]);
			const entries = rpc.sessionManager.getBranch().filter((entry) => entry.type === "custom_message");
			expect(entries).toEqual([
				expect.objectContaining({
					customType: AGENT_CHANNEL_MESSAGE_TYPE,
					display: false,
					details: { from: "overseer" },
				}),
			]);
			// No user message and nothing in the user's queue.
			expect(lines().some((line) => line.type === "queue_update")).toBe(false);
			expect(rpc.session.messages.some((m) => m.role === "user")).toBe(false);
		} finally {
			await rpc.cleanup();
		}
	});

	it("queues behind the user's steer while a run is streaming, and answers at once", async () => {
		let releaseFirst = () => {};
		const holdFirstReply = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const rpc = await startRpc({ holdFirstReply });
		try {
			rpc.send({ id: "p1", type: "prompt", message: "user task" });
			await vi.waitFor(() => expect(rpc.session.isStreaming).toBe(true));
			rpc.send({ id: "a1", type: "agent_message", message: "agent update", deliverAs: "steer" });
			rpc.send({ id: "a2", type: "agent_message", message: "agent later", deliverAs: "followUp" });
			await vi.waitFor(() => expect(response("a2")).toMatchObject({ success: true }));
			expect(response("a1")).toMatchObject({ success: true });
			rpc.send({ id: "s1", type: "steer", message: "user steer" });
			await vi.waitFor(() => expect(response("s1")).toMatchObject({ success: true }));
			expect(rpc.session.getSteeringMessages()).toEqual(["user steer"]);
			releaseFirst();
			await vi.waitFor(() => expect(lines().some((line) => line.type === "agent_settled")).toBe(true));

			expect(rpc.requests.map((request) => request.at(-1))).toEqual([
				"user task",
				"user steer",
				"agent update",
				"agent later",
			]);
			expect(customStarts().every((message) => message.display === false)).toBe(true);
			expect(customStarts().map((message) => message.details)).toEqual([{}, {}]);
		} finally {
			await rpc.cleanup();
		}
	});

	it("rejects an empty message and an unknown deliverAs", async () => {
		const rpc = await startRpc();
		try {
			rpc.send({ id: "e1", type: "agent_message", message: "  " });
			rpc.send({ id: "e2", type: "agent_message", message: "hi", deliverAs: "nextTurn" });
			await vi.waitFor(() => expect(response("e2")).toBeDefined());
			expect(response("e1")).toMatchObject({ command: "agent_message", success: false });
			expect(response("e2")).toMatchObject({ command: "agent_message", success: false });
			expect(rpc.requests).toEqual([]);
		} finally {
			await rpc.cleanup();
		}
	});
});

describe("RpcClient.agentMessage", () => {
	type RpcClientPrivate = { send: (command: Record<string, unknown>) => Promise<unknown> };

	it("sends the agent_message command and throws on an error response", async () => {
		const client = new RpcClient();
		const privateClient = client as unknown as RpcClientPrivate;
		const send = vi.fn(async () => ({ type: "response", command: "agent_message", success: true }));
		privateClient.send = send;
		await client.agentMessage("hello", { deliverAs: "followUp", from: "parent" });
		expect(send).toHaveBeenCalledWith({
			type: "agent_message",
			message: "hello",
			deliverAs: "followUp",
			from: "parent",
		});

		privateClient.send = vi.fn(async () => ({
			type: "response",
			command: "agent_message",
			success: false,
			error: "Unknown command: agent_message",
		}));
		await expect(client.agentMessage("hello")).rejects.toThrow("Unknown command: agent_message");
	});
});
