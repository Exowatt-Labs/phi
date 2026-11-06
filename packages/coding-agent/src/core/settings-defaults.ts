import { DEFAULT_MAX_AGENT_RETRY_DELAY_MS } from "@earendil-works/pi-ai/utils/retry";
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS } from "@earendil-works/pi-ai/utils/stream-idle-guard";

/** Runtime defaults shared by settings accessors and the published JSON Schema. */
export const SETTINGS_DEFAULTS = {
	transport: "auto",
	sessionShareDestination: "auto",
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	compaction: {
		enabled: true,
		reserveTokens: 16384,
		keepRecentTokens: 20000,
	},
	branchSummary: {
		reserveTokens: 16384,
		skipPrompt: false,
	},
	retry: {
		enabled: true,
		maxRetries: 3,
		baseDelayMs: 2000,
		maxAgentDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
		provider: {
			maxRetryDelayMs: 60000,
		},
	},
	hideThinkingBlock: false,
	showCacheMissNotices: false,
	quietStartup: false,
	defaultProjectTrust: "ask",
	collapseChangelog: false,
	// Exowatt fork: opt-in. When on, a newer phi release on the Forca feed installs itself.
	autoUpdate: false,
	// Exowatt fork: off (upstream: true). The ping goes to pi.dev; PI_TELEMETRY=1 still opts in.
	enableInstallTelemetry: false,
	enableAnalytics: false,
	enableSkillCommands: true,
	terminal: {
		showImages: true,
		imageWidthCells: 60,
		clearOnShrink: false,
		showTerminalProgress: false,
	},
	images: {
		autoResize: true,
		blockImages: false,
	},
	doubleEscapeAction: "tree",
	treeFilterMode: "default",
	editorPaddingX: 0,
	outputPad: 1,
	autocompleteMaxVisible: 5,
	markdown: {
		codeBlockIndent: "  ",
		mermaid: "streaming",
	},
	warnings: {
		anthropicExtraUsage: true,
	},
	codemode: {
		mode: "on",
		inlineBudget: 3000,
	},
	cacheWarming: "streaming",
	tuiMode: "fullscreen",
	fullscreenExitOutput: "transcript",
	fullscreenScrollbar: "auto",
	fullscreenCopyOnSelect: true,
	fullscreenWheelScrollLines: "auto",
} as const;

/** phi's own settings defaults, shared by the settings accessors and the published JSON Schema. */
export const PHI_SETTINGS_DEFAULTS = {
	serviceTier: "default",
	compaction: {
		softCeilingTokens: 300_000,
	},
	agentMail: {
		enabled: true,
	},
	refusalFallback: {
		enabled: true,
		sticky: true,
	},
	errorFallback: {
		enabled: true,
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
		chain: ["anthropic/claude-fable-5", "anthropic/claude-opus-5", "exowatt/claude-opus-5", "exowatt/opus"],
		sticky: false,
	},
	toolOutputLines: 5,
	toolDisplay: "minimal",
	streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	btw: {
		persist: true,
		maxHistory: 20,
	},
	loop: {
		maxIterations: 12,
		maxWallTimeMs: 7_200_000,
		checkTimeoutMs: 600_000,
		evaluatorConfidence: 0.85,
		maxCheckOutputBytes: 65_536,
	},
	sessionState: {
		classifier: "llm",
		model: "exowatt/luna",
	},
} as const;
