/**
 * phi remote hub: one process per user per machine.
 *
 * - Local side: a unix socket (`hub.sock`, NDJSON). Each phi session connects, `register`s its
 *   SessionSummary, streams `upsert`/`event` frames and answers the `req`s the hub forwards.
 *   Local control clients (the CLI, the in-session `/remote` command) send `ctl` frames instead.
 * - Network side: plain HTTP + WebSocket (protocol v1, docs/remote-protocol.md) on 127.0.0.1 and
 *   every Tailscale IPv4 (or `--bind`). Phones pair with one-time codes, then authenticate each
 *   socket with a device token in the first `hello` frame.
 * - Headless sessions (`session.spawn`), app spawns / resumes in FORCA tabs (forca-spawn.ts), and
 *   APNs pushes on working → idle.
 * - Heliograph (../relay/): outbound links to the relay, whose phone streams reach the same
 *   connection handler as a Tailscale WebSocket, plus the relay's mailbox.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
	accessSync,
	chmodSync,
	closeSync,
	constants as fsConstants,
	openSync,
	readFileSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { connect as connectIpc, createServer as createIpcServer, type Socket } from "node:net";
import { homedir, type NetworkInterfaceInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { getAgentDir, getSessionsDir, VERSION } from "../../config.ts";
import { isAgentChannelText } from "../../core/agent-channel.ts";
import { isAgentChannelItem } from "../../extensions/remote/transcript.ts";
import {
	headlessLogPath,
	hubIdPath,
	hubJsonPath,
	hubLockPath,
	hubLogPath,
	hubSocketPath,
	remoteDir,
	transfersJsonPath,
} from "../paths.ts";
import {
	AGENT_MESSAGE_FROM_MAX,
	type CommandInfo,
	type ControlToHub,
	type CtlSessionsData,
	type CtlSnapshotData,
	type CtlSpawnData,
	type DeviceInfo,
	DRAFT_MAX_CHARS,
	type DraftView,
	type HubToControl,
	type HubToSession,
	INLINE_MAX_COLUMNS,
	INLINE_MAX_FRAME_BYTES,
	INLINE_MAX_INPUT,
	INLINE_MAX_ROWS,
	INLINE_MIN_COLUMNS,
	INLINE_MIN_ROWS,
	type InlineInputArgs,
	type InlineLiveFrame,
	type LiveEvent,
	type ModelsPayload,
	type OverseerBoardData,
	type PairInfo,
	type PastSession,
	type PendingQuestion,
	type PendingQuestionItem,
	type PromptImage,
	type PromptMode,
	type QuestionAnswer,
	type QueuedMessage,
	REMOTE_DEFAULT_PORT,
	REMOTE_FEATURE_INLINE,
	REMOTE_FEATURE_SUBAGENTS,
	REMOTE_FEATURE_TRANSFER,
	REMOTE_HOST_FEATURE_CLAUDE_USAGE,
	REMOTE_HOST_FEATURE_COMMANDS_USAGE,
	REMOTE_HOST_FEATURE_DRAFT,
	REMOTE_HOST_FEATURE_HISTORY,
	REMOTE_HOST_FEATURE_MAIL,
	REMOTE_HOST_FEATURE_MODELS_USAGE,
	REMOTE_HOST_FEATURE_OVERSEER,
	REMOTE_HOST_FEATURE_QUESTIONS,
	REMOTE_HOST_FEATURE_QUEUE,
	REMOTE_HOST_FEATURE_RELAY,
	REMOTE_HOST_FEATURE_SMART_RENAME,
	REMOTE_HOST_FEATURE_WAITS,
	REMOTE_PROTOCOL_VERSION,
	type RemoteError,
	type RemoteErrorCode,
	type ServiceTierData,
	type SessionOp,
	type SessionOpReplyData,
	type SessionStatus,
	type SessionSummary,
	type TranscriptItem,
	type TransferPhase,
	type TransferProgress,
	type TransferResult,
	type WaitView,
} from "../protocol.ts";
import { CaptureSocket, type MailState, type OpenedMail } from "../relay/mail.ts";
import { HubRelay, type HubRelayOptions } from "../relay/service.ts";
import type { RelayStream } from "../relay/stream.ts";
import { ApnsClient, type PushAlert, type PushSender } from "./apns.ts";
import { ClaudeUsageFetcher, type ClaudeUsageProvider } from "./claude-usage.ts";
import { CommandUsageCache } from "./command-usage.ts";
import { ConnLog, formatAddr, formatDuration, logValue, plainIp } from "./conn-log.ts";
import { DeviceStore } from "./devices.ts";
import {
	capLogFile,
	RotatingLog,
	readJsonFile,
	removeFile,
	secureRemoteDir,
	writeJsonFile,
	writePrivateFile,
} from "./files.ts";
import {
	buildForcaLauncher,
	Forca,
	type ForcaOptions,
	type ForcaSessionRecord,
	ForcaSessions,
	removeForcaLauncher,
	writeForcaLauncher,
} from "./forca-spawn.ts";
import {
	type AppConnectionInfo,
	CLOSE_PROTOCOL_MISMATCH,
	CLOSE_UNAUTHORIZED,
	type HubControlOp,
	type HubFrame,
	type HubStatus,
	type PushTestResult,
} from "./frames.ts";
import {
	decodeCursor,
	type IndexedSession,
	NotASessionError,
	pageAfter,
	readStoredTranscript,
	SessionHistoryIndex,
	UnknownItemError,
} from "./history.ts";
import { createHttpLiteServer, type HttpHead, type HttpReply, type HttpRequest } from "./http.ts";
import { decorateModels, ModelUsageCache } from "./model-usage.ts";
import { type ModelCatalog, PhiModelCatalog } from "./models.ts";
import { attachNdjsonReader, ndjson } from "./ndjson.ts";
import { displayHostname, isTailscaleIPv4, lookupMagicDnsName, pairingUrls, tailscaleIPv4s } from "./network.ts";
import { boardData, boardThreads, countThreads, OverseerIndex, registryLink } from "./overseers.ts";
import { PairCodes, RateLimiter } from "./pairing.ts";
import { readRecentSessionCwds } from "./recent-cwds.ts";
import { AnthropicTitleGenerator, SmartRenamer, type TitleGenerator } from "./smart-rename.ts";
import {
	buildSessionArgs,
	filterThreadEnv,
	type HeadlessChild,
	HeadlessManager,
	isRemoteServiceTier,
	isSafeModelArg,
	isSpawnThinkingLevel,
	type PhiInvocation,
	resolvePhiInvocation,
	resolveResumeCwd,
	resolveSpawnCwd,
	SPAWN_NAME_MAX,
	SPAWN_SYSTEM_PROMPT_MAX,
	type SpawnArgsOptions,
	type SpawnModelOptions,
	validateSpawnCwd,
} from "./spawn.ts";
import { fileDigest, loadDevices, runTransfer, type TransferEnv, toTransferDevice } from "./transfer.ts";
import { type AppSocket, acceptWebSocket, CLOSE_GOING_AWAY } from "./ws.ts";

export interface HubOptions {
	/** HTTP port; 0 picks an ephemeral port (tests). Default 7717. */
	port?: number;
	/** Explicit bind addresses. Omitted: 127.0.0.1 + every Tailscale IPv4, re-scanned. */
	binds?: string[];
	/** Extra roots `session.spawn` may use besides $HOME. */
	allowRoots?: string[];
	home?: string;
	hostname?: string;
	version?: string;
	/** Directory with persisted sessions, for `cwds.recent` and session history. */
	sessionsDir?: string;
	/**
	 * How long `cwds.recent` and `session.spawn` wait for one folder check (default 2 s). A folder on a
	 * volume that does not answer is left out of `cwds.recent` and refused by `session.spawn`.
	 */
	cwdCheckTimeoutMs?: number;
	/**
	 * Overseer registry files, for overseer summaries and `overseer.board`. Default: `overseer` next to
	 * `sessionsDir` when that is set, else `<agentDir>/overseer`.
	 */
	overseerDir?: string;
	/** Fallback poll of `overseerDir` besides fs.watch (default 5 s). */
	overseerPollMs?: number;
	/** `sessions.past` refreshes the history index first when it is older than this (default 2 s). */
	historyMaxAgeMs?: number;
	/**
	 * `session.resume` of a session that is not live waits until the hub has been up this long
	 * (default 10 s): sessions that ran before the hub (re)started re-register within a few seconds,
	 * and resuming one of them before it does would start a second process on its file.
	 */
	resumeLiveGraceMs?: number;
	/** How long after the hub starts a mailed prompt waits for its session to re-register (tests: 0). */
	mailSessionGraceMs?: number;
	pingIntervalMs?: number;
	helloTimeoutMs?: number;
	requestTimeoutMs?: number;
	spawnTimeoutMs?: number;
	upsertThrottleMs?: number;
	pushDebounceMs?: number;
	rescanIntervalMs?: number;
	pairRateLimit?: { limit: number; windowMs: number };
	/** Pairing code lifetime (default 10 minutes). */
	pairCodeTtlMs?: number;
	/**
	 * HTTP connection timeouts (slowloris): `idleMs` closes a connection that sends nothing for that
	 * long (default 15 s), `headersMs` bounds the time to send the request headers (default 10 s),
	 * `requestMs` the whole request (default 15 s).
	 */
	httpTimeouts?: { idleMs?: number; headersMs?: number; requestMs?: number };
	/** WebSocket connections allowed to wait for their `hello` at once (default 32). */
	maxPendingAuth?: number;
	/** Push transport; defaults to APNs per `apns.json`. */
	pushSender?: PushSender;
	/** Whether push is configured; defaults to "apns.json is valid". */
	pushEnabled?: () => boolean;
	/** Extra time a pending spawn gets per other pending spawn (default 1 s; see spawnSession). */
	spawnGracePerPendingMs?: number;
	/** Command used for headless children and FORCA tabs (tests override). */
	invocation?: PhiInvocation;
	/**
	 * App `session.spawn` / `session.resume` (never the control wire) start an interactive phi in a new
	 * background FORCA tab when this machine's FORCA runtime is ready, else headless as before. Off by
	 * default; `phi remote serve` turns it on. An object overrides the forca CLI's I/O (tests).
	 */
	forca?: boolean | ForcaOptions;
	/** Models for `models.list` without a session and spawn validation (default: phi's registry). */
	modelCatalog?: ModelCatalog;
	/** `claude.usage` (default: this machine's Anthropic subscription, auth.json `anthropic` OAuth). */
	claudeUsage?: ClaudeUsageProvider;
	/** Titles for `session.smartRename` / `sessions.smartRename` (default: an Anthropic model, same OAuth). */
	smartRenamer?: TitleGenerator;
	magicDnsLookup?: () => Promise<string | undefined>;
	/** Network interfaces for the default binds (tests); defaults to `os.networkInterfaces()`. */
	interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
	/** Called when a local client asks the hub to shut down. Default: `stop()`. */
	onShutdownRequested?: () => void;
	log?: (line: string) => void;
	/** App-connection log lines of one kind from one IP within this window are folded (default 1 s). */
	connLogWindowMs?: number;
	/** `session.transfer` tool lookup / timeouts (tests point it at fake `db` / `ssh`). */
	transferEnv?: TransferEnv;
	/** A verified transfer not finished or cancelled within this long is released (default 15 min). */
	transferExpiryMs?: number;
	/** Where `transferredTo` records are kept (default `<remote dir>/transfers.json`). */
	transfersPath?: string;
	/**
	 * Heliograph relay. Default: on per relay.json and the environment (`PHI_REMOTE_RELAY=0` or
	 * `PI_OFFLINE` turn it off). `false` leaves it out entirely; an object overrides its I/O (tests).
	 */
	relay?:
		| false
		| Partial<
				Pick<
					HubRelayOptions,
					"env" | "configPath" | "mailSeenPath" | "socketFactory" | "fetchJson" | "timing" | "person" | "now"
				>
		  >;
}

/** A `session.transfer` in progress (`running`) or verified and waiting for finish / cancel. */
interface TransferState {
	id: string;
	sessionId: string;
	device: string;
	host: string;
	stage: "running" | "verified" | "closing";
	abort: AbortController;
	/** The app that started it: always gets its progress. */
	client: AppClient;
	sessionFile: string;
	/** Transcript digest the target verified. */
	local?: { size: number; sha: string };
	phase: TransferPhase;
	expiry?: NodeJS.Timeout;
	/** Last `line` progress frame sent (throttle). */
	lastLineAt: number;
	pendingLine?: { line: string; pct?: number; timer: NodeJS.Timeout };
}

/** `transferredTo` records by session id, at most this many (oldest dropped). */
const MAX_TRANSFER_RECORDS = 500;
/** Progress `line` frames per transfer: at most one per this many ms (the last one always goes). */
const TRANSFER_LINE_INTERVAL_MS = 250;

export class HubAlreadyRunningError extends Error {
	readonly pid: number | undefined;
	constructor(pid: number | undefined) {
		super(`phi remote hub is already running${pid ? ` (pid ${pid})` : ""}`);
		this.pid = pid;
	}
}

interface PendingRequest {
	callback: (error: RemoteError | undefined, data: SessionOpReplyData | undefined) => void;
	timer: NodeJS.Timeout;
}

interface SessionConn {
	socket: Socket;
	sessionId?: string;
	/** Set when this connection is a child the hub spawned. */
	headless?: HeadlessChild;
	/** Set when this connection's process runs in a FORCA tab the hub started: its spawn id. */
	forcaSpawnId?: string;
	pending: Map<string, PendingRequest>;
	/** Subagent sessions this connection serves (`child.upsert`), all owned by `sessionId`. */
	children: Set<string>;
}

interface SessionEntry {
	conn: SessionConn;
	summary: SessionSummary;
	status: SessionStatus;
	lastAssistant?: { text: string; error?: string };
	lastUpsertAt: number;
	upsertTimer?: NodeJS.Timeout;
	pushTimer?: NodeJS.Timeout;
	/** An app aborted the current run; the coming working → idle must not push. */
	abortRequested?: boolean;
	/**
	 * App `session.sendNow` requests forwarded while working and not answered yet. Only the reply
	 * says whether the run was aborted and resent (old path) or went on (step interrupt, nothing
	 * queued, error), so a working → idle that lands meanwhile is held until then (`settleSendNow`).
	 */
	sendNowInFlight?: number;
	/** A working → idle arrived while a send now was in flight; its push waits for the reply. */
	sendNowIdleHeld?: boolean;
	/** One of the in-flight send nows aborted the run to resend: the held idle is that abort's. */
	sendNowAborted?: boolean;
	/** Question ids this session has asked (pushed once each; see `notifyQuestions`). */
	askedIds?: Set<string>;
	questionTimer?: NodeJS.Timeout;
	/** `threadCounts` of the last `session.upsert` broadcast ("" when it was not an overseer). */
	overseerKey?: string;
	/** Running inline displays by tool call id: the screen as the apps last saw it (keyframes, diffs). */
	inline?: Map<string, InlineScreen>;
	/** The editor's last draft (`draft` events), for snapshots whose state lacks it ("Draft sync"). */
	draft?: DraftView;
}

/** A running inline display as the hub keeps it (see `onInlineFrame`). */
interface InlineScreen {
	cols: number;
	rows: number;
	lines: string[];
	title?: string;
	interactive?: true;
	sizing: "terminal" | "phone";
	cursor?: [number, number];
	/** Sequence number of the last frame sent to apps for this display. */
	seq: number;
	/** A frame was not sent (over the size cap): apps hold a stale screen, so the next one is full. */
	stale?: boolean;
}

/** Where an app connection comes from, as hub.log tells it. */
interface ClientPeer {
	/** ConnLog throttle key: the phone's IP (relay streams: `relay:<ip or node>`). */
	logKey: string;
	/** `from 100.64.0.5:53122` or `via relay <node>`. */
	from: string;
	/** The rest of the `app #N ...` connect line. */
	connected: string;
	/** Set for a Heliograph relay stream. */
	relay?: { node: string; ip?: string };
}

interface AppClient {
	ws: AppSocket;
	peer: ClientPeer;
	/** Per-hub sequence number, ties the log lines of one connection together. */
	conn: number;
	/** Epoch ms of the upgrade. */
	acceptedAt: number;
	/** `performance.now()` at the upgrade, for the time to `welcome`. */
	acceptedMono: number;
	/** `dev_x "name"` once authenticated; kept after a revoke so the close line still names it. */
	label?: string;
	deviceName?: string;
	/** A hello failure was logged; the close line would only repeat it. */
	failLogged?: boolean;
	/** Paired over the relay on this stream (the app usually closes it and says hello on a new one). */
	paired?: string;
	deviceId?: string;
	/** `?v=` query parameter of the upgrade request, if any. */
	protocolParam?: string;
	subs: Map<string, "pending" | "active">;
	focus: string | null;
	helloTimer?: NodeJS.Timeout;
	/** `hello.features`: optional protocol additions this app understands. */
	features: Set<string>;
}

/** What a spawn or resume settles with. */
interface SpawnSettled {
	sessionId: string;
	/** Folder fields of an app's `ack` (resumes only; a fresh spawn's ack has none). */
	ackCwd?: AckCwd;
	/** The folder the session runs in. */
	cwd: string;
	pid?: number;
}

/**
 * Who is answered when a spawn or resume settles: an app request (`ack`) or a control request
 * (`ctl.reply`). Called once, with an error or with the settled session.
 */
type Waiter = (error: RemoteError | undefined, settled?: SpawnSettled) => void;

/** The answer to one control-wire request (`ctl.reply`); only the first call is sent. */
interface CtlReply {
	ok(data?: unknown): void;
	fail(error: RemoteError): void;
}

interface PendingSpawn {
	/** The id the session registers with (`PHI_REMOTE_SPAWN_ID`). */
	spawnId: string;
	/** Requests acked when the session registers (several when resumes of one session joined). */
	waiters: Waiter[];
	/** Sent in order once the session registers. */
	prompts: string[];
	/** The folder it runs in. */
	cwd: string;
	/** A headless child of the hub. */
	child?: HeadlessChild;
	/** An interactive session in a FORCA tab: its launcher, and the tab once it was created. */
	forca?: { launcher: string; handle?: string };
	/** The connect deadline (armed once the process or tab exists). */
	timer?: NodeJS.Timeout;
	/** `session.resume`: the session this child continues. */
	resumeOf?: string;
	/** `session.resume`: the folder it runs in, for the ack. */
	ackCwd?: AckCwd;
}

/** `session.resume` ack fields: the folder used, and whether it differs from the recorded one. */
interface AckCwd {
	cwd: string;
	cwdFallback?: true;
}

/** A `session.resume` of a session that is not live, from the request until its child registers. */
interface PendingResume {
	sessionId: string;
	/** Shared with the PendingSpawn once the child is started, so later resumes can still join. */
	waiters: Waiter[];
	prompts: string[];
	spawnId?: string;
	/** Ends the startup-grace wait early (the session registered). */
	wake?: () => void;
}

const ACK_FRAMES = new Set([
	"session.prompt",
	"session.draft",
	"session.sendNow",
	"session.unqueue",
	"session.answer",
	"session.inline.input",
	"session.transfer",
	"session.transfer.finish",
	"session.transfer.cancel",
	"session.abort",
	"session.setModel",
	"session.setThinking",
	"session.setServiceTier",
	"session.spawn",
	"session.resume",
	"session.close",
	"push.register",
	"push.unregister",
]);

/** Subagent sessions one session connection may serve (the session side keeps 50). */
const MAX_CHILDREN_PER_SESSION = 64;
/** Running inline displays the hub keeps per session; a frame for another one is dropped. */
const MAX_INLINE_PER_SESSION = 8;
/** Longest inline display row the hub forwards (a 240-column row of truecolor cells fits). */
const MAX_INLINE_ROW_CHARS = 16 * 1024;
const SGR_PATTERN = /\x1b\[[0-9;:]*m/g;
const MAX_FEATURES = 32;
const SPAWN_GRACE_PER_PENDING_MS = 1000;
/** `session.close` of a FORCA session: how long phi gets to shut down before its tab is closed. */
const FORCA_CLOSE_WAIT_MS = 5000;
/** A FORCA session's connection closed: its process is checked after this long (gone = forgotten). */
const FORCA_EXIT_CHECK_MS = 3000;
/**
 * Requests a subagent session does not take. `session.setServiceTier` goes to the parent, which
 * flips the run's fast mode over its control channel (extensions/remote/subagents.ts).
 */
const SUBAGENT_UNSUPPORTED = new Set([
	// Agent messages reach a session's model over its own agent channel; a subagent run has none.
	"session.message",
	"session.close",
	"session.draft",
	"session.transfer",
	"session.sendNow",
	"session.unqueue",
	"session.answer",
	"models.list",
	"session.setModel",
	"session.setThinking",
	"commands.list",
]);
/** `commands.list`: at most this many entries, each description one line of ≤ 160 chars. */
const MAX_COMMANDS = 500;
const MAX_COMMAND_DESCRIPTION = 160;
const COMMAND_SOURCES = new Set(["builtin", "extension", "prompt", "skill"]);
const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_PAIR_BODY = 16 * 1024;
/** Largest frame accepted before `hello` authenticates the socket (the hello itself is tiny). */
const PRE_AUTH_MAX_MESSAGE = 64 * 1024;
/** Largest frame after `hello` (contract: 12 MiB, prompts may carry images). */
const MAX_MESSAGE = 12 * 1024 * 1024;
const DEFAULT_MAX_PENDING_AUTH = 32;
/** hub.log is copied to hub.log.1 and truncated past this size, checked every 64 KiB logged. */
const HUB_LOG_MAX_BYTES = 5 * 1024 * 1024;
const HUB_LOG_CHECK_BYTES = 64 * 1024;
/**
 * hub.sock listen backlog: a burst of headless children (hundreds spawned at once) connects while
 * the hub is still busy spawning. The kernel clamps it (`somaxconn`: 128 on macOS, 4096 on current
 * Linux); a child refused by a full queue retries with backoff (extensions/remote/link.ts).
 */
const IPC_BACKLOG = 4096;
/** TCP connections per listening address (phones, pairing, probes); far above real use. */
const MAX_HTTP_CONNECTIONS = 256;

type HttpLiteServer = ReturnType<typeof createHttpLiteServer>;
const RECENT_CWDS_CACHE_MS = 30_000;
/** Folders `cwds.recent` lists at most. */
const RECENT_CWDS_LIMIT = 20;
const MAGIC_DNS_CACHE_MS = 60_000;
/** `sessions.past`: default and largest page. */
const PAST_DEFAULT_LIMIT = 50;
const PAST_MAX_LIMIT = 200;
const PAST_MAX_QUERY = 200;
const HISTORY_MAX_AGE_MS = 2000;
const RESUME_LIVE_GRACE_MS = 10_000;
/** The peer key of the virtual client a mail frame runs as. */
const MAIL_PEER_KEY = "relay:mail";
/** Live prompt clientIds kept for mail dedup: as long as a mail item can live (contract §3), at most this many. */
const LIVE_PROMPT_IDS_TTL_MS = 24 * 60 * 60 * 1000;
const LIVE_PROMPT_IDS_MAX = 5000;
/** Stored transcripts read at once (each may parse a large part of a big session file). */
const MAX_TRANSCRIPT_READS = 2;
/** Keepalive ping to each app WebSocket; 3 missed pongs drop it (30 s). */
const PING_INTERVAL_MS = 10_000;
/** A mail frame (spawn, resume, prompt) gets this long to be acked by its handler. */
const MAIL_EXEC_TIMEOUT_MS = 120_000;
/** The pairing link (QR) must stay this short to scan reliably (contract §7). */
export const PAIR_LINK_MAX_LENGTH = 320;

/**
 * Pairing link v2 (contract §7): `v=2&code&name&hubId&pk&rk&relay…&url`, kept to
 * PAIR_LINK_MAX_LENGTH characters. URLs keep `:` and `/` unescaped (both are valid in a query).
 * To fit, the name is shortened first (the app learns it on pairing), then relay URLs after the
 * first go (the app learns them from `welcome.relay`), and only then the Tailscale URL (a link
 * without `url` pairs through the relay only; the app learns the URLs from `welcome.host.urls`).
 */
export function buildPairLinkV2(info: {
	code: string;
	name: string;
	hubId: string;
	pk: string;
	rk: string;
	relays: readonly string[];
	url?: string;
}): string {
	const enc = (value: string) => encodeURIComponent(value).replace(/%3A/gi, ":").replace(/%2F/gi, "/");
	const build = (name: string, relays: readonly string[], url: string | undefined) =>
		`phiremote://pair?${[
			"v=2",
			`code=${enc(info.code)}`,
			`name=${enc(name)}`,
			`hubId=${enc(info.hubId)}`,
			`pk=${enc(info.pk)}`,
			`rk=${enc(info.rk)}`,
			...relays.map((relay) => `relay=${enc(relay)}`),
			...(url ? [`url=${enc(url)}`] : []),
		].join("&")}`;
	let name = info.name;
	let relays = [...info.relays];
	let url = info.url;
	let link = build(name, relays, url);
	while (link.length > PAIR_LINK_MAX_LENGTH && name.length > 1) {
		name = name.slice(0, Math.max(1, name.length - Math.max(1, Math.ceil((link.length - PAIR_LINK_MAX_LENGTH) / 3))));
		link = build(name, relays, url);
	}
	while (link.length > PAIR_LINK_MAX_LENGTH && relays.length > 1) {
		relays = relays.slice(0, -1);
		link = build(name, relays, url);
	}
	if (link.length > PAIR_LINK_MAX_LENGTH && url) {
		url = undefined;
		link = build(name, relays, url);
	}
	return link;
}

/** The one Tailscale URL a v2 link carries: the first Tailscale IP URL, else the first URL. */
export function pairLinkTailscaleUrl(urls: readonly string[]): string | undefined {
	const host = (url: string) => {
		try {
			return new URL(url).hostname;
		} catch {
			return "";
		}
	};
	return urls.find((url) => isTailscaleIPv4(host(url))) ?? urls[0];
}

export function buildPairLink(info: { code: string; name: string; hubId: string; urls: readonly string[] }): string {
	const parts = [
		"v=1",
		`code=${encodeURIComponent(info.code)}`,
		`name=${encodeURIComponent(info.name)}`,
		`hubId=${encodeURIComponent(info.hubId)}`,
		...info.urls.map((url) => `url=${encodeURIComponent(url)}`),
	];
	return `phiremote://pair?${parts.join("&")}`;
}

function oneLine(text: unknown, max: number): string {
	if (typeof text !== "string") return "";
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The ack `cwd` of a live session resumed in place: where it already runs. */
function liveCwd(entry: SessionEntry): AckCwd | undefined {
	return entry.summary.cwd ? { cwd: entry.summary.cwd } : undefined;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/**
 * Path of an HTTP request target, or undefined when it is not origin-form (`/path?query`).
 * Never throws: `new URL()` throws on targets such as `//` or `http://[`, which would otherwise
 * take the hub down from an unauthenticated request.
 */
export function requestTarget(raw: string | undefined): { path: string; query: URLSearchParams } | undefined {
	const target = raw ?? "/";
	if (!target.startsWith("/") || target.startsWith("//")) return undefined;
	const cut = target.search(/[?#]/);
	const path = cut === -1 ? target : target.slice(0, cut);
	const rest = cut === -1 ? "" : target.slice(cut + 1);
	const hash = rest.indexOf("#");
	let query: URLSearchParams;
	try {
		query = new URLSearchParams(target[cut] === "?" ? (hash === -1 ? rest : rest.slice(0, hash)) : "");
	} catch {
		query = new URLSearchParams();
	}
	return { path, query };
}

/** A session's `setServiceTier` reply, if well-formed. */
function serviceTierData(data: unknown): ServiceTierData | undefined {
	if (!isObject(data) || typeof data.serviceTier !== "string" || typeof data.fastSupported !== "boolean") {
		return undefined;
	}
	return { serviceTier: data.serviceTier, fastSupported: data.fastSupported };
}

/** Resolves once `socket` closed, or after `timeoutMs`. */
function socketClosed(socket: Socket, timeoutMs: number): Promise<void> {
	if (socket.destroyed) return Promise.resolve();
	return new Promise((done) => {
		const timer = setTimeout(done, timeoutMs);
		socket.once("close", () => {
			clearTimeout(timer);
			done();
		});
	});
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Addresses the hub listens on without `--bind`: loopback plus this machine's Tailscale IPv4s
 * (100.64.0.0/10). Never a wildcard, never IPv6, never a LAN address.
 */
export function defaultBindAddresses(ifaces?: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
	return ["127.0.0.1", ...tailscaleIPv4s(ifaces)];
}

/** Probe `hub.sock`: the running hub's status, or undefined if nothing answers. */
export function probeHub(socketPath = hubSocketPath(), timeoutMs = 1000): Promise<HubStatus | undefined> {
	return new Promise((resolve) => {
		const socket = connectIpc(socketPath);
		let done = false;
		const finish = (value: HubStatus | undefined) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		const timer = setTimeout(() => finish(undefined), timeoutMs);
		socket.on("error", () => finish(undefined));
		socket.on("connect", () => socket.write(ndjson({ t: "ctl", id: "probe", op: "status" })));
		attachNdjsonReader(socket, (msg) => {
			if (isObject(msg) && msg.t === "ctl.reply" && msg.re === "probe") {
				finish(msg.ok ? (msg.data as HubStatus) : undefined);
			}
		});
		socket.on("close", () => finish(undefined));
	});
}

export class Hub {
	readonly hostname: string;
	readonly version: string;
	hubId = "";
	startedAt = 0;
	port: number;

	private readonly opts: HubOptions;
	private readonly explicitBinds: string[] | undefined;
	private readonly allowRoots: string[];
	private readonly home: string;
	private readonly servers = new Map<string, HttpLiteServer>();
	private ipcServer: ReturnType<typeof createIpcServer> | undefined;
	private socketPath = "";
	private readonly sessionConns = new Set<SessionConn>();
	private readonly ctlSockets = new Set<Socket>();
	private readonly sessions = new Map<string, SessionEntry>();
	private readonly clients = new Set<AppClient>();
	private devices!: DeviceStore;
	private readonly pairCodes: PairCodes;
	private readonly pairLimiter: RateLimiter;
	private headless!: HeadlessManager;
	/** The phi the hub starts (headless children, FORCA tabs). */
	private invocation!: PhiInvocation;
	/** FORCA tabs for app spawns and resumes (undefined: off). */
	private readonly forca: Forca | undefined;
	/** The FORCA tabs this hub started, by spawn id (persisted). */
	private forcaSessions = new ForcaSessions("");
	private readonly pendingSpawns = new Map<string, PendingSpawn>();
	/** `session.resume`s in progress by session id; a second resume of one session joins the first. */
	private readonly resumes = new Map<string, PendingResume>();
	private readonly history: SessionHistoryIndex;
	private readonly overseers: OverseerIndex;
	private readonly commandUsage: CommandUsageCache;
	private readonly modelUsage: ModelUsageCache;
	private readonly claudeUsage: ClaudeUsageProvider;
	private readonly smartRename: SmartRenamer;
	/** `session.transfer`s by session id. */
	private readonly transfers = new Map<string, TransferState>();
	private transferSeq = 0;
	private transferredTo: Record<string, { device: string; host?: string; at: number }> | undefined;
	private transcriptReads = 0;
	private readonly transcriptQueue: (() => void)[] = [];
	private readonly spawnGraceMs: number;
	private readonly apns: ApnsClient | undefined;
	private readonly pushSender: PushSender;
	private readonly pushEnabled: () => boolean;
	private readonly models: ModelCatalog;
	private rescanTimer: NodeJS.Timeout | undefined;
	private recentCwdsCache: { at: number; cwds: string[] } | undefined;
	private magicDnsCache: { at: number; name: string | undefined } | undefined;
	private reqSeq = 0;
	private lockHeld = false;
	private stopping: Promise<void> | undefined;
	/** The first history index build and overseer registry scan that `start()` began; see `indexed()`. */
	private firstScans: Promise<void> | undefined;
	private readonly log: (line: string) => void;
	private readonly connLog: ConnLog;
	private connSeq = 0;
	/** Heliograph: links to the relay, its phone streams and mail (undefined with `relay: false`). */
	private relay: HubRelay | undefined;
	/** clientIds of live `session.prompt`s, so a mailed copy of one is not run again (contract §8). */
	private readonly livePromptIds = new Map<string, { sessionId: string; at: number }>();

	constructor(options: HubOptions = {}) {
		this.opts = options;
		this.port = options.port ?? REMOTE_DEFAULT_PORT;
		this.explicitBinds = options.binds && options.binds.length > 0 ? [...new Set(options.binds)] : undefined;
		this.home = options.home ?? homedir();
		this.allowRoots = [this.home, ...(options.allowRoots ?? [])];
		this.hostname = options.hostname ?? displayHostname();
		this.version = options.version ?? VERSION;
		this.pairCodes = new PairCodes(options.pairCodeTtlMs);
		this.spawnGraceMs = options.spawnGracePerPendingMs ?? SPAWN_GRACE_PER_PENDING_MS;
		this.forca = options.forca ? new Forca(options.forca === true ? {} : options.forca) : undefined;
		this.models = options.modelCatalog ?? new PhiModelCatalog(this.home);
		this.history = new SessionHistoryIndex({
			sessionsDir: options.sessionsDir ?? getSessionsDir(),
			log: (line) => this.log(line),
		});
		this.commandUsage = new CommandUsageCache(this.history);
		this.modelUsage = new ModelUsageCache(this.history);
		this.claudeUsage = options.claudeUsage ?? new ClaudeUsageFetcher();
		this.smartRename = new SmartRenamer(
			{
				liveSummary: (sid) => {
					const entry = this.sessions.get(sid);
					return entry && !entry.conn.socket.destroyed ? entry.summary : undefined;
				},
				liveSummaries: () =>
					[...this.sessions.values()].filter((e) => !e.conn.socket.destroyed).map((e) => e.summary),
				history: this.history,
				request: (sid, op) =>
					new Promise((resolve, reject) =>
						this.requestSession(sid, op, (error, data) => (error ? reject(error) : resolve(data))),
					),
				transcript: async (sid, limit) => {
					const page = await this.transcriptPage({ sessionId: sid, limit });
					if ("error" in page) throw page.error;
					return page.items;
				},
				renamedLive: (sid, name) => {
					const entry = this.sessions.get(sid);
					if (!entry) return;
					entry.summary = { ...entry.summary, name, named: true };
					this.publish(entry);
				},
			},
			options.smartRenamer ?? new AnthropicTitleGenerator(),
		);
		this.overseers = new OverseerIndex({
			// Next to the sessions folder (both live in the agent dir; tests point sessionsDir at a temp dir).
			dir:
				options.overseerDir ??
				(options.sessionsDir ? join(dirname(options.sessionsDir), "overseer") : join(getAgentDir(), "overseer")),
			log: (line) => this.log(line),
		});
		this.pairLimiter = new RateLimiter(options.pairRateLimit?.limit ?? 5, options.pairRateLimit?.windowMs ?? 60_000);
		if (options.pushSender) {
			this.apns = undefined;
			this.pushSender = options.pushSender;
			this.pushEnabled = options.pushEnabled ?? (() => true);
		} else {
			const apns = new ApnsClient();
			this.apns = apns;
			this.pushSender = apns.send;
			this.pushEnabled = options.pushEnabled ?? (() => apns.config() !== undefined);
		}
		if (options.log) {
			this.log = options.log;
		} else {
			// stderr is hub.log under launchd / systemd / `phi remote start`; keep it bounded.
			let sinceCheck = Number.POSITIVE_INFINITY;
			this.log = (line: string) => {
				const text = `[${new Date().toISOString()}] ${line}\n`;
				if (sinceCheck > HUB_LOG_CHECK_BYTES) {
					sinceCheck = 0;
					capLogFile(hubLogPath(), HUB_LOG_MAX_BYTES);
				}
				sinceCheck += text.length;
				process.stderr.write(text);
			};
		}
		this.connLog = new ConnLog((line) => this.log(line), { windowMs: options.connLogWindowMs });
	}

	/** Addresses currently listening. */
	get binds(): string[] {
		return [...this.servers.keys()];
	}

	// ----------------------------------------------------------------------------------------
	// Lifecycle
	// ----------------------------------------------------------------------------------------

	async start(): Promise<void> {
		secureRemoteDir();
		this.socketPath = hubSocketPath();
		this.devices = new DeviceStore();
		this.invocation = this.opts.invocation ?? resolvePhiInvocation();
		this.forcaSessions = new ForcaSessions(join(remoteDir(), "forca-sessions.json"), {
			log: (line) => this.log(line),
		});
		if (this.forca) this.forcaSessions.load();
		this.headless = new HeadlessManager({
			invocation: this.invocation,
			log: new RotatingLog(headlessLogPath()),
			onExit: (child) => this.onHeadlessExit(child),
		});
		this.hubId = this.loadHubId();

		await this.listenIpc();
		try {
			const initial = this.explicitBinds ?? defaultBindAddresses(this.opts.interfaces?.());
			for (const address of initial) {
				const ok = await this.bind(address);
				if (!ok && (this.explicitBinds || address === "127.0.0.1")) {
					throw new Error(`could not listen on ${address}:${this.port}`);
				}
			}
		} catch (error) {
			await this.closeServers();
			this.releaseLock();
			throw error;
		}
		this.startedAt = Date.now();
		this.writeHubJson();
		// Warm the session history index in the background; `sessions.past` answers with what it has
		// (and `indexing: true`) until the first build is done.
		const historyBuilt = this.history
			.refresh()
			.catch((error: unknown) =>
				this.log(`history index failed: ${error instanceof Error ? error.message : String(error)}`),
			);
		// Overseer registry files: a change re-publishes that overseer's summary (threadCounts).
		const overseersScanned = this.overseers.watch(
			(ids) => {
				for (const id of ids) this.syncOverseer(id);
			},
			{ pollMs: this.opts.overseerPollMs },
		);
		this.firstScans = Promise.all([historyBuilt, overseersScanned]).then(
			() => undefined,
			(error: unknown) => this.log(`overseer registry scan failed: ${String(error)}`),
		);
		if (!this.explicitBinds) {
			this.rescanTimer = setInterval(() => void this.rescan(), this.opts.rescanIntervalMs ?? 30_000);
			this.rescanTimer.unref?.();
		}
		this.log(`hub ${this.hubId} listening on ${this.binds.map((b) => `${b}:${this.port}`).join(", ")}`);
		this.startRelay();
	}

	/** Heliograph links, after the listeners: the relay can never keep the hub from starting. */
	private startRelay(): void {
		if (this.opts.relay === false) return;
		try {
			this.relay = new HubRelay({
				...this.opts.relay,
				hubId: this.hubId,
				name: this.hostname,
				version: this.version,
				log: (line) => this.log(line),
				preAuthMaxMessage: PRE_AUTH_MAX_MESSAGE,
				onStream: (stream) => this.onRelayStream(stream),
				verifyDevice: (deviceId, token) => this.devices.verify(token)?.id === deviceId,
				executeMail: (mail) => this.executeMail(mail),
			});
			this.relay.start();
		} catch (error) {
			this.log(`relay: could not start: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * Resolves once the background work `start()` began is done: the first session history index build
	 * (`sessions.past` stops answering `indexing: true`) and the first overseer registry scan (summaries
	 * carry the registry's `threadCounts`). Never rejects; failures are logged. For callers that need a
	 * complete view at once, such as tests, rather than one that fills in.
	 */
	indexed(): Promise<void> {
		return this.firstScans ?? Promise.resolve();
	}

	/** Stop the hub; `reason` (a signal, a local shutdown request) goes to hub.log first. */
	stop(reason?: string): Promise<void> {
		if (!this.stopping && reason) this.log(`hub stopping (${reason})`);
		this.stopping ??= this.doStop();
		return this.stopping;
	}

	/**
	 * Synchronous last resort when the process is going away without `stop()` (uncaught error,
	 * second Ctrl-C, `process.exit`): SIGTERM every headless child.
	 */
	killChildrenSync(): void {
		try {
			this.headless?.killAllSync();
		} catch {
			// exiting anyway
		}
	}

	private async doStop(): Promise<void> {
		if (this.rescanTimer) clearInterval(this.rescanTimer);
		const shuttingDown: RemoteError = { code: "internal", message: "hub is shutting down" };
		for (const pending of this.pendingSpawns.values()) {
			clearTimeout(pending.timer);
			if (pending.forca) removeForcaLauncher(pending.forca.launcher);
			this.settleWaiters(pending.waiters, shuttingDown);
		}
		this.pendingSpawns.clear();
		for (const resume of this.resumes.values()) {
			this.settleWaiters(resume.waiters, shuttingDown);
			resume.wake?.();
		}
		this.resumes.clear();
		for (const transfer of this.transfers.values()) {
			transfer.abort.abort();
			if (transfer.expiry) clearTimeout(transfer.expiry);
			if (transfer.pendingLine) clearTimeout(transfer.pendingLine.timer);
		}
		this.transfers.clear();
		const historyClosed = this.history.close();
		const overseersClosed = this.overseers.close();
		for (const client of this.clients) client.ws.close(CLOSE_GOING_AWAY, "hub shutting down");
		this.relay?.stop();
		for (const entry of this.sessions.values()) {
			if (entry.upsertTimer) clearTimeout(entry.upsertTimer);
			if (entry.pushTimer) clearTimeout(entry.pushTimer);
		}
		for (const conn of this.sessionConns) {
			this.failPending(conn, "hub is shutting down");
			conn.socket.end();
		}
		for (const socket of this.ctlSockets) socket.end();
		await historyClosed;
		await overseersClosed;
		await this.headless?.stopAll();
		await this.closeServers();
		for (const client of this.clients) client.ws.terminate();
		for (const conn of this.sessionConns) conn.socket.destroy();
		this.apns?.close();
		const info = readJsonFile<{ pid?: number }>(hubJsonPath());
		if (info?.pid === process.pid) removeFile(hubJsonPath());
		this.releaseLock();
		this.log("hub stopped");
	}

	private async closeServers(): Promise<void> {
		const closing: Promise<void>[] = [];
		for (const server of this.servers.values()) {
			closing.push(new Promise((resolve) => server.close(() => resolve())));
			server.closeAll();
		}
		this.servers.clear();
		if (this.ipcServer) {
			const ipc = this.ipcServer;
			this.ipcServer = undefined;
			closing.push(new Promise((resolve) => ipc.close(() => resolve())));
			try {
				unlinkSync(this.socketPath);
			} catch {
				// already gone
			}
		}
		await Promise.all(closing);
	}

	private loadHubId(): string {
		try {
			const existing = readFileSync(hubIdPath(), "utf8").trim();
			if (/^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
		} catch {
			// first run
		}
		const id = randomBytes(8).toString("hex");
		writePrivateFile(hubIdPath(), `${id}\n`);
		return id;
	}

	private writeHubJson(): void {
		writeJsonFile(hubJsonPath(), {
			hubId: this.hubId,
			pid: process.pid,
			port: this.port,
			binds: this.binds,
			startedAt: this.startedAt,
			version: this.version,
		});
	}

	/**
	 * Take `hub.lock` (O_EXCL, holds our pid) for the hub's lifetime. A lock whose holder answers on
	 * the socket within a few seconds means a hub is running (or just starting); a lock whose holder
	 * is dead, or alive but silent (pid reused after a reboot), is stale and taken over.
	 */
	private async acquireLock(): Promise<void> {
		const path = hubLockPath();
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const fd = openSync(path, "wx", 0o600);
				writeSync(fd, `${process.pid}\n`);
				closeSync(fd);
				this.lockHeld = true;
				return;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			let holder = 0;
			try {
				holder = Number.parseInt(readFileSync(path, "utf8").trim(), 10) || 0;
			} catch {
				holder = 0;
			}
			const deadline = Date.now() + 5000;
			while (holder && isProcessAlive(holder) && Date.now() < deadline) {
				const running = await probeHub(this.socketPath, 500);
				if (running) throw new HubAlreadyRunningError(running.pid);
				await new Promise((r) => setTimeout(r, 200));
			}
			const running = await probeHub(this.socketPath, 500);
			if (running) throw new HubAlreadyRunningError(running.pid);
			removeFile(path);
		}
		throw new Error(`could not take ${path}`);
	}

	private releaseLock(): void {
		if (!this.lockHeld) return;
		this.lockHeld = false;
		try {
			if (Number.parseInt(readFileSync(hubLockPath(), "utf8").trim(), 10) === process.pid) removeFile(hubLockPath());
		} catch {
			// gone
		}
	}

	private async listenIpc(): Promise<void> {
		const existing = await probeHub(this.socketPath);
		if (existing) throw new HubAlreadyRunningError(existing.pid);
		await this.acquireLock();
		try {
			unlinkSync(this.socketPath); // stale socket from a crashed hub
		} catch {
			// none
		}
		const server = createIpcServer((socket) => this.onIpcConnection(socket));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen({ path: this.socketPath, backlog: IPC_BACKLOG }, () => {
				server.off("error", reject);
				resolve();
			});
		}).catch(async (error: NodeJS.ErrnoException) => {
			this.releaseLock();
			if (error.code === "EADDRINUSE") {
				const other = await probeHub(this.socketPath);
				throw new HubAlreadyRunningError(other?.pid);
			}
			throw error;
		});
		server.on("error", (error) => this.log(`ipc server error: ${error.message}`));
		try {
			chmodSync(this.socketPath, 0o600);
		} catch {
			// directory is 0700 anyway
		}
		this.ipcServer = server;
	}

	private async bind(address: string): Promise<boolean> {
		if (this.servers.has(address)) return true;
		const timeouts = this.opts.httpTimeouts ?? {};
		const server = createHttpLiteServer({
			onRequest: (request, reply) => this.onHttpRequest(request, reply),
			onUpgrade: (head, socket, rest) => this.onUpgrade(head, socket, rest),
			onError: (error) => this.log(`http request failed: ${error instanceof Error ? error.message : String(error)}`),
			// Slowloris: the head must arrive within headersMs, the whole request within requestMs, and
			// a connection may not sit silent for idleMs. Upgraded WebSockets rely on ping/pong instead.
			headersTimeoutMs: timeouts.headersMs ?? 10_000,
			requestTimeoutMs: timeouts.requestMs ?? 15_000,
			idleTimeoutMs: timeouts.idleMs ?? 15_000,
			maxHeaderBytes: 16 * 1024,
			maxBodyBytes: MAX_PAIR_BODY,
			maxConnections: MAX_HTTP_CONNECTIONS,
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(this.port, address, () => {
					server.off("error", reject);
					resolve();
				});
			});
		} catch (error) {
			this.log(`cannot listen on ${address}:${this.port}: ${(error as Error).message}`);
			return false;
		}
		server.on("error", (error) => this.log(`http server ${address} error: ${error.message}`));
		const actual = server.address();
		if (this.port === 0 && actual && typeof actual === "object") this.port = actual.port;
		this.servers.set(address, server);
		return true;
	}

	/** Bind Tailscale addresses that appeared since the last scan (Tailscale may start after us). */
	private async rescan(): Promise<void> {
		if (this.explicitBinds || this.stopping) return;
		const current = new Set(defaultBindAddresses(this.opts.interfaces?.()));
		let changed = false;
		for (const address of current) {
			if (!this.servers.has(address) && (await this.bind(address))) {
				this.log(`now also listening on ${address}:${this.port}`);
				changed = true;
			}
		}
		for (const [address, server] of this.servers) {
			if (!current.has(address)) {
				server.close();
				server.closeAll();
				this.servers.delete(address);
				this.log(`stopped listening on vanished address ${address}`);
				changed = true;
			}
		}
		if (changed) this.writeHubJson();
	}

	// ----------------------------------------------------------------------------------------
	// HTTP: /v1/info, /v1/pair, /v1/ws
	// ----------------------------------------------------------------------------------------

	private onHttpRequest(request: HttpRequest, reply: HttpReply): void {
		const path = requestTarget(request.url)?.path;
		const method = request.method;
		if (path === "/v1/info" && (method === "GET" || method === "HEAD")) {
			reply.json(200, {
				name: this.hostname,
				hubId: this.hubId,
				hubVersion: this.version,
				protocol: REMOTE_PROTOCOL_VERSION,
			});
			return;
		}
		if (path === "/v1/pair") {
			if (method !== "POST") {
				reply.json(405, { error: "method_not_allowed" });
				return;
			}
			this.handlePair(request, reply);
			return;
		}
		if (path === "/v1/ws") {
			reply.json(426, { error: "upgrade_required" });
			return;
		}
		reply.json(404, { error: "not_found" });
	}

	private handlePair(request: HttpRequest, reply: HttpReply): void {
		const ip = request.remoteAddress;
		// Every attempt counts, malformed ones included (contract clarification 5).
		if (!this.pairLimiter.take(ip)) {
			reply.json(429, { error: "rate_limited" });
			return;
		}
		let body: Record<string, unknown>;
		try {
			if (!request.body) throw new Error("no body"); // too large (> 16 KiB) or chunked
			const parsed = JSON.parse(request.body.toString("utf8")) as unknown;
			if (!isObject(parsed) || typeof parsed.code !== "string") throw new Error("no code");
			body = parsed;
		} catch {
			reply.json(400, { error: "bad_request" });
			return;
		}
		const paired = this.redeemPairing(body, `from ${ip}`);
		if (!paired) {
			reply.json(401, { error: "invalid_code" });
			return;
		}
		reply.json(200, paired);
	}

	/**
	 * Redeem a pairing code and create the device (`/v1/pair` and the relay's `pair` frame). The app
	 * races both paths with the same code: `redeem` is synchronous and single use, so exactly one of
	 * them gets a device and the other `invalid_code`.
	 */
	private redeemPairing(
		body: Record<string, unknown>,
		where: string,
	): { deviceId: string; token: string; hubId: string; name: string } | undefined {
		if (!this.pairCodes.redeem(body.code)) return undefined;
		const name = oneLine(str(body.deviceName) ?? "", 80) || "iPhone";
		const platform = oneLine(str(body.platform) ?? "", 20) || "ios";
		const { device, token } = this.devices.add(name, platform);
		this.log(`paired device "${device.name}" (${device.id}) ${where}`);
		return { deviceId: device.id, token, hubId: this.hubId, name: this.hostname };
	}

	/**
	 * `{t:"pair"}` on a relay stream before `hello` (contract §6.1): `/v1/pair` semantics and limits,
	 * answered with `paired` or `error` (`invalid_code`, `rate_limited`); the stream stays open for
	 * `hello`, which gets a fresh deadline.
	 */
	private relayPair(client: AppClient, frame: Record<string, unknown>): void {
		const relay = client.peer.relay as NonNullable<ClientPeer["relay"]>;
		const re = str(frame.id);
		const answer = (body: Record<string, unknown>) =>
			client.ws.send(JSON.stringify({ ...body, ...(re !== undefined ? { re } : {}) }));
		if (!this.pairLimiter.take(`relay:${relay.ip ?? "?"}`)) {
			this.connLog.line("fail", client.peer.logKey, `app #${client.conn} pairing rate limited ${client.peer.from}`);
			answer({ t: "error", code: "rate_limited", message: "too many pairing attempts; wait a minute" });
			return;
		}
		const paired = typeof frame.code === "string" ? this.redeemPairing(frame, client.peer.from) : undefined;
		if (!paired) {
			this.connLog.line(
				"fail",
				client.peer.logKey,
				`app #${client.conn} pairing refused ${client.peer.from}: invalid code`,
			);
			answer({ t: "error", code: "invalid_code", message: "invalid or expired pairing code" });
			return;
		}
		answer({ t: "paired", ...paired });
		// The app normally closes this stream now and says hello on a fresh one (a normal close,
		// logged as `after pairing`); hello on this stream is still allowed, with a new deadline.
		client.paired = paired.deviceId;
		this.armHelloTimer(client);
	}

	private onUpgrade(head: HttpHead, socket: Socket, rest: Buffer): void {
		socket.on("error", () => {});
		try {
			this.upgrade(head, socket, rest);
		} catch (error) {
			this.log(`websocket upgrade failed: ${error instanceof Error ? error.message : String(error)}`);
			socket.destroy();
		}
	}

	/** Unauthenticated connections waiting for `hello`; capped because each holds memory until then. */
	private pendingAuth(): number {
		let pending = 0;
		for (const c of this.clients) if (!c.deviceId) pending++;
		return pending;
	}

	private upgrade(req: HttpHead, socket: Socket, head: Buffer): void {
		const target = requestTarget(req.url);
		const ip = plainIp(socket.remoteAddress);
		const from = formatAddr(socket.remoteAddress, socket.remotePort);
		const refuse = (status: string, why: string) => {
			this.connLog.line("fail", ip, `app upgrade refused from ${from}: ${status} (${why})`);
			socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
			setTimeout(() => socket.destroy(), 2000).unref();
		};
		if (target?.path !== "/v1/ws") {
			refuse("404 Not Found", "not /v1/ws");
			return;
		}
		const pendingAuth = this.pendingAuth();
		if (pendingAuth >= (this.opts.maxPendingAuth ?? DEFAULT_MAX_PENDING_AUTH)) {
			refuse("503 Service Unavailable", `${pendingAuth} sockets already waiting for hello`);
			return;
		}
		const ws = acceptWebSocket(req, socket, head, {
			pingIntervalMs: this.opts.pingIntervalMs ?? PING_INTERVAL_MS,
			maxMessageBytes: PRE_AUTH_MAX_MESSAGE,
		});
		if (!ws) {
			this.connLog.line("fail", ip, `app upgrade refused from ${from}: bad WebSocket handshake`);
			return;
		}
		this.attachClient(
			ws,
			{
				logKey: ip,
				from: `from ${from}`,
				connected: `connected from ${from} on ${formatAddr(ws.localAddress, ws.localPort)}`,
			},
			target.query.get("v") ?? target.query.get("protocol") ?? undefined,
		);
	}

	/**
	 * A phone stream through the Heliograph relay: the same connection handling as a WebSocket
	 * (hello deadline, pending-auth cap, frames, limits), logged `via relay <node>`.
	 */
	private onRelayStream(stream: RelayStream): void {
		const node = stream.relayNode;
		const ip = stream.remoteAddress || undefined;
		const logKey = `relay:${ip ?? node}`;
		if (this.stopping) {
			stream.close(CLOSE_GOING_AWAY, "hub shutting down");
			return;
		}
		const pendingAuth = this.pendingAuth();
		if (pendingAuth >= (this.opts.maxPendingAuth ?? DEFAULT_MAX_PENDING_AUTH)) {
			this.connLog.line(
				"fail",
				logKey,
				`app stream refused via relay ${node}: ${pendingAuth} connections already waiting for hello`,
			);
			stream.close(1013, "try again later");
			return;
		}
		this.attachClient(stream, {
			logKey,
			from: `via relay ${node}`,
			connected: `connected via relay ${node}${ip ? ` from ${ip}` : ""}`,
			relay: { node, ...(ip ? { ip } : {}) },
		});
	}

	/** (Re)start the `hello` deadline of an unauthenticated connection. */
	private armHelloTimer(client: AppClient): void {
		if (client.helloTimer) clearTimeout(client.helloTimer);
		const helloTimeoutMs = this.opts.helloTimeoutMs ?? 5000;
		client.helloTimer = setTimeout(() => {
			if (!client.deviceId)
				this.failHello(client, CLOSE_UNAUTHORIZED, "hello required", `no hello in ${helloTimeoutMs}ms`);
		}, helloTimeoutMs);
	}

	/** One app connection, from a WebSocket or a relay stream: everything after the transport. */
	private attachClient(ws: AppSocket, peer: ClientPeer, protocolParam?: string): AppClient {
		const client: AppClient = {
			ws,
			peer,
			conn: ++this.connSeq,
			acceptedAt: Date.now(),
			acceptedMono: performance.now(),
			protocolParam,
			subs: new Map(),
			focus: null,
			features: new Set(),
		};
		const ip = peer.logKey;
		this.clients.add(client);
		this.connLog.line("connect", ip, `app #${client.conn} ${peer.connected}`);
		this.armHelloTimer(client);
		ws.on("message", (data) => this.onClientMessage(client, data));
		ws.on("missedPong", (missed, max) => {
			this.connLog.line(
				"pong",
				ip,
				`app #${client.conn} missed pong ${missed}/${max}${client.label ? ` (${client.label})` : ""} ${peer.from}, last pong ${ws.lastPongAt ? `${formatDuration(Date.now() - ws.lastPongAt)} ago` : "never"}`,
			);
		});
		ws.on("close", (code, reason) => {
			if (client.helloTimer) clearTimeout(client.helloTimer);
			this.clients.delete(client);
			if (!client.failLogged) {
				const handshake = (ws as Partial<RelayStream>).handshakeError;
				const who = client.label
					? client.label
					: client.paired
						? `after pairing ${client.paired}, ${peer.from}`
						: `before hello, ${peer.from}${handshake ? ` (${logValue(handshake, 120)})` : ""}`;
				this.connLog.line(
					"close",
					ip,
					`app #${client.conn} closed by ${ws.closedBy ?? "?"}: ${who}, code ${code}${reason ? ` "${logValue(reason, 80)}"` : ""}, after ${formatDuration(Date.now() - client.acceptedAt)}`,
				);
			}
			if (client.deviceId && !this.stopping) {
				const now = Date.now();
				try {
					this.devices.update(client.deviceId, (d) => {
						d.lastSeenAt = now;
					});
				} catch (error) {
					this.log(`could not save devices.json: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		});
		return client;
	}

	// ----------------------------------------------------------------------------------------
	// WebSocket clients (phones)
	// ----------------------------------------------------------------------------------------

	private send(client: AppClient, frame: HubFrame): void {
		client.ws.send(JSON.stringify(frame));
	}

	private sendError(client: AppClient, re: string | undefined, code: RemoteErrorCode, message: string): void {
		this.send(client, { t: "error", ...(re !== undefined ? { re } : {}), code, message });
	}

	private sendAck(client: AppClient, re: string, error?: RemoteError, sessionId?: string, cwd?: AckCwd): void {
		this.send(client, {
			t: "ack",
			re,
			ok: !error,
			...(error ? { error } : {}),
			...(sessionId ? { sessionId } : {}),
			...(!error && cwd ? cwd : {}),
		});
	}

	/** Reply to a failed request in the shape its frame type expects (`ack` or `error`). */
	private fail(client: AppClient, t: string, re: string | undefined, error: RemoteError): void {
		if (ACK_FRAMES.has(t) && re !== undefined) this.sendAck(client, re, error);
		else this.sendError(client, re, error.code, error.message);
	}

	private broadcast(frame: HubFrame): void {
		const text = JSON.stringify(frame);
		for (const client of this.clients) if (client.deviceId) client.ws.send(text);
	}

	/** Whether `client` may see `summary`: subagent sessions only reach apps that asked for them. */
	private visibleTo(client: AppClient, summary: SessionSummary): boolean {
		return summary.kind !== "subagent" || client.features.has(REMOTE_FEATURE_SUBAGENTS);
	}

	/** `session.upsert` / `session.remove` of `summary`, to the apps allowed to see it. */
	private broadcastSession(summary: SessionSummary, frame: HubFrame): void {
		if (summary.kind !== "subagent") {
			this.broadcast(frame);
			return;
		}
		const text = JSON.stringify(frame);
		for (const client of this.clients) {
			if (client.deviceId && this.visibleTo(client, summary)) client.ws.send(text);
		}
	}

	private onClientMessage(client: AppClient, data: string | Buffer): void {
		let frame: unknown;
		try {
			frame = JSON.parse(typeof data === "string" ? data : data.toString("utf8"));
		} catch {
			frame = undefined;
		}
		if (!isObject(frame) || typeof frame.t !== "string") {
			if (!client.deviceId) this.failHello(client, CLOSE_UNAUTHORIZED, "hello required", "first frame is not JSON");
			else {
				const re = isObject(frame) ? str(frame.id) : undefined;
				this.sendError(client, re, "bad_request", "frames must be JSON objects with a `t` field");
			}
			return;
		}
		if (!client.deviceId) {
			if (frame.t === "pair" && client.peer.relay) {
				this.relayPair(client, frame);
				return;
			}
			if (frame.t !== "hello") {
				this.failHello(client, CLOSE_UNAUTHORIZED, "hello required", `first frame is "${logValue(frame.t)}"`);
				return;
			}
			try {
				this.handleHello(client, frame);
			} catch (error) {
				this.failHello(
					client,
					1011,
					"internal error",
					`internal error: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return;
		}
		const t = frame.t;
		const re = str(frame.id);
		try {
			this.dispatch(client, t, re, frame);
		} catch (error) {
			this.fail(client, t, re, {
				code: "internal",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private handleHello(client: AppClient, frame: Record<string, unknown>): void {
		const protocol = frame.protocol;
		if (
			(protocol !== undefined && protocol !== REMOTE_PROTOCOL_VERSION) ||
			(client.protocolParam !== undefined && client.protocolParam !== String(REMOTE_PROTOCOL_VERSION))
		) {
			this.failHello(
				client,
				CLOSE_PROTOCOL_MISMATCH,
				`protocol ${REMOTE_PROTOCOL_VERSION} required`,
				`protocol mismatch (hello ${logValue(protocol)}, url ${logValue(client.protocolParam)})`,
			);
			return;
		}
		const device = this.devices.verify(frame.token);
		if (!device) {
			const why = typeof frame.token === "string" && frame.token ? "unknown device token" : "no token";
			this.failHello(client, CLOSE_UNAUTHORIZED, "unauthorized", why);
			return;
		}
		if (client.helloTimer) clearTimeout(client.helloTimer);
		client.helloTimer = undefined;
		if (Array.isArray(frame.features)) {
			for (const feature of frame.features.slice(0, MAX_FEATURES)) {
				if (typeof feature === "string" && feature.length <= 64) client.features.add(feature);
			}
		}
		client.deviceId = device.id;
		client.ws.setMaxMessageBytes(MAX_MESSAGE);
		const deviceName = isObject(frame.device) ? oneLine(str(frame.device.name) ?? "", 80) : "";
		this.devices.update(device.id, (d) => {
			d.lastSeenAt = Date.now();
			if (deviceName) d.name = deviceName;
		});
		// Heliograph: advertised (and its keys handed over) only to an authenticated device.
		const relay = this.relay?.phoneInfo();
		// The phone-reachable (Tailscale) URLs, as `pair` would list them: a phone paired through the
		// relay alone (a link without `url`) learns them here (contract §7).
		const urls = relay
			? pairingUrls({
					port: this.port,
					binds: this.binds,
					magicDns: this.magicDnsCache?.name,
					explicitBinds: this.explicitBinds !== undefined,
				})
			: [];
		this.send(client, {
			t: "welcome",
			host: {
				name: this.hostname,
				hubId: this.hubId,
				hubVersion: this.version,
				protocol: REMOTE_PROTOCOL_VERSION,
				...(urls.length > 0 ? { urls } : {}),
				features: [
					REMOTE_HOST_FEATURE_HISTORY,
					REMOTE_HOST_FEATURE_OVERSEER,
					REMOTE_HOST_FEATURE_WAITS,
					REMOTE_HOST_FEATURE_COMMANDS_USAGE,
					REMOTE_HOST_FEATURE_MODELS_USAGE,
					REMOTE_FEATURE_TRANSFER,
					REMOTE_HOST_FEATURE_QUEUE,
					REMOTE_HOST_FEATURE_QUESTIONS,
					REMOTE_FEATURE_INLINE,
					REMOTE_HOST_FEATURE_DRAFT,
					REMOTE_HOST_FEATURE_CLAUDE_USAGE,
					REMOTE_HOST_FEATURE_SMART_RENAME,
					...(relay ? [REMOTE_HOST_FEATURE_RELAY, REMOTE_HOST_FEATURE_MAIL] : []),
				],
			},
			deviceId: device.id,
			...(relay ? { relay } : {}),
		});
		client.deviceName = deviceName || device.name;
		client.label = `${device.id} "${logValue(client.deviceName, 80)}"`;
		const app = isObject(frame.app) ? frame.app : {};
		this.connLog.line(
			"hello",
			client.peer.logKey,
			`app #${client.conn} hello ok: ${client.label}, app ${logValue(app.version)} (${logValue(app.build)}), protocol ${logValue(protocol ?? client.protocolParam ?? REMOTE_PROTOCOL_VERSION)}, welcome in ${Math.round(performance.now() - client.acceptedMono)}ms${client.peer.relay ? `, via relay ${client.peer.relay.node}` : ""}`,
		);
	}

	/** Refuse an unauthenticated socket: one log line (never the token), then the close frame. */
	private failHello(client: AppClient, code: number, reason: string, why: string): void {
		client.failLogged = true;
		this.connLog.line(
			"fail",
			client.peer.logKey,
			`app #${client.conn} hello failed ${client.peer.from}: ${why}, close ${code}, after ${formatDuration(performance.now() - client.acceptedMono)}`,
		);
		client.ws.close(code, reason);
	}

	private dispatch(client: AppClient, t: string, re: string | undefined, f: Record<string, unknown>): void {
		const needsId = t !== "session.unsubscribe" && t !== "focus" && t !== "hello";
		if (needsId && re === undefined) {
			this.sendError(client, undefined, "bad_request", `${t} requires a string id`);
			return;
		}
		const id = re as string;
		switch (t) {
			case "hello":
				return; // already authenticated; ignore
			case "ping":
				this.send(client, { t: "pong", re: id });
				return;
			case "sessions.list":
				this.send(client, {
					t: "sessions",
					re: id,
					sessions: this.presentAll(this.sortedSummaries().filter((summary) => this.visibleTo(client, summary))),
				});
				return;
			case "session.subscribe":
				this.subscribe(client, id, f);
				return;
			case "session.unsubscribe": {
				const sid = str(f.sessionId);
				if (sid) client.subs.delete(sid);
				return;
			}
			case "focus": {
				const sid = f.sessionId;
				client.focus = typeof sid === "string" ? sid : null;
				return;
			}
			case "session.history": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				const before = str(f.before);
				if (!before) {
					this.fail(client, t, id, { code: "bad_request", message: "before is required" });
					return;
				}
				const limit = limitArg(f.limit);
				if (limit === null) {
					this.fail(client, t, id, { code: "bad_request", message: "limit must be a number >= 1" });
					return;
				}
				this.forward(client, t, id, sid, { op: "history", args: { before, limit } }, (data) => {
					const d = data as { items?: unknown; hasMore?: unknown } | undefined;
					this.send(client, {
						t: "session.history",
						re: id,
						sessionId: sid,
						items: visibleItems(d?.items),
						hasMore: d?.hasMore === true,
					});
				});
				return;
			}
			case "session.prompt": {
				// Not live (its process ended: T3 Code released it, a reboot, a crash) but stored here:
				// the prompt resumes it. The app may still show it live (it missed session.remove while
				// in the background), and mail can arrive after the session ended.
				const promptSid = str(f.sessionId);
				if (promptSid && !this.sessions.has(promptSid)) {
					void this.promptStored(client, id, f, promptSid).catch((error) =>
						this.fail(client, t, id, {
							code: "internal",
							message: error instanceof Error ? error.message : String(error),
						}),
					);
					return;
				}
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				const text = typeof f.text === "string" ? f.text : undefined;
				const images = parseImages(f.images);
				const mode: PromptMode | undefined =
					f.mode === undefined
						? "auto"
						: f.mode === "auto" || f.mode === "steer" || f.mode === "followUp"
							? f.mode
							: undefined;
				if (text === undefined || images === null || mode === undefined) {
					this.fail(client, t, id, { code: "bad_request", message: "invalid prompt" });
					return;
				}
				if (images && images.length > 0 && this.sessions.get(sid)?.summary.kind === "subagent") {
					this.fail(client, t, id, { code: "bad_request", message: "a subagent takes text only" });
					return;
				}
				const transferring = this.transferBlock(sid);
				if (transferring) {
					this.fail(client, t, id, transferring);
					return;
				}
				const clientId =
					typeof f.clientId === "string" && f.clientId.length > 0 && f.clientId.length <= 200
						? f.clientId
						: undefined;
				// A prompt the app sent live AND mailed (its live ack was late, contract §8) runs once: the
				// mail id is its clientId. Mail got here first (ran or running): ack the live copy only.
				if (clientId && client.peer.logKey !== MAIL_PEER_KEY) {
					if (this.relay?.mailSeen(clientId)) {
						this.sendAck(client, id);
						return;
					}
					this.noteLivePrompt(clientId, sid);
				}
				const args = {
					text,
					mode,
					...(images && images.length > 0 ? { images } : {}),
					...(clientId ? { clientId } : {}),
				};
				this.forward(client, t, id, sid, { op: "prompt", args }, (data) => {
					const d = (isObject(data) ? data : {}) as Record<string, unknown>;
					if (d.queued === true && typeof d.queueId === "string") {
						this.send(client, { t: "ack", re: id, ok: true, queued: true, queueId: d.queueId });
					} else this.sendAck(client, id);
				});
				return;
			}
			case "session.sendNow": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				const transferring = this.transferBlock(sid);
				if (transferring) {
					this.fail(client, t, id, transferring);
					return;
				}
				// Abort + resend (old path) must not push on the brief idle between the two runs; a step
				// interrupt, an empty queue or an error leaves the run's real end to push. Only the reply
				// tells which, and the brief idle can reach the hub before it, so an idle that lands while
				// the request is in flight is held until the reply (`setStatus`, `settleSendNow`). An idle
				// the session's state throttle coalesced away never arrives; nothing outlives the reply.
				const entry = this.sessions.get(sid);
				const tracked = entry !== undefined && entry.status === "working" && entry.summary.kind !== "subagent";
				if (tracked) entry.sendNowInFlight = (entry.sendNowInFlight ?? 0) + 1;
				this.requestSession(sid, { op: "sendNow", args: {} }, (error, data) => {
					const d = (isObject(data) ? data : {}) as Record<string, unknown>;
					const sent = typeof d.sent === "number" ? d.sent : 0;
					const interrupted = d.interrupted === true;
					if (tracked) this.settleSendNow(entry, !error && sent > 0 && !interrupted);
					if (error) {
						this.fail(client, t, id, error);
						return;
					}
					this.send(client, {
						t: "ack",
						re: id,
						ok: true,
						sent,
						...(interrupted ? { interrupted: true as const } : {}),
					});
				});
				return;
			}
			case "session.unqueue": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				const queueId = str(f.queueId);
				if (!queueId) {
					this.fail(client, t, id, { code: "bad_request", message: "queueId is required" });
					return;
				}
				this.forward(client, t, id, sid, { op: "unqueue", args: { queueId } }, () => this.sendAck(client, id));
				return;
			}
			case "session.answer": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				const args = answerArgs(f);
				if (!args) {
					this.fail(client, t, id, { code: "bad_request", message: "invalid answer" });
					return;
				}
				this.forward(client, t, id, sid, { op: "answer", args }, () => this.sendAck(client, id));
				return;
			}
			case "session.inline.input":
				this.inlineInput(client, t, id, f);
				return;
			case "session.draft":
				this.sessionDraft(client, t, id, f);
				return;
			case "commands.usage":
				this.commandUsage.get().then(
					(result) => this.send(client, { t: "commands.usage", re: id, ...result }),
					(error: unknown) =>
						this.sendError(client, id, "internal", error instanceof Error ? error.message : String(error)),
				);
				return;
			case "claude.usage":
				this.claudeUsage.get({ refresh: f.refresh === true }).then(
					(usage) => this.send(client, { t: "claude.usage", re: id, usage }),
					(error: unknown) =>
						this.sendError(client, id, "internal", error instanceof Error ? error.message : String(error)),
				);
				return;
			case "session.smartRename":
			case "sessions.smartRename":
				this.smartRenameRequest(client, t, id, f);
				return;
			case "transfer.devices":
				this.transferDevices(client, id).catch((error: unknown) =>
					this.sendError(client, id, "internal", error instanceof Error ? error.message : String(error)),
				);
				return;
			case "session.transfer":
				this.startTransfer(client, id, f).catch((error: unknown) =>
					this.fail(client, t, id, {
						code: "internal",
						message: error instanceof Error ? error.message : String(error),
					}),
				);
				return;
			case "session.transfer.finish":
				this.finishTransfer(client, id, f).catch((error: unknown) =>
					this.fail(client, t, id, {
						code: "internal",
						message: error instanceof Error ? error.message : String(error),
					}),
				);
				return;
			case "session.transfer.cancel":
				this.cancelTransfer(client, id, f);
				return;
			case "session.abort": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				const entry = this.sessions.get(sid);
				if (entry && entry.status === "working") entry.abortRequested = true;
				this.forward(client, t, id, sid, { op: "abort", args: {} }, () => this.sendAck(client, id));
				return;
			}
			case "models.list": {
				if (f.sessionId === undefined || f.sessionId === null) {
					// New-thread screen: the machine's models and the user's defaults.
					this.models.list().then(
						(payload) => this.sendModels(client, id, payload),
						(error: unknown) =>
							this.sendError(
								client,
								id,
								"internal",
								`could not load models: ${error instanceof Error ? error.message : String(error)}`,
							),
					);
					return;
				}
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				this.forward(client, t, id, sid, { op: "models", args: {} }, (data) => {
					const d = (isObject(data) ? data : {}) as Record<string, unknown>;
					this.sendModels(client, id, {
						models: Array.isArray(d.models) ? (d.models as never[]) : [],
						...(isObject(d.current) ? { current: d.current as { provider: string; id: string } } : {}),
						...(typeof d.thinkingLevel === "string" ? { thinkingLevel: d.thinkingLevel } : {}),
						thinkingLevels: Array.isArray(d.thinkingLevels) ? (d.thinkingLevels as string[]) : [],
					});
				});
				return;
			}
			case "session.setModel": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				const provider = str(f.provider);
				const modelId = str(f.modelId);
				if (!provider || !modelId) {
					this.fail(client, t, id, { code: "bad_request", message: "provider and modelId are required" });
					return;
				}
				this.forward(client, t, id, sid, { op: "setModel", args: { provider, modelId } }, () =>
					this.sendAck(client, id),
				);
				return;
			}
			case "session.setThinking": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				const level = str(f.level);
				if (!level) {
					this.fail(client, t, id, { code: "bad_request", message: "level is required" });
					return;
				}
				this.forward(client, t, id, sid, { op: "setThinking", args: { level } }, () => this.sendAck(client, id));
				return;
			}
			case "session.setServiceTier": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				if (!isRemoteServiceTier(f.tier)) {
					this.fail(client, t, id, { code: "bad_request", message: "tier must be default or fast" });
					return;
				}
				this.forward(client, t, id, sid, { op: "setServiceTier", args: { tier: f.tier } }, (data) => {
					const tier = serviceTierData(data);
					this.send(client, { t: "ack", re: id, ok: true, ...(tier ?? {}) });
				});
				return;
			}
			case "commands.list": {
				const sid = this.requireSession(client, t, id, f);
				if (!sid) return;
				this.forward(client, t, id, sid, { op: "commands", args: {} }, (data) => {
					const d = (isObject(data) ? data : {}) as Record<string, unknown>;
					this.send(client, { t: "commands", re: id, sessionId: sid, commands: sanitizeCommands(d.commands) });
				});
				return;
			}
			case "cwds.recent":
				this.recentCwds().then(
					(cwds) => this.send(client, { t: "cwds", re: id, cwds }),
					(error: unknown) =>
						this.sendError(client, id, "internal", error instanceof Error ? error.message : String(error)),
				);
				return;
			case "session.spawn":
				this.spawnSession(client, id, f).catch((error: unknown) =>
					this.fail(client, t, id, {
						code: "internal",
						message: error instanceof Error ? error.message : String(error),
					}),
				);
				return;
			case "session.close":
				this.closeSession(client, id, f);
				return;
			case "overseer.board":
				this.overseerBoard(f.sessionId).then(
					(board) =>
						"error" in board
							? this.sendError(client, id, board.error.code, board.error.message)
							: this.send(client, { t: "overseer.board", re: id, ...board }),
					(error: unknown) =>
						this.sendError(client, id, "internal", error instanceof Error ? error.message : String(error)),
				);
				return;
			case "sessions.past":
			case "session.transcript":
			case "session.resume": {
				const run =
					t === "sessions.past"
						? this.pastSessions(client, id, f)
						: t === "session.transcript"
							? this.sessionTranscript(client, id, f)
							: this.resumeSession(client, id, f);
				run.catch((error: unknown) =>
					this.fail(client, t, id, {
						code: "internal",
						message: error instanceof Error ? error.message : String(error),
					}),
				);
				return;
			}
			case "push.register": {
				const apnsToken = str(f.apnsToken)?.trim();
				const env = f.env;
				const bundleId = str(f.bundleId)?.trim();
				if (
					!apnsToken ||
					!/^[0-9A-Fa-f]{32,512}$/.test(apnsToken) ||
					(env !== "sandbox" && env !== "production") ||
					!bundleId ||
					!/^[A-Za-z0-9.-]{1,200}$/.test(bundleId)
				) {
					this.fail(client, t, id, { code: "bad_request", message: "invalid push registration" });
					return;
				}
				this.devices.update(client.deviceId as string, (d) => {
					d.push = { apnsToken, env, bundleId };
				});
				this.sendAck(client, id);
				return;
			}
			case "push.unregister":
				this.devices.update(client.deviceId as string, (d) => {
					delete d.push;
				});
				this.sendAck(client, id);
				return;
			default:
				this.sendError(client, re, "bad_request", `unknown frame type: ${t}`);
		}
	}

	/** `session.smartRename` / `sessions.smartRename` (feature `smartRename`). */
	private smartRenameRequest(client: AppClient, t: string, re: string, f: Record<string, unknown>): void {
		const internal = (error: unknown) =>
			this.sendError(client, re, "internal", error instanceof Error ? error.message : String(error));
		if (t === "session.smartRename") {
			const sid = str(f.sessionId);
			if (!sid) {
				this.fail(client, t, re, { code: "bad_request", message: "sessionId is required" });
				return;
			}
			this.smartRename
				.renameOne(sid, { force: f.force === true })
				.then((result) => this.send(client, { t: "session.smartRename", re, result }), internal);
			return;
		}
		const ids = f.sessionIds;
		const scope = f.scope ?? "recent";
		const limit = f.limit;
		let message: string | undefined;
		if (
			ids !== undefined &&
			(!Array.isArray(ids) || !ids.every((sid) => typeof sid === "string" && sid.length > 0))
		) {
			message = "sessionIds must be session ids";
		} else if (scope !== "live" && scope !== "recent" && scope !== "all") {
			message = "scope must be live, recent or all";
		} else if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1)) {
			message = "limit must be a number >= 1";
		}
		if (message) {
			this.fail(client, t, re, { code: "bad_request", message });
			return;
		}
		this.smartRename
			.renameMany({
				...(ids ? { sessionIds: ids as string[] } : {}),
				scope: scope as "live" | "recent" | "all",
				...(typeof limit === "number" ? { limit: Math.floor(limit) } : {}),
			})
			.then((result) => this.send(client, { t: "sessions.smartRename", re, ...result }), internal);
	}

	private requireSession(client: AppClient, t: string, re: string, f: Record<string, unknown>): string | undefined {
		const sid = str(f.sessionId);
		if (!sid) {
			this.fail(client, t, re, { code: "bad_request", message: "sessionId is required" });
			return undefined;
		}
		const entry = this.sessions.get(sid);
		if (!entry || !this.visibleTo(client, entry.summary)) {
			this.fail(client, t, re, { code: "not_found", message: `no live session ${sid}` });
			return undefined;
		}
		if (entry.summary.kind === "subagent" && SUBAGENT_UNSUPPORTED.has(t)) {
			this.fail(client, t, re, { code: "bad_request", message: `${t} is not available on a subagent session` });
			return undefined;
		}
		return sid;
	}

	/**
	 * A `models` reply with feature `modelsUsage` (`usage`, `hidden`; model-usage.ts). Usage never
	 * fails the reply: without it the models go out undecorated.
	 */
	private sendModels(client: AppClient, re: string, payload: ModelsPayload): void {
		void this.modelUsage
			.get()
			.catch(() => undefined)
			.then((usage) => {
				let reply = payload;
				if (usage) {
					try {
						const models = payload.models.filter(
							(m) => isObject(m) && typeof m.provider === "string" && typeof m.id === "string",
						);
						reply = decorateModels({ ...payload, models }, usage);
					} catch {
						// undecorated
					}
				}
				this.send(client, { t: "models", re, ...reply });
			});
	}

	/** Forward `op` to the session; on failure reply in the frame's shape, on success call `onOk`. */
	private forward(
		client: AppClient,
		t: string,
		re: string,
		sessionId: string,
		op: SessionOp,
		onOk: (data: SessionOpReplyData | undefined) => void,
	): void {
		this.requestSession(sessionId, op, (error, data) => {
			if (error) this.fail(client, t, re, error);
			else onOk(data);
		});
	}

	private subscribe(client: AppClient, re: string, f: Record<string, unknown>): void {
		const sid = this.requireSession(client, "session.subscribe", re, f);
		if (!sid) return;
		const limit = limitArg(f.limit);
		if (limit === null) {
			this.sendError(client, re, "bad_request", "limit must be a number >= 1");
			return;
		}
		// Events that arrive before the snapshot reply are already reflected in it (the session
		// answers in order on one socket), so the subscription stays "pending" — muted — until the
		// reply is handled, synchronously, in the same pass that reads it.
		client.subs.set(sid, "pending");
		this.requestSession(sid, { op: "snapshot", args: { limit } }, (error, data) => {
			if (client.subs.get(sid) !== "pending") {
				this.sendError(client, re, "not_found", `session ${sid} is no longer subscribed`);
				return;
			}
			if (error) {
				client.subs.delete(sid);
				this.sendError(client, re, error.code, error.message);
				return;
			}
			const d = (isObject(data) ? data : {}) as Record<string, unknown>;
			const entry = this.sessions.get(sid);
			const state: Record<string, unknown> = isObject(d.state)
				? { ...d.state }
				: {
						status: entry?.status ?? "idle",
						...(entry?.summary.activity ? { activity: entry.summary.activity } : {}),
					};
			// Draft sync: the session's draft, else the last one it sent.
			const draft = sanitizeDraft(state.draft);
			if (draft && entry && (!entry.draft || draft.rev >= entry.draft.rev)) entry.draft = draft;
			const shown = draft ?? entry?.draft;
			if (shown) state.draft = shown;
			else delete state.draft;
			this.send(client, {
				t: "session.snapshot",
				re,
				sessionId: sid,
				items: visibleItems(d.items) as never[],
				hasMore: d.hasMore === true,
				state: state as never,
			});
			client.subs.set(sid, "active");
			// Running inline displays: a whole screen each, so the diffs that follow apply.
			if (entry?.inline && client.features.has(REMOTE_FEATURE_INLINE)) {
				for (const [toolCallId, screen] of entry.inline) this.sendInlineKeyframe(client, sid, toolCallId, screen);
			}
		});
	}

	private sortedSummaries(): SessionSummary[] {
		return [...this.sessions.values()]
			.map((e) => e.summary)
			.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
	}

	/**
	 * Live session cwds, then those of recent stored sessions: the ones `session.spawn` would accept,
	 * at most RECENT_CWDS_LIMIT. Every folder is checked off the event loop (validateSpawnCwd): one on a
	 * volume that hangs is left out after `cwdCheckTimeoutMs` instead of freezing the hub.
	 */
	private async recentCwds(): Promise<string[]> {
		const live = this.sortedSummaries()
			.filter((s) => s.kind !== "subagent")
			.map((s) => s.cwd);
		const now = Date.now();
		if (!this.recentCwdsCache || now - this.recentCwdsCache.at > RECENT_CWDS_CACHE_MS) {
			let persisted: string[] = [];
			try {
				persisted = readRecentSessionCwds(this.opts.sessionsDir ?? getSessionsDir(), RECENT_CWDS_LIMIT * 3);
			} catch {
				persisted = [];
			}
			this.recentCwdsCache = { at: now, cwds: persisted };
		}
		const candidates = [...new Set([...live, ...this.recentCwdsCache.cwds])].filter((cwd) => cwd.length > 0);
		const checked = await Promise.all(
			candidates.map((cwd) => validateSpawnCwd(cwd, this.allowRoots, this.home, this.opts.cwdCheckTimeoutMs)),
		);
		const hanging = candidates.filter((_, i) => {
			const result = checked[i];
			return "error" in result && result.error.code === "internal";
		});
		if (hanging.length > 0) {
			this.log(
				`cwds.recent: no answer from ${hanging.slice(0, 3).join(", ")}${hanging.length > 3 ? ` and ${hanging.length - 3} more` : ""}; left out (volume offline or waiting for a macOS permission prompt?)`,
			);
		}
		return candidates.filter((_, i) => !("error" in checked[i])).slice(0, RECENT_CWDS_LIMIT);
	}

	// ----------------------------------------------------------------------------------------
	// Headless sessions
	// ----------------------------------------------------------------------------------------

	/**
	 * Model arguments of `session.spawn` / `session.resume`: safe strings the model registry knows, and
	 * one of phi's thinking levels (a superset of every `models.list` `thinkingLevels`; the child clamps
	 * it to what its model supports, as `--thinking` does).
	 */
	private async checkModelArgs(
		f: Record<string, unknown>,
	): Promise<{ args: Omit<SpawnModelOptions, "sessionFile"> } | { error: RemoteError }> {
		const provider = f.provider === undefined ? undefined : f.provider;
		const modelId = f.modelId === undefined ? undefined : f.modelId;
		if (
			(provider !== undefined && !isSafeModelArg(provider)) ||
			(modelId !== undefined && !isSafeModelArg(modelId))
		) {
			return { error: { code: "bad_request", message: "invalid provider or modelId" } };
		}
		if (f.prompt !== undefined && typeof f.prompt !== "string") {
			return { error: { code: "bad_request", message: "prompt must be a string" } };
		}
		const thinkingLevel = f.thinkingLevel === undefined ? undefined : f.thinkingLevel;
		if (thinkingLevel !== undefined && !isSpawnThinkingLevel(thinkingLevel)) {
			return { error: { code: "bad_request", message: "invalid thinkingLevel" } };
		}
		const serviceTier = f.serviceTier === undefined || f.serviceTier === null ? undefined : f.serviceTier;
		if (serviceTier !== undefined && !isRemoteServiceTier(serviceTier)) {
			return { error: { code: "bad_request", message: "serviceTier must be default or fast" } };
		}
		if (provider !== undefined || modelId !== undefined) {
			let known: boolean;
			try {
				known = await this.models.has(provider, modelId);
			} catch (error) {
				// Fail closed: only strings the registry vouches for become child arguments.
				return {
					error: {
						code: "internal",
						message: `could not check the model: ${error instanceof Error ? error.message : String(error)}`,
					},
				};
			}
			if (!known) {
				const label = provider && modelId ? `${provider}/${modelId}` : (modelId ?? provider);
				return { error: { code: "not_found", message: `unknown model ${label}` } };
			}
		}
		return { args: { provider, modelId, thinkingLevel, ...(serviceTier ? { serviceTier } : {}) } };
	}

	/** An app request answered with an `ack` when its spawn or resume settles. */
	private appWaiter(client: AppClient, re: string): Waiter {
		return (error, settled) => this.sendAck(client, re, error, settled?.sessionId, settled?.ackCwd);
	}

	/** A control request answered with `CtlSpawnData` when its spawn or resume settles. */
	private ctlWaiter(reply: CtlReply): Waiter {
		return (error, settled) => {
			if (error || !settled) {
				reply.fail(error ?? { code: "internal", message: "the session did not start" });
				return;
			}
			const data: CtlSpawnData = {
				sessionId: settled.sessionId,
				cwd: settled.cwd,
				...(settled.pid !== undefined ? { pid: settled.pid } : {}),
				...(settled.ackCwd?.cwdFallback ? { cwdFallback: true as const } : {}),
			};
			reply.ok(data);
		};
	}

	private spawnSession(client: AppClient, re: string, f: Record<string, unknown>): Promise<void> {
		return this.startSpawn(f, this.appWaiter(client, re), false, client.features.has(REMOTE_FEATURE_INLINE));
	}

	/**
	 * Start a session; `waiter` is answered once it registers, fails or times out. App spawns
	 * (`ctl` false) must stay inside the allowed roots, and run in a FORCA tab when this machine's FORCA
	 * is ready (`startForca`), else headless. Control-wire spawns (`ctl` true, hub.sock is this user's
	 * alone) are always headless, need only an existing directory, and may set `--name`,
	 * `--append-system-prompt` and thread environment variables.
	 */
	private async startSpawn(f: Record<string, unknown>, waiter: Waiter, ctl: boolean, inline = false): Promise<void> {
		const timeoutMs = this.opts.cwdCheckTimeoutMs;
		const checked = ctl
			? await resolveSpawnCwd(f.cwd, this.home, timeoutMs)
			: await validateSpawnCwd(f.cwd, this.allowRoots, this.home, timeoutMs);
		if ("error" in checked) return waiter(checked.error);
		let extra: Pick<SpawnArgsOptions, "name" | "appendSystemPrompt"> & { env?: Record<string, string> } = {};
		if (ctl) {
			const parsed = ctlSpawnExtras(f);
			if ("error" in parsed) return waiter(parsed.error);
			extra = parsed.args;
		} else if (f.name !== undefined && f.name !== null) {
			// Apps may name the session (an overseer started from the phone); nothing else of the ctl extras.
			if (!isLineText(f.name, SPAWN_NAME_MAX)) {
				return waiter({
					code: "bad_request",
					message: `name must be one non-blank line of at most ${SPAWN_NAME_MAX} characters`,
				});
			}
			extra = { name: f.name.trim() };
		}
		const model = await this.checkModelArgs(f);
		if ("error" in model) return waiter(model.error);
		if (this.stopping) return waiter({ code: "internal", message: "hub is shutting down" });
		const prompt = typeof f.prompt === "string" && f.prompt.trim().length > 0 ? f.prompt : undefined;
		const prompts = prompt ? [prompt] : [];
		const cli = ctl ? undefined : await this.forcaCli();
		if (this.stopping) return waiter({ code: "internal", message: "hub is shutting down" });
		if (cli) {
			const started = await this.startForca(cli, {
				cwd: checked.cwd,
				args: { ...model.args, ...(extra.name ? { name: extra.name } : {}) },
				title: extra.name ?? (basename(checked.cwd) || checked.cwd),
				waiters: [waiter],
				prompts,
			});
			if (started) return;
			if (this.stopping) return waiter({ code: "internal", message: "hub is shutting down" });
		}
		let child: HeadlessChild;
		try {
			child = this.headless.spawn({ cwd: checked.cwd, ...model.args, ...extra, ...(inline ? { inline } : {}) });
		} catch (error) {
			return waiter({ code: "internal", message: `spawn failed: ${(error as Error).message}` });
		}
		this.trackSpawn(child, [waiter], prompts);
		this.log(`spawned headless session pid=${child.pid ?? "?"} in ${checked.cwd}${ctl ? " (local control)" : ""}`);
	}

	/**
	 * The forca CLI when app sessions should start in a FORCA tab: FORCA is on for this hub and its
	 * runtime answers ready (bounded, ~3 s). Otherwise undefined, with the reason in hub.log.
	 */
	private async forcaCli(): Promise<string | undefined> {
		if (!this.forca) return undefined;
		try {
			const ready = await this.forca.ready();
			if ("cli" in ready) return ready.cli;
			this.log(`FORCA unavailable (${ready.reason}); starting the session headless`);
		} catch (error) {
			this.log(`FORCA unavailable (${error instanceof Error ? error.message : String(error)}); starting headless`);
		}
		return undefined;
	}

	/**
	 * Start an interactive phi in a new background FORCA tab: write its launcher, register the pending
	 * spawn (so a session that registers while the tab is still being created settles it), open the tab
	 * and arm the connect deadline. True when the FORCA path owns `spec.waiters` from now on; false when
	 * no tab could be opened and nothing was settled (the caller starts the session headless with the
	 * same waiters). `spec.onPending` follows the pending spawn id (a resume joins by it).
	 */
	private async startForca(
		cli: string,
		spec: {
			cwd: string;
			args: SpawnArgsOptions;
			title: string;
			waiters: Waiter[];
			prompts: string[];
			resumeOf?: string;
			ackCwd?: AckCwd;
			onPending?: (spawnId: string | undefined) => void;
		},
	): Promise<boolean> {
		const forca = this.forca;
		if (!forca) return false;
		const spawnId = randomUUID();
		let launcher: string;
		try {
			const script = buildForcaLauncher({
				spawnId,
				cwd: spec.cwd,
				invocation: this.invocation,
				args: buildSessionArgs(spec.args),
				hostEnv: process.env,
			});
			launcher = writeForcaLauncher(join(remoteDir(), "forca-launch"), spawnId, script);
		} catch (error) {
			this.log(
				`FORCA launcher not written (${error instanceof Error ? error.message : String(error)}); starting headless`,
			);
			return false;
		}
		const pending: PendingSpawn = {
			spawnId,
			waiters: spec.waiters,
			prompts: spec.prompts,
			cwd: spec.cwd,
			forca: { launcher },
			...(spec.resumeOf ? { resumeOf: spec.resumeOf } : {}),
			...(spec.ackCwd ? { ackCwd: spec.ackCwd } : {}),
		};
		this.pendingSpawns.set(spawnId, pending);
		spec.onPending?.(spawnId);
		let created: { handle: string; worktree: string };
		try {
			created = await forca.createTerminal(cli, {
				cwd: spec.cwd,
				title: oneLine(spec.title, 80) || "phi",
				launcher,
			});
		} catch (error) {
			// Settled meanwhile (it registered, or the hub is stopping): nothing to fall back from.
			if (this.pendingSpawns.get(spawnId) !== pending) return true;
			this.pendingSpawns.delete(spawnId);
			spec.onPending?.(undefined);
			removeForcaLauncher(launcher);
			this.log(
				`FORCA tab not opened (${error instanceof Error ? error.message : String(error)}); starting headless`,
			);
			return false;
		}
		pending.forca = { launcher, handle: created.handle };
		this.forcaSessions.add({ spawnId, handle: created.handle, cwd: spec.cwd, startedAt: Date.now() });
		// A session that registered while the tab was being created is closable from now on.
		for (const conn of this.sessionConns) {
			if (conn.forcaSpawnId !== spawnId || !conn.sessionId) continue;
			const entry = this.sessions.get(conn.sessionId);
			this.forcaSessions.registered(spawnId, conn.sessionId, entry?.summary.pid || undefined);
			if (entry && entry.conn === conn) this.publish(entry);
		}
		if (this.pendingSpawns.get(spawnId) === pending) this.armSpawnTimer(pending);
		this.log(
			`${spec.resumeOf ? `resuming session ${spec.resumeOf}` : "started a session"} in FORCA tab ${created.handle} (worktree ${created.worktree}) in ${spec.cwd}`,
		);
		return true;
	}

	/** Wait for `child` to register: then ack `waiters` with its session id and send `prompts`. */
	private trackSpawn(
		child: HeadlessChild,
		waiters: Waiter[],
		prompts: string[],
		resumeOf?: string,
		ackCwd?: AckCwd,
	): void {
		const pending: PendingSpawn = {
			spawnId: child.spawnId,
			waiters,
			prompts,
			cwd: child.cwd,
			child,
			...(resumeOf ? { resumeOf } : {}),
			...(ackCwd ? { ackCwd } : {}),
		};
		this.pendingSpawns.set(child.spawnId, pending);
		this.armSpawnTimer(pending);
	}

	/**
	 * The connect deadline of a pending spawn. Children spawned together boot together and share the
	 * CPU: 80 at once on a 10-core Mac all register after ~18 s, a few hundred would all pass a fixed
	 * 30 s. So a deadline that fires while other spawns are still pending is extended by
	 * SPAWN_GRACE_PER_PENDING_MS per other pending spawn; once the burst drains, a session that never
	 * connects gets the base timeout. A headless child is then ended; a FORCA tab stays open (the person
	 * sees why phi did not start there, or answers what it waits on, and the session still shows up
	 * when it registers late).
	 */
	private armSpawnTimer(pending: PendingSpawn): void {
		const base = this.opts.spawnTimeoutMs ?? 30_000;
		const startedAt = Date.now();
		const expire = () => {
			if (this.pendingSpawns.get(pending.spawnId) !== pending) return;
			const allowed = base + this.spawnGraceMs * (this.pendingSpawns.size - 1);
			const left = startedAt + allowed - Date.now();
			if (left > 0) {
				pending.timer = setTimeout(expire, left);
				return;
			}
			this.pendingSpawns.delete(pending.spawnId);
			this.forgetResume(pending);
			if (pending.child) {
				this.settleWaiters(pending.waiters, {
					code: "internal",
					message: "headless session did not connect in time",
				});
				void this.headless.end(pending.child);
				return;
			}
			if (pending.forca) removeForcaLauncher(pending.forca.launcher);
			this.log(`session in FORCA tab ${pending.forca?.handle ?? "?"} did not connect in time; the tab stays open`);
			this.settleWaiters(pending.waiters, {
				code: "internal",
				message: "the session in its FORCA tab did not connect in time",
			});
		};
		pending.timer = setTimeout(expire, base);
	}

	private settleWaiters(waiters: readonly Waiter[], error?: RemoteError, settled?: SpawnSettled): void {
		for (const waiter of waiters) {
			try {
				waiter(error, settled);
			} catch (thrown) {
				this.log(`could not answer a spawn request: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
			}
		}
	}

	/** A live session as a settled spawn/resume (resumed in place, nothing started). */
	private liveSettled(entry: SessionEntry): SpawnSettled {
		const ackCwd = liveCwd(entry);
		return {
			sessionId: entry.summary.sessionId,
			...(ackCwd ? { ackCwd } : {}),
			cwd: entry.summary.cwd,
			...(entry.summary.pid ? { pid: entry.summary.pid } : {}),
		};
	}

	private forgetResume(pending: PendingSpawn): void {
		if (pending.resumeOf && this.resumes.get(pending.resumeOf)?.spawnId === pending.spawnId) {
			this.resumes.delete(pending.resumeOf);
		}
	}

	private onHeadlessExit(child: HeadlessChild): void {
		const pending = this.pendingSpawns.get(child.spawnId);
		if (!pending) return;
		this.pendingSpawns.delete(child.spawnId);
		clearTimeout(pending.timer);
		this.forgetResume(pending);
		const tail = child.stderrTail.trim().split("\n").pop() ?? "";
		this.settleWaiters(pending.waiters, {
			code: "internal",
			message: `headless session exited (code ${child.exitCode ?? "signal"})${tail ? `: ${oneLine(tail, 300)}` : ""}`,
		});
	}

	// ----------------------------------------------------------------------------------------
	// Session history: sessions.past, session.transcript, session.resume
	// ----------------------------------------------------------------------------------------

	/** The live (registered, non-subagent) session with this id. */
	private liveSession(sessionId: string): SessionEntry | undefined {
		const entry = this.sessions.get(sessionId);
		return entry && entry.summary.kind !== "subagent" && !entry.conn.socket.destroyed ? entry : undefined;
	}

	/** A stored session can be resumed when its file can still be read (the index parsed it). */
	private sessionReadable(path: string): boolean {
		try {
			accessSync(path, fsConstants.R_OK);
			return true;
		} catch {
			return false;
		}
	}

	private pastSession(session: IndexedSession, threadsByOverseer: Map<string, SessionSummary[]>): PastSession {
		const live = this.liveSession(session.sessionId);
		let overseer = live?.summary.overseer ? { ...live.summary.overseer } : undefined;
		if (!overseer) {
			const link = this.overseers.linkOf(session.sessionId);
			if (link) overseer = registryLink(link, undefined);
		}
		if (overseer && !overseer.name) {
			const name = this.overseerName(overseer.sessionId, threadsByOverseer.get(overseer.sessionId) ?? []);
			if (name) overseer.name = name;
		}
		const isOverseer =
			this.overseers.hasThreads(session.sessionId) || (threadsByOverseer.get(session.sessionId)?.length ?? 0) > 0;
		return {
			sessionId: session.sessionId,
			title: session.title,
			named: session.named,
			cwd: session.cwd,
			createdAt: session.createdAt,
			modifiedAt: session.modifiedAt,
			messageCount: session.messageCount,
			...(session.preview ? { preview: session.preview } : {}),
			...(session.model ? { model: session.model } : {}),
			live: live !== undefined,
			...(live
				? { liveKind: live.summary.kind === "headless" ? ("headless" as const) : ("interactive" as const) }
				: {}),
			resumable: this.sessionReadable(session.path),
			...(!live && this.transferRecords()[session.sessionId]
				? { transferredTo: { ...this.transferRecords()[session.sessionId] } }
				: {}),
			...(overseer ? { overseer } : {}),
			...(isOverseer ? { isOverseer: true as const } : {}),
		};
	}

	private async pastSessions(client: AppClient, re: string, f: Record<string, unknown>): Promise<void> {
		const t = "sessions.past";
		const bad = (message: string) => this.fail(client, t, re, { code: "bad_request", message });
		let limit = PAST_DEFAULT_LIMIT;
		if (f.limit !== undefined && f.limit !== null) {
			if (typeof f.limit !== "number" || !Number.isFinite(f.limit) || f.limit < 1) {
				return bad("limit must be a number >= 1");
			}
			limit = Math.min(PAST_MAX_LIMIT, Math.floor(f.limit));
		}
		let cursor: ReturnType<typeof decodeCursor>;
		if (f.cursor !== undefined && f.cursor !== null) {
			cursor = typeof f.cursor === "string" ? decodeCursor(f.cursor) : undefined;
			if (!cursor) return bad("invalid cursor");
		}
		if (
			f.query !== undefined &&
			f.query !== null &&
			(typeof f.query !== "string" || f.query.length > PAST_MAX_QUERY)
		) {
			return bad(`query must be a string of at most ${PAST_MAX_QUERY} characters`);
		}
		if (f.cwd !== undefined && f.cwd !== null && typeof f.cwd !== "string") return bad("cwd must be a string");
		await this.history.fresh(this.opts.historyMaxAgeMs ?? HISTORY_MAX_AGE_MS);
		const matching = this.history.list({
			query: typeof f.query === "string" ? f.query : undefined,
			cwd: typeof f.cwd === "string" ? f.cwd : undefined,
		});
		const { page, nextCursor } = pageAfter(matching, limit, cursor);
		const threadsByOverseer = this.liveThreadsByOverseer();
		this.send(client, {
			t: "sessions.past",
			re,
			sessions: page.map((session) => this.pastSession(session, threadsByOverseer)),
			...(nextCursor ? { nextCursor } : {}),
			...(this.history.indexing ? { indexing: true } : {}),
		});
	}

	private async sessionTranscript(client: AppClient, re: string, f: Record<string, unknown>): Promise<void> {
		const page = await this.transcriptPage(f);
		if ("error" in page) return this.fail(client, "session.transcript", re, page.error);
		this.send(client, { t: "session.transcript", re, ...page });
	}

	/** `session.transcript` (app and control wire): a live session's own page, else the stored file's. */
	private async transcriptPage(
		f: Record<string, unknown>,
	): Promise<{ sessionId: string; items: TranscriptItem[]; hasMore: boolean } | { error: RemoteError }> {
		const sid = str(f.sessionId);
		if (!sid) return { error: { code: "bad_request", message: "sessionId is required" } };
		if (f.before !== undefined && f.before !== null && (typeof f.before !== "string" || f.before.length === 0)) {
			return { error: { code: "bad_request", message: "before must be an item id" } };
		}
		const before = typeof f.before === "string" ? f.before : undefined;
		const limit = limitArg(f.limit);
		if (limit === null) {
			return { error: { code: "bad_request", message: "limit must be a number >= 1" } };
		}
		const reply = (items: unknown, hasMore: unknown) => ({
			sessionId: sid,
			items: visibleItems(items),
			hasMore: hasMore === true,
		});
		if (this.liveSession(sid)) {
			// The session renders its own transcript, in-flight items included.
			const op: SessionOp = before
				? { op: "history", args: { before, limit } }
				: { op: "snapshot", args: { limit } };
			const live = await new Promise<{ error?: RemoteError; data?: SessionOpReplyData }>((done) =>
				this.requestSession(sid, op, (error, data) => done({ error, data })),
			);
			if (!live.error) {
				const d = (isObject(live.data) ? live.data : {}) as Record<string, unknown>;
				return reply(d.items, d.hasMore);
			}
			// Gone while asking: its file is the transcript now.
			if (live.error.code !== "session_offline") return { error: live.error };
		}
		const session = await this.history.lookup(sid);
		if (!session) return { error: { code: "not_found", message: `no session ${sid}` } };
		await this.acquireTranscriptRead();
		try {
			const page = await readStoredTranscript(session.path, { limit, before });
			return reply(page.items, page.hasMore);
		} catch (error) {
			if (error instanceof UnknownItemError) {
				return { error: { code: "not_found", message: error.message } };
			}
			const message = error instanceof Error ? error.message : String(error);
			const gone = error instanceof NotASessionError || (error as NodeJS.ErrnoException).code === "ENOENT";
			return {
				error: {
					code: gone ? "not_found" : "internal",
					message: `could not read session ${sid}: ${message}`,
				},
			};
		} finally {
			this.releaseTranscriptRead();
		}
	}

	private acquireTranscriptRead(): Promise<void> {
		if (this.transcriptReads < MAX_TRANSCRIPT_READS) {
			this.transcriptReads++;
			return Promise.resolve();
		}
		return new Promise((resolve) => this.transcriptQueue.push(resolve));
	}

	private releaseTranscriptRead(): void {
		const next = this.transcriptQueue.shift();
		if (next) next();
		else this.transcriptReads--;
	}

	/**
	 * `session.resume`: a live session acks at once (no new process) and gets the prompt like
	 * `session.prompt` mode `auto`; any other listed session is continued by `phi --session <file>` in
	 * its cwd — interactive in a new FORCA tab when this machine's FORCA is ready, else a headless
	 * `phi --mode rpc` — acked once it registers (same id, same file). A second resume of a session
	 * whose resume is in progress joins it.
	 */
	private resumeSession(client: AppClient, re: string, f: Record<string, unknown>): Promise<void> {
		return this.resume(f, this.appWaiter(client, re), false, client.features.has(REMOTE_FEATURE_INLINE));
	}

	/**
	 * `session.resume` for an app (`ctl` false) or the control wire (`ctl` true, which may also pass
	 * thread environment variables to a process it starts). `waiter` is answered once.
	 */
	private async resume(f: Record<string, unknown>, waiter: Waiter, ctl: boolean, inline = false): Promise<void> {
		const sid = str(f.sessionId);
		if (!sid) return waiter({ code: "bad_request", message: "sessionId is required" });
		let env: Record<string, string> | undefined;
		if (ctl) {
			const parsed = ctlEnv(f.env);
			if ("error" in parsed) return waiter(parsed.error);
			env = parsed.env;
		}
		const model = await this.checkModelArgs(f);
		if ("error" in model) return waiter(model.error);
		const prompt = typeof f.prompt === "string" && f.prompt.trim().length > 0 ? f.prompt : undefined;
		if (this.stopping) return waiter({ code: "internal", message: "hub is shutting down" });
		const transferring = this.transferBlock(sid);
		if (transferring && (prompt || !this.liveSession(sid))) return waiter(transferring);
		// Synchronous from here until the resume is registered, so concurrent resumes cannot both start.
		const live = this.liveSession(sid);
		if (live) {
			waiter(undefined, this.liveSettled(live));
			if (prompt) this.promptSession(sid, [prompt]);
			return;
		}
		const joined = this.resumes.get(sid);
		if (joined) {
			// The first request's process (and its environment) serves every joined resume.
			joined.waiters.push(waiter);
			if (prompt) joined.prompts.push(prompt);
			return;
		}
		const pending: PendingResume = { sessionId: sid, waiters: [waiter], prompts: prompt ? [prompt] : [] };
		this.resumes.set(sid, pending);
		// Whoever takes `pending` out of `resumes` (registration, exit, shutdown, this) acks its waiters.
		let error: RemoteError | undefined;
		try {
			error = await this.startResume(pending, model.args, env, inline, !ctl);
		} catch (thrown) {
			error = { code: "internal", message: thrown instanceof Error ? thrown.message : String(thrown) };
		}
		if (error && this.resumes.get(sid) === pending && !pending.spawnId) {
			this.resumes.delete(sid);
			this.settleWaiters(pending.waiters, error);
		}
	}

	/**
	 * Start the process for `pending` (a FORCA tab when `forca` and FORCA is ready, else a headless
	 * child), or settle it as live; returns the error to ack with, if any.
	 */
	private async startResume(
		pending: PendingResume,
		model: Omit<SpawnModelOptions, "sessionFile">,
		env?: Record<string, string>,
		inline = false,
		forca = false,
	): Promise<RemoteError | undefined> {
		const sid = pending.sessionId;
		const settledLive = (): boolean => {
			const live = this.liveSession(sid);
			if (!live) return false;
			this.resumes.delete(sid);
			this.settleWaiters(pending.waiters, undefined, this.liveSettled(live));
			if (pending.prompts.length > 0) this.promptSession(sid, pending.prompts);
			return true;
		};
		const graceLeft = this.startedAt + (this.opts.resumeLiveGraceMs ?? RESUME_LIVE_GRACE_MS) - Date.now();
		if (graceLeft > 0) {
			await new Promise<void>((done) => {
				const timer = setTimeout(done, graceLeft);
				pending.wake = () => {
					clearTimeout(timer);
					done();
				};
			});
			pending.wake = undefined;
		}
		if (this.stopping) return { code: "internal", message: "hub is shutting down" };
		if (settledLive()) return undefined;
		const session = await this.history.lookup(sid);
		if (this.stopping) return { code: "internal", message: "hub is shutting down" };
		if (settledLive()) return undefined;
		if (!session) return { code: "not_found", message: `no session ${sid}` };
		// Allowed roots are for fresh spawns only: this file is already on this machine, so it is
		// resumed wherever its folder is, or the nearest folder that still exists.
		const { cwd, fallback } = resolveResumeCwd(session.cwd, this.home);
		const ackCwd: AckCwd = { cwd, ...(fallback ? { cwdFallback: true as const } : {}) };
		const cli = forca ? await this.forcaCli() : undefined;
		if (cli) {
			if (this.stopping) return { code: "internal", message: "hub is shutting down" };
			// It may have re-registered while FORCA answered.
			if (settledLive()) return undefined;
			const started = await this.startForca(cli, {
				cwd,
				args: { ...model, sessionFile: session.path, sessionCwd: cwd },
				title: oneLine(session.title, 80) || basename(cwd) || cwd,
				waiters: pending.waiters,
				prompts: pending.prompts,
				resumeOf: sid,
				ackCwd,
				onPending: (spawnId) => {
					pending.spawnId = spawnId;
				},
			});
			if (started) return undefined;
			if (this.stopping) return { code: "internal", message: "hub is shutting down" };
			if (settledLive()) return undefined;
		}
		let child: HeadlessChild;
		try {
			child = this.headless.spawn({
				cwd,
				...model,
				sessionFile: session.path,
				sessionCwd: cwd,
				...(env ? { env } : {}),
				...(inline ? { inline } : {}),
			});
		} catch (error) {
			return { code: "internal", message: `spawn failed: ${(error as Error).message}` };
		}
		pending.spawnId = child.spawnId;
		this.trackSpawn(child, pending.waiters, pending.prompts, sid, ackCwd);
		this.log(
			`resuming session ${sid} pid=${child.pid ?? "?"} in ${cwd}${fallback ? ` (recorded ${session.cwd || "no folder"})` : ""}`,
		);
		return undefined;
	}

	/**
	 * `session.prompt` for a session that is not live. A stored one is resumed like `session.resume`
	 * (one process; concurrent resumes join), then gets this prompt as a live session would (mode,
	 * images, clientId); the ack waits for both. Anything else stays `not_found`.
	 */
	private async promptStored(client: AppClient, re: string, f: Record<string, unknown>, sid: string): Promise<void> {
		const t = "session.prompt";
		const text = typeof f.text === "string" ? f.text : undefined;
		const images = parseImages(f.images);
		const mode: PromptMode | undefined =
			f.mode === undefined
				? "auto"
				: f.mode === "auto" || f.mode === "steer" || f.mode === "followUp"
					? f.mode
					: undefined;
		if (text === undefined || images === null || mode === undefined) {
			this.fail(client, t, re, { code: "bad_request", message: "invalid prompt" });
			return;
		}
		if (!this.resumes.has(sid) && !(await this.history.lookup(sid))) {
			this.fail(client, t, re, { code: "not_found", message: `no live session ${sid}` });
			return;
		}
		const clientId =
			typeof f.clientId === "string" && f.clientId.length > 0 && f.clientId.length <= 200 ? f.clientId : undefined;
		// Same once-only rule as a live prompt: a mailed copy of it is not run again.
		if (clientId && client.peer.logKey !== MAIL_PEER_KEY) {
			if (this.relay?.mailSeen(clientId)) {
				this.sendAck(client, re);
				return;
			}
			this.noteLivePrompt(clientId, sid);
		}
		this.log(`prompt for session ${sid}, which is not running: resuming it`);
		const args = {
			text,
			mode,
			...(images && images.length > 0 ? { images } : {}),
			...(clientId ? { clientId } : {}),
		};
		await this.resume(
			{ sessionId: sid },
			(error) => {
				if (error) {
					this.fail(client, t, re, error);
					return;
				}
				this.forward(client, t, re, sid, { op: "prompt", args }, (data) => {
					const d = (isObject(data) ? data : {}) as Record<string, unknown>;
					if (d.queued === true && typeof d.queueId === "string") {
						this.send(client, { t: "ack", re, ok: true, queued: true, queueId: d.queueId });
					} else this.sendAck(client, re);
				});
			},
			false,
			client.features.has(REMOTE_FEATURE_INLINE),
		);
	}

	/** Send prompts to a session in order, mode `auto` (failures are logged; the request was acked). */
	private promptSession(sessionId: string, prompts: readonly string[]): void {
		for (const text of prompts) {
			this.requestSession(sessionId, { op: "prompt", args: { text, mode: "auto" } }, (error) => {
				if (error) this.log(`prompt for ${sessionId} failed: ${error.message}`);
			});
		}
	}

	// ----------------------------------------------------------------------------------------
	// Overseers: isOverseer / threadCounts, overseer.board (docs/remote-protocol.md, "Overseers")
	// ----------------------------------------------------------------------------------------

	private readonly liveSummary = (sessionId: string): SessionSummary | undefined =>
		this.liveSession(sessionId)?.summary;

	/** Live (non-subagent) sessions by the overseer their `summary.overseer` names. */
	private liveThreadsByOverseer(): Map<string, SessionSummary[]> {
		const map = new Map<string, SessionSummary[]>();
		for (const entry of this.sessions.values()) {
			const summary = entry.summary;
			const overseer = summary.overseer?.sessionId;
			if (!overseer || !isOverseenThread(summary)) continue;
			const list = map.get(overseer);
			if (list) list.push(summary);
			else map.set(overseer, [summary]);
		}
		return map;
	}

	private liveThreadsOf(overseerSessionId: string): SessionSummary[] {
		const out: SessionSummary[] = [];
		for (const entry of this.sessions.values()) {
			const summary = entry.summary;
			if (summary.overseer?.sessionId === overseerSessionId && isOverseenThread(summary)) out.push(summary);
		}
		return out;
	}

	/**
	 * The summary apps see: `closable` on every session `session.close` ends (headless ones and the
	 * FORCA tabs this hub started), and an overseer's gets `isOverseer` and `threadCounts`.
	 */
	private present(summary: SessionSummary, threadsByOverseer?: Map<string, SessionSummary[]>): SessionSummary {
		if (summary.kind === "subagent") return summary;
		const base = this.closable(summary) ? { ...summary, closable: true as const } : summary;
		const id = summary.sessionId;
		const registry = this.overseers.get(id)?.threads ?? [];
		const liveThreads = threadsByOverseer ? (threadsByOverseer.get(id) ?? []) : this.liveThreadsOf(id);
		if (registry.length === 0 && liveThreads.length === 0) return base;
		return { ...base, isOverseer: true, threadCounts: countThreads(registry, liveThreads, this.liveSummary) };
	}

	/** `session.close` from an app ends this session: headless, or interactive in a FORCA tab this hub started. */
	private closable(summary: SessionSummary): boolean {
		if (summary.kind === "headless") return true;
		const entry = this.sessions.get(summary.sessionId);
		return summary.kind === "interactive" && !!entry && this.forcaRecordOf(entry) !== undefined;
	}

	/** The FORCA tab this hub started for the session's process, if any. */
	private forcaRecordOf(entry: SessionEntry): ForcaSessionRecord | undefined {
		const spawnId = entry.conn.forcaSpawnId;
		return spawnId ? this.forcaSessions.get(spawnId) : undefined;
	}

	private presentAll(summaries: SessionSummary[]): SessionSummary[] {
		const threadsByOverseer = this.liveThreadsByOverseer();
		return summaries.map((summary) => this.present(summary, threadsByOverseer));
	}

	/** Broadcast the entry's `session.upsert` (as `present` shows it). */
	private publish(entry: SessionEntry): void {
		const summary = this.present(entry.summary);
		entry.overseerKey = summary.threadCounts ? JSON.stringify(summary.threadCounts) : "";
		this.broadcastSession(summary, { t: "session.upsert", session: summary });
	}

	/** An overseer's threads may have changed: upsert it (throttled) when its counts did. */
	private syncOverseer(overseerSessionId: string): void {
		const entry = this.liveSession(overseerSessionId);
		if (!entry) return;
		const summary = this.present(entry.summary);
		const key = summary.threadCounts ? JSON.stringify(summary.threadCounts) : "";
		if (key !== (entry.overseerKey ?? "")) this.queueUpsert(entry);
	}

	/** The overseer's name: its live summary, else its stored session's title, else a thread's link. */
	private overseerName(overseerSessionId: string, liveThreads: readonly SessionSummary[]): string | undefined {
		const live = this.liveSession(overseerSessionId);
		if (live) return live.summary.name;
		const stored = this.history.peek(overseerSessionId);
		if (stored) return stored.title;
		return liveThreads.find((summary) => summary.overseer?.name)?.overseer?.name;
	}

	/** `overseer.board` (app frame and control op). */
	private async overseerBoard(value: unknown): Promise<OverseerBoardData | { error: RemoteError }> {
		const sid = str(value);
		if (!sid || sid.length > 200) return { error: { code: "bad_request", message: "sessionId is required" } };
		if (await this.overseers.refreshOne(sid)) this.syncOverseer(sid);
		const file = this.overseers.get(sid);
		const liveThreads = this.liveThreadsOf(sid);
		if (file?.error) {
			return { error: { code: "internal", message: `overseer registry of ${sid} is unreadable: ${file.error}` } };
		}
		if (!file && liveThreads.length === 0) {
			return { error: { code: "not_found", message: `no overseer ${sid}` } };
		}
		const threads = boardThreads(file?.threads ?? [], liveThreads, this.liveSummary);
		return boardData(sid, this.overseerName(sid, liveThreads), threads);
	}

	// ----------------------------------------------------------------------------------------
	// Transfer (docs/remote-protocol.md, "Transfer")
	// ----------------------------------------------------------------------------------------

	/** Why `sid` cannot take a prompt or a local resume now: it is being moved. */
	private transferBlock(sid: string): RemoteError | undefined {
		const transfer = this.transfers.get(sid);
		if (!transfer) return undefined;
		return {
			code: "busy",
			message: `This session is being moved to ${transfer.device}; it takes no prompts until that finishes or is cancelled.`,
		};
	}

	private async transferDevices(client: AppClient, re: string): Promise<void> {
		const loaded = await loadDevices(this.opts.transferEnv);
		if (!loaded.ok) {
			this.send(client, { t: "transfer.devices", re, devices: [], error: loaded.message });
			return;
		}
		this.send(client, { t: "transfer.devices", re, devices: loaded.devices.map(toTransferDevice) });
	}

	/** A `transfer.progress` frame to the app that started it, apps on the session, and apps with feature `transfer`. */
	private sendProgress(transfer: TransferState, progress: Omit<TransferProgress, "transferId" | "sessionId">): void {
		transfer.phase = progress.phase;
		const frame = JSON.stringify({
			t: "transfer.progress",
			transferId: transfer.id,
			sessionId: transfer.sessionId,
			...progress,
		} satisfies HubFrame);
		for (const client of this.clients) {
			if (!client.deviceId) continue;
			if (
				client === transfer.client ||
				client.features.has(REMOTE_FEATURE_TRANSFER) ||
				client.subs.has(transfer.sessionId)
			) {
				client.ws.send(frame);
			}
		}
	}

	/** Throttled `line` progress; a phase change flushes the pending line first. */
	private progressLine(transfer: TransferState, phase: TransferPhase, line: string, pct?: number): void {
		const text = oneLine(line, 300);
		if (!text) return;
		const send = (l: string, p?: number) =>
			this.sendProgress(transfer, { phase, status: "active", line: l, ...(p !== undefined ? { pct: p } : {}) });
		const wait = transfer.lastLineAt + TRANSFER_LINE_INTERVAL_MS - Date.now();
		if (wait <= 0 && !transfer.pendingLine) {
			transfer.lastLineAt = Date.now();
			send(text, pct);
			return;
		}
		if (transfer.pendingLine) {
			transfer.pendingLine.line = text;
			if (pct !== undefined) transfer.pendingLine.pct = pct;
			return;
		}
		const pending = {
			line: text,
			pct,
			timer: setTimeout(
				() => {
					if (transfer.pendingLine !== pending) return;
					transfer.pendingLine = undefined;
					transfer.lastLineAt = Date.now();
					if (this.transfers.get(transfer.sessionId) === transfer && transfer.stage === "running") {
						send(pending.line, pending.pct);
					}
				},
				Math.max(wait, 0),
			),
		};
		transfer.pendingLine = pending;
	}

	private flushProgressLine(transfer: TransferState): void {
		const pending = transfer.pendingLine;
		if (!pending) return;
		clearTimeout(pending.timer);
		transfer.pendingLine = undefined;
		transfer.lastLineAt = Date.now();
		this.sendProgress(transfer, {
			phase: transfer.phase,
			status: "active",
			line: pending.line,
			...(pending.pct !== undefined ? { pct: pending.pct } : {}),
		});
	}

	private endTransfer(transfer: TransferState): void {
		if (transfer.expiry) clearTimeout(transfer.expiry);
		if (transfer.pendingLine) clearTimeout(transfer.pendingLine.timer);
		transfer.pendingLine = undefined;
		if (this.transfers.get(transfer.sessionId) === transfer) this.transfers.delete(transfer.sessionId);
	}

	/**
	 * `session.transfer { sessionId, device }`: sync the transcript to `device` and verify it there.
	 * The session stays here, marked transferring (prompts refused) until finish or cancel.
	 */
	private async startTransfer(client: AppClient, re: string, f: Record<string, unknown>): Promise<void> {
		const t = "session.transfer";
		const sid = str(f.sessionId);
		const device = str(f.device)?.trim();
		if (!sid || !device)
			return this.fail(client, t, re, { code: "bad_request", message: "sessionId and device are required" });
		const live = this.sessions.get(sid);
		if (live && live.summary.kind === "subagent") {
			return this.fail(client, t, re, {
				code: "bad_request",
				message: `${t} is not available on a subagent session`,
			});
		}
		if (this.transfers.has(sid)) {
			return this.fail(client, t, re, { code: "busy", message: "This session is already being moved." });
		}
		if ((live && live.status === "working") || this.resumes.has(sid)) {
			return this.fail(client, t, re, {
				code: "busy",
				message: "This session is working. Stop it first, then transfer.",
			});
		}
		const transfer: TransferState = {
			id: `tr_${Date.now().toString(36)}${(++this.transferSeq).toString(36)}`,
			sessionId: sid,
			device,
			host: device,
			stage: "running",
			abort: new AbortController(),
			client,
			sessionFile: "",
			phase: "prepare",
			lastLineAt: 0,
		};
		// Marked before the first await so a prompt arriving now is refused.
		this.transfers.set(sid, transfer);
		const failWith = (code: string, message: string) => {
			this.flushProgressLine(transfer);
			this.sendProgress(transfer, { phase: transfer.phase, status: "failed", detail: message, code });
			this.endTransfer(transfer);
			const wire: RemoteError["code"] = code === "busy" ? "busy" : code === "not_found" ? "not_found" : "internal";
			this.fail(client, t, re, { code: wire, message });
		};
		const session = await this.history.lookup(sid, 0);
		if (this.transfers.get(sid) !== transfer) return; // cancelled meanwhile (already answered)
		if (!session) return failWith("not_found", "This session has no transcript on disk yet.");
		transfer.sessionFile = session.path;
		this.log(`transfer ${transfer.id}: ${sid} -> ${device}`);
		let outcome: Awaited<ReturnType<typeof runTransfer>>;
		try {
			outcome = await runTransfer(
				{ sessionFile: session.path, cwd: session.cwd, device },
				{
					phase: (phase, status, detail, pct) => {
						if (this.transfers.get(sid) !== transfer) return;
						this.flushProgressLine(transfer);
						this.sendProgress(transfer, {
							phase,
							status,
							...(detail ? { detail } : {}),
							...(pct !== undefined ? { pct } : {}),
						});
					},
					line: (phase, line, pct) => {
						if (this.transfers.get(sid) === transfer) this.progressLine(transfer, phase, line, pct);
					},
				},
				transfer.abort.signal,
				this.opts.transferEnv,
			);
		} catch (error) {
			if (transfer.abort.signal.aborted) {
				outcome = { ok: false, code: "cancelled", message: "Transfer cancelled." };
			} else {
				outcome = { ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) };
			}
		}
		if (this.transfers.get(sid) !== transfer) {
			// Cancelled: the cancel already sent the failed progress; answer the request.
			this.fail(client, t, re, { code: "internal", message: "Transfer cancelled." });
			return;
		}
		if (!outcome.ok) {
			this.log(`transfer ${transfer.id} failed (${outcome.code}): ${outcome.message}`);
			return failWith(outcome.code, outcome.message);
		}
		transfer.stage = "verified";
		transfer.local = outcome.local;
		transfer.host = outcome.device.host;
		const expiryMs = this.opts.transferExpiryMs ?? 15 * 60_000;
		transfer.expiry = setTimeout(() => {
			if (this.transfers.get(sid) !== transfer || transfer.stage !== "verified") return;
			this.log(`transfer ${transfer.id} expired (no finish or cancel)`);
			this.sendProgress(transfer, {
				phase: "close",
				status: "failed",
				code: "expired",
				detail: "The transfer was not finished in time; the session stays here.",
			});
			this.endTransfer(transfer);
		}, expiryMs);
		transfer.expiry.unref?.();
		const result: TransferResult = {
			transferId: transfer.id,
			device: outcome.device.device,
			remoteHost: outcome.device.host,
			...(outcome.probe.hostname ? { remoteHostname: outcome.probe.hostname } : {}),
			...(outcome.probe.hubId ? { remoteHubId: outcome.probe.hubId } : {}),
			remoteCwd: outcome.remoteCwd,
			...(outcome.cwdFallback ? { cwdFallback: true as const } : {}),
			sessionFile: outcome.remotePath,
		};
		this.log(`transfer ${transfer.id} verified on ${outcome.device.device} (${outcome.remotePath})`);
		this.send(client, { t: "ack", re, ok: true, ...result });
	}

	/**
	 * `session.transfer.finish { sessionId, transferId }`: the session runs on the target now; end it
	 * here and remember where it went.
	 */
	private async finishTransfer(client: AppClient, re: string, f: Record<string, unknown>): Promise<void> {
		const t = "session.transfer.finish";
		const sid = str(f.sessionId);
		const transferId = str(f.transferId);
		if (!sid || !transferId)
			return this.fail(client, t, re, { code: "bad_request", message: "sessionId and transferId are required" });
		const transfer = this.transfers.get(sid);
		if (!transfer || transfer.id !== transferId) {
			return this.fail(client, t, re, { code: "not_found", message: `no transfer ${transferId} for this session` });
		}
		if (transfer.stage !== "verified") {
			return this.fail(client, t, re, {
				code: "busy",
				message: transfer.stage === "running" ? "The transfer has not been verified yet." : "Already finishing.",
			});
		}
		transfer.stage = "closing";
		if (transfer.expiry) clearTimeout(transfer.expiry);
		this.sendProgress(transfer, { phase: "close", status: "active", detail: "Closing the session here" });
		// The copy on the target must still be the whole session: nothing may have been added here since.
		let changed = false;
		try {
			const now = await fileDigest(transfer.sessionFile);
			changed = !transfer.local || now.sha !== transfer.local.sha;
		} catch {
			changed = false;
		}
		if (changed) {
			const message = "The session changed here after it was copied. Cancel and transfer again.";
			transfer.stage = "verified";
			this.sendProgress(transfer, { phase: "close", status: "failed", code: "changed", detail: message });
			return this.fail(client, t, re, { code: "busy", message });
		}
		const error = await this.closeTransferred(sid);
		this.recordTransferred(sid, { device: transfer.device, host: transfer.host, at: Date.now() });
		this.endTransfer(transfer);
		if (error) {
			this.log(`transfer ${transfer.id}: source not closed: ${error.message}`);
			this.sendProgress(transfer, { phase: "close", status: "failed", code: "close", detail: error.message });
			return this.fail(client, t, re, error);
		}
		this.log(`transfer ${transfer.id} finished`);
		this.sendProgress(transfer, { phase: "close", status: "done", detail: `Moved to ${transfer.device}`, pct: 100 });
		this.sendAck(client, re);
	}

	/** End a live session after its transfer: headless ends its process, interactive exits as /quit does. */
	private closeTransferred(sid: string): Promise<RemoteError | undefined> {
		const entry = this.liveSession(sid);
		if (!entry) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			if (entry.summary.kind === "headless" || entry.conn.headless) {
				this.closeHeadless(sid, entry, { transfer: true }, (error) => resolve(error));
				return;
			}
			this.requestSession(sid, { op: "close", args: { transfer: true } }, (error) => {
				if (!error || error.code === "session_offline") resolve(undefined);
				else if (error.code === "forbidden")
					resolve({
						code: "forbidden",
						message:
							"Moved, but the session here runs an older phi that cannot be closed remotely: quit it on this computer.",
					});
				else resolve(error);
			});
		});
	}

	/** `session.transfer.cancel { sessionId, transferId? }`: stop it, the session stays here. Always acks ok. */
	private cancelTransfer(client: AppClient, re: string, f: Record<string, unknown>): void {
		const sid = str(f.sessionId);
		if (!sid) {
			this.fail(client, "session.transfer.cancel", re, { code: "bad_request", message: "sessionId is required" });
			return;
		}
		const transfer = this.transfers.get(sid);
		const transferId = str(f.transferId);
		if (transfer && (!transferId || transfer.id === transferId) && transfer.stage !== "closing") {
			this.log(`transfer ${transfer.id} cancelled`);
			transfer.abort.abort();
			this.flushProgressLine(transfer);
			this.sendProgress(transfer, {
				phase: transfer.phase,
				status: "failed",
				code: "cancelled",
				detail: "Transfer cancelled; the session stays here.",
			});
			this.endTransfer(transfer);
		}
		this.sendAck(client, re);
	}

	private transferRecords(): Record<string, { device: string; host?: string; at: number }> {
		if (!this.transferredTo) {
			const stored = readJsonFile<Record<string, unknown>>(this.opts.transfersPath ?? transfersJsonPath());
			const records: Record<string, { device: string; host?: string; at: number }> = {};
			if (isObject(stored)) {
				for (const [sid, value] of Object.entries(stored)) {
					if (isObject(value) && typeof value.device === "string" && typeof value.at === "number") {
						records[sid] = {
							device: value.device,
							...(typeof value.host === "string" ? { host: value.host } : {}),
							at: value.at,
						};
					}
				}
			}
			this.transferredTo = records;
		}
		return this.transferredTo;
	}

	private recordTransferred(sid: string, record: { device: string; host?: string; at: number }): void {
		const records = this.transferRecords();
		delete records[sid];
		records[sid] = record;
		const ids = Object.keys(records);
		for (const old of ids.slice(0, Math.max(0, ids.length - MAX_TRANSFER_RECORDS))) delete records[old];
		this.saveTransferRecords();
	}

	/** The session continues here again (it registered or was resumed): no longer "moved". */
	private clearTransferred(sid: string): void {
		const records = this.transferRecords();
		if (!(sid in records)) return;
		delete records[sid];
		this.saveTransferRecords();
	}

	private saveTransferRecords(): void {
		try {
			writeJsonFile(this.opts.transfersPath ?? transfersJsonPath(), this.transferRecords());
		} catch (error) {
			this.log(`could not save transfers.json: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private closeSession(client: AppClient, re: string, f: Record<string, unknown>): void {
		const t = "session.close";
		const sid = this.requireSession(client, t, re, f);
		if (!sid) return;
		const entry = this.sessions.get(sid) as SessionEntry;
		if (entry.summary.kind === "headless") {
			this.closeHeadless(sid, entry, {}, (error) => this.sendAck(client, re, error));
			return;
		}
		const record = entry.summary.kind === "interactive" ? this.forcaRecordOf(entry) : undefined;
		if (record) {
			this.closeForca(sid, entry, record, (error) => this.sendAck(client, re, error));
			return;
		}
		this.fail(client, t, re, {
			code: "forbidden",
			message: "only headless sessions can be closed remotely",
		});
	}

	/**
	 * End an interactive session this hub started in a FORCA tab: the session exits as `/quit` does
	 * (close op with `hub: true`), then its tab is closed once phi is gone (at most FORCA_CLOSE_WAIT_MS),
	 * and the record is dropped. `done` runs once, after the session answered.
	 */
	private closeForca(
		sid: string,
		entry: SessionEntry,
		record: ForcaSessionRecord,
		done: (error?: RemoteError) => void,
	): void {
		const conn = entry.conn;
		this.requestSession(sid, { op: "close", args: { hub: true } }, (error) => {
			// Disconnected or silent: the tab is closed all the same, which ends what is left of it.
			if (error && error.code !== "session_offline") {
				done(error);
				return;
			}
			this.forcaSessions.delete(record.spawnId);
			done();
			void this.closeForcaTab(record, conn);
		});
	}

	private async closeForcaTab(record: ForcaSessionRecord, conn: SessionConn): Promise<void> {
		// phi saves its session while it shuts down; the tab (and the shell phi returns to) goes after.
		await socketClosed(conn.socket, FORCA_CLOSE_WAIT_MS);
		try {
			const result = (await this.forca?.closeTerminal(record.handle)) ?? { ok: false, detail: "FORCA is off" };
			this.log(
				result.ok
					? `closed FORCA tab ${record.handle} (session ${record.sessionId ?? "?"})`
					: `could not close FORCA tab ${record.handle}: ${result.detail}`,
			);
		} catch (error) {
			this.log(
				`could not close FORCA tab ${record.handle}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * A FORCA session's connection closed. A hub restart is not seen here; a process that exited (`/quit`
	 * in the tab) is: once it is gone and nothing re-registered with its spawn id, its record is dropped.
	 */
	private forgetForcaIfGone(spawnId: string): void {
		const timer = setTimeout(() => {
			if (this.stopping) return;
			const record = this.forcaSessions.get(spawnId);
			if (!record || record.pid === undefined) return;
			for (const conn of this.sessionConns) {
				if (conn.forcaSpawnId === spawnId && !conn.socket.destroyed) return;
			}
			if (!isProcessAlive(record.pid)) this.forcaSessions.delete(spawnId);
		}, FORCA_EXIT_CHECK_MS);
		timer.unref?.();
	}

	/** Ask a headless session to close, then end its process; `done` runs once. */
	private closeHeadless(
		sid: string,
		entry: SessionEntry,
		args: { overseer?: string; transfer?: true },
		done: (error?: RemoteError) => void,
	): void {
		const child = entry.conn.headless ?? this.headless.bySessionId(sid);
		this.requestSession(sid, { op: "close", args }, (error) => {
			if (child) {
				void this.headless.end(child);
				done();
			} else if (error && error.code !== "session_offline") {
				done(error);
			} else {
				done();
			}
		});
	}

	// ----------------------------------------------------------------------------------------
	// Local socket: sessions and control clients
	// ----------------------------------------------------------------------------------------

	private onIpcConnection(socket: Socket): void {
		socket.on("error", () => {});
		let kind: "unknown" | "session" | "ctl" | "rejected" = "unknown";
		const conn: SessionConn = { socket, pending: new Map(), children: new Set() };
		const onMessage = (msg: unknown): void => {
			try {
				handle(msg);
			} catch (error) {
				// A local peer sent something the hub cannot handle: drop that peer, keep the hub.
				this.log(`dropping local connection: ${error instanceof Error ? error.message : String(error)}`);
				socket.destroy();
			}
		};
		const handle = (msg: unknown): void => {
			if (!isObject(msg)) return;
			if (kind === "unknown") {
				if (msg.t === "register") {
					kind = "session";
					this.sessionConns.add(conn);
					this.handleRegister(conn, msg);
				} else if (msg.t === "ctl") {
					kind = "ctl";
					this.ctlSockets.add(socket);
					void this.handleCtl(socket, msg as unknown as ControlToHub);
				} else {
					kind = "rejected";
					this.writeSession(conn, { t: "bye", reason: "expected register or ctl" });
					socket.end();
				}
				return;
			}
			if (kind === "rejected") return;
			if (kind === "ctl") {
				if (msg.t === "ctl") void this.handleCtl(socket, msg as unknown as ControlToHub);
				return;
			}
			this.handleSessionMessage(conn, msg);
		};
		attachNdjsonReader(socket, onMessage, undefined, { onOverflow: () => socket.destroy() });
		socket.on("close", () => {
			this.ctlSockets.delete(socket);
			if (kind !== "session") return;
			this.sessionConns.delete(conn);
			this.failPending(conn, "session disconnected");
			if (conn.sessionId) this.removeSession(conn.sessionId, conn);
			for (const childId of [...conn.children]) this.removeSession(childId, conn);
			if (conn.forcaSpawnId) this.forgetForcaIfGone(conn.forcaSpawnId);
		});
	}

	private writeSession(conn: SessionConn, frame: HubToSession): void {
		if (!conn.socket.destroyed) conn.socket.write(ndjson(frame));
	}

	private failPending(conn: SessionConn, message: string): void {
		const pending = [...conn.pending.values()];
		conn.pending.clear();
		for (const p of pending) {
			clearTimeout(p.timer);
			p.callback({ code: "session_offline", message }, undefined);
		}
	}

	/** Send `op` to the session's owner; `callback` runs exactly once (reply, timeout, or disconnect). */
	private requestSession(
		sessionId: string,
		op: SessionOp,
		callback: (error: RemoteError | undefined, data: SessionOpReplyData | undefined) => void,
	): void {
		const entry = this.sessions.get(sessionId);
		if (!entry || entry.conn.socket.destroyed) {
			callback({ code: "session_offline", message: `session ${sessionId} is not connected` }, undefined);
			return;
		}
		const conn = entry.conn;
		// A subagent session is served by its parent's connection: name the target.
		const target = entry.summary.kind === "subagent" ? { sessionId } : {};
		const id = `h${++this.reqSeq}`;
		const timeoutMs = this.opts.requestTimeoutMs ?? 15_000;
		const timer = setTimeout(() => {
			if (!conn.pending.delete(id)) return;
			callback(
				{ code: "session_offline", message: `session did not answer within ${timeoutMs / 1000}s` },
				undefined,
			);
		}, timeoutMs);
		conn.pending.set(id, { callback, timer });
		this.writeSession(conn, { t: "req", id, ...target, ...op } as HubToSession);
	}

	private handleRegister(conn: SessionConn, msg: Record<string, unknown>): void {
		if (msg.v !== 1) {
			this.writeSession(conn, { t: "bye", reason: `unsupported wire version ${String(msg.v)}; expected 1` });
			conn.socket.end();
			return;
		}
		const spawnId = str(msg.spawnId);
		if (spawnId && !conn.headless) {
			const child = this.headless.get(spawnId);
			if (child) conn.headless = child;
			// A FORCA tab this hub started (now, or before a restart: its record survives).
			else if (this.pendingSpawns.get(spawnId)?.forca || this.forcaSessions.get(spawnId)) {
				conn.forcaSpawnId = spawnId;
			}
		}
		const summary = this.normalizeSummary(msg.session, conn);
		if (!summary) {
			this.writeSession(conn, { t: "bye", reason: "register requires session.sessionId" });
			conn.socket.end();
			return;
		}
		if (!conn.headless) {
			const byPid = this.headless.byPid(summary.pid);
			if (byPid) {
				conn.headless = byPid;
				summary.kind = "headless";
			}
		}
		this.adoptSession(conn, summary);
		this.writeSession(conn, { t: "registered", hubId: this.hubId, features: [REMOTE_FEATURE_INLINE] });
		if (summary.kind !== "subagent") this.clearTransferred(summary.sessionId);

		if (spawnId) {
			const pending = this.pendingSpawns.get(spawnId);
			if (pending) {
				this.pendingSpawns.delete(spawnId);
				clearTimeout(pending.timer);
				this.forgetResume(pending);
				if (pending.resumeOf && pending.resumeOf !== summary.sessionId) {
					this.log(`resume of ${pending.resumeOf} registered as ${summary.sessionId}`);
				}
				// The tab's shell has exec'd phi by now.
				if (pending.forca) removeForcaLauncher(pending.forca.launcher);
				const pid = pending.child?.pid ?? (summary.pid || undefined);
				this.settleWaiters(pending.waiters, undefined, {
					sessionId: summary.sessionId,
					...(pending.ackCwd ? { ackCwd: pending.ackCwd } : {}),
					cwd: pending.ackCwd?.cwd ?? pending.cwd,
					...(pid !== undefined ? { pid } : {}),
				});
				if (pending.prompts.length > 0) this.promptSession(summary.sessionId, pending.prompts);
			}
		}
	}

	/**
	 * Make `summary` the session owned by `conn`. A new id on a connection that already owned one
	 * (/new, resume, fork) is remove(old) + add(new).
	 */
	private adoptSession(conn: SessionConn, summary: SessionSummary): void {
		const id = summary.sessionId;
		if (conn.sessionId && conn.sessionId !== id) this.replaceSession(conn.sessionId, id, conn);
		if (conn.headless) conn.headless.sessionId = id;
		if (conn.forcaSpawnId) this.forcaSessions.registered(conn.forcaSpawnId, id, summary.pid || undefined);
		const existing = this.sessions.get(id);
		if (existing && existing.conn === conn) {
			this.updateSummary(existing, summary);
			return;
		}
		if (existing) {
			// Another connection claims the same session (e.g. a reconnect raced the old socket's
			// close). The newest registration wins; the old connection no longer owns it.
			if (existing.upsertTimer) clearTimeout(existing.upsertTimer);
			if (existing.pushTimer) clearTimeout(existing.pushTimer);
			if (existing.questionTimer) clearTimeout(existing.questionTimer);
			if (existing.conn.sessionId === id) existing.conn.sessionId = undefined;
		}
		conn.sessionId = id;
		const entry: SessionEntry = {
			conn,
			summary,
			status: summary.status,
			lastUpsertAt: Date.now(),
			// Already asked when it (re)registered (a hub restart): pushed before, not again.
			askedIds: new Set(summary.questions?.map((question) => question.id)),
		};
		this.sessions.set(id, entry);
		if (!existing) this.log(`session ${id} registered (${summary.kind}, ${summary.cwd})`);
		this.publish(entry);
		if (summary.overseer) this.syncOverseer(summary.overseer.sessionId);
		// A resume waiting out the startup grace: the session is live after all.
		const resume = this.resumes.get(id);
		if (resume && !resume.spawnId) resume.wake?.();
	}

	/**
	 * The process behind `conn` switched sessions (/new, /resume, /fork): subscribers of the old id
	 * get a `reset` naming its successor, then everyone gets the removal with the same pointer.
	 */
	private replaceSession(oldId: string, newId: string, conn: SessionConn): void {
		const entry = this.sessions.get(oldId);
		if (!entry || entry.conn !== conn) return;
		const frame = JSON.stringify({
			t: "session.event",
			sessionId: oldId,
			event: { type: "reset", replacedBy: newId },
		} satisfies HubFrame);
		for (const client of this.clients) {
			if (client.deviceId && client.subs.has(oldId)) client.ws.send(frame);
		}
		this.removeSession(oldId, conn, newId);
	}

	private removeSession(sessionId: string, conn: SessionConn, replacedBy?: string): void {
		const entry = this.sessions.get(sessionId);
		if (!entry || entry.conn !== conn) return;
		const isChild = entry.summary.kind === "subagent";
		if (isChild) conn.children.delete(sessionId);
		else {
			// A session's subagent threads end with it (never "replaced": the new session has its own).
			for (const childId of [...conn.children]) {
				if (this.sessions.get(childId)?.summary.parentSessionId === sessionId) this.removeSession(childId, conn);
			}
		}
		if (entry.upsertTimer) clearTimeout(entry.upsertTimer);
		if (entry.pushTimer) clearTimeout(entry.pushTimer);
		if (entry.questionTimer) clearTimeout(entry.questionTimer);
		this.sessions.delete(sessionId);
		for (const client of this.clients) client.subs.delete(sessionId);
		if (!isChild) this.log(`session ${sessionId} removed${replacedBy ? ` (replaced by ${replacedBy})` : ""}`);
		this.broadcastSession(entry.summary, {
			t: "session.remove",
			sessionId,
			...(replacedBy && !isChild ? { replacedBy } : {}),
		});
		if (entry.summary.overseer) this.syncOverseer(entry.summary.overseer.sessionId);
	}

	/** `child.upsert`: a subagent session served by `conn`, under the session `conn` registered. */
	private upsertChild(conn: SessionConn, value: unknown): void {
		const parentId = conn.sessionId;
		if (!parentId || !isObject(value) || !isObject(value.subagent)) return;
		const parent = this.sessions.get(parentId);
		if (!parent || parent.conn !== conn) return;
		const childId = str(value.sessionId);
		// Child ids are derived from the parent's, so one connection can never claim another's.
		if (!childId || !childId.startsWith(`${parentId}~sa~`) || childId.length > 512) return;
		const summary = this.normalizeSummary(value, conn);
		if (!summary) return;
		summary.kind = "subagent";
		summary.parentSessionId = parentId;
		summary.subagent = value.subagent as unknown as SessionSummary["subagent"];
		delete summary.subagents;
		delete summary.commandsVersion;
		delete summary.draftSync;
		const existing = this.sessions.get(childId);
		if (existing && existing.conn === conn) {
			this.updateSummary(existing, summary);
			return;
		}
		if (existing) {
			// A stale connection still lists it; the newest one wins.
			if (existing.upsertTimer) clearTimeout(existing.upsertTimer);
			existing.conn.children.delete(childId);
		} else if (conn.children.size >= MAX_CHILDREN_PER_SESSION) {
			return;
		}
		conn.children.add(childId);
		const entry: SessionEntry = { conn, summary, status: summary.status, lastUpsertAt: Date.now() };
		this.sessions.set(childId, entry);
		this.broadcastSession(summary, { t: "session.upsert", session: summary });
	}

	private handleSessionMessage(conn: SessionConn, msg: Record<string, unknown>): void {
		switch (msg.t) {
			case "register":
				this.handleRegister(conn, msg);
				return;
			case "upsert": {
				const summary = this.normalizeSummary(msg.session, conn);
				if (!summary || !conn.sessionId) return;
				if (summary.sessionId !== conn.sessionId) {
					// Lenient: an upsert under a new id is treated like a re-register.
					this.adoptSession(conn, summary);
					return;
				}
				const entry = this.sessions.get(summary.sessionId);
				if (entry && entry.conn === conn) this.updateSummary(entry, summary);
				return;
			}
			case "child.upsert":
				this.upsertChild(conn, msg.session);
				return;
			case "child.remove": {
				const sid = str(msg.sessionId);
				if (sid && conn.children.has(sid)) this.removeSession(sid, conn);
				return;
			}
			case "event": {
				const sid = str(msg.sessionId);
				const entry = sid ? this.sessions.get(sid) : undefined;
				if (!sid || !entry || entry.conn !== conn || !isObject(msg.event)) return;
				this.onSessionEvent(entry, msg.event as unknown as LiveEvent);
				return;
			}
			case "reply": {
				const re = str(msg.re);
				const pending = re ? conn.pending.get(re) : undefined;
				if (!re || !pending) return;
				conn.pending.delete(re);
				clearTimeout(pending.timer);
				if (msg.ok === true) {
					pending.callback(undefined, msg.data as SessionOpReplyData | undefined);
				} else {
					const error = isObject(msg.error) ? msg.error : {};
					pending.callback(
						{
							code: (str(error.code) as RemoteErrorCode | undefined) ?? "internal",
							message: str(error.message) ?? "session reported an error",
						},
						undefined,
					);
				}
				return;
			}
			default:
				return;
		}
	}

	private normalizeSummary(value: unknown, conn: SessionConn): SessionSummary | undefined {
		if (!isObject(value)) return undefined;
		const sessionId = str(value.sessionId);
		if (!sessionId) return undefined;
		const cwd = str(value.cwd) ?? "";
		const now = Date.now();
		const summary = { ...value } as unknown as SessionSummary;
		summary.sessionId = sessionId;
		summary.cwd = cwd;
		summary.name = str(value.name) || basename(cwd) || sessionId.slice(0, 8);
		summary.host = str(value.host) ?? this.hostname;
		summary.pid = typeof value.pid === "number" ? value.pid : 0;
		summary.kind = conn.headless ? "headless" : value.kind === "headless" ? "headless" : "interactive";
		// Only `child.upsert` makes subagent sessions (it sets these after normalizing).
		delete summary.parentSessionId;
		delete summary.subagent;
		summary.status = value.status === "working" ? "working" : "idle";
		summary.startedAt = typeof value.startedAt === "number" ? value.startedAt : now;
		summary.lastActivityAt = typeof value.lastActivityAt === "number" ? value.lastActivityAt : now;
		// Optional fields the hub itself reads (push text, sorting) must have their declared types.
		if (summary.lastText !== undefined && typeof summary.lastText !== "string") delete summary.lastText;
		if (summary.thinkingLevel !== undefined && typeof summary.thinkingLevel !== "string")
			delete summary.thinkingLevel;
		if (summary.activity !== undefined && !isObject(summary.activity)) delete summary.activity;
		if (summary.model !== undefined && !isObject(summary.model)) delete summary.model;
		if (summary.usage !== undefined && !isObject(summary.usage)) delete summary.usage;
		if (summary.commandsVersion !== undefined && typeof summary.commandsVersion !== "string")
			delete summary.commandsVersion;
		if (summary.subagents !== undefined && !isObject(summary.subagents)) delete summary.subagents;
		if (summary.queue !== undefined) {
			const queue = sanitizeQueue(summary.queue);
			if (queue) summary.queue = queue;
			else delete summary.queue;
		}
		if (summary.tmux !== undefined && (!isObject(summary.tmux) || typeof summary.tmux.session !== "string"))
			delete summary.tmux;
		else if (
			summary.tmux !== undefined &&
			summary.tmux.socket !== undefined &&
			typeof summary.tmux.socket !== "string"
		)
			delete summary.tmux.socket;
		// Overseer fields are the hub's to compute (registry + live threads), never a session's to claim.
		delete summary.isOverseer;
		delete summary.threadCounts;
		// So is `closable` (see `present`). `fast`: exactly `true` or absent.
		delete summary.closable;
		if (summary.fast !== true) delete summary.fast;
		// `named`: exactly `true` (the name is an explicit session_info name) or absent.
		if (summary.named !== true) delete summary.named;
		// Overseer threads (sessions.list for the control wire): well-formed or absent.
		const overseer = overseerLink(value.overseer);
		if (overseer) summary.overseer = overseer;
		else delete summary.overseer;
		if (summary.lastError !== undefined) {
			const lastError = oneLine(summary.lastError, 200);
			if (lastError) summary.lastError = lastError;
			else delete summary.lastError;
		}
		// The `waiting_on` board: forwarded as-is when well-formed (an array), else dropped.
		const waits = sanitizeWaits(value.waits);
		if (waits) summary.waits = waits;
		else delete summary.waits;
		// Pending questions (feature `questions`): well-formed entries only, else absent.
		const questions = sanitizeQuestions(value.questions);
		if (questions) summary.questions = questions;
		else delete summary.questions;
		// Draft sync: interactive terminal sessions only.
		if (value.draftSync !== true || summary.kind !== "interactive") delete summary.draftSync;
		return summary;
	}

	private updateSummary(entry: SessionEntry, summary: SessionSummary): void {
		const before = entry.summary.overseer?.sessionId;
		entry.summary = summary;
		this.setStatus(entry, summary.status);
		this.noteQuestions(entry);
		this.queueUpsert(entry);
		if (before && before !== summary.overseer?.sessionId) this.syncOverseer(before);
		if (summary.overseer) this.syncOverseer(summary.overseer.sessionId);
	}

	/** Fan out the entry's current summary, at most once per throttle window per session. */
	private queueUpsert(entry: SessionEntry): void {
		if (entry.upsertTimer) return; // trailing send already scheduled; it reads the latest summary
		const throttle = this.opts.upsertThrottleMs ?? 500;
		const wait = entry.lastUpsertAt + throttle - Date.now();
		const fire = () => {
			entry.upsertTimer = undefined;
			if (this.sessions.get(entry.summary.sessionId) !== entry) return;
			entry.lastUpsertAt = Date.now();
			this.publish(entry);
		};
		if (wait <= 0) fire();
		else entry.upsertTimer = setTimeout(fire, wait);
	}

	private onSessionEvent(entry: SessionEntry, event: LiveEvent): void {
		if (event.type === "state" && isObject(event.state)) {
			const status: SessionStatus = event.state.status === "working" ? "working" : "idle";
			const activity = event.state.activity;
			const changed =
				entry.summary.status !== status ||
				JSON.stringify(entry.summary.activity ?? null) !== JSON.stringify(activity ?? null);
			if (changed) {
				entry.summary = { ...entry.summary, status, activity, lastActivityAt: Date.now() };
				if (!activity) delete entry.summary.activity;
				this.queueUpsert(entry);
				if (entry.summary.overseer) this.syncOverseer(entry.summary.overseer.sessionId);
			}
			// The board rides on state events too; keep the summary in step (no activity bump).
			const waits = sanitizeWaits(event.state.waits);
			if (waits && JSON.stringify(waits) !== JSON.stringify(entry.summary.waits ?? null)) {
				entry.summary = { ...entry.summary, waits };
				this.queueUpsert(entry);
			}
			const queue = sanitizeQueue(event.state.queue);
			if (queue && JSON.stringify(queue) !== JSON.stringify(entry.summary.queue ?? null)) {
				entry.summary = { ...entry.summary, queue };
				this.queueUpsert(entry);
			}
			const questions = sanitizeQuestions(event.state.questions);
			if (questions && JSON.stringify(questions) !== JSON.stringify(entry.summary.questions ?? null)) {
				entry.summary = { ...entry.summary, questions };
				this.queueUpsert(entry);
				this.noteQuestions(entry);
			}
			this.setStatus(entry, status);
		} else if (event.type === "item.upsert" && isObject(event.item) && isAgentChannelItem(event.item)) {
			// Agent traffic as an older session renders it (another agent's prompt as a user item).
			return;
		} else if (event.type === "item.upsert" && isObject(event.item) && event.item.kind === "assistant") {
			const item = event.item as Record<string, unknown>;
			entry.lastAssistant = { text: str(item.text) ?? "", error: str(item.error) };
		} else if (event.type === "inline.frame" || event.type === "inline.end") {
			this.onInlineEvent(entry, event);
			return;
		} else if (event.type === "draft") {
			this.onDraftEvent(entry, event.draft);
			return;
		}
		const sid = entry.summary.sessionId;
		const frame = JSON.stringify({ t: "session.event", sessionId: sid, event } satisfies HubFrame);
		for (const client of this.clients) {
			if (client.deviceId && client.subs.get(sid) === "active") client.ws.send(frame);
		}
	}

	// ----------------------------------------------------------------------------------------
	// Inline displays (docs/remote-protocol.md, "Inline displays")
	// ----------------------------------------------------------------------------------------

	/**
	 * A session's running inline display drew (`inline.frame`, usually its whole screen) or ended. The hub keeps
	 * the screen, sends apps with `inline` only the rows that changed (a whole screen when the size changed),
	 * numbers the frames per display (`seq`), and never sends a frame over INLINE_MAX_FRAME_BYTES: colors are
	 * stripped first, then the frame is skipped and the next one is whole.
	 */
	private onInlineEvent(entry: SessionEntry, event: LiveEvent): void {
		const sid = entry.summary.sessionId;
		const toolCallId = isObject(event) ? str((event as Record<string, unknown>).toolCallId) : undefined;
		if (!toolCallId || toolCallId.length > 256) return;
		if (event.type === "inline.end") {
			if (!entry.inline?.delete(toolCallId)) return;
			if (entry.inline.size === 0) entry.inline = undefined;
			this.sendInline(sid, { type: "inline.end", toolCallId });
			return;
		}
		if (event.type !== "inline.frame") return;
		const next = parseInlineFrame(event);
		if (!next) return;
		const screens = entry.inline ?? new Map<string, InlineScreen>();
		const previous = screens.get(toolCallId);
		if (!previous && screens.size >= MAX_INLINE_PER_SESSION) return;
		const resized = !previous || previous.cols !== next.cols || previous.rows !== next.rows;
		const base = resized || next.full ? new Array<string>(next.rows).fill("") : [...(previous?.lines ?? [])];
		for (const [row, text] of next.lines) base[row] = text;
		const screen: InlineScreen = {
			cols: next.cols,
			rows: next.rows,
			lines: base,
			...(next.title ? { title: next.title } : {}),
			...(next.interactive ? { interactive: true } : {}),
			sizing: next.sizing,
			...(next.cursor ? { cursor: next.cursor } : {}),
			seq: previous?.seq ?? 0,
		};
		screens.set(toolCallId, screen);
		entry.inline = screens;
		const whole = resized || previous?.stale === true;
		const changed: [number, string][] = [];
		for (let row = 0; row < screen.rows; row++) {
			if (whole || previous?.lines[row] !== screen.lines[row]) changed.push([row, screen.lines[row]]);
		}
		const sameMeta =
			!whole &&
			previous?.title === screen.title &&
			previous?.interactive === screen.interactive &&
			previous?.sizing === screen.sizing &&
			JSON.stringify(previous?.cursor ?? null) === JSON.stringify(screen.cursor ?? null);
		if (changed.length === 0 && sameMeta) return;
		screen.seq += 1;
		const frame = inlineFrameOf(toolCallId, screen, changed, whole);
		if (!frame) {
			screen.stale = true;
			return;
		}
		this.sendInline(sid, frame);
	}

	/** An inline event to every app subscribed to `sid` that understands `inline`. */
	private sendInline(sid: string, event: LiveEvent): void {
		const frame = JSON.stringify({ t: "session.event", sessionId: sid, event } satisfies HubFrame);
		for (const client of this.clients) {
			if (client.deviceId && client.subs.get(sid) === "active" && client.features.has(REMOTE_FEATURE_INLINE)) {
				client.ws.send(frame);
			}
		}
	}

	private sendInlineKeyframe(client: AppClient, sid: string, toolCallId: string, screen: InlineScreen): void {
		const rows = screen.lines.map((line, row): [number, string] => [row, line]);
		const event = inlineFrameOf(toolCallId, screen, rows, true);
		if (event) this.send(client, { t: "session.event", sessionId: sid, event });
	}

	/**
	 * `session.inline.input`: keys (`data`), a new size (`cols` + `rows`, phone-sized displays only) or a whole
	 * screen again (`refresh`) for a running inline display.
	 */
	private inlineInput(client: AppClient, t: string, re: string, f: Record<string, unknown>): void {
		const sid = this.requireSession(client, t, re, f);
		if (!sid) return;
		const toolCallId = str(f.toolCallId);
		if (!toolCallId || toolCallId.length > 256) {
			this.fail(client, t, re, { code: "bad_request", message: "toolCallId is required" });
			return;
		}
		const args: InlineInputArgs = { toolCallId };
		if (f.data !== undefined) {
			if (typeof f.data !== "string" || f.data.length === 0 || f.data.length > INLINE_MAX_INPUT) {
				this.fail(client, t, re, {
					code: "bad_request",
					message: `data must be a non-empty string of at most ${INLINE_MAX_INPUT} characters`,
				});
				return;
			}
			args.data = f.data;
		}
		if (f.cols !== undefined || f.rows !== undefined) {
			const cols = f.cols;
			const rows = f.rows;
			if (
				!Number.isInteger(cols) ||
				!Number.isInteger(rows) ||
				(cols as number) < INLINE_MIN_COLUMNS ||
				(cols as number) > INLINE_MAX_COLUMNS ||
				(rows as number) < INLINE_MIN_ROWS ||
				(rows as number) > INLINE_MAX_ROWS
			) {
				this.fail(client, t, re, {
					code: "bad_request",
					message: `cols and rows must be integers in ${INLINE_MIN_COLUMNS}..${INLINE_MAX_COLUMNS} and ${INLINE_MIN_ROWS}..${INLINE_MAX_ROWS}`,
				});
				return;
			}
			args.cols = cols as number;
			args.rows = rows as number;
		}
		const refresh = f.refresh === true;
		if (args.data === undefined && args.cols === undefined && !refresh) {
			this.fail(client, t, re, { code: "bad_request", message: "data, cols and rows, or refresh is required" });
			return;
		}
		const screen = this.sessions.get(sid)?.inline?.get(toolCallId);
		if (!screen) {
			this.fail(client, t, re, { code: "not_found", message: `no running inline display ${toolCallId}` });
			return;
		}
		const keyframe = () => {
			const current = this.sessions.get(sid)?.inline?.get(toolCallId);
			if (refresh && current && client.subs.get(sid) === "active" && client.features.has(REMOTE_FEATURE_INLINE)) {
				this.sendInlineKeyframe(client, sid, toolCallId, current);
			}
		};
		if (args.data === undefined && args.cols === undefined) {
			this.sendAck(client, re);
			keyframe();
			return;
		}
		this.forward(client, t, re, sid, { op: "inline", args }, () => {
			this.sendAck(client, re);
			keyframe();
		});
	}

	// ----------------------------------------------------------------------------------------
	// Draft sync (docs/remote-protocol.md, "Draft sync")
	// ----------------------------------------------------------------------------------------

	/** The editor's draft changed: to the apps subscribed to the session only. Not activity: no upsert, no push. */
	private onDraftEvent(entry: SessionEntry, value: unknown): void {
		const draft = sanitizeDraft(value);
		if (!draft) return;
		entry.draft = draft;
		const sid = entry.summary.sessionId;
		const frame = JSON.stringify({
			t: "session.event",
			sessionId: sid,
			event: { type: "draft", draft },
		} satisfies HubFrame);
		for (const client of this.clients) {
			if (client.deviceId && client.subs.get(sid) === "active") client.ws.send(frame);
		}
	}

	/** `session.draft`: the phone's composer text for the terminal's editor, with this device's id. */
	private sessionDraft(client: AppClient, t: string, re: string, f: Record<string, unknown>): void {
		const sid = this.requireSession(client, t, re, f);
		if (!sid) return;
		const { text, baseRev, clientRev } = f;
		if (typeof text !== "string" || text.length > DRAFT_MAX_CHARS || !isRevision(baseRev) || !isRevision(clientRev)) {
			this.fail(client, t, re, {
				code: "bad_request",
				message: `text (at most ${DRAFT_MAX_CHARS} characters), baseRev and clientRev (integers >= 0) are required`,
			});
			return;
		}
		const summary = this.sessions.get(sid)?.summary;
		if (summary?.draftSync !== true || summary.kind !== "interactive") {
			this.fail(client, t, re, { code: "bad_request", message: "this session does not sync its draft" });
			return;
		}
		const transferring = this.transferBlock(sid);
		if (transferring) {
			this.fail(client, t, re, transferring);
			return;
		}
		const args = { text, baseRev, clientRev, deviceId: client.deviceId as string };
		this.forward(client, t, re, sid, { op: "draft", args }, (data) => {
			const d = (isObject(data) ? data : {}) as Record<string, unknown>;
			const draft = sanitizeDraft(d.draft);
			if (!draft) {
				this.fail(client, t, re, { code: "internal", message: "the session answered without its draft" });
				return;
			}
			this.send(client, { t: "ack", re, ok: true, applied: d.applied === true, draft });
		});
	}

	// ----------------------------------------------------------------------------------------
	// Push notifications
	// ----------------------------------------------------------------------------------------

	private setStatus(entry: SessionEntry, status: SessionStatus): void {
		const previous = entry.status;
		entry.status = status;
		// Subagent threads never push: their parent's turn is what the user waits on. Overseer threads
		// do not either; `schedulePush` and the notify methods check that, since the link can come late.
		if (entry.summary.kind === "subagent") return;
		if (status === "working") {
			if (entry.pushTimer) clearTimeout(entry.pushTimer);
			entry.pushTimer = undefined;
			if (previous !== "working") {
				entry.abortRequested = false;
				// Working again: a held idle would have been debounced away anyway, and an earlier
				// send now's abort says nothing about this run's end.
				entry.sendNowIdleHeld = false;
				entry.sendNowAborted = false;
			}
			return;
		}
		if (previous !== "working") return;
		if (entry.abortRequested) {
			// An abort never pushes (the user just acted on this session).
			entry.abortRequested = false;
			return;
		}
		if ((entry.sendNowInFlight ?? 0) > 0) {
			// The send now reply decides (`settleSendNow`).
			entry.sendNowIdleHeld = true;
			return;
		}
		this.schedulePush(entry);
	}

	/**
	 * One in-flight `session.sendNow` answered (`aborted`: it aborted the run to resend the queue).
	 * Once none is left, an idle held meanwhile is dropped if it was such an abort's, else it pushes
	 * as it would have (the run really ended).
	 */
	private settleSendNow(entry: SessionEntry, aborted: boolean): void {
		entry.sendNowInFlight = Math.max(0, (entry.sendNowInFlight ?? 0) - 1);
		if (aborted) entry.sendNowAborted = true;
		if (entry.sendNowInFlight > 0) return;
		const held = entry.sendNowIdleHeld === true && entry.sendNowAborted !== true;
		entry.sendNowIdleHeld = false;
		entry.sendNowAborted = false;
		if (held && entry.status === "idle" && this.sessions.get(entry.summary.sessionId) === entry) {
			this.schedulePush(entry);
		}
	}

	private schedulePush(entry: SessionEntry): void {
		// Debounced: a session that immediately starts working again (queued follow-up, /loop, the
		// resend of a send now whose brief idle landed after its reply) should not buzz the phone, and
		// the final assistant item may land just after the state.
		if (entry.pushTimer) clearTimeout(entry.pushTimer);
		entry.pushTimer = undefined;
		if (!pushesToUser(entry.summary)) return;
		entry.pushTimer = setTimeout(() => {
			entry.pushTimer = undefined;
			if (this.sessions.get(entry.summary.sessionId) === entry && entry.status === "idle") {
				this.notifyIdle(entry).catch((error: unknown) =>
					this.log(`push failed: ${error instanceof Error ? error.message : String(error)}`),
				);
			}
		}, this.opts.pushDebounceMs ?? 1000);
	}

	/**
	 * A question the session had not asked before buzzes the phone ("needs your answer"), once per
	 * question id, after the push debounce if it is still waiting (answered in the terminal at once:
	 * no push). Subagent and overseer threads never push: an overseer thread's questions go to its
	 * overseer (its monitor wakes it with a `question` event, extensions/overseer/monitor.ts).
	 */
	private noteQuestions(entry: SessionEntry): void {
		const questions = entry.summary.questions;
		if (!questions || !pushesToUser(entry.summary)) return;
		const asked = entry.askedIds ?? new Set<string>();
		entry.askedIds = asked;
		const fresh = questions.filter((question) => !asked.has(question.id));
		if (fresh.length === 0) return;
		for (const question of fresh) asked.add(question.id);
		// Bounded: ids are never reused by a process, so forget the answered ones.
		const live = new Set(questions.map((question) => question.id));
		if (asked.size > 200) for (const id of asked) if (!live.has(id)) asked.delete(id);
		if (entry.questionTimer) clearTimeout(entry.questionTimer);
		entry.questionTimer = setTimeout(() => {
			entry.questionTimer = undefined;
			if (this.sessions.get(entry.summary.sessionId) !== entry) return;
			const waiting = (entry.summary.questions ?? []).filter((question) => fresh.some((f) => f.id === question.id));
			if (waiting.length === 0) return;
			this.notifyQuestion(entry, waiting[0]).catch((error: unknown) =>
				this.log(`push failed: ${error instanceof Error ? error.message : String(error)}`),
			);
		}, this.opts.pushDebounceMs ?? 1000);
	}

	private async notifyQuestion(entry: SessionEntry, question: PendingQuestion): Promise<void> {
		// Decided again now: the overseer link may have arrived after the question.
		if (!this.pushEnabled() || !pushesToUser(entry.summary)) return;
		const sessionId = entry.summary.sessionId;
		const first = question.questions[0];
		// What the phone's card leads with: a questionnaire's or confirm's title, else the question; a
		// confirm adds its message ("Delete feat/x? It has 3 unmerged commits.").
		const text =
			question.kind === "questionnaire" && question.questions.length > 1
				? `${question.title || first?.question || "Questions"} (${question.questions.length} questions)`
				: question.kind === "confirm" && question.title
					? [question.title, first?.question].filter(Boolean).join(" ")
					: question.title || first?.question || "A question";
		const name = oneLine(entry.summary.name, 80) || "phi";
		const alert: PushAlert = { title: `${name} needs your answer`, body: oneLine(text, 140) };
		const payload = { hubId: this.hubId, sessionId };
		for (const device of this.devices.list()) {
			const registration = device.push;
			if (!registration) continue;
			const focused = [...this.clients].some((c) => c.deviceId === device.id && c.focus === sessionId);
			if (focused) continue;
			const result = await this.pushSender(registration, alert, payload);
			if (result.drop) this.dropPush(device.id, registration.apnsToken, result.reason ?? String(result.status));
			else if (!result.ok) this.log(`push to ${device.id} failed: ${result.status ?? ""} ${result.reason ?? ""}`);
		}
	}

	private async notifyIdle(entry: SessionEntry): Promise<void> {
		if (!this.pushEnabled() || !pushesToUser(entry.summary)) return;
		const sessionId = entry.summary.sessionId;
		const last = entry.lastAssistant;
		if (last?.error === "aborted") return; // aborted (e.g. Esc in the terminal): never pushes
		const body = oneLine(last?.error || last?.text || entry.summary.lastText || "Finished", 140);
		const alert: PushAlert = { title: oneLine(entry.summary.name, 100) || "phi", body };
		const payload = { hubId: this.hubId, sessionId };
		for (const device of this.devices.list()) {
			const registration = device.push;
			if (!registration) continue;
			const focused = [...this.clients].some((c) => c.deviceId === device.id && c.focus === sessionId);
			if (focused) continue;
			const result = await this.pushSender(registration, alert, payload);
			if (result.drop) this.dropPush(device.id, registration.apnsToken, result.reason ?? String(result.status));
			else if (!result.ok) this.log(`push to ${device.id} failed: ${result.status ?? ""} ${result.reason ?? ""}`);
		}
	}

	private dropPush(deviceId: string, apnsToken: string, why: string): void {
		this.devices.update(deviceId, (d) => {
			if (d.push?.apnsToken === apnsToken) delete d.push;
		});
		this.log(`dropped push registration of ${deviceId} (${why})`);
	}

	async pushTest(deviceId?: string): Promise<PushTestResult> {
		return runPushTest(this.devices, this.pushSender, this.pushEnabled(), this.hubId, this.hostname, deviceId);
	}

	// ----------------------------------------------------------------------------------------
	// Local control (CLI, /remote)
	// ----------------------------------------------------------------------------------------

	private async handleCtl(socket: Socket, msg: ControlToHub): Promise<void> {
		const op = msg as unknown as { id?: unknown } & HubControlOp;
		const re = str(op.id) ?? "";
		let answered = false;
		const reply = (frame: HubToControl) => {
			// Session ops answer later (spawns, forwarded requests); exactly one reply per request.
			if (answered) return;
			answered = true;
			if (!socket.destroyed) socket.write(ndjson(frame));
		};
		const ok = (data?: unknown) => reply({ t: "ctl.reply", re, ok: true, ...(data !== undefined ? { data } : {}) });
		const err = (code: RemoteErrorCode, message: string) =>
			reply({ t: "ctl.reply", re, ok: false, error: { code, message } });
		const answer: CtlReply = { ok, fail: (error) => err(error.code, error.message) };
		try {
			switch (op.op) {
				case "sessions.list":
				case "session.spawn":
				case "session.prompt":
				case "session.message":
				case "session.abort":
				case "session.setModel":
				case "session.setThinking":
				case "session.setServiceTier":
				case "session.answer":
				case "session.close":
				case "session.snapshot":
				case "session.history":
				case "session.transcript":
				case "session.resume":
				case "overseer.board":
					return await this.handleCtlSession(op.op, op as unknown as Record<string, unknown>, answer);
				case "status":
					return ok(this.status());
				case "pair.create":
					return ok(await this.createPair());
				case "devices.list":
					return ok({ devices: this.deviceInfos() });
				case "devices.revoke":
					return this.revokeDevice(str(op.deviceId) ?? "") ? ok() : err("not_found", "no such device");
				case "push.test":
					return ok(await this.pushTest(str(op.deviceId)));
				case "relay.status":
					return this.relay ? ok(this.relay.status()) : err("not_found", "this hub runs without the relay");
				case "relay.reload":
					return this.relay ? ok(this.relay.reload()) : err("not_found", "this hub runs without the relay");
				case "shutdown":
					ok();
					this.log("hub stopping (shutdown requested over hub.sock)");
					setImmediate(() => (this.opts.onShutdownRequested ? this.opts.onShutdownRequested() : void this.stop()));
					return;
				default:
					return err("bad_request", `unknown control op: ${String((op as { op?: unknown }).op)}`);
			}
		} catch (error) {
			err("internal", error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * Session operations of the control wire (`CtlSessionOp`, docs/remote.md "Local control for
	 * agents"). Same code paths as the app's frames; the caller is this user (hub.sock is 0600), so it
	 * sees every session, subagent threads on request, and spawns without the allowed-roots check.
	 */
	private async handleCtlSession(op: string, f: Record<string, unknown>, reply: CtlReply): Promise<void> {
		const bad = (message: string) => reply.fail({ code: "bad_request", message });
		if (op === "sessions.list") {
			const all = f.subagents === true;
			const data: CtlSessionsData = {
				sessions: this.presentAll(this.sortedSummaries().filter((summary) => all || summary.kind !== "subagent")),
			};
			return reply.ok(data);
		}
		if (op === "overseer.board") {
			const board = await this.overseerBoard(f.sessionId);
			return "error" in board ? reply.fail(board.error) : reply.ok(board);
		}
		if (op === "session.spawn") return this.startSpawn(f, this.ctlWaiter(reply), true);
		if (op === "session.resume") return this.resume(f, this.ctlWaiter(reply), true);
		if (op === "session.transcript") {
			const page = await this.transcriptPage(f);
			if ("error" in page) return reply.fail(page.error);
			return reply.ok({ items: page.items, hasMore: page.hasMore });
		}

		// Everything else acts on one live session.
		const sid = str(f.sessionId);
		if (!sid) return bad("sessionId is required");
		const entry = this.sessions.get(sid);
		if (!entry) return reply.fail({ code: "not_found", message: `no live session ${sid}` });
		if (entry.summary.kind === "subagent" && SUBAGENT_UNSUPPORTED.has(op)) {
			return bad(`${op} is not available on a subagent session`);
		}
		const forward = (sessionOp: SessionOp, onOk: (data: SessionOpReplyData | undefined) => void) =>
			this.requestSession(sid, sessionOp, (error, data) => {
				if (error) reply.fail(error);
				else onOk(data);
			});
		switch (op) {
			case "session.prompt": {
				const text = f.text;
				const mode = f.mode === undefined || f.mode === null ? "auto" : f.mode;
				if (typeof text !== "string" || !text.trim()) return bad("text is required");
				if (mode !== "auto" && mode !== "steer" && mode !== "followUp") {
					return bad("mode must be auto, steer or followUp");
				}
				const transferring = this.transferBlock(sid);
				if (transferring) return reply.fail(transferring);
				return forward({ op: "prompt", args: { text, mode } }, () => reply.ok({}));
			}
			case "session.message": {
				// Agent-to-agent: the session's model gets it as a hidden custom message, never as user input.
				const text = f.text;
				const mode = f.mode === undefined || f.mode === null || f.mode === "auto" ? "steer" : f.mode;
				if (typeof text !== "string" || !text.trim()) return bad("text is required");
				if (mode !== "steer" && mode !== "followUp") return bad("mode must be auto, steer or followUp");
				if (f.from !== undefined && f.from !== null && typeof f.from !== "string") {
					return bad("from must be a string");
				}
				const from = typeof f.from === "string" ? oneLine(f.from, AGENT_MESSAGE_FROM_MAX) : "";
				const transferring = this.transferBlock(sid);
				if (transferring) return reply.fail(transferring);
				return forward({ op: "agentMessage", args: { text, mode, ...(from ? { from } : {}) } }, () => reply.ok({}));
			}
			case "session.abort":
				if (entry.status === "working") entry.abortRequested = true;
				return forward({ op: "abort", args: {} }, () => reply.ok({}));
			case "session.setModel": {
				const provider = str(f.provider);
				const modelId = str(f.modelId);
				if (!provider || !modelId) return bad("provider and modelId are required");
				return forward({ op: "setModel", args: { provider, modelId } }, () => reply.ok({}));
			}
			case "session.setThinking": {
				const level = str(f.level);
				if (!level) return bad("level is required");
				return forward({ op: "setThinking", args: { level } }, () => reply.ok({}));
			}
			case "session.setServiceTier": {
				if (!isRemoteServiceTier(f.tier)) return bad("tier must be default or fast");
				return forward({ op: "setServiceTier", args: { tier: f.tier } }, (data) =>
					reply.ok(serviceTierData(data) ?? {}),
				);
			}
			case "session.answer": {
				// An overseer answering its thread's question, exactly as the phone would.
				const args = answerArgs(f);
				if (!args) return bad("questionId is required; answers must be a list and cancel a boolean");
				return forward({ op: "answer", args }, () => reply.ok({}));
			}
			case "session.snapshot": {
				const limit = limitArg(f.limit);
				if (limit === null) return bad("limit must be a number >= 1");
				return forward({ op: "snapshot", args: { limit } }, (data) => {
					const d = (isObject(data) ? data : {}) as Record<string, unknown>;
					const current = this.sessions.get(sid) ?? entry;
					const snapshot: CtlSnapshotData = {
						items: visibleItems(d.items),
						hasMore: d.hasMore === true,
						state: isObject(d.state)
							? (d.state as unknown as CtlSnapshotData["state"])
							: {
									status: current.status,
									...(current.summary.activity ? { activity: current.summary.activity } : {}),
								},
						summary: this.present(current.summary),
					};
					reply.ok(snapshot);
				});
			}
			case "session.history": {
				const before = str(f.before);
				if (!before) return bad("before is required");
				const limit = limitArg(f.limit);
				if (limit === null) return bad("limit must be a number >= 1");
				return forward({ op: "history", args: { before, limit } }, (data) => {
					const d = (isObject(data) ? data : {}) as Record<string, unknown>;
					reply.ok({ items: visibleItems(d.items), hasMore: d.hasMore === true });
				});
			}
			case "session.close":
				return this.ctlClose(sid, entry, f.overseer, reply);
			default:
				return bad(`unknown control op: ${op}`);
		}
	}

	/**
	 * Control-wire `session.close`. A headless session closes as from the app. An interactive one
	 * closes only for its own overseer (`summary.overseer.sessionId === overseer`, checked here and
	 * again by the session against its environment); it then shuts itself down as `/quit` would.
	 */
	private ctlClose(sid: string, entry: SessionEntry, overseer: unknown, reply: CtlReply): void {
		const args = typeof overseer === "string" && overseer ? { overseer } : {};
		if (entry.summary.kind === "headless") {
			this.closeHeadless(sid, entry, args, (error) => (error ? reply.fail(error) : reply.ok({})));
			return;
		}
		if (!args.overseer || entry.summary.overseer?.sessionId !== args.overseer) {
			reply.fail({
				code: "forbidden",
				message: "an interactive session can be closed only by its own overseer",
			});
			return;
		}
		this.requestSession(sid, { op: "close", args }, (error) => {
			// Disconnected while asking: it is gone, which is what was asked.
			if (!error || (error.code === "session_offline" && entry.conn.socket.destroyed)) reply.ok({});
			else reply.fail(error);
		});
	}

	status(): HubStatus {
		return {
			hubId: this.hubId,
			name: this.hostname,
			pid: process.pid,
			version: this.version,
			port: this.port,
			binds: this.binds,
			urls: pairingUrls({
				port: this.port,
				binds: this.binds,
				magicDns: this.magicDnsCache?.name,
				explicitBinds: this.explicitBinds !== undefined,
			}),
			startedAt: this.startedAt,
			sessions: this.presentAll(this.sortedSummaries()),
			devices: this.deviceInfos(),
			apps: [...this.clients].filter((c) => c.deviceId).length,
			appConnections: this.appConnections(),
			push: this.pushEnabled(),
			allowRoots: this.allowRoots,
			history: this.history.stats(),
			...(this.relay ? { relay: this.relay.status() } : {}),
		};
	}

	private appConnections(): AppConnectionInfo[] {
		const out: AppConnectionInfo[] = [];
		for (const client of this.clients) {
			if (!client.deviceId) continue;
			out.push({
				conn: client.conn,
				deviceId: client.deviceId,
				name: client.deviceName ?? "",
				remote: client.peer.relay
					? (client.peer.relay.ip ?? "?")
					: formatAddr(client.ws.remoteAddress, client.ws.remotePort),
				local: client.peer.relay
					? `relay ${client.peer.relay.node}`
					: formatAddr(client.ws.localAddress, client.ws.localPort),
				connectedAt: client.acceptedAt,
				...(client.ws.lastPongAt !== undefined ? { lastPongAt: client.ws.lastPongAt } : {}),
				...(client.peer.relay ? { relayNode: client.peer.relay.node } : {}),
			});
		}
		return out;
	}

	async createPair(): Promise<PairInfo> {
		const { code, expiresAt } = this.pairCodes.create();
		const magicDns = await this.magicDns();
		const urls = pairingUrls({
			port: this.port,
			binds: this.binds,
			magicDns,
			explicitBinds: this.explicitBinds !== undefined,
		});
		const relay = this.relay?.phoneInfo();
		return {
			code,
			expiresAt,
			hubId: this.hubId,
			name: this.hostname,
			urls,
			link: relay
				? buildPairLinkV2({
						code,
						name: this.hostname,
						hubId: this.hubId,
						pk: relay.hubKey,
						rk: relay.phoneKey,
						relays: relay.urls,
						url: pairLinkTailscaleUrl(urls),
					})
				: buildPairLink({ code, name: this.hostname, hubId: this.hubId, urls }),
			...(relay ? { relay: { urls: relay.urls, person: relay.person } } : {}),
		};
	}

	// ----------------------------------------------------------------------------------------
	// Heliograph mail
	// ----------------------------------------------------------------------------------------

	/**
	 * Run one opened mail frame through the normal app handlers, as the device that sealed it would
	 * over a live connection (contract §6.2), and turn the handler's answer into the mail outcome:
	 * `delivered` with the session id, or `rejected` with the error code.
	 */
	private async executeMail(mail: OpenedMail): Promise<{ state: MailState; detail?: string }> {
		// Mail is pushed the moment the relay link comes up, which right after a hub (re)start is before
		// the sessions that outlived the old hub have re-registered: give a prompt's session the same
		// grace a resume gets, or it would be rejected `session_offline` while its session reconnects.
		const sid = mail.frame.t === "session.prompt" ? str(mail.frame.sessionId) : undefined;
		const graceEnd = this.startedAt + (this.opts.mailSessionGraceMs ?? RESUME_LIVE_GRACE_MS);
		while (sid && !this.stopping && !this.liveSession(sid) && Date.now() < graceEnd) {
			await new Promise((r) => setTimeout(r, 100));
		}
		return this.runMail(mail);
	}

	/** Remember a live prompt's clientId (bounded, for the longest a mail copy can live). */
	private noteLivePrompt(clientId: string, sessionId: string): void {
		const now = Date.now();
		this.livePromptIds.delete(clientId);
		this.livePromptIds.set(clientId, { sessionId, at: now });
		for (const [key, value] of this.livePromptIds) {
			if (this.livePromptIds.size <= LIVE_PROMPT_IDS_MAX && now - value.at <= LIVE_PROMPT_IDS_TTL_MS) break;
			this.livePromptIds.delete(key);
		}
	}

	private runMail(mail: OpenedMail): Promise<{ state: MailState; detail?: string }> {
		const t = String(mail.frame.t);
		const re = `mail:${mail.id}`;
		// The same prompt already came over a live connection (its ack was late): it is not run twice.
		const live = t === "session.prompt" ? this.livePromptIds.get(mail.id) : undefined;
		if (live) return Promise.resolve({ state: "delivered", detail: live.sessionId });
		const frame: Record<string, unknown> = { ...mail.frame, id: re };
		// The mail id is the app's clientId: the delivered prompt matches the phone's optimistic copy.
		if (t === "session.prompt" && frame.clientId === undefined) frame.clientId = mail.id;
		const device = this.devices.get(mail.deviceId);
		return new Promise((resolve) => {
			let settled = false;
			const finish = (outcome: { state: MailState; detail?: string }) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				socket.close();
				resolve(outcome);
			};
			const socket = new CaptureSocket((reply) => {
				if (reply.re !== re) return;
				if (reply.t === "ack" && reply.ok === true) {
					const sid = str(reply.sessionId) ?? (t === "session.prompt" ? str(frame.sessionId) : undefined);
					finish({ state: "delivered", ...(sid ? { detail: sid } : {}) });
					return;
				}
				if (reply.t === "ack" || reply.t === "error") {
					const error = (reply.t === "ack" ? reply.error : reply) as { code?: unknown } | undefined;
					let code = typeof error?.code === "string" ? error.code : "internal";
					// A prompt to a session that is not live: the phone's word for it.
					if (t === "session.prompt" && code === "not_found") code = "session_offline";
					finish({ state: "rejected", detail: code });
				}
			});
			const timer = setTimeout(() => finish({ state: "rejected", detail: "timeout" }), MAIL_EXEC_TIMEOUT_MS);
			timer.unref?.();
			const client: AppClient = {
				ws: socket,
				peer: { logKey: MAIL_PEER_KEY, from: "via relay mail", connected: "mail", relay: { node: "mail" } },
				conn: 0,
				acceptedAt: Date.now(),
				acceptedMono: performance.now(),
				deviceId: mail.deviceId,
				deviceName: device?.name ?? "",
				label: `${mail.deviceId} (mail)`,
				subs: new Map(),
				focus: null,
				// The phone that can see a subagent thread can prompt it.
				features: new Set([REMOTE_FEATURE_SUBAGENTS]),
			};
			if (this.stopping) {
				finish({ state: "rejected", detail: "hub_stopping" });
				return;
			}
			try {
				this.dispatch(client, t, re, frame);
			} catch (error) {
				finish({
					state: "rejected",
					detail: `internal: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		});
	}

	private async magicDns(): Promise<string | undefined> {
		const now = Date.now();
		if (this.magicDnsCache && now - this.magicDnsCache.at < MAGIC_DNS_CACHE_MS) return this.magicDnsCache.name;
		let name: string | undefined;
		try {
			name = await (this.opts.magicDnsLookup ?? lookupMagicDnsName)();
		} catch {
			name = undefined;
		}
		this.magicDnsCache = { at: now, name };
		return name;
	}

	deviceInfos(): DeviceInfo[] {
		const connected = new Set([...this.clients].map((c) => c.deviceId).filter(Boolean));
		return this.devices.list().map((d) => ({
			id: d.id,
			name: d.name,
			platform: d.platform,
			createdAt: d.createdAt,
			...(d.lastSeenAt !== undefined ? { lastSeenAt: d.lastSeenAt } : {}),
			push: Boolean(d.push),
			connected: connected.has(d.id),
		}));
	}

	revokeDevice(deviceId: string): boolean {
		if (!this.devices.remove(deviceId)) return false;
		for (const client of this.clients) {
			if (client.deviceId !== deviceId) continue;
			// Deauthorize first: nothing more is sent to or accepted from this socket, even during the
			// closing handshake. close() drops the TCP connection if the phone does not answer in 2 s.
			client.deviceId = undefined;
			client.subs.clear();
			client.focus = null;
			client.ws.close(CLOSE_UNAUTHORIZED, "device revoked");
		}
		this.log(`revoked device ${deviceId}`);
		return true;
	}
}

/** Send a test alert to one device or to every device with a push registration. */
export async function runPushTest(
	devices: DeviceStore,
	sender: PushSender,
	enabled: boolean,
	hubId: string,
	hostname: string,
	deviceId?: string,
): Promise<PushTestResult> {
	const targets = deviceId ? devices.list().filter((d) => d.id === deviceId) : devices.list().filter((d) => d.push);
	if (deviceId && targets.length === 0) throw new Error(`no such device: ${deviceId}`);
	const results: PushTestResult["results"] = [];
	for (const device of targets) {
		if (!enabled) {
			results.push({ deviceId: device.id, name: device.name, ok: false, reason: "APNs is not configured" });
			continue;
		}
		const registration = device.push;
		if (!registration) {
			results.push({ deviceId: device.id, name: device.name, ok: false, reason: "no push registration" });
			continue;
		}
		const result = await sender(
			registration,
			{ title: "phi remote", body: `Test notification from ${hostname}` },
			{ hubId },
		);
		if (result.drop) {
			devices.update(device.id, (d) => {
				if (d.push?.apnsToken === registration.apnsToken) delete d.push;
			});
		}
		results.push({
			deviceId: device.id,
			name: device.name,
			ok: result.ok,
			...(result.status !== undefined ? { status: result.status } : {}),
			...(result.reason ? { reason: result.drop ? `${result.reason} (registration dropped)` : result.reason } : {}),
		});
	}
	return { results };
}

/** `SessionSummary.overseer` as a session sent it: a non-empty `sessionId` and optional strings, else undefined. */
function overseerLink(value: unknown): SessionSummary["overseer"] {
	if (!isObject(value)) return undefined;
	const sessionId = oneLine(value.sessionId, 200);
	if (!sessionId) return undefined;
	const name = oneLine(value.name, 200);
	const thread = oneLine(value.thread, 200);
	return { sessionId, ...(name ? { name } : {}), ...(thread ? { thread } : {}) };
}

/**
 * A thread of an overseer: a (non-subagent) session whose `summary.overseer` names another session.
 * An overseer that is itself a thread counts, so this holds at any depth; a top-level overseer has
 * no link and does not.
 */
export function isOverseenThread(summary: SessionSummary): boolean {
	const overseer = summary.overseer?.sessionId;
	return !!overseer && overseer !== summary.sessionId && summary.kind !== "subagent";
}

/**
 * Whether the session's own idle and questions may push to the phone: only a top-level session
 * (a plain one or an overseer). Subagent threads report to their parent, overseer threads to their
 * overseer.
 */
function pushesToUser(summary: SessionSummary): boolean {
	return summary.kind !== "subagent" && !isOverseenThread(summary);
}

/**
 * `session.answer` arguments (app frame and control op), undefined when malformed. The session checks
 * the answers against the question (option labels, one vs. several).
 */
function answerArgs(
	f: Record<string, unknown>,
): { questionId: string; answers?: Array<QuestionAnswer | null>; cancel?: true } | undefined {
	const questionId = str(f.questionId);
	const answers = f.answers;
	if (
		!questionId ||
		(answers !== undefined && answers !== null && !Array.isArray(answers)) ||
		(f.cancel !== undefined && typeof f.cancel !== "boolean")
	) {
		return undefined;
	}
	return {
		questionId,
		...(Array.isArray(answers) ? { answers: answers.slice(0, MAX_QUESTIONS) as Array<QuestionAnswer | null> } : {}),
		...(f.cancel === true ? { cancel: true as const } : {}),
	};
}

/** Control-wire `env` (`session.spawn` / `session.resume`): absent, or an object filtered to thread variables. */
function ctlEnv(value: unknown): { env?: Record<string, string> } | { error: RemoteError } {
	if (value === undefined || value === null) return {};
	if (!isObject(value)) return { error: { code: "bad_request", message: "env must be an object of strings" } };
	const env = filterThreadEnv(value);
	return Object.keys(env).length > 0 ? { env } : {};
}

/** Single-line text without NUL, non-blank, at most `max` characters. */
function isLineText(value: unknown, max: number): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\0\r\n]/.test(value);
}

/** `name`, `appendSystemPrompt` and `env` of a control-wire `session.spawn`. */
function ctlSpawnExtras(
	f: Record<string, unknown>,
):
	| { args: Pick<SpawnArgsOptions, "name" | "appendSystemPrompt"> & { env?: Record<string, string> } }
	| { error: RemoteError } {
	const bad = (message: string) => ({ error: { code: "bad_request" as const, message } });
	const present = (value: unknown) => value !== undefined && value !== null;
	if (present(f.name) && !isLineText(f.name, SPAWN_NAME_MAX)) {
		return bad(`name must be one non-blank line of at most ${SPAWN_NAME_MAX} characters`);
	}
	const systemPrompt = f.appendSystemPrompt;
	if (
		present(systemPrompt) &&
		(typeof systemPrompt !== "string" ||
			!systemPrompt.trim() ||
			systemPrompt.length > SPAWN_SYSTEM_PROMPT_MAX ||
			systemPrompt.includes("\0"))
	) {
		return bad(`appendSystemPrompt must be non-blank text of at most ${SPAWN_SYSTEM_PROMPT_MAX} characters`);
	}
	const env = ctlEnv(f.env);
	if ("error" in env) return env;
	return {
		args: {
			...(present(f.name) ? { name: (f.name as string).trim() } : {}),
			...(present(systemPrompt) ? { appendSystemPrompt: systemPrompt as string } : {}),
			...env,
		},
	};
}

/** `limit` of subscribe/history: default 120, clamped to 500 (clarification 4); null when invalid. */
function limitArg(value: unknown): number | null {
	if (value === undefined || value === null) return 120;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return null;
	return Math.min(500, Math.floor(value));
}

/**
 * A session's `commands` reply as the contract states it: well-formed entries only, descriptions on
 * one line of ≤ 160 chars, at most 500 entries.
 */
/** Max waits forwarded per session (a board is a handful; this only bounds a misbehaving session). */
const MAX_WAITS = 50;

/** `SessionSummary.waits` / `LiveState.waits`: entries with a string `id` and `what`, else undefined when not an array. */
export function sanitizeWaits(value: unknown): WaitView[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value
		.filter((w): w is WaitView => isObject(w) && typeof w.id === "string" && typeof w.what === "string")
		.slice(0, MAX_WAITS);
}

const QUEUE_MAX = 50;
const QUEUE_TEXT_MAX = 4000;

/** Pending questions forwarded per session, questions per entry, options per question. */
const MAX_PENDING_QUESTIONS = 20;
const MAX_QUESTIONS = 30;
const MAX_QUESTION_OPTIONS = 100;
const QUESTION_TEXT_MAX = 4000;
const QUESTION_KINDS = new Set<PendingQuestion["kind"]>(["questionnaire", "select", "confirm", "input"]);

function capped(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max)}…` : value;
}

function sanitizeQuestionItem(raw: unknown): PendingQuestionItem | undefined {
	if (!isObject(raw) || typeof raw.question !== "string" || !Array.isArray(raw.options)) return undefined;
	if (raw.options.length > MAX_QUESTION_OPTIONS) return undefined;
	const options: PendingQuestionItem["options"] = [];
	for (const option of raw.options) {
		// Labels are what an answer names: never altered, only checked.
		if (!isObject(option) || typeof option.label !== "string" || option.label.length > QUESTION_TEXT_MAX) {
			return undefined;
		}
		const description = typeof option.description === "string" ? capped(option.description, 1000) : undefined;
		options.push(description ? { label: option.label, description } : { label: option.label });
	}
	const placeholder = typeof raw.placeholder === "string" ? oneLine(raw.placeholder, 200) : undefined;
	return {
		question: capped(raw.question, QUESTION_TEXT_MAX),
		header: oneLine(raw.header, 40) || "Question",
		options,
		multiSelect: raw.multiSelect === true,
		allowOther: options.length === 0 || raw.allowOther === true,
		...(placeholder ? { placeholder } : {}),
	};
}

/** `SessionSummary.questions` / `LiveState.questions`: well-formed entries only; undefined when not an array. */
export function sanitizeQuestions(value: unknown): PendingQuestion[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: PendingQuestion[] = [];
	for (const raw of value) {
		if (out.length >= MAX_PENDING_QUESTIONS) break;
		if (!isObject(raw)) continue;
		const id = str(raw.id);
		const kind = typeof raw.kind === "string" ? (raw.kind as PendingQuestion["kind"]) : undefined;
		if (!id || id.length > 200 || !kind || !QUESTION_KINDS.has(kind) || !Array.isArray(raw.questions)) continue;
		if (raw.questions.length === 0 || raw.questions.length > MAX_QUESTIONS) continue;
		const questions = raw.questions.map(sanitizeQuestionItem);
		if (questions.some((question) => question === undefined)) continue;
		const title = typeof raw.title === "string" ? oneLine(raw.title, 200) : undefined;
		const toolCallId =
			typeof raw.toolCallId === "string" && raw.toolCallId.length <= 200 ? raw.toolCallId : undefined;
		out.push({
			id,
			kind,
			...(title ? { title } : {}),
			questions: questions as PendingQuestionItem[],
			askedAt: typeof raw.askedAt === "number" ? raw.askedAt : 0,
			...(toolCallId ? { toolCallId } : {}),
			...(typeof raw.expiresAt === "number" ? { expiresAt: raw.expiresAt } : {}),
		});
	}
	return out;
}

/**
 * A session's transcript items without agent-to-agent traffic (`isAgentChannelItem`). A current
 * session never sends any; one from before the agent channel shows another agent's prompts as user
 * items and agent-channel custom messages as notes.
 */
function visibleItems(items: unknown): TranscriptItem[] {
	if (!Array.isArray(items)) return [];
	return (items as TranscriptItem[]).filter((item) => !isObject(item) || !isAgentChannelItem(item));
}

/**
 * `SessionSummary.queue` from a session: well-formed entries only, text capped; undefined when not an
 * array. Agent traffic an older session lists as queued user messages (`isAgentChannelText`) is dropped.
 */
export function sanitizeQueue(value: unknown): QueuedMessage[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: QueuedMessage[] = [];
	for (const raw of value) {
		if (out.length >= QUEUE_MAX) break;
		if (!isObject(raw)) continue;
		const id = str(raw.id);
		const text = typeof raw.text === "string" ? raw.text : undefined;
		const mode = raw.mode === "steer" || raw.mode === "followUp" ? raw.mode : undefined;
		if (!id || text === undefined || !mode || isAgentChannelText(text)) continue;
		out.push({
			id,
			text: text.length > QUEUE_TEXT_MAX ? `${text.slice(0, QUEUE_TEXT_MAX)}…` : text,
			mode,
			ts: typeof raw.ts === "number" ? raw.ts : 0,
			...(typeof raw.images === "number" && raw.images > 0 ? { images: Math.floor(raw.images) } : {}),
			...(raw.source === "app" || raw.source === "tui" || raw.source === "other" ? { source: raw.source } : {}),
			...(typeof raw.clientId === "string" && raw.clientId.length <= 200 ? { clientId: raw.clientId } : {}),
		});
	}
	return out;
}

/** A session's `DraftView` ("Draft sync"), known fields only; undefined when malformed. */
export function sanitizeDraft(value: unknown): DraftView | undefined {
	if (!isObject(value)) return undefined;
	const { text, rev, origin, deviceId, clientRev, at } = value;
	if (typeof text !== "string" || text.length > DRAFT_MAX_CHARS || !isRevision(rev)) return undefined;
	if (origin !== "tui" && origin !== "app") return undefined;
	return {
		text,
		rev,
		origin,
		...(origin === "app" && typeof deviceId === "string" && deviceId.length <= 200 ? { deviceId } : {}),
		...(origin === "app" && isRevision(clientRev) ? { clientRev } : {}),
		at: typeof at === "number" && Number.isFinite(at) ? at : Date.now(),
		...(value.tooLong === true ? { tooLong: true as const } : {}),
	};
}

/** A draft `rev` / `clientRev`: an integer >= 0. */
function isRevision(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function sanitizeCommands(value: unknown): CommandInfo[] {
	if (!Array.isArray(value)) return [];
	const commands: CommandInfo[] = [];
	for (const item of value) {
		if (commands.length >= MAX_COMMANDS) break;
		if (!isObject(item) || typeof item.name !== "string" || typeof item.source !== "string") continue;
		const name = item.name.trim();
		if (!name || /\s/.test(name) || name.length > 200 || !COMMAND_SOURCES.has(item.source)) continue;
		const description = oneLine(item.description, MAX_COMMAND_DESCRIPTION);
		const argumentHint = oneLine(item.argumentHint, 80);
		commands.push({
			name,
			...(description ? { description } : {}),
			source: item.source as CommandInfo["source"],
			...(argumentHint ? { argumentHint } : {}),
		});
	}
	return commands;
}

/** Validate prompt images; null when malformed, undefined when absent. */
function parseImages(value: unknown): PromptImage[] | undefined | null {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value) || value.length > 16) return null;
	const images: PromptImage[] = [];
	for (const item of value) {
		if (!isObject(item) || typeof item.mimeType !== "string" || typeof item.data !== "string") return null;
		if (!IMAGE_MIME_TYPES.has(item.mimeType)) return null;
		images.push({ mimeType: item.mimeType, data: item.data });
	}
	return images;
}

/** An `inline.frame` from a session, checked: sizes in range, rows in the screen, nothing oversized. */
export function parseInlineFrame(value: unknown): Omit<InlineLiveFrame, "seq" | "toolCallId"> | undefined {
	if (!isObject(value)) return undefined;
	const { cols, rows, lines } = value;
	if (!Number.isInteger(cols) || !Number.isInteger(rows) || !Array.isArray(lines)) return undefined;
	const c = cols as number;
	const r = rows as number;
	if (c < 1 || c > INLINE_MAX_COLUMNS || r < 1 || r > INLINE_MAX_ROWS) return undefined;
	const parsed: [number, string][] = [];
	for (const line of lines) {
		if (!Array.isArray(line) || line.length !== 2) return undefined;
		const [row, text] = line as unknown[];
		if (!Number.isInteger(row) || (row as number) < 0 || (row as number) >= r) return undefined;
		if (typeof text !== "string" || text.length > MAX_INLINE_ROW_CHARS) return undefined;
		parsed.push([row as number, text]);
	}
	const title = typeof value.title === "string" ? value.title.replace(/[\r\n\t]+/g, " ").slice(0, 200) : undefined;
	const cursor = value.cursor;
	const validCursor =
		Array.isArray(cursor) &&
		cursor.length === 2 &&
		Number.isInteger(cursor[0]) &&
		Number.isInteger(cursor[1]) &&
		cursor[0] >= 0 &&
		cursor[0] < r &&
		cursor[1] >= 0 &&
		cursor[1] <= c;
	return {
		type: "inline.frame",
		cols: c,
		rows: r,
		lines: parsed,
		...(value.full === true ? { full: true } : {}),
		...(title?.trim() ? { title } : {}),
		...(value.interactive === true ? { interactive: true } : {}),
		sizing: value.sizing === "phone" ? "phone" : "terminal",
		...(validCursor ? { cursor: [cursor[0], cursor[1]] as [number, number] } : {}),
	};
}

/**
 * The `inline.frame` apps get for `screen` with `rows` changed (`full`: all of them). Over INLINE_MAX_FRAME_BYTES
 * its colors are stripped; still over, undefined (the caller skips it).
 */
export function inlineFrameOf(
	toolCallId: string,
	screen: Pick<InlineLiveFrame, "cols" | "rows" | "title" | "interactive" | "sizing" | "cursor" | "seq">,
	rows: [number, string][],
	full: boolean,
): InlineLiveFrame | undefined {
	const build = (lines: [number, string][]): InlineLiveFrame => ({
		type: "inline.frame",
		toolCallId,
		seq: screen.seq,
		cols: screen.cols,
		rows: screen.rows,
		lines,
		...(full ? { full: true } : {}),
		...(screen.title ? { title: screen.title } : {}),
		...(screen.interactive ? { interactive: true } : {}),
		sizing: screen.sizing,
		...(screen.cursor ? { cursor: screen.cursor } : {}),
	});
	const frame = build(rows);
	if (Buffer.byteLength(JSON.stringify(frame), "utf8") <= INLINE_MAX_FRAME_BYTES) return frame;
	const plain = build(rows.map(([row, text]): [number, string] => [row, text.replace(SGR_PATTERN, "")]));
	return Buffer.byteLength(JSON.stringify(plain), "utf8") <= INLINE_MAX_FRAME_BYTES ? plain : undefined;
}
