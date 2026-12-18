/**
 * phi remote: fast mode on a subagent session, end to end through a real hub. The parent session's
 * bridge talks to the hub over a real HubLink on hub.sock; the app over the hub's WebSocket. The
 * child process is emulated at the subagent feed: its control channel records `set_fast_mode` on
 * the run (as the runner does) and the child confirms with `service_tier_changed` (as print mode's
 * `setFastMode` does).
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { SessionBridge } from "../src/extensions/remote/bridge.ts";
import { HubLink } from "../src/extensions/remote/link.ts";
import type { SubagentFeedControl } from "../src/extensions/subagents/feed.ts";
import type { SubagentControlCommand } from "../src/extensions/subagents/runner.ts";
import { newUsageTotals, type SubagentRunSnapshot } from "../src/extensions/subagents/types.ts";
import { ControlClient } from "../src/remote/hub/control.ts";
import { Hub } from "../src/remote/hub/hub.ts";
import type { ModelCatalog } from "../src/remote/hub/models.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import { AppClient, postJson } from "./remote-hub-helpers.ts";

let tmp: string;
let hub: Hub | undefined;
const cleanups: (() => void)[] = [];

const catalog: ModelCatalog = {
	list: async () => ({ models: [], thinkingLevels: [] }),
	has: async () => true,
};

const MODELS = [
	{ provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages" },
	{ provider: "anthropic", id: "claude-haiku-4-5", api: "anthropic-messages" },
];

beforeEach(async () => {
	tmp = mkdtempSync(join(tmpdir(), "phi-remote-sa-fast-"));
	mkdirSync(join(tmp, "home"), { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
	hub = new Hub({
		port: 0,
		binds: ["127.0.0.1"],
		home: join(tmp, "home"),
		hostname: "test-host",
		version: "9.9.9",
		sessionsDir: join(tmp, "sessions"),
		helloTimeoutMs: 1000,
		requestTimeoutMs: 2000,
		upsertThrottleMs: 20,
		pushEnabled: () => false,
		modelCatalog: catalog,
		log: () => {},
	});
	await hub.start();
});

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) fn();
	await hub?.stop();
	hub = undefined;
	vi.unstubAllEnvs();
	rmSync(tmp, { recursive: true, force: true });
});

async function pairedApp(): Promise<AppClient> {
	const info = await hub!.createPair();
	const paired = await postJson(`http://127.0.0.1:${hub!.port}/v1/pair`, {
		code: info.code,
		deviceName: "phone",
		platform: "ios",
	});
	const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
	cleanups.push(() => app.close());
	await app.opened();
	app.send({ t: "hello", token: paired.body.token, app: { version: "t", build: "1" }, features: ["subagents"] });
	await app.messages.next((m) => m.t === "welcome");
	return app;
}

/** The parent session: a SessionBridge on a real HubLink. */
function parentSession(): SessionBridge {
	const pi = {
		sendUserMessage: vi.fn(),
		setModel: vi.fn(async () => true),
		setThinkingLevel: vi.fn(),
		getThinkingLevel: () => "off" as const,
		getSessionName: () => "parent",
	};
	const ctx = {
		mode: "rpc",
		cwd: tmp,
		model: { provider: "faux", id: "faux-1", name: "Faux", reasoning: false },
		sessionManager: {
			getSessionId: () => "parent-1",
			getLeafId: () => null,
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
		},
		isIdle: () => true,
		abort: vi.fn(),
		shutdown: vi.fn(),
		getContextUsage: () => undefined,
		modelRegistry: {
			getAvailable: () => MODELS,
			find: (provider: string, id: string) => MODELS.find((model) => model.provider === provider && model.id === id),
		},
	} as unknown as ExtensionContext;
	const link = new HubLink({ socketPath: hubSocketPath, minBackoffMs: 20, maxBackoffMs: 100 });
	const bridge = new SessionBridge({ pi, ctx, link, host: "box", shutdown: vi.fn(), env: {} });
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
	return bridge;
}

function makeRun(runId: string, model: string, fast?: boolean): SubagentRunSnapshot {
	return {
		id: runId,
		runId,
		name: runId,
		agentSource: "none",
		task: "reply with exactly A",
		model,
		status: "running",
		startedAt: 1_000,
		usage: newUsageTotals(),
		timeline: [],
		timelineDropped: 0,
		finalText: "",
		...(fast ? { fast } : {}),
	};
}

/** Start a run; its control channel behaves like the runner's with a live child behind it. */
function startRun(bridge: SessionBridge, run: SubagentRunSnapshot): SubagentControlCommand[] {
	const sent: SubagentControlCommand[] = [];
	const control: SubagentFeedControl = {
		send: (command) => {
			sent.push(command);
			if (command.type === "set_fast_mode") {
				run.fast = command.enabled;
				// The child applies it and reports its tier on its JSON stream.
				setTimeout(() => {
					bridge.onSubagentFeed({
						type: "event",
						run,
						event: { type: "service_tier_changed", tier: command.enabled ? "fast" : "default" },
					});
				}, 5);
			}
			return true;
		},
		kill: () => true,
	};
	bridge.onSubagentFeed({
		type: "start",
		run,
		toolCallId: "toolu_1",
		index: 0,
		mode: "single",
		background: true,
		control,
	});
	return sent;
}

function childUpsert(app: AppClient, sessionId: string, fast: boolean): Promise<any> {
	return app.messages.next(
		(m) => m.t === "session.upsert" && m.session.sessionId === sessionId && (m.session.fast === true) === fast,
		5000,
	);
}

describe("phi remote: fast mode on subagent sessions (hub + session bridge)", () => {
	it("shows a subagent's fast mode and turns it off and on from the phone and the control wire", async () => {
		const app = await pairedApp();
		const bridge = parentSession();
		await app.messages.next((m) => m.t === "session.upsert" && m.session.sessionId === "parent-1", 5000);

		const opus = makeRun("r-opus", "anthropic/claude-opus-5-5", true);
		const sent = startRun(bridge, opus);
		const id = "parent-1~sa~r-opus";
		const listed = await childUpsert(app, id, true);
		expect(listed.session).toMatchObject({ kind: "subagent", parentSessionId: "parent-1", fast: true });

		app.send({ t: "session.setServiceTier", id: "off", sessionId: id, tier: "default" });
		expect(await app.messages.next((m) => m.re === "off", 5000)).toEqual({
			t: "ack",
			re: "off",
			ok: true,
			serviceTier: "default",
			fastSupported: true,
		});
		expect(sent).toEqual([{ type: "set_fast_mode", enabled: false }]);
		expect((await childUpsert(app, id, false)).session).not.toHaveProperty("fast");

		app.send({ t: "session.setServiceTier", id: "on", sessionId: id, tier: "fast" });
		expect(await app.messages.next((m) => m.re === "on", 5000)).toMatchObject({
			ok: true,
			serviceTier: "fast",
			fastSupported: true,
		});
		expect((await childUpsert(app, id, true)).session.fast).toBe(true);

		const ctl = await ControlClient.connect();
		cleanups.push(() => ctl.close());
		expect(await ctl.request({ op: "session.setServiceTier", sessionId: id, tier: "default" })).toEqual({
			serviceTier: "default",
			fastSupported: true,
		});
		await childUpsert(app, id, false);
		expect(sent.map((command) => command.type === "set_fast_mode" && command.enabled)).toEqual([false, true, false]);
	}, 20_000);

	it("refuses fast on a subagent whose model has no fast tier, with the session's message", async () => {
		const app = await pairedApp();
		const bridge = parentSession();
		await app.messages.next((m) => m.t === "session.upsert" && m.session.sessionId === "parent-1", 5000);
		const haiku = makeRun("r-haiku", "anthropic/claude-haiku-4-5");
		const sent = startRun(bridge, haiku);
		const id = "parent-1~sa~r-haiku";
		expect((await childUpsert(app, id, false)).session).not.toHaveProperty("fast");

		app.send({ t: "session.setServiceTier", id: "no", sessionId: id, tier: "fast" });
		expect(await app.messages.next((m) => m.re === "no", 5000)).toEqual({
			t: "ack",
			re: "no",
			ok: false,
			error: { code: "bad_request", message: "model anthropic/claude-haiku-4-5 has no fast mode" },
		});
		app.send({ t: "session.setServiceTier", id: "std", sessionId: id, tier: "default" });
		expect(await app.messages.next((m) => m.re === "std", 5000)).toMatchObject({
			ok: true,
			serviceTier: "default",
			fastSupported: false,
		});
		expect(sent).toEqual([{ type: "set_fast_mode", enabled: false }]);
	}, 20_000);
});
