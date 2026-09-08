import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	prepareCompaction,
} from "../src/harness/compaction/compaction.ts";
import { convertToLlm } from "../src/harness/messages.ts";
import { sessionEntryToContextMessages } from "../src/harness/session/session.ts";
import type { CustomMessageEntry, MessageEntry, SessionTreeEntry } from "../src/harness/types.ts";
import type { AgentMessage } from "../src/types.ts";

const usage: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function custom(ephemeral = false): AgentMessage {
	return {
		role: "custom",
		customType: "test",
		content: "ephemeral reminder",
		display: false,
		...(ephemeral ? { ephemeral: true } : {}),
		timestamp: Date.now(),
	};
}

function messageEntry(id: string, message: AgentMessage, parentId: string | null = null): MessageEntry {
	return { type: "message", id, parentId, timestamp: new Date().toISOString(), message };
}

function customEntry(id: string, ephemeral: boolean): CustomMessageEntry {
	return {
		type: "custom_message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		customType: "test",
		content: "ephemeral reminder",
		display: false,
		ephemeral,
	};
}

describe("ephemeral custom messages", () => {
	test("includes an ephemeral custom message until an assistant message follows it", () => {
		const result = convertToLlm([custom(true)]);

		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "ephemeral reminder" }] });
	});

	test("drops an ephemeral custom message after an assistant message", () => {
		const result = convertToLlm([custom(true), assistant("done")]);

		expect(result.map((message) => message.role)).toEqual(["assistant"]);
	});

	test("keeps non-ephemeral custom messages after an assistant message", () => {
		const result = convertToLlm([custom(), assistant("done")]);

		expect(result.map((message) => message.role)).toEqual(["user", "assistant"]);
	});

	test("preserves ephemeral state when loading a session entry", () => {
		const entry = customEntry("custom-1", true);
		const [message] = sessionEntryToContextMessages(entry, 0, [entry]);

		expect(message).toMatchObject({ role: "custom", ephemeral: true });
	});

	test("does not count ephemeral custom messages during compaction", () => {
		const entries: SessionTreeEntry[] = [
			messageEntry("user-1", { role: "user", content: "first", timestamp: Date.now() }),
			messageEntry("assistant-1", assistant("first response"), "user-1"),
			customEntry("custom-1", true),
			messageEntry("user-2", { role: "user", content: "second", timestamp: Date.now() }, "custom-1"),
			messageEntry("assistant-2", assistant("second response"), "user-2"),
		];
		const result = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
		const preparation = result.ok ? result.value : undefined;

		expect(estimateTokens(custom(true))).toBe(0);
		expect(preparation?.messagesToSummarize.some((message) => message.role === "custom")).toBe(false);
	});
});
