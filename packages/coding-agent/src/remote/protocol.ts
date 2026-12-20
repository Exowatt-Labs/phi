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
 * `hello.features` (client) and `welcome.host.features` (hub). Hub: answers `transfer.devices`,
 * `session.transfer`, `session.transfer.finish` and `session.transfer.cancel`. Client: also wants
 * the `transfer.progress` events of transfers other apps started (the requesting app always gets
 * its own). docs/remote-protocol.md, "Transfer".
 */
export const REMOTE_FEATURE_TRANSFER = "transfer";
/** Hub capability: answers `commands.usage` (docs/remote-protocol.md, "Command usage"). */
export const REMOTE_HOST_FEATURE_COMMANDS_USAGE = "commandsUsage";
/**
 * Hub capability: `models` replies (with and without a session) carry `ModelInfo.usage` for every
 * model used on this machine in the last 60 days, and `ModelInfo.hidden` on duplicate entries
 * (docs/remote-protocol.md, "Model usage"). Without it the app cannot tell "unused" from "unknown".
 */
export const REMOTE_HOST_FEATURE_MODELS_USAGE = "modelsUsage";
/**
 * Hub capability: forwards `session.prompt.clientId`, the prompt ack's `queued` / `queueId`,
 * `session.sendNow` and `session.unqueue` (docs/remote-protocol.md, "Queued messages"). A session
 * supports them when its summary carries `queue`.
 */
export const REMOTE_HOST_FEATURE_QUEUE = "queue";

// ---------------------------------------------------------------------------------------------
// Claude usage (v1 addition, feature `claudeUsage`; docs/remote-protocol.md, "Claude usage")
// ---------------------------------------------------------------------------------------------

/**
 * Hub capability: answers `claude.usage` with the rate limits, extra usage and spend of the Anthropic
 * subscription signed in on this machine (`/login anthropic`, OAuth).
 */
export const REMOTE_HOST_FEATURE_CLAUDE_USAGE = "claudeUsage";

/** One Anthropic rate-limit window (`five_hour`, `seven_day`, per-model weekly limits). */
export interface ClaudeUsageWindow {
	/** Stable key: `five_hour`, `seven_day`, `seven_day_opus`, `limit:weekly_scoped:fable`, ... */
	key: string;
	/** Human label: "5-hour", "7-day", "7-day Opus". */
	label: string;
	/** Percent used, 0..100. */
	utilization: number;
	/** ISO 8601 time the window resets, when known. */
	resetsAt?: string;
}

/** Usage-based (overage) billing: Enterprise usage, Pro / Max extra usage. Amounts in cents. */
export interface ClaudeExtraUsage {
	enabled: boolean;
	monthlyLimitCents?: number;
	usedCreditsCents?: number;
	/** Percent of the monthly limit used, 0..100. */
	utilization?: number;
	/** ISO 4217 code, e.g. "USD". */
	currency?: string;
}

/** Enterprise spend meter. */
export interface ClaudeSpend {
	percent?: number;
	severity?: string;
}

/** `claude.usage` reply payload. */
export interface ClaudeUsageData {
	/**
	 * `not_configured`: no `anthropic` credential on this machine; `not_oauth`: an API key, not a
	 * subscription; `error`: the credential or Anthropic's usage endpoint failed (see `error`).
	 */
	status: "ok" | "not_configured" | "not_oauth" | "error";
	/** Epoch ms the data was fetched (hub clock). */
	fetchedAt: number;
	/** Set on error (e.g. HTTP status or message). */
	error?: string;
	/** Account / org identity from /api/oauth/profile when available (for cross-host dedupe & display). */
	account?: {
		email?: string;
		displayName?: string;
		orgName?: string;
		orgType?: string;
		seatTier?: string;
		rateLimitTier?: string;
		plan?: string;
	};
	/** 5-hour / 7-day / per-model rate limit windows (only non-null windows). */
	windows: ClaudeUsageWindow[];
	/** Usage-based / overage billing (Enterprise / Pro / Max extra usage). */
	extraUsage?: ClaudeExtraUsage;
	/** Enterprise spend meter when returned. */
	spend?: ClaudeSpend;
}

// ---------------------------------------------------------------------------------------------
// Smart rename (v1 addition, feature `smartRename`; docs/remote-protocol.md, "Smart rename")
// ---------------------------------------------------------------------------------------------

/**
 * Hub capability: answers `session.smartRename` and `sessions.smartRename` (a short title written by
 * an Anthropic model through this machine's Anthropic subscription, set as the session name).
 */
export const REMOTE_HOST_FEATURE_SMART_RENAME = "smartRename";

/** The outcome of smart-renaming one session. */
export interface SmartRenameItemResult {
	sessionId: string;
	status: "renamed" | "skipped" | "failed";
	/** `renamed`: the new name; `skipped` with `already_named`: the current one. */
	name?: string;
	/** `skipped` / `failed`: why, as a code. */
	reason?: "already_named" | "empty" | "not_found" | "subagent" | string;
	/** `failed`: what went wrong, in plain words. */
	error?: string;
}

// ---------------------------------------------------------------------------------------------
// Draft sync (v1 addition, feature `draft`; docs/remote-protocol.md, "Draft sync")
// ---------------------------------------------------------------------------------------------

/**
 * Hub capability: answers `session.draft` (the phone writes into the terminal's editor). Without it
 * the app only mirrors the terminal's draft (`draft` live events reach it through any hub).
 */
export const REMOTE_HOST_FEATURE_DRAFT = "draft";
/** Longest draft that is synced (UTF-16 code units); a longer terminal draft is reported `tooLong`. */
export const DRAFT_MAX_CHARS = 32_000;

/**
 * The unsent text of an interactive session's editor, shared with the phone composer. Rides on the
 * snapshot reply's `state.draft` and on `draft` live events, never on summaries.
 */
export interface DraftView {
	/** The editor's whole text as it would be submitted (paste markers expanded), ≤ DRAFT_MAX_CHARS. */
	text: string;
	/** Session-process-local; +1 on every change from either side. */
	rev: number;
	origin: "tui" | "app";
	/** origin "app": the paired device that set it (filled by the hub, never by the app). */
	deviceId?: string;
	/** origin "app": the `session.draft.clientRev` that produced this rev (echo suppression). */
	clientRev?: number;
	/** Epoch ms of the change (session host clock). */
	at: number;
	/** The terminal's draft is longer than DRAFT_MAX_CHARS: `text` is the last one synced. */
	tooLong?: true;
}

/** `draft` session op: a phone's composer text (hub -> session; `deviceId` is the hub's). */
export interface DraftArgs {
	text: string;
	/** The rev the phone's text is based on (the last rev it saw). */
	baseRev: number;
	/** The phone's own counter, echoed on the resulting `DraftView`. */
	clientRev: number;
	deviceId: string;
}

/** `draft` op reply: whether the phone's text was applied, and the session's draft after handling it. */
export interface DraftResult {
	applied: boolean;
	draft: DraftView;
}

/**
 * Heliograph (contract: ~/src/heliograph/docs/PROTOCOL.md §7): the hub keeps links to the relay, so
 * the app can reach it without Tailscale (`relay`) and leave sealed prompts, spawns and resumes in
 * the relay's mailbox while it is unreachable (`mail`). Hubs with Heliograph on send `welcome.relay`.
 */
export const REMOTE_HOST_FEATURE_RELAY = "relay";
export const REMOTE_HOST_FEATURE_MAIL = "mail";

// ---------------------------------------------------------------------------------------------
// Inline displays (v1 addition, feature `inline`; docs/remote-protocol.md, "Inline displays")
// ---------------------------------------------------------------------------------------------

/**
 * `hello.features` (client) and `welcome.host.features` (hub), plus `registered.features` on the
 * internal wire. Hub: forwards `inline.frame` / `inline.end` live events to clients that list it,
 * sends them a keyframe of every running display when they subscribe, and answers
 * `session.inline.input`. Client: renders `ToolItem.inline` and the live events. A headless session
 * the hub spawns or resumes for a client that lists it gets `REMOTE_INLINE_ENV=1` and offers the
 * `inline_display` tool, rendering for the phone only. Older apps ignore the item field and never
 * receive the live events; older hubs never advertise it, and the app then shows the frames stored on
 * tool items without live view or keys.
 */
export const REMOTE_FEATURE_INLINE = "inline";
/** Set to "1" on a headless session spawned for an app with `inline`: offer `inline_display`, phone only. */
export const REMOTE_INLINE_ENV = "PHI_REMOTE_INLINE";
/** Phone terminal size a phone-only display starts at, before the app asks for another (columns x rows). */
export const INLINE_PHONE_COLUMNS = 56;
export const INLINE_PHONE_ROWS = 28;
/** Bounds of `session.inline.input` `cols` / `rows` (and of every live frame's size). */
export const INLINE_MIN_COLUMNS = 20;
export const INLINE_MAX_COLUMNS = 240;
export const INLINE_MIN_ROWS = 6;
export const INLINE_MAX_ROWS = 120;
/** Longest `session.inline.input.data` (UTF-16 code units). */
export const INLINE_MAX_INPUT = 256;
/** A live frame above this many bytes of JSON is sent with its colors stripped; the hub drops larger ones. */
export const INLINE_MAX_FRAME_BYTES = 128 * 1024;

/**
 * `ToolItem.inline` on items of the `inline_display` tool: the frame phi's terminal paints inline.
 * Rows are joined by "\n"; the only escapes are SGR (`ESC [ … m`: 16, 256 and 24-bit colors, bold, dim,
 * italic, underline, inverse, strikethrough) and OSC 8 hyperlinks. `cols` counts terminal cells
 * (wide characters take 2). Absent when the call failed.
 */
export interface InlineDisplayFrame {
	ansi: string;
	rows: number;
	cols: number;
	title?: string;
	/** Rows past the cap (300 rows / 64 KB) were dropped. */
	truncated?: true;
	/** The app ran interactively before this frame was kept. */
	interactive?: true;
	/**
	 * An animated Contract: frames in order, each in the format of `ansi`, played in a loop every
	 * `frameMs`. At most 24 frames and 128 KB together. `ansi` stays the settled first frame.
	 */
	frames?: string[];
	frameMs?: number;
}

/**
 * Live event (`session.event.event`): the current screen of a running `inline_display`, at most
 * 10 per second per display. `lines` holds the rows that changed since the previous frame of this
 * display, as `[row index, ANSI row]` in the format of `InlineDisplayFrame.ansi`; with `full` it holds
 * every row 0..rows-1 (a keyframe: replace the screen). A frame without `full` applies on top of the
 * previous one; a client with no screen for `toolCallId` yet ignores it until a keyframe (or asks
 * for one with `session.inline.input { refresh: true }`).
 */
export interface InlineLiveFrame {
	type: "inline.frame";
	toolCallId: string;
	/** Increases by 1 per frame of this display. */
	seq: number;
	cols: number;
	rows: number;
	lines: Array<[number, string]>;
	full?: true;
	title?: string;
	/** It takes keys (`interactive: true`); otherwise it only plays until the tool returns. */
	interactive?: true;
	/**
	 * `terminal`: a phi terminal shows the same app and owns its size (resize requests are ignored);
	 * `phone`: only phones see it, and `session.inline.input` `cols`/`rows` resize it.
	 */
	sizing: "terminal" | "phone";
	/** `[row, col]` of a visible cursor; absent while it is hidden. */
	cursor?: [number, number];
}

/** Live event: the display ended (the tool result with the kept frame follows as an item upsert). */
export interface InlineLiveEnd {
	type: "inline.end";
	toolCallId: string;
}

/**
 * `session.inline.input` (app -> hub) and the `inline` session op: keys for, or a resize or keyframe
 * request of, a running display. `data` is what a terminal would send (UTF-8 text; Enter `\r`, Tab
 * `\t`, Backspace `\x7f`, Escape `\x1b`, arrows `\x1b[A`..`\x1b[D`, Ctrl+C `\x03`). `cols` and `rows`
 * come together. `refresh` asks for a keyframe.
 */
export interface InlineInputArgs {
	toolCallId: string;
	data?: string;
	cols?: number;
	rows?: number;
	refresh?: true;
}

/** `welcome.relay`: what the app needs to use the relay path to this hub (all b64u keys). */
export interface RelayWelcomeInfo {
	/** The hub's static X25519 public key (the Noise NK responder key; pairing link `pk`). */
	hubKey: string;
	/** Relay access key for this hub's phones (pairing link `rk`). */
	phoneKey: string;
	/** Relay base URLs, personal first. */
	urls: string[];
	person: string;
}

/**
 * A message waiting in a working session's queue (steering or follow-up), as the phone sees it.
 * It leaves the queue when it is delivered, then shows as a normal `user` item whose `queueIds`
 * names it.
 */
export interface QueuedMessage {
	/** Process-local id, e.g. "q3". */
	id: string;
	/** As typed: an expanded skill reads `/skill:name args`. */
	text: string;
	mode: "steer" | "followUp";
	/** Epoch ms it was queued (session host clock). */
	ts: number;
	/** Attached images (app prompts only). */
	images?: number;
	/** app: a `session.prompt`; tui: typed in this phi's terminal; other: anything else. */
	source?: "app" | "tui" | "other";
	/** `session.prompt.clientId` of the app prompt that queued it. */
	clientId?: string;
}

/** `commands.usage` entry: slash-command / skill invocations on this machine over 60 days. */
export interface CommandUsage {
	/** As `CommandInfo.name`: `skill:use-subs`, `compact`, `mcp`. */
	name: string;
	uses: number;
	/** Epoch ms. */
	lastUsedAt: number;
}

/** `transfer.devices` entry: a `db device` alias this machine can transfer sessions to. */
export interface TransferDevice {
	/** `db device` alias, passed back as `session.transfer.device`. */
	alias: string;
	/** ssh host of the device (`devbox`, a Tailscale name, ...). */
	host?: string;
	/** Human label: "Devbox" for the AWS devbox, else the alias. */
	label: string;
	/** db's default device. */
	default?: true;
}

export type TransferPhase = "prepare" | "sync" | "verify" | "close";

/**
 * Progress of a session transfer: hub -> app frame `{ t: "transfer.progress", ... }`, unsolicited, to
 * the requesting app, apps subscribed to the session, and apps with hello feature `transfer`.
 */
export interface TransferProgress {
	transferId: string;
	sessionId: string;
	phase: TransferPhase;
	status: "active" | "done" | "failed";
	/** Phase summary or, on `failed`, the reason in plain words. */
	detail?: string;
	/** One output line of the running step (`db sync`), for a dim mono line. */
	line?: string;
	/** 0..100 when derivable. */
	pct?: number;
	/** On `failed`: why, as a code (`busy`, `cancelled`, `unreachable`, `ahead`, `diverged`, `sync`, `internal`). */
	code?: string;
}

/** `session.transfer` ack fields (`ok: true`). */
export interface TransferResult {
	transferId: string;
	device: string;
	/** ssh host of the device. */
	remoteHost: string;
	/** `hostname` of the target machine (its hub's `welcome.host.name` is derived from it). */
	remoteHostname?: string;
	/** The target hub's id (`~/.pi/agent/remote/hub.json`), when it has run a hub. */
	remoteHubId?: string;
	/**
	 * Folder the session runs in on the target: the same absolute path, else the same `$HOME`-relative
	 * path, else the target's `$HOME` (`cwdFallback: true`), as the target hub's `session.resume` picks.
	 */
	remoteCwd: string;
	cwdFallback?: true;
	/** The transcript's path on the target. */
	sessionFile: string;
}

/**
 * Hub capability flags sent in `welcome.host.features` (v1 additions). `history`: the hub answers
 * `sessions.past`, `session.transcript` and `session.resume` (docs/remote-protocol.md, "Session
 * history").
 */
export const REMOTE_HOST_FEATURE_HISTORY = "history";
/**
 * `overseer`: the hub reports `isOverseer` / `threadCounts` on summaries, `overseer` / `isOverseer` on
 * past sessions, answers `overseer.board`, and takes `name` on `session.spawn` (docs/remote-protocol.md,
 * "Overseers").
 */
export const REMOTE_HOST_FEATURE_OVERSEER = "overseer";
/**
 * `waits`: the hub forwards `SessionSummary.waits` and `LiveState.waits` (the session's `waiting_on`
 * board) on `sessions.list`, `session.upsert` and `state` events (docs/remote-protocol.md, "Waits").
 */
export const REMOTE_HOST_FEATURE_WAITS = "waits";

/** One entry of a session's `waiting_on` board, as the phone sees it. Times are epoch ms (session host clock). */
export interface WaitView {
	/** "w1". */
	id: string;
	/** Label, e.g. "4K renders on dodo-sim". */
	what: string;
	/** Live status line, e.g. "frame 21/36". */
	detail?: string;
	status: "waiting" | "done" | "failed" | "cancelled";
	startedAt: number;
	etaAt?: number;
	/** 0..100. */
	progress?: number;
	heartbeatMinutes?: number;
	/** Next heartbeat; only while waiting with a heartbeat that is not paused. */
	nextBeatAt?: number;
	/** The runaway guard paused the heartbeat (too many unanswered beats). */
	heartbeatPaused?: true;
	/** How the agent checks (command / URL / channel). */
	check?: string;
	endedAt?: number;
	/** One-line outcome on done / failed / cancelled. */
	result?: string;
}

/**
 * `questions`: sessions report the questions they wait on (`SessionSummary.questions`,
 * `LiveState.questions`), the hub forwards `session.answer`, and `questionnaire` tool items carry
 * their answers (docs/remote-protocol.md, "Questions").
 */
export const REMOTE_HOST_FEATURE_QUESTIONS = "questions";

export interface PendingQuestionOption {
	label: string;
	/** One line under the label: what picking it means. */
	description?: string;
}

/** One question of a `PendingQuestion`. */
export interface PendingQuestionItem {
	/** The question; may span lines. */
	question: string;
	/** Short label, ≤ 24 chars ("Scope"; "Q2" when the agent gave none). */
	header: string;
	/** The choices, in order. Empty: a free-text question. */
	options: PendingQuestionOption[];
	/** Several options may be checked. */
	multiSelect: boolean;
	/** The user may type their own answer ("Other…"). Always true for a free-text question. */
	allowOther: boolean;
	/** Hint for the text field (`input` dialogs). */
	placeholder?: string;
}

/**
 * Something a session waits on the user to answer: the `questionnaire` tool's form, or an extension's
 * `select` / `confirm` / `input` dialog. Shown in the terminal and on the phone at once; the first
 * answer wins and the question leaves the list. A headless session spawned by the hub has no
 * terminal, so only the phone can answer it.
 */
export interface PendingQuestion {
	/** Process-local, e.g. "k3"; stable while pending, never reused by that process. */
	id: string;
	kind: "questionnaire" | "select" | "confirm" | "input";
	/** Heading: the questionnaire's `title`, a confirm dialog's title. */
	title?: string;
	/** At least one; exactly one for `select`, `confirm` (options "Yes", "No") and `input` (free text). */
	questions: PendingQuestionItem[];
	/** Epoch ms (session host clock). */
	askedAt: number;
	/** `questionnaire`: the tool call that asked (the transcript tool item's `toolCallId`). */
	toolCallId?: string;
	/** The dialog closes on its own, unanswered, at this time (epoch ms, session host clock). */
	expiresAt?: number;
}

/**
 * One answer of `session.answer` and of a questionnaire result: the checked option labels (option
 * order) and the typed text. `null` (or a missing entry) = unanswered.
 */
export interface QuestionAnswer {
	selected: string[];
	other?: string;
}

/** `TranscriptItem.questionnaire`: a finished `questionnaire` call as its tool result stored it. */
export interface QuestionnaireResultView {
	/** `cancelled`: the form was closed early (answers then hold what was answered). */
	status: "finished" | "cancelled";
	title?: string;
	questions: Array<{ header: string; question: string; multiSelect?: true }>;
	/** Index-aligned with `questions`. */
	answers: Array<QuestionAnswer | null>;
}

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
	/** Set when this session was moved to another computer from here (and not continued here since). */
	transferredTo?: { device: string; host?: string; at: number };
	/** False only when the session file can no longer be read (the folder is not consulted). */
	resumable: boolean;
	/** The overseer that started (or adopted) this session: the live summary's link, else the registry files'. */
	overseer?: OverseerLink;
	/** This session is an overseer (registry file with at least one thread, or a live thread naming it). */
	isOverseer?: true;
}

/** `SessionSummary.threadCounts`: an overseer's threads by state. The six buckets are disjoint and sum to `total`. */
export interface ThreadCounts {
	total: number;
	/** Live and working. */
	working: number;
	/** Live, not working, no error. */
	idle: number;
	/** Live, not working, with `lastError`. */
	error: number;
	/** Not live and not closed (registry state exited, or running but not registered with the hub). */
	exited: number;
	/** Not live, registry state closed. */
	closed: number;
}

/** One thread of an overseer in `overseer.board` (registry record merged with the live summary). */
export interface BoardThread {
	name: string;
	sessionId: string;
	backend: "tmux" | "headless" | "external";
	adopted?: boolean;
	cwd: string;
	/** `provider/id`. */
	model?: string;
	thinking?: string;
	/**
	 * Fast mode (service tier `fast`): the overseer started or set the thread fast (registry), or its
	 * live summary has `fast`. Absent = the standard tier. Additive.
	 */
	fast?: true;
	/** Registry state ("running" for a live thread the registry does not list yet). */
	state: "running" | "exited" | "closed";
	/** Registered with the hub right now. */
	live: boolean;
	/** Live summary status, when live. */
	status?: SessionStatus;
	/** Live summary activity as one line (`tool summary`), when live and busy. */
	activity?: string;
	lastText?: string;
	lastError?: string;
	costUsd?: number;
	contextPercent?: number;
	createdAt: number;
	lastActivityAt?: number;
	exitedAt?: number;
	closedAt?: number;
	subagentModels?: { default?: string; allow?: string[] };
}

/** `overseer.board` reply (app frame without `t`/`re`; ctl reply data). */
export interface OverseerBoardData {
	sessionId: string;
	/** The overseer's session name, when known. */
	name?: string;
	/** Registry order (createdAt ascending), then live threads the registry does not list. */
	threads: BoardThread[];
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
	/** True when name came from an explicit session_info name (e.g. /name or smart rename). */
	named?: true;
	cwd: string;
	host: string;
	pid: number;
	/**
	 * headless = spawned by the hub without a terminal (`session.spawn` / `session.resume`; an app's
	 * spawn on a computer running FORCA is an interactive session in a FORCA tab instead, `closable`).
	 * subagent = a run of a session's `subagent`
	 * tool, served by its parent (only to clients whose `hello.features` has "subagents").
	 */
	kind: "interactive" | "headless" | "subagent";
	/** kind "subagent": the session that launched it. */
	parentSessionId?: string;
	/** kind "subagent": the run. */
	subagent?: SubagentInfo;
	/** Subagent sessions this session launched and still lists (only when total > 0). */
	subagents?: { running: number; total: number };
	/**
	 * The tmux session (and window) this phi process runs in, raw values, and the tmux server's
	 * socket path (from `TMUX`; overseer threads run on a private `tmux -L phi-overseer` server).
	 */
	tmux?: { session: string; window?: string; socket?: string };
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
	/**
	 * Messages queued while the session works (steering, then follow-up). Always present (`[]` when
	 * none) on sessions that support the queue; absent on older ones. Additive.
	 */
	queue?: QueuedMessage[];
	/**
	 * Set when an overseer session started this one (env `PHI_OVERSEER_SESSION_ID`, `PHI_OVERSEER_NAME`,
	 * `PHI_OVERSEER_THREAD`). Lets an overseer find its threads again after a restart. Additive.
	 */
	overseer?: OverseerLink;
	/**
	 * Error of the last assistant message (one line, ≤ 200 chars) when the last turn ended in an error;
	 * cleared by the next assistant message without one. Additive.
	 */
	lastError?: string;
	/**
	 * Set by the hub (never by a session): this session is an overseer — it has a registry file with at
	 * least one thread, or a live session names it in `overseer.sessionId`. Additive.
	 */
	isOverseer?: true;
	/** Set by the hub on overseers only: their threads by state (registry + live summaries). Additive. */
	threadCounts?: ThreadCounts;
	/**
	 * The session's `waiting_on` board in store order: open waits plus settled ones still lingering.
	 * Always present (`[]` when nothing) on sessions that support it; absent on older ones. Changes
	 * only when the board does (clients tick clocks locally). Additive.
	 */
	waits?: WaitView[];
	/**
	 * Questions the session waits on the user to answer, oldest first. Always present (`[]` when none)
	 * on sessions that support answering from the phone; absent on older ones. Additive.
	 */
	questions?: PendingQuestion[];
	/** This session has a live terminal editor that syncs its draft ("Draft sync"). Additive. */
	draftSync?: true;
	/**
	 * Set by the session: it asks for a fast service tier (Anthropic fast mode / OpenAI fast processing;
	 * `/fast`, `--service-tier fast`, `session.setServiceTier`). Absent at the standard tier. Additive.
	 */
	fast?: true;
	/**
	 * Set by the hub (never by a session): `session.close` from the app ends this session — every
	 * headless session, and interactive sessions the hub itself started in a FORCA tab. Additive.
	 */
	closable?: true;
}

/** `SessionSummary.overseer`: the overseer that owns this session (a "thread"). */
export interface OverseerLink {
	/** The overseer's phi session id. */
	sessionId: string;
	/** The overseer's display name, if known. */
	name?: string;
	/** This thread's name as given at spawn. */
	thread?: string;
}

/**
 * Environment variables that pass from an overseer to a thread it starts. The hub's control-wire
 * `session.spawn` / `session.resume` accept only keys in this list or starting with one of the
 * prefixes; anything else is dropped. Values are strings ≤ 4 KiB.
 */
export const THREAD_ENV_KEYS = [
	"PHI_OVERSEER_SESSION_ID",
	"PHI_OVERSEER_NAME",
	"PHI_OVERSEER_THREAD",
	// /no-optmem: a thread of a read-only overseer is read-only too.
	"PHI_NO_OPTMEM",
] as const;
export const THREAD_ENV_PREFIXES = ["PHI_OVERSEER_", "PHI_SUBAGENT_MODEL_"] as const;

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
	/** Same as `SessionSummary.waits`. Additive. */
	waits?: WaitView[];
	/** Same as `SessionSummary.queue`. Additive. */
	queue?: QueuedMessage[];
	/** Same as `SessionSummary.questions`. Additive. */
	questions?: PendingQuestion[];
	/** The editor's draft; only on the snapshot reply's state, never on `state` events ("Draft sync"). */
	draft?: DraftView;
}

export type TranscriptItem =
	| {
			id: string;
			ts: number;
			kind: "user";
			text: string;
			images?: number;
			/** Live upserts only: the queued messages (`QueuedMessage.id`) this prompt delivered. */
			queueIds?: string[];
			/** Live upserts only: the `session.prompt.clientId`s this prompt carries. */
			clientIds?: string[];
	  }
	| {
			id: string;
			ts: number;
			kind: "assistant";
			text: string;
			thinking?: string;
			model?: string;
			streaming?: boolean;
			error?: string;
			/**
			 * Cut off by a step interrupt (Send now): the run went on with the user's message. Has no
			 * `error`; the partial text stays. Additive.
			 */
			interrupted?: true;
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
			/**
			 * With `status: "error"`: a step interrupt (Send now) stopped the call or kept it from
			 * starting; `output` starts with "Interrupted: the user sent a message". Additive.
			 */
			interrupted?: true;
			/** Text, truncated to ~8 KB (head + tail). */
			output?: string;
			outputTruncated?: boolean;
			/** `questionnaire` calls with a result: the questions and answers it stored. Additive. */
			questionnaire?: QuestionnaireResultView;
			/** `inline_display` results: the frame (Inline displays). */
			inline?: InlineDisplayFrame;
	  }
	| { id: string; ts: number; kind: "note"; label?: string; text: string };

export type LiveEvent =
	| { type: "item.upsert"; item: TranscriptItem }
	| { type: "state"; state: LiveState }
	/**
	 * Resubscribe. `replacedBy` (hub-generated): this session was replaced by that one on the same
	 * phi process (/new, /resume, /fork); subscribe to it instead.
	 */
	| { type: "reset"; replacedBy?: string }
	/** Inline displays (feature `inline`): only to clients that list it. */
	| InlineLiveFrame
	| InlineLiveEnd
	/** Draft sync: the editor's draft changed (either side). Only to clients subscribed to the session. */
	| { type: "draft"; draft: DraftView };

/**
 * `ModelInfo.usage` (feature `modelsUsage`): this model's responses in the stored sessions on this
 * machine over the last 60 days (subagent transcripts excluded), counted by `provider/id`.
 */
export interface ModelUsage {
	/** Assistant responses. */
	uses: number;
	/** Sessions with at least one response. */
	sessions: number;
	/** Epoch ms of the newest response. */
	lastUsedAt: number;
}

export interface ModelInfo {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	/** Feature `modelsUsage`: absent = not used in the last 60 days. */
	usage?: ModelUsage;
	/**
	 * Feature `modelsUsage`: a duplicate of another listed entry of the same provider (a regional
	 * inference-profile copy such as `eu.anthropic.claude-…`, or a dated snapshot of a listed alias).
	 * Still a valid model; pickers list it only in search.
	 */
	hidden?: true;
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

/**
 * How an agent message (`session.message` / the `agentMessage` session op) is delivered to a working
 * session: `steer` after its current step, `followUp` after its current turn. An idle session starts a
 * turn either way.
 */
export type AgentMessageMode = "steer" | "followUp";

/** Longest `from` label of an agent message (one line). */
export const AGENT_MESSAGE_FROM_MAX = 200;

/** `busy`: the session is working, or being transferred (`session.transfer`, `session.prompt`). */
export type RemoteErrorCode = "not_found" | "bad_request" | "session_offline" | "forbidden" | "internal" | "busy";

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
	| { op: "prompt"; args: { text: string; images?: PromptImage[]; mode?: PromptMode; clientId?: string } }
	/**
	 * Agent-to-agent message (ctl `session.message`): delivered to the session's model as a hidden
	 * custom message (`AGENT_CHANNEL_MESSAGE_TYPE`, `display: false`, `details.from`), never as user
	 * input: not in the transcript, not in the queue. An older session answers `bad_request`
	 * "unknown op: agentMessage".
	 */
	| { op: "agentMessage"; args: { text: string; mode: AgentMessageMode; from?: string } }
	/** Ctrl+Enter: take the queue, abort the turn, send the queued messages as one prompt. */
	| { op: "sendNow"; args: Record<string, never> }
	| { op: "unqueue"; args: { queueId: string } }
	/** Answer (or cancel) a `PendingQuestion`; `answers` index-aligned with its questions. */
	| { op: "answer"; args: { questionId: string; answers?: Array<QuestionAnswer | null>; cancel?: true } }
	| { op: "abort"; args: Record<string, never> }
	| { op: "models"; args: Record<string, never> }
	| { op: "setModel"; args: { provider: string; modelId: string } }
	| { op: "setThinking"; args: { level: string } }
	/**
	 * Service tier for this session (`fast` = Anthropic fast mode / OpenAI fast processing, `default` =
	 * standard, overriding a `serviceTier` setting). `bad_request` when `fast` and the model has none.
	 * -> ServiceTierData.
	 */
	| { op: "setServiceTier"; args: { tier: RemoteServiceTier } }
	| { op: "commands"; args: Record<string, never> }
	/** Inline displays: keys, resize or keyframe request for a running display (`not_found` once it ended). */
	| { op: "inline"; args: InlineInputArgs }
	/** Draft sync: a phone's composer text for the terminal's editor -> DraftResult. */
	| { op: "draft"; args: DraftArgs }
	/** Set the session name (as `/name`; newlines become spaces) -> { name }. */
	| { op: "setName"; args: { name: string } }
	/** `overseer`: set by a control-wire close; an interactive session closes only for its own overseer. */
	/** `transfer`: the hub ends a session it moved to another computer (any kind; exits as /quit does). */
	/** `hub`: the hub ends an interactive session it started itself in a FORCA tab (exits as /quit does). */
	| { op: "close"; args: { overseer?: string; transfer?: true; hub?: true } };

/** Service tiers the remote wire can set (`session.spawn` / `session.resume` / `session.setServiceTier`). */
export type RemoteServiceTier = "default" | "fast";
export const REMOTE_SERVICE_TIERS: readonly RemoteServiceTier[] = ["default", "fast"];

/** Reply of `setServiceTier`: the tier now in effect and whether the current model has a fast tier. */
export interface ServiceTierData {
	serviceTier: string;
	fastSupported: boolean;
}

export type SessionOpReplyData =
	| { items: TranscriptItem[]; hasMore: boolean; state: LiveState } // snapshot
	| { items: TranscriptItem[]; hasMore: boolean } // history
	| ModelsPayload // models
	| { commands: CommandInfo[] } // commands
	| { queued: true; queueId: string } // prompt that was queued
	| { sent: number; interrupted?: true } // sendNow (interrupted: step interrupt, the run goes on)
	| DraftResult // draft
	| ServiceTierData // setServiceTier
	| { name: string } // setName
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
	/** `features`: optional additions this hub implements on the internal wire (`inline`). */
	| { t: "registered"; hubId: string; features?: string[] }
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
	| { op: "shutdown" }
	// --- Session control for local agents (the overseer). Same trust as the rest of hub.sock (0600,
	// this user only), so no device token and no allowed-roots check for spawns.
	| CtlSessionOp;

/**
 * Local-control session operations (overseer). Each mirrors the phone frame of the same name; the
 * reply `data` is the matching `CtlSessionReply` member. Errors use the usual `RemoteError` codes.
 */
export type CtlSessionOp =
	/** -> CtlSessionsData. `subagents: true` also lists subagent child sessions. */
	| { op: "sessions.list"; subagents?: boolean }
	/**
	 * Start a headless `phi --mode rpc` in `cwd` (must exist; no allowed-roots check). Replies once the
	 * child registers -> CtlSpawnData. `name` -> `--name`; `appendSystemPrompt` -> `--append-system-prompt`;
	 * `env` filtered by THREAD_ENV_KEYS / THREAD_ENV_PREFIXES.
	 */
	| {
			op: "session.spawn";
			cwd: string;
			prompt?: string;
			provider?: string;
			modelId?: string;
			thinkingLevel?: string;
			name?: string;
			appendSystemPrompt?: string;
			env?: Record<string, string>;
			/** `fast` -> `--service-tier fast`; `default` or absent -> no flag. */
			serviceTier?: RemoteServiceTier;
	  }
	/** -> {} once the session accepted it. A text starting with `/` runs as a slash command. */
	| { op: "session.prompt"; sessionId: string; text: string; mode?: PromptMode }
	/**
	 * Agent-to-agent message (an overseer, `ro`, any agent): the session's model gets `text` as a hidden
	 * custom message, never as user input, so the user never sees it in the transcript or the queue and
	 * it never delays what they send. `mode` defaults to `steer` (`auto` is `steer`); `from` is a short
	 * label of the sender (one line, at most AGENT_MESSAGE_FROM_MAX chars), kept as `details.from`.
	 * -> {} once the session accepted it. An older hub answers `bad_request` "unknown control op:
	 * session.message", an older session `bad_request` "unknown op: agentMessage": fall back to
	 * `session.prompt` then.
	 */
	| { op: "session.message"; sessionId: string; text: string; mode?: PromptMode; from?: string }
	| { op: "session.abort"; sessionId: string }
	| { op: "session.setModel"; sessionId: string; provider: string; modelId: string }
	| { op: "session.setThinking"; sessionId: string; level: string }
	/** Turn fast mode on (`fast`) or off (`default`) for a live session -> ServiceTierData. */
	| { op: "session.setServiceTier"; sessionId: string; tier: RemoteServiceTier }
	/**
	 * Answer (or `cancel`) one of the session's pending questions (`SessionSummary.questions`), as the
	 * phone's `session.answer`: the first answer wins, the session checks it against the question.
	 * -> {} once the session took it; `not_found` when the question is no longer waiting.
	 */
	| {
			op: "session.answer";
			sessionId: string;
			questionId: string;
			answers?: Array<QuestionAnswer | null>;
			cancel?: boolean;
	  }
	/**
	 * End a session. Headless: as from the phone. Interactive: allowed only when the session's
	 * `summary.overseer.sessionId === overseer` (the session shuts itself down; its terminal stays).
	 */
	| { op: "session.close"; sessionId: string; overseer?: string }
	/** Live transcript tail + state + summary -> CtlSnapshotData. */
	| { op: "session.snapshot"; sessionId: string; limit?: number }
	/** Older live transcript items -> { items, hasMore }. */
	| { op: "session.history"; sessionId: string; before: string; limit?: number }
	/** Stored transcript of any session on disk (live or not) -> { items, hasMore }. */
	| { op: "session.transcript"; sessionId: string; before?: string; limit?: number }
	/** Resume a stored session headless (as `session.resume` from the phone) -> CtlSpawnData. */
	| {
			op: "session.resume";
			sessionId: string;
			prompt?: string;
			provider?: string;
			modelId?: string;
			thinkingLevel?: string;
			env?: Record<string, string>;
			/** As `session.spawn`. */
			serviceTier?: RemoteServiceTier;
	  }
	/** An overseer's threads (registry + live) -> OverseerBoardData, as the app's `overseer.board`. */
	| { op: "overseer.board"; sessionId: string };

export interface CtlSessionsData {
	sessions: SessionSummary[];
}

export interface CtlSpawnData {
	sessionId: string;
	cwd: string;
	pid?: number;
	cwdFallback?: true;
}

export interface CtlSnapshotData {
	items: TranscriptItem[];
	hasMore: boolean;
	state: LiveState;
	summary: SessionSummary;
}

export interface PairInfo {
	code: string;
	expiresAt: number;
	hubId: string;
	name: string;
	urls: string[];
	/** phiremote://pair?... deep link (QR payload): v=2 with the relay fields when Heliograph is on. */
	link: string;
	/** Heliograph relay the link carries (absent when the relay is off). */
	relay?: { urls: string[]; person: string };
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
