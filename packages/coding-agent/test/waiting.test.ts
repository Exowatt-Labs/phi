import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { Extension, ExtensionContext } from "../src/core/extensions/types.ts";
import waitingExtension, { activeWaitCount } from "../src/extensions/waiting/index.ts";
import { buildWaitBoard, footerText } from "../src/extensions/waiting/render.ts";
import {
	MAX_UNANSWERED_HEARTBEATS,
	parseEta,
	WAITING_CHANNEL,
	WAITING_ENTRY,
	WAITING_HEARTBEAT_MESSAGE,
	WaitStore,
} from "../src/extensions/waiting/state.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { toolContext } from "./tool-context.ts";

const T0 = new Date(2026, 10, 9, 13, 14, 0).getTime(); // local 1:14 PM

describe("parseEta", () => {
	it.each([
		["50m", 50 * 60_000],
		["1h30m", 90 * 60_000],
		["in 45 min", 45 * 60_000],
		["90s", 90_000],
		["2h", 2 * 3_600_000],
		["15", 15 * 60_000],
	])("relative %s", (s, ms) => {
		expect(parseEta(s, T0)).toBe(T0 + ms);
	});

	it("clock times today, and tomorrow once passed", () => {
		expect(parseEta("14:10", T0)).toBe(new Date(2026, 10, 9, 14, 10).getTime());
		expect(parseEta("2:10 PM", T0)).toBe(new Date(2026, 10, 9, 14, 10).getTime());
		expect(parseEta("9:00 am", T0)).toBe(new Date(2026, 10, 10, 9, 0).getTime());
	});

	it("ISO and garbage", () => {
		expect(parseEta("2026-11-09T19:10:00Z", T0)).toBe(Date.parse("2026-11-09T19:10:00Z"));
		expect(parseEta("soonish", T0)).toBeUndefined();
		expect(parseEta("25:00", T0)).toBeUndefined();
	});
});

describe("WaitStore", () => {
	it("start, update, finish, find by id and label", () => {
		const s = new WaitStore();
		const { wait: w, error } = s.start(
			"4K renders on dodo-sim",
			{ eta: "50m", progress: 0.19, heartbeatMinutes: 5 },
			T0,
		);
		expect(error).toBeUndefined();
		expect(w.id).toBe("w1");
		expect(w.progress).toBeCloseTo(19);
		expect(w.etaAt).toBe(T0 + 50 * 60_000);
		expect(w.nextBeatAt).toBe(T0 + 5 * 60_000);
		expect(s.find("w1")).toBe(w);
		expect(s.find("renders")).toBe(w);
		expect(s.find(undefined)).toBe(w);
		expect(s.apply(w, { progress: 55, detail: "frame 20/36" }, T0 + 60_000)).toBeUndefined();
		expect(w.progress).toBe(55);
		expect(s.apply(w, { eta: "whenever" }, T0)).toMatch(/could not parse eta/);
		s.finish(w, "done", "36/36 frames", T0 + 3_000_000);
		expect(w.progress).toBe(100);
		expect(s.active()).toHaveLength(0);
	});

	it("heartbeats come due, re-arm on update, and pause after unanswered beats", () => {
		const s = new WaitStore();
		const { wait: w } = s.start("CI on PR #42", { heartbeatMinutes: 2 }, T0);
		expect(s.due(T0 + 60_000)).toHaveLength(0);
		let t = T0 + 2 * 60_000;
		for (let i = 0; i < MAX_UNANSWERED_HEARTBEATS; i++) {
			expect(s.due(t)).toEqual([w]);
			s.beat([w], t);
			t += 2 * 60_000;
		}
		expect(s.due(t)).toHaveLength(0);
		expect(s.nextBeat()).toBeUndefined();
		s.apply(w, { detail: "still queued" }, t);
		expect(w.unanswered).toBe(0);
		expect(s.nextBeat()).toBe(t + 2 * 60_000);
	});

	it("restores ids so new waits never collide", () => {
		const s = new WaitStore([
			{ id: "w7", what: "x", startedAt: T0, updatedAt: T0, unanswered: 0, status: "waiting" },
		]);
		expect(s.start("y", {}, T0).wait.id).toBe("w8");
	});
});

describe("board", () => {
	beforeEach(() => initTheme("dark"));

	it("shows label, progress, elapsed, since, ETA and heartbeat; footer chip summarises", () => {
		const s = new WaitStore();
		s.start("4K renders", { eta: "50m", progress: 19, heartbeatMinutes: 5, detail: "frame 7/36" }, T0);
		const strip = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "");
		const lines = buildWaitBoard(s.all(), theme, T0 + 23 * 60_000, 160).map(strip);
		expect(lines[0]).toContain("waiting on");
		expect(lines[1]).toContain("4K renders");
		expect(lines[1]).toContain("19%");
		expect(lines[1]).toContain("23m00s elapsed");
		expect(lines[1]).toMatch(/since 1:14 PM/);
		expect(lines[1]).toMatch(/ETA 2:04 PM .*\(27m00s\)/);
		expect(lines[1]).toContain("frame 7/36");
		expect(footerText(s.all(), T0 + 23 * 60_000)).toBe("◷ waiting: 4K renders · 19% · ETA 27m00s");
		const late = buildWaitBoard(s.all(), theme, T0 + 60 * 60_000, 160).map(strip);
		expect(late[1]).toContain("ETA passed 10m00s ago");
	});
});

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function makeCtx(idle: { v: boolean }, branch: unknown[] = []) {
	const widgets = new Map<string, unknown>();
	const statuses = new Map<string, string | undefined>();
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			setWidget: (k: string, v: unknown) => widgets.set(k, v),
			setStatus: (k: string, v: string | undefined) => statuses.set(k, v),
			notify: vi.fn(),
		},
		cwd: process.cwd(),
		sessionManager: { getBranch: () => branch },
		isIdle: () => idle.v,
	} as unknown as ExtensionContext;
	return { ctx, widgets, statuses };
}

async function load(bus = createEventBus()) {
	const runtime = createExtensionRuntime();
	const sent: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }> = [];
	const entries: Array<{ customType: string; data: unknown }> = [];
	runtime.sendMessage = ((message: Record<string, unknown>, options?: Record<string, unknown>) =>
		sent.push({ message, options })) as never;
	runtime.appendEntry = ((customType: string, data: unknown) => entries.push({ customType, data })) as never;
	const extension = await loadExtensionFromFactory(waitingExtension, process.cwd(), bus, runtime, "<inline:waiting>");
	return { extension, sent, entries };
}

async function emit(extension: Extension, name: string, ctx: ExtensionContext) {
	for (const h of ((extension.handlers as Map<string, Handler[]>).get(name) ?? []) as Handler[]) await h({}, ctx);
}

describe("waiting extension", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
	});
	afterEach(() => vi.useRealTimers());

	it("registers waiting_on with prompt guidance and the /waits command", async () => {
		const { extension } = await load();
		const tool = extension.tools.get("waiting_on")?.definition;
		expect(tool?.promptSnippet).toBeTruthy();
		expect(tool?.promptGuidelines?.join(" ")).toMatch(/on your own/);
		expect(extension.commands.has("waits")).toBe(true);
	});

	it("start shows the board, persists, heartbeats wake an idle agent, done clears", async () => {
		const { extension, sent, entries } = await load();
		const idle = { v: true };
		const { ctx, widgets, statuses } = makeCtx(idle);
		await emit(extension, "session_start", ctx);
		const tool = extension.tools.get("waiting_on")!.definition;
		const r = await tool.execute(
			"c1",
			{ action: "start", what: "4K renders", eta: "50m", progress: 0, heartbeatMinutes: 5, check: "tail run.log" },
			undefined,
			undefined,
			toolContext(ctx),
		);
		expect((r.details as { id: string }).id).toBe("w1");
		expect(widgets.get("waiting")).toBeTypeOf("function");
		expect(statuses.get("waiting")).toContain("4K renders");
		expect(entries.at(-1)?.customType).toBe(WAITING_ENTRY);
		expect(activeWaitCount()).toBe(1);

		await vi.advanceTimersByTimeAsync(5 * 60_000 + 500);
		expect(sent).toHaveLength(1);
		expect(sent[0].message.customType).toBe(WAITING_HEARTBEAT_MESSAGE);
		expect(sent[0].message.content).toContain("check: tail run.log");
		expect(sent[0].options).toEqual({ triggerTurn: true });

		// busy agent: the heartbeat waits for agent_end instead of interrupting
		idle.v = false;
		await vi.advanceTimersByTimeAsync(5 * 60_000 + 500);
		expect(sent).toHaveLength(1);
		idle.v = true;
		await emit(extension, "agent_end", ctx);
		await vi.advanceTimersByTimeAsync(100);
		expect(sent).toHaveLength(2);

		await tool.execute(
			"c2",
			{ action: "update", id: "w1", progress: 60, detail: "frame 22/36" },
			undefined,
			undefined,
			toolContext(ctx),
		);
		await tool.execute("c3", { action: "done", id: "w1", result: "36/36" }, undefined, undefined, toolContext(ctx));
		expect(activeWaitCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		expect(sent).toHaveLength(2);
		expect(widgets.get("waiting")).toBeUndefined();
	});

	it("restores open waits from the session on start", async () => {
		const { extension } = await load();
		const branch = [
			{
				type: "custom",
				customType: WAITING_ENTRY,
				data: {
					waits: [
						{
							id: "w3",
							what: "Collin's Slack reply",
							startedAt: T0 - 600_000,
							updatedAt: T0,
							unanswered: 0,
							status: "waiting",
						},
						{ id: "w2", what: "old", startedAt: T0, updatedAt: T0, unanswered: 0, status: "done" },
					],
				},
			},
		];
		const { ctx, statuses } = makeCtx({ v: true }, branch);
		await emit(extension, "session_start", ctx);
		expect(activeWaitCount()).toBe(1);
		expect(statuses.get("waiting")).toContain("Collin's Slack reply");
		await emit(extension, "session_shutdown", ctx);
		expect(activeWaitCount()).toBe(0);
	});

	it("publishes the store on the event bus: empty at load, on every change, never per tick", async () => {
		const bus = createEventBus();
		const published: Array<Array<{ id: string; status: string; unanswered: number }>> = [];
		bus.on(WAITING_CHANNEL, (data) => {
			published.push((data as { waits: Array<{ id: string; status: string; unanswered: number }> }).waits);
		});
		const { extension } = await load(bus);
		expect(published).toEqual([[]]);
		const { ctx } = makeCtx({ v: true });
		await emit(extension, "session_start", ctx);
		expect(published).toHaveLength(2);
		const tool = extension.tools.get("waiting_on")!.definition;
		await tool.execute(
			"c1",
			{ action: "start", what: "CI on main", heartbeatMinutes: 2 },
			undefined,
			undefined,
			toolContext(ctx),
		);
		expect(published.at(-1)).toMatchObject([{ id: "w1", status: "waiting", unanswered: 0 }]);
		const afterStart = published.length;
		await vi.advanceTimersByTimeAsync(60_000); // the board ticks every second; the bus stays quiet
		expect(published).toHaveLength(afterStart);
		await vi.advanceTimersByTimeAsync(61_000); // heartbeat fires
		expect(published).toHaveLength(afterStart + 1);
		expect(published.at(-1)).toMatchObject([{ id: "w1", unanswered: 1 }]);
		await tool.execute("c2", { action: "done", id: "w1", result: "green" }, undefined, undefined, toolContext(ctx));
		expect(published.at(-1)).toMatchObject([{ id: "w1", status: "done" }]);
		await vi.advanceTimersByTimeAsync(9_000); // linger prune
		expect(published.at(-1)).toEqual([]);
		// published lists are copies, not the live store
		published.at(-2)![0].status = "mutated";
		expect(published.at(-2)![0].status).toBe("mutated");
		await emit(extension, "session_shutdown", ctx);
	});
});
