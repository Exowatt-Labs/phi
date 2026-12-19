/**
 * phi remote hub, feature `claudeUsage`: the Anthropic subscription's rate limits, extra usage and
 * spend from Anthropic's OAuth usage / profile endpoints, read with the auth.json `anthropic` OAuth
 * credential only.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CLAUDE_PROFILE_URL,
	CLAUDE_USAGE_URL,
	ClaudeUsageFetcher,
	parseClaudeProfile,
	parseClaudeUsage,
} from "../src/remote/hub/claude-usage.ts";

let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "phi-claude-usage-"));
});

afterEach(() => {
	rmSync(agentDir, { recursive: true, force: true });
});

const PERSONAL = {
	five_hour: { utilization: 42.5, resets_at: "2026-12-18T22:00:00.000Z" },
	seven_day: { utilization: 130, resets_at: 1_798_000_000 },
	seven_day_opus: null,
	seven_day_sonnet: { utilization: 3 },
	seven_day_oauth_apps: null,
	seven_day_cowork: null,
	iguana_necktie: { utilization: 99 },
	limits: [
		{
			kind: "weekly_scoped",
			percent: 61,
			resets_at: "2026-12-22T00:00:00Z",
			scope: { model: { display_name: "Fable" } },
		},
		{ kind: "weekly", percent: 12 }, // the same window as seven_day: listed once
		null,
	],
	extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
};

const ENTERPRISE = {
	five_hour: null,
	seven_day: null,
	seven_day_opus: null,
	extra_usage: {
		is_enabled: true,
		monthly_limit: 6_000_000,
		used_credits: 1_674_746,
		utilization: 27.91,
		currency: "USD",
	},
	spend: { percent: 28, severity: "normal" },
};

const PROFILE = {
	account: { email: "felipe@exowatt.com", full_name: "Felipe Arce", has_claude_max: false },
	organization: {
		name: "Exowatt",
		organization_type: "claude_enterprise",
		seat_tier: "enterprise_standard",
		rate_limit_tier: "default_claude_enterprise",
	},
};

describe("claude usage parsing", () => {
	it("lists the known windows in order, scoped limits, no unknown keys, utilization clamped", () => {
		const parsed = parseClaudeUsage(PERSONAL);
		expect(parsed.windows).toEqual([
			{ key: "five_hour", label: "5-hour", utilization: 42.5, resetsAt: "2026-12-18T22:00:00.000Z" },
			{ key: "seven_day", label: "7-day", utilization: 100, resetsAt: new Date(1_798_000_000_000).toISOString() },
			{ key: "seven_day_sonnet", label: "7-day Sonnet", utilization: 3 },
			{
				key: "limit:weekly_scoped:fable",
				label: "7-day Fable",
				utilization: 61,
				resetsAt: "2026-12-22T00:00:00.000Z",
			},
		]);
		expect(parsed.extraUsage).toEqual({ enabled: false });
		expect(parsed.spend).toBeUndefined();
	});

	it("reads Enterprise usage-based billing and spend with null windows", () => {
		expect(parseClaudeUsage(ENTERPRISE)).toEqual({
			windows: [],
			extraUsage: {
				enabled: true,
				monthlyLimitCents: 6_000_000,
				usedCreditsCents: 1_674_746,
				utilization: 27.91,
				currency: "USD",
			},
			spend: { percent: 28, severity: "normal" },
		});
		// No utilization from Anthropic: computed from the amounts.
		const computed = parseClaudeUsage({ extra_usage: { is_enabled: true, monthly_limit: 2000, used_credits: 500 } });
		expect(computed.extraUsage?.utilization).toBe(25);
	});

	it("reads the profile: identity, org and plan", () => {
		expect(parseClaudeProfile(PROFILE)).toEqual({
			email: "felipe@exowatt.com",
			displayName: "Felipe Arce",
			orgName: "Exowatt",
			orgType: "claude_enterprise",
			seatTier: "enterprise_standard",
			rateLimitTier: "default_claude_enterprise",
			plan: "Enterprise",
		});
		expect(parseClaudeProfile({ account: { display_name: "F", has_claude_max: true } })).toEqual({
			displayName: "F",
			plan: "Claude Max",
		});
		expect(parseClaudeProfile({ account: { has_claude_pro: true } })?.plan).toBe("Claude Pro");
		expect(parseClaudeProfile({ organization: { organization_type: "claude_team" } })?.plan).toBe("Team");
		expect(parseClaudeProfile({})).toBeUndefined();
	});
});

describe("ClaudeUsageFetcher", () => {
	const writeAuth = (data: unknown) => writeFileSync(join(agentDir, "auth.json"), JSON.stringify(data));
	const oauth = {
		anthropic: { type: "oauth", access: "sk-ant-oat01-test", refresh: "refresh", expires: Date.now() + 3_600_000 },
	};

	function fakeFetch(responses: Record<string, () => Response>) {
		const calls: { url: string; init: RequestInit | undefined }[] = [];
		const fn = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			const respond = responses[url];
			if (!respond) throw new Error(`unexpected ${url}`);
			return respond();
		}) as typeof fetch;
		return { fn, calls };
	}
	const json =
		(body: unknown, status = 200) =>
		() =>
			new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

	it("not_configured without an anthropic credential, not_oauth for an API key, no request", async () => {
		const { fn, calls } = fakeFetch({});
		expect(await new ClaudeUsageFetcher({ agentDir, fetch: fn }).get()).toMatchObject({
			status: "not_configured",
			windows: [],
		});
		writeAuth({ anthropic: { type: "api_key", key: "sk-ant-api" } });
		expect(await new ClaudeUsageFetcher({ agentDir, fetch: fn }).get()).toMatchObject({ status: "not_oauth" });
		expect(calls).toEqual([]);
	});

	it("fetches usage and profile with the OAuth token, caches 20 s, refresh bypasses the cache", async () => {
		writeAuth(oauth);
		const { fn, calls } = fakeFetch({ [CLAUDE_USAGE_URL]: json(ENTERPRISE), [CLAUDE_PROFILE_URL]: json(PROFILE) });
		let now = 1_000_000;
		const fetcher = new ClaudeUsageFetcher({ agentDir, fetch: fn, now: () => now });
		const usage = await fetcher.get();
		expect(usage).toMatchObject({
			status: "ok",
			fetchedAt: 1_000_000,
			windows: [],
			account: { email: "felipe@exowatt.com", plan: "Enterprise" },
			extraUsage: { enabled: true, utilization: 27.91, currency: "USD" },
			spend: { percent: 28, severity: "normal" },
		});
		expect(calls.map((c) => c.url).sort()).toEqual([CLAUDE_PROFILE_URL, CLAUDE_USAGE_URL].sort());
		const headers = calls[0].init?.headers as Record<string, string>;
		expect(headers).toMatchObject({
			Authorization: "Bearer sk-ant-oat01-test",
			"anthropic-beta": "oauth-2025-04-20",
			Accept: "application/json",
			"User-Agent": "phi-remote",
		});
		expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);

		now += 10_000;
		expect(await fetcher.get()).toBe(usage);
		expect(calls).toHaveLength(2);
		await fetcher.get({ refresh: true });
		expect(calls).toHaveLength(4);
		now += 20_000;
		await fetcher.get();
		expect(calls).toHaveLength(6);
	});

	it("tolerates a failing profile; reports a failing usage request as an error (not cached)", async () => {
		writeAuth(oauth);
		let usageStatus = 200;
		const { fn, calls } = fakeFetch({
			[CLAUDE_USAGE_URL]: () =>
				json(usageStatus === 200 ? PERSONAL : { error: { message: "bad token" } }, usageStatus)(),
			[CLAUDE_PROFILE_URL]: json({ error: { message: "nope" } }, 500),
		});
		const fetcher = new ClaudeUsageFetcher({ agentDir, fetch: fn });
		const ok = await fetcher.get();
		expect(ok.status).toBe("ok");
		expect(ok.account).toBeUndefined();
		expect(ok.windows.map((w) => w.key)).toContain("five_hour");

		usageStatus = 401;
		const failed = await fetcher.get({ refresh: true });
		expect(failed).toMatchObject({ status: "error", error: "HTTP 401: bad token", windows: [] });
		const before = calls.length;
		await fetcher.get();
		expect(calls.length).toBeGreaterThan(before);
	});
});
