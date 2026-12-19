import {
	type AgentTool,
	isStepInterrupt,
	STEP_INTERRUPTED_MESSAGE,
	type StreamFn,
} from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	type Model,
	STEP_INTERRUPTED_REPLAY_MARKER,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

/** A tool that runs until released or until its signal aborts, then fails with its partial output. */
function abortableWaitTool() {
	let markStarted = () => {};
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let release = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait until released",
		parameters: Type.Object({}),
		execute: async (_id, _params, signal) => {
			markStarted();
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => reject(new Error("partial output\n\nCommand aborted"));
				if (signal?.aborted) onAbort();
				signal?.addEventListener("abort", onAbort, { once: true });
				void released.then(resolve);
			});
			return { content: [{ type: "text", text: "released" }], details: {} };
		},
	};
	return { tool, started, release };
}

function userTexts(context: Context): string[] {
	return context.messages.filter((m) => m.role === "user").map((m) => getMessageText(m));
}

/**
 * Make the session's first request stream `text` and then hang until its signal aborts (the faux
 * provider streams a whole reply before the loop can react). Later requests go to the faux provider.
 */
function streamPartialFirst(harness: Harness, text: string): Promise<void> {
	let markStreaming = () => {};
	const streaming = new Promise<void>((resolve) => {
		markStreaming = resolve;
	});
	const faux = harness.session.agent.streamFunction;
	let calls = 0;
	const streamFn: StreamFn = (model, context, options) => {
		if (calls++ > 0) return faux(model, context, options);
		const stream = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			...fauxAssistantMessage(""),
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		queueMicrotask(() => {
			stream.push({ type: "start", partial: message });
			message.content = [{ type: "text", text }];
			stream.push({ type: "text_start", contentIndex: 0, partial: message });
			stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
			markStreaming();
			const abort = () =>
				stream.push({
					type: "error",
					reason: "aborted",
					error: { ...message, stopReason: "aborted", errorMessage: "Request was aborted" },
				});
			if (options?.signal?.aborted) abort();
			else options?.signal?.addEventListener("abort", abort, { once: true });
		});
		return stream;
	};
	harness.session.agent.streamFunction = streamFn;
	return streaming;
}

const anthropic: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Claude Test",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "http://127.0.0.1:9",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 1024,
};

/** The Anthropic request payload a context renders to (captured, never sent). */
async function anthropicMessages(context: Context): Promise<Array<{ role: string; content: unknown }>> {
	let payload: { messages: Array<{ role: string; content: unknown }> } | undefined;
	await streamSimple(anthropic, context, {
		apiKey: "fake-key",
		cacheRetention: "none",
		onPayload: (request) => {
			payload = request as typeof payload;
			throw new Error("payload captured");
		},
	}).result();
	if (!payload) throw new Error("no payload captured");
	return payload.messages;
}

describe("AgentSession.interruptStep", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("delivers the queued steer now, within the same run, and is not a run abort", async () => {
		const wait = abortableWaitTool();
		const harness = await createHarness({ tools: [wait.tool] });
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }), { stopReason: "toolUse" }),
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("on it");
			},
			fauxAssistantMessage("follow-up answered"),
		]);
		const settled: boolean[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") settled.push(event.aborted);
		});

		expect(harness.session.interruptStep()).toBe(false);
		const run = harness.session.prompt("start");
		await wait.started;
		// Nothing steering-queued: a follow-up does not count.
		await harness.session.followUp("afterwards");
		expect(harness.session.interruptStep()).toBe(false);
		await harness.session.steer("change of plan");
		expect(harness.session.interruptStep()).toBe(true);
		await run;

		const result = getToolResult(harness, "wait");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toBe(`${STEP_INTERRUPTED_MESSAGE}\n\npartial output\n\nCommand aborted`);
		expect(requests).toHaveLength(1);
		expect(userTexts(requests[0])).toEqual(["start", "change of plan"]);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.events.filter((e) => e.type === "agent_end")).toHaveLength(1);
		expect(settled).toEqual([false]);
		// The follow-up was delivered after the steered reply, in the same session.
		expect(harness.session.getFollowUpMessages()).toEqual([]);
		expect(harness.session.interruptStep()).toBe(false);
	});

	it("cuts off a streaming reply and continues the run with the steer", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let markStreaming = () => {};
		const streaming = new Promise<void>((resolve) => {
			markStreaming = resolve;
		});
		const requests: Context[] = [];
		harness.setResponses([
			async (_context, options) => {
				markStreaming();
				await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
				return fauxAssistantMessage("never finished");
			},
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("after the steer");
			},
		]);
		const settled: boolean[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") settled.push(event.aborted);
		});

		const run = harness.session.prompt("start");
		await streaming;
		await harness.session.steer("wait, do this instead");
		expect(harness.session.interruptStep()).toBe(true);
		await run;

		const assistants = harness.session.messages.filter((m) => m.role === "assistant");
		expect(assistants.map((m) => m.stopReason)).toEqual(["aborted", "stop"]);
		expect(assistants[0].errorMessage).toBe(STEP_INTERRUPTED_MESSAGE);
		expect(getMessageText(assistants[1])).toBe("after the steer");
		expect(userTexts(requests[0])).toEqual(["start", "wait, do this instead"]);
		expect(harness.events.filter((e) => e.type === "agent_end")).toHaveLength(1);
		expect(settled).toEqual([false]);
		expect(harness.session.agent.state.errorMessage).toBeUndefined();
	});

	it("is exposed to extensions as ctx.interruptStep()", async () => {
		const wait = abortableWaitTool();
		const holder: { ctx?: ExtensionContext } = {};
		const harness = await createHarness({
			tools: [wait.tool],
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", (_event, ctx) => {
						holder.ctx = ctx;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("steered"),
		]);

		const run = harness.session.prompt("start");
		await wait.started;
		expect(holder.ctx?.interruptStep?.()).toBe(false);
		await harness.session.steer("now");
		expect(holder.ctx?.interruptStep?.()).toBe(true);
		await run;

		expect(getToolResult(harness, "wait").isError).toBe(true);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.events.filter((e) => e.type === "agent_end")).toHaveLength(1);
	});

	it("reports a steer the loop already took as sent, so Send now neither aborts nor resends it", async () => {
		// The loop drains the agent queue at its poll after turn_end; the session's list drops the text
		// at its user message_start. A turn_start handler runs in between.
		let releaseTool = () => {};
		const toolGate = new Promise<void>((resolve) => {
			releaseTool = resolve;
		});
		let markToolStarted = () => {};
		const toolStarted = new Promise<void>((resolve) => {
			markToolStarted = resolve;
		});
		const tool: AgentTool = {
			name: "work",
			label: "Work",
			description: "Work until released",
			parameters: Type.Object({}),
			execute: async () => {
				markToolStarted();
				await toolGate;
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		let releaseTurnStart = () => {};
		const turnStartGate = new Promise<void>((resolve) => {
			releaseTurnStart = resolve;
		});
		let markInTurnStart = () => {};
		const inTurnStart = new Promise<void>((resolve) => {
			markInTurnStart = resolve;
		});
		let turnStarts = 0;
		const harness = await createHarness({
			tools: [tool],
			extensionFactories: [
				(pi) => {
					pi.on("turn_start", async () => {
						if (++turnStarts === 2) {
							markInTurnStart();
							await turnStartGate;
						}
					});
				},
			],
		});
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("work", {}, { id: "w1" }), { stopReason: "toolUse" }),
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("answer");
			},
		]);
		const settled: boolean[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") settled.push(event.aborted);
		});

		const run = harness.session.prompt("start");
		await toolStarted;
		await harness.session.steer("foo");
		releaseTool();
		await inTurnStart;
		// Still listed, already taken by the loop.
		expect(harness.session.getSteeringMessages()).toEqual(["foo"]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		expect(harness.session.interruptStep()).toBe(true);
		releaseTurnStart();
		await run;

		const users = harness.session.messages.filter((m) => m.role === "user").map((m) => getMessageText(m));
		expect(users).toEqual(["start", "foo"]);
		expect(requests).toHaveLength(1);
		expect(userTexts(requests[0])).toEqual(["start", "foo"]);
		const assistants = harness.session.messages.filter((m) => m.role === "assistant");
		expect(assistants.map((m) => m.stopReason)).toEqual(["toolUse", "stop"]);
		expect(harness.events.filter((e) => e.type === "agent_end")).toHaveLength(1);
		expect(settled).toEqual([false]);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.session.interruptStep()).toBe(false);
	});

	it("lets the model see the text of a cut-off reply, also after a resume", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("ok, a hand-written parser then");
			},
		]);
		const streaming = streamPartialFirst(harness, "I will rewrite the parser with regexes");

		const run = harness.session.prompt("refactor the parser");
		await streaming;
		await harness.session.steer("not that approach");
		expect(harness.session.interruptStep()).toBe(true);
		await run;

		// The request after the interrupt, as the provider receives it.
		expect(requests).toHaveLength(1);
		const messages = await anthropicMessages(requests[0]);
		const assistantTurns = messages.filter((m) => m.role === "assistant");
		expect(assistantTurns).toHaveLength(1);
		expect(assistantTurns[0].content).toEqual([
			{ type: "text", text: `I will rewrite the parser with regexes\n\n${STEP_INTERRUPTED_REPLAY_MARKER}` },
		]);
		expect(messages.at(-1)?.role).toBe("user");
		expect(JSON.stringify(messages.at(-1)?.content)).toContain("not that approach");

		// Resume: the persisted session projects the cut-off reply as its text.
		const resumed = harness.sessionManager.buildSessionContext().messages;
		const cutOff = resumed.filter((m): m is AssistantMessage => m.role === "assistant" && isStepInterrupt(m));
		expect(cutOff).toHaveLength(1);
		expect(cutOff[0].content).toEqual([{ type: "text", text: "I will rewrite the parser with regexes" }]);
		const resumedMessages = await anthropicMessages({
			messages: resumed.filter((m) => m.role !== "custom") as Context["messages"],
		});
		expect(resumedMessages.filter((m) => m.role === "assistant").map((m) => m.content)).toEqual([
			[{ type: "text", text: `I will rewrite the parser with regexes\n\n${STEP_INTERRUPTED_REPLAY_MARKER}` }],
			[{ type: "text", text: "ok, a hand-written parser then" }],
		]);
	});

	it("ends a cut-off reply whose steer was unqueued like a stop: a requested new context still applies", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const streaming = streamPartialFirst(harness, "half a reply");
		const settled: boolean[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") settled.push(event.aborted);
		});

		const run = harness.session.prompt("start");
		await streaming;
		harness.session.newContext({ handoff: "fresh window" });
		await harness.session.steer("now");
		expect(harness.session.interruptStep()).toBe(true);
		// The user takes the steer back before the loop delivers it.
		expect(harness.session.clearQueue().steering).toEqual(["now"]);
		await run;

		const windows = harness.sessionManager.getBranch().filter((entry) => entry.type === "context_window");
		expect(windows.map((entry) => entry.handoff)).toEqual(["fresh window"]);
		expect(harness.events.filter((e) => e.type === "agent_end")).toHaveLength(1);
		expect(settled).toEqual([false]);
		expect(harness.session.isStreaming).toBe(false);
	});

	it("keeps the retry path for a provider error the interrupt landed on, and the retry carries the steers", async () => {
		const holder: { harness?: Harness } = {};
		const accepted: Array<boolean | undefined> = [];
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 }, steeringMode: "one-at-a-time" },
			extensionFactories: [
				(pi) => {
					pi.on("message_end", async (event, ctx) => {
						const message = event.message;
						if (message.role !== "assistant" || message.stopReason !== "error" || accepted.length > 0) return;
						// Send now lands while the error is being recorded.
						await holder.harness?.session.steer("one");
						await holder.harness?.session.steer("two");
						accepted.push(ctx.interruptStep?.());
					});
				},
			],
		});
		holder.harness = harness;
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("recovered");
			},
		]);
		const retryEvents: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryEvents.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});

		await harness.session.prompt("start");

		expect(accepted).toEqual([true]);
		expect(retryEvents).toEqual(["start:1", "end:true"]);
		expect(requests).toHaveLength(1);
		expect(userTexts(requests[0])).toEqual(["start", "one", "two"]);
		const assistants = harness.session.agent.state.messages.filter((m) => m.role === "assistant");
		expect(assistants.map((m) => m.stopReason)).toEqual(["stop"]);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
	});
});
