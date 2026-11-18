import { describe, expect, it } from "vitest";
import { Agent, type AgentMessage } from "../src/index.ts";

describe("queued message removal", () => {
	it("evaluates the predicate once per item and retains discard metadata", () => {
		const agent = new Agent({
			streamFn: () => {
				throw new Error("queue fixture must not call a provider");
			},
		});
		const removed: AgentMessage = { role: "user", content: "remove", timestamp: 0 };
		const marked: AgentMessage = { role: "user", content: "marked", timestamp: 0 };
		const preserved: AgentMessage = { role: "user", content: "preserve", timestamp: 0 };
		agent.steer(removed);
		agent.steer(marked, { discardOnHostAbort: true });
		agent.followUp(preserved);
		const calls = new Map<AgentMessage, number>();
		expect(
			agent.removeQueuedMessages((message) => {
				calls.set(message, (calls.get(message) ?? 0) + 1);
				return message === removed;
			}),
		).toEqual([removed]);
		expect([...calls.values()]).toEqual([1, 1, 1]);
		expect(agent.removeQueuedMessagesForHostAbort()).toEqual([marked]);
		expect(agent.hasQueuedMessages()).toBe(true);
	});

	it("does not drain queues eagerly in continue() from an assistant tail while delivery is suspended", async () => {
		const agent = new Agent({
			streamFn: () => {
				throw new Error("suspended queues must not reach a provider");
			},
		});
		agent.state.messages = [
			{ role: "user", content: "hi", timestamp: 0 },
			{
				role: "assistant",
				content: [{ type: "text", text: "hello" }],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 0,
			},
		] as AgentMessage[];
		const steering: AgentMessage = { role: "user", content: "steer", timestamp: 0 };
		const followUp: AgentMessage = { role: "user", content: "follow", timestamp: 0 };
		agent.steer(steering);
		agent.followUp(followUp);
		agent.setQueueDeliverySuspended(true);

		await expect(agent.continue()).rejects.toThrow("Cannot continue from message role: assistant");
		expect(agent.peekQueuedMessages()).toEqual([steering]);
		expect(agent.removeQueuedMessages(() => true)).toEqual([steering, followUp]);
	});
});
