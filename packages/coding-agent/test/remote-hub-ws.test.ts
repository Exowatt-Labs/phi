import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import type { ClaudeUsageProvider } from "../src/remote/hub/claude-usage.ts";
import { Hub } from "../src/remote/hub/hub.ts";
import {
	acceptWebSocket,
	computeAcceptKey,
	encodeFrame,
	OPCODE_BINARY,
	OPCODE_CLOSE,
	OPCODE_CONTINUATION,
	OPCODE_PING,
	OPCODE_PONG,
	OPCODE_TEXT,
	type WsConnection,
	type WsOptions,
} from "../src/remote/hub/ws.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import type { ClaudeUsageData } from "../src/remote/protocol.ts";
import { AppClient, FakeSession, postJson, summary } from "./remote-hub-helpers.ts";

interface Frame {
	fin: boolean;
	opcode: number;
	payload: Buffer;
}

/** Raw client: does the handshake by hand and decodes (unmasked) server frames. */
class RawClient {
	readonly frames: Frame[] = [];
	private buf = Buffer.alloc(0);
	private waiters: (() => void)[] = [];
	ended = false;
	readonly socket: Socket;

	constructor(socket: Socket) {
		this.socket = socket;
		socket.on("data", (chunk: Buffer) => {
			this.buf = Buffer.concat([this.buf, chunk]);
			this.parse();
			for (const w of this.waiters.splice(0)) w();
		});
		socket.on("close", () => {
			this.ended = true;
			for (const w of this.waiters.splice(0)) w();
		});
	}

	static async open(port: number): Promise<RawClient> {
		const socket = connect(port, "127.0.0.1");
		await new Promise<void>((r) => socket.once("connect", () => r()));
		const key = Buffer.from("0123456789abcdef").toString("base64");
		socket.write(
			`GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
		);
		const head = await new Promise<string>((resolve) => {
			let acc = Buffer.alloc(0);
			const onData = (chunk: Buffer) => {
				acc = Buffer.concat([acc, chunk]);
				const end = acc.indexOf("\r\n\r\n");
				if (end >= 0) {
					socket.off("data", onData);
					const rest = acc.subarray(end + 4);
					if (rest.length > 0) socket.unshift(rest);
					resolve(acc.subarray(0, end).toString());
				}
			};
			socket.on("data", onData);
		});
		expect(head).toContain("101 Switching Protocols");
		expect(head).toContain(`Sec-WebSocket-Accept: ${computeAcceptKey(key)}`);
		return new RawClient(socket);
	}

	private parse(): void {
		while (this.buf.length >= 2) {
			const b0 = this.buf[0];
			const b1 = this.buf[1];
			expect(b1 & 0x80).toBe(0); // server frames are never masked
			let len = b1 & 0x7f;
			let off = 2;
			if (len === 126) {
				if (this.buf.length < 4) return;
				len = this.buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (this.buf.length < 10) return;
				len = Number(this.buf.readBigUInt64BE(2));
				off = 10;
			}
			if (this.buf.length < off + len) return;
			this.frames.push({ fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, payload: this.buf.subarray(off, off + len) });
			this.buf = this.buf.subarray(off + len);
		}
	}

	send(opcode: number, payload: Buffer | string, options: { fin?: boolean; mask?: boolean } = {}): void {
		const data = typeof payload === "string" ? Buffer.from(payload) : payload;
		this.socket.write(encodeFrame(opcode, data, { fin: options.fin, mask: options.mask ?? true }));
	}

	async waitFor(predicate: (f: Frame) => boolean, timeoutMs = 3000): Promise<Frame> {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const found = this.frames.find(predicate);
			if (found) return found;
			if (this.ended || Date.now() > deadline)
				throw new Error(`no matching frame; got ${this.frames.map((f) => f.opcode)}`);
			await new Promise<void>((r) => {
				this.waiters.push(r);
				setTimeout(r, 50);
			});
		}
	}

	async waitClosed(timeoutMs = 3000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!this.ended) {
			if (Date.now() > deadline) throw new Error("socket did not close");
			await new Promise((r) => setTimeout(r, 20));
		}
	}
}

function closeCode(frame: Frame): number {
	return frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005;
}

let server: Server | undefined;
const raws: RawClient[] = [];

afterEach(async () => {
	for (const raw of raws.splice(0)) raw.socket.destroy();
	await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
	server = undefined;
});

/** Echo server: text echoes as text, binary as binary. */
async function startEcho(options: WsOptions = {}) {
	const conns: WsConnection[] = [];
	const closes: { code: number; reason: string }[] = [];
	const messages: (string | Buffer)[] = [];
	server = createServer();
	server.on("upgrade", (req, socket, head) => {
		const ws = acceptWebSocket(req, socket, head, { pingIntervalMs: 0, ...options });
		if (!ws) return;
		conns.push(ws);
		ws.on("message", (data, isBinary) => {
			messages.push(data);
			if (isBinary) ws.sendBinary(data as Buffer);
			else ws.send(data as string);
		});
		ws.on("close", (code, reason) => closes.push({ code, reason }));
	});
	await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
	const port = (server!.address() as { port: number }).port;
	const open = async () => {
		const raw = await RawClient.open(port);
		raws.push(raw);
		return raw;
	};
	return { port, conns, closes, messages, open };
}

describe("phi remote hub WebSocket server", () => {
	it("computes the RFC 6455 accept key", () => {
		expect(computeAcceptKey("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
	});

	it("rejects a non-websocket upgrade and an unsupported version", async () => {
		server = createServer();
		server.on("upgrade", (req, socket, head) => acceptWebSocket(req, socket, head));
		await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
		const port = (server!.address() as { port: number }).port;
		const request = (headers: string) =>
			new Promise<string>((resolve) => {
				const s = connect(port, "127.0.0.1", () => s.write(`GET / HTTP/1.1\r\nHost: x\r\n${headers}\r\n`));
				let acc = "";
				s.on("data", (d) => {
					acc += d.toString();
				});
				s.on("close", () => resolve(acc));
			});
		const key = Buffer.alloc(16).toString("base64");
		expect(
			await request(
				`Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 8\r\n`,
			),
		).toMatch(/^HTTP\/1.1 426/);
		expect(
			await request(
				`Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: short\r\nSec-WebSocket-Version: 13\r\n`,
			),
		).toMatch(/^HTTP\/1.1 400/);
	});

	it("echoes masked text and binary messages", async () => {
		const echo = await startEcho();
		const raw = await echo.open();
		raw.send(OPCODE_TEXT, "héllo");
		const text = await raw.waitFor((f) => f.opcode === OPCODE_TEXT);
		expect(text.payload.toString()).toBe("héllo");
		raw.send(OPCODE_BINARY, Buffer.from([0, 1, 2, 255]));
		const bin = await raw.waitFor((f) => f.opcode === OPCODE_BINARY);
		expect([...bin.payload]).toEqual([0, 1, 2, 255]);
	});

	it("reassembles fragmented messages with an interleaved ping", async () => {
		const echo = await startEcho();
		const raw = await echo.open();
		raw.send(OPCODE_TEXT, "frag-", { fin: false });
		raw.send(OPCODE_PING, "mid");
		raw.send(OPCODE_CONTINUATION, "men", { fin: false });
		raw.send(OPCODE_CONTINUATION, "ted", { fin: true });
		const pong = await raw.waitFor((f) => f.opcode === OPCODE_PONG);
		expect(pong.payload.toString()).toBe("mid");
		const text = await raw.waitFor((f) => f.opcode === OPCODE_TEXT);
		expect(text.payload.toString()).toBe("frag-mented");
		expect(echo.messages).toEqual(["frag-mented"]);
	});

	it("handles 16-bit and 64-bit payload lengths in both directions, split across TCP writes", async () => {
		const echo = await startEcho();
		const raw = await echo.open();
		const medium = "m".repeat(40_000); // 16-bit length
		const big = "b".repeat(200_000); // 64-bit length (> 64 KiB)
		const frame = encodeFrame(OPCODE_TEXT, Buffer.from(big), { mask: true });
		raw.send(OPCODE_TEXT, medium);
		// Dribble the big frame in small pieces to exercise partial-header and partial-payload parsing.
		for (let i = 0; i < frame.length; i += 7_001) raw.socket.write(frame.subarray(i, i + 7_001));
		await raw.waitFor((f) => f.opcode === OPCODE_TEXT && f.payload.length === big.length, 5000);
		const texts = raw.frames.filter((f) => f.opcode === OPCODE_TEXT).map((f) => f.payload.toString());
		expect(texts).toEqual([medium, big]);
	});

	it("closes 1002 on an unmasked client frame", async () => {
		const echo = await startEcho();
		const raw = await echo.open();
		raw.send(OPCODE_TEXT, "nope", { mask: false });
		const close = await raw.waitFor((f) => f.opcode === OPCODE_CLOSE);
		expect(closeCode(close)).toBe(1002);
	});

	it("closes 1002 on a stray continuation frame", async () => {
		const echo = await startEcho();
		const raw = await echo.open();
		raw.send(OPCODE_CONTINUATION, "x");
		expect(closeCode(await raw.waitFor((f) => f.opcode === OPCODE_CLOSE))).toBe(1002);
	});

	it("closes 1009 when a message (or its fragments) exceed the cap", async () => {
		const echo = await startEcho({ maxMessageBytes: 1024 });
		const raw = await echo.open();
		raw.send(OPCODE_TEXT, "a".repeat(600), { fin: false });
		raw.send(OPCODE_CONTINUATION, "a".repeat(600), { fin: true });
		expect(closeCode(await raw.waitFor((f) => f.opcode === OPCODE_CLOSE))).toBe(1009);
		const raw2 = await echo.open();
		raw2.send(OPCODE_TEXT, "a".repeat(2000));
		expect(closeCode(await raw2.waitFor((f) => f.opcode === OPCODE_CLOSE))).toBe(1009);
		expect(echo.messages).toEqual([]);
	});

	it("closes 1007 on invalid UTF-8 text", async () => {
		const echo = await startEcho();
		const raw = await echo.open();
		raw.send(OPCODE_TEXT, Buffer.from([0xc3, 0x28]));
		expect(closeCode(await raw.waitFor((f) => f.opcode === OPCODE_CLOSE))).toBe(1007);
	});

	it("echoes the client's close code and reports it", async () => {
		const echo = await startEcho();
		const raw = await echo.open();
		const payload = Buffer.alloc(2 + 3);
		payload.writeUInt16BE(4000, 0);
		payload.write("bye", 2);
		raw.send(OPCODE_CLOSE, payload);
		const close = await raw.waitFor((f) => f.opcode === OPCODE_CLOSE);
		expect(closeCode(close)).toBe(4000);
		await raw.waitClosed();
		await new Promise((r) => setTimeout(r, 50));
		expect(echo.closes).toEqual([{ code: 4000, reason: "bye" }]);
	});

	it("sends application close codes (4401) with a reason", async () => {
		const echo = await startEcho();
		const raw = await echo.open();
		await new Promise((r) => setTimeout(r, 20));
		echo.conns[0].close(4401, "unauthorized");
		const close = await raw.waitFor((f) => f.opcode === OPCODE_CLOSE);
		expect(closeCode(close)).toBe(4401);
		expect(close.payload.subarray(2).toString()).toBe("unauthorized");
	});

	it("pings on an interval and drops a client after 3 missed pongs", async () => {
		const echo = await startEcho({ pingIntervalMs: 40 });
		const raw = await echo.open();
		await raw.waitClosed(2000);
		expect(raw.frames.filter((f) => f.opcode === OPCODE_PING).length).toBeGreaterThanOrEqual(3);
		await new Promise((r) => setTimeout(r, 20));
		expect(echo.closes.length).toBe(1);
	});

	it("keeps a client that answers pings", async () => {
		const echo = await startEcho({ pingIntervalMs: 40 });
		const raw = await echo.open();
		raw.socket.on("data", () => {
			for (const f of raw.frames.splice(0)) if (f.opcode === OPCODE_PING) raw.send(OPCODE_PONG, f.payload);
		});
		await new Promise((r) => setTimeout(r, 400));
		expect(raw.ended).toBe(false);
		expect(echo.conns[0].readyState).toBe("open");
	});

	it("works with Node's built-in WebSocket client", async () => {
		const echo = await startEcho();
		const ws = new WebSocket(`ws://127.0.0.1:${echo.port}/ws`);
		await new Promise<void>((r) => ws.addEventListener("open", () => r()));
		const got = new Promise<string>((r) => ws.addEventListener("message", (e) => r(String(e.data))));
		const big = "z".repeat(100_000);
		ws.send(big);
		expect(await got).toBe(big);
		const closed = new Promise<number>((r) => ws.addEventListener("close", (e) => r(e.code)));
		echo.conns[0].close(4426, "protocol 1 required");
		expect(await closed).toBe(4426);
	});
});

describe("phi remote hub frames: claude.usage and smart rename", () => {
	let tmp: string | undefined;
	let hub: Hub | undefined;
	const closers: (() => void)[] = [];

	afterEach(async () => {
		for (const close of closers.splice(0)) close();
		await hub?.stop();
		hub = undefined;
		vi.unstubAllEnvs();
		if (tmp) rmSync(tmp, { recursive: true, force: true });
		tmp = undefined;
	});

	const USAGE: ClaudeUsageData = {
		status: "ok",
		fetchedAt: 5,
		account: { email: "felipe@exowatt.com", plan: "Enterprise" },
		windows: [{ key: "five_hour", label: "5-hour", utilization: 12 }],
		extraUsage: { enabled: true, monthlyLimitCents: 6_000_000, usedCreditsCents: 1_674_746, utilization: 27.91 },
	};

	async function start(): Promise<{ app: AppClient; welcome: any; sessionsDir: string; home: string }> {
		tmp = mkdtempSync(join(tmpdir(), "phi-hub-frames-"));
		const home = join(tmp, "home");
		const sessionsDir = join(home, ".pi", "agent", "sessions");
		mkdirSync(join(home, "project"), { recursive: true });
		mkdirSync(sessionsDir, { recursive: true });
		vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
		const claudeUsage: ClaudeUsageProvider = {
			get: vi.fn(async (options) => ({ ...USAGE, fetchedAt: options?.refresh ? 6 : 5 })),
		};
		hub = new Hub({
			port: 0,
			binds: ["127.0.0.1"],
			home,
			hostname: "test-host",
			version: "9.9.9",
			sessionsDir,
			helloTimeoutMs: 500,
			requestTimeoutMs: 1000,
			pushSender: async () => ({ ok: true, drop: false }),
			pushEnabled: () => false,
			log: () => {},
			magicDnsLookup: async () => undefined,
			claudeUsage,
			smartRenamer: {
				title: async (excerpt) => (excerpt.includes("roadrunner") ? "Roadrunner CI port" : "Hub smart rename"),
			},
		});
		await hub.start();
		const info = await hub.createPair();
		const res = await postJson(`http://127.0.0.1:${hub.port}/v1/pair`, { code: info.code, deviceName: "Phone" });
		const app = new AppClient(`ws://127.0.0.1:${hub.port}/v1/ws`);
		closers.push(() => app.close());
		const welcome = await app.hello(res.body.token);
		return { app, welcome, sessionsDir, home };
	}

	it("advertises claudeUsage and smartRename and answers claude.usage", async () => {
		const { app, welcome } = await start();
		expect(welcome.host.features).toEqual(expect.arrayContaining(["claudeUsage", "smartRename"]));
		app.send({ t: "claude.usage", id: "u1" });
		expect(await app.messages.next((m) => m.re === "u1")).toEqual({ t: "claude.usage", re: "u1", usage: USAGE });
		app.send({ t: "claude.usage", id: "u2", refresh: true });
		expect((await app.messages.next((m) => m.re === "u2")).usage.fetchedAt).toBe(6);
	});

	it("session.smartRename names a live session with setName and sees named in its summary", async () => {
		const { app } = await start();
		const session = await FakeSession.connect(hubSocketPath());
		closers.push(() => session.close());
		await session.register(summary("live-1", { name: "fix the hub" }));
		app.send({ t: "session.smartRename", id: "r1", sessionId: "live-1" });
		const snapshot = await session.nextReq("snapshot");
		session.reply(snapshot.id, { items: [{ id: "u", ts: 1, kind: "user", text: "smart rename in the hub" }] });
		const setName = await session.nextReq("setName");
		expect(setName.args).toEqual({ name: "Hub smart rename" });
		session.reply(setName.id, { name: "Hub smart rename" });
		session.send({ t: "upsert", session: summary("live-1", { name: "Hub smart rename", named: true }) });
		expect(await app.messages.next((m) => m.re === "r1")).toEqual({
			t: "session.smartRename",
			re: "r1",
			result: { sessionId: "live-1", status: "renamed", name: "Hub smart rename" },
		});
		app.send({ t: "sessions.list", id: "l1" });
		const list = await app.messages.next((m) => m.re === "l1");
		expect(list.sessions.find((s: any) => s.sessionId === "live-1")).toMatchObject({ named: true });
		// Already named now: skipped.
		app.send({ t: "session.smartRename", id: "r2", sessionId: "live-1" });
		expect((await app.messages.next((m) => m.re === "r2")).result).toMatchObject({
			status: "skipped",
			reason: "already_named",
		});
		app.send({ t: "session.smartRename", id: "r3" });
		expect(await app.messages.next((m) => m.re === "r3")).toMatchObject({ t: "error", code: "bad_request" });
	});

	it("sessions.smartRename renames recent unnamed stored sessions and counts the results", async () => {
		const { app, sessionsDir, home } = await start();
		const sm = SessionManager.create(join(home, "project"), join(sessionsDir, "proj"));
		sm.appendMessage({
			role: "user",
			content: [{ type: "text", text: "port to roadrunner" }],
			timestamp: Date.now(),
		});
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await hub!.indexed();
		app.send({ t: "sessions.smartRename", id: "b1" });
		expect(await app.messages.next((m) => m.re === "b1", 5000)).toEqual({
			t: "sessions.smartRename",
			re: "b1",
			results: [{ sessionId: sm.getSessionId(), status: "renamed", name: "Roadrunner CI port" }],
			renamed: 1,
			skipped: 0,
			failed: 0,
		});
		expect(SessionManager.open(sm.getSessionFile() as string).getSessionName()).toBe("Roadrunner CI port");
		app.send({ t: "sessions.smartRename", id: "b2", scope: "everything" });
		expect(await app.messages.next((m) => m.re === "b2")).toMatchObject({ t: "error", code: "bad_request" });
	});
});
