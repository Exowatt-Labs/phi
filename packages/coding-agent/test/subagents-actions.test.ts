import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import type { SubagentRunSnapshot } from "../src/extensions/subagents/types.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

const fake = vi.hoisted(() => ({
	commands: [] as unknown[],
	finish: undefined as (() => void) | undefined,
	finishers: [] as Array<() => void>,
	run: undefined as SubagentRunSnapshot | undefined,
	launches: [] as Array<{ name: string; fast: boolean | undefined; modelArg: string | undefined }>,
	sent: [] as Array<{ name: string; command: unknown }>,
}));

vi.mock("../src/extensions/subagents/runner.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/extensions/subagents/runner.ts")>();
	return {
		...actual,
		async executeRun(options: Parameters<typeof actual.executeRun>[0]) {
			fake.run = options.run;
			fake.launches.push({ name: options.run.name, fast: options.fast, modelArg: options.modelArg });
			options.run.status = "running";
			options.run.turnState = "mid-turn";
			options.onControlReady?.({
				send(command) {
					fake.commands.push(command);
					fake.sent.push({ name: options.run.name, command });
					return true;
				},
			});
			options.onChange();
			await new Promise<void>((resolve) => {
				fake.finish = resolve;
				fake.finishers.push(resolve);
			});
			options.run.status = "done";
			options.run.turnState = "idle-awaiting-close";
			options.onChange();
		},
	};
});

import subagentsExtension from "../src/extensions/subagents/index.ts";

const FAST_MODELS = [
	{
		provider: "anthropic",
		id: "claude-opus-5-5",
		api: "anthropic-messages",
		contextWindow: 1_000_000,
		reasoning: true,
	},
	{
		provider: "anthropic",
		id: "claude-sonnet-5-5",
		api: "anthropic-messages",
		contextWindow: 1_000_000,
		reasoning: true,
	},
	{
		provider: "openai-codex",
		id: "gpt-6.3-astra",
		api: "openai-codex-responses",
		baseUrl: "https://chatgpt.com/backend-api",
		contextWindow: 400_000,
		reasoning: true,
	},
];

function setup(models: unknown[] = []) {
	vi.stubEnv("PI_SUBAGENT_ID", "");
	initTheme("dark");
	let tool:
		| {
				execute(
					id: string,
					params: Record<string, unknown>,
					signal: undefined,
					onUpdate: undefined,
					ctx: unknown,
				): Promise<{ content: { text: string }[] }>;
		  }
		| undefined;
	const listeners = new Map<string, (_event: unknown, ctx?: unknown) => void>();
	const ui = {
		theme,
		onTerminalInput: () => () => {},
		getEditorText: () => "",
		setWidget() {},
		setStatus() {},
	};
	const ctx = {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		ui,
		model: undefined,
		thinkingLevel: undefined,
		modelRegistry: { getAvailable: () => models },
		sessionManager: { getSessionId: () => "parent", getBranch: () => [] },
	};
	const pi = {
		registerTool: (definition: typeof tool) => {
			tool = definition;
		},
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		registerCommand() {},
		on: (event: string, callback: (_event: unknown, ctx?: unknown) => void) => {
			listeners.set(event, callback);
		},
		emitSubagentSpawn: async () => ({}),
		sendMessage() {},
	} as unknown as ExtensionAPI;
	subagentsExtension(pi);
	if (!tool) throw new Error("subagent tool did not register");
	return { tool, ctx, shutdown: () => listeners.get("session_shutdown")?.({}) };
}

describe("subagent action:message", () => {
	afterEach(() => {
		for (const finish of fake.finishers) finish();
		fake.finishers.length = 0;
		fake.finish = undefined;
		fake.run = undefined;
		fake.commands.length = 0;
		fake.launches.length = 0;
		fake.sent.length = 0;
		vi.unstubAllEnvs();
	});

	it("delivers a steer, answers a pending question, and rejects a finished run", async () => {
		const { tool, ctx, shutdown } = setup();
		const execute = (params: Record<string, unknown>) => tool.execute("group-1", params, undefined, undefined, ctx);
		try {
			const launch = await execute({ task: "work", name: "worker", background: true });
			expect(launch.content[0].text).toContain("Launched 1 subagent");
			const delivered = await execute({ action: "message", target: "worker", message: "Focus on tests" });
			expect(delivered.content[0].text).toBe("delivered to worker (lands after its current tool call)");
			// An agent-channel message in the child, not a user message (phi agent channel, 2026-12-19).
			expect(fake.commands[0]).toEqual({
				type: "agent_message",
				message: "[message from your parent agent] Focus on tests",
				deliverAs: "steer",
			});

			if (!fake.run) throw new Error("mock run missing");
			fake.run.pendingQuestion = {
				kind: "blocker",
				toolCallId: "ask-1",
				message: "Which branch?",
				timeoutSeconds: 600,
				at: Date.now(),
			};
			const answered = await execute({ action: "message", target: fake.run.handle, message: "main" });
			expect(answered.content[0].text).toBe("answered worker's question");
			expect(fake.commands[1]).toEqual({
				type: "reply",
				toolCallId: "ask-1",
				text: "[message from your parent agent] main",
			});

			fake.finish?.();
			await vi.waitFor(async () => {
				const status = await execute({ action: "status" });
				expect(status.content[0].text).toContain("worker [done]");
			});
			const finished = await execute({ action: "message", target: "worker", message: "late" });
			expect(finished.content[0].text).toContain("is not running. Live runs: none. Launch a new run");
		} finally {
			shutdown();
		}
	});

	it("starts a new turn when idle and respects follow_up mode", async () => {
		const { tool, ctx, shutdown } = setup();
		const execute = (params: Record<string, unknown>) => tool.execute("group-2", params, undefined, undefined, ctx);
		try {
			await execute({ task: "work", name: "worker", background: true });
			if (!fake.run) throw new Error("mock run missing");
			fake.run.turnState = "idle-awaiting-close";
			const delivered = await execute({ action: "message", target: "worker", message: "Extra", mode: "follow_up" });
			expect(delivered.content[0].text).toBe("delivered to worker (starts a new turn — it was idle)");
			expect(fake.commands[0]).toEqual({
				type: "agent_message",
				message: "[message from your parent agent] Extra",
				deliverAs: "followUp",
			});
		} finally {
			shutdown();
		}
	});
});

describe("subagent fast mode", () => {
	afterEach(() => {
		for (const finish of fake.finishers) finish();
		fake.finishers.length = 0;
		fake.finish = undefined;
		fake.run = undefined;
		fake.commands.length = 0;
		fake.launches.length = 0;
		fake.sent.length = 0;
		vi.unstubAllEnvs();
	});

	it("starts only the tasks that ask for it in fast mode; a top-level fast is the default", async () => {
		const { tool, ctx, shutdown } = setup(FAST_MODELS);
		let call = 0;
		const execute = (params: Record<string, unknown>) =>
			tool.execute(`fast-1-${++call}`, params, undefined, undefined, ctx);
		try {
			const single = await execute({
				task: "work",
				name: "solo",
				model: "openai-codex/gpt-6.3-astra",
				fast: true,
				background: true,
			});
			expect(single.content[0].text).toContain("Launched 1 subagent");
			await execute({
				background: true,
				fast: true,
				tasks: [
					{ task: "a", name: "a", model: "anthropic/claude-opus-5-5:high" },
					{ task: "b", name: "b", model: "anthropic/claude-opus-5-5:high", fast: false },
				],
			});
			await execute({ task: "plain", name: "plain", model: "anthropic/claude-opus-5-5", background: true });
			await vi.waitFor(() => expect(fake.launches).toHaveLength(4));
			const byName = Object.fromEntries(fake.launches.map((launch) => [launch.name, launch.fast]));
			expect(byName).toEqual({ solo: true, a: true, b: false, plain: false });
			const status = await execute({ action: "status" });
			expect(status.content[0].text).toMatch(/solo \[running\] · gpt-6\.3-astra · ↯ fast/);
			expect(status.content[0].text).not.toMatch(/plain \[running\][^\n]*fast/);
		} finally {
			shutdown();
		}
	});

	it("refuses fast for a model without a fast tier before anything spawns", async () => {
		const { tool, ctx, shutdown } = setup(FAST_MODELS);
		try {
			const result = await tool.execute(
				"fast-2",
				{ task: "work", model: "anthropic/claude-sonnet-5-5", fast: true, background: true },
				undefined,
				undefined,
				ctx,
			);
			expect(result.content[0].text).toContain("anthropic/claude-sonnet-5-5 has no fast mode");
			expect(fake.launches).toHaveLength(0);
		} finally {
			shutdown();
		}
	});

	it('action:"fast" sends set_fast_mode to one run or to all, and validates its arguments', async () => {
		const { tool, ctx, shutdown } = setup(FAST_MODELS);
		const execute = (params: Record<string, unknown>) => tool.execute("fast-3", params, undefined, undefined, ctx);
		try {
			await execute({
				background: true,
				tasks: [
					{ task: "a", name: "codex", model: "openai-codex/gpt-6.3-astra" },
					{ task: "b", name: "sonnet", model: "anthropic/claude-sonnet-5-5" },
				],
			});
			await vi.waitFor(() => expect(fake.launches).toHaveLength(2));

			const missingValue = await execute({ action: "fast", target: "codex" });
			expect(missingValue.content[0].text).toBe(
				'action:"fast" requires "fast": true (fast mode on) or false (off).',
			);
			const missingTarget = await execute({ action: "fast", fast: true });
			expect(missingTarget.content[0].text).toContain('or "all"');
			expect(fake.sent).toHaveLength(0);

			const on = await execute({ action: "fast", target: "codex", fast: true });
			expect(on.content[0].text).toContain("Fast mode on for codex: applies from its next model request");
			expect(fake.sent).toEqual([{ name: "codex", command: { type: "set_fast_mode", enabled: true } }]);

			const refused = await execute({ action: "fast", target: "sonnet", fast: true });
			expect(refused.content[0].text).toContain("Skipped: sonnet (anthropic/claude-sonnet-5-5 has no fast mode)");
			expect(fake.sent).toHaveLength(1);

			const allOff = await execute({ action: "fast", target: "all", fast: false });
			expect(allOff.content[0].text).toContain("Fast mode off for codex, sonnet");
			expect(fake.sent.slice(1)).toEqual([
				{ name: "codex", command: { type: "set_fast_mode", enabled: false } },
				{ name: "sonnet", command: { type: "set_fast_mode", enabled: false } },
			]);

			const allOn = await execute({ action: "fast", target: "ALL", fast: true });
			expect(allOn.content[0].text).toContain("Fast mode on for codex:");
			expect(allOn.content[0].text).toContain("Skipped: sonnet");
			expect(fake.sent.at(-1)).toEqual({ name: "codex", command: { type: "set_fast_mode", enabled: true } });
		} finally {
			shutdown();
		}
	});

	it('action:"fast" with target "all" and nothing running says so', async () => {
		const { tool, ctx, shutdown } = setup(FAST_MODELS);
		try {
			const result = await tool.execute(
				"fast-4",
				{ action: "fast", target: "all", fast: true },
				undefined,
				undefined,
				ctx,
			);
			expect(result.content[0].text).toContain("No subagents are running");
		} finally {
			shutdown();
		}
	});
});
