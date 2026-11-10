/**
 * Pinned order of the extension widgets stacked above and below the editor.
 *
 * The built-in boards re-call `ctx.ui.setWidget` on every tick, and the widget maps are
 * insertion-ordered, so the board that updated last used to move to the bottom of the stack:
 * the subagents, waiting-on and threads boards kept swapping places with recent activity.
 * The stack is now ordered by a fixed rank instead, top to bottom:
 *
 *   loop → overseer threads → waiting on → subagents → any other widget → /btw panel
 *
 * Longest-lived boards sit on top, the shortest-lived nearest the editor, and the /btw panel
 * (which takes focus) is always directly above the editor. Widgets that are not in the list keep
 * the order in which they first appeared this session, so re-mounting or re-rendering one never
 * moves it.
 */
export const PINNED_WIDGET_ORDER: readonly string[] = ["loop", "overseer", "waiting", "subagents"];

/** Widgets always rendered last (closest to the editor), in this order. */
export const LAST_WIDGET_ORDER: readonly string[] = ["btw"];

export class WidgetOrder {
	private readonly firstSeen = new Map<string, number>();

	private rank(key: string): number {
		const pinned = PINNED_WIDGET_ORDER.indexOf(key);
		if (pinned >= 0) return pinned;
		const last = LAST_WIDGET_ORDER.indexOf(key);
		if (last >= 0) return PINNED_WIDGET_ORDER.length + 1 + last;
		return PINNED_WIDGET_ORDER.length;
	}

	private seen(key: string): number {
		let index = this.firstSeen.get(key);
		if (index === undefined) {
			index = this.firstSeen.size;
			this.firstSeen.set(key, index);
		}
		return index;
	}

	/**
	 * `keys` in pinned render order. Once a key has been seen, where it lands no longer depends on
	 * the order of `keys`, so re-setting a widget (which moves it to the end of its map) never moves it.
	 */
	sort(keys: Iterable<string>): string[] {
		const list = Array.from(keys);
		for (const key of list) this.seen(key);
		return list.sort((a, b) => this.rank(a) - this.rank(b) || this.seen(a) - this.seen(b));
	}
}
