import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { x25519 } from "@noble/curves/ed25519.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRemoteCommand } from "../src/remote/cli.ts";
import { buildPairLinkV2, Hub, type HubOptions, PAIR_LINK_MAX_LENGTH } from "../src/remote/hub/hub.ts";
import type { ModelCatalog } from "../src/remote/hub/models.ts";
import { hubSocketPath, mailSeenPath, relayJsonPath } from "../src/remote/paths.ts";
import {
	effectiveRelayUrls,
	newRelayConfig,
	type RelayConfig,
	readRelayConfig,
	resolvePerson,
	rootRelayUrls,
	sha256OfB64u,
	writeRelayConfig,
} from "../src/remote/relay/config.ts";
import { DEFAULT_RELAY_ROOT_URLS } from "../src/remote/relay/defaults.ts";
import { sealMail } from "../src/remote/relay/proto/index.ts";
import { HubRelay } from "../src/remote/relay/service.ts";
import { createRuntimeSocket } from "../src/remote/relay/ws-client.ts";
import { AppClient, FakeSession, postJson, sleep, summary } from "./remote-hub-helpers.ts";
import { FakePhone, FakeRelay, waitUntil } from "./remote-relay-helpers.ts";

let tmp: string;
let home: string;
let hub: Hub | undefined;
let relay: FakeRelay | undefined;
let logLines: string[];
const cleanups: (() => void)[] = [];

const catalog: ModelCatalog = {
	list: async () => ({
		models: [{ provider: "anthropic", id: "claude-test", name: "Claude Test", reasoning: true }],
		current: { provider: "anthropic", id: "claude-test" },
		thinkingLevel: "high",
		thinkingLevels: ["off", "low", "medium", "high"],
	}),
	has: async (_provider, modelId) => modelId === undefined || modelId === "claude-test",
};

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "phi-relay-hub-"));
	home = join(tmp, "home");
	mkdirSync(join(home, "project"), { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
	mkdirSync(join(tmp, "remote"), { recursive: true, mode: 0o700 });
	logLines = [];
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) fn();
	await hub?.stop();
	hub = undefined;
	await relay?.stop();
	relay = undefined;
	rmSync(tmp, { recursive: true, force: true });
});

/** relay.json pinned to the fake relay (so nothing ever dials the real one). */
function writeConfig(patch: Partial<RelayConfig> = {}): RelayConfig {
	const config: RelayConfig = { ...newRelayConfig(), urls: [relay!.url], urlsPinned: true, ...patch };
	writeRelayConfig(config);
	return config;
}

async function startHub(options: Partial<HubOptions> = {}, env: NodeJS.ProcessEnv = {}): Promise<Hub> {
	hub = new Hub({
		port: 0,
		binds: ["127.0.0.1"],
		home,
		hostname: "test-host",
		version: "9.9.9",
		sessionsDir: join(tmp, "sessions"),
		helloTimeoutMs: 500,
		requestTimeoutMs: 1000,
		upsertThrottleMs: 50,
		pushEnabled: () => false,
		modelCatalog: catalog,
		log: (line) => logLines.push(line),
		relay: { env, timing: { backoffMinMs: 50, backoffMaxMs: 200, checkMs: 50 } },
		mailSessionGraceMs: 0,
		...options,
	});
	await hub.start();
	return hub;
}

async function startRelayAndHub(options: Partial<HubOptions> = {}): Promise<{ config: RelayConfig; hub: Hub }> {
	relay = new FakeRelay(["n1"]);
	await relay.start();
	const config = writeConfig();
	await startHub(options);
	await waitUntil(() => (hub!.status().relay?.links ?? []).some((l) => l.state === "welcomed"));
	return { config, hub: hub! };
}

const base = () => `http://127.0.0.1:${hub!.port}`;

async function pairDevice(name = "Test iPhone"): Promise<{ deviceId: string; token: string }> {
	const info = await hub!.createPair();
	const res = await postJson(`${base()}/v1/pair`, { code: info.code, deviceName: name, platform: "ios" });
	expect(res.status).toBe(200);
	return res.body;
}

async function connectSession(): Promise<FakeSession> {
	const session = await FakeSession.connect(hubSocketPath());
	cleanups.push(() => session.close());
	return session;
}

function phone(config: RelayConfig): FakePhone {
	const p = new FakePhone(relay!.url, hub!.hubId, config.phoneKey, config.hubKey.pub);
	cleanups.push(() => p.close());
	return p;
}

/** A sealed mail item from `deviceId`/`token`, as the app would leave it at the relay. */
function mailItem(
	config: RelayConfig,
	id: string,
	frame: Record<string, unknown>,
	auth: { deviceId: string; token: string },
	patch: Record<string, unknown> = {},
): { id: string; blob: string; createdAt: number; expiresAt: number } {
	const now = Date.now();
	const payload = { v: 1, id, ...auth, createdAt: now, expiresAt: now + 60_000, frame, ...patch };
	const blob = sealMail(
		new Uint8Array(Buffer.from(config.hubKey.pub, "base64url")),
		hub!.hubId,
		new TextEncoder().encode(JSON.stringify(payload)),
	);
	return { id, blob: Buffer.from(blob).toString("base64url"), createdAt: now, expiresAt: now + 60_000 };
}

describe("relay.json", () => {
	it("is created 0600 on the first start with a fresh identity, and the hub says hello with it", async () => {
		relay = new FakeRelay(["n1"]);
		await relay.start();
		// Not pinned yet: relay.json does not exist; use a pinned one to keep the test offline.
		expect(existsSync(relayJsonPath())).toBe(false);
		const config = writeConfig();
		await startHub();
		expect(statSync(relayJsonPath()).mode & 0o777).toBe(0o600);
		await waitUntil(() => relay!.liveLinks().length === 1);
		const hello = relay.links[0].hello!;
		expect(hello.hubId).toBe(hub!.hubId);
		expect(hello.hubSecret).toBe(config.hubSecret);
		// Contract §2: sha256 over the 32 decoded bytes, b64u.
		expect(hello.phoneKeySha256).toBe(sha256OfB64u(config.phoneKey));
		expect(hello.name).toBe("test-host");
		expect(hello.hubVersion).toBe("9.9.9");
	});

	it("creates relay.json when missing (no links: the built-in root is never dialed while PI_OFFLINE is set)", async () => {
		await startHub({}, { PI_OFFLINE: "1" });
		const config = JSON.parse(readFileSync(relayJsonPath(), "utf8"));
		expect(config).toMatchObject({ version: 1, enabled: true });
		expect(config.hubKey.pub).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(statSync(relayJsonPath()).mode & 0o777).toBe(0o600);
		expect(hub!.status().relay).toMatchObject({ enabled: false, disabledBy: "offline", links: [] });
	});
});

describe("phone stream through the relay", () => {
	it("NK handshake → hello → welcome with relay → sessions.list, logged via relay", async () => {
		const { config } = await startRelayAndHub();
		const session = await connectSession();
		await session.register(summary("s1", { name: "alpha" }));
		const { token, deviceId } = await pairDevice();
		const p = phone(config);
		await p.connect();
		const welcome = await p.hello(token);
		expect(welcome.deviceId).toBe(deviceId);
		expect(welcome.host.features).toEqual(expect.arrayContaining(["relay", "mail"]));
		expect(welcome.relay).toEqual({
			hubKey: config.hubKey.pub,
			phoneKey: config.phoneKey,
			urls: [relay!.url],
			person: expect.any(String),
		});
		// The phone-reachable URLs, for a phone paired through the relay alone (contract §7).
		expect(welcome.host.urls).toEqual([`http://127.0.0.1:${hub!.port}`]);
		p.send({ t: "sessions.list", id: "l1" });
		const list = await p.messages.next((m) => m.t === "sessions");
		expect(list.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(["s1"]);
		// Live events reach the relay phone like any app.
		p.send({ t: "ping", id: "p" });
		expect(await p.messages.next((m) => m.t === "pong")).toEqual({ t: "pong", re: "p" });
		const conn = hub!.status().appConnections?.find((c) => c.deviceId === deviceId);
		expect(conn).toMatchObject({ relayNode: "n1", remote: "203.0.113.7", local: "relay n1" });
		expect(logLines.some((l) => /app #\d+ connected via relay n1 from 203\.0\.113\.7/.test(l))).toBe(true);
		expect(logLines.some((l) => /hello ok: .*via relay n1/.test(l))).toBe(true);
	});

	it("same hello rules as a WebSocket: 4401 for a bad token, 4426 for another protocol", async () => {
		const { config } = await startRelayAndHub();
		const bad = phone(config);
		await bad.connect();
		bad.send({ t: "hello", token: "nope" });
		expect((await bad.closed).code).toBe(4401);
		const old = phone(config);
		await old.connect();
		old.send({ t: "hello", token: "x", protocol: 2 });
		expect((await old.closed).code).toBe(4426);
		expect(logLines.some((l) => /hello failed via relay n1: unknown device token, close 4401/.test(l))).toBe(true);
	});

	it("a phone with the wrong hub key fails the handshake: close 4500, the hub keeps serving", async () => {
		const { config } = await startRelayAndHub();
		const wrongKey = Buffer.from(x25519.getPublicKey(x25519.utils.randomSecretKey())).toString("base64url");
		const p = new FakePhone(relay!.url, hub!.hubId, config.phoneKey, wrongKey);
		cleanups.push(() => p.close());
		await p.connect().catch(() => undefined);
		expect((await p.closed).code).toBe(4500);
		const { token } = await pairDevice();
		const good = phone(config);
		await good.connect();
		expect((await good.hello(token)).t).toBe("welcome");
	});

	it("welcome over the Tailscale/loopback WebSocket carries relay too (phones paired before Heliograph upgrade)", async () => {
		const { config } = await startRelayAndHub();
		const { token } = await pairDevice();
		const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
		cleanups.push(() => app.close());
		const welcome = await app.hello(token);
		expect(welcome.relay).toMatchObject({ hubKey: config.hubKey.pub, phoneKey: config.phoneKey });
		expect(welcome.host.features).toContain("relay");
	});

	it("the stream ends when the hub's link drops", async () => {
		const { config } = await startRelayAndHub();
		const { token } = await pairDevice();
		const p = phone(config);
		await p.connect();
		await p.hello(token);
		relay!.liveLinks()[0].ws.terminate();
		await p.closed;
		await waitUntil(() => (hub!.status().appConnections ?? []).length === 0);
	});
});

describe("pairing over the relay", () => {
	it("pair → paired → hello on the same stream; bad codes answer invalid_code and rate limit", async () => {
		const { config } = await startRelayAndHub();
		const info = await hub!.createPair();
		expect(info.link.startsWith("phiremote://pair?v=2&")).toBe(true);
		expect(info.link).toContain(`pk=${config.hubKey.pub}`);
		expect(info.link).toContain(`rk=${config.phoneKey}`);
		expect(info.link).toContain(`relay=${relay!.url}`);
		expect(info.relay).toMatchObject({ urls: [relay!.url] });
		const p = phone(config);
		await p.connect();
		p.send({ t: "pair", id: "x", code: "ZZZZZZZZ", deviceName: "Relay Phone", platform: "ios" });
		expect(await p.messages.next((m) => m.re === "x")).toMatchObject({ t: "error", code: "invalid_code" });
		p.send({ t: "pair", id: "y", code: info.code, deviceName: "Relay Phone", platform: "ios" });
		const paired = await p.messages.next((m) => m.re === "y");
		expect(paired).toMatchObject({ t: "paired", hubId: hub!.hubId, name: "test-host" });
		expect(paired.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const welcome = await p.hello(paired.token);
		expect(welcome.deviceId).toBe(paired.deviceId);
		expect(hub!.deviceInfos().map((d) => d.name)).toContain("Relay Phone");
		// /v1/pair limits: 5 attempts a minute per phone address, shared with the second stream.
		const q = phone(config);
		await q.connect();
		for (let i = 0; i < 3; i++) q.send({ t: "pair", id: `b${i}`, code: "ZZZZZZZZ" });
		expect(await q.messages.next((m) => m.re === "b2")).toMatchObject({ code: "invalid_code" });
		q.send({ t: "pair", id: "c", code: "ZZZZZZZZ" });
		expect(await q.messages.next((m) => m.re === "c")).toMatchObject({ t: "error", code: "rate_limited" });
	});
});

describe("pairing races (app: Tailscale POST /v1/pair and relay pair with the same code)", () => {
	it("a code is single use across both paths, in either order and at once", async () => {
		const { config } = await startRelayAndHub();
		const before = hub!.deviceInfos().length;

		// Relay first, then HTTP.
		const a = await hub!.createPair();
		const p1 = phone(config);
		await p1.connect();
		p1.send({ t: "pair", id: "r", code: a.code, deviceName: "Relay first" });
		expect(await p1.messages.next((m) => m.re === "r")).toMatchObject({ t: "paired" });
		expect(await postJson(`${base()}/v1/pair`, { code: a.code, deviceName: "HTTP second" })).toEqual({
			status: 401,
			body: { error: "invalid_code" },
		});

		// HTTP first, then relay.
		const b = await hub!.createPair();
		expect((await postJson(`${base()}/v1/pair`, { code: b.code, deviceName: "HTTP first" })).status).toBe(200);
		const p2 = phone(config);
		await p2.connect();
		p2.send({ t: "pair", id: "r", code: b.code, deviceName: "Relay second" });
		expect(await p2.messages.next((m) => m.re === "r")).toMatchObject({ t: "error", code: "invalid_code" });

		// Both at once: exactly one wins.
		const c = await hub!.createPair();
		const p3 = phone(config);
		await p3.connect();
		p3.send({ t: "pair", id: "r", code: c.code, deviceName: "Race relay" });
		const [http, relayAnswer] = await Promise.all([
			postJson(`${base()}/v1/pair`, { code: c.code, deviceName: "Race HTTP" }),
			p3.messages.next((m) => m.re === "r"),
		]);
		expect([http.status === 200, relayAnswer.t === "paired"].filter(Boolean)).toHaveLength(1);
		expect(hub!.deviceInfos().length).toBe(before + 3);
	});

	it("closing the stream right after paired is a normal close; hello comes on a fresh stream", async () => {
		const { config } = await startRelayAndHub();
		const info = await hub!.createPair();
		const p = phone(config);
		await p.connect();
		p.send({ t: "pair", id: "r", code: info.code, deviceName: "Fresh" });
		const paired = await p.messages.next((m) => m.re === "r");
		p.close();
		await p.closed;
		const q = phone(config);
		await q.connect();
		expect((await q.hello(paired.token)).deviceId).toBe(paired.deviceId);
		await waitUntil(() => logLines.some((l) => / closed by client: after pairing dev_/.test(l)));
		expect(logLines.filter((l) => /hello failed/.test(l))).toEqual([]);
		expect(
			logLines.some((l) => new RegExp(`closed by client: after pairing ${paired.deviceId}, via relay n1`).test(l)),
		).toBe(true);
	});
});

describe("mail", () => {
	it("delivers a sealed prompt once, acks it, and acks a re-delivery the same way without running it again", async () => {
		const { config } = await startRelayAndHub();
		const session = await connectSession();
		await session.register(summary("s1"));
		const auth = await pairDevice();
		const item = mailItem(config, "m-1", { t: "session.prompt", sessionId: "s1", text: "from the mailbox" }, auth);
		relay!.sendMail([item]);
		const req = await session.nextReq("prompt");
		expect(req.args).toMatchObject({ text: "from the mailbox", mode: "auto", clientId: "m-1" });
		session.reply(req.id);
		await waitUntil(() => relay!.mailAcks.length === 1);
		expect(relay!.mailAcks[0]).toEqual({ id: "m-1", state: "delivered", detail: "s1" });
		relay!.sendMail([item]);
		await waitUntil(() => relay!.mailAcks.length === 2);
		expect(relay!.mailAcks[1]).toEqual({ id: "m-1", state: "delivered", detail: "s1" });
		await sleep(100);
		expect(session.messages.all.filter((m) => m.t === "req" && m.op === "prompt")).toHaveLength(1);
		const seen = JSON.parse(readFileSync(mailSeenPath(), "utf8"));
		expect(seen["m-1"]).toMatchObject({ state: "delivered", detail: "s1" });
		expect(statSync(mailSeenPath()).mode & 0o777).toBe(0o600);
		expect(hub!.status().relay?.mail).toMatchObject({ delivered: 1, duplicates: 1 });
	});

	it("right after a hub start, a mailed prompt waits for its session to re-register", async () => {
		const { config } = await startRelayAndHub({ mailSessionGraceMs: 5_000 });
		const auth = await pairDevice();
		relay!.sendMail([mailItem(config, "m-early", { t: "session.prompt", sessionId: "s1", text: "early" }, auth)]);
		await sleep(300);
		const session = await connectSession();
		await session.register(summary("s1"));
		const req = await session.nextReq("prompt");
		session.reply(req.id);
		await waitUntil(() => relay!.mailAcks.length === 1);
		expect(relay!.mailAcks[0]).toEqual({ id: "m-early", state: "delivered", detail: "s1" });
	});

	it("a prompt sent live and by mail (late live ack) runs once, in either order", async () => {
		const { config } = await startRelayAndHub();
		const session = await connectSession();
		await session.register(summary("s1"));
		const auth = await pairDevice();
		const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
		cleanups.push(() => app.close());
		await app.hello(auth.token);
		// Live first, then its mailed copy: the copy is acked delivered without running.
		app.send({ t: "session.prompt", id: "l1", sessionId: "s1", text: "live first", clientId: "c-1" });
		session.reply((await session.nextReq("prompt")).id);
		await app.messages.next((m) => m.t === "ack" && m.re === "l1");
		relay!.sendMail([
			mailItem(config, "c-1", { t: "session.prompt", sessionId: "s1", text: "live first", clientId: "c-1" }, auth),
		]);
		await waitUntil(() => relay!.mailAcks.length === 1);
		expect(relay!.mailAcks[0]).toEqual({ id: "c-1", state: "delivered", detail: "s1" });
		// Mail first, then the late live copy: the live one is acked without being forwarded.
		relay!.sendMail([mailItem(config, "c-2", { t: "session.prompt", sessionId: "s1", text: "mail first" }, auth)]);
		session.reply((await session.nextReq("prompt")).id);
		await waitUntil(() => relay!.mailAcks.length === 2);
		app.send({ t: "session.prompt", id: "l2", sessionId: "s1", text: "mail first", clientId: "c-2" });
		expect(await app.messages.next((m) => m.re === "l2")).toMatchObject({ t: "ack", ok: true });
		await sleep(100);
		expect(session.messages.all.filter((m) => m.t === "req" && m.op === "prompt")).toHaveLength(2);
	});

	it("rejects bad token, expired, mismatched id, undecryptable, offline session and frames not allowed", async () => {
		const { config } = await startRelayAndHub();
		const auth = await pairDevice();
		const prompt = { t: "session.prompt", sessionId: "gone", text: "x" };
		relay!.sendMail([
			mailItem(config, "bad-token", prompt, { deviceId: auth.deviceId, token: "A".repeat(43) }),
			mailItem(config, "expired", prompt, auth, { expiresAt: Date.now() - 1 }),
			mailItem(config, "outer-id", prompt, auth, { id: "inner-id" }),
			{ id: "garbage", blob: Buffer.from("not a noise message at all, not even close").toString("base64url") },
			mailItem(config, "offline", prompt, auth),
			mailItem(config, "not-allowed", { t: "session.close", sessionId: "gone" }, auth),
		]);
		await waitUntil(() => relay!.mailAcks.length === 6);
		const byId = Object.fromEntries(relay!.mailAcks.map((a) => [a.id, a]));
		expect(byId["bad-token"]).toEqual({ id: "bad-token", state: "rejected", detail: "bad_token" });
		expect(byId.expired).toEqual({ id: "expired", state: "rejected", detail: "expired" });
		expect(byId["outer-id"]).toEqual({ id: "outer-id", state: "rejected", detail: "bad_id" });
		expect(byId.garbage).toEqual({ id: "garbage", state: "rejected", detail: "undecryptable" });
		expect(byId.offline).toEqual({ id: "offline", state: "rejected", detail: "session_offline" });
		expect(byId["not-allowed"]).toEqual({ id: "not-allowed", state: "rejected", detail: "bad_frame" });
	});

	it("session.spawn by mail starts a headless session exactly as the phone does", async () => {
		const script = join(tmp, "fake-child.mjs");
		writeFileSync(
			script,
			`
import { connect } from "node:net";
import { join } from "node:path";
const session = { sessionId: "headless-" + process.pid, name: "h", cwd: process.cwd(), host: "h", pid: process.pid, kind: "headless", status: "idle", startedAt: 1, lastActivityAt: 2 };
const sock = connect(join(process.env.PI_REMOTE_DIR, "hub.sock"));
sock.on("connect", () => sock.write(JSON.stringify({ t: "register", v: 1, session, spawnId: process.env.PHI_REMOTE_SPAWN_ID }) + "\\n"));
let buf = "";
sock.setEncoding("utf8");
sock.on("data", (d) => {
	buf += d;
	let nl;
	while ((nl = buf.indexOf("\\n")) >= 0) {
		const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
		if (m.t === "req") sock.write(JSON.stringify({ t: "reply", re: m.id, ok: true, data: {} }) + "\\n");
	}
});
process.stdin.on("data", () => {});
process.stdin.on("end", () => { sock.end(); process.exit(0); });
`,
		);
		const { config } = await startRelayAndHub({ invocation: { command: process.execPath, args: [script] } });
		const auth = await pairDevice();
		relay!.sendMail([
			mailItem(config, "spawn-1", { t: "session.spawn", cwd: join(home, "project"), prompt: "hi" }, auth),
			mailItem(config, "spawn-outside", { t: "session.spawn", cwd: "/" }, auth),
		]);
		await waitUntil(() => relay!.mailAcks.length === 2, 10_000);
		const byId = Object.fromEntries(relay!.mailAcks.map((a) => [a.id, a]));
		expect(byId["spawn-1"].state).toBe("delivered");
		expect(byId["spawn-1"].detail).toMatch(/^headless-\d+$/);
		expect(hub!.status().sessions.map((s) => s.sessionId)).toContain(byId["spawn-1"].detail);
		// Same allowed-roots rule as a live spawn from the phone.
		expect(byId["spawn-outside"]).toMatchObject({ state: "rejected" });
	});

	it("an id that was running when the hub stopped is rejected as interrupted, never run twice", async () => {
		relay = new FakeRelay(["n1"]);
		await relay.start();
		writeConfig();
		writeFileSync(mailSeenPath(), JSON.stringify({ "m-x": { state: "pending", at: Date.now() } }), { mode: 0o600 });
		const config = JSON.parse(readFileSync(relayJsonPath(), "utf8")) as RelayConfig;
		await startHub();
		await waitUntil(() => relay!.liveLinks().length === 1);
		const auth = await pairDevice();
		relay.sendMail([mailItem(config, "m-x", { t: "session.prompt", sessionId: "s1", text: "x" }, auth)]);
		await waitUntil(() => relay!.mailAcks.length === 1);
		expect(relay.mailAcks[0]).toEqual({ id: "m-x", state: "rejected", detail: "interrupted" });
	});
});

describe("relay disabled", () => {
	it("relay.json enabled:false: no links, no relay in welcome, pairing link v1", async () => {
		relay = new FakeRelay(["n1"]);
		await relay.start();
		writeConfig({ enabled: false });
		await startHub();
		await sleep(250);
		expect(relay.links).toHaveLength(0);
		expect(hub!.status().relay).toMatchObject({ enabled: false, disabledBy: "config" });
		const info = await hub!.createPair();
		expect(info.link.startsWith("phiremote://pair?v=1&code=")).toBe(true);
		expect(info.relay).toBeUndefined();
		const { token } = await pairDevice();
		const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
		cleanups.push(() => app.close());
		const welcome = await app.hello(token);
		expect(welcome.relay).toBeUndefined();
		expect(welcome.host.features).not.toContain("relay");
	});

	it("PHI_REMOTE_RELAY=0: no links", async () => {
		relay = new FakeRelay(["n1"]);
		await relay.start();
		writeConfig();
		await startHub({}, { PHI_REMOTE_RELAY: "0" });
		await sleep(250);
		expect(relay.links).toHaveLength(0);
		expect(hub!.status().relay).toMatchObject({ enabled: false, disabledBy: "env" });
	});

	it("relay.reload picks up enable/disable from relay.json without a restart", async () => {
		relay = new FakeRelay(["n1"]);
		await relay.start();
		const config = writeConfig({ enabled: false });
		await startHub();
		writeRelayConfig({ ...config, enabled: true });
		const { ControlClient } = await import("../src/remote/hub/control.ts");
		const client = await ControlClient.connect();
		cleanups.push(() => client.close());
		await client.request({ op: "relay.reload" });
		await waitUntil(() => relay!.liveLinks().length === 1);
		writeRelayConfig({ ...config, enabled: false });
		await client.request({ op: "relay.reload" });
		await waitUntil(() => relay!.liveLinks().length === 0);
	});
});

describe("pairing link v2", () => {
	const key = () => Buffer.alloc(32, 7).toString("base64url");

	it("fits in 320 characters with real-sized keys, two relay URLs and one Tailscale URL", () => {
		const link = buildPairLinkV2({
			code: "ABCD2345",
			name: "felipes-macbook-pro",
			hubId: "bde7cbca01ab1817",
			pk: key(),
			rk: key(),
			relays: ["https://dzbluqxk09mfh.cloudfront.net", "https://d6dm1uovok59t.cloudfront.net"],
			url: "http://100.81.216.52:7717",
		});
		expect(link.length).toBeLessThanOrEqual(PAIR_LINK_MAX_LENGTH);
		const params = new URL(link.replace("phiremote://", "https://x/")).searchParams;
		expect(params.get("v")).toBe("2");
		expect(params.getAll("relay")).toHaveLength(2);
		expect(params.get("url")).toBe("http://100.81.216.52:7717");
		expect(params.get("pk")).toBe(key());
		expect(params.get("rk")).toBe(key());
	});

	it("drops extra relay URLs before the Tailscale URL (the app learns relays from welcome.relay)", () => {
		const link = buildPairLinkV2({
			code: "ABCD2345",
			name: "m",
			hubId: "bde7cbca01ab1817",
			pk: key(),
			rk: key(),
			relays: [`https://${"d".repeat(60)}.cloudfront.net`, `https://${"e".repeat(60)}.cloudfront.net`],
			url: "http://100.81.216.52:7717",
		});
		expect(link.length).toBeLessThanOrEqual(PAIR_LINK_MAX_LENGTH);
		const params = new URL(link.replace("phiremote://", "https://x/")).searchParams;
		expect(params.getAll("relay")).toEqual([`https://${"d".repeat(60)}.cloudfront.net`]);
		expect(params.get("url")).toBe("http://100.81.216.52:7717");
	});

	it("stays under the cap by shortening the name, then dropping extra relays, then the Tailscale URL", () => {
		const link = buildPairLinkV2({
			code: "ABCD2345",
			name: "a-very-long-host-name-that-goes-on-and-on-forever-and-ever".repeat(3),
			hubId: "bde7cbca01ab1817",
			pk: key(),
			rk: key(),
			relays: Array.from({ length: 6 }, (_, i) => `https://d${i}xxxxxxxxxxxxxxx.cloudfront.net`),
			url: "http://some-very-long-magicdns-name.tail1234.ts.net:7717",
		});
		expect(link.length).toBeLessThanOrEqual(PAIR_LINK_MAX_LENGTH);
		const params = new URL(link.replace("phiremote://", "https://x/")).searchParams;
		expect(params.get("code")).toBe("ABCD2345");
		expect(params.get("pk")).toBe(key());
		expect(params.get("rk")).toBe(key());
		expect(params.getAll("relay").length).toBeGreaterThanOrEqual(1);
	});
});

describe("relay config and CLI", () => {
	it("resolves the person: env, relay.json, @exowatt.com git email, then the OS user", () => {
		const deps = { gitEmail: () => "Farce@exowatt.com", osUser: () => "felipearce" };
		expect(resolvePerson({ person: "cfg" }, { ...deps, env: { PHI_REMOTE_PERSON: "Env.Person" } })).toEqual({
			person: "env-person",
			source: "env",
		});
		expect(resolvePerson({ person: "cfg" }, { ...deps, env: {} })).toEqual({ person: "cfg", source: "relay.json" });
		expect(resolvePerson({}, { ...deps, env: {} })).toEqual({ person: "farce", source: "git" });
		expect(resolvePerson({}, { gitEmail: () => "me@gmail.com", osUser: () => "felipe-exowatt", env: {} })).toEqual({
			person: "felipe-exowatt",
			source: "os",
		});
	});

	it("puts learned URLs first and the built-in root last unless pinned", () => {
		expect(effectiveRelayUrls({ urls: ["https://personal.example"] })).toEqual([
			"https://personal.example",
			...DEFAULT_RELAY_ROOT_URLS,
		]);
		expect(effectiveRelayUrls({ urls: ["https://pinned.example"], urlsPinned: true })).toEqual([
			"https://pinned.example",
		]);
	});

	it("adopts welcome.personalUrl (personal first, root second) on a later link, without a restart", async () => {
		relay = new FakeRelay(["n1"]);
		await relay.start();
		const fake = relay;
		const configPath = relayJsonPath();
		// Not pinned, so learning is on. Every URL dials the fake relay (the real root is never touched).
		writeRelayConfig({ ...newRelayConfig(), person: "tester" }, configPath);
		const service = new HubRelay({
			hubId: "hub-welcome",
			name: "test-host",
			version: "9.9.9",
			log: (line) => logLines.push(line),
			preAuthMaxMessage: 1 << 16,
			onStream: () => {},
			verifyDevice: () => false,
			executeMail: async () => ({ state: "rejected" }),
			env: {},
			configPath,
			mailSeenPath: mailSeenPath(),
			fetchJson: async () => ({ status: 404, body: { error: "not_found" } }),
			socketFactory: (url, handlers) => {
				const u = new URL(url);
				return createRuntimeSocket(`ws://127.0.0.1:${fake.port}${u.pathname}${u.search}`, handlers);
			},
			timing: { backoffMinMs: 20, backoffMaxMs: 40, checkMs: 30 },
		});
		cleanups.push(() => service.stop());
		service.start();
		await waitUntil(() => fake.liveLinks().length === 1);
		// No person record yet: a null personalUrl learns nothing from the welcome.
		await sleep(50);
		expect(readRelayConfig(configPath)?.urls).toEqual(rootRelayUrls());

		// The person record appears; the next link's welcome carries it.
		fake.personalUrl = "https://personal.example";
		for (const link of fake.liveLinks()) link.ws.terminate();
		await waitUntil(() => readRelayConfig(configPath)?.urls[0] === "https://personal.example");
		expect(readRelayConfig(configPath)?.urls).toEqual(["https://personal.example", fake.url]);
		expect(service.status().urls[0]).toBe("https://personal.example");

		// A later null welcome never drops it.
		fake.personalUrl = null;
		const before = fake.links.length;
		for (const link of fake.liveLinks()) link.ws.terminate();
		await waitUntil(() => fake.liveLinks().length === 1 && fake.links.length > before);
		expect(readRelayConfig(configPath)?.urls).toEqual(["https://personal.example", fake.url]);
	});

	it("`phi remote relay disable / urls / person / status --json` edit relay.json without a hub", async () => {
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		cleanups.push(() => write.mockRestore());
		expect(await runRemoteCommand(["relay", "disable"])).toBe(0);
		expect(await runRemoteCommand(["relay", "urls", "https://relay.example/", "http://127.0.0.1:9"])).toBe(0);
		expect(await runRemoteCommand(["relay", "person", "Some.Body"])).toBe(0);
		const saved = JSON.parse(readFileSync(relayJsonPath(), "utf8"));
		expect(saved).toMatchObject({
			enabled: false,
			urls: ["https://relay.example", "http://127.0.0.1:9"],
			urlsPinned: true,
			person: "some-body",
		});
		expect(statSync(relayJsonPath()).mode & 0o777).toBe(0o600);
		write.mockClear();
		expect(await runRemoteCommand(["relay", "status", "--json"])).toBe(0);
		expect(JSON.parse(String(write.mock.calls.map((c) => c[0]).join("")))).toMatchObject({
			running: false,
			enabled: false,
			person: "some-body",
			personSource: "relay.json",
			urlsPinned: true,
		});
		expect(await runRemoteCommand(["relay", "urls", "ftp://nope"])).toBe(2);
	});

	it("`phi remote pair --link` prints only the v2 link and the code, without waiting", async () => {
		await startRelayAndHub();
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		cleanups.push(() => write.mockRestore());
		expect(await runRemoteCommand(["pair", "--link"])).toBe(0);
		const lines = write.mock.calls.map((c) => String(c[0]).trimEnd());
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^phiremote:\/\/pair\?v=2&code=/);
		expect(lines[0].length).toBeLessThanOrEqual(PAIR_LINK_MAX_LENGTH);
		expect(lines[1]).toMatch(/^[0-9A-Z]{8}$/);
		write.mockClear();
		expect(await runRemoteCommand(["pair", "--json"])).toBe(0);
		const info = JSON.parse(write.mock.calls.map((c) => c[0]).join(""));
		expect(info).toMatchObject({ hubId: hub!.hubId, relay: { urls: [relay!.url] } });
	});
});
