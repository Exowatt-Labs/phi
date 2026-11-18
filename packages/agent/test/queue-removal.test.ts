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
});
