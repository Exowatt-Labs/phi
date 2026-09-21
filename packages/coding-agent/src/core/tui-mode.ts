/**
 * `PI_TUI_MODE` — the human reads phi's own terminal UI, not an embedding chat UI.
 *
 * The `session_state` and `loop_control` tool descriptions are written for embedders whose
 * chat UI (P3 Code) shows only the assistant text after the turn's last tool call and folds
 * everything before it behind "Worked for…". That wording teaches a model that the tool's
 * `question` argument is the delivery channel for its ask. In phi's own TUI that argument is
 * collapsed into a one-line tool row, so the human never sees the ask — measured on this
 * machine at 12 of the last 40 `awaiting-human` turns ending on a line like `Waiting for
 * "saved".` with the real request hidden in the tool call.
 *
 * Off by default so every embedder keeps today's behavior byte-for-byte. A terminal user
 * (Forca pane, plain shell) sets `PI_TUI_MODE=1` to get terminal-appropriate wording and a
 * visible awaiting-human line. Read once per process at extension registration.
 */
export const TUI_MODE_ENV = "PI_TUI_MODE";

const ENABLED_VALUES = new Set(["1", "true", "on", "yes"]);

export function isTuiMode(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[TUI_MODE_ENV];
	if (raw === undefined) return false;
	return ENABLED_VALUES.has(raw.trim().toLowerCase());
}
