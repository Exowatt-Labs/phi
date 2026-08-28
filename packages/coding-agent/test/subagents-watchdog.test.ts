import { describe, expect, it } from "vitest";
import { buildStatusText, stallNoteText } from "../src/extensions/subagents/index.ts";
import { executeRun, newUsage, runOutputForModel } from "../src/extensions/subagents/runner.ts";
import { newUsageTotals, type SubagentRunSnapshot } from "../src/extensions/subagents/types.ts";
import {
	budgetKillMessage,
	DEFAULT_WATCHDOG_CONFIG,
	evaluateWatchdog,
	resolveWatchdogConfig,
	type SubagentWatchdogConfig,
	stallKillMessage,
} from "../src/extensions/subagents/watchdog.ts";

function makeRun(overrides: Partial<SubagentRunSnapshot> = {}): SubagentRunSnapshot {
	return {
		id: "run-1",
		name: "run-1",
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

describe("resolveWatchdogConfig", () => {
	it("returns defaults for empty settings", () => {
		expect(resolveWatchdogConfig(undefined)).toEqual(DEFAULT_WATCHDOG_CONFIG);
		expect(resolveWatchdogConfig({})).toEqual(DEFAULT_WATCHDOG_CONFIG);
	});

	it("converts minutes and keeps hard >= soft", () => {
		const config = resolveWatchdogConfig({
			stallSoftMinutes: 10,
			stallHardMinutes: 2, // below soft: clamped up to soft
			toolStallSoftMinutes: 30,
			toolStallHardMinutes: 90,
			maxRunMinutes: 45,
		});
		expect(config.streamSoftMs).toBe(10 * 60_000);
		expect(config.streamHardMs).toBe(10 * 60_000);
		expect(config.toolSoftMs).toBe(30 * 60_000);
		expect(config.toolHardMs).toBe(90 * 60_000);
		expect(config.maxRuntimeMs).toBe(45 * 60_000);
	});

	it("supports disabling the watchdog and the budget", () => {
		const config = resolveWatchdogConfig({ watchdogEnabled: false, maxRunMinutes: 0 });
		expect(config.enabled).toBe(false);
		expect(config.maxRuntimeMs).toBe(0);
	});

	it("ignores invalid minute values", () => {
		const config = resolveWatchdogConfig({ stallSoftMinutes: Number.NaN, maxRunMinutes: -3 });
		expect(config.streamSoftMs).toBe(DEFAULT_WATCHDOG_CONFIG.streamSoftMs);
		expect(config.maxRuntimeMs).toBe(DEFAULT_WATCHDOG_CONFIG.maxRuntimeMs);
	});
});

describe("evaluateWatchdog", () => {
	const config: SubagentWatchdogConfig = {
		enabled: true,
		streamSoftMs: 100,
		streamHardMs: 200,
		toolSoftMs: 400,
		toolHardMs: 800,
		maxRuntimeMs: 10_000,
		checkIntervalMs: 10,
	};
	const base = { startedAt: 0, inTool: false, alreadyStalled: false };

	it("is ok while events are fresh", () => {
		expect(evaluateWatchdog(config, { ...base, lastEventAt: 950 }, 1000)).toEqual({ kind: "ok" });
	});

	it("soft-stalls after the stream threshold, only once", () => {
		expect(evaluateWatchdog(config, { ...base, lastEventAt: 850 }, 1000)).toEqual({
			kind: "soft-stall",
			idleMs: 150, // 1000 - 850: past soft (100), below hard (200)
			inTool: false,
		});
		expect(evaluateWatchdog(config, { ...base, lastEventAt: 850, alreadyStalled: true }, 1000)).toEqual({
			kind: "ok",
		});
	});

	it("hard-kills after the stream hard threshold", () => {
		const verdict = evaluateWatchdog(config, { ...base, lastEventAt: 700 }, 1000);
		expect(verdict).toEqual({ kind: "stall-kill", idleMs: 300, inTool: false });
	});

	it("uses lenient thresholds while a tool execution is outstanding", () => {
		// 300ms idle: would hard-kill in stream-wait, but is fine inside a tool.
		expect(evaluateWatchdog(config, { ...base, inTool: true, lastEventAt: 700 }, 1000)).toEqual({ kind: "ok" });
		expect(evaluateWatchdog(config, { ...base, inTool: true, lastEventAt: 400 }, 1000)).toEqual({
			kind: "soft-stall",
			idleMs: 600,
			inTool: true,
		});
		expect(evaluateWatchdog(config, { ...base, inTool: true, lastEventAt: 100 }, 1000)).toEqual({
			kind: "stall-kill",
			idleMs: 900,
			inTool: true,
		});
	});

	it("measures idle from startedAt when no event ever arrived", () => {
		expect(evaluateWatchdog(config, { ...base }, 250)).toEqual({ kind: "stall-kill", idleMs: 250, inTool: false });
	});

	it("budget-kill wins over everything and applies even when disabled", () => {
		expect(evaluateWatchdog(config, { ...base, lastEventAt: 100 }, 10_001)).toEqual({
			kind: "budget-kill",
			elapsedMs: 10_001,
			budgetMs: 10_000,
		});
		const disabled = { ...config, enabled: false };
		expect(evaluateWatchdog(disabled, { ...base, lastEventAt: 0 }, 9000)).toEqual({ kind: "ok" });
		expect(evaluateWatchdog(disabled, { ...base }, 10_500)).toEqual({
			kind: "budget-kill",
			elapsedMs: 10_500,
			budgetMs: 10_000,
		});
	});

	it("honors a per-run budget override, including disable", () => {
		expect(evaluateWatchdog(config, { ...base, lastEventAt: 990, maxRuntimeMs: 500 }, 1000)).toEqual({
			kind: "budget-kill",
			elapsedMs: 1000,
			budgetMs: 500,
		});
		expect(evaluateWatchdog(config, { ...base, lastEventAt: 11_990, maxRuntimeMs: 0 }, 12_000)).toEqual({
			kind: "ok",
		});
	});
});

describe("watchdog messages", () => {
	it("stall-kill message names the wait state and promises safe relaunch", () => {
		expect(stallKillMessage(16 * 60_000, false, undefined)).toMatch(
			/no child events for 16m while awaiting model output/,
		);
		expect(stallKillMessage(61 * 60_000, true, "bash: npm test")).toMatch(
			/tool execution was outstanding.*bash: npm test/,
		);
		expect(stallKillMessage(60_000, false, undefined)).toMatch(/re-launching the same task fresh is safe/);
	});

	it("budget-kill message names the budget and the escape hatch", () => {
		const message = budgetKillMessage(125 * 60_000, 120 * 60_000);
		expect(message).toMatch(/120m wall-clock run budget/);
		expect(message).toMatch(/timeoutSeconds/);
	});

	it("stall notes cover every verdict", () => {
		expect(stallNoteText("t03-ci", { kind: "soft-stall", idleMs: 300_000, inTool: false })).toMatch(
			/"t03-ci" looks stalled: no child events for 5m/,
		);
		expect(stallNoteText("t03-ci", { kind: "recovered" })).toMatch(/resumed activity/);
		expect(stallNoteText("t03-ci", { kind: "stall-kill", idleMs: 900_000, inTool: false })).toMatch(
			/auto-killed after 15m/,
		);
		expect(stallNoteText("t03-ci", { kind: "budget-kill", elapsedMs: 1, budgetMs: 7_200_000 })).toMatch(
			/120m run budget/,
		);
		expect(stallNoteText("t03-ci", { kind: "ok" })).toBeUndefined();
	});
});

describe("buildStatusText", () => {
	it("reports an empty session", () => {
		expect(buildStatusText([])).toMatch(/No subagents/);
	});

	it("shows liveness, stall flags, and kill provenance", () => {
		const now = 1_000_000;
		const runs = [
			makeRun({
				name: "ws-a",
				status: "running",
				startedAt: now - 120_000,
				lastEventAt: now - 90_000,
				stalled: true,
				activity: "stalled — no events for 1.5m",
				model: "exowatt/luna",
				modelLabel: "luna:max",
			}),
			makeRun({
				name: "ws-b",
				status: "failed",
				startedAt: now - 300_000,
				endedAt: now - 60_000,
				killedBy: "watchdog",
			}),
		];
		const text = buildStatusText(runs, now);
		expect(text).toMatch(/Subagents \(1 active of 2\)/);
		expect(text).toMatch(/ws-a \[running, STALLED\]/);
		expect(text).toMatch(/idle 1m30s/);
		expect(text).toMatch(/ws-b \[failed\]/);
		expect(text).toMatch(/killedBy: watchdog/);
	});
});

describe("executeRun with watchdog (real child processes)", () => {
	// The runner appends phi's own flags after the invocation args; "--" keeps
	// node from parsing them as node options.
	const nodeInvocation = (script: string) => ({ command: process.execPath, args: ["-e", script, "--"] });

	it("kills a silent child and reports a stall-kill failure", async () => {
		const run = makeRun();
		const verdicts: string[] = [];
		await executeRun({
			defaultCwd: process.cwd(),
			run,
			onChange: () => {},
			groupUsage: newUsage(),
			invocation: nodeInvocation("setInterval(() => {}, 1000);"),
			watchdog: {
				enabled: true,
				streamSoftMs: 150,
				streamHardMs: 400,
				toolSoftMs: 150,
				toolHardMs: 400,
				maxRuntimeMs: 0,
				checkIntervalMs: 25,
			},
			onStall: (_run, verdict) => verdicts.push(verdict.kind),
		});

		expect(run.status).toBe("failed");
		expect(run.killedBy).toBe("watchdog");
		expect(run.exitCode).toBe(143);
		expect(run.stalled).toBe(true);
		expect(verdicts).toContain("soft-stall");
		expect(verdicts).toContain("stall-kill");
		expect(run.errorMessage).toMatch(/stall watchdog/);
		expect(runOutputForModel(run)).toMatch(/Run failed: Killed by the subagent stall watchdog/);
	}, 15_000);

	it("kills a chatty child that exceeds its wall-clock budget", async () => {
		const run = makeRun();
		const verdicts: string[] = [];
		await executeRun({
			defaultCwd: process.cwd(),
			run,
			onChange: () => {},
			groupUsage: newUsage(),
			// Prints (bumping liveness) forever: only the budget can stop it.
			invocation: nodeInvocation("setInterval(() => console.log('{}'), 50);"),
			maxRuntimeMs: 500,
			watchdog: {
				enabled: true,
				streamSoftMs: 10_000,
				streamHardMs: 20_000,
				toolSoftMs: 10_000,
				toolHardMs: 20_000,
				maxRuntimeMs: 0,
				checkIntervalMs: 25,
			},
			onStall: (_run, verdict) => verdicts.push(verdict.kind),
		});

		expect(run.status).toBe("failed");
		expect(run.killedBy).toBe("budget");
		expect(verdicts).toContain("budget-kill");
		expect(run.errorMessage).toMatch(/wall-clock run budget/);
		expect(run.lastEventAt).toBeDefined();
	}, 15_000);

	it("leaves a healthy fast child untouched", async () => {
		const run = makeRun();
		const verdicts: string[] = [];
		await executeRun({
			defaultCwd: process.cwd(),
			run,
			onChange: () => {},
			groupUsage: newUsage(),
			invocation: nodeInvocation("console.log('{}'); process.exit(0);"),
			watchdog: { ...DEFAULT_WATCHDOG_CONFIG, checkIntervalMs: 25 },
			onStall: (_run, verdict) => verdicts.push(verdict.kind),
		});

		expect(run.status).toBe("done");
		expect(run.killedBy).toBeUndefined();
		expect(verdicts).toEqual([]);
	}, 15_000);
});
