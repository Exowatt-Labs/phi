import { Container } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { AGENT_CHANNEL_MESSAGE_TYPE } from "../src/core/agent-channel.ts";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

// phi agent channel (2026-12-19): agent-to-agent traffic never shows in the TUI chat or queue.

function method<T>(name: string): T {
	return Reflect.get(InteractiveMode.prototype, name) as T;
}

function custom(customType: string, content: string, display = true): CustomMessage {
	return { role: "custom", customType, content, display, details: { from: "overseer" }, timestamp: 1_000 };
}

function user(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1_000 };
}

/** The parts of InteractiveMode that chat and queue rendering touch. */
function fakeMode(queue: { steering?: string[]; followUp?: string[] } = {}) {
	const history: string[] = [];
	return {
		history,
		isInitialized: true,
		footer: { invalidate: vi.fn() },
		programStatus: { handleEvent: vi.fn() },
		chatContainer: new Container(),
		pendingMessagesContainer: new Container(),
		compactionQueuedMessages: [] as Array<{ text: string; mode: "steer" | "followUp" }>,
		pendingTools: new Map(),
		outputPad: 1,
		toolOutputExpanded: false,
		hideThinkingBlock: false,
		hiddenThinkingLabel: "Thinking...",
		getMarkdownThemeWithSettings: () => undefined,
		getMarkdownTransformers: () => [],
		getAppKeyDisplay: (action: string) => (action === "app.message.sendNow" ? "ctrl+enter" : "alt+up"),
		settingsManager: { getShowCacheMissNotices: () => false },
		sessionManager: { getEntries: () => [] },
		editor: { addToHistory: (text: string) => history.push(text) },
		session: {
			retryAttempt: 0,
			modelRuntime: undefined,
			extensionRunner: { getMessageRenderer: () => undefined },
			getSteeringMessages: () => queue.steering ?? [],
			getFollowUpMessages: () => queue.followUp ?? [],
		},
		ui: { requestRender: vi.fn() },
		updatePendingMessagesDisplay: vi.fn(),
		addMessageToChat: method("addMessageToChat"),
		getUserMessageText: method("getUserMessageText"),
		getAllQueuedMessages: method("getAllQueuedMessages"),
	};
}

type FakeMode = ReturnType<typeof fakeMode>;
const handleEvent = method<(this: FakeMode, event: AgentSessionEvent) => Promise<void>>("handleEvent");
const renderSessionItems =
	method<(this: FakeMode, items: unknown[], options?: { populateHistory?: boolean }) => void>("renderSessionItems");
const updatePendingMessagesDisplay = method<(this: FakeMode) => void>("updatePendingMessagesDisplay");

const LEGACY_TEXTS = [
	"[remote-overseer] 3 remote thread updates",
	"[overseer api (0123abcd)]\ncontinue with v2",
	'[message from agent "peer" (abcd1234) in /tmp/work — another phi session, not the user]\nhello',
	"[message from your parent agent] focus on tests",
];

function rendered(container: Container): string {
	return stripAnsi(container.render(100).join("\n"));
}

describe("InteractiveMode agent channel", () => {
	beforeAll(() => initTheme("dark"));

	test("live: hides agent-channel custom messages (even display: true) and legacy agent user text", async () => {
		const mode = fakeMode();
		await handleEvent.call(mode, {
			type: "message_start",
			message: custom(AGENT_CHANNEL_MESSAGE_TYPE, "agent note"),
		});
		await handleEvent.call(mode, { type: "message_start", message: custom("agent_mail", "peer mail") });
		await handleEvent.call(mode, { type: "message_start", message: custom("subagent-results", "results") });
		for (const text of LEGACY_TEXTS) await handleEvent.call(mode, { type: "message_start", message: user(text) });
		expect(mode.chatContainer.children).toHaveLength(0);

		// The user's own message and an ordinary extension note still render.
		await handleEvent.call(mode, { type: "message_start", message: user("fix the [remote-overseer] watcher") });
		await handleEvent.call(mode, { type: "message_start", message: custom("my-note", "extension note") });
		const text = rendered(mode.chatContainer);
		expect(text).toContain("fix the [remote-overseer] watcher");
		expect(text).toContain("extension note");
		expect(text).not.toContain("agent note");
		expect(text).not.toContain("peer mail");
	});

	test("history rebuild: an old session's agent traffic stays hidden and out of editor history", () => {
		const mode = fakeMode();
		renderSessionItems.call(
			mode,
			[
				custom("agent_mail", "old mail stored with display true"),
				custom("overseer_event", "thread idle"),
				...LEGACY_TEXTS.map(user),
				user("the user's real question"),
			],
			{ populateHistory: true },
		);
		const text = rendered(mode.chatContainer);
		expect(text).toContain("the user's real question");
		expect(text).not.toContain("old mail");
		expect(text).not.toContain("thread idle");
		expect(text).not.toContain("remote-overseer");
		expect(text).not.toContain("parent agent");
		expect(mode.history).toEqual(["the user's real question"]);
	});

	test("queue: legacy agent text is never listed, and agent-only queues show no Send now hint", () => {
		const agentOnly = fakeMode({ steering: [LEGACY_TEXTS[3]], followUp: [LEGACY_TEXTS[0], LEGACY_TEXTS[1]] });
		updatePendingMessagesDisplay.call(agentOnly);
		expect(agentOnly.pendingMessagesContainer.children).toHaveLength(0);

		const mixed = fakeMode({ steering: [LEGACY_TEXTS[3], "user steer"], followUp: [LEGACY_TEXTS[0], "user later"] });
		updatePendingMessagesDisplay.call(mixed);
		const text = rendered(mixed.pendingMessagesContainer);
		expect(text).toContain("Steering: user steer");
		expect(text).toContain("Follow-up: user later");
		expect(text).toContain("ctrl+enter to send now");
		expect(text).not.toContain("remote-overseer");
		expect(text).not.toContain("parent agent");
	});

	test("Send now with only agent text queued neither interrupts nor aborts", async () => {
		const interruptStep = vi.fn(() => true);
		const abort = vi.fn(async () => {});
		const showStatus = vi.fn();
		const steering = [LEGACY_TEXTS[3]];
		const mode = {
			sendNowAbortPending: false,
			compactionQueuedMessages: [],
			editor: { getText: () => "", getExpandedText: () => "", setText: vi.fn(), addToHistory: vi.fn() },
			session: {
				isStreaming: true,
				isCompacting: false,
				getSteeringMessages: () => steering,
				// The session keeps agent traffic queued and hands back only the user's input.
				clearQueue: () => ({ steering: [], followUp: [] }),
				interruptStep,
				abort,
			},
			ui: { requestRender: vi.fn() },
			showStatus,
			updatePendingMessagesDisplay: vi.fn(),
			clearAllQueues: method("clearAllQueues"),
		};
		await method<(this: typeof mode) => Promise<void>>("handleSendNow").call(mode);
		expect(interruptStep).not.toHaveBeenCalled();
		expect(abort).not.toHaveBeenCalled();
		expect(showStatus).toHaveBeenCalledWith("Nothing to send");
	});
});
