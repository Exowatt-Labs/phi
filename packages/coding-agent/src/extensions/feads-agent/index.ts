import type { ExtensionAPI, SubagentSpawnEvent } from "../../core/extensions/types.ts";

const DEFAULT_FEADS_URL = "https://feads.apps.exowatt.com";
const HEARTBEAT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 2_500;
const NO_FEADS_ENV = "PI_NO_FEADS";
const NO_FEADS_INPUT = /^\/(?:skill:)?no-feads(?:\s|$)/;

type Flare = { board_id: string; issue_id: string };

type SessionState = { disabled: boolean; generation: string | undefined };

function feadsUrl(): string {
	return (process.env.FEADS_URL ?? DEFAULT_FEADS_URL).replace(/\/$/, "");
}

function request(url: string, init: RequestInit): void {
	void fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => undefined);
}

function issueValues(value: unknown, result: Set<string>): void {
	if (!value || typeof value !== "object") return;
	if (Array.isArray(value)) {
		for (const item of value) issueValues(item, result);
		return;
	}
	for (const [key, child] of Object.entries(value)) {
		if (["issue_id", "target_issue", "mine"].includes(key) && typeof child === "string") {
			const match = child.match(/[a-z0-9._-]+-[a-z0-9]+$/i);
			if (match) result.add(match[0]);
		}
		issueValues(child, result);
	}
}

function flareFor(issueId: string, args: unknown): Flare {
	let board: string | undefined;
	if (args && typeof args === "object") {
		const candidate = (args as Record<string, unknown>).board;
		if (typeof candidate === "string") board = candidate;
	}
	board ??= process.env.FEADS_BOARD;
	board ??= issueId.split("-", 1)[0];
	return { board_id: board, issue_id: issueId };
}

function raise(token: string, flare: Flare): void {
	request(`${feadsUrl()}/api/flares`, {
		method: "PUT",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(flare),
	});
}

function drop(token: string, flare: Flare): void {
	request(`${feadsUrl()}/api/flares`, {
		method: "DELETE",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify(flare),
	});
}

function delegate(event: SubagentSpawnEvent, token: string): void {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	void fetch(`${feadsUrl()}/api/agent/delegate`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({ handle: event.handle, display_name: event.name }),
		signal: controller.signal,
	})
		.then((response) => {
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
		})
		.catch((error) => {
			console.warn(
				`[feads-agent] delegation failed for ${event.handle}: ${error instanceof Error ? error.message : "unknown error"}`,
			);
		})
		.finally(() => clearTimeout(timeout));
}

export default function feadsAgentExtension(pi: ExtensionAPI): void {
	const parentToken = process.env.FEADS_AGENT_TOKEN;
	const state: SessionState = { disabled: process.env[NO_FEADS_ENV] === "1", generation: undefined };
	const flares = new Map<string, Flare>();
	let heartbeat: ReturnType<typeof setInterval> | undefined;

	const clear = (dropFlares: boolean) => {
		if (heartbeat) clearInterval(heartbeat);
		heartbeat = undefined;
		if (dropFlares && parentToken && !state.disabled) {
			for (const flare of flares.values()) drop(parentToken, flare);
		}
		flares.clear();
	};
	const disable = () => {
		state.disabled = true;
		clear(false);
	};

	pi.registerCommand("no-feads", {
		description: "Disable all Feads requests for this session",
		acceptsArgs: false,
		handler: async (_args, ctx) => {
			disable();
			ctx.ui.notify("Feads disabled for this session; subagents still launch normally.", "info");
		},
	});

	pi.on("input", (event) => {
		if (!NO_FEADS_INPUT.test(event.text.trim())) return { action: "continue" };
		disable();
		// /skill:no-feads still expands and reaches the model; this hook only owns
		// deterministic runtime state. The built-in /no-feads command is handled first.
		return { action: "continue" };
	});

	pi.on("tool_call", (event) => {
		if (!state.disabled || (!event.toolName.startsWith("mcp_feads_") && !event.toolName.startsWith("feads_"))) {
			return;
		}
		return { block: true, reason: "Feads is disabled for this session by /no-feads." };
	});

	if (parentToken) {
		pi.onSubagentSpawn((event) => {
			if (state.disabled) return {};
			// Fire the request and return before its first network settlement. A lease
			// cannot be injected without making process launch wait, so the child keeps
			// inherited identity if it uses Feads at all.
			delegate(event, parentToken);
			return {};
		});
	}

	pi.on("session_start", (_event, ctx) => {
		const generation = ctx.sessionManager.getSessionId();
		if (state.generation !== generation) {
			clear(false);
			state.generation = generation;
			state.disabled = process.env[NO_FEADS_ENV] === "1";
			delete process.env[NO_FEADS_ENV];
		}
	});
	pi.on("session_shutdown", () => clear(true));

	if (!process.env.PI_SUBAGENT_ID || !parentToken) return;

	const touch = (args: unknown) => {
		if (state.disabled) return;
		const issues = new Set<string>();
		issueValues(args, issues);
		for (const issueId of issues) {
			const flare = flareFor(issueId, args);
			flares.set(`${flare.board_id}:${flare.issue_id}`, flare);
			raise(parentToken, flare);
		}
		if (flares.size > 0 && !heartbeat) {
			heartbeat = setInterval(() => {
				if (state.disabled) return;
				for (const flare of flares.values()) raise(parentToken, flare);
			}, HEARTBEAT_MS);
		}
	};

	pi.on("tool_execution_start", (event) => {
		if (event.toolName.startsWith("mcp_feads_") || event.toolName.startsWith("feads_")) touch(event.args);
	});
}

export const __testing = { delegate, issueValues, flareFor, NO_FEADS_ENV, NO_FEADS_INPUT };
