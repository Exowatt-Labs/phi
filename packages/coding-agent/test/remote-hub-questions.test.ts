/**
 * phi remote hub, questions: the `questions` welcome feature, `session.answer` forwarding and
 * validation, summary / state sanitizing, and the one "needs your answer" push per new question.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushAlert } from "../src/remote/hub/apns.ts";
import { ControlClient, type HubControlError } from "../src/remote/hub/control.ts";
import { Hub, isOverseenThread, sanitizeQuestions } from "../src/remote/hub/hub.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import type { PendingQuestion, SessionSummary } from "../src/remote/protocol.ts";
import { AppClient, FakeSession, postJson, sleep, summary } from "./remote-hub-helpers.ts";

let tmp: string;
let hub: Hub | undefined;
let pushes: Array<{ alert: PushAlert; payload: Record<string, unknown> }>;
const cleanups: (() => void)[] = [];

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "phi-remote-questions-"));
	mkdirSync(join(tmp, "home"), { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
	pushes = [];
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) fn();
	await hub?.stop();
	hub = undefined;
	rmSync(tmp, { recursive: true, force: true });
});

const question = (id: string, patch: Partial<PendingQuestion> = {}): PendingQuestion => ({
	id,
	kind: "questionnaire",
	title: "Release plan",
	questions: [
		{
			question: "Ship today?",
			header: "Ship",
			options: [{ label: "Yes" }, { label: "No", description: "wait for QA" }],
			multiSelect: false,
			allowOther: true,
		},
		{ question: "Notes?", header: "Notes", options: [], multiSelect: false, allowOther: true },
	],
	askedAt: 1,
	toolCallId: "call-1",
	...patch,
});

async function setup(patch: Partial<SessionSummary> = {}) {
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
		pushDebounceMs: 30,
		pushSender: async (_registration, alert, payload) => {
			pushes.push({ alert, payload });
			return { ok: true, status: 200, drop: false };
		},
		pushEnabled: () => true,
		log: () => {},
	});
	await hub.start();
	const info = await hub.createPair();
	const paired = await postJson(`http://127.0.0.1:${hub.port}/v1/pair`, {
		code: info.code,
		deviceName: "Test iPhone",
		platform: "ios",
	});
	const app = new AppClient(`ws://127.0.0.1:${hub.port}/v1/ws`);
	cleanups.push(() => app.close());
	const welcome = await app.hello(paired.body.token);
	app.send({ t: "push.register", id: "p1", apnsToken: "ab".repeat(32), env: "sandbox", bundleId: "dev.test" });
	await app.messages.next((m) => m.re === "p1");
	const session = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => session.close());
	await session.register(summary("s1", { name: "Fix the build", status: "working", questions: [], ...patch }));
	return { app, session, welcome };
}

async function connectSession(s: SessionSummary): Promise<FakeSession> {
	const session = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => session.close());
	await session.register(s);
	return session;
}

const stateOf = (sessionId: string, status: "working" | "idle", questions: unknown = []) => ({
	t: "event",
	sessionId,
	event: { type: "state", state: { status, questions } },
});

async function failure(promise: Promise<unknown>): Promise<HubControlError> {
	try {
		await promise;
	} catch (error) {
		return error as HubControlError;
	}
	throw new Error("expected the request to fail");
}

const stateWith = (questions: unknown) => ({
	t: "event",
	sessionId: "s1",
	event: { type: "state", state: { status: "working", questions } },
});

describe("hub: questions", () => {
	it("advertises the questions feature", async () => {
		const { welcome } = await setup();
		expect(welcome.host.features).toContain("questions");
	});

	it("forwards session.answer as the answer op and acks", async () => {
		const { app, session } = await setup();
		app.send({
			t: "session.answer",
			id: "a1",
			sessionId: "s1",
			questionId: "k1",
			answers: [{ selected: ["Yes"] }, null],
		});
		const req = await session.nextReq("answer");
		expect(req.args).toEqual({ questionId: "k1", answers: [{ selected: ["Yes"] }, null] });
		session.reply(req.id, {});
		expect(await app.messages.next((m) => m.re === "a1")).toEqual({ t: "ack", re: "a1", ok: true });

		app.send({ t: "session.answer", id: "a2", sessionId: "s1", questionId: "k1", cancel: true });
		const cancel = await session.nextReq("answer");
		expect(cancel.args).toEqual({ questionId: "k1", cancel: true });
		session.send({
			t: "reply",
			re: cancel.id,
			ok: false,
			error: { code: "not_found", message: "question k1 is no longer waiting for an answer" },
		});
		expect(await app.messages.next((m) => m.re === "a2")).toMatchObject({
			t: "ack",
			re: "a2",
			ok: false,
			error: { code: "not_found" },
		});
	});

	it("rejects a malformed answer without asking the session", async () => {
		const { app } = await setup();
		app.send({ t: "session.answer", id: "b1", sessionId: "s1" });
		expect(await app.messages.next((m) => m.re === "b1")).toMatchObject({
			t: "ack",
			ok: false,
			error: { code: "bad_request" },
		});
		app.send({ t: "session.answer", id: "b2", sessionId: "s1", questionId: "k1", answers: "yes" });
		expect(await app.messages.next((m) => m.re === "b2")).toMatchObject({
			t: "ack",
			ok: false,
			error: { code: "bad_request" },
		});
		app.send({ t: "session.answer", id: "b3", sessionId: "nope", questionId: "k1", cancel: true });
		expect(await app.messages.next((m) => m.re === "b3")).toMatchObject({
			t: "ack",
			ok: false,
			error: { code: "not_found" },
		});
	});

	it("keeps the summary's questions in step with state events and pushes once per new question", async () => {
		const { app, session } = await setup();
		session.send(stateWith([question("k1")]));
		const upsert = await app.messages.next(
			(m) => m.t === "session.upsert" && m.session.sessionId === "s1" && m.session.questions?.length === 1,
		);
		expect(upsert.session.questions[0]).toEqual(question("k1"));
		await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 2000 });
		expect(pushes[0].alert).toEqual({
			title: "Fix the build needs your answer",
			body: "Release plan (2 questions)",
		});
		expect(pushes[0].payload).toEqual({ hubId: hub!.hubId, sessionId: "s1" });

		// The same question again (another state event): no second push.
		session.send(stateWith([question("k1")]));
		await sleep(100);
		expect(pushes).toHaveLength(1);

		// Answered in the terminal right away: gone before the debounce, no push.
		session.send(stateWith([question("k1"), question("k2", { kind: "confirm", title: "Delete?" })]));
		session.send(stateWith([question("k1")]));
		await sleep(150);
		expect(pushes).toHaveLength(1);

		// A confirm leads with its title, then its message.
		const confirm = question("k3", {
			kind: "confirm",
			title: "Delete feat/old?",
			toolCallId: undefined,
			questions: [
				{
					question: "It has 3 unmerged commits.",
					header: "Confirm",
					options: [{ label: "Yes" }, { label: "No" }],
					multiSelect: false,
					allowOther: false,
				},
			],
		});
		session.send(stateWith([confirm]));
		await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 2000 });
		expect(pushes[1].alert.body).toBe("Delete feat/old? It has 3 unmerged commits.");
	});

	it("never pushes for an overseer thread, at any depth; its top-level overseer still does", async () => {
		// s1 is thread "api" of overseer ov; t2 is a thread of s1 (a thread that oversees its own).
		const { session } = await setup({ overseer: { sessionId: "ov", name: "boss", thread: "api" } });
		const overseer = await connectSession(summary("ov", { name: "boss", status: "working" }));
		const nested = await connectSession(
			summary("t2", { status: "working", overseer: { sessionId: "s1", thread: "docs" } }),
		);
		session.send(stateWith([question("k1")]));
		session.send(stateOf("s1", "idle", [question("k1")]));
		nested.send(stateOf("t2", "working", [question("k9", { kind: "select" })]));
		nested.send(stateOf("t2", "idle", [question("k9", { kind: "select" })]));
		await sleep(150);
		expect(pushes).toEqual([]);

		overseer.send(stateOf("ov", "idle"));
		await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 2000 });
		expect(pushes[0].payload).toEqual({ hubId: hub!.hubId, sessionId: "ov" });
		overseer.send(stateOf("ov", "working", [question("k1")]));
		await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 2000 });
		expect(pushes[1].alert.title).toBe("boss needs your answer");
	});

	it("decides at push time: an overseer link that arrives after the question or the idle silences it", async () => {
		const { session } = await setup();
		const linked = summary("s1", {
			name: "Fix the build",
			status: "idle",
			questions: [question("k1")],
			overseer: { sessionId: "ov", thread: "api" },
		});
		// Question and idle land while s1 still looks top-level; the link comes inside the debounce.
		session.send(stateWith([question("k1")]));
		session.send(stateOf("s1", "idle", [question("k1")]));
		session.send({ t: "upsert", session: linked });
		await sleep(200);
		expect(pushes).toEqual([]);
		// Later questions and turns of the linked thread stay silent too.
		session.send(stateOf("s1", "working", [question("k1"), question("k2")]));
		session.send(stateOf("s1", "idle", [question("k1"), question("k2")]));
		await sleep(150);
		expect(pushes).toEqual([]);
	});

	it("ctl session.answer forwards the answer op, validates, and refuses subagent threads", async () => {
		const { session } = await setup({ overseer: { sessionId: "ov", thread: "api" } });
		const ctl = await ControlClient.connect();
		cleanups.push(() => ctl.close());

		const answered = ctl.request({
			op: "session.answer",
			sessionId: "s1",
			questionId: "k1",
			answers: [{ selected: ["Yes"] }, null],
		});
		const req = await session.nextReq("answer");
		expect(req.args).toEqual({ questionId: "k1", answers: [{ selected: ["Yes"] }, null] });
		session.reply(req.id, {});
		expect(await answered).toEqual({});

		const cancelled = ctl.request({ op: "session.answer", sessionId: "s1", questionId: "k1", cancel: true });
		const cancel = await session.nextReq("answer");
		expect(cancel.args).toEqual({ questionId: "k1", cancel: true });
		session.send({
			t: "reply",
			re: cancel.id,
			ok: false,
			error: { code: "not_found", message: "question k1 is no longer waiting for an answer" },
		});
		expect(await failure(cancelled)).toMatchObject({ code: "not_found" });

		for (const op of [
			{ op: "session.answer", sessionId: "s1" },
			{ op: "session.answer", sessionId: "s1", questionId: "k1", answers: "yes" },
			{ op: "session.answer", sessionId: "s1", questionId: "k1", cancel: "yes" },
		]) {
			expect((await failure(ctl.request(op as never))).code).toBe("bad_request");
		}
		expect(
			(await failure(ctl.request({ op: "session.answer", sessionId: "nope", questionId: "k1", cancel: true }))).code,
		).toBe("not_found");
		session.send({
			t: "child.upsert",
			session: summary("s1~sa~r1", {
				kind: "subagent",
				parentSessionId: "s1",
				status: "working",
				subagent: { runId: "r1", toolCallId: "t1", index: 0, task: "x", status: "running", startedAt: 1 },
			} as Partial<SessionSummary>),
		});
		await sleep(50);
		const sub = await failure(
			ctl.request({ op: "session.answer", sessionId: "s1~sa~r1", questionId: "k1", cancel: true }),
		);
		expect(sub).toMatchObject({
			code: "bad_request",
			message: "session.answer is not available on a subagent session",
		});
		expect(session.messages.pending((m) => m.t === "req")).toEqual([]);
	});

	it("does not push to a device looking at the session", async () => {
		const { app, session } = await setup();
		app.send({ t: "focus", sessionId: "s1" });
		await app.sync();
		session.send(stateWith([question("k1", { kind: "select", title: undefined })]));
		await sleep(150);
		expect(pushes).toEqual([]);
	});
});

describe("isOverseenThread", () => {
	it("is true only for a non-subagent session linked to another session", () => {
		expect(isOverseenThread(summary("a"))).toBe(false);
		expect(isOverseenThread(summary("a", { overseer: { sessionId: "ov" } }))).toBe(true);
		expect(isOverseenThread(summary("a", { kind: "headless", overseer: { sessionId: "ov" } }))).toBe(true);
		expect(isOverseenThread(summary("a", { overseer: { sessionId: "a" } }))).toBe(false);
		expect(isOverseenThread(summary("a~sa~1", { kind: "subagent", overseer: { sessionId: "ov" } }))).toBe(false);
	});
});

describe("sanitizeQuestions", () => {
	it("keeps well-formed questions and drops the rest", () => {
		expect(sanitizeQuestions(undefined)).toBeUndefined();
		expect(sanitizeQuestions([])).toEqual([]);
		const ok = question("k1");
		const out = sanitizeQuestions([
			ok,
			{ ...ok, id: "k2", kind: "poll" },
			{ ...ok, id: "k3", questions: [] },
			{ ...ok, id: "k4", questions: [{ question: "x", options: [{ label: 3 }] }] },
			"junk",
			{
				id: "k5",
				kind: "input",
				questions: [{ question: "Name?", header: "", options: [], placeholder: "a\nb" }],
				askedAt: 2,
			},
		]);
		expect(out?.map((q) => q.id)).toEqual(["k1", "k5"]);
		expect(out?.[0]).toEqual(ok);
		// A free-text question always takes typed text; a missing header gets one.
		expect(out?.[1].questions[0]).toEqual({
			question: "Name?",
			header: "Question",
			options: [],
			multiSelect: false,
			allowOther: true,
			placeholder: "a b",
		});
	});
});
