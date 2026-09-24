import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import type { AssistantMessageEvent, Context, Model } from "../src/types.ts";

type MockAttempt = {
	events?: readonly ResponseStreamEvent[];
	headers?: Record<string, string>;
	error?: Error;
};

const mockState = vi.hoisted(() => ({
	attempts: [] as MockAttempt[],
	calls: 0,
}));

vi.mock("openai", () => {
	async function* iterate(events: readonly ResponseStreamEvent[]): AsyncIterable<ResponseStreamEvent> {
		for (const event of events) yield event;
	}

	class FakeOpenAI {
		responses = {
			create: () => {
				const promise = Promise.resolve(undefined) as Promise<undefined> & {
					withResponse: () => Promise<{
						data: AsyncIterable<ResponseStreamEvent>;
						response: { status: number; headers: Headers };
					}>;
				};
				promise.withResponse = async () => {
					const attempt = mockState.attempts[mockState.calls++];
					if (!attempt) throw new Error("unexpected mock request");
					if (attempt.error) throw attempt.error;
					return {
						data: iterate(attempt.events ?? []),
						response: { status: 200, headers: new Headers(attempt.headers) },
					};
				};
				return promise;
			},
		};
	}

	return { default: FakeOpenAI };
});

const model: Model<"openai-responses"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

const context: Context = {
	systemPrompt: "",
	messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
	tools: [],
};

function responseCreated(id: string): ResponseStreamEvent {
	return { type: "response.created", sequence_number: 0, response: { id } } as ResponseStreamEvent;
}

function streamError(code: string | number): ResponseStreamEvent {
	return { type: "error", sequence_number: 1, code, message: `gateway failed with ${code}` } as ResponseStreamEvent;
}

function completed(id: string): ResponseStreamEvent {
	return {
		type: "response.completed",
		sequence_number: 2,
		response: { id, status: "completed" },
	} as ResponseStreamEvent;
}

function semanticMessage(): ResponseStreamEvent[] {
	return [
		{
			type: "response.output_item.added",
			sequence_number: 1,
			output_index: 0,
			item: {
				type: "message",
				id: "msg-1",
				role: "assistant",
				status: "in_progress",
				content: [],
			},
		} as ResponseStreamEvent,
		{
			type: "response.output_text.delta",
			sequence_number: 2,
			output_index: 0,
			content_index: 0,
			item_id: "msg-1",
			delta: "partial",
		} as ResponseStreamEvent,
	];
}

async function consume(options?: { signal?: AbortSignal; maxRetries?: number }) {
	const stream = streamOpenAIResponses(model, context, {
		apiKey: "test",
		maxRetryDelayMs: 100,
		...options,
	});
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { events, result: await stream.result() };
}

function setAttempts(...attempts: MockAttempt[]) {
	mockState.attempts = attempts;
	mockState.calls = 0;
}

function failedAttempt(code: string | number, id = "failed") {
	return {
		events: [responseCreated(id), streamError(code)],
		headers: { "retry-after-ms": "0" },
	};
}

function successfulAttempt(id = "success") {
	return { events: [responseCreated(id), ...semanticMessage(), completed(id)] };
}

describe("OpenAI Responses streaming retries", () => {
	beforeEach(() => setAttempts());
	afterEach(() => {
		vi.useRealTimers();
	});

	it("retries once after response.created when no semantic output was emitted", async () => {
		setAttempts(failedAttempt(" 502 ", "failed-response"), successfulAttempt("retried-response"));

		const { events, result } = await consume();

		expect(mockState.calls).toBe(2);
		expect(events.filter((event) => event.type === "start")).toHaveLength(1);
		expect(result.responseId).toBe("retried-response");
		expect(result.content).toEqual([{ type: "text", text: "partial" }]);
		expect(result.stopReason).toBe("stop");
	});

	it.each([
		["before response.created", [streamError(502)]],
		["after semantic output", [...semanticMessage(), streamError(502)]],
		["for a 4xx", [responseCreated("failed-response"), streamError(400)]],
		["for a non-transient code", [responseCreated("failed-response"), streamError(600)]],
	] as const)("does not retry %s", async (_name, events) => {
		setAttempts({ events, headers: { "retry-after-ms": "0" } }, successfulAttempt());

		const { result } = await consume();

		expect(mockState.calls).toBe(1);
		expect(result.stopReason).toBe("error");
	});

	it("does not retry an aborted request", async () => {
		const controller = new AbortController();
		controller.abort();
		setAttempts(failedAttempt(502), successfulAttempt());

		const { result } = await consume({ signal: controller.signal });

		expect(mockState.calls).toBe(1);
		expect(result.stopReason).toBe("aborted");
	});

	it("preserves configured pre-HTTP retries without multiplying them with the stream retry", async () => {
		setAttempts(
			{
				error: Object.assign(new Error("pre-http"), {
					status: 503,
					headers: new Headers({ "retry-after-ms": "0" }),
				}),
			},
			failedAttempt(502),
			successfulAttempt(),
		);

		const { result } = await consume({ maxRetries: 1 });

		expect(mockState.calls).toBe(3);
		expect(result.stopReason).toBe("stop");
	});

	it("keeps the final structured provider error after the one retry is exhausted", async () => {
		setAttempts(failedAttempt(502, "first-response"), failedAttempt(503, "second-response"));

		const { events, result } = await consume();

		expect(mockState.calls).toBe(2);
		expect(events.filter((event) => event.type === "start")).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.responseId).toBe("second-response");
		expect(result.providerErrorMessage).toContain("503");
		expect(result.errorMessage).toContain("OpenAI API error");
	});
});
