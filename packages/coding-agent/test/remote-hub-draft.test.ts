/**
 * phi remote hub, draft sync: the `draft` welcome feature, `session.draft` validation and forwarding
 * (with the authenticated device id), `draft` live events (sanitized, active subscribers only, not
 * activity), the cached draft on snapshots, and the pass-through of unknown events that lets an
 * older hub carry drafts terminal -> phone.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hub, sanitizeDraft } from "../src/remote/hub/hub.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import { DRAFT_MAX_CHARS, type DraftView, type SessionSummary } from "../src/remote/protocol.ts";
import { AppClient, FakeSession, postJson, sleep, summary } from "./remote-hub-helpers.ts";

let tmp: string;
let hub: Hub | undefined;
const cleanups: (() => void)[] = [];

beforeEach(async () => {
	tmp = mkdtempSync(join(tmpdir(), "phi-remote-hub-draft-"));
	mkdirSync(join(tmp, "home"), { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
	hub = new Hub({
		port: 0,
		binds: ["127.0.0.1"],
		home: join(tmp, "home"),
		hostname: "test-host",
		version: "9.9.9",
		sessionsDir: join(tmp, "sessions"),
		helloTimeoutMs: 300,
		requestTimeoutMs: 400,
		upsertThrottleMs: 20,
		pushDebounceMs: 20,
		pushSender: async () => ({ ok: true, status: 200, drop: false }),
		pushEnabled: () => true,
		log: () => {},
	});
	await hub.start();
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) fn();
	await hub?.stop();
	hub = undefined;
	vi.unstubAllEnvs();
	rmSync(tmp, { recursive: true, force: true });
});

async function pairedApp(): Promise<{ app: AppClient; welcome: any }> {
	const info = await hub!.createPair();
	const paired = await postJson(`http://127.0.0.1:${hub!.port}/v1/pair`, {
		code: info.code,
		deviceName: "Test iPhone",
		platform: "ios",
	});
	const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
	cleanups.push(() => app.close());
	const welcome = await app.hello(paired.body.token);
	return { app, welcome };
}

async function liveSession(patch: Partial<SessionSummary> = { draftSync: true }, id = "s1"): Promise<FakeSession> {
	const s = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => s.close());
	await s.register(summary(id, patch));
	return s;
}

async function subscribe(app: AppClient, s: FakeSession, id: string, state: Record<string, unknown> = {}) {
	app.send({ t: "session.subscribe", id, sessionId: "s1" });
	const req = await s.nextReq("snapshot");
	s.reply(req.id, { items: [], hasMore: false, state: { status: "idle", ...state } });
	return app.messages.next((m) => m.t === "session.snapshot" && m.re === id);
}

const view = (text: string, rev: number, patch: Partial<DraftView> = {}): DraftView => ({
	text,
	rev,
	origin: "tui",
	at: 1000 + rev,
	...patch,
});

const draftEvent = (draft: unknown, sessionId = "s1") => ({
	t: "event",
	sessionId,
	event: { type: "draft", draft },
});

const isDraft = (m: any) => m.t === "session.event" && m.event?.type === "draft";

describe("hub: draft sync", () => {
	it("advertises the draft feature and keeps draftSync on interactive summaries", async () => {
		const { app, welcome } = await pairedApp();
		expect(welcome.host.features).toContain("draft");
		await liveSession({ draftSync: true });
		await liveSession({ draftSync: "yes" as never }, "s2");
		app.send({ t: "sessions.list", id: "l1" });
		const list = await app.messages.next((m) => m.t === "sessions" && m.re === "l1");
		const byId = Object.fromEntries(list.sessions.map((s: SessionSummary) => [s.sessionId, s]));
		expect(byId.s1.draftSync).toBe(true);
		expect(byId.s2.draftSync).toBeUndefined();
	});

	it("forwards session.draft as the draft op with the device id, and acks with applied and the draft", async () => {
		const { app, welcome } = await pairedApp();
		const s = await liveSession();
		app.send({ t: "session.draft", id: "d1", sessionId: "s1", text: "from phone", baseRev: 3, clientRev: 9 });
		const req = await s.nextReq("draft");
		expect(req.args).toEqual({ text: "from phone", baseRev: 3, clientRev: 9, deviceId: welcome.deviceId });
		const applied = view("from phone", 4, { origin: "app", deviceId: welcome.deviceId, clientRev: 9 });
		s.reply(req.id, { applied: true, draft: applied });
		expect(await app.messages.next((m) => m.re === "d1")).toEqual({
			t: "ack",
			re: "d1",
			ok: true,
			applied: true,
			draft: applied,
		});

		// Lost to a terminal keystroke: the ack carries the terminal's draft.
		app.send({ t: "session.draft", id: "d2", sessionId: "s1", text: "late", baseRev: 3, clientRev: 10 });
		const second = await s.nextReq("draft");
		s.reply(second.id, { applied: false, draft: view("terminal", 5) });
		expect(await app.messages.next((m) => m.re === "d2")).toEqual({
			t: "ack",
			re: "d2",
			ok: true,
			applied: false,
			draft: view("terminal", 5),
		});
	});

	it("rejects bad fields and sessions without draft sync with bad_request, without asking the session", async () => {
		const { app } = await pairedApp();
		await liveSession();
		await liveSession({}, "s2");
		const bad = [
			{ sessionId: "s1", baseRev: 0, clientRev: 1 },
			{ sessionId: "s1", text: "x".repeat(DRAFT_MAX_CHARS + 1), baseRev: 0, clientRev: 1 },
			{ sessionId: "s1", text: "x", baseRev: -1, clientRev: 1 },
			{ sessionId: "s1", text: "x", baseRev: 0, clientRev: 1.5 },
			{ sessionId: "s1", text: "x", baseRev: "0", clientRev: 1 },
			{ sessionId: "s2", text: "x", baseRev: 0, clientRev: 1 },
		];
		for (const [index, fields] of bad.entries()) {
			app.send({ t: "session.draft", id: `b${index}`, ...fields });
			expect(await app.messages.next((m) => m.re === `b${index}`)).toMatchObject({
				t: "ack",
				ok: false,
				error: { code: "bad_request" },
			});
		}
		app.send({ t: "session.draft", id: "nf", sessionId: "nope", text: "x", baseRev: 0, clientRev: 1 });
		expect(await app.messages.next((m) => m.re === "nf")).toMatchObject({ ok: false, error: { code: "not_found" } });
	});

	it("answers busy while the session is being transferred", async () => {
		const { app } = await pairedApp();
		await liveSession();
		(hub as unknown as { transfers: Map<string, unknown> }).transfers.set("s1", { device: "devbox" });
		app.send({ t: "session.draft", id: "t1", sessionId: "s1", text: "x", baseRev: 0, clientRev: 1 });
		expect(await app.messages.next((m) => m.re === "t1")).toMatchObject({ ok: false, error: { code: "busy" } });
		(hub as unknown as { transfers: Map<string, unknown> }).transfers.clear();
	});

	it("forwards draft events, sanitized, only to apps subscribed to the session, and never as activity", async () => {
		const { app } = await pairedApp();
		const { app: other } = await pairedApp();
		const s = await liveSession();
		await subscribe(app, s, "sub");
		await app.sync();
		const upserts = app.messages.all.filter((m) => m.t === "session.upsert").length;

		s.send(draftEvent({ ...view("hello", 1), extra: "dropped", deviceId: "not on tui drafts" }));
		const event = await app.messages.next(isDraft);
		expect(event).toEqual({ t: "session.event", sessionId: "s1", event: { type: "draft", draft: view("hello", 1) } });
		// Malformed: dropped.
		s.send(draftEvent({ text: 42, rev: 2, origin: "tui", at: 1 }), draftEvent({ text: "x", rev: -1, origin: "tui" }));
		s.send(draftEvent(view("x".repeat(DRAFT_MAX_CHARS + 1), 3)));
		await sleep(80);
		await app.sync();
		await other.sync();
		expect(app.messages.pending(isDraft)).toEqual([]);
		expect(other.messages.all.filter(isDraft)).toEqual([]);
		expect(app.messages.all.filter((m) => m.t === "session.upsert")).toHaveLength(upserts);
	});

	it("fills a snapshot's missing draft from the last draft event, and prefers the session's own", async () => {
		const { app } = await pairedApp();
		const s = await liveSession();
		s.send(draftEvent(view("typed before subscribing", 7)));
		await sleep(30);
		const filled = await subscribe(app, s, "sub-1");
		expect(filled.state).toEqual({ status: "idle", draft: view("typed before subscribing", 7) });

		const { app: second } = await pairedApp();
		const own = await subscribe(second, s, "sub-2", { draft: view("newer", 8) });
		expect(own.state.draft).toEqual(view("newer", 8));
	});

	it("forgets the draft when the session goes away", async () => {
		const { app } = await pairedApp();
		const first = await liveSession();
		first.send(draftEvent(view("old", 1)));
		await sleep(30);
		first.close();
		await vi.waitFor(() => expect(hub!.status().sessions).toHaveLength(0));
		const again = await liveSession();
		const snapshot = await subscribe(app, again, "sub");
		expect(snapshot.state.draft).toBeUndefined();
	});

	it("passes unknown live events through to subscribed apps (how an older hub carries drafts)", async () => {
		const { app } = await pairedApp();
		const s = await liveSession();
		await subscribe(app, s, "sub");
		const future = { type: "future.thing", value: { nested: [1, 2] } };
		s.send({ t: "event", sessionId: "s1", event: future });
		expect(await app.messages.next((m) => m.t === "session.event" && m.event?.type === "future.thing")).toEqual({
			t: "session.event",
			sessionId: "s1",
			event: future,
		});
	});
});

describe("sanitizeDraft", () => {
	it("keeps known fields of well-formed drafts", () => {
		expect(sanitizeDraft(view("a", 0))).toEqual(view("a", 0));
		expect(
			sanitizeDraft({ text: "b", rev: 2, origin: "app", deviceId: "d1", clientRev: 4, at: 5, tooLong: true }),
		).toEqual({
			text: "b",
			rev: 2,
			origin: "app",
			deviceId: "d1",
			clientRev: 4,
			at: 5,
			tooLong: true,
		});
		expect(sanitizeDraft({ text: "c", rev: 1, origin: "phone", at: 1 })).toBeUndefined();
		expect(sanitizeDraft({ text: "c", rev: 1.5, origin: "tui", at: 1 })).toBeUndefined();
		expect(sanitizeDraft("junk")).toBeUndefined();
	});
});
