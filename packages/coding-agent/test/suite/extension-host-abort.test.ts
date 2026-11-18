import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionBridge } from "../../src/extensions/remote/bridge.ts";
import type { LinkLike } from "../../src/extensions/remote/link.ts";
import { createHarness, getAssistantTexts, type Harness } from "./harness.ts";

/**
 * The remote bridge relays the user's cancel from the phone through `ctx.abort({ host: true })`,
 * which must behave exactly like Esc / RPC `abort`: no retry, no fallback reroute, compaction
 * stopped. A router-style `ctx.abort()` stays call-only so its queued re-issue still runs.
 */

/** Transient (retryable) but not provider-down: retry runs first, then the fallback ladder. */
const TRANSIENT_ERROR = "500: internal server error";

function fakeLink(): LinkLike & { replies: string[] } {
	const replies: string[] = [];
	return {
		connected: true,
		replies,
		send(frame) {
			const f = frame as { t: string; re?: string };
			if (f.t === "reply" && f.re) replies.push(f.re);
		},
	};
}

/** Loads an extension that builds a real SessionBridge on the session's own extension context. */
function bridgeExtension(holder: { bridge?: SessionBridge; link?: ReturnType<typeof fakeLink> }) {
	return (pi: ExtensionAPI) => {
		const attach = (ctx: ExtensionContext) => {
			if (holder.bridge) return;
			holder.link = fakeLink();
			holder.bridge = new SessionBridge({ pi, ctx, link: holder.link, host: "test", shutdown: () => {} });
		};
		pi.on("agent_start", (_event, ctx) => attach(ctx));
		pi.on("session_before_compact", (_event, ctx) => attach(ctx));
	};
}

async function bridgeAbort(holder: { bridge?: SessionBridge; link?: ReturnType<typeof fakeLink> }): Promise<void> {
	const { bridge, link } = holder;
	if (!bridge || !link) throw new Error("bridge not attached");
	const id = `abort-${Math.random()}`;
	bridge.onFrame({ t: "req", id, op: "abort", args: {} } as never);
	await vi.waitFor(() => {
		if (!link.replies.includes(id)) throw new Error("no reply yet");
	});
}

describe("extension host abort (ctx.abort({ host: true }))", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("a remote bridge abort during retry backoff issues no further provider request", async () => {
		const holder: { bridge?: SessionBridge; link?: ReturnType<typeof fakeLink> } = {};
		const harness = await createHarness({
			models: [{ id: "primary" }, { id: "backup" }],
			settings: {
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
				errorFallback: { enabled: true, chain: ["faux/primary", "faux/backup"] },
			},
			extensionFactories: [bridgeExtension(holder)],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: TRANSIENT_ERROR }),
			fauxAssistantMessage("should not run"),
		]);

		const retryStarted = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "auto_retry_start") {
					unsubscribe();
					resolve();
				}
			});
		});
		const promptPromise = harness.session.prompt("start");
		await retryStarted;
		await bridgeAbort(holder);
		await promptPromise;
		await harness.session.waitForIdle();

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("error_fallback")).toEqual([]);
		expect(harness.session.model?.id).toBe("primary");
		expect(getAssistantTexts(harness)).not.toContain("should not run");
		expect(harness.session.isIdle).toBe(true);
	});

	it("a remote bridge abort during compaction stops it the way Esc does", async () => {
		const holder: { bridge?: SessionBridge; link?: ReturnType<typeof fakeLink> } = {};
		let compactionSignal: AbortSignal | undefined;
		let entered: () => void = () => {};
		const enteredCompaction = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: () => void = () => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				bridgeExtension(holder),
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						compactionSignal = event.signal;
						entered();
						await Promise.race([
							released,
							new Promise<void>((resolve) => event.signal.addEventListener("abort", () => resolve())),
						]);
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
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");

		const compactPromise = harness.session.compact();
		const compactOutcome = compactPromise.then(
			() => "completed",
			() => "aborted",
		);
		await enteredCompaction;
		expect(harness.session.isIdle).toBe(false);
		await bridgeAbort(holder);
		try {
			await vi.waitFor(() => expect(compactionSignal?.aborted).toBe(true), { timeout: 500 });
		} finally {
			release();
		}

		expect(await compactOutcome).toBe("aborted");
		expect(harness.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
		await harness.session.waitForIdle();
		expect(harness.session.isIdle).toBe(true);
	});

	it("a router-style ctx.abort() still preserves its queued re-issue", async () => {
		let releaseBackoff: () => void = () => {};
		const backoff = new Promise<void>((resolve) => {
			releaseBackoff = resolve;
		});
		let enteredBackoff: () => void = () => {};
		const waitForBackoff = new Promise<void>((resolve) => {
			enteredBackoff = resolve;
		});
		let fired = false;
		const holder: { bridge?: SessionBridge; link?: ReturnType<typeof fakeLink> } = {};
		const harness = await createHarness({
			extensionFactories: [
				bridgeExtension(holder),
				(pi) => {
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
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("stalled"), fauxAssistantMessage("re-issued")]);

		const promptPromise = harness.session.prompt("start");
		await waitForBackoff;
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		releaseBackoff();
		await promptPromise;

		expect(getAssistantTexts(harness)).toContain("re-issued");
		expect(harness.faux.state.callCount).toBe(2);
	});
});
