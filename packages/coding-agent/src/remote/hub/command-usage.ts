/**
 * `commands.usage`: how often the user invoked each slash command / skill on this machine over the
 * last 60 days, from the stored session transcripts the history index already reads (it records
 * the invocations while folding user messages, so this costs no extra file reads).
 *
 * Cached for 10 minutes; a computation waits at most a few seconds for the index refresh (the
 * refresh itself yields to the event loop), then answers with what the index has.
 */

import type { CommandUsage } from "../protocol.ts";
import type { SessionHistoryIndex } from "./history.ts";

export const COMMAND_USAGE_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
export const COMMAND_USAGE_CACHE_MS = 10 * 60 * 1000;
/** Longest wait for the history index before answering with a partial count. */
export const COMMAND_USAGE_WAIT_MS = 5000;
const MAX_ITEMS = 300;

export interface CommandUsageOptions {
	now?: () => number;
	cacheMs?: number;
	waitMs?: number;
}

export interface CommandUsageResult {
	items: CommandUsage[];
	/** The history index was still being built: the counts are partial (and not cached). */
	indexing?: true;
}

type UsageSource = Pick<SessionHistoryIndex, "refresh" | "commandUsage">;

export class CommandUsageCache {
	private readonly now: () => number;
	private readonly cacheMs: number;
	private readonly waitMs: number;
	private cached: { at: number; result: CommandUsageResult } | undefined;
	private computing: Promise<CommandUsageResult> | undefined;

	private readonly history: UsageSource;

	constructor(history: UsageSource, options: CommandUsageOptions = {}) {
		this.history = history;
		this.now = options.now ?? Date.now;
		this.cacheMs = options.cacheMs ?? COMMAND_USAGE_CACHE_MS;
		this.waitMs = options.waitMs ?? COMMAND_USAGE_WAIT_MS;
	}

	get(): Promise<CommandUsageResult> {
		if (this.cached && this.now() - this.cached.at < this.cacheMs) return Promise.resolve(this.cached.result);
		this.computing ??= this.compute().finally(() => {
			this.computing = undefined;
		});
		return this.computing;
	}

	private async compute(): Promise<CommandUsageResult> {
		let timer: NodeJS.Timeout | undefined;
		const refreshed = await Promise.race([
			this.history.refresh().then(
				() => true,
				() => true,
			),
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), this.waitMs);
				timer.unref?.();
			}),
		]);
		if (timer) clearTimeout(timer);
		const usage = this.history.commandUsage(this.now() - COMMAND_USAGE_WINDOW_MS);
		const items: CommandUsage[] = [...usage]
			.map(([name, { uses, lastUsedAt }]) => ({ name, uses, lastUsedAt }))
			.sort((a, b) => b.uses - a.uses || b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name))
			.slice(0, MAX_ITEMS);
		const result: CommandUsageResult = refreshed ? { items } : { items, indexing: true };
		if (refreshed) this.cached = { at: this.now(), result };
		return result;
	}
}
