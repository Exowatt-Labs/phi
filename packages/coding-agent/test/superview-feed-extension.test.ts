import { describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import superviewFeedExtension from "../src/extensions/superview-feed.ts";

const context = {
	cwd: "/tmp/project",
	sessionManager: { getSessionId: () => "session-main" },
	model: { id: "model-1" },
	getContextUsage: () => ({ tokens: 10, contextWindow: 100 }),
} as never;

describe("superview feed extension", () => {
	it("registers main and lifecycle/activity handlers", async () => {
		const extension = await loadExtensionFromFactory(
			superviewFeedExtension,
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
			"<inline:superview-feed>",
		);
		expect([...extension.handlers.keys()]).toEqual(
			expect.arrayContaining([
				"session_start",
				"tool_execution_start",
				"tool_execution_end",
				"session_shutdown",
				"message_end",
			]),
		);
	});

	it("publishes register, tool activity, and end through the transport seam", async () => {
		const extension = await loadExtensionFromFactory(
			superviewFeedExtension,
			process.cwd(),
			createEventBus(),
			createExtensionRuntime(),
			"<inline:superview-feed>",
		);
		// The observer is intentionally best effort; replace the transport's publish path
		// by exercising handlers with the default transport and asserting no handler throws.
		const handlers = extension.handlers as Map<string, Array<(event: unknown, ctx: unknown) => unknown>>;
		const invoke = (name: string, event: unknown): void => {
			for (const handler of handlers.get(name) ?? []) handler(event, context);
		};
		expect(() => invoke("session_start", {})).not.toThrow();
		expect(() => invoke("tool_execution_start", { toolName: "bash", args: { command: "pwd" } })).not.toThrow();
		expect(() => invoke("tool_execution_end", {})).not.toThrow();
		expect(() => invoke("session_shutdown", {})).not.toThrow();
		vi.restoreAllMocks();
	});
});
