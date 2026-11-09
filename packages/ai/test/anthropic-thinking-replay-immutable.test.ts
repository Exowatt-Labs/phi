import type { MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { type AnthropicOptions, stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import type { AssistantMessage, Message, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// The shape that wedged a long-running P3 thread on exowatt/opus (gateway -> Bedrock Opus):
// a reply that ended its turn, then a reply to a turn woken by an ephemeral note that
// history no longer replays. The two replies reach the API back to back, Bedrock joins them
// into one "latest assistant message", and every later request 400s with
// `messages.N.content.10: thinking ... blocks in the latest assistant message cannot be modified`.
const modifiedThinkingError =
	'litellm.BadRequestError: BedrockException - {"message":"The model returned the following errors: messages.69.content.10: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified. These blocks must remain as they were in the original response."}';

const model: Model<"anthropic-messages"> = {
	id: "opus",
	name: "Claude Opus (gateway)",
	api: "anthropic-messages",
	provider: "exowatt",
	baseUrl: "https://gateway.example",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000000,
	maxTokens: 1000,
	compat: { forceAdaptiveThinking: true },
};

const bash: Tool = { name: "bash", description: "Run a command", parameters: Type.Object({ command: Type.String() }) };

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "exowatt",
		model: "opus",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 2,
	};
}

/** The tail of the poisoned session, as it reached the provider. */
function poisonedTranscript(): Message[] {
	return [
		{ role: "user", content: "[Timed check-in] Run one bounded watch pulse", timestamp: 1 },
		assistant(
			[
				{ type: "text", text: "" },
				{ type: "thinking", thinking: "Since I need to give a progress report", thinkingSignature: "sig-a" },
				{ type: "toolCall", id: "tool_a", name: "bash", arguments: { command: "gh pr list" } },
			],
			"toolUse",
		),
		{
			role: "toolResult",
			toolCallId: "tool_a",
			toolName: "bash",
			content: [{ type: "text", text: "1 OPEN" }],
			isError: false,
			timestamp: 3,
		},
		assistant(
			[
				{ type: "text", text: "" },
				{ type: "thinking", thinking: "The follow-up PR hasn't opened yet", thinkingSignature: "sig-b" },
				{ type: "text", text: "Check-in with the progress report you asked for." },
			],
			"stop",
		),
		// The ephemeral watchdog note that woke the next turn was here.
		assistant(
			[
				{ type: "text", text: "" },
				{ type: "thinking", thinking: "Let me quickly check the deploy status", thinkingSignature: "sig-c" },
				{ type: "toolCall", id: "tool_c", name: "bash", arguments: { command: "gh run list" } },
			],
			"toolUse",
		),
		{
			role: "toolResult",
			toolCallId: "tool_c",
			toolName: "bash",
			content: [{ type: "text", text: "Deploy success" }],
			isError: false,
			timestamp: 4,
		},
		// Errored retries are skipped on replay; only user messages accumulate after them.
		assistant([], "error"),
		{ role: "user", content: "[message from agent] Wave B finished", timestamp: 5 },
	];
}

function errorResponse(message: string, status = 400): Response {
	// The gateway reports `type: null`, not `invalid_request_error`.
	return Response.json({ error: { message, type: null, param: null, code: String(status) } }, { status });
}

function successResponse(): Response {
	const events = [
		{ type: "message_start", message: { id: "msg_ok", model: "opus", usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function harness(respond: (payload: MessageCreateParamsStreaming, attempt: number) => Response) {
	const payloads: MessageCreateParamsStreaming[] = [];
	const fetch: NonNullable<AnthropicOptions["fetch"]> = async (_input, init) => {
		const payload = JSON.parse(init?.body as string) as MessageCreateParamsStreaming;
		payloads.push(payload);
		return respond(payload, payloads.length);
	};
	return {
		payloads,
		options: { apiKey: "test-key", fetch, maxRetries: 0, thinkingEnabled: true } satisfies AnthropicOptions,
	};
}

type WireBlock = { type: string; thinking?: string; signature?: string; text?: string };
const blocks = (payload: MessageCreateParamsStreaming, index: number) =>
	payload.messages[index].content as unknown as WireBlock[];

describe("Anthropic replay never sends a joined, altered latest assistant message", () => {
	it("drops only the earlier reply's thinking when two replies are back to back", async () => {
		const { payloads, options } = harness(() => successResponse());
		const result = await streamAnthropic(
			model,
			normalizeContext({ tools: [bash], messages: poisonedTranscript() }),
			options,
		).result();

		expect(result.stopReason).toBe("stop");
		expect(payloads).toHaveLength(1);
		const roles = payloads[0].messages.map((message) => message.role);
		expect(roles).toEqual(["user", "assistant", "user", "assistant", "assistant", "user", "user"]);
		// Earlier reply of the pair: text kept, thinking gone.
		expect(blocks(payloads[0], 3)).toEqual([
			{ type: "text", text: "Check-in with the progress report you asked for." },
		]);
		// The latest reply and the earlier turn keep their thinking byte for byte.
		expect(blocks(payloads[0], 4)[0]).toEqual({
			type: "thinking",
			thinking: "Let me quickly check the deploy status",
			signature: "sig-c",
		});
		expect(blocks(payloads[0], 1)[0]).toEqual({
			type: "thinking",
			thinking: "Since I need to give a progress report",
			signature: "sig-a",
		});
	});

	it("removes a thinking-only reply that would otherwise be joined to the next one", async () => {
		const messages = poisonedTranscript();
		messages[3] = assistant([{ type: "thinking", thinking: "only thinking", thinkingSignature: "sig-b" }], "stop");
		const { payloads, options } = harness(() => successResponse());
		await streamAnthropic(model, normalizeContext({ tools: [bash], messages }), options).result();
		const roles = payloads[0].messages.map((message) => message.role);
		expect(roles).toEqual(["user", "assistant", "user", "assistant", "user", "user"]);
		expect(blocks(payloads[0], 3)[0]).toMatchObject({ type: "thinking", signature: "sig-c" });
	});

	it("leaves an ordinary alternating transcript untouched", async () => {
		const messages = poisonedTranscript();
		messages.splice(4, 0, { role: "user", content: "[watchdog] note", timestamp: 3 });
		const { payloads, options } = harness(() => successResponse());
		await streamAnthropic(model, normalizeContext({ tools: [bash], messages }), options).result();
		expect(blocks(payloads[0], 3)[0]).toEqual({
			type: "thinking",
			thinking: "The follow-up PR hasn't opened yet",
			signature: "sig-b",
		});
	});

	it("recovers from the modified-thinking 400 once, resending the latest turn without thinking", async () => {
		const { payloads, options } = harness((_payload, attempt) =>
			attempt === 1 ? errorResponse(modifiedThinkingError) : successResponse(),
		);
		const result = await streamAnthropic(
			model,
			normalizeContext({ tools: [bash], messages: poisonedTranscript() }),
			options,
		).result();

		expect(result.stopReason).toBe("stop");
		expect(payloads).toHaveLength(2);
		const thinkingIn = (payload: MessageCreateParamsStreaming, index: number) =>
			blocks(payload, index).filter((block) => block.type === "thinking").length;
		// First attempt is the normal replay; the retry strips the latest turn's thinking
		// (every reply since the last real user message), not earlier turns'.
		expect(thinkingIn(payloads[0], 4)).toBe(1);
		expect(thinkingIn(payloads[1], 1)).toBe(0);
		expect(thinkingIn(payloads[1], 4)).toBe(0);
		expect(blocks(payloads[1], 4).map((block) => block.type)).toEqual(["tool_use"]);
		expect(result.diagnostics?.map((diagnostic) => diagnostic.type)).toEqual([
			"anthropic_modified_thinking_fallback",
		]);
	});

	it("retries at most once and leaves other 400s alone", async () => {
		const repeated = harness(() => errorResponse(modifiedThinkingError));
		const failed = await streamAnthropic(
			model,
			normalizeContext({ tools: [bash], messages: poisonedTranscript() }),
			repeated.options,
		).result();
		expect(failed.stopReason).toBe("error");
		expect(repeated.payloads).toHaveLength(2);

		const other = harness(() => errorResponse("messages.3: something else is wrong"));
		const otherResult = await streamAnthropic(
			model,
			normalizeContext({ tools: [bash], messages: poisonedTranscript() }),
			other.options,
		).result();
		expect(otherResult.stopReason).toBe("error");
		expect(other.payloads).toHaveLength(1);

		const notBadRequest = harness(() => errorResponse(modifiedThinkingError, 422));
		await streamAnthropic(
			model,
			normalizeContext({ tools: [bash], messages: poisonedTranscript() }),
			notBadRequest.options,
		).result();
		expect(notBadRequest.payloads).toHaveLength(1);
	});
});
