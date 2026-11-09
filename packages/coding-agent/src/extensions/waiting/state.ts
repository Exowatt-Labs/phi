/**
 * Pure state for the built-in `waiting_on` tool: what the agent is waiting on outside itself (a render, CI, a PR
 * merge, a person's reply), since when, optional ETA and progress, and an optional heartbeat that wakes the agent
 * every N minutes to re-check and update it. No I/O here so the board, the tool and the tests share one model.
 */

export const WAITING_ENTRY = "waiting-on";
export const WAITING_HEARTBEAT_MESSAGE = "waiting-heartbeat";
/** Heartbeats a wait may fire without the agent touching it before they pause (runaway guard). */
export const MAX_UNANSWERED_HEARTBEATS = 6;
export const MIN_HEARTBEAT_MINUTES = 1;
/**
 * Extension event bus channel (`pi.events`) the waiting extension publishes its store on, as a
 * {@link WaitsChangedEvent}: once when it loads (empty), then on every store change (start, update,
 * done, heartbeat fired, prune, restore at session_start). Never per clock tick. phi remote reads it.
 */
export const WAITING_CHANNEL = "phi:waits";

export interface WaitsChangedEvent {
	/** Copies of the store's waits, in store order (open ones plus settled ones still lingering). */
	waits: Wait[];
}

export function isWaitsChangedEvent(value: unknown): value is WaitsChangedEvent {
	return typeof value === "object" && value !== null && Array.isArray((value as { waits?: unknown }).waits);
}

export type WaitStatus = "waiting" | "done" | "failed" | "cancelled";

export interface Wait {
	id: string;
	what: string;
	detail?: string;
	startedAt: number;
	updatedAt: number;
	/** Absolute epoch ms. */
	etaAt?: number;
	/** 0..100. */
	progress?: number;
	heartbeatMinutes?: number;
	/** How to check (a command, a URL, "read the Slack DM"); repeated in every heartbeat. */
	check?: string;
	nextBeatAt?: number;
	unanswered: number;
	status: WaitStatus;
	endedAt?: number;
	result?: string;
}

export interface WaitPatch {
	what?: string;
	detail?: string;
	eta?: string;
	progress?: number;
	heartbeatMinutes?: number;
	check?: string;
}

/**
 * Parse an ETA: an absolute ISO-8601 timestamp, a clock time ("14:10", "2:10 PM", today or tomorrow), or a
 * relative duration ("50m", "1h30m", "90s", "2h", "in 45 min", bare "45" = minutes). Returns epoch ms.
 */
export function parseEta(input: string, now: number): number | undefined {
	const s = input
		.trim()
		.toLowerCase()
		.replace(/^in\s+/, "");
	if (!s) return undefined;
	if (/^\d+(\.\d+)?$/.test(s)) return now + Number(s) * 60_000;
	const dur =
		/^(?:(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hours?))?\s*(?:(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes?))?\s*(?:(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?))?$/.exec(
			s,
		);
	if (dur && (dur[1] || dur[2] || dur[3])) {
		const ms = (Number(dur[1] ?? 0) * 3600 + Number(dur[2] ?? 0) * 60 + Number(dur[3] ?? 0)) * 1000;
		return now + ms;
	}
	const clock = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/.exec(s);
	if (clock && (clock[2] !== undefined || clock[3])) {
		let h = Number(clock[1]);
		const m = Number(clock[2] ?? 0);
		const ap = clock[3]?.[0];
		if (h > 23 || m > 59 || (ap && (h < 1 || h > 12))) return undefined;
		if (ap === "p" && h < 12) h += 12;
		if (ap === "a" && h === 12) h = 0;
		const d = new Date(now);
		d.setHours(h, m, 0, 0);
		if (d.getTime() < now - 60_000) d.setDate(d.getDate() + 1);
		return d.getTime();
	}
	const abs = Date.parse(input.trim());
	return Number.isFinite(abs) ? abs : undefined;
}

export function clampProgress(p: unknown): number | undefined {
	if (typeof p !== "number" || !Number.isFinite(p)) return undefined;
	// Accept fractions (0..1) as well as percentages; 1 means 1 %, only values < 1 are fractions.
	const pct = p > 0 && p < 1 ? p * 100 : p;
	return Math.max(0, Math.min(100, pct));
}

export class WaitStore {
	private waits: Wait[] = [];
	private seq = 0;

	constructor(initial?: Wait[]) {
		if (initial) this.waits = initial.map((w) => ({ ...w }));
		for (const w of this.waits) {
			const n = Number(/^w(\d+)$/.exec(w.id)?.[1] ?? 0);
			if (n > this.seq) this.seq = n;
		}
	}

	all(): Wait[] {
		return this.waits;
	}

	active(): Wait[] {
		return this.waits.filter((w) => w.status === "waiting");
	}

	/** Find by exact id, then exact label, then a unique case-insensitive label substring. Active waits first. */
	find(ref: string | undefined): Wait | undefined {
		const pool = [...this.active(), ...this.waits.filter((w) => w.status !== "waiting").reverse()];
		if (!ref) return this.active().length === 1 ? this.active()[0] : undefined;
		const r = ref.trim().toLowerCase();
		const exact = pool.find((w) => w.id === ref || w.what.toLowerCase() === r);
		if (exact) return exact;
		const hits = this.active().filter((w) => w.what.toLowerCase().includes(r));
		return hits.length === 1 ? hits[0] : undefined;
	}

	/** Open a wait; returns it plus an error string when the patch's ETA did not parse. */
	start(what: string, patch: WaitPatch, now: number): { wait: Wait; error?: string } {
		const w: Wait = { id: `w${++this.seq}`, what, startedAt: now, updatedAt: now, unanswered: 0, status: "waiting" };
		const error = this.apply(w, { ...patch, what: undefined }, now);
		this.waits.push(w);
		return { wait: w, error };
	}

	/** Apply a patch; returns an error string for an unparseable ETA. Any update re-arms the heartbeat. */
	apply(w: Wait, patch: WaitPatch, now: number): string | undefined {
		let err: string | undefined;
		if (patch.what?.trim()) w.what = patch.what.trim();
		if (patch.detail !== undefined) w.detail = patch.detail.trim() || undefined;
		if (patch.check !== undefined) w.check = patch.check.trim() || undefined;
		if (patch.eta !== undefined) {
			if (!patch.eta.trim() || patch.eta.trim().toLowerCase() === "none") w.etaAt = undefined;
			else {
				const t = parseEta(patch.eta, now);
				if (t === undefined)
					err = `could not parse eta "${patch.eta}" (use "45m", "1h30m", "14:10", "2:10 PM" or ISO-8601)`;
				else w.etaAt = t;
			}
		}
		if (patch.progress !== undefined) w.progress = clampProgress(patch.progress);
		if (patch.heartbeatMinutes !== undefined) {
			const m = Number(patch.heartbeatMinutes);
			w.heartbeatMinutes = Number.isFinite(m) && m > 0 ? Math.max(MIN_HEARTBEAT_MINUTES, m) : undefined;
		}
		w.updatedAt = now;
		w.unanswered = 0;
		w.nextBeatAt = w.heartbeatMinutes ? now + w.heartbeatMinutes * 60_000 : undefined;
		return err;
	}

	finish(w: Wait, status: Exclude<WaitStatus, "waiting">, result: string | undefined, now: number): void {
		w.status = status;
		w.endedAt = now;
		w.updatedAt = now;
		w.result = result?.trim() || undefined;
		w.nextBeatAt = undefined;
		if (status === "done") w.progress = w.progress === undefined ? undefined : 100;
	}

	/** Waits whose heartbeat is due now (and not paused by the runaway guard). */
	due(now: number): Wait[] {
		return this.active().filter(
			(w) => w.nextBeatAt !== undefined && w.nextBeatAt <= now && w.unanswered < MAX_UNANSWERED_HEARTBEATS,
		);
	}

	/** Record that a heartbeat fired for these waits and schedule the next one. */
	beat(ws: Wait[], now: number): void {
		for (const w of ws) {
			w.unanswered++;
			w.nextBeatAt = w.heartbeatMinutes ? now + w.heartbeatMinutes * 60_000 : undefined;
		}
	}

	/** Earliest pending heartbeat time, for the timer. */
	nextBeat(): number | undefined {
		const ts = this.active()
			.filter((w) => w.unanswered < MAX_UNANSWERED_HEARTBEATS)
			.map((w) => w.nextBeatAt)
			.filter((t): t is number => t !== undefined);
		return ts.length ? Math.min(...ts) : undefined;
	}

	/** Drop settled waits older than `keepMs` (the board lingers on them briefly). */
	prune(now: number, keepMs: number): boolean {
		const before = this.waits.length;
		this.waits = this.waits.filter((w) => w.status === "waiting" || (w.endedAt ?? now) > now - keepMs);
		return this.waits.length !== before;
	}

	snapshot(): Wait[] {
		return this.waits.map((w) => ({ ...w }));
	}
}

// ---- formatting (theme-free) ----

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${(s % 60).toString().padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h${(m % 60).toString().padStart(2, "0")}m`;
	return `${Math.floor(h / 24)}d${(h % 24).toString().padStart(2, "0")}h`;
}

/** "2:10 PM EST": local clock time with the zone name, so a clock in another zone is never ambiguous. */
export function formatClock(t: number, now: number): string {
	const d = new Date(t);
	const sameDay = new Date(now).toDateString() === d.toDateString();
	const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZoneName: "short" });
	return sameDay ? time : `${d.toLocaleDateString("en-US", { weekday: "short" })} ${time}`;
}

export function progressBar(pct: number, width: number): string {
	const w = Math.max(4, width);
	const filled = Math.round((pct / 100) * w);
	return "━".repeat(filled) + "─".repeat(w - filled);
}

/** Plain-text one-line status of a wait (the tool result and the heartbeat both use it). */
export function describeWait(w: Wait, now: number): string {
	const parts = [`${w.id} "${w.what}"`, `${w.status}`, `started ${formatClock(w.startedAt, now)}`];
	parts.push(`elapsed ${formatDuration((w.endedAt ?? now) - w.startedAt)}`);
	if (w.progress !== undefined) parts.push(`${Math.round(w.progress)}%`);
	if (w.etaAt !== undefined && w.status === "waiting")
		parts.push(
			w.etaAt >= now
				? `ETA ${formatClock(w.etaAt, now)} (in ${formatDuration(w.etaAt - now)})`
				: `ETA ${formatClock(w.etaAt, now)} (overdue ${formatDuration(now - w.etaAt)})`,
		);
	if (w.heartbeatMinutes && w.status === "waiting")
		parts.push(
			w.unanswered >= MAX_UNANSWERED_HEARTBEATS
				? `heartbeat paused after ${w.unanswered} unanswered`
				: `heartbeat every ${w.heartbeatMinutes}m`,
		);
	if (w.detail) parts.push(w.detail);
	if (w.result) parts.push(`result: ${w.result}`);
	return parts.join(" · ");
}

export function heartbeatText(ws: Wait[], now: number): string {
	const lines = ws.map((w) => {
		const how = w.check ? `\n  check: ${w.check}` : "";
		return `- ${describeWait(w, now)}${how}`;
	});
	return (
		`<waiting-heartbeat>Heartbeat for what you are waiting on:\n${lines.join("\n")}\n` +
		"Check on each one now (use the check above, or whatever you know works). Then call waiting_on: " +
		"action 'update' with fresh progress/eta/detail (even if nothing changed), or action 'done' (status " +
		"'failed'/'cancelled' when it did not happen or no longer matters) — then carry on with the work it unblocks. " +
		"Keep this turn short if it is still running. (Automatic heartbeat — not a user message.)</waiting-heartbeat>"
	);
}
