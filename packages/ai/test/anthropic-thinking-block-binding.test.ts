import type { MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	type AnthropicOptions,
	resetAnthropicBlockBindingRejections,
	stream as streamAnthropic,
} from "../src/api/anthropic-messages.ts";
import type { AssistantMessage, Message, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// Fable 5.2 binds a thinking block's signature to the system prompt and tool list it was
// produced with. A P3 thread on exowatt/fable (gateway -> Bedrock) loaded MCP tools on
// demand, and the next request failed with this 400 on every retry.
const bindingError =
	'litellm.BadRequestError: BedrockException - {"message":"The model returned the following errors: messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to `drop_block`. That setting requires the `thinking-binding-controls-2026-08-01` value in the `anthropic-beta` header. The `tools` list differs from the one this block was created with."}';
const unsupportedError = "thinking.adaptive.block_binding: Extra inputs are not permitted";
const BETA = "thinking-binding-controls-2026-08-01";

function gatewayModel(overrides: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return {
		id: "fable",
		name: "Claude Fable 5.2",
		api: "anthropic-messages",
		provider: "exowatt",
		baseUrl: "https://gateway.example",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 1000,
		compat: { forceAdaptiveThinking: true },
		...overrides,
	};
}

const bash: Tool = { name: "bash", description: "Run a command", parameters: Type.Object({ command: Type.String() }) };
const feads: Tool = { name: "feads_list", description: "List issues", parameters: Type.Object({}) };

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "exowatt",
		model: "fable",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	};
}

function transcript(): Message[] {
	return [
		{ role: "user", content: "Check the board", timestamp: 1 },
		assistant([
			{ type: "thinking", thinking: "Load the feads tools first", thinkingSignature: "sig-a" },
			{ type: "toolCall", id: "tool_a", name: "bash", arguments: { command: "date" } },
		]),
		{
			role: "toolResult",
			toolCallId: "tool_a",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: "Now list issues", timestamp: 4 },
		assistant([
			{ type: "thinking", thinking: "Call the new tool", thinkingSignature: "sig-b" },
			{ type: "toolCall", id: "tool_b", name: "bash", arguments: { command: "ls" } },
		]),
		{
			role: "toolResult",
			toolCallId: "tool_b",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 5,
		},
	];
}

function errorResponse(message: string): Response {
	return Response.json({ error: { message, type: null, param: null, code: "400" } }, { status: 400 });
}

function successResponse(): Response {
	const events = [
		{
			type: "message_start",
			message: { id: "msg_ok", model: "fable", usage: { input_tokens: 1, output_tokens: 0 } },
		},
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

interface Captured {
	payload: MessageCreateParamsStreaming & { thinking?: { block_binding?: unknown } };
	beta: string;
}

function harness(respond: (captured: Captured, attempt: number) => Response, extra: Partial<AnthropicOptions> = {}) {
	const requests: Captured[] = [];
	const fetch: NonNullable<AnthropicOptions["fetch"]> = async (_input, init) => {
		const headers = new Headers(init?.headers);
		const captured = { payload: JSON.parse(init?.body as string), beta: headers.get("anthropic-beta") ?? "" };
		requests.push(captured);
		return respond(captured, requests.length);
	};
	return {
		requests,
		options: { apiKey: "test-key", fetch, maxRetries: 0, thinkingEnabled: true, ...extra } satisfies AnthropicOptions,
	};
}

const context = () => normalizeContext({ tools: [bash, feads], messages: transcript() });
const thinkingCount = (captured: Captured) =>
	captured.payload.messages
		.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
		.filter((block) => block.type === "thinking").length;

afterEach(() => resetAnthropicBlockBindingRejections());

describe("Anthropic thinking block binding for gateway Claude aliases", () => {
	it("sends block_binding and its beta for a gateway alias named Claude Fable 5.2", async () => {
		const { requests, options } = harness(() => successResponse());
		const result = await streamAnthropic(gatewayModel(), context(), options).result();
		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].payload.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
		expect(requests[0].beta).toContain(BETA);
	});

	it.each([
		["Claude Opus 4.6", "opus"],
		["Claude Sonnet 4.6", "sonnet"],
		["Vendor Proxy Opus Latest", "vendor--claude-opus-latest"],
	])("omits block_binding for %s", async (name, id) => {
		const { requests, options } = harness(() => successResponse());
		await streamAnthropic(gatewayModel({ id, name }), context(), options).result();
		expect(requests[0].payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(requests[0].beta).not.toContain(BETA);
	});

	it("honours compat.supportsThinkingBlockBinding in both directions", async () => {
		const off = harness(() => successResponse());
		await streamAnthropic(
			gatewayModel({ compat: { forceAdaptiveThinking: true, supportsThinkingBlockBinding: false } }),
			context(),
			off.options,
		).result();
		expect(off.requests[0].payload.thinking).toEqual({ type: "adaptive", display: "summarized" });

		const on = harness(() => successResponse());
		await streamAnthropic(
			gatewayModel({
				id: "custom",
				name: "Custom",
				compat: { forceAdaptiveThinking: true, supportsThinkingBlockBinding: true },
			}),
			context(),
			on.options,
		).result();
		expect(on.requests[0].payload.thinking).toMatchObject({
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		});
	});

	it("keeps block_binding off when a configured anthropic-beta header leaves its beta out", async () => {
		const { requests, options } = harness(() => successResponse());
		await streamAnthropic(
			gatewayModel({ headers: { "anthropic-beta": "context-1m-2025-08-07" } }),
			context(),
			options,
		).result();
		expect(requests[0].payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(requests[0].beta).toBe("context-1m-2025-08-07");
	});

	it("recovers from the binding 400 once by resending without any replayed thinking", async () => {
		const { requests, options } = harness((_captured, attempt) =>
			attempt === 1 ? errorResponse(bindingError) : successResponse(),
		);
		const result = await streamAnthropic(
			gatewayModel({ compat: { forceAdaptiveThinking: true, supportsThinkingBlockBinding: false } }),
			context(),
			options,
		).result();
		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(2);
		expect(thinkingCount(requests[0])).toBe(2);
		expect(thinkingCount(requests[1])).toBe(0);
		expect(requests[1].payload.messages.map((message) => message.role)).toEqual(
			requests[0].payload.messages.map((message) => message.role),
		);
		expect(result.diagnostics?.map((diagnostic) => diagnostic.type)).toEqual(["anthropic_thinking_binding_fallback"]);
	});

	it("retries the binding 400 at most once", async () => {
		const { requests, options } = harness(() => errorResponse(bindingError));
		const result = await streamAnthropic(gatewayModel(), context(), options).result();
		expect(result.stopReason).toBe("error");
		expect(requests).toHaveLength(2);
	});

	it("surfaces the binding 400 when the caller asked for prefix_mismatch_behavior error", async () => {
		const { requests, options } = harness(() => errorResponse(bindingError), {
			onPayload: (payload) => {
				const params = payload as { thinking?: { block_binding?: { prefix_mismatch_behavior: string } } };
				if (params.thinking?.block_binding) params.thinking.block_binding.prefix_mismatch_behavior = "error";
				return params;
			},
		});
		const result = await streamAnthropic(gatewayModel(), context(), options).result();
		expect(result.stopReason).toBe("error");
		expect(requests).toHaveLength(1);
	});

	it("drops block_binding for the model when the transport rejects it, and remembers", async () => {
		const first = harness((captured) =>
			captured.payload.thinking?.block_binding ? errorResponse(unsupportedError) : successResponse(),
		);
		const result = await streamAnthropic(gatewayModel(), context(), first.options).result();
		expect(result.stopReason).toBe("stop");
		expect(first.requests).toHaveLength(2);
		expect(first.requests[1].payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(first.requests[1].beta).not.toContain(BETA);
		expect(result.diagnostics?.map((diagnostic) => diagnostic.type)).toEqual(["anthropic_block_binding_fallback"]);

		const second = harness(() => successResponse());
		await streamAnthropic(gatewayModel(), context(), second.options).result();
		expect(second.requests).toHaveLength(1);
		expect(second.requests[0].payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
	});
});
