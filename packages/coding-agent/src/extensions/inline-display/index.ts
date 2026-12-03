/**
 * Built-in `inline-display` extension: the `inline_display` tool paints a frame (colored ANSI output, or an
 * expo/exact "Contract" terminal app rendered once by `exact-terminal`) natively inline in the session transcript,
 * and can hand the terminal to an interactive one-off TUI.
 *
 * Terminal mode only: the tool is registered when `PI_TUI_MODE` is on, the session is not a nested subagent, and
 * `PHI_INLINE_DISPLAY` is not off. The renderer is registered regardless, so a session resumed without terminal mode
 * still paints the frames stored in its history. See docs/inline-display.md.
 *
 * phi remote (docs/remote-protocol.md, "Inline displays"): a headless session the hub started for a phone that
 * understands inline displays (`PHI_REMOTE_INLINE=1`) also offers the tool and renders for the phone only. While a
 * hub with the `inline` feature is connected, an interactive app runs on a pseudo-terminal whose screen is streamed
 * to the phone (and takes the phone's keys), and an animated Contract is captured as a few frames the phone plays.
 */

import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import { resolveToCwd } from "../../core/tools/path-utils.ts";
import { isTuiMode } from "../../core/tui-mode.ts";
import {
	INLINE_MAX_ROWS,
	INLINE_MIN_ROWS,
	INLINE_PHONE_COLUMNS,
	INLINE_PHONE_ROWS,
	REMOTE_INLINE_ENV,
} from "../../remote/protocol.ts";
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
	INLINE_INPUT_CHANNEL,
	INLINE_LIVE_CHANNEL,
	INLINE_REMOTE_CHANNEL,
	type InlineLiveEvent,
	isInlineInputEvent,
	isInlineRemoteEvent,
} from "./live-channel.ts";
import { LiveApp, type LiveAppOptions, ptyAvailable } from "./pty.ts";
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
import type { VtScreen } from "./vt.ts";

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
/** Widest frame a phone-only session shows; a wider one is unreadable at the font size that fits a phone. */
export const PHONE_MAX_COLUMNS = 100;
/** A phone-only interactive app is stopped after this long. */
const PHONE_INTERACTIVE_MAX_MS = 30 * 60 * 1000;
/** Animation capture: at most this many frames, this long, sampled at most this often. */
export const MAX_ANIMATION_FRAMES = 24;
const ANIMATION_CAPTURE_MS = 3000;
const ANIMATION_SAMPLE_MS = 50;
/** Size cap of all animation frames together. */
export const MAX_ANIMATION_BYTES = 128 * 1024;

/** Whether the tool is offered: terminal mode, not a nested subagent, and not opted out with PHI_INLINE_DISPLAY. */
export function isInlineDisplayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	if ((!isTuiMode(env) && !isPhoneInlineMode(env)) || isNestedSubagent(env)) return false;
	const raw = env[INLINE_DISPLAY_ENV];
	return raw === undefined || !OFF_VALUES.has(raw.trim().toLowerCase());
}

/** A headless session phi remote started for a phone that shows inline displays: frames are for the phone only. */
export function isPhoneInlineMode(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isTuiMode(env) && env[REMOTE_INLINE_ENV] === "1";
}

/** A Contract with a timer task (`every(ms, action)`) keeps changing after its first frame. */
export function isAnimatedContract(source: string): boolean {
	return /\bevery\s*\(/.test(source);
}

export const INLINE_DISPLAY_DESCRIPTION =
	"Paint a frame inline in the user's terminal transcript: charts, tables, dashboards, timelines, status boards, " +
	"comparisons, diagrams, colored CLI output. Give exactly one of: `source` (Contract source of an expo/exact " +
	"terminal entry, rendered once by exact-terminal at the user's terminal width), `path` (a .contract file, or a " +
	"file of pre-rendered ANSI text), `command` (a shell command whose colored stdout is the frame), or `ansi` " +
	"(pre-rendered text with SGR colors). Returns the frame as plain text so you can check the layout. Only colors " +
	"and hyperlinks survive; cursor movement and other control sequences are stripped. `interactive: true` " +
	"(Contract only) hands the user's terminal to the app full screen until they quit it, then shows its final frame.";

/** The description in a phone-only session (`isPhoneInlineMode`). */
export const PHONE_INLINE_DISPLAY_DESCRIPTION =
	"Paint a frame inline in the transcript the user reads in the phi remote app on their phone: charts, tables, " +
	"dashboards, timelines, status boards, comparisons, diagrams, colored CLI output. Give exactly one of: `source` " +
	"(Contract source of an expo/exact terminal entry, rendered once by exact-terminal), `path` (a .contract file, or " +
	"a file of pre-rendered ANSI text), `command` (a shell command whose colored stdout is the frame), or `ansi` " +
	`(pre-rendered text with SGR colors). Frames are laid out ${INLINE_PHONE_COLUMNS} columns wide by default to fit a phone. ` +
	"Returns the frame as plain text so you can check the layout. Only colors and hyperlinks survive. " +
	"`interactive: true` (Contract only) runs the app live on the phone, which sends it keys, until the user quits it " +
	"(Ctrl+C), then shows its first frame.";

const PROMPT_GUIDELINES = [
	"Use inline_display when the user asks for something graphical, visual or presentable (a chart, table, dashboard, timeline, status board, comparison, diagram), or when a picture clearly beats prose. Never for plain answers, and never instead of your final message.",
	"Prefer `source` with an exact Contract terminal entry built from data you already gathered: the stock exact-terminal has no data module (no file or network reads at run time), so bake the data into `state` initializers. Use `command` to show an existing colored CLI's output and `ansi` for text you colored yourself. Load the `inline-display` skill for the Contract cheat sheet and templates (examples/*.contract) before writing a Contract.",
	"In `ansi` text every color code needs the real ESC character (`\\u001b` in the JSON string) before its `[…m`. In `command` output size rows to $COLUMNS.",
	"Keep frames under ~40 rows and within the default width; a frame wider than the user's terminal is not shown at all. Read the plain frame the tool returns and fix clipping, wrapping or misaligned columns with another call; on a compile error fix the line it names (the message says how).",
	'Contract gotchas: needs `routes nav` + `home "/"` and one root `component`; no `xs[i]` (use `xs.at(i)`, an option, or `s.slice(i, i + 1)`), no padStart, .repeat or reduce, and max/min take exactly 2 args; lengths only Nch, Nlh, %, auto or 0 (no px/em/calc; grid tracks in fr, not ch); no canvas, svg, video, iframe or picture; refused styles: opacity, font-size, font-family, line-height, letter-spacing, box/text-shadow, background-image and gradients, transform, transition, animation, double borders, outline other than none; do not name shapes Tab or Entry. The host assumes a dark terminal (light-dark(a, b) picks b, unset text is pure white): put color="transparent" on the root so text uses the terminal\'s own foreground.',
	"Use `interactive: true` only when the user wants to click or type in the app; it blocks until they quit it (Ctrl+C).",
];

/** Guidelines in a phone-only session: the same, with the phone's width. */
const PHONE_PROMPT_GUIDELINES = PROMPT_GUIDELINES.map((line) =>
	line.startsWith("Keep frames under")
		? `Keep frames under ~40 rows and at the default ${INLINE_PHONE_COLUMNS} columns: the user reads them on a phone, and a frame wider than ${PHONE_MAX_COLUMNS} columns is not shown. Read the plain frame the tool returns and fix clipping, wrapping or misaligned columns with another call; on a compile error fix the line it names (the message says how).`
		: line,
);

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
	animation?: { frames: string[]; frameMs: number };
}

/** How a render reaches phi remote (see the module comment). */
export interface LiveHooks {
	/** A hub that streams live displays is connected: a phone may be watching. */
	watching(): boolean;
	/** A phone-only session (`isPhoneInlineMode`). */
	phone: boolean;
	/** Run an app on a pty and stream its screen as display `toolCallId` until it exits. */
	start(
		toolCallId: string,
		options: Omit<LiveAppOptions, "onFrame">,
		meta: { title?: string; sizing: "terminal" | "phone" },
	): LiveApp;
}

/** Environment of an app on a pty no real terminal is behind: a 24-bit color xterm, sized by the pty only. */
function ptyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = { ...env, TERM: "xterm-256color", COLORTERM: "truecolor" };
	delete out.COLUMNS;
	delete out.LINES;
	return out;
}

/**
 * Frames of an animated Contract: run it on a pty of the static frame's size for up to ~3 s or 24 distinct frames,
 * then quit it. Frames are SGR-only rows joined by "\n", all `rows` tall. Undefined when it did not change.
 */
export async function captureAnimation(
	binary: string,
	args: string[],
	options: { cwd: string; cols: number; rows: number; signal?: AbortSignal; captureMs?: number },
): Promise<{ frames: string[]; frameMs: number } | undefined> {
	const frames: string[] = [];
	const times: number[] = [];
	let bytes = 0;
	let app: LiveApp | undefined;
	const onFrame = (screen: VtScreen) => {
		const frame = sanitizeAnsi(screen.frameRows().join("\n"), { trimTrailingBlank: false }).lines.join("\n");
		if (frame === frames.at(-1) || !plainText(frame).trim()) return;
		const size = Buffer.byteLength(frame, "utf8");
		if (frames.length >= MAX_ANIMATION_FRAMES || bytes + size > MAX_ANIMATION_BYTES) {
			app?.stop();
			return;
		}
		frames.push(frame);
		times.push(Date.now());
		bytes += size;
		if (frames.length >= MAX_ANIMATION_FRAMES) app?.stop();
	};
	app = new LiveApp({
		command: binary,
		args,
		cwd: options.cwd,
		env: ptyEnv(process.env),
		cols: options.cols,
		rows: options.rows,
		signal: options.signal,
		frameIntervalMs: ANIMATION_SAMPLE_MS,
		maxMs: options.captureMs ?? ANIMATION_CAPTURE_MS,
		onFrame,
	});
	await app.exited;
	if (frames.length < 2) return undefined;
	const gaps = times
		.slice(1)
		.map((time, i) => time - times[i])
		.sort((a, b) => a - b);
	const median = gaps[Math.floor(gaps.length / 2)] ?? 100;
	return { frames, frameMs: Math.min(1000, Math.max(50, Math.round(median))) };
}

async function renderContract(
	input: Extract<InlineDisplayInput, { mode: "contract" }>,
	params: InlineDisplayParams,
	columns: number,
	toolCallId: string,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
	live: LiveHooks,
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
		const runArgs = [file, ...location, "--timeout", "0"];
		const title = params.title?.trim() || undefined;
		let animation: Rendered["animation"];
		if (params.interactive && live.phone) {
			const reason = !ptyAvailable()
				? "no pseudo-terminal on this machine"
				: !live.watching()
					? "no phone is connected"
					: undefined;
			if (reason) {
				notes.push(`Interactive mode is not available (${reason}); showed a static frame instead.`);
			} else {
				const app = live.start(
					toolCallId,
					{
						command: binary,
						args: runArgs,
						cwd: dirname(file),
						env: ptyEnv(process.env),
						cols: columns,
						rows: INLINE_PHONE_ROWS,
						signal,
						maxMs: PHONE_INTERACTIVE_MAX_MS,
					},
					{ title, sizing: "phone" },
				);
				const code = await app.exited;
				if (signal?.aborted) throw new Error("aborted");
				interactive = true;
				notes.push(
					isNormalInteractiveExit(code)
						? "The user ran the app interactively on their phone; that session has ended. The transcript keeps the static frame below."
						: `The interactive session ended with exit code ${code}. The transcript keeps the static frame below.`,
				);
			}
		} else if (params.interactive) {
			const reason = interactiveUnavailable(ctx);
			if (reason || !ctx.ui.runInTerminal) {
				notes.push(
					`Interactive mode is not available (${reason ?? "no terminal"}); showed a static frame instead.`,
				);
			} else {
				// A phone may be watching: run the app through a pty so its screen also streams there. Otherwise hand
				// the terminal over directly, as before phi remote knew about inline displays.
				const proxied = live.watching() && ptyAvailable();
				const code = await ctx.ui.runInTerminal(() =>
					proxied
						? live.start(
								toolCallId,
								{
									command: binary,
									args: runArgs,
									cwd: dirname(file),
									env: process.env,
									cols: process.stdout.columns || 80,
									rows: process.stdout.rows || 24,
									terminal: true,
									signal,
								},
								{ title, sizing: "terminal" },
							).exited
						: runOnTerminal(binary, runArgs, { cwd: dirname(file), env: process.env, signal }),
				);
				if (signal?.aborted) throw new Error("aborted");
				interactive = true;
				notes.push(
					isNormalInteractiveExit(code)
						? "The user ran the app interactively on their terminal; that session has ended. The transcript keeps the static frame below."
						: `The interactive session ended with exit code ${code}. The transcript keeps the static frame below.`,
				);
			}
		} else if ((live.phone || live.watching()) && ptyAvailable()) {
			const contract = "source" in input ? input.source : await readFile(file, "utf8").catch(() => "");
			const printedRows = sanitizeAnsi(result.stdout).lines.length;
			if (isAnimatedContract(contract) && printedRows > 0) {
				animation = await captureAnimation(binary, runArgs, {
					cwd: dirname(file),
					cols: columns,
					rows: Math.min(INLINE_MAX_ROWS, Math.max(INLINE_MIN_ROWS, printedRows)),
					signal,
				}).catch(() => undefined);
				if (signal?.aborted) throw new Error("aborted");
			}
		}
		return { raw: result.stdout, notes, layoutColumns: columns, interactive, animation };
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
	meta: {
		mode: InlineDisplayMode;
		title?: string;
		notes?: string[];
		layoutColumns?: number;
		interactive?: boolean;
		animation?: { frames: string[]; frameMs: number };
	},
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
	if (meta.animation && meta.animation.frames.length > 1) {
		details.frames = meta.animation.frames;
		details.frameMs = meta.animation.frameMs;
	}
	return { content: [{ type: "text", text }], details };
}

/**
 * The hooks a live render uses: running apps keyed by tool call, their frames published on `INLINE_LIVE_CHANNEL`,
 * phone keys and sizes from `INLINE_INPUT_CHANNEL`, and whether a phone may be watching from `INLINE_REMOTE_CHANNEL`.
 */
function createLiveHooks(pi: ExtensionAPI, phone: boolean): LiveHooks {
	let watching = false;
	const running = new Map<string, { app: LiveApp; sizing: "terminal" | "phone" }>();
	const publish = (event: InlineLiveEvent) => pi.events.emit(INLINE_LIVE_CHANNEL, event);
	pi.events.on(INLINE_REMOTE_CHANNEL, (data) => {
		if (isInlineRemoteEvent(data)) watching = data.watching;
	});
	pi.events.on(INLINE_INPUT_CHANNEL, (data) => {
		if (!isInlineInputEvent(data)) return;
		const entry = running.get(data.toolCallId);
		if (!entry) return;
		if (typeof data.data === "string" && data.data) entry.app.write(data.data);
		if (entry.sizing === "phone" && typeof data.cols === "number" && typeof data.rows === "number") {
			entry.app.resize(
				Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, Math.round(data.cols))),
				Math.min(INLINE_MAX_ROWS, Math.max(INLINE_MIN_ROWS, Math.round(data.rows))),
			);
		}
	});
	return {
		watching: () => watching,
		phone,
		start(toolCallId, options, meta) {
			const app = new LiveApp({
				...options,
				onFrame: (screen) =>
					publish({
						type: "frame",
						toolCallId,
						cols: screen.cols,
						rows: screen.rows,
						lines: screen.frameRows(),
						...(meta.title ? { title: meta.title } : {}),
						interactive: true,
						sizing: meta.sizing,
						...(screen.visibleCursor() ? { cursor: screen.visibleCursor() } : {}),
					}),
			});
			running.set(toolCallId, { app, sizing: meta.sizing });
			void app.exited.then(() => {
				if (running.get(toolCallId)?.app === app) running.delete(toolCallId);
				publish({ type: "end", toolCallId });
			});
			return app;
		},
	};
}

export default function inlineDisplayExtension(pi: ExtensionAPI): void {
	if (isNestedSubagent()) return;

	// Paint stored frames even when the tool itself is not offered (a session resumed without PI_TUI_MODE).
	pi.registerToolRenderer((toolName, next) =>
		toolName === INLINE_DISPLAY_TOOL ? (next() ?? inlineDisplayRenderers) : next(),
	);

	if (!isInlineDisplayEnabled()) return;

	const phone = isPhoneInlineMode();
	const live = createLiveHooks(pi, phone);

	pi.registerTool({
		name: INLINE_DISPLAY_TOOL,
		label: "Inline display",
		description: phone ? PHONE_INLINE_DISPLAY_DESCRIPTION : INLINE_DISPLAY_DESCRIPTION,
		promptSnippet: phone
			? "Show the user a graphical frame inline in the phi remote app on their phone: charts, tables, dashboards (an exact Contract app) or colored CLI output"
			: "Show the user a graphical frame inline in the terminal: charts, tables, dashboards (an exact Contract app) or colored CLI output",
		promptGuidelines: phone ? PHONE_PROMPT_GUIDELINES : PROMPT_GUIDELINES,
		parameters: Params,
		...inlineDisplayRenderers,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const input = pickInput(params, ctx.cwd);
			const columns = phone ? clampColumns(params.columns ?? INLINE_PHONE_COLUMNS) : resolveColumns(params.columns);
			let rendered: Rendered;
			if (input.mode === "contract")
				rendered = await renderContract(input, params, columns, toolCallId, signal, ctx, live);
			else if (input.mode === "command") rendered = await renderCommand(input.command, params, columns, signal, ctx);
			else if (input.mode === "file") rendered = await renderFile(input.file);
			else rendered = { raw: input.text, notes: [] };
			return buildResult(
				rendered.raw,
				{
					mode: input.mode,
					title: params.title,
					notes: rendered.notes,
					layoutColumns: rendered.layoutColumns,
					interactive: rendered.interactive,
					animation: rendered.animation,
				},
				phone ? PHONE_MAX_COLUMNS : undefined,
			);
		},
	});
}
