import { beforeEach, describe, expect, it, vi } from "vitest";
import { complete } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

const mockState = vi.hoisted(() => ({
	chunks: [] as unknown[],
	headers: {} as Record<string, string>,
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const chunks = mockState.chunks;
					const stream = {
						async *[Symbol.asyncIterator]() {
							for (const chunk of chunks) yield chunk;
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: {
							status: 200,
							headers: {
								entries: () => Object.entries(mockState.headers)[Symbol.iterator](),
							} as unknown as Headers,
						},
					});
					return promise;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

function exowattAuto(): Model<"openai-completions"> {
	return {
		id: "auto",
		name: "Exowatt Auto",
		api: "openai-completions",
		provider: "exowatt",
		baseUrl: "https://llm.dev.exowatt.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
		contextWindow: 200_000,
		maxTokens: 8192,
	};
}

const context = { messages: [{ role: "user" as const, content: "hi", timestamp: Date.now() }] };
const successfulChunks = [
	{ id: "chatcmpl-1", model: "auto", choices: [{ index: 0, delta: { content: "hi" } }] },
	{
		id: "chatcmpl-1",
		model: "auto",
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		usage: {
			prompt_tokens: 10,
			completion_tokens: 5,
			prompt_tokens_details: { cached_tokens: 0 },
			completion_tokens_details: { reasoning_tokens: 0 },
		},
	},
];

async function completeWithHeaders(model: Model<"openai-completions">, headers: Record<string, string>) {
	mockState.chunks = successfulChunks;
	mockState.headers = headers;
	return complete(model, context, { apiKey: "test" });
}

describe("openai-completions gateway routing", () => {
	beforeEach(() => {
		mockState.chunks = [];
		mockState.headers = {};
	});

	it("captures the served model and gateway metadata for exowatt/auto", async () => {
		const message = await completeWithHeaders(exowattAuto(), {
			"x-litellm-model-group": "luna",
			"x-litellm-model-name": "bedrock_mantle/openai.gpt-5.6-luna",
			"x-litellm-call-id": "call-1",
			"x-litellm-response-cost": "9.46e-06",
		});

		expect(message.model).toBe("auto");
		expect(message.routing).toEqual({
			requestedModel: "auto",
			servedModel: "luna",
			upstreamModel: "bedrock_mantle/openai.gpt-5.6-luna",
			callId: "call-1",
			costUsd: 9.46e-6,
			costSource: "gateway",
		});
	});

	it("captures routing without a cost when streaming headers omit response cost", async () => {
		const message = await completeWithHeaders(exowattAuto(), {
			"x-litellm-model-group": "luna",
			"x-litellm-response-cost-original": "0.0",
		});

		expect(message.routing).toEqual({ requestedModel: "auto", servedModel: "luna" });
		expect(message.routing?.costUsd).toBeUndefined();
		expect(message.routing?.costSource).toBeUndefined();
	});

	it("captures Jev tier metadata and confidence", async () => {
		const message = await completeWithHeaders(exowattAuto(), {
			"x-litellm-model-group": "luna",
			"x-auto-tier": "mid",
			"x-auto-intent": "code_edit",
			"x-auto-confidence": "0.91",
		});

		expect(message.routing).toEqual({
			requestedModel: "auto",
			servedModel: "luna",
			tier: "mid",
			intent: "code_edit",
			confidence: 0.91,
		});
	});

	it("ignores out-of-range Jev confidence", async () => {
		const message = await completeWithHeaders(exowattAuto(), {
			"x-litellm-model-group": "luna",
			"x-auto-confidence": "1.7",
		});

		expect(message.routing).toEqual({ requestedModel: "auto", servedModel: "luna" });
	});

	it("does not capture routing for exowatt/luna", async () => {
		const message = await completeWithHeaders(
			{ ...exowattAuto(), id: "luna", name: "Exowatt Luna" },
			{
				"x-litellm-model-group": "luna",
				"x-litellm-model-name": "bedrock_mantle/openai.gpt-5.6-luna",
				"x-litellm-call-id": "call-1",
				"x-litellm-response-cost": "9.46e-06",
			},
		);

		expect(message.routing).toBeUndefined();
	});

	it("does not capture routing for openrouter/auto", async () => {
		const message = await completeWithHeaders(
			{ ...exowattAuto(), provider: "openrouter", name: "OpenRouter Auto" },
			{
				"x-litellm-model-group": "luna",
				"x-litellm-model-name": "bedrock_mantle/openai.gpt-5.6-luna",
				"x-litellm-call-id": "call-1",
				"x-litellm-response-cost": "9.46e-06",
			},
		);

		expect(message.routing).toBeUndefined();
	});

	it("does not capture routing without a model group", async () => {
		const message = await completeWithHeaders(exowattAuto(), {
			"x-litellm-model-name": "bedrock_mantle/openai.gpt-5.6-luna",
			"x-litellm-call-id": "call-1",
			"x-litellm-response-cost": "9.46e-06",
		});

		expect(message.routing).toBeUndefined();
	});

	it("does not capture routing without LiteLLM headers", async () => {
		const message = await completeWithHeaders(exowattAuto(), {});

		expect(message.routing).toBeUndefined();
	});

	it("matches gateway headers case-insensitively", async () => {
		const message = await completeWithHeaders(exowattAuto(), {
			"X-LiteLLM-Model-Group": " luna ",
			"X-LiteLLM-Model-Name": " upstream-model ",
			"X-LiteLLM-Call-ID": " call-2 ",
			"X-LiteLLM-Response-Cost": "0.5",
		});

		expect(message.routing).toEqual({
			requestedModel: "auto",
			servedModel: "luna",
			upstreamModel: "upstream-model",
			callId: "call-2",
			costUsd: 0.5,
			costSource: "gateway",
		});
	});
});
