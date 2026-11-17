/**
 * Heliograph mail on the hub (contract §6.2): sealed `session.prompt` / `session.spawn` /
 * `session.resume` frames the phone left at the relay while the hub was not reachable.
 *
 * - `openMailItem` decrypts and checks one item: the inner `id` equals the outer one, the sender is
 *   a paired device whose token matches (the same check as `hello`), it has not expired, and the
 *   frame is one of the three allowed.
 * - `MailSeenStore` remembers every handled id with its outcome for 7 days (`mail-seen.json`), so a
 *   re-delivered item is acked again with the same outcome and never runs twice. An id is recorded
 *   as `pending` before it runs: if the hub dies mid-way, the next delivery is rejected as
 *   `interrupted` rather than run again (a prompt is never sent twice).
 */

import { EventEmitter } from "node:events";
import { readJsonFile, writeJsonFile } from "../hub/files.ts";
import type { AppSocket, WsClosedBy, WsConnectionEvents, WsState } from "../hub/ws.ts";
import { mailSeenPath } from "../paths.ts";
import { MAIL_SEEN_TTL_MS } from "./defaults.ts";
import { openMail } from "./proto/index.ts";

export const MAIL_FRAMES = new Set(["session.prompt", "session.spawn", "session.resume"]);

export type MailState = "delivered" | "rejected";

export interface MailSeenEntry {
	state: MailState | "pending";
	detail?: string;
	at: number;
}

/** Entries kept at most (oldest dropped first). */
const MAX_SEEN = 5000;

export class MailSeenStore {
	readonly path: string;
	private readonly ttlMs: number;
	private readonly now: () => number;
	private entries = new Map<string, MailSeenEntry>();

	constructor(path = mailSeenPath(), options: { ttlMs?: number; now?: () => number } = {}) {
		this.path = path;
		this.ttlMs = options.ttlMs ?? MAIL_SEEN_TTL_MS;
		this.now = options.now ?? Date.now;
		const raw = readJsonFile<unknown>(path);
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
				const v = value as Partial<MailSeenEntry> | null;
				if (!v || typeof v.at !== "number") continue;
				if (v.state !== "delivered" && v.state !== "rejected" && v.state !== "pending") continue;
				this.entries.set(id, {
					state: v.state,
					at: v.at,
					...(typeof v.detail === "string" ? { detail: v.detail } : {}),
				});
			}
		}
		this.prune();
	}

	get size(): number {
		return this.entries.size;
	}

	get(id: string): MailSeenEntry | undefined {
		const entry = this.entries.get(id);
		if (entry && this.now() - entry.at > this.ttlMs) return undefined;
		return entry;
	}

	set(id: string, entry: MailSeenEntry): void {
		this.entries.delete(id);
		this.entries.set(id, entry);
		this.prune();
		this.save();
	}

	private prune(): void {
		const now = this.now();
		for (const [id, entry] of this.entries) if (now - entry.at > this.ttlMs) this.entries.delete(id);
		while (this.entries.size > MAX_SEEN) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	private save(): void {
		try {
			writeJsonFile(this.path, Object.fromEntries(this.entries));
		} catch {
			// The in-memory copy still dedups for this run.
		}
	}
}

export interface OpenedMail {
	id: string;
	deviceId: string;
	token: string;
	createdAt?: number;
	expiresAt: number;
	frame: Record<string, unknown>;
}

/** Why an item is rejected before it runs (`mail.ack` `detail`). */
export type MailRejection = "undecryptable" | "bad_payload" | "bad_id" | "expired" | "bad_token" | "bad_frame";

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decrypt and check one mail item. `verify(deviceId, token)` is the hub's `hello` token check.
 * Returns the opened mail or the rejection reason.
 */
export function openMailItem(
	item: { id: string; blob: string },
	keys: { hubKey: { priv: Uint8Array; pub: Uint8Array }; hubId: string },
	verify: (deviceId: string, token: string) => boolean,
	now = Date.now(),
): OpenedMail | { reject: MailRejection } {
	let payload: unknown;
	try {
		const plain = openMail(keys.hubKey, keys.hubId, new Uint8Array(Buffer.from(item.blob, "base64url")));
		payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
	} catch {
		return { reject: "undecryptable" };
	}
	if (!isObject(payload) || payload.v !== 1) return { reject: "bad_payload" };
	if (payload.id !== item.id) return { reject: "bad_id" };
	if (typeof payload.expiresAt !== "number" || payload.expiresAt <= now) return { reject: "expired" };
	const deviceId = payload.deviceId;
	const token = payload.token;
	if (typeof deviceId !== "string" || typeof token !== "string" || !verify(deviceId, token)) {
		return { reject: "bad_token" };
	}
	const frame = payload.frame;
	if (!isObject(frame) || typeof frame.t !== "string" || !MAIL_FRAMES.has(frame.t)) return { reject: "bad_frame" };
	return {
		id: item.id,
		deviceId,
		token,
		...(typeof payload.createdAt === "number" ? { createdAt: payload.createdAt } : {}),
		expiresAt: payload.expiresAt,
		frame,
	};
}

/**
 * The socket of a mail "connection": it runs one frame through the hub's normal handler and hands
 * back what the handler sends (the `ack` or `error`). Never in the hub's client list, so it gets no
 * broadcasts.
 */
export class CaptureSocket extends EventEmitter<WsConnectionEvents> implements AppSocket {
	readonly remoteAddress = "mail";
	readonly remotePort: number | undefined = undefined;
	readonly localAddress = "relay";
	readonly localPort: number | undefined = undefined;
	readonly lastPongAt: number | undefined = undefined;
	readonly bufferedAmount = 0;
	private state: WsState = "open";
	private readonly onFrame: (frame: Record<string, unknown>) => void;

	constructor(onFrame: (frame: Record<string, unknown>) => void) {
		super();
		this.onFrame = onFrame;
	}

	get readyState(): WsState {
		return this.state;
	}

	get closedBy(): WsClosedBy | undefined {
		return this.state === "closed" ? "server" : undefined;
	}

	send(text: string): boolean {
		if (this.state !== "open") return false;
		try {
			const frame = JSON.parse(text) as unknown;
			if (isObject(frame)) this.onFrame(frame);
		} catch {
			// not JSON: nothing to capture
		}
		return true;
	}

	close(code = 1000, reason = ""): void {
		if (this.state === "closed") return;
		this.state = "closed";
		this.emit("close", code, reason);
	}

	terminate(): void {
		this.close(1006, "");
	}

	setMaxMessageBytes(): void {}
}
