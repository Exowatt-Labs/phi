import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ToolDefinition, ToolRenderContext } from "../src/core/extensions/types.ts";
import { isTuiMode, TUI_MODE_ENV } from "../src/core/tui-mode.ts";
import { loopControlDescription } from "../src/extensions/loop/control-tool.ts";
import workspaceStateExtension from "../src/extensions/workspace-state/index.ts";
import { sessionStateDescription } from "../src/extensions/workspace-state/session-state-tool.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

// The exact wording embedders (P3 Code) shipped against before PI_TUI_MODE existed. Pinned
// verbatim so the default path is provably unchanged, not merely "similar".
const LEGACY_SESSION_STATE_DESCRIPTION =
	"Record how this turn ends, when you are handing control back to the human. " +
	"Call it as your last tool call, immediately before you write the final message — never after it or " +
	"between its paragraphs, and not mid-work. Chat UIs show only the text that follows your final tool call; " +
	"anything written before it is folded away as work. " +
	"Use end_state 'awaiting-human' with `question` set to the exact decision you need whenever your final " +
	"message asks the human to decide, choose, approve, or answer something — that question is what their " +
	"workspace card and the work tracker will show, so write it as one self-contained sentence. " +
	"Use 'complete' when the work is finished and nothing is asked of them, 'mid-work' when work is still in " +
	"flight and you intend to continue, and 'blocked-approval' when you are stopped waiting for permission " +
	"you cannot grant yourself. Add `open_items` for follow-ups you flagged but did not file anywhere, and " +
	"`feads_epic` for the session's tracking epic id. Recording state changes nothing about the session; when " +
	"you do not call it, phi classifies your final message instead, which is less accurate than telling it.";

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
	it("keeps the legacy session_state and loop_control wording byte-for-byte when off", () => {
		expect(sessionStateDescription(false)).toBe(LEGACY_SESSION_STATE_DESCRIPTION);
		expect(loopControlDescription(false)).toBe(LEGACY_LOOP_CONTROL_DESCRIPTION);
	});

	it("tells the model the terminal shows its final text and `question` is metadata when on", () => {
		const session = sessionStateDescription(true);
		expect(session).not.toContain("Chat UIs");
		expect(session).not.toContain("folded away");
		expect(session).toContain("reads your final text in the terminal");
		expect(session).toContain("`question` is metadata");
		expect(session).toContain("repeats the ask from your final message");
		// The parts that are not about the display surface are shared with the default.
		expect(session).toContain("Call it as your last tool call, immediately before you write the final message");
		expect(session).toContain("Use 'complete' when the work is finished");

		const loop = loopControlDescription(true);
		expect(loop).not.toContain("chat UIs fold away");
		expect(loop).toContain("reads your final text in the terminal");
		expect(loop).toContain("Call it as your last tool call");
	});
});

describe("session_state tool under PI_TUI_MODE", () => {
	it("registers the legacy description and no custom result renderer when off", async () => {
		const tool = await loadWorkspaceState();
		expect(tool.description).toBe(LEGACY_SESSION_STATE_DESCRIPTION);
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
