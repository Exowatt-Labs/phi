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
	it("clears the queue, waits for the abort, then sends queued and typed text as one prompt", async () => {
		const abort = deferred();
		const fake = createFakeMode({
			text: "  use the other file  ",
			steering: ["stop editing a.ts"],
			followUp: ["then run the tests"],
			abort: () => abort.promise,
		});
		const received: string[] = [];
		fake.onInputCallback = (text) => {
			fake.onInputCallback = undefined;
			received.push(text);
		};

		const pending = handleSendNow.call(fake);
		await Promise.resolve();

		expect(fake.session.abort).toHaveBeenCalledTimes(1);
		expect(fake.session.steering).toEqual([]);
		expect(fake.session.followUp).toEqual([]);
		expect(fake.editor.text).toBe("");
		expect(fake.editor.history).toEqual(["use the other file"]);
		expect(fake.updatePendingMessagesDisplay).toHaveBeenCalled();
		expect(received).toEqual([]);
		expect(fake.sendNowAbortPending).toBe(true);

		abort.resolve();
		await pending;

		expect(received).toEqual(["stop editing a.ts\n\nthen run the tests\n\nuse the other file"]);
		expect(fake.flushPendingBashComponents).toHaveBeenCalled();
		expect(fake.editor.onSubmit).not.toHaveBeenCalled();
		expect(fake.editor.text).toBe("");
		expect(fake.editor.history).toEqual(["use the other file"]);
		expect(fake.sendNowAbortPending).toBe(false);
	});

	it("hands the prompt to the main loop when it is still finishing the aborted prompt", async () => {
		const fake = createFakeMode({ steering: ["queued only"], text: "" });

		await handleSendNow.call(fake);

		expect(fake.pendingUserInputs).toEqual(["queued only"]);
		expect(fake.editor.history).toEqual([]);
		await expect(fake.getUserInput()).resolves.toBe("queued only");
	});

	it("sends compaction-queued messages too", async () => {
		const fake = createFakeMode({ steering: ["first"], text: "now" });
		fake.compactionQueuedMessages = [{ text: "after compaction", mode: "followUp" }];

		await handleSendNow.call(fake);

		expect(fake.compactionQueuedMessages).toEqual([]);
		expect(fake.pendingUserInputs).toEqual(["first\n\nafter compaction\n\nnow"]);
	});

	it("acts like Enter when not streaming", async () => {
		const fake = createFakeMode({ isStreaming: false, text: "hello" });

		await handleSendNow.call(fake);

		expect(fake.session.abort).not.toHaveBeenCalled();
		expect(fake.editor.onSubmit).toHaveBeenCalledWith("hello");
		expect(fake.editor.text).toBe("");
		expect(fake.pendingUserInputs).toEqual([]);
	});

	it("acts like Enter while compacting", async () => {
		const fake = createFakeMode({ isCompacting: true, text: "hello", steering: ["queued"] });

		await handleSendNow.call(fake);

		expect(fake.session.abort).not.toHaveBeenCalled();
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
		expect(fake.showStatus).toHaveBeenCalledWith("Nothing to send");
		expect(fake.pendingUserInputs).toEqual([]);
		expect(fake.editor.onSubmit).not.toHaveBeenCalled();
	});

	it("ignores a second press while the abort is pending", async () => {
		const abort = deferred();
		const fake = createFakeMode({ text: "go", steering: ["queued"], abort: () => abort.promise });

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
		expect(fake.pendingUserInputs).toEqual(["queued\n\ngo"]);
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
