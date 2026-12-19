/**
 * phi remote hub, feature `smartRename`: model-written session titles through the Anthropic
 * subscription only, applied with `setName` (live), `/name` or a `session_info` entry (older live
 * sessions), or an appended `session_info` entry (stored sessions).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { SessionHistoryIndex } from "../src/remote/hub/history.ts";
import {
	AnthropicTitleGenerator,
	appendSessionName,
	buildExcerpt,
	type CompleteFn,
	type SmartRenameHost,
	SmartRenamer,
	sanitizeTitle,
	type TitleGenerator,
} from "../src/remote/hub/smart-rename.ts";
import type { SessionOp, SessionSummary } from "../src/remote/protocol.ts";
import { summary } from "./remote-hub-helpers.ts";

let tmp: string;
let sessionsDir: string;

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "phi-smart-rename-"));
	sessionsDir = join(tmp, "sessions");
	mkdirSync(join(tmp, "project"), { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
});

afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
});

function reply(text: string, patch: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-5-5",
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
		...patch,
	};
}

/** A stored session with one exchange; optionally named. Returns its manager. */
function storeSession(prompt: string, name?: string): SessionManager {
	const sm = SessionManager.create(join(tmp, "project"), join(sessionsDir, "proj"));
	sm.appendMessage({ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() });
	sm.appendMessage(reply("On it."));
	if (name) sm.appendSessionInfo(name);
	return sm;
}

describe("titles", () => {
	it("sanitizes model output to one plain line of at most 60 characters", () => {
		expect(sanitizeTitle('"Fix hub WebSocket routing."')).toBe("Fix hub WebSocket routing");
		expect(sanitizeTitle("Title: **Phi remote smart rename**\nextra")).toBe("Phi remote smart rename");
		expect(sanitizeTitle("## `Claude usage card`")).toBe("Claude usage card");
		expect(sanitizeTitle("\n\n  Session:   Port   CI to   Roadrunner  ")).toBe("Port CI to Roadrunner");
		expect(sanitizeTitle("  \n ")).toBe("");
		const long = sanitizeTitle(
			"Investigate the flaky WebSocket reconnect behaviour in the phone app when Tailscale drops",
		);
		expect(long.length).toBeLessThanOrEqual(60);
		expect(long).toBe("Investigate the flaky WebSocket reconnect behaviour in the");
	});

	it("builds an excerpt: folder, first turns, code blocks stripped, capped", () => {
		const excerpt = buildExcerpt("phi", [
			{ role: "user", text: "Add a claude.usage frame\n```ts\nconst x = 1;\n```\nplease" },
			{ role: "assistant", text: "Done." },
		]);
		expect(excerpt).toBe("Folder: phi\nUser: Add a claude.usage frame [code] please\nAssistant: Done.");
		expect(buildExcerpt("phi", [])).toBe("");
		const big = buildExcerpt(
			"x",
			Array.from({ length: 30 }, () => ({ role: "user" as const, text: "y".repeat(1000) })),
		);
		expect(big.length).toBeLessThanOrEqual(2600);
	});
});

describe("AnthropicTitleGenerator", () => {
	const writeAuth = (data: unknown) => writeFileSync(join(tmp, "auth.json"), JSON.stringify(data));

	it("refuses without the Anthropic OAuth subscription, never calling a model", async () => {
		const complete = vi.fn<CompleteFn>();
		const titles = new AnthropicTitleGenerator({ agentDir: tmp, complete });
		await expect(titles.title("Folder: x\nUser: y")).rejects.toThrow(
			"Anthropic OAuth subscription not signed in on this computer",
		);
		writeAuth({ anthropic: { type: "api_key", key: "sk-ant-api03" }, exowatt: { type: "api_key", key: "k" } });
		await expect(new AnthropicTitleGenerator({ agentDir: tmp, complete }).title("x")).rejects.toThrow(
			"Anthropic OAuth subscription not signed in on this computer",
		);
		expect(complete).not.toHaveBeenCalled();
	});

	it("asks Sonnet with the OAuth token and low thinking, falling back past an unknown model", async () => {
		writeAuth({
			anthropic: { type: "oauth", access: "sk-ant-oat01-x", refresh: "r", expires: Date.now() + 3_600_000 },
		});
		const complete = vi.fn<CompleteFn>(async (model) =>
			model.id === "claude-sonnet-5-5"
				? reply("", { stopReason: "error", errorMessage: '404 {"type":"not_found_error","message":"model"}' })
				: reply('"Smart rename for phi remote."'),
		);
		const title = await new AnthropicTitleGenerator({ agentDir: tmp, complete }).title("Folder: phi\nUser: hi");
		expect(title).toBe("Smart rename for phi remote");
		expect(complete.mock.calls.map(([model]) => `${model.provider}/${model.id}`)).toEqual([
			"anthropic/claude-sonnet-5-5",
			"anthropic/claude-sonnet-4-6",
		]);
		const [model, context, options] = complete.mock.calls[1];
		expect(model.baseUrl).toContain("api.anthropic.com");
		expect(options).toMatchObject({ apiKey: "sk-ant-oat01-x", reasoning: "low", cacheRetention: "none" });
		expect(context.systemPrompt).toContain("3-6 word title");
		expect(JSON.stringify(context.messages)).toContain("Folder: phi");
	});

	it("does not fall back on other errors", async () => {
		writeAuth({
			anthropic: { type: "oauth", access: "sk-ant-oat01-x", refresh: "r", expires: Date.now() + 3_600_000 },
		});
		const complete = vi.fn<CompleteFn>(async () =>
			reply("", { stopReason: "error", errorMessage: "429 rate_limit_error" }),
		);
		await expect(new AnthropicTitleGenerator({ agentDir: tmp, complete }).title("x")).rejects.toThrow("429");
		expect(complete).toHaveBeenCalledTimes(1);
	});
});

describe("appendSessionName", () => {
	it("appends a session_info entry under the file's last entry, which phi reads as the name", async () => {
		const sm = storeSession("refactor the hub");
		const path = sm.getSessionFile() as string;
		const leaf = sm.getLeafId();
		const id = await appendSessionName(path, "Refactor hub\nrouting");
		const last = JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1) as string);
		expect(last).toMatchObject({ type: "session_info", id, parentId: leaf, name: "Refactor hub routing" });
		expect(id).toMatch(/^[0-9a-f]{8}$/);
		expect(SessionManager.open(path).getSessionName()).toBe("Refactor hub routing");
	});
});

describe("SmartRenamer", () => {
	function setup(
		options: {
			live?: SessionSummary[];
			title?: TitleGenerator["title"];
			transcript?: SmartRenameHost["transcript"];
		} = {},
	) {
		const history = new SessionHistoryIndex({ sessionsDir });
		const live = new Map((options.live ?? []).map((s) => [s.sessionId, s]));
		const requests: { sessionId: string; op: SessionOp }[] = [];
		let answer: (sessionId: string, op: SessionOp) => unknown = (_sid, op) =>
			op.op === "setName" ? { name: op.args.name } : {};
		const renamedLive = vi.fn();
		const host: SmartRenameHost = {
			liveSummary: (sid) => live.get(sid),
			liveSummaries: () => [...live.values()],
			history,
			request: async (sessionId, op) => {
				requests.push({ sessionId, op });
				const result = answer(sessionId, op);
				if (result instanceof Error || (result && typeof result === "object" && "code" in result)) throw result;
				return result as never;
			},
			transcript:
				options.transcript ??
				(async () => [
					{ id: "u1", ts: 1, kind: "user", text: "wire the claude usage card" },
					{ id: "a1", ts: 2, kind: "assistant", text: "Sure." },
				]),
			renamedLive,
		};
		const title = vi.fn(options.title ?? (async () => "Claude usage card"));
		const renamer = new SmartRenamer(host, { title });
		return {
			renamer,
			history,
			requests,
			title,
			renamedLive,
			live,
			setAnswer: (fn: typeof answer) => {
				answer = fn;
			},
		};
	}

	it("renames a stored session by appending session_info and refreshing the index", async () => {
		const sm = storeSession("Port the release pipeline to Roadrunner");
		const { renamer, history, title } = setup({ title: async () => "Release pipeline on Roadrunner." });
		await history.refresh();
		const sid = sm.getSessionId();
		expect(await renamer.renameOne(sid)).toEqual({
			sessionId: sid,
			status: "renamed",
			name: "Release pipeline on Roadrunner",
		});
		expect(title.mock.calls[0][0]).toContain("User: Port the release pipeline to Roadrunner");
		expect(title.mock.calls[0][0]).toContain("Folder: project");
		expect(history.peek(sid)).toMatchObject({ named: true, title: "Release pipeline on Roadrunner" });
	});

	it("skips named, subagent, empty and unknown sessions unless forced", async () => {
		const named = storeSession("first", "Hand picked");
		const { renamer, history, title } = setup({
			live: [summary("live-named", { named: true, name: "Mine" }), summary("sub", { kind: "subagent" })],
		});
		await history.refresh();
		expect(await renamer.renameOne(named.getSessionId())).toEqual({
			sessionId: named.getSessionId(),
			status: "skipped",
			reason: "already_named",
			name: "Hand picked",
		});
		expect(await renamer.renameOne("live-named")).toMatchObject({
			status: "skipped",
			reason: "already_named",
			name: "Mine",
		});
		expect(await renamer.renameOne("sub")).toMatchObject({ status: "skipped", reason: "subagent" });
		expect(await renamer.renameOne("nope")).toMatchObject({ status: "skipped", reason: "not_found" });
		expect(title).not.toHaveBeenCalled();
		// Forced: renamed anyway.
		expect(await renamer.renameOne(named.getSessionId(), { force: true })).toMatchObject({ status: "renamed" });
	});

	it("reports empty live sessions and failed titles", async () => {
		const { renamer } = setup({ live: [summary("live-1")], title: async () => "  " });
		expect(await renamer.renameOne("live-1")).toMatchObject({ status: "failed" });
		const empty = setup({ live: [summary("live-2")], transcript: async () => [] });
		expect(await empty.renamer.renameOne("live-2")).toMatchObject({ status: "skipped", reason: "empty" });
		const failing = setup({
			live: [summary("live-3")],
			title: async () => {
				throw new Error("Anthropic OAuth subscription not signed in on this computer");
			},
		});
		expect(await failing.renamer.renameOne("live-3")).toEqual({
			sessionId: "live-3",
			status: "failed",
			error: "Anthropic OAuth subscription not signed in on this computer",
		});
	});

	it("names a live session with setName, falling back to /name (idle) or session_info (working)", async () => {
		const { renamer, requests, setAnswer, renamedLive, live } = setup({ live: [summary("live-1")] });
		expect(await renamer.renameOne("live-1")).toMatchObject({ status: "renamed", name: "Claude usage card" });
		expect(requests).toEqual([{ sessionId: "live-1", op: { op: "setName", args: { name: "Claude usage card" } } }]);

		// An older bridge: unknown op.
		setAnswer((_sid, op) => (op.op === "setName" ? { code: "bad_request", message: "unknown op: setName" } : {}));
		requests.length = 0;
		expect(await renamer.renameOne("live-1")).toMatchObject({ status: "renamed" });
		expect(requests.map((r) => r.op)).toEqual([
			{ op: "setName", args: { name: "Claude usage card" } },
			{ op: "prompt", args: { text: "/name Claude usage card", mode: "auto" } },
		]);

		// Working, with a session file: the name is written to the file and shown by the hub.
		const sm = storeSession("wire the claude usage card");
		live.set(sm.getSessionId(), summary(sm.getSessionId(), { status: "working" }));
		requests.length = 0;
		expect(await renamer.renameOne(sm.getSessionId())).toMatchObject({ status: "renamed" });
		expect(requests.map((r) => r.op.op)).toEqual(["setName"]);
		expect(renamedLive).toHaveBeenCalledWith(sm.getSessionId(), "Claude usage card");
		expect(SessionManager.open(sm.getSessionFile() as string).getSessionName()).toBe("Claude usage card");
	});

	it("bulk: unnamed live top-level sessions plus recent unnamed stored ones, capped, with counts", async () => {
		const recent = storeSession("recent work");
		storeSession("named work", "Already named");
		const { renamer, history } = setup({
			live: [summary("live-1"), summary("live-named", { named: true }), summary("sub", { kind: "subagent" })],
		});
		await history.refresh();
		const result = await renamer.renameMany();
		expect(result.results.map((r) => r.sessionId).sort()).toEqual(["live-1", recent.getSessionId()].sort());
		expect(result).toMatchObject({ renamed: 2, skipped: 0, failed: 0 });

		expect((await renamer.renameMany({ scope: "live" })).results.map((r) => r.sessionId)).toEqual(["live-1"]);
		expect((await renamer.renameMany({ limit: 1 })).results).toHaveLength(1);
		const explicit = await renamer.renameMany({ sessionIds: ["live-named", "live-1", "live-1"] });
		expect(explicit).toMatchObject({ renamed: 1, skipped: 1, failed: 0 });
	});
});
