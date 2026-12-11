/**
 * The questionnaire form in a real TUI with phi's extension UI wiring (dialog stack, widgets, raw terminal input
 * listeners) while the live subagent board is up and re-rendering. Every key goes through the terminal, as in a
 * session, so a listener that takes keys before the focused component shows up here.
 */

import { Container, setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionContext, ExtensionUIContext, ToolDefinition } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { TUI_MODE_ENV } from "../src/core/tui-mode.ts";
import { QuestionnaireForm } from "../src/extensions/questionnaire/form.ts";
import questionnaireExtension, {
	QUESTIONNAIRE_ENV,
	QUESTIONNAIRE_TOOL,
} from "../src/extensions/questionnaire/index.ts";
import { SubagentDashboard } from "../src/extensions/subagents/dashboard.ts";
import { newUsageTotals, type SubagentRunSnapshot } from "../src/extensions/subagents/types.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { WidgetOrder } from "../src/modes/interactive/widget-order.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";
import { toolContext } from "./tool-context.ts";

const KEY = { down: "\x1b[B", enter: "\r", esc: "\x1b", space: " ", tab: "\t" };

function run(id: string): SubagentRunSnapshot {
	return {
		id,
		name: id,
		agentSource: "none",
		task: "work in the background",
		status: "running",
		usage: newUsageTotals(),
		timeline: [],
		timelineDropped: 0,
		finalText: "",
	};
}

/**
 * InteractiveMode's extension UI on a real TUI (the editor slot, the dialog stack, widgets and input listeners),
 * handed to extensions through the extension runner as in a session.
 */
async function createSession() {
	const terminal = new VirtualTerminal(100, 40);
	const ui = new TuiMainScreen(terminal);
	const keybindings = new KeybindingsManager();
	setKeybindings(keybindings);
	const editor = new CustomEditor(ui, defaultEditorTheme, keybindings);
	const submitted: string[] = [];
	editor.onSubmit = (text) => submitted.push(text);
	const state = {
		ui,
		renderer: ui,
		editor,
		defaultEditor: editor,
		keybindings,
		editorContainer: new Container(),
		widgetContainerAbove: new Container(),
		widgetContainerBelow: new Container(),
		extensionDialogs: [],
		extensionTerminalInputSubscriptions: new Set(),
		extensionWidgetsAbove: new Map(),
		extensionWidgetsBelow: new Map(),
		widgetOrder: new WidgetOrder(),
		footerDataProvider: { setExtensionStatus: vi.fn() },
		programStatus: { setBlocked: vi.fn() },
		startupProgressComponent: undefined,
		activeSelectorToken: undefined,
		activeSelectorDispose: undefined,
	};
	const prototype = InteractiveMode.prototype as unknown as Record<string, unknown>;
	const mode = new Proxy(state, {
		get(target, key, receiver) {
			if (key in target) return Reflect.get(target, key, receiver);
			const value = prototype[key as string];
			return typeof value === "function" ? value.bind(receiver) : value;
		},
	}) as typeof state & { createExtensionUIContext(): ExtensionUIContext };
	const runner = new ExtensionRunner(
		[],
		createExtensionRuntime(),
		process.cwd(),
		SessionManager.inMemory(),
		await createInMemoryModelRegistry(AuthStorage.inMemory()),
	);
	runner.setUIContext(mode.createExtensionUIContext(), "tui");
	const uiContext = runner.getUIContext();

	ui.addChild(state.widgetContainerAbove);
	ui.addChild(state.editorContainer);
	ui.addChild(state.widgetContainerBelow);
	state.editorContainer.addChild(editor);
	ui.setFocus(editor);
	ui.start();

	// A second always-updating board above the editor, like an overseer's thread board.
	let tick = 0;
	const churn = () => {
		tick++;
		uiContext.setWidget("thread-board", [`threads · tick ${tick}`]);
	};

	const press = async (...keys: string[]) => {
		for (const key of keys) {
			terminal.sendInput(key);
			churn();
			await Promise.resolve();
		}
	};
	const type = (text: string) => press(...text);
	const focusedForm = () => {
		const focused = ui.getFocusedComponent();
		return focused instanceof QuestionnaireForm ? focused : undefined;
	};
	const screen = () => (focusedForm()?.render(100) ?? []).map(stripAnsi).join("\n");
	return { ui, editor, uiContext, submitted, press, type, focusedForm, screen, churn };
}

async function loadTool(): Promise<ToolDefinition> {
	vi.stubEnv("PI_SUBAGENT_ID", undefined);
	vi.stubEnv(QUESTIONNAIRE_ENV, undefined);
	vi.stubEnv("PHI_REMOTE_SPAWN_ID", undefined);
	vi.stubEnv(TUI_MODE_ENV, "1");
	const extension = await loadExtensionFromFactory(
		questionnaireExtension,
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
		"<inline:questionnaire>",
	);
	const tool = extension.tools.get(QUESTIONNAIRE_TOOL)?.definition as ToolDefinition;
	expect(tool).toBeDefined();
	return tool;
}

/** The tool's result, or "still open" when the form has not finished within a moment. */
async function settled<T>(promise: Promise<T>): Promise<T | "still open"> {
	return Promise.race([promise, new Promise<"still open">((resolve) => setTimeout(() => resolve("still open"), 300))]);
}

const EIGHT = {
	title: "Release plan",
	questions: [
		{
			question: "Which surface first?",
			header: "Scope",
			options: [{ label: "API" }, { label: "UI" }, { label: "CLI" }],
		},
		{ question: "How risky is it?", header: "Risk", options: [{ label: "Low" }, { label: "High" }] },
		{
			question: "Which areas change?",
			header: "Areas",
			multiSelect: true,
			options: [{ label: "Core" }, { label: "TUI" }, { label: "Docs" }],
		},
		{ question: "What is the codename?", header: "Name" },
		{ question: "When does it deploy?", header: "Deploy", options: [{ label: "Now" }, { label: "Later" }] },
		{ question: "Which tests?", header: "Tests", options: [{ label: "Unit" }, { label: "E2E" }] },
		{ question: "Update the docs?", header: "Docs", options: [{ label: "Yes" }, { label: "No" }] },
		{ question: "Anything else?", header: "Notes" },
	],
};

const EIGHT_ANSWERS = [
	{ selected: ["UI"] },
	{ selected: ["High"] },
	{ selected: ["TUI", "Docs"] },
	{ selected: [], other: "phi" },
	{ selected: [], other: "Friday" },
	{ selected: ["Unit"] },
	{ selected: ["Yes"] },
	{ selected: [], other: "none" },
];

describe("questionnaire while the live subagent board is up", () => {
	beforeAll(() => initTheme("dark"));

	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		vi.unstubAllEnvs();
	});

	function liveBoard(uiContext: ExtensionUIContext) {
		const inspected: SubagentRunSnapshot[] = [];
		const dashboard = new SubagentDashboard();
		dashboard.attach(uiContext, (selected) => {
			inspected.push(selected);
		});
		// Two background subagents in flight: the board ticks (re-renders) every 250 ms.
		dashboard.register("bg-1", "parallel", [run("worker-a"), run("worker-b")]);
		cleanups.push(() => dashboard.dispose());
		return { dashboard, inspected };
	}

	it("finishes on Enter at the review screen after eight answers, one of them a typed Other", async () => {
		const tool = await loadTool();
		const session = await createSession();
		cleanups.push(() => session.ui.stop());
		const { dashboard, inspected } = liveBoard(session.uiContext);

		const ctx = toolContext({
			cwd: process.cwd(),
			mode: "tui",
			hasUI: true,
			ui: session.uiContext,
		} as unknown as ExtensionContext);
		const running = tool.execute("call-1", EIGHT, undefined, undefined, ctx);
		await vi.waitFor(() => expect(session.focusedForm()).toBeDefined());
		const step = async (...keys: string[]) => {
			await session.press(...keys);
			dashboard.update();
		};

		await step(KEY.down, KEY.enter); // Scope: UI
		await step("2"); // Risk: High
		await step(KEY.down, KEY.space, KEY.down, KEY.space, KEY.enter); // Areas: TUI + Docs
		await session.type("phi");
		await step(KEY.enter); // Name
		await step(KEY.down, KEY.down, KEY.enter); // Deploy: the "Other…" row
		await session.type("Friday");
		await step(KEY.enter);
		await step(KEY.enter); // Tests: Unit
		await step("1"); // Docs: Yes
		await session.type("none");
		await step(KEY.enter); // Notes

		expect(session.screen()).toContain("Review your answers");
		expect(session.screen()).toMatch(/5 {2}Deploy +Friday/);
		expect(session.focusedForm()?.isEditing()).toBe(false);

		await step(KEY.enter);
		const result = await settled(running);
		expect(result).not.toBe("still open");
		if (result === "still open") return;
		expect((result.content[0] as { text: string }).text).toMatch(/^The user answered the questionnaire\./);
		expect(result.details).toMatchObject({ status: "finished", answers: EIGHT_ANSWERS });
		expect(inspected).toEqual([]);
		expect(session.submitted).toEqual([]);
		expect(session.ui.getFocusedComponent()).toBe(session.editor);
	});

	/** A board row picked with ↓ in the empty editor (the board's own feature), then the form opens. */
	async function pickedRowThenForm(params: object) {
		const tool = await loadTool();
		const session = await createSession();
		cleanups.push(() => session.ui.stop());
		const board = liveBoard(session.uiContext);
		await session.press(KEY.down);
		const ctx = toolContext({
			cwd: process.cwd(),
			mode: "tui",
			hasUI: true,
			ui: session.uiContext,
		} as unknown as ExtensionContext);
		const running = tool.execute("call-2", params, undefined, undefined, ctx);
		await vi.waitFor(() => expect(session.focusedForm()).toBeDefined());
		return { session, running, ...board };
	}

	it("finishes on Enter at the review screen when a board row was picked before the form opened", async () => {
		const { session, running, inspected } = await pickedRowThenForm(EIGHT);

		// Digits, typing and Tab only, so the first Enter of the form is the one on the review screen.
		await session.press("2", "2", "2", "3", KEY.tab); // Scope, Risk, Areas: TUI + Docs
		await session.type("phi");
		await session.press(KEY.tab, "3"); // Name; Deploy: the "Other…" row
		await session.type("Friday");
		await session.press(KEY.tab, "1", "1"); // Tests, Docs
		await session.type("none");
		await session.press(KEY.tab);
		expect(session.screen()).toContain("Review your answers");
		expect(session.screen()).toContain("enter finish  1-9 change an answer  shift+tab back  esc cancel");

		await session.press(KEY.enter);
		const result = await settled(running);
		expect(result).not.toBe("still open");
		if (result === "still open") return;
		expect((result.content[0] as { text: string }).text).toMatch(/^The user answered the questionnaire\./);
		expect(result.details).toMatchObject({ status: "finished", answers: EIGHT_ANSWERS });
		expect(inspected).toEqual([]);

		// Back in the editor, the board still takes Enter for its picked row.
		expect(session.ui.getFocusedComponent()).toBe(session.editor);
		await session.press(KEY.enter);
		expect(inspected.map((selected) => selected.id)).toEqual(["worker-a"]);
		expect(session.submitted).toEqual([]);
	});

	it("keeps Esc and the arrows in the form when a board row was picked before the form opened", async () => {
		const { session, running, inspected } = await pickedRowThenForm({ questions: EIGHT.questions.slice(0, 2) });

		// Esc arms the form's "esc again discards" guard instead of clearing the board's pick.
		await session.press("1", KEY.esc);
		expect(session.screen()).toContain("esc again discards your answers");
		await session.press(KEY.down, KEY.enter);
		expect(session.screen()).toContain("Review your answers");

		await session.press(KEY.enter);
		const result = await settled(running);
		expect(result).not.toBe("still open");
		if (result === "still open") return;
		expect(result.details).toMatchObject({
			status: "finished",
			answers: [{ selected: ["API"] }, { selected: ["High"] }],
		});
		expect(inspected).toEqual([]);
	});
});
