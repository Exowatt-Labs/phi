import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from "./harness.ts";

/**
 * An extension (the phi-router serving layer) aborts a stalled call with ctx.abort(), queues a
 * custom "re-issue" note with pi.sendMessage(..., { deliverAs: "steer" }), rewrites the turn to an
 * error and waits a backoff inside message_end. The queued note then continues the run. A host
 * abort (RPC `abort`, SDK `session.abort()`) during that wait must discard the note so nothing
 * resumes the run the user cancelled; the TUI gets the same result by clearing its queues on Esc.
 */
async function createReissueHarness(): Promise<{
	harness: Harness;
	waitForBackoff: Promise<void>;
	releaseBackoff: () => void;
	api: () => ExtensionAPI;
}> {
	let extensionApi: ExtensionAPI | undefined;
	let releaseBackoff: () => void = () => {};
	const backoff = new Promise<void>((resolve) => {
		releaseBackoff = resolve;
	});
	let enteredBackoff: () => void = () => {};
	const waitForBackoff = new Promise<void>((resolve) => {
		enteredBackoff = resolve;
	});
	let fired = false;
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				extensionApi = pi;
				pi.on("message_end", async (event, ctx) => {
					if (fired || event.message.role !== "assistant") return undefined;
					fired = true;
					ctx.abort();
					pi.sendMessage(
						{ customType: "router-reissue", content: "re-issue the request", display: false },
						{ deliverAs: "steer" },
					);
					enteredBackoff();
					await backoff;
					return { message: { ...event.message, stopReason: "error", errorMessage: "router: model stalled" } };
				});
			},
		],
	});
	return {
		harness,
		waitForBackoff,
		releaseBackoff,
		api: () => {
			if (!extensionApi) throw new Error("extension not loaded");
			return extensionApi;
		},
	};
}

function customTypes(harness: Harness): string[] {
	return harness.session.messages.flatMap((message) => (message.role === "custom" ? [message.customType] : []));
}

describe("AgentSession.abort and extension-queued continuations", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("re-issues through the queued extension note when the user does not abort", async () => {
		const { harness, waitForBackoff, releaseBackoff } = await createReissueHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("re-issued")]);

		const promptPromise = harness.session.prompt("start");
		await waitForBackoff;
		releaseBackoff();
		await promptPromise;

		expect(customTypes(harness)).toEqual(["router-reissue"]);
		expect(getAssistantTexts(harness)).toContain("re-issued");
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("discards the queued extension note on a host abort so the run does not resume", async () => {
		const { harness, waitForBackoff, releaseBackoff } = await createReissueHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("re-issued")]);

		const promptPromise = harness.session.prompt("start");
		await waitForBackoff;
		const abortPromise = harness.session.abort();
		releaseBackoff();
		await Promise.all([abortPromise, promptPromise]);

		expect(customTypes(harness)).toEqual([]);
		expect(getAssistantTexts(harness)).not.toContain("re-issued");
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.isIdle).toBe(true);
	});

	it("discards extension notes queued while the abort is settling", async () => {
		const { harness, waitForBackoff, releaseBackoff, api } = await createReissueHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("re-issued")]);

		const promptPromise = harness.session.prompt("start");
		await waitForBackoff;
		const abortPromise = harness.session.abort();
		api().sendMessage({ customType: "late-note", content: "late", display: false }, { deliverAs: "followUp" });
		releaseBackoff();
		await Promise.all([abortPromise, promptPromise]);

		expect(customTypes(harness)).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("keeps user-queued steering queued, without resuming the run, and delivers it with the next prompt", async () => {
		const { harness, waitForBackoff, releaseBackoff } = await createReissueHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("next answer")]);

		const promptPromise = harness.session.prompt("start");
		await waitForBackoff;
		await harness.session.steer("user typed this");
		const abortPromise = harness.session.abort();
		releaseBackoff();
		await Promise.all([abortPromise, promptPromise]);

		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.getSteeringMessages()).toEqual(["user typed this"]);

		await harness.session.prompt("next");
		expect(customTypes(harness)).toEqual([]);
		expect(harness.session.getSteeringMessages()).toEqual([]);
		expect(getUserTexts(harness)).toEqual(["start", "next", "user typed this"]);
		expect(getAssistantTexts(harness)).toContain("next answer");
	});

	it("an extension ctx.abort() alone still lets its queued note re-issue", async () => {
		// Covered by the first test: ctx.abort() runs inside message_end there and the note still
		// re-issues. This asserts the queue is not emptied by the extension's own abort call.
		const { harness, waitForBackoff, releaseBackoff } = await createReissueHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("re-issued")]);

		const promptPromise = harness.session.prompt("start");
		await waitForBackoff;
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		releaseBackoff();
		await promptPromise;
		expect(getAssistantTexts(harness)).toContain("re-issued");
	});
});
