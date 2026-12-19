/**
 * phi remote, queued messages: the queue mirror's transitions (enqueue, deliver, clear, send now,
 * unqueue) and the bridge frames they produce, against a fake session that queues like
 * AgentSession (two text lists announced whole on every change; a delivered message leaves its
 * list just before its user message_start).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { SessionBridge } from "../src/extensions/remote/bridge.ts";
import type { LinkLike } from "../src/extensions/remote/link.ts";
import { DELIVERY_WAIT_MS, QueueMirror } from "../src/extensions/remote/queue.ts";
import type { SessionToHub } from "../src/remote/protocol.ts";

type Frame = any;

describe("queue mirror", () => {
	it("gives app prompts their pre-assigned id and clientId, TUI texts their own", () => {
		const mirror = new QueueMirror({ interactive: true, now: () => 1000 });
		const id = mirror.expect({ text: "first", mode: "steer", clientId: "c-1", queued: true });
		expect(id).toBe("q1");
		mirror.update(["first"], []);
		mirror.update(["first"], ["typed"]);
		expect(mirror.list()).toEqual([
			{ id: "q1", text: "first", mode: "steer", ts: 1000, source: "app", clientId: "c-1" },
			{ id: "q2", text: "typed", mode: "followUp", ts: 1000, source: "tui" },
		]);
	});

	it("keeps a delivered entry listed until its user message starts, then names it on that message", () => {
		const mirror = new QueueMirror({ interactive: false });
		mirror.expect({ text: "a", mode: "steer", clientId: "c-a", queued: true });
		mirror.update(["a"], []);
		const removal = mirror.update([], []);
		expect(removal).toEqual({ changed: true, removed: 1 });
		// No gap: still listed while on its way into the transcript.
		expect(mirror.list().map((e) => e.id)).toEqual(["q1"]);
		expect(mirror.deliver("a")).toEqual({ queueIds: ["q1"], clientIds: ["c-a"] });
		// No duplicate: gone once delivered.
		expect(mirror.list()).toEqual([]);
		expect(mirror.pendingRemovals).toBe(0);
	});

	it("matches duplicates in order and expanded skills to their /skill: prompt", () => {
		const mirror = new QueueMirror({ interactive: false });
		mirror.expect({ text: "/skill:checkin now", mode: "followUp", clientId: "c-s", queued: true });
		const expanded = '<skill name="checkin" location="/x/SKILL.md">\nbody\n</skill>\n\nnow';
		mirror.update([], ["same", expanded, "same"]);
		const listed = mirror.list();
		expect(listed.map((e) => e.text)).toEqual(["same", "/skill:checkin now", "same"]);
		expect(listed[1]).toMatchObject({ source: "app", clientId: "c-s" });
		mirror.update([], [expanded, "same"]);
		expect(mirror.deliver("same")).toEqual({ queueIds: [listed[0].id], clientIds: [] });
		expect(mirror.list().map((e) => e.id)).toEqual([listed[1].id, listed[2].id]);
	});

	it("send now shows the taken entries until the combined prompt starts", () => {
		const mirror = new QueueMirror({ interactive: false });
		mirror.expect({ text: "x", mode: "steer", clientId: "c-x", queued: true });
		mirror.expect({ text: "y", mode: "followUp", queued: true });
		mirror.update(["x"], ["y"]);
		const taken = mirror.takeAll();
		expect(taken.entries.map((e) => e.text)).toEqual(["x", "y"]);
		mirror.sendingAs("x\n\ny");
		// phi's queue cleared: nothing removed (already taken), still listed.
		expect(mirror.update([], [])).toEqual({ changed: false, removed: 0 });
		expect(mirror.list().map((e) => e.id)).toEqual(["q1", "q2"]);
		expect(mirror.deliver("x\n\ny")).toEqual({ queueIds: ["q1", "q2"], clientIds: ["c-x"] });
		expect(mirror.list()).toEqual([]);
	});

	it("two steers delivered together are each named on their user item and leave the queue", () => {
		const mirror = new QueueMirror({ interactive: false });
		mirror.expect({ text: "a", mode: "steer", clientId: "c-a", queued: true });
		mirror.expect({ text: "b", mode: "steer", clientId: "c-b", queued: true });
		mirror.expect({ text: "f", mode: "followUp", queued: true });
		mirror.update(["a", "b"], ["f"]);
		// Both leave at once (one queue_update), then their messages start back-to-back.
		expect(mirror.update([], ["f"])).toEqual({ changed: true, removed: 2 });
		expect(mirror.list().map((e) => e.id)).toEqual(["q1", "q2", "q3"]);
		expect(mirror.deliver("a")).toEqual({ queueIds: ["q1"], clientIds: ["c-a"] });
		expect(mirror.pendingRemovals).toBe(1);
		expect(mirror.deliver("b")).toEqual({ queueIds: ["q2"], clientIds: ["c-b"] });
		expect(mirror.pendingRemovals).toBe(0);
		expect(mirror.list().map((e) => e.id)).toEqual(["q3"]);
	});

	it("unqueue keeps the other entries (same ids) while they are queued again", () => {
		const mirror = new QueueMirror({ interactive: true });
		mirror.update(["a", "b", "c"], []);
		const rest = mirror.without("q2");
		expect(rest.map((e) => e.text)).toEqual(["a", "c"]);
		expect(mirror.list().map((e) => e.id)).toEqual(["q1", "q3"]);
		mirror.update([], []);
		mirror.update(["a"], []);
		mirror.update(["a", "c"], []);
		expect(mirror.list().map((e) => [e.id, e.text])).toEqual([
			["q1", "a"],
			["q3", "c"],
		]);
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

/**
 * A session that queues like AgentSession and drives the bridge's extension events.
 * `interruptStep`: what `ctx.interruptStep()` returns (absent: the context has no such action).
 */
function makeSession(options: { interruptStep?: () => boolean } = {}) {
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
		sendUserMessage: vi.fn((content: unknown, options?: { deliverAs?: "steer" | "followUp" }) => {
			const text = typeof content === "string" ? content : ((content as { text?: string }[])[0]?.text ?? "");
			if (!busy) {
				busy = true;
				bridge.onAgentStart();
				startUser(text);
				return;
			}
			if (options?.deliverAs === "followUp") followUp.push(text);
			else steering.push(text);
			announce();
		}),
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
		...(options.interruptStep ? { interruptStep: vi.fn(options.interruptStep) } : {}),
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
		/** The agent takes the next steering message (it leaves the list, then its message starts). */
		deliverNextSteer() {
			const text = steering.shift();
			if (text === undefined) throw new Error("nothing queued");
			announce();
			startUser(text);
		},
		/** The step was interrupted: the agent takes every steering message, one after another. */
		deliverAllSteers() {
			while (steering.length > 0) {
				const text = steering.shift() as string;
				announce();
				startUser(text);
			}
		},
		/** A message typed in the terminal while the agent works. */
		typeInTerminal(text: string) {
			steering.push(text);
			announce();
		},
		settle() {
			busy = false;
			bridge.onAgentSettled();
		},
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

/**
 * Every queue the phone could have seen (state events and summaries, in order) interleaved with
 * the user items, as `["queue", ids]` / `["user", queueIds]` steps.
 */
function timeline(link: ReturnType<typeof fakeLink>): [string, string[]][] {
	const steps: [string, string[]][] = [];
	for (const frame of link.sent) {
		if (frame.t === "event" && frame.event.type === "state" && frame.event.state.queue) {
			steps.push(["queue", frame.event.state.queue.map((e: { id: string }) => e.id)]);
		} else if (frame.t === "upsert" && frame.session.queue) {
			steps.push(["queue", frame.session.queue.map((e: { id: string }) => e.id)]);
		} else if (frame.t === "event" && frame.event.type === "item.upsert" && frame.event.item.kind === "user") {
			steps.push(["user", frame.event.item.queueIds ?? []]);
		}
	}
	return steps;
}

/** No gap (an id gone from the queue before its user item) and no duplicate (listed after it). */
function expectNoGapNoDuplicate(link: ReturnType<typeof fakeLink>): void {
	const delivered = new Set<string>();
	const listedOnce = new Set<string>();
	for (const [kind, ids] of timeline(link)) {
		if (kind === "user") {
			for (const id of ids) delivered.add(id);
			continue;
		}
		for (const id of ids) {
			expect(delivered.has(id), `queue lists ${id} after its user item`).toBe(false);
			listedOnce.add(id);
		}
		for (const id of listedOnce) {
			if (!ids.includes(id))
				expect(delivered.has(id) || removedOk.has(id), `queue dropped ${id} before its user item`).toBe(true);
		}
	}
}
const removedOk = new Set<string>();

describe("session bridge: queued messages", () => {
	afterEach(() => {
		vi.useRealTimers();
		removedOk.clear();
	});

	it("always reports a queue ([] when empty) on sessions that support it", () => {
		const { link } = makeSession();
		const register = link.sent.find((f) => f.t === "register");
		expect(register.session.queue).toEqual([]);
	});

	it("acks a prompt to a busy session with queued + queueId, echoes clientId, delivers without gap or duplicate", async () => {
		const s = makeSession();
		expect(await request(s.bridge, s.link, "prompt", { text: "start", clientId: "c-0" })).toEqual({
			t: "reply",
			re: expect.any(String),
			ok: true,
			data: {},
		});
		const first = s.link.sent.find((f) => f.t === "event" && f.event.item?.kind === "user");
		expect(first.event.item.clientIds).toEqual(["c-0"]);

		const reply = await request(s.bridge, s.link, "prompt", { text: "more", clientId: "c-1" });
		expect(reply.data).toEqual({ queued: true, queueId: "q1" });
		const state = s.link.sent.filter((f) => f.t === "event" && f.event.type === "state").at(-1);
		expect(state.event.state.queue).toEqual([
			{ id: "q1", text: "more", mode: "steer", ts: expect.any(Number), source: "app", clientId: "c-1" },
		]);

		s.typeInTerminal("from tui");
		s.deliverNextSteer();
		const userItem = s.link.sent.filter((f) => f.t === "event" && f.event.item?.kind === "user").at(-1);
		expect(userItem.event.item).toMatchObject({ text: "more", queueIds: ["q1"], clientIds: ["c-1"] });
		// The queue frame right after the user item no longer lists q1, still lists the TUI one.
		const after = s.link.sent
			.slice(s.link.sent.indexOf(userItem) + 1)
			.find((f) => f.t === "event" && f.event.type === "state");
		expect(after.event.state.queue.map((e: { id: string; source: string }) => [e.id, e.source])).toEqual([
			["q2", "tui"],
		]);
		s.deliverNextSteer();
		expectNoGapNoDuplicate(s.link);
	});

	it("send now without a step interrupt takes the queue, aborts and sends it as one prompt naming every queued id", async () => {
		const s = makeSession();
		await request(s.bridge, s.link, "prompt", { text: "work" });
		await request(s.bridge, s.link, "prompt", { text: "one", clientId: "c-1" });
		await request(s.bridge, s.link, "prompt", { text: "two", mode: "followUp", clientId: "c-2" });
		const reply = await request(s.bridge, s.link, "sendNow");
		expect(reply).toMatchObject({ ok: true, data: { sent: 2 } });
		expect(s.ctx.abort).toHaveBeenCalledExactlyOnceWith({ host: true });
		expect(s.pi.sendUserMessage).toHaveBeenLastCalledWith("one\n\ntwo", { deliverAs: "steer" });
		const userItem = s.link.sent.filter((f) => f.t === "event" && f.event.item?.kind === "user").at(-1);
		expect(userItem.event.item).toMatchObject({
			text: "one\n\ntwo",
			queueIds: ["q1", "q2"],
			clientIds: ["c-1", "c-2"],
		});
		const last = s.link.sent.filter((f) => f.t === "event" && f.event.type === "state").at(-1);
		expect(last.event.state.queue).toEqual([]);
		expectNoGapNoDuplicate(s.link);
	});

	it("send now with steers queued interrupts the step: no abort, no resend, each steer tagged", async () => {
		const s = makeSession({ interruptStep: () => true });
		await request(s.bridge, s.link, "prompt", { text: "work" });
		await request(s.bridge, s.link, "prompt", { text: "one", clientId: "c-1" });
		s.typeInTerminal("two");
		await request(s.bridge, s.link, "prompt", { text: "later", mode: "followUp", clientId: "c-3" });
		const sends = s.pi.sendUserMessage.mock.calls.length;
		const reply = await request(s.bridge, s.link, "sendNow");
		expect(reply).toMatchObject({ ok: true, data: { sent: 2, interrupted: true } });
		expect(s.ctx.interruptStep).toHaveBeenCalledTimes(1);
		expect(s.ctx.abort).not.toHaveBeenCalled();
		expect(s.pi.sendUserMessage).toHaveBeenCalledTimes(sends);
		// Nothing taken out of phi's queue: the agent loop delivers the steers itself.
		expect(s.ctx.getQueuedMessages!()).toEqual({ steering: ["one", "two"], followUp: ["later"] });
		s.deliverAllSteers();
		const users = s.link.sent.filter((f) => f.t === "event" && f.event.item?.kind === "user").slice(-2);
		expect(users.map((f) => f.event.item)).toMatchObject([
			{ text: "one", queueIds: ["q1"], clientIds: ["c-1"] },
			{ text: "two", queueIds: ["q2"] },
		]);
		const last = s.link.sent.filter((f) => f.t === "event" && f.event.type === "state").at(-1);
		expect(last.event.state.queue.map((e: { id: string; mode: string }) => [e.id, e.mode])).toEqual([
			["q3", "followUp"],
		]);
		expectNoGapNoDuplicate(s.link);
	});

	it("send now with follow-ups only keeps the abort and resend path", async () => {
		const s = makeSession({ interruptStep: () => true });
		await request(s.bridge, s.link, "prompt", { text: "work" });
		await request(s.bridge, s.link, "prompt", { text: "next", mode: "followUp", clientId: "c-1" });
		const reply = await request(s.bridge, s.link, "sendNow");
		expect(reply.data).toEqual({ sent: 1 });
		expect(s.ctx.interruptStep).not.toHaveBeenCalled();
		expect(s.ctx.abort).toHaveBeenCalledExactlyOnceWith({ host: true });
		expect(s.pi.sendUserMessage).toHaveBeenLastCalledWith("next", { deliverAs: "steer" });
		const userItem = s.link.sent.filter((f) => f.t === "event" && f.event.item?.kind === "user").at(-1);
		expect(userItem.event.item).toMatchObject({ text: "next", queueIds: ["q1"], clientIds: ["c-1"] });
		expectNoGapNoDuplicate(s.link);
	});

	it("send now falls back to abort and resend when the step interrupt is refused", async () => {
		const s = makeSession({ interruptStep: () => false });
		await request(s.bridge, s.link, "prompt", { text: "work" });
		await request(s.bridge, s.link, "prompt", { text: "one", clientId: "c-1" });
		const reply = await request(s.bridge, s.link, "sendNow");
		expect(reply.data).toEqual({ sent: 1 });
		expect(s.ctx.interruptStep).toHaveBeenCalledTimes(1);
		expect(s.ctx.abort).toHaveBeenCalledExactlyOnceWith({ host: true });
		expect(s.pi.sendUserMessage).toHaveBeenLastCalledWith("one", { deliverAs: "steer" });
		expectNoGapNoDuplicate(s.link);
	});

	it("a delivered user item keeps its queue ids when rebuilt from the session tree (snapshot)", async () => {
		const s = makeSession();
		await request(s.bridge, s.link, "prompt", { text: "work" });
		const reply = await request(s.bridge, s.link, "prompt", { text: "next", clientId: "c-n" });
		s.deliverNextSteer();
		const live = s.link.sent.filter((f) => f.t === "event" && f.event.item?.kind === "user").at(-1);
		expect(live.event.item.queueIds).toEqual([reply.data.queueId]);
		// Persisted: the tree now holds the user message; the snapshot item carries the same ids.
		const entry = {
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: new Date(live.event.item.ts).toISOString(),
			message: { role: "user", content: [{ type: "text", text: "next" }], timestamp: live.event.item.ts },
		};
		const sm = s.ctx.sessionManager as unknown as Record<string, unknown>;
		sm.getBranch = () => [entry];
		sm.getEntries = () => [entry];
		const snapshot = await request(s.bridge, s.link, "snapshot", { limit: 20 });
		const item = snapshot.data.items.find((i: { id: string }) => i.id === live.event.item.id);
		expect(item).toMatchObject({ kind: "user", queueIds: [reply.data.queueId], clientIds: ["c-n"] });
	});

	it("send now on an idle session is a no-op ok", async () => {
		const s = makeSession();
		expect(await request(s.bridge, s.link, "sendNow")).toMatchObject({ ok: true, data: { sent: 0 } });
		expect(s.ctx.abort).not.toHaveBeenCalled();
		expect(s.pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it("unqueue removes one message and keeps the others under their ids", async () => {
		const s = makeSession();
		await request(s.bridge, s.link, "prompt", { text: "work" });
		await request(s.bridge, s.link, "prompt", { text: "a" });
		await request(s.bridge, s.link, "prompt", { text: "b" });
		await request(s.bridge, s.link, "prompt", { text: "c" });
		expect(await request(s.bridge, s.link, "unqueue", { queueId: "q2" })).toMatchObject({ ok: true });
		expect(s.ctx.getQueuedMessages!().steering).toEqual(["a", "c"]);
		const last = s.link.sent.filter((f) => f.t === "event" && f.event.type === "state").at(-1);
		expect(last.event.state.queue.map((e: { id: string }) => e.id)).toEqual(["q1", "q3"]);
		expect(await request(s.bridge, s.link, "unqueue", { queueId: "q9" })).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
	});

	it("a cleared queue (Escape restores it to the editor) disappears after the delivery wait", () => {
		vi.useFakeTimers();
		const s = makeSession();
		s.pi.sendUserMessage("work");
		s.typeInTerminal("pending");
		(s.ctx.clearQueue as () => unknown)();
		const states = () => s.link.sent.filter((f) => f.t === "event" && f.event.type === "state");
		expect(
			states()
				.at(-1)
				.event.state.queue.map((e: { id: string }) => e.id),
		).toEqual(["q1"]);
		vi.advanceTimersByTime(DELIVERY_WAIT_MS + 10);
		expect(states().at(-1).event.state.queue).toEqual([]);
	});
});
