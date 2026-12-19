import { Container, matchesKey, setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KEYBINDINGS, KeybindingsManager, useWindowsKeybindings } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const KITTY_CTRL_ENTER = "\x1b[13;5u";
const MODIFY_OTHER_KEYS_CTRL_ENTER = "\x1b[27;5;13~";

function prototypeMethod<T>(name: string): T {
	return Reflect.get(InteractiveMode.prototype, name) as T;
}

const handleSendNow = prototypeMethod<(this: FakeMode) => Promise<void>>("handleSendNow");

interface FakeMode {
	sendNowAbortPending: boolean;
	compactionQueuedMessages: Array<{ text: string; mode: "steer" | "followUp" }>;
	pendingUserInputs: string[];
	onInputCallback?: (text: string) => void;
	editor: {
		text: string;
		history: string[];
		getText(): string;
		getExpandedText(): string;
		setText(text: string): void;
		addToHistory(text: string): void;
		onSubmit: ReturnType<typeof vi.fn>;
	};
	session: {
		isStreaming: boolean;
		isCompacting: boolean;
		steering: string[];
		followUp: string[];
		clearQueue(): { steering: string[]; followUp: string[] };
		getSteeringMessages(): readonly string[];
		prompt: ReturnType<typeof vi.fn>;
		interruptStep: ReturnType<typeof vi.fn>;
		abort: ReturnType<typeof vi.fn>;
	};
	ui: { requestRender: ReturnType<typeof vi.fn> };
	showStatus: ReturnType<typeof vi.fn>;
	updatePendingMessagesDisplay: ReturnType<typeof vi.fn>;
	flushPendingBashComponents: ReturnType<typeof vi.fn>;
	clearAllQueues(): { steering: string[]; followUp: string[] };
	getUserInput(): Promise<string>;
}

function createFakeMode(options: {
	text?: string;
	isStreaming?: boolean;
	isCompacting?: boolean;
	steering?: string[];
	followUp?: string[];
	abort?: () => Promise<void>;
	/** What `interruptStep()` returns; default: like AgentSession (true when steering is queued). */
	interruptStep?: (steering: string[]) => boolean;
}): FakeMode {
	const fake: FakeMode = {
		sendNowAbortPending: false,
		compactionQueuedMessages: [],
		pendingUserInputs: [],
		onInputCallback: undefined,
		editor: {
			text: options.text ?? "",
			history: [],
			getText() {
				return this.text;
			},
			getExpandedText() {
				return this.text;
			},
			setText(text: string) {
				this.text = text;
			},
			addToHistory(text: string) {
				if (text.trim()) this.history.push(text);
			},
			onSubmit: vi.fn(),
		},
		session: {
			isStreaming: options.isStreaming ?? true,
			isCompacting: options.isCompacting ?? false,
			steering: [...(options.steering ?? [])],
			followUp: [...(options.followUp ?? [])],
			clearQueue() {
				const queued = { steering: this.steering, followUp: this.followUp };
				this.steering = [];
				this.followUp = [];
				return queued;
			},
			getSteeringMessages() {
				return this.steering;
			},
			prompt: vi.fn(async function (this: FakeMode["session"], text: string, opts?: { streamingBehavior?: string }) {
				if (opts?.streamingBehavior === "followUp") this.followUp.push(text);
				else this.steering.push(text);
			}),
			interruptStep: vi.fn(function (this: FakeMode["session"]) {
				return options.interruptStep ? options.interruptStep(this.steering) : this.steering.length > 0;
			}),
			abort: vi.fn(options.abort ?? (async () => {})),
		},
		ui: { requestRender: vi.fn() },
		showStatus: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		flushPendingBashComponents: vi.fn(),
		clearAllQueues: prototypeMethod("clearAllQueues"),
		getUserInput: prototypeMethod("getUserInput"),
	};
	return fake;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

afterEach(() => {
	setKeybindings(new KeybindingsManager());
});

describe("send now key matching", () => {
	it("matches Ctrl+Enter from the kitty protocol and xterm modifyOtherKeys, not plain Enter", () => {
		expect(matchesKey(KITTY_CTRL_ENTER, "ctrl+enter")).toBe(true);
		expect(matchesKey(MODIFY_OTHER_KEYS_CTRL_ENTER, "ctrl+enter")).toBe(true);
		expect(matchesKey("\r", "ctrl+enter")).toBe(false);
		expect(matchesKey(KITTY_CTRL_ENTER, "enter")).toBe(false);
		expect(matchesKey("\x1b[13;6u", "ctrl+shift+enter")).toBe(true);
		expect(matchesKey("\x1b[13;6u", "ctrl+enter")).toBe(false);
	});

	it("keeps Ctrl+Enter apart from submit in the default bindings", () => {
		const keybindings = new KeybindingsManager();
		expect(KEYBINDINGS["app.message.sendNow"].defaultKeys).toBe(
			useWindowsKeybindings() ? "ctrl+shift+enter" : "ctrl+enter",
		);
		expect(keybindings.matches(KITTY_CTRL_ENTER, "tui.input.submit")).toBe(false);
		expect(keybindings.matches("\r", "app.message.sendNow")).toBe(false);
		if (!useWindowsKeybindings()) {
			expect(keybindings.matches(KITTY_CTRL_ENTER, "app.message.sendNow")).toBe(true);
			expect(keybindings.matches(MODIFY_OTHER_KEYS_CTRL_ENTER, "app.message.sendNow")).toBe(true);
		}
	});

	it("routes Ctrl+Enter to the send now action in the editor and Enter to submit", () => {
		const keybindings = new KeybindingsManager({ "app.message.sendNow": "ctrl+enter" });
		setKeybindings(keybindings);
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme, keybindings);
		const sendNow = vi.fn();
		const submit = vi.fn();
		editor.onAction("app.message.sendNow", sendNow);
		editor.onSubmit = submit;
		editor.setText("draft");

		editor.handleInput(KITTY_CTRL_ENTER);
		editor.handleInput(MODIFY_OTHER_KEYS_CTRL_ENTER);
		expect(sendNow).toHaveBeenCalledTimes(2);
		expect(submit).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft");

		editor.handleInput("\r");
		expect(sendNow).toHaveBeenCalledTimes(2);
		expect(submit).toHaveBeenCalledWith("draft");
	});
});

describe("InteractiveMode send now", () => {
	it("queues the typed text as a steer and interrupts the current step, without aborting", async () => {
		const fake = createFakeMode({
			text: "  use the other file  ",
			steering: ["stop editing a.ts"],
			followUp: ["then run the tests"],
		});
		const received: string[] = [];
		fake.onInputCallback = (text) => received.push(text);

		await handleSendNow.call(fake);

		expect(fake.session.prompt).toHaveBeenCalledExactlyOnceWith("use the other file", { streamingBehavior: "steer" });
		expect(fake.session.interruptStep).toHaveBeenCalledTimes(1);
		expect(fake.session.abort).not.toHaveBeenCalled();
		// The loop delivers the steers; follow-ups stay queued.
		expect(fake.session.steering).toEqual(["stop editing a.ts", "use the other file"]);
		expect(fake.session.followUp).toEqual(["then run the tests"]);
		expect(fake.editor.text).toBe("");
		expect(fake.editor.history).toEqual(["use the other file"]);
		expect(fake.updatePendingMessagesDisplay).toHaveBeenCalled();
		expect(received).toEqual([]);
		expect(fake.pendingUserInputs).toEqual([]);
		expect(fake.sendNowAbortPending).toBe(false);
	});

	it("interrupts the step for queued steers when the editor is empty", async () => {
		const fake = createFakeMode({ steering: ["queued only"], text: "" });

		await handleSendNow.call(fake);

		expect(fake.session.prompt).not.toHaveBeenCalled();
		expect(fake.session.interruptStep).toHaveBeenCalledTimes(1);
		expect(fake.session.abort).not.toHaveBeenCalled();
		expect(fake.session.steering).toEqual(["queued only"]);
		expect(fake.editor.history).toEqual([]);
	});

	it("stops after queueing when the run ended meanwhile", async () => {
		const fake = createFakeMode({ text: "late" });
		fake.session.prompt.mockImplementationOnce(async () => {
			fake.session.isStreaming = false;
		});

		await handleSendNow.call(fake);

		expect(fake.session.interruptStep).not.toHaveBeenCalled();
		expect(fake.session.abort).not.toHaveBeenCalled();
		expect(fake.pendingUserInputs).toEqual([]);
	});

	it("does not abort when the steers were taken by the loop before the interrupt", async () => {
		// The real lag: the agent loop already drained its steering queue (the steer is being delivered
		// as the next user message), but the session's mirror (`getSteeringMessages()`) still lists it
		// until the message_start of that user message clears it. AgentSession.interruptStep() returns
		// true in that state (the steer is on its way), so the TUI must neither abort nor resend.
		const agentQueue: string[] = [];
		const fake = createFakeMode({
			text: "go",
			followUp: ["later"],
			interruptStep: (mirror) => mirror.length > 0 || agentQueue.length > 0,
		});
		fake.session.prompt.mockImplementationOnce(async function (this: FakeMode["session"], text: string) {
			this.steering.push(text);
			agentQueue.push(text);
			// The loop takes it at once; the mirror lags.
			agentQueue.length = 0;
		});
		const clearQueue = vi.spyOn(fake.session, "clearQueue");
		const received: string[] = [];
		fake.onInputCallback = (text) => received.push(text);

		await handleSendNow.call(fake);

		expect(agentQueue).toEqual([]);
		expect(fake.session.getSteeringMessages()).toEqual(["go"]);
		expect(fake.session.interruptStep).toHaveBeenCalledTimes(1);
		expect(fake.session.interruptStep).toHaveReturnedWith(true);
		expect(fake.session.abort).not.toHaveBeenCalled();
		expect(clearQueue).not.toHaveBeenCalled();
		expect(fake.session.followUp).toEqual(["later"]);
		expect(received).toEqual([]);
		expect(fake.pendingUserInputs).toEqual([]);
		expect(fake.sendNowAbortPending).toBe(false);
		expect(fake.editor.history).toEqual(["go"]);
	});

	it("falls back to abort and resend when the step cannot be interrupted", async () => {
		const fake = createFakeMode({
			text: "typed",
			steering: ["steer"],
			followUp: ["follow"],
			interruptStep: () => false,
		});

		await handleSendNow.call(fake);

		expect(fake.session.interruptStep).toHaveBeenCalledTimes(1);
		expect(fake.session.abort).toHaveBeenCalledTimes(1);
		expect(fake.session.steering).toEqual([]);
		expect(fake.session.followUp).toEqual([]);
		expect(fake.editor.history).toEqual(["typed"]);
		expect(fake.pendingUserInputs).toEqual(["steer\n\ntyped\n\nfollow"]);
	});

	it("with follow-ups only, clears the queue, waits for the abort, then sends them as one prompt", async () => {
		const abort = deferred();
		const fake = createFakeMode({
			followUp: ["then run the tests", "and lint"],
			abort: () => abort.promise,
		});
		const received: string[] = [];
		fake.onInputCallback = (text) => {
			fake.onInputCallback = undefined;
			received.push(text);
		};

		const pending = handleSendNow.call(fake);
		await Promise.resolve();

		expect(fake.session.interruptStep).not.toHaveBeenCalled();
		expect(fake.session.abort).toHaveBeenCalledTimes(1);
		expect(fake.session.steering).toEqual([]);
		expect(fake.session.followUp).toEqual([]);
		expect(fake.updatePendingMessagesDisplay).toHaveBeenCalled();
		expect(received).toEqual([]);
		expect(fake.sendNowAbortPending).toBe(true);

		abort.resolve();
		await pending;

		expect(received).toEqual(["then run the tests\n\nand lint"]);
		expect(fake.flushPendingBashComponents).toHaveBeenCalled();
		expect(fake.editor.onSubmit).not.toHaveBeenCalled();
		expect(fake.editor.history).toEqual([]);
		expect(fake.sendNowAbortPending).toBe(false);
	});

	it("hands the prompt to the main loop when it is still finishing the aborted prompt", async () => {
		const fake = createFakeMode({ followUp: ["queued only"], text: "" });

		await handleSendNow.call(fake);

		expect(fake.pendingUserInputs).toEqual(["queued only"]);
		expect(fake.editor.history).toEqual([]);
		await expect(fake.getUserInput()).resolves.toBe("queued only");
	});

	it("sends compaction-queued messages too (abort and resend)", async () => {
		const fake = createFakeMode({ steering: ["first"], text: "now" });
		fake.compactionQueuedMessages = [{ text: "after compaction", mode: "followUp" }];

		await handleSendNow.call(fake);

		expect(fake.session.interruptStep).not.toHaveBeenCalled();
		expect(fake.compactionQueuedMessages).toEqual([]);
		expect(fake.pendingUserInputs).toEqual(["first\n\nafter compaction\n\nnow"]);
	});

	it("acts like Enter when not streaming", async () => {
		const fake = createFakeMode({ isStreaming: false, text: "hello" });

		await handleSendNow.call(fake);

		expect(fake.session.abort).not.toHaveBeenCalled();
		expect(fake.session.interruptStep).not.toHaveBeenCalled();
		expect(fake.editor.onSubmit).toHaveBeenCalledWith("hello");
		expect(fake.editor.text).toBe("");
		expect(fake.pendingUserInputs).toEqual([]);
	});

	it("acts like Enter while compacting", async () => {
		const fake = createFakeMode({ isCompacting: true, text: "hello", steering: ["queued"] });

		await handleSendNow.call(fake);

		expect(fake.session.abort).not.toHaveBeenCalled();
		expect(fake.session.interruptStep).not.toHaveBeenCalled();
		expect(fake.editor.onSubmit).toHaveBeenCalledWith("hello");
		expect(fake.session.steering).toEqual(["queued"]);
	});

	it("does nothing when idle with an empty editor", async () => {
		const fake = createFakeMode({ isStreaming: false, text: "   " });

		await handleSendNow.call(fake);

		expect(fake.session.abort).not.toHaveBeenCalled();
		expect(fake.editor.onSubmit).not.toHaveBeenCalled();
		expect(fake.showStatus).not.toHaveBeenCalled();
	});

	it("submits slash and bash commands normally while streaming, without aborting", async () => {
		for (const text of ["/cmd arg", "!ls"]) {
			const fake = createFakeMode({ text, steering: ["queued"] });

			await handleSendNow.call(fake);

			expect(fake.session.abort).not.toHaveBeenCalled();
			expect(fake.session.interruptStep).not.toHaveBeenCalled();
			expect(fake.editor.onSubmit).toHaveBeenCalledWith(text);
			expect(fake.editor.text).toBe("");
			expect(fake.session.steering).toEqual(["queued"]);
			expect(fake.pendingUserInputs).toEqual([]);
		}
	});

	it("shows a status and does not abort when there is nothing to send", async () => {
		const fake = createFakeMode({ text: "" });

		await handleSendNow.call(fake);

		expect(fake.session.abort).not.toHaveBeenCalled();
		expect(fake.session.interruptStep).not.toHaveBeenCalled();
		expect(fake.showStatus).toHaveBeenCalledWith("Nothing to send");
		expect(fake.pendingUserInputs).toEqual([]);
		expect(fake.editor.onSubmit).not.toHaveBeenCalled();
	});

	it("ignores a second press while the abort is pending", async () => {
		const abort = deferred();
		const fake = createFakeMode({ followUp: ["queued"], abort: () => abort.promise });

		const first = handleSendNow.call(fake);
		await Promise.resolve();
		fake.editor.setText("typed while stopping");
		const second = handleSendNow.call(fake);
		await second;

		expect(fake.session.abort).toHaveBeenCalledTimes(1);
		expect(fake.editor.text).toBe("typed while stopping");

		abort.resolve();
		await first;

		expect(fake.session.abort).toHaveBeenCalledTimes(1);
		expect(fake.pendingUserInputs).toEqual(["queued"]);
		expect(fake.editor.onSubmit).not.toHaveBeenCalled();
	});

	it("shows the send now and dequeue keys under the queued messages", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager({ "app.message.sendNow": "ctrl+enter", "app.message.dequeue": "alt+up" }));
		const fake = {
			pendingMessagesContainer: new Container(),
			compactionQueuedMessages: [],
			session: { getSteeringMessages: () => ["fix it"], getFollowUpMessages: () => [] },
			getAllQueuedMessages: prototypeMethod("getAllQueuedMessages"),
			getAppKeyDisplay: prototypeMethod("getAppKeyDisplay"),
		};
		const updatePendingMessagesDisplay = prototypeMethod<(this: typeof fake) => void>("updatePendingMessagesDisplay");

		updatePendingMessagesDisplay.call(fake);

		const output = stripAnsi(fake.pendingMessagesContainer.render(120).join("\n"));
		expect(output).toContain("Steering: fix it");
		expect(output).toMatch(/↳ Ctrl\+Enter to send now · (Alt|Option)\+Up to edit all queued messages/);
	});
});
