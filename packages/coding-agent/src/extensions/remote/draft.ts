/**
 * Draft sync (docs/remote-protocol.md, "Draft sync"): the terminal editor's unsent text and the
 * phone composer's are one buffer. This holds the session's side of it: the current `DraftView`,
 * its `rev`, and the conflict rule for phone updates. The bridge owns emission and the hub wire.
 *
 * Conflict rule: a phone update applies iff its `baseRev` is at least the rev of the last change
 * NOT made by that phone. Several in-flight sends from one phone all apply (each builds on its own
 * previous one); a terminal keystroke (or another phone) after the phone's base makes it lose, and
 * the reply hands the phone the winning draft. The terminal wins races.
 */

import type { ExtensionContext } from "../../core/extensions/types.ts";
import { DRAFT_MAX_CHARS, type DraftArgs, type DraftResult, type DraftView } from "../../remote/protocol.ts";

/** At most one `draft` event per this many ms after the first one (trailing edge carries the last text). */
export const DRAFT_INTERVAL_MS = 80;
/** `PHI_REMOTE_DRAFT=0` turns draft sync off. */
export const DRAFT_ENV = "PHI_REMOTE_DRAFT";

/** The terminal editor as draft sync sees it (`ctx.ui` in interactive mode). */
export interface DraftEditor {
	/** The whole text, paste markers expanded. */
	getText(): string;
	/** Replace the text, cursor at the end. */
	setText(text: string): void;
	/** Called after every change (also for `setText`); returns an unsubscribe function. */
	onChange(listener: (text: string) => void): () => void;
}

/**
 * The editor of an interactive terminal session, unless draft sync is off (`PHI_REMOTE_DRAFT=0`).
 * Headless (hub-spawned), RPC, print and JSON sessions have none.
 */
export function draftEditorOf(
	ctx: ExtensionContext,
	env: NodeJS.ProcessEnv,
	spawnId?: string,
): DraftEditor | undefined {
	if (env[DRAFT_ENV] === "0" || spawnId || ctx.mode !== "tui") return undefined;
	const ui = ctx.ui as ExtensionContext["ui"] | undefined;
	const onEditorChange = ui?.onEditorChange?.bind(ui);
	if (!ui || !onEditorChange) return undefined;
	return {
		getText: () => ui.getEditorText(),
		setText: (text) => ui.setEditorText(text),
		onChange: onEditorChange,
	};
}

/** Revs continue across session replacement (/new, /resume, /fork) in one process. */
const processRev = { value: 0 };

export interface DraftSyncOptions {
	editor: DraftEditor;
	/** The draft changed (either side); the bridge sends it on. */
	onChange: (origin: DraftView["origin"]) => void;
	now?: () => number;
	/** Rev counter (tests); defaults to the process-wide one. */
	counter?: { value: number };
}

export class DraftSync {
	private readonly editor: DraftEditor;
	private readonly notify: DraftSyncOptions["onChange"];
	private readonly now: () => number;
	private readonly counter: { value: number };
	private readonly unsubscribe: () => void;
	private view: DraftView;
	/** The editor's real text (differs from `view.text` while it is too long). */
	private editorText: string;
	/** Rev of the last terminal change. */
	private lastTuiRev: number;
	/** Rev of the last change per phone. */
	private readonly lastByDevice = new Map<string, number>();
	/** Our own `setText` is running: its change notification is not a terminal change. */
	private applying = false;
	private disposed = false;

	constructor(options: DraftSyncOptions) {
		this.editor = options.editor;
		this.notify = options.onChange;
		this.now = options.now ?? Date.now;
		this.counter = options.counter ?? processRev;
		this.editorText = this.editor.getText();
		this.lastTuiRev = this.counter.value;
		this.view = this.tuiView(this.editorText, this.counter.value, undefined);
		this.unsubscribe = this.editor.onChange((text) => {
			if (!this.applying) this.observe(text);
		});
	}

	/** The current draft (snapshot state, `draft` events). */
	current(): DraftView {
		return this.view;
	}

	/** `draft` op: a phone's composer text. Throws nothing; the caller validated `args`. */
	apply(args: DraftArgs): DraftResult {
		// A terminal draft too long to sync cannot be replaced from a phone that never saw it.
		if (this.view.tooLong) return { applied: false, draft: this.view };
		if (args.text === this.view.text) return { applied: true, draft: this.view };
		if (args.baseRev < this.lastRevNotFrom(args.deviceId)) return { applied: false, draft: this.view };
		this.applying = true;
		try {
			this.editor.setText(args.text);
		} finally {
			this.applying = false;
		}
		// What the editor holds now (it normalizes line endings and tabs).
		const text = this.editor.getText();
		this.editorText = text;
		const rev = ++this.counter.value;
		this.lastByDevice.set(args.deviceId, rev);
		this.view = {
			text: text.length <= DRAFT_MAX_CHARS ? text : args.text,
			rev,
			origin: "app",
			deviceId: args.deviceId,
			clientRev: args.clientRev,
			at: this.now(),
		};
		this.notify("app");
		return { applied: true, draft: this.view };
	}

	/** Whether `text` (an app prompt) is what the editor holds, ignoring surrounding whitespace. */
	matches(text: string): boolean {
		const draft = this.editorText.trim();
		return draft.length > 0 && draft === text.trim();
	}

	/** Empty the editor (the phone sent the co-typed draft); synced like a terminal change. */
	clear(): void {
		if (this.disposed) return;
		this.editor.setText("");
		this.observe(this.editor.getText());
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribe();
	}

	/** An editor change: from the terminal unless we are applying a phone's text. */
	private observe(text: string): void {
		if (this.disposed || text === this.editorText) return;
		this.editorText = text;
		const rev = ++this.counter.value;
		this.lastTuiRev = rev;
		this.view = this.tuiView(text, rev, this.view.text);
		this.notify("tui");
	}

	private tuiView(text: string, rev: number, lastSynced: string | undefined): DraftView {
		if (text.length <= DRAFT_MAX_CHARS) return { text, rev, origin: "tui", at: this.now() };
		return { text: lastSynced ?? "", rev, origin: "tui", at: this.now(), tooLong: true };
	}

	private lastRevNotFrom(deviceId: string): number {
		let rev = this.lastTuiRev;
		for (const [device, deviceRev] of this.lastByDevice) {
			if (device !== deviceId && deviceRev > rev) rev = deviceRev;
		}
		return rev;
	}
}
