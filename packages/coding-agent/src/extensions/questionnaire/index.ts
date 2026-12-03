/**
 * Built-in `questionnaire` extension: the agent asks the user several questions at once in a form that takes the
 * editor's place. The user checks answers (radio dots for pick-one, boxes for pick-several, or types their own),
 * moves between questions with Tab, reviews, and finishes; the tool returns every answer in one result.
 *
 * Terminal mode, like `inline_display`: the tool and the `/questionnaire` command are registered when
 * `PI_TUI_MODE` is on, the session is not a nested subagent, and `PHI_QUESTIONNAIRE` is not off. The renderer is
 * registered regardless, so a resumed session still shows stored answers. See docs/questionnaire.md.
 *
 * phi remote: the form is on the phone too (core/remote-questions.ts), and the first answer wins. A headless
 * session the hub spawned from the phone has no terminal; it offers the tool as well, answered on the phone only.
 */

import { Type } from "typebox";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { type RemoteQuestionReply, remoteQuestions } from "../../core/remote-questions.ts";
import { isTuiMode } from "../../core/tui-mode.ts";
import { isNestedSubagent } from "../subagents/index.ts";
import { QuestionnaireForm } from "./form.ts";
import { questionnaireRenderers } from "./render.ts";
import {
	type Answer,
	isAnswered,
	QUESTIONNAIRE_TOOL,
	type Question,
	type QuestionnaireDetails,
	type QuestionnaireOutcome,
	type QuestionOption,
} from "./types.ts";

export { QuestionnaireForm } from "./form.ts";
export { QUESTIONNAIRE_TOOL, type QuestionnaireDetails } from "./types.ts";

export const QUESTIONNAIRE_ENV = "PHI_QUESTIONNAIRE";
const OFF_VALUES = new Set(["0", "false", "off", "no"]);

export const MAX_QUESTIONS = 30;
export const MAX_OPTIONS = 30;
const MAX_HEADER_CHARS = 24;

/**
 * A headless session the phi remote hub started for the phone (`PHI_REMOTE_SPAWN_ID`; not an overseer's thread,
 * remote not off): nobody sees its terminal, so its questionnaire is answered on the phone.
 */
export function isRemoteHeadless(env: NodeJS.ProcessEnv = process.env): boolean {
	return !!env.PHI_REMOTE_SPAWN_ID && env.PHI_REMOTE !== "0" && !env.PHI_OVERSEER_SESSION_ID;
}

/**
 * Whether the tool is offered: terminal mode (or a headless session started from the phone), not a nested
 * subagent, and not opted out with PHI_QUESTIONNAIRE.
 */
export function isQuestionnaireEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	if ((!isTuiMode(env) && !isRemoteHeadless(env)) || isNestedSubagent(env)) return false;
	const raw = env[QUESTIONNAIRE_ENV];
	return raw === undefined || !OFF_VALUES.has(raw.trim().toLowerCase());
}

export const QUESTIONNAIRE_DESCRIPTION =
	"Ask the user one or more questions at once in an interactive form in their terminal. Each question gets its own " +
	"answer options, which you choose: the user checks one (or several with `multiSelect`), or types their own answer " +
	"in the 'Other…' row; a question without `options` is free text. The user moves between questions, reviews, and " +
	"finishes; the call blocks until then and returns every answer. If they close the form early you get whatever they " +
	"answered.";

/** The same tool in a headless session started from the phone: the form opens in the phi remote app. */
const REMOTE_DESCRIPTION = QUESTIONNAIRE_DESCRIPTION.replace(
	"in an interactive form in their terminal",
	"in an interactive form in the phi remote app on their phone",
);

const PROMPT_GUIDELINES = [
	"Use questionnaire when you need the user's decisions or preferences before you can go on and the answers are a few clear choices: put every open question in one call (usually 1-8) instead of asking in prose or one question per turn.",
	'Give each question a one-sentence `question`, a 1-2 word `header`, and 2-6 short `options`, with a one-line tradeoff in `description` when it helps. Put your recommended option first and end its label with "(recommended)". Set `multiSelect: true` when several answers can apply; omit `options` for free text. The form already has an "Other…" row, so never add an "Other" option.',
	"Do not use questionnaire for facts you can look up yourself, to ask permission for work you were already asked to do, or when nobody is at the terminal (an autonomous loop).",
];

const OptionSchema = Type.Object({
	label: Type.String({ description: "Short answer the user checks; it comes back verbatim" }),
	description: Type.Optional(Type.String({ description: "One line under the label: what picking it means" })),
});

const QuestionSchema = Type.Object({
	question: Type.String({ description: "The question, one sentence" }),
	header: Type.Optional(Type.String({ description: "1-2 word tab label, e.g. 'Scope' (default Q1, Q2, ...)" })),
	options: Type.Optional(
		Type.Array(OptionSchema, {
			maxItems: MAX_OPTIONS,
			description: "Answer choices, 2-6 is best. Omit for a free-text question",
		}),
	),
	multiSelect: Type.Optional(
		Type.Boolean({ description: "Let the user check several options (default: pick exactly one)" }),
	),
	allowOther: Type.Optional(
		Type.Boolean({ description: "Offer an 'Other…' row the user can type into (default true)" }),
	),
});

const Params = Type.Object({
	questions: Type.Array(QuestionSchema, {
		minItems: 1,
		maxItems: MAX_QUESTIONS,
		description: "The questions, in the order the user sees them",
	}),
	title: Type.Optional(Type.String({ description: "Short heading for the form, e.g. 'Release plan'" })),
});

export interface QuestionnaireParams {
	questions: Array<{
		question: string;
		header?: string;
		options?: Array<{ label: string; description?: string }>;
		multiSelect?: boolean;
		allowOther?: boolean;
	}>;
	title?: string;
}

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const parseIfJson = (value: unknown): unknown => {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
};
const firstString = (...values: unknown[]): string | undefined =>
	values.find((value): value is string => typeof value === "string");
const firstBoolean = (...values: unknown[]): boolean | undefined =>
	values.find((value): value is boolean => typeof value === "boolean");

/**
 * Forgive the common shapes models send before schema validation: `questions` as a JSON string, a question as a bare
 * string, options as bare strings or `{ value }`, and the usual aliases (`prompt`, `label`, `multiple`, ...).
 */
export function prepareQuestionnaireArguments(raw: unknown): QuestionnaireParams {
	const args = parseIfJson(raw);
	if (!isObject(args)) return args as QuestionnaireParams;
	const questions = parseIfJson(args.questions);
	if (!Array.isArray(questions)) return { ...args, questions } as unknown as QuestionnaireParams;
	return {
		...args,
		questions: questions.map((entry) => {
			if (typeof entry === "string") return { question: entry };
			if (!isObject(entry)) return entry;
			const question: Loose = { ...entry };
			question.question = firstString(entry.question, entry.prompt, entry.text) ?? entry.question;
			const header = firstString(entry.header, entry.label, entry.title);
			if (header !== undefined) question.header = header;
			const multiSelect = firstBoolean(entry.multiSelect, entry.multiple, entry.multi_select, entry.multiselect);
			if (multiSelect !== undefined) question.multiSelect = multiSelect;
			const options = parseIfJson(entry.options ?? entry.choices);
			if (Array.isArray(options)) {
				question.options = options.map((option) => {
					if (typeof option === "string") return { label: option };
					if (!isObject(option)) return option;
					const label = firstString(option.label, option.value, option.text);
					return label === undefined ? option : { ...option, label };
				});
			}
			return question;
		}),
	} as QuestionnaireParams;
}

/** Trim, default, dedupe and check the questions; throws a message the model can act on. */
export function normalizeQuestions(params: QuestionnaireParams): Question[] {
	const questions = params.questions ?? [];
	if (questions.length === 0) throw new Error("questionnaire: give at least one question.");
	if (questions.length > MAX_QUESTIONS) {
		throw new Error(`questionnaire: at most ${MAX_QUESTIONS} questions per call; got ${questions.length}.`);
	}
	return questions.map((raw, index) => {
		const text = raw.question?.trim();
		if (!text) throw new Error(`questionnaire: question ${index + 1} has no text.`);
		const seen = new Set<string>();
		const options: QuestionOption[] = [];
		for (const option of raw.options ?? []) {
			const label = option.label?.trim();
			if (!label || seen.has(label)) continue;
			seen.add(label);
			const description = option.description?.trim();
			options.push(description ? { label, description } : { label });
		}
		if (options.length > MAX_OPTIONS) {
			throw new Error(`questionnaire: question ${index + 1} has ${options.length} options; at most ${MAX_OPTIONS}.`);
		}
		const header = (raw.header?.trim() || `Q${index + 1}`).slice(0, MAX_HEADER_CHARS);
		return {
			question: text,
			header,
			options,
			multiSelect: options.length > 0 && raw.multiSelect === true,
			allowOther: options.length === 0 || raw.allowOther !== false,
		};
	});
}

function describeAnswer(answer: Answer | undefined): string {
	if (!isAnswered(answer)) return "(no answer)";
	const parts = [...answer.selected];
	if (answer.other?.trim()) parts.push(`typed: ${answer.other.trim()}`);
	return parts.join("; ");
}

/** The tool result: plain text for the model, details for the transcript. */
export function buildResult(
	questions: Question[],
	outcome: QuestionnaireOutcome,
	title?: string,
): { content: Array<{ type: "text"; text: string }>; details: QuestionnaireDetails } {
	const answered = outcome.answers.filter((answer) => isAnswered(answer)).length;
	let lead: string;
	if (outcome.status === "finished") {
		lead =
			answered === questions.length
				? "The user answered the questionnaire."
				: `The user finished the questionnaire with ${questions.length - answered} of ${questions.length} questions unanswered.`;
	} else if (answered > 0) {
		lead = `The user closed the questionnaire before finishing (${answered} of ${questions.length} answered). Do not guess the missing answers.`;
	} else {
		lead =
			"The user closed the questionnaire without answering. Do not re-ask the same form; go on with what you know or ask in your reply.";
	}
	const body = questions.map((question, index) => {
		const kind = question.multiSelect ? " (several allowed)" : "";
		return `${index + 1}. ${question.header}: ${question.question}${kind}\n   → ${describeAnswer(outcome.answers[index])}`;
	});
	const details: QuestionnaireDetails = {
		status: outcome.status,
		questions: questions.map((question) => ({
			header: question.header,
			question: question.question,
			...(question.multiSelect ? { multiSelect: true } : {}),
		})),
		answers: questions.map((_, index) => {
			const answer = outcome.answers[index];
			return isAnswered(answer) ? answer : null;
		}),
	};
	if (title?.trim()) details.title = title.trim();
	return { content: [{ type: "text", text: `${lead}\n\n${body.join("\n")}` }], details };
}

/** A phone reply as the form's outcome: a phone cancel keeps what it had answered, like Esc in the form. */
function phoneOutcome(reply: RemoteQuestionReply, count: number): QuestionnaireOutcome {
	if (reply.by !== "phone") return { status: "cancelled", answers: new Array(count).fill(undefined) };
	return { status: reply.cancelled ? "cancelled" : "finished", answers: reply.answers };
}

export default function questionnaireExtension(pi: ExtensionAPI): void {
	if (isNestedSubagent()) return;

	// Show stored answers even when the tool itself is not offered (a session resumed without PI_TUI_MODE).
	pi.registerToolRenderer((toolName, next) =>
		toolName === QUESTIONNAIRE_TOOL ? (next() ?? questionnaireRenderers) : next(),
	);

	if (!isQuestionnaireEnabled()) return;
	const onPhone = !isTuiMode() && isRemoteHeadless();

	pi.registerTool({
		name: QUESTIONNAIRE_TOOL,
		label: "Questionnaire",
		description: onPhone ? REMOTE_DESCRIPTION : QUESTIONNAIRE_DESCRIPTION,
		promptSnippet: onPhone
			? "Ask the user several questions at once in a form on their phone (your answer options per question); returns all answers"
			: "Ask the user several questions at once in an interactive terminal form (your answer options per question); returns all answers",
		promptGuidelines: PROMPT_GUIDELINES,
		parameters: Params,
		prepareArguments: prepareQuestionnaireArguments,
		// One form at a time, and never under another tool's output.
		executionMode: "sequential",
		...questionnaireRenderers,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const questions = normalizeQuestions(params);
			const terminal = ctx.hasUI && ctx.mode === "tui";
			if (!terminal && !remoteQuestions.attached) {
				throw new Error(
					`questionnaire needs phi's terminal UI, and this session runs in ${ctx.mode} mode. Ask the questions in your reply instead.`,
				);
			}
			if (signal?.aborted) throw new Error("questionnaire: the call was aborted before the form opened.");
			// On the phone too (phi remote); whichever side answers first closes the other.
			const title = params.title?.trim();
			const ticket = remoteQuestions.ask(
				{ kind: "questionnaire", ...(title ? { title } : {}), questions, toolCallId },
				{ signal },
			);
			if (!terminal) {
				if (!ticket?.exclusive) {
					ticket?.withdraw();
					throw new Error(
						`questionnaire needs phi's terminal UI, and this session runs in ${ctx.mode} mode. Ask the questions in your reply instead.`,
					);
				}
				return buildResult(questions, phoneOutcome(await ticket.reply, questions.length), params.title);
			}
			const outcome = await ctx.ui.custom<QuestionnaireOutcome>((tui, theme, _keybindings, done) => {
				const form = new QuestionnaireForm(questions, theme, {
					title: params.title,
					rows: () => tui.terminal.rows,
					requestRender: () => tui.requestRender(),
					onDone: done,
				});
				const onAbort = () => form.abort();
				signal?.addEventListener("abort", onAbort, { once: true });
				void ticket?.reply.then((reply) => {
					if (reply.by === "phone") form.finishWith(phoneOutcome(reply, questions.length));
				});
				return Object.assign(form, { dispose: () => signal?.removeEventListener("abort", onAbort) });
			});
			ticket?.withdraw();
			return buildResult(questions, outcome, params.title);
		},
	});

	pi.registerCommand("questionnaire", {
		description: "Have the agent ask you its open questions in one checkbox form",
		handler: async (args, ctx) => {
			const topic = args.trim();
			const prompt = topic
				? `Use the questionnaire tool to ask me what you need to know about: ${topic}`
				: "Use the questionnaire tool to ask me every open question you have, all in one form.";
			await pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		},
	});
}
