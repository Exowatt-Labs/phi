import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadRegistry } from "../src/extensions/overseer/registry.ts";
import {
	deviceStale,
	RemoteThreadSource,
	readRemoteThreads,
	remoteLivePath,
	remoteRegistryPath,
	remoteStatusText,
} from "../src/extensions/overseer/remote-threads.ts";
import { BOARD_WIDGET_KEY } from "../src/extensions/overseer/tui.ts";
import { buildOverseerBoardLines, buildThreadViews, locationBadge } from "../src/extensions/overseer/tui-board.ts";
import { DEFAULT_WATCH, type ThreadRecord } from "../src/extensions/overseer/types.ts";
import { initTheme, type Theme } from "../src/modes/interactive/theme/theme.ts";
import type { SessionSummary } from "../src/remote/protocol.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { FakeHub, mountOverseer, summary, testDeps } from "./overseer-helpers.ts";

const OVERSEER = "0190aaaa-0000-7000-8000-00000000beef";
const NOW = 10_000_000;
const MIN = 60_000;
const WIDTHS = [200, 120, 100, 80, 72, 60, 40, 24, 12];

const ids = {
	local: "0190bbbb-1111-7000-8000-000000000001",
	core: "0190cccc-1111-7000-8000-000000000001",
	docs: "0190cccc-2222-7000-8000-000000000002",
	gone: "0190cccc-3333-7000-8000-000000000003",
	shut: "0190cccc-4444-7000-8000-000000000004",
};

let theme: Theme;

beforeAll(async () => {
	initTheme("dark");
	theme = (await import("../src/modes/interactive/theme/theme.ts")).theme;
});

/** A ro registry thread, as `ro spawn` writes it. */
function roThread(name: string, sessionId: string, device: string, extra: Record<string, unknown> = {}) {
	return {
		name,
		sessionId,
		device,
		cwd: `/data/farce/wt/${name}`,
		provider: "anthropic",
		modelId: "claude-opus-5-5",
		thinking: "xhigh",
		createdAt: NOW - 30 * MIN,
		state: "open",
		watch: { onIdle: true, stallMinutes: 15 },
		tmux: `ro-${name}`,
		shell: null,
		terminal: null,
		view: "detached",
		w: { seen: true, status: "working", lastActivityAt: NOW - 20_000 },
		...extra,
	};
}

function liveSummary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
	return summary({
		sessionId,
		host: "devbox-farce",
		status: "working",
		lastActivityAt: NOW - 5_000,
		model: { provider: "anthropic", id: "claude-opus-5-5" },
		thinkingLevel: "xhigh",
		activity: { tool: "bash", summary: "bash  cargo test -p identity-core" },
		usage: { costUsd: 8.29, contextPercent: 35 },
		...extra,
	});
}

function writeRo(agentDir: string, threads: unknown[], live?: Record<string, unknown>, pollSeconds = 15): void {
	mkdirSync(join(agentDir, "remote-overseer"), { recursive: true });
	writeFileSync(remoteRegistryPath(agentDir, OVERSEER), JSON.stringify({ overseer: OVERSEER, threads, pollSeconds }));
	if (live) writeFileSync(remoteLivePath(agentDir, OVERSEER), JSON.stringify({ version: 1, pollSeconds, ...live }));
}

function localRecord(name: string, sessionId: string): ThreadRecord {
	return {
		name,
		sessionId,
		backend: "headless",
		cwd: "/tmp",
		createdAt: NOW - 12 * MIN,
		watch: { ...DEFAULT_WATCH },
		state: "running",
		registered: true,
	};
}

function plain(lines: string[]): string[] {
	return lines.map(stripAnsi);
}

describe("remote (ro) threads: reading ro's files", () => {
	let agentDir: string;
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "phi-overseer-remote-"));
	});
	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("is empty without ro's registry, or when every thread is closed", () => {
		expect(readRemoteThreads(agentDir, OVERSEER).records).toEqual([]);
		writeRo(agentDir, [roThread("core", ids.core, "aws", { state: "closed" })]);
		expect(readRemoteThreads(agentDir, OVERSEER).records).toEqual([]);
		writeFileSync(remoteRegistryPath(agentDir, OVERSEER), "{ not json");
		expect(readRemoteThreads(agentDir, OVERSEER).records).toEqual([]);
	});

	it("maps open threads to board records with their device, ssh target and live summary", () => {
		writeRo(
			agentDir,
			[
				roThread("core", ids.core, "aws"),
				roThread("docs", ids.docs, "macmini", { adopted: true, w: { seen: true, status: "idle" } }),
				roThread("gone", ids.gone, "aws", { w: { seen: true, status: "exited", exitNotified: true } }),
				roThread("shut", ids.shut, "aws", { state: "closed" }),
			],
			{
				devices: {
					aws: { dest: "farce@devbox", polledAt: NOW - 10_000, ok: true },
					macmini: { dest: "felipe-exowatt@100.112.175.26", polledAt: NOW - 10_000, ok: true },
				},
				sessions: {
					[ids.core]: liveSummary(ids.core),
					[ids.docs]: liveSummary(ids.docs, { status: "idle", lastText: "Docs done." }),
					[ids.shut]: liveSummary(ids.shut),
				},
			},
		);
		const remote = readRemoteThreads(agentDir, OVERSEER);
		expect(remote.records.map((record) => record.name)).toEqual(["core", "docs", "gone"]);
		const [core, docs, gone] = remote.records;
		expect(core).toMatchObject({
			backend: "tmux",
			state: "running",
			registered: true,
			model: "anthropic/claude-opus-5-5",
			thinking: "xhigh",
			remote: { device: "aws", dest: "farce@devbox" },
		});
		expect(docs).toMatchObject({
			adopted: true,
			remote: { device: "macmini", dest: "felipe-exowatt@100.112.175.26" },
		});
		expect(gone).toMatchObject({ state: "exited", remote: { device: "aws" } });
		expect(remote.live.get(ids.core)?.activity?.summary).toContain("cargo test");
		expect(remote.live.get(ids.docs)?.lastText).toBe("Docs done.");
		expect(remote.live.has(ids.gone)).toBe(false);
		expect(remote.live.has(ids.shut)).toBe(false);
		expect([...remote.devices.keys()]).toEqual(["aws", "macmini"]);
	});

	it("falls back to ro's last-known state when no watcher has written the live feed", () => {
		writeRo(agentDir, [roThread("core", ids.core, "aws"), roThread("new", ids.docs, "aws", { w: {} })]);
		const remote = readRemoteThreads(agentDir, OVERSEER);
		expect(remote.live.get(ids.core)).toMatchObject({
			status: "working",
			model: { provider: "anthropic", id: "claude-opus-5-5" },
			thinkingLevel: "xhigh",
		});
		// Never seen by the watcher: starting, no summary.
		expect(remote.records[1].registered).toBe(false);
		expect(remote.live.has(ids.docs)).toBe(false);
		// Dated by the registry's mtime: an abandoned registry (no watcher for days) reads stale.
		const old = new Date(Date.now() - 3 * 24 * 3_600_000);
		utimesSync(remoteRegistryPath(agentDir, OVERSEER), old, old);
		const aws = readRemoteThreads(agentDir, OVERSEER).devices.get("aws");
		expect(aws?.polledAt).toBeCloseTo(old.getTime(), -3);
		expect(aws && deviceStale(aws, Date.now())).toBe(true);
		expect(aws && deviceStale(aws, old.getTime() + 10_000)).toBe(false);
	});

	it("flags a device stale after three poll intervals (at least 90 s) and unreachable on a failed poll", () => {
		writeRo(agentDir, [roThread("core", ids.core, "aws")], {
			devices: { aws: { dest: "farce@devbox", polledAt: NOW, ok: true } },
			sessions: { [ids.core]: liveSummary(ids.core) },
		});
		const aws = readRemoteThreads(agentDir, OVERSEER).devices.get("aws");
		expect(aws).toBeDefined();
		if (!aws) return;
		expect(deviceStale(aws, NOW + 89_000)).toBe(false);
		expect(deviceStale(aws, NOW + 91_000)).toBe(true);

		writeRo(agentDir, [roThread("core", ids.core, "aws")], {
			devices: { aws: { dest: "farce@devbox", polledAt: NOW, ok: false, error: "ssh: timed out" } },
			sessions: { [ids.core]: liveSummary(ids.core) },
		});
		const failed = readRemoteThreads(agentDir, OVERSEER);
		expect(failed.devices.get("aws")?.error).toBe("ssh: timed out");
		// The last-known summary stays.
		expect(failed.live.get(ids.core)?.status).toBe("working");
	});

	it("summarizes remote threads per device for the footer", () => {
		writeRo(
			agentDir,
			[roThread("core", ids.core, "aws"), roThread("docs", ids.docs, "aws", { w: { seen: true, status: "idle" } })],
			{
				devices: { aws: { dest: "farce@devbox", polledAt: NOW, ok: true } },
				sessions: { [ids.core]: liveSummary(ids.core), [ids.docs]: liveSummary(ids.docs, { status: "idle" }) },
			},
		);
		const remote = readRemoteThreads(agentDir, OVERSEER);
		expect(remoteStatusText(remote, NOW)).toBe("aws 1 working · 1 idle");
		expect(remoteStatusText(remote, NOW + 10 * MIN)).toBe("aws 1 working · 1 idle (stale)");
		expect(remoteStatusText(readRemoteThreads(join(agentDir, "nope"), OVERSEER), NOW)).toBeUndefined();
	});

	it("re-reads only when ro's files change, and reports a device going stale", () => {
		let clock = NOW;
		const onChange = vi.fn();
		const source = new RemoteThreadSource({ agentDir: () => agentDir, now: () => clock, onChange });
		source.bind(OVERSEER, false);
		expect(onChange).not.toHaveBeenCalled(); // nothing on disk, nothing to show

		writeRo(agentDir, [roThread("core", ids.core, "aws")], {
			devices: { aws: { dest: "farce@devbox", polledAt: NOW, ok: true } },
			sessions: { [ids.core]: liveSummary(ids.core) },
		});
		expect(source.check()).toBe(true);
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(source.current.records.map((record) => record.name)).toEqual(["core"]);
		expect(source.check()).toBe(false);

		clock = NOW + 5 * MIN; // the watcher stopped writing
		expect(source.check()).toBe(true);
		expect(onChange).toHaveBeenCalledTimes(2);

		writeRo(agentDir, [roThread("core", ids.core, "aws", { state: "closed" })]);
		const later = new Date(Date.now() + 5_000);
		utimesSync(remoteRegistryPath(agentDir, OVERSEER), later, later);
		expect(source.check()).toBe(true);
		expect(source.current.records).toEqual([]);
		expect(onChange).toHaveBeenCalledTimes(3);
		source.dispose();
	});
});

describe("remote (ro) threads: the board", () => {
	function mixedBoard(): { records: ThreadRecord[]; live: Map<string, SessionSummary> } {
		const records: ThreadRecord[] = [
			localRecord("api-filters", ids.local),
			{
				...localRecord("identity-core", ids.core),
				backend: "tmux",
				createdAt: NOW - 30 * MIN,
				remote: { device: "aws", dest: "farce@devbox" },
			},
		];
		const live = new Map<string, SessionSummary>([
			[ids.local, liveSummary(ids.local, { status: "idle", lastText: "Filters landed.", usage: { costUsd: 1 } })],
			[ids.core, liveSummary(ids.core)],
		]);
		return { records, live };
	}

	it("marks every row local or remote, names the device, and keeps the ssh target on line two", () => {
		const { records, live } = mixedBoard();
		const views = buildThreadViews(records, live, NOW);
		expect(views[0].remote).toBeUndefined();
		expect(views[1]).toMatchObject({ remote: { device: "aws" }, backend: "farce@devbox" });
		expect(locationBadge(views[0]).text).toBe("local");
		expect(locationBadge(views[1]).text).toBe("⇄ aws");

		const lines = plain(buildOverseerBoardLines(views, theme, 140, NOW));
		expect(lines).toHaveLength(5);
		expect(lines[0]).toContain("overseeing 2 threads · 1 local · 1 on aws · 1 working · 1 idle");
		expect(lines[1]).toMatch(/api-filters\s+local\s+idle/);
		expect(lines[2]).toMatch(/headless · 0190bbbb · age 12m$/);
		expect(lines[3]).toMatch(/identity-core\s+⇄ aws\s+working/);
		expect(lines[4]).toContain("⚒ bash cargo test -p identity-core");
		expect(lines[4]).toMatch(/farce@devbox · 0190cccc · age 30m$/);
	});

	it("says where remote-only threads run, and keeps a local-only board unchanged", () => {
		const { records, live } = mixedBoard();
		const remoteOnly = plain(buildOverseerBoardLines(buildThreadViews([records[1]], live, NOW), theme, 120, NOW));
		expect(remoteOnly[0]).toContain("overseeing 1 thread · 1 on aws · 1 working");
		expect(remoteOnly[0]).not.toContain("local");
		expect(remoteOnly[1]).toContain("⇄ aws");

		const localOnly = plain(buildOverseerBoardLines(buildThreadViews([records[0]], live, NOW), theme, 120, NOW));
		expect(localOnly.join("\n")).not.toMatch(/local|⇄/);
	});

	it("warns in the header when a device is unreachable or stale", () => {
		const { records, live } = mixedBoard();
		const views = buildThreadViews(records, live, NOW);
		const device = { name: "aws", dest: "farce@devbox", polledAt: NOW - 4 * MIN, staleAfterMs: 90_000 };
		const stale = plain(
			buildOverseerBoardLines(views, theme, 160, NOW, { remoteDevices: new Map([["aws", device]]) }),
		)[0];
		expect(stale).toContain("aws stale · last poll 4m ago");
		const down = plain(
			buildOverseerBoardLines(views, theme, 160, NOW, {
				remoteDevices: new Map([["aws", { ...device, polledAt: NOW - 20_000, error: "ssh failed" }]]),
			}),
		)[0];
		expect(down).toContain("aws unreachable · last poll 20s ago");
		const fine = plain(
			buildOverseerBoardLines(views, theme, 160, NOW, {
				remoteDevices: new Map([["aws", { ...device, polledAt: NOW - 20_000 }]]),
			}),
		)[0];
		expect(fine).not.toMatch(/stale|unreachable/);
	});

	it("never exceeds the width, with remote rows, many threads and device warnings", () => {
		const { records, live } = mixedBoard();
		const many = [
			...records,
			...Array.from({ length: 8 }, (_, index) => ({
				...localRecord(
					`remote-worker-with-a-long-name-${index}`,
					`0190dddd-${index}000-7000-8000-00000000000${index}`,
				),
				remote: { device: index % 2 ? "macmini" : "a-very-long-device-alias", dest: "someone@somewhere.example" },
			})),
		];
		const remoteDevices = new Map([
			["aws", { name: "aws", polledAt: NOW - 10 * MIN, staleAfterMs: 90_000, error: "ssh: connect timed out" }],
		]);
		for (const set of [records, many]) {
			const views = buildThreadViews(set, live, NOW);
			for (const width of WIDTHS) {
				const lines = buildOverseerBoardLines(views, theme, width, NOW, { remoteDevices, hubDown: true });
				for (const line of lines)
					expect(visibleWidth(line), `${width}: ${stripAnsi(line)}`).toBeLessThanOrEqual(width);
			}
		}
		// Compact rows keep the location badge.
		const compact = plain(buildOverseerBoardLines(buildThreadViews(many, live, NOW), theme, 120, NOW));
		expect(compact.slice(1).some((line) => line.includes("⇄ macmini"))).toBe(true);
		// Long device aliases are cut, so the column stays narrow.
		expect(compact.slice(1).some((line) => line.includes("⇄ a-very-lo…"))).toBe(true);
	});

	it("labels remote exited and missing threads with ro's verbs", () => {
		const exited: ThreadRecord = { ...localRecord("gone", ids.gone), state: "exited", remote: { device: "aws" } };
		const missing: ThreadRecord = { ...localRecord("lost", ids.docs), remote: { device: "aws" } };
		const views = buildThreadViews([exited, missing], new Map(), NOW);
		expect(views[0].note?.text).toBe("left the aws hub · ro resume or ro close it");
		expect(views[1].note?.text).toBe("not listed by the aws hub");
	});
});

describe("remote (ro) threads: extension wiring", () => {
	let agentDir: string;
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "phi-overseer-remote-wire-"));
	});
	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	async function mount() {
		const hub = new FakeHub();
		hub.sessions = [summary({ sessionId: ids.local, status: "working", overseer: { sessionId: OVERSEER } })];
		const deps = testDeps(hub, agentDir, { env: { PATH: "" }, now: () => NOW });
		const m = await mountOverseer({ deps, sessionId: OVERSEER });
		await m.fire("session_start", { reason: "startup" });
		return m;
	}

	it("shows ro's threads on the board, the footer and the list even with no local thread", async () => {
		writeRo(agentDir, [roThread("identity-core", ids.core, "aws")], {
			devices: { aws: { dest: "farce@devbox", polledAt: NOW - 5_000, ok: true } },
			sessions: { [ids.core]: liveSummary(ids.core) },
		});
		const m = await mount();
		const call = m.widgets.find((entry) => entry.key === BOARD_WIDGET_KEY);
		expect(call?.content).toBeDefined();
		const component = (call?.content as (tui: unknown, theme: Theme) => { render(width: number): string[] })(
			{ requestRender: () => {} },
			theme,
		);
		const lines = plain(component.render(140));
		expect(lines[0]).toContain("overseeing 1 thread · 1 on aws · 1 working");
		expect(lines[1]).toMatch(/identity-core\s+⇄ aws\s+working/);
		expect(lines[2]).toMatch(/farce@devbox · 0190cccc · age 30m$/);
		expect(m.statuses.at(-1)).toBe("threads aws 1 working");

		const list = await m.call({ action: "list" });
		expect(list.text).toContain("Remote threads (run by `ro`");
		expect(list.text).toMatch(/identity-core\s+0190cccc\s+aws \(farce@devbox\)\s+working/);
		expect(list.text).not.toContain("No threads.");
		await m.fire("session_shutdown");
	});

	it("puts local threads first and keeps their footer status ahead of the remote one", async () => {
		const registry = new ThreadRegistry(agentDir, OVERSEER);
		registry.add(localRecord("api-filters", ids.local));
		registry.save();
		writeRo(agentDir, [roThread("identity-core", ids.core, "aws")], {
			devices: { aws: { dest: "farce@devbox", polledAt: NOW - 5_000, ok: true } },
			sessions: { [ids.core]: liveSummary(ids.core) },
		});
		const m = await mount();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const call = m.widgets.filter((entry) => entry.key === BOARD_WIDGET_KEY).at(-1);
		const component = (call?.content as (tui: unknown, theme: Theme) => { render(width: number): string[] })(
			{ requestRender: () => {} },
			theme,
		);
		const lines = plain(component.render(140));
		expect(lines[0]).toContain("1 local · 1 on aws");
		expect(lines[1]).toMatch(/api-filters\s+local/);
		expect(lines[3]).toMatch(/identity-core\s+⇄ aws/);
		expect(m.statuses.filter(Boolean).at(-1)).toMatch(/^threads 1 working · aws 1 working$/);
		await m.fire("session_shutdown");
	});
});
