import { describe, expect, it } from "vitest";
import {
	aggregateUsage,
	contextPercent,
	describeToolCall,
	formatCost,
	formatDuration,
	formatTokens,
	formatUsageSummary,
	shortModelLabel,
	statusGlyph,
	truncateText,
} from "../src/extensions/subagents/format.ts";
import {
	accumulateUsage,
	mapWithConcurrencyLimit,
	newUsage,
	runOutputForModel,
} from "../src/extensions/subagents/runner.ts";
import {
	isRunActive,
	isRunFailed,
	newUsageTotals,
	type SubagentRunSnapshot,
} from "../src/extensions/subagents/types.ts";

function makeRun(overrides: Partial<SubagentRunSnapshot> = {}): SubagentRunSnapshot {
	return {
		id: "task-1",
		name: "task-1",
		agentSource: "none",
		task: "do the thing",
		status: "pending",
		usage: newUsageTotals(),
		timeline: [],
		timelineDropped: 0,
		finalText: "",
		...overrides,
	};
}

describe("subagents format helpers", () => {
	it("formats token counts", () => {
		expect(formatTokens(0)).toBe("0");
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(1500)).toBe("1.5k");
		expect(formatTokens(25_000)).toBe("25k");
		expect(formatTokens(1_500_000)).toBe("1.5M");
	});

	it("formats costs by magnitude", () => {
		expect(formatCost(0)).toBe("$0");
		expect(formatCost(0.0042)).toBe("$0.0042");
		expect(formatCost(0.42)).toBe("$0.420");
		expect(formatCost(4.2)).toBe("$4.20");
	});

	it("formats durations", () => {
		expect(formatDuration(5_000)).toBe("5s");
		expect(formatDuration(102_000)).toBe("1m42s");
		expect(formatDuration(3_780_000)).toBe("1h03m");
	});

	it("computes context percentage only when both sides are known", () => {
		const run = makeRun();
		expect(contextPercent(run)).toBeUndefined();
		run.contextWindow = 200_000;
		expect(contextPercent(run)).toBeUndefined();
		run.usage.contextTokens = 50_000;
		expect(contextPercent(run)).toBe(25);
	});

	it("labels models without provider and with thinking level", () => {
		expect(shortModelLabel(undefined)).toBeUndefined();
		expect(shortModelLabel("exowatt/luna")).toBe("luna");
		expect(shortModelLabel("exowatt/luna", "max")).toBe("luna:max");
		expect(shortModelLabel("exowatt/luna", "off")).toBe("luna");
	});

	it("describes tool calls as one-liners", () => {
		expect(describeToolCall("bash", { command: "npm  test" })).toBe("$ npm test");
		expect(describeToolCall("edit", { path: "/tmp/foo.ts" })).toBe("edit /tmp/foo.ts");
		expect(describeToolCall("grep", { pattern: "TODO" })).toBe("grep /TODO/");
		expect(describeToolCall("custom_tool", { a: 1 })).toBe('custom_tool {"a":1}');
	});

	it("truncates with a single-character ellipsis", () => {
		expect(truncateText("hello", 10)).toBe("hello");
		expect(truncateText("hello world", 8)).toBe("hello w…");
		expect(truncateText("hello world", 8).length).toBe(8);
	});

	it("aggregates usage across runs and summarizes it", () => {
		const a = makeRun();
		a.usage = {
			input: 100,
			output: 50,
			cacheRead: 10,
			cacheWrite: 5,
			cost: 0.1,
			contextTokens: 1000,
			turns: 2,
			toolCalls: 3,
		};
		const b = makeRun({ id: "task-2", name: "task-2" });
		b.usage = {
			input: 200,
			output: 150,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0.2,
			contextTokens: 2000,
			turns: 1,
			toolCalls: 1,
		};
		const total = aggregateUsage([a, b]);
		expect(total.input).toBe(300);
		expect(total.output).toBe(200);
		expect(total.cost).toBeCloseTo(0.3);
		expect(total.turns).toBe(3);
		expect(total.toolCalls).toBe(4);
		const summary = formatUsageSummary(total);
		expect(summary).toContain("3 turns");
		expect(summary).toContain("↑300");
		expect(summary).toContain("↓200");
	});

	it("renders status glyphs", () => {
		expect(statusGlyph("done", 0)).toBe("✓");
		expect(statusGlyph("failed", 0)).toBe("✗");
		expect(statusGlyph("aborted", 0)).toBe("⊘");
		expect(statusGlyph("pending", 0)).toBe("◌");
		expect(statusGlyph("running", 0).length).toBe(1);
	});
});

describe("subagents run state", () => {
	it("classifies run status", () => {
		expect(isRunActive(makeRun({ status: "pending" }))).toBe(true);
		expect(isRunActive(makeRun({ status: "running" }))).toBe(true);
		expect(isRunActive(makeRun({ status: "done" }))).toBe(false);
		expect(isRunFailed(makeRun({ status: "failed" }))).toBe(true);
		expect(isRunFailed(makeRun({ status: "aborted" }))).toBe(true);
		expect(isRunFailed(makeRun({ status: "done" }))).toBe(false);
	});

	it("prefers error details for failed run output", () => {
		const ok = makeRun({ status: "done", finalText: "all good" });
		expect(runOutputForModel(ok)).toBe("all good");
		const failed = makeRun({ status: "failed", errorMessage: "boom", finalText: "partial" });
		expect(runOutputForModel(failed)).toBe("boom");
		const failedNoError = makeRun({ status: "failed", stderrTail: "stderr says no" });
		expect(runOutputForModel(failedNoError)).toBe("stderr says no");
		const silent = makeRun({ status: "done" });
		expect(runOutputForModel(silent)).toBe("(no output)");
	});
});

describe("subagents usage accumulation", () => {
	it("accumulates raw provider usage including cost breakdown", () => {
		const target = newUsage();
		accumulateUsage(target, {
			input: 10,
			output: 20,
			cacheRead: 5,
			cacheWrite: 2,
			totalTokens: 37,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.002, total: 0.033 },
		});
		accumulateUsage(target, {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		});
		expect(target.input).toBe(11);
		expect(target.output).toBe(22);
		expect(target.totalTokens).toBe(40);
		expect(target.cost.total).toBeCloseTo(0.036);
	});
});

describe("subagents concurrency limiter", () => {
	it("respects the concurrency cap and preserves order", async () => {
		let active = 0;
		let maxActive = 0;
		const items = [1, 2, 3, 4, 5, 6, 7, 8];
		const results = await mapWithConcurrencyLimit(items, 3, async (item) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((resolve) => setTimeout(resolve, 5));
			active--;
			return item * 2;
		});
		expect(results).toEqual([2, 4, 6, 8, 10, 12, 14, 16]);
		expect(maxActive).toBeLessThanOrEqual(3);
	});

	it("handles empty input", async () => {
		expect(await mapWithConcurrencyLimit([], 4, async () => 1)).toEqual([]);
	});
});
