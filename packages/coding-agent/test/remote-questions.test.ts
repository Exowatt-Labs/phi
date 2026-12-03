/**
 * phi remote, questions: the process broker (ask / answer / withdraw, answer validation, the
 * terminal-vs-phone race for extension dialogs) and the session bridge's `questions` surface and
 * `answer` op.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import {
	confirmAsk,
	inputAsk,
	parseAnswers,
	RemoteQuestions,
	raceDialog,
	selectAsk,
} from "../src/core/remote-questions.ts";
import { SessionBridge } from "../src/extensions/remote/bridge.ts";
import type { LinkLike } from "../src/extensions/remote/link.ts";
import { questionnaireView, toolItem } from "../src/extensions/remote/transcript.ts";
import type { PendingQuestion, SessionToHub } from "../src/remote/protocol.ts";

type Frame = any;

const form = {
	kind: "questionnaire" as const,
	title: "Setup",
	toolCallId: "call-1",
	questions: [
		{
			question: "Which scope?",
			header: "Scope",
			options: [
				{ label: "Small", description: "one file" },
				{ label: "Large", description: "the package" },
			],
			multiSelect: false,
			allowOther: true,
		},
		{
			question: "Which checks?",
			header: "Checks",
			options: [{ label: "lint" }, { label: "types" }, { label: "tests" }],
			multiSelect: true,
			allowOther: false,
		},
		{ question: "Anything else?", header: "Notes", options: [], multiSelect: false, allowOther: true },
	],
};

function attached(exclusive = false) {
	const broker = new RemoteQuestions(() => 5000);
	const onChange = vi.fn();
	const detach = broker.attach({ exclusive, onChange });
	return { broker, onChange, detach };
}

describe("remote questions broker", () => {
	afterEach(() => vi.useRealTimers());

	it("asks nothing without an owner", () => {
		const broker = new RemoteQuestions();
		expect(broker.ask(form)).toBeUndefined();
		expect(broker.attached).toBe(false);
	});

	it("lists a question with a stable id and settles it with a phone answer", async () => {
		const { broker, onChange } = attached();
		const ticket = broker.ask(form);
		expect(ticket?.id).toBe("k1");
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(broker.list()).toEqual([
			{
				id: "k1",
				kind: "questionnaire",
				title: "Setup",
				questions: form.questions,
				askedAt: 5000,
				toolCallId: "call-1",
			},
		]);
		const result = broker.answer("k1", {
			answers: [{ selected: ["Large"] }, { selected: ["tests", "lint"] }, { selected: [], other: "  thanks  " }],
		});
		expect(result).toEqual({ ok: true });
		expect(await ticket?.reply).toEqual({
			by: "phone",
			cancelled: false,
			// Option order, typed text trimmed like the form.
			answers: [{ selected: ["Large"] }, { selected: ["lint", "tests"] }, { selected: [], other: "thanks" }],
		});
		expect(broker.list()).toEqual([]);
		expect(onChange).toHaveBeenCalledTimes(2);
		// First answer wins: the second finds nothing.
		expect(broker.answer("k1", { answers: [] })).toMatchObject({ ok: false, code: "not_found" });
	});

	it("rejects answers the terminal form could not produce", () => {
		const { broker } = attached();
		broker.ask(form);
		const bad = (answers: unknown) => broker.answer("k1", { answers });
		expect(bad([{ selected: ["Huge"] }])).toMatchObject({
			code: "bad_request",
			message: expect.stringContaining("Huge"),
		});
		expect(bad([{ selected: ["Small", "Large"] }])).toMatchObject({ code: "bad_request" });
		expect(bad([{ selected: ["Small"], other: "mine" }])).toMatchObject({ code: "bad_request" });
		expect(bad([null, { selected: [], other: "x" }])).toMatchObject({ code: "bad_request" });
		expect(bad([{}, {}, {}, {}])).toMatchObject({ code: "bad_request" });
		expect(bad("nope")).toMatchObject({ code: "bad_request" });
		// Still pending after every rejection.
		expect(broker.list()).toHaveLength(1);
	});

	it("cancel keeps the answers given so far; empty entries are unanswered", async () => {
		const { broker } = attached();
		const ticket = broker.ask(form);
		broker.answer("k1", { answers: [{ selected: ["Small"] }, { selected: [] }], cancel: true });
		expect(await ticket?.reply).toEqual({
			by: "phone",
			cancelled: true,
			answers: [{ selected: ["Small"] }, undefined, undefined],
		});
	});

	it("withdraw, abort, timeout and detach take the question off without a phone answer", async () => {
		const { broker, detach } = attached();
		const withdrawn = broker.ask(form);
		withdrawn?.withdraw();
		expect(await withdrawn?.reply).toEqual({ by: "none", reason: "withdrawn" });

		const controller = new AbortController();
		const aborted = broker.ask(form, { signal: controller.signal });
		controller.abort();
		expect(await aborted?.reply).toEqual({ by: "none", reason: "aborted" });

		vi.useFakeTimers();
		const timed = broker.ask(selectAsk("Pick", ["a", "b"]), { timeoutMs: 1000 });
		expect(broker.list()[0].expiresAt).toBe(6000);
		vi.advanceTimersByTime(1000);
		expect(await timed?.reply).toEqual({ by: "none", reason: "timeout" });
		vi.useRealTimers();

		const pending = broker.ask(form);
		detach();
		expect(await pending?.reply).toEqual({ by: "none", reason: "detached" });
		expect(broker.attached).toBe(false);
	});

	it("keeps questions the phone cannot show terminal-only", () => {
		const { broker } = attached();
		expect(broker.ask({ kind: "select", questions: [] })).toBeUndefined();
		const many = Array.from({ length: 101 }, (_, i) => `option ${i}`);
		expect(broker.ask(selectAsk("Pick", many))).toBeUndefined();
		const controller = new AbortController();
		controller.abort();
		expect(broker.ask(form, { signal: controller.signal })).toBeUndefined();
	});

	it("shapes extension dialogs as one-question forms", () => {
		expect(selectAsk("Pick a branch", ["main", "dev", "main"]).questions[0]).toEqual({
			question: "Pick a branch",
			header: "Choose",
			options: [{ label: "main" }, { label: "dev" }],
			multiSelect: false,
			allowOther: false,
		});
		expect(confirmAsk("Delete?", "This removes 3 files")).toMatchObject({
			kind: "confirm",
			title: "Delete?",
			questions: [{ question: "This removes 3 files", options: [{ label: "Yes" }, { label: "No" }] }],
		});
		expect(inputAsk("Branch name", "feat/x").questions[0]).toMatchObject({
			options: [],
			allowOther: true,
			placeholder: "feat/x",
		});
	});

	it("parses select / confirm / input answers", () => {
		const view = (ask: ReturnType<typeof selectAsk>): PendingQuestion => ({ id: "k1", askedAt: 0, ...ask });
		expect(parseAnswers(view(selectAsk("Pick", ["a", "b"])), [{ selected: ["b"] }], false)).toEqual([
			{ selected: ["b"] },
		]);
		expect(parseAnswers(view(selectAsk("Pick", ["a", "b"])), [], false)).toBe("pick one option");
		expect(parseAnswers(view(confirmAsk("Sure?", "")), [], true)).toEqual([undefined]);
		// Input text is kept as typed (the terminal input does not trim), empty included.
		expect(parseAnswers(view(inputAsk("Name")), [{ selected: [], other: " x " }], false)).toEqual([
			{ selected: [], other: " x " },
		]);
		expect(parseAnswers(view(inputAsk("Name")), [{ selected: [], other: "" }], false)).toEqual([
			{ selected: [], other: "" },
		]);
	});
});

describe("raceDialog", () => {
	it("terminal only when nothing is attached", async () => {
		const broker = new RemoteQuestions();
		const local = vi.fn(async () => "a");
		expect(await raceDialog(broker, selectAsk("Pick", ["a"]), undefined, local, () => "phone", undefined)).toBe("a");
		expect(local).toHaveBeenCalledOnce();
	});

	it("a phone answer resolves first and closes the terminal dialog", async () => {
		const { broker } = attached();
		let localSignal: AbortSignal | undefined;
		const local = vi.fn(
			(opts?: { signal?: AbortSignal }) =>
				new Promise<string | undefined>((resolve) => {
					localSignal = opts?.signal;
					opts?.signal?.addEventListener("abort", () => resolve(undefined));
				}),
		);
		const result = raceDialog(
			broker,
			selectAsk("Pick", ["a", "b"]),
			undefined,
			local,
			(answers) => answers[0]?.selected[0],
			undefined,
		);
		expect(broker.list()).toHaveLength(1);
		broker.answer("k1", { answers: [{ selected: ["b"] }] });
		expect(await result).toBe("b");
		expect(localSignal?.aborted).toBe(true);
	});

	it("a terminal answer takes the question off the phone", async () => {
		const { broker } = attached();
		let answer!: (value: boolean) => void;
		const local = () =>
			new Promise<boolean>((resolve) => {
				answer = resolve;
			});
		const result = raceDialog(
			broker,
			confirmAsk("Sure?", ""),
			undefined,
			local,
			(a) => a[0]?.selected[0] === "Yes",
			false,
		);
		expect(broker.list()).toHaveLength(1);
		answer(true);
		expect(await result).toBe(true);
		expect(broker.list()).toEqual([]);
	});

	it("a phone cancel resolves the dialog's cancel value", async () => {
		const { broker } = attached();
		const local = (opts?: { signal?: AbortSignal }) =>
			new Promise<boolean>((resolve) => opts?.signal?.addEventListener("abort", () => resolve(false)));
		const result = raceDialog(broker, confirmAsk("Sure?", ""), undefined, local, () => true, false);
		broker.answer("k1", { cancel: true });
		expect(await result).toBe(false);
	});

	it("exclusive: only the phone answers; the local dialog never opens", async () => {
		const { broker } = attached(true);
		const local = vi.fn(async () => "terminal");
		const result = raceDialog(
			broker,
			inputAsk("Name"),
			undefined,
			local,
			(answers) => answers[0]?.other ?? "",
			undefined,
		);
		broker.answer("k1", { answers: [{ selected: [], other: "phi" }] });
		expect(await result).toBe("phi");
		expect(local).not.toHaveBeenCalled();

		const controller = new AbortController();
		const aborted = raceDialog(broker, inputAsk("Name"), { signal: controller.signal }, local, () => "x", undefined);
		controller.abort();
		expect(await aborted).toBeUndefined();
	});
});

// -------------------------------------------------------------------------------------------
// Transcript: questionnaire tool items
// -------------------------------------------------------------------------------------------

describe("questionnaire tool items", () => {
	const details = {
		status: "finished",
		title: "Setup",
		questions: [
			{ header: "Scope", question: "Which scope?" },
			{ header: "Checks", question: "Which checks?", multiSelect: true },
		],
		answers: [{ selected: ["Small"] }, null],
	};

	it("carries the stored answers on a finished call", () => {
		const item = toolItem({ id: "c1", name: "questionnaire", arguments: {} }, 100, {
			status: "ok",
			content: [{ type: "text", text: "The user answered" }],
			details,
		});
		expect(item.questionnaire).toEqual(details);
	});

	it("omits them while running, on errors, for other tools and for malformed details", () => {
		const call = { id: "c1", name: "questionnaire", arguments: {} };
		expect(toolItem(call, 100, { status: "running", details }).questionnaire).toBeUndefined();
		expect(toolItem(call, 100, { status: "error", details }).questionnaire).toBeUndefined();
		expect(toolItem({ ...call, name: "bash" }, 100, { status: "ok", details }).questionnaire).toBeUndefined();
		expect(questionnaireView({ status: "done", questions: [], answers: [] })).toBeUndefined();
		expect(questionnaireView({ status: "finished", questions: [{ header: 1 }], answers: [] })).toBeUndefined();
		expect(
			questionnaireView({ status: "cancelled", questions: [{ header: "A", question: "?" }], answers: [{ x: 1 }] }),
		).toEqual({ status: "cancelled", questions: [{ header: "A", question: "?" }], answers: [null] });
	});
});

// -------------------------------------------------------------------------------------------
// Bridge
// -------------------------------------------------------------------------------------------

function fakeLink(): LinkLike & { sent: Frame[] } {
	const sent: Frame[] = [];
	return {
		connected: true,
		sent,
		send(frame: SessionToHub) {
			sent.push(JSON.parse(JSON.stringify(frame)));
		},
	};
}

function makeBridge(options: { spawnId?: string; mode?: "tui" | "rpc"; env?: NodeJS.ProcessEnv } = {}) {
	const link = fakeLink();
	const questions = new RemoteQuestions(() => 7000);
	const pi = {
		sendUserMessage: vi.fn(),
		setModel: vi.fn(async () => true),
		setThinkingLevel: vi.fn(),
		getThinkingLevel: () => "off" as const,
		getSessionName: () => undefined,
	};
	const ctx = {
		mode: options.mode ?? "tui",
		cwd: "/tmp/project",
		model: { provider: "faux", id: "faux-1", name: "Faux", reasoning: false },
		sessionManager: {
			getSessionId: () => "session-1",
			getLeafId: () => null,
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
		},
		isIdle: () => true,
		abort: vi.fn(),
		shutdown: vi.fn(),
		getContextUsage: () => undefined,
		modelRegistry: { getAvailable: () => [], find: () => undefined },
	} as unknown as ExtensionContext;
	const bridge = new SessionBridge({
		pi,
		ctx,
		link,
		host: "box",
		shutdown: vi.fn(),
		spawnId: options.spawnId,
		env: options.env ?? {},
		questions,
	});
	bridge.onConnected();
	return { bridge, link, questions };
}

async function request(bridge: SessionBridge, link: ReturnType<typeof fakeLink>, op: string, args: unknown = {}) {
	const id = `r${Math.random()}`;
	bridge.onFrame({ t: "req", id, op, args } as never);
	await vi.waitFor(() => {
		if (!link.sent.some((f) => f.t === "reply" && f.re === id)) throw new Error("no reply yet");
	});
	return link.sent.find((f) => f.t === "reply" && f.re === id);
}

function lastStateQuestions(link: ReturnType<typeof fakeLink>): unknown {
	const states = link.sent.filter((f) => f.t === "event" && f.event.type === "state");
	return states.at(-1)?.event.state.questions;
}

describe("session bridge: questions", () => {
	it("reports questions ([] when none) in the summary and live state", async () => {
		const { link, bridge } = makeBridge();
		expect(link.sent.find((f) => f.t === "register").session.questions).toEqual([]);
		const snapshot = await request(bridge, link, "snapshot", { limit: 10 });
		expect(snapshot.data.state.questions).toEqual([]);
	});

	it("publishes a question at once and answers it from the phone", async () => {
		const { link, bridge, questions } = makeBridge();
		const ticket = questions.ask(form);
		await vi.waitFor(() => expect(lastStateQuestions(link)).toHaveLength(1));
		expect(lastStateQuestions(link)).toEqual([expect.objectContaining({ id: "k1", kind: "questionnaire" })]);

		const reply = await request(bridge, link, "answer", {
			questionId: "k1",
			answers: [{ selected: ["Small"] }, { selected: ["types"] }, null],
		});
		expect(reply).toMatchObject({ ok: true, data: {} });
		expect(await ticket?.reply).toMatchObject({ by: "phone", cancelled: false });
		await vi.waitFor(() => expect(lastStateQuestions(link)).toEqual([]));
	});

	it("answers not_found for a question answered elsewhere and bad_request for a bad answer", async () => {
		const { link, bridge, questions } = makeBridge();
		questions.ask(selectAsk("Pick", ["a", "b"]));
		expect(await request(bridge, link, "answer", { questionId: "k1", answers: [{ selected: ["c"] }] })).toMatchObject(
			{
				ok: false,
				error: { code: "bad_request" },
			},
		);
		expect(await request(bridge, link, "answer", { questionId: "k9", cancel: true })).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
	});

	it("is the exclusive answerer of a headless session the hub spawned, and lets go on dispose", async () => {
		const { bridge, questions } = makeBridge({ spawnId: "spawn-1", mode: "rpc" });
		const ticket = questions.ask(form);
		expect(ticket?.exclusive).toBe(true);
		bridge.dispose();
		expect(await ticket?.reply).toEqual({ by: "none", reason: "detached" });
		expect(questions.attached).toBe(false);
	});

	it("leaves an overseer thread's dialogs alone", () => {
		const { questions } = makeBridge({ spawnId: "spawn-1", mode: "rpc", env: { PHI_OVERSEER_SESSION_ID: "ov-1" } });
		expect(questions.attached).toBe(false);
	});
});
