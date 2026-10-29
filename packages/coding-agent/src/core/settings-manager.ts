import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	MAX_STREAM_IDLE_TIMEOUT_MS,
	type Model,
	type ServiceTier,
	type Transport,
} from "@earendil-works/pi-ai";
import type {
	TuiMode as RendererTuiMode,
	ScrollViewScrollbar,
	TerminalCapabilities,
	WheelScrollLines,
} from "@earendil-works/pi-tui";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { contextAwareCompactionEnabled, softCeilingTokensFromEnv } from "./context-aware-compaction.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS, parseHttpIdleTimeoutMs } from "./http-dispatcher.ts";

export interface CompactionModelOverride {
	reserveTokens?: number;
	keepRecentTokens?: number;
}

/** keepRecentTokens has no fixed default in phi: unset means adaptive (see compaction.ts). */
const DEFAULT_COMPACTION_RESERVE_TOKENS = 16384;

export interface CompactionSettings {
	enabled?: boolean; // default: true
	reserveTokens?: number; // default: 16384
	keepRecentTokens?: number; // default: adaptive — max(20000, 10% of the effective context window)
	softCeilingTokens?: number; // default: 300000; caps the window compaction thresholds use (0 = raw window)
	model?: string; // default: session model; "provider/modelId[:thinkingLevel]" to summarize on
	modelOverrides?: Record<string, CompactionModelOverride>; // exact "provider/modelId" keys
}

export interface BranchSummarySettings {
	reserveTokens?: number; // default: 16384 (tokens reserved for prompt + LLM response)
	skipPrompt?: boolean; // default: false - when true, skips "Summarize branch?" prompt and defaults to no summary
}

export interface ProviderRetrySettings {
	timeoutMs?: number; // SDK/provider request timeout in milliseconds
	maxRetries?: number; // SDK/provider retry attempts
	maxRetryDelayMs?: number; // default: 60000 (max server-requested delay before failing)
}

export interface RetrySettings {
	enabled?: boolean; // default: true
	maxRetries?: number; // default: 3
	baseDelayMs?: number; // default: 2000 (exponential backoff: 2s, 4s, 8s)
	maxAgentDelayMs?: number; // default: 60000
	provider?: ProviderRetrySettings;
}

export interface AgentMailSettings {
	/** Join other local UI sessions and offer agent_list/agent_message. Default: true. */
	enabled?: boolean;
}

/**
 * Liveness watchdog + budgets for subagent child processes (the `subagent`
 * tool). All thresholds are minutes; see `extensions/subagents/watchdog.ts`
 * for the resolved defaults and semantics.
 */
export interface SubagentsSettings {
	/** Enable semantic liveness supervision. false disables all watchdog/default-budget kills. Default: true. */
	watchdogEnabled?: boolean;
	/** Minutes of parsed-event silence while awaiting model output before a run is flagged. Default: 5. */
	stallSoftMinutes?: number;
	/** Stream hard fuse in minutes; it is floored by max(15m, 3x streamIdleTimeoutMs), or soft-only when that guard is off. */
	stallHardMinutes?: number;
	/** Parsed-event silence threshold while a tool execution is outstanding (quiet builds are legitimate). Default: 20. */
	toolStallSoftMinutes?: number;
	/** Hard kill threshold while a tool execution is outstanding. Default: 60. */
	toolStallHardMinutes?: number;
	/** Default wall-clock budget per subagent run, minutes. Soft: only idle children are killed; 0 disables. Default: 120. */
	maxRunMinutes?: number;
	/**
	 * Wall-clock ceiling for a single tool call inside a subagent, minutes. The child is killed when one tool
	 * execution has been outstanding this long even if it keeps streaming output. Floored at toolStallHardMinutes;
	 * 0 disables. Default: 90.
	 */
	toolMaxMinutes?: number;
	/**
	 * Absolute wall-clock ceiling for a subagent run without an explicit timeoutSeconds, minutes. Kills even a
	 * producing child; floored at maxRunMinutes; 0 disables. Default: 360.
	 */
	maxHardRunMinutes?: number;
	/**
	 * Run each child in its own `systemd-run --user --scope` cgroup (Linux only) so a
	 * runaway fan-out inside a subagent cannot OOM the parent's pane. "auto" (default)
	 * uses it whenever the host can; "off" always spawns children directly.
	 * See `extensions/subagents/isolation.ts`.
	 */
	childIsolation?: "auto" | "off";
	/**
	 * `MemoryMax` for each child's cgroup: bytes, `"8G"`, `"512M"`, or a share of host
	 * RAM like `"25%"`. `0`/`"off"` removes the ceiling. Default: 30% of RAM, clamped to
	 * [2 GiB, 16 GiB].
	 */
	childMemoryMax?: string | number;
	/**
	 * Whole CPUs each child's cgroup may use (`CPUQuota`). Node's
	 * `os.availableParallelism()` honours it, so jest/vitest size their worker pools
	 * from the quota instead of the host. Also exported to the child as
	 * VITEST_MAX_THREADS / PYTEST_XDIST_AUTO_NUM_WORKERS. `0`/`"off"` removes it.
	 * Default: max(4, CPUs / 6).
	 */
	childCpuCores?: number | "off";
}

/**
 * Model escalation for safety-classifier refusals.
 *
 * A refusal is deterministic in the request, so the same-model retry budget
 * (`retry`) cannot clear it — only a different model can. `chain` is an ordered
 * ladder of `"provider/modelId"` refs; on a decline the session advances past the
 * model that declined and replays the turn on the next usable rung.
 *
 * Unlike Anthropic's server-side `fallbacks` beta, this is client-side, so it
 * crosses providers (an Anthropic rung can fall through to a gateway model) and
 * works on OAuth (subscription) auth, which the beta does not cover.
 */
export interface RefusalFallbackSettings {
	enabled?: boolean; // default: true (inert until `chain` has at least two usable rungs)
	/** Ordered "provider/modelId" refs, best model first. */
	chain?: string[];
	/**
	 * default: true — stay on the model that answered for the rest of the session.
	 * The declined content is still in the context, so returning to the head of the
	 * chain on the next turn spends a guaranteed refusal per turn. `false` restores
	 * the head after each escalated turn.
	 */
	sticky?: boolean;
}

/**
 * Model rerouting for provider outages — the availability sibling of
 * {@link RefusalFallbackSettings}.
 *
 * When a turn fails because the provider cannot serve anyone (upstream 502/503,
 * connection refused, gateway `APIConnectionError`, account quota exhausted),
 * the same-model retry budget just re-asks a dead endpoint. The session instead
 * reroutes through `chain` immediately and replays the turn on the next usable
 * rung; the chain is also tried as a last resort when the retry budget
 * exhausts on any other transient error.
 *
 * The default chain routes to the Anthropic API directly, NOT through the
 * Exowatt gateway. Rungs that do not resolve on this machine — unknown model,
 * provider without auth — are skipped, so each rung is inert where its
 * provider is not configured.
 */
export interface ErrorFallbackSettings {
	/**
	 * default: true, but false when a host UI owns model selection (RPC mode) —
	 * see {@link SettingsManager.setHostManagedModelSelection}.
	 */
	enabled?: boolean;
	/** Ordered "provider/modelId" refs, best model first. Default: Anthropic-direct Fable/Opus, then gateway Opus. */
	chain?: string[];
	/**
	 * default: false — the reroute covers the turn that failed, and the next turn
	 * starts from the model the user actually selected. Sticky was the default
	 * until it was found to move whole sessions onto another provider's billing
	 * and capabilities, under the original model's label, long after the outage
	 * that caused the reroute had passed.
	 */
	sticky?: boolean;
}

/**
 * Where a session lands when its provider goes down and no `errorFallback.chain`
 * is configured. Anthropic-direct rungs come first: the 2026-08-26 Bedrock
 * Opus 5 outage showed the old gateway-only default shares fate with the
 * gateway — most sessions' primary IS the gateway, so falling back to another
 * gateway model group re-asks the same sick litellm/Bedrock path. api.anthropic.com
 * is an independent serving path. The gateway rungs stay as the tail for
 * machines with no Anthropic auth (they resolve to nothing elsewhere and are
 * skipped).
 */
const DEFAULT_ERROR_FALLBACK_CHAIN = [
	"anthropic/claude-fable-5",
	"anthropic/claude-opus-5",
	"exowatt/claude-opus-5",
	"exowatt/opus",
];

export type TuiMode = RendererTuiMode;
/** Legacy spelling from phi 0.83 (early port of fullscreen mode); `tuiMode` is the upstream name. */
export type UiMode = TuiMode;

/**
 * Settings for the /btw side-question feature.
 */
export interface BtwSettings {
	/**
	 * Model for side queries. Format: "provider/modelId" or "provider/modelId:thinking".
	 * Default: the current main-session model (CC parity).
	 */
	model?: string;
	/**
	 * Append completed answers to the TUI transcript as non-context entries.
	 * Default: true.
	 */
	persist?: boolean;
	/**
	 * Maximum Q&A pairs kept in the in-memory side thread. Oldest pairs are dropped
	 * when the cap is reached. Default: 20.
	 */
	maxHistory?: number;
}

export interface LoopSettings {
	maxIterations?: number;
	maxWallTimeMs?: number;
	maxCostUsd?: number;
	checkTimeoutMs?: number;
	evaluatorModel?: string;
	evaluatorConfidence?: number;
	maxCheckOutputBytes?: number;
}

/**
 * Settings for the workspace-state emitter (contract v1).
 * See https://dev-tools.docs.exowatt.com/proposals/workspace-state-contract/
 */
export interface SessionStateSettings {
	/**
	 * How the end state is classified. "llm" (default) spends an isolated side-question
	 * call; "heuristic" inspects the final message locally and handles side-call failures.
	 */
	classifier?: "heuristic" | "llm";
	/** Model for the "llm" classifier. Format: "provider/modelId". Default: exowatt/luna. */
	model?: string;
}
export type FullscreenExitOutput = "transcript" | "resume-hint";

export interface TerminalSettings {
	showImages?: boolean; // default: true (only relevant if terminal supports images)
	imageWidthCells?: number; // default: 60 (preferred inline image width in terminal cells)
	clearOnShrink?: boolean; // default: false (clear empty rows when content shrinks)
	showTerminalProgress?: boolean; // default: false (OSC 9;4 terminal progress indicators)
	hyperlinks?: boolean | "auto";
	images?: "kitty" | "iterm2" | "auto" | false;
	trueColor?: boolean | "auto";
}

export interface ImageSettings {
	autoResize?: boolean; // default: true (fit images to Claude's native resolution, 2576px long edge, before sending)
	blockImages?: boolean; // default: false - when true, prevents all images from being sent to LLM providers
}

export interface ThinkingBudgetsSettings {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

export type MermaidRenderingMode = "off" | "final" | "streaming";

/** Cache-warming profile. "idle" also warms between agent runs. */
export const CACHE_WARMING_MODES = ["off", "streaming", "idle"] as const;
export type CacheWarmingMode = (typeof CACHE_WARMING_MODES)[number];

export interface MarkdownSettings {
	codeBlockIndent?: string; // default: "  "
	mermaid?: MermaidRenderingMode; // default: "streaming"
}

export interface WarningSettings {
	anthropicExtraUsage?: boolean; // default: true
}

/**
 * How the codemode tool presents tools while it is active.
 * - `on`: declared tools that scripts can call get a note on calling them from scripts appended to
 *   their description; the codemode description lists only the tools without `direct` exposure.
 * - `only`: the codemode description lists every tool scripts can call, and active `direct` tools are
 *   not declared to the model.
 */
export type CodemodeMode = "on" | "only";

export interface CodemodeSettings {
	/** Default: `on`. */
	mode?: CodemodeMode;
	/** Estimated tokens (characters / 4) the codemode description may spend on tool declarations. Default: 3000. */
	inlineBudget?: number;
}

export type DefaultProjectTrust = "ask" | "always" | "never";
/** true hides all startup output, "header" keeps only the startup header. */
export type QuietStartup = boolean | "header";

export type TransportSetting = Transport;

/**
 * Package source for npm/git packages.
 * - String form: load all resources from the package
 * - Object form: filter which resources to load
 * - autoload=false: start empty and only apply explicit resource patterns
 */
export type PackageSource =
	| string
	| {
			source: string;
			autoload?: boolean;
			extensions?: string[];
			skills?: string[];
			prompts?: string[];
			themes?: string[];
	  };

export interface Settings {
	lastChangelogVersion?: string;
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: ThinkingLevel;
	serviceTier?: ServiceTier; // default: "default"
	modelThinkingLevels?: Record<string, ThinkingLevel>; // per-model default thinking level overrides keyed by "provider/modelId"
	transport?: TransportSetting; // default: "auto"
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	theme?: string;
	compaction?: CompactionSettings;
	branchSummary?: BranchSummarySettings;
	retry?: RetrySettings;
	subagents?: SubagentsSettings;
	agentMail?: AgentMailSettings;
	refusalFallback?: RefusalFallbackSettings;
	errorFallback?: ErrorFallbackSettings;
	hideThinkingBlock?: boolean;
	showCacheMissNotices?: boolean; // default: false - show cache cost and provider recovery notices
	externalEditor?: string; // Command for Ctrl+G external editor; takes precedence over VISUAL/EDITOR
	shellPath?: string; // Custom shell path (e.g., for Cygwin users on Windows); supports leading ~ expansion
	quietStartup?: QuietStartup; // default: false
	defaultProjectTrust?: DefaultProjectTrust; // default: "ask"; global setting only
	shellCommandPrefix?: string; // Prefix prepended to every bash command (e.g., "shopt -s expand_aliases" for alias support)
	npmCommand?: string[]; // Command used for npm package lookup/install operations, argv-style (e.g., ["mise", "exec", "node@20", "--", "npm"])
	collapseChangelog?: boolean; // Show condensed changelog after update (use /changelog for full)
	enableInstallTelemetry?: boolean; // default: false on the Exowatt fork (upstream: true) - anonymous version/update ping to pi.dev
	enableAnalytics?: boolean; // default: false - opt-in analytics data sharing
	trackingId?: string; // analytics tracking identifier, generated when analytics is enabled
	deviceId?: string; // stable UUID of this installation, created when a login first needs it; global setting only
	packages?: PackageSource[]; // Array of npm/git package sources (string or object with filtering)
	extensions?: string[]; // Array of local extension file paths or directories
	skills?: string[]; // Array of local skill file paths or directories
	prompts?: string[]; // Array of local prompt template paths or directories
	themes?: string[]; // Array of local theme file paths or directories
	enableSkillCommands?: boolean; // default: true - register skills as /skill:name commands
	terminal?: TerminalSettings;
	images?: ImageSettings;
	enabledModels?: string[]; // Model patterns for cycling (same format as --models CLI flag)
	defaultTools?: string[]; // Initial tool selection; `+name`/`-name` entries add to or remove from the inherited selection
	doubleEscapeAction?: "fork" | "tree" | "none"; // Action for double-escape with empty editor (default: "tree")
	treeFilterMode?: "default" | "no-tools" | "user-only" | "labeled-only" | "all"; // Default filter when opening /tree
	thinkingBudgets?: ThinkingBudgetsSettings; // Custom token budgets for thinking levels
	editorPaddingX?: number; // Horizontal padding for input editor (default: 0)
	outputPad?: 0 | 1; // Horizontal padding for transcript content (default: 1)
	toolOutputLines?: number; // Output lines shown per tool result while collapsed (default: 5, 0 hides it, ctrl+o always expands)
	toolDisplay?: "minimal" | "compact" | "full"; // default: "minimal" — how much of a tool call/result is shown while collapsed
	autocompleteMaxVisible?: number; // Max visible items in autocomplete dropdown (default: 5)
	showHardwareCursor?: boolean; // Show terminal cursor while still positioning it for IME
	markdown?: MarkdownSettings;
	warnings?: WarningSettings;
	codemode?: CodemodeSettings;
	sessionDir?: string; // Custom session storage directory (same format as --session-dir CLI flag)
	httpProxy?: string; // Proxy URL applied as HTTP_PROXY and HTTPS_PROXY for Pi-managed HTTP clients
	httpIdleTimeoutMs?: number; // HTTP header/body idle timeout in milliseconds; 0 disables it
	streamIdleTimeoutMs?: number; // model-stream raw-data inactivity timeout in milliseconds; default 420000; 0 disables it
	cacheWarming?: CacheWarmingMode; // default: "streaming"; global only because each refresh costs money
	websocketConnectTimeoutMs?: number; // WebSocket connect/open handshake timeout in milliseconds; 0 disables it
	tuiMode?: TuiMode; // default: "fullscreen"
	/** @deprecated legacy alias of `tuiMode` (phi ≤ 0.83 wrote this key); read-only fallback */
	uiMode?: TuiMode;
	fullscreenExitOutput?: FullscreenExitOutput; // default: "transcript"; no effect in regular TUI mode
	fullscreenScrollbar?: ScrollViewScrollbar; // default: "auto"; no effect in regular TUI mode
	fullscreenCopyOnSelect?: boolean; // default: true; no effect in regular TUI mode
	fullscreenWheelScrollLines?: WheelScrollLines; // default: "auto"; lines per wheel event, 1-100
	btw?: BtwSettings; // Settings for /btw side-question feature
	loop?: LoopSettings;
	sessionState?: SessionStateSettings; // Settings for the workspace-state emitter
}

function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergeObjects(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base };

	for (const key of Object.keys(overrides)) {
		const overrideValue = overrides[key];
		if (overrideValue === undefined) {
			continue;
		}

		const baseValue = base[key];
		result[key] =
			isMergeableObject(baseValue) && isMergeableObject(overrideValue)
				? deepMergeObjects(baseValue, overrideValue)
				: overrideValue;
	}

	return result;
}

/** Tools enabled at startup when `defaultTools` does not change them. */
export const DEFAULT_TOOL_NAMES: readonly string[] = ["read", "bash", "edit", "write"];

/** Whether a tool selection entry is a `+name` or `-name` modifier. */
export function isToolModifier(entry: unknown): boolean {
	return typeof entry === "string" && (entry.startsWith("+") || entry.startsWith("-"));
}

/**
 * Validate a tool list from `--tools` or the SDK `tools` option. It is either an allowlist of plain
 * names and patterns or a list of only `+name`/`-name` entries with exact names. Returns the
 * problem, or undefined when the list is valid.
 */
export function getToolListError(entries: readonly string[]): string | undefined {
	const modifiers = entries.filter(isToolModifier);
	if (modifiers.length === 0) return undefined;
	if (modifiers.length < entries.length) return "tool names cannot be mixed with +name or -name entries";
	const pattern = modifiers.find((entry) => entry.includes("*"));
	if (pattern) return `+name and -name entries take exact tool names, not patterns: ${pattern}`;
	return undefined;
}

/**
 * Apply the `+name` and `-name` entries of `entries` to `base` in order: `+name` adds a tool and
 * `-name` removes one. Other entries are ignored.
 */
export function applyToolModifiers(base: readonly string[], entries: readonly string[]): string[] {
	const tools = [...base];
	for (const entry of entries) {
		if (!isToolModifier(entry)) continue;
		const name = entry.slice(1);
		const index = tools.indexOf(name);
		if (entry.startsWith("+") && index === -1 && name) tools.push(name);
		else if (entry.startsWith("-") && index !== -1) tools.splice(index, 1);
	}
	return tools;
}

/**
 * Merge `defaultTools` of two settings layers. A list with plain tool names replaces the inherited
 * one; a list of only `+name`/`-name` entries is appended, so it modifies the inherited selection.
 */
function mergeDefaultTools(base: string[] | undefined, overrides: string[] | undefined): string[] | undefined {
	if (overrides === undefined) return base;
	// Settings files are not validated; a malformed value replaces instead of throwing here.
	if (!Array.isArray(base) || !Array.isArray(overrides) || !overrides.every(isToolModifier)) return overrides;
	return [...base, ...overrides];
}

/**
 * Resolve a merged `defaultTools` list: plain names replace `DEFAULT_TOOL_NAMES`, then `+name` adds
 * and `-name` removes a tool, in list order.
 */
function resolveDefaultTools(entries: string[]): string[] {
	const plain = entries.filter((entry) => !isToolModifier(entry));
	return applyToolModifiers(plain.length > 0 || entries.length === 0 ? plain : DEFAULT_TOOL_NAMES, entries);
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	const merged = deepMergeObjects(base as Record<string, unknown>, overrides as Record<string, unknown>) as Settings;
	const defaultTools = mergeDefaultTools(base.defaultTools, overrides.defaultTools);
	return defaultTools === undefined ? merged : { ...merged, defaultTools };
}

function parseTimeoutSetting(value: unknown, settingName: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		if (timeoutMs > max) {
			throw new Error(`Invalid ${settingName} setting: ${timeoutMs} exceeds maximum ${max}`);
		}
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${String(value)}`);
	}
	return undefined;
}

export type SettingsScope = "global" | "project";

export interface SettingsManagerCreateOptions {
	projectTrusted?: boolean;
}

export interface SettingsStorage {
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

export interface SettingsError {
	scope: SettingsScope;
	path?: string;
	error: Error;
}

type SettingsPaths = Partial<Record<SettingsScope, string>>;

function toSettingsError(scope: SettingsScope, error: unknown, path?: string): SettingsError {
	return {
		scope,
		...(path ? { path } : {}),
		error: error instanceof Error ? error : new Error(String(error)),
	};
}

export class FileSettingsStorage implements SettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;

	constructor(cwd: string, agentDir: string) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		this.globalSettingsPath = join(resolvedAgentDir, "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "settings.json");
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const maxAttempts = 10;
		const delayMs = 20;
		let lastError: unknown;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return lockfile.lockSync(path, { realpath: false });
			} catch (error) {
				const code =
					typeof error === "object" && error !== null && "code" in error
						? String((error as { code?: unknown }).code)
						: undefined;
				if (code !== "ELOCKED" || attempt === maxAttempts) {
					throw error;
				}
				lastError = error;
				const start = Date.now();
				while (Date.now() - start < delayMs) {
					// Sleep synchronously to avoid changing callers to async.
				}
			}
		}

		throw (lastError as Error) ?? new Error("Failed to acquire settings lock");
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const dir = dirname(path);

		let release: (() => void) | undefined;
		try {
			// Only create directory and lock if file exists or we need to write
			const fileExists = existsSync(path);
			if (fileExists) {
				release = this.acquireLockSyncWithRetry(path);
			}
			const current = fileExists ? readFileSync(path, "utf-8") : undefined;
			const next = fn(current);
			if (next !== undefined) {
				// Only create directory when we actually need to write
				if (!existsSync(dir)) {
					mkdirSync(dir, { recursive: true });
				}
				if (!release) {
					release = this.acquireLockSyncWithRetry(path);
				}
				writeFileSync(path, next, "utf-8");
			}
		} finally {
			if (release) {
				release();
			}
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}
}

export class SettingsManager {
	private storage: SettingsStorage;
	private globalSettings: Settings;
	private projectSettings: Settings;
	private settings: Settings;
	private projectTrusted: boolean;
	/** Set by RPC mode: a host UI owns model selection, so nothing may switch models behind its back. */
	private hostManagedModelSelection = false;
	private modifiedFields = new Set<keyof Settings>(); // Track global fields modified during session
	private modifiedNestedFields = new Map<keyof Settings, Set<string>>(); // Track global nested field modifications
	private modifiedProjectFields = new Set<keyof Settings>(); // Track project fields modified during session
	private modifiedProjectNestedFields = new Map<keyof Settings, Set<string>>(); // Track project nested field modifications
	private globalSettingsLoadError: Error | null = null; // Track if global settings file had parse errors
	private projectSettingsLoadError: Error | null = null; // Track if project settings file had parse errors
	private writeQueue: Promise<void> = Promise.resolve();
	private errors: SettingsError[];
	private settingsPaths: SettingsPaths;

	private constructor(
		storage: SettingsStorage,
		initialGlobal: Settings,
		initialProject: Settings,
		globalLoadError: Error | null = null,
		projectLoadError: Error | null = null,
		initialErrors: SettingsError[] = [],
		projectTrusted = true,
		settingsPaths: SettingsPaths = {},
	) {
		this.storage = storage;
		this.globalSettings = initialGlobal;
		this.projectSettings = initialProject;
		this.projectTrusted = projectTrusted;
		this.globalSettingsLoadError = globalLoadError;
		this.projectSettingsLoadError = projectLoadError;
		this.errors = [...initialErrors];
		this.settingsPaths = settingsPaths;
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	/** Create a SettingsManager that loads from files */
	static create(
		cwd: string,
		agentDir: string = getAgentDir(),
		options: SettingsManagerCreateOptions = {},
	): SettingsManager {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		const storage = new FileSettingsStorage(resolvedCwd, resolvedAgentDir);
		return SettingsManager.fromStorageWithPaths(storage, options, {
			global: join(resolvedAgentDir, "settings.json"),
			project: join(resolvedCwd, CONFIG_DIR_NAME, "settings.json"),
		});
	}

	/** Create a SettingsManager from an arbitrary storage backend */
	static fromStorage(storage: SettingsStorage, options: SettingsManagerCreateOptions = {}): SettingsManager {
		return SettingsManager.fromStorageWithPaths(storage, options);
	}

	/** Create a manager while retaining optional file paths for reported storage errors. */
	private static fromStorageWithPaths(
		storage: SettingsStorage,
		options: SettingsManagerCreateOptions,
		settingsPaths: SettingsPaths = {},
	): SettingsManager {
		const projectTrusted = options.projectTrusted ?? true;
		const globalLoad = SettingsManager.tryLoadFromStorage(storage, "global");
		const projectLoad = SettingsManager.tryLoadFromStorage(storage, "project", projectTrusted);
		const initialErrors: SettingsError[] = [];
		if (globalLoad.error) {
			initialErrors.push(toSettingsError("global", globalLoad.error, settingsPaths.global));
		}
		if (projectLoad.error) {
			initialErrors.push(toSettingsError("project", projectLoad.error, settingsPaths.project));
		}

		return new SettingsManager(
			storage,
			globalLoad.settings,
			projectLoad.settings,
			globalLoad.error,
			projectLoad.error,
			initialErrors,
			projectTrusted,
			settingsPaths,
		);
	}

	/** Create an in-memory SettingsManager (no file I/O) */
	static inMemory(settings: Partial<Settings> = {}, options: SettingsManagerCreateOptions = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		const initialSettings = SettingsManager.migrateSettings(structuredClone(settings) as Record<string, unknown>);
		storage.withLock("global", () => JSON.stringify(initialSettings, null, 2));
		return SettingsManager.fromStorage(storage, options);
	}

	private static loadFromStorage(storage: SettingsStorage, scope: SettingsScope, projectTrusted = true): Settings {
		if (scope === "project" && !projectTrusted) {
			return {};
		}

		let content: string | undefined;
		storage.withLock(scope, (current) => {
			content = current;
			return undefined;
		});

		if (!content) {
			return {};
		}
		const settings = JSON.parse(stripBom(content));
		return SettingsManager.migrateSettings(settings);
	}

	private static tryLoadFromStorage(
		storage: SettingsStorage,
		scope: SettingsScope,
		projectTrusted = true,
	): { settings: Settings; error: Error | null } {
		try {
			return { settings: SettingsManager.loadFromStorage(storage, scope, projectTrusted), error: null };
		} catch (error) {
			return { settings: {}, error: error as Error };
		}
	}

	/** Migrate old settings format to new format */
	private static migrateSettings(settings: Record<string, unknown>): Settings {
		// Migrate queueMode -> steeringMode
		if ("queueMode" in settings && !("steeringMode" in settings)) {
			settings.steeringMode = settings.queueMode;
			delete settings.queueMode;
		}

		// Migrate legacy websockets boolean -> transport enum
		if (!("transport" in settings) && typeof settings.websockets === "boolean") {
			settings.transport = settings.websockets ? "websocket" : "sse";
			delete settings.websockets;
		}

		// Migrate old skills object format to new array format
		if (
			"skills" in settings &&
			typeof settings.skills === "object" &&
			settings.skills !== null &&
			!Array.isArray(settings.skills)
		) {
			const skillsSettings = settings.skills as {
				enableSkillCommands?: boolean;
				customDirectories?: unknown;
			};
			if (skillsSettings.enableSkillCommands !== undefined && settings.enableSkillCommands === undefined) {
				settings.enableSkillCommands = skillsSettings.enableSkillCommands;
			}
			if (Array.isArray(skillsSettings.customDirectories) && skillsSettings.customDirectories.length > 0) {
				settings.skills = skillsSettings.customDirectories;
			} else {
				delete settings.skills;
			}
		}

		// Migrate retry.maxDelayMs -> retry.provider.maxRetryDelayMs
		if (
			"retry" in settings &&
			typeof settings.retry === "object" &&
			settings.retry !== null &&
			!Array.isArray(settings.retry)
		) {
			const retrySettings = settings.retry as Record<string, unknown>;
			const providerSettings =
				typeof retrySettings.provider === "object" && retrySettings.provider !== null
					? (retrySettings.provider as Record<string, unknown>)
					: undefined;
			if (
				typeof retrySettings.maxDelayMs === "number" &&
				(providerSettings?.maxRetryDelayMs === undefined || providerSettings?.maxRetryDelayMs === null)
			) {
				retrySettings.provider = {
					...(providerSettings ?? {}),
					maxRetryDelayMs: retrySettings.maxDelayMs,
				};
			}
			delete retrySettings.maxDelayMs;
		}

		return settings as Settings;
	}

	/** A copy of the effective settings: global and project settings merged, with overrides. */
	getSettings(): Settings {
		return structuredClone(this.settings);
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}

	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}

	isProjectTrusted(): boolean {
		return this.projectTrusted;
	}

	setProjectTrusted(trusted: boolean): void {
		if (this.projectTrusted === trusted) {
			return;
		}

		this.projectTrusted = trusted;
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		if (!trusted) {
			this.projectSettings = {};
			this.projectSettingsLoadError = null;
			this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
			return;
		}

		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", trusted);
		this.projectSettings = projectLoad.settings;
		this.projectSettingsLoadError = projectLoad.error;
		if (projectLoad.error) {
			this.recordError("project", projectLoad.error);
		}
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	async reload(): Promise<void> {
		await this.writeQueue;
		const globalLoad = SettingsManager.tryLoadFromStorage(this.storage, "global");
		if (!globalLoad.error) {
			this.globalSettings = globalLoad.settings;
			this.globalSettingsLoadError = null;
		} else {
			this.globalSettingsLoadError = globalLoad.error;
			this.recordError("global", globalLoad.error);
		}

		this.modifiedFields.clear();
		this.modifiedNestedFields.clear();
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project", this.projectTrusted);
		if (!projectLoad.error) {
			this.projectSettings = projectLoad.settings;
			this.projectSettingsLoadError = null;
		} else {
			this.projectSettingsLoadError = projectLoad.error;
			this.recordError("project", projectLoad.error);
		}

		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	/** Apply additional overrides on top of current settings */
	applyOverrides(overrides: Partial<Settings>): void {
		this.settings = deepMergeSettings(this.settings, overrides);
	}

	/** Mark a global field as modified during this session */
	private markModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedFields.add(field);
		if (nestedKey) {
			if (!this.modifiedNestedFields.has(field)) {
				this.modifiedNestedFields.set(field, new Set());
			}
			this.modifiedNestedFields.get(field)!.add(nestedKey);
		}
	}

	/** Mark a project field as modified during this session */
	private markProjectModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedProjectFields.add(field);
		if (nestedKey) {
			if (!this.modifiedProjectNestedFields.has(field)) {
				this.modifiedProjectNestedFields.set(field, new Set());
			}
			this.modifiedProjectNestedFields.get(field)!.add(nestedKey);
		}
	}

	private assertProjectTrustedForWrite(): void {
		if (!this.projectTrusted) {
			throw new Error("Project is not trusted; refusing to write project settings");
		}
	}

	private recordError(scope: SettingsScope, error: unknown): void {
		this.errors.push(toSettingsError(scope, error, this.settingsPaths[scope]));
	}

	private clearModifiedScope(scope: SettingsScope): void {
		if (scope === "global") {
			this.modifiedFields.clear();
			this.modifiedNestedFields.clear();
			return;
		}

		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();
	}

	private enqueueWrite(scope: SettingsScope, task: () => void): void {
		this.writeQueue = this.writeQueue
			.then(() => {
				if (scope === "project") {
					this.assertProjectTrustedForWrite();
				}
				task();
				this.clearModifiedScope(scope);
			})
			.catch((error) => {
				this.recordError(scope, error);
			});
	}

	private cloneModifiedNestedFields(source: Map<keyof Settings, Set<string>>): Map<keyof Settings, Set<string>> {
		const snapshot = new Map<keyof Settings, Set<string>>();
		for (const [key, value] of source.entries()) {
			snapshot.set(key, new Set(value));
		}
		return snapshot;
	}

	private persistScopedSettings(
		scope: SettingsScope,
		snapshotSettings: Settings,
		modifiedFields: Set<keyof Settings>,
		modifiedNestedFields: Map<keyof Settings, Set<string>>,
	): void {
		this.storage.withLock(scope, (current) => {
			const currentFileSettings = current
				? SettingsManager.migrateSettings(JSON.parse(stripBom(current)) as Record<string, unknown>)
				: {};
			const mergedSettings: Settings = { ...currentFileSettings };
			for (const field of modifiedFields) {
				const value = snapshotSettings[field];
				if (modifiedNestedFields.has(field) && typeof value === "object" && value !== null) {
					const nestedModified = modifiedNestedFields.get(field)!;
					const baseNested = (currentFileSettings[field] as Record<string, unknown>) ?? {};
					const inMemoryNested = value as Record<string, unknown>;
					const mergedNested = { ...baseNested };
					for (const nestedKey of nestedModified) {
						mergedNested[nestedKey] = inMemoryNested[nestedKey];
					}
					(mergedSettings as Record<string, unknown>)[field] = mergedNested;
				} else {
					(mergedSettings as Record<string, unknown>)[field] = value;
				}
			}

			return JSON.stringify(mergedSettings, null, 2);
		});
	}

	private save(): void {
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.globalSettingsLoadError) {
			return;
		}

		const snapshotGlobalSettings = structuredClone(this.globalSettings);
		const modifiedFields = new Set(this.modifiedFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedNestedFields);

		this.enqueueWrite("global", () => {
			this.persistScopedSettings("global", snapshotGlobalSettings, modifiedFields, modifiedNestedFields);
		});
	}

	private saveProjectSettings(settings: Settings): void {
		this.assertProjectTrustedForWrite();
		this.projectSettings = structuredClone(settings);
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.projectSettingsLoadError) {
			return;
		}

		const snapshotProjectSettings = structuredClone(this.projectSettings);
		const modifiedFields = new Set(this.modifiedProjectFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedProjectNestedFields);
		this.enqueueWrite("project", () => {
			this.persistScopedSettings("project", snapshotProjectSettings, modifiedFields, modifiedNestedFields);
		});
	}

	private updateProjectSettings(field: keyof Settings, update: (settings: Settings) => void): void {
		this.assertProjectTrustedForWrite();
		const projectSettings = structuredClone(this.projectSettings);
		update(projectSettings);
		this.markProjectModified(field);
		this.saveProjectSettings(projectSettings);
	}

	async flush(): Promise<void> {
		await this.writeQueue;
	}

	drainErrors(): SettingsError[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}

	getLastChangelogVersion(): string | undefined {
		return this.settings.lastChangelogVersion;
	}

	setLastChangelogVersion(version: string): void {
		this.globalSettings.lastChangelogVersion = version;
		this.markModified("lastChangelogVersion");
		this.save();
	}

	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		return sessionDir ? normalizePath(sessionDir) : sessionDir;
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	setDefaultProvider(provider: string): void {
		this.globalSettings.defaultProvider = provider;
		this.markModified("defaultProvider");
		this.save();
	}

	setDefaultModel(modelId: string): void {
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultModel");
		this.save();
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.globalSettings.defaultProvider = provider;
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultProvider");
		this.markModified("defaultModel");
		this.save();
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.settings.steeringMode || "one-at-a-time";
	}

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.steeringMode = mode;
		this.markModified("steeringMode");
		this.save();
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || "one-at-a-time";
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.followUpMode = mode;
		this.markModified("followUpMode");
		this.save();
	}

	getThemeSetting(): string | undefined {
		const value = this.settings.theme;
		if (typeof value === "string") return value;
		return undefined;
	}

	getTheme(): string | undefined {
		const theme = this.getThemeSetting();
		return theme?.includes("/") ? undefined : theme;
	}

	setTheme(theme: string): void {
		this.globalSettings.theme = theme;
		this.markModified("theme");
		this.save();
	}

	getDefaultThinkingLevel(): ThinkingLevel | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: ThinkingLevel): void {
		this.globalSettings.defaultThinkingLevel = level;
		this.markModified("defaultThinkingLevel");
		this.save();
	}

	getServiceTier(): ServiceTier {
		const tier = this.settings.serviceTier;
		return tier === "fast" || tier === "flex" || tier === "ultrafast" ? tier : "default";
	}

	getServiceTierForModel(modelId: string | undefined): ServiceTier {
		if (modelId?.endsWith("-fast")) return "fast";
		return this.getServiceTier();
	}

	setServiceTier(tier: ServiceTier): void {
		this.globalSettings.serviceTier = tier;
		this.markModified("serviceTier");
		this.save();
	}

	getModelThinkingLevel(provider: string, modelId: string): ThinkingLevel | undefined {
		return this.settings.modelThinkingLevels?.[`${provider}/${modelId}`];
	}

	getAllModelThinkingLevels(): Record<string, ThinkingLevel> {
		return { ...(this.settings.modelThinkingLevels ?? {}) };
	}

	setModelThinkingLevel(provider: string, modelId: string, level: ThinkingLevel): void {
		if (!this.globalSettings.modelThinkingLevels) {
			this.globalSettings.modelThinkingLevels = {};
		}
		this.globalSettings.modelThinkingLevels[`${provider}/${modelId}`] = level;
		this.markModified("modelThinkingLevels");
		this.save();
	}

	removeModelThinkingLevel(provider: string, modelId: string): void {
		if (!this.globalSettings.modelThinkingLevels) return;
		delete this.globalSettings.modelThinkingLevels[`${provider}/${modelId}`];
		if (Object.keys(this.globalSettings.modelThinkingLevels).length === 0) {
			delete this.globalSettings.modelThinkingLevels;
		}
		this.markModified("modelThinkingLevels");
		this.save();
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? "auto";
	}

	setTransport(transport: TransportSetting): void {
		this.globalSettings.transport = transport;
		this.markModified("transport");
		this.save();
	}

	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? true;
	}

	setCompactionEnabled(enabled: boolean): void {
		if (!this.globalSettings.compaction) {
			this.globalSettings.compaction = {};
		}
		this.globalSettings.compaction.enabled = enabled;
		this.markModified("compaction", "enabled");
		this.save();
	}

	private getCompactionTokenSetting(
		field: keyof CompactionModelOverride,
		model?: Pick<Model<string>, "provider" | "id">,
	): number | undefined {
		const compaction = this.settings.compaction;
		const ordinary = compaction?.[field];
		if (ordinary !== undefined && (typeof ordinary !== "number" || !Number.isSafeInteger(ordinary) || ordinary < 0)) {
			throw new Error(
				`Invalid compaction.${field} setting: ${String(ordinary)}. Expected a non-negative safe integer.`,
			);
		}

		const modelKey = model ? `${model.provider}/${model.id}` : undefined;
		const entry = modelKey !== undefined ? compaction?.modelOverrides?.[modelKey] : undefined;
		if (entry !== undefined && !isMergeableObject(entry)) {
			throw new Error(
				`Invalid compaction.modelOverrides["${modelKey}"] setting: ${String(entry)}. Expected an object.`,
			);
		}
		const override = entry?.[field];
		if (override !== undefined && (typeof override !== "number" || !Number.isSafeInteger(override) || override < 0)) {
			throw new Error(
				`Invalid compaction.modelOverrides["${modelKey}"].${field} setting: ${String(override)}. Expected a non-negative safe integer.`,
			);
		}
		return override ?? ordinary;
	}

	getCompactionReserveTokens(model?: Pick<Model<string>, "provider" | "id">): number {
		return this.getCompactionTokenSetting("reserveTokens", model) ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
	}

	/**
	 * Explicit keep-recent override, per model then global; undefined = adaptive
	 * (10% of the effective window, min 20k).
	 */
	getCompactionKeepRecentTokens(model?: Pick<Model<string>, "provider" | "id">): number | undefined {
		return this.getCompactionTokenSetting("keepRecentTokens", model);
	}

	/** Soft ceiling for compaction thresholds; 0 disables. Settings, then PI_COMPACTION_SOFT_CEILING_TOKENS, then 300k. */
	getCompactionSoftCeilingTokens(): number {
		return this.settings.compaction?.softCeilingTokens ?? softCeilingTokensFromEnv() ?? 300_000;
	}

	/** Model override for summarization requests, as "provider/modelId[:thinkingLevel]". */
	getCompactionModel(sessionModelProvider?: string): string | undefined {
		const configuredModel = this.settings.compaction?.model;
		if (configuredModel !== undefined) return configuredModel;
		if (!contextAwareCompactionEnabled()) return undefined;
		return sessionModelProvider === "anthropic" ? "anthropic/claude-sonnet-5:low" : "exowatt/sonnet:low";
	}

	/** Resolve each token setting through model override, ordinary setting, then built-in default (adaptive keep-recent). */
	getCompactionSettings(model?: Pick<Model<string>, "provider" | "id">): {
		enabled: boolean;
		reserveTokens: number;
		keepRecentTokens?: number;
		softCeilingTokens: number;
		model?: string;
	} {
		return {
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionReserveTokens(model),
			keepRecentTokens: this.getCompactionKeepRecentTokens(model),
			softCeilingTokens: this.getCompactionSoftCeilingTokens(),
			model: this.getCompactionModel(),
		};
	}

	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean } {
		return {
			reserveTokens: this.settings.branchSummary?.reserveTokens ?? 16384,
			skipPrompt: this.settings.branchSummary?.skipPrompt ?? false,
		};
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? false;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? true;
	}

	setRetryEnabled(enabled: boolean): void {
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		this.globalSettings.retry.enabled = enabled;
		this.markModified("retry", "enabled");
		this.save();
	}

	getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number } {
		return {
			enabled: this.getRetryEnabled(),
			maxRetries: this.settings.retry?.maxRetries ?? 3,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? 2000,
			maxAgentDelayMs: this.settings.retry?.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
		};
	}

	/** Model-stream raw-data inactivity timeout in milliseconds. Default 420s; 0 disables. */
	getStreamIdleTimeoutMs(): number {
		return (
			parseTimeoutSetting(this.settings.streamIdleTimeoutMs, "streamIdleTimeoutMs", MAX_STREAM_IDLE_TIMEOUT_MS) ??
			DEFAULT_STREAM_IDLE_TIMEOUT_MS
		);
	}

	/** Raw subagent watchdog/budget settings (minutes); resolution happens in the subagents extension. */
	getSubagentsSettings(): SubagentsSettings {
		return this.settings.subagents ?? {};
	}

	getAgentMailEnabled(): boolean {
		return this.settings.agentMail?.enabled !== false;
	}

	/** Resolved workspace-state classifier settings. */
	getSessionStateSettings(): SessionStateSettings {
		return { classifier: "llm", model: "exowatt/luna", ...this.settings.sessionState };
	}

	/**
	 * Resolved refusal-escalation config. `PI_REFUSAL_FALLBACK_CHAIN` overrides the
	 * settings chain for one run (`"off"`/`"none"` disables escalation entirely),
	 * which is how a session opts out without editing settings.json.
	 */
	getRefusalFallbackSettings(): { enabled: boolean; chain: string[]; sticky: boolean } {
		const configured = this.settings.refusalFallback;
		const envChain = process.env.PI_REFUSAL_FALLBACK_CHAIN?.trim();
		if (envChain === "off" || envChain === "none") {
			return { enabled: false, chain: [], sticky: configured?.sticky ?? true };
		}
		const chain =
			envChain && envChain.length > 0
				? envChain
						.split(",")
						.map((ref) => ref.trim())
						.filter((ref) => ref.length > 0)
				: (configured?.chain ?? []);
		return {
			enabled: configured?.enabled ?? true,
			chain,
			sticky: configured?.sticky ?? true,
		};
	}

	/**
	 * Resolved provider-outage rerouting config. `PI_ERROR_FALLBACK_CHAIN`
	 * overrides the settings chain for one run (`"off"`/`"none"` disables
	 * rerouting entirely), mirroring `PI_REFUSAL_FALLBACK_CHAIN`. An unset chain
	 * falls back to {@link DEFAULT_ERROR_FALLBACK_CHAIN}.
	 */
	getErrorFallbackSettings(): { enabled: boolean; chain: string[]; sticky: boolean } {
		const configured = this.settings.errorFallback;
		const envChain = process.env.PI_ERROR_FALLBACK_CHAIN?.trim();
		if (envChain === "off" || envChain === "none") {
			return { enabled: false, chain: [], sticky: configured?.sticky ?? false };
		}
		const envRefs =
			envChain && envChain.length > 0
				? envChain
						.split(",")
						.map((ref) => ref.trim())
						.filter((ref) => ref.length > 0)
				: [];
		const chain = envRefs.length > 0 ? envRefs : (configured?.chain ?? DEFAULT_ERROR_FALLBACK_CHAIN);
		// Setting a chain in the environment is as explicit as writing one in
		// settings.json: the same variable spells "off"/"none" to disable, so naming
		// rungs means asking for them. Without this, an RPC host that exported
		// PI_ERROR_FALLBACK_CHAIN got the host-managed default (off) and its chain was
		// read, parsed, and then ignored.
		const enabled = configured?.enabled ?? (envRefs.length > 0 || !this.hostManagedModelSelection);
		return {
			enabled,
			chain,
			sticky: configured?.sticky ?? false,
		};
	}

	/**
	 * Declare that a host UI owns model selection for this process (RPC mode).
	 *
	 * A silent reroute is a defensible default when the human watching the
	 * transcript is the one who picked the model: they see the reroute line and
	 * can switch back. A host driving phi over RPC has its own model picker and
	 * its own idea of the selected model, and nothing in the protocol made it
	 * re-read that state — so a reroute left the host labelling a turn with one
	 * model that phi served from another, including the thinking level the
	 * host's picker still believed applied.
	 *
	 * `errorFallback` therefore stays off there unless the settings file turns it
	 * on explicitly; an explicit `errorFallback.enabled` always wins.
	 */
	setHostManagedModelSelection(hostManaged: boolean): void {
		this.hostManagedModelSelection = hostManaged;
	}

	getHttpIdleTimeoutMs(): number {
		return parseTimeoutSetting(this.settings.httpIdleTimeoutMs, "httpIdleTimeoutMs") ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}

	setHttpIdleTimeoutMs(timeoutMs: number): void {
		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error(`Invalid httpIdleTimeoutMs setting: ${String(timeoutMs)}`);
		}
		this.globalSettings.httpIdleTimeoutMs = Math.floor(timeoutMs);
		this.markModified("httpIdleTimeoutMs");
		this.save();
	}

	/** Read from global settings only because warming costs money. */
	getCacheWarmingMode(): CacheWarmingMode {
		const mode = this.globalSettings.cacheWarming;
		return mode !== undefined && CACHE_WARMING_MODES.includes(mode) ? mode : "streaming";
	}

	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.globalSettings.cacheWarming = mode;
		this.markModified("cacheWarming");
		this.save();
	}

	getProviderRetrySettings(): { timeoutMs?: number; maxRetries?: number; maxRetryDelayMs: number } {
		return {
			timeoutMs: this.settings.retry?.provider?.timeoutMs,
			maxRetries: this.settings.retry?.provider?.maxRetries,
			maxRetryDelayMs: this.settings.retry?.provider?.maxRetryDelayMs ?? 60000,
		};
	}

	getWebSocketConnectTimeoutMs(): number | undefined {
		return parseTimeoutSetting(this.settings.websocketConnectTimeoutMs, "websocketConnectTimeoutMs");
	}

	getHideThinkingBlock(): boolean {
		return this.settings.hideThinkingBlock ?? false;
	}

	getShowCacheMissNotices(): boolean {
		return this.settings.showCacheMissNotices ?? false;
	}

	getExternalEditorCommand(): string {
		const configuredEditor = this.settings.externalEditor;
		if (typeof configuredEditor === "string" && configuredEditor.trim() !== "") {
			return configuredEditor;
		}
		const environmentEditor = process.env.VISUAL || process.env.EDITOR;
		if (environmentEditor) {
			return environmentEditor;
		}
		return process.platform === "win32" ? "notepad" : "nano";
	}

	setHideThinkingBlock(hide: boolean): void {
		this.globalSettings.hideThinkingBlock = hide;
		this.markModified("hideThinkingBlock");
		this.save();
	}

	setShowCacheMissNotices(show: boolean): void {
		this.globalSettings.showCacheMissNotices = show;
		this.markModified("showCacheMissNotices");
		this.save();
	}

	getShellPath(): string | undefined {
		const shellPath = this.settings.shellPath;
		return shellPath ? normalizePath(shellPath) : shellPath;
	}

	setShellPath(path: string | undefined): void {
		this.globalSettings.shellPath = path;
		this.markModified("shellPath");
		this.save();
	}

	getQuietStartup(): QuietStartup {
		const value = this.settings.quietStartup;
		return value === true || value === "header" ? value : false;
	}

	setQuietStartup(quiet: QuietStartup): void {
		this.globalSettings.quietStartup = quiet;
		this.markModified("quietStartup");
		this.save();
	}

	getDefaultProjectTrust(): DefaultProjectTrust {
		const value = this.globalSettings.defaultProjectTrust;
		return value === "always" || value === "never" ? value : "ask";
	}

	setDefaultProjectTrust(defaultProjectTrust: DefaultProjectTrust): void {
		this.globalSettings.defaultProjectTrust = defaultProjectTrust;
		this.markModified("defaultProjectTrust");
		this.save();
	}

	getShellCommandPrefix(): string | undefined {
		return this.settings.shellCommandPrefix;
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.globalSettings.shellCommandPrefix = prefix;
		this.markModified("shellCommandPrefix");
		this.save();
	}

	getNpmCommand(): string[] | undefined {
		return this.settings.npmCommand ? [...this.settings.npmCommand] : undefined;
	}

	setNpmCommand(command: string[] | undefined): void {
		this.globalSettings.npmCommand = command ? [...command] : undefined;
		this.markModified("npmCommand");
		this.save();
	}

	getCollapseChangelog(): boolean {
		return this.settings.collapseChangelog ?? false;
	}

	setCollapseChangelog(collapse: boolean): void {
		this.globalSettings.collapseChangelog = collapse;
		this.markModified("collapseChangelog");
		this.save();
	}

	getEnableInstallTelemetry(): boolean {
		// Exowatt fork: defaults to false (upstream defaults to true). The ping
		// goes to pi.dev; PI_TELEMETRY=1 still opts in. See core/exowatt-hardening.ts.
		return this.settings.enableInstallTelemetry ?? false;
	}

	setEnableInstallTelemetry(enabled: boolean): void {
		this.globalSettings.enableInstallTelemetry = enabled;
		this.markModified("enableInstallTelemetry");
		this.save();
	}

	getEnableAnalytics(): boolean {
		return this.settings.enableAnalytics ?? false;
	}

	getTrackingId(): string | undefined {
		return this.settings.trackingId;
	}

	/** Set the analytics opt-in preference; generates a tracking identifier on first opt-in */
	setEnableAnalytics(enabled: boolean): void {
		this.globalSettings.enableAnalytics = enabled;
		this.markModified("enableAnalytics");
		if (enabled && !this.globalSettings.trackingId) {
			this.globalSettings.trackingId = randomUUID();
			this.markModified("trackingId");
		}
		this.save();
	}

	/**
	 * Stable ID of this installation, e.g. sent to OpenAI as its agent host ID.
	 * Created on first use. Project settings are ignored so a committed project
	 * settings file cannot give every clone the same ID.
	 */
	getOrCreateDeviceId(): string {
		if (!this.globalSettings.deviceId) {
			this.globalSettings.deviceId = randomUUID();
			this.markModified("deviceId");
			this.save();
		}
		return this.globalSettings.deviceId;
	}

	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}

	setPackages(packages: PackageSource[]): void {
		this.globalSettings.packages = packages;
		this.markModified("packages");
		this.save();
	}

	setProjectPackages(packages: PackageSource[]): void {
		this.updateProjectSettings("packages", (settings) => {
			settings.packages = packages;
		});
	}

	getExtensionPaths(): string[] {
		return [...(this.settings.extensions ?? [])];
	}

	setExtensionPaths(paths: string[]): void {
		this.globalSettings.extensions = paths;
		this.markModified("extensions");
		this.save();
	}

	setProjectExtensionPaths(paths: string[]): void {
		this.updateProjectSettings("extensions", (settings) => {
			settings.extensions = paths;
		});
	}

	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}

	setSkillPaths(paths: string[]): void {
		this.globalSettings.skills = paths;
		this.markModified("skills");
		this.save();
	}

	setProjectSkillPaths(paths: string[]): void {
		this.updateProjectSettings("skills", (settings) => {
			settings.skills = paths;
		});
	}

	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.globalSettings.prompts = paths;
		this.markModified("prompts");
		this.save();
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		this.updateProjectSettings("prompts", (settings) => {
			settings.prompts = paths;
		});
	}

	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}

	setThemePaths(paths: string[]): void {
		this.globalSettings.themes = paths;
		this.markModified("themes");
		this.save();
	}

	setProjectThemePaths(paths: string[]): void {
		this.updateProjectSettings("themes", (settings) => {
			settings.themes = paths;
		});
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? true;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.globalSettings.enableSkillCommands = enabled;
		this.markModified("enableSkillCommands");
		this.save();
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}

	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities> {
		const terminal = this.settings.terminal;
		const images = terminal?.images;
		return {
			...(images === "kitty" || images === "iterm2" ? { images } : images === false ? { images: null } : {}),
			...(typeof terminal?.trueColor === "boolean" ? { trueColor: terminal.trueColor } : {}),
			...(typeof terminal?.hyperlinks === "boolean" ? { hyperlinks: terminal.hyperlinks } : {}),
		};
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? true;
	}

	setShowImages(show: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showImages = show;
		this.markModified("terminal", "showImages");
		this.save();
	}

	getImageWidthCells(): number {
		const width = this.settings.terminal?.imageWidthCells;
		if (typeof width !== "number" || !Number.isFinite(width)) {
			return 60;
		}
		return Math.max(1, Math.floor(width));
	}

	setImageWidthCells(width: number): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.imageWidthCells = Math.max(1, Math.floor(width));
		this.markModified("terminal", "imageWidthCells");
		this.save();
	}

	getClearOnShrink(): boolean {
		// Settings takes precedence, then env var, then default false
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		return process.env.PI_CLEAR_ON_SHRINK === "1";
	}

	setClearOnShrink(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.clearOnShrink = enabled;
		this.markModified("terminal", "clearOnShrink");
		this.save();
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? false;
	}

	setShowTerminalProgress(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showTerminalProgress = enabled;
		this.markModified("terminal", "showTerminalProgress");
		this.save();
	}

	getTuiMode(): TuiMode {
		// `uiMode` is the phi ≤ 0.83 spelling of this key (early port of fullscreen mode).
		const mode = this.settings.tuiMode ?? this.settings.uiMode;
		return mode === "regular" ? "regular" : "fullscreen";
	}

	setTuiMode(mode: TuiMode): void {
		this.globalSettings.tuiMode = mode;
		this.markModified("tuiMode");
		this.save();
	}

	getFullscreenExitOutput(): FullscreenExitOutput {
		return this.settings.fullscreenExitOutput === "resume-hint" ? "resume-hint" : "transcript";
	}

	setFullscreenExitOutput(output: FullscreenExitOutput): void {
		this.globalSettings.fullscreenExitOutput = output;
		this.markModified("fullscreenExitOutput");
		this.save();
	}

	getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = this.settings.fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : "auto";
	}

	setFullscreenScrollbar(mode: ScrollViewScrollbar): void {
		this.globalSettings.fullscreenScrollbar = mode;
		this.markModified("fullscreenScrollbar");
		this.save();
	}

	getFullscreenCopyOnSelect(): boolean {
		return this.settings.fullscreenCopyOnSelect ?? true;
	}

	setFullscreenCopyOnSelect(enabled: boolean): void {
		this.globalSettings.fullscreenCopyOnSelect = enabled;
		this.markModified("fullscreenCopyOnSelect");
		this.save();
	}

	getFullscreenWheelScrollLines(): WheelScrollLines {
		const lines = this.settings.fullscreenWheelScrollLines;
		return typeof lines === "number" && Number.isFinite(lines)
			? Math.max(1, Math.min(100, Math.floor(lines)))
			: "auto";
	}

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void {
		this.globalSettings.fullscreenWheelScrollLines =
			lines === "auto" ? lines : Math.max(1, Math.min(100, Math.floor(lines)));
		this.markModified("fullscreenWheelScrollLines");
		this.save();
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? true;
	}

	setImageAutoResize(enabled: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.autoResize = enabled;
		this.markModified("images", "autoResize");
		this.save();
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? false;
	}

	setBlockImages(blocked: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.blockImages = blocked;
		this.markModified("images", "blockImages");
		this.save();
	}

	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}

	/** The resolved `defaultTools` selection, or undefined when no settings layer sets it. */
	getDefaultTools(): string[] | undefined {
		const tools = this.settings.defaultTools;
		if (tools === undefined) return undefined;
		return resolveDefaultTools(Array.isArray(tools) ? tools.filter((tool) => typeof tool === "string") : []);
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.globalSettings.enabledModels = patterns;
		this.markModified("enabledModels");
		this.save();
	}

	getDoubleEscapeAction(): "fork" | "tree" | "none" {
		return this.settings.doubleEscapeAction ?? "tree";
	}

	setDoubleEscapeAction(action: "fork" | "tree" | "none"): void {
		this.globalSettings.doubleEscapeAction = action;
		this.markModified("doubleEscapeAction");
		this.save();
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : "default";
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.globalSettings.treeFilterMode = mode;
		this.markModified("treeFilterMode");
		this.save();
	}

	getShowHardwareCursor(): boolean {
		return this.settings.showHardwareCursor ?? process.env.PI_HARDWARE_CURSOR === "1";
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.globalSettings.showHardwareCursor = enabled;
		this.markModified("showHardwareCursor");
		this.save();
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? 0;
	}

	setEditorPaddingX(padding: number): void {
		this.globalSettings.editorPaddingX = Math.max(0, Math.min(3, Math.floor(padding)));
		this.markModified("editorPaddingX");
		this.save();
	}

	getOutputPad(): 0 | 1 {
		return this.settings.outputPad === 0 ? 0 : 1;
	}

	/**
	 * Lines of output a collapsed tool result shows.
	 *
	 * Uniform across tools on purpose: before this existed every tool picked its
	 * own number (read 10, grep 15, ls/find 20, bash 5) and anything without a
	 * renderer — every MCP and extension tool — printed its entire output, which
	 * is how one tool call buries a conversation. `ctrl+o` still expands.
	 */
	getToolOutputLines(): number {
		const configured = this.settings.toolOutputLines;
		if (configured === undefined || !Number.isFinite(configured)) return 5;
		return Math.max(0, Math.min(200, Math.floor(configured)));
	}

	setToolOutputLines(lines: number): void {
		this.globalSettings.toolOutputLines = Math.max(0, Math.min(200, Math.floor(lines)));
		this.markModified("toolOutputLines");
		this.save();
	}

	getToolDisplay(): "minimal" | "compact" | "full" {
		const configured = this.settings.toolDisplay;
		if (configured === "compact" || configured === "full") return configured;
		return "minimal";
	}

	setToolDisplay(mode: "minimal" | "compact" | "full"): void {
		this.globalSettings.toolDisplay = mode;
		this.markModified("toolDisplay");
		this.save();
	}

	setOutputPad(padding: 0 | 1): void {
		this.globalSettings.outputPad = padding;
		this.markModified("outputPad");
		this.save();
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? 5;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.globalSettings.autocompleteMaxVisible = Math.max(3, Math.min(20, Math.floor(maxVisible)));
		this.markModified("autocompleteMaxVisible");
		this.save();
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? "  ";
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : "streaming";
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.mermaid = mode;
		this.markModified("markdown", "mermaid");
		this.save();
	}

	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}

	setWarnings(warnings: WarningSettings): void {
		this.globalSettings.warnings = { ...warnings };
		this.markModified("warnings");
		this.save();
	}

	getLoopMaxIterations(): number {
		const configured = this.settings.loop?.maxIterations;
		if (configured === undefined || !Number.isFinite(configured)) return 12;
		return Math.max(1, Math.min(100, Math.floor(configured)));
	}

	setLoopMaxIterations(maxIterations: number): void {
		const value = Number.isFinite(maxIterations) ? Math.max(1, Math.min(100, Math.floor(maxIterations))) : 12;
		this.globalSettings.loop = { ...this.globalSettings.loop, maxIterations: value };
		this.markModified("loop");
		this.save();
	}

	getLoopMaxWallTimeMs(): number {
		const configured = this.settings.loop?.maxWallTimeMs;
		if (configured === undefined || !Number.isFinite(configured)) return 7_200_000;
		return Math.max(1_000, Math.min(86_400_000, Math.floor(configured)));
	}

	setLoopMaxWallTimeMs(maxWallTimeMs: number): void {
		const value = Number.isFinite(maxWallTimeMs)
			? Math.max(1_000, Math.min(86_400_000, Math.floor(maxWallTimeMs)))
			: 7_200_000;
		this.globalSettings.loop = { ...this.globalSettings.loop, maxWallTimeMs: value };
		this.markModified("loop");
		this.save();
	}

	getLoopMaxCostUsd(): number | undefined {
		const configured = this.settings.loop?.maxCostUsd;
		if (configured === undefined || !Number.isFinite(configured) || configured <= 0) return undefined;
		return configured;
	}

	setLoopMaxCostUsd(maxCostUsd: number): void {
		const value = Number.isFinite(maxCostUsd) && maxCostUsd > 0 ? maxCostUsd : undefined;
		this.globalSettings.loop = { ...this.globalSettings.loop, maxCostUsd: value };
		this.markModified("loop");
		this.save();
	}

	getLoopCheckTimeoutMs(): number {
		const configured = this.settings.loop?.checkTimeoutMs;
		if (configured === undefined || !Number.isFinite(configured)) return 600_000;
		return Math.max(1_000, Math.min(86_400_000, Math.floor(configured)));
	}

	setLoopCheckTimeoutMs(checkTimeoutMs: number): void {
		const value = Number.isFinite(checkTimeoutMs)
			? Math.max(1_000, Math.min(86_400_000, Math.floor(checkTimeoutMs)))
			: 600_000;
		this.globalSettings.loop = { ...this.globalSettings.loop, checkTimeoutMs: value };
		this.markModified("loop");
		this.save();
	}

	getLoopEvaluatorModel(): string | undefined {
		const configured = this.settings.loop?.evaluatorModel;
		return typeof configured === "string" ? configured : undefined;
	}

	setLoopEvaluatorModel(evaluatorModel: string | undefined): void {
		this.globalSettings.loop = { ...this.globalSettings.loop, evaluatorModel };
		this.markModified("loop");
		this.save();
	}

	getLoopEvaluatorConfidence(): number {
		const configured = this.settings.loop?.evaluatorConfidence;
		if (configured === undefined || !Number.isFinite(configured)) return 0.85;
		return Math.max(0.5, Math.min(1, configured));
	}

	setLoopEvaluatorConfidence(evaluatorConfidence: number): void {
		const value = Number.isFinite(evaluatorConfidence) ? Math.max(0.5, Math.min(1, evaluatorConfidence)) : 0.85;
		this.globalSettings.loop = { ...this.globalSettings.loop, evaluatorConfidence: value };
		this.markModified("loop");
		this.save();
	}

	getLoopMaxCheckOutputBytes(): number {
		const configured = this.settings.loop?.maxCheckOutputBytes;
		if (configured === undefined || !Number.isFinite(configured)) return 65_536;
		return Math.max(1_024, Math.min(1_048_576, Math.floor(configured)));
	}

	setLoopMaxCheckOutputBytes(maxCheckOutputBytes: number): void {
		const value = Number.isFinite(maxCheckOutputBytes)
			? Math.max(1_024, Math.min(1_048_576, Math.floor(maxCheckOutputBytes)))
			: 65_536;
		this.globalSettings.loop = { ...this.globalSettings.loop, maxCheckOutputBytes: value };
		this.markModified("loop");
		this.save();
	}

	/** Model override for /btw side queries. Undefined = use the current main-session model. */
	getBtwModel(): string | undefined {
		return this.settings.btw?.model;
	}

	setBtwModel(model: string | undefined): void {
		this.globalSettings.btw = { ...this.globalSettings.btw, model };
		this.markModified("btw");
		this.save();
	}

	/** Whether completed /btw answers are persisted to the TUI transcript. Default: true. */
	getBtwPersist(): boolean {
		return this.settings.btw?.persist ?? true;
	}

	setBtwPersist(persist: boolean): void {
		this.globalSettings.btw = { ...this.globalSettings.btw, persist };
		this.markModified("btw");
		this.save();
	}

	/** Maximum Q&A pairs kept in the /btw in-memory history. Default: 20. Clamped to [1, 100]. */
	getBtwMaxHistory(): number {
		const configured = this.settings.btw?.maxHistory;
		if (configured === undefined || !Number.isFinite(configured)) return 20;
		return Math.max(1, Math.min(100, Math.floor(configured)));
	}

	setBtwMaxHistory(maxHistory: number): void {
		const clamped = Math.max(1, Math.min(100, Math.floor(maxHistory)));
		this.globalSettings.btw = { ...this.globalSettings.btw, maxHistory: clamped };
		this.markModified("btw");
		this.save();
	}
}
