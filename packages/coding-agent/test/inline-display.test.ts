import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type {
	ExtensionContext,
	ExtensionUIContext,
	ToolDefinition,
	ToolRenderContext,
} from "../src/core/extensions/types.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { TUI_MODE_ENV } from "../src/core/tui-mode.ts";
import {
	agentDirExactTerminal,
	EXACT_TERMINAL_ENV,
	resolveExactTerminal,
} from "../src/extensions/inline-display/exact.ts";
import inlineDisplayExtension, {
	buildResult,
	INLINE_DISPLAY_ENV,
	INLINE_DISPLAY_TOOL,
	type InlineDisplayDetails,
	isAnimatedContract,
	isInlineDisplayEnabled,
	isPhoneInlineMode,
	MAX_ANIMATION_FRAMES,
	pickInput,
	resolveColumns,
} from "../src/extensions/inline-display/index.ts";
import {
	INLINE_INPUT_CHANNEL,
	INLINE_LIVE_CHANNEL,
	INLINE_REMOTE_CHANNEL,
} from "../src/extensions/inline-display/live-channel.ts";
import { ptyAvailable } from "../src/extensions/inline-display/pty.ts";
import { COLLAPSED_MAX_ROWS, inlineDisplayRenderers } from "../src/extensions/inline-display/render.ts";
import { plainText, repairMissingEscapes, sanitizeAnsi } from "../src/extensions/inline-display/sanitize.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { REMOTE_INLINE_ENV } from "../src/remote/protocol.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { toolContext } from "./tool-context.ts";

const ESC = "\x1b";
const lines = (input: string) => sanitizeAnsi(input).lines;
const text = (input: string) => lines(input).join("\n");

describe("sanitizeAnsi", () => {
	it("keeps SGR and OSC 8 hyperlinks", () => {
		const out = text(`${ESC}[1;38;2;1;2;3mbold${ESC}[0m ${ESC}]8;id=1;https://x.dev/a;b${ESC}\\link${ESC}]8;;\x07`);
		expect(out).toBe(
			`${ESC}[1;38;2;1;2;3mbold${ESC}[0m ${ESC}]8;id=1;https://x.dev/a;b${ESC}\\link${ESC}]8;;${ESC}\\`,
		);
		expect(plainText(out)).toBe("bold link");
	});

	it("strips cursor movement, clears, the alternate screen, titles, modes and bells", () => {
		const out = text(
			`${ESC}[?1049h${ESC}[2J${ESC}[H${ESC}[3;5Hhi\x07${ESC}]0;title\x07${ESC}[K${ESC}7${ESC}8${ESC}(B there` +
				`${ESC}[?25l${ESC}[>4;0m${ESC}[>1u${ESC}=${ESC}c${ESC}[2 q${ESC}[?2004h!`,
		);
		expect(out).toBe("hi there!");
	});

	it("strips DCS, APC (kitty graphics), PM and SOS strings, and C1 controls", () => {
		expect(text(`a${ESC}Pq#0;2;0;0;0${ESC}\\b${ESC}_Gf=100;AAAA${ESC}\\c${ESC}^pm${ESC}\\d${ESC}Xsos${ESC}\\e`)).toBe(
			"abcde",
		);
		expect(text("x\u0085y\u009c\u0090dcs\u009cz")).toBe("xyz");
		// 8-bit CSI SGR is kept in its 7-bit form; other 8-bit CSI is dropped.
		expect(text("\u009b31mred\u009b2J")).toBe(`${ESC}[31mred`);
	});

	it("drops an unterminated string sequence to the end of its line only", () => {
		expect(lines(`a${ESC}]0;never ends\nb`)).toEqual(["a", "b"]);
		expect(lines(`a${ESC}[12\nb`)).toEqual(["a", "b"]);
	});

	it("removes control characters, DEL and interlinear annotation characters", () => {
		expect(text("a\x00b\x0ec\x7fd\ufff9e\x01")).toBe("abcde");
	});

	it("expands tabs to 8-column stops measured in visible columns", () => {
		expect(text("a\tb")).toBe(`a${" ".repeat(7)}b`);
		expect(text(`${ESC}[1mab${ESC}[0m\tc`)).toBe(`${ESC}[1mab${ESC}[0m${" ".repeat(6)}c`);
		expect(text("12345678\tx")).toBe(`12345678${" ".repeat(8)}x`);
		expect(text("界\tx")).toBe(`界${" ".repeat(6)}x`);
	});

	it("resolves CR: CRLF is a newline, a bare CR keeps the text written last and the colors set before it", () => {
		expect(lines("one\r\ntwo\r\r\n")).toEqual(["one", "two"]);
		expect(text("10%\r50%\r100%")).toBe("100%");
		expect(text(`${ESC}[32m10%\r100%`)).toBe(`${ESC}[32m100%`);
		expect(text("done\r")).toBe("done");
	});

	it("applies backspace overstrike", () => {
		expect(text("_\bX_\bY")).toBe("XY");
		expect(text("\bA")).toBe("A");
	});

	it("re-opens colors that span a newline, until a full reset", () => {
		expect(lines(`${ESC}[31mone\ntwo${ESC}[0m\nthree`)).toEqual([`${ESC}[31mone`, `${ESC}[31mtwo${ESC}[0m`, "three"]);
		expect(lines(`${ESC}[31m${ESC}[0;1mx\ny`)).toEqual([`${ESC}[31m${ESC}[0;1mx`, `${ESC}[0;1my`]);
	});

	it("drops trailing blank rows and reports truncation only for visible rows past the limit", () => {
		expect(lines("a\n\n  \n")).toEqual(["a"]);
		expect(sanitizeAnsi("a\nb\n\n\n", { maxRows: 2 })).toEqual({ lines: ["a", "b"], truncated: false });
		expect(sanitizeAnsi("a\nb\n\nc", { maxRows: 2 })).toEqual({ lines: ["a", "b"], truncated: true });
		expect(sanitizeAnsi("a\nb\nc", { maxRows: 2 })).toEqual({ lines: ["a", "b"], truncated: true });
		// Spaces on a background are visible: a colored bar is not a blank row.
		const bar = `${ESC}[48;2;43;47;54m    ${ESC}[0m`;
		expect(lines(`a\n${bar}\n${ESC}[38;2;40;41;42m  ${ESC}[0m\n`)).toEqual(["a", bar]);
		expect(lines(`a\n${ESC}[7m  ${ESC}[27m`)).toEqual(["a", `${ESC}[7m  ${ESC}[27m`]);
		expect(lines(`${ESC}[41mred\n`)).toEqual([`${ESC}[41mred`]);
		expect(sanitizeAnsi("   ", { trimTrailingBlank: false }).lines).toEqual(["   "]);
	});
});

describe("pickInput", () => {
	it("requires exactly one of source, path, command, ansi", () => {
		expect(() => pickInput({}, "/w")).toThrow(/exactly one of .*none was given/);
		expect(() => pickInput({ source: "x", ansi: "y" }, "/w")).toThrow(/got `source`, `ansi`/);
		expect(() => pickInput({ command: "  " }, "/w")).toThrow(/`command` is empty/);
	});

	it("classifies each input and resolves paths against the cwd", () => {
		expect(pickInput({ source: "component A" }, "/w")).toEqual({ mode: "contract", source: "component A" });
		expect(pickInput({ path: "apps/board.contract" }, "/w")).toEqual({
			mode: "contract",
			file: "/w/apps/board.contract",
		});
		expect(pickInput({ path: "/tmp/frame.ans" }, "/w")).toEqual({ mode: "file", file: "/tmp/frame.ans" });
		expect(pickInput({ command: "ls --color" }, "/w")).toEqual({ mode: "command", command: "ls --color" });
		expect(pickInput({ ansi: "x" }, "/w")).toEqual({ mode: "ansi", text: "x" });
	});

	it("allows interactive and location only for Contract apps", () => {
		expect(() => pickInput({ command: "top", interactive: true }, "/w")).toThrow(/interactive.*Contract/);
		expect(() => pickInput({ ansi: "x", location: "/a" }, "/w")).toThrow(/location.*Contract/);
		expect(pickInput({ source: "s", interactive: true, location: "/a" }, "/w").mode).toBe("contract");
		expect(() => pickInput({ source: "s", location: "--drive" }, "/w")).toThrow(/must be a route path/);
	});
});

describe("resolveColumns", () => {
	it("defaults to the terminal width minus 4, else 96, clamped to 20..240", () => {
		expect(resolveColumns(undefined, 120)).toBe(116);
		expect(resolveColumns(undefined, undefined)).toBe(96);
		expect(resolveColumns(undefined, 10)).toBe(20);
		expect(resolveColumns(undefined, 500)).toBe(240);
		expect(resolveColumns(80.4, 120)).toBe(80);
		expect(resolveColumns(5, 120)).toBe(20);
	});
});

describe("resolveExactTerminal", () => {
	let root: string;
	const exe = (path: string) => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "#!/bin/sh\n");
		chmodSync(path, 0o755);
		return path;
	};
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "inline-display-bin-"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it.skipIf(process.platform === "win32")("prefers PHI_EXACT_TERMINAL, then the agent dir, then PATH", () => {
		const agentDir = join(root, "agent");
		const onPath = exe(join(root, "path-bin", "exact-terminal"));
		const env = { PATH: `${join(root, "empty")}:relative/dir:${join(root, "path-bin")}` };
		expect(resolveExactTerminal(env, agentDir)).toBe(onPath);
		const installed = exe(agentDirExactTerminal(agentDir));
		expect(installed).toBe(join(agentDir, "inline-display", "bin", "exact-terminal"));
		expect(resolveExactTerminal(env, agentDir)).toBe(installed);
		const override = exe(join(root, "custom", "my-exact"));
		expect(resolveExactTerminal({ ...env, [EXACT_TERMINAL_ENV]: override }, agentDir)).toBe(override);
	});

	it("fails loudly on a bad override and explains how to install when nothing is found", () => {
		const agentDir = join(root, "agent");
		expect(() => resolveExactTerminal({ [EXACT_TERMINAL_ENV]: join(root, "nope") }, agentDir)).toThrow(
			/PHI_EXACT_TERMINAL=.*not an executable file/,
		);
		const missing = () => resolveExactTerminal({ PATH: join(root, "empty") }, agentDir);
		expect(missing).toThrow(/exact-terminal not found/);
		expect(missing).toThrow(/scripts\/install-exact-terminal\.sh \(hub bundle farce\/inline-display\)/);
		expect(missing).toThrow(/PHI_EXACT_TERMINAL/);
		expect(missing).toThrow(/`ansi` and `command` modes work without it/);
	});
});

async function loadExtension() {
	const runtime = createExtensionRuntime();
	return loadExtensionFromFactory(
		inlineDisplayExtension,
		process.cwd(),
		createEventBus(),
		runtime,
		"<inline:inline-display>",
	);
}

describe("registration gate", () => {
	beforeEach(() => {
		vi.stubEnv("PI_SUBAGENT_ID", undefined);
		vi.stubEnv(TUI_MODE_ENV, undefined);
		vi.stubEnv(INLINE_DISPLAY_ENV, undefined);
	});

	it("parses the gate", () => {
		expect(isInlineDisplayEnabled({})).toBe(false);
		expect(isInlineDisplayEnabled({ [TUI_MODE_ENV]: "1" })).toBe(true);
		for (const off of ["0", "false", "OFF", " no "]) {
			expect(isInlineDisplayEnabled({ [TUI_MODE_ENV]: "1", [INLINE_DISPLAY_ENV]: off })).toBe(false);
		}
		expect(isInlineDisplayEnabled({ [TUI_MODE_ENV]: "1", [INLINE_DISPLAY_ENV]: "1" })).toBe(true);
		expect(isInlineDisplayEnabled({ [TUI_MODE_ENV]: "1", PI_SUBAGENT_ID: "child" })).toBe(false);
	});

	it("registers the tool only in terminal mode, but always paints stored frames", async () => {
		let extension = await loadExtension();
		expect(extension.tools.has(INLINE_DISPLAY_TOOL)).toBe(false);
		expect(extension.toolRenderers).toHaveLength(1);
		expect(extension.toolRenderers?.[0](INLINE_DISPLAY_TOOL, () => undefined)).toBe(inlineDisplayRenderers);
		expect(extension.toolRenderers?.[0]("bash", () => undefined)).toBeUndefined();

		vi.stubEnv(TUI_MODE_ENV, "1");
		extension = await loadExtension();
		const tool = extension.tools.get(INLINE_DISPLAY_TOOL)?.definition as ToolDefinition;
		expect(tool).toBeDefined();
		expect(tool.renderShell).toBe("self");
		expect(tool.promptSnippet).toBeTruthy();
		const guidelines = tool.promptGuidelines?.join("\n") ?? "";
		for (const fact of ["inline-display", "xs.at(i)", 'home "/"', "data module", 'color="transparent"']) {
			expect(guidelines).toContain(fact);
		}

		vi.stubEnv(INLINE_DISPLAY_ENV, "0");
		expect((await loadExtension()).tools.has(INLINE_DISPLAY_TOOL)).toBe(false);

		vi.stubEnv(INLINE_DISPLAY_ENV, undefined);
		vi.stubEnv("PI_SUBAGENT_ID", "child-1");
		extension = await loadExtension();
		expect(extension.tools.has(INLINE_DISPLAY_TOOL)).toBe(false);
		expect(extension.toolRenderers ?? []).toHaveLength(0);
	});
});

const BOX = [
	`${ESC}[38;2;95;135;175m╭${"─".repeat(48)}╮${ESC}[0m`,
	`${ESC}[38;2;95;135;175m│${ESC}[0m${" ".repeat(19)}${ESC}[1mHello, world!${ESC}[22m${" ".repeat(16)}${ESC}[38;2;95;135;175m│${ESC}[0m`,
	`${ESC}[38;2;95;135;175m╰${"─".repeat(48)}╯${ESC}[0m`,
].join("\n");

function renderContext(overrides: Partial<ToolRenderContext> = {}): ToolRenderContext {
	return {
		args: {},
		toolCallId: "t1",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/w",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		display: "minimal",
		showImages: false,
		isError: false,
		durationMs: 1,
		outputPad: 1,
		...overrides,
	};
}

describe("renderer", () => {
	beforeAll(() => initTheme("dark"));

	it("paints rows without wrapping: every row cut to the width, one row per frame row, reset at the end", () => {
		const result = buildResult(BOX, { mode: "ansi" }, 200);
		expect(result.details).toMatchObject({ rows: 3, cols: 50, mode: "ansi" });
		const component = inlineDisplayRenderers.renderResult?.(
			result,
			{ expanded: false, display: "minimal", isPartial: false },
			theme,
			renderContext(),
		);
		const wide = component?.render(80) ?? [];
		expect(wide.map(stripAnsi)).toEqual(result.details.ansi.split("\n").map((row) => ` ${plainText(row)}`));
		const narrow = component?.render(30) ?? [];
		// 3 frame rows plus the dim caption saying the frame is cut.
		expect(narrow).toHaveLength(4);
		for (const row of narrow) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(30);
			expect(row.endsWith(`${ESC}[0m`)).toBe(true);
		}
		expect(stripAnsi(narrow[0])).toBe(` ╭${"─".repeat(28)}`);
		expect(stripAnsi(narrow[3])).toBe(" cut to 29 of 50 cols");
	});

	it("shows the frame in the collapsed minimal display of a tool block", () => {
		const result = buildResult(BOX, { mode: "ansi", title: "Greeting" }, 200);
		const fakeTui = { requestRender: () => {} } as unknown as TUI;
		const block = new ToolExecutionComponent(
			INLINE_DISPLAY_TOOL,
			"t1",
			{ ansi: BOX, title: "Greeting" },
			{ display: "minimal" },
			inlineDisplayRenderers,
			fakeTui,
			"/w",
		);
		block.updateResult({ content: result.content, details: result.details, isError: false });
		const rendered = block.render(100).map(stripAnsi);
		expect(rendered.some((row) => row.includes("▣ inline_display Greeting"))).toBe(true);
		expect(rendered.some((row) => row.includes("Hello, world!"))).toBe(true);
		expect(rendered.some((row) => row.includes("╰"))).toBe(true);
	});

	it("caps a long frame while collapsed and shows all of it expanded", () => {
		const rows = Array.from({ length: COLLAPSED_MAX_ROWS + 5 }, (_, i) => `row ${i}`).join("\n");
		const result = buildResult(rows, { mode: "ansi" }, 200);
		const render = (expanded: boolean) =>
			inlineDisplayRenderers
				.renderResult?.(
					result,
					{ expanded, display: "minimal", isPartial: false },
					theme,
					renderContext({ expanded }),
				)
				.render(80)
				.map(stripAnsi) ?? [];
		const collapsed = render(false);
		expect(collapsed).toHaveLength(COLLAPSED_MAX_ROWS + 1);
		expect(collapsed.at(-1)).toContain("5 more rows");
		expect(render(true)).toHaveLength(COLLAPSED_MAX_ROWS + 5);
	});

	it("shows errors in the error style and falls back to the text content without details", () => {
		const error = inlineDisplayRenderers.renderResult?.(
			{
				content: [{ type: "text", text: "source:6:12 [syntax-refused-idiom] Contract has no `xs[i]`" }],
				details: {},
			},
			{ expanded: false, display: "minimal", isPartial: false },
			theme,
			renderContext({ isError: true }),
		);
		const errorRows = error?.render(80) ?? [];
		expect(stripAnsi(errorRows.join("\n"))).toContain("[syntax-refused-idiom]");
		expect(errorRows.join("")).toContain(theme.fg("error", "x").split("x")[0]);

		let tooWide = "";
		try {
			buildResult("x".repeat(120), { mode: "ansi" }, 100);
		} catch (err) {
			tooWide = (err as Error).message;
		}
		const quiet = inlineDisplayRenderers.renderResult?.(
			{ content: [{ type: "text", text: tooWide }], details: {} },
			{ expanded: false, display: "minimal", isPartial: false },
			theme,
			renderContext({ isError: true }),
		);
		const quietRows = quiet?.render(200) ?? [];
		expect(quietRows.map((row) => stripAnsi(row).trimEnd())).toEqual([
			" nothing was shown — the frame is 120 columns wide and the user's terminal fits 100.",
		]);
		expect(quietRows.join("")).not.toContain(theme.fg("error", "x").split("x")[0]);

		const legacy = inlineDisplayRenderers.renderResult?.(
			{
				content: [{ type: "text", text: "Shown inline to the user (1 rows × 5 cols).\n\nhello" }],
				details: undefined,
			},
			{ expanded: false, display: "minimal", isPartial: false },
			theme,
			renderContext(),
		);
		expect((legacy?.render(80) ?? []).map(stripAnsi)).toContain(" hello");
	});
});

describe("repairMissingEscapes", () => {
	it("restores SGR codes whose ESC byte was lost, and textual ESC spellings", () => {
		expect(repairMissingEscapes("[1mBOLD[0m [90mgrey[0m")).toEqual({
			text: `${ESC}[1mBOLD${ESC}[0m ${ESC}[90mgrey${ESC}[0m`,
			repaired: 4,
		});
		expect(repairMissingEscapes("\\x1b[32mok\\033[0m \\e[1mb\\u001b[m").text).toBe(
			`${ESC}[32mok${ESC}[0m ${ESC}[1mb${ESC}[m`,
		);
	});

	it("leaves real escapes and ordinary brackets alone", () => {
		const real = `${ESC}[1mx${ESC}[0m [1m`;
		expect(repairMissingEscapes(real)).toEqual({ text: real, repaired: 0 });
		for (const plain of ["a[0] and m[1]", "[0] m [x]m", "only one [1m here", "size [10m] [20m]"]) {
			expect(repairMissingEscapes(plain)).toEqual({ text: plain, repaired: 0 });
		}
	});

	it("repairs ansi, file and command frames and tells the model, but never Contract output", () => {
		const raw = "[1mCRYSTALLIZE[0m [90m- the robot learns[0m";
		const fixed = buildResult(raw, { mode: "ansi" }, 80);
		expect(fixed.details.ansi).toBe(`${ESC}[1mCRYSTALLIZE${ESC}[0m ${ESC}[90m- the robot learns${ESC}[0m`);
		expect(fixed.details.cols).toBe(30);
		expect(fixed.content[0].text).toMatch(/4 color codes had no ESC character/);
		expect(fixed.content[0].text).toContain("\nCRYSTALLIZE - the robot learns");
		expect(buildResult(raw, { mode: "contract" }, 80).details.ansi).toBe(raw);
	});
});

describe("buildResult", () => {
	it("gives the model the plain frame with its size and notes", () => {
		const result = buildResult(BOX, { mode: "contract", layoutColumns: 96, notes: ["Note."] }, 200);
		const [first, , ...frame] = result.content[0].text.split("\n");
		expect(first).toBe("Shown inline to the user (3 rows × 50 cols, laid out at 96 columns). Note.");
		expect(frame[1]).toBe(`│${" ".repeat(19)}Hello, world!${" ".repeat(16)}│`);
		expect(result.content[0].text).not.toContain(ESC);
	});

	it("refuses a frame wider than the terminal instead of painting it cut, caps size, and rejects empty output", () => {
		expect(() => buildResult(`short\n${"x".repeat(90)}`, { mode: "ansi" }, 80)).toThrow(
			/^inline_display: nothing was shown — the frame is 90 columns wide and the user's terminal fits 80\.\nShorten every row to at most 80 visible columns\. Widest row \(90 cols\): x{90}$/,
		);
		expect(() => buildResult("x".repeat(90), { mode: "command" }, 80)).toThrow(/it gets COLUMNS/);
		expect(buildResult("x".repeat(80), { mode: "ansi" }, 80).details.cols).toBe(80);
		const huge = Array.from({ length: 400 }, (_, i) => `${ESC}[38;2;1;2;3m${"█".repeat(200)} ${i}${ESC}[0m`).join(
			"\n",
		);
		const capped = buildResult(huge, { mode: "command" }, 300);
		expect(capped.details.truncated).toBe(true);
		expect(Buffer.byteLength(capped.details.ansi)).toBeLessThanOrEqual(64 * 1024);
		expect(capped.details.rows).toBe(capped.details.ansi.split("\n").length);
		expect(Buffer.byteLength(capped.content[0].text)).toBeLessThan(13 * 1024);
		expect(capped.content[0].text).toMatch(/more rows not included here/);
		expect(() => buildResult(`${ESC}[2J\n \n`, { mode: "ansi" }, 80)).toThrow(/nothing to show/);
	});
});

function toolCtx(overrides: Record<string, unknown> = {}) {
	return toolContext({
		cwd: process.cwd(),
		mode: "print",
		hasUI: false,
		ui: {},
		isProjectTrusted: () => false,
		...overrides,
	} as unknown as ExtensionContext);
}

async function loadTool(): Promise<ToolDefinition> {
	vi.stubEnv("PI_SUBAGENT_ID", undefined);
	vi.stubEnv(TUI_MODE_ENV, "1");
	vi.stubEnv(INLINE_DISPLAY_ENV, undefined);
	const tool = (await loadExtension()).tools.get(INLINE_DISPLAY_TOOL)?.definition as ToolDefinition;
	expect(tool).toBeDefined();
	return tool;
}

describe("inline_display execute", () => {
	beforeEach(() => {
		vi.spyOn(SettingsManager, "create").mockImplementation(
			() => ({ getShellPath: () => undefined, getShellCommandPrefix: () => undefined }) as never,
		);
	});
	afterEach(() => vi.restoreAllMocks());

	it("shows ansi text and a file", async () => {
		const tool = await loadTool();
		const shown = await tool.execute("c1", { ansi: `${ESC}[32mok${ESC}[0m` }, undefined, undefined, toolCtx());
		expect((shown.details as InlineDisplayDetails).ansi).toBe(`${ESC}[32mok${ESC}[0m`);
		expect(shown.content[0]).toMatchObject({
			type: "text",
			text: expect.stringMatching(/^Shown inline to the user \(1 rows × 2 cols\)/),
		});

		const dir = mkdtempSync(join(tmpdir(), "inline-display-file-"));
		try {
			writeFileSync(join(dir, "frame.ans"), `${ESC}[1mfrom file${ESC}[0m\n`);
			const fromFile = await tool.execute("c2", { path: "frame.ans" }, undefined, undefined, toolCtx({ cwd: dir }));
			expect((fromFile.details as InlineDisplayDetails).mode).toBe("file");
			expect(fromFile.content[0]).toMatchObject({ text: expect.stringContaining("from file") });
			await expect(
				tool.execute("c3", { path: "missing.txt" }, undefined, undefined, toolCtx({ cwd: dir })),
			).rejects.toThrow(/no such file/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"runs a command with COLUMNS and FORCE_COLOR and reports failures",
		async () => {
			const tool = await loadTool();
			const result = await tool.execute(
				"c1",
				{
					command: 'printf "\\033[32m%s %s %s\\033[0m\\n" "$COLUMNS" "$FORCE_COLOR" "$CLICOLOR_FORCE"',
					columns: 72,
				},
				undefined,
				undefined,
				toolCtx(),
			);
			expect((result.details as InlineDisplayDetails).ansi).toBe(`${ESC}[32m72 1 1${ESC}[0m`);
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining("laid out at 72 columns") });

			const noisy = await tool.execute("c2", { command: "echo partial; exit 3" }, undefined, undefined, toolCtx());
			expect(noisy.content[0]).toMatchObject({ text: expect.stringContaining("exited with code 3") });
			await expect(
				tool.execute("c3", { command: "echo broken >&2; exit 4" }, undefined, undefined, toolCtx()),
			).rejects.toThrow(/exited with code 4:\nbroken/);
			await expect(tool.execute("c4", { command: "true" }, undefined, undefined, toolCtx())).rejects.toThrow(
				/printed nothing/,
			);
			await expect(
				tool.execute("c5", { command: "sleep 5", timeoutSeconds: 0.2 }, undefined, undefined, toolCtx()),
			).rejects.toThrow(/timed out after 0.2s/);
		},
	);

	it.skipIf(process.platform === "win32")(
		"renders a static frame, then hands the terminal to an interactive app",
		async () => {
			const tool = await loadTool();
			const dir = mkdtempSync(join(tmpdir(), "inline-display-fake-"));
			const log = join(dir, "calls.log");
			const fake = join(dir, "exact-terminal");
			writeFileSync(
				fake,
				`#!/bin/sh\necho "$*" >> "${log}"\nif grep -q BROKEN "$1"; then echo "$1:1:1 [parse] broken" >&2; exit 1; fi\ncase "$*" in *--print*) printf '\\033[1mfinal frame\\033[0m\\n';; *) exit 130;; esac\n`,
			);
			chmodSync(fake, 0o755);
			vi.stubEnv(EXACT_TERMINAL_ENV, fake);
			const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
			const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
			Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
			const handoffs: string[] = [];
			const ui: Partial<ExtensionUIContext> = {
				runInTerminal: async <T>(run: () => Promise<T>) => {
					handoffs.push("stop");
					try {
						return await run();
					} finally {
						handoffs.push("start");
					}
				},
			};
			try {
				const result = await tool.execute(
					"c1",
					{ source: 'routes nav\n  home "/"\n', interactive: true, location: "/active" },
					undefined,
					undefined,
					toolCtx({ mode: "tui", hasUI: true, ui }),
				);
				expect(handoffs).toEqual(["stop", "start"]);
				const calls = readFileSync(log, "utf8").trim().split("\n");
				expect(calls[0]).toMatch(/app\.contract \/active --print --columns \d+ --color=always --timeout 10$/);
				expect(calls[1]).toMatch(/app\.contract \/active --timeout 0$/);
				expect(result.details).toMatchObject({ interactive: true, mode: "contract" });
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining("that session has ended") });

				// No terminal to hand over: a static frame and a note instead.
				const fallback = await tool.execute(
					"c2",
					{ source: "x", interactive: true },
					undefined,
					undefined,
					toolCtx(),
				);
				expect(fallback.details).not.toHaveProperty("interactive");
				expect(fallback.content[0]).toMatchObject({
					text: expect.stringContaining("Interactive mode is not available"),
				});
				expect(handoffs).toHaveLength(2);

				// A Contract that does not compile fails before the terminal is handed over.
				await expect(
					tool.execute(
						"c3",
						{ source: "BROKEN", interactive: true },
						undefined,
						undefined,
						toolCtx({ mode: "tui", hasUI: true, ui }),
					),
				).rejects.toThrow(/^source:1:1 \[parse\] broken$/);
				expect(handoffs).toHaveLength(2);
			} finally {
				if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
				else delete (process.stdin as { isTTY?: boolean }).isTTY;
				if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
				else delete (process.stdout as { isTTY?: boolean }).isTTY;
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it("tells the model how to install exact-terminal when it is missing", async () => {
		const tool = await loadTool();
		vi.stubEnv(EXACT_TERMINAL_ENV, join(tmpdir(), "definitely-missing-exact-terminal"));
		await expect(tool.execute("c1", { source: "x" }, undefined, undefined, toolCtx())).rejects.toThrow(
			/install-exact-terminal\.sh/,
		);
	});

	const installed = join(homedir(), ".pi", "agent", "inline-display", "bin", "exact-terminal");
	it.skipIf(!existsSync(installed))("renders a real Contract with the installed exact-terminal", async () => {
		const tool = await loadTool();
		vi.stubEnv(EXACT_TERMINAL_ENV, installed);
		const source = [
			"routes nav",
			'  home "/"',
			"",
			"component Tiny",
			"  view",
			'    column color="transparent"',
			'      text "inline-display-ok" color="#82c29a"',
			'      text "second line"',
		].join("\n");
		const result = await tool.execute("real-1", { source, columns: 40 }, undefined, undefined, toolCtx());
		const details = result.details as InlineDisplayDetails;
		expect(details.mode).toBe("contract");
		expect(details.ansi).toContain(`${ESC}[`);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("inline-display-ok\nsecond line") });
		expect(existsSync(join(tmpdir(), "phi-inline-display", "real-1"))).toBe(false);

		const broken = 'routes nav\n  home "/"\n\ncomponent Bad\n  view\n    text xs[0]\n';
		const failure = tool.execute("real-2", { source: broken }, undefined, undefined, toolCtx());
		await expect(failure).rejects.toThrow(/^source:6:\d+ \[syntax-refused-idiom\].*xs\.at\(i\)/s);
		expect(readdirSync(join(tmpdir(), "phi-inline-display")).includes("real-2")).toBe(false);
	});
});

describe("phi remote", () => {
	beforeEach(() => {
		vi.stubEnv("PI_SUBAGENT_ID", undefined);
		vi.stubEnv(TUI_MODE_ENV, undefined);
		vi.stubEnv(INLINE_DISPLAY_ENV, undefined);
		vi.stubEnv(REMOTE_INLINE_ENV, undefined);
		vi.spyOn(SettingsManager, "create").mockImplementation(
			() => ({ getShellPath: () => undefined, getShellCommandPrefix: () => undefined }) as never,
		);
	});
	afterEach(() => vi.restoreAllMocks());

	async function loadWithBus() {
		const bus = createEventBus();
		const extension = await loadExtensionFromFactory(
			inlineDisplayExtension,
			process.cwd(),
			bus,
			createExtensionRuntime(),
			"<inline:inline-display>",
		);
		return { bus, tool: extension.tools.get(INLINE_DISPLAY_TOOL)?.definition as ToolDefinition | undefined };
	}

	it("offers the tool in a headless session started for an inline-capable phone, sized for the phone", async () => {
		expect(isPhoneInlineMode({ [REMOTE_INLINE_ENV]: "1" })).toBe(true);
		expect(isPhoneInlineMode({ [REMOTE_INLINE_ENV]: "1", [TUI_MODE_ENV]: "1" })).toBe(false);
		expect(isInlineDisplayEnabled({ [REMOTE_INLINE_ENV]: "1" })).toBe(true);
		expect(isInlineDisplayEnabled({ [REMOTE_INLINE_ENV]: "1", PI_SUBAGENT_ID: "x" })).toBe(false);
		expect(isInlineDisplayEnabled({ [REMOTE_INLINE_ENV]: "1", [INLINE_DISPLAY_ENV]: "0" })).toBe(false);

		vi.stubEnv(REMOTE_INLINE_ENV, "1");
		const { tool } = await loadWithBus();
		expect(tool?.description).toContain("phone");
		expect(tool?.promptGuidelines?.join("\n")).toContain("56 columns");
		const result = await tool!.execute(
			"c1",
			{ command: 'printf "%s\\n" "$COLUMNS"; printf "%090d\\n" 0' },
			undefined,
			undefined,
			toolCtx(),
		);
		// Laid out at the phone's 56 columns; the phone shows frames up to 100 columns, whatever the host terminal.
		expect(plainText((result.details as InlineDisplayDetails).ansi).split("\n")[0]).toBe("56");
		await expect(tool!.execute("c2", { ansi: "x".repeat(101) }, undefined, undefined, toolCtx())).rejects.toThrow(
			/fits 100/,
		);
	});

	it("knows an animated Contract", () => {
		expect(isAnimatedContract("task tick every(110, step)")).toBe(true);
		expect(isAnimatedContract('text "everyone"')).toBe(false);
	});

	it.skipIf(!ptyAvailable())(
		"runs an interactive app on a pty for the phone, streaming its screen and taking its keys",
		async () => {
			vi.stubEnv(REMOTE_INLINE_ENV, "1");
			const dir = mkdtempSync(join(tmpdir(), "inline-display-phone-"));
			const fake = join(dir, "exact-terminal");
			// --print: the static frame. Otherwise a full-screen app: shows its size, quits on "q".
			writeFileSync(
				fake,
				[
					"#!/bin/sh",
					'case "$*" in *--print*) printf "\\033[1mstatic\\033[0m\\n"; exit 0;; esac',
					"printf '\\033[?1049h\\033[?2026h\\033[2J\\033[1;1H\\033[32mlive %s\\033[0m\\033[?2026l' \"$(stty size)\"",
					"stty raw -echo",
					'while :; do c=$(dd bs=1 count=1 2>/dev/null); [ "$c" = q ] && break; done',
					"printf '\\033[?1049l'",
				].join("\n"),
			);
			chmodSync(fake, 0o755);
			vi.stubEnv(EXACT_TERMINAL_ENV, fake);
			try {
				const { bus, tool } = await loadWithBus();
				// No phone watching: a static frame and a note.
				const offline = await tool!.execute(
					"c0",
					{ source: "x", interactive: true },
					undefined,
					undefined,
					toolCtx(),
				);
				expect(offline.content[0]).toMatchObject({ text: expect.stringContaining("no phone is connected") });

				bus.emit(INLINE_REMOTE_CHANNEL, { watching: true });
				const frames: any[] = [];
				bus.on(INLINE_LIVE_CHANNEL, (event) => {
					frames.push(event);
					const frame = event as { type: string; lines?: string[] };
					if (frame.type === "frame" && frame.lines?.[0].includes("live")) {
						bus.emit(INLINE_INPUT_CHANNEL, { toolCallId: "c1", data: "q" });
					}
				});
				const result = await tool!.execute(
					"c1",
					{ source: "x", interactive: true, title: "Demo" },
					undefined,
					undefined,
					toolCtx(),
				);
				expect(frames[0]).toMatchObject({
					type: "frame",
					toolCallId: "c1",
					cols: 56,
					rows: 28,
					title: "Demo",
					interactive: true,
					sizing: "phone",
				});
				expect(frames[0].lines[0]).toBe(`${ESC}[32mlive 28 56${ESC}[0m`);
				expect(frames.at(-1)).toEqual({ type: "end", toolCallId: "c1" });
				expect(result.details).toMatchObject({ interactive: true, ansi: `${ESC}[1mstatic${ESC}[0m` });
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining("on their phone") });
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.skipIf(!ptyAvailable())(
		"captures the frames of an animated Contract for the phone",
		async () => {
			vi.stubEnv(REMOTE_INLINE_ENV, "1");
			const dir = mkdtempSync(join(tmpdir(), "inline-display-anim-"));
			const fake = join(dir, "exact-terminal");
			writeFileSync(
				fake,
				[
					"#!/bin/sh",
					'case "$*" in *--print*) printf "tick 0\\nsecond\\n"; exit 0;; esac',
					"printf '\\033[?1049h'",
					"i=0; while [ $i -lt 40 ]; do printf '\\033[?2026h\\033[1;1Htick %s\\033[2;1Hsecond\\033[?2026l' $i; i=$((i+1)); sleep 0.06; done",
				].join("\n"),
			);
			chmodSync(fake, 0o755);
			vi.stubEnv(EXACT_TERMINAL_ENV, fake);
			try {
				const { tool } = await loadWithBus();
				const result = await tool!.execute(
					"c1",
					{ source: "task t every(60, step)" },
					undefined,
					undefined,
					toolCtx(),
				);
				const details = result.details as InlineDisplayDetails;
				expect(details.ansi).toBe("tick 0\nsecond");
				expect(details.frames?.length).toBeGreaterThan(5);
				expect(details.frames?.length).toBeLessThanOrEqual(MAX_ANIMATION_FRAMES);
				// The capture samples the screen, so a busy host may miss any tick, the first included: every frame is a
				// whole screen and they are in order, without repeats.
				const screens = (details.frames ?? []).map((frame) => frame.split("\n").slice(0, 2));
				for (const screen of screens) expect(screen).toEqual([expect.stringMatching(/^tick \d+$/), "second"]);
				const ticks = screens.map(([tick]) => Number(tick.slice("tick ".length)));
				expect(ticks).toEqual([...new Set(ticks)].sort((a, b) => a - b));
				expect(details.frameMs).toBeGreaterThanOrEqual(50);
				expect(details.frameMs).toBeLessThan(400);
				// The model's text does not carry the animation.
				expect(JSON.stringify(result.content)).not.toContain("tick 1");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		20_000,
	);
});
