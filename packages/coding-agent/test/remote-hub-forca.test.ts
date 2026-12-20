/**
 * phi remote hub: app `session.spawn` / `session.resume` in a FORCA tab (forca-spawn.ts), with a fake
 * forca CLI that "opens a tab" by running the launcher with `sh` in a junk environment, so the
 * launcher itself is exercised: its cd, unsets, exports and exec. Also the headless fallbacks, the
 * control wire staying headless, `closable`, closing a hub-started tab, `serviceTier` and
 * `session.setServiceTier` (app and control wire). Never runs the real forca CLI.
 */

import { type ChildProcess, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { ControlClient, HubControlError } from "../src/remote/hub/control.ts";
import {
	buildForcaLauncher,
	FORCA_APP_CLI,
	type ForcaRunner,
	ForcaSessions,
	findForcaCli,
	parseForcaHandle,
	parseForcaReady,
	writeForcaLauncher,
} from "../src/remote/hub/forca-spawn.ts";
import { Hub, type HubOptions } from "../src/remote/hub/hub.ts";
import type { ModelCatalog } from "../src/remote/hub/models.ts";
import { buildSessionArgs, buildSpawnArgs } from "../src/remote/hub/spawn.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import { AppClient, FakeSession, postJson, summary } from "./remote-hub-helpers.ts";

let tmp: string;
let home: string;
let project: string;
let hub: Hub | undefined;
const cleanups: (() => void)[] = [];
const tabs: ChildProcess[] = [];

const catalog: ModelCatalog = {
	list: async () => ({ models: [], thinkingLevels: [] }),
	has: async (_provider, modelId) => modelId === undefined || modelId === "claude-test",
};

/**
 * Stand-in for phi: logs argv / cwd / PHI_* PI_* env to FAKE_SPAWN_LOG, registers with its spawn id
 * (interactive without `--mode rpc`, headless with it; the stored file's id when resuming), records
 * prompts in its summary name, logs `close` args to FAKE_CLOSE_LOG and exits after answering one.
 */
const CHILD = String.raw`
import { connect } from "node:net";
import { join } from "node:path";
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("PHI_") || k.startsWith("PI_")));
appendFileSync(process.env.FAKE_SPAWN_LOG, JSON.stringify({ pid: process.pid, argv, cwd: process.cwd(), env }) + "\n");
const headless = argv.includes("--mode");
const at = argv.indexOf("--session");
const file = at >= 0 ? argv[at + 1] : undefined;
const sessionId = file ? JSON.parse(readFileSync(file, "utf8").split("\n")[0]).id : (headless ? "headless-" : "tab-") + process.pid;
const base = { sessionId, name: "s", cwd: process.cwd(), host: "h", pid: process.pid, kind: headless ? "headless" : "interactive", status: "idle", startedAt: 1, lastActivityAt: 2 };
const sock = connect(join(process.env.PI_REMOTE_DIR, "hub.sock"));
const send = (f) => sock.write(JSON.stringify(f) + "\n");
const prompts = [];
sock.on("connect", () => send({ t: "register", v: 1, session: base, spawnId: process.env.PHI_REMOTE_SPAWN_ID }));
sock.on("error", () => process.exit(0));
sock.on("close", () => process.exit(0));
let buf = "";
sock.setEncoding("utf8");
sock.on("data", (d) => {
	buf += d;
	let nl;
	while ((nl = buf.indexOf("\n")) >= 0) {
		const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
		if (m.t !== "req") continue;
		// Log the close before replying: the hub acks the app on this reply, and the test reads the log then.
		if (m.op === "close") appendFileSync(process.env.FAKE_CLOSE_LOG, JSON.stringify(m.args) + "\n");
		send({ t: "reply", re: m.id, ok: true, data: {} });
		if (m.op === "prompt") { prompts.push(m.args.text); send({ t: "upsert", session: { ...base, name: "prompts:" + prompts.join("|") } }); }
		if (m.op === "close") setTimeout(() => process.exit(0), 20);
	}
});
if (headless) { process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); }
setTimeout(() => process.exit(0), 20000).unref();
`;

interface FakeForca {
	calls: string[][];
	/** Launcher text and modes at `terminal create` time. */
	launchers: { path: string; text: string; mode: number; dirMode: number }[];
	run: ForcaRunner;
}

/** A fake forca CLI. `create` "opens a tab" by running the launcher with sh in a junk environment. */
function fakeForca(options: { ready?: boolean; failPath?: boolean; failAll?: boolean } = {}): FakeForca {
	const calls: string[][] = [];
	const launchers: FakeForca["launchers"] = [];
	let handles = 0;
	const json = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
	const run: ForcaRunner = async (command, args) => {
		calls.push([command, ...args]);
		if (args[0] === "status") {
			return json({ ok: true, result: { runtime: { state: options.ready === false ? "starting" : "ready" } } });
		}
		if (args[0] === "terminal" && args[1] === "create") {
			const worktree = args[args.indexOf("--worktree") + 1];
			if (options.failAll || (options.failPath && worktree.startsWith("path:"))) {
				return {
					code: 1,
					stdout: JSON.stringify({ ok: false, error: { message: "unknown worktree" } }),
					stderr: "",
				};
			}
			const launcher = /^sh '(.*)'$/.exec(args[args.indexOf("--command") + 1])![1];
			launchers.push({
				path: launcher,
				text: readFileSync(launcher, "utf8"),
				mode: statSync(launcher).mode & 0o777,
				dirMode: statSync(dirname(launcher)).mode & 0o777,
			});
			const tab = spawn("sh", [launcher], {
				cwd: home,
				stdio: "ignore",
				env: {
					PATH: process.env.PATH,
					HOME: home,
					FAKE_SPAWN_LOG: process.env.FAKE_SPAWN_LOG,
					FAKE_CLOSE_LOG: process.env.FAKE_CLOSE_LOG,
					// What a FORCA tab's shell might carry; the launcher must clear or replace all of it.
					PI_SESSION_ID: "junk",
					PI_SUBAGENT_ID: "junk",
					PHI_OVERSEER_SESSION_ID: "junk",
					PHI_REMOTE: "0",
					PHI_REMOTE_SPAWN_ID: "junk",
					PI_TUI_MODE: "0",
					PI_REMOTE_DIR: join(tmp, "elsewhere"),
				},
			});
			tabs.push(tab);
			return json({ ok: true, result: { terminal: { handle: `term_${++handles}` } } });
		}
		if (args[0] === "terminal" && args[1] === "close") return json({ ok: true, result: {} });
		return { code: 1, stdout: "", stderr: "unexpected" };
	};
	return { calls, launchers, run };
}

beforeEach(() => {
	tmp = realpathSync(mkdtempSync(join(tmpdir(), "phi-hub-forca-")));
	home = join(tmp, "home");
	project = join(home, "project");
	mkdirSync(project, { recursive: true });
	mkdirSync(join(tmp, "sessions"), { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
	vi.stubEnv("FAKE_SPAWN_LOG", join(tmp, "spawns.log"));
	vi.stubEnv("FAKE_CLOSE_LOG", join(tmp, "closes.log"));
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) fn();
	await hub?.stop();
	hub = undefined;
	for (const tab of tabs.splice(0)) tab.kill("SIGKILL");
	vi.unstubAllEnvs();
	rmSync(tmp, { recursive: true, force: true });
});

async function startHub(forca: FakeForca | undefined, options: Partial<HubOptions> = {}): Promise<Hub> {
	const script = join(tmp, "child.mjs");
	writeFileSync(script, CHILD);
	hub = new Hub({
		port: 0,
		binds: ["127.0.0.1"],
		home,
		hostname: "test-host",
		version: "9.9.9",
		sessionsDir: join(tmp, "sessions"),
		requestTimeoutMs: 1000,
		upsertThrottleMs: 20,
		pushSender: async () => ({ ok: true, drop: false }),
		pushEnabled: () => false,
		modelCatalog: catalog,
		historyMaxAgeMs: 0,
		resumeLiveGraceMs: 0,
		invocation: { command: process.execPath, args: [script] },
		log: () => {},
		...(forca ? { forca: { run: forca.run, cli: () => "/fake/forca" } } : {}),
		...options,
	});
	await hub.start();
	return hub;
}

async function pairedApp(): Promise<AppClient> {
	const info = await hub!.createPair();
	const paired = await postJson(`http://127.0.0.1:${hub!.port}/v1/pair`, {
		code: info.code,
		deviceName: "phone",
		platform: "ios",
	});
	const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
	cleanups.push(() => app.close());
	await app.hello(paired.body.token);
	return app;
}

async function control(): Promise<ControlClient> {
	const client = await ControlClient.connect();
	cleanups.push(() => client.close());
	return client;
}

async function fakeSession(s: ReturnType<typeof summary>, spawnId?: string): Promise<FakeSession> {
	const session = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => session.close());
	await session.register(s, spawnId);
	return session;
}

function spawnLog(): { pid: number; argv: string[]; cwd: string; env: Record<string, string> }[] {
	const path = join(tmp, "spawns.log");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

function records(): any[] {
	const path = join(tmp, "remote", "forca-sessions.json");
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).sessions : [];
}

async function listed(app: AppClient, sessionId: string): Promise<any> {
	const id = `l${Math.random()}`;
	app.send({ t: "sessions.list", id });
	const list = await app.messages.next((m) => m.t === "sessions" && m.re === id);
	return list.sessions.find((s: any) => s.sessionId === sessionId);
}

async function ctlFailure(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof HubControlError) return { code: error.code, message: error.message };
		throw error;
	}
	throw new Error("expected the request to fail");
}

describe("forca-spawn helpers", () => {
	it("builds a prompt-free launcher that clears inherited session env and execs the hub's phi", () => {
		const args = buildSessionArgs({
			provider: "anthropic",
			modelId: "claude-test",
			thinkingLevel: "high",
			name: "fix it",
			serviceTier: "fast",
		});
		expect(args).toEqual([
			"--model",
			"anthropic/claude-test",
			"--thinking",
			"high",
			"--name",
			"fix it",
			"--service-tier",
			"fast",
		]);
		expect(buildSessionArgs({ serviceTier: "default" })).toEqual([]);
		expect(buildSpawnArgs({ command: "phi", args: [] }, { serviceTier: "fast" })).toEqual([
			"--mode",
			"rpc",
			"--service-tier",
			"fast",
		]);
		const text = buildForcaLauncher({
			spawnId: "sp-1",
			cwd: "/work/it's here",
			invocation: { command: "/usr/bin/node", args: ["/opt/phi/cli.js"] },
			args,
			hostEnv: { PI_REMOTE_DIR: "/tmp/r", PI_CODING_AGENT_DIR: "~/agent", HOME: "/home/x", SECRET: "no" },
		});
		const lines = text.trim().split("\n");
		expect(lines[0]).toBe("#!/bin/sh");
		expect(lines).toContain(`cd '/work/it'\\''s here' || exit 1`);
		const unset = lines.find((line) => line.startsWith("unset PI_"))!;
		for (const key of [
			"PHI_REMOTE",
			"PHI_REMOTE_SPAWN_ID",
			"PI_TUI_MODE",
			"PI_MODEL",
			"PI_REMOTE_DIR",
			"PHI_NO_OPTMEM",
		]) {
			expect(unset.split(" ")).toContain(key);
		}
		expect(text).toContain("PI_SESSION_");
		expect(text).toContain("PHI_OVERSEER_");
		expect(lines.filter((line) => line.startsWith("export "))).toEqual([
			"export PI_REMOTE_DIR='/tmp/r'",
			"export PI_CODING_AGENT_DIR='~/agent'",
			"export PHI_REMOTE_SPAWN_ID='sp-1'",
			"export PI_TUI_MODE='1'",
		]);
		expect(lines.at(-1)).toBe(
			"exec '/usr/bin/node' '/opt/phi/cli.js' '--model' 'anthropic/claude-test' '--thinking' 'high' '--name' 'fix it' '--service-tier' 'fast'",
		);
		expect(text).not.toContain("SECRET");
		expect(text).not.toContain("'--mode'");

		const dir = join(tmp, "launch");
		const path = writeForcaLauncher(dir, "sp-1", text);
		expect(statSync(path).mode & 0o777).toBe(0o700);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(() => writeForcaLauncher(dir, "../x", text)).toThrow();
	});

	it("parses forca output and finds the CLI on PATH, then in FORCA.app", () => {
		expect(
			parseForcaReady(JSON.stringify({ ok: true, result: { runtime: { state: "ready", reachable: true } } })),
		).toBe(true);
		expect(
			parseForcaReady(JSON.stringify({ ok: true, result: { runtime: { state: "ready", reachable: false } } })),
		).toBe(false);
		expect(parseForcaReady("noise")).toBe(false);
		expect(
			parseForcaHandle(`log line\n${JSON.stringify({ ok: true, result: { terminal: { handle: "t1" } } })}`),
		).toBe("t1");
		expect(parseForcaHandle(JSON.stringify({ ok: false }))).toBeUndefined();

		const bin = join(tmp, "bin");
		const app = join(tmp, "app-forca");
		mkdirSync(bin);
		writeFileSync(app, "#!/bin/sh\n");
		chmodSync(app, 0o755);
		expect(findForcaCli(bin, [app])).toBe(app);
		expect(findForcaCli(bin, [join(tmp, "missing")])).toBeUndefined();
		writeFileSync(join(bin, "forca"), "#!/bin/sh\n");
		chmodSync(join(bin, "forca"), 0o755);
		expect(findForcaCli(`/nonexistent:${bin}`, [app])).toBe(join(bin, "forca"));
		expect(FORCA_APP_CLI).toBe("/Applications/FORCA.app/Contents/Resources/bin/forca");
	});

	it("keeps records of live processes across a reload and drops the rest", () => {
		const path = join(tmp, "records.json");
		const now = 10_000_000;
		const store = new ForcaSessions(path, { now: () => now, alive: (pid) => pid === 11 });
		store.add({ spawnId: "a", handle: "t-a", cwd: "/x", startedAt: now - 5, pid: 11, sessionId: "s-a" });
		store.add({ spawnId: "b", handle: "t-b", cwd: "/x", startedAt: now - 5, pid: 12 });
		store.add({ spawnId: "c", handle: "t-c", cwd: "/x", startedAt: now - 1000 });
		store.add({ spawnId: "d", handle: "t-d", cwd: "/x", startedAt: now - 2 * 60 * 60 * 1000 });
		expect(statSync(path).mode & 0o777).toBe(0o600);
		const reloaded = new ForcaSessions(path, { now: () => now, alive: (pid) => pid === 11 });
		reloaded.load();
		expect(reloaded.list().map((r) => r.spawnId)).toEqual(["a", "c"]);
		reloaded.registered("c", "s-c", 13);
		expect(reloaded.get("c")).toMatchObject({ sessionId: "s-c", pid: 13 });
	});
});

describe("app sessions in FORCA tabs", () => {
	it("spawns an interactive session in a background FORCA tab, settles on registration, then prompts", async () => {
		const forca = fakeForca();
		await startHub(forca);
		const app = await pairedApp();
		app.send({
			t: "session.spawn",
			id: "sp",
			cwd: project,
			prompt: "hello there",
			provider: "anthropic",
			modelId: "claude-test",
			thinkingLevel: "high",
			name: "phone task",
			serviceTier: "fast",
		});
		const ack = await app.messages.next((m) => m.re === "sp", 10_000);
		expect(ack).toMatchObject({ t: "ack", ok: true });
		expect(ack.sessionId).toMatch(/^tab-\d+$/);
		expect(ack.cwd).toBeUndefined();

		expect(forca.calls[0]).toEqual(["/fake/forca", "status", "--json"]);
		const create = forca.calls[1];
		expect(create.slice(0, 7)).toEqual([
			"/fake/forca",
			"terminal",
			"create",
			"--worktree",
			`path:${project}`,
			"--title",
			"phone task",
		]);
		expect(create).not.toContain("--focus");
		expect(create.at(-1)).toBe("--json");
		const [launcher] = forca.launchers;
		expect(launcher.mode).toBe(0o700);
		expect(launcher.dirMode).toBe(0o700);
		expect(launcher.path.startsWith(join(tmp, "remote"))).toBe(true);
		expect(launcher.text).not.toContain("hello there");
		expect(launcher.text).not.toContain("'--mode'");

		const [spawned] = spawnLog();
		expect(spawned.cwd).toBe(project);
		expect(spawned.argv).toEqual([
			"--model",
			"anthropic/claude-test",
			"--thinking",
			"high",
			"--name",
			"phone task",
			"--service-tier",
			"fast",
		]);
		expect(spawned.env.PI_TUI_MODE).toBe("1");
		expect(spawned.env.PI_REMOTE_DIR).toBe(join(tmp, "remote"));
		expect(spawned.env.PHI_REMOTE_SPAWN_ID).toMatch(/^[0-9a-f-]{36}$/);
		expect(spawned.env.PHI_REMOTE).toBeUndefined();
		expect(spawned.env.PI_SESSION_ID).toBeUndefined();
		expect(spawned.env.PI_SUBAGENT_ID).toBeUndefined();
		expect(spawned.env.PHI_OVERSEER_SESSION_ID).toBeUndefined();

		// The prompt arrives over the wire after registration, never in argv.
		await vi.waitFor(async () => expect((await listed(app, ack.sessionId))?.name).toBe("prompts:hello there"), {
			timeout: 5000,
		});
		const shown = await listed(app, ack.sessionId);
		expect(shown).toMatchObject({ kind: "interactive", closable: true });
		await vi.waitFor(() => expect(existsSync(launcher.path)).toBe(false));
		expect(records()).toEqual([
			expect.objectContaining({
				spawnId: spawned.env.PHI_REMOTE_SPAWN_ID,
				handle: "term_1",
				cwd: project,
				sessionId: ack.sessionId,
				pid: spawned.pid,
			}),
		]);
	}, 20_000);

	it("falls back to the active worktree when FORCA does not know the folder", async () => {
		const forca = fakeForca({ failPath: true });
		await startHub(forca);
		const app = await pairedApp();
		app.send({ t: "session.spawn", id: "sp", cwd: project });
		const ack = await app.messages.next((m) => m.re === "sp", 10_000);
		expect(ack.sessionId).toMatch(/^tab-/);
		const creates = forca.calls.filter((call) => call[2] === "create");
		expect(creates.map((call) => call[call.indexOf("--worktree") + 1])).toEqual([`path:${project}`, "active"]);
		expect(creates[0][creates[0].indexOf("--title") + 1]).toBe("project");
	}, 20_000);

	it("starts headless when FORCA is not ready or no tab opens, and logs why", async () => {
		const lines: string[] = [];
		const notReady = fakeForca({ ready: false });
		await startHub(notReady, { log: (line) => lines.push(line) });
		const app = await pairedApp();
		app.send({ t: "session.spawn", id: "sp", cwd: project, serviceTier: "fast" });
		const ack = await app.messages.next((m) => m.re === "sp", 10_000);
		expect(ack.sessionId).toMatch(/^headless-/);
		expect(notReady.calls.map((call) => call[1])).toEqual(["status"]);
		expect(spawnLog()[0].argv).toEqual(["--mode", "rpc", "--service-tier", "fast"]);
		expect(lines.some((line) => /FORCA unavailable \(the FORCA runtime is not ready\)/.test(line))).toBe(true);
		expect((await listed(app, ack.sessionId)).closable).toBe(true);
		await hub!.stop();
		hub = undefined;
		rmSync(join(tmp, "spawns.log"), { force: true });

		const broken = fakeForca({ failAll: true });
		await startHub(broken, { log: (line) => lines.push(line) });
		const app2 = await pairedApp();
		app2.send({ t: "session.spawn", id: "sp2", cwd: project });
		const ack2 = await app2.messages.next((m) => m.re === "sp2", 10_000);
		expect(ack2.sessionId).toMatch(/^headless-/);
		expect(broken.calls.filter((call) => call[2] === "create")).toHaveLength(2);
		expect(lines.some((line) => /FORCA tab not opened \(forca terminal create failed/.test(line))).toBe(true);
		expect(records()).toEqual([]);
	}, 30_000);

	it("never uses FORCA for control-wire spawns", async () => {
		const forca = fakeForca();
		await startHub(forca);
		const ctl = await control();
		const spawned = await ctl.request<{ sessionId: string }>(
			{ op: "session.spawn", cwd: project, serviceTier: "fast" },
			10_000,
		);
		expect(spawned.sessionId).toMatch(/^headless-/);
		expect(forca.calls).toEqual([]);
		expect(spawnLog()[0].argv).toEqual(["--mode", "rpc", "--service-tier", "fast"]);
		expect(
			(await ctlFailure(ctl.request({ op: "session.spawn", cwd: project, serviceTier: "turbo" } as never))).code,
		).toBe("bad_request");
	}, 20_000);

	it("resumes a stored session in a FORCA tab with the headless resume's session arguments", async () => {
		const sm = SessionManager.create(project, join(tmp, "sessions", "proj"));
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "Tell me about otters" }], timestamp: 1000 });
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "All about otters." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2000,
		});
		const stored = { id: sm.getSessionId(), path: sm.getSessionFile() as string };
		const forca = fakeForca();
		await startHub(forca);
		await hub!.indexed();
		const app = await pairedApp();
		app.send({ t: "session.resume", id: "r", sessionId: stored.id, prompt: "and beavers?", serviceTier: "fast" });
		const ack = await app.messages.next((m) => m.re === "r", 10_000);
		expect(ack).toMatchObject({ ok: true, sessionId: stored.id, cwd: project });
		expect(spawnLog()[0].argv).toEqual([
			"--session",
			stored.path,
			"--session-cwd",
			project,
			"--service-tier",
			"fast",
		]);
		expect(forca.calls[1][forca.calls[1].indexOf("--worktree") + 1]).toBe(`path:${project}`);
		await vi.waitFor(async () => expect((await listed(app, stored.id))?.name).toBe("prompts:and beavers?"), {
			timeout: 5000,
		});
		expect((await listed(app, stored.id)).closable).toBe(true);
	}, 20_000);

	it("closes a hub-started FORCA session (bridge close with hub, then its tab) and refuses other interactive ones", async () => {
		const forca = fakeForca();
		await startHub(forca);
		const app = await pairedApp();
		app.send({ t: "session.spawn", id: "sp", cwd: project });
		const ack = await app.messages.next((m) => m.re === "sp", 10_000);
		expect(records()).toHaveLength(1);

		const plain = await fakeSession(summary("plain"));
		expect((await listed(app, "plain")).closable).toBeUndefined();
		app.send({ t: "session.close", id: "c-plain", sessionId: "plain" });
		expect(await app.messages.next((m) => m.re === "c-plain")).toMatchObject({
			ok: false,
			error: { code: "forbidden" },
		});
		expect(plain.messages.pending((m) => m.t === "req")).toEqual([]);

		app.send({ t: "session.close", id: "c", sessionId: ack.sessionId });
		expect(await app.messages.next((m) => m.re === "c", 10_000)).toMatchObject({ ok: true });
		expect(readFileSync(join(tmp, "closes.log"), "utf8").trim()).toBe(JSON.stringify({ hub: true }));
		await vi.waitFor(
			() =>
				expect(forca.calls.at(-1)).toEqual([
					"/fake/forca",
					"terminal",
					"close",
					"--terminal",
					"term_1",
					"--tab",
					"--json",
				]),
			{ timeout: 8000 },
		);
		expect(records()).toEqual([]);
	}, 20_000);

	it("keeps hub-started tabs across a hub restart: a re-registering session stays closable", async () => {
		mkdirSync(join(tmp, "remote"), { recursive: true, mode: 0o700 });
		writeFileSync(
			join(tmp, "remote", "forca-sessions.json"),
			JSON.stringify({
				version: 1,
				sessions: [{ spawnId: "sp-old", handle: "term_9", cwd: project, startedAt: Date.now(), pid: process.pid }],
			}),
		);
		const forca = fakeForca();
		await startHub(forca);
		const app = await pairedApp();
		const tab = await fakeSession(summary("tab-old", { pid: process.pid }), "sp-old");
		const other = await fakeSession(summary("stranger"), "sp-unknown");
		expect((await listed(app, "tab-old")).closable).toBe(true);
		expect((await listed(app, "stranger")).closable).toBeUndefined();

		app.send({ t: "session.close", id: "c", sessionId: "tab-old" });
		const req = await tab.nextReq("close");
		expect(req.args).toEqual({ hub: true });
		tab.reply(req.id, {});
		expect(await app.messages.next((m) => m.re === "c")).toMatchObject({ ok: true });
		tab.close();
		await vi.waitFor(
			() => expect(forca.calls.at(-1)?.slice(1, 5)).toEqual(["terminal", "close", "--terminal", "term_9"]),
			{
				timeout: 8000,
			},
		);
		expect(records()).toEqual([]);
		expect(other.messages.pending((m) => m.t === "req")).toEqual([]);
	}, 20_000);
});

describe("service tier", () => {
	it("forwards session.setServiceTier from apps and the control wire, validating the tier", async () => {
		await startHub(undefined);
		const app = await pairedApp();
		const ctl = await control();
		const s = await fakeSession(summary("s1"));

		app.send({ t: "session.setServiceTier", id: "bad", sessionId: "s1", tier: "turbo" });
		expect(await app.messages.next((m) => m.re === "bad")).toMatchObject({
			ok: false,
			error: { code: "bad_request" },
		});
		expect((await ctlFailure(ctl.request({ op: "session.setServiceTier", sessionId: "s1" } as never))).code).toBe(
			"bad_request",
		);
		expect(s.messages.pending((m) => m.t === "req")).toEqual([]);

		app.send({ t: "session.setServiceTier", id: "on", sessionId: "s1", tier: "fast" });
		const req = await s.nextReq("setServiceTier");
		expect(req.args).toEqual({ tier: "fast" });
		s.reply(req.id, { serviceTier: "fast", fastSupported: true });
		expect(await app.messages.next((m) => m.re === "on")).toEqual({
			t: "ack",
			re: "on",
			ok: true,
			serviceTier: "fast",
			fastSupported: true,
		});

		const pending = ctl.request({ op: "session.setServiceTier", sessionId: "s1", tier: "default" });
		const req2 = await s.nextReq("setServiceTier");
		expect(req2.args).toEqual({ tier: "default" });
		s.reply(req2.id, { serviceTier: "default", fastSupported: false });
		expect(await pending).toEqual({ serviceTier: "default", fastSupported: false });

		// The session's refusal passes through.
		app.send({ t: "session.setServiceTier", id: "no", sessionId: "s1", tier: "fast" });
		const req3 = await s.nextReq("setServiceTier");
		s.send({
			t: "reply",
			re: req3.id,
			ok: false,
			error: { code: "bad_request", message: "model faux/faux-1 has no fast mode" },
		});
		expect(await app.messages.next((m) => m.re === "no")).toMatchObject({
			ok: false,
			error: { code: "bad_request", message: "model faux/faux-1 has no fast mode" },
		});

		// `fast` reaches apps as sent; `closable` is the hub's alone.
		s.send({ t: "upsert", session: summary("s1", { fast: true, closable: true } as never) });
		await vi.waitFor(async () => expect((await listed(app, "s1")).fast).toBe(true));
		expect((await listed(app, "s1")).closable).toBeUndefined();

		app.send({ t: "session.spawn", id: "sp", cwd: project, serviceTier: "turbo" });
		expect(await app.messages.next((m) => m.re === "sp")).toMatchObject({
			ok: false,
			error: { code: "bad_request", message: "serviceTier must be default or fast" },
		});
	}, 20_000);
});
