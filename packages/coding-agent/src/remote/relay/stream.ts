/**
 * One phone stream through the relay (contract §5, §6.1), as an `AppSocket` for the hub's normal
 * connection handler.
 *
 * The first binary payload is the phone's Noise NK hello (`-> e, es`, payload `{"v":1}`); the hub
 * answers `<- e, ee` and from then on every payload is one Noise transport message carrying
 * `[flags][data]` chunks of the phi remote protocol's JSON frames. Closing maps to the relay's
 * `{t:"close", s, code, reason}`, so 4401 / 4426 reach the phone as WebSocket close codes.
 */

import { EventEmitter } from "node:events";
import type { AppSocket, WsClosedBy, WsConnectionEvents, WsState } from "../hub/ws.ts";
import type { RelayLink } from "./links.ts";
import { FrameReader, FrameWriter, NkResponder } from "./proto/index.ts";

/** WebSocket close codes the stream uses itself. */
/** End-to-end crypto failure (contract §6.1): the phone's relay socket uses the same code. */
const CLOSE_RELAY_CRYPTO = 4500;
const CLOSE_INVALID_PAYLOAD = 1007;
const CLOSE_TOO_BIG = 1009;
const CLOSE_TRY_AGAIN_LATER = 1013;
const CLOSE_NO_STATUS = 1005;
const CLOSE_ABNORMAL = 1006;
const CLOSE_PROTOCOL_MISMATCH = 4426;
/** Noise overhead per transport message: 16-byte tag + 1 flags byte. */
const CHUNK_OVERHEAD = 17;

export interface RelayStreamOptions {
	hubKey: { priv: Uint8Array; pub: Uint8Array };
	hubId: string;
	/** Largest logical message accepted (raised after hello, like a WebSocket's). */
	maxMessageBytes: number;
	/** Bytes allowed to queue on the link before this stream is dropped (default 32 MiB). */
	maxBufferedBytes?: number;
	now?: () => number;
}

export class RelayStream extends EventEmitter<WsConnectionEvents> implements AppSocket {
	readonly link: RelayLink;
	readonly s: number;
	readonly remoteAddress: string;
	readonly remotePort: number | undefined = undefined;
	readonly localAddress = "relay";
	readonly localPort: number | undefined = undefined;
	readonly relayNode: string;
	readonly openedAt: number;
	lastPongAt: number | undefined;
	/** Why the handshake failed, for the hub's close line. */
	handshakeError: string | undefined;
	private readonly opts: RelayStreamOptions;
	private readonly now: () => number;
	private state: WsState = "open";
	private initiator: WsClosedBy | undefined;
	private writer: FrameWriter | undefined;
	private reader: FrameReader | undefined;
	private pending = 0;
	private maxMessageBytes: number;
	private closeEmitted = false;

	constructor(link: RelayLink, s: number, ip: string | undefined, options: RelayStreamOptions) {
		super();
		this.link = link;
		this.s = s;
		this.remoteAddress = ip ?? "";
		this.relayNode = link.node ?? "?";
		this.opts = options;
		this.now = options.now ?? Date.now;
		this.openedAt = this.now();
		this.maxMessageBytes = options.maxMessageBytes;
	}

	get readyState(): WsState {
		return this.state;
	}

	get closedBy(): WsClosedBy | undefined {
		return this.initiator;
	}

	get bufferedAmount(): number {
		return this.link.bufferedAmount;
	}

	/** Whether the Noise handshake has completed. */
	get secured(): boolean {
		return this.writer !== undefined;
	}

	setMaxMessageBytes(bytes: number): void {
		this.maxMessageBytes = bytes;
	}

	/** One binary payload from the phone (via the link). */
	push(payload: Uint8Array): void {
		if (this.state !== "open") return;
		this.lastPongAt = this.now();
		if (!this.reader) {
			this.handshake(payload);
			return;
		}
		this.pending += Math.max(0, payload.length - CHUNK_OVERHEAD);
		if (this.pending > this.maxMessageBytes) {
			this.close(CLOSE_TOO_BIG, "message too big");
			return;
		}
		let texts: string[];
		try {
			texts = this.reader.push(payload);
		} catch {
			this.close(CLOSE_INVALID_PAYLOAD, "bad frame");
			return;
		}
		if (texts.length > 0) this.pending = 0;
		for (const text of texts) {
			if (this.state !== "open") return;
			this.emit("message", text, false);
		}
	}

	private handshake(hello: Uint8Array): void {
		let reply: Uint8Array;
		try {
			const responder = new NkResponder(this.opts.hubKey, this.opts.hubId);
			const payload = responder.readHello(hello);
			let version: unknown = 1;
			try {
				if (payload.length > 0) version = (JSON.parse(new TextDecoder().decode(payload)) as { v?: unknown }).v ?? 1;
			} catch {
				version = 1;
			}
			if (version !== 1) {
				this.handshakeError = `handshake version ${String(version).slice(0, 20)}`;
				this.close(CLOSE_PROTOCOL_MISMATCH, "protocol 1 required");
				return;
			}
			const done = responder.writeReply();
			reply = done.msg;
			this.writer = new FrameWriter(done.session);
			this.reader = new FrameReader(done.session);
		} catch (error) {
			this.handshakeError = `handshake failed: ${error instanceof Error ? error.message : String(error)}`;
			this.close(CLOSE_RELAY_CRYPTO, "handshake failed");
			return;
		}
		this.link.sendData(this.s, reply);
	}

	send(text: string): boolean {
		if (this.state !== "open" || !this.writer) return false;
		let messages: Uint8Array[];
		try {
			messages = this.writer.encode(text);
		} catch {
			return false;
		}
		for (const message of messages) {
			if (!this.link.sendData(this.s, message)) {
				this.linkLost();
				return false;
			}
		}
		if (this.link.bufferedAmount > (this.opts.maxBufferedBytes ?? 32 * 1024 * 1024)) {
			// The phone (or the relay) stopped reading; holding more would grow hub memory without bound.
			this.close(CLOSE_TRY_AGAIN_LATER, "client not reading");
			return false;
		}
		return true;
	}

	/** Close the stream: the relay closes the phone's socket with `code`. */
	close(code = 1000, reason = ""): void {
		if (this.state === "closed") return;
		this.initiator ??= "server";
		this.link.closeStream(this.s, code, reason);
		this.finish(code, reason);
	}

	terminate(): void {
		if (this.state === "closed") return;
		this.initiator ??= "server";
		this.link.closeStream(this.s);
		this.finish(CLOSE_ABNORMAL, "");
	}

	/** The relay said the phone closed the stream. */
	peerClosed(code: number | undefined, reason: string | undefined): void {
		if (this.state === "closed") return;
		this.initiator ??= "client";
		this.finish(code ?? CLOSE_NO_STATUS, reason ?? "");
	}

	/** The link carrying this stream went away. */
	linkLost(): void {
		if (this.state === "closed") return;
		this.initiator ??= "lost";
		this.finish(CLOSE_ABNORMAL, "");
	}

	private finish(code: number, reason: string): void {
		this.state = "closed";
		this.writer = undefined;
		this.reader = undefined;
		if (this.closeEmitted) return;
		this.closeEmitted = true;
		this.emit("close", code, reason);
	}
}
