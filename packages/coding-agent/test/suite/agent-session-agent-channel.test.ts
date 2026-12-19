import { type AgentTool, STEP_INTERRUPTED_MESSAGE } from "@earendil-works/pi-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_CHANNEL_MESSAGE_TYPE } from "../../src/core/agent-channel.ts";
import type { CustomMessage } from "../../src/core/messages.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

// phi agent channel (2026-12-19): agent-to-agent traffic is hidden, waits behind the user, and a user
// steer in a run that agent traffic started goes in at once.

/** A tool that runs until released or until its signal aborts. */
function waitTool(name = "wait") {
	let markStarted = () => {};
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let release = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tool: AgentTool = {
		name,
		label: name,
		description: "Wait until released",
		parameters: Type.Object({}),
		execute: async (_id, _params, signal) => {
			markStarted();
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => reject(new Error("partial output"));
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

/** User-role texts a request added after the previous recorded request. */
function newUserTexts(requests: Context[], index: number): string[] {
	const before = index === 0 ? 0 : userTexts(requests[index - 1]).length;
	return userTexts(requests[index]).slice(before);
}

function agentMessage(text: string, display = true) {
	return { customType: AGENT_CHANNEL_MESSAGE_TYPE, content: text, display, details: { from: "overseer" } };
}

function customStarts(harness: Harness): CustomMessage[] {
	return harness.events.flatMap((event) =>
		event.type === "message_start" && event.message.role === "custom" ? [event.message as CustomMessage] : [],
	);
}

function persistedCustom(harness: Harness): Array<{ customType: string; display: boolean }> {
	return harness.sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "custom_message" ? [{ customType: entry.customType, display: entry.display }] : [],
		);
}

function queuedTexts(harness: Harness): string[] {
	return harness.events.flatMap((event) =>
		event.type === "queue_update" ? [...event.steering, ...event.followUp] : [],
	);
}

describe("AgentSession agent channel", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("stores and emits agent-channel messages with display false on every delivery path", async () => {
		const wait = waitTool();
		const harness = await createHarness({ tools: [wait.tool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("idle trigger answered"),
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("steer answered"),
			fauxAssistantMessage("follow-up answered"),
		]);

		// Idle, no turn: appended.
		await harness.session.sendCustomMessage(agentMessage("idle append"));
		// Idle with a turn: starts a run.
		await harness.session.sendCustomMessage(agentMessage("idle trigger"), { triggerTurn: true });
		// Streaming: queued (steer, follow-up) and held until the turn ends (triggerTurn false).
		const run = harness.session.prompt("start");
		await wait.started;
		await harness.session.sendCustomMessage(agentMessage("queued steer"), { deliverAs: "steer", triggerTurn: true });
		await harness.session.sendCustomMessage(agentMessage("queued follow-up"), {
			deliverAs: "followUp",
			triggerTurn: true,
		});
		await harness.session.sendCustomMessage(agentMessage("held until turn end"), { triggerTurn: false });
		// A next-turn aside goes in with the next prompt.
		await harness.session.sendCustomMessage(
			{ customType: "agent_mail", content: "aside", display: true },
			{
				deliverAs: "nextTurn",
			},
		);
		// A non-agent custom type keeps its display flag.
		await harness.session.sendCustomMessage({ customType: "my-note", content: "shown", display: true });
		wait.release();
		await run;

		const starts = customStarts(harness);
		const byText = new Map(starts.map((message) => [getMessageText(message), message.display]));
		expect(byText.get("idle append")).toBe(false);
		expect(byText.get("idle trigger")).toBe(false);
		expect(byText.get("queued steer")).toBe(false);
		expect(byText.get("queued follow-up")).toBe(false);
		expect(byText.get("held until turn end")).toBe(false);
		expect(byText.get("shown")).toBe(true);
		const persisted = persistedCustom(harness);
		expect(persisted.filter((entry) => entry.customType === AGENT_CHANNEL_MESSAGE_TYPE)).toHaveLength(5);
		expect(
			persisted.filter((entry) => entry.customType === AGENT_CHANNEL_MESSAGE_TYPE).every((e) => !e.display),
		).toBe(true);
		expect(persisted.find((entry) => entry.customType === "my-note")?.display).toBe(true);
		// The aside is pending for the next prompt; it is not shown either once it goes out.
		harness.appendResponses([fauxAssistantMessage("next")]);
		await harness.session.prompt("next prompt");
		const aside = customStarts(harness).find((message) => getMessageText(message) === "aside");
		expect(aside?.display).toBe(false);
		// Agent messages never enter the user's queue lists.
		expect(queuedTexts(harness).some((text) => text.includes("queued") || text.includes("held"))).toBe(false);
	});

	it("delivers a user steer queued after agent messages first, and Send now ignores agent messages alone", async () => {
		const wait = waitTool();
		const harness = await createHarness({ tools: [wait.tool], settings: { steeringMode: "one-at-a-time" } });
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }), { stopReason: "toolUse" }),
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("for the user");
			},
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("for the agents");
			},
		]);

		const run = harness.session.prompt("start");
		await wait.started;
		await harness.session.sendCustomMessage(agentMessage("agent 1"), { deliverAs: "steer", triggerTurn: true });
		await harness.session.sendCustomMessage(agentMessage("agent 2"), { deliverAs: "steer", triggerTurn: true });
		// Only agent messages queued: Send now does nothing.
		expect(harness.session.interruptStep()).toBe(false);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.session.pendingMessageCount).toBe(0);
		await harness.session.steer("user steer");
		expect(harness.session.getSteeringMessages()).toEqual(["user steer"]);
		wait.release();
		await run;

		expect(getToolResult(harness, "wait").isError).toBe(false);
		expect(requests).toHaveLength(2);
		expect(newUserTexts(requests, 0).slice(-1)).toEqual(["user steer"]);
		expect(newUserTexts(requests, 1)).toEqual(["agent 1", "agent 2"]);
		expect(queuedTexts(harness).some((text) => text.startsWith("agent"))).toBe(false);
	});

	it("Send now with a user steer and queued agent messages interrupts and delivers the user's first", async () => {
		const wait = waitTool();
		const harness = await createHarness({ tools: [wait.tool] });
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }), { stopReason: "toolUse" }),
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("ok");
			},
		]);

		const run = harness.session.prompt("start");
		await wait.started;
		await harness.session.sendCustomMessage(agentMessage("agent 1"), { deliverAs: "steer", triggerTurn: true });
		await harness.session.steer("user steer");
		expect(harness.session.interruptStep()).toBe(true);
		await run;

		expect(getMessageText(getToolResult(harness, "wait")).startsWith(STEP_INTERRUPTED_MESSAGE)).toBe(true);
		expect(newUserTexts(requests, 0).slice(-2)).toEqual(["user steer", "agent 1"]);
	});

	it("a user steer in a run agent traffic started interrupts the current step at once", async () => {
		const first = waitTool("first");
		const second = waitTool("second");
		const harness = await createHarness({ tools: [first.tool, second.tool] });
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("first", {}, { id: "f1" }), { stopReason: "toolUse" }),
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage(fauxToolCall("second", {}, { id: "s1" }), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("done");
			},
		]);

		const run = harness.session.sendCustomMessage(agentMessage("thread t1 is idle"), { triggerTurn: true });
		await first.started;
		await harness.session.steer("user: stop and look at this");
		await second.started;
		// The user's message is in: later steers wait for the step boundary as usual.
		await harness.session.steer("user: and this");
		await harness.session.followUp("user: later");
		second.release();
		harness.appendResponses([fauxAssistantMessage("later answered")]);
		await run;

		expect(getMessageText(getToolResult(harness, "first")).startsWith(STEP_INTERRUPTED_MESSAGE)).toBe(true);
		expect(getToolResult(harness, "second").isError).toBe(false);
		expect(newUserTexts(requests, 0)).toEqual(["thread t1 is idle", "user: stop and look at this"]);
		expect(newUserTexts(requests, 1)).toEqual(["user: and this"]);
		expect(harness.events.filter((e) => e.type === "agent_end")).toHaveLength(1);
	});

	it("does not auto-interrupt for a follow-up, nor in a run the user started", async () => {
		const agentRunTool = waitTool("agentwork");
		const userRunTool = waitTool("userwork");
		const harness = await createHarness({ tools: [agentRunTool.tool, userRunTool.tool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("agentwork", {}, { id: "a1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("agent run done"),
			fauxAssistantMessage("follow-up answered"),
			fauxAssistantMessage(fauxToolCall("userwork", {}, { id: "u1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("steer answered"),
		]);

		const agentRun = harness.session.sendCustomMessage(agentMessage("wake up"), { triggerTurn: true });
		await agentRunTool.started;
		await harness.session.followUp("user follow-up");
		agentRunTool.release();
		await agentRun;
		expect(getToolResult(harness, "agentwork").isError).toBe(false);

		const userRun = harness.session.prompt("user task");
		await userRunTool.started;
		await harness.session.steer("user steer");
		userRunTool.release();
		await userRun;
		expect(getToolResult(harness, "userwork").isError).toBe(false);
	});

	it("queues legacy agent-text input behind the user's, and Send now ignores it alone", async () => {
		const wait = waitTool();
		const harness = await createHarness({ tools: [wait.tool], settings: { steeringMode: "one-at-a-time" } });
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }), { stopReason: "toolUse" }),
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("for the user");
			},
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("for the agents");
			},
		]);

		const run = harness.session.prompt("start");
		await wait.started;
		// An older sender's agent traffic, delivered as user steers.
		await harness.session.steer("[message from your parent agent] check the tests");
		await harness.session.steer("[remote-overseer] 2 remote thread updates");
		expect(harness.session.interruptStep()).toBe(false);
		await harness.session.steer("user steer");
		wait.release();
		await run;

		expect(getToolResult(harness, "wait").isError).toBe(false);
		expect(newUserTexts(requests, 0).slice(-1)).toEqual(["user steer"]);
		expect(newUserTexts(requests, 1)).toEqual([
			"[message from your parent agent] check the tests",
			"[remote-overseer] 2 remote thread updates",
		]);
		expect(harness.session.getSteeringMessages()).toEqual([]);
	});

	it("clearQueue hands back only the user's input and keeps agent traffic queued for the model", async () => {
		const wait = waitTool();
		const harness = await createHarness({ tools: [wait.tool] });
		harnesses.push(harness);
		const requests: Context[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }), { stopReason: "toolUse" }),
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("done");
			},
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("follow-up done");
			},
		]);

		const run = harness.session.prompt("start");
		await wait.started;
		await harness.session.sendCustomMessage(agentMessage("agent update"), { deliverAs: "steer", triggerTurn: true });
		await harness.session.followUp("[remote-overseer] 1 remote thread update");
		await harness.session.steer("user steer");
		await harness.session.followUp("user later");
		await harness.session.sendCustomMessage({ customType: "my-note", content: "extension note", display: true });

		expect(harness.session.clearQueue()).toEqual({ steering: ["user steer"], followUp: ["user later"] });
		// The legacy text stays listed (hosts hide it); nothing of the user's is left.
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(harness.session.getFollowUpMessages()).toEqual(["[remote-overseer] 1 remote thread update"]);
		wait.release();
		await run;

		expect(requests).toHaveLength(2);
		const delivered = userTexts(requests[1]);
		expect(delivered).toContain("agent update");
		expect(delivered).toContain("[remote-overseer] 1 remote thread update");
		expect(delivered).not.toContain("user steer");
		expect(delivered).not.toContain("user later");
		expect(delivered).not.toContain("extension note");
	});

	it("treats a run started by a legacy agent-text prompt as agent traffic", async () => {
		const wait = waitTool();
		const harness = await createHarness({ tools: [wait.tool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);

		const run = harness.session.prompt("[remote-overseer] 2 remote thread updates");
		await wait.started;
		await harness.session.steer("user steer");
		await run;

		expect(getMessageText(getToolResult(harness, "wait")).startsWith(STEP_INTERRUPTED_MESSAGE)).toBe(true);
	});

	it("leaves legacy agent-text prompts out of the /fork message list", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

		await harness.session.prompt("user question");
		await harness.session.prompt("[message from your parent agent] check the logs");

		expect(harness.session.getUserMessagesForForking().map((m) => m.text)).toEqual(["user question"]);
	});
});
