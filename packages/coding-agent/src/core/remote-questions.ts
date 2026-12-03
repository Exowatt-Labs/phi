/**
 * Questions a session waits on that the phi remote app can answer as well as the terminal
 * (docs/remote-protocol.md, "Questions").
 *
 * Process-wide. Askers (the `questionnaire` tool, the extension runner's select / confirm / input
 * dialogs) call `ask`; the remote extension's session bridge attaches as the owner, publishes
 * `list()` to the hub and hands phone answers to `answer`. The first answer wins: an asker answered
 * in the terminal withdraws its question, and a phone answer settles the ticket so the asker closes
 * its terminal dialog. A session without a terminal (headless, spawned by the hub) attaches as
 * `exclusive`: there the phone is the only way to answer.
 */

import type { PendingQuestion, PendingQuestionItem, QuestionAnswer } from "../remote/protocol.ts";

/** A question with more options than this stays terminal-only (a long picker is no phone form). */
export const MAX_REMOTE_OPTIONS = 100;
export const MAX_REMOTE_QUESTIONS = 30;

export type RemoteQuestionAsk = Pick<PendingQuestion, "kind" | "title" | "questions" | "toolCallId">;

export type RemoteQuestionReply =
	/** The phone answered; `cancelled`: it closed the question (answers hold what it had answered). */
	| { by: "phone"; cancelled: boolean; answers: Array<QuestionAnswer | undefined> }
	/** Nobody will answer from the phone: withdrawn by the asker, aborted, timed out, or the remote went away. */
	| { by: "none"; reason: "withdrawn" | "aborted" | "timeout" | "detached" };

export interface RemoteQuestionTicket {
	readonly id: string;
	/** Only the phone can answer (the session has no terminal). */
	readonly exclusive: boolean;
	/** Settles exactly once. */
	readonly reply: Promise<RemoteQuestionReply>;
	/** The terminal answered or the asker gave up: take the question off the phone. */
	withdraw(): void;
}

export interface RemoteQuestionOwner {
	/** The phone is the only way to answer (no terminal). */
	exclusive: boolean;
	/** The pending list changed. Runs synchronously inside `ask` / `answer` / withdrawals. */
	onChange(): void;
}

export interface RemoteAskOptions {
	signal?: AbortSignal;
	/** The question closes unanswered after this many ms (`PendingQuestion.expiresAt`). */
	timeoutMs?: number;
}

export type RemoteAnswerResult = { ok: true } | { ok: false; code: "not_found" | "bad_request"; message: string };

interface Entry {
	view: PendingQuestion;
	settle(reply: RemoteQuestionReply): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function forwardable(ask: RemoteQuestionAsk): boolean {
	const { questions } = ask;
	if (questions.length === 0 || questions.length > MAX_REMOTE_QUESTIONS) return false;
	return questions.every((question) => {
		if (question.options.length > MAX_REMOTE_OPTIONS) return false;
		const labels = new Set(question.options.map((option) => option.label));
		return labels.size === question.options.length;
	});
}

function copyItem(item: PendingQuestionItem): PendingQuestionItem {
	return {
		question: item.question,
		header: item.header,
		options: item.options.map((option) =>
			option.description ? { label: option.label, description: option.description } : { label: option.label },
		),
		multiSelect: item.multiSelect,
		allowOther: item.allowOther,
		...(item.placeholder ? { placeholder: item.placeholder } : {}),
	};
}

/**
 * Check phone answers against the question, the way the terminal form would produce them: checked
 * labels must be options (returned in option order), one at most unless `multiSelect`, typed text only
 * where allowed, and a pick-one question takes a check or typed text, not both. Questionnaire text is
 * trimmed like the form's; an `input` dialog keeps its text as typed. Returns a message on error.
 */
export function parseAnswers(
	question: PendingQuestion,
	raw: unknown,
	cancel: boolean,
): Array<QuestionAnswer | undefined> | string {
	const count = question.questions.length;
	const out: Array<QuestionAnswer | undefined> = [];
	if (raw !== undefined && raw !== null && (!Array.isArray(raw) || raw.length > count)) {
		return `answers must be a list of at most ${count} entr${count === 1 ? "y" : "ies"}`;
	}
	const list: unknown[] = Array.isArray(raw) ? raw : [];
	for (let index = 0; index < count; index++) {
		const item = question.questions[index];
		const value = list[index];
		if (value === undefined || value === null) {
			out.push(undefined);
			continue;
		}
		const where = count === 1 ? "the answer" : `answer ${index + 1}`;
		if (!isRecord(value)) return `${where} must be an object`;
		const picked = value.selected ?? [];
		if (!Array.isArray(picked) || !picked.every((label) => typeof label === "string")) {
			return `${where}: selected must be a list of option labels`;
		}
		const labels = item.options.map((option) => option.label);
		const unknown = picked.find((label) => !labels.includes(label));
		if (unknown !== undefined) return `${where}: "${unknown}" is not one of the options`;
		const selected = labels.filter((label) => picked.includes(label));
		if (!item.multiSelect && selected.length > 1) return `${where}: pick one option`;
		if (value.other !== undefined && typeof value.other !== "string") return `${where}: other must be text`;
		const typed =
			typeof value.other === "string" ? (question.kind === "input" ? value.other : value.other.trim()) : undefined;
		if (typed && !item.allowOther) return `${where}: this question takes no typed answer`;
		if (typed && selected.length > 0 && !item.multiSelect) return `${where}: pick an option or type an answer`;
		const keepTyped = typed !== undefined && (typed !== "" || question.kind === "input");
		const answer: QuestionAnswer = keepTyped ? { selected, other: typed } : { selected };
		out.push(answer.selected.length > 0 || answer.other !== undefined ? answer : undefined);
	}
	if (!cancel && (question.kind === "select" || question.kind === "confirm") && out[0]?.selected.length !== 1) {
		return "pick one option";
	}
	return out;
}

export class RemoteQuestions {
	private owner: RemoteQuestionOwner | undefined;
	private seq = 0;
	private readonly entries = new Map<string, Entry>();
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	/** Become the owner (the session bridge). Returns the detach function; detaching settles every question. */
	attach(owner: RemoteQuestionOwner): () => void {
		if (this.owner && this.owner !== owner) this.settleAll("detached");
		this.owner = owner;
		return () => {
			if (this.owner !== owner) return;
			this.owner = undefined;
			this.settleAll("detached");
		};
	}

	/** An owner is attached: a question asked now reaches the phone. */
	get attached(): boolean {
		return this.owner !== undefined;
	}

	/**
	 * Put a question on the phone. Undefined when nothing is attached, the signal already fired, or the
	 * question does not fit a phone form (too many options, duplicate labels): the terminal alone asks.
	 */
	ask(question: RemoteQuestionAsk, options: RemoteAskOptions = {}): RemoteQuestionTicket | undefined {
		const owner = this.owner;
		if (!owner || options.signal?.aborted || !forwardable(question)) return undefined;
		const id = `k${++this.seq}`;
		const askedAt = this.now();
		const timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : undefined;
		const view: PendingQuestion = {
			id,
			kind: question.kind,
			...(question.title ? { title: question.title } : {}),
			questions: question.questions.map(copyItem),
			askedAt,
			...(question.toolCallId ? { toolCallId: question.toolCallId } : {}),
			...(timeoutMs ? { expiresAt: askedAt + timeoutMs } : {}),
		};
		let resolve!: (reply: RemoteQuestionReply) => void;
		const reply = new Promise<RemoteQuestionReply>((r) => {
			resolve = r;
		});
		const signal = options.signal;
		const onAbort = () => this.settle(id, { by: "none", reason: "aborted" });
		const timer = timeoutMs
			? setTimeout(() => this.settle(id, { by: "none", reason: "timeout" }), timeoutMs)
			: undefined;
		timer?.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
		this.entries.set(id, {
			view,
			settle: (value) => {
				signal?.removeEventListener("abort", onAbort);
				if (timer) clearTimeout(timer);
				resolve(value);
			},
		});
		owner.onChange();
		return {
			id,
			exclusive: owner.exclusive,
			reply,
			withdraw: () => {
				this.settle(id, { by: "none", reason: "withdrawn" });
			},
		};
	}

	/** Pending questions, oldest first. */
	list(): PendingQuestion[] {
		return [...this.entries.values()].map((entry) => entry.view);
	}

	/** A phone answer (or cancel). `not_found` once the question was answered elsewhere or withdrawn. */
	answer(id: string, input: { answers?: unknown; cancel?: boolean }): RemoteAnswerResult {
		const entry = this.entries.get(id);
		if (!entry) return { ok: false, code: "not_found", message: `question ${id} is no longer waiting for an answer` };
		const cancel = input.cancel === true;
		const answers = parseAnswers(entry.view, input.answers, cancel);
		if (typeof answers === "string") return { ok: false, code: "bad_request", message: answers };
		this.settle(id, { by: "phone", cancelled: cancel, answers });
		return { ok: true };
	}

	private settle(id: string, reply: RemoteQuestionReply): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		this.entries.delete(id);
		entry.settle(reply);
		this.owner?.onChange();
	}

	private settleAll(reason: "detached"): void {
		const entries = [...this.entries.values()];
		this.entries.clear();
		for (const entry of entries) entry.settle({ by: "none", reason });
	}
}

/** The process's broker (one top-level session per phi process). */
export const remoteQuestions = new RemoteQuestions();

// ---------------------------------------------------------------------------------------------
// Extension dialogs (ctx.ui.select / confirm / input)
// ---------------------------------------------------------------------------------------------

export function selectAsk(title: string, options: readonly string[]): RemoteQuestionAsk {
	const labels = [...new Set(options)];
	return {
		kind: "select",
		questions: [
			{
				question: title,
				header: "Choose",
				options: labels.map((label) => ({ label })),
				multiSelect: false,
				allowOther: false,
			},
		],
	};
}

export function confirmAsk(title: string, message: string): RemoteQuestionAsk {
	const options = [{ label: "Yes" }, { label: "No" }];
	const item = { header: "Confirm", options, multiSelect: false, allowOther: false };
	return message.trim()
		? { kind: "confirm", title, questions: [{ question: message, ...item }] }
		: { kind: "confirm", questions: [{ question: title, ...item }] };
}

export function inputAsk(title: string, placeholder?: string): RemoteQuestionAsk {
	return {
		kind: "input",
		questions: [
			{
				question: title,
				header: "Answer",
				options: [],
				multiSelect: false,
				allowOther: true,
				...(placeholder ? { placeholder } : {}),
			},
		],
	};
}

export interface DialogOptions {
	signal?: AbortSignal;
	timeout?: number;
}

/**
 * Show a dialog in the terminal (or RPC host) and on the phone at once: the first answer wins and
 * closes the other (the local dialog through its abort signal). An exclusive owner (no terminal) means
 * the phone alone; with nothing attached, or a question the phone cannot show, the terminal alone.
 * A phone cancel, an abort or a timeout resolves `fallback`, as the terminal dialog would.
 */
export function raceDialog<T>(
	broker: RemoteQuestions,
	ask: RemoteQuestionAsk,
	opts: DialogOptions | undefined,
	local: (opts: DialogOptions | undefined) => Promise<T>,
	fromPhone: (answers: Array<QuestionAnswer | undefined>) => T,
	fallback: T,
): Promise<T> {
	const ticket = broker.ask(ask, { signal: opts?.signal, timeoutMs: opts?.timeout });
	if (!ticket) return local(opts);
	if (ticket.exclusive) {
		return ticket.reply.then((reply) =>
			reply.by === "phone" && !reply.cancelled ? fromPhone(reply.answers) : fallback,
		);
	}
	const phoneWon = new AbortController();
	const signal = opts?.signal ? AbortSignal.any([opts.signal, phoneWon.signal]) : phoneWon.signal;
	let dialog: Promise<T>;
	try {
		dialog = local({ ...opts, signal });
	} catch (error) {
		ticket.withdraw();
		throw error;
	}
	return new Promise<T>((resolve, reject) => {
		let done = false;
		void ticket.reply.then((reply) => {
			if (done || reply.by !== "phone") return;
			done = true;
			resolve(reply.cancelled ? fallback : fromPhone(reply.answers));
			phoneWon.abort();
		});
		dialog.then(
			(value) => {
				if (done) return;
				done = true;
				ticket.withdraw();
				resolve(value);
			},
			(error: unknown) => {
				if (done) return;
				done = true;
				ticket.withdraw();
				reject(error);
			},
		);
	});
}
