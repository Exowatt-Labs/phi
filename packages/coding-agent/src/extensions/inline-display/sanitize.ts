/**
 * ANSI sanitizer for inline display frames.
 *
 * A frame comes from an arbitrary program (exact-terminal, a colored CLI, a file), and phi's TUI paints it inside the
 * transcript. Anything other than color would corrupt the TUI: a cursor move, a screen clear, the alternate screen, a
 * title change. So a frame keeps exactly two kinds of escape sequences, SGR (`ESC [ … m`, colors and text attributes)
 * and OSC 8 hyperlinks, and loses every other escape and control sequence. Tabs become spaces, a bare CR keeps the text
 * written last on that line (progress bars), and a backspace erases the character before it (`man`-style overstrike).
 * Colors that span a newline are re-opened on the next line, because the TUI resets styling at every line end.
 */

import { visibleWidth } from "@earendil-works/pi-tui";

const ESC = "\x1b";
/** OSC string terminator phi writes: ESC \ (both BEL and ESC \ are accepted on input). */
const ST = "\x1b\\";
const TAB_WIDTH = 8;
/** Longest CSI parameter string accepted; longer ones are dropped as garbage. */
const MAX_CSI_LENGTH = 64;
/** Longest OSC/DCS/APC body scanned for a terminator. */
const MAX_STRING_LENGTH = 4096;
/** SGR sequences remembered for re-opening on the next line. */
const MAX_CARRIED_SGR = 16;

type Token = { esc: true; s: string } | { esc: false; s: string };

interface Segment {
	tokens: Token[];
	/** Visible characters of the segment, for tab stops. */
	plain: string;
}

export interface SanitizeOptions {
	/** Stop after this many rows; `truncated` reports whether more followed. Default: no limit. */
	maxRows?: number;
	/** Drop trailing blank rows. Default true. */
	trimTrailingBlank?: boolean;
}

export interface SanitizedFrame {
	/** Frame rows: visible text plus SGR and OSC 8 sequences only. Trailing blank rows are removed. */
	lines: string[];
	/** True when rows were dropped because of `maxRows`. */
	truncated: boolean;
}

/** True for an SGR sequence that resets all attributes (`ESC[m`, `ESC[0m`, `ESC[00m`). */
function isFullReset(params: string): boolean {
	return /^0*$/.test(params);
}

function isSgrParams(params: string): boolean {
	return /^[0-9;:]*$/.test(params);
}

/** Index of the string terminator (BEL, ESC \, or C1 ST) at or after `from`, or -1. Returns [index, length]. */
function findStringTerminator(input: string, from: number): [number, number] {
	const limit = Math.min(input.length, from + MAX_STRING_LENGTH);
	for (let j = from; j < limit; j++) {
		const c = input.charCodeAt(j);
		if (c === 0x07 || c === 0x9c) return [j, 1];
		if (c === 0x1b && input[j + 1] === "\\") return [j, 2];
		// A string sequence never spans a line in a frame; treat the newline as the end of the garbage.
		if (c === 0x0a) return [-1, 0];
	}
	return [-1, 0];
}

/** Index just past the end of the current line (the next "\n", or the end of input). */
function endOfLine(input: string, from: number): number {
	const nl = input.indexOf("\n", from);
	return nl === -1 ? input.length : nl;
}

/**
 * Sanitize ANSI text into frame rows. Keeps SGR and OSC 8 hyperlinks; strips every other escape or control
 * sequence (cursor movement, erase, scroll regions, modes such as the alternate screen, window titles, DCS, APC,
 * bells, C1 controls); expands tabs; resolves bare CR and backspace.
 */
export function sanitizeAnsi(input: string, options: SanitizeOptions = {}): SanitizedFrame {
	const maxRows = options.maxRows ?? Number.POSITIVE_INFINITY;
	const text = input.replace(/\r+\n/g, "\n");
	const lines: string[] = [];
	let truncated = false;

	/** SGR sequences active since the last full reset; re-emitted at the start of every new line. */
	let carried: string[] = [];
	let segments: Segment[] = [];
	let current: Segment = { tokens: [], plain: "" };

	const pushEsc = (s: string) => current.tokens.push({ esc: true, s });
	const pushText = (s: string) => {
		current.tokens.push({ esc: false, s });
		current.plain += s;
	};
	const pushSgr = (params: string) => {
		const seq = `${ESC}[${params}m`;
		if (isFullReset(params)) carried = [];
		else if (/^0*[;:]/.test(params)) carried = [seq];
		else {
			carried.push(seq);
			if (carried.length > MAX_CARRIED_SGR) carried = carried.slice(-MAX_CARRIED_SGR);
		}
		pushEsc(seq);
	};
	const startLine = (prefix: string[]) => {
		segments = [];
		current = { tokens: prefix.map((s) => ({ esc: true, s })), plain: "" };
	};
	const finishLine = () => {
		segments.push(current);
		// Bare CR: the last segment with visible text wins; escape sequences of the others are kept around it so
		// colors set before the CR still apply.
		let keep = segments.length - 1;
		while (keep > 0 && segments[keep].plain.trim() === "") keep--;
		let line = "";
		for (let s = 0; s < segments.length; s++) {
			for (const token of segments[s].tokens) {
				if (s === keep || token.esc) line += token.s;
			}
		}
		lines.push(line);
	};

	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		const code = text.charCodeAt(i);

		if (ch === "\n") {
			finishLine();
			// Past the limit only a visible row proves the frame is truncated; blank rows may be trailing.
			if (lines.length > maxRows && !isBlankRow(lines[lines.length - 1])) break;
			startLine(carried);
			i++;
			continue;
		}

		// ESC-introduced sequences, and their 8-bit C1 equivalents.
		let kind: "csi" | "osc" | "string" | undefined;
		let bodyStart = i;
		if (code === 0x1b) {
			const next = text[i + 1];
			if (next === "[") kind = "csi";
			else if (next === "]") kind = "osc";
			else if (next === "P" || next === "X" || next === "^" || next === "_") kind = "string";
			bodyStart = i + 2;
			if (!kind) {
				// Two-character escapes (ESC 7, ESC c, ESC =, ESC M, ...) and ESC + intermediates + final (ESC ( B, ESC # 8).
				let j = i + 1;
				while (j < text.length && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x2f) j++;
				if (j < text.length && text.charCodeAt(j) >= 0x30 && text.charCodeAt(j) <= 0x7e) j++;
				i = Math.max(j, i + 1);
				continue;
			}
		} else if (code === 0x9b) {
			kind = "csi";
			bodyStart = i + 1;
		} else if (code === 0x9d) {
			kind = "osc";
			bodyStart = i + 1;
		} else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
			kind = "string";
			bodyStart = i + 1;
		}

		if (kind === "csi") {
			let j = bodyStart;
			const limit = Math.min(text.length, bodyStart + MAX_CSI_LENGTH);
			while (j < limit && text.charCodeAt(j) >= 0x30 && text.charCodeAt(j) <= 0x3f) j++;
			const params = text.slice(bodyStart, j);
			let intermediates = "";
			while (j < limit && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x2f) intermediates += text[j++];
			const final = j < text.length ? text.charCodeAt(j) : -1;
			if (final >= 0x40 && final <= 0x7e) {
				if (final === 0x6d && !intermediates && isSgrParams(params)) pushSgr(params);
				i = j + 1;
			} else {
				// Malformed or unterminated: drop what was parsed and resume at the offending character.
				i = j;
			}
			continue;
		}

		if (kind === "osc" || kind === "string") {
			const [end, termLength] = findStringTerminator(text, bodyStart);
			if (end === -1) {
				// Unterminated: a terminal would swallow everything after it. Drop the rest of this line.
				i = endOfLine(text, bodyStart);
				continue;
			}
			if (kind === "osc") {
				const body = text.slice(bodyStart, end);
				const hyperlink = /^8;([^;]*);(.*)$/s.exec(body);
				// Keep OSC 8 only when its params and URI are free of control characters.
				if (hyperlink && !/[\x00-\x1f\x7f-\x9f]/.test(body))
					pushEsc(`${ESC}]8;${hyperlink[1]};${hyperlink[2]}${ST}`);
			}
			i = end + termLength;
			continue;
		}

		if (ch === "\t") {
			const column = visibleWidth(current.plain);
			pushText(" ".repeat(TAB_WIDTH - (column % TAB_WIDTH)));
			i++;
			continue;
		}
		if (ch === "\r") {
			segments.push(current);
			current = { tokens: [], plain: "" };
			i++;
			continue;
		}
		if (ch === "\b") {
			const last = current.tokens.at(-1);
			if (last && !last.esc) {
				current.tokens.pop();
				current.plain = current.plain.slice(0, current.plain.length - last.s.length);
			}
			i++;
			continue;
		}
		// Every other C0 control (BEL, NUL, SO/SI, ...), DEL, C1 controls, and the interlinear annotation characters
		// that crash string-width.
		if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0xfff9 && code <= 0xfffb)) {
			i++;
			continue;
		}

		// Plain text: take a whole code point so a surrogate pair stays intact.
		const cp = text.codePointAt(i) ?? code;
		const s = String.fromCodePoint(cp);
		pushText(s);
		i += s.length;
	}

	if (i >= text.length) finishLine();
	if (options.trimTrailingBlank ?? true) {
		while (lines.length > 0 && isBlankRow(lines[lines.length - 1])) lines.pop();
	}
	if (lines.length > maxRows) {
		lines.length = maxRows;
		truncated = true;
	}
	return { lines, truncated };
}

/** Textual spellings of ESC that a model or a script writes instead of the byte, when they open a CSI (`\x1b[`). */
const TEXTUAL_ESC = /(?:\\x1[bB]|\\u001[bB]|\\u\{1[bB]\}|\\033|\\e|\^\[)(?=\[)/g;
/** An SGR sequence whose ESC byte is missing: `[1m`, `[0m`, `[38;5;208m`. */
const BARE_SGR = /\[((?:\d{1,3}(?:[;:]\d{1,3})*)?)m/g;

/**
 * Restore color codes whose ESC byte got lost: a model writing `ansi` by hand often emits `[1m…[0m` (the control
 * character never makes it into the tool call) or a textual `\x1b[` / `\033[` / `\e[`. Painted as is, every code
 * shows up as literal text and widens each row past the terminal. Only text with no real ESC at all is touched, and
 * bare `[…m` codes only when there are at least two of them and one is a reset, so ordinary brackets survive.
 */
export function repairMissingEscapes(input: string): { text: string; repaired: number } {
	if (input.includes(ESC)) return { text: input, repaired: 0 };
	let repaired = 0;
	let text = input.replace(TEXTUAL_ESC, () => {
		repaired++;
		return ESC;
	});
	const bare = [...text.matchAll(BARE_SGR)].filter((m) => m.index === 0 || text[m.index - 1] !== ESC);
	if (bare.length >= 2 && bare.some((m) => isFullReset(m[1]))) {
		text = text.replace(BARE_SGR, (match, _params: string, offset: number) => {
			if (offset > 0 && text[offset - 1] === ESC) return match;
			repaired++;
			return `${ESC}${match}`;
		});
	}
	return { text, repaired };
}

/** Visible text of a sanitized row (drops its SGR and OSC 8 sequences). */
export function plainText(line: string): string {
	// Sanitized rows only contain SGR (ESC [ … m) and OSC 8 (ESC ] … ESC \) sequences.
	return line.replace(/\x1b\[[0-9;:]*m|\x1b\][^\x1b]*\x1b\\/g, "");
}

/** True when an SGR parameter list sets a background (40-47, 48;..., 100-107) or reverse video (7). */
function setsBackground(params: string): boolean {
	const parts = params.split(";");
	for (let p = 0; p < parts.length; p++) {
		const [base, ...sub] = parts[p].split(":");
		const n = Number(base || "0");
		if (n === 48 || n === 7 || (n >= 40 && n <= 47) || (n >= 100 && n <= 107)) return true;
		// Extended foreground/underline colors carry their components as further `;` parameters.
		if ((n === 38 || n === 58) && sub.length === 0) p += parts[p + 1] === "5" ? 2 : parts[p + 1] === "2" ? 4 : 0;
	}
	return false;
}

/** A row with no visible text and no background color: spaces painted on a background still show. */
export function isBlankRow(line: string): boolean {
	const plain = plainText(line);
	if (plain.trim() !== "") return false;
	if (plain === "") return true;
	for (const match of line.matchAll(/\x1b\[([0-9;:]*)m/g)) {
		if (setsBackground(match[1])) return false;
	}
	return true;
}

/** Visible width of the widest row. */
export function frameWidth(lines: readonly string[]): number {
	let width = 0;
	for (const line of lines) width = Math.max(width, visibleWidth(line));
	return width;
}
