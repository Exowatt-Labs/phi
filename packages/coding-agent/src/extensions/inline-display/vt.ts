/**
 * A small terminal screen emulator for live inline displays.
 *
 * A live display runs exact-terminal (or any full-screen program) in a pty. Its output is a stream of cursor moves,
 * erases and SGR runs, and a phone needs the resulting screen, not the stream. `VtScreen` follows enough of xterm for
 * that: printing with wide characters and autowrap, cursor movement, erase, insert/delete of lines and characters,
 * scroll regions, the alternate screen, SGR (16/256/24-bit colors and attributes) and synchronized output
 * (`CSI ? 2026 h/l`, which marks a complete frame). Everything else (mouse modes, bracketed paste, keyboard protocol,
 * titles, hyperlinks) is parsed and ignored. `rowsAnsi()` turns the screen into SGR-only rows, the format of
 * `InlineDisplayDetails.ansi`.
 *
 * With `onReply` set, the screen also answers the queries a program sends to its terminal (cursor position, device
 * attributes, colors), for a pty that no real terminal is behind.
 */

import { visibleWidth } from "@earendil-works/pi-tui";

const DEFAULT_COLOR = -1;
/** A 24-bit color is `TRUECOLOR | 0xRRGGBB`; 0..255 are palette indexes. */
const TRUECOLOR = 0x1000000;

const BOLD = 1;
const DIM = 2;
const ITALIC = 4;
const UNDERLINE = 8;
const INVERSE = 16;
const HIDDEN = 32;
const STRIKE = 64;

/** Longest CSI parameter string or OSC body kept; the rest of a longer one is dropped. */
const MAX_SEQUENCE = 256;
const TAB_WIDTH = 8;

interface Cell {
	/** The character, with any combining marks; "" for the right half of a wide character. */
	ch: string;
	fg: number;
	bg: number;
	flags: number;
}

interface Pen {
	fg: number;
	bg: number;
	flags: number;
}

interface SavedCursor {
	row: number;
	col: number;
	pen: Pen;
}

type State = "ground" | "esc" | "escInter" | "csi" | "osc" | "oscEsc" | "string" | "stringEsc";

export interface VtScreenOptions {
	/** Answers to the program's terminal queries; set only when no real terminal is behind the pty. */
	onReply?: (data: string) => void;
}

function blank(pen?: Pen): Cell {
	return { ch: " ", fg: DEFAULT_COLOR, bg: pen ? pen.bg : DEFAULT_COLOR, flags: 0 };
}

function blankRow(cols: number, pen?: Pen): Cell[] {
	const row: Cell[] = new Array(cols);
	for (let i = 0; i < cols; i++) row[i] = blank(pen);
	return row;
}

function charWidth(ch: string, cp: number): number {
	if (cp >= 0x20 && cp < 0x7f) return 1;
	if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
	return visibleWidth(ch);
}

function colorParams(color: number, base: number): string {
	if (color >= TRUECOLOR) {
		const rgb = color - TRUECOLOR;
		return `${base + 8};2;${(rgb >> 16) & 0xff};${(rgb >> 8) & 0xff};${rgb & 0xff}`;
	}
	if (color < 8) return String(base + color);
	if (color < 16) return String(base + 60 + color - 8);
	return `${base + 8};5;${color}`;
}

/** SGR sequence that sets exactly this style from a reset state; "" for the default style. */
function sgrOf(fg: number, bg: number, flags: number): string {
	const params: string[] = [];
	if (flags & BOLD) params.push("1");
	if (flags & DIM) params.push("2");
	if (flags & ITALIC) params.push("3");
	if (flags & UNDERLINE) params.push("4");
	if (flags & INVERSE) params.push("7");
	if (flags & HIDDEN) params.push("8");
	if (flags & STRIKE) params.push("9");
	if (fg !== DEFAULT_COLOR) params.push(colorParams(fg, 30));
	if (bg !== DEFAULT_COLOR) params.push(colorParams(bg, 40));
	return params.length > 0 ? `\x1b[${params.join(";")}m` : "";
}

/** A cell that shows nothing: a space with no background, inverse, underline or strikethrough. */
function isEmptyCell(cell: Cell): boolean {
	return cell.ch === " " && cell.bg === DEFAULT_COLOR && (cell.flags & (INVERSE | UNDERLINE | STRIKE)) === 0;
}

export class VtScreen {
	cols: number;
	rows: number;
	private main: Cell[][];
	private alt: Cell[][];
	private lines: Cell[][];
	private row = 0;
	private col = 0;
	/** The last column was written: the next printable character wraps first (DECAWM). */
	private wrapPending = false;
	private pen: Pen = { fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, flags: 0 };
	private saved: SavedCursor | undefined;
	private altSaved: SavedCursor | undefined;
	private top = 0;
	private bottom: number;
	private autowrap = true;
	private originMode = false;
	private state: State = "ground";
	private params = "";
	private oscBody = "";
	/** The last printed character, for REP (`CSI b`). */
	private lastChar = "";
	private readonly onReply: ((data: string) => void) | undefined;
	cursorVisible = true;
	altScreen = false;
	/** The program switched to the alternate screen at least once (a full-screen app). */
	usedAltScreen = false;
	/** Inside a synchronized update (`CSI ? 2026 h` … `l`): the screen is mid-frame. */
	syncing = false;
	/** Called when a synchronized update ends: a complete frame is on the screen. */
	onFrameEnd: (() => void) | undefined;

	constructor(cols: number, rows: number, options: VtScreenOptions = {}) {
		this.cols = Math.max(1, Math.floor(cols));
		this.rows = Math.max(1, Math.floor(rows));
		this.main = this.emptyBuffer();
		this.alt = this.emptyBuffer();
		this.lines = this.main;
		this.bottom = this.rows - 1;
		this.onReply = options.onReply;
	}

	private emptyBuffer(): Cell[][] {
		const buffer: Cell[][] = [];
		for (let r = 0; r < this.rows; r++) buffer.push(blankRow(this.cols));
		return buffer;
	}

	get cursor(): { row: number; col: number } {
		return { row: this.row, col: this.col };
	}

	/** Feed program output. Sequences may be split across calls. */
	write(data: string): void {
		for (const ch of data) {
			const cp = ch.codePointAt(0) ?? 0;
			switch (this.state) {
				case "ground":
					if (cp === 0x1b) this.state = "esc";
					else if (cp < 0x20 || cp === 0x7f) this.control(cp);
					else if (cp === 0x9b) this.enterCsi();
					else if (cp === 0x9d) this.enterOsc();
					else if (cp >= 0x80 && cp < 0xa0) {
						// Other C1 controls: ignored.
					} else this.print(ch, cp);
					break;
				case "esc":
					this.escape(ch, cp);
					break;
				case "escInter":
					// ESC ( B and friends: the charset designator is the final byte.
					if (cp >= 0x30 && cp <= 0x7e) this.state = "ground";
					break;
				case "csi":
					if (cp >= 0x40 && cp <= 0x7e) {
						this.state = "ground";
						this.csi(ch, this.params);
					} else if (cp === 0x1b) {
						this.state = "esc";
					} else if (cp < 0x20) {
						this.control(cp);
					} else if (this.params.length < MAX_SEQUENCE) {
						this.params += ch;
					}
					break;
				case "osc":
					if (cp === 0x07) this.endOsc();
					else if (cp === 0x1b) this.state = "oscEsc";
					else if (this.oscBody.length < MAX_SEQUENCE) this.oscBody += ch;
					break;
				case "oscEsc":
					if (ch === "\\") this.endOsc();
					else {
						// Not ST: the OSC was cut short by a new escape sequence.
						this.state = "esc";
						this.escape(ch, cp);
					}
					break;
				case "string":
					if (cp === 0x1b) this.state = "stringEsc";
					else if (cp === 0x07) this.state = "ground";
					break;
				case "stringEsc":
					this.state = ch === "\\" ? "ground" : "string";
					break;
			}
		}
	}

	private enterCsi(): void {
		this.state = "csi";
		this.params = "";
	}

	private enterOsc(): void {
		this.state = "osc";
		this.oscBody = "";
	}

	private endOsc(): void {
		this.state = "ground";
		const body = this.oscBody;
		this.oscBody = "";
		if (!this.onReply) return;
		// OSC 10 / 11 color queries: a white foreground on a black background (inline displays assume a dark terminal).
		if (body === "10;?") this.onReply("\x1b]10;rgb:ffff/ffff/ffff\x1b\\");
		else if (body === "11;?") this.onReply("\x1b]11;rgb:0000/0000/0000\x1b\\");
	}

	private escape(ch: string, cp: number): void {
		this.state = "ground";
		switch (ch) {
			case "[":
				this.enterCsi();
				return;
			case "]":
				this.enterOsc();
				return;
			case "P":
			case "X":
			case "^":
			case "_":
				this.state = "string";
				return;
			case "7":
				this.saveCursor();
				return;
			case "8":
				this.restoreCursor();
				return;
			case "D":
				this.lineFeed();
				return;
			case "E":
				this.col = 0;
				this.lineFeed();
				return;
			case "M":
				this.reverseIndex();
				return;
			case "c":
				this.reset();
				return;
			default:
				// ESC ( B, ESC # 8, ESC % G …: an intermediate byte, then a final one.
				if (cp >= 0x20 && cp <= 0x2f) this.state = "escInter";
		}
	}

	private control(cp: number): void {
		switch (cp) {
			case 0x08:
				if (this.col > 0) this.col--;
				this.wrapPending = false;
				return;
			case 0x09: {
				const next = Math.min(this.cols - 1, (Math.floor(this.col / TAB_WIDTH) + 1) * TAB_WIDTH);
				this.col = next;
				this.wrapPending = false;
				return;
			}
			case 0x0a:
			case 0x0b:
			case 0x0c:
				this.lineFeed();
				return;
			case 0x0d:
				this.col = 0;
				this.wrapPending = false;
				return;
			default:
				// BEL, SO, SI, NUL, DEL …: nothing on screen.
				return;
		}
	}

	private print(ch: string, cp: number): void {
		const width = charWidth(ch, cp);
		if (width === 0) {
			// A combining mark or joiner: part of the character before it.
			const col = this.wrapPending ? this.col : this.col - 1;
			const line = this.lines[this.row];
			if (col >= 0 && line) {
				let target = col;
				if (line[target].ch === "" && target > 0) target--;
				line[target].ch += ch;
			}
			return;
		}
		if (this.wrapPending) {
			this.wrapPending = false;
			if (this.autowrap) {
				this.col = 0;
				this.lineFeed();
			}
		}
		if (width === 2 && this.col === this.cols - 1) {
			// A wide character does not fit in the last column: it wraps whole.
			if (!this.autowrap) return;
			this.putCell(this.col, " ");
			this.col = 0;
			this.lineFeed();
		}
		this.putCell(this.col, ch);
		if (width === 2 && this.col + 1 < this.cols) this.putCell(this.col + 1, "");
		this.lastChar = ch;
		const next = this.col + width;
		if (next >= this.cols) {
			this.col = this.cols - 1;
			this.wrapPending = true;
		} else {
			this.col = next;
		}
	}

	private putCell(col: number, ch: string): void {
		const line = this.lines[this.row];
		if (!line || col < 0 || col >= this.cols) return;
		// Overwriting half of a wide character blanks its other half.
		const current = line[col];
		if (current.ch === "" && col > 0 && ch !== "") line[col - 1] = { ...blank(this.pen) };
		if (col + 1 < this.cols && line[col + 1].ch === "" && current.ch !== "" && ch !== "")
			line[col + 1] = { ...blank(this.pen) };
		line[col] = { ch, fg: this.pen.fg, bg: this.pen.bg, flags: this.pen.flags };
	}

	private lineFeed(): void {
		this.wrapPending = false;
		if (this.row === this.bottom) this.scrollUp(1);
		else if (this.row < this.rows - 1) this.row++;
	}

	private reverseIndex(): void {
		this.wrapPending = false;
		if (this.row === this.top) this.scrollDown(1);
		else if (this.row > 0) this.row--;
	}

	private scrollUp(n: number): void {
		const count = Math.min(n, this.bottom - this.top + 1);
		for (let i = 0; i < count; i++) {
			this.lines.splice(this.top, 1);
			this.lines.splice(this.bottom, 0, blankRow(this.cols, this.pen));
		}
	}

	private scrollDown(n: number): void {
		const count = Math.min(n, this.bottom - this.top + 1);
		for (let i = 0; i < count; i++) {
			this.lines.splice(this.bottom, 1);
			this.lines.splice(this.top, 0, blankRow(this.cols, this.pen));
		}
	}

	private saveCursor(): void {
		this.saved = { row: this.row, col: this.col, pen: { ...this.pen } };
	}

	private restoreCursor(): void {
		const saved = this.saved;
		this.wrapPending = false;
		if (!saved) {
			this.row = 0;
			this.col = 0;
			return;
		}
		this.row = Math.min(saved.row, this.rows - 1);
		this.col = Math.min(saved.col, this.cols - 1);
		this.pen = { ...saved.pen };
	}

	private reset(): void {
		this.main = this.emptyBuffer();
		this.alt = this.emptyBuffer();
		this.lines = this.main;
		this.altScreen = false;
		this.usedAltScreen = false;
		this.row = 0;
		this.col = 0;
		this.wrapPending = false;
		this.pen = { fg: DEFAULT_COLOR, bg: DEFAULT_COLOR, flags: 0 };
		this.top = 0;
		this.bottom = this.rows - 1;
		this.autowrap = true;
		this.originMode = false;
		this.cursorVisible = true;
		this.syncing = false;
	}

	private moveTo(row: number, col: number): void {
		const minRow = this.originMode ? this.top : 0;
		const maxRow = this.originMode ? this.bottom : this.rows - 1;
		this.row = Math.max(minRow, Math.min(maxRow, row + (this.originMode ? this.top : 0)));
		this.col = Math.max(0, Math.min(this.cols - 1, col));
		this.wrapPending = false;
	}

	private eraseCells(row: number, from: number, to: number): void {
		const line = this.lines[row];
		if (!line) return;
		for (let c = Math.max(0, from); c < Math.min(this.cols, to); c++) line[c] = blank(this.pen);
	}

	private eraseLines(from: number, to: number): void {
		for (let r = Math.max(0, from); r < Math.min(this.rows, to); r++) this.lines[r] = blankRow(this.cols, this.pen);
	}

	private csi(final: string, raw: string): void {
		// A leading private marker (`?`, `>`, `<`, `=`) and trailing intermediates (` `, `$`, …) change the meaning.
		const marker = raw.length > 0 && "?<=>".includes(raw[0]) ? raw[0] : "";
		let body = marker ? raw.slice(1) : raw;
		let intermediate = "";
		while (body.length > 0 && body.charCodeAt(body.length - 1) >= 0x20 && body.charCodeAt(body.length - 1) <= 0x2f) {
			intermediate = body[body.length - 1] + intermediate;
			body = body.slice(0, -1);
		}
		const parts = body.length > 0 ? body.split(";") : [];
		const num = (index: number, fallback: number): number => {
			const part = parts[index];
			if (part === undefined || part === "") return fallback;
			const value = Number.parseInt(part.split(":")[0], 10);
			return Number.isFinite(value) ? value : fallback;
		};
		const count = Math.max(1, num(0, 1));

		if (intermediate === "$" && final === "p") {
			// DECRQM: synchronized output is supported (reset); any other mode is not recognized.
			const mode = num(0, 0);
			if (this.onReply) this.onReply(`\x1b[${marker}${mode};${mode === 2026 && marker === "?" ? 2 : 0}$y`);
			return;
		}
		if (intermediate) return; // DECSCUSR (`CSI 2 SP q`) and friends: nothing on screen.

		if (marker === "?") {
			if (final === "h" || final === "l") this.privateModes(parts, final === "h");
			else if (final === "u" && this.onReply) this.onReply("\x1b[?0u"); // kitty keyboard flags: none
			return;
		}
		if (marker === ">") {
			if (final === "c" && this.onReply) this.onReply("\x1b[>0;10;1c");
			else if (final === "q" && this.onReply) this.onReply("\x1bP>|phi\x1b\\");
			return; // `CSI > 1 u` (kitty push) and modifyOtherKeys: input settings only
		}
		if (marker) return;

		switch (final) {
			case "A":
				this.moveTo(this.row - count - (this.originMode ? this.top : 0), this.col);
				return;
			case "B":
			case "e":
				this.moveTo(this.row + count - (this.originMode ? this.top : 0), this.col);
				return;
			case "C":
			case "a":
				this.moveTo(this.row - (this.originMode ? this.top : 0), this.col + count);
				return;
			case "D":
				this.moveTo(this.row - (this.originMode ? this.top : 0), this.col - count);
				return;
			case "E":
				this.moveTo(this.row + count - (this.originMode ? this.top : 0), 0);
				return;
			case "F":
				this.moveTo(this.row - count - (this.originMode ? this.top : 0), 0);
				return;
			case "G":
			case "`":
				this.moveTo(this.row - (this.originMode ? this.top : 0), count - 1);
				return;
			case "d":
				this.moveTo(count - 1, this.col);
				return;
			case "H":
			case "f":
				this.moveTo(Math.max(1, num(0, 1)) - 1, Math.max(1, num(1, 1)) - 1);
				return;
			case "J": {
				const mode = num(0, 0);
				if (mode === 0) {
					this.eraseCells(this.row, this.col, this.cols);
					this.eraseLines(this.row + 1, this.rows);
				} else if (mode === 1) {
					this.eraseLines(0, this.row);
					this.eraseCells(this.row, 0, this.col + 1);
				} else if (mode === 2 || mode === 3) {
					this.eraseLines(0, this.rows);
				}
				return;
			}
			case "K": {
				const mode = num(0, 0);
				if (mode === 0) this.eraseCells(this.row, this.col, this.cols);
				else if (mode === 1) this.eraseCells(this.row, 0, this.col + 1);
				else if (mode === 2) this.eraseCells(this.row, 0, this.cols);
				return;
			}
			case "X":
				this.eraseCells(this.row, this.col, this.col + count);
				return;
			case "@": {
				const line = this.lines[this.row];
				const n = Math.min(count, this.cols - this.col);
				line.splice(this.cols - n, n);
				for (let i = 0; i < n; i++) line.splice(this.col, 0, blank(this.pen));
				return;
			}
			case "P": {
				const line = this.lines[this.row];
				const n = Math.min(count, this.cols - this.col);
				line.splice(this.col, n);
				for (let i = 0; i < n; i++) line.push(blank(this.pen));
				return;
			}
			case "L":
				if (this.row < this.top || this.row > this.bottom) return;
				for (let i = 0; i < Math.min(count, this.bottom - this.row + 1); i++) {
					this.lines.splice(this.bottom, 1);
					this.lines.splice(this.row, 0, blankRow(this.cols, this.pen));
				}
				this.col = 0;
				return;
			case "M":
				if (this.row < this.top || this.row > this.bottom) return;
				for (let i = 0; i < Math.min(count, this.bottom - this.row + 1); i++) {
					this.lines.splice(this.row, 1);
					this.lines.splice(this.bottom, 0, blankRow(this.cols, this.pen));
				}
				this.col = 0;
				return;
			case "S":
				this.scrollUp(count);
				return;
			case "T":
				this.scrollDown(count);
				return;
			case "r": {
				const top = Math.max(1, num(0, 1)) - 1;
				const bottom = Math.min(this.rows, num(1, this.rows)) - 1;
				if (top < bottom) {
					this.top = top;
					this.bottom = bottom;
				} else {
					this.top = 0;
					this.bottom = this.rows - 1;
				}
				this.moveTo(0, 0);
				return;
			}
			case "s":
				this.saveCursor();
				return;
			case "u":
				this.restoreCursor();
				return;
			case "b":
				if (this.lastChar)
					for (let i = 0; i < Math.min(count, this.cols * this.rows); i++)
						this.print(this.lastChar, this.lastChar.codePointAt(0) ?? 0x20);
				return;
			case "m":
				this.sgr(parts);
				return;
			case "n":
				if (!this.onReply) return;
				if (num(0, 0) === 6) this.onReply(`\x1b[${this.row + 1};${this.col + 1}R`);
				else if (num(0, 0) === 5) this.onReply("\x1b[0n");
				return;
			case "c":
				if (this.onReply && num(0, 0) === 0) this.onReply("\x1b[?62;22c");
				return;
			case "h":
			case "l":
				// ANSI modes (insert mode, LNM): rare in full-screen apps; ignored.
				return;
			default:
				return;
		}
	}

	private privateModes(parts: string[], on: boolean): void {
		for (const part of parts) {
			switch (Number.parseInt(part, 10)) {
				case 6:
					this.originMode = on;
					this.moveTo(0, 0);
					break;
				case 7:
					this.autowrap = on;
					if (!on) this.wrapPending = false;
					break;
				case 25:
					this.cursorVisible = on;
					break;
				case 47:
				case 1047:
					this.switchScreen(on, false);
					break;
				case 1049:
					this.switchScreen(on, true);
					break;
				case 2026:
					if (on) this.syncing = true;
					else if (this.syncing) {
						this.syncing = false;
						this.onFrameEnd?.();
					}
					break;
				default:
					break;
			}
		}
	}

	private switchScreen(on: boolean, saveCursor: boolean): void {
		if (on === this.altScreen) return;
		if (on) {
			if (saveCursor) this.altSaved = { row: this.row, col: this.col, pen: { ...this.pen } };
			this.alt = this.emptyBuffer();
			this.lines = this.alt;
			this.altScreen = true;
			this.usedAltScreen = true;
		} else {
			this.lines = this.main;
			this.altScreen = false;
			if (saveCursor && this.altSaved) {
				this.row = Math.min(this.altSaved.row, this.rows - 1);
				this.col = Math.min(this.altSaved.col, this.cols - 1);
				this.pen = { ...this.altSaved.pen };
			}
		}
		this.wrapPending = false;
	}

	private sgr(parts: string[]): void {
		if (parts.length === 0) parts = ["0"];
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			// Colon sub-parameters (`38:2::r:g:b`, `4:3`) arrive in one part.
			const sub = part.split(":");
			const code = sub[0] === "" ? 0 : Number.parseInt(sub[0], 10);
			if (!Number.isFinite(code)) continue;
			if (code === 38 || code === 48 || code === 58) {
				let color: number | undefined;
				if (sub.length > 1) {
					color = this.extendedColor(
						sub.slice(1).map((s) => (s === "" ? Number.NaN : Number.parseInt(s, 10))),
						true,
					);
				} else {
					const rest = parts.slice(i + 1).map((s) => Number.parseInt(s, 10));
					const kind = rest[0];
					if (kind === 5) {
						color = this.extendedColor(rest.slice(0, 2), false);
						i += 2;
					} else if (kind === 2) {
						color = this.extendedColor(rest.slice(0, 4), false);
						i += 4;
					}
				}
				if (color === undefined || code === 58) continue;
				if (code === 38) this.pen.fg = color;
				else this.pen.bg = color;
				continue;
			}
			this.sgrCode(code, sub.length > 1 ? Number.parseInt(sub[1], 10) : undefined);
		}
	}

	/** `[5, n]` or `[2, r, g, b]` (colon form may carry a colorspace id: `[2, id, r, g, b]`). */
	private extendedColor(values: number[], colon: boolean): number | undefined {
		const kind = values[0];
		if (kind === 5) {
			const n = values[1];
			return Number.isFinite(n) && n >= 0 && n <= 255 ? n : undefined;
		}
		if (kind === 2) {
			const rgb = colon && values.length >= 5 ? values.slice(2, 5) : values.slice(1, 4);
			if (rgb.length < 3) return undefined;
			const [r, g, b] = rgb.map((v) => (Number.isFinite(v) ? Math.max(0, Math.min(255, v)) : 0));
			return TRUECOLOR | (r << 16) | (g << 8) | b;
		}
		return undefined;
	}

	private sgrCode(code: number, sub: number | undefined): void {
		const pen = this.pen;
		if (code === 0) {
			pen.fg = DEFAULT_COLOR;
			pen.bg = DEFAULT_COLOR;
			pen.flags = 0;
		} else if (code === 1) pen.flags |= BOLD;
		else if (code === 2) pen.flags |= DIM;
		else if (code === 3) pen.flags |= ITALIC;
		else if (code === 4) {
			if (sub === 0) pen.flags &= ~UNDERLINE;
			else pen.flags |= UNDERLINE;
		} else if (code === 7) pen.flags |= INVERSE;
		else if (code === 8) pen.flags |= HIDDEN;
		else if (code === 9) pen.flags |= STRIKE;
		else if (code === 21) pen.flags |= UNDERLINE;
		else if (code === 22) pen.flags &= ~(BOLD | DIM);
		else if (code === 23) pen.flags &= ~ITALIC;
		else if (code === 24) pen.flags &= ~UNDERLINE;
		else if (code === 27) pen.flags &= ~INVERSE;
		else if (code === 28) pen.flags &= ~HIDDEN;
		else if (code === 29) pen.flags &= ~STRIKE;
		else if (code >= 30 && code <= 37) pen.fg = code - 30;
		else if (code === 39) pen.fg = DEFAULT_COLOR;
		else if (code >= 40 && code <= 47) pen.bg = code - 40;
		else if (code === 49) pen.bg = DEFAULT_COLOR;
		else if (code >= 90 && code <= 97) pen.fg = code - 90 + 8;
		else if (code >= 100 && code <= 107) pen.bg = code - 100 + 8;
	}

	/** Change the size, keeping the top-left of the screen (the program redraws on SIGWINCH). */
	resize(cols: number, rows: number): void {
		const nextCols = Math.max(1, Math.floor(cols));
		const nextRows = Math.max(1, Math.floor(rows));
		if (nextCols === this.cols && nextRows === this.rows) return;
		const reshape = (buffer: Cell[][]): Cell[][] => {
			const out: Cell[][] = [];
			for (let r = 0; r < nextRows; r++) {
				const line = buffer[r] ?? [];
				const next: Cell[] = [];
				for (let c = 0; c < nextCols; c++) next.push(line[c] ?? blank());
				// A wide character cut in half at the new right edge.
				if (next[nextCols - 1] && line[nextCols]?.ch === "") next[nextCols - 1] = blank();
				out.push(next);
			}
			return out;
		};
		this.main = reshape(this.main);
		this.alt = reshape(this.alt);
		this.lines = this.altScreen ? this.alt : this.main;
		this.cols = nextCols;
		this.rows = nextRows;
		this.top = 0;
		this.bottom = nextRows - 1;
		this.row = Math.min(this.row, nextRows - 1);
		this.col = Math.min(this.col, nextCols - 1);
		this.wrapPending = false;
	}

	/** One row as text with SGR escapes only; trailing empty cells dropped. */
	rowAnsi(index: number): string {
		const line = this.lines[index];
		if (!line) return "";
		let end = line.length;
		while (end > 0 && isEmptyCell(line[end - 1])) end--;
		let out = "";
		let style = "";
		for (let c = 0; c < end; c++) {
			const cell = line[c];
			if (cell.ch === "") continue;
			const next = sgrOf(cell.fg, cell.bg, cell.flags);
			if (next !== style) {
				out += style ? `\x1b[0m${next}` : next;
				style = next;
			}
			out += cell.ch;
		}
		if (style) out += "\x1b[0m";
		return out;
	}

	/** Every row of the visible screen, see `rowAnsi`. */
	rowsAnsi(): string[] {
		const rows: string[] = [];
		for (let r = 0; r < this.rows; r++) rows.push(this.rowAnsi(r));
		return rows;
	}

	/**
	 * The program's screen: the visible rows, or, once a full-screen program left the alternate screen (it is
	 * exiting), the last rows it drew there instead of the shell screen behind it.
	 */
	frameRows(): string[] {
		if (this.altScreen || !this.usedAltScreen) return this.rowsAnsi();
		const visible = this.lines;
		this.lines = this.alt;
		try {
			return this.rowsAnsi();
		} finally {
			this.lines = visible;
		}
	}

	/** `[row, col]` of the cursor when the program shows it on its screen. */
	visibleCursor(): [number, number] | undefined {
		if (!this.cursorVisible || (this.usedAltScreen && !this.altScreen)) return undefined;
		return [this.row, this.col];
	}

	/** Plain text of every row (tests, debugging). */
	text(): string[] {
		return this.lines.map((line) =>
			line
				.map((cell) => cell.ch)
				.join("")
				.trimEnd(),
		);
	}
}
