/**
 * Transcript rendering for `inline_display`: a one-line call header and the frame itself.
 *
 * The tool uses `renderShell: "self"`, so the frame is painted without the tool block's background (a frame brings its
 * own colors, and the block background would show through every SGR reset). Rows are painted as-is and never wrapped:
 * wrapping would tear box drawings apart. A row wider than the transcript is cut at the right edge instead. The frame
 * is the result, so it is shown in every tool display mode, `minimal` included.
 */

import { Box, type Component, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ToolRenderers } from "../../core/extensions/types.ts";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { plainText, sanitizeAnsi } from "./sanitize.ts";

export const INLINE_DISPLAY_TOOL = "inline_display";

export type InlineDisplayMode = "contract" | "file" | "command" | "ansi";

/** Persisted with the tool result, so a resumed session paints the frame again. */
export interface InlineDisplayDetails {
	/** Sanitized frame: rows joined by "\n", SGR and OSC 8 sequences only. Capped at 64 KB / 300 rows. */
	ansi: string;
	rows: number;
	cols: number;
	title?: string;
	mode: InlineDisplayMode;
	/** The app ran interactively on the user's terminal before this frame was rendered. */
	interactive?: boolean;
	/** Rows were dropped to stay within the cap. */
	truncated?: boolean;
	/**
	 * An animated Contract, captured for phi remote (the terminal paints `ansi` only): frames in order, each in the
	 * format of `ansi`, played in a loop every `frameMs`.
	 */
	frames?: string[];
	frameMs?: number;
}

/** Rows painted while the tool block is collapsed; the rest is behind the expand key. */
export const COLLAPSED_MAX_ROWS = 60;
/** Error lines shown under a failed call. */
const ERROR_MAX_LINES = 12;
const RESET = "\x1b[0m";

/** Start of the error for a frame too wide to paint; the transcript shows it as one quiet line. */
export const TOO_WIDE_PREFIX = "inline_display: nothing was shown";

let lastTranscriptWidth: number | undefined;
let lastOutputPad = 1;

/** Width the transcript last gave an inline_display block, i.e. the terminal width as the TUI sees it. */
export function transcriptWidth(): number | undefined {
	return lastTranscriptWidth;
}

/** Columns a frame row can use without being cut: the transcript width minus the block's left pad. */
export function frameAvailableWidth(): number | undefined {
	return lastTranscriptWidth === undefined ? undefined : Math.max(1, lastTranscriptWidth - lastOutputPad);
}

/** Paints frame rows with a left pad, cut (never wrapped) at the available width, each row closed with a reset. */
export class FrameComponent implements Component {
	private readonly rows: readonly string[];
	private readonly pad: number;
	private readonly footer: (width: number, cut: boolean) => string | undefined;
	private cache: { width: number; lines: string[] } | undefined;

	constructor(
		rows: readonly string[],
		pad: number,
		footer: (width: number, cut: boolean) => string | undefined = () => undefined,
	) {
		this.rows = rows;
		this.pad = Math.max(0, pad);
		this.footer = footer;
	}

	render(width: number): string[] {
		lastTranscriptWidth = width;
		if (this.cache?.width === width) return this.cache.lines;
		const pad = Math.min(this.pad, Math.max(0, width - 1));
		const available = Math.max(1, width - pad);
		const indent = " ".repeat(pad);
		let cut = false;
		const lines = this.rows.map((row) => {
			if (visibleWidth(row) > available) cut = true;
			return `${indent}${truncateToWidth(row, available, "")}${RESET}`;
		});
		const footer = this.footer(available, cut);
		if (footer) lines.push(`${indent}${truncateToWidth(footer, available, "…")}${RESET}`);
		this.cache = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

/** A component that remembers the transcript width it is given (the call header renders before the tool runs). */
class WidthProbe implements Component {
	private readonly inner: Component;

	constructor(inner: Component) {
		this.inner = inner;
	}

	render(width: number): string[] {
		lastTranscriptWidth = width;
		return this.inner.render(width);
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}
}

function firstLine(text: string, max: number): string {
	const line = text.trim().split("\n")[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Short label for the call header: the title, else what is being shown. */
export function describeCall(args: Record<string, unknown>): string {
	const bits: string[] = [];
	if (typeof args.title === "string" && args.title.trim()) bits.push(firstLine(args.title, 80));
	else if (typeof args.source === "string") bits.push("contract");
	else if (typeof args.path === "string") bits.push(firstLine(args.path, 80));
	else if (typeof args.command === "string") bits.push(`$ ${firstLine(args.command, 80)}`);
	else if (typeof args.ansi === "string") bits.push("ansi");
	if (args.interactive === true) bits.push("interactive");
	return bits.join(" · ");
}

function isDetails(value: unknown): value is InlineDisplayDetails {
	return !!value && typeof value === "object" && typeof (value as InlineDisplayDetails).ansi === "string";
}

export const inlineDisplayRenderers: ToolRenderers = {
	renderShell: "self",
	renderCall(args, theme: Theme, context) {
		const bg = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
		lastOutputPad = Math.max(0, context.outputPad);
		const box = new Box(context.outputPad, 0, (text: string) => theme.bg(bg, text));
		const label = describeCall((args ?? {}) as Record<string, unknown>);
		box.addChild(
			new Text(
				`${theme.fg("accent", "▣")} ${theme.fg("toolTitle", theme.bold(INLINE_DISPLAY_TOOL))}${label ? ` ${theme.fg("muted", label)}` : ""}`,
				0,
				0,
			),
		);
		return new WidthProbe(box);
	},
	renderResult(result, options, theme: Theme, context) {
		const text = result.content
			.filter((c) => c.type === "text")
			.map((c) => ("text" in c ? String(c.text) : ""))
			.join("\n");
		if (context.isError && text.startsWith(TOO_WIDE_PREFIX)) {
			// The agent re-renders a narrower frame right away; the user only needs to know why this one is missing.
			const line = plainText(sanitizeAnsi(text).lines[0] ?? "").replace("inline_display: ", "");
			return new Text(theme.fg("muted", line), context.outputPad, 0);
		}
		if (context.isError) {
			// Errors are prose (compile errors, stderr), so they wrap like other tool errors.
			const lines = sanitizeAnsi(text).lines.map(plainText);
			const shown = lines.slice(0, ERROR_MAX_LINES).map((line) => theme.fg("error", line));
			if (lines.length > ERROR_MAX_LINES)
				shown.push(theme.fg("muted", `… ${lines.length - ERROR_MAX_LINES} more lines`));
			return new Text(shown.join("\n"), context.outputPad, 0);
		}
		const details = result.details;
		// Stored rows are sanitized again, row by row (idempotent), since a session file is just data. Older entries
		// without details: the text content (the note and the plain frame) is all there is.
		const rows = isDetails(details)
			? details.ansi.split("\n").map((row) => sanitizeAnsi(row, { trimTrailingBlank: false }).lines[0] ?? "")
			: sanitizeAnsi(text).lines;
		const truncatedRows = isDetails(details) && details.truncated === true;
		const hidden = options.expanded ? 0 : Math.max(0, rows.length - COLLAPSED_MAX_ROWS);
		const shown = hidden > 0 ? rows.slice(0, COLLAPSED_MAX_ROWS) : rows;
		return new FrameComponent(shown, context.outputPad, (width, cut) => {
			const notes: string[] = [];
			if (hidden > 0) notes.push(`${hidden} more rows`);
			if (cut) notes.push(isDetails(details) ? `cut to ${width} of ${details.cols} cols` : "cut to fit");
			if (truncatedRows) notes.push("frame truncated");
			if (isDetails(details) && details.interactive) notes.push("interactive session ended");
			if (!notes.length) return undefined;
			const caption = theme.fg("dim", notes.join(" · "));
			return hidden > 0 ? `${caption} ${keyHint("app.tools.expand", "to expand")}` : caption;
		});
	},
};
