import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { detectStall } from "../src/extensions/stall-guard/index.ts";
import corpus from "./fixtures/stall-guard-corpus.json" with { type: "json" };

interface CorpusToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

interface CorpusEntry {
	id: string;
	label: "stall" | "not-stall";
	source: string;
	model: string;
	reasoning: number | null;
	text: string;
	toolCalls?: CorpusToolCall[];
	note: string;
}

const entries = corpus as CorpusEntry[];

function messageFor(entry: CorpusEntry): AssistantMessage {
	const toolCallBlocks = (entry.toolCalls ?? []).map((toolCall, index) => ({
		type: "toolCall" as const,
		id: `tc-${index + 1}`,
		name: toolCall.name,
		arguments: toolCall.arguments,
	}));

	return {
		role: "assistant",
		content: [{ type: "text", text: entry.text }, ...toolCallBlocks],
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			...(entry.reasoning === null ? {} : { reasoning: entry.reasoning }),
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0,
			},
		},
		model: entry.model,
		provider: "test",
		api: "test",
		timestamp: Date.now(),
	};
}

const cases = entries.map((entry) => ({ id: entry.id, entry }));

describe("stall guard forensic regression corpus", () => {
	it.each(cases)("$id", ({ entry }) => {
		const verdict = detectStall(messageFor(entry));
		expect(verdict.stalled, `${entry.source}: ${entry.note}`).toBe(entry.label === "stall");
	});

	it("maintains at least 90% precision and recall across the corpus", () => {
		const verdicts = entries.map((entry) => ({
			actual: entry.label === "stall",
			predicted: detectStall(messageFor(entry)).stalled,
		}));
		const truePositives = verdicts.filter(({ actual, predicted }) => actual && predicted).length;
		const predictedStalls = verdicts.filter(({ predicted }) => predicted).length;
		const actualStalls = verdicts.filter(({ actual }) => actual).length;
		const precision = truePositives / predictedStalls;
		const recall = truePositives / actualStalls;

		expect(
			precision,
			`precision=${precision.toFixed(3)} (${truePositives}/${predictedStalls})`,
		).toBeGreaterThanOrEqual(0.9);
		expect(recall, `recall=${recall.toFixed(3)} (${truePositives}/${actualStalls})`).toBeGreaterThanOrEqual(0.9);
	});
});
