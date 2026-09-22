import { isTuiMode } from "./tui-mode.ts";

/**
 * Feature flag for the context-aware compaction ladder (late-applied background summary,
 * `context-budget` budget line, `checkpoint` tool, pinned constraints, summarizer default).
 *
 * Enabled only under `PI_TUI_MODE=1` (see tui-mode.ts) so embedders keep today's behavior
 * byte-for-byte. `PI_CONTEXT_BUDGET=off` opts a TUI user back out. Read per call so tests can
 * flip the environment.
 */
export const CONTEXT_BUDGET_ENV = "PI_CONTEXT_BUDGET";

export function contextAwareCompactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	if (!isTuiMode(env)) return false;
	const raw = env[CONTEXT_BUDGET_ENV]?.trim().toLowerCase();
	return raw !== "off" && raw !== "0" && raw !== "false";
}
