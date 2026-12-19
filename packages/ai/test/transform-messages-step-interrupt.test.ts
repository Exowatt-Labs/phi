import { describe, expect, it } from "vitest";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { transformMessages } from "../src/api/transform-messages.ts";
import { streamSimple } from "../src/compat.ts";
import type { Api, AssistantMessage, Context, Message, Model } from "../src/types.ts";
import {
	STEP_INTERRUPTED_MESSAGE,
	STEP_INTERRUPTED_REPLAY_MARKER,
	stepInterruptedReplayText,
} from "../src/utils/step-interrupt.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// A reply cut off by a step interrupt (phi Send now) is replayed as its text, marked as cut off, so the
// user's steer ("not that approach") has something to refer to. A run abort (Escape) still drops it.

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function model<TApi extends Api>(api: TApi, provider: string, id: string): Model<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "http://127.0.0.1:9",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 1024,
	};
}

/** A partial reply as the loop stores it after a step interrupt, written by `target` itself (same model). */
function cutOff(
	target: Model<Api>,
	content: AssistantMessage["content"],
	errorMessage = STEP_INTERRUPTED_MESSAGE,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: target.api,
		provider: target.provider,
		model: target.id,
		usage,
		stopReason: "aborted",
		errorMessage,
		timestamp: Date.now(),
	};
}

/** Signed thinking, signed text, an unfinished tool call and an empty text block. */
function partialContent(): AssistantMessage["content"] {
	return [
		{
			type: "thinking",
			thinking: "planning the refactor",
			thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc" }),
		},
		{ type: "thinking", thinking: "", thinkingSignature: "opaque", redacted: true },
		{
			type: "text",
			text: "I will rewrite the parser with regexes   ",
			textSignature: JSON.stringify({ v: 1, id: "msg_1" }),
		},
		{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "rm -rf src" } },
		{ type: "text", text: "  " },
	];
}

const replayedText = `I will rewrite the parser with regexes\n\n${STEP_INTERRUPTED_REPLAY_MARKER}`;

function conversation(assistant: AssistantMessage): Message[] {
	return [
		{ role: "user", content: "refactor the parser", timestamp: Date.now() },
		assistant,
		{ role: "user", content: "not that approach", timestamp: Date.now() },
	];
}

describe("transformMessages: replies cut off by a step interrupt", () => {
	const anthropic = model("anthropic-messages", "anthropic", "claude-test");

	it("keeps only the non-empty text, unsigned, with a cut-off marker", () => {
		const result = transformMessages(conversation(cutOff(anthropic, partialContent())), anthropic);

		expect(result.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect((result[1] as AssistantMessage).content).toEqual([{ type: "text", text: replayedText }]);
		// The dropped tool call gets no synthetic result.
		expect(result.some((message) => message.role === "toolResult")).toBe(false);
	});

	it("is idempotent", () => {
		const once = transformMessages(conversation(cutOff(anthropic, partialContent())), anthropic);
		const twice = transformMessages(once, anthropic);
		expect((twice[1] as AssistantMessage).content).toEqual([{ type: "text", text: replayedText }]);
	});

	it("skips a cut-off reply without text", () => {
		const content = partialContent().filter((block) => block.type !== "text");
		const result = transformMessages(conversation(cutOff(anthropic, content)), anthropic);
		expect(result.map((message) => message.role)).toEqual(["user", "user"]);
		expect(stepInterruptedReplayText(cutOff(anthropic, content))).toBeUndefined();
	});

	it("still skips run-abort partials and errors", () => {
		const aborted = transformMessages(
			conversation(cutOff(anthropic, partialContent(), "Request was aborted")),
			anthropic,
		);
		expect(aborted.map((message) => message.role)).toEqual(["user", "user"]);
		const failed = transformMessages(
			conversation({ ...cutOff(anthropic, partialContent()), stopReason: "error" }),
			anthropic,
		);
		expect(failed.map((message) => message.role)).toEqual(["user", "user"]);
	});
});

/** Capture a provider's request payload without sending it. */
async function capturePayload(target: Model<Api>, context: Context): Promise<Record<string, unknown>> {
	let payload: Record<string, unknown> | undefined;
	await streamSimple(target, context, {
		apiKey: "fake-key",
		cacheRetention: "none",
		onPayload: (request) => {
			payload = request as Record<string, unknown>;
			throw new Error("payload captured");
		},
	}).result();
	if (!payload) throw new Error(`no payload captured for ${target.api}`);
	return payload;
}

describe("provider payloads replay the cut-off text validly", () => {
	it("anthropic-messages: a text-only assistant turn between the two user turns", async () => {
		const target = model("anthropic-messages", "anthropic", "claude-test");
		const payload = await capturePayload(target, {
			messages: conversation(cutOff(target, partialContent())),
		});
		const messages = payload.messages as Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect(messages[1].content.map(({ type, text }) => ({ type, text }))).toEqual([
			{ type: "text", text: replayedText },
		]);
	});

	it("openai-responses: one output message, no reasoning item, no function call", async () => {
		const target = model("openai-responses", "openai", "gpt-test");
		const payload = await capturePayload(target, {
			messages: conversation(cutOff(target, partialContent())),
		});
		const input = payload.input as Array<Record<string, unknown>>;
		expect(input.some((item) => item.type === "reasoning" || item.type === "function_call")).toBe(false);
		const assistant = input.filter((item) => item.role === "assistant");
		expect(assistant).toHaveLength(1);
		expect(assistant[0]).toMatchObject({
			type: "message",
			status: "completed",
			content: [{ type: "output_text", text: replayedText }],
		});
		// Not the original item id: that one was paired with the dropped reasoning item.
		expect(assistant[0].id).not.toBe("msg_1");
		expect(input.filter((item) => item.role === "user")).toHaveLength(2);
	});

	it("openai-completions: plain assistant content without tool calls or reasoning", async () => {
		const target = model("openai-completions", "openai", "gpt-test");
		const payload = await capturePayload(target, {
			messages: conversation(cutOff(target, partialContent())),
		});
		const messages = (payload.messages as Array<Record<string, unknown>>).filter((m) => m.role !== "system");
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		const assistant = messages[1];
		expect(assistant.tool_calls).toBeUndefined();
		expect(assistant.reasoning_content ?? "").toBe("");
		const content = assistant.content;
		const text =
			typeof content === "string" ? content : (content as Array<{ text: string }>).map((p) => p.text).join("");
		expect(text).toBe(replayedText);
	});

	it("google-generative-ai: a model turn with only unsigned text", async () => {
		const target = model("google-generative-ai", "google", "gemini-test");
		const payload = await capturePayload(target, {
			messages: conversation(cutOff(target, partialContent())),
		});
		const contents = payload.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
		expect(contents[1].parts).toEqual([{ text: replayedText }]);
	});

	it("bedrock-converse-stream: a text-only assistant turn", async () => {
		const target = model("bedrock-converse-stream", "amazon-bedrock", "us.anthropic.claude-test-v1:0");
		let payload: { messages: Array<{ role: string; content: Array<Record<string, unknown>> }> } | undefined;
		const s = streamBedrock(target, normalizeContext({ messages: conversation(cutOff(target, partialContent())) }), {
			cacheRetention: "none",
			signal: AbortSignal.abort(),
			onPayload: (request) => {
				payload = request as typeof payload;
				return request;
			},
		});
		for await (const event of s) {
			if (event.type === "error" || event.type === "done") break;
		}
		if (!payload) throw new Error("no bedrock payload captured");
		expect(payload.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect(payload.messages[1].content).toEqual([{ text: replayedText }]);
	});
});
