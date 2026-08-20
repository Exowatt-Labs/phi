import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentStatusPublisher } from "../src/extensions/subagents/publisher.ts";
import type { SubagentRunSnapshot } from "../src/extensions/subagents/types.ts";
import { newUsageTotals } from "../src/extensions/subagents/types.ts";

describe("SubagentStatusPublisher", () => {
	const publishers: SubagentStatusPublisher[] = [];
	afterEach(() => {
		for (const publisher of publishers.splice(0)) publisher.dispose();
	});

	it("publishes the v1 subagent shape and heartbeat keys", () => {
		const events: unknown[] = [];
		const transport = { publish: (event: unknown) => events.push(event), dispose: () => {} };
		const publisher = new SubagentStatusPublisher(
			{ cwd: "/tmp", parentSessionId: "parent", model: "m" },
			transport as never,
		);
		publishers.push(publisher);
		const run: SubagentRunSnapshot = {
			id: "legacy",
			runId: "run-1",
			handle: "worker-a",
			pid: 42,
			name: "Worker A",
			agentSource: "none",
			task: "x",
			status: "running",
			activity: "bash",
			model: "child-model",
			cwd: "/work",
			startedAt: 100,
			usage: { ...newUsageTotals(), input: 10, output: 20, contextTokens: 50, turns: 2, cost: 0.3 },
			timeline: [{ kind: "tool", name: "bash", detail: "bash" }],
			timelineDropped: 0,
			finalText: "",
			contextWindow: 200,
		};
		publisher.update([run]);
		const update = events[0] as { v: number; event: string; agent: Record<string, unknown> };
		expect(update.v).toBe(1);
		expect(update.event).toBe("subagent_update");
		expect(update.agent).toMatchObject({
			agentKey: "worker-a",
			runId: "run-1",
			handle: "worker-a",
			pid: 42,
			kind: "subagent",
			status: "working",
			parentSessionId: "parent",
			startedAt: 100,
			tokens: { input: 10, output: 20 },
			costUsd: 0.3,
			ctxPct: 25,
			safeActivity: { kind: "tool", name: "bash" },
		});
		expect(update.agent.activity).toEqual({ tool: "bash" });
		expect(events[1] as { event: string; agents: string[] }).toEqual(
			expect.objectContaining({ event: "heartbeat", agents: ["run-1"] }),
		);
		run.status = "done";
		run.endedAt = 200;
		publisher.update([run]);
		expect((events[2] as { event: string }).event).toBe("subagent_end");
		expect((events[2] as { agent: Record<string, unknown> }).agent).toMatchObject({
			endedAt: 200,
			status: "done",
			lastSeenAt: expect.any(Number),
		});
	});

	it("emits periodic heartbeats using the latest keys", () => {
		vi.useFakeTimers();
		const events: unknown[] = [];
		const publisher = new SubagentStatusPublisher({ cwd: "/tmp" }, {
			publish: (e: unknown) => events.push(e),
			dispose: () => {},
		} as never);
		publishers.push(publisher);
		publisher.update([]);
		vi.advanceTimersByTime(30_000);
		expect(events).toEqual([expect.objectContaining({ event: "heartbeat", agents: [] })]);
		vi.useRealTimers();
	});
});
