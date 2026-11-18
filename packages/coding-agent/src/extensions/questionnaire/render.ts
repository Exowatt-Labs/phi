/**
 * Transcript rendering for `questionnaire`: a one-line call header ("3 questions · Scope, Priority, Deadline") and,
 * once the user finishes, one line per question with the answer. Answers are short and are the point of the call, so
 * they show in every display mode.
 */

import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ToolRenderers } from "../../core/extensions/types.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { answerText, isAnswered, type QuestionnaireDetails } from "./types.ts";

/** Questions listed while the block is collapsed; the rest are behind the expand key. */
export const COLLAPSED_MAX_QUESTIONS = 12;

function headersOf(args: unknown): string[] {
	const questions = (args as { questions?: unknown } | undefined)?.questions;
	if (!Array.isArray(questions)) return [];
	return questions.map((question, index) => {
		const q = (question ?? {}) as { header?: unknown; question?: unknown };
		if (typeof q.header === "string" && q.header.trim()) return q.header.trim();
		return `Q${index + 1}`;
	});
}

export function describeCall(args: unknown): string {
	const title = (args as { title?: unknown } | undefined)?.title;
	const headers = headersOf(args);
	const parts: string[] = [];
	if (typeof title === "string" && title.trim()) parts.push(title.trim());
	if (headers.length) parts.push(`${headers.length} question${headers.length === 1 ? "" : "s"}`);
	if (headers.length > 1) parts.push(truncateToWidth(headers.join(", "), 60, "…"));
	return parts.join(" · ");
}

export function renderAnswers(details: QuestionnaireDetails, theme: Theme, expanded: boolean): string {
	const lines: string[] = [];
	if (details.status === "cancelled") lines.push(theme.fg("warning", "Closed without finishing"));
	const headerWidth = Math.min(18, Math.max(0, ...details.questions.map((q) => visibleWidth(q.header))));
	const shown = expanded ? details.questions.length : Math.min(details.questions.length, COLLAPSED_MAX_QUESTIONS);
	for (let index = 0; index < shown; index++) {
		const question = details.questions[index];
		const answer = details.answers[index];
		const header = truncateToWidth(question.header, headerWidth, "…");
		const pad = " ".repeat(Math.max(0, headerWidth - visibleWidth(header)));
		const mark = isAnswered(answer) ? theme.fg("success", "✓") : theme.fg("dim", "–");
		const value = isAnswered(answer) ? theme.fg("text", answerText(answer)) : theme.fg("dim", "no answer");
		lines.push(`${mark} ${theme.fg("muted", header)}${pad}  ${value}`);
	}
	if (shown < details.questions.length) {
		lines.push(theme.fg("dim", `… ${details.questions.length - shown} more (expand to see all)`));
	}
	return lines.join("\n");
}

export const questionnaireRenderers: ToolRenderers = {
	renderCall(args, theme: Theme) {
		const label = describeCall(args);
		return new Text(
			`${theme.fg("accent", "?")} ${theme.fg("toolTitle", theme.bold("questionnaire"))}${label ? ` ${theme.fg("muted", label)}` : ""}`,
			0,
			0,
		);
	},
	renderResult(result, options, theme: Theme, context) {
		const details = result.details as QuestionnaireDetails | undefined;
		if (context.isError || !details || !Array.isArray(details.questions)) {
			const text = result.content
				.filter((c) => c.type === "text")
				.map((c) => ("text" in c ? String(c.text) : ""))
				.join("\n");
			return new Text(theme.fg(context.isError ? "error" : "dim", text.split("\n").slice(0, 6).join("\n")), 0, 0);
		}
		return new Text(renderAnswers(details, theme, options.expanded), 0, 0);
	},
};
