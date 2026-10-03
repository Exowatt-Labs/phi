import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ToolDefinition, ToolRenderContext } from "../src/core/extensions/types.ts";
import { isTuiMode, TUI_MODE_ENV } from "../src/core/tui-mode.ts";
import { loopControlDescription } from "../src/extensions/loop/control-tool.ts";
import workspaceStateExtension from "../src/extensions/workspace-state/index.ts";
import { sessionStateDescription } from "../src/extensions/workspace-state/session-state-tool.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

// The ordering sentence both session_state variants share: the final message and the call go
// in one response, and the call ends the turn.
const SESSION_STATE_ORDERING =
	"Write the final message, then make this the only tool call of that same response: it ends the turn, so " +
	"write nothing after it and never call it mid-work.";

// The exact loop_control wording embedders (P3 Code) shipped against before PI_TUI_MODE
// existed. Pinned verbatim so the default path is provably unchanged, not merely "similar".
const LEGACY_LOOP_CONTROL_DESCRIPTION =
	"Record the bounded loop decision for this iteration. It cannot change loop limits or configuration. " +
	"Call it as your last tool call, immediately before you write the iteration's final message — never after " +
	"it or between its paragraphs; chat UIs fold away any text written before your final tool call.";

// Text pads every line to the render width, so compare on trimmed content only.
const stripAnsi = (lines: string[]): string =>
	lines
		.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd())
		.join("\n")
		.trim();

const loadWorkspaceState = async () => {
	const runtime = createExtensionRuntime();
	runtime.appendEntry = () => {};
	const extension = await loadExtensionFromFactory(
		workspaceStateExtension,
		process.cwd(),
		createEventBus(),
		runtime,
		"<inline:workspace-state>",
	);
	const entry = extension.tools.get("session_state");
	expect(entry).toBeDefined();
	return (entry as { definition: ToolDefinition }).definition;
};

const renderContext = (
	args: Record<string, unknown>,
	overrides: Partial<ToolRenderContext> = {},
): ToolRenderContext => ({
	args,
	toolCallId: "call-1",
	invalidate: () => {},
	lastComponent: undefined,
	state: {},
	cwd: "/tmp/project",
	executionStarted: true,
	argsComplete: true,
	isPartial: false,
	expanded: false,
	display: "minimal",
	showImages: false,
	isError: false,
	...overrides,
});

beforeEach(() => {
	vi.stubEnv("PI_SUBAGENT_ID", undefined);
	vi.stubEnv(TUI_MODE_ENV, undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("isTuiMode", () => {
	it("is off when the variable is unset or not a truthy word", () => {
		expect(isTuiMode({})).toBe(false);
		expect(isTuiMode({ [TUI_MODE_ENV]: "" })).toBe(false);
		expect(isTuiMode({ [TUI_MODE_ENV]: "0" })).toBe(false);
		expect(isTuiMode({ [TUI_MODE_ENV]: "false" })).toBe(false);
		expect(isTuiMode({ [TUI_MODE_ENV]: "p3" })).toBe(false);
	});

	it("accepts the usual truthy spellings, trimmed and case-insensitive", () => {
		for (const value of ["1", "true", "TRUE", "on", " yes "]) {
			expect(isTuiMode({ [TUI_MODE_ENV]: value })).toBe(true);
		}
	});

	it("reads process.env by default", () => {
		vi.stubEnv(TUI_MODE_ENV, "1");
		expect(isTuiMode()).toBe(true);
	});
});

describe("tool descriptions", () => {
	it("keeps the legacy loop_control wording byte-for-byte when off", () => {
		expect(loopControlDescription(false)).toBe(LEGACY_LOOP_CONTROL_DESCRIPTION);
	});

	it("tells the model session_state ends the turn and that `question` goes on a card when off", () => {
		const session = sessionStateDescription(false);
		expect(session).toContain(SESSION_STATE_ORDERING);
		expect(session).toContain("workspace card and the work tracker will show");
		// The old surface sentence told the model only text after its last tool call is shown,
		// which is what made it restate its answer after the tool result.
		expect(session).not.toContain("Chat UIs");
		expect(session).not.toContain("folded away");
	});

	it("tells the model the terminal shows its final text and `question` is metadata when on", () => {
		const session = sessionStateDescription(true);
		expect(session).not.toContain("Chat UIs");
		expect(session).not.toContain("folded away");
		expect(session).toContain("reads your final text in the terminal");
		expect(session).toContain("`question` is metadata");
		expect(session).toContain("repeats the ask from your final message");
		// The parts that are not about the display surface are shared with the default.
		expect(session).toContain(SESSION_STATE_ORDERING);
		expect(session).toContain("Use 'complete' when the work is finished");

		const loop = loopControlDescription(true);
		expect(loop).not.toContain("chat UIs fold away");
		expect(loop).toContain("reads your final text in the terminal");
		expect(loop).toContain("Call it as your last tool call");
	});
});

describe("session_state tool under PI_TUI_MODE", () => {
	it("registers the default description and no custom result renderer when off", async () => {
		const tool = await loadWorkspaceState();
		expect(tool.description).toBe(sessionStateDescription(false));
		expect(tool.renderResult).toBeUndefined();
	});

	it("registers the terminal description and a result renderer when on", async () => {
		vi.stubEnv(TUI_MODE_ENV, "1");
		const tool = await loadWorkspaceState();
		expect(tool.description).toBe(sessionStateDescription(true));
		expect(tool.renderResult).toBeTypeOf("function");
	});

	describe("result renderer", () => {
		beforeEach(() => {
			initTheme("dark");
			vi.stubEnv(TUI_MODE_ENV, "1");
		});

		const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
		const options = (expanded = false) => ({ expanded, display: "minimal" as const, isPartial: false });

		it("prints the awaiting-human question even when collapsed under minimal display", async () => {
			const tool = await loadWorkspaceState();
			const component = tool.renderResult?.(
				result("Session state recorded: awaiting-human — Approve the DNS change?."),
				options(false),
				theme,
				renderContext({ end_state: "awaiting-human", question: "Approve the DNS change?" }),
			);
			expect(component).toBeDefined();
			expect(stripAnsi(component!.render(120))).toBe("Waiting on you: Approve the DNS change?");
		});

		it("names the missing question instead of printing an empty ask", async () => {
			const tool = await loadWorkspaceState();
			const component = tool.renderResult?.(
				result("Session state recorded: awaiting-human (no question given …)."),
				options(false),
				theme,
				renderContext({ end_state: "awaiting-human" }),
			);
			expect(stripAnsi(component!.render(120))).toBe("Waiting on you: (no question given)");
		});

		it("keeps every other state to a quiet one-liner, and shows the raw result when expanded", async () => {
			const tool = await loadWorkspaceState();
			const collapsed = tool.renderResult?.(
				result("Session state recorded: complete."),
				options(false),
				theme,
				renderContext({ end_state: "complete" }),
			);
			expect(stripAnsi(collapsed!.render(120))).toBe("session state: complete");

			const expanded = tool.renderResult?.(
				result("Session state recorded: complete."),
				options(true),
				theme,
				renderContext({ end_state: "complete" }, { expanded: true }),
			);
			expect(stripAnsi(expanded!.render(120))).toBe("Session state recorded: complete.");
		});

		it("shows the error text for a failed call", async () => {
			const tool = await loadWorkspaceState();
			const component = tool.renderResult?.(
				result("Invalid session_state payload: end_state must be one of complete, awaiting-human."),
				options(false),
				theme,
				renderContext({ end_state: "nope" }, { isError: true }),
			);
			expect(stripAnsi(component!.render(200))).toContain("Invalid session_state payload");
		});
	});
});
