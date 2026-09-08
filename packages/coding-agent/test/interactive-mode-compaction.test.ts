import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, test, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

describe("InteractiveMode compaction events", () => {
	test("keeps the transcript intact and appends the compaction summary card", async () => {
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			autoCompactionEscapeHandler: undefined as (() => void) | undefined,
			autoCompactionLoader: undefined,
			defaultEditor: {},
			statusContainer: { clear: vi.fn() },
			chatContainer: { clear: vi.fn() },
			rebuildChatFromMessages: vi.fn(),
			addMessageToChat: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
			clearStatusIndicator: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			settingsManager: { getShowTerminalProgress: () => false },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};

		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: {
				type: "compaction_end";
				reason: "manual" | "threshold" | "overflow";
				result: { tokensBefore: number; summary: string } | undefined;
				aborted: boolean;
				willRetry: boolean;
				contextWindowStarted?: boolean;
				pendingMessages?: AgentMessage[];
				errorMessage?: string;
			},
		) => Promise<void>;

		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "manual",
			result: {
				tokensBefore: 123,
				summary: "summary",
			},
			aborted: false,
			willRetry: false,
		});

		// Compaction rewrites model context, never the visible history: the
		// scrollback must survive and only the summary card gets appended.
		expect(fakeThis.chatContainer.clear).not.toHaveBeenCalled();
		expect(fakeThis.rebuildChatFromMessages).not.toHaveBeenCalled();
		expect(fakeThis.addMessageToChat).toHaveBeenCalledTimes(1);
		expect(fakeThis.addMessageToChat).toHaveBeenCalledWith(
			expect.objectContaining({
				role: "compactionSummary",
				tokensBefore: 123,
				summary: "summary",
			}),
		);
		expect(fakeThis.showStatus).toHaveBeenCalledTimes(1);
		expect(fakeThis.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });

		const pending: AgentMessage = { role: "user", content: "newly submitted request", timestamp: 1 };
		vi.clearAllMocks();
		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "threshold",
			result: { tokensBefore: 123, summary: "summary" },
			aborted: false,
			willRetry: false,
			pendingMessages: [pending],
		});
		expect(fakeThis.addMessageToChat.mock.calls.map(([message]) => message)).toEqual([
			expect.objectContaining({ role: "compactionSummary" }),
			pending,
		]);

		vi.clearAllMocks();
		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "threshold",
			result: undefined,
			aborted: true,
			willRetry: false,
			contextWindowStarted: true,
			pendingMessages: [pending],
		});
		// The context-window marker is already delivered through normal message events;
		// compaction_end only appends provider-bound input that has not rendered yet.
		expect(fakeThis.chatContainer.clear).not.toHaveBeenCalled();
		expect(fakeThis.addMessageToChat).toHaveBeenCalledExactlyOnceWith(pending);
	});

	test("renders a prune as a quiet status line, never a compaction card", async () => {
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			autoCompactionEscapeHandler: undefined as (() => void) | undefined,
			autoCompactionLoader: undefined,
			defaultEditor: {},
			statusContainer: { clear: vi.fn() },
			chatContainer: { clear: vi.fn() },
			rebuildChatFromMessages: vi.fn(),
			addMessageToChat: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
			clearStatusIndicator: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			settingsManager: { getShowTerminalProgress: () => false },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};

		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: unknown,
		) => Promise<void>;

		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "threshold",
			result: {
				tokensBefore: 180_000,
				estimatedTokensAfter: 95_000,
				summary: "Elided older tool outputs",
				firstKeptEntryId: "x",
			},
			aborted: false,
			willRetry: false,
			prune: true,
		});

		expect(fakeThis.addMessageToChat).not.toHaveBeenCalled();
		expect(fakeThis.chatContainer.clear).not.toHaveBeenCalled();
		expect(fakeThis.showStatus).toHaveBeenCalledTimes(1);
		expect(String(fakeThis.showStatus.mock.calls[0][0])).toContain("Pruned old tool output");
	});

	test("preserves steering behavior when flushing into an active agent run", async () => {
		const fakeThis = {
			compactionQueuedMessages: [{ text: "change direction", mode: "steer" as const }],
			session: {
				clearQueue: vi.fn(),
				prompt: vi.fn().mockResolvedValue(undefined),
				steer: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
			},
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
		};

		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: false });

		expect(fakeThis.session.prompt).toHaveBeenCalledWith("change direction", { streamingBehavior: "steer" });
		expect(fakeThis.compactionQueuedMessages).toEqual([]);
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});
});
