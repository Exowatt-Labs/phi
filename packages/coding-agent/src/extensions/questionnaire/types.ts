/** Shared shapes of the `questionnaire` tool: the questions the agent asks and the answers that come back. */

export const QUESTIONNAIRE_TOOL = "questionnaire";

export interface QuestionOption {
	label: string;
	description?: string;
}

/** A question after normalization: every field the form needs is set. */
export interface Question {
	question: string;
	/** Short tab label. */
	header: string;
	/** Empty for a free-text question. */
	options: QuestionOption[];
	multiSelect: boolean;
	/** Offer an "Other…" row the user can type into (lists only; a free-text question is all typing). */
	allowOther: boolean;
}

export interface Answer {
	/** Labels of the checked options, in option order. */
	selected: string[];
	/** Text the user typed (the "Other…" row, or a free-text question). */
	other?: string;
}

export type QuestionnaireStatus = "finished" | "cancelled";

/** What the form resolves with: one answer slot per question, undefined when left unanswered. */
export interface QuestionnaireOutcome {
	status: QuestionnaireStatus;
	answers: Array<Answer | undefined>;
}

/** Persisted with the tool result, so the transcript (and a resumed session) shows the answers. */
export interface QuestionnaireDetails {
	status: QuestionnaireStatus;
	title?: string;
	questions: Array<{ header: string; question: string; multiSelect?: boolean }>;
	/** Index-aligned with `questions`; null for no answer. */
	answers: Array<Answer | null>;
}

export function isAnswered(answer: Answer | undefined | null): answer is Answer {
	return !!answer && (answer.selected.length > 0 || !!answer.other?.trim());
}

/** One line of an answer: the checked labels, then the typed text. */
export function answerText(answer: Answer): string {
	const parts = [...answer.selected];
	if (answer.other?.trim()) parts.push(answer.other.trim());
	return parts.join(", ");
}
