import type { StaticAttribution } from "../../core/attribution.ts";
import type { Attributes, OtelConfig, Redactor } from "./types.ts";

/** Parse "k=v,k2=v2" into a record; skips malformed pairs. */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!raw) return out;
	for (const pair of raw.split(",")) {
		const eq = pair.indexOf("=");
		if (eq <= 0) continue;
		const key = pair.slice(0, eq).trim();
		const value = pair.slice(eq + 1).trim();
		if (key) out[key] = value;
	}
	return out;
}

/**
 * Telemetry is on by default and inert without an endpoint. Every content stream (prompts, tool
 * args, tool results) is off unless its env var is exactly "1" (2026-11-02 AI-content retention
 * policy, defaults flipped 2026-11-05).
 */
export function parseOtelConfig(env: Readonly<Record<string, string | undefined>>): OtelConfig {
	const endpoint = (env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim();
	const interval = Number.parseInt(env.PHI_OTEL_METRIC_INTERVAL_MS ?? "", 10);
	return {
		enabled: env.PHI_OTEL !== "0",
		endpoint: endpoint === "" ? undefined : endpoint,
		headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
		serviceName: env.OTEL_SERVICE_NAME || "phi",
		logPrompts: env.PHI_OTEL_LOG_PROMPTS === "1",
		logToolContent: env.PHI_OTEL_LOG_TOOL_CONTENT === "1",
		logToolDetails: env.PHI_OTEL_LOG_TOOL_DETAILS === "1",
		metricIntervalMs: Number.isFinite(interval) && interval >= 1000 ? interval : 15_000,
	};
}

export function createRedactor(config: OtelConfig): Redactor {
	return {
		maybePrompt: (text) => (config.logPrompts && typeof text === "string" ? text : undefined),
		maybeToolContent: (text) => (config.logToolContent && text !== undefined ? text : undefined),
		maybeToolArgs: (args) => (config.logToolDetails ? args : undefined),
	};
}

/** Drop undefined-valued keys. */
export function compactAttributes(attrs: Attributes): Attributes {
	const out: Attributes = {};
	for (const [key, value] of Object.entries(attrs)) if (value !== undefined) out[key] = value;
	return out;
}

/** Exowatt stack signal from the env (forca runner/worktree, feads board/agent). */
export function stackAttributes(env: Readonly<Record<string, string | undefined>>): Attributes {
	return compactAttributes({
		"forca.worktree": env.FORCA_WORKTREE ?? env.ORCA_WORKTREE,
		"forca.runner": env.FORCA_RUNNER ?? env.ORCA_RUNNER,
		"forca.card_id": env.FORCA_CARD_ID ?? env.ORCA_CARD_ID,
		"feads.board": env.FEADS_BOARD,
		"feads.agent": env.FEADS_AGENT ?? env.FEADS_ACTOR,
	});
}

/**
 * OTLP resource attributes. With the collector's `resource_to_telemetry_conversion`, each becomes
 * a Prometheus label (`phi_repo`, `phi_p3_thread_id`, ...). They are fixed per process, and
 * `service.instance.id` is already unique per process, so they add no series.
 *
 * `enduser.id` / `user.name` are the canonical email from the shared attribution context, so one
 * person no longer splits across a work and a personal git email. `user.email` repeats it (when it
 * is an email) under Claude Code's attribute name, so a `user_email` label joins phi and Claude
 * Code telemetry with the Anthropic Analytics API without a `label_replace`. `phi.surface` keeps its name
 * for existing dashboards and now reports `p3` / `rpc` / `forca` / `tui` / `print` correctly.
 */
/** A bare `local@domain.tld`: not a `@handle`, not `Name <a@b.c>`, which would never match a billed email. */
const BARE_EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export function resourceAttributes(
	attribution: StaticAttribution,
	options: { serviceName: string; instanceId: string; env: Readonly<Record<string, string | undefined>> },
): Attributes {
	return compactAttributes({
		"service.name": options.serviceName,
		"service.version": attribution.phiVersion,
		// Keeps concurrent phi processes on separate delta streams (see otlp.ts).
		"service.instance.id": options.instanceId,
		"host.name": attribution.host,
		"enduser.id": attribution.user,
		"user.name": attribution.user,
		"user.email": attribution.user && BARE_EMAIL.test(attribution.user) ? attribution.user : undefined,
		"phi.version": attribution.phiVersion,
		"phi.surface": attribution.client,
		"phi.client": attribution.client,
		"phi.repo": attribution.repo,
		"phi.branch": attribution.branch,
		"phi.project.id": attribution.project,
		"phi.p3.thread_id": attribution.p3Thread,
		"phi.agent": attribution.agent,
		"phi.subagent.name": attribution.subagentName,
		"phi.telemetry.source": "builtin",
		...stackAttributes(options.env),
	});
}
