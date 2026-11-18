/**
 * Built-in `inline-display` extension: the `inline_display` tool paints a frame (colored ANSI output, or an
 * expo/exact "Contract" terminal app rendered once by `exact-terminal`) natively inline in the session transcript,
 * and can hand the terminal to an interactive one-off TUI.
 *
 * Terminal mode only: the tool is registered when `PI_TUI_MODE` is on, the session is not a nested subagent, and
 * `PHI_INLINE_DISPLAY` is not off. The renderer is registered regardless, so a session resumed without terminal mode
 * still paints the frames stored in its history. See docs/inline-display.md.
 */

import { mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { isTuiMode } from "../../core/tui-mode.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { getShellConfig, getShellEnv } from "../../utils/shell.ts";
import { isNestedSubagent } from "../subagents/index.ts";
import {
	type CaptureResult,
	captureProcess,
	EXACT_TERMINAL_NAME,
	isNormalInteractiveExit,
	MAX_CAPTURE_BYTES,
	resolveExactTerminal,
	runOnTerminal,
} from "./exact.ts";
import {
	frameAvailableWidth,
	INLINE_DISPLAY_TOOL,
	type InlineDisplayDetails,
	type InlineDisplayMode,
	inlineDisplayRenderers,
	TOO_WIDE_PREFIX,
	transcriptWidth,
} from "./render.ts";
import { frameWidth, plainText, repairMissingEscapes, sanitizeAnsi } from "./sanitize.ts";

export { INLINE_DISPLAY_TOOL, type InlineDisplayDetails } from "./render.ts";

export const INLINE_DISPLAY_ENV = "PHI_INLINE_DISPLAY";
const OFF_VALUES = new Set(["0", "false", "off", "no"]);

export const MIN_COLUMNS = 20;
export const MAX_COLUMNS = 240;
/** Rows kept in a frame (details and model text). */
export const MAX_ROWS = 300;
/** Size cap of `details.ansi`. */
export const MAX_DETAILS_BYTES = 64 * 1024;
/** Size cap of the plain frame sent to the model. */
export const MAX_MODEL_TEXT_BYTES = 12 * 1024;
const CONTRACT_TIMEOUT_SECONDS = 10;
const COMMAND_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 600;
/** Extra time past exact-terminal's own `--timeout` before phi kills it. */
const KILL_GRACE_MS = 5000;

/** Whether the tool is offered: terminal mode, not a nested subagent, and not opted out with PHI_INLINE_DISPLAY. */
export function isInlineDisplayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	if (!isTuiMode(env) || isNestedSubagent(env)) return false;
	const raw = env[INLINE_DISPLAY_ENV];
	return raw === undefined || !OFF_VALUES.has(raw.trim().toLowerCase());
}

export const INLINE_DISPLAY_DESCRIPTION =
	"Paint a frame inline in the user's terminal transcript: charts, tables, dashboards, timelines, status boards, " +
	"comparisons, diagrams, colored CLI output. Give exactly one of: `source` (Contract source of an expo/exact " +
	"terminal entry, rendered once by exact-terminal at the user's terminal width), `path` (a .contract file, or a " +
	"file of pre-rendered ANSI text), `command` (a shell command whose colored stdout is the frame), or `ansi` " +
	"(pre-rendered text with SGR colors). Returns the frame as plain text so you can check the layout. Only colors " +
	"and hyperlinks survive; cursor movement and other control sequences are stripped. `interactive: true` " +
	"(Contract only) hands the user's terminal to the app full screen until they quit it, then shows its final frame.";

const PROMPT_GUIDELINES = [
	"Use inline_display when the user asks for something graphical, visual or presentable (a chart, table, dashboard, timeline, status board, comparison, diagram), or when a picture clearly beats prose. Never for plain answers, and never instead of your final message.",
	"Prefer `source` with an exact Contract terminal entry built from data you already gathered: the stock exact-terminal has no data module (no file or network reads at run time), so bake the data into `state` initializers. Use `command` to show an existing colored CLI's output and `ansi` for text you colored yourself. Load the `inline-display` skill for the Contract cheat sheet and templates (examples/*.contract) before writing a Contract.",
	"In `ansi` text every color code needs the real ESC character (`\\u001b` in the JSON string) before its `[…m`. In `command` output size rows to $COLUMNS.",
	"Keep frames under ~40 rows and within the default width; a frame wider than the user's terminal is not shown at all. Read the plain frame the tool returns and fix clipping, wrapping or misaligned columns with another call; on a compile error fix the line it names (the message says how).",
	'Contract gotchas: needs `routes nav` + `home "/"` and one root `component`; no `xs[i]` (use `xs.at(i)`, an option, or `s.slice(i, i + 1)`), no padStart, .repeat or reduce, and max/min take exactly 2 args; lengths only Nch, Nlh, %, auto or 0 (no px/em/calc; grid tracks in fr, not ch); no canvas, svg, video, iframe or picture; refused styles: opacity, font-size, font-family, line-height, letter-spacing, box/text-shadow, background-image and gradients, transform, transition, animation, double borders, outline other than none; do not name shapes Tab or Entry. The host assumes a dark terminal (light-dark(a, b) picks b, unset text is pure white): put color="transparent" on the root so text uses the terminal\'s own foreground.',
	"Use `interactive: true` only when the user wants to click or type in the app; it blocks until they quit it (Ctrl+C).",
];

const Params = Type.Object({
	source: Type.Optional(
		Type.String({
			description:
				'Contract source of an exact terminal entry (`routes nav`, `home "/"`, one root `component`), rendered once with exact-terminal',
		}),
	),
	path: Type.Optional(
		Type.String({
			description:
				"A .contract file to render, or a file of pre-rendered ANSI text (.ans, .txt, ...); relative to the cwd",
		}),
	),
	command: Type.Optional(
		Type.String({ description: "Shell command whose colored stdout is the frame (COLUMNS and FORCE_COLOR are set)" }),
	),
	ansi: Type.Optional(Type.String({ description: "Pre-rendered text with SGR color sequences" })),
	title: Type.Optional(Type.String({ description: "Short caption shown with the frame" })),
	columns: Type.Optional(
		Type.Number({ description: "Layout width, 20-240. Default: the user's terminal width minus 4" }),
	),
	location: Type.Optional(Type.String({ description: 'Contract only: launch location, e.g. "/active"' })),
	interactive: Type.Optional(
		Type.Boolean({
			description:
				"Contract only: hand the user's terminal to the app full screen until they quit it, then show its final frame",
		}),
	),
	timeoutSeconds: Type.Optional(
		Type.Number({ description: "Render timeout in seconds. Default 10 for Contract, 30 for command" }),
	),
});

export interface InlineDisplayParams {
	source?: string;
	path?: string;
	command?: string;
	ansi?: string;
	title?: string;
	columns?: number;
	location?: string;
	interactive?: boolean;
	timeoutSeconds?: number;
}

export type InlineDisplayInput =
	| { mode: "contract"; source: string }
	| { mode: "contract"; file: string }
	| { mode: "file"; file: string }
	| { mode: "command"; command: string }
	| { mode: "ansi"; text: string };

/** Validate that exactly one of `source`, `path`, `command`, `ansi` is given and classify it. */
export function pickInput(params: InlineDisplayParams, cwd: string): InlineDisplayInput {
	const given = (["source", "path", "command", "ansi"] as const).filter((key) => params[key] !== undefined);
	if (given.length !== 1) {
		throw new Error(
			given.length === 0
				? "inline_display needs exactly one of `source`, `path`, `command` or `ansi`; none was given."
				: `inline_display needs exactly one of \`source\`, \`path\`, \`command\` or \`ansi\`; got ${given.map((k) => `\`${k}\``).join(", ")}.`,
		);
	}
	const key = given[0];
	const value = params[key] ?? "";
	if (!value.trim()) throw new Error(`inline_display: \`${key}\` is empty.`);
	let input: InlineDisplayInput;
	if (key === "source") input = { mode: "contract", source: value };
	else if (key === "command") input = { mode: "command", command: value };
	else if (key === "ansi") input = { mode: "ansi", text: value };
	else {
		const file = resolveToCwd(value, cwd);
		input = /\.contract$/i.test(file) ? { mode: "contract", file } : { mode: "file", file };
	}
	// A location is a route path; anything else could be read as an exact-terminal flag.
	if (params.location !== undefined && !params.location.trim().startsWith("/")) {
		throw new Error('inline_display: `location` must be a route path starting with "/", e.g. "/active".');
	}
	if (input.mode !== "contract") {
		if (params.interactive) {
			throw new Error(
				"inline_display: `interactive` works only for Contract apps (`source` or a .contract `path`).",
			);
		}
		if (params.location !== undefined) {
			throw new Error("inline_display: `location` works only for Contract apps (`source` or a .contract `path`).");
		}
	}
	return input;
}

export function clampColumns(columns: number): number {
	return Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, Math.round(columns)));
}

/** The user's terminal width: the transcript width the TUI last painted at, else stdout's columns. */
function terminalColumns(): number | undefined {
	return transcriptWidth() ?? process.stdout.columns ?? undefined;
}

/** Layout width: `columns` when given, else the terminal width (or 100) minus 4, clamped to 20..240. */
export function resolveColumns(columns: number | undefined, terminal: number | undefined = terminalColumns()): number {
	if (columns !== undefined && Number.isFinite(columns)) return clampColumns(columns);
	return clampColumns((terminal && terminal > 0 ? terminal : 100) - 4);
}

function resolveTimeout(seconds: number | undefined, fallback: number): number {
	if (seconds === undefined) return fallback;
	if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("inline_display: `timeoutSeconds` must be positive.");
	return Math.min(seconds, MAX_TIMEOUT_SECONDS);
}

/** Why an interactive handoff is impossible here, or undefined when it is possible. */
function interactiveUnavailable(ctx: ExtensionContext): string | undefined {
	if (!ctx.hasUI || ctx.mode !== "tui") return `no interactive terminal in ${ctx.mode} mode`;
	if (typeof ctx.ui.runInTerminal !== "function") return "this UI cannot hand over the terminal";
	if (!process.stdin.isTTY || !process.stdout.isTTY) return "stdin or stdout is not a terminal";
	return undefined;
}

/** Error text for a failed run: its stderr verbatim (ANSI stripped), after a status line unless it is a compile error. */
function formatFailure(what: string, result: CaptureResult, tempFile?: string): string {
	let stderr = stripAnsi(result.stderr).trim();
	// A compile error names the temp file written for `source`; call it what the model wrote.
	if (tempFile) stderr = stderr.split(tempFile).join("source");
	const status = result.timedOut ? "timed out" : `exited with code ${result.exitCode}`;
	if (!stderr) return `${what} ${status}.`;
	// exact-terminal exits 1 on a compile error, whose `file:line:col [id] message` lines say everything.
	if (what === EXACT_TERMINAL_NAME && result.exitCode === 1 && !result.timedOut) return stderr;
	return `${what} ${status}:\n${stderr}`;
}

interface Rendered {
	raw: string;
	notes: string[];
	layoutColumns?: number;
	interactive?: boolean;
}

async function renderContract(
	input: Extract<InlineDisplayInput, { mode: "contract" }>,
	params: InlineDisplayParams,
	columns: number,
	toolCallId: string,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<Rendered> {
	const binary = resolveExactTerminal(process.env, getAgentDir());
	const timeout = resolveTimeout(params.timeoutSeconds, CONTRACT_TIMEOUT_SECONDS);
	let tempDir: string | undefined;
	let file: string;
	if ("source" in input) {
		// Imports in a .contract resolve relative to the file, so the source needs a real file.
		tempDir = join(tmpdir(), "phi-inline-display", toolCallId.replace(/[^A-Za-z0-9_.-]/g, "_") || "call");
		await mkdir(tempDir, { recursive: true });
		file = join(tempDir, "app.contract");
		await writeFile(file, input.source, "utf8");
	} else {
		file = input.file;
	}
	const location = params.location?.trim() ? [params.location.trim()] : [];
	const notes: string[] = [];
	let interactive = false;
	try {
		// The static frame comes first: it is what the transcript keeps, and it surfaces compile errors before the
		// terminal is handed over. `--print` starts the app fresh, so it is also the frame the app opens with.
		const result = await captureProcess(
			binary,
			[file, ...location, "--print", "--columns", String(columns), "--color=always", "--timeout", String(timeout)],
			{ cwd: dirname(file), env: process.env, timeoutMs: timeout * 1000 + KILL_GRACE_MS, signal },
		);
		if (result.exitCode === 124 && result.stdout.trim()) {
			notes.push(
				`exact-terminal stopped after ${timeout}s before the app settled; this is the frame at that moment.`,
			);
		} else if (result.exitCode !== 0 || result.timedOut) {
			throw new Error(formatFailure(EXACT_TERMINAL_NAME, result, tempDir ? file : undefined));
		}
		if (params.interactive) {
			const reason = interactiveUnavailable(ctx);
			if (reason || !ctx.ui.runInTerminal) {
				notes.push(
					`Interactive mode is not available (${reason ?? "no terminal"}); showed a static frame instead.`,
				);
			} else {
				const code = await ctx.ui.runInTerminal(() =>
					runOnTerminal(binary, [file, ...location, "--timeout", "0"], {
						cwd: dirname(file),
						env: process.env,
						signal,
					}),
				);
				interactive = true;
				notes.push(
					isNormalInteractiveExit(code)
						? "The user ran the app interactively on their terminal; that session has ended. The transcript keeps the static frame below."
						: `The interactive session ended with exit code ${code}. The transcript keeps the static frame below.`,
				);
			}
		}
		return { raw: result.stdout, notes, layoutColumns: columns, interactive };
	} finally {
		if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
}

function shellSettings(ctx: ExtensionContext): { shellPath?: string; prefix?: string } {
	try {
		const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
		return { shellPath: settings.getShellPath(), prefix: settings.getShellCommandPrefix() };
	} catch {
		return {};
	}
}

async function renderCommand(
	command: string,
	params: InlineDisplayParams,
	columns: number,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<Rendered> {
	const timeout = resolveTimeout(params.timeoutSeconds, COMMAND_TIMEOUT_SECONDS);
	const { shellPath, prefix } = shellSettings(ctx);
	const shell = getShellConfig(shellPath);
	const script = prefix ? `${prefix}\n${command}` : command;
	const fromStdin = shell.commandTransport === "stdin";
	const term = process.env.TERM;
	const env = {
		...getShellEnv(),
		COLUMNS: String(columns),
		FORCE_COLOR: "1",
		CLICOLOR_FORCE: "1",
		TERM: term && term !== "dumb" ? term : "xterm-256color",
	};
	const result = await captureProcess(shell.shell, fromStdin ? shell.args : [...shell.args, script], {
		cwd: ctx.cwd,
		env,
		timeoutMs: timeout * 1000,
		signal,
		stdin: fromStdin ? script : undefined,
	});
	if (result.timedOut) throw new Error(`The command timed out after ${timeout}s.`);
	const notes: string[] = [];
	if (!result.stdout.trim()) {
		if (result.exitCode !== 0) throw new Error(formatFailure("The command", result));
		const stderr = stripAnsi(result.stderr).trim();
		throw new Error(`The command printed nothing to stdout.${stderr ? `\nstderr:\n${stderr}` : ""}`);
	}
	if (result.exitCode !== 0) notes.push(`The command exited with code ${result.exitCode}.`);
	if (result.truncated) notes.push("Output past 1 MB was dropped.");
	return { raw: result.stdout, notes, layoutColumns: columns };
}

async function renderFile(file: string): Promise<Rendered> {
	const info = await stat(file).catch(() => undefined);
	if (!info?.isFile()) throw new Error(`inline_display: no such file: ${file}`);
	const handle = await open(file, "r");
	try {
		const buffer = Buffer.alloc(Math.min(info.size, MAX_CAPTURE_BYTES));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const notes = info.size > MAX_CAPTURE_BYTES ? ["The file is larger than 1 MB; only its start is shown."] : [];
		return { raw: buffer.subarray(0, bytesRead).toString("utf8"), notes };
	} finally {
		await handle.close();
	}
}

/** Join rows up to `maxBytes`, reporting how many rows were left out. */
function capRows(rows: readonly string[], maxBytes: number): { kept: string[]; dropped: number } {
	const kept: string[] = [];
	let bytes = 0;
	for (const row of rows) {
		const size = Buffer.byteLength(row, "utf8") + 1;
		if (bytes + size > maxBytes && kept.length > 0) break;
		kept.push(row);
		bytes += size;
	}
	return { kept, dropped: rows.length - kept.length };
}

/**
 * Turn raw output into the tool result: the sanitized frame for the user, its plain text for the model.
 *
 * `available` is the number of columns a frame row gets in the transcript. A wider frame is refused rather than
 * painted with its right edge cut off: a torn frame is worse than none, and the agent re-renders it narrower.
 */
export function buildResult(
	raw: string,
	meta: { mode: InlineDisplayMode; title?: string; notes?: string[]; layoutColumns?: number; interactive?: boolean },
	available: number | undefined = frameAvailableWidth() ?? process.stdout.columns ?? undefined,
): { content: Array<{ type: "text"; text: string }>; details: InlineDisplayDetails } {
	const notes = [...(meta.notes ?? [])];
	if (meta.mode !== "contract") {
		const fixed = repairMissingEscapes(raw);
		if (fixed.repaired > 0) {
			raw = fixed.text;
			notes.push(
				`${fixed.repaired} color codes had no ESC character and would have shown as literal text; phi restored them. Next time put the real ESC (\`\\u001b\`) before each \`[…m\`.`,
			);
		}
	}
	const frame = sanitizeAnsi(raw, { maxRows: MAX_ROWS });
	if (frame.lines.length === 0) {
		throw new Error(`inline_display: nothing to show; the ${meta.mode} produced no visible output.`);
	}
	const { kept, dropped } = capRows(frame.lines, MAX_DETAILS_BYTES);
	const truncated = frame.truncated || dropped > 0;
	const rows = kept.length;
	const cols = frameWidth(kept);
	if (available && cols > available) {
		const widest = kept.reduce((best, row, i) => (frameWidth([row]) > frameWidth([kept[best]]) ? i : best), 0);
		const fix =
			meta.mode === "contract"
				? `Drop \`columns\` (it defaults to the terminal width minus 4) or pass ${available} or less.`
				: meta.mode === "command"
					? `Make the command print at most ${available} columns (it gets COLUMNS; a hard-coded width ignores it), or pass a smaller \`columns\`.`
					: `Shorten every row to at most ${available} visible columns.`;
		throw new Error(
			`${TOO_WIDE_PREFIX} — the frame is ${cols} columns wide and the user's terminal fits ${available}.\n` +
				`${fix} Widest row (${frameWidth([kept[widest]])} cols): ${plainText(kept[widest]).trimEnd()}`,
		);
	}

	if (truncated) notes.push(`The frame was cut to its first ${rows} rows.`);
	const plainRows = kept.map((row) => plainText(row).trimEnd());
	const { kept: modelRows, dropped: modelDropped } = capRows(plainRows, MAX_MODEL_TEXT_BYTES);
	const layout = meta.layoutColumns ? `, laid out at ${meta.layoutColumns} columns` : "";
	let text = `Shown inline to the user (${rows} rows × ${cols} cols${layout}).`;
	if (notes.length) text += ` ${notes.join(" ")}`;
	text += `\n\n${modelRows.join("\n")}`;
	if (modelDropped > 0) text += `\n… ${modelDropped} more rows not included here (the user sees them).`;

	const details: InlineDisplayDetails = { ansi: kept.join("\n"), rows, cols, mode: meta.mode };
	if (meta.title?.trim()) details.title = meta.title.trim();
	if (meta.interactive) details.interactive = true;
	if (truncated) details.truncated = true;
	return { content: [{ type: "text", text }], details };
}

export default function inlineDisplayExtension(pi: ExtensionAPI): void {
	if (isNestedSubagent()) return;

	// Paint stored frames even when the tool itself is not offered (a session resumed without PI_TUI_MODE).
	pi.registerToolRenderer((toolName, next) =>
		toolName === INLINE_DISPLAY_TOOL ? (next() ?? inlineDisplayRenderers) : next(),
	);

	if (!isInlineDisplayEnabled()) return;

	pi.registerTool({
		name: INLINE_DISPLAY_TOOL,
		label: "Inline display",
		description: INLINE_DISPLAY_DESCRIPTION,
		promptSnippet:
			"Show the user a graphical frame inline in the terminal: charts, tables, dashboards (an exact Contract app) or colored CLI output",
		promptGuidelines: PROMPT_GUIDELINES,
		parameters: Params,
		...inlineDisplayRenderers,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const input = pickInput(params, ctx.cwd);
			const columns = resolveColumns(params.columns);
			let rendered: Rendered;
			if (input.mode === "contract")
				rendered = await renderContract(input, params, columns, toolCallId, signal, ctx);
			else if (input.mode === "command") rendered = await renderCommand(input.command, params, columns, signal, ctx);
			else if (input.mode === "file") rendered = await renderFile(input.file);
			else rendered = { raw: input.text, notes: [] };
			return buildResult(rendered.raw, {
				mode: input.mode,
				title: params.title,
				notes: rendered.notes,
				layoutColumns: rendered.layoutColumns,
				interactive: rendered.interactive,
			});
		},
	});
}
