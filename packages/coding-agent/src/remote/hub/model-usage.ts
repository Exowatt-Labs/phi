/**
 * Feature `modelsUsage`: how often each model answered on this machine over the last 60 days
 * (`ModelInfo.usage`), from the stored session transcripts the history index already folds, and
 * which `models` entries are duplicates a picker should list only in search (`ModelInfo.hidden`):
 *
 * - regional inference-profile copies (`us.` / `eu.` / `global.` / ... `anthropic.claude-…`): one
 *   entry per model stays listed, the one used most, else the one for this machine's AWS region,
 *   else `global.`, else the unprefixed id;
 * - dated snapshots (`claude-haiku-4-5-20251001`) when the same provider lists the undated alias.
 *
 * A model used in the window, or the reply's `current` model, is never hidden.
 *
 * Usage is cached for 10 minutes; a computation waits at most 1.5 s for the index refresh (the
 * first build after the hub starts can take longer), then answers with partial counts (not cached).
 */

import type { ModelInfo, ModelsPayload, ModelUsage } from "../protocol.ts";
import type { ModelUseCount, SessionHistoryIndex } from "./history.ts";

export const MODEL_USAGE_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;
export const MODEL_USAGE_CACHE_MS = 10 * 60 * 1000;
/** Longest wait for the history index before a `models` reply goes out with partial counts. */
export const MODEL_USAGE_WAIT_MS = 1500;

export interface ModelUsageOptions {
	now?: () => number;
	cacheMs?: number;
	waitMs?: number;
}

type UsageSource = Pick<SessionHistoryIndex, "refresh" | "modelUsage">;

export class ModelUsageCache {
	private readonly now: () => number;
	private readonly cacheMs: number;
	private readonly waitMs: number;
	private readonly history: UsageSource;
	private cached: { at: number; usage: Map<string, ModelUseCount> } | undefined;
	private computing: Promise<Map<string, ModelUseCount>> | undefined;

	constructor(history: UsageSource, options: ModelUsageOptions = {}) {
		this.history = history;
		this.now = options.now ?? Date.now;
		this.cacheMs = options.cacheMs ?? MODEL_USAGE_CACHE_MS;
		this.waitMs = options.waitMs ?? MODEL_USAGE_WAIT_MS;
	}

	/** Usage by `provider/id`. Never rejects: an index failure answers with what it has. */
	get(): Promise<Map<string, ModelUseCount>> {
		if (this.cached && this.now() - this.cached.at < this.cacheMs) return Promise.resolve(this.cached.usage);
		this.computing ??= this.compute().finally(() => {
			this.computing = undefined;
		});
		return this.computing;
	}

	private async compute(): Promise<Map<string, ModelUseCount>> {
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
		let usage: Map<string, ModelUseCount>;
		try {
			usage = this.history.modelUsage(this.now() - MODEL_USAGE_WINDOW_MS);
		} catch {
			return new Map();
		}
		if (refreshed) this.cached = { at: this.now(), usage };
		return usage;
	}
}

// ---------------------------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------------------------

/** Bedrock cross-region inference-profile prefixes: `us.anthropic.claude-…`, `global.meta.llama…`. */
const GEO_PREFIX_RE = /^(us|us-gov|eu|apac|au|jp|ca|in|global)\.(?=[a-z][a-z0-9]*\.)/;
const DATED_RE = /^(.+?)-(\d{8}|\d{4}-\d{2}-\d{2})$/;

/** The inference-profile prefixes to prefer for an AWS region, best first (`global` comes after). */
export function geoPrefixesForRegion(region: string | undefined): string[] {
	const r = (region ?? "").trim().toLowerCase();
	if (!r) return ["us"];
	if (r.startsWith("us-gov-")) return ["us-gov", "us"];
	if (r.startsWith("us-")) return ["us"];
	if (r.startsWith("eu-")) return ["eu"];
	if (r.startsWith("ca-")) return ["ca", "us"];
	if (r === "ap-southeast-2" || r === "ap-southeast-4") return ["au", "apac"];
	if (r === "ap-northeast-1" || r === "ap-northeast-3") return ["jp", "apac"];
	if (r.startsWith("ap-south-")) return ["in", "apac"];
	if (r.startsWith("ap-")) return ["apac"];
	return [];
}

const key = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

function moreUsed(a: ModelUsage | undefined, b: ModelUsage | undefined): number {
	return (
		(b?.sessions ?? 0) - (a?.sessions ?? 0) ||
		(b?.uses ?? 0) - (a?.uses ?? 0) ||
		(b?.lastUsedAt ?? 0) - (a?.lastUsedAt ?? 0)
	);
}

/**
 * The `provider/id` keys of duplicate entries (see the module doc). `keep`: keys never hidden (the
 * reply's current model). `region`: this machine's AWS region (`AWS_REGION`).
 */
export function duplicateModels(
	models: readonly Pick<ModelInfo, "provider" | "id" | "usage">[],
	options: { keep?: ReadonlySet<string>; region?: string } = {},
): Set<string> {
	const keep = options.keep ?? new Set<string>();
	const hidden = new Set<string>();
	const pinned = (m: Pick<ModelInfo, "provider" | "id" | "usage">) => (m.usage?.sessions ?? 0) > 0 || keep.has(key(m));
	const order = [...geoPrefixesForRegion(options.region), "global", ""];
	const rank = (prefix: string) => {
		const i = order.indexOf(prefix);
		return i === -1 ? order.length : i;
	};

	// Regional copies: one listed entry per provider + unprefixed id.
	const geo = new Map<string, { model: Pick<ModelInfo, "provider" | "id" | "usage">; prefix: string }[]>();
	for (const m of models) {
		const prefix = GEO_PREFIX_RE.exec(m.id)?.[1] ?? "";
		const base = prefix ? m.id.slice(prefix.length + 1) : m.id;
		const group = `${m.provider}\0${base}`;
		const list = geo.get(group);
		if (list) list.push({ model: m, prefix });
		else geo.set(group, [{ model: m, prefix }]);
	}
	for (const list of geo.values()) {
		if (list.length < 2 || !list.some((e) => e.prefix)) continue;
		const sorted = [...list].sort(
			(a, b) =>
				moreUsed(a.model.usage, b.model.usage) ||
				rank(a.prefix) - rank(b.prefix) ||
				a.model.id.localeCompare(b.model.id),
		);
		for (const { model } of sorted.slice(1)) if (!pinned(model)) hidden.add(key(model));
	}

	// Dated snapshots of a listed alias (same provider).
	const ids = new Set(models.map((m) => key(m)));
	for (const m of models) {
		const dated = DATED_RE.exec(m.id);
		if (!dated || pinned(m)) continue;
		if (ids.has(`${m.provider}/${dated[1]}`) || ids.has(`${m.provider}/${dated[1]}-latest`)) hidden.add(key(m));
	}
	return hidden;
}

/**
 * A `models` payload with feature `modelsUsage`: `usage` on every model used in the window and
 * `hidden` on duplicates. Entries are copied; the payload's other fields are kept.
 */
export function decorateModels<T extends ModelsPayload>(
	payload: T,
	usage: ReadonlyMap<string, ModelUseCount>,
	region: string | undefined = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
): T {
	const models: ModelInfo[] = payload.models.map((m) => {
		const { usage: _old, hidden: _hidden, ...rest } = m;
		const use = usage.get(key(m));
		return use ? { ...rest, usage: { uses: use.uses, sessions: use.sessions, lastUsedAt: use.lastUsedAt } } : rest;
	});
	const keep = new Set<string>(payload.current ? [key(payload.current)] : []);
	const hidden = duplicateModels(models, { keep, region });
	return { ...payload, models: models.map((m) => (hidden.has(key(m)) ? { ...m, hidden: true as const } : m)) };
}
