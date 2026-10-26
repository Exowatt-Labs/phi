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

	describe("refusal rung followed by an error reroute", () => {
		const DOWN = "503: Service Temporarily Unavailable";
		const models = [{ id: "primary" }, { id: "backup" }, { id: "third" }, { id: "user-choice" }];
		function ladder(errorSticky: boolean) {
			return {
				retry: { enabled: false },
				refusalFallback: { enabled: true, sticky: true, chain: ["faux/primary", "faux/backup"] },
				errorFallback: { enabled: true, sticky: errorSticky, chain: ["faux/backup", "faux/third"] },
			};
		}
		function restores(harness: Harness): string[] {
			return harness.events.flatMap((event) =>
				event.type === "refusal_fallback_restored" || event.type === "error_fallback_restored"
					? [`${event.type}:${event.to}`]
					: [],
			);
		}
		async function abortBeforeThirdAnswers(
			errorSticky: boolean,
			beforeRelease?: (harness: Harness) => Promise<void>,
		) {
			const context = gate();
			let requests = 0;
			const harness = await createHarness({
				models,
				settings: ladder(errorSticky),
				extensionFactories: [
					(pi) => {
						pi.on("context", async () => {
							if (++requests !== 3) return;
							context.enter();
							await context.wait;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([
				refusal,
				fauxAssistantMessage("", { stopReason: "error", errorMessage: DOWN }),
				fauxAssistantMessage("should not run"),
			]);

			const promptPromise = harness.session.prompt("start");
			await context.entered;
			expect(harness.session.model?.id).toBe("third");
			const abortPromise = harness.session.abort();
			await beforeRelease?.(harness);
			context.release();
			await Promise.all([abortPromise, promptPromise]);
			expect(getAssistantTexts(harness)).not.toContain("should not run");
			return harness;
		}

		for (const errorSticky of [false, true]) {
			it(`restores the pre-run model, not the unserved refusal rung, on host abort (error sticky ${errorSticky})`, async () => {
				const harness = await abortBeforeThirdAnswers(errorSticky);

				expect(harness.session.model?.id).toBe("primary");
				expect(restores(harness)).toEqual(["refusal_fallback_restored:faux/primary"]);
				expect(modelChanges(harness)).toEqual(["backup", "third", "primary"]);
			});

			it(`keeps an explicit selection made while that abort settles (error sticky ${errorSticky})`, async () => {
				const harness = await abortBeforeThirdAnswers(errorSticky, async (h) => {
					await h.session.setModel(h.getModel("user-choice")!, { persist: false });
				});

				expect(harness.session.model?.id).toBe("user-choice");
				expect(restores(harness)).toEqual([]);
			});
		}

		for (const explicitSelection of [false, true]) {
			it(`rechecks host abort during final restoration without overwriting an explicit selection (${explicitSelection})`, async () => {
				const modelSelect = gate();
				let selections = 0;
				const harness = await createHarness({
					models,
					settings: ladder(false),
					extensionFactories: [
						(pi) => {
							pi.on("model_select", async () => {
								if (++selections !== 3) return;
								modelSelect.enter();
								await modelSelect.wait;
							});
						},
					],
				});
				harnesses.push(harness);
				harness.setResponses([
					refusal,
					fauxAssistantMessage("", { stopReason: "error", errorMessage: DOWN }),
					fauxAssistantMessage("", { stopReason: "error", errorMessage: DOWN }),
				]);
				let settledModel: string | undefined;
				harness.session.subscribe((event) => {
					if (event.type === "agent_settled") settledModel = harness.session.model?.id;
				});

				const promptPromise = harness.session.prompt("start");
				await modelSelect.entered;
				expect(harness.session.model?.id).toBe("backup");
				expect(harness.session.isStreaming).toBe(true);
				expect(harness.faux.state.callCount).toBe(3);
				const abortPromise = harness.session.abort();
				if (explicitSelection) {
					await harness.session.setModel(harness.getModel("user-choice")!, { persist: false });
				}
				modelSelect.release();
				await Promise.all([abortPromise, promptPromise]);

				const expectedModel = explicitSelection ? "user-choice" : "primary";
				expect(harness.session.model?.id).toBe(expectedModel);
				expect(settledModel).toBe(expectedModel);
				expect(restores(harness)).toEqual([
					"error_fallback_restored:faux/backup",
					...(explicitSelection ? [] : ["refusal_fallback_restored:faux/primary"]),
				]);
				expect(modelChanges(harness)).toEqual(["backup", "third", "backup", expectedModel]);
				expect(harness.session.isIdle).toBe(true);
			});
		}

		it("keeps the committed refusal rung as the non-sticky error restore target once third answers", async () => {
			const harness = await createHarness({ models, settings: ladder(false) });
			harnesses.push(harness);
			harness.setResponses([
				refusal,
				fauxAssistantMessage("", { stopReason: "error", errorMessage: DOWN }),
				fauxAssistantMessage("third answer"),
			]);

			await harness.session.prompt("start");

			expect(getAssistantTexts(harness)).toContain("third answer");
			expect(harness.session.model?.id).toBe("backup");
			expect(restores(harness)).toEqual(["error_fallback_restored:faux/backup"]);
		});

		it("returns to the pre-run model when both ladders are non-sticky", async () => {
			const settings = ladder(false);
			const harness = await createHarness({
				models,
				settings: { ...settings, refusalFallback: { ...settings.refusalFallback, sticky: false } },
			});
			harnesses.push(harness);
			harness.setResponses([
				refusal,
				fauxAssistantMessage("", { stopReason: "error", errorMessage: DOWN }),
				fauxAssistantMessage("third answer"),
			]);

			await harness.session.prompt("start");

			expect(getAssistantTexts(harness)).toContain("third answer");
			expect(harness.session.model?.id).toBe("primary");
			expect(restores(harness)).toEqual(["refusal_fallback_restored:faux/primary"]);
		});

		it("keeps both committed sticky rungs once third answers", async () => {
			const harness = await createHarness({ models, settings: ladder(true) });
			harnesses.push(harness);
			harness.setResponses([
				refusal,
				fauxAssistantMessage("", { stopReason: "error", errorMessage: DOWN }),
				fauxAssistantMessage("third answer"),
			]);

			await harness.session.prompt("start");

			expect(harness.session.model?.id).toBe("third");
			expect(restores(harness)).toEqual([]);
		});
	});

	for (const stickyLadder of ["refusal", "error"] as const) {
		it(`does not leak a sticky ${stickyLadder} rollback after a restoration write fails`, async () => {
			const provider = gate();
			const down = fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "503: Service Temporarily Unavailable",
			});
			const stickyRefusal = stickyLadder === "refusal";
			const harness = await createHarness({
				models: [{ id: "primary" }, { id: "backup" }, { id: "third" }],
				settings: {
					retry: { enabled: false },
					refusalFallback: {
						enabled: true,
						sticky: stickyRefusal,
						chain: stickyRefusal ? ["faux/primary", "faux/backup"] : ["faux/backup", "faux/third"],
					},
					errorFallback: {
						enabled: true,
						sticky: !stickyRefusal,
						chain: stickyRefusal ? ["faux/backup", "faux/third"] : ["faux/primary", "faux/backup"],
					},
				},
			});
			harnesses.push(harness);
			harness.setResponses([
				stickyRefusal ? refusal : down,
				stickyRefusal ? down : refusal,
				stickyRefusal ? down : refusal,
				async () => {
					provider.enter();
					await provider.wait;
					return fauxAssistantMessage("should not answer");
				},
			]);
			const appendModelChange = harness.sessionManager.appendModelChange.bind(harness.sessionManager);
			const writeError = new Error("restoration write failed");
			let changes = 0;
			vi.spyOn(harness.sessionManager, "appendModelChange").mockImplementation((provider, modelId) => {
				if (++changes === 3) throw writeError;
				return appendModelChange(provider, modelId);
			});

			await expect(harness.session.prompt("start")).rejects.toBe(writeError);

			expect(harness.session.isIdle).toBe(true);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
			expect(harness.session.model?.id).toBe("backup");
			const laterPrompt = harness.session.prompt("later");
			await provider.entered;
			const abort = harness.session.abort();
			provider.release();
			await Promise.all([laterPrompt, abort]);

			expect(harness.session.model?.id).toBe("backup");
			expect(modelChanges(harness)).toEqual(["backup", "third"]);
			expect(harness.eventsOfType("refusal_fallback_restored")).toEqual([]);
			expect(harness.eventsOfType("error_fallback_restored")).toEqual([]);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(2);
			expect(harness.faux.state.callCount).toBe(4);
			expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			expect(harness.session.isIdle).toBe(true);
		});
	}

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
