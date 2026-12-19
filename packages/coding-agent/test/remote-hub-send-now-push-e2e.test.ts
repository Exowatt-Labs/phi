/**
 * phi remote: the phone's idle push around Send now and abort, end to end. A real hub (recording
 * push sender, production push debounce) and a real SessionBridge on a real HubLink over hub.sock,
 * so the session's 250 ms state throttle, its frame order on the socket and the hub's push
 * bookkeeping all play as they do live. The agent is emulated at the bridge's extension events:
 * an abort settles a few ms later, a prompt sent while idle starts its run a few ms later.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { SessionBridge } from "../src/extensions/remote/bridge.ts";
import { HubLink } from "../src/extensions/remote/link.ts";
import type { PushAlert } from "../src/remote/hub/apns.ts";
import { Hub } from "../src/remote/hub/hub.ts";
import type { ModelCatalog } from "../src/remote/hub/models.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import { AppClient, postJson, sleep } from "./remote-hub-helpers.ts";

const SESSION_ID = "session-push-1";
/** The hub's production debounce; the bridge's state throttle is 250 ms. */
const PUSH_DEBOUNCE_MS = 1000;

let tmp: string;
let hub: Hub | undefined;
let pushes: PushAlert[];
/** Every status change the hub saw, and whether a send now was in flight then. */
let transitions: { from: string; to: string; sendNowInFlight: boolean }[];
const cleanups: (() => void)[] = [];

const catalog: ModelCatalog = {
	list: async () => ({ models: [], thinkingLevels: [] }),
	has: async () => true,
};

beforeEach(async () => {
	tmp = mkdtempSync(join(tmpdir(), "phi-remote-sendnow-push-"));
	mkdirSync(join(tmp, "home"), { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
	pushes = [];
	hub = new Hub({
		port: 0,
		binds: ["127.0.0.1"],
		home: join(tmp, "home"),
		hostname: "test-host",
		version: "9.9.9",
		sessionsDir: join(tmp, "sessions"),
		helloTimeoutMs: 1000,
		requestTimeoutMs: 20_000,
		upsertThrottleMs: 20,
		pushDebounceMs: PUSH_DEBOUNCE_MS,
		pushEnabled: () => true,
		pushSender: async (_registration, alert) => {
			pushes.push(alert);
			return { ok: true, status: 200, drop: false };
		},
		modelCatalog: catalog,
		log: () => {},
	});
	await hub.start();
	transitions = [];
	type Entry = { status: string; sendNowInFlight?: number };
	const target = hub as unknown as { setStatus(entry: Entry, status: string): void };
	const setStatus = target.setStatus.bind(hub);
	target.setStatus = (entry, status) => {
		if (entry.status !== status) {
			transitions.push({ from: entry.status, to: status, sendNowInFlight: (entry.sendNowInFlight ?? 0) > 0 });
		}
		setStatus(entry, status);
	};
});

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) fn();
	await hub?.stop();
	hub = undefined;
	vi.unstubAllEnvs();
	rmSync(tmp, { recursive: true, force: true });
});

/** A paired phone with a push registration that does not focus the session. */
async function phone(): Promise<AppClient> {
	const info = await hub!.createPair();
	const paired = await postJson(`http://127.0.0.1:${hub!.port}/v1/pair`, {
		code: info.code,
		deviceName: "phone",
		platform: "ios",
	});
	const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
	cleanups.push(() => app.close());
	await app.hello(paired.body.token);
	app.send({ t: "push.register", id: "r1", apnsToken: "ab".repeat(32), env: "sandbox", bundleId: "dev.test" });
	expect(await app.messages.next((m) => m.re === "r1")).toEqual({ t: "ack", re: "r1", ok: true });
	return app;
}

/** A phi session whose agent queues like AgentSession, behind a real bridge and HubLink. */
function phiSession(options: { interruptStep?: boolean } = {}) {
	let busy = false;
	let steering: string[] = [];
	let followUp: string[] = [];
	let ts = 10_000;
	let bridge!: SessionBridge;
	const announce = () => bridge.onQueueUpdate([...steering], [...followUp]);
	const userMessage = (text: string) => {
		ts += 1;
		bridge.onMessageStart({ role: "user", content: [{ type: "text", text }], timestamp: ts });
	};
	const startRun = (text: string) => {
		busy = true;
		// The prompt's own awaits come before agent_start.
		setTimeout(() => {
			bridge.onAgentStart();
			userMessage(text);
		}, 5);
	};
	const pi = {
		sendUserMessage: vi.fn((content: unknown, opts?: { deliverAs?: "steer" | "followUp" }) => {
			const text = typeof content === "string" ? content : ((content as { text?: string }[])[0]?.text ?? "");
			if (!busy) return startRun(text);
			if (opts?.deliverAs === "followUp") followUp.push(text);
			else steering.push(text);
			announce();
		}),
		setModel: vi.fn(async () => true),
		setThinkingLevel: vi.fn(),
		getThinkingLevel: () => "off" as const,
		getSessionName: () => "Fix the build",
	};
	const settle = () => {
		busy = false;
		bridge.onAgentSettled();
	};
	const ctx = {
		mode: "tui",
		cwd: tmp,
		model: { provider: "faux", id: "faux-1", name: "Faux", reasoning: false },
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getLeafId: () => null,
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
		},
		isIdle: () => !busy,
		// Host abort: the run settles a moment later.
		abort: vi.fn(() => {
			setTimeout(settle, 5);
		}),
		getQueuedMessages: () => ({ steering, followUp }),
		clearQueue: () => {
			const out = { steering, followUp };
			steering = [];
			followUp = [];
			announce();
			return out;
		},
		// Step interrupt: the steers go in as the next user messages, the run goes on.
		...(options.interruptStep
			? {
					interruptStep: vi.fn(() => {
						if (steering.length === 0) return false;
						setTimeout(() => {
							while (steering.length > 0) {
								const text = steering.shift() as string;
								announce();
								userMessage(text);
							}
						}, 5);
						return true;
					}),
				}
			: {}),
		shutdown: vi.fn(),
		getContextUsage: () => undefined,
		modelRegistry: { getAvailable: () => [], find: () => undefined },
	} as unknown as ExtensionContext;
	const link = new HubLink({ socketPath: hubSocketPath, minBackoffMs: 20, maxBackoffMs: 100 });
	bridge = new SessionBridge({ pi, ctx, link, host: "box", shutdown: vi.fn(), env: {} });
	link.setHandlers({
		onConnect: () => bridge.onConnected(false),
		onFrame: (frame) => bridge.onFrame(frame),
		onDisconnect: () => bridge.onDisconnected(),
		onDropped: () => bridge.onDropped(),
	});
	link.start();
	cleanups.push(() => {
		bridge.dispose();
		link.stop();
	});
	return {
		ctx,
		start: (text: string) => startRun(text),
		/** A message queued while the agent works (as the terminal or the phone would). */
		queue(text: string, mode: "steer" | "followUp") {
			(mode === "steer" ? steering : followUp).push(text);
			announce();
		},
		/** The run's real end: a final assistant message, then agent_settled. */
		finish(text: string) {
			ts += 1;
			bridge.onMessageEnd({
				role: "assistant",
				content: [{ type: "text", text }],
				stopReason: "stop",
				timestamp: ts,
				provider: "faux",
				model: "faux-1",
				api: "faux",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			});
			settle();
		},
	};
}

async function workingSession(app: AppClient, options: { interruptStep?: boolean } = {}) {
	const session = phiSession(options);
	await app.messages.next((m) => m.t === "session.upsert" && m.session.sessionId === SESSION_ID, 5000);
	session.start("run the tests");
	await app.messages.next(
		(m) => m.t === "session.upsert" && m.session.sessionId === SESSION_ID && m.session.status === "working",
		5000,
	);
	return session;
}

/** Let any push the hub could still send go out (debounce plus margin). */
const quiet = () => sleep(PUSH_DEBOUNCE_MS + 400);

describe("phi remote: idle push around Send now (hub + session bridge)", () => {
	it("old path, brief idle coalesced by the state throttle: one push, at the resent run's end", async () => {
		const app = await phone();
		const session = await workingSession(app);
		await sleep(300);
		// The queue announcement sends state at once, so the abort's idle lands inside the throttle window.
		session.queue("then lint", "followUp");
		app.send({ t: "session.sendNow", id: "n1", sessionId: SESSION_ID });
		expect(await app.messages.next((m) => m.re === "n1", 5000)).toEqual({ t: "ack", re: "n1", ok: true, sent: 1 });
		await quiet();
		expect(pushes).toEqual([]);
		// The hub never saw the brief idle.
		expect(transitions.filter((t) => t.to === "idle")).toEqual([]);
		session.finish("FOLLOWUP OK");
		await vi.waitFor(() => expect(pushes.length).toBe(1), { timeout: 5000 });
		await quiet();
		expect(pushes.map((p) => p.body)).toEqual(["FOLLOWUP OK"]);
	});

	it("old path, brief idle reaching the hub before the reply: no push for it, one at the resent run's end", async () => {
		const app = await phone();
		const session = await workingSession(app);
		session.queue("then lint", "followUp");
		// Past the throttle window: the abort's idle is sent at once, ahead of the reply.
		await sleep(400);
		app.send({ t: "session.sendNow", id: "n1", sessionId: SESSION_ID });
		expect(await app.messages.next((m) => m.re === "n1", 5000)).toEqual({ t: "ack", re: "n1", ok: true, sent: 1 });
		await quiet();
		expect(pushes).toEqual([]);
		// The hub saw the brief idle, ahead of the reply, then the resent run.
		expect(transitions.filter((t) => t.to === "idle")).toEqual([
			{ from: "working", to: "idle", sendNowInFlight: true },
		]);
		expect(transitions.at(-1)?.to).toBe("working");
		session.finish("FOLLOWUP OK");
		await vi.waitFor(() => expect(pushes.length).toBe(1), { timeout: 5000 });
		await quiet();
		expect(pushes.map((p) => p.body)).toEqual(["FOLLOWUP OK"]);
	});

	it("step interrupt: one push, at the continued run's end", async () => {
		const app = await phone();
		const session = await workingSession(app, { interruptStep: true });
		session.queue("stop waiting", "steer");
		app.send({ t: "session.sendNow", id: "n1", sessionId: SESSION_ID });
		expect(await app.messages.next((m) => m.re === "n1", 5000)).toEqual({
			t: "ack",
			re: "n1",
			ok: true,
			sent: 1,
			interrupted: true,
		});
		await sleep(300);
		session.finish("GOT IT");
		await vi.waitFor(() => expect(pushes.length).toBe(1), { timeout: 5000 });
		await quiet();
		expect(pushes.map((p) => p.body)).toEqual(["GOT IT"]);
	});

	it("nothing queued (sent: 0): the run's real end pushes", async () => {
		const app = await phone();
		const session = await workingSession(app);
		app.send({ t: "session.sendNow", id: "n1", sessionId: SESSION_ID });
		expect(await app.messages.next((m) => m.re === "n1", 5000)).toEqual({ t: "ack", re: "n1", ok: true, sent: 0 });
		await sleep(300);
		session.finish("DONE");
		await vi.waitFor(() => expect(pushes.length).toBe(1), { timeout: 5000 });
		expect(pushes.map((p) => p.body)).toEqual(["DONE"]);
	});

	it("a phone abort's idle does not push", async () => {
		const app = await phone();
		await workingSession(app);
		await sleep(300);
		app.send({ t: "session.abort", id: "a1", sessionId: SESSION_ID });
		expect(await app.messages.next((m) => m.re === "a1", 5000)).toEqual({ t: "ack", re: "a1", ok: true });
		await app.messages.next(
			(m) => m.t === "session.upsert" && m.session.sessionId === SESSION_ID && m.session.status === "idle",
			5000,
		);
		await quiet();
		expect(pushes).toEqual([]);
	});
});
