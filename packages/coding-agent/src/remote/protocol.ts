/**
 * phi remote — shared types.
 *
 * Two wires live here:
 *  1. The PUBLIC protocol v1 between the hub and phone apps (WebSocket JSON). Contract:
 *     Exowatt-Labs/phi-remote docs/PROTOCOL.md (copied to docs/remote-protocol.md in this repo).
 *  2. The INTERNAL local wire between each phi session and the hub over ~/.pi/agent/remote/hub.sock
 *     (newline-delimited JSON, one object per line). Internal to phi; may change freely, but both
 *     sides (src/remote/hub/** and src/extensions/remote/**) must agree on it.
 *
 * Types only — no runtime code — so either side can import it without pulling the other in.
 */

export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_DEFAULT_PORT = 7717;

// ---------------------------------------------------------------------------------------------
// Shared domain types (identical on both wires)
// ---------------------------------------------------------------------------------------------

export type SessionStatus = "working" | "idle";

export interface ToolActivity {
	tool: string;
	summary?: string;
}

/** Client capability flags sent in `hello.features` (v1 additions). */
export const REMOTE_FEATURE_SUBAGENTS = "subagents";

/**
 * Hub capability flags sent in `welcome.host.features` (v1 additions). `history`: the hub answers
 * `sessions.past`, `session.transcript` and `session.resume` (docs/remote-protocol.md, "Session
 * history").
 */
export const REMOTE_HOST_FEATURE_HISTORY = "history";

/** One stored phi session in `sessions.past` (newest `modifiedAt` first). */
export interface PastSession {
	/** phi session id (the session file header id). */
	sessionId: string;
	/** session_info name, else first user message line (≤ 120 chars), else cwd basename. */
	title: string;
	/** True when `title` came from a session_info name. */
	named: boolean;
	/** "" for very old sessions. */
	cwd: string;
	/** Epoch ms. */
	createdAt: number;
	/** Epoch ms (last entry, else file mtime). */
	modifiedAt: number;
	/** User + assistant messages. */
	messageCount: number;
	/** Last assistant reply text, one line, ≤ 200 chars. */
	preview?: string;
	/** Last model used. */
	model?: { provider: string; id: string };
	/** A session with this id is registered with the hub right now. */
	live: boolean;
	liveKind?: "interactive" | "headless";
	/** False only when the session file can no longer be read (the folder is not consulted). */
	resumable: boolean;
}

export type SubagentRunStatus = "running" | "done" | "failed" | "killed";

/** `SessionSummary.subagent`: the run behind a `kind: "subagent"` session. */
export interface SubagentInfo {
	runId: string;
	/** The parent's `subagent` tool call that launched this run (its transcript `tool` item). */
	toolCallId?: string;
	/** 0-based position in that call's `tasks` / `chain` (0 for a single task). */
	index?: number;
	/** The task's explicit `name`, when it had one. */
	name?: string;
	/** Named agent definition used, if any. */
	agent?: string;
	/** One line, ≤ 200 chars. */
	task: string;
	status: SubagentRunStatus;
	startedAt: number;
	endedAt?: number;
	turns?: number;
	toolCalls?: number;
	/** Launched with the tool's background mode (the parent turn did not wait for it). */
	background?: boolean;
}

export interface SessionSummary {
	sessionId: string;
	/**
	 * Session name, else the tmux session name (see `tmux`), else first prompt line (≤60), else cwd
	 * basename. Subagents: task name, else agent, else first task line.
	 */
	name: string;
	cwd: string;
	host: string;
	pid: number;
	/**
	 * headless = spawned by the hub via `session.spawn`. subagent = a run of a session's `subagent`
	 * tool, served by its parent (only to clients whose `hello.features` has "subagents").
	 */
	kind: "interactive" | "headless" | "subagent";
	/** kind "subagent": the session that launched it. */
	parentSessionId?: string;
	/** kind "subagent": the run. */
	subagent?: SubagentInfo;
	/** Subagent sessions this session launched and still lists (only when total > 0). */
	subagents?: { running: number; total: number };
	/** The tmux session (and window) this phi process runs in, raw values. */
	tmux?: { session: string; window?: string };
	status: SessionStatus;
	model?: { provider: string; id: string; name?: string };
	thinkingLevel?: string;
	startedAt: number;
	lastActivityAt: number;
	/** Last assistant text, ≤200 chars, single line. */
	lastText?: string;
	activity?: ToolActivity;
	usage?: { costUsd?: number; contextPercent?: number };
	/**
	 * Opaque version of the session's slash-command list (`commands.list`); changes whenever the list
	 * does (/reload, an extension registering a command, discovered skills). Compare for equality only.
	 * Absent on sessions that predate slash commands.
	 */
	commandsVersion?: string;
}

/** Where a slash command comes from. */
export type CommandSource = "builtin" | "extension" | "prompt" | "skill";

/** One slash command the session accepts as `/name args` in `session.prompt`. */
export interface CommandInfo {
	/** What the user types after the slash, e.g. `compact`, `skill:use-subs`, `mcp`. */
	name: string;
	/** Single line, ≤ 160 chars. */
	description?: string;
	source: CommandSource;
	/** e.g. `<name>`, `[instructions]`. */
	argumentHint?: string;
}

export interface LiveState {
	status: SessionStatus;
	activity?: ToolActivity;
}

export type TranscriptItem =
	| { id: string; ts: number; kind: "user"; text: string; images?: number }
	| {
			id: string;
			ts: number;
			kind: "assistant";
			text: string;
			thinking?: string;
			model?: string;
			streaming?: boolean;
			error?: string;
	  }
	| {
			id: string;
			ts: number;
			kind: "tool";
			toolCallId: string;
			name: string;
			/** One line, e.g. "bash  ls -la" / "read  src/app.ts". */
			summary: string;
			/** JSON, truncated to ~4 KB. */
			args?: unknown;
			status: "running" | "ok" | "error";
			/** Text, truncated to ~8 KB (head + tail). */
			output?: string;
			outputTruncated?: boolean;
	  }
	| { id: string; ts: number; kind: "note"; label?: string; text: string };

export type LiveEvent =
	| { type: "item.upsert"; item: TranscriptItem }
	| { type: "state"; state: LiveState }
	/**
	 * Resubscribe. `replacedBy` (hub-generated): this session was replaced by that one on the same
	 * phi process (/new, /resume, /fork); subscribe to it instead.
	 */
	| { type: "reset"; replacedBy?: string };

export interface ModelInfo {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
}

export interface ModelsPayload {
	models: ModelInfo[];
	current?: { provider: string; id: string };
	thinkingLevel?: string;
	thinkingLevels: string[];
}

export interface PromptImage {
	mimeType: string;
	/** base64 */
	data: string;
}

export type PromptMode = "auto" | "steer" | "followUp";

export type RemoteErrorCode = "not_found" | "bad_request" | "session_offline" | "forbidden" | "internal";

export interface RemoteError {
	code: RemoteErrorCode;
	message: string;
}

// ---------------------------------------------------------------------------------------------
// INTERNAL local wire: session <-> hub over hub.sock (NDJSON)
// ---------------------------------------------------------------------------------------------

/**
 * Operations the hub asks a session to perform. A `req` may carry `sessionId`: the session (its own
 * id, or one of its subagent children's) the operation is for; absent means the session itself.
 */
export type SessionOp =
	| { op: "snapshot"; args: { limit?: number } }
	| { op: "history"; args: { before: string; limit?: number } }
	| { op: "prompt"; args: { text: string; images?: PromptImage[]; mode?: PromptMode } }
	| { op: "abort"; args: Record<string, never> }
	| { op: "models"; args: Record<string, never> }
	| { op: "setModel"; args: { provider: string; modelId: string } }
	| { op: "setThinking"; args: { level: string } }
	| { op: "commands"; args: Record<string, never> }
	| { op: "close"; args: Record<string, never> };

export type SessionOpReplyData =
	| { items: TranscriptItem[]; hasMore: boolean; state: LiveState } // snapshot
	| { items: TranscriptItem[]; hasMore: boolean } // history
	| ModelsPayload // models
	| { commands: CommandInfo[] } // commands
	| Record<string, never>; // everything else

/** Session -> hub. */
export type SessionToHub =
	| {
			t: "register";
			/** Wire version of this local protocol; hub rejects unknown versions with `bye`. */
			v: 1;
			session: SessionSummary;
			/** Set when this session was spawned by the hub (env PHI_REMOTE_SPAWN_ID). */
			spawnId?: string;
	  }
	| { t: "upsert"; session: SessionSummary }
	/**
	 * Register or update a subagent child session served by this connection (`kind: "subagent"`,
	 * `parentSessionId` = the registered session). Its events use `event` with the child's id.
	 */
	| { t: "child.upsert"; session: SessionSummary }
	| { t: "child.remove"; sessionId: string }
	| { t: "event"; sessionId: string; event: LiveEvent }
	| { t: "reply"; re: string; ok: true; data?: SessionOpReplyData }
	| { t: "reply"; re: string; ok: false; error: RemoteError };

/** Hub -> session. */
export type HubToSession =
	| { t: "registered"; hubId: string }
	| ({ t: "req"; id: string; sessionId?: string } & SessionOp)
	| { t: "bye"; reason: string };

/**
 * Local control (CLI / `/remote` command) -> hub, on the same socket. A control connection sends
 * `ctl` frames instead of `register`. Replies: `{ t: "ctl.reply", re, ok, data?, error? }`.
 */
export type ControlOp =
	| { op: "status" }
	| { op: "pair.create" } // -> PairInfo
	| { op: "devices.list" } // -> { devices: DeviceInfo[] }
	| { op: "devices.revoke"; deviceId: string }
	| { op: "shutdown" };

export interface PairInfo {
	code: string;
	expiresAt: number;
	hubId: string;
	name: string;
	urls: string[];
	/** phiremote://pair?... deep link (QR payload). */
	link: string;
}

export interface DeviceInfo {
	id: string;
	name: string;
	platform: string;
	createdAt: number;
	lastSeenAt?: number;
	push: boolean;
	connected: boolean;
}

export type ControlToHub = { t: "ctl"; id: string } & ControlOp;
export type HubToControl =
	| { t: "ctl.reply"; re: string; ok: true; data?: unknown }
	| { t: "ctl.reply"; re: string; ok: false; error: RemoteError };
