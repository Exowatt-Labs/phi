/**
 * phi remote hub, questions: the `questions` welcome feature, `session.answer` forwarding and
 * validation, summary / state sanitizing, and the one "needs your answer" push per new question.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushAlert } from "../src/remote/hub/apns.ts";
import { Hub, sanitizeQuestions } from "../src/remote/hub/hub.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import type { PendingQuestion } from "../src/remote/protocol.ts";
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

async function setup() {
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
	await session.register(summary("s1", { name: "Fix the build", status: "working", questions: [] }));
	return { app, session, welcome };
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

	it("does not push to a device looking at the session", async () => {
		const { app, session } = await setup();
		app.send({ t: "focus", sessionId: "s1" });
		await app.sync();
		session.send(stateWith([question("k1", { kind: "select", title: undefined })]));
		await sleep(150);
		expect(pushes).toEqual([]);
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
