/**
 * The questionnaire form: a keyboard-driven panel that takes the editor's place while the agent waits for answers.
 *
 * One tab per question plus a review tab. Single-choice questions draw radio dots and move on as soon as an option
 * is picked; multiple-choice questions draw check boxes. Every list can carry an "Other…" row the user types into,
 * and a question without options is a free-text field. Rendering is pure (state in, lines out), so the form is fast
 * and testable without a terminal.
 */

import {
	type Component,
	type Focusable,
	Input,
	Key,
	matchesKey,
	parseKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { type Answer, answerText, isAnswered, type Question, type QuestionnaireOutcome } from "./types.ts";

export interface QuestionnaireFormOptions {
	title?: string;
	/** Terminal height, so a long option list scrolls inside the form instead of off the screen. */
	rows?: () => number;
	requestRender?: () => void;
	onDone: (outcome: QuestionnaireOutcome) => void;
}

const RADIO_ON = "●";
const RADIO_OFF = "○";
const BOX_ON = "■";
const BOX_OFF = "□";
/** Width of " › 1 ● " in front of every option row; wrapped labels and descriptions indent to it. */
const ROW_INDENT = 7;
/** Lines the form spends outside the option list: borders, title, tabs, blanks, hints. */
const CHROME_LINES = 10;

export class QuestionnaireForm implements Component, Focusable {
	private readonly questions: Question[];
	private readonly theme: Theme;
	private readonly options: QuestionnaireFormOptions;
	private readonly cursor: number[];
	private readonly checked: Set<number>[];
	private readonly typed: string[];
	private readonly input: Input;
	private tab = 0;
	private editing = false;
	private armedCancel = false;
	private closed = false;
	private _focused = false;
	private cache: { width: number; lines: string[] } | undefined;

	constructor(questions: Question[], theme: Theme, options: QuestionnaireFormOptions) {
		if (questions.length === 0) throw new Error("questionnaire: no questions");
		this.questions = questions;
		this.theme = theme;
		this.options = options;
		this.cursor = questions.map(() => 0);
		this.checked = questions.map(() => new Set<number>());
		this.typed = questions.map(() => "");
		this.input = new Input({
			prompt: "",
			placeholder: "type your answer",
			placeholderStyle: (text) => theme.fg("dim", text),
		});
		this.enterTab(0);
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.syncInputFocus();
	}

	/** Current answers, one slot per question (undefined when unanswered). */
	answers(): Array<Answer | undefined> {
		return this.questions.map((_, index) => this.answerFor(index));
	}

	/** Index of the tab on screen; `questions.length` is the review tab. */
	currentTab(): number {
		return this.tab;
	}

	isEditing(): boolean {
		return this.editing;
	}

	/** Close the form from outside (the tool call was aborted). */
	abort(): void {
		this.close("cancelled");
	}

	/** Close the form with answers given elsewhere (the phi remote phone answered first). */
	finishWith(outcome: QuestionnaireOutcome): void {
		if (this.closed) return;
		this.closed = true;
		this.editing = false;
		this.syncInputFocus();
		this.options.onDone(outcome);
	}

	invalidate(): void {
		this.cache = undefined;
	}

	// ---------------------------------------------------------------- state

	private get count(): number {
		return this.questions.length;
	}

	private get tabCount(): number {
		return this.count === 1 ? 1 : this.count + 1;
	}

	private onReview(): boolean {
		return this.tab === this.count;
	}

	/** A question without options; never the review tab (`index === count`), which has no text field. */
	private isFreeText(index: number): boolean {
		const question = this.questions[index];
		return question !== undefined && question.options.length === 0;
	}

	/** Rows of a list question: its options, then "Other…" when allowed. */
	private rowCount(index: number): number {
		const question = this.questions[index];
		return question.options.length + (question.allowOther ? 1 : 0);
	}

	private isOtherRow(index: number, row: number): boolean {
		const question = this.questions[index];
		return question.allowOther && row === question.options.length;
	}

	private answerFor(index: number): Answer | undefined {
		const question = this.questions[index];
		const selected = question.options.filter((_, row) => this.checked[index].has(row)).map((option) => option.label);
		const other = this.typed[index].trim();
		const answer: Answer = other ? { selected, other } : { selected };
		return isAnswered(answer) ? answer : undefined;
	}

	private answeredCount(): number {
		return this.questions.filter((_, index) => this.answerFor(index)).length;
	}

	private changed(): void {
		this.cache = undefined;
		this.options.requestRender?.();
	}

	private syncInputFocus(): void {
		this.input.focused = this._focused && this.editing;
	}

	private close(status: QuestionnaireOutcome["status"]): void {
		if (this.closed) return;
		this.closed = true;
		this.editing = false;
		this.syncInputFocus();
		this.options.onDone({ status, answers: this.answers() });
	}

	/** Keep what is in the text field as the typed answer. */
	private commitTyped(): void {
		if (!this.editing || this.onReview()) return;
		const value = this.input.getValue().trim();
		this.typed[this.tab] = value;
		if (value && !this.questions[this.tab].multiSelect) this.checked[this.tab].clear();
	}

	private enterTab(tab: number): void {
		this.tab = tab;
		this.editing = !this.onReview() && this.isFreeText(tab);
		if (this.editing) this.input.setValue(this.typed[tab]);
		this.syncInputFocus();
	}

	private goTo(tab: number): void {
		this.commitTyped();
		this.enterTab(((tab % this.tabCount) + this.tabCount) % this.tabCount);
		this.changed();
	}

	/** After an answer: the next unanswered question, else the review tab (or done, for a single question). */
	private advance(): void {
		this.commitTyped();
		if (this.count === 1) {
			this.close("finished");
			return;
		}
		for (let step = 1; step < this.count; step++) {
			const index = (this.tab + step) % this.count;
			if (!this.answerFor(index)) {
				this.enterTab(index);
				this.changed();
				return;
			}
		}
		this.enterTab(this.count);
		this.changed();
	}

	private beginTyping(): void {
		this.editing = true;
		this.input.setValue(this.typed[this.tab]);
		this.syncInputFocus();
		this.changed();
	}

	/** Pick a row: open the text field on "Other…", check a radio (and move on), or toggle a box. */
	private activate(row: number, moveOn: boolean): void {
		const index = this.tab;
		const question = this.questions[index];
		this.cursor[index] = row;
		if (this.isOtherRow(index, row)) {
			this.beginTyping();
			return;
		}
		if (question.multiSelect) {
			if (this.checked[index].has(row)) this.checked[index].delete(row);
			else this.checked[index].add(row);
			this.changed();
			return;
		}
		this.checked[index] = new Set([row]);
		this.typed[index] = "";
		if (moveOn) this.advance();
		else this.changed();
	}

	// ---------------------------------------------------------------- input

	handleInput(data: string): void {
		if (this.closed) return;
		const armed = this.armedCancel;
		if (armed) {
			this.armedCancel = false;
			this.cache = undefined;
		}

		if (matchesKey(data, Key.ctrl("c"))) {
			this.close("cancelled");
			return;
		}
		if (matchesKey(data, Key.escape)) {
			if (this.editing && !this.isFreeText(this.tab)) {
				// Leave the "Other…" field without keeping what was typed.
				this.editing = false;
				this.syncInputFocus();
				this.changed();
				return;
			}
			// Esc with answers on the form asks once more, so a stray key does not throw them away.
			if (armed || this.answeredCount() === 0) this.close("cancelled");
			else {
				this.armedCancel = true;
				this.changed();
			}
			return;
		}
		if (this.tabCount > 1) {
			if (matchesKey(data, Key.tab)) {
				this.goTo(this.tab + 1);
				return;
			}
			if (matchesKey(data, Key.shift("tab"))) {
				this.goTo(this.tab - 1);
				return;
			}
		}

		// The review tab has no text field: its keys, Enter above all, never go to a typed answer's input.
		if (this.editing && !this.onReview()) {
			if (matchesKey(data, Key.enter)) {
				this.commitTyped();
				this.editing = this.isFreeText(this.tab);
				this.syncInputFocus();
				if (this.typed[this.tab]) this.advance();
				else this.changed();
				return;
			}
			this.input.handleInput(data);
			this.changed();
			return;
		}

		if (this.tabCount > 1) {
			if (matchesKey(data, Key.right)) {
				this.goTo(this.tab + 1);
				return;
			}
			if (matchesKey(data, Key.left)) {
				this.goTo(this.tab - 1);
				return;
			}
		}

		const key = parseKey(data) ?? data;
		const digit = /^[1-9]$/.test(key) ? Number(key) - 1 : undefined;

		if (this.onReview()) {
			if (matchesKey(data, Key.enter)) this.close("finished");
			else if (digit !== undefined && digit < this.count) this.goTo(digit);
			else if (armed) this.changed();
			return;
		}

		const index = this.tab;
		const rows = this.rowCount(index);
		const question = this.questions[index];
		if (matchesKey(data, Key.up) || key === "k") {
			this.cursor[index] = Math.max(0, this.cursor[index] - 1);
			this.changed();
		} else if (matchesKey(data, Key.down) || key === "j") {
			this.cursor[index] = Math.min(rows - 1, this.cursor[index] + 1);
			this.changed();
		} else if (digit !== undefined) {
			if (digit < rows) this.activate(digit, true);
		} else if (matchesKey(data, Key.space)) {
			this.activate(this.cursor[index], false);
		} else if (matchesKey(data, Key.enter)) {
			const row = this.cursor[index];
			if (this.isOtherRow(index, row)) this.beginTyping();
			else if (!question.multiSelect) this.activate(row, true);
			else {
				if (!this.answerFor(index)) this.checked[index].add(row);
				this.advance();
			}
		} else if (armed) {
			this.changed();
		}
	}

	// ---------------------------------------------------------------- render

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const w = Math.max(1, width);
		const t = this.theme;
		const lines: string[] = [];
		const border = t.fg("border", "─".repeat(w));

		lines.push(border);
		lines.push(this.renderTitle(w));
		if (this.tabCount > 1) lines.push(this.renderTabs(w));
		lines.push("");
		if (this.onReview()) this.renderReview(lines, w);
		else this.renderQuestion(lines, w);
		lines.push("");
		for (const line of wrapTextWithAnsi(this.hints(), Math.max(1, w - 1))) lines.push(` ${line}`);
		lines.push(border);

		const out = lines.map((line) => (visibleWidth(line) > w ? truncateToWidth(line, w, "…") : line));
		this.cache = { width, lines: out };
		return out;
	}

	private renderTitle(w: number): string {
		const t = this.theme;
		const title = this.options.title?.trim() || (this.count === 1 ? "Question" : "Questions");
		const counter = this.count === 1 ? "" : this.onReview() ? "review" : `${this.tab + 1} of ${this.count}`;
		const right = counter ? `${counter} ` : "";
		const room = Math.max(1, w - 1 - visibleWidth(right) - 1);
		const left = truncateToWidth(title, room, "…");
		const gap = Math.max(1, w - 1 - visibleWidth(left) - visibleWidth(right));
		return ` ${t.fg("accent", t.bold(left))}${" ".repeat(gap)}${t.fg("dim", right)}`;
	}

	private renderTabs(w: number): string {
		const t = this.theme;
		const allAnswered = this.answeredCount() === this.count;
		const finishText = " ✓ Finish ";
		const finish = this.onReview()
			? t.bg("selectedBg", t.fg("text", finishText))
			: t.fg(allAnswered ? "success" : "dim", finishText);
		const full = this.questions.map((question, index) => {
			const answered = !!this.answerFor(index);
			const mark = answered ? BOX_ON : BOX_OFF;
			if (index === this.tab) return t.bg("selectedBg", t.fg("text", ` ${mark} ${question.header} `));
			return ` ${t.fg(answered ? "success" : "dim", mark)} ${t.fg("muted", question.header)} `;
		});
		const bar = ` ${full.join("")}${finish}`;
		if (visibleWidth(bar) <= w) return bar;
		// Too many tabs for the width: marks only, then the current question's header.
		const marks = this.questions.map((_, index) => {
			const answered = !!this.answerFor(index);
			const mark = answered ? BOX_ON : BOX_OFF;
			if (index === this.tab) return t.bg("selectedBg", t.fg("text", mark));
			return t.fg(answered ? "success" : "dim", mark);
		});
		const current = this.onReview() ? "" : `  ${t.fg("muted", this.questions[this.tab].header)}`;
		return ` ${marks.join("")} ${finish}${current}`;
	}

	private renderQuestion(lines: string[], w: number): void {
		const t = this.theme;
		const index = this.tab;
		const question = this.questions[index];
		const questionLines = wrapTextWithAnsi(t.bold(question.question), Math.max(1, w - 2));
		for (const line of questionLines) lines.push(` ${line}`);
		const kind = this.isFreeText(index)
			? "Type your answer"
			: question.multiSelect
				? "Check all that apply"
				: "Pick one";
		lines.push(` ${t.fg("dim", kind)}`);
		lines.push("");

		if (this.isFreeText(index)) {
			const field = this.input.render(Math.max(1, w - 3))[0] ?? "";
			lines.push(` ${t.fg("accent", "›")} ${field}`);
			return;
		}

		const rows: string[][] = [];
		for (let row = 0; row < this.rowCount(index); row++) rows.push(this.renderRow(index, row, w));
		const budget = Math.max(4, (this.options.rows?.() ?? 40) - CHROME_LINES - questionLines.length);
		const { start, end } = visibleWindow(
			rows.map((r) => r.length),
			this.cursor[index],
			budget,
		);
		if (start > 0) lines.push(` ${t.fg("dim", `  ↑ ${start} more`)}`);
		for (let row = start; row < end; row++) lines.push(...rows[row]);
		if (end < rows.length) lines.push(` ${t.fg("dim", `  ↓ ${rows.length - end} more`)}`);
	}

	private renderRow(index: number, row: number, w: number): string[] {
		const t = this.theme;
		const question = this.questions[index];
		const atCursor = this.cursor[index] === row;
		const pointer = atCursor ? t.fg("accent", "›") : " ";
		const number = row < 9 ? t.fg("dim", String(row + 1)) : " ";
		const other = this.isOtherRow(index, row);
		const typed = this.typed[index];
		const on = other ? !!typed : this.checked[index].has(row);
		const glyph = question.multiSelect ? (on ? BOX_ON : BOX_OFF) : on ? RADIO_ON : RADIO_OFF;
		const prefix = ` ${pointer} ${number} ${on ? t.fg("accent", glyph) : t.fg("dim", glyph)} `;
		const labelWidth = Math.max(1, w - ROW_INDENT);
		const indent = " ".repeat(ROW_INDENT);
		const out: string[] = [];

		if (other && this.editing) {
			out.push(`${prefix}${this.input.render(labelWidth)[0] ?? ""}`);
			return out;
		}
		const label = other ? (typed ? `Other: ${typed}` : "Other…") : question.options[row].label;
		const styled = atCursor ? t.fg("accent", label) : other && !typed ? t.fg("muted", label) : t.fg("text", label);
		wrapTextWithAnsi(styled, labelWidth).forEach((line, i) => {
			out.push(`${i === 0 ? prefix : indent}${line}`);
		});
		const description = other ? undefined : question.options[row].description;
		if (description) {
			for (const line of wrapTextWithAnsi(t.fg("muted", description), labelWidth)) out.push(`${indent}${line}`);
		}
		return out;
	}

	private renderReview(lines: string[], w: number): void {
		const t = this.theme;
		const headerWidth = Math.min(18, Math.max(...this.questions.map((q) => visibleWidth(q.header))));
		// " 1  Header  answer": space, number, two spaces, header, two spaces.
		const lead = headerWidth + 6;
		const answerWidth = Math.max(1, w - lead);
		lines.push(` ${t.bold("Review your answers")}`);
		lines.push("");
		this.questions.forEach((question, index) => {
			const answer = this.answerFor(index);
			const number = index < 9 ? t.fg("dim", String(index + 1)) : " ";
			const header = truncateToWidth(question.header, headerWidth, "…");
			const pad = " ".repeat(Math.max(0, headerWidth - visibleWidth(header)));
			const value = answer ? t.fg("text", answerText(answer)) : t.fg("warning", "no answer");
			wrapTextWithAnsi(value, answerWidth).forEach((line, i) => {
				lines.push(i === 0 ? ` ${number}  ${t.fg("muted", header)}${pad}  ${line}` : `${" ".repeat(lead)}${line}`);
			});
		});
	}

	private hints(): string {
		const t = this.theme;
		if (this.armedCancel) {
			return `${t.fg("warning", "esc again discards your answers")}${t.fg("dim", " · any other key keeps them")}`;
		}
		const hint = (key: string, what: string) => `${t.fg("dim", key)} ${t.fg("muted", what)}`;
		const many = this.tabCount > 1;
		const parts: string[] = [];
		if (this.onReview()) {
			const missing = this.count - this.answeredCount();
			parts.push(hint("enter", missing ? `finish (${missing} unanswered)` : "finish"));
			parts.push(hint("1-9", "change an answer"));
			parts.push(hint("shift+tab", "back"));
		} else if (this.editing) {
			parts.push(hint("enter", "save"));
			if (!this.isFreeText(this.tab)) parts.push(hint("esc", "back"));
			if (many) parts.push(hint("tab", "next"));
		} else if (this.questions[this.tab].multiSelect) {
			parts.push(hint("↑↓", "move"), hint("space", "check"), hint("enter", "done"));
			if (many) parts.push(hint("tab", "skip"));
		} else {
			parts.push(hint("↑↓", "move"), hint("enter", "pick"), hint("1-9", "quick pick"));
			if (many) parts.push(hint("tab", "skip"));
		}
		if (!this.editing || this.isFreeText(this.tab)) parts.push(hint("esc", "cancel"));
		return parts.join("  ");
	}
}

/**
 * Rows to show so the cursor stays visible and the list fits `budget` lines. Row heights differ (descriptions
 * wrap); one line each is kept for the "↑ more" / "↓ more" markers when the list is cut.
 */
export function visibleWindow(heights: number[], cursor: number, budget: number): { start: number; end: number } {
	const total = heights.reduce((sum, h) => sum + h, 0);
	if (total <= budget) return { start: 0, end: heights.length };
	const room = Math.max(1, budget - 2);
	const at = Math.min(Math.max(0, cursor), heights.length - 1);
	let start = at;
	let end = at + 1;
	let used = heights[at];
	// Grow downward first (what comes next), then upward, one row at a time.
	for (let grew = true; grew; ) {
		grew = false;
		if (end < heights.length && used + heights[end] <= room) {
			used += heights[end++];
			grew = true;
		}
		if (start > 0 && used + heights[start - 1] <= room) {
			used += heights[--start];
			grew = true;
		}
	}
	return { start, end };
}
