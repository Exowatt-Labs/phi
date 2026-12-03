/**
 * phi remote hub, feature `modelsUsage`: per-model response counts from stored transcripts
 * (`ModelInfo.usage`) and duplicate entries flagged `hidden` (regional inference-profile copies,
 * dated snapshots of a listed alias), on `models.list` with and without a session.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { SessionHistoryIndex } from "../src/remote/hub/history.ts";
import { Hub } from "../src/remote/hub/hub.ts";
import {
	decorateModels,
	duplicateModels,
	geoPrefixesForRegion,
	ModelUsageCache,
} from "../src/remote/hub/model-usage.ts";
import type { ModelCatalog } from "../src/remote/hub/models.ts";
import { hubSocketPath } from "../src/remote/paths.ts";
import type { ModelInfo } from "../src/remote/protocol.ts";
import { AppClient, FakeSession, postJson, summary } from "./remote-hub-helpers.ts";

const DAY = 24 * 60 * 60 * 1000;

let tmp: string;
let home: string;
let sessionsDir: string;
let hub: Hub | undefined;
const cleanups: (() => void)[] = [];

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "phi-hub-models-"));
	home = join(tmp, "home");
	sessionsDir = join(home, ".pi", "agent", "sessions");
	mkdirSync(join(home, "project"), { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	vi.stubEnv("PI_REMOTE_DIR", join(tmp, "remote"));
});

afterEach(async () => {
	for (const fn of cleanups.splice(0)) fn();
	await hub?.stop();
	hub = undefined;
	vi.unstubAllEnvs();
	rmSync(tmp, { recursive: true, force: true });
});

const tokens = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function reply(provider: string, model: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider,
		model,
		usage: tokens,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** A stored session answered by `models` ("provider/id", one response each). */
function storeSession(models: string[], options: { subagent?: boolean } = {}): string {
	const sm = SessionManager.create(join(home, "project"), join(sessionsDir, "proj"));
	for (const ref of models) {
		const [provider, ...rest] = ref.split("/");
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() });
		sm.appendMessage(reply(provider, rest.join("/")));
	}
	const path = sm.getSessionFile() as string;
	if (options.subagent) {
		const lines = readFileSync(path, "utf8").split("\n");
		lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), subagent: true });
		writeFileSync(path, lines.join("\n"));
	}
	return path;
}

/** Rewrite every entry timestamp of a stored file to `at`. */
function backdate(path: string, at: number): void {
	const iso = new Date(at).toISOString();
	const lines = readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const entry = JSON.parse(line);
			if (entry.type !== "session") entry.timestamp = iso;
			return JSON.stringify(entry);
		});
	writeFileSync(path, `${lines.join("\n")}\n`);
}

const model = (provider: string, id: string, patch: Partial<ModelInfo> = {}): ModelInfo => ({
	provider,
	id,
	name: id,
	reasoning: true,
	...patch,
});

describe("history index: model usage", () => {
	it("counts responses and sessions per provider/model over the window, newest response, no subagents", async () => {
		storeSession(["anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5", "exowatt/sol"]);
		storeSession(["anthropic/claude-opus-5-5"]);
		storeSession(["exowatt/luna", "exowatt/luna"], { subagent: true });
		const old = storeSession(["exowatt/ancient"]);
		backdate(old, Date.now() - 61 * DAY);
		const index = new SessionHistoryIndex({ sessionsDir });
		await index.refresh();
		const usage = index.modelUsage(Date.now() - 60 * DAY);
		expect([...usage.keys()].sort()).toEqual(["anthropic/claude-opus-5-5", "exowatt/sol"]);
		expect(usage.get("anthropic/claude-opus-5-5")).toMatchObject({ uses: 3, sessions: 2 });
		expect(usage.get("exowatt/sol")).toMatchObject({ uses: 1, sessions: 1 });
		expect(usage.get("exowatt/sol")!.lastUsedAt).toBeGreaterThan(Date.now() - 60_000);
		// A wider window reaches the old session.
		expect(index.modelUsage(Date.now() - 90 * DAY).get("exowatt/ancient")).toMatchObject({ uses: 1, sessions: 1 });
	});

	it("caches for 10 minutes and answers partial counts (uncached) while the index is still building", async () => {
		let now = 1_000_000;
		let counts = new Map([["a/b", { uses: 1, sessions: 1, lastUsedAt: 5 }]]);
		let building = false;
		const source = {
			refresh: () => (building ? new Promise<void>(() => {}) : Promise.resolve()),
			modelUsage: () => counts,
		};
		const cache = new ModelUsageCache(source, { now: () => now, waitMs: 20 });
		expect((await cache.get()).get("a/b")?.uses).toBe(1);
		counts = new Map([["a/b", { uses: 2, sessions: 1, lastUsedAt: 6 }]]);
		expect((await cache.get()).get("a/b")?.uses).toBe(1); // cached
		now += 10 * 60 * 1000;
		building = true;
		expect((await cache.get()).get("a/b")?.uses).toBe(2); // waited 20 ms: partial
		counts = new Map([["a/b", { uses: 3, sessions: 1, lastUsedAt: 7 }]]);
		expect((await cache.get()).get("a/b")?.uses).toBe(3); // the partial answer was not cached
	});
});

describe("duplicate models", () => {
	const bedrock = (id: string, sessions = 0) =>
		model("amazon-bedrock", id, sessions ? { usage: { uses: sessions, sessions, lastUsedAt: 1 } } : {});

	it("keeps one regional copy per model: the used one, else this region's, else global, else the bare id", () => {
		const models = [
			bedrock("anthropic.claude-opus-5-5"),
			bedrock("us.anthropic.claude-opus-5-5"),
			bedrock("eu.anthropic.claude-opus-5-5"),
			bedrock("global.anthropic.claude-opus-5-5"),
			bedrock("jp.anthropic.claude-opus-5-5"),
			bedrock("anthropic.claude-opus-4-6-v1"),
			bedrock("global.anthropic.claude-opus-4-6-v1"),
			bedrock("eu.anthropic.claude-sonnet-4-6"),
			bedrock("au.anthropic.claude-sonnet-4-6"),
			bedrock("deepseek.v3.2"),
			model("exowatt", "opus"),
		];
		const hidden = (region?: string) => [...duplicateModels(models, { region })].sort();
		expect(hidden()).toEqual([
			"amazon-bedrock/anthropic.claude-opus-4-6-v1",
			"amazon-bedrock/anthropic.claude-opus-5-5",
			"amazon-bedrock/eu.anthropic.claude-opus-5-5",
			"amazon-bedrock/eu.anthropic.claude-sonnet-4-6", // no us. or global. copy: the first by id stays
			"amazon-bedrock/global.anthropic.claude-opus-5-5",
			"amazon-bedrock/jp.anthropic.claude-opus-5-5",
		]);
		expect(hidden("eu-west-1")).toContain("amazon-bedrock/us.anthropic.claude-opus-5-5");
		expect(hidden("eu-west-1")).not.toContain("amazon-bedrock/eu.anthropic.claude-opus-5-5");
		expect(hidden("ap-southeast-2")).toContain("amazon-bedrock/eu.anthropic.claude-sonnet-4-6");
		expect(hidden("ap-southeast-2")).not.toContain("amazon-bedrock/au.anthropic.claude-sonnet-4-6");
		expect(hidden("sa-east-1")).not.toContain("amazon-bedrock/global.anthropic.claude-opus-5-5");

		// Used copies stay listed (all of them), and the most used one wins over the region.
		const used = [
			...models.slice(0, 5),
			bedrock("eu.anthropic.claude-opus-5-5", 3),
			bedrock("anthropic.claude-opus-5-5", 1),
		].filter((m, i, all) => all.findLastIndex((o) => o.id === m.id) === i);
		const out = duplicateModels(used);
		expect(out.has("amazon-bedrock/eu.anthropic.claude-opus-5-5")).toBe(false);
		expect(out.has("amazon-bedrock/anthropic.claude-opus-5-5")).toBe(false);
		expect(out.has("amazon-bedrock/us.anthropic.claude-opus-5-5")).toBe(true);
	});

	it("hides dated snapshots of a listed alias (same provider), never a used or current one", () => {
		const models = [
			model("anthropic", "claude-haiku-4-5"),
			model("anthropic", "claude-haiku-4-5-20251001"),
			model("anthropic", "claude-sonnet-4-5-20250929"),
			model("anthropic", "claude-opus-4-5"),
			model("anthropic", "claude-opus-4-5-20251101", { usage: { uses: 1, sessions: 1, lastUsedAt: 1 } }),
			model("openai", "gpt-4o"),
			model("openai", "gpt-4o-2024-08-06"),
			model("openai", "gpt-4.1-2025-04-14"),
			model("other", "claude-haiku-4-5-20251001"),
		];
		expect([...duplicateModels(models)].sort()).toEqual([
			"anthropic/claude-haiku-4-5-20251001",
			"openai/gpt-4o-2024-08-06",
		]);
		expect(
			duplicateModels(models, { keep: new Set(["openai/gpt-4o-2024-08-06"]) }).has("openai/gpt-4o-2024-08-06"),
		).toBe(false);
	});

	it("maps AWS regions to inference-profile prefixes", () => {
		expect(geoPrefixesForRegion(undefined)).toEqual(["us"]);
		expect(geoPrefixesForRegion("us-west-2")).toEqual(["us"]);
		expect(geoPrefixesForRegion("us-gov-west-1")).toEqual(["us-gov", "us"]);
		expect(geoPrefixesForRegion("eu-central-1")).toEqual(["eu"]);
		expect(geoPrefixesForRegion("ap-northeast-1")).toEqual(["jp", "apac"]);
		expect(geoPrefixesForRegion("ap-south-1")).toEqual(["in", "apac"]);
		expect(geoPrefixesForRegion("ap-southeast-1")).toEqual(["apac"]);
		expect(geoPrefixesForRegion("me-central-1")).toEqual([]);
	});

	it("decorates a payload: usage on used models, hidden on duplicates, stale fields dropped", () => {
		const payload = {
			models: [
				model("anthropic", "claude-haiku-4-5"),
				model("anthropic", "claude-haiku-4-5-20251001", { hidden: true }),
				model("x", "y", { usage: { uses: 9, sessions: 9, lastUsedAt: 9 }, hidden: true }),
			],
			current: { provider: "anthropic", id: "claude-haiku-4-5-20251001" },
			thinkingLevels: ["off"],
		};
		const usage = new Map([["anthropic/claude-haiku-4-5", { uses: 4, sessions: 2, lastUsedAt: 42 }]]);
		expect(decorateModels(payload, usage, undefined)).toEqual({
			models: [
				model("anthropic", "claude-haiku-4-5", { usage: { uses: 4, sessions: 2, lastUsedAt: 42 } }),
				model("anthropic", "claude-haiku-4-5-20251001"), // the current model is never hidden
				model("x", "y"),
			],
			current: { provider: "anthropic", id: "claude-haiku-4-5-20251001" },
			thinkingLevels: ["off"],
		});
	});
});

describe("models.list with modelsUsage", () => {
	const catalog: ModelCatalog = {
		list: async () => ({
			models: [
				model("anthropic", "claude-opus-5-5"),
				model("anthropic", "claude-haiku-4-5"),
				model("anthropic", "claude-haiku-4-5-20251001"),
				model("amazon-bedrock", "us.anthropic.claude-opus-5-5"),
				model("amazon-bedrock", "eu.anthropic.claude-opus-5-5"),
				model("exowatt", "sol"),
			],
			current: { provider: "anthropic", id: "claude-opus-5-5" },
			thinkingLevel: "high",
			thinkingLevels: ["off", "low", "medium", "high"],
		}),
		has: async () => true,
	};

	async function startHub(): Promise<Hub> {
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
			modelCatalog: catalog,
		});
		await hub.start();
		return hub;
	}

	async function connectApp(): Promise<{ app: AppClient; welcome: any }> {
		const info = await hub!.createPair();
		const res = await postJson(`http://127.0.0.1:${hub!.port}/v1/pair`, { code: info.code, deviceName: "Phone" });
		const app = new AppClient(`ws://127.0.0.1:${hub!.port}/v1/ws`);
		cleanups.push(() => app.close());
		await app.opened();
		app.send({ t: "hello", token: res.body.token });
		const welcome = await app.messages.next((m) => m.t === "welcome");
		return { app, welcome };
	}

	it("advertises the feature and decorates the machine's models and a session's models", async () => {
		storeSession(["anthropic/claude-opus-5-5", "exowatt/sol", "anthropic/claude-opus-5-5"]);
		storeSession(["anthropic/claude-opus-5-5"]);
		await startHub();
		const { app, welcome } = await connectApp();
		expect(welcome.host.features).toContain("modelsUsage");
		await hub!.indexed();

		app.send({ t: "models.list", id: "m1" });
		const machine = await app.messages.next((m) => m.re === "m1");
		const byKey = Object.fromEntries(machine.models.map((m: ModelInfo) => [`${m.provider}/${m.id}`, m]));
		expect(byKey["anthropic/claude-opus-5-5"].usage).toMatchObject({ uses: 3, sessions: 2 });
		expect(byKey["exowatt/sol"].usage).toMatchObject({ uses: 1, sessions: 1 });
		expect(byKey["anthropic/claude-haiku-4-5"].usage).toBeUndefined();
		expect(byKey["anthropic/claude-haiku-4-5-20251001"].hidden).toBe(true);
		expect(byKey["amazon-bedrock/eu.anthropic.claude-opus-5-5"].hidden).toBe(true);
		expect(byKey["amazon-bedrock/us.anthropic.claude-opus-5-5"].hidden).toBeUndefined();
		expect(machine).toMatchObject({
			current: { provider: "anthropic", id: "claude-opus-5-5" },
			thinkingLevel: "high",
		});

		const session = await FakeSession.connect(hubSocketPath());
		cleanups.push(() => session.close());
		await session.register(summary("s1", { cwd: join(home, "project") }));
		app.send({ t: "models.list", id: "m2", sessionId: "s1" });
		const req = await session.nextReq("models");
		session.reply(req.id, {
			models: [model("exowatt", "sol"), model("exowatt", "luna"), null],
			current: { provider: "exowatt", id: "luna" },
			thinkingLevel: "medium",
			thinkingLevels: ["off", "medium"],
		});
		expect(await app.messages.next((m) => m.re === "m2")).toEqual({
			t: "models",
			re: "m2",
			models: [
				model("exowatt", "sol", { usage: expect.objectContaining({ uses: 1, sessions: 1 }) }),
				model("exowatt", "luna"),
			],
			current: { provider: "exowatt", id: "luna" },
			thinkingLevel: "medium",
			thinkingLevels: ["off", "medium"],
		});
	});
});
