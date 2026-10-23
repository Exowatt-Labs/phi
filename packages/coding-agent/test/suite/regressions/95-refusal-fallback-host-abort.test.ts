import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from "../harness.ts";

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

// Synthetic refusal metadata; the faux provider runs the real session lifecycle offline.
const refusal = fauxAssistantMessage("", {
	stopReason: "error",
	errorMessage: "The model's safety classifier declined this request.",
	refusal: { category: "synthetic", explanation: "declined" },
});
const settings = {
	retry: { enabled: false },
	errorFallback: { enabled: false },
	refusalFallback: { enabled: true, sticky: true, chain: ["faux/primary", "faux/backup"] },
};

function modelChanges(harness: Harness): string[] {
	return harness.sessionManager
		.getEntries()
		.flatMap((entry) => (entry.type === "model_change" ? [entry.modelId] : []));
}

describe("sticky refusal fallback host abort", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("does not mutate the model or declined transcript after abort during chain resolution", async () => {
		const auth = gate();
		const harness = await createHarness({ models: [{ id: "primary" }, { id: "backup" }], settings });
		harnesses.push(harness);
		harness.setResponses([refusal, fauxAssistantMessage("should not run")]);
		const checkAuth = harness.session.modelRuntime.checkAuth.bind(harness.session.modelRuntime);
		let gated = false;
		vi.spyOn(harness.session.modelRuntime, "checkAuth").mockImplementation(async (provider) => {
			if (!gated) {
				gated = true;
				auth.enter();
				await auth.wait;
			}
			return checkAuth(provider);
		});

		const promptPromise = harness.session.prompt("start");
		await auth.entered;
		const abortPromise = harness.session.abort();
		auth.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(harness.session.model?.id).toBe("primary");
		expect(modelChanges(harness)).toEqual([]);
		expect(harness.eventsOfType("refusal_fallback")).toEqual([]);
		expect(harness.eventsOfType("refusal_fallback_exhausted")).toEqual([]);
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", refusal: refusal.refusal });
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.isIdle).toBe(true);
	});

	it("restores an unserved sticky rung when abort interrupts the awaited model_select handler", async () => {
		const modelSelect = gate();
		let gated = false;
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }],
			settings,
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async () => {
						if (gated) return;
						gated = true;
						modelSelect.enter();
						await modelSelect.wait;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([refusal, fauxAssistantMessage("should not run")]);

		const promptPromise = harness.session.prompt("start");
		await modelSelect.entered;
		expect(harness.session.model?.id).toBe("backup");
		await harness.session.steer("user typed this");
		const abortPromise = harness.session.abort();
		modelSelect.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(harness.session.model?.id).toBe("primary");
		expect(modelChanges(harness)).toEqual(["backup", "primary"]);
		expect(harness.eventsOfType("refusal_fallback")).toEqual([]);
		expect(harness.eventsOfType("refusal_fallback_restored")).toEqual([
			{ type: "refusal_fallback_restored", to: "faux/primary" },
		]);
		expect(harness.session.getSteeringMessages()).toEqual(["user typed this"]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.isIdle).toBe(true);
	});

	it("restores an unserved sticky rung when abort interrupts replay request preparation", async () => {
		const context = gate();
		let requests = 0;
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }],
			settings,
			extensionFactories: [
				(pi) => {
					pi.on("context", async () => {
						if (++requests !== 2) return;
						context.enter();
						await context.wait;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([refusal, fauxAssistantMessage("should not run")]);

		const promptPromise = harness.session.prompt("start");
		await context.entered;
		const abortPromise = harness.session.abort();
		context.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(harness.session.model?.id).toBe("primary");
		expect(getAssistantTexts(harness)).not.toContain("should not run");
		expect(harness.eventsOfType("refusal_fallback")).toHaveLength(1);
		expect(harness.eventsOfType("refusal_fallback_restored")).toEqual([
			{ type: "refusal_fallback_restored", to: "faux/primary" },
		]);
	});

	it("does not overwrite an explicit model selection made while the abort settles", async () => {
		const modelSelect = gate();
		let gated = false;
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }, { id: "user-choice" }],
			settings,
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async () => {
						if (gated) return;
						gated = true;
						modelSelect.enter();
						await modelSelect.wait;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([refusal, fauxAssistantMessage("should not run")]);

		const promptPromise = harness.session.prompt("start");
		await modelSelect.entered;
		const abortPromise = harness.session.abort();
		await harness.session.setModel(harness.getModel("user-choice")!, { persist: false });
		modelSelect.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(harness.session.model?.id).toBe("user-choice");
		expect(modelChanges(harness)).toEqual(["backup", "user-choice"]);
		expect(harness.eventsOfType("refusal_fallback_restored")).toEqual([]);
	});

	it("keeps a successfully committed sticky rung when the host aborts later in that run", async () => {
		const turnEnd = gate();
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }],
			settings,
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", async (event) => {
						if (event.message.role !== "assistant" || event.message.model !== "backup") return;
						turnEnd.enter();
						await turnEnd.wait;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([refusal, fauxAssistantMessage("backup answer")]);

		const promptPromise = harness.session.prompt("start");
		await turnEnd.entered;
		const abortPromise = harness.session.abort();
		turnEnd.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(getAssistantTexts(harness)).toContain("backup answer");
		expect(harness.session.model?.id).toBe("backup");
		expect(modelChanges(harness)).toEqual(["backup"]);
		expect(harness.eventsOfType("refusal_fallback_restored")).toEqual([]);
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("restores before agent_settled and lets a replacement run commit its own sticky rung", async () => {
		const modelSelect = gate();
		let gated = false;
		let replaced = false;
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }],
			settings,
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async () => {
						if (gated) return;
						gated = true;
						modelSelect.enter();
						await modelSelect.wait;
					});
					pi.on("agent_settled", async () => {
						if (replaced) return;
						replaced = true;
						const started = new Promise<void>((resolve) => pi.on("agent_start", () => resolve()));
						pi.sendUserMessage("replacement");
						await started;
					});
				},
			],
		});
		harnesses.push(harness);
		const modelsUsed: string[] = [];
		harness.setResponses(
			[refusal, refusal, fauxAssistantMessage("replacement answer")].map(
				(response) => (_context, _options, _state, model) => {
					modelsUsed.push(model.id);
					return response;
				},
			),
		);

		const promptPromise = harness.session.prompt("start");
		await modelSelect.entered;
		const abortPromise = harness.session.abort();
		modelSelect.release();
		await Promise.all([abortPromise, promptPromise]);
		await harness.session.waitForIdle();

		expect(modelsUsed).toEqual(["primary", "primary", "backup"]);
		expect(getUserTexts(harness)).toEqual(["start", "replacement"]);
		expect(getAssistantTexts(harness)).toContain("replacement answer");
		expect(harness.session.model?.id).toBe("backup");
		expect(harness.eventsOfType("refusal_fallback")).toHaveLength(1);
		expect(harness.eventsOfType("refusal_fallback_restored")).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("keeps non-sticky error restoration separate from a committed sticky refusal rung", async () => {
		const turnEnd = gate();
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }, { id: "refusal-backup" }],
			settings: {
				retry: { enabled: false },
				errorFallback: { enabled: true, sticky: false, chain: ["faux/primary", "faux/backup"] },
				refusalFallback: { enabled: true, sticky: true, chain: ["faux/backup", "faux/refusal-backup"] },
			},
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", async (event) => {
						if (event.message.role !== "assistant" || event.message.model !== "refusal-backup") return;
						turnEnd.enter();
						await turnEnd.wait;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "503: Service Temporarily Unavailable" }),
			refusal,
			fauxAssistantMessage("refusal backup answer"),
		]);

		const promptPromise = harness.session.prompt("start");
		await turnEnd.entered;
		const abortPromise = harness.session.abort();
		turnEnd.release();
		await Promise.all([abortPromise, promptPromise]);

		expect(getAssistantTexts(harness)).toContain("refusal backup answer");
		expect(harness.session.model?.id).toBe("primary");
		expect(harness.eventsOfType("refusal_fallback_restored")).toEqual([]);
		expect(harness.eventsOfType("error_fallback_restored")).toHaveLength(1);
	});
});
