import type { ExtensionAPI, SubagentSpawnEvent } from "../../core/extensions/types.ts";

const DEFAULT_FEADS_URL = "https://feads.apps.exowatt.com";
const HEARTBEAT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 2_500;

type Flare = { board_id: string; issue_id: string };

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

async function delegate(event: SubagentSpawnEvent, token: string): Promise<Record<string, string>> {
	try {
		const response = await fetch(`${feadsUrl()}/api/agent/delegate`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ handle: event.handle, display_name: event.name }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const body = (await response.json()) as { token?: unknown; identity?: { actor?: unknown } };
		if (typeof body.token !== "string" || typeof body.identity?.actor !== "string")
			throw new Error("invalid response");
		return { FEADS_AGENT_TOKEN: body.token, BEADS_ACTOR: body.identity.actor };
	} catch (error) {
		console.warn(
			`[feads-agent] delegation failed for ${event.handle}: ${error instanceof Error ? error.message : "unknown error"}`,
		);
		return {};
	}
}

export default function feadsAgentExtension(pi: ExtensionAPI): void {
	const parentToken = process.env.FEADS_AGENT_TOKEN;
	if (parentToken) {
		const leases = new Map<string, Promise<Record<string, string>>>();
		pi.onSubagentSpawn((event) => {
			let lease = leases.get(event.runId);
			if (!lease) {
				lease = delegate(event, parentToken);
				leases.set(event.runId, lease);
			}
			return lease;
		});
	}

	if (!process.env.PI_SUBAGENT_ID || !parentToken) return;

	const flares = new Map<string, Flare>();
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	const touch = (args: unknown) => {
		const issues = new Set<string>();
		issueValues(args, issues);
		for (const issueId of issues) {
			const flare = flareFor(issueId, args);
			flares.set(`${flare.board_id}:${flare.issue_id}`, flare);
			raise(parentToken, flare);
		}
	};
	const clear = () => {
		if (heartbeat) clearInterval(heartbeat);
		for (const flare of flares.values()) drop(parentToken, flare);
		flares.clear();
	};

	pi.on("session_start", () => {
		heartbeat = setInterval(() => {
			for (const flare of flares.values()) raise(parentToken, flare);
		}, HEARTBEAT_MS);
	});
	pi.on("tool_execution_start", (event) => {
		if (event.toolName.startsWith("mcp_feads_") || event.toolName.startsWith("feads_")) touch(event.args);
	});
	pi.on("session_shutdown", clear);
}

export const __testing = { delegate, issueValues, flareFor };
