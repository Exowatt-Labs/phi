/**
 * `claude.usage` (feature `claudeUsage`): the rate limits, extra usage and spend of the Anthropic
 * subscription signed in on this machine, from Anthropic's OAuth usage and profile endpoints (the
 * ones Claude Code's /usage reads). Parsing follows FORCA's claude-fetcher.ts: `utilization` is a
 * 0..100 percentage (`used_percentage` on some responses), `resets_at` an ISO time or epoch s / ms.
 */

import type { ClaudeExtraUsage, ClaudeSpend, ClaudeUsageData, ClaudeUsageWindow } from "../protocol.ts";
import { AnthropicOAuth } from "./anthropic-oauth.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
/** Repeated opens within this window answer from memory (`refresh: true` skips it). */
export const CLAUDE_USAGE_CACHE_MS = 20_000;
const REQUEST_TIMEOUT_MS = 10_000;

/** What the hub answers `claude.usage` with. */
export interface ClaudeUsageProvider {
	get(options?: { refresh?: boolean }): Promise<ClaudeUsageData>;
}

export interface ClaudeUsageOptions {
	/** Directory with auth.json (default: phi's agent dir). */
	agentDir?: string;
	fetch?: typeof fetch;
	now?: () => number;
	cacheMs?: number;
}

/** Top-level rate-limit windows in display order. */
const WINDOWS: ReadonlyArray<readonly [key: string, label: string]> = [
	["five_hour", "5-hour"],
	["seven_day", "7-day"],
	["seven_day_opus", "7-day Opus"],
	["seven_day_sonnet", "7-day Sonnet"],
	["seven_day_oauth_apps", "7-day OAuth apps"],
	["seven_day_cowork", "7-day Cowork"],
	// Older responses carried the Fable weekly limit here instead of in `limits`.
	["fable_weekly", "7-day Fable"],
	["fable_seven_day", "7-day Fable"],
	["seven_day_fable", "7-day Fable"],
];

export class ClaudeUsageFetcher implements ClaudeUsageProvider {
	private readonly oauth: AnthropicOAuth;
	private readonly fetch: typeof fetch;
	private readonly now: () => number;
	private readonly cacheMs: number;
	private cached: ClaudeUsageData | undefined;
	private inflight: Promise<ClaudeUsageData> | undefined;

	constructor(options: ClaudeUsageOptions = {}) {
		this.oauth = new AnthropicOAuth(options.agentDir);
		this.fetch = options.fetch ?? fetch;
		this.now = options.now ?? Date.now;
		this.cacheMs = options.cacheMs ?? CLAUDE_USAGE_CACHE_MS;
	}

	/** Cached for `cacheMs` (errors are not cached); concurrent calls share one fetch. */
	async get(options: { refresh?: boolean } = {}): Promise<ClaudeUsageData> {
		const cached = this.cached;
		if (!options.refresh && cached && this.now() - cached.fetchedAt < this.cacheMs) return cached;
		if (!this.inflight) {
			const run = this.load().then((data) => {
				this.cached = data.status === "error" ? undefined : data;
				return data;
			});
			this.inflight = run;
			const clear = () => {
				if (this.inflight === run) this.inflight = undefined;
			};
			run.then(clear, clear);
		}
		return this.inflight;
	}

	private async load(): Promise<ClaudeUsageData> {
		const fail = (error: string): ClaudeUsageData => ({
			status: "error",
			fetchedAt: this.now(),
			error,
			windows: [],
		});
		let token: string;
		try {
			const state = await this.oauth.resolve();
			if (state.status !== "ok") return { status: state.status, fetchedAt: this.now(), windows: [] };
			token = state.accessToken;
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		const [usage, profile] = await Promise.all([
			this.getJson(CLAUDE_USAGE_URL, token),
			// Best effort: identity only.
			this.getJson(CLAUDE_PROFILE_URL, token).catch(() => undefined),
		]).catch((error: unknown) => [error, undefined] as const);
		if (usage instanceof Error) return fail(usage.message);
		if (!isRecord(usage)) return fail("unexpected usage response");
		const parsed = parseClaudeUsage(usage);
		const account = isRecord(profile) ? parseClaudeProfile(profile) : undefined;
		return {
			status: "ok",
			fetchedAt: this.now(),
			...(account ? { account } : {}),
			...parsed,
		};
	}

	private async getJson(url: string, token: string): Promise<unknown> {
		let res: Response;
		try {
			res = await this.fetch(url, {
				headers: {
					Authorization: `Bearer ${token}`,
					"anthropic-beta": "oauth-2025-04-20",
					Accept: "application/json",
					"User-Agent": "phi-remote",
				},
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			const name = (error as { name?: unknown } | undefined)?.name;
			throw new Error(
				name === "TimeoutError" || name === "AbortError"
					? "Anthropic did not answer within 10s"
					: `could not reach Anthropic: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!res.ok) {
			let detail = "";
			try {
				const body = (await res.json()) as { error?: { message?: unknown } };
				if (typeof body?.error?.message === "string") detail = `: ${body.error.message.slice(0, 200)}`;
			} catch {
				// no JSON body
			}
			throw new Error(`HTTP ${res.status}${detail}`);
		}
		try {
			return await res.json();
		} catch {
			throw new Error("Anthropic returned invalid JSON");
		}
	}
}

/** The windows, extra usage and spend of an `/api/oauth/usage` response. */
export function parseClaudeUsage(
	data: Record<string, unknown>,
): Pick<ClaudeUsageData, "windows" | "extraUsage" | "spend"> {
	const windows: ClaudeUsageWindow[] = [];
	const add = (window: ClaudeUsageWindow | undefined) => {
		if (window && !windows.some((w) => w.label === window.label)) windows.push(window);
	};
	const limits = Array.isArray(data.limits) ? data.limits.filter(isRecord) : [];
	for (const [key, label] of WINDOWS) {
		// A structured weekly Fable limit wins over the legacy fields.
		if (label === "7-day Fable" && limits.some((limit) => limitLabel(limit) === label)) continue;
		const raw = data[key];
		if (isRecord(raw)) add(toWindow(key, label, raw));
	}
	for (const limit of limits) {
		const label = limitLabel(limit);
		if (!label) continue;
		const kind = typeof limit.kind === "string" ? limit.kind : "";
		const model = scopedModel(limit);
		add(toWindow(`limit:${kind}${model ? `:${model.toLowerCase()}` : ""}`, label, limit));
	}
	const extraUsage = isRecord(data.extra_usage) ? parseExtraUsage(data.extra_usage, data) : undefined;
	const spend = isRecord(data.spend) ? parseSpend(data.spend) : undefined;
	return { windows, ...(extraUsage ? { extraUsage } : {}), ...(spend ? { spend } : {}) };
}

/** Identity and plan of an `/api/oauth/profile` response; undefined when it names nothing. */
export function parseClaudeProfile(data: Record<string, unknown>): ClaudeUsageData["account"] {
	const account = isRecord(data.account) ? data.account : {};
	const org = isRecord(data.organization) ? data.organization : {};
	const orgType = text(org.organization_type);
	const flag = (key: string) => account[key] === true || org[key] === true;
	const plan =
		orgType === "claude_enterprise"
			? "Enterprise"
			: orgType === "claude_team"
				? "Team"
				: flag("has_claude_max") || orgType === "claude_max"
					? "Claude Max"
					: flag("has_claude_pro") || orgType === "claude_pro"
						? "Claude Pro"
						: undefined;
	const out = {
		email: text(account.email) ?? text(account.email_address),
		displayName: text(account.display_name) ?? text(account.full_name),
		orgName: text(org.name),
		orgType,
		seatTier: text(org.seat_tier),
		rateLimitTier: text(org.rate_limit_tier),
		plan,
	};
	const entries = Object.entries(out).filter(([, value]) => value !== undefined);
	return entries.length > 0 ? (Object.fromEntries(entries) as ClaudeUsageData["account"]) : undefined;
}

function toWindow(key: string, label: string, raw: Record<string, unknown>): ClaudeUsageWindow | undefined {
	const used = [raw.utilization, raw.used_percentage, raw.percent].find(
		(value): value is number => typeof value === "number" && Number.isFinite(value),
	);
	if (used === undefined) return undefined;
	const resetsAt = resetTime(raw.resets_at);
	return { key, label, utilization: clampPercent(used), ...(resetsAt ? { resetsAt } : {}) };
}

/** A `limits[]` entry's label: "7-day Fable" for `weekly_scoped` on Fable, "5-hour" for `five_hour`. */
function limitLabel(limit: Record<string, unknown>): string | undefined {
	const kind = typeof limit.kind === "string" ? limit.kind : "";
	const model = scopedModel(limit);
	const base =
		kind === "weekly" || kind === "weekly_scoped" || kind === "seven_day"
			? "7-day"
			: kind === "five_hour" || kind === "session"
				? "5-hour"
				: kind.replace(/_/g, " ").trim();
	const label = [base, model].filter(Boolean).join(" ");
	return label || undefined;
}

function scopedModel(limit: Record<string, unknown>): string | undefined {
	const scope = isRecord(limit.scope) ? limit.scope : undefined;
	const model = scope && isRecord(scope.model) ? scope.model : undefined;
	return text(model?.display_name);
}

function parseExtraUsage(raw: Record<string, unknown>, data: Record<string, unknown>): ClaudeExtraUsage {
	const limit = finite(raw.monthly_limit);
	const used = finite(raw.used_credits);
	const utilization =
		finite(raw.utilization) ??
		(limit !== undefined && used !== undefined && limit > 0 ? (used / limit) * 100 : undefined);
	const currency = text(raw.currency) ?? text(raw.currency_code) ?? text(data.currency) ?? text(data.currency_code);
	return {
		enabled: raw.is_enabled === true,
		...(limit !== undefined ? { monthlyLimitCents: limit } : {}),
		...(used !== undefined ? { usedCreditsCents: used } : {}),
		...(utilization !== undefined ? { utilization: clampPercent(utilization) } : {}),
		...(currency ? { currency } : {}),
	};
}

function parseSpend(raw: Record<string, unknown>): ClaudeSpend | undefined {
	const percent = finite(raw.percent) ?? finite(raw.utilization);
	const severity = text(raw.severity);
	if (percent === undefined && !severity) return undefined;
	return { ...(percent !== undefined ? { percent } : {}), ...(severity ? { severity } : {}) };
}

/** ISO 8601 of an ISO time, an epoch in seconds or ms, or a numeric string of either. */
function resetTime(value: unknown): string | undefined {
	let ms: number | undefined;
	const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
	if (Number.isFinite(numeric)) ms = numeric > 10_000_000_000 ? numeric : numeric * 1000;
	else if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) ms = parsed;
	}
	return ms === undefined ? undefined : new Date(ms).toISOString();
}

function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, value));
}

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
