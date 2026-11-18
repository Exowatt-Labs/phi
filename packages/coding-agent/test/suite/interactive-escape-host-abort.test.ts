import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "./harness.ts";

/** Transient (retryable) but not provider-down: retry runs first, then the fallback ladder. */
const TRANSIENT_ERROR = "500: internal server error";
/** Provider-down: rerouted to the fallback chain immediately, no same-model retry. */
const PROVIDER_DOWN_ERROR =
	'500: {"message":"litellm.APIConnectionError: <html><head><title>503 Service Temporarily Unavailable</title></head></html>"}';

type EscapeTarget = {
	pressEscape(): void;
	editorText(): string;
};

/**
 * Drives the real InteractiveMode key and retry-event handlers against a faux-backed session.
 * Only rendering surfaces are replaced; the Escape callbacks and queue restore are production code.
 */
function bindInteractiveEscape(harness: Harness): EscapeTarget {
	let text = "";
	const defaultEditor: { onEscape?: () => void; onAction(): void } = { onAction: () => {} };
	const mode = Object.assign(Object.create(InteractiveMode.prototype), {
		runtimeHost: { session: harness.session },
		defaultEditor,
		editor: {
			getText: () => text,
			setText: (value: string) => {
				text = value;
			},
		},
		ui: { requestRender: () => {}, terminal: { setProgress: () => {} } },
		footer: { invalidate: () => {} },
		programStatus: { handleEvent: () => {} },
		isInitialized: true,
		isBashMode: false,
		compactionQueuedMessages: [],
		pendingMessagesContainer: { clear: () => {}, addChild: () => {} },
		getAppKeyDisplay: () => "alt+up",
		showStatusIndicator: (indicator: { dispose(): void }) => indicator.dispose(),
		clearStatusIndicator: () => {},
		showError: () => {},
	}) as { setupKeyHandlers(): void; handleEvent(event: AgentSessionEvent): Promise<void> };
	mode.setupKeyHandlers();
	harness.session.subscribe((event) => {
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end") void mode.handleEvent(event);
	});
	return {
		pressEscape: () => defaultEditor.onEscape?.(),
		editorText: () => text,
	};
}

function waitForEvent(harness: Harness, type: AgentSessionEvent["type"]): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === type) {
				unsubscribe();
				resolve();
			}
		});
	});
}

describe("InteractiveMode Escape is a host abort", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("Escape during retry backoff does not reroute to the fallback chain", async () => {
		initTheme("dark");
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }],
			settings: {
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
				errorFallback: { enabled: true, chain: ["faux/primary", "faux/backup"] },
			},
		});
		harnesses.push(harness);
		const tui = bindInteractiveEscape(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: TRANSIENT_ERROR }),
			fauxAssistantMessage("should not run"),
		]);

		const retryStarted = waitForEvent(harness, "auto_retry_start");
		const promptPromise = harness.session.prompt("start");
		await retryStarted;
		tui.pressEscape();
		await promptPromise;
		await harness.session.waitForIdle();

		expect(harness.eventsOfType("error_fallback")).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.model?.id).toBe("primary");
		expect(harness.session.isIdle).toBe(true);
	});

	it("Escape while streaming stops fallback after the turn and restores queued input to the editor", async () => {
		initTheme("dark");
		let releaseMessageEnd: () => void = () => {};
		const messageEndGate = new Promise<void>((resolve) => {
			releaseMessageEnd = resolve;
		});
		let enteredMessageEnd: () => void = () => {};
		const inMessageEnd = new Promise<void>((resolve) => {
			enteredMessageEnd = resolve;
		});
		let gated = false;
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }],
			settings: {
				retry: { enabled: false },
				errorFallback: { enabled: true, chain: ["faux/primary", "faux/backup"] },
			},
			extensionFactories: [
				(pi) => {
					pi.on("message_end", async (event) => {
						if (gated || event.message.role !== "assistant") return undefined;
						gated = true;
						enteredMessageEnd();
						await messageEndGate;
						return { message: { ...event.message, stopReason: "error", errorMessage: PROVIDER_DOWN_ERROR } };
					});
				},
			],
		});
		harnesses.push(harness);
		const tui = bindInteractiveEscape(harness);
		harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("should not run")]);

		const promptPromise = harness.session.prompt("start");
		await inMessageEnd;
		await harness.session.steer("user typed this");
		tui.pressEscape();
		releaseMessageEnd();
		await promptPromise;
		await harness.session.waitForIdle();

		expect(harness.eventsOfType("error_fallback")).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.model?.id).toBe("primary");
		expect(tui.editorText()).toBe("user typed this");
		expect(harness.session.getSteeringMessages()).toEqual([]);
	});
});
