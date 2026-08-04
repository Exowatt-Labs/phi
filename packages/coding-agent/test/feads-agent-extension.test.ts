import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import feadsAgentExtension from "../src/extensions/feads-agent/index.ts";

const context = { cwd: "/tmp", sessionManager: { getSessionId: () => "s" } } as never;
const invokeHandlers = (
	extension: Awaited<ReturnType<typeof loadExtensionFromFactory>>,
	name: string,
	event: unknown,
) => {
	for (const handler of (extension.handlers as Map<string, Array<(event: unknown, ctx: unknown) => unknown>>).get(
		name,
	) ?? []) {
		void handler(event, context);
	}
};

const load = async () =>
	loadExtensionFromFactory(
		feadsAgentExtension,
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
		"<inline:feads-agent>",
	);

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	delete process.env.FEADS_AGENT_TOKEN;
	delete process.env.PI_SUBAGENT_ID;
});

describe("feads-agent extension", () => {
	it("delegates on spawn and injects the child lease", async () => {
		process.env.FEADS_AGENT_TOKEN = "parent";
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ token: "child", identity: { actor: "parent-ws-a" } }), { status: 200 }),
			);
		const extension = await load();
		const shared = createExtensionRuntime();
		await loadExtensionFromFactory(feadsAgentExtension, process.cwd(), createEventBus(), shared, "<inline>");
		const env = await shared.subagentSpawnHooks[0](
			{ type: "subagent_spawn", runId: "run-1", handle: "ws-a-x7k2", name: "ws-a", toolCallId: "t", env: {} },
			context,
		);
		expect(env).toEqual({ FEADS_AGENT_TOKEN: "child", BEADS_ACTOR: "parent-ws-a" });
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining("/api/agent/delegate"),
			expect.objectContaining({ method: "POST" }),
		);
		expect(extension).toBeDefined();
	});

	it("is inert without a token", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch");
		const shared = createExtensionRuntime();
		await loadExtensionFromFactory(feadsAgentExtension, process.cwd(), createEventBus(), shared, "<inline>");
		expect(shared.subagentSpawnHooks).toHaveLength(0);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("degrades to inherited identity when delegation fails", async () => {
		process.env.FEADS_AGENT_TOKEN = "parent";
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const shared = createExtensionRuntime();
		await loadExtensionFromFactory(feadsAgentExtension, process.cwd(), createEventBus(), shared, "<inline>");
		expect(
			await shared.subagentSpawnHooks[0](
				{ type: "subagent_spawn", runId: "r", handle: "h", name: "n", toolCallId: "t", env: {} },
				context,
			),
		).toEqual({});
		expect(warn).toHaveBeenCalledOnce();
	});

	it("raises, heartbeats, and drops child flares", async () => {
		process.env.FEADS_AGENT_TOKEN = "child";
		process.env.PI_SUBAGENT_ID = "run";
		vi.useFakeTimers();
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
		const extension = await load();
		invokeHandlers(extension, "session_start", {});
		invokeHandlers(extension, "tool_execution_start", {
			toolName: "mcp_feads_artifact_add",
			args: { issue_id: "forca-4qs" },
		});
		await vi.waitFor(() =>
			expect(fetchMock).toHaveBeenCalledWith(
				expect.stringContaining("/api/flares"),
				expect.objectContaining({ method: "PUT" }),
			),
		);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		invokeHandlers(extension, "session_shutdown", {});
		expect(fetchMock).toHaveBeenLastCalledWith(
			expect.stringContaining("/api/flares"),
			expect.objectContaining({ method: "DELETE" }),
		);
	});
});
