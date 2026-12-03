/**
 * phi remote hub: live inline displays (`inline.frame` / `inline.end` session events, `session.inline.input`) and
 * the `inline` feature that keeps them away from apps and sessions that do not know them.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hub, type HubOptions, inlineFrameOf, parseInlineFrame } from "../src/remote/hub/hub.ts";
import type { ModelCatalog } from "../src/remote/hub/models.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import { INLINE_MAX_FRAME_BYTES } from "../src/remote/protocol.ts";
import { AppClient, FakeSession, postJson, summary } from "./remote-hub-helpers.ts";

const ESC = "\x1b";
let tmp: string;
let hub: Hub | undefined;
const cleanups: (() => void)[] = [];

const catalog: ModelCatalog = {
	list: async () => ({ models: [], thinkingLevels: [] }),
	has: async () => true,
};

async function startHub(options: Partial<HubOptions> = {}): Promise<Hub> {
	hub = new Hub({
		port: 0,
		binds: ["127.0.0.1"],
		home: join(tmp, "home"),
		hostname: "test-host",
		version: "9.9.9",
		sessionsDir: join(tmp, "sessions"),
		helloTimeoutMs: 300,
		requestTimeoutMs: 400,
		upsertThrottleMs: 50,
		pushDebounceMs: 20,
		pushSender: async () => ({ ok: true, status: 200, drop: false }),
		pushEnabled: () => true,
		modelCatalog: catalog,
		log: () => {},
		...options,
	});
	await hub.start();
	return hub;
}

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "phi-remote-hub-inline-"));
	mkdirSync(join(tmp, "home", "project"), { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) fn();
	await hub?.stop();
	hub = undefined;
	vi.unstubAllEnvs();
	rmSync(tmp, { recursive: true, force: true });
});

async function pairedApp(features?: string[]): Promise<{ app: AppClient; welcome: any }> {
	const info = await hub!.createPair();
	const paired = await postJson(`http://127.0.0.1:${hub!.port}/v1/pair`, {
		code: info.code,
		deviceName: features ? "new app" : "old app",
		platform: "ios",
	});
	const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
	cleanups.push(() => app.close());
	await app.opened();
	app.send({
		t: "hello",
		token: paired.body.token,
		app: { version: "t", build: "1" },
		...(features ? { features } : {}),
	});
	const welcome = await app.messages.next((m) => m.t === "welcome");
	return { app, welcome };
}

async function session(id = "s1"): Promise<{ s: FakeSession; registered: any }> {
	const s = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => s.close());
	s.send({ t: "register", v: 1, session: summary(id) });
	const registered = await s.messages.next((m) => m.t === "registered");
	return { s, registered };
}

async function subscribe(app: AppClient, s: FakeSession, id: string, sessionId = "s1"): Promise<any> {
	app.send({ t: "session.subscribe", id, sessionId });
	const req = await s.nextReq("snapshot");
	s.reply(req.id, { items: [], hasMore: false, state: { status: "working" } });
	return app.messages.next((m) => m.t === "session.snapshot" && m.re === id);
}

function frame(toolCallId: string, lines: string[], extra: Record<string, unknown> = {}) {
	return {
		t: "event",
		sessionId: "s1",
		event: {
			type: "inline.frame",
			toolCallId,
			seq: 1,
			cols: 20,
			rows: lines.length,
			lines: lines.map((line, row) => [row, line]),
			full: true,
			interactive: true,
			sizing: "phone",
			...extra,
		},
	};
}

const isInline = (m: any) => m.t === "session.event" && String(m.event?.type).startsWith("inline.");

describe("inline displays", () => {
	beforeEach(async () => {
		await startHub();
	});

	it("advertises inline to apps and sessions", async () => {
		const { welcome } = await pairedApp(["inline"]);
		expect(welcome.host.features).toContain("inline");
		const { registered } = await session();
		expect(registered).toMatchObject({ t: "registered", features: ["inline"] });
	});

	it("sends whole screens, then only changed rows, only to apps with inline", async () => {
		const { app } = await pairedApp(["inline"]);
		const { app: old } = await pairedApp();
		const { s } = await session();
		await subscribe(app, s, "sub");
		await subscribe(old, s, "sub-old");

		s.send(frame("c1", ["one", `${ESC}[31mtwo${ESC}[0m`, "three"], { title: "Demo", cursor: [1, 3] }));
		const first = await app.messages.next(isInline);
		expect(first.event).toEqual({
			type: "inline.frame",
			toolCallId: "c1",
			seq: 1,
			cols: 20,
			rows: 3,
			lines: [
				[0, "one"],
				[1, `${ESC}[31mtwo${ESC}[0m`],
				[2, "three"],
			],
			full: true,
			title: "Demo",
			interactive: true,
			sizing: "phone",
			cursor: [1, 3],
		});

		// The session always sends whole screens; the app gets the row that changed.
		s.send(frame("c1", ["one", `${ESC}[31mtwo${ESC}[0m`, "THREE"], { title: "Demo", cursor: [1, 3] }));
		const diff = await app.messages.next(isInline);
		expect(diff.event).toMatchObject({ seq: 2, lines: [[2, "THREE"]] });
		expect(diff.event.full).toBeUndefined();

		// Nothing changed: nothing sent. A new size: whole again.
		s.send(frame("c1", ["one", `${ESC}[31mtwo${ESC}[0m`, "THREE"], { title: "Demo", cursor: [1, 3] }));
		s.send(frame("c1", ["a", "b", "c", "d"], { cols: 30 }));
		const resized = await app.messages.next(isInline);
		expect(resized.event).toMatchObject({ seq: 3, cols: 30, rows: 4, full: true });
		expect(resized.event.lines).toHaveLength(4);

		s.send({ t: "event", sessionId: "s1", event: { type: "inline.end", toolCallId: "c1" } });
		expect((await app.messages.next(isInline)).event).toEqual({ type: "inline.end", toolCallId: "c1" });

		// The old app saw none of it, but still gets ordinary events.
		s.send({ t: "event", sessionId: "s1", event: { type: "reset" } });
		await old.messages.next((m) => m.t === "session.event" && m.event.type === "reset");
		expect(old.messages.all.filter(isInline)).toEqual([]);
	});

	it("sends a keyframe of every running display when an app subscribes", async () => {
		const { app } = await pairedApp(["inline"]);
		const { s } = await session();
		s.send(frame("c1", ["x", "y"]));
		s.send(frame("c1", ["x", "z"], { full: false, lines: [[1, "z"]] }));
		await app.sync();
		const snapshot = await subscribe(app, s, "sub");
		expect(snapshot.t).toBe("session.snapshot");
		const key = await app.messages.next(isInline);
		expect(key.event).toMatchObject({
			toolCallId: "c1",
			seq: 2,
			full: true,
			lines: [
				[0, "x"],
				[1, "z"],
			],
		});
	});

	it("forwards keys and sizes, answers refresh itself, and rejects bad input", async () => {
		const { app } = await pairedApp(["inline"]);
		const { s } = await session();
		await subscribe(app, s, "sub");

		app.send({ t: "session.inline.input", id: "none", sessionId: "s1", toolCallId: "c1", data: "q" });
		expect(await app.messages.next((m) => m.re === "none")).toMatchObject({
			t: "ack",
			ok: false,
			error: { code: "not_found" },
		});

		s.send(frame("c1", ["x"]));
		await app.messages.next(isInline);

		app.send({ t: "session.inline.input", id: "k", sessionId: "s1", toolCallId: "c1", data: "\x1b[A" });
		const req = await s.nextReq("inline");
		expect(req.args).toEqual({ toolCallId: "c1", data: "\x1b[A" });
		s.reply(req.id, {});
		expect(await app.messages.next((m) => m.re === "k")).toEqual({ t: "ack", re: "k", ok: true });

		app.send({ t: "session.inline.input", id: "sz", sessionId: "s1", toolCallId: "c1", cols: 40, rows: 20 });
		const resize = await s.nextReq("inline");
		expect(resize.args).toEqual({ toolCallId: "c1", cols: 40, rows: 20 });
		s.reply(resize.id, {});
		await app.messages.next((m) => m.re === "sz");

		app.send({ t: "session.inline.input", id: "r", sessionId: "s1", toolCallId: "c1", refresh: true });
		expect(await app.messages.next((m) => m.re === "r")).toEqual({ t: "ack", re: "r", ok: true });
		expect((await app.messages.next(isInline)).event).toMatchObject({ full: true, lines: [[0, "x"]] });

		for (const [id, bad] of [
			["b1", { data: "" }],
			["b2", { data: "x".repeat(300) }],
			["b3", { cols: 5, rows: 20 }],
			["b4", { cols: 40 }],
			["b5", {}],
		] as const) {
			app.send({ t: "session.inline.input", id, sessionId: "s1", toolCallId: "c1", ...bad });
			expect(await app.messages.next((m) => m.re === id)).toMatchObject({
				t: "ack",
				ok: false,
				error: { code: "bad_request" },
			});
		}
		// The session's own verdict (the display ended meanwhile) reaches the app.
		app.send({ t: "session.inline.input", id: "late", sessionId: "s1", toolCallId: "c1", data: "q" });
		const late = await s.nextReq("inline");
		s.send({ t: "reply", re: late.id, ok: false, error: { code: "not_found", message: "gone" } });
		expect(await app.messages.next((m) => m.re === "late")).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
	});

	it("drops malformed frames", async () => {
		const { app } = await pairedApp(["inline"]);
		const { s } = await session();
		await subscribe(app, s, "sub");
		s.send(frame("c1", ["x"], { cols: 0 }));
		s.send(frame("c1", ["x"], { lines: [[5, "out of range"]] }));
		s.send(frame("c1", ["x"], { lines: "nope" }));
		s.send(frame("", ["x"]));
		s.send({ t: "event", sessionId: "s1", event: { type: "inline.end", toolCallId: "never-started" } });
		await app.sync();
		expect(app.messages.all.filter(isInline)).toEqual([]);
	});
});

describe("inline frame helpers", () => {
	it("checks a session frame", () => {
		expect(parseInlineFrame({ cols: 10, rows: 2, lines: [[0, "a"]], sizing: "phone", cursor: [1, 10] })).toEqual({
			type: "inline.frame",
			cols: 10,
			rows: 2,
			lines: [[0, "a"]],
			sizing: "phone",
			cursor: [1, 10],
		});
		expect(parseInlineFrame({ cols: 10, rows: 2, lines: [], cursor: [2, 0] })).toEqual({
			type: "inline.frame",
			cols: 10,
			rows: 2,
			lines: [],
			sizing: "terminal",
		});
		expect(parseInlineFrame({ cols: 10, rows: 500, lines: [] })).toBeUndefined();
		expect(parseInlineFrame({ cols: 10, rows: 2, lines: [[0, 1]] })).toBeUndefined();
	});

	it("strips colors from a frame over the cap, and gives up when that is not enough", () => {
		const screen = { cols: 240, rows: 120, sizing: "phone" as const, seq: 1 };
		const colored = `${ESC}[38;2;10;20;30m${"█".repeat(10)}${ESC}[0m`.repeat(24);
		const rows = Array.from({ length: 120 }, (_, row): [number, string] => [row, colored]);
		const stripped = inlineFrameOf("c1", screen, rows, true);
		expect(stripped?.lines[0][1]).toBe("█".repeat(240));
		expect(Buffer.byteLength(JSON.stringify(stripped))).toBeLessThanOrEqual(INLINE_MAX_FRAME_BYTES);
		const wide = Array.from({ length: 120 }, (_, row): [number, string] => [row, "€".repeat(400)]);
		expect(inlineFrameOf("c1", screen, wide, true)).toBeUndefined();
	});
});

describe("headless sessions for inline apps", () => {
	/** Registers with its spawn id; its name says whether it was started with PHI_REMOTE_INLINE. */
	const FAKE_CHILD = `
import { connect } from "node:net";
import { join } from "node:path";
const session = { sessionId: "headless-" + process.pid, name: "inline=" + (process.env.PHI_REMOTE_INLINE ?? "unset"), cwd: process.cwd(), host: "h", pid: process.pid, kind: "headless", status: "idle", startedAt: 1, lastActivityAt: 2 };
const sock = connect(join(process.env.PI_REMOTE_DIR, "hub.sock"));
sock.on("connect", () => sock.write(JSON.stringify({ t: "register", v: 1, session, spawnId: process.env.PHI_REMOTE_SPAWN_ID }) + "\\n"));
process.stdin.on("data", () => {});
process.stdin.on("end", () => { sock.end(); process.exit(0); });
`;

	it("starts a session with PHI_REMOTE_INLINE=1 only for an app with inline", async () => {
		await hub?.stop();
		const script = join(tmp, "fake-child.mjs");
		writeFileSync(script, FAKE_CHILD);
		vi.stubEnv("PHI_REMOTE_INLINE", "1"); // the hub's own environment never leaks into a child
		await startHub({ invocation: { command: process.execPath, args: [script] } });
		const { app } = await pairedApp(["inline"]);
		const { app: old } = await pairedApp();
		app.send({ t: "session.spawn", id: "sp", cwd: join(tmp, "home", "project") });
		old.send({ t: "session.spawn", id: "sp-old", cwd: join(tmp, "home", "project") });
		const ack = await app.messages.next((m) => m.re === "sp", 10_000);
		const ackOld = await old.messages.next((m) => m.re === "sp-old", 10_000);
		app.send({ t: "sessions.list", id: "l" });
		const list = await app.messages.next((m) => m.t === "sessions");
		const names = Object.fromEntries(list.sessions.map((s: any) => [s.sessionId, s.name]));
		expect(names[ack.sessionId]).toBe("inline=1");
		expect(names[ackOld.sessionId]).toBe("inline=unset");
	}, 20_000);
});
