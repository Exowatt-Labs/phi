/**
 * Event-bus contract between the inline-display extension and the remote extension (phi remote).
 *
 * A running display publishes its screen on `INLINE_LIVE_CHANNEL`; the remote bridge throttles it to the hub, which
 * forwards it to phones (docs/remote-protocol.md, "Inline displays"). Keys and resize requests from a phone come back
 * on `INLINE_INPUT_CHANNEL`. `INLINE_REMOTE_CHANNEL` tells the display whether a hub that understands live displays is
 * connected, so the extra work (a pty proxy, capturing animation frames) happens only when a phone could see it.
 */

export const INLINE_LIVE_CHANNEL = "phi:inline-live";
export const INLINE_INPUT_CHANNEL = "phi:inline-input";
export const INLINE_REMOTE_CHANNEL = "phi:inline-remote";

/** The whole current screen of a running display (`lines`: every row, SGR-only ANSI). */
export interface InlineLiveFrameEvent {
	type: "frame";
	toolCallId: string;
	cols: number;
	rows: number;
	lines: string[];
	title?: string;
	interactive?: boolean;
	sizing: "terminal" | "phone";
	cursor?: [number, number];
}

export interface InlineLiveEndEvent {
	type: "end";
	toolCallId: string;
}

export type InlineLiveEvent = InlineLiveFrameEvent | InlineLiveEndEvent;

/** Keys (`data`, what a terminal would send) or a new size for a running display. */
export interface InlineInputEvent {
	toolCallId: string;
	data?: string;
	cols?: number;
	rows?: number;
}

export interface InlineRemoteEvent {
	/** A hub with the `inline` feature is connected: phones may be watching. */
	watching: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isInlineLiveEvent(value: unknown): value is InlineLiveEvent {
	if (!isRecord(value) || typeof value.toolCallId !== "string") return false;
	if (value.type === "end") return true;
	return (
		value.type === "frame" &&
		typeof value.cols === "number" &&
		typeof value.rows === "number" &&
		Array.isArray(value.lines) &&
		(value.sizing === "terminal" || value.sizing === "phone")
	);
}

export function isInlineInputEvent(value: unknown): value is InlineInputEvent {
	return isRecord(value) && typeof value.toolCallId === "string";
}

export function isInlineRemoteEvent(value: unknown): value is InlineRemoteEvent {
	return isRecord(value) && typeof value.watching === "boolean";
}
