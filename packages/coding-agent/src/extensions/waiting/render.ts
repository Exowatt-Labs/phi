/** Themed board + footer chip for the `waiting_on` widget (sits above the editor, like the subagents board). */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { SPINNER_FRAMES } from "../subagents/format.ts";
import { formatClock, formatDuration, MAX_UNANSWERED_HEARTBEATS, progressBar, type Wait } from "./state.ts";

/** Slow spinner: the board re-renders every second, so one frame per second reads as "alive", not busy. */
function pulse(now: number): string {
	return SPINNER_FRAMES[Math.floor(now / 1000) % SPINNER_FRAMES.length];
}

function glyph(w: Wait, now: number, theme: Theme): string {
	switch (w.status) {
		case "waiting":
			return theme.fg("accent", pulse(now));
		case "done":
			return theme.fg("success", "✓");
		case "failed":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
	}
}

export function buildWaitRow(w: Wait, theme: Theme, now: number, labelWidth: number, width: number): string {
	const label = truncateToWidth(w.what, labelWidth, "…");
	const pad = " ".repeat(Math.max(0, labelWidth - visibleWidth(label)));
	const segs: string[] = [];
	if (w.progress !== undefined) {
		const barW = width >= 110 ? 18 : width >= 80 ? 12 : 6;
		segs.push(
			`${theme.fg(w.status === "waiting" ? "accent" : "success", progressBar(w.progress, barW))} ${theme.bold(`${Math.round(w.progress)}%`)}`,
		);
	}
	const end = w.endedAt ?? now;
	segs.push(theme.fg("muted", `${formatDuration(end - w.startedAt)} elapsed`));
	if (w.status === "waiting") {
		segs.push(theme.fg("dim", `since ${formatClock(w.startedAt, now)}`));
		if (w.etaAt !== undefined) {
			segs.push(
				w.etaAt >= now
					? theme.fg("muted", `ETA ${formatClock(w.etaAt, now)} (${formatDuration(w.etaAt - now)})`)
					: theme.fg("warning", `ETA passed ${formatDuration(now - w.etaAt)} ago`),
			);
		}
		if (w.heartbeatMinutes) {
			segs.push(
				w.unanswered >= MAX_UNANSWERED_HEARTBEATS
					? theme.fg("warning", "♡ paused")
					: theme.fg("dim", `♡ ${formatDuration(Math.max(0, (w.nextBeatAt ?? now) - now))}`),
			);
		}
	} else {
		segs.push(theme.fg(w.status === "failed" ? "error" : "muted", w.status));
	}
	const tail = w.result ?? w.detail;
	if (tail) segs.push(theme.fg("dim", tail));
	const name = w.status === "waiting" ? theme.fg("text", label) : theme.fg("muted", label);
	return `  ${glyph(w, now, theme)} ${name}${pad}  ${segs.join(theme.fg("dim", " · "))}`;
}

export function buildWaitBoard(waits: Wait[], theme: Theme, now: number, width: number, maxRows = 6): string[] {
	const active = waits.filter((w) => w.status === "waiting");
	const header = `${theme.fg(active.length ? "accent" : "success", "◷")} ${theme.fg("accent", theme.bold("waiting on"))} ${theme.fg(
		"muted",
		active.length ? `${active.length} thing${active.length === 1 ? "" : "s"} outside this agent` : "settled",
	)}${theme.fg("dim", " · /waits")}`;
	const labelWidth = Math.min(36, Math.max(8, ...waits.map((w) => visibleWidth(w.what))));
	const shown = waits.slice(0, maxRows);
	const lines = [header, ...shown.map((w) => buildWaitRow(w, theme, now, labelWidth, width))];
	if (waits.length > shown.length) lines.push(theme.fg("muted", `  … +${waits.length - shown.length} more`));
	return lines.map((l) => truncateToWidth(l, Math.max(1, width), "…"));
}

export function footerText(waits: Wait[], now: number): string | undefined {
	const active = waits.filter((w) => w.status === "waiting");
	if (!active.length) return undefined;
	const w = active[0];
	const bits = [`◷ waiting: ${w.what.length > 28 ? `${w.what.slice(0, 27)}…` : w.what}`];
	if (w.progress !== undefined) bits.push(`${Math.round(w.progress)}%`);
	if (w.etaAt !== undefined) bits.push(w.etaAt >= now ? `ETA ${formatDuration(w.etaAt - now)}` : "ETA passed");
	else bits.push(formatDuration(now - w.startedAt));
	if (active.length > 1) bits.push(`+${active.length - 1}`);
	return bits.join(" · ");
}
