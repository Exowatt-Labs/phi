/**
 * A session folder whose filesystem calls hang must not freeze the hub.
 *
 * 2026-11-18 on the Mac mini: a session ran in /Volumes/Farm/... (an external SSD). When the phone
 * reconnected it sent `cwds.recent`; the hub checked every session cwd with Bun's `realpathSync`,
 * which opens the folder, and that open() never returned (macOS holds it while a privacy prompt for
 * the launchd-run binary waits for a click). The hub's only thread sat in the syscall at 0 % CPU:
 * no HTTP (`/health` timed out), no relay, no sessions, until `launchctl kickstart -k`.
 *
 * node:fs is mocked so every call on a path under `stuck.prefix` behaves like that volume: a sync
 * call blocks the thread (for `stuck.blockMs` here so the test process survives; forever on the
 * mini), an async call never settles (a thread-pool thread waits, the event loop does not).
 */

import type * as NodeFs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hub, type HubOptions } from "../src/remote/hub/hub.ts";
import type { ModelCatalog } from "../src/remote/hub/models.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import { AppClient, FakeSession, postJson, summary } from "./remote-hub-helpers.ts";

const stuck = vi.hoisted(() => ({
	/** Paths under this prefix hang. */
	prefix: "\0nothing hangs",
	blockMs: 1500,
	syncCalls: [] as string[],
	asyncCalls: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof NodeFs>();
	const hangs = (path: unknown) => typeof path === "string" && path.startsWith(stuck.prefix);
	const wrap =
		<A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
		(...args: A): R => {
			if (hangs(args[0])) {
				stuck.syncCalls.push(`${name} ${String(args[0])}`);
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stuck.blockMs);
				throw Object.assign(new Error(`EIO: ${name} ${String(args[0])}`), { code: "EIO" });
			}
			return fn(...args);
		};
	const overrides = {
		realpathSync: Object.assign(wrap("realpathSync", actual.realpathSync), { native: actual.realpathSync.native }),
		statSync: wrap("statSync", actual.statSync),
		lstatSync: wrap("lstatSync", actual.lstatSync),
		existsSync: wrap("existsSync", actual.existsSync),
		accessSync: wrap("accessSync", actual.accessSync),
		openSync: wrap("openSync", actual.openSync),
		readdirSync: wrap("readdirSync", actual.readdirSync),
	};
	return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof NodeFsPromises>();
	const wrap =
		<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
		(...args: A): Promise<R> => {
			if (typeof args[0] === "string" && args[0].startsWith(stuck.prefix)) {
				stuck.asyncCalls.push(`${name} ${args[0]}`);
				return new Promise<R>(() => {});
			}
			return fn(...args);
		};
	const overrides = {
		realpath: wrap("realpath", actual.realpath),
		stat: wrap("stat", actual.stat),
		lstat: wrap("lstat", actual.lstat),
		access: wrap("access", actual.access),
		readdir: wrap("readdir", actual.readdir),
		open: wrap("open", actual.open),
	};
	return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const catalog: ModelCatalog = {
	list: async () => ({ models: [], thinkingLevels: [] }),
	has: async () => true,
};

let tmp: string;
let home: string;
let hub: Hub | undefined;
let logs: string[];
const cleanups: (() => void)[] = [];

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "phi-hub-stuck-"));
	home = join(tmp, "home");
	mkdirSync(join(home, "project"), { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
	stuck.prefix = join(tmp, "Volumes", "Farm");
	stuck.syncCalls = [];
	stuck.asyncCalls = [];
	logs = [];
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) fn();
	await hub?.stop();
	hub = undefined;
	stuck.prefix = "\0nothing hangs";
	rmSync(tmp, { recursive: true, force: true });
});

async function startHub(options: Partial<HubOptions> = {}): Promise<Hub> {
	hub = new Hub({
		port: 0,
		binds: ["127.0.0.1"],
		home,
		hostname: "test-host",
		version: "9.9.9",
		sessionsDir: join(tmp, "sessions"),
		helloTimeoutMs: 1000,
		requestTimeoutMs: 1000,
		cwdCheckTimeoutMs: 300,
		relay: false,
		pushSender: async () => ({ ok: true, status: 200, drop: false }),
		pushEnabled: () => false,
		modelCatalog: catalog,
		log: (line) => logs.push(line),
		...options,
	});
	await hub.start();
	return hub;
}

/** A stored session (its header only) recorded in `cwd`. */
function storeSession(dir: string, cwd: string): void {
	mkdirSync(join(tmp, "sessions", dir), { recursive: true });
	writeFileSync(
		join(tmp, "sessions", dir, "2026-11-18T17-00-00-000Z_x.jsonl"),
		`${JSON.stringify({ type: "session", id: dir, timestamp: "t", cwd })}\n`,
	);
}

/** A paired app (hello done) plus two live sessions: one in `home/project`, one on the hanging volume. */
async function setup(): Promise<AppClient> {
	await startHub();
	const pair = await hub!.createPair();
	const paired = await postJson(`http://127.0.0.1:${hub!.port}/v1/pair`, { code: pair.code, deviceName: "Phone" });
	const session = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => session.close());
	await session.register(summary("on-farm", { cwd: join(stuck.prefix, "farm-exowatt", "src", "orb-cut-lite") }));
	const other = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => other.close());
	await other.register(summary("in-home", { cwd: join(home, "project"), lastActivityAt: 1 }));
	const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
	cleanups.push(() => app.close());
	await app.hello(paired.body.token);
	return app;
}

/** Longest gap between ticks of a 5 ms interval: how long this thread (the hub's) was blocked. */
function watchEventLoop(): { stop: () => number } {
	let last = performance.now();
	let worst = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		worst = Math.max(worst, now - last);
		last = now;
	}, 5);
	return {
		stop: () => {
			clearInterval(timer);
			return Math.max(worst, performance.now() - last);
		},
	};
}

async function healthLatency(): Promise<number> {
	const started = performance.now();
	const res = await fetch(`http://127.0.0.1:${hub!.port}/health`, { signal: AbortSignal.timeout(10_000) });
	expect(res.status).toBe(404);
	await res.arrayBuffer();
	return performance.now() - started;
}

describe("a session folder that hangs", () => {
	it("does not freeze the hub on cwds.recent, and is left out of the answer", async () => {
		mkdirSync(join(home, "persisted"));
		storeSession("--home-persisted--", join(home, "persisted"));
		storeSession("--farm-old-job--", join(stuck.prefix, "farm-exowatt", "old-job"));
		const app = await setup();
		const loop = watchEventLoop();
		app.send({ t: "cwds.recent", id: "c1" });
		// The phone's next move after a reconnect; on the mini this timed out (curl /health hung).
		expect(await healthLatency()).toBeLessThan(400);
		const reply = await app.messages.next((m) => m.re === "c1", 5000);
		expect(loop.stop()).toBeLessThan(400);
		expect(reply).toEqual({ t: "cwds", re: "c1", cwds: [join(home, "project"), join(home, "persisted")] });
		// Nothing touched the hanging volume on the event loop, and hub.log says which folder hangs.
		expect(stuck.syncCalls).toEqual([]);
		expect(logs.filter((line) => line.startsWith("cwds.recent: no answer from "))).toEqual([
			`cwds.recent: no answer from ${join(stuck.prefix, "farm-exowatt", "src", "orb-cut-lite")}, ${join(stuck.prefix, "farm-exowatt", "old-job")}; left out (volume offline or waiting for a macOS permission prompt?)`,
		]);

		// Asked again while the first check still hangs: answered at once, no second check started.
		const again = performance.now();
		app.send({ t: "cwds.recent", id: "c2" });
		expect(await app.messages.next((m) => m.re === "c2", 5000)).toEqual({
			t: "cwds",
			re: "c2",
			cwds: [join(home, "project"), join(home, "persisted")],
		});
		expect(performance.now() - again).toBeLessThan(250);
		expect(stuck.asyncCalls.filter((call) => call.startsWith("realpath ")).sort()).toEqual([
			`realpath ${join(stuck.prefix, "farm-exowatt", "old-job")}`,
			`realpath ${join(stuck.prefix, "farm-exowatt", "src", "orb-cut-lite")}`,
		]);
		expect(stuck.syncCalls).toEqual([]);
	});

	it("fails session.spawn into it instead of freezing the hub", async () => {
		const app = await setup();
		const loop = watchEventLoop();
		const cwd = join(stuck.prefix, "farm-exowatt");
		app.send({ t: "session.spawn", id: "sp1", cwd });
		expect(await healthLatency()).toBeLessThan(400);
		const ack = await app.messages.next((m) => m.re === "sp1", 5000);
		expect(loop.stop()).toBeLessThan(400);
		expect(ack).toMatchObject({ t: "ack", re: "sp1", ok: false, error: { code: "internal" } });
		expect(ack.error.message).toContain(cwd);
		expect(ack.error.message).toContain("did not respond");
		expect(stuck.syncCalls).toEqual([]);
	});
});
