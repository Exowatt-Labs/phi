import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { workspaceStateStore } from "../workspace-state/state.ts";
import type { WorkspaceStateRecord } from "../workspace-state/types.ts";
import { feadsSessionState } from "./session-state.ts";

/**
 * The durable feads sink for the workspace-state contract.
 *
 * Only `awaiting-human` writes to the board, and it writes two things: the comment
 * `[workspace-state] awaiting-human: <question>` on the session epic, and epic status
 * `blocked`. That status is deliberate rather than a label — Racoon's sweeper keys on
 * feads *status*, skips `blocked` in its frequent sweep with a recorded reason, and quotes
 * the pending question, so an owner sees what is being waited on. `complete`, `mid-work`,
 * and `blocked-approval` write nothing: a comment per completed turn is noise.
 *
 * Transport is feads' MCP surface, not its REST API: `/api/flares` is the only board
 * mutation exposed over REST, and comments and status live behind MCP `comment` / `update`.
 * Both route by the issue id's prefix, so no board has to be selected first.
 *
 * Every failure is swallowed. A session must never fail, stall, or report differently
 * because the board was unreachable.
 */

const DEFAULT_FEADS_URL = "https://feads.apps.exowatt.com";
/** Bounds one MCP request; the whole sink can therefore cost at most a few of these. */
const REQUEST_TIMEOUT_MS = 4_000;
/** Cap on a response body read, so a wedged endpoint cannot stream unbounded into memory. */
const MAX_RESPONSE_BYTES = 64 * 1024;
const PROTOCOL_VERSION = "2024-11-05";

export const AWAITING_COMMENT_PREFIX = "[workspace-state] awaiting-human:";

function mcpUrl(): string {
	return `${(process.env.FEADS_URL ?? DEFAULT_FEADS_URL).replace(/\/$/, "")}/mcp`;
}

/** Comment text for an awaiting-human record. Exact wording is contract, not preference. */
export function awaitingComment(question: string | undefined): string {
	return `${AWAITING_COMMENT_PREFIX} ${question ?? ""}`.trimEnd();
}

export interface McpSession {
	url: string;
	token: string;
	sessionId: string | undefined;
}

/**
 * Read at most MAX_RESPONSE_BYTES of a response body, then stop reading.
 *
 * Streamed off the body rather than via `response.text()`: text() buffers the whole thing
 * first, so truncating afterwards bounds what is returned but not what was allocated, and
 * a wedged endpoint could still stream unbounded into memory. Cancelling the reader also
 * releases the connection instead of waiting for an SSE stream that will not end.
 */
async function readBounded(response: Response): Promise<string> {
	const body = response.body;
	if (!body) return "";
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let read = 0;
	let text = "";
	try {
		while (read < MAX_RESPONSE_BYTES) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			const take = value.subarray(0, MAX_RESPONSE_BYTES - read);
			read += take.byteLength;
			text += decoder.decode(take, { stream: true });
		}
		text += decoder.decode();
	} catch {
		// A truncated read is handled the same way as an unparseable one: not a success.
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return text;
}

async function post(session: McpSession, payload: unknown): Promise<Response> {
	return fetch(session.url, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${session.token}`,
			"Content-Type": "application/json",
			// The streamable-HTTP transport rejects a client that does not accept both.
			Accept: "application/json, text/event-stream",
			...(session.sessionId ? { "mcp-session-id": session.sessionId } : {}),
		},
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
}

/** Open one MCP session, or undefined when the endpoint did not complete the handshake. */
async function open(token: string): Promise<McpSession | undefined> {
	const session: McpSession = { url: mcpUrl(), token, sessionId: undefined };
	const response = await post(session, {
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: "phi-workspace-state", version: "1" },
		},
	});
	if (!response.ok) return undefined;
	// Drain the handshake body so the connection can be reused rather than reset.
	await readBounded(response);
	const sessionId = response.headers.get("mcp-session-id");
	if (!sessionId) return undefined;
	session.sessionId = sessionId;
	const initialized = await post(session, { jsonrpc: "2.0", method: "notifications/initialized" });
	await readBounded(initialized);
	return session;
}

async function close(session: McpSession): Promise<void> {
	await fetch(session.url, {
		method: "DELETE",
		headers: {
			Authorization: `Bearer ${session.token}`,
			Accept: "application/json, text/event-stream",
			...(session.sessionId ? { "mcp-session-id": session.sessionId } : {}),
		},
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	}).catch(() => undefined);
}

/**
 * Whether a tools/call answered without an error.
 *
 * The body is either a JSON-RPC object or SSE frames wrapping one, and a tool failure is
 * reported two different ways (a JSON-RPC `error`, or `isError` inside the result). Both
 * are treated as failure; anything unparseable is also failure, because the sink may not
 * claim a write it cannot see.
 */
export function callSucceeded(body: string): boolean {
	const candidates = body.includes("data:")
		? body
				.split(/\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice("data:".length).trim())
		: [body.trim()];
	for (const candidate of candidates) {
		if (candidate.length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(candidate);
		} catch {
			continue;
		}
		if (parsed === null || typeof parsed !== "object") continue;
		const message = parsed as { error?: unknown; result?: { isError?: unknown } };
		if (message.error !== undefined) return false;
		if (message.result === undefined) continue;
		return message.result.isError !== true;
	}
	return false;
}

async function callTool(session: McpSession, name: string, args: Record<string, unknown>): Promise<boolean> {
	const response = await post(session, {
		jsonrpc: "2.0",
		id: Date.now(),
		method: "tools/call",
		params: { name, arguments: args },
	});
	const body = await readBounded(response);
	return response.ok && callSucceeded(body);
}

export type SinkOutcome = { blocked: boolean; error?: string };

/**
 * Every queued board write, serialized. Module-level so two sink registrations in one
 * process (a session restart) cannot interleave writes to the same epic.
 */
let pendingWork: Promise<unknown> = Promise.resolve();

/**
 * Store subscription key. One sink per process: extensions reload on session replacement,
 * and two live sinks would write the same comment twice and race each other's status writes.
 */
const SUBSCRIBER_KEY = "feads-agent";

/**
 * Write an awaiting-human record to its epic: comment, then status `blocked`.
 *
 * Returns whether the status write landed, which is what the caller needs in order to
 * restore `in_progress` on the next turn — and only for a status *it* set, so a `blocked`
 * that a human or another agent put there is never silently undone.
 */
export async function publishAwaitingHuman(options: {
	token: string;
	record: WorkspaceStateRecord;
}): Promise<SinkOutcome> {
	const epic = options.record.feads?.epic;
	if (!epic) return { blocked: false, error: "record carries no feads epic" };
	let session: McpSession | undefined;
	try {
		session = await open(options.token);
		if (!session) return { blocked: false, error: "feads MCP handshake failed" };
		const commented = await callTool(session, "comment", {
			issue_id: epic,
			text: awaitingComment(options.record.question),
		});
		const blocked = await callTool(session, "update", { issue_id: epic, status: "blocked" });
		if (!commented && !blocked) return { blocked: false, error: "feads rejected the comment and the status write" };
		if (!commented) return { blocked, error: "feads rejected the comment" };
		if (!blocked) return { blocked: false, error: "feads rejected the status write" };
		return { blocked: true };
	} catch (error) {
		return { blocked: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		if (session) await close(session);
	}
}

/** Return an epic this extension set to `blocked` back to `in_progress`. */
export async function restoreInProgress(options: { token: string; epic: string }): Promise<SinkOutcome> {
	let session: McpSession | undefined;
	try {
		session = await open(options.token);
		if (!session) return { blocked: true, error: "feads MCP handshake failed" };
		const restored = await callTool(session, "update", { issue_id: options.epic, status: "in_progress" });
		// blocked reports the state the epic is believed to be left in: a failed restore
		// leaves it blocked, so the next turn tries again rather than forgetting.
		return restored ? { blocked: false } : { blocked: true, error: "feads rejected the status write" };
	} catch (error) {
		return { blocked: true, error: error instanceof Error ? error.message : String(error) };
	} finally {
		if (session) await close(session);
	}
}

/**
 * Wire the sink to the emitter's store and to `agent_start`.
 *
 * Writes are serialized on one chain and awaited nowhere: a comment that lands a second
 * after the turn ends is fine, a turn that waits on the board is not. `/no-feads` is
 * honoured on both sides, so a disabled session makes no request at all.
 */
export function registerWorkspaceStateSink(pi: ExtensionAPI, options: { token: string | undefined }): () => void {
	// Registering even without a token is what makes the replacement total: a tokenless reload
	// displaces the previous sink rather than leaving it subscribed with a credential this
	// session no longer has.
	const token = options.token;
	// The epic this sink itself moved to `blocked`; only its own write is ever restored, so a
	// `blocked` set by a human or another agent is never silently undone.
	let blockedEpic: string | undefined;
	const enqueue = (work: () => Promise<void>): void => {
		pendingWork = pendingWork.then(work).catch(() => undefined);
	};

	const unsubscribe = workspaceStateStore.subscribe(SUBSCRIBER_KEY, (record) => {
		if (!token || !record || record.end_state !== "awaiting-human") return;
		if (feadsSessionState.current.disabled) return;
		const epic = record.feads?.epic;
		if (!epic) return;
		enqueue(async () => {
			const outcome = await publishAwaitingHuman({ token, record });
			if (outcome.blocked) blockedEpic = epic;
			if (outcome.error) console.warn(`[feads-agent] workspace-state sink: ${outcome.error}`);
		});
	});

	pi.on("agent_start", () => {
		const epic = blockedEpic;
		if (!token || !epic || feadsSessionState.current.disabled) return;
		blockedEpic = undefined;
		enqueue(async () => {
			const outcome = await restoreInProgress({ token, epic });
			// A failed restore leaves the epic blocked on the board; remember it so the next turn
			// retries rather than stranding it on a question that is no longer pending.
			if (outcome.blocked) blockedEpic = epic;
			if (outcome.error) console.warn(`[feads-agent] workspace-state sink: ${outcome.error}`);
		});
	});

	return unsubscribe;
}

export const __testing = {
	mcpUrl,
	callTool,
	REQUEST_TIMEOUT_MS,
	MAX_RESPONSE_BYTES,
	/** Await every board write the sink has queued so far. */
	drain: async (): Promise<void> => {
		await pendingWork;
		await pendingWork;
	},
};
