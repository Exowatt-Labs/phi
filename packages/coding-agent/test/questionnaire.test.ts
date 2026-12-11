import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";
import { remoteQuestions } from "../src/core/remote-questions.ts";
import { TUI_MODE_ENV } from "../src/core/tui-mode.ts";
import { QuestionnaireForm, visibleWindow } from "../src/extensions/questionnaire/form.ts";
import questionnaireExtension, {
	buildResult,
	isQuestionnaireEnabled,
	isRemoteHeadless,
	normalizeQuestions,
	prepareQuestionnaireArguments,
	QUESTIONNAIRE_ENV,
	QUESTIONNAIRE_TOOL,
} from "../src/extensions/questionnaire/index.ts";
import { describeCall, questionnaireRenderers, renderAnswers } from "../src/extensions/questionnaire/render.ts";
import type { Question, QuestionnaireDetails, QuestionnaireOutcome } from "../src/extensions/questionnaire/types.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { toolContext } from "./tool-context.ts";

const KEY = {
	up: "\x1b[A",
	down: "\x1b[B",
	right: "\x1b[C",
	left: "\x1b[D",
	enter: "\r",
	esc: "\x1b",
	tab: "\t",
	shiftTab: "\x1b[Z",
	space: " ",
	ctrlC: "\x03",
};

beforeAll(() => initTheme("dark"));

function q(question: string, options: string[] = [], extra: Partial<Question> = {}): Question {
	return {
		question,
		header: extra.header ?? question.split(" ")[0],
		options: options.map((label) => ({ label })),
		multiSelect: false,
		allowOther: true,
		...extra,
	};
}

function makeForm(questions: Question[], rows = 40) {
	let outcome: QuestionnaireOutcome | undefined;
	const form = new QuestionnaireForm(questions, theme, {
		title: "Plan",
		rows: () => rows,
		onDone: (result) => {
			outcome = result;
		},
	});
	form.focused = true;
	const press = (...keys: string[]) => {
		for (const key of keys) form.handleInput(key);
	};
	const type = (text: string) => {
		for (const ch of text) form.handleInput(ch);
	};
	const screen = (width = 80) => form.render(width).map(stripAnsi).join("\n");
	return { form, press, type, screen, outcome: () => outcome };
}

describe("gate", () => {
	it("needs terminal mode, no subagent, and no opt-out", () => {
		expect(isQuestionnaireEnabled({})).toBe(false);
		expect(isQuestionnaireEnabled({ [TUI_MODE_ENV]: "1" })).toBe(true);
		expect(isQuestionnaireEnabled({ [TUI_MODE_ENV]: "1", PI_SUBAGENT_ID: "x" })).toBe(false);
		for (const off of ["0", "false", " OFF ", "no"]) {
			expect(isQuestionnaireEnabled({ [TUI_MODE_ENV]: "1", [QUESTIONNAIRE_ENV]: off })).toBe(false);
		}
	});

	it("is on in a headless session the phi remote hub started for the phone", () => {
		expect(isRemoteHeadless({ PHI_REMOTE_SPAWN_ID: "s1" })).toBe(true);
		expect(isQuestionnaireEnabled({ PHI_REMOTE_SPAWN_ID: "s1" })).toBe(true);
		// An overseer's thread, remote off, a nested subagent, the opt-out: off.
		expect(isQuestionnaireEnabled({ PHI_REMOTE_SPAWN_ID: "s1", PHI_OVERSEER_SESSION_ID: "o" })).toBe(false);
		expect(isQuestionnaireEnabled({ PHI_REMOTE_SPAWN_ID: "s1", PHI_REMOTE: "0" })).toBe(false);
		expect(isQuestionnaireEnabled({ PHI_REMOTE_SPAWN_ID: "s1", PI_SUBAGENT_ID: "x" })).toBe(false);
		expect(isQuestionnaireEnabled({ PHI_REMOTE_SPAWN_ID: "s1", [QUESTIONNAIRE_ENV]: "0" })).toBe(false);
	});
});

async function loadExtension() {
	return loadExtensionFromFactory(
		questionnaireExtension,
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
		"<inline:questionnaire>",
	);
}

describe("registration", () => {
	beforeEach(() => {
		vi.stubEnv("PI_SUBAGENT_ID", undefined);
		vi.stubEnv(QUESTIONNAIRE_ENV, undefined);
		vi.stubEnv("PHI_REMOTE_SPAWN_ID", undefined);
	});

	it("registers the tool and command only in terminal mode, the renderer always", async () => {
		vi.stubEnv(TUI_MODE_ENV, undefined);
		let extension = await loadExtension();
		expect(extension.tools.has(QUESTIONNAIRE_TOOL)).toBe(false);
		expect(extension.commands.has("questionnaire")).toBe(false);
		expect(extension.toolRenderers?.[0](QUESTIONNAIRE_TOOL, () => undefined)).toBe(questionnaireRenderers);
		expect(extension.toolRenderers?.[0]("bash", () => undefined)).toBeUndefined();

		vi.stubEnv(TUI_MODE_ENV, "1");
		extension = await loadExtension();
		expect(extension.tools.has(QUESTIONNAIRE_TOOL)).toBe(true);
		expect(extension.commands.has("questionnaire")).toBe(true);
	});

	it("offers the tool on the phone in a headless session started from it", async () => {
		vi.stubEnv(TUI_MODE_ENV, undefined);
		vi.stubEnv("PHI_OVERSEER_SESSION_ID", undefined);
		vi.stubEnv("PHI_REMOTE", undefined);
		vi.stubEnv("PHI_REMOTE_SPAWN_ID", "spawn-1");
		const extension = await loadExtension();
		const tool = extension.tools.get(QUESTIONNAIRE_TOOL)?.definition as ToolDefinition;
		expect(tool.description).toContain("phi remote app on their phone");
		vi.unstubAllEnvs();
	});
});

describe("arguments", () => {
	it("forgives strings, JSON strings and aliases", () => {
		const prepared = prepareQuestionnaireArguments({
			questions: JSON.stringify([
				"What name?",
				{ prompt: "Which DB?", label: "DB", choices: ["Postgres", { value: "SQLite" }], multiple: true },
			]),
		});
		expect(prepared.questions[0]).toEqual({ question: "What name?" });
		expect(prepared.questions[1]).toMatchObject({
			question: "Which DB?",
			header: "DB",
			multiSelect: true,
			options: [{ label: "Postgres" }, { label: "SQLite" }],
		});
	});

	it("normalizes defaults, trims and dedupes options", () => {
		const [a, b] = normalizeQuestions({
			questions: [
				{ question: " Pick? ", options: [{ label: "A" }, { label: " A " }, { label: "" }, { label: "B" }] },
				{ question: "Name?", multiSelect: true, allowOther: false },
			],
		});
		expect(a).toEqual({
			question: "Pick?",
			header: "Q1",
			options: [{ label: "A" }, { label: "B" }],
			multiSelect: false,
			allowOther: true,
		});
		// Free text: no options, so no multi-select and the field is the answer.
		expect(b).toMatchObject({ header: "Q2", options: [], multiSelect: false, allowOther: true });
		expect(() => normalizeQuestions({ questions: [] })).toThrow(/at least one/);
		expect(() => normalizeQuestions({ questions: [{ question: "  " }] })).toThrow(/question 1 has no text/);
	});
});

describe("form", () => {
	it("single question: pick and done in one key", () => {
		const { press, outcome } = makeForm([q("Which DB?", ["Postgres", "SQLite"])]);
		press(KEY.down, KEY.enter);
		expect(outcome()).toEqual({ status: "finished", answers: [{ selected: ["SQLite"] }] });
	});

	it("quick-picks with digits, skips to the next unanswered question, reviews and finishes", () => {
		const { form, press, screen, outcome } = makeForm([
			q("Scope?", ["API", "UI", "Both"]),
			q("Priority?", ["High", "Low"]),
			q("Docs?", ["Yes", "No"]),
		]);
		press("3");
		expect(form.currentTab()).toBe(1);
		press(KEY.tab, "2"); // skip Priority, answer Docs: wraps back to the unanswered one
		expect(form.currentTab()).toBe(1);
		press("1");
		expect(form.currentTab()).toBe(3);
		expect(screen()).toMatch(/Review your answers/);
		expect(screen()).toMatch(/1 {2}Scope\? +Both/);
		press(KEY.enter);
		expect(outcome()).toEqual({
			status: "finished",
			answers: [{ selected: ["Both"] }, { selected: ["High"] }, { selected: ["No"] }],
		});
	});

	it("multi-select toggles boxes with space and digits; enter moves on", () => {
		const { form, press, screen, outcome } = makeForm([
			q("Platforms?", ["mac", "linux", "windows"], { multiSelect: true }),
			q("Name?"),
		]);
		press(KEY.space, KEY.down, KEY.down, KEY.space, "2", "2");
		expect(screen()).toMatch(/■ mac/);
		expect(screen()).toMatch(/□ linux/);
		press(KEY.enter);
		expect(form.currentTab()).toBe(1);
		press(KEY.shiftTab);
		expect(form.answers()[0]).toEqual({ selected: ["mac", "windows"] });
		press(KEY.ctrlC);
		expect(outcome()?.status).toBe("cancelled");
	});

	it("enter on a multi-select question with nothing checked checks the cursor row", () => {
		const { form, press } = makeForm([q("A?", ["x", "y"], { multiSelect: true }), q("B?", ["z"])]);
		press(KEY.down, KEY.enter);
		expect(form.answers()[0]).toEqual({ selected: ["y"] });
	});

	it("types into Other…; a typed answer replaces a single pick", () => {
		const { form, press, type, screen, outcome } = makeForm([q("Color?", ["red", "blue"]), q("Size?", ["S"])]);
		press("1", KEY.shiftTab);
		expect(form.answers()[0]).toEqual({ selected: ["red"] });
		press("3");
		expect(form.isEditing()).toBe(true);
		type("teal");
		press(KEY.enter);
		expect(form.answers()[0]).toEqual({ selected: [], other: "teal" });
		expect(form.currentTab()).toBe(1);
		press(KEY.shiftTab);
		expect(screen()).toMatch(/● Other: teal/);
		press(KEY.tab, "1", KEY.enter);
		expect(outcome()?.answers).toEqual([{ selected: [], other: "teal" }, { selected: ["S"] }]);
	});

	it("esc leaves Other… without saving; tab saves the draft", () => {
		const { form, press, type } = makeForm([q("Color?", ["red"]), q("Size?", ["S"])]);
		press(KEY.down, KEY.enter);
		type("pink");
		press(KEY.esc);
		expect(form.isEditing()).toBe(false);
		expect(form.answers()[0]).toBeUndefined();
		press(KEY.enter);
		type("green");
		press(KEY.tab);
		expect(form.currentTab()).toBe(1);
		expect(form.answers()[0]).toEqual({ selected: [], other: "green" });
	});

	it("free-text questions take typing right away", () => {
		const { press, type, outcome } = makeForm([q("Release name?")]);
		type("Orion");
		press(KEY.enter);
		expect(outcome()).toEqual({ status: "finished", answers: [{ selected: [], other: "Orion" }] });
	});

	it("enter with an empty free-text field stays put", () => {
		const { form, press } = makeForm([q("Name?"), q("Other?")]);
		press(KEY.enter);
		expect(form.currentTab()).toBe(0);
	});

	it("esc asks again once there are answers; another key keeps them", () => {
		const { press, screen, outcome } = makeForm([q("A?", ["x"]), q("B?", ["y"])]);
		press("1", KEY.esc);
		expect(outcome()).toBeUndefined();
		expect(screen()).toMatch(/esc again discards your answers/);
		press(KEY.down);
		expect(screen()).not.toMatch(/esc again/);
		press(KEY.esc, KEY.esc);
		expect(outcome()).toEqual({ status: "cancelled", answers: [{ selected: ["x"] }, undefined] });
	});

	it("esc on an empty form closes at once", () => {
		const { press, outcome } = makeForm([q("A?", ["x"]), q("B?", ["y"])]);
		press(KEY.esc);
		expect(outcome()?.status).toBe("cancelled");
	});

	it("leaves the text field for the review tab after a typed answer, so enter there finishes", () => {
		for (const save of [KEY.enter, KEY.tab]) {
			const { form, press, type, screen, outcome } = makeForm([q("Color?", ["red"]), q("Name?")]);
			press("2"); // Color: the "Other…" row
			type("teal");
			press(KEY.enter);
			type("Orion");
			press(save);
			expect(form.currentTab()).toBe(2);
			expect(form.isEditing()).toBe(false);
			expect(screen()).toMatch(/Review your answers/);
			press(KEY.enter);
			expect(outcome()).toEqual({
				status: "finished",
				answers: [
					{ selected: [], other: "teal" },
					{ selected: [], other: "Orion" },
				],
			});
		}
	});

	it("finishes with unanswered questions from the review tab", () => {
		const { press, screen, outcome } = makeForm([q("A?", ["x"]), q("B?", ["y"])]);
		press(KEY.left);
		expect(screen()).toMatch(/finish \(2 unanswered\)/);
		expect(screen()).toMatch(/no answer/);
		press("2", "1"); // review → question 2 → pick y → next unanswered is A
		press(KEY.shiftTab, KEY.enter); // A → review (wraps) → finish
		expect(outcome()).toEqual({ status: "finished", answers: [undefined, { selected: ["y"] }] });
	});

	it("abort closes the form as cancelled, once", () => {
		const done = vi.fn();
		const form = new QuestionnaireForm([q("A?", ["x"])], theme, { onDone: done });
		form.abort();
		form.abort();
		form.handleInput("1");
		expect(done).toHaveBeenCalledTimes(1);
		expect(done.mock.calls[0][0]).toEqual({ status: "cancelled", answers: [undefined] });
	});

	it("never paints a row wider than the terminal", () => {
		const long = "a very long option label that keeps going and going past any sane width";
		const questions = Array.from({ length: 14 }, (_, i) =>
			q(`Question number ${i + 1} with quite a lot of words in it, enough to wrap?`, [long, "short"], {
				header: `Header${i + 1}`,
			}),
		);
		questions[0].options[0].description = long;
		const { form, press } = makeForm(questions);
		for (const width of [12, 20, 37, 80, 140]) {
			for (const line of form.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		press(KEY.enter);
		for (const line of form.render(30)) expect(visibleWidth(line)).toBeLessThanOrEqual(30);
	});

	it("falls back to compact tabs when they do not fit", () => {
		const { screen } = makeForm([q("A?", ["x"], { header: "Alpha" }), q("B?", ["y"], { header: "Bravo" })]);
		expect(screen(80)).toMatch(/□ Alpha\s+□ Bravo\s+✓ Finish/);
		expect(screen(24)).toMatch(/□□\s+✓ Finish\s+Alpha/);
	});

	it("scrolls a long option list inside the form", () => {
		const options = Array.from({ length: 40 }, (_, i) => `option ${i + 1}`);
		const { press, screen } = makeForm([q("Pick?", options)], 20);
		expect(screen()).toMatch(/option 1\b/);
		expect(screen()).toMatch(/↓ \d+ more/);
		for (let i = 0; i < 30; i++) press(KEY.down);
		expect(screen()).toMatch(/› {2}option 31|› {3}option 31|option 31/);
		expect(screen()).toMatch(/↑ \d+ more/);
		expect(screen().split("\n").length).toBeLessThanOrEqual(20);
	});
});

describe("visibleWindow", () => {
	it("keeps the cursor visible within the budget", () => {
		expect(visibleWindow([1, 1, 1], 0, 10)).toEqual({ start: 0, end: 3 });
		const window = visibleWindow([1, 1, 1, 1, 1, 1, 1, 1, 1, 1], 9, 5);
		expect(window.end).toBe(10);
		expect(window.end - window.start).toBe(3);
		const tall = visibleWindow([3, 3, 3, 3], 2, 6);
		expect(tall.start).toBeLessThanOrEqual(2);
		expect(tall.end).toBeGreaterThan(2);
	});
});

describe("result", () => {
	const questions = normalizeQuestions({
		questions: [
			{ question: "Scope?", header: "Scope", options: [{ label: "API" }, { label: "UI" }] },
			{
				question: "Targets?",
				header: "Targets",
				options: [{ label: "mac" }, { label: "linux" }],
				multiSelect: true,
			},
			{ question: "Name?", header: "Name" },
		],
	});

	it("lists every answer for the model and keeps details for the transcript", () => {
		const result = buildResult(
			questions,
			{
				status: "finished",
				answers: [{ selected: ["API"] }, { selected: ["mac", "linux"], other: "bsd" }, undefined],
			},
			"Plan",
		);
		const text = result.content[0].text;
		expect(text).toMatch(/finished the questionnaire with 1 of 3 questions unanswered/);
		expect(text).toContain("1. Scope: Scope?\n   → API");
		expect(text).toContain("2. Targets: Targets? (several allowed)\n   → mac; linux; typed: bsd");
		expect(text).toContain("3. Name: Name?\n   → (no answer)");
		expect(result.details).toMatchObject({ status: "finished", title: "Plan" });
		expect(result.details.answers[2]).toBeNull();

		const painted = stripAnsi(renderAnswers(result.details, theme, false));
		expect(painted).toContain("✓ Scope    API");
		expect(painted).toContain("✓ Targets  mac, linux, bsd");
		expect(painted).toContain("– Name     no answer");
	});

	it("says when the user closed the form", () => {
		const none = buildResult(questions, { status: "cancelled", answers: [undefined, undefined, undefined] });
		expect(none.content[0].text).toMatch(/closed the questionnaire without answering/);
		const some = buildResult(questions, {
			status: "cancelled",
			answers: [{ selected: ["UI"] }, undefined, undefined],
		});
		expect(some.content[0].text).toMatch(/before finishing \(1 of 3 answered\)/);
		expect(stripAnsi(renderAnswers(some.details as QuestionnaireDetails, theme, true))).toMatch(
			/^Closed without finishing/,
		);
	});

	it("describes the call", () => {
		expect(describeCall({ questions: [{ question: "a", header: "Scope" }, { question: "b" }] })).toBe(
			"2 questions · Scope, Q2",
		);
		expect(describeCall({ title: "Plan", questions: [{ question: "a" }] })).toBe("Plan · 1 question");
		expect(describeCall(undefined)).toBe("");
	});
});

describe("execute", () => {
	async function loadTool(): Promise<ToolDefinition> {
		vi.stubEnv("PI_SUBAGENT_ID", undefined);
		vi.stubEnv(QUESTIONNAIRE_ENV, undefined);
		vi.stubEnv("PHI_REMOTE_SPAWN_ID", undefined);
		vi.stubEnv(TUI_MODE_ENV, "1");
		const tool = (await loadExtension()).tools.get(QUESTIONNAIRE_TOOL)?.definition as ToolDefinition;
		expect(tool).toBeDefined();
		return tool;
	}

	const params = {
		questions: [{ question: "Scope?", header: "Scope", options: [{ label: "API" }, { label: "UI" }] }],
	};

	it("refuses without the terminal UI", async () => {
		const tool = await loadTool();
		const ctx = toolContext({
			cwd: process.cwd(),
			mode: "print",
			hasUI: false,
			ui: {},
		} as unknown as ExtensionContext);
		await expect(tool.execute("call-1", params, undefined, undefined, ctx)).rejects.toThrow(
			/needs phi's terminal UI.*print mode/,
		);
	});

	it("shows the form and returns the answers", async () => {
		const tool = await loadTool();
		const render = vi.fn();
		const ui = {
			custom: async (factory: (...args: unknown[]) => unknown) =>
				new Promise((resolve) => {
					const tui = { terminal: { rows: 30 }, requestRender: render };
					const form = factory(tui, theme, {}, resolve) as QuestionnaireForm;
					form.handleInput("\x1b[B");
					form.handleInput("\r");
				}),
		};
		const ctx = toolContext({ cwd: process.cwd(), mode: "tui", hasUI: true, ui } as unknown as ExtensionContext);
		const result = await tool.execute("call-2", params, undefined, undefined, ctx);
		expect(result.content[0]).toMatchObject({ type: "text" });
		expect((result.content[0] as { text: string }).text).toContain("1. Scope: Scope?\n   → UI");
		expect(render).toHaveBeenCalled();
	});

	it("closes the form when the call is aborted", async () => {
		const tool = await loadTool();
		const controller = new AbortController();
		const ui = {
			custom: async (factory: (...args: unknown[]) => unknown) =>
				new Promise((resolve) => {
					factory({ terminal: { rows: 30 }, requestRender: () => {} }, theme, {}, resolve);
					controller.abort();
				}),
		};
		const ctx = toolContext({ cwd: process.cwd(), mode: "tui", hasUI: true, ui } as unknown as ExtensionContext);
		const result = await tool.execute("call-3", params, controller.signal, undefined, ctx);
		expect((result.content[0] as { text: string }).text).toMatch(/without answering/);
	});

	it("puts the form on the phone too; a phone answer closes the terminal form", async () => {
		const tool = await loadTool();
		const onChange = vi.fn();
		const detach = remoteQuestions.attach({ exclusive: false, onChange });
		try {
			let closedBy: unknown;
			const ui = {
				custom: async (factory: (...args: unknown[]) => unknown) =>
					new Promise((resolve) => {
						factory({ terminal: { rows: 30 }, requestRender: () => {} }, theme, {}, (outcome: unknown) => {
							closedBy = outcome;
							resolve(outcome);
						});
					}),
			};
			const ctx = toolContext({ cwd: process.cwd(), mode: "tui", hasUI: true, ui } as unknown as ExtensionContext);
			const running = tool.execute("call-4", { ...params, title: "Plan" }, undefined, undefined, ctx);
			await vi.waitFor(() => expect(remoteQuestions.list()).toHaveLength(1));
			const [pending] = remoteQuestions.list();
			expect(pending).toMatchObject({
				kind: "questionnaire",
				title: "Plan",
				toolCallId: "call-4",
				questions: [{ question: "Scope?", header: "Scope", options: [{ label: "API" }, { label: "UI" }] }],
			});
			expect(remoteQuestions.answer(pending.id, { answers: [{ selected: ["UI"] }] })).toEqual({ ok: true });
			const result = await running;
			expect(closedBy).toEqual({ status: "finished", answers: [{ selected: ["UI"] }] });
			expect((result.content[0] as { text: string }).text).toContain("1. Scope: Scope?\n   → UI");
			expect(result.details).toMatchObject({ status: "finished", title: "Plan", answers: [{ selected: ["UI"] }] });
			expect(remoteQuestions.list()).toEqual([]);
		} finally {
			detach();
		}
	});

	it("a terminal answer takes the form off the phone", async () => {
		const tool = await loadTool();
		const detach = remoteQuestions.attach({ exclusive: false, onChange: () => {} });
		try {
			const ui = {
				custom: async (factory: (...args: unknown[]) => unknown) =>
					new Promise((resolve) => {
						const form = factory({ terminal: { rows: 30 }, requestRender: () => {} }, theme, {}, resolve);
						expect(remoteQuestions.list()).toHaveLength(1);
						(form as QuestionnaireForm).handleInput("\r");
					}),
			};
			const ctx = toolContext({ cwd: process.cwd(), mode: "tui", hasUI: true, ui } as unknown as ExtensionContext);
			const result = await tool.execute("call-5", params, undefined, undefined, ctx);
			expect((result.content[0] as { text: string }).text).toContain("→ API");
			expect(remoteQuestions.list()).toEqual([]);
		} finally {
			detach();
		}
	});

	it("headless: the phone alone answers, and a phone cancel keeps what was answered", async () => {
		const tool = await loadTool();
		const detach = remoteQuestions.attach({ exclusive: true, onChange: () => {} });
		try {
			const ctx = toolContext({
				cwd: process.cwd(),
				mode: "rpc",
				hasUI: true,
				ui: {},
			} as unknown as ExtensionContext);
			const two = {
				questions: [...params.questions, { question: "Why?", header: "Why" }],
			};
			const running = tool.execute("call-6", two, undefined, undefined, ctx);
			await vi.waitFor(() => expect(remoteQuestions.list()).toHaveLength(1));
			const [pending] = remoteQuestions.list();
			remoteQuestions.answer(pending.id, { answers: [{ selected: ["API"] }], cancel: true });
			const result = await running;
			expect(result.details).toMatchObject({ status: "cancelled", answers: [{ selected: ["API"] }, null] });
			expect((result.content[0] as { text: string }).text).toMatch(/closed the questionnaire before finishing/);
		} finally {
			detach();
		}
	});
});
