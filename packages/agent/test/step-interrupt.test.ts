import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	type Message,
	type ToolResultMessage,
} from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentTool,
	isStepInterrupt,
	isStepInterruptedToolResult,
	STEP_INTERRUPTED_MESSAGE,
	type StreamFn,
} from "../src/index.ts";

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

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/** A tool that runs until its signal aborts (then throws with its partial output) or it is released. */
function blockingTool(name: string, log: string[]) {
	const started = deferred();
	const release = deferred();
	const tool: AgentTool = {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async (_id, _params, signal) => {
			log.push(`${name}:start`);
			started.resolve();
			await new Promise<void>((resolve, reject) => {
				if (signal?.aborted) reject(new Error(`${name} partial\n\nCommand aborted`));
				signal?.addEventListener("abort", () => reject(new Error(`${name} partial\n\nCommand aborted`)), {
					once: true,
				});
				void release.promise.then(resolve);
			});
			log.push(`${name}:done`);
			return { content: [{ type: "text", text: `${name} done` }], details: {} };
		},
	};
	return { tool, started: started.promise, release: () => release.resolve() };
}

function quickTool(name: string, log: string[]): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => {
			log.push(`${name}:start`);
			return { content: [{ type: "text", text: `${name} ok` }], details: {} };
		},
	};
}

/** Scripted stream function: each request gets the next responder; contexts are recorded. */
function scriptedStream(responders: Array<(signal: AbortSignal | undefined) => AssistantMessageEventStream>) {
	const contexts: Context[] = [];
	const streamFn: StreamFn = (_model, context, options) => {
		contexts.push(structuredClone(context));
		const next = responders.shift();
		if (!next) throw new Error("Unexpected stream call");
		return next(options?.signal);
	};
	return { streamFn, contexts };
}

function respond(message: AssistantMessage) {
	return () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const reason = message.stopReason === "toolUse" ? "toolUse" : "stop";
			stream.push({ type: "done", reason, message });
		});
		return stream;
	};
}

/** A text reply that streams `partial` and then waits until its signal aborts. */
function streamUntilAborted(partial: string, onStreaming: () => void) {
	return (signal: AbortSignal | undefined) => {
		const stream = createAssistantMessageEventStream();
		const message = assistant([], "stop");
		queueMicrotask(() => {
			stream.push({ type: "start", partial: message });
			message.content = [{ type: "text", text: "" }];
			stream.push({ type: "text_start", contentIndex: 0, partial: message });
			(message.content[0] as { text: string }).text = partial;
			stream.push({ type: "text_delta", contentIndex: 0, delta: partial, partial: message });
			// A tool call started before the abort must not survive as an orphaned tool_use.
			message.content.push(call("orphan", "never"));
			stream.push({ type: "toolcall_start", contentIndex: 1, partial: message });
			onStreaming();
			const abort = () =>
				stream.push({
					type: "error",
					reason: "aborted",
					error: { ...message, content: [...message.content], stopReason: "aborted", errorMessage: "aborted" },
				});
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
		});
		return stream;
	};
}

function record(agent: Agent): AgentEvent[] {
	const events: AgentEvent[] = [];
	agent.subscribe((event) => {
		events.push(event);
	});
	return events;
}

const count = (events: AgentEvent[], type: AgentEvent["type"]) => events.filter((e) => e.type === type).length;

function toolResults(messages: AgentMessage[]): ToolResultMessage[] {
	return messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
}

function resultText(result: ToolResultMessage): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function userTexts(messages: Message[]): string[] {
	return messages
		.filter((m) => m.role === "user")
		.map((m) =>
			typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
		);
}

/** Every tool call in the request has a result after it. */
function assertNoOrphanToolCalls(context: Context): void {
	const results = new Set(context.messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId));
	for (const message of context.messages) {
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type === "toolCall") expect(results.has(part.id), `result for ${part.id}`).toBe(true);
		}
	}
}

describe("Agent.interruptStep", () => {
	it("(a) interrupts a long tool, delivers the steer, and keeps one run", async () => {
		const log: string[] = [];
		const long = blockingTool("long", log);
		const { streamFn, contexts } = scriptedStream([respond(toolUse(call("c1", "long"))), respond(text("got it"))]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });
		const events = record(agent);

		const run = agent.prompt("start");
		await long.started;
		agent.steer({ role: "user", content: "change of plan", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		await run;

		expect(count(events, "agent_start")).toBe(1);
		expect(count(events, "agent_end")).toBe(1);
		const [result] = toolResults(agent.state.messages);
		expect(result.isError).toBe(true);
		expect(resultText(result)).toBe(`${STEP_INTERRUPTED_MESSAGE}\n\nlong partial\n\nCommand aborted`);
		const ends = events.filter((e) => e.type === "tool_execution_end");
		expect(ends.map((e) => e.toolCallId)).toEqual(["c1"]);
		expect(contexts).toHaveLength(2);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "change of plan"]);
		assertNoOrphanToolCalls(contexts[1]);
		expect(agent.state.errorMessage).toBeUndefined();
		const last = agent.state.messages.at(-1) as AssistantMessage;
		expect(last.content).toEqual([{ type: "text", text: "got it" }]);
		expect(agent.interruptStep()).toBe(false);
	});

	it("(b) gives both running parallel calls a result", async () => {
		const log: string[] = [];
		const first = blockingTool("first", log);
		const second = blockingTool("second", log);
		const { streamFn, contexts } = scriptedStream([
			respond(toolUse(call("p1", "first"), call("p2", "second"))),
			respond(text("ok")),
		]);
		const agent = new Agent({ streamFn, initialState: { tools: [first.tool, second.tool] } });
		const events = record(agent);

		const run = agent.prompt("start");
		await Promise.all([first.started, second.started]);
		agent.steer({ role: "user", content: "stop that", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		await run;

		const results = toolResults(agent.state.messages);
		expect(results.map((r) => r.toolCallId)).toEqual(["p1", "p2"]);
		for (const result of results) {
			expect(result.isError).toBe(true);
			expect(resultText(result).startsWith(STEP_INTERRUPTED_MESSAGE)).toBe(true);
		}
		expect(count(events, "tool_execution_start")).toBe(2);
		expect(count(events, "tool_execution_end")).toBe(2);
		expect(count(events, "agent_end")).toBe(1);
		assertNoOrphanToolCalls(contexts[1]);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "stop that"]);
	});

	it("(b2) keeps the real result of a parallel call that finished before the interrupt", async () => {
		const log: string[] = [];
		const slow = blockingTool("slow", log);
		const { streamFn, contexts } = scriptedStream([
			respond(toolUse(call("q1", "quick"), call("q2", "slow"))),
			respond(text("ok")),
		]);
		const agent = new Agent({ streamFn, initialState: { tools: [quickTool("quick", log), slow.tool] } });
		const events = record(agent);
		const quickDone = new Promise<void>((resolve) =>
			agent.subscribe((e) => {
				if (e.type === "tool_execution_end" && e.toolCallId === "q1") resolve();
			}),
		);

		const run = agent.prompt("start");
		await Promise.all([slow.started, quickDone]);
		agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		await run;

		const [quick, slowResult] = toolResults(agent.state.messages);
		expect(quick.isError).toBe(false);
		expect(resultText(quick)).toBe("quick ok");
		expect(slowResult.isError).toBe(true);
		expect(resultText(slowResult).startsWith(STEP_INTERRUPTED_MESSAGE)).toBe(true);
		expect(count(events, "agent_end")).toBe(1);
		assertNoOrphanToolCalls(contexts[1]);
	});

	it("(c) sequential: the calls after the interrupted one do not run but get results", async () => {
		const log: string[] = [];
		const first = blockingTool("first", log);
		const { streamFn, contexts } = scriptedStream([
			respond(toolUse(call("s1", "first"), call("s2", "second"), call("s3", "third"))),
			respond(text("ok")),
		]);
		const agent = new Agent({
			streamFn,
			toolExecution: "sequential",
			initialState: { tools: [first.tool, quickTool("second", log), quickTool("third", log)] },
		});
		const events = record(agent);

		const run = agent.prompt("start");
		await first.started;
		agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		await run;

		expect(log).toEqual(["first:start"]);
		const results = toolResults(agent.state.messages);
		expect(results.map((r) => r.toolCallId)).toEqual(["s1", "s2", "s3"]);
		expect(results.every((r) => r.isError)).toBe(true);
		expect(resultText(results[0])).toBe(`${STEP_INTERRUPTED_MESSAGE}\n\nfirst partial\n\nCommand aborted`);
		expect(resultText(results[1])).toBe(STEP_INTERRUPTED_MESSAGE);
		expect(resultText(results[2])).toBe(STEP_INTERRUPTED_MESSAGE);
		// Renderers tell these apart from ordinary tool failures with the exported helper.
		expect(results.every((r) => isStepInterruptedToolResult(r))).toBe(true);
		const starts = events.filter((e) => e.type === "tool_execution_start").map((e) => e.toolCallId);
		const ends = events.filter((e) => e.type === "tool_execution_end").map((e) => e.toolCallId);
		expect(starts).toEqual(["s1", "s2", "s3"]);
		expect(ends).toEqual(["s1", "s2", "s3"]);
		expect(count(events, "agent_end")).toBe(1);
		assertNoOrphanToolCalls(contexts[1]);
	});

	it("(d) keeps the partial of an interrupted stream and continues to a second reply", async () => {
		const streaming = deferred();
		const { streamFn, contexts } = scriptedStream([
			streamUntilAborted("half an answ", () => streaming.resolve()),
			respond(text("second reply")),
		]);
		const agent = new Agent({ streamFn });
		const events = record(agent);

		const run = agent.prompt("start");
		await streaming.promise;
		agent.steer({ role: "user", content: "actually", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		await run;

		const assistants = agent.state.messages.filter((m): m is AssistantMessage => m.role === "assistant");
		expect(assistants).toHaveLength(2);
		expect(assistants[0].stopReason).toBe("aborted");
		expect(assistants[0].errorMessage).toBe(STEP_INTERRUPTED_MESSAGE);
		expect(isStepInterrupt(assistants[0])).toBe(true);
		expect(isStepInterrupt(assistants[1])).toBe(false);
		expect(assistants[0].content).toEqual([{ type: "text", text: "half an answ" }]);
		expect(assistants[1].content).toEqual([{ type: "text", text: "second reply" }]);
		expect(count(events, "tool_execution_start")).toBe(0);
		expect(count(events, "turn_end")).toBe(2);
		expect(count(events, "agent_end")).toBe(1);
		expect(agent.state.errorMessage).toBeUndefined();
		expect(userTexts(contexts[1].messages)).toEqual(["start", "actually"]);
		assertNoOrphanToolCalls(contexts[1]);
	});

	it("(e) returns false and changes nothing with an empty steering queue", async () => {
		const log: string[] = [];
		const long = blockingTool("long", log);
		const { streamFn } = scriptedStream([respond(toolUse(call("c1", "long"))), respond(text("done"))]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });
		const events = record(agent);

		expect(agent.interruptStep()).toBe(false);
		const run = agent.prompt("start");
		await long.started;
		agent.followUp({ role: "user", content: "later", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(false);
		long.release();
		await run;

		const [result] = toolResults(agent.state.messages);
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe("long done");
		expect(log).toEqual(["long:start", "long:done"]);
		expect(count(events, "agent_end")).toBe(1);
	});

	it("(e2) returns false while queue delivery is suspended", async () => {
		const log: string[] = [];
		const long = blockingTool("long", log);
		const { streamFn } = scriptedStream([respond(toolUse(call("c1", "long"))), respond(text("done"))]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });

		const run = agent.prompt("start");
		await long.started;
		agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
		agent.setQueueDeliverySuspended(true);
		expect(agent.interruptStep()).toBe(false);
		agent.setQueueDeliverySuspended(false);
		long.release();
		await run;
		expect(log).toEqual(["long:start", "long:done"]);
	});

	it("(f) abort() still ends the run as aborted with one agent_end", async () => {
		const log: string[] = [];
		const long = blockingTool("long", log);
		const { streamFn } = scriptedStream([
			respond(toolUse(call("c1", "long"))),
			streamUntilAborted("never shown", () => {}),
		]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });
		const events = record(agent);

		const run = agent.prompt("start");
		await long.started;
		agent.abort();
		agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(false);
		await run;

		const [result] = toolResults(agent.state.messages);
		expect(result.isError).toBe(true);
		expect(resultText(result)).toBe("long partial\n\nCommand aborted");
		const last = agent.state.messages.at(-1) as AssistantMessage;
		expect(last.stopReason).toBe("aborted");
		expect(last.errorMessage).toBe("aborted");
		// A run abort is not a step interrupt, for the message or its tool results.
		expect(isStepInterrupt(last)).toBe(false);
		expect(isStepInterruptedToolResult(result)).toBe(false);
		expect(agent.state.errorMessage).toBe("aborted");
		expect(count(events, "agent_end")).toBe(1);

		const streaming = deferred();
		const second = scriptedStream([streamUntilAborted("partial", () => streaming.resolve())]);
		agent.streamFunction = second.streamFn;
		agent.clearAllQueues();
		const secondRun = agent.prompt("again");
		await streaming.promise;
		agent.abort();
		await secondRun;
		const aborted = agent.state.messages.at(-1) as AssistantMessage;
		expect(aborted.stopReason).toBe("aborted");
		expect(aborted.errorMessage).toBe("aborted");
		// A run abort keeps the partial as the provider returned it.
		expect(aborted.content.some((part) => part.type === "toolCall")).toBe(true);
		expect(count(events, "agent_end")).toBe(2);
	});

	it("(g) an interrupt between steps goes into the next request without aborting it", async () => {
		const log: string[] = [];
		const signals: Array<AbortSignal | undefined> = [];
		const gate = deferred();
		const { streamFn, contexts } = scriptedStream([
			respond(toolUse(call("c1", "quick"))),
			(signal) => {
				signals.push(signal);
				return respond(text("after"))();
			},
		]);
		const agent = new Agent({ streamFn, initialState: { tools: [quickTool("quick", log)] } });
		const events = record(agent);
		// Hold the loop between the tool batch and the next request.
		agent.finishTurn = async () => {
			if (log.length === 1 && !log.includes("held")) {
				log.push("held");
				await gate.promise;
			}
			return undefined;
		};

		const run = agent.prompt("start");
		await new Promise<void>((resolve) => {
			const check = () => (log.includes("held") ? resolve() : setTimeout(check, 1));
			check();
		});
		agent.steer({ role: "user", content: "between", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		gate.resolve();
		await run;

		expect(contexts).toHaveLength(2);
		expect(signals[0]?.aborted).toBe(false);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "between"]);
		const [result] = toolResults(agent.state.messages);
		expect(result.isError).toBe(false);
		expect(count(events, "agent_end")).toBe(1);
		const assistants = agent.state.messages.filter((m): m is AssistantMessage => m.role === "assistant");
		expect(assistants.map((m) => m.stopReason)).toEqual(["toolUse", "stop"]);
	});

	it("(g1) an interrupt during request preparation joins that request instead of aborting it", async () => {
		const signals: Array<AbortSignal | undefined> = [];
		const { streamFn, contexts } = scriptedStream([
			(signal) => {
				signals.push(signal);
				return respond(text("one reply"))();
			},
		]);
		const agent = new Agent({ streamFn });
		const events = record(agent);
		let prepares = 0;
		agent.prepareRequest = async () => {
			if (prepares++ === 0) {
				agent.steer({ role: "user", content: "late", timestamp: Date.now() });
				expect(agent.interruptStep()).toBe(true);
			}
			return undefined;
		};

		await agent.prompt("start");

		expect(prepares).toBe(2);
		expect(contexts).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(false);
		expect(userTexts(contexts[0].messages)).toEqual(["start", "late"]);
		expect(count(events, "agent_end")).toBe(1);
		expect(count(events, "turn_start")).toBe(1);
	});

	it("(g2) an interrupt while finishTurn ends the run delivers the steer in the same run", async () => {
		const log: string[] = [];
		const long = blockingTool("long", log);
		const { streamFn, contexts } = scriptedStream([respond(toolUse(call("c1", "long"))), respond(text("ok"))]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });
		const events = record(agent);
		let ends = 0;
		agent.finishTurn = async () => (ends++ === 0 ? { action: "end" } : undefined);

		const run = agent.prompt("start");
		await long.started;
		agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		await run;

		expect(contexts).toHaveLength(2);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "steer"]);
		expect(count(events, "agent_end")).toBe(1);
	});

	it("(g3) an interrupted batch whose results asked to terminate still continues", async () => {
		const log: string[] = [];
		const terminating: AgentTool = {
			...quickTool("term", log),
			execute: async () => ({ content: [{ type: "text", text: "t" }], details: {}, terminate: true }),
		};
		const long = blockingTool("long", log);
		const { streamFn, contexts } = scriptedStream([
			respond(toolUse(call("t1", "term"), call("l1", "long"))),
			respond(text("ok")),
		]);
		const agent = new Agent({
			streamFn,
			toolExecution: "sequential",
			initialState: { tools: [terminating, long.tool] },
		});

		const run = agent.prompt("start");
		await long.started;
		agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		await run;

		expect(contexts).toHaveLength(2);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "steer"]);
	});

	it("(h) one-at-a-time mode delivers every queued steer at once after an interrupt", async () => {
		const log: string[] = [];
		const long = blockingTool("long", log);
		const { streamFn, contexts } = scriptedStream([respond(toolUse(call("c1", "long"))), respond(text("ok"))]);
		const agent = new Agent({ streamFn, steeringMode: "one-at-a-time", initialState: { tools: [long.tool] } });
		const events = record(agent);

		const run = agent.prompt("start");
		await long.started;
		agent.steer({ role: "user", content: "one", timestamp: Date.now() });
		agent.steer({ role: "user", content: "two", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		await run;

		expect(contexts).toHaveLength(2);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "one", "two"]);
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(count(events, "agent_end")).toBe(1);
	});

	it("(i) isStepInterruptedToolResult needs an error whose first text is the interrupt line", () => {
		const result = (text: string, isError = true) => ({ isError, content: [{ type: "text", text }] });
		expect(isStepInterruptedToolResult(result(STEP_INTERRUPTED_MESSAGE))).toBe(true);
		expect(isStepInterruptedToolResult(result(`${STEP_INTERRUPTED_MESSAGE}\n\npartial`))).toBe(true);
		expect(isStepInterruptedToolResult(result(STEP_INTERRUPTED_MESSAGE, false))).toBe(false);
		expect(isStepInterruptedToolResult(result(`${STEP_INTERRUPTED_MESSAGE} by a tool`))).toBe(false);
		expect(isStepInterruptedToolResult(result(`stdout: ${STEP_INTERRUPTED_MESSAGE}`))).toBe(false);
		expect(isStepInterruptedToolResult({ isError: true, content: [] })).toBe(false);
		expect(isStepInterruptedToolResult(undefined)).toBe(false);
		expect(isStepInterrupt({ stopReason: "error", errorMessage: STEP_INTERRUPTED_MESSAGE })).toBe(false);
		expect(isStepInterrupt(undefined)).toBe(false);
	});
});

/** A provider error response (the request failed, nothing streamed). */
function respondError(errorMessage: string) {
	return () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() =>
			stream.push({ type: "error", reason: "error", error: { ...assistant([], "error"), errorMessage } }),
		);
		return stream;
	};
}

describe("Agent.interruptStep review fixes", () => {
	it("keeps the normal result of a tool that ignored the signal and finished after the interrupt", async () => {
		const started = deferred();
		const release = deferred();
		const stubborn: AgentTool = {
			name: "stubborn",
			label: "stubborn",
			description: "ignores its signal",
			parameters: Type.Object({}),
			execute: async () => {
				started.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "wrote the file" }], details: {} };
			},
		};
		const { streamFn, contexts } = scriptedStream([respond(toolUse(call("s1", "stubborn"))), respond(text("ok"))]);
		const agent = new Agent({ streamFn, initialState: { tools: [stubborn] } });

		const run = agent.prompt("start");
		await started.promise;
		agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		// The loop waits for the tool: it ignores the abort.
		release.resolve();
		await run;

		const [result] = toolResults(agent.state.messages);
		// Its work is done; labelling it interrupted would make the model redo it.
		expect(result.isError).toBe(false);
		expect(resultText(result)).toBe("wrote the file");
		expect(isStepInterruptedToolResult(result)).toBe(false);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "steer"]);
	});

	it("still labels a tool that failed after the interrupt", async () => {
		const started = deferred();
		const release = deferred();
		const failing: AgentTool = {
			name: "failing",
			label: "failing",
			description: "fails after the interrupt",
			parameters: Type.Object({}),
			execute: async () => {
				started.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "exit 130" }], details: {}, isError: true };
			},
		};
		const { streamFn } = scriptedStream([respond(toolUse(call("f1", "failing"))), respond(text("ok"))]);
		const agent = new Agent({ streamFn, initialState: { tools: [failing] } });

		const run = agent.prompt("start");
		await started.promise;
		agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		release.resolve();
		await run;

		const [result] = toolResults(agent.state.messages);
		expect(result.isError).toBe(true);
		expect(resultText(result)).toBe(`${STEP_INTERRUPTED_MESSAGE}\n\nexit 130`);
	});

	it("a cut-off stream whose steering was unqueued runs the queued follow-up in the same run", async () => {
		const streaming = deferred();
		const { streamFn, contexts } = scriptedStream([
			streamUntilAborted("half", () => streaming.resolve()),
			respond(text("follow-up answered")),
		]);
		const agent = new Agent({ streamFn });
		const events = record(agent);

		const run = agent.prompt("start");
		await streaming.promise;
		agent.followUp({ role: "user", content: "later", timestamp: Date.now() });
		agent.steer({ role: "user", content: "now", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		// The user unqueues the steer before the loop polls.
		agent.clearSteeringQueue();
		await run;

		expect(contexts).toHaveLength(2);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "later"]);
		const assistants = agent.state.messages.filter((m): m is AssistantMessage => m.role === "assistant");
		expect(assistants.map((m) => m.errorMessage)).toEqual([STEP_INTERRUPTED_MESSAGE, undefined]);
		expect(agent.hasQueuedMessages()).toBe(false);
		expect(count(events, "agent_end")).toBe(1);
		expect(agent.state.errorMessage).toBeUndefined();
	});

	it("a cut-off stream whose steering was unqueued ends the run when nothing is queued", async () => {
		const streaming = deferred();
		const { streamFn, contexts } = scriptedStream([streamUntilAborted("half", () => streaming.resolve())]);
		const agent = new Agent({ streamFn });
		const events = record(agent);

		const run = agent.prompt("start");
		await streaming.promise;
		agent.steer({ role: "user", content: "now", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		agent.clearSteeringQueue();
		await run;

		expect(contexts).toHaveLength(1);
		expect(isStepInterrupt(agent.state.messages.at(-1) as AssistantMessage)).toBe(true);
		expect(count(events, "agent_end")).toBe(1);
		expect(agent.interruptStep()).toBe(false);
	});

	it("an interrupted tool batch whose steering was unqueued goes on with the tool results", async () => {
		const log: string[] = [];
		const long = blockingTool("long", log);
		const { streamFn, contexts } = scriptedStream([
			respond(toolUse(call("c1", "long"))),
			respond(text("answered the results")),
			respond(text("follow-up answered")),
		]);
		const agent = new Agent({ streamFn, initialState: { tools: [long.tool] } });
		const events = record(agent);

		const run = agent.prompt("start");
		await long.started;
		agent.followUp({ role: "user", content: "later", timestamp: Date.now() });
		agent.steer({ role: "user", content: "now", timestamp: Date.now() });
		expect(agent.interruptStep()).toBe(true);
		agent.clearSteeringQueue();
		await run;

		expect(contexts).toHaveLength(3);
		expect(userTexts(contexts[1].messages)).toEqual(["start"]);
		assertNoOrphanToolCalls(contexts[1]);
		expect(userTexts(contexts[2].messages)).toEqual(["start", "later"]);
		expect(count(events, "agent_end")).toBe(1);
	});

	it.each(["parallel", "sequential"] as const)(
		"%s: keeps the new-context and compaction requests of calls that completed before the interrupt",
		async (toolExecution) => {
			const log: string[] = [];
			const long = blockingTool("long", log);
			const fresh: AgentTool = {
				...quickTool("fresh", log),
				execute: async () => ({
					content: [{ type: "text", text: "new context requested" }],
					details: {},
					newContext: { handoff: "carry on" },
				}),
			};
			const checkpoint: AgentTool = {
				...quickTool("checkpoint", log),
				execute: async () => ({
					content: [{ type: "text", text: "checkpoint requested" }],
					details: {},
					compaction: { notes: "notes", mode: "summarize" },
				}),
			};
			const { streamFn, contexts } = scriptedStream([
				respond(toolUse(call("n1", "fresh"), call("k1", "checkpoint"), call("l1", "long"))),
				respond(text("ok")),
			]);
			const agent = new Agent({ streamFn, toolExecution, initialState: { tools: [fresh, checkpoint, long.tool] } });
			const turns: Array<{ newContext: unknown; compaction: unknown }> = [];
			agent.prepareNextTurnWithContext = (turn) => {
				turns.push({ newContext: turn.newContext, compaction: turn.compaction });
				return undefined;
			};

			const run = agent.prompt("start");
			await long.started;
			agent.steer({ role: "user", content: "steer", timestamp: Date.now() });
			expect(agent.interruptStep()).toBe(true);
			await run;

			const results = toolResults(agent.state.messages);
			expect(results.map((r) => r.isError)).toEqual([false, false, true]);
			expect(turns[0]).toEqual({
				newContext: { handoff: "carry on" },
				compaction: { notes: "notes", mode: "summarize" },
			});
			expect(userTexts(contexts[1].messages)).toEqual(["start", "steer"]);
		},
	);

	it("a run abort still drops the batch's requests", async () => {
		const log: string[] = [];
		const long = blockingTool("long", log);
		const fresh: AgentTool = {
			...quickTool("fresh", log),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {}, newContext: {} }),
		};
		const { streamFn } = scriptedStream([respond(toolUse(call("n1", "fresh"), call("l1", "long")))]);
		const agent = new Agent({ streamFn, initialState: { tools: [fresh, long.tool] } });
		const finished: Array<unknown> = [];
		agent.finishTurn = (turn) => {
			finished.push(turn.newContext);
			return undefined;
		};

		const run = agent.prompt("start");
		await long.started;
		agent.abort();
		await run;

		expect(finished).toEqual([undefined]);
	});

	it("a provider error the interrupt landed on keeps its error path; the next run delivers the steering", async () => {
		const { streamFn, contexts } = scriptedStream([respondError("overloaded_error"), respond(text("retried"))]);
		const agent = new Agent({ streamFn, steeringMode: "one-at-a-time" });
		const events = record(agent);
		const accepted: boolean[] = [];
		agent.subscribe((event) => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "error"
			) {
				// Send now lands while the error is being recorded (persisted, rendered).
				agent.steer({ role: "user", content: "one", timestamp: Date.now() });
				agent.steer({ role: "user", content: "two", timestamp: Date.now() });
				accepted.push(agent.interruptStep());
			}
		});

		await agent.prompt("start");

		expect(accepted).toEqual([true]);
		// The run ended on the error, so the host can retry or fall back.
		expect(contexts).toHaveLength(1);
		const failed = agent.state.messages.at(-1) as AssistantMessage;
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toBe("overloaded_error");
		expect(agent.state.errorMessage).toBe("overloaded_error");
		expect(count(events, "agent_end")).toBe(1);
		expect(agent.hasQueuedSteeringMessages()).toBe(true);

		// The host retries: the failed reply is dropped and the run continues. The interrupt is still
		// pending, so the retry carries every queued steer, even in one-at-a-time mode.
		agent.state.messages = agent.state.messages.slice(0, -1);
		await agent.continue();

		expect(contexts).toHaveLength(2);
		expect(userTexts(contexts[1].messages)).toEqual(["start", "one", "two"]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("an interrupt carried over a provider error is dropped by abort() or clearing the steering queue", async () => {
		const { streamFn, contexts } = scriptedStream([
			respondError("overloaded_error"),
			respond(text("retried")),
			respond(text("third")),
		]);
		const agent = new Agent({ streamFn, steeringMode: "one-at-a-time" });
		agent.subscribe((event) => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "error"
			) {
				agent.steer({ role: "user", content: "one", timestamp: Date.now() });
				agent.steer({ role: "user", content: "two", timestamp: Date.now() });
				agent.interruptStep();
			}
		});

		await agent.prompt("start");
		agent.abort();
		agent.state.messages = agent.state.messages.slice(0, -1);
		await agent.continue();

		// One-at-a-time again: only the first steer went in at the start, the second at the next poll.
		expect(userTexts(contexts[1].messages)).toEqual(["start", "one"]);
		expect(userTexts(contexts[2].messages)).toEqual(["start", "one", "two"]);
	});
});
