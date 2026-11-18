/**
 * Test helpers for Heliograph: an in-process fake relay speaking the hub-link (contract §4) and
 * phone-stream (§5) subset, built on the hub's own HTTP/WebSocket server, and a fake phone that runs
 * the Noise NK initiator over it.
 */

import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createHttpLiteServer } from "../src/remote/hub/http.ts";
import { acceptWebSocket, type WsConnection } from "../src/remote/hub/ws.ts";
import { FrameReader, FrameWriter, NkInitiator } from "../src/remote/relay/proto/index.ts";
import { MessageQueue } from "./remote-hub-helpers.ts";

const sha = (b64u: string) => createHash("sha256").update(Buffer.from(b64u, "base64url")).digest("base64url");

export interface FakeHubLink {
	id: number;
	node: string;
	at: number;
	ws: WsConnection;
	hello?: Record<string, unknown>;
	welcomed: boolean;
	closed?: { code: number; reason: string; at: number };
	/** Text frames the hub sent on this link. */
	frames: Record<string, unknown>[];
}

interface PhoneStream {
	s: number;
	link: FakeHubLink;
	phone: WsConnection;
}

export class FakeRelay {
	readonly nodes: string[];
	readonly draining = new Set<string>();
	readonly links: FakeHubLink[] = [];
	readonly mailAcks: { id: string; state: string; detail?: string }[] = [];
	/** Refuse every hub link upgrade (HTTP 503). */
	rejectHubs = false;
	/** Never answer `hb` (to drive the hub's idle detection). */
	silent = false;
	/** `personalUrl` in `hub.welcome` (the relay's people-table entry for the hub's person). */
	personalUrl: string | null = null;
	/** Which node the next hub link lands on (default: round robin over live nodes). */
	pick: (() => string) | undefined;
	port = 0;
	private readonly server = createHttpLiteServer({
		onRequest: (_request, reply) => reply.json(404, { error: "not_found" }),
		onUpgrade: (head, socket, rest) => this.onUpgrade(head, socket, rest),
	});
	private turn = 0;
	private seq = 0;
	private streamSeq = 0;
	private readonly secrets = new Map<string, string>();
	private readonly phoneKeys = new Map<string, string>();
	private readonly streams = new Map<number, PhoneStream>();

	constructor(nodes: string[] = ["n1"]) {
		this.nodes = [...nodes];
	}

	get url(): string {
		return `http://127.0.0.1:${this.port}`;
	}

	alive(): string[] {
		return this.nodes.filter((n) => !this.draining.has(n));
	}

	/** Welcomed, open links, per node. */
	liveLinks(): FakeHubLink[] {
		return this.links.filter((l) => l.welcomed && !l.closed);
	}

	async start(): Promise<void> {
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", () => resolve()));
		this.port = (this.server.address() as AddressInfo).port;
	}

	async stop(): Promise<void> {
		for (const link of this.links) if (!link.closed) link.ws.terminate();
		this.server.closeAll();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	/** Send `nodes` to every live link. */
	broadcastNodes(): void {
		for (const link of this.liveLinks()) link.ws.send(JSON.stringify({ t: "nodes", nodes: this.alive() }));
	}

	/** Push mail to the hub on its live link(s) (the first one). */
	sendMail(items: { id: string; blob: string; createdAt?: number; expiresAt?: number }[]): void {
		const link = this.liveLinks()[0];
		if (!link) throw new Error("no live hub link");
		link.ws.send(JSON.stringify({ t: "mail", items }));
	}

	private onUpgrade(
		head: { url: string; method: string; headers: Record<string, string> },
		socket: any,
		rest: Buffer,
	) {
		const url = new URL(head.url, "http://relay");
		if (url.pathname === "/v1/hub") {
			if (this.rejectHubs) {
				socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				return;
			}
			const ws = acceptWebSocket(head, socket, rest, { pingIntervalMs: 0, maxMessageBytes: 1 << 20 });
			if (ws) this.onHubLink(ws);
			return;
		}
		if (url.pathname === "/v1/phone") {
			const ws = acceptWebSocket(head, socket, rest, { pingIntervalMs: 0, maxMessageBytes: 1 << 20 });
			if (ws) this.onPhone(ws, url.searchParams.get("hub") ?? "", url.searchParams.get("k") ?? "");
			return;
		}
		socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
	}

	private nextNode(): string {
		if (this.pick) return this.pick();
		const alive = this.alive();
		return alive[this.turn++ % alive.length];
	}

	private onHubLink(ws: WsConnection): void {
		const link: FakeHubLink = {
			id: ++this.seq,
			node: this.nextNode(),
			at: Date.now(),
			ws,
			welcomed: false,
			frames: [],
		};
		this.links.push(link);
		ws.on("close", (code, reason) => {
			link.closed = { code, reason, at: Date.now() };
			for (const [s, stream] of this.streams) {
				if (stream.link === link) {
					this.streams.delete(s);
					stream.phone.close(1001, "hub gone");
				}
			}
		});
		ws.on("message", (data, isBinary) => {
			if (isBinary) {
				const buf = data as Buffer;
				const s = buf.readUInt32BE(0);
				this.streams.get(s)?.phone.sendBinary(buf.subarray(4));
				return;
			}
			const frame = JSON.parse(String(data)) as Record<string, unknown>;
			link.frames.push(frame);
			if (frame.t === "hub.hello") {
				link.hello = frame;
				const hubId = String(frame.hubId);
				if (this.liveLinks().some((l) => l.node === link.node && l.hello?.hubId === hubId)) {
					ws.close(4000, JSON.stringify({ node: link.node }));
					return;
				}
				const secret = sha(String(frame.hubSecret));
				const known = this.secrets.get(hubId);
				if (known && known !== secret) {
					ws.close(4401, "unauthorized");
					return;
				}
				this.secrets.set(hubId, secret);
				this.phoneKeys.set(hubId, String(frame.phoneKeySha256));
				link.welcomed = true;
				ws.send(
					JSON.stringify({
						t: "hub.welcome",
						node: link.node,
						nodes: this.alive(),
						person: frame.person,
						personalUrl: this.personalUrl,
						rootUrl: this.url,
						serverTime: Date.now(),
					}),
				);
				return;
			}
			if (frame.t === "hb") {
				if (!this.silent) ws.send('{"t":"hb"}');
				return;
			}
			if (frame.t === "close") {
				const stream = this.streams.get(Number(frame.s));
				if (stream) {
					this.streams.delete(stream.s);
					stream.phone.close(typeof frame.code === "number" ? frame.code : 1000, String(frame.reason ?? ""));
				}
				return;
			}
			if (frame.t === "mail.ack") {
				for (const item of (frame.items as any[]) ?? []) this.mailAcks.push(item);
			}
		});
	}

	/** Say goodbye on `node`'s links: `bye`, then close after `afterMs`; the node stops taking links. */
	bye(node: string, afterMs = 100): void {
		this.draining.add(node);
		for (const link of this.liveLinks()) {
			if (link.node !== node) continue;
			link.ws.send('{"t":"bye"}');
			setTimeout(() => link.ws.close(1001, "draining"), afterMs).unref();
		}
	}

	private onPhone(phone: WsConnection, hubId: string, k: string): void {
		if (this.phoneKeys.get(hubId) !== sha(k)) {
			phone.close(4403, "forbidden");
			return;
		}
		const link = this.liveLinks().find((l) => l.hello?.hubId === hubId);
		if (!link) {
			phone.close(4404, JSON.stringify({ lastSeenAt: null }));
			return;
		}
		const s = ++this.streamSeq;
		this.streams.set(s, { s, link, phone });
		link.ws.send(JSON.stringify({ t: "open", s, ip: "203.0.113.7" }));
		phone.on("message", (data, isBinary) => {
			if (!isBinary) return;
			const payload = data as Buffer;
			const frame = Buffer.alloc(4 + payload.length);
			frame.writeUInt32BE(s, 0);
			payload.copy(frame, 4);
			link.ws.sendBinary(frame);
		});
		phone.on("close", () => {
			if (this.streams.delete(s)) link.ws.send(JSON.stringify({ t: "close", s }));
		});
	}
}

/** A phone on the relay: Noise NK initiator + phi remote JSON frames. */
export class FakePhone {
	readonly messages = new MessageQueue();
	readonly closed: Promise<{ code: number; reason: string }>;
	private readonly ws: WebSocket;
	private readonly initiator: NkInitiator;
	private writer: FrameWriter | undefined;
	private reader: FrameReader | undefined;
	private handshake: { resolve: () => void; reject: (e: Error) => void } | undefined;

	constructor(relayUrl: string, hubId: string, phoneKey: string, hubKey: string) {
		this.initiator = new NkInitiator(new Uint8Array(Buffer.from(hubKey, "base64url")), hubId);
		const url = `${relayUrl.replace(/^http/, "ws")}/v1/phone?hub=${encodeURIComponent(hubId)}&k=${encodeURIComponent(phoneKey)}`;
		this.ws = new WebSocket(url);
		this.ws.binaryType = "arraybuffer";
		this.ws.addEventListener("message", (event) => {
			if (typeof event.data === "string") return;
			const bytes = new Uint8Array(event.data as ArrayBuffer);
			if (!this.reader) {
				try {
					const session = this.initiator.readReply(bytes);
					this.writer = new FrameWriter(session);
					this.reader = new FrameReader(session);
					this.handshake?.resolve();
				} catch (error) {
					this.handshake?.reject(error as Error);
				}
				return;
			}
			for (const text of this.reader.push(bytes)) this.messages.push(JSON.parse(text));
		});
		this.closed = new Promise((resolve) => {
			this.ws.addEventListener("close", (e) => {
				this.handshake?.reject(new Error(`closed ${e.code} ${e.reason}`));
				resolve({ code: e.code, reason: e.reason });
			});
		});
	}

	/** Open the stream and complete the NK handshake. */
	connect(timeoutMs = 3000): Promise<void> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("handshake timeout")), timeoutMs);
			this.handshake = {
				resolve: () => {
					clearTimeout(timer);
					resolve();
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			};
			const start = () =>
				this.ws.send(new Uint8Array(this.initiator.writeHello(new TextEncoder().encode('{"v":1}'))));
			if (this.ws.readyState === WebSocket.OPEN) start();
			else this.ws.addEventListener("open", start, { once: true });
		});
	}

	send(frame: unknown): void {
		if (!this.writer) throw new Error("not connected");
		for (const message of this.writer.encode(JSON.stringify(frame))) this.ws.send(new Uint8Array(message));
	}

	async hello(token: string): Promise<any> {
		this.send({ t: "hello", token, protocol: 1, app: { version: "test" } });
		return this.messages.next((m) => m.t === "welcome");
	}

	close(): void {
		this.ws.close();
	}
}

export function waitUntil(check: () => boolean, timeoutMs = 10_000, stepMs = 10): Promise<void> {
	return new Promise((resolve, reject) => {
		const deadline = Date.now() + timeoutMs;
		const tick = () => {
			if (check()) return resolve();
			if (Date.now() > deadline) return reject(new Error("timed out waiting"));
			setTimeout(tick, stepMs);
		};
		tick();
	});
}
