import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	type Message,
} from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "../src/index.ts";

// phi agent channel: background (agent-to-agent) messages wait behind the user's input.

type ToolCallContent = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage,
		stopReason,
		timestamp: Date.now(),
	};
}

const text = (value: string) => assistant([{ type: "text", text: value }], "stop");
const toolUse = (...calls: ToolCallContent[]) => assistant(calls, "toolUse");
const call = (id: string, name: string): ToolCallContent => ({ type: "toolCall", id, name, arguments: {} });
const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: Date.now() });

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: () => void = () => {};
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/** A tool that runs until its signal aborts (then throws) or it is released. */
function blockingTool(name: string) {
	const started = deferred();
	const release = deferred();
	const tool: AgentTool = {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async (_id, _params, signal) => {
			started.resolve();
			await new Promise<void>((resolve, reject) => {
				if (signal?.aborted) reject(new Error(`${name} aborted`));
				signal?.addEventListener("abort", () => reject(new Error(`${name} aborted`)), { once: true });
				void release.promise.then(resolve);
			});
			return { content: [{ type: "text", text: `${name} done` }], details: {} };
		},
	};
	return { tool, started: started.promise, release: () => release.resolve() };
}

function scriptedStream(responders: Array<() => AssistantMessageEventStream>) {
	const contexts: Context[] = [];
	const streamFn: StreamFn = (_model, context) => {
		contexts.push(structuredClone(context));
		const next = responders.shift();
		if (!next) throw new Error("Unexpected stream call");
		return next();
	};
	return { streamFn, contexts };
}

function respond(message: AssistantMessage) {
	return () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
		});
		return stream;
	};
}

function userTexts(messages: Message[]): string[] {
	return messages
		.filter((m) => m.role === "user")
		.map((m) =>
			typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
		);
}

/** User texts a request added after the previous one. */
function newUserTexts(contexts: Context[], index: number): string[] {
	const before = index === 0 ? 0 : userTexts(contexts[index - 1].messages).length;
	return userTexts(contexts[index].messages).slice(before);
}

const noProvider: StreamFn = () => {
	throw new Error("queue fixture must not call a provider");
};

describe("background queue selection", () => {
	it("selects a foreground steer queued after background messages first, then every background message", () => {
		const agent = new Agent({ streamFn: noProvider });
		const agentA = user("agent a");
		const agentB = user("agent b");
		const agentC = user("agent c");
		const steer = user("user steer");
		agent.steer(agentA, { background: true });
		agent.steer(agentB, { background: true });
		agent.steer(agentC, { background: true });
		agent.steer(steer);

		expect(agent.hasQueuedSteeringMessages()).toBe(true);
		expect(agent.hasQueuedForegroundSteeringMessages()).toBe(true);
		expect(agent.peekQueuedMessages()).toEqual([steer]);
		expect(agent.removeQueuedMessages((message) => message === steer)).toEqual([steer]);
		expect(agent.hasQueuedForegroundSteeringMessages()).toBe(false);
		expect(agent.hasQueuedForegroundMessages()).toBe(false);
		// One-at-a-time mode still takes the background batch together.
		expect(agent.peekQueuedMessages()).toEqual([agentA, agentB, agentC]);
	});

	it("selects foreground steering by queue mode and every foreground follow-up before background ones", () => {
		const agent = new Agent({ streamFn: noProvider, steeringMode: "all" });
		const bg = user("bg");
		const first = user("first");
		const second = user("second");
		agent.steer(first);
		agent.steer(bg, { background: true });
		agent.steer(second);
		expect(agent.peekQueuedMessages()).toEqual([first, second]);

		const followAgent = new Agent({ streamFn: noProvider });
		const bgFollow = user("bg follow");
		const fgFollow = user("fg follow");
		followAgent.followUp(bgFollow, { background: true });
		followAgent.followUp(fgFollow);
		expect(followAgent.hasQueuedForegroundSteeringMessages()).toBe(false);
		expect(followAgent.hasQueuedForegroundMessages()).toBe(true);
		expect(followAgent.peekQueuedMessages()).toEqual([fgFollow]);
	});

	it("delivers a user steer queued after N background messages first, then the background batch together", async () => {
		const long = blockingTool("long");
		const { streamFn, contexts } = scriptedStream([
			respond(toolUse(call("c1", "long"))),
			respond(text("answered the user")),
			respond(text("read the agent messages")),
		]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });

		const run = agent.prompt("start");
		await long.started;
		agent.steer(user("agent 1"), { background: true });
		agent.steer(user("agent 2"), { background: true });
		agent.steer(user("agent 3"), { background: true });
		agent.steer(user("user steer"));
		long.release();
		await run;

		expect(contexts).toHaveLength(3);
		expect(newUserTexts(contexts, 1)).toEqual(["user steer"]);
		expect(newUserTexts(contexts, 2)).toEqual(["agent 1", "agent 2", "agent 3"]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("delivers background follow-ups together after the foreground ones", async () => {
		const { streamFn, contexts } = scriptedStream([
			respond(text("one")),
			respond(text("two")),
			respond(text("three")),
		]);
		const agent = new Agent({ streamFn });
		agent.followUp(user("agent 1"), { background: true });
		agent.followUp(user("user follow-up"));
		agent.followUp(user("agent 2"), { background: true });
		await agent.prompt("start");

		expect(contexts).toHaveLength(3);
		expect(newUserTexts(contexts, 0)).toEqual(["start"]);
		expect(newUserTexts(contexts, 1)).toEqual(["user follow-up"]);
		expect(newUserTexts(contexts, 2)).toEqual(["agent 1", "agent 2"]);
	});

	it("continue() from an assistant tail delivers the foreground steer before queued background messages", async () => {
		const { streamFn, contexts } = scriptedStream([respond(text("for the user")), respond(text("for the agents"))]);
		const agent = new Agent({ streamFn });
		agent.state.messages = [user("hi"), text("hello")];
		agent.steer(user("agent 1"), { background: true });
		agent.steer(user("user steer"));
		agent.steer(user("agent 2"), { background: true });

		await agent.continue();

		expect(contexts).toHaveLength(2);
		expect(newUserTexts(contexts, 0)).toEqual(["hi", "user steer"]);
		expect(newUserTexts(contexts, 1)).toEqual(["agent 1", "agent 2"]);
	});
});

describe("background messages and interruptStep", () => {
	it("does not interrupt for background steering alone; a foreground steer interrupts and goes first", async () => {
		const long = blockingTool("long");
		const { streamFn, contexts } = scriptedStream([respond(toolUse(call("c1", "long"))), respond(text("ok"))]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });

		const run = agent.prompt("start");
		await long.started;
		agent.steer(user("agent 1"), { background: true });
		expect(agent.hasQueuedSteeringMessages()).toBe(true);
		expect(agent.hasQueuedForegroundSteeringMessages()).toBe(false);
		expect(agent.interruptStep()).toBe(false);

		agent.steer(user("user steer"));
		agent.steer(user("agent 2"), { background: true });
		expect(agent.interruptStep()).toBe(true);
		await run;

		expect(contexts).toHaveLength(2);
		// The interrupt's poll takes everything: the foreground steer first, then the background batch.
		expect(newUserTexts(contexts, 1)).toEqual(["user steer", "agent 1", "agent 2"]);
		const result = agent.state.messages.find((m) => m.role === "toolResult");
		expect(result?.role === "toolResult" && result.isError).toBe(true);
	});

	it("background steering left after an interrupt does not cut the tool batch", async () => {
		const long = blockingTool("long");
		const { streamFn, contexts } = scriptedStream([respond(toolUse(call("c1", "long"))), respond(text("ok"))]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });

		const run = agent.prompt("start");
		await long.started;
		agent.steer(user("agent 1"), { background: true });
		expect(agent.interruptStep()).toBe(false);
		long.release();
		await run;

		const result = agent.state.messages.find((m) => m.role === "toolResult");
		expect(result?.role === "toolResult" && result.isError).toBe(false);
		expect(newUserTexts(contexts, 1)).toEqual(["agent 1"]);
	});
});

describe("background messages and queue removal", () => {
	it("removeQueuedMessagesForHostAbort drops marked background messages and keeps the rest", () => {
		const agent = new Agent({ streamFn: noProvider });
		const marked = user("marked bg");
		const kept = user("kept bg");
		const steer = user("steer");
		agent.steer(marked, { background: true, discardOnHostAbort: true });
		agent.steer(kept, { background: true });
		agent.steer(steer);
		expect(agent.removeQueuedMessagesForHostAbort()).toEqual([marked]);
		expect(agent.peekQueuedMessages()).toEqual([steer]);
		expect(agent.removeQueuedMessages((message) => message === steer)).toEqual([steer]);
		expect(agent.peekQueuedMessages()).toEqual([kept]);
	});

	it("clear empties background messages from both queues", () => {
		const agent = new Agent({ streamFn: noProvider });
		agent.steer(user("bg steer"), { background: true });
		agent.followUp(user("bg follow"), { background: true });
		agent.clearSteeringQueue();
		expect(agent.hasQueuedSteeringMessages()).toBe(false);
		expect(agent.hasQueuedMessages()).toBe(true);
		agent.clearAllQueues();
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(agent.peekQueuedMessages()).toEqual([]);
	});

	it("clearAllQueues(keep) leaves the messages keep accepts in both queues", () => {
		const agent = new Agent({ streamFn: noProvider });
		const agentSteer = user("agent steer");
		const agentFollow = user("agent follow");
		agent.steer(agentSteer, { background: true });
		agent.steer(user("user steer"));
		agent.followUp(agentFollow, { background: true });
		agent.followUp(user("user follow"));
		agent.clearAllQueues((message) => message === agentSteer || message === agentFollow);
		expect(agent.hasQueuedForegroundMessages()).toBe(false);
		expect(agent.peekQueuedMessages()).toEqual([agentSteer]);
		agent.clearSteeringQueue();
		expect(agent.peekQueuedMessages()).toEqual([agentFollow]);
	});
});
