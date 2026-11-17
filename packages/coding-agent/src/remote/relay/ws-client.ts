/**
 * Outbound WebSocket for the hub's relay links: the runtime's own WHATWG `WebSocket` (Bun's native
 * client in the compiled binary, Node's built-in one, undici, from Node 22), the same client phi's
 * OpenAI Codex provider uses. The hub's server side stays on node:net (ws.ts), because Bun's
 * node:http upgrade hangs; the outbound client does not go through node:http at all.
 *
 * Wrapped behind a tiny interface so the link manager never touches DOM types and tests can inject
 * their own transport.
 */

export interface RelaySocketHandlers {
	onOpen(): void;
	onText(text: string): void;
	onBinary(data: Uint8Array): void;
	/** Called once, whatever ended the socket (also a failed connect). */
	onClose(code: number, reason: string): void;
}

export interface RelaySocket {
	/** Bytes queued and not yet sent. */
	readonly bufferedAmount: number;
	sendText(text: string): void;
	sendBinary(data: Uint8Array): void;
	/** Start the closing handshake; handlers get nothing more after this. */
	close(code?: number, reason?: string): void;
}

export type RelaySocketFactory = (url: string, handlers: RelaySocketHandlers) => RelaySocket;

interface WhatwgWebSocket {
	binaryType: string;
	readonly bufferedAmount: number;
	readonly readyState: number;
	send(data: string | ArrayBufferView | ArrayBuffer): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: string, listener: (event: unknown) => void): void;
}

type WhatwgWebSocketCtor = new (url: string) => WhatwgWebSocket;

/** `https://x` → `wss://x/v1/hub`; `http://x` → `ws://x/v1/hub`. */
export function hubLinkUrl(base: string): string {
	const url = new URL(base);
	url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/hub`;
	url.search = "";
	url.hash = "";
	return url.toString();
}

/** `https://x` → `wss://x/v1/phone?hub=…&k=…` (the phone side; used by `phi remote doctor`). */
export function phoneStreamUrl(base: string, hubId: string, phoneKey: string): string {
	const url = new URL(base);
	url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/phone`;
	url.search = new URLSearchParams({ hub: hubId, k: phoneKey }).toString();
	url.hash = "";
	return url.toString();
}

function toBytes(data: unknown): Uint8Array | undefined {
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return undefined;
}

/** The runtime's WebSocket, or undefined when it has none. */
export function runtimeWebSocket(): WhatwgWebSocketCtor | undefined {
	const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
	return typeof ctor === "function" ? (ctor as WhatwgWebSocketCtor) : undefined;
}

/** A RelaySocketFactory over the runtime's WebSocket. Never throws; failures arrive as onClose. */
export function createRuntimeSocket(url: string, handlers: RelaySocketHandlers): RelaySocket {
	let closed = false;
	const end = (code: number, reason: string) => {
		if (closed) return;
		closed = true;
		handlers.onClose(code, reason);
	};
	const Ctor = runtimeWebSocket();
	let ws: WhatwgWebSocket | undefined;
	try {
		if (!Ctor) throw new Error("this runtime has no WebSocket client");
		ws = new Ctor(url);
		ws.binaryType = "arraybuffer";
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		queueMicrotask(() => end(1006, message));
		return { bufferedAmount: 0, sendText() {}, sendBinary() {}, close() {} };
	}
	const socket = ws;
	let errorText = "";
	socket.addEventListener("open", () => {
		if (!closed) handlers.onOpen();
	});
	socket.addEventListener("message", (event) => {
		if (closed) return;
		const data = (event as { data?: unknown }).data;
		if (typeof data === "string") {
			handlers.onText(data);
			return;
		}
		const bytes = toBytes(data);
		if (bytes) handlers.onBinary(bytes);
	});
	socket.addEventListener("error", (event) => {
		const e = event as { message?: unknown; error?: unknown };
		errorText =
			typeof e.message === "string"
				? e.message
				: e.error instanceof Error
					? e.error.message
					: errorText || "connection error";
	});
	socket.addEventListener("close", (event) => {
		const e = event as { code?: unknown; reason?: unknown };
		const code = typeof e.code === "number" ? e.code : 1006;
		const reason = typeof e.reason === "string" && e.reason ? e.reason : errorText;
		end(code, reason);
	});
	return {
		get bufferedAmount() {
			try {
				return socket.bufferedAmount;
			} catch {
				return 0;
			}
		},
		sendText(text) {
			if (closed || socket.readyState !== 1) return;
			try {
				socket.send(text);
			} catch {
				// a socket going away; its close event follows
			}
		},
		sendBinary(data) {
			if (closed || socket.readyState !== 1) return;
			try {
				socket.send(data);
			} catch {
				// as above
			}
		},
		close(code = 1000, reason = "") {
			const wasClosed = closed;
			closed = true;
			try {
				// The WHATWG API only takes 1000 or 3000-4999.
				socket.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, reason.slice(0, 120));
			} catch {
				// already closing
			}
			if (!wasClosed) handlers.onClose(code, reason);
		},
	};
}
