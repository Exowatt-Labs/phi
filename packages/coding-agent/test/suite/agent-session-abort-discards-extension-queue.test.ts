import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, getMessageText, getUserTexts, type Harness } from "./harness.ts";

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
						{ deliverAs: "steer", discardOnHostAbort: true },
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

	it("preserves custom messages queued while the abort is settling", async () => {
		const { harness, waitForBackoff, releaseBackoff, api } = await createReissueHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("re-issued")]);

		const promptPromise = harness.session.prompt("start");
		await waitForBackoff;
		const abortPromise = harness.session.abort();
		api().sendMessage({ customType: "late-note", content: "late", display: false }, { deliverAs: "followUp" });
		releaseBackoff();
		await Promise.all([abortPromise, promptPromise]);

		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("preserves inbound custom messages for the next prompt after a host abort", async () => {
		const { harness, waitForBackoff, releaseBackoff, api } = await createReissueHarness();
		harnesses.push(harness);
		let receivedSubagentResult = false;
		harness.setResponses([
			fauxAssistantMessage("stalled"),
			fauxAssistantMessage("next prompt response"),
			(context) => {
				receivedSubagentResult = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "subagent finished"),
				);
				return fauxAssistantMessage("processed subagent result");
			},
		]);

		const promptPromise = harness.session.prompt("start");
		await waitForBackoff;
		const abortPromise = harness.session.abort();
		api().sendMessage(
			{ customType: "subagent-result", content: "subagent finished", display: false },
			{ deliverAs: "followUp" },
		);
		releaseBackoff();
		await Promise.all([abortPromise, promptPromise]);

		await harness.session.prompt("next");

		expect(customTypes(harness)).toContain("subagent-result");
		expect(harness.faux.state.callCount).toBe(3);
		expect(receivedSubagentResult).toBe(true);
		expect(getAssistantTexts(harness)).toContain("processed subagent result");
	});

	it("defers triggerTurn custom messages from agent_settled until the next prompt during host abort", async () => {
		let releaseMessageEnd: () => void = () => {};
		const messageEndGate = new Promise<void>((resolve) => {
			releaseMessageEnd = resolve;
		});
		let enteredMessageEnd: () => void = () => {};
		const inMessageEnd = new Promise<void>((resolve) => {
			enteredMessageEnd = resolve;
		});
		let gated = false;
		let sentFromSettled = false;
		let receivedOnNextPrompt = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("message_end", async (event) => {
						if (gated || event.message.role !== "assistant") return;
						gated = true;
						enteredMessageEnd();
						await messageEndGate;
					});
					pi.on("agent_settled", () => {
						if (sentFromSettled) return;
						sentFromSettled = true;
						pi.sendMessage(
							{ customType: "settled-message", content: "settled result", display: false },
							{ triggerTurn: true },
						);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("initial response"),
			(context) => {
				receivedOnNextPrompt = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "settled result"),
				);
				return fauxAssistantMessage("next prompt response");
			},
		]);

		const promptPromise = harness.session.prompt("start");
		await inMessageEnd;
		const abortPromise = harness.session.abort();
		releaseMessageEnd();
		await Promise.all([abortPromise, promptPromise]);

		expect(harness.faux.state.callCount).toBe(1);
		await harness.session.prompt("next");
		expect(customTypes(harness)).toContain("settled-message");
		expect(receivedOnNextPrompt).toBe(true);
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

	describe("host abort during awaited post-run steps", () => {
		/** Transient (retryable) but not provider-down: retry runs first, then the fallback ladder. */
		const TRANSIENT_ERROR = "500: internal server error";
		/** Provider-down: rerouted to the fallback chain immediately, no same-model retry. */
		const PROVIDER_DOWN_ERROR =
			'500: {"message":"litellm.APIConnectionError: <html><head><title>503 Service Temporarily Unavailable</title></head></html>"}';

		function waitForEvent(harness: Harness, type: "auto_retry_start"): Promise<void> {
			return new Promise((resolve) => {
				const unsubscribe = harness.session.subscribe((event) => {
					if (event.type === type) {
						unsubscribe();
						resolve();
					}
				});
			});
		}

		it("keeps user steering queued and starts no run when aborted during retry backoff", async () => {
			const harness = await createHarness({
				settings: {
					retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
					errorFallback: { enabled: false },
				},
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: TRANSIENT_ERROR }),
				fauxAssistantMessage("should not run"),
			]);

			const retryStarted = waitForEvent(harness, "auto_retry_start");
			const promptPromise = harness.session.prompt("start");
			await retryStarted;
			await harness.session.steer("user typed this");
			await harness.session.abort();
			await promptPromise;

			expect(harness.getPendingResponseCount()).toBe(1);
			expect(harness.faux.state.callCount).toBe(1);
			expect(harness.session.getSteeringMessages()).toEqual(["user typed this"]);
			expect(getAssistantTexts(harness)).not.toContain("should not run");
			expect(harness.session.isIdle).toBe(true);
		});

		it("does not reroute to the fallback chain when aborted during retry backoff", async () => {
			const harness = await createHarness({
				models: [{ id: "primary" }, { id: "backup" }],
				settings: {
					retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
					errorFallback: { enabled: true, chain: ["faux/primary", "faux/backup"] },
				},
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: TRANSIENT_ERROR }),
				fauxAssistantMessage("should not run"),
			]);

			const retryStarted = waitForEvent(harness, "auto_retry_start");
			const promptPromise = harness.session.prompt("start");
			await retryStarted;
			await harness.session.abort();
			await promptPromise;

			expect(harness.eventsOfType("error_fallback")).toEqual([]);
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(harness.session.model?.id).toBe("primary");
			expect(harness.session.isIdle).toBe(true);
		});

		it("restores the pre-fallback model and preserves late custom messages when aborted during fallback preparation", async () => {
			let releaseModelSelect: () => void = () => {};
			const modelSelectGate = new Promise<void>((resolve) => {
				releaseModelSelect = resolve;
			});
			let enteredModelSelect: () => void = () => {};
			const inModelSelect = new Promise<void>((resolve) => {
				enteredModelSelect = resolve;
			});
			let extensionApi: ExtensionAPI | undefined;
			let gated = false;
			const harness = await createHarness({
				models: [{ id: "primary" }, { id: "backup" }],
				settings: {
					retry: { enabled: false },
					errorFallback: { enabled: true, sticky: true, chain: ["faux/primary", "faux/backup"] },
				},
				extensionFactories: [
					(pi) => {
						extensionApi = pi;
						pi.on("model_select", async () => {
							if (gated) return;
							gated = true;
							enteredModelSelect();
							await modelSelectGate;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: PROVIDER_DOWN_ERROR }),
				fauxAssistantMessage("should not run"),
			]);

			const promptPromise = harness.session.prompt("start");
			await inModelSelect;
			await harness.session.steer("user typed this");
			const abortPromise = harness.session.abort();
			extensionApi?.sendMessage(
				{ customType: "late-note", content: "late", display: false },
				{ deliverAs: "followUp" },
			);
			releaseModelSelect();
			await Promise.all([abortPromise, promptPromise]);

			expect(harness.getPendingResponseCount()).toBe(1);
			expect(harness.faux.state.callCount).toBe(1);
			expect(harness.session.getSteeringMessages()).toEqual(["user typed this"]);
			expect(harness.session.model?.id).toBe("primary");
			expect(harness.session.agent.hasQueuedMessages()).toBe(true);
			expect(customTypes(harness)).toEqual([]);
			expect(harness.session.isIdle).toBe(true);
		});

		it("keeps a later explicit model selection when abort interrupts fallback preparation", async () => {
			let releaseModelSelect: () => void = () => {};
			const modelSelectGate = new Promise<void>((resolve) => {
				releaseModelSelect = resolve;
			});
			let enteredModelSelect: () => void = () => {};
			const inModelSelect = new Promise<void>((resolve) => {
				enteredModelSelect = resolve;
			});
			let gated = false;
			const harness = await createHarness({
				models: [{ id: "primary" }, { id: "backup" }, { id: "user-choice" }],
				settings: {
					retry: { enabled: false },
					errorFallback: { enabled: true, sticky: true, chain: ["faux/primary", "faux/backup"] },
				},
				extensionFactories: [
					(pi) => {
						pi.on("model_select", async () => {
							if (gated) return;
							gated = true;
							enteredModelSelect();
							await modelSelectGate;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: PROVIDER_DOWN_ERROR })]);

			const promptPromise = harness.session.prompt("start");
			await inModelSelect;
			const abortPromise = harness.session.abort();
			await harness.session.setModel(harness.getModel("user-choice")!, { persist: false });
			releaseModelSelect();
			await Promise.all([abortPromise, promptPromise]);

			expect(harness.session.model?.id).toBe("user-choice");
		});
	});

	describe("host abort scope and commit boundaries", () => {
		const TRANSIENT_ERROR = "500: internal server error";
		const PROVIDER_DOWN_ERROR =
			'500: {"message":"litellm.APIConnectionError: <html><head><title>503 Service Temporarily Unavailable</title></head></html>"}';

		function gate(): { entered: Promise<void>; enter: () => void; wait: Promise<void>; release: () => void } {
			let enter: () => void = () => {};
			let release: () => void = () => {};
			const entered = new Promise<void>((resolve) => {
				enter = resolve;
			});
			const wait = new Promise<void>((resolve) => {
				release = resolve;
			});
			return { entered, enter, wait, release };
		}

		function persistedCustomTypes(harness: Harness): string[] {
			return harness.sessionManager
				.getEntries()
				.flatMap((entry) => (entry.type === "custom_message" ? [entry.customType] : []));
		}

		it("does not extend a host abort to a replacement run started from agent_settled", async () => {
			const messageEnd = gate();
			let gated = false;
			let replaced = false;
			const harness = await createHarness({
				settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 }, errorFallback: { enabled: false } },
				extensionFactories: [
					(pi) => {
						pi.on("message_end", async (event) => {
							if (gated || event.message.role !== "assistant") return;
							gated = true;
							messageEnd.enter();
							await messageEnd.wait;
						});
						pi.on("agent_settled", async () => {
							if (replaced) return;
							replaced = true;
							// A run started from agent_settled begins once the emission finishes; do not await it here.
							pi.sendUserMessage("replacement");
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("aborted run"),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: TRANSIENT_ERROR }),
				fauxAssistantMessage("replacement retried"),
			]);

			const promptPromise = harness.session.prompt("start");
			await messageEnd.entered;
			const abortPromise = harness.session.abort();
			messageEnd.release();
			await Promise.all([abortPromise, promptPromise]);
			await harness.session.waitForIdle();

			expect(getUserTexts(harness)).toEqual(["start", "replacement"]);
			expect(getAssistantTexts(harness)).toContain("replacement retried");
			expect(harness.getPendingResponseCount()).toBe(0);
		});

		it("delivers steering into a replacement run started from agent_settled", async () => {
			const messageEnd = gate();
			const replacementTool = gate();
			let gated = false;
			let replaced = false;
			const waitTool: AgentTool = {
				name: "wait",
				label: "Wait",
				description: "Wait for release",
				parameters: Type.Object({}),
				execute: async () => {
					replacementTool.enter();
					await replacementTool.wait;
					return { content: [{ type: "text", text: "released" }], details: {} };
				},
			};
			const harness = await createHarness({
				tools: [waitTool],
				extensionFactories: [
					(pi) => {
						pi.on("message_end", async (event) => {
							if (gated || event.message.role !== "assistant") return;
							gated = true;
							messageEnd.enter();
							await messageEnd.wait;
						});
						pi.on("agent_settled", async () => {
							if (replaced) return;
							replaced = true;
							// A run started from agent_settled begins once the emission finishes; do not await it here.
							pi.sendUserMessage("replacement");
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("aborted run"),
				fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("saw steering"),
			]);

			const promptPromise = harness.session.prompt("start");
			await messageEnd.entered;
			const abortPromise = harness.session.abort();
			messageEnd.release();
			await replacementTool.entered;
			await harness.session.steer("steer the replacement");
			replacementTool.release();
			await Promise.all([abortPromise, promptPromise]);
			await harness.session.waitForIdle();

			expect(getUserTexts(harness)).toEqual(["start", "replacement", "steer the replacement"]);
			expect(getAssistantTexts(harness)).toContain("saw steering");
			expect(harness.session.getSteeringMessages()).toEqual([]);
		});

		it("settles two concurrent host aborts without continuing the run", async () => {
			const { harness, waitForBackoff, releaseBackoff } = await createReissueHarness();
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("re-issued")]);

			const promptPromise = harness.session.prompt("start");
			await waitForBackoff;
			const first = harness.session.abort();
			const second = harness.session.abort();
			releaseBackoff();
			await Promise.all([first, second, promptPromise]);

			expect(harness.getPendingResponseCount()).toBe(1);
			expect(customTypes(harness)).toEqual([]);
			expect(harness.session.isIdle).toBe(true);

			harness.setResponses([fauxAssistantMessage("later")]);
			await harness.session.prompt("later");
			expect(getAssistantTexts(harness)).toContain("later");
		});

		it("restores the pre-fallback model when a host abort lands before the sticky fallback serves", async () => {
			const providerRequest = gate();
			let calls = 0;
			const harness = await createHarness({
				models: [{ id: "primary" }, { id: "backup" }],
				settings: {
					retry: { enabled: false },
					errorFallback: { enabled: true, sticky: true, chain: ["faux/primary", "faux/backup"] },
				},
				extensionFactories: [
					(pi) => {
						pi.on("context", async () => {
							calls++;
							if (calls !== 2) return undefined;
							providerRequest.enter();
							await providerRequest.wait;
							return undefined;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: PROVIDER_DOWN_ERROR }),
				fauxAssistantMessage("backup answer"),
			]);

			const promptPromise = harness.session.prompt("start");
			await providerRequest.entered;
			const abortPromise = harness.session.abort();
			providerRequest.release();
			await Promise.all([abortPromise, promptPromise]);

			expect(getAssistantTexts(harness)).not.toContain("backup answer");
			expect(harness.session.model?.id).toBe("primary");
			expect(
				harness.events.flatMap((event) =>
					event.type === "error_fallback" || event.type === "error_fallback_restored" ? [event.type] : [],
				),
			).toEqual(["error_fallback", "error_fallback_restored"]);
		});

		it("does not commit a sticky error rung whose stop response is a refusal", async () => {
			const providerRequest = gate();
			let calls = 0;
			const harness = await createHarness({
				models: [{ id: "primary" }, { id: "backup" }, { id: "refusal-backup" }],
				settings: {
					retry: { enabled: false },
					errorFallback: { enabled: true, sticky: true, chain: ["faux/primary", "faux/backup"] },
					refusalFallback: { enabled: true, sticky: false, chain: ["faux/backup", "faux/refusal-backup"] },
				},
				extensionFactories: [
					(pi) => {
						pi.on("context", async () => {
							if (++calls !== 3) return undefined;
							providerRequest.enter();
							await providerRequest.wait;
							return undefined;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: PROVIDER_DOWN_ERROR }),
				fauxAssistantMessage("declined", { refusal: { category: "synthetic", explanation: "declined" } }),
				fauxAssistantMessage("should not run"),
			]);
			const promptPromise = harness.session.prompt("start");
			await providerRequest.entered;
			const abortPromise = harness.session.abort();
			providerRequest.release();
			await Promise.all([abortPromise, promptPromise]);
			expect(harness.session.model?.id).toBe("primary");
			expect(getAssistantTexts(harness)).not.toContain("should not run");
		});

		it("keeps the sticky fallback model once it has served a response", async () => {
			const harness = await createHarness({
				models: [{ id: "primary" }, { id: "backup" }],
				settings: {
					retry: { enabled: false },
					errorFallback: { enabled: true, sticky: true, chain: ["faux/primary", "faux/backup"] },
				},
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: PROVIDER_DOWN_ERROR }),
				fauxAssistantMessage("backup answer"),
			]);

			await harness.session.prompt("start");

			expect(getAssistantTexts(harness)).toContain("backup answer");
			expect(harness.session.model?.id).toBe("backup");
			expect(harness.eventsOfType("error_fallback_restored")).toEqual([]);
		});

		it("drops a marked steer drained before a host abort if it never reached a provider request", async () => {
			const turnStart = gate();
			let turns = 0;
			let extensionApi: ExtensionAPI | undefined;
			const noteTool: AgentTool = {
				name: "note",
				label: "Note",
				description: "Queue a re-issue note",
				parameters: Type.Object({}),
				execute: async () => {
					extensionApi?.sendMessage(
						{ customType: "router-reissue", content: "re-issue", display: false },
						{ deliverAs: "steer", discardOnHostAbort: true },
					);
					return { content: [{ type: "text", text: "queued" }], details: {} };
				},
			};
			const harness = await createHarness({
				tools: [noteTool],
				extensionFactories: [
					(pi) => {
						extensionApi = pi;
						pi.on("turn_start", async () => {
							turns++;
							if (turns !== 2) return;
							turnStart.enter();
							await turnStart.wait;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("note", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("should not run"),
			]);

			const promptPromise = harness.session.prompt("start");
			await turnStart.entered;
			const abortPromise = harness.session.abort();
			turnStart.release();
			await Promise.all([abortPromise, promptPromise]);

			expect(customTypes(harness)).toEqual([]);
			expect(persistedCustomTypes(harness)).toEqual([]);
			expect(getAssistantTexts(harness)).not.toContain("should not run");
		});

		async function createMarkedSteerHarness(gateRequest: (pi: ExtensionAPI) => void): Promise<Harness> {
			let extensionApi: ExtensionAPI | undefined;
			const noteTool: AgentTool = {
				name: "note",
				label: "Note",
				description: "Queue a re-issue note",
				parameters: Type.Object({}),
				execute: async () => {
					extensionApi?.sendMessage(
						{ customType: "router-reissue", content: "re-issue", display: false },
						{ deliverAs: "steer", discardOnHostAbort: true },
					);
					return { content: [{ type: "text", text: "queued" }], details: {} };
				},
			};
			const harness = await createHarness({
				tools: [noteTool],
				extensionFactories: [
					(pi) => {
						extensionApi = pi;
						gateRequest(pi);
					},
				],
			});
			harnesses.push(harness);
			return harness;
		}

		function nextRequestTexts(harness: Harness, seen: string[][]): void {
			harness.appendResponses([
				(context) => {
					seen.push(
						context.messages.flatMap((message) =>
							message.role !== "user"
								? []
								: typeof message.content === "string"
									? [message.content]
									: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
						),
					);
					return fauxAssistantMessage("next answer");
				},
			]);
		}

		it("drops a marked steer when the host abort lands in the context hook before dispatch", async () => {
			const contextHook = gate();
			let calls = 0;
			const harness = await createMarkedSteerHarness((pi) => {
				pi.on("context", async () => {
					if (++calls !== 2) return undefined;
					contextHook.enter();
					await contextHook.wait;
					return undefined;
				});
			});
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("note", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("should not run"),
			]);

			const promptPromise = harness.session.prompt("start");
			await contextHook.entered;
			const abortPromise = harness.session.abort();
			contextHook.release();
			await Promise.all([abortPromise, promptPromise]);

			expect(customTypes(harness)).toEqual([]);
			expect(persistedCustomTypes(harness)).toEqual([]);
			const seen: string[][] = [];
			nextRequestTexts(harness, seen);
			await harness.session.prompt("next");
			expect(seen).toEqual([["start", "next"]]);
		});

		it("drops a marked steer when the host abort lands during API key lookup before dispatch", async () => {
			const keyLookup = gate();
			const harness = await createMarkedSteerHarness(() => {});
			const getApiKey = harness.session.agent.getApiKey;
			let lookups = 0;
			harness.session.agent.getApiKey = async (provider) => {
				if (++lookups === 2) {
					keyLookup.enter();
					await keyLookup.wait;
				}
				return getApiKey?.(provider);
			};
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("note", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("should not run"),
			]);

			const promptPromise = harness.session.prompt("start");
			await keyLookup.entered;
			const abortPromise = harness.session.abort();
			keyLookup.release();
			await Promise.all([abortPromise, promptPromise]);

			expect(customTypes(harness)).toEqual([]);
			expect(persistedCustomTypes(harness)).toEqual([]);
			const seen: string[][] = [];
			nextRequestTexts(harness, seen);
			await harness.session.prompt("next");
			expect(seen).toEqual([["start", "next"]]);
		});

		it("keeps a marked steer that was dispatched with a provider request before the host abort", async () => {
			const provider = gate();
			const harness = await createMarkedSteerHarness(() => {});
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("note", {})], { stopReason: "toolUse" }),
				async () => {
					provider.enter();
					await provider.wait;
					return fauxAssistantMessage("should not run");
				},
			]);

			const promptPromise = harness.session.prompt("start");
			await provider.entered;
			const abortPromise = harness.session.abort();
			provider.release();
			await Promise.all([abortPromise, promptPromise]);

			expect(getAssistantTexts(harness)).not.toContain("should not run");
			expect(customTypes(harness)).toEqual(["router-reissue"]);
			expect(persistedCustomTypes(harness)).toEqual(["router-reissue"]);
			const seen: string[][] = [];
			nextRequestTexts(harness, seen);
			await harness.session.prompt("next");
			expect(seen).toEqual([["start", "re-issue", "next"]]);
		});

		it("keeps an unmarked triggerTurn steer queued as steering across a host abort", async () => {
			const messageEnd = gate();
			let gated = false;
			let extensionApi: ExtensionAPI | undefined;
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						extensionApi = pi;
						pi.on("message_end", async (event) => {
							if (gated || event.message.role !== "assistant") return;
							gated = true;
							messageEnd.enter();
							await messageEnd.wait;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("first"),
				fauxAssistantMessage("next answer"),
				fauxAssistantMessage("steer answer"),
			]);

			const promptPromise = harness.session.prompt("start");
			await messageEnd.entered;
			const abortPromise = harness.session.abort();
			extensionApi?.sendMessage(
				{ customType: "subagent-result", content: "result", display: false },
				{ deliverAs: "steer", triggerTurn: true },
			);
			messageEnd.release();
			await Promise.all([abortPromise, promptPromise]);

			expect(harness.session.agent.hasQueuedMessages()).toBe(true);
			expect(harness.getPendingResponseCount()).toBe(2);

			await harness.session.prompt("next");
			const order = harness.session.messages.flatMap((message) =>
				message.role === "custom" ? [message.customType] : message.role === "user" ? [getMessageText(message)] : [],
			);
			expect(order).toEqual(["start", "next", "subagent-result"]);
		});

		it("discards a marked context-only message buffered during a run when the host aborts before turn_end", async () => {
			const messageEnd = gate();
			let gated = false;
			let extensionApi: ExtensionAPI | undefined;
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						extensionApi = pi;
						pi.on("message_end", async (event) => {
							if (gated || event.message.role !== "assistant") return;
							gated = true;
							messageEnd.enter();
							await messageEnd.wait;
						});
					},
				],
			});
			harnesses.push(harness);
			let nextContext: string[] = [];
			harness.setResponses([
				fauxAssistantMessage("first"),
				(context) => {
					nextContext = context.messages.flatMap((message) =>
						message.role === "user" && typeof message.content !== "string"
							? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
							: message.role === "user" && typeof message.content === "string"
								? [message.content]
								: [],
					);
					return fauxAssistantMessage("next answer");
				},
			]);

			const promptPromise = harness.session.prompt("start");
			await messageEnd.entered;
			extensionApi?.sendMessage(
				{ customType: "router-note", content: "marked note", display: false },
				{ triggerTurn: false, discardOnHostAbort: true },
			);
			extensionApi?.sendMessage(
				{ customType: "plain-note", content: "plain note", display: false },
				{ triggerTurn: false },
			);
			const abortPromise = harness.session.abort();
			messageEnd.release();
			await Promise.all([abortPromise, promptPromise]);

			expect(customTypes(harness)).toEqual(["plain-note"]);
			await harness.session.prompt("next");
			expect(nextContext).not.toContain("marked note");
			expect(nextContext).toContain("plain note");
		});

		it("discards a marked triggerTurn message queued during idle compaction on host abort", async () => {
			const compaction = gate();
			let extensionApi: ExtensionAPI | undefined;
			const harness = await createHarness({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						extensionApi = pi;
						pi.on("session_before_compact", async (event) => {
							compaction.enter();
							await compaction.wait;
							return {
								compaction: {
									summary: "summary",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
									details: {},
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("one"),
				fauxAssistantMessage("two"),
				fauxAssistantMessage("re-issued"),
			]);
			await harness.session.prompt("one");
			await harness.session.prompt("two");

			const compactPromise = harness.session.compact();
			await compaction.entered;
			extensionApi?.sendMessage(
				{ customType: "router-reissue", content: "re-issue", display: false },
				{ triggerTurn: true, discardOnHostAbort: true },
			);
			// abort() also cancels the compaction and waits for it, so release the hook first.
			const abortPromise = harness.session.abort();
			compaction.release();
			await abortPromise;
			await compactPromise.catch(() => {});
			await harness.session.waitForIdle();

			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			expect(getAssistantTexts(harness)).not.toContain("re-issued");
			expect(harness.getPendingResponseCount()).toBe(1);
		});
	});
});
