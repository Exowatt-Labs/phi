import type {
	Response,
	ResponseErrorEvent,
	ResponseFailedEvent,
	ResponseStreamEvent,
} from "openai/resources/responses/responses.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type OpenAIResponsesOptions, stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import type { AssistantMessageEvent, Context, Model } from "../src/types.ts";

type MockAttempt = {
	events?: readonly ResponseStreamEvent[];
	headers?: Record<string, string>;
	error?: Error;
	iteratorError?: Error;
};

const mockState = vi.hoisted(() => ({
	attempts: [] as MockAttempt[],
	calls: 0,
}));

vi.mock("openai", () => {
	async function* iterate(
		events: readonly ResponseStreamEvent[],
		iteratorError?: Error,
	): AsyncIterable<ResponseStreamEvent> {
		for (const event of events) yield event;
		if (iteratorError) throw iteratorError;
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
						data: iterate(attempt.events ?? [], attempt.iteratorError),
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

function responseData(id: string, status: Response["status"], error: Response["error"] = null): Response {
	return {
		id,
		created_at: 0,
		output_text: "",
		error,
		incomplete_details: null,
		instructions: null,
		metadata: null,
		model: "test-model",
		object: "response",
		output: [],
		parallel_tool_calls: true,
		temperature: null,
		tool_choice: "auto",
		tools: [],
		top_p: 1,
		status,
	};
}

function responseCreated(id: string): ResponseStreamEvent {
	return {
		type: "response.created",
		sequence_number: 0,
		response: responseData(id, "in_progress"),
	};
}

function streamError(code: string): ResponseStreamEvent {
	const event = {
		type: "error",
		sequence_number: 1,
		code,
		message: `gateway failed with ${code}`,
		param: null,
	} satisfies ResponseErrorEvent;
	return event;
}

function responseFailed(code: "server_error"): ResponseStreamEvent {
	const event = {
		type: "response.failed",
		sequence_number: 1,
		response: responseData("failed-response", "failed", { code, message: "gateway failed" }),
	} satisfies ResponseFailedEvent;
	return event;
}

function completed(id: string): ResponseStreamEvent {
	return {
		type: "response.completed",
		sequence_number: 2,
		response: responseData(id, "completed"),
	};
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

async function consume(options?: Pick<OpenAIResponsesOptions, "signal" | "maxRetries" | "onPayload" | "onResponse">) {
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

function failedAttempt(code: string, id = "failed") {
	return {
		events: [responseCreated(id), streamError(code)],
		headers: { "retry-after-ms": "0" },
	};
}

function failedResponseAttempt() {
	return {
		events: [responseFailed("server_error")],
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
		["server_error response event", "server_error"],
		["internal_error response event", "internal_error"],
		["api_error response event", "api_error"],
	] as const)("retries transient %s response errors", async (_name, code) => {
		setAttempts(
			{ events: [responseCreated("failed-response"), streamError(code)] },
			successfulAttempt("retried-response"),
		);

		const { result } = await consume();

		expect(mockState.calls).toBe(2);
		expect(result.responseId).toBe("retried-response");
		expect(result.stopReason).toBe("stop");
	});

	it.each([
		["before response.created", [streamError("502")]],
		["after semantic output", [...semanticMessage(), streamError("502")]],
		["for a 4xx", [responseCreated("failed-response"), streamError("400")]],
		["for rate limit", [responseCreated("failed-response"), streamError("429")]],
		["for a validation code", [responseCreated("failed-response"), streamError("invalid_prompt")]],
		["for a non-transient code", [responseCreated("failed-response"), streamError("600")]],
	] as const)("does not retry %s", async (_name, events) => {
		setAttempts({ events, headers: { "retry-after-ms": "0" } }, successfulAttempt());

		const { result } = await consume();

		expect(mockState.calls).toBe(1);
		expect(result.stopReason).toBe("error");
	});

	it("retries a server_error response.failed event", async () => {
		setAttempts(failedResponseAttempt(), successfulAttempt("retried-response"));

		const { result } = await consume();

		expect(mockState.calls).toBe(2);
		expect(result.responseId).toBe("retried-response");
		expect(result.stopReason).toBe("stop");
	});

	it("retries after response.created when the stream ends at EOF", async () => {
		setAttempts({ events: [responseCreated("early-eof")] }, successfulAttempt("retried-response"));

		const { result } = await consume();

		expect(mockState.calls).toBe(2);
		expect(result.responseId).toBe("retried-response");
		expect(result.stopReason).toBe("stop");
	});

	it("retries a completely empty stream once", async () => {
		setAttempts({ events: [] }, successfulAttempt("retried-response"));

		const { result } = await consume();

		expect(mockState.calls).toBe(2);
		expect(result.responseId).toBe("retried-response");
		expect(result.stopReason).toBe("stop");
	});

	it("retries a confidently identified SDK transport failure while iterating", async () => {
		setAttempts(
			{
				events: [responseCreated("transport-failure")],
				iteratorError: Object.assign(new Error("connection reset"), { name: "APIConnectionError" }),
			},
			successfulAttempt("retried-response"),
		);

		const { result } = await consume();

		expect(mockState.calls).toBe(2);
		expect(result.responseId).toBe("retried-response");
		expect(result.stopReason).toBe("stop");
	});

	it("does not retry an iterator parser error", async () => {
		setAttempts(
			{ events: [responseCreated("parser-failure")], iteratorError: new SyntaxError("invalid JSON") },
			successfulAttempt(),
		);

		const { result } = await consume();

		expect(mockState.calls).toBe(1);
		expect(result.stopReason).toBe("error");
	});

	it("does not retry an onResponse callback error", async () => {
		setAttempts({ events: [responseCreated("callback-failure")] }, successfulAttempt());
		const callbackError = Object.assign(new Error("callback failed"), { status: 503 });

		const { result } = await consume({
			onResponse: () => {
				throw callbackError;
			},
		});

		expect(mockState.calls).toBe(1);
		expect(result.stopReason).toBe("error");
	});

	it("does not retry an onPayload programming error", async () => {
		setAttempts(successfulAttempt());
		const { result } = await consume({
			onPayload: () => {
				throw new Error("payload callback failed");
			},
		});

		expect(mockState.calls).toBe(0);
		expect(result.stopReason).toBe("error");
	});

	it("does not retry an aborted request", async () => {
		const controller = new AbortController();
		controller.abort();
		setAttempts(failedAttempt("502"), successfulAttempt());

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
			failedAttempt("502"),
			successfulAttempt(),
		);

		const { result } = await consume({ maxRetries: 1 });

		expect(mockState.calls).toBe(3);
		expect(result.stopReason).toBe("stop");
	});

	it("keeps the final structured provider error after the one retry is exhausted", async () => {
		setAttempts(failedAttempt("502", "first-response"), failedAttempt("503", "second-response"));

		const { events, result } = await consume();

		expect(mockState.calls).toBe(2);
		expect(events.filter((event) => event.type === "start")).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.responseId).toBe("second-response");
		expect(result.providerErrorMessage).toContain("503");
		expect(result.errorMessage).toContain("OpenAI API error");
	});
});
