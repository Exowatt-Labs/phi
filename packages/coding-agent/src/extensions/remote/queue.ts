/**
 * The session's message queue as the phone sees it (`SessionSummary.queue` / `LiveState.queue`).
 *
 * phi's queue is two lists of texts (steering, follow-up) announced whole on every change
 * (`queue_update`). This mirror gives each queued text a stable id, remembers which app prompt
 * (`clientId`) queued it, and pairs each delivered message with the `user` item it becomes, so the
 * phone can turn its queued bubble into the user bubble in place: the bridge emits that user item
 * (with `queueIds`) first and the shorter queue right after — no gap, no duplicate.
 *
 * Pure: no session or hub access, so every transition is unit-testable.
 */

import { isAgentChannelText } from "../../core/agent-channel.ts";
import type { PromptImage, QueuedMessage } from "../../remote/protocol.ts";
import { typedUserText } from "./transcript.ts";

type Mode = QueuedMessage["mode"];

interface Entry {
	id: string;
	/** As queued (expanded). */
	text: string;
	mode: Mode;
	ts: number;
	source: NonNullable<QueuedMessage["source"]>;
	clientId?: string;
	images?: PromptImage[];
}

/** An app prompt on its way into the session: queued (busy) or started (idle). */
interface Expectation {
	/** Pre-assigned queue id (queued prompts only). */
	queueId?: string;
	clientId?: string;
	mode: Mode;
	/** As sent by the app (`/skill:x args` is expanded by the session). */
	text: string;
	images?: PromptImage[];
	queued: boolean;
	at: number;
}

/** Removed entries waiting for the user message they were delivered as. */
interface Removed {
	entry: Entry;
	at: number;
}

/** What a user `message_start` delivered: the queue entries and app prompts it carries. */
export interface Delivery {
	queueIds: string[];
	clientIds: string[];
}

export interface QueueMirrorOptions {
	now?: () => number;
	/** Interactive session: a queued text no app prompt explains was typed in the terminal. */
	interactive: boolean;
}

/** Expectations and removed entries older than this are dropped. */
const EXPECT_TTL_MS = 30_000;
/** A removal not followed by its message_start is published after this long anyway. */
export const DELIVERY_WAIT_MS = 1000;
const MAX_ENTRIES = 200;

/** Whether `queued` (as the session holds it) is what the app sent as `sent`. */
function sameText(sent: string, queued: string): boolean {
	if (sent === queued) return true;
	const typed = typedUserText(queued);
	if (typed === sent || typed.trim() === sent.trim()) return true;
	// `/skill:x args` became `<skill name="x" ...>`; `/template` became its body.
	const skill = /^\/skill:([^\s]+)/.exec(sent)?.[1];
	if (skill) return queued.startsWith(`<skill name="${skill}"`);
	return false;
}

export class QueueMirror {
	private entries: Entry[] = [];
	private expectations: Expectation[] = [];
	private removed: Removed[] = [];
	/** Send now: entries taken out of phi's queue, still shown until their combined prompt starts. */
	private sending: { entries: Entry[]; text: string; at: number } | undefined;
	/** Unqueue: the entries being queued again, shown until they are back (or the wait ends). */
	private hold: { entries: Entry[]; until: number } | undefined;
	private seq = 0;
	private readonly now: () => number;
	private readonly interactive: boolean;

	constructor(options: QueueMirrorOptions) {
		this.now = options.now ?? Date.now;
		this.interactive = options.interactive;
	}

	/**
	 * An app `session.prompt` is about to be handed to the session. `queued`: the session is busy, so
	 * it will be queued; returns its pre-assigned queue id.
	 */
	expect(input: {
		text: string;
		mode: Mode;
		clientId?: string;
		images?: PromptImage[];
		queued: boolean;
	}): string | undefined {
		this.prune();
		const queueId = input.queued ? this.nextId() : undefined;
		this.expectations.push({
			...(queueId ? { queueId } : {}),
			...(input.clientId ? { clientId: input.clientId } : {}),
			...(input.images && input.images.length > 0 ? { images: input.images } : {}),
			mode: input.mode,
			text: input.text,
			queued: input.queued,
			at: this.now(),
		});
		return queueId;
	}

	/** Forget a pending expectation (the prompt failed before reaching the queue). */
	unexpect(queueId: string | undefined, clientId: string | undefined): void {
		this.expectations = this.expectations.filter(
			(e) => !((queueId && e.queueId === queueId) || (!queueId && clientId && e.clientId === clientId)),
		);
	}

	/**
	 * A `queue_update`. Returns whether the visible queue changed and whether something was removed.
	 * Agent traffic an older sender queued as a user message (`isAgentChannelText`) is not the user's:
	 * it is never mirrored, so it never shows on the phone, never gets a queue id and never pairs.
	 */
	update(allSteering: readonly string[], allFollowUp: readonly string[]): { changed: boolean; removed: number } {
		this.prune();
		const steering = allSteering.filter((text) => !isAgentChannelText(text));
		const followUp = allFollowUp.filter((text) => !isAgentChannelText(text));
		const before = this.entries.map((e) => e.id).join(",");
		const next: (Entry | { text: string; mode: Mode })[] = [];
		let removed = 0;
		for (const [mode, texts] of [
			["steer", steering],
			["followUp", followUp],
		] as const) {
			const old = this.entries.filter((e) => e.mode === mode);
			let cursor = 0;
			const kept = new Set<Entry>();
			for (const text of texts) {
				let match: Entry | undefined;
				for (let index = cursor; index < old.length; index++) {
					if (old[index].text === text && !kept.has(old[index])) {
						match = old[index];
						cursor = index + 1;
						break;
					}
				}
				if (match) {
					kept.add(match);
					next.push(match);
				} else {
					next.push({ text, mode });
				}
			}
			for (const entry of old) {
				if (!kept.has(entry)) {
					this.removed.push({ entry, at: this.now() });
					removed++;
				}
			}
		}
		// New texts: app prompts by text first, then by order (a prompt template changed its text).
		const isEntry = (value: Entry | { text: string; mode: Mode }): value is Entry => "id" in value;
		for (let index = 0; index < next.length; index++) {
			const value = next[index];
			if (!isEntry(value)) {
				const adopted = this.adoptByText(value.text, value.mode);
				if (adopted) next[index] = adopted;
			}
		}
		this.entries = next
			.map((value) => (isEntry(value) ? value : this.adopt(value.text, value.mode)))
			.slice(0, MAX_ENTRIES);
		return { changed: before !== this.entries.map((e) => e.id).join(","), removed };
	}

	/**
	 * A user message starts. Pairs it with the queued entries it delivers (same text, removed just
	 * before) or the app prompt that started it; returns undefined when it is neither.
	 */
	deliver(text: string): Delivery | undefined {
		this.prune();
		// Agent traffic delivers no queued entry and no app prompt (it is never mirrored).
		if (isAgentChannelText(text)) return undefined;
		if (this.sending && this.sending.text === text) {
			const { entries } = this.sending;
			this.sending = undefined;
			return {
				queueIds: entries.map((e) => e.id),
				clientIds: entries.flatMap((e) => (e.clientId ? [e.clientId] : [])),
			};
		}
		const index = this.removed.findIndex((r) => r.entry.text === text);
		if (index !== -1) {
			const [{ entry }] = this.removed.splice(index, 1);
			return { queueIds: [entry.id], clientIds: entry.clientId ? [entry.clientId] : [] };
		}
		// A prompt the app sent to an idle session: the next user message (oldest expectation).
		const started = this.expectations.findIndex((e) => !e.queued && sameText(e.text, text));
		const fallback = started === -1 ? this.expectations.findIndex((e) => !e.queued) : started;
		if (fallback !== -1) {
			const [expectation] = this.expectations.splice(fallback, 1);
			return { queueIds: [], clientIds: expectation.clientId ? [expectation.clientId] : [] };
		}
		return undefined;
	}

	/** Removed entries nobody claimed yet (cleared, or delivery not seen within the wait). */
	get pendingRemovals(): number {
		return this.removed.length;
	}

	/** Forget removed entries (published as gone without a delivery). */
	dropRemovals(): void {
		this.removed = [];
	}

	/**
	 * Send now: take every entry (the caller clears phi's queue with them) and return what to send as
	 * one prompt, plus the ids the resulting user message delivers.
	 */
	takeAll(): { entries: { text: string; mode: Mode }[]; images: PromptImage[] } {
		const all = [
			...this.entries.filter((e) => e.mode === "steer"),
			...this.entries.filter((e) => e.mode === "followUp"),
		];
		this.entries = [];
		this.hold = undefined;
		this.sending = { entries: all, text: "", at: this.now() };
		return { entries: all.map((e) => ({ text: e.text, mode: e.mode })), images: all.flatMap((e) => e.images ?? []) };
	}

	/** Send now: the combined text about to be sent (what its `message_start` will carry). */
	sendingAs(text: string): void {
		if (this.sending) this.sending.text = text;
	}

	/** Send now failed or had nothing to send: stop showing the taken entries. */
	cancelSending(): void {
		this.sending = undefined;
	}

	/** Entry by id (unqueue). */
	get(queueId: string): QueuedMessage | undefined {
		const entry = this.entries.find((e) => e.id === queueId);
		return entry ? this.view(entry) : undefined;
	}

	/**
	 * Unqueue: the entries that stay, in order, so the caller can clear phi's queue and queue them
	 * again; each is expected back under its old id.
	 */
	without(queueId: string): { text: string; mode: Mode; images?: PromptImage[] }[] {
		const rest = this.entries.filter((e) => e.id !== queueId);
		this.entries = [];
		this.removed = this.removed.filter((r) => r.entry.id !== queueId);
		this.hold = rest.length > 0 ? { entries: rest, until: this.now() + DELIVERY_WAIT_MS * 2 } : undefined;
		for (const entry of rest) {
			this.expectations.push({
				queueId: entry.id,
				...(entry.clientId ? { clientId: entry.clientId } : {}),
				...(entry.images ? { images: entry.images } : {}),
				mode: entry.mode,
				text: entry.text,
				queued: true,
				at: entry.ts,
			});
		}
		return rest.map((e) => ({ text: e.text, mode: e.mode, ...(e.images ? { images: e.images } : {}) }));
	}

	list(): QueuedMessage[] {
		const now = this.now();
		if (
			this.hold &&
			(now >= this.hold.until || this.hold.entries.every((h) => this.entries.some((e) => e.id === h.id)))
		) {
			this.hold = undefined;
		}
		if (this.sending && now - this.sending.at > EXPECT_TTL_MS) this.sending = undefined;
		// Entries on their way to the transcript stay listed until their user item is out (no gap).
		const shown = [...this.removed.map((r) => r.entry), ...(this.sending?.entries ?? []), ...this.entries];
		for (const held of this.hold?.entries ?? []) if (!shown.some((e) => e.id === held.id)) shown.push(held);
		return shown.map((e) => this.view(e));
	}

	private view(entry: Entry): QueuedMessage {
		const images = entry.images?.length ?? 0;
		return {
			id: entry.id,
			text: typedUserText(entry.text),
			mode: entry.mode,
			ts: entry.ts,
			...(images > 0 ? { images } : {}),
			source: entry.source,
			...(entry.clientId ? { clientId: entry.clientId } : {}),
		};
	}

	/** A new queued text: an app prompt we expected, else typed in the terminal (or another source). */
	private adoptByText(text: string, mode: Mode): Entry | undefined {
		const index = this.expectations.findIndex((e) => e.queued && e.mode === mode && sameText(e.text, text));
		return index === -1 ? undefined : this.fromExpectation(index, text, mode);
	}

	private adopt(text: string, mode: Mode): Entry {
		const index = this.expectations.findIndex((e) => e.queued && e.mode === mode);
		if (index !== -1) return this.fromExpectation(index, text, mode);
		return { id: this.nextId(), text, mode, ts: this.now(), source: this.interactive ? "tui" : "other" };
	}

	private fromExpectation(index: number, text: string, mode: Mode): Entry {
		const [expectation] = this.expectations.splice(index, 1);
		return {
			id: expectation.queueId ?? this.nextId(),
			text,
			mode,
			ts: expectation.at,
			source: "app",
			...(expectation.clientId ? { clientId: expectation.clientId } : {}),
			...(expectation.images ? { images: expectation.images } : {}),
		};
	}

	private nextId(): string {
		this.seq++;
		return `q${this.seq}`;
	}

	private prune(): void {
		const cutoff = this.now() - EXPECT_TTL_MS;
		if (this.expectations.some((e) => e.at < cutoff))
			this.expectations = this.expectations.filter((e) => e.at >= cutoff);
		if (this.removed.some((r) => r.at < cutoff)) this.removed = this.removed.filter((r) => r.at >= cutoff);
	}
}
