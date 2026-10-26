import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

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

async function queueNextTurnNotes(harness: Harness): Promise<void> {
	await harness.session.sendCustomMessage(
		{ customType: "discard-note", content: "drop this note", display: false },
		{ deliverAs: "nextTurn", discardOnHostAbort: true },
	);
	await harness.session.sendCustomMessage(
		{ customType: "keep-note", content: "keep this note", display: false },
		{ deliverAs: "nextTurn" },
	);
}

function customTypes(harness: Harness): string[] {
	return harness.session.messages.flatMap((message) => (message.role === "custom" ? [message.customType] : []));
}

function persistedCustomTypes(harness: Harness): string[] {
	return harness.sessionManager
		.getEntries()
		.flatMap((entry) => (entry.type === "custom_message" ? [entry.customType] : []));
}

function lifecycle(harness: Harness): string[] {
	return harness.events.flatMap((event) => {
		if (event.type === "message_update") return [];
		if (event.type === "message_start" || event.type === "message_end") {
			const message = event.message;
			const detail =
				message.role === "custom"
					? `:${message.customType}`
					: message.role === "assistant" && event.type === "message_end"
						? `:${message.stopReason}`
						: "";
			return [`${event.type}:${message.role}${detail}`];
		}
		if (event.type === "turn_end" && event.message.role === "assistant") {
			return [`turn_end:${event.message.stopReason}`];
		}
		if (event.type === "agent_end") return [`agent_end:willRetry=${event.willRetry}`];
		return [event.type];
	});
}

function expectedLifecycle(stopReason: "aborted" | "stop"): string[] {
	return [
		"agent_start",
		"turn_start",
		"message_start:user",
		"message_end:user",
		"message_start:custom:discard-note",
		"message_end:custom:discard-note",
		"message_start:custom:keep-note",
		"message_end:custom:keep-note",
		"message_start:assistant",
		`message_end:assistant:${stopReason}`,
		`turn_end:${stopReason}`,
		"agent_end:willRetry=false",
		"agent_settled",
	];
}

// Capture the real awaited lifecycle with synthetic nextTurn notes and an offline faux provider.
describe("nextTurn host-abort discard metadata", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("drops only the marked note after transfer when abort lands during awaited turn_start", async () => {
		const turnStart = gate();
		let gated = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("turn_start", async () => {
						if (gated) return;
						gated = true;
						turnStart.enter();
						await turnStart.wait;
					});
				},
			],
		});
		harnesses.push(harness);
		await queueNextTurnNotes(harness);
		let nextRequestUsers: string[] = [];
		harness.setResponses([
			fauxAssistantMessage("should not answer"),
			(context) => {
				nextRequestUsers = context.messages.filter((message) => message.role === "user").map(getMessageText);
				return fauxAssistantMessage("next answer");
			},
		]);

		const promptPromise = harness.session.prompt("start");
		await turnStart.entered;
		expect(lifecycle(harness)).toEqual(["agent_start"]);
		expect(persistedCustomTypes(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(0);
		const abortPromise = harness.session.abort();
		turnStart.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(lifecycle(harness)).toEqual(expectedLifecycle("aborted"));
		expect(customTypes(harness)).toEqual(["keep-note"]);
		expect(persistedCustomTypes(harness)).toEqual(["keep-note"]);
		expect(
			harness.sessionManager
				.buildSessionContext()
				.messages.flatMap((message) => (message.role === "custom" ? [message.customType] : [])),
		).toEqual(["keep-note"]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted", content: [] });
		expect(harness.session.isIdle).toBe(true);

		await harness.session.prompt("next");
		expect(nextRequestUsers).toEqual(["start", "keep this note", "next"]);
		expect(customTypes(harness)).toEqual(["keep-note"]);
		expect(persistedCustomTypes(harness)).toEqual(["keep-note"]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("admits marked and unmarked nextTurn notes once when no host abort occurs", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await queueNextTurnNotes(harness);
		const requestUsers: string[][] = [];
		harness.setResponses(
			["answer", "next answer"].map((answer) => (context) => {
				requestUsers.push(context.messages.filter((message) => message.role === "user").map(getMessageText));
				return fauxAssistantMessage(answer);
			}),
		);

		await harness.session.prompt("start");

		expect(lifecycle(harness)).toEqual(expectedLifecycle("stop"));
		expect(requestUsers).toEqual([["start", "drop this note", "keep this note"]]);
		expect(customTypes(harness)).toEqual(["discard-note", "keep-note"]);
		expect(persistedCustomTypes(harness)).toEqual(["discard-note", "keep-note"]);
		expect(harness.faux.state.callCount).toBe(1);

		await harness.session.prompt("next");
		expect(requestUsers).toEqual([
			["start", "drop this note", "keep this note"],
			["start", "drop this note", "keep this note", "next"],
		]);
		expect(customTypes(harness)).toEqual(["discard-note", "keep-note"]);
		expect(persistedCustomTypes(harness)).toEqual(["discard-note", "keep-note"]);
	});

	it("drops only the marked nextTurn note when abort lands in the context hook before dispatch", async () => {
		const context = gate();
		let gated = false;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("context", async () => {
						if (gated) return;
						gated = true;
						context.enter();
						await context.wait;
					});
				},
			],
		});
		harnesses.push(harness);
		await queueNextTurnNotes(harness);
		let nextRequestUsers: string[] = [];
		harness.setResponses([
			fauxAssistantMessage("should not run"),
			(context) => {
				nextRequestUsers = context.messages.filter((message) => message.role === "user").map(getMessageText);
				return fauxAssistantMessage("next answer");
			},
		]);

		const promptPromise = harness.session.prompt("start");
		await context.entered;
		expect(persistedCustomTypes(harness)).toEqual([]);
		const abortPromise = harness.session.abort();
		context.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(lifecycle(harness)).toEqual(expectedLifecycle("aborted"));
		expect(customTypes(harness)).toEqual(["keep-note"]);
		expect(persistedCustomTypes(harness)).toEqual(["keep-note"]);

		await harness.session.prompt("next");
		expect(nextRequestUsers).toEqual(["start", "keep this note", "next"]);
		expect(persistedCustomTypes(harness)).toEqual(["keep-note"]);
	});

	it("keeps a dispatched marked note when streamFunction is replaced after construction", async () => {
		const provider = gate();
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.agent.streamFunction = (model, context, options) => streamSimple(model, context, options);
		await queueNextTurnNotes(harness);
		let requestUsers: string[] = [];
		harness.setResponses([
			async (context) => {
				requestUsers = context.messages.filter((message) => message.role === "user").map(getMessageText);
				provider.enter();
				await provider.wait;
				return fauxAssistantMessage("should not run");
			},
		]);

		const promptPromise = harness.session.prompt("start");
		await provider.entered;
		const persistedAtDispatch = persistedCustomTypes(harness);
		const abortPromise = harness.session.abort();
		provider.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(requestUsers).toEqual(["start", "drop this note", "keep this note"]);
		expect(persistedCustomTypes(harness)).toEqual(["discard-note", "keep-note"]);
		expect(persistedAtDispatch).toEqual(["discard-note", "keep-note"]);
		expect(customTypes(harness)).toEqual(["discard-note", "keep-note"]);
		expect(lifecycle(harness)).toEqual(expectedLifecycle("aborted"));
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("dispatches through the default when streamFunction is undefined", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		Object.assign(harness.session.agent, { streamFunction: undefined });
		await queueNextTurnNotes(harness);
		harness.setResponses([fauxAssistantMessage("default answer")]);

		await harness.session.prompt("start");

		expect(harness.session.state.errorMessage).toBeUndefined();
		expect(harness.session.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "default answer" }],
		});
		expect(harness.faux.state.callCount).toBe(1);
		expect(persistedCustomTypes(harness)).toEqual(["discard-note", "keep-note"]);
		expect(lifecycle(harness)).toEqual(expectedLifecycle("stop"));
	});

	it("requires provider auth when a saved default streamFunction is restored", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		const original = harness.session.agent.streamFunction;
		harness.session.agent.streamFunction = (model, context, options) => streamSimple(model, context, options);
		harness.session.agent.streamFunction = original;

		await expect(harness.session.compact()).rejects.toThrow(`No API key found for ${harness.getModel().provider}.`);
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("requires provider auth when streamFunction is undefined", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		Object.assign(harness.session.agent, { streamFunction: undefined });

		await expect(harness.session.compact()).rejects.toThrow(`No API key found for ${harness.getModel().provider}.`);
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("keeps a marked nextTurn note once the provider request was dispatched", async () => {
		const provider = gate();
		const harness = await createHarness();
		harnesses.push(harness);
		await queueNextTurnNotes(harness);
		harness.setResponses([
			async () => {
				provider.enter();
				await provider.wait;
				return fauxAssistantMessage("should not run");
			},
		]);

		const promptPromise = harness.session.prompt("start");
		await provider.entered;
		expect(persistedCustomTypes(harness)).toEqual(["discard-note", "keep-note"]);
		const abortPromise = harness.session.abort();
		provider.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(lifecycle(harness)).toEqual(expectedLifecycle("aborted"));
		expect(customTypes(harness)).toEqual(["discard-note", "keep-note"]);
		expect(persistedCustomTypes(harness)).toEqual(["discard-note", "keep-note"]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(0);
	});
});
