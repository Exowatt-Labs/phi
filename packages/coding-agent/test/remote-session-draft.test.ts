/**
 * phi remote, draft sync on the session side: the terminal editor's draft as the bridge reports it
 * (leading edge + 80 ms coalescing, snapshot state, the event after each snapshot), phone updates
 * (conflict rule, echo suppression, equal text, validation), a phone prompt that sends the draft,
 * the opt-out, and InteractiveMode's `ctx.ui.onEditorChange` hook.
 */

import { Container, setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionContext, ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SessionBridge } from "../src/extensions/remote/bridge.ts";
import { DRAFT_INTERVAL_MS, DraftSync } from "../src/extensions/remote/draft.ts";
import type { LinkLike } from "../src/extensions/remote/link.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { DRAFT_MAX_CHARS, type SessionToHub } from "../src/remote/protocol.ts";

type Frame = any;

/** The terminal editor as InteractiveMode exposes it: `setEditorText` notifies listeners synchronously. */
function fakeEditor(initial = "") {
	let text = initial;
	const listeners = new Set<(text: string) => void>();
	const notify = () => {
		for (const listener of [...listeners]) listener(text);
	};
	const ui = {
		getEditorText: () => text,
		setEditorText: vi.fn((next: string) => {
			text = next;
			notify();
		}),
		onEditorChange: (listener: (text: string) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	return {
		ui,
		listeners,
		/** A keystroke (or anything else) in the terminal. */
		type(next: string) {
			text = next;
			notify();
		},
		get text() {
			return text;
		},
	};
}

/** A connected hub link; `hubFeatures` is empty, as on a hub that knows nothing of drafts. */
function fakeLink(): LinkLike & { sent: Frame[] } {
	const sent: Frame[] = [];
	return {
		connected: true,
		hubFeatures: new Set<string>(),
		sent,
		send(frame: SessionToHub) {
			sent.push(JSON.parse(JSON.stringify(frame)));
		},
	};
}

const bridges: SessionBridge[] = [];

function makeBridge(
	options: { env?: NodeJS.ProcessEnv; mode?: string; spawnId?: string; initial?: string; noUi?: boolean } = {},
) {
	const link = fakeLink();
	const editor = fakeEditor(options.initial);
	const pi = {
		sendUserMessage: vi.fn(),
		setModel: vi.fn(async () => true),
		setThinkingLevel: vi.fn(),
		getThinkingLevel: () => "off" as const,
		getSessionName: () => undefined,
	};
	const ctx = {
		mode: options.mode ?? "tui",
		cwd: "/tmp/project",
		model: { provider: "faux", id: "faux-1", name: "Faux", reasoning: false },
		...(options.noUi ? {} : { ui: editor.ui }),
		sessionManager: {
			getSessionId: () => "session-1",
			getLeafId: () => null,
			getBranch: () => [],
			getEntries: () => [],
			getEntry: () => undefined,
		},
		isIdle: () => true,
		abort: vi.fn(),
		shutdown: vi.fn(),
		getContextUsage: () => undefined,
		modelRegistry: { getAvailable: () => [], find: () => undefined },
	} as unknown as ExtensionContext;
	const bridge = new SessionBridge({
		pi,
		ctx,
		link,
		host: "box",
		spawnId: options.spawnId,
		env: options.env ?? {},
		shutdown: vi.fn(),
	});
	bridges.push(bridge);
	bridge.onConnected();
	const drafts = () => link.sent.filter((f) => f.t === "event" && f.event.type === "draft").map((f) => f.event.draft);
	return { bridge, link, editor, pi, drafts };
}

/** Send a request and wait (microtasks only, so fake timers stay put) for its reply. */
async function request(s: ReturnType<typeof makeBridge>, op: string, args: unknown = {}): Promise<Frame> {
	const id = `r${Math.random()}`;
	s.bridge.onFrame({ t: "req", id, op, args } as never);
	for (let tick = 0; tick < 50; tick++) {
		const reply = s.link.sent.find((f) => f.t === "reply" && f.re === id);
		if (reply) return reply;
		await Promise.resolve();
	}
	throw new Error(`no reply to ${op}`);
}

/** The session's current draft rev, from a snapshot. */
async function currentRev(s: ReturnType<typeof makeBridge>): Promise<number> {
	return (await request(s, "snapshot")).data.state.draft.rev;
}

afterEach(() => {
	for (const bridge of bridges.splice(0)) bridge.dispose();
	vi.useRealTimers();
});

describe("draft sync: terminal -> phone", () => {
	it("reports draftSync on the summary and listens to the editor", () => {
		const s = makeBridge({ initial: "half typed" });
		const register = s.link.sent.find((f) => f.t === "register");
		expect(register.session.draftSync).toBe(true);
		expect(s.editor.listeners.size).toBe(1);
	});

	it("sends the first change at once, then at most one event per 80 ms with the final text", async () => {
		vi.useFakeTimers();
		const s = makeBridge();
		const r0 = await currentRev(s);
		const before = s.drafts().length;
		s.editor.type("h");
		// Leading edge: no waiting for the first keystroke. Any hub gets it (an old one forwards it as an unknown event).
		expect(s.drafts().slice(before)).toEqual([{ text: "h", rev: r0 + 1, origin: "tui", at: expect.any(Number) }]);
		vi.advanceTimersByTime(10);
		s.editor.type("he");
		s.editor.type("hel");
		vi.advanceTimersByTime(30);
		s.editor.type("hell");
		expect(s.drafts().slice(before)).toHaveLength(1);
		vi.advanceTimersByTime(DRAFT_INTERVAL_MS - 40);
		expect(
			s
				.drafts()
				.slice(before)
				.map((d) => [d.text, d.rev]),
		).toEqual([
			["h", r0 + 1],
			["hell", r0 + 4],
		]);
		// Quiet for a while: the next keystroke goes out at once again.
		vi.advanceTimersByTime(500);
		s.editor.type("hello");
		expect(s.drafts().at(-1)).toMatchObject({ text: "hello", rev: r0 + 5 });
		// Not activity: no summary upsert, no state event.
		expect(s.link.sent.filter((f) => f.t === "upsert" || f.event?.type === "state")).toEqual([]);
	});

	it("syncs a cleared editor as an empty draft", () => {
		vi.useFakeTimers();
		const s = makeBridge();
		s.editor.type("abc");
		vi.advanceTimersByTime(200);
		s.editor.type("");
		expect(s.drafts().at(-1)).toMatchObject({ text: "", origin: "tui" });
	});

	it("puts the draft on the snapshot state (not on state events) and sends one draft event after the reply", async () => {
		const s = makeBridge({ initial: "co-typed" });
		const reply = await request(s, "snapshot");
		expect(reply.data.state.draft).toEqual({
			text: "co-typed",
			rev: expect.any(Number),
			origin: "tui",
			at: expect.any(Number),
		});
		const after = s.link.sent[s.link.sent.indexOf(reply) + 1];
		expect(after).toEqual({
			t: "event",
			sessionId: "session-1",
			event: { type: "draft", draft: reply.data.state.draft },
		});
		s.bridge.onAgentStart();
		const state = s.link.sent.filter((f) => f.event?.type === "state").at(-1);
		expect(state.event.state.draft).toBeUndefined();
	});

	it("reports a draft over the limit as tooLong, keeping the last synced text, and refuses phone updates", async () => {
		vi.useFakeTimers();
		const s = makeBridge({ initial: "short" });
		s.editor.type("x".repeat(DRAFT_MAX_CHARS + 1));
		const long = s.drafts().at(-1);
		expect(long).toMatchObject({ text: "short", origin: "tui", tooLong: true });
		const reply = await request(s, "draft", { text: "phone", baseRev: long.rev, clientRev: 1, deviceId: "dev-1" });
		expect(reply.data).toMatchObject({ applied: false, draft: { text: "short", tooLong: true } });
		expect(s.editor.text).toHaveLength(DRAFT_MAX_CHARS + 1);
		vi.advanceTimersByTime(200);
		s.editor.type("short again");
		expect(s.drafts().at(-1)).toEqual({
			text: "short again",
			rev: long.rev + 1,
			origin: "tui",
			at: expect.any(Number),
		});
	});
});

describe("draft sync: phone -> terminal", () => {
	it("applies a phone's text: editor set, rev bumped, origin app, event at once, no echo as a terminal change", async () => {
		const s = makeBridge();
		const r0 = await currentRev(s);
		const before = s.drafts().length;
		const reply = await request(s, "draft", { text: "from phone", baseRev: r0, clientRev: 7, deviceId: "dev-1" });
		const draft = {
			text: "from phone",
			rev: r0 + 1,
			origin: "app",
			deviceId: "dev-1",
			clientRev: 7,
			at: expect.any(Number),
		};
		expect(reply.data).toEqual({ applied: true, draft });
		expect(s.editor.text).toBe("from phone");
		// One event (the app's change), sent before the reply; our own setText is not a "tui" change.
		expect(s.drafts().slice(before)).toEqual([draft]);
		const event = s.link.sent.findIndex((f) => f.event?.type === "draft" && f.event.draft.origin === "app");
		expect(event).toBeLessThan(s.link.sent.indexOf(reply));
	});

	it("applies a phone's in-flight sends; a terminal keystroke after its base wins", async () => {
		const s = makeBridge();
		const r0 = await currentRev(s);
		const send = (text: string, baseRev: number, clientRev: number, deviceId = "phone") =>
			request(s, "draft", { text, baseRev, clientRev, deviceId }).then((r) => r.data);

		// Two sends before the first ack: both build on r0, both apply.
		expect(await send("a", r0, 1)).toMatchObject({ applied: true, draft: { text: "a", rev: r0 + 1 } });
		expect(await send("ab", r0, 2)).toMatchObject({
			applied: true,
			draft: { text: "ab", rev: r0 + 2, clientRev: 2 },
		});
		// The terminal types after the phone's base: the phone loses and gets the terminal's draft.
		s.editor.type("abc");
		expect(await send("abX", r0 + 2, 3)).toMatchObject({
			applied: false,
			draft: { text: "abc", rev: r0 + 3, origin: "tui" },
		});
		expect(s.editor.text).toBe("abc");
		// Another phone that saw the terminal's draft wins; the first phone, based before it, loses.
		expect(await send("abcQ", r0 + 3, 1, "other")).toMatchObject({ applied: true, draft: { rev: r0 + 4 } });
		expect(await send("zzz", r0 + 3, 4)).toMatchObject({
			applied: false,
			draft: { text: "abcQ", deviceId: "other" },
		});
		expect(s.editor.text).toBe("abcQ");
	});

	it("acks equal text as applied without a new rev or event", async () => {
		const s = makeBridge();
		const r0 = await currentRev(s);
		await request(s, "draft", { text: "same", baseRev: r0, clientRev: 1, deviceId: "dev-1" });
		const events = s.drafts().length;
		const calls = s.editor.ui.setEditorText.mock.calls.length;
		const reply = await request(s, "draft", { text: "same", baseRev: 0, clientRev: 2, deviceId: "dev-2" });
		expect(reply.data).toMatchObject({ applied: true, draft: { text: "same", rev: r0 + 1, clientRev: 1 } });
		expect(s.drafts()).toHaveLength(events);
		expect(s.editor.ui.setEditorText.mock.calls).toHaveLength(calls);
	});

	it("rejects malformed draft requests", async () => {
		const s = makeBridge();
		for (const args of [
			{ baseRev: 0, clientRev: 1, deviceId: "d" },
			{ text: "x".repeat(DRAFT_MAX_CHARS + 1), baseRev: 0, clientRev: 1, deviceId: "d" },
			{ text: "x", baseRev: -1, clientRev: 1, deviceId: "d" },
			{ text: "x", baseRev: 0, clientRev: 1.5, deviceId: "d" },
			{ text: "x", baseRev: 0, clientRev: 1 },
		]) {
			expect(await request(s, "draft", args)).toMatchObject({ ok: false, error: { code: "bad_request" } });
		}
		expect(s.editor.ui.setEditorText).not.toHaveBeenCalled();
	});

	it("clears the editor when a phone prompt sends the co-typed draft", async () => {
		const s = makeBridge();
		s.editor.type("  fix the build\n");
		expect(await request(s, "prompt", { text: "fix the build" })).toMatchObject({ ok: true });
		expect(s.pi.sendUserMessage).toHaveBeenCalledOnce();
		expect(s.editor.text).toBe("");
		// Within 80 ms of the last keystroke: the trailing edge carries it.
		await vi.waitFor(() => expect(s.drafts().at(-1)).toMatchObject({ text: "", origin: "tui" }));

		s.editor.type("something else");
		await request(s, "prompt", { text: "another prompt" });
		expect(s.editor.text).toBe("something else");
	});
});

describe("draft sync: where it is off", () => {
	it("is off with PHI_REMOTE_DRAFT=0", async () => {
		const s = makeBridge({ env: { PHI_REMOTE_DRAFT: "0" }, initial: "typed" });
		expect(s.editor.listeners.size).toBe(0);
		expect(s.link.sent.find((f) => f.t === "register").session.draftSync).toBeUndefined();
		const snapshot = await request(s, "snapshot");
		expect(snapshot.data.state.draft).toBeUndefined();
		s.editor.type("more");
		expect(s.drafts()).toEqual([]);
		expect(await request(s, "draft", { text: "x", baseRev: 0, clientRev: 1, deviceId: "d" })).toMatchObject({
			ok: false,
			error: { code: "bad_request" },
		});
	});

	it("is off in headless and RPC sessions and without an editor hook", () => {
		for (const options of [{ spawnId: "spawn-1", mode: "rpc" }, { mode: "rpc" }, { noUi: true }]) {
			const s = makeBridge(options);
			expect(s.editor.listeners.size).toBe(0);
			expect(s.link.sent.find((f) => f.t === "register").session.draftSync).toBeUndefined();
		}
	});

	it("stops listening when the bridge is disposed (session replaced, /remote off)", () => {
		const s = makeBridge();
		s.bridge.dispose();
		expect(s.editor.listeners.size).toBe(0);
	});
});

describe("DraftSync", () => {
	it("continues revs on the shared counter and starts from the editor's text", () => {
		const counter = { value: 41 };
		const editor = fakeEditor("left over");
		const sync = new DraftSync({
			editor: {
				getText: editor.ui.getEditorText,
				setText: editor.ui.setEditorText,
				onChange: editor.ui.onEditorChange,
			},
			onChange: () => {},
			counter,
			now: () => 5,
		});
		expect(sync.current()).toEqual({ text: "left over", rev: 41, origin: "tui", at: 5 });
		editor.type("left over!");
		expect(sync.current().rev).toBe(42);
		expect(counter.value).toBe(42);
		// The same text reported again (a late notification of our own change) is not a change.
		editor.type("left over!");
		expect(sync.current().rev).toBe(42);
	});
});

describe("interactive mode: ctx.ui.onEditorChange", () => {
	it("reports typing, setEditorText (with a render) and a custom editor component's changes", () => {
		initTheme("dark");
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const tui = new TuiMainScreen(new VirtualTerminal());
		const render = vi.spyOn(tui, "requestRender");
		const defaultEditor = new CustomEditor(tui, defaultEditorTheme, keybindings);
		const mode = Object.create(InteractiveMode.prototype) as Record<string, unknown>;
		Object.assign(mode, {
			ui: tui,
			keybindings,
			defaultEditor,
			editor: defaultEditor,
			isBashMode: false,
			extensionEditorChangeListeners: new Set(),
			extensionDialogs: [],
			editorContainer: new Container(),
			updateEditorBorderColor: vi.fn(),
			disposeActiveSelector: vi.fn(),
		});
		(mode.setupKeyHandlers as () => void).call(mode);
		const ui = (mode.createExtensionUIContext as () => ExtensionUIContext).call(mode);
		const seen: string[] = [];
		const unsubscribe = ui.onEditorChange?.((text) => seen.push(text));

		defaultEditor.handleInput("h");
		defaultEditor.handleInput("i");
		expect(seen).toEqual(["h", "hi"]);
		render.mockClear();
		ui.setEditorText("from phone");
		expect(seen.at(-1)).toBe("from phone");
		expect(ui.getEditorText()).toBe("from phone");
		expect(render).toHaveBeenCalled();

		// A custom editor (e.g. a vim mode) gets the same change notifications.
		ui.setEditorComponent((t, theme, kb) => new CustomEditor(t, theme, kb));
		const custom = mode.editor as CustomEditor;
		expect(custom).not.toBe(defaultEditor);
		custom.handleInput("!");
		expect(seen.at(-1)).toBe("from phone!");

		unsubscribe?.();
		custom.handleInput("?");
		expect(seen.at(-1)).toBe("from phone!");
	});
});
