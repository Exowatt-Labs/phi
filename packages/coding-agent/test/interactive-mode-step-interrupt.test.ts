import { STEP_INTERRUPTED_MESSAGE } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { Container } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import type { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		usage,
		stopReason: "stop",
		timestamp: 1_000,
		...overrides,
	};
}

/** The parts of InteractiveMode that message and tool rendering touch. */
function fakeMode() {
	return {
		isInitialized: true,
		footer: { invalidate: vi.fn() },
		programStatus: { handleEvent: vi.fn() },
		chatContainer: new Container(),
		pendingTools: new Map<string, ToolExecutionComponent>(),
		streamedToolCallIds: new Set<string>(),
		streamingComponent: undefined as AssistantMessageComponent | undefined,
		streamingMessage: undefined as AssistantMessage | undefined,
		hideThinkingBlock: false,
		hiddenThinkingLabel: "Thinking...",
		outputPad: 1,
		toolOutputExpanded: false,
		getMarkdownThemeWithSettings: () => undefined,
		getMarkdownTransformers: () => [],
		getCollapsedDisplay: () => "compact" as const,
		getRegisteredToolDefinition: () => undefined,
		settingsManager: {
			getShowImages: () => false,
			getImageWidthCells: () => 60,
			getToolOutputLines: () => 5,
			getShowCacheMissNotices: () => false,
		},
		sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] },
		session: { retryAttempt: 0, modelRuntime: undefined },
		ui: { requestRender: vi.fn() },
		maybeSuggestBugReport: vi.fn(),
		maybeShowThinkingDropNotice: vi.fn(),
		maybeShowCacheMissNotice: vi.fn(),
		maybeShowFastModeFallbackNotice: vi.fn(),
		addMessageToChat: Reflect.get(InteractiveMode.prototype, "addMessageToChat"),
	};
}

const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
	this: ReturnType<typeof fakeMode>,
	event: AgentSessionEvent,
) => Promise<void>;

const renderSessionItems = Reflect.get(InteractiveMode.prototype, "renderSessionItems") as (
	this: ReturnType<typeof fakeMode>,
	items: unknown[],
) => void;

describe("InteractiveMode step interrupt (Send now) rendering", () => {
	beforeAll(() => initTheme("dark"));

	test("live: a reply cut off mid tool call drops the streamed row and shows a calm label", async () => {
		const mode = fakeMode();
		const partial = assistant([
			{ type: "text", text: "Let me check." },
			{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 120" } },
		]);
		await handleEvent.call(mode, { type: "message_start", message: assistant([]) });
		await handleEvent.call(mode, {
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: "", partial },
		});
		expect(mode.pendingTools.has("call-1")).toBe(true);
		expect(mode.chatContainer.children).toHaveLength(2);

		const final = assistant([{ type: "text", text: "Let me check." }], {
			stopReason: "aborted",
			errorMessage: STEP_INTERRUPTED_MESSAGE,
		});
		await handleEvent.call(mode, { type: "message_end", message: final });

		// The row of the dropped tool call is gone, not left spinning; nothing else is pending.
		expect(mode.pendingTools.size).toBe(0);
		expect(mode.chatContainer.children).toHaveLength(1);
		expect(mode.chatContainer.children[0]).toBeInstanceOf(AssistantMessageComponent);
		const rendered = stripAnsi(mode.chatContainer.render(100).join("\n"));
		expect(rendered).toContain("Let me check.");
		expect(rendered).toContain("Interrupted: you sent a message");
		expect(rendered).not.toContain("Operation aborted");
		expect(rendered).not.toContain("sleep 120");
		// The message keeps its marker (other listeners and the transcript read it).
		expect(final.errorMessage).toBe(STEP_INTERRUPTED_MESSAGE);
		expect(mode.maybeSuggestBugReport).not.toHaveBeenCalled();
	});

	test("live: a run abort still closes streamed rows as aborted", async () => {
		const mode = fakeMode();
		const partial = assistant([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }]);
		await handleEvent.call(mode, { type: "message_start", message: assistant([]) });
		await handleEvent.call(mode, {
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "", partial },
		});
		await handleEvent.call(mode, {
			type: "message_end",
			message: assistant([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }], {
				stopReason: "aborted",
			}),
		});

		expect(mode.pendingTools.size).toBe(0);
		expect(mode.chatContainer.children).toHaveLength(2);
		const rendered = stripAnsi(mode.chatContainer.render(100).join("\n"));
		expect(rendered).toContain("Operation aborted");
		expect(rendered).not.toContain("Interrupted");
	});

	test("rebuild/resume: an interrupted reply and an interrupted tool result read as interrupted", () => {
		const mode = fakeMode();
		const toolTurn = assistant(
			[{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 120" } }],
			{ stopReason: "toolUse", timestamp: 1_000 },
		);
		const interruptedResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: `${STEP_INTERRUPTED_MESSAGE}\n\nhalf done\n\nCommand aborted` }],
			isError: true,
			timestamp: 2_000,
		};
		const cutOff = assistant([{ type: "text", text: "Partial thought" }], {
			stopReason: "aborted",
			errorMessage: STEP_INTERRUPTED_MESSAGE,
			timestamp: 3_000,
		});
		renderSessionItems.call(mode, [toolTurn, interruptedResult, cutOff]);

		expect(mode.pendingTools.size).toBe(0);
		const rendered = stripAnsi(mode.chatContainer.render(100).join("\n"));
		expect(rendered).toContain("half done");
		expect(rendered).toContain("Partial thought");
		expect(rendered.match(/Interrupted: you sent a message/g)).toHaveLength(2);
		expect(rendered).not.toContain(STEP_INTERRUPTED_MESSAGE);
		expect(rendered).not.toContain("Operation aborted");
	});
});
