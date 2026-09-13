import type { AssistantMessage, StopReason } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { prepareBranchEntries } from "../src/core/compaction/branch-summarization.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";

function assistantEntry(id: string, stopReason: StopReason, text: string): SessionEntry {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test-provider",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	};
	return { type: "message", id, parentId: null, timestamp: "2026-09-13T00:00:00Z", message };
}

describe("prepareBranchEntries", () => {
	it("excludes errored and aborted partial assistants from branch-summary context", () => {
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "user",
				parentId: null,
				timestamp: "2026-09-13T00:00:00Z",
				message: { role: "user", content: "question", timestamp: 1 },
			},
			assistantEntry("error", "error", "errored partial must not be summarized"),
			assistantEntry("aborted", "aborted", "aborted partial must not be summarized"),
			assistantEntry("complete", "stop", "completed answer"),
		];

		const { messages } = prepareBranchEntries(entries);

		expect(messages).toHaveLength(2);
		expect(messages[0]).toMatchObject({ role: "user", content: "question" });
		expect(messages[1]).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(JSON.stringify(messages)).not.toContain("partial must not be summarized");
	});
});
