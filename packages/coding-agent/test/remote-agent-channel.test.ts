/**
 * phi remote, agent channel (session side and stored transcripts): agent-to-agent traffic reaches the
 * session's model as a hidden custom message (`agentMessage` session op, hub ctl `session.message`),
 * and never shows on the phone — not as a user item, a note, a queued entry, a title or a preview —
 * also when an older sender delivered it as a user prompt (`isAgentChannelText`).
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_CHANNEL_MESSAGE_TYPE } from "../src/core/agent-channel.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SessionBridge } from "../src/extensions/remote/bridge.ts";
import type { LinkLike } from "../src/extensions/remote/link.ts";
import { QueueMirror } from "../src/extensions/remote/queue.ts";
import { isAgentChannelItem, promptLine, storedTranscript } from "../src/extensions/remote/transcript.ts";
import { readStoredTranscript, SessionHistoryIndex } from "../src/remote/hub/history.ts";
import { sanitizeQueue } from "../src/remote/hub/hub.ts";
import { itemMessages } from "../src/remote/hub/smart-rename.ts";
import type { SessionToHub, TranscriptItem } from "../src/remote/protocol.ts";

type Frame = any;

const OVERSEER_TEXT = "[overseer boss (0190aaaa)]\nrun the tests";
const RO_TEXT = "[remote-overseer] thread api idle";
const MAIL_TEXT = '[message from agent "peer" (a1b2c3) in /tmp/x — another phi session, not the user]\nhello';

// -------------------------------------------------------------------------------------------
// Pure pieces
// -------------------------------------------------------------------------------------------

describe("queue mirror and agent traffic", () => {
	it("never lists agent texts an older sender queued as user messages, and pairs the user's own", () => {
		const mirror = new QueueMirror({ interactive: true, now: () => 1000 });
		const id = mirror.expect({ text: "mine", mode: "steer", clientId: "c-1", queued: true });
		mirror.update(["mine", OVERSEER_TEXT], [RO_TEXT, "typed"]);
		expect(mirror.list()).toEqual([
			{ id, text: "mine", mode: "steer", ts: 1000, source: "app", clientId: "c-1" },
			{ id: "q2", text: "typed", mode: "followUp", ts: 1000, source: "tui" },
		]);
		// The agent text is delivered first: it pairs with nothing and leaves the user's entries alone.
		mirror.update(["mine"], [RO_TEXT, "typed"]);
		expect(mirror.deliver(OVERSEER_TEXT)).toBeUndefined();
		expect(mirror.list().map((entry) => entry.id)).toEqual([id, "q2"]);
		mirror.update([], [RO_TEXT, "typed"]);
		expect(mirror.deliver("mine")).toEqual({ queueIds: [id], clientIds: ["c-1"] });
		expect(mirror.list().map((entry) => entry.id)).toEqual(["q2"]);
	});

	it("hub sanitizeQueue drops agent texts an older session publishes", () => {
		expect(
			sanitizeQueue([
				{ id: "q1", text: "mine", mode: "steer", ts: 1 },
				{ id: "q2", text: MAIL_TEXT, mode: "steer", ts: 2 },
				{ id: "q3", text: RO_TEXT, mode: "followUp", ts: 3 },
			])?.map((entry) => entry.id),
		).toEqual(["q1"]);
	});

	it("isAgentChannelItem matches legacy user items and agent-channel notes only", () => {
		expect(isAgentChannelItem({ kind: "user", text: OVERSEER_TEXT })).toBe(true);
		expect(isAgentChannelItem({ kind: "user", text: "[overseer] is a word I typed" })).toBe(false);
		expect(isAgentChannelItem({ kind: "note", label: "agent_mail", text: "x" })).toBe(true);
		expect(isAgentChannelItem({ kind: "note", label: AGENT_CHANNEL_MESSAGE_TYPE, text: "x" })).toBe(true);
		expect(isAgentChannelItem({ kind: "note", label: "compaction", text: "x" })).toBe(false);
		expect(isAgentChannelItem({ kind: "assistant", text: OVERSEER_TEXT })).toBe(false);
	});

	it("promptLine and smart-rename excerpts skip agent texts", () => {
		expect(promptLine(OVERSEER_TEXT)).toBeUndefined();
		expect(promptLine([{ type: "text", text: "Fix the build" }])).toBe("Fix the build");
		const items = [
			{ id: "u:1", ts: 1, kind: "user", text: RO_TEXT },
			{ id: "u:2", ts: 2, kind: "user", text: "Fix the build" },
			{ id: "a:3", ts: 3, kind: "assistant", text: "Fixed." },
		] as TranscriptItem[];
		expect(itemMessages(items)).toEqual([
			{ role: "user", text: "Fix the build" },
			{ role: "assistant", text: "Fixed." },
		]);
	});
});

// -------------------------------------------------------------------------------------------
// Stored transcripts and the history index
// -------------------------------------------------------------------------------------------

describe("stored sessions with agent traffic", () => {
	let tmp: string;
	let sessionsDir: string;
	let clock = Date.parse("2026-12-19T10:00:00.000Z");
	const user = (text: string): UserMessage => ({
		role: "user",
		content: [{ type: "text", text }],
		timestamp: ++clock,
	});

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "phi-agent-channel-"));
		sessionsDir = join(tmp, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
	});
	afterEach(() => rmSync(tmp, { recursive: true, force: true }));

	function storeSession(): string {
		const sm = SessionManager.create(join(tmp, "work"), join(sessionsDir, "proj"));
		sm.appendMessage(user(OVERSEER_TEXT));
		sm.appendMessage(user("Fix the build"));
		sm.appendCustomMessageEntry(AGENT_CHANNEL_MESSAGE_TYPE, "hidden", false);
		// Older sessions stored agent types with display: true: hidden all the same.
		sm.appendCustomMessageEntry("agent_mail", "mail shown by an old phi", true);
		sm.appendCustomMessageEntry("overseer_event", "[overseer] thread idle", true);
		sm.appendCustomMessageEntry("note-type", "a displayed note", true);
		sm.appendMessage(user(MAIL_TEXT));
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Fixed." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: ++clock,
		});
		return sm.getSessionFile() as string;
	}

	it("transcripts show the user's prompt, the reply and ordinary notes only", async () => {
		const path = storeSession();
		const walk = storedTranscript(SessionManager.open(path).getBranch(), { limit: 500 });
		const shown = walk.items.map((item) => [item.kind, "text" in item ? item.text : undefined]);
		expect(shown).toEqual([
			["user", "Fix the build"],
			["note", "a displayed note"],
			["assistant", "Fixed."],
		]);
		const page = await readStoredTranscript(path, { limit: 2 });
		expect(page.items.map((item) => item.kind)).toEqual(["note", "assistant"]);
		expect(page.hasMore).toBe(true);
	});

	it("the history index titles, counts and searches without agent texts", async () => {
		storeSession();
		const index = new SessionHistoryIndex({ sessionsDir });
		await index.refresh();
		const [session] = index.list();
		expect(session).toMatchObject({ title: "Fix the build", messageCount: 2, preview: "Fixed." });
		expect(index.list({ query: "run the tests" })).toEqual([]);
		expect(index.list({ query: "fix the build" })).toHaveLength(1);
	});
});

// -------------------------------------------------------------------------------------------
// Bridge
// -------------------------------------------------------------------------------------------

function fakeLink(): LinkLike & { sent: Frame[] } {
	const sent: Frame[] = [];
	return {
		connected: true,
		sent,
		send(frame: SessionToHub) {
			sent.push(JSON.parse(JSON.stringify(frame)));
		},
	};
}

/** A session that queues user messages like AgentSession; `sendMessage` only records. */
function makeSession(options: { sendMessage?: boolean } = {}) {
	const link = fakeLink();
	let busy = false;
	let steering: string[] = [];
	let followUp: string[] = [];
	let ts = 10_000;
	let bridge!: SessionBridge;
	const announce = () => bridge.onQueueUpdate([...steering], [...followUp]);
	const startUser = (text: string) => {
		ts += 1;
		bridge.onMessageStart({ role: "user", content: [{ type: "text", text }], timestamp: ts });
	};
	const pi = {
		sendUserMessage: vi.fn((content: unknown, opts?: { deliverAs?: "steer" | "followUp" }) => {
			const text = typeof content === "string" ? content : ((content as { text?: string }[])[0]?.text ?? "");
			if (!busy) {
				busy = true;
				bridge.onAgentStart();
				startUser(text);
				return;
			}
			if (opts?.deliverAs === "followUp") followUp.push(text);
			else steering.push(text);
			announce();
		}),
		...(options.sendMessage === false ? {} : { sendMessage: vi.fn() }),
		setModel: vi.fn(async () => true),
		setThinkingLevel: vi.fn(),
		getThinkingLevel: () => "off" as const,
		getSessionName: () => undefined,
	};
	const ctx = {
		mode: "tui",
		cwd: "/tmp/project",
		model: { provider: "faux", id: "faux-1", name: "Faux", reasoning: false },
		sessionManager: {
			getSessionId: () => "session-1",
			getLeafId: () => null,
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
		},
		isIdle: () => !busy,
		abort: vi.fn(() => {
			busy = false;
			bridge.onAgentSettled();
		}),
		getQueuedMessages: () => ({ steering, followUp }),
		clearQueue: () => {
			const out = { steering, followUp };
			steering = [];
			followUp = [];
			announce();
			return out;
		},
		interruptStep: vi.fn(() => true),
		shutdown: vi.fn(),
		getContextUsage: () => undefined,
		modelRegistry: { getAvailable: () => [], find: () => undefined },
	} as unknown as ExtensionContext;
	bridge = new SessionBridge({ pi, ctx, link, host: "box", shutdown: vi.fn() });
	bridge.onConnected();
	return {
		bridge,
		link,
		pi,
		ctx,
		startUser,
		work() {
			busy = true;
			bridge.onAgentStart();
		},
		/** Something queued a user message directly (an older sender, the terminal). */
		queueUser(text: string, mode: "steer" | "followUp" = "steer") {
			(mode === "followUp" ? followUp : steering).push(text);
			announce();
		},
		queued: () => ({ steering: [...steering], followUp: [...followUp] }),
	};
}

async function request(bridge: SessionBridge, link: ReturnType<typeof fakeLink>, op: string, args: unknown = {}) {
	const id = `r${Math.random()}`;
	bridge.onFrame({ t: "req", id, op, args } as never);
	await vi.waitFor(() => {
		if (!link.sent.some((f) => f.t === "reply" && f.re === id)) throw new Error("no reply yet");
	});
	return link.sent.find((f) => f.t === "reply" && f.re === id);
}

const userItems = (link: ReturnType<typeof fakeLink>) =>
	link.sent.filter((f) => f.t === "event" && f.event.type === "item.upsert" && f.event.item.kind === "user");

function lastQueue(link: ReturnType<typeof fakeLink>): string[] | undefined {
	for (let i = link.sent.length - 1; i >= 0; i--) {
		const frame = link.sent[i];
		if (frame.t === "event" && frame.event.type === "state" && frame.event.state.queue) {
			return frame.event.state.queue.map((entry: { text: string }) => entry.text);
		}
		if (frame.t === "upsert" && frame.session.queue) return frame.session.queue.map((e: { text: string }) => e.text);
	}
	return undefined;
}

describe("bridge agentMessage op", () => {
	it("delivers a hidden agent-channel custom message (auto/default = steer, from in details)", async () => {
		const s = makeSession();
		const reply = await request(s.bridge, s.link, "agentMessage", {
			text: "status?",
			mode: "steer",
			from: "overseer boss (0190aaaa)",
		});
		expect(reply).toMatchObject({ ok: true, data: {} });
		expect(s.pi.sendMessage).toHaveBeenLastCalledWith(
			{
				customType: AGENT_CHANNEL_MESSAGE_TYPE,
				content: "status?",
				display: false,
				details: { from: "overseer boss (0190aaaa)" },
			},
			{ deliverAs: "steer", triggerTurn: true },
		);
		await request(s.bridge, s.link, "agentMessage", { text: "later", mode: "followUp" });
		expect(s.pi.sendMessage).toHaveBeenLastCalledWith(
			{ customType: AGENT_CHANNEL_MESSAGE_TYPE, content: "later", display: false, details: {} },
			{ deliverAs: "followUp", triggerTurn: true },
		);
		await request(s.bridge, s.link, "agentMessage", { text: "x", mode: "auto", from: "  " });
		expect(s.pi.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ details: {} }), {
			deliverAs: "steer",
			triggerTurn: true,
		});
		await request(s.bridge, s.link, "agentMessage", { text: "y" });
		expect(s.pi.sendMessage).toHaveBeenLastCalledWith(expect.anything(), { deliverAs: "steer", triggerTurn: true });
		// Never user input: no user message, no user item, no queue entry.
		expect(s.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(userItems(s.link)).toEqual([]);
		expect(lastQueue(s.link) ?? []).toEqual([]);
	});

	it("refuses an empty text, a bad mode or a non-string from", async () => {
		const s = makeSession();
		const cases: [Record<string, unknown>, string][] = [
			[{}, "text is required"],
			[{ text: "  " }, "text is required"],
			[{ text: "x", mode: "now" }, "mode must be"],
			[{ text: "x", from: 3 }, "from must be a string"],
		];
		for (const [args, message] of cases) {
			const reply = await request(s.bridge, s.link, "agentMessage", args);
			expect(reply.ok).toBe(false);
			expect(reply.error.code).toBe("bad_request");
			expect(reply.error.message).toContain(message);
		}
		expect(s.pi.sendMessage).not.toHaveBeenCalled();
	});
});

describe("bridge prompt op with agent text (older senders)", () => {
	it("reroutes framed agent text with no images and no clientId over the agent channel", async () => {
		const s = makeSession();
		await request(s.bridge, s.link, "prompt", { text: OVERSEER_TEXT, mode: "auto" });
		expect(s.pi.sendMessage).toHaveBeenLastCalledWith(
			{ customType: AGENT_CHANNEL_MESSAGE_TYPE, content: OVERSEER_TEXT, display: false, details: {} },
			{ deliverAs: "steer", triggerTurn: true },
		);
		await request(s.bridge, s.link, "prompt", { text: RO_TEXT, mode: "followUp" });
		expect(s.pi.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ content: RO_TEXT }), {
			deliverAs: "followUp",
			triggerTurn: true,
		});
		expect(s.pi.sendUserMessage).not.toHaveBeenCalled();
		expect(userItems(s.link)).toEqual([]);
	});

	it("keeps the prompt path for the phone's prompts (clientId), images and ordinary text", async () => {
		const s = makeSession();
		await request(s.bridge, s.link, "prompt", { text: OVERSEER_TEXT, mode: "auto", clientId: "c-1" });
		expect(s.pi.sendUserMessage).toHaveBeenCalledTimes(1);
		await request(s.bridge, s.link, "prompt", {
			text: RO_TEXT,
			images: [{ mimeType: "image/png", data: "AAAA" }],
		});
		expect(s.pi.sendUserMessage).toHaveBeenCalledTimes(2);
		await request(s.bridge, s.link, "prompt", { text: "[overseer] what is this?" });
		expect(s.pi.sendUserMessage).toHaveBeenCalledTimes(3);
		expect(s.pi.sendMessage).not.toHaveBeenCalled();
	});

	it("falls back to the prompt path when the session has no sendMessage", async () => {
		const s = makeSession({ sendMessage: false });
		await request(s.bridge, s.link, "prompt", { text: OVERSEER_TEXT });
		expect(s.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	});
});

describe("bridge live items and queue with agent text", () => {
	it("a legacy agent user message is not a user item and is never listed as queued", () => {
		const s = makeSession();
		s.work();
		s.queueUser(OVERSEER_TEXT);
		s.queueUser("mine", "followUp");
		expect(lastQueue(s.link)).toEqual(["mine"]);
		s.startUser(OVERSEER_TEXT);
		s.startUser("visible");
		expect(userItems(s.link).map((f) => f.event.item.text)).toEqual(["visible"]);
	});

	it("send now ignores agent steers: no interrupt for them, and they go back hidden", async () => {
		const s = makeSession();
		s.work();
		s.queueUser(OVERSEER_TEXT);
		const reply = await request(s.bridge, s.link, "sendNow");
		expect(reply.data).toEqual({ sent: 0 });
		expect(s.ctx.interruptStep).not.toHaveBeenCalled();
		expect(s.ctx.abort).not.toHaveBeenCalled();
		expect(s.pi.sendMessage).toHaveBeenCalledWith(
			{ customType: AGENT_CHANNEL_MESSAGE_TYPE, content: OVERSEER_TEXT, display: false, details: {} },
			{ deliverAs: "steer", triggerTurn: true },
		);
	});

	it("send now's resend carries queued agent texts hidden alongside, not inside, the user's prompt", async () => {
		const s = makeSession();
		s.work();
		s.queueUser(RO_TEXT, "followUp");
		s.queueUser("mine", "followUp");
		(s.ctx.interruptStep as ReturnType<typeof vi.fn>).mockReturnValue(false);
		const reply = await request(s.bridge, s.link, "sendNow");
		expect(reply.data).toEqual({ sent: 1 });
		expect(s.pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: RO_TEXT }), {
			deliverAs: "nextTurn",
			triggerTurn: false,
		});
		expect(s.pi.sendUserMessage).toHaveBeenLastCalledWith("mine", { deliverAs: "steer" });
		const order = [
			(s.pi.sendMessage as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
			s.pi.sendUserMessage.mock.invocationCallOrder.at(-1) as number,
		];
		expect(order[0]).toBeLessThan(order[1]);
	});

	it("unqueue keeps queued agent texts (hidden) along with the user's other entries", async () => {
		const s = makeSession();
		s.work();
		s.queueUser("a");
		s.queueUser(MAIL_TEXT);
		s.queueUser("b");
		const queued = s.link.sent.filter((f) => f.t === "event" && f.event.type === "state" && f.event.state.queue);
		const ids = queued.at(-1).event.state.queue.map((e: { id: string; text: string }) => [e.id, e.text]);
		expect(ids.map(([, text]: string[]) => text)).toEqual(["a", "b"]);
		const reply = await request(s.bridge, s.link, "unqueue", { queueId: ids[0][0] });
		expect(reply.ok).toBe(true);
		expect(s.pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: MAIL_TEXT }), {
			deliverAs: "steer",
			triggerTurn: true,
		});
		expect(s.queued().steering).toEqual(["b"]);
	});
});
