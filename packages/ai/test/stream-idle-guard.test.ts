import { afterEach, describe, expect, it } from "vitest";
import type { AssistantMessage } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import {
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	getDefaultStreamIdleTimeoutMs,
	guardStreamIdle,
	resolveStreamIdleTimeoutMs,
	setDefaultStreamIdleTimeoutMs,
} from "../src/utils/stream-idle-guard.ts";

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		api: "openai-completions",
		provider: "openai",
		model: "gpt-test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

async function drain(stream: AssistantMessageEventStream) {
	const events = [];
	for await (const event of stream) events.push(event);
	return events;
}

afterEach(() => {
	setDefaultStreamIdleTimeoutMs(undefined);
});

describe("resolveStreamIdleTimeoutMs", () => {
	it("uses the process default when the option is undefined", () => {
		expect(resolveStreamIdleTimeoutMs(undefined)).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
	});

	it("prefers the per-call option and treats 0/negative as disabled", () => {
		expect(resolveStreamIdleTimeoutMs(1234)).toBe(1234);
		expect(resolveStreamIdleTimeoutMs(0)).toBe(0);
		expect(resolveStreamIdleTimeoutMs(-5)).toBe(0);
	});

	it("honors setDefaultStreamIdleTimeoutMs, including disable and restore", () => {
		setDefaultStreamIdleTimeoutMs(60_000);
		expect(resolveStreamIdleTimeoutMs(undefined)).toBe(60_000);
		setDefaultStreamIdleTimeoutMs(0);
		expect(resolveStreamIdleTimeoutMs(undefined)).toBe(0);
		setDefaultStreamIdleTimeoutMs(undefined);
		expect(getDefaultStreamIdleTimeoutMs()).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS);
	});
});

describe("guardStreamIdle", () => {
	it("converts a completely silent stream into a retryable error and aborts the transport", async () => {
		const source = new AssistantMessageEventStream();
		let aborted = false;
		const guarded = guardStreamIdle(source, {
			idleTimeoutMs: 30,
			settleGraceMs: 20,
			abortTransport: () => {
				aborted = true;
			},
		});

		const result = await guarded.result();
		expect(aborted).toBe(true);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/idle timeout/i);
		expect(result.errorMessage).toMatch(/timed out/i);
		expect(isRetryableAssistantError(result)).toBe(true);
	});

	it("passes a healthy stream through untouched, resetting the timer on every event", async () => {
		const source = new AssistantMessageEventStream();
		let aborted = false;
		const guarded = guardStreamIdle(source, {
			idleTimeoutMs: 60,
			abortTransport: () => {
				aborted = true;
			},
		});

		const partial = assistantMessage({ stopReason: "stop" });
		const pushSlowly = async () => {
			for (let i = 0; i < 5; i++) {
				await new Promise((resolve) => setTimeout(resolve, 25)); // each gap < timeout, total > timeout
				source.push({ type: "text_delta", contentIndex: 0, delta: `d${i}`, partial });
			}
			source.push({ type: "done", reason: "stop", message: partial });
		};
		void pushSlowly();

		const events = await drain(guarded);
		const result = await guarded.result();
		expect(aborted).toBe(false);
		expect(events.filter((e) => e.type === "text_delta")).toHaveLength(5);
		expect(result.stopReason).toBe("stop");
	});

	it("rewrites an idle-abort terminal into a retryable error", async () => {
		const source = new AssistantMessageEventStream();
		const guarded = guardStreamIdle(source, {
			idleTimeoutMs: 25,
			settleGraceMs: 5000,
			abortTransport: () => {
				// Simulate an adapter observing the abort and reporting stopReason "aborted".
				source.push({
					type: "error",
					reason: "aborted",
					error: assistantMessage({ stopReason: "aborted", content: [] }),
				});
				source.end();
			},
		});

		const result = await guarded.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/idle timeout/i);
		expect(isRetryableAssistantError(result)).toBe(true);
	});

	it("never rewrites a caller abort", async () => {
		const callerController = new AbortController();
		const source = new AssistantMessageEventStream();
		const guarded = guardStreamIdle(source, {
			idleTimeoutMs: 10_000,
			abortTransport: () => {},
			callerSignal: callerController.signal,
		});

		callerController.abort();
		source.push({
			type: "error",
			reason: "aborted",
			error: assistantMessage({ stopReason: "aborted", content: [] }),
		});
		source.end();

		const result = await guarded.result();
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBeUndefined();
	});

	it("lets a completion that races the idle abort win", async () => {
		const source = new AssistantMessageEventStream();
		const done = assistantMessage({ stopReason: "stop" });
		const guarded = guardStreamIdle(source, {
			idleTimeoutMs: 25,
			settleGraceMs: 5000,
			abortTransport: () => {
				// Bytes arrived exactly as we aborted: the adapter still finished cleanly.
				source.push({ type: "done", reason: "stop", message: done });
				source.end();
			},
		});

		const result = await guarded.result();
		expect(result.stopReason).toBe("stop");
	});

	it("synthesizes the terminal event when the source ignores the abort entirely", async () => {
		const source = new AssistantMessageEventStream(); // never settles, even after abort
		const guarded = guardStreamIdle(source, {
			idleTimeoutMs: 20,
			settleGraceMs: 20,
			abortTransport: () => {},
			model: { provider: "exowatt", id: "luna", api: "openai-completions" } as any,
		});

		const result = await guarded.result();
		expect(result.stopReason).toBe("error");
		expect(result.model).toBe("luna");
		expect(isRetryableAssistantError(result)).toBe(true);
	});

	it("preserves partial-message context on synthesized errors", async () => {
		const source = new AssistantMessageEventStream();
		const partial = assistantMessage({ stopReason: "pending" as AssistantMessage["stopReason"] });
		const guarded = guardStreamIdle(source, {
			idleTimeoutMs: 40,
			settleGraceMs: 20,
			abortTransport: () => {},
		});
		source.push({ type: "text_delta", contentIndex: 0, delta: "partial text", partial });

		const result = await guarded.result();
		expect(result.stopReason).toBe("error");
		expect(result.model).toBe("gpt-test");
		expect(result.content).toEqual(partial.content);
	});
});
