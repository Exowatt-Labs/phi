/**
 * phi remote hub: `commands.usage` (slash-command / skill counts from stored transcripts) and
 * `session.transfer` / `.finish` / `.cancel` over the real WebSocket, with fake `db` and `ssh` on
 * the transfer PATH. The fake ssh runs the probe script locally with the local home rewritten to a
 * "remote" home, and the fake db sync copies the transcript there (or not, per the mode file).
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { invokedCommand } from "../src/remote/hub/history.ts";
import { Hub, type HubOptions } from "../src/remote/hub/hub.ts";
import { syncVerdict } from "../src/remote/hub/transfer-lib.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import { AppClient, FakeSession, postJson, summary, untilHistoryIndexed } from "./remote-hub-helpers.ts";

let tmp: string;
let home: string;
let remoteHome: string;
let sessionsDir: string;
let bin: string;
let hub: Hub | undefined;
const cleanups: (() => void)[] = [];

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "phi-hub-transfer-"));
	home = join(tmp, "home");
	remoteHome = join(tmp, "remote-home");
	sessionsDir = join(home, ".pi", "agent", "sessions");
	bin = join(tmp, "bin");
	mkdirSync(join(home, "project"), { recursive: true });
	mkdirSync(join(remoteHome, "project"), { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	mkdirSync(bin, { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
	vi.stubEnv("FAKE_LOCAL_HOME", home);
	vi.stubEnv("FAKE_REMOTE_HOME", remoteHome);
	vi.stubEnv("FAKE_DIR", tmp);
	writeFakeTools();
	setMode({});
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) fn();
	await hub?.stop();
	hub = undefined;
	vi.unstubAllEnvs();
	rmSync(tmp, { recursive: true, force: true });
});

interface Mode {
	/** ok (copy the transcript), skip (device skipped), fail (exit 1), stale (copy all but the last line, once) */
	sync?: "ok" | "skip" | "fail" | "stale" | "slow";
	/** ok, timeout (connection failure), auth */
	ssh?: "ok" | "timeout" | "auth";
	/** Bytes appended to the remote copy after syncing (an "ahead" copy). */
	extra?: string;
}

function setMode(mode: Mode): void {
	writeFileSync(join(tmp, "mode.json"), JSON.stringify(mode));
}

function calls(name: string): string[] {
	try {
		return readFileSync(join(tmp, `${name}.calls`), "utf8")
			.split("\n")
			.filter(Boolean);
	} catch {
		return [];
	}
}

function writeFakeTools(): void {
	const node = process.execPath;
	const db = `#!${node}
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.FAKE_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "db.calls"), args.join(" ") + "\\n");
const mode = JSON.parse(fs.readFileSync(path.join(dir, "mode.json"), "utf8"));
if (args[0] === "--version") { console.log("devbox 0.6.10"); process.exit(0); }
if (args[0] === "device") {
	console.log(JSON.stringify({ ok: true, result: { defaultDevice: "aws", devices: [
		{ device: "aws", host: "devbox", port: 22, profileId: "devbox", username: "farce", default: true },
		{ device: "macmini", host: "100.1.2.3", port: 22, profileId: "macmini", username: "me", default: false },
		{ device: null, host: "100.1.2.4", profileId: "roam" },
	] } }));
	process.exit(0);
}
if (args[0] === "sync") {
	const device = args[args.indexOf("--device") + 1];
	const ts = "2026-11-09T10:00:00Z  ";
	process.stderr.write(ts + "sync start: 1 machine\\n");
	const finish = () => {
		if (mode.sync === "skip") { process.stderr.write(ts + device + "  skipped: unreachable (ssh probe timed out)\\n"); process.exit(0); }
		if (mode.sync === "fail") { process.stderr.write(ts + device + "  failed after 0:01: mutagen exploded\\n"); process.exit(1); }
		const file = fs.readFileSync(path.join(dir, "session-file"), "utf8").trim();
		const rel = path.relative(process.env.FAKE_LOCAL_HOME, file);
		const target = path.join(process.env.FAKE_REMOTE_HOME, rel);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		let data = fs.readFileSync(file);
		const staleMark = path.join(dir, "stale-done");
		if (mode.sync === "stale" && !fs.existsSync(staleMark)) { fs.writeFileSync(staleMark, "1"); data = data.subarray(0, data.length - 10); }
		fs.writeFileSync(target, data);
		if (mode.extra) fs.appendFileSync(target, mode.extra);
		process.stderr.write(ts + "phi-sessions 100% (1/1)\\n");
		process.stderr.write(ts + device + "  synced in 0:01\\n");
		process.exit(0);
	};
	if (mode.sync === "slow") { mode.sync = "ok"; setTimeout(finish, 1500); process.on("SIGINT", () => process.exit(130)); }
	else finish();
	return;
}
process.exit(2);
`;
	const ssh = `#!${node}
const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
const dir = process.env.FAKE_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "ssh.calls"), args.join(" ") + "\\n");
const mode = JSON.parse(fs.readFileSync(path.join(dir, "mode.json"), "utf8"));
if (mode.ssh === "timeout") { process.stderr.write("Connection to UNKNOWN port 65535 timed out\\n"); process.exit(255); }
if (mode.ssh === "auth") { process.stderr.write("farce@devbox: Permission denied (publickey).\\n"); process.exit(255); }
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
	const script = input.split(process.env.FAKE_LOCAL_HOME).join(process.env.FAKE_REMOTE_HOME);
	const out = cp.spawnSync("sh", ["-s"], { input: script, env: { ...process.env, HOME: process.env.FAKE_REMOTE_HOME } });
	process.stdout.write(out.stdout); process.stderr.write(out.stderr); process.exit(out.status ?? 1);
});
`;
	writeFileSync(join(bin, "db"), db);
	writeFileSync(join(bin, "ssh"), ssh);
	chmodSync(join(bin, "db"), 0o755);
	chmodSync(join(bin, "ssh"), 0o755);
}

async function startHub(options: Partial<HubOptions> = {}): Promise<Hub> {
	hub = new Hub({
		port: 0,
		binds: ["127.0.0.1"],
		home,
		hostname: "test-host",
		version: "9.9.9",
		sessionsDir,
		helloTimeoutMs: 500,
		requestTimeoutMs: 1000,
		upsertThrottleMs: 20,
		pushSender: async () => ({ ok: true, drop: false }),
		pushEnabled: () => false,
		historyMaxAgeMs: 0,
		resumeLiveGraceMs: 0,
		log: () => {},
		magicDnsLookup: async () => undefined,
		transferEnv: {
			searchPath: `${bin}:/usr/bin:/bin`,
			home,
			retryDelaysMs: [10, 10],
			sshTimeoutMs: 10_000,
		},
		transfersPath: join(tmp, "remote", "transfers.json"),
		...options,
	});
	await hub.start();
	return hub;
}

async function connectApp(features?: string[]): Promise<{ app: AppClient; welcome: any }> {
	const info = await hub!.createPair();
	const res = await postJson(`http://127.0.0.1:${hub!.port}/v1/pair`, { code: info.code, deviceName: "Phone" });
	const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
	cleanups.push(() => app.close());
	await app.opened();
	app.send({ t: "hello", token: res.body.token, ...(features ? { features } : {}) });
	const welcome = await app.messages.next((m) => m.t === "welcome");
	return { app, welcome };
}

async function connectSession(): Promise<FakeSession> {
	const session = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => session.close());
	return session;
}

let reqSeq = 0;
function send(app: AppClient, frame: Record<string, unknown>): string {
	const id = `r-${++reqSeq}`;
	app.send({ ...frame, id });
	return id;
}

async function request(app: AppClient, frame: Record<string, unknown>, timeoutMs = 8000): Promise<any> {
	const id = send(app, frame);
	return app.messages.next((m) => m.re === id && m.t !== "pong", timeoutMs);
}

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A stored session (real session manager) whose user messages are `texts`. */
function storeSession(texts: string[], cwd = join(home, "project")): { id: string; path: string } {
	const sm = SessionManager.create(cwd, join(sessionsDir, "proj"));
	for (const text of texts) {
		sm.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-test",
			usage,
			stopReason: "stop",
			timestamp: Date.now(),
		});
	}
	const path = sm.getSessionFile() as string;
	writeFileSync(join(tmp, "session-file"), path);
	return { id: sm.getSessionId(), path };
}

/** Rewrite every entry timestamp of a stored file to `at`. */
function backdate(path: string, at: number): void {
	const iso = new Date(at).toISOString();
	const lines = readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const entry = JSON.parse(line);
			if (entry.type !== "session") entry.timestamp = iso;
			return JSON.stringify(entry);
		});
	writeFileSync(path, `${lines.join("\n")}\n`);
}

describe("commands.usage", () => {
	it("parses invocations: /name, /skill:name, expanded skill blocks; not paths or prose", () => {
		expect(invokedCommand("/compact")).toBe("compact");
		expect(invokedCommand("/skill:use-subs do it")).toBe("skill:use-subs");
		expect(invokedCommand('<skill name="orchestrate" location="/x/SKILL.md">\nbody\n</skill>\n\nplan.md')).toBe(
			"skill:orchestrate",
		);
		expect(invokedCommand("/Users/felipe/file.ts is broken")).toBeUndefined();
		expect(invokedCommand("please run /compact")).toBeUndefined();
	});

	it("counts the last 60 days by name, newest use per name, cached for 10 minutes", async () => {
		const a = storeSession(["/skill:use-subs go", "hello", "/compact", "/skill:use-subs again"]);
		storeSession(['<skill name="checkin" location="/s/SKILL.md">\nx\n</skill>', "/Users/me/path"]);
		const old = storeSession(["/skill:ancient", "/skill:use-subs"]);
		backdate(old.path, Date.now() - 61 * 24 * 60 * 60 * 1000);
		await startHub();
		const { app, welcome } = await connectApp();
		expect(welcome.host.features).toEqual(expect.arrayContaining(["commandsUsage", "transfer", "queue", "waits"]));
		await untilHistoryIndexed(app);
		const reply = await request(app, { t: "commands.usage" });
		expect(reply.t).toBe("commands.usage");
		expect(reply.indexing).toBeUndefined();
		const byName = Object.fromEntries(reply.items.map((i: any) => [i.name, i]));
		expect(Object.keys(byName).sort()).toEqual(["compact", "skill:checkin", "skill:use-subs"]);
		expect(byName["skill:use-subs"].uses).toBe(2);
		expect(reply.items[0].name).toBe("skill:use-subs");
		expect(byName.compact.lastUsedAt).toBeGreaterThan(Date.now() - 60_000);
		expect(a.id).toBeTruthy();
		// Cached: a new session does not show until the cache expires.
		storeSession(["/skill:fresh"]);
		const again = await request(app, { t: "commands.usage", sessionId: "anything" });
		expect(again.items).toEqual(reply.items);
	});
});

describe("session.transfer", () => {
	it("lists db devices (aliases only) with labels", async () => {
		await startHub();
		const { app } = await connectApp();
		const reply = await request(app, { t: "transfer.devices" });
		expect(reply).toEqual({
			t: "transfer.devices",
			re: expect.any(String),
			devices: [
				{ alias: "aws", host: "devbox", label: "Devbox", default: true },
				{ alias: "macmini", host: "100.1.2.3", label: "Mac mini" },
			],
		});
	});

	it("syncs, verifies, acks with the remote paths, refuses prompts until finish, then closes and records transferredTo", async () => {
		const stored = storeSession(["hi"]);
		await startHub();
		const session = await connectSession();
		await session.register(summary(stored.id, { kind: "headless", cwd: join(home, "project") }));
		const { app } = await connectApp(["transfer"]);
		const id = send(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		const ack = await app.messages.next((m) => m.re === id, 10_000);
		expect(ack).toEqual({
			t: "ack",
			re: id,
			ok: true,
			transferId: expect.stringMatching(/^tr_/),
			device: "aws",
			remoteHost: "devbox",
			remoteHostname: expect.any(String),
			remoteCwd: join(remoteHome, "project"),
			sessionFile: stored.path.split(home).join(remoteHome),
		});
		const progress = app.messages.all.filter((m) => m.t === "transfer.progress");
		expect(progress.every((p) => p.transferId === ack.transferId && p.sessionId === stored.id)).toBe(true);
		const steps = progress.filter((p) => !p.line).map((p) => `${p.phase}:${p.status}`);
		expect(steps).toEqual([
			"prepare:active",
			"prepare:done",
			"sync:active",
			"sync:done",
			"verify:active",
			"verify:done",
		]);
		// db sync lines are forwarded (throttled: the last line of a burst always goes, with its pct).
		const lines = progress.filter((p) => p.phase === "sync" && p.line).map((p) => p.line);
		expect(lines[0]).toBe("sync start: 1 machine");
		expect(lines.at(-1)).toBe("aws synced in 0:01");
		expect(progress.some((p) => p.line && p.pct === 100)).toBe(true);
		expect(calls("db")).toContain("sync --device aws --wake --plain");

		// Transferring: prompts refused with busy, not forwarded.
		const prompt = await request(app, { t: "session.prompt", sessionId: stored.id, text: "more" });
		expect(prompt).toMatchObject({ t: "ack", ok: false, error: { code: "busy" } });
		expect(session.messages.pending((m) => m.t === "req" && m.op === "prompt")).toHaveLength(0);

		const finishId = send(app, { t: "session.transfer.finish", sessionId: stored.id, transferId: ack.transferId });
		const close = await session.nextReq("close");
		expect(close.args).toEqual({ transfer: true });
		session.reply(close.id);
		const finished = await app.messages.next((m) => m.re === finishId);
		expect(finished).toEqual({ t: "ack", re: finishId, ok: true });
		const closing = app.messages.all.filter((m) => m.t === "transfer.progress" && m.phase === "close");
		expect(closing.map((p) => p.status)).toEqual(["active", "done"]);
		session.close();
		await untilHistoryIndexed(app);
		await vi.waitFor(async () => {
			const past = await request(app, { t: "sessions.past" });
			const row = past.sessions.find((s: any) => s.sessionId === stored.id);
			expect(row.live).toBe(false);
			expect(row.transferredTo).toEqual({ device: "aws", host: "devbox", at: expect.any(Number) });
		});
		expect(JSON.parse(readFileSync(join(tmp, "remote", "transfers.json"), "utf8"))[stored.id].device).toBe("aws");
	});

	it("interactive sessions are asked to exit; a busy session is refused with code busy", async () => {
		const stored = storeSession(["hi"]);
		await startHub();
		const session = await connectSession();
		await session.register(summary(stored.id, { status: "working", cwd: join(home, "project") }));
		const { app } = await connectApp();
		const busy = await request(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		expect(busy).toMatchObject({ t: "ack", ok: false, error: { code: "busy" } });
		expect(calls("db")).toEqual([]);
	});

	it("a skipped device fails with a plain reason", async () => {
		setMode({ sync: "skip" });
		const stored = storeSession(["hi"]);
		await startHub();
		const { app } = await connectApp();
		const reply = await request(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		expect(reply).toMatchObject({ t: "ack", ok: false, error: { code: "internal" } });
		expect(reply.error.message).toMatch(/The devbox did not answer \(db sync skipped it: unreachable/);
		const failed = app.messages.all.find((m) => m.t === "transfer.progress" && m.status === "failed");
		expect(failed).toMatchObject({ phase: "sync", code: "unreachable" });
		// Released: a new transfer can start.
		setMode({});
		const retry = await request(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		expect(retry.ok).toBe(true);
	});

	it("maps an ssh timeout to plain words after retrying", async () => {
		setMode({ ssh: "timeout" });
		const stored = storeSession(["hi"]);
		await startHub();
		const { app } = await connectApp();
		const reply = await request(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		expect(reply.ok).toBe(false);
		expect(reply.error.message).toContain("timed out before the box answered");
		expect(reply.error.message).not.toContain("UNKNOWN port 65535");
		expect(calls("ssh")).toHaveLength(3);
	});

	it("re-syncs once when the copy is behind, and refuses a copy that is ahead", async () => {
		setMode({ sync: "stale" });
		const stored = storeSession(["hi"]);
		await startHub();
		const { app } = await connectApp();
		const ok = await request(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		expect(ok.ok).toBe(true);
		expect(calls("db").filter((c) => c.startsWith("sync"))).toHaveLength(2);
		await request(app, { t: "session.transfer.cancel", sessionId: stored.id });

		setMode({ extra: '{"type":"message"}\n' });
		const ahead = await request(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		expect(ahead).toMatchObject({ ok: false });
		expect(ahead.error.message).toMatch(/newer .*already continued there/);
		const failed = app.messages.all.filter((m) => m.t === "transfer.progress" && m.status === "failed").at(-1);
		expect(failed.code).toBe("ahead");
	});

	it("cancel stops a running sync, releases the session and answers the transfer", async () => {
		setMode({ sync: "slow" });
		const stored = storeSession(["hi"]);
		await startHub();
		const session = await connectSession();
		await session.register(summary(stored.id, { cwd: join(home, "project") }));
		const { app } = await connectApp();
		const id = send(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		await app.messages.next((m) => m.t === "transfer.progress" && m.phase === "sync");
		const refused = await request(app, { t: "session.prompt", sessionId: stored.id, text: "x" });
		expect(refused.error.code).toBe("busy");
		const cancel = await request(app, { t: "session.transfer.cancel", sessionId: stored.id });
		expect(cancel).toEqual({ t: "ack", re: expect.any(String), ok: true });
		const answer = await app.messages.next((m) => m.re === id, 10_000);
		expect(answer).toMatchObject({ ok: false });
		const failed = app.messages.all.find((m) => m.t === "transfer.progress" && m.status === "failed");
		expect(failed.code).toBe("cancelled");
		// Prompts flow again.
		const promptId = send(app, { t: "session.prompt", sessionId: stored.id, text: "after" });
		const req = await session.nextReq("prompt");
		session.reply(req.id);
		expect(await app.messages.next((m) => m.re === promptId)).toMatchObject({ ok: true });
	});

	it("finish refuses when the transcript changed after it was copied", async () => {
		const stored = storeSession(["hi"]);
		await startHub();
		const { app } = await connectApp();
		const ack = await request(app, { t: "session.transfer", sessionId: stored.id, device: "aws" });
		expect(ack.ok).toBe(true);
		writeFileSync(stored.path, `${readFileSync(stored.path, "utf8")}{"type":"custom","id":"zz"}\n`);
		const finish = await request(app, {
			t: "session.transfer.finish",
			sessionId: stored.id,
			transferId: ack.transferId,
		});
		expect(finish).toMatchObject({ ok: false, error: { code: "busy" } });
		const wrongId = await request(app, { t: "session.transfer.finish", sessionId: stored.id, transferId: "tr_nope" });
		expect(wrongId).toMatchObject({ ok: false, error: { code: "not_found" } });
	});
});

describe("transfer lib", () => {
	it("reads the device outcome line of db sync --plain", () => {
		expect(syncVerdict("2026-11-09T10:00:00Z  aws  skipped: unreachable (x)\n", "aws")).toEqual({
			state: "skipped",
			detail: "unreachable (x)",
		});
		expect(syncVerdict("aws  synced in 0:01", "aws").state).toBe("synced");
		expect(syncVerdict("nothing", "aws").state).toBe("unknown");
	});
});
