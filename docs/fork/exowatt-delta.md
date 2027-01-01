# Exowatt delta

What this fork changes relative to [earendil-works/pi](https://github.com/earendil-works/pi).
The policy is to keep the delta **small, additive, and enumerable** — anything generally useful
should be offered upstream instead of growing private divergence.

## Current delta

| Change | Commit / PR | Why |
|---|---|---|
| Headless MCP OAuth fails fast instead of holding the login lock: `PHI_MCP_BROWSER_AUTH` is honoured on Linux only when `DISPLAY`/`WAYLAND_DISPLAY` is set, servers whose sign-in fails are negative-cached in `find_mcp_tools`, and a server without a token reports "needs a sign-in… `phi mcp login`" (`extensions/mcp/{config,finder,index,runtime}.ts`, `oauth/provider.ts`, `docs/mcp.md`) | [#105](https://github.com/Exowatt-Labs/phi/pull/105) | P3 and `-p` runs on VMs cannot complete a browser login; a stuck login held `~/.mcp-auth` locks for every later phi process. Merged into the 1.4.0 sync as the last `origin/main` merge; behaviour verified in the P3 matrix (row m). |
| phi remote: `phi remote` hub (`src/remote/**`), `remote` built-in extension (`src/extensions/remote/**`), docs `remote.md` / `remote-protocol.md`, so every phi session on a machine can be seen and driven from the phi iPhone app | [#108](https://github.com/Exowatt-Labs/phi/pull/108) | Exowatt-only product surface; merged into the 1.4.0 sync tree unchanged (its suites pass on upstream 1.4.0 APIs). |
| Native Windows installer (`installer/windows/`): versioned machine setup, per-user LiteLLM wizard and Credential Manager, bundled Git/fd/ripgrep, silent MDM commands and detection | this repo | Windows machines can install Phi without WSL and connect an individually minted key. Unsigned candidates are explicitly excluded from production rollout pending signing, lifecycle validation and an MDM pilot. |
| Refreshed-catalog build compatibility: OpenCode Go registers the Google API already emitted by its generator; provider tests use available Sonnet entries and an explicit retired-model effort fixture | this repo | A fresh model-data hydration otherwise fails both package compilation and root type checks, blocking the native Windows build. |
| Scoped RPC model discovery and service-tier controls (`get_available_models`, `scope: "all"`, `serviceTiers`, `set_service_tier`) plus Codex Fast forwarding in `streamSimple()` | this repo | P3 and other hosts now see the configured Phi shortlist instead of every authenticated catalog model. Supported Claude and Codex models advertise Fast capability; a host can change it per session without changing global settings. Codex Fast reaches both transports, and speed/cost reflect the served tier. |
| Spend attribution context (`src/core/attribution.ts`) feeding gateway request labels (`x-litellm-session-id`, `x-litellm-tags`, `x-litellm-spend-logs-metadata` on Exowatt-gateway requests only; wired in `core/model-runtime.ts` and `core/sdk.ts`, with the resolved request model passed to `transformHeaders` in `packages/ai/src/models.ts`) and the built-in `telemetry` extension (`src/extensions/telemetry/`, port of the out-of-tree `phi-otel`; old copies are skipped by `isLegacyPhiOtelExtensionPath` in `core/resource-loader.ts`); subagents inherit `PHI_ROOT_SESSION_ID` / `PHI_CLIENT` | this repo | Gateway SpendLogs and phi telemetry could only split spend by person × day × model; one person also split across several git emails and P3 sessions reported as `print`. Now spend splits by repo, P3 project/thread, session (rolled up to its root), agent kind, host and client, with no gateway config change and no new dependency. See [Spend attribution and telemetry](../attribution.md). |
| Removed all upstream GitHub Actions workflows | `2976043` | Upstream CI (release, publish, skill round-trip matrix) isn't applicable to the private fork; it ran red and consumed runners. Exowatt adds back only what we need (docs deploy). |
| Added Exowatt docs site (`mkdocs.yml`, `docs/`, `Taskfile.yml`, `docs-requirements.txt`, `.woodpecker/docs.yaml`) | this repo | House-standard docs + proposals home at [phi.docs.exowatt.com](https://phi.docs.exowatt.com). |
| Rebranded the CLI to **phi** (`piConfig.name`, `bin: {phi, pi}`, hardcoded display strings → `APP_NAME`) | this repo | The product name at Exowatt. Storage and protocol identity stay `pi`-shaped — the rule and the full display/functional table live in [Branding](branding.md). |
| phi's block **φ** logo: TUI header (`phiLogoLines()` in `components/pi-logo.ts`, picked in `interactive-mode.ts` when `APP_NAME` is `phi`), docs logo/favicon (`docs/assets/`, `theme` in `mkdocs.yml`), Windows icon (`installer/windows/phi.ico`, `Directory.Build.props`, NSIS `MUI_ICON`), OAuth callback page (`packages/ai/src/utils/oauth-page.ts`) | this repo | phi showed only a text wordmark and upstream's icons. Upstream builds keep the π logo and its click animation; Apple Terminal keeps the wordmark. Grid, path and uses in [Branding](branding.md#the-logo). |
| `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` kept working alongside the derived `PHI_*` names (`config.ts` helpers `getEnvAgentDir()` / `getEnvSessionDir()`) | this repo | The rename flips the derived env-var names; Forca and existing docs set the `PI_*` spellings. |
| Internal binary distribution on Roadrunner (`.woodpecker/release.yaml`, `.woodpecker/promote.yaml`, `scripts/roadrunner-release.{sh,mjs}`, `scripts/roadrunner-promote.sh`, `scripts/phi-install.sh`, `scripts/upload-to-forca-feed.mjs`, `BIN_NAME` in `scripts/build-binaries.sh`) | this repo | Ship phi candidates and explicitly promoted LKG builds to the team without public npm or GitHub Actions — see [Install phi](../install.md). |
| Stable external-tool gateway credential contract (`phi auth token`) | [PR #53](https://github.com/Exowatt-Labs/phi/pull/53) | Distributed desktop apps and CLIs use each person's phi-login-bound LiteLLM key without depending on the private `auth.json` layout or receiving upstream OAuth credentials — see [External-tool access to the gateway token](../auth-token.md). |
| Built-in updater (`src/extensions/updater/`) with monotonic release ordering and immutable-archive installs | `00a6d9f4` | The flat feed is mutable. Raw release-id inequality allowed `/upgrade` to install an older LKG; phi now accepts only a consistently newer version/run/attempt and pins the download to the vetted archive. |
| `phi update self` / `phi update` on compiled (bun-binary) builds routes to that updater (`runCompiledSelfUpdate` in `package-manager-cli.ts`, `inspectPhiUpdate` in `updater/version.ts`) instead of upstream's pi.dev + npm plan | this repo | Upstream self-update would replace phi with public pi; before this the command only printed "re-run the installer". Now the CLI and `/upgrade` share one feed-backed path; `--force` reinstalls the feed's current release. |
| Outbound-network defaults hardened: install telemetry, pi.dev version check and the pi.dev model-catalog overlay are all **off unless opted in**, and `/share` no longer uploads to a GitHub gist by default (`src/core/exowatt-hardening.ts` + four one-line call sites) | this repo | Upstream reaches pi.dev on its own initiative and `/share` pushes a full transcript off Exowatt infrastructure. Defaults are flipped rather than code paths deleted, so the delta stays small and every switch can be turned back on — see [Hardening](#hardening) below. |
| Server-side refusal fallback for first-party Anthropic API-key requests (`server-side-fallback-2026-07-01` beta + `fallbacks` param, `PI_ANTHROPIC_FALLBACKS`) | `4f7ea10` | A safety-classifier decline used to kill the agent turn with a bare error. The API can retry it on another model inside the same stream. Not available on OAuth (subscription) auth, which is what motivated the client-side ladder below. |
| Client-side refusal ladder: `AssistantMessage.refusal`, `isRefusalAssistantError()`, `refusalFallback` settings, escalation in `agent-session.ts` | `2db2b09` | Escalates a declined turn to the next model in a configured chain, across providers and on OAuth — see [Refusal fallback](#refusal-fallback) below. |
| Client-side error-fallback ladder: `isProviderUnavailableAssistantError()`, `errorFallback` settings (default chain `anthropic/claude-fable-5` → `anthropic/claude-opus-5` → `exowatt/claude-opus-5` → `exowatt/opus`), rerouting in `agent-session.ts` | `738d916` | A provider outage (the 2026-08-06 Bedrock Mantle 503s behind the gateway, quota exhaustion) used to burn the retry budget against a dead endpoint and surface the error. The turn now reroutes to Anthropic-direct Fable/Opus immediately, with gateway Opus as the tail — see [Error fallback](#error-fallback) below. |
| Built-in `hub` extension (`packages/coding-agent/src/extensions/hub/`, one line in `src/extensions/index.ts`) | this repo | Every phi binary can export/import/share agent configuration from minute 0 against [phi-hub](https://github.com/Exowatt-Labs/phi-hub). Ships built-in rather than as an installable package precisely because a config-sharing tool you must first install solves nothing. Imports stay isolated behind a single `packages` entry. Includes a first-class `models` bundle kind: a shared `models.json` (published as `models/models.json`) whose credential fields must be `$ENV`/`!command` indirection, layered beneath the recipient's own `models.json` at startup/reload — see [Sharing config with the phi hub](hub-sharing.md). |
| OpenAI service-tier controls: `--service-tier` (`fast`, `default`, `flex`, explicit `ultrafast`), a `serviceTier` setting + `/settings` row, `SimpleStreamOptions.serviceTier`, Chat Completions + Responses serialization, response-tier-aware cost multipliers, the tier in the footer, and a local guard that refuses `fast` on Amazon Bedrock `/openai/v1` models without a known fast tier (`getUnsupportedFastServiceTierError()`, e.g. GPT-6 Sol) | this repo | The GPT-5.6 line sells Fast mode (up to 2.5× faster, 2× the price) and Flex (0.5×). Billing follows the tier the response reports, so a ramp-limit downgrade is charged as standard. `ultrafast` is sent verbatim (Bedrock UltraFast; 6× only where known, GPT-6 Astra); Bedrock has no `fast` spelling and rejects `ultrafast`/`priority` for Sol on Mantle and on the Runtime `us.`/`global.` profiles, so phi fails such a request locally with an actionable error instead of sending an invalid tier — see [Service tiers](service-tiers.md#gpt-6-astra-ultrafast-on-bedrock). |
| Anthropic fast mode + `/fast`: `speed: "fast"` with the `fast-mode-2026-02-01` beta on first-party Opus 5.5/5/4.8 (`supportsFastMode()`, `compat.supportsFastMode`, `compat.fastModeCostMultiplier`), `AssistantMessage.speed` from `usage.speed` driving 2× billing, one standard-speed retry + process-wide cooldown when the API refuses fast mode, and a session-scoped `/fast` toggle (`AgentSession.setFastMode`, persisted `service_tier` entry, `↯ fast` footer) | this repo | Claude Code's `/fast`, for the model line the team actually runs on natively. Session-scoped on purpose: `subagent` spawns fresh `phi` processes that read `settings.json`, so a persisted toggle would silently double a swarm's Anthropic bill. Cost follows what the response reports, and a refused fast request still completes the turn at standard speed — see [Service tiers](service-tiers.md#anthropic-fast-mode). |
| Native GPT-5.6 Mantle support for canonical Exowatt `sol`/`terra`/`luna` aliases: narrowly scoped legacy-config migration to OpenAI Responses, 1M context metadata, request-wide Mantle long-context cost tiers above 272K, session-derived cache keys, 30-minute explicit cache mode, and a stable-instruction breakpoint | this repo | The old Chat Completions bridge hid the GPT-5.6 Responses cache contract and produced poor cache reuse on large sessions. The migration is in memory, leaves user files untouched, preserves `maxTokens`, and matches only the `exowatt` provider at `https://llm.dev.exowatt.com`; direct OpenAI models keep their separate 272K defaults. |
| Built-in `/btw` command (non-blocking side questions) — `core/side-question.ts`, `BtwPanel` TUI component, Phase 0 reference spike at `packages/coding-agent/examples/extensions/btw.ts`, settings `btw.model`/`btw.persist`/`btw.maxHistory` | this repo | Ask a question while the main agent turn streams without interrupting it. Full behaviour documented in [`/btw`](../btw.md). |
| Built-in `memory` extension (`packages/coding-agent/src/extensions/memory/`, one line in `src/extensions/index.ts`, shared encoder `src/core/project-dir-name.ts`) | this repo | Claude Code-style persistent per-project memory: auto-loaded MEMORY.md index + one-fact-per-file details maintained by the agent's own tools — see [Memory](../memory.md). Candidate for upstreaming. |
| Seamless compaction lifecycle: mid-run threshold compaction at tool-calling turn boundaries (with trailing tool-result estimation), gateway `max_output_tokens` 400s recognized as overflow, turn-starting inputs (prompts, `subagent-results`) queued during compaction instead of racing its state rebuild, no stacked compactions, post-compaction continuity note for in-flight background subagents | `264b13e`, `1449f67` | Long tool-calling runs (including subagent children) sailed past the context window and died at overflow, losing the run; background subagent results arriving during a compaction could start a racing turn that the rebuild clobbered, or be dropped with "Agent is already processing". Compaction now happens before overflow, the run picks itself back up, and subagents are never disturbed — see [compaction internals](https://github.com/Exowatt-Labs/phi/blob/main/packages/coding-agent/docs/compaction.md). |
| Built-in `subagents` extension (`packages/coding-agent/src/extensions/subagents/`, one line in `src/extensions/index.ts`) | this repo | First-class, high-visibility subagents: a `subagent` tool (single / parallel / chain, per-task model override or session-model inheritance) that runs **in the background by default in interactive sessions** — the main thread stays interactive and results arrive as a follow-up `subagent-results` message — a live dashboard widget + footer status while agents run (model, elapsed, turns, tokens, cost, context %, current tool), an interactive `/subagents` viewer (select an agent thread, watch it live, kill it, pin snapshots), and deduplicated transcript rendering (the live board lives only in the widget). Upstream only has a copy-paste example extension; our swarm skills previously ran invisible background `pi -p` processes — see [Subagents](subagents.md). |
| Built-in native MCP runtime and interactive manager (`packages/coding-agent/src/extensions/mcp/`, registered in the binary; legacy `mcp-bridge` paths filtered during resource loading) | this repo | MCP is available from the phi binary without installing an extension. It reads the machine-local `~/.pi/agent/mcp.json`, connects progressively without holding up session startup, exposes lazy or eager server tools, and provides an interactive `/mcp` list/detail/tool browser plus direct reconnect/enable/disable controls. Persistent enablement lives in the private `~/.pi/agent/mcp-enablement-v1.json` sidecar rather than modifying `mcp.json` — see [Native MCP runtime](../mcp.md). |
| Bounded native MCP instruction wait and nonblocking session teardown (`extensions/mcp/index.ts`, `PHI_MCP_INSTRUCTIONS_WAIT_MS`) | this repo | An OAuth recovery or slow stdio server could block the first prompt indefinitely or delay RPC session switches. Uncached instructions get a 3-second first-turn window (configurable; 0 skips); late instructions join later turns, and stopped clients close in the background with epoch guards. See [MCP startup](../mcp.md#startup-and-connection-lifecycle). |
| Batched extension tool registration (`pi.registerTools`, `core/extensions/loader.ts`) used by native MCP reconcile (`extensions/mcp/index.ts`, `tools.ts`) | this repo | Every MCP connection re-registered the whole bridged catalogue tool by tool, and each registration rebuilt the tool registry and system prompt: about 1,400 tools blocked the RPC event loop for 1.5-3 s per startup idle and much longer under load, timing out host setup RPCs such as P3 `set_model`. One refresh per reconcile instead. Upstream candidate (`registerTools` is a generic API). |
| Tool loads keep the prompt cache on Claude models without native mid-conversation tool changes (`core/tool-dispatch.ts`, its projection and event hook in `core/agent-session.ts`, `loadsTools` on tool definitions, `extensions/mcp/{finder,index}.ts`) | this repo | On the gateway's Bedrock route every `find_mcp_tools` load changed the tool list and rewrote the whole cache. Loaded tools are described as text and called through a constant `call_loaded_tool` dispatcher; the transcript, hooks and UIs keep the real tool name. See [Loading tools and the prompt cache](../mcp.md#loading-tools-and-the-prompt-cache). |
| Staged interactive startup progress UI (`cli/startup-ui.ts`, `modes/interactive/components/startup-progress.ts`, and readiness handoff in `interactive-mode.ts`) | this repo | Captures input until extensions, commands, and autocomplete are truly ready, replacing the apparent frozen/type-into-the-abyss startup period. |
| Slash-command autocomplete at token boundaries anywhere on the first editor line (`packages/tui/src/components/editor.ts`, `packages/tui/src/autocomplete.ts`) | this repo | Lets users discover and complete `/skill:*` and other commands after existing prompt text, matching the anywhere-in-line behavior of `@` completion while preserving surrounding text. |
| Context-aware compaction ladder: the effective window is the raw model window capped by global `compaction.softCeilingTokens` (default 300k), or by a per-model `compaction.softCeilingTokens` in `models.json`; prune at 50%, open the window at 80% of `effectiveWindow − reserveTokens` and prepare a background summary, apply it at a model `checkpoint()` or run end, and force compaction at the hard line. Compaction entries carry `trigger`, `stats`, and pinned context, and the TUI card reports before/after tokens and summarized work. Existing non-aborting `/compact`, transcript scrollback, adaptive keep-recent, overflow recovery, and LLM-free pruning remain. | this repo | The old policy waited too long on very large windows and made compaction disruptive; the ladder prepares continuity before the hard line while preserving the full transcript. See [compaction internals](https://github.com/Exowatt-Labs/phi/blob/main/packages/coding-agent/docs/compaction.md) and `scripts/compaction-stats.mjs`. |
| Built-in `context-budget` extension and `checkpoint` tool (`packages/coding-agent/src/extensions/context-budget/`) | `2fd2990`, `7d49dd0` | TUI-only (`PI_TUI_MODE=1`): emits a hidden budget line as the window opens, lets the model request a summary checkpoint, and carries `keep` notes across compaction. `PI_CONTEXT_BUDGET=off` (also `0`/`false`) opts out. See [Context budget and checkpoints](context-budget.md); `scripts/compaction-stats.mjs` reports trigger, position, cost, and re-read data from session JSONL. |
| Early port of upstream `ui_prompt_start` / `ui_prompt_end` extension events (upstream `ccfe79ed2`, [#8355](https://github.com/earendil-works/pi/pull/8355)): `ExtensionRunner.setUIContext` wraps `select`/`confirm`/`input`/`editor`/`custom` (`core/extensions/runner.ts`, `types.ts`, exports) | upstream `ccfe79ed2` | Forca's pi titlebar and status extensions show `π !` (needs input) only from these events, so phi panes never reached needs-input before. Identical to upstream except two small hardenings: the wrapper keeps the host's `theme` getter live instead of snapshotting it through the spread, and the fire-and-forget emit swallows a rejected `emit()` (`.catch`) instead of `void`. On the next upstream sync take upstream's hunk and re-add both. |
| Native no-summary context windows and extension rollover hooks (`context_window` session entries, `ctx.newContext()`, tool-result `newContext`, `session_before_auto_compact`, `ctx.getCompactionSettings()`) | `e75e481b` / PR #42 | Lets optional extensions such as `pi-posthorse` start a fresh model context with a bounded handoff while preserving the append-only session transcript. The port retains phi's pruning, background summarization, soft ceiling, transcript, and print-mode behavior. |
| Built-in `stall-guard` v4 (`packages/coding-agent/src/extensions/stall-guard/`; `PI_STALL_GUARD=off` to disable) | this repo | Structural-first detection runs for every model. A turn with no tool call fires on empty output or, when short and unstructured, telegraphic self-talk/leaked-reasoning forms or a bare short promise/status line. Reports, questions, decision requests, and turns with tools are not nudged; `COMPLETE`/`BLOCKED` are not shields. The `<harness-reminder>` is an ephemeral next-request-only message, not a chat line; the footer shows `↻ stall guard: continued n/3`, with three attempts per prompt then one dim cap line. Background subagents suppress the nudge but leave a footer status. See [Stall guard v4](stall-guard.md). |
| Built-in `waiting` extension, `waiting_on` tool and `/waits` (`packages/coding-agent/src/extensions/waiting/`) | this repo | A live board above the editor shows what the agent waits on outside itself (render, CI, PR merge, a reply): since when, elapsed, optional ETA and progress bar. Optional heartbeats wake the agent every N minutes (never mid-turn) to re-check and update; 6 unanswered beats pause it. Persisted as `waiting-on` session entries; open waits suppress stall-guard nudges. See [Waiting on](waiting-on.md). |
| Built-in `inline-display` extension and `inline_display` tool (`packages/coding-agent/src/extensions/inline-display/`), plus the optional `ctx.ui.runInTerminal()` handoff API (`core/extensions/types.ts`, wrapped in `runner.ts`, implemented in `modes/interactive/interactive-mode.ts`) | this repo | Terminal mode only (`PI_TUI_MODE=1`, not in nested subagents, `PHI_INLINE_DISPLAY=0` opts out): the agent paints charts, tables, dashboards and colored CLI output into the transcript, from expo/exact Contract apps rendered by `exact-terminal` or from ANSI text and commands. Frames are sanitized to SGR and OSC 8 only, painted unwrapped in every tool display mode, and persisted in `details` so resumed sessions repaint them. `interactive: true` hands the terminal to the app until the user quits it. See [Inline display](../inline-display.md). |
| Built-in `web-search` extension and `search_web` tool (`packages/coding-agent/src/extensions/web-search/`) | this repo | Web search through the Exowatt LiteLLM gateway's `brave-search` search tool with the user's `exowatt` virtual key; Exa keyless hosted MCP fallback when there is no key or the gateway fails, times out or finds nothing. Replaces the per-developer `brave-search` MCP server. Named `search_web` because the gateway hides a client `web_search` tool from Claude models. `-builtin:web-search` disables it. See [MCP: Web access](../mcp.md#web-access-fetch-and-web-search). |
| Built-in `questionnaire` extension: `questionnaire` tool and `/questionnaire` command (`packages/coding-agent/src/extensions/questionnaire/`) | this repo | Terminal mode only (`PI_TUI_MODE=1`, not in nested subagents, `PHI_QUESTIONNAIRE=0` opts out): the agent asks several questions in one form that takes the editor's place (`ctx.ui.custom`), with its own answer options per question: pick one, check several (`multiSelect`), type into "Other…", or free text. Tabs per question, a review tab, digit quick picks, double-esc guard; returns every answer in one result and persists them in `details` for the transcript. See [Questionnaire](../questionnaire.md). |
| phi remote quick-action backend: `session.transfer` (`src/remote/hub/transfer.ts`, `transfer-lib.ts`), `commands.usage` (`src/remote/hub/command-usage.ts`), queued messages (`src/extensions/remote/queue.ts`); core adds the `queue_update` extension event and optional `getQueuedMessages` / `clearQueue` context actions (`src/core/extensions/types.ts`, `runner.ts`, `agent-session.ts`) | this repo | Move a session to another `db device` computer from the phone (sync + sha256 verify over ssh, then close here), show phi's message queue live with Send now / remove, and count slash-command and skill use for quick actions. See [Remote: transfer, queue, command usage](remote-transfer.md). |
| Ephemeral custom messages (`ephemeral: true` on `pi.sendMessage`) | this repo | A harness reminder remains available in the session for display/forensics, is dropped from later LLM context once a later assistant message exists, and is never summarized by compaction. |
| Retryable raw-data stream idle timeout (`packages/ai/src/utils/stream-idle-guard.ts`, `streamIdleTimeoutMs`) | this repo | A dead SSE or WebSocket connection could stay open without frames until an external watchdog killed the process. Phi now aborts after 420s without observable raw transport data, surfaces a typed provider/model-specific error, cancels the reader, and spends the normal transient retry budget. The default must exceed the LiteLLM gateway's per-attempt `stream_timeout` (300s in `proxmox-management`'s `litellm/config.yaml`) with margin because the gateway forwards no keepalives while an upstream model reasons; 420s matches its `request_timeout`. Lowering below 300s **will abort valid long-reasoning calls on `exowatt/*` models** (a real Terra probe measured 91.729s of TTFB wire silence). Raw fetch bytes and Codex WebSocket frames reset the timer before parsers discard ping/comment frames, and the guard arms only after the wrapped fetch or WebSocket frame hook is installed for the actual call—not from an API-id lookup—so custom implementations that do not install raw observation remain unguarded. Pinned Google GenAI/Vertex and native Bedrock SDK paths are explicitly disabled because they expose only decoded items; the Exowatt Bedrock Mantle gateway follows the guarded raw-byte OpenAI/Anthropic path. The same bounded setting reaches main, RPC, `/btw`, and extension side-question calls. Errored/aborted persisted assistant turns are also excluded from reconstructed and branch-summary context, preventing a timed-out partial `tool_use` from returning as an orphan. This transport reliability feature is generally useful and should be offered upstream. |
| Subagent watchdog v2 (`packages/coding-agent/src/extensions/subagents/watchdog.ts`) | this repo | Liveness uses parsed child events with spawn grace; missing `toolCallId` is treated as in-tool. Stream hard kill is `max(15m, 3× stream idle timeout)` and becomes soft-only when stream idle is disabled. The default budget kills only idle children; producing over-budget children are flagged and rechecked every 15m. `timeoutSeconds` is a hard per-task cap (`0` disables), while `subagents.watchdogEnabled: false` disables all kills. A tool call outstanding past `toolMaxMinutes` (90) is killed even while it streams output, and runs without `timeoutSeconds` have an absolute `maxHardRunMinutes` (360) cap. Kills use SIGTERM, a 20s flush window, then SIGKILL and report partial output. A background run wakes the parent once per condition (soft stall, over budget, killed) with an ephemeral follow-up note; recovery notices stay TUI-only. Background parallel groups deliver each run's result as it finishes. See [Subagents and watchdog](subagents.md). |
| Subagent child isolation (`packages/coding-agent/src/extensions/subagents/isolation.ts`; `subagents.childIsolation` / `childMemoryMax` / `childCpuCores`, `PI_SUBAGENT_ISOLATION=off`) | this repo | Each subagent is launched through `systemd-run --user --scope` (exec-in-place; same PID/stdio/PPID) into its own transient cgroup with `MemoryMax` (30 % of RAM, clamped 2–16 GiB), `CPUQuota` (`max(4, CPUs÷6)`; libuv honours `cpu.max`, so jest/vitest size their pools to it) and `OOMPolicy=continue`. On 2026-09-22 one child's bare `npm test` forked 47 ts-jest workers (~22 GB) on a ~30 GB no-swap Devbox: the kernel's victim walk killed the pane (first time) and then `systemd --user` itself, taking every tmux session and phi with it (second time). A capped child is OOM-killed inside its own cgroup instead; the parent samples `memory.peak` / `memory.events oom_kill` every 2 s and returns a `## Memory ceiling hit` section with the worker-cap fix to the model. Worker-cap env hints (`VITEST_MAX_*`, `PYTEST_XDIST_AUTO_NUM_WORKERS`, `PI_SUBAGENT_WORKER_CAP`) are exported regardless. Kills also sweep the scope; children exit when `PI_SUBAGENT_PARENT_PID` stops being their PPID. Fails open on non-Linux / no user manager. See [Subagents → Child isolation](subagents.md#child-isolation-memory-and-cpu-ceilings-per-subagent-linux). |
| Provider errors attributed to the requested model (`attributeProviderError()` on the `openai-completions` and `anthropic-messages` error paths), `reasoning_effort` omitted when thinking is off unless `compat.sendReasoningEffortOff` opts in, and `thinkingLevels` reported on RPC `get_available_models` | this repo | A gateway model group that re-maps onto an upstream returns errors naming only the upstream, so a `400 invalid_request_error: Invalid effort level` on `exowatt/terra` read as a `claude-fable-5` failure and sent people debugging the wrong model. The error now names what phi asked for and what answered it. The 400 itself came from the *level*: the turn was rerouted onto `claude-fable-5` at `medium`, and Fable 5's adaptive effort vocabulary is exactly `{"low"}` (measured 2026-09-12 against `api.anthropic.com`, one prompt per level; `claude-fable-5-1` and `claude-opus-5` accept all five), while the catalog claimed it supported `xhigh`/`max` and left `medium`/`high` to pass through unchanged. The catalog entry is corrected, and both mappers now omit `reasoning_effort` for a level mapped to `null` instead of sending the pi level name as if it were provider vocabulary. Omitting the field when thinking is off is separate hardening — an off value like `"none"` is provider-specific and a re-mapping gateway need not share it — with `compat.sendReasoningEffortOff` for the catalog models whose own off value is the only thinking control they have. Hosts got `thinkingLevels` so their pickers stop offering levels the provider rejects. |
| Auto-attach images referenced by path in user messages (`packages/coding-agent/src/utils/image-path-attach.ts`, wiring in `agent-session.ts` prompt/steer/followUp) | `42ffc5a` | Terminal hosts (Forca image paste, drag-and-drop, phi's own Ctrl+V clipboard paste) insert a pasted screenshot as a temp-file *path* in the message text, so the image reached the model only if it volunteered a `read` call on that path — skipped reads produced confident answers about screenshots it never saw. Image-file paths in a submitted message are now detected at submit time, magic-byte sniffed (the extension alone is never trusted), resized through the `read` tool's pipeline, and attached as real image blocks (cap 8, best-effort — a missing or bogus path never blocks the prompt; pathless messages keep their exact submit timing). Candidate for upstreaming. |
| Images fitted to Claude's native view with lossless-first encoding, host-supplied images fitted the same way, path auto-attach deduplicated against supplied images, and a request-time image limit guard (`packages/coding-agent/src/utils/image-resize-core.ts`, new `src/utils/image-limits.ts`, wiring in `agent-session.ts` prompt/steer/followUp, the `sdk.ts` `convertToLlm` wrapper, and `side-question.ts`) | this repo | P3 Code sends a pasted image's bytes and names its saved path in the text; phi attached both and passed the host copy through unresized, so a single 5.8MB Retina screenshot exceeded Bedrock's 5MB per-image cap and failed every later request in that session, because history is replayed. Images now reach the model once, at the resolution Claude actually uses (2576px long edge and 4784 visual tokens, Anthropic's reference resize rule, instead of a flat 2000px), as PNG where that stays light and high-quality JPEG otherwise (never WebP, which some providers cannot decode). Image messages that need fitting are queued in call order. The guard enforces per-image size and dimensions, the 2000px many-image rule, per-request (100) and per-message (20) image caps, and a total payload budget on the outgoing copy only, reusing fitted images by content across requests, so no image, including history from older builds or tool output, can break a session. Candidate for upstreaming. |
| Gateway routing visibility for `exowatt/auto` (`packages/ai/src/utils/gateway-routing.ts` + one capture line in `openai-completions.ts`, `AssistantMessage.routing`, `packages/coding-agent/src/core/routing.ts`, footer `auto → luna`, per-message trailer, `/routing`) | this repo | The Jev-routed `auto` group hides which model actually answered and bills at a placeholder price. phi reads LiteLLM's `x-litellm-model-group` / `x-litellm-model-name` / `x-litellm-call-id` (and the router's optional `x-auto-tier` / `x-auto-intent` / `x-auto-confidence`), re-prices each turn at the served model's catalog rate (or the gateway's `x-litellm-response-cost` when a non-streaming response carries it), and reports served-model breakdowns plus saved-vs-all-fable/sonnet. Strictly gated on provider `exowatt` + model `auto`; every other model is byte-identical to before. Kept server-side in the RPC protocol for now (`packages/server/src/protocol.ts`). |
| `PI_TUI_MODE` terminal mode (`src/core/tui-mode.ts`; `loop_control` description variant and `extensions/workspace-state/index.ts`) | this repo | Originally `session_state` used a terminal-specific description and result renderer to expose the question hidden by minimal tool display. With automatic classification, `session_notes` has one description on both surfaces; at settle the TUI prints `Waiting on you: <question>` from the record, while other states stay quiet. The `loop_control` description variant is unchanged. See [Workspace state](../workspace-state.md#terminal-mode--pi_tui_mode). |
| Workspace-state classifier and sticky `session_notes` (`extensions/workspace-state/`) | this repo | The earlier `session_state` tool asserted the end state and terminated a turn when called alongside final text; this repaired restated answers in P3 Code but still required models to obey a call-order contract. It is superseded by a Luna side-question at every settle, with a 15s heuristic fallback. `session_notes` records durable Feads epic and unfiled follow-ups at any point without terminating; Feads epic creates are also captured automatically. Prior state records and recent messages inform classification. See [Workspace state](../workspace-state.md). |
| `phi remote` hub for the phi iPhone app (`packages/coding-agent/src/remote/`, early `remote` dispatch in `src/main.ts`) and the built-in session `remote` extension (`src/extensions/remote/`, one line in `src/extensions/index.ts`; inert without a running hub, `PHI_REMOTE=0` to disable). Remote slash commands add one optional `argumentHint` field to upstream's `SlashCommandInfo` (`src/core/slash-commands.ts`) and one spread line in `AgentSession`'s prompt-template mapping | this repo | Drive any phi session on the machine from the phone over Tailscale or loopback: QR pairing with hashed device tokens, WebSocket protocol v1 (`packages/coding-agent/docs/remote-protocol.md`), headless session spawn, APNs push. Subagent runs appear as child threads (`src/extensions/remote/subagents.ts`, fed by an `onEvent` hook and `src/extensions/subagents/feed.ts` in our own subagents extension) and tmux-hosted sessions take their tmux session name (`src/extensions/remote/tmux.ts`). Its own `node:net` HTTP/WS layer because Bun's compiled `node:http` upgrade sockets never send. |
| Built-in `/auto` router v7 from [phi-router](https://github.com/Exowatt-Labs/phi-router) (`packages/coding-agent/bundled-extensions/phi-router-auto/`, generated by phi-router `scripts/sync-to-phi.ts`; loader `src/extensions/phi-router-auto.ts`, one line in `src/extensions/index.ts`; `getBundledExtensionsDir()` in `config.ts`; shipped by `copy-binary-assets` and `scripts/build-binaries.sh`) | this repo | Users get `/auto` with a normal phi update, no hub import or `phi install`. It registers only `/auto` until the user runs `/auto on` (Jev disclosure, typed yes, telemetry notice, key file). The code is imported from disk through the extension loader, like a package, so its relative imports and data reads resolve beside it. Inline extensions load after packages, so a hub-bundle or `phi install` copy owns `/auto` and the built-in stays inert. Do not edit the vendored files: change phi-router and re-sync; `npm run sync-to-phi -- --phi <phi checkout> --check` in phi-router fails on drift. No model-selection code changes in phi. |

## Hardening

Every outbound call upstream makes on its own initiative is off by default here.
Nothing is deleted — each one is a flipped default with an explicit opt-in, so
upstream merges stay clean and any of it can be turned back on per-machine.

| Surface | Upstream default | Exowatt default | Turn it back on |
|---|---|---|---|
| Install telemetry ping to `pi.dev/api/report-install` (also gates the `HTTP-Referer: pi.dev` OpenRouter attribution headers) | on | **off** | `PI_TELEMETRY=1`, or `enableInstallTelemetry: true` in settings |
| Startup version check against `pi.dev/api/latest-version` | on | **off** | `PHI_ENABLE_VERSION_CHECK=1` |
| Model-catalog overlay refreshing from `pi.dev/api/models/providers/*` | on, every 4 h | **off** (built-in catalog only) | `PHI_MODEL_CATALOG_URL=<internal catalog>` |
| `/share` uploading the session transcript to a GitHub gist | on | **off**, with an explaining message | `PHI_ENABLE_SHARE=1` |

The `PI_*` spellings keep working alongside the `PHI_*` ones. Verified against a
built `dist`: with nothing set, startup makes zero requests to pi.dev; with
`PHI_ENABLE_VERSION_CHECK=1` the call happens again.

Note on `/share`: it shells out to `gh gist create --public=false`, so the gist
is *secret*, not public — but a secret gist is still an unauthenticated URL on
github.com holding a full transcript, including file contents and command
output. It is disabled rather than redirected because there is no internal
Exowatt session-share service to redirect it to yet.

## Refusal fallback

A safety classifier can decline a request outright (Anthropic reports `stop_reason: "refusal"`,
category `cyber` or `bio`). That is deterministic in the request, so phi's normal retry budget
cannot clear it — retrying the same call on the same model declines again. Two mechanisms handle
it, and they compose:

| | Server-side (`PI_ANTHROPIC_FALLBACKS`) | Client-side (`refusalFallback`) |
|---|---|---|
| Where the switch happens | inside the Claude API, same stream | in the harness, turn is replayed |
| Auth it works on | first-party Anthropic **API key** only | any, including **OAuth** (Claude Code subscription) |
| Models reachable | Anthropic only, max 3 | any provider phi has auth for, including the LiteLLM gateway |
| Default | `"default"` (Anthropic's routing) | on, but **inert until `chain` is set** |

On a subscription token — how most of the team runs phi — only the client-side ladder fires: the
beta is billing-adjacent (it applies fallback credit) and is not sent on OAuth requests.

Configure the ladder in `~/.pi/agent/settings.json`:

```json
{
  "refusalFallback": {
    "chain": [
      "anthropic/claude-fable-5",
      "anthropic/claude-opus-5",
      "anthropic/claude-opus-4-5",
      "exowatt/kimi"
    ],
    "sticky": true
  }
}
```

Rungs are `provider/modelId`, best model first; a rung naming an unknown model or a provider with
no auth on this machine is skipped, so one chain can be shared across machines that are set up
differently. `sticky` (default) keeps the model that answered for the rest of the session, because
the declined content is still in the context — returning to the head of the chain would spend a
guaranteed refusal per turn. An escalation shows up as a transcript notice and a session
`model_change`, and deliberately does **not** overwrite `defaultModel`.

To see it work without composing a prompt designed to trip a classifier:

```sh
PI_DEBUG_FORCE_REFUSAL=2 phi -p "Reply with exactly: OK"
```

Full reference: `settings.md` and `environment-variables.md` in the CLI docs (`phi docs`).

## Error fallback

The availability sibling of the refusal ladder, added after the 2026-08-06 Bedrock Mantle outage:
`sol`/`terra`/`luna` streaming calls hard-failed with a gateway `APIConnectionError` wrapping an
nginx `503 Service Temporarily Unavailable` page, the LiteLLM model groups had no fallbacks wired,
and phi spent its whole retry budget re-asking the dead endpoint before surfacing the error.

When a turn fails because the provider cannot serve anyone — upstream 502/503, connection refused,
gateway `APIConnectionError`, account quota exhaustion — phi now reroutes the turn to the next
usable model in `errorFallback.chain` immediately and replays it, exactly like a refusal
escalation (transcript notice, session `model_change`, `defaultModel` untouched). The chain is
also tried as a last resort when the retry budget exhausts on any other transient error. Capacity
throttling (`overloaded`, rate limits, 429) stays with the same-model retry budget.

Unlike `refusalFallback`, the chain has a shipped default: `anthropic/claude-fable-5` then
`anthropic/claude-opus-5` (the Anthropic API directly), with `exowatt/claude-opus-5` then
`exowatt/opus` (Bedrock Claude Opus through the LLM gateway) as the tail. The gateway rungs used
to be the whole default — until the 2026-08-26 Bedrock Opus 5 outage showed that fallback shares
fate with the gateway: most sessions' primary already *is* the gateway, so rerouting to another
gateway model group re-asked the same sick litellm/Bedrock path and every rung 503'd together.
`api.anthropic.com` is an independent serving path (first-party auth and billing), so it comes
first; the gateway tail still catches machines that have gateway credentials but no Anthropic
auth. A machine with neither resolves the default to nothing and behaves as if the feature were
absent. Override per run with `PI_ERROR_FALLBACK_CHAIN` (`off` disables), or set `errorFallback`
in settings; reference in `settings.md#error-fallback`.

The reroute is deliberately conservative about the session it borrows:

- The thinking level is **clamped to the fallback model's supported levels**, not replayed
  verbatim. A gateway model's effort vocabulary is not its successor's, and replaying one onto
  the other turns a survivable outage into a hard `400 invalid_request_error: Invalid effort
  level` on the very turn meant to rescue it — measured, not hypothetical: a P3 Code session
  rerouted from `exowatt/terra` at `medium` onto `anthropic/claude-fable-5`, whose adaptive
  effort vocabulary is exactly `{"low"}`. The clamp is only half the fix, because it clamps
  against the catalog and the catalog claimed Fable 5 supported `xhigh`/`max`; the entry is
  corrected too. The applied level rides along on the `error_fallback` /
  `error_fallback_restored` events as `thinkingLevel`.
- `sticky` defaults to **false**, so the reroute covers the failed turn and the next turn starts
  from the model the user selected. The old sticky default let one blip move a whole session onto
  first-party Anthropic billing under a gateway model's label.
- In **RPC mode the feature is off** unless `errorFallback.enabled` is explicitly `true`. The host
  (P3 Code, other embedders) owns the model picker; a silent switch leaves it labelling turns with
  a model phi is no longer using, and applying a thinking level the served model may not have.

## `/btw` — non-blocking side questions

Reverse-engineered from Claude Code v2.1.220 and re-implemented with deliberate phi-specific
differences:

| Behaviour | Claude Code | phi |
|---|---|---|
| Model | main model (no override) | `btw.model` setting, default main model |
| Blocking | detached async (never awaited) | same |
| Tools | inherited but permission-denied | not passed to the call |
| Context | since last compact boundary, drop partial assistant | `buildContextEntries()` + drop trailing partial |
| Instruction | `<system-reminder>` user msg, main system prompt reused | same pattern |
| Thread history | in-memory, 20 pairs, replayed as messages | same; cap configurable via `btw.maxHistory` |
| Usage | discarded from main accounting | shown in panel, excluded from session totals |
| Persistence | ephemeral (lost on close) | TUI-only transcript entries (`btw.persist`, default on) |
| Promote (`f`) | `branchAndResume` → new session | create a copied background session file with LLM-visible Q&A, without interrupting the current turn |
| Adopt (`a`) | no equivalent | inject Q&A as `deliverAs:"nextTurn"` into current session |

The reference spike (`packages/coding-agent/examples/extensions/btw.ts`) preserves the
Phase 0 vehicle; it uses `pi.registerCommand` and `ctx.ui.setWidget`. Phases 1 and 2 are
built into the fork.
Full reference: [`/btw` — non-blocking side questions](../btw.md).

## Planned delta

Tracked as proposals and feads beads (forca board):

- An Exowatt-internal replacement for `/share` (upload to `*.share.exowatt.com`
  instead of a gist), if session sharing turns out to be wanted — today it is
  simply off and `/export` writes the transcript locally.
- LiteLLM-gateway provider defaults, shared team config, feads integration — see the
  [phi agent harness proposal](../proposals/phi-agent-harness.md).

## Rules of the road

- New Exowatt-only files (like these docs) are preferred over edits to upstream files — they merge cleanly forever.
- Where an upstream file must be changed, keep the change minimal and note it in the table above.
- Native MCP is a binary capability, not a hub package: ship runtime changes in phi, but keep `mcp.json` and credentials machine-local. A user-visible MCP change is shipped only when the updated phi binary reaches the Forca feed.
- Never remove this page's history: it is the fork's audit trail.

## Upstream 1.x merge decisions

Sync of 2026-10-29 (`sync/upstream-2026-10-29`, PR title `sync: upstream 2026-10-29 (pi v1.4.0, …)`): upstream
moved from pi v0.83.0 to v1.4.0 in ten tag-by-tag merge commits (v0.84.0, v0.85.0, v0.86.0, v0.87.1, v0.99.0,
v1.0.0, v1.1.0, v1.2.0, v1.3.0, v1.4.0). Where both sides had built the same feature, the rule was: keep phi's
behaviour wherever this page names it; adopt upstream's version when it is a strict superset and say so here.
"adopted" below means phi's version was dropped for upstream's; "kept phi" means phi's behaviour now sits on top
of upstream's new structure. The per-tag merge commits carry the same notes in short form.

Headline outcomes:

- **One MCP surface.** Upstream now ships a built-in MCP runtime in the same directory as phi's native one
  (`packages/coding-agent/src/extensions/mcp/`). phi's runtime, `phi mcp` CLI, OAuth bridge and tests stay; upstream's
  MCP files, its MCP SDK example and its MCP test suite are not shipped. Upstream's `registerMcpServer` core API and
  `mcp_servers_change` event come in (P3's extension template feature-detects them); phi's runtime does not consume
  `registerMcpServer` declarations yet. Codemode and `tool_search` ship as upstream does and see MCP tools through
  phi's normal tool registry.
- **Transcript-carried system prompt and canonical projection.** Upstream's prompt sections, tool declarations on
  system messages, `buildSessionProjection()`, `ContextEditEntry` and `prepareRequest`/`finishTurn` are adopted
  whole. phi's compaction ladder, request-time preflight compaction, pending-input persistence, `context_window`
  entries, prune markers, checkpoints and pinned context now run on top of them. phi's own `prepareProviderRequest`
  agent-core hook and `shouldStopAfterTurn` are retired in favour of upstream's equivalents.
- **Run start.** Upstream's `_startRun`/`_prepareRun` (before_agent_start for user and `triggerTurn` custom runs,
  busy while starting) replace phi's `_prepareAgentStart`; phi keeps the early RPC `started` ack, image-path
  auto-attach, command forwarding and queue-while-compacting.
- **Model/thinking mutations** default to session-only (`ModelMutationOptions`); RPC `set_model` keeps phi's
  `persist` default of `true`. phi's `_preferredThinkingLevel` survives a hop through a non-reasoning model.
- **Branding and hardening unchanged:** `APP_NAME` header (no pi logo), telemetry/version check/catalog overlay off
  by default (OpenRouter's per-key catalog personalization is behind the same gate), `/share` off unless
  `PHI_ENABLE_SHARE=1`, upstream GitHub workflows deleted at every tag, fullscreen is the default TUI mode as upstream
  (`uiMode` legacy key still read).

Per-tag decisions:

### v0.84.0
- Session model: upstream's lane-based Session/SessionStorage/SessionRepo comes in whole. `packages/agent/src/harness`
  (experimental harness) is taken verbatim from upstream at every tag; it is deleted upstream at v1.0.0. phi's only
  harness change that matters, the `ephemeral` field mirror on the harness `CustomMessage`, is kept as a one-line
  type field so both `custom` role declarations stay identical. phi's harness ephemeral unit test went with the harness.
- Model-catalog refresh: adopted upstream's generation-guarded `context.stored`/`context.publish()` publication and
  per-provider refresh controllers. phi's createProvider singleflight + waiter race (one cancelled waiter must not
  abort the shared fetch) is superseded; its two tests were removed. Kept phi: process-local OAuth refresh
  singleflight with structural `invalid_grant` recovery (`OAuthTokenError`, `auth_required`, credential removed under
  the store lock), now with upstream's 15 s per-flight refresh timeout and `raceWithAbortSignal` so a caller's own
  abort stops its wait without cancelling the shared rotation.
- Credential store: `modify()` keeps phi's `null` return (remove under lock) and gains upstream's `AuthOperationOptions`
  signal on every operation.
- Fullscreen TUI: phi's early port was named `uiMode`/`--ui-mode`; upstream's final name `tuiMode`/`--tui-mode` is
  adopted everywhere. `uiMode` in settings.json is still read as a fallback. phi's `fullscreenWheelScrollLines`
  setting and the alt-screen scroll-region fast path are kept on top of upstream's kitty-image redraw path.
- Fireworks GLM: phi's "every GLM model/router uses the OpenAI-compatible API" rule ported into upstream's new
  `processFireworksModels()`.
- RPC: `set_model` keeps phi's `persist` validation on upstream's synchronous `getAvailableSnapshot()`; scoped
  `get_available_models` and `set_service_tier` kept.
- Compaction: upstream's `_getSummarizationRequestAuth()` now returns the request model; phi's
  `_resolveSummarizationModel()` (sonnet:low summarizer) feeds it. Upstream removed the agent disconnect during manual
  compaction, so phi's `_reconnectToAgent()` is gone; phi's post-compaction `_maybeStartQueuedRun()` stays.
- Generated files (package-lock, npm-shrinkwrap, install-lock) taken from upstream per tag, regenerated once at the end.

### v0.85.0
- Model/thinking mutations: adopted upstream's `ModelMutationOptions` and its new default (`persist` is session-only
  unless `true`); `ModelChangeOptions` remains as a deprecated alias. Kept phi: `_preferredThinkingLevel` (a
  session-only hop through a non-reasoning model returns to the session's own level, not another process's persisted
  default) and `_applyThinkingLevel()` so a capability clamp never becomes a preference. Upstream's per-model thinking
  defaults (`getModelThinkingLevel`) take priority on a model switch, then the session preference.
- Custom messages during a run: adopted upstream's deferral (`_pendingCustomMessages`, flushed after the turn's tool
  results) on top of phi's compaction-aware `triggerTurn` queueing and `ephemeral` messages.
- Compaction: upstream's shared `_runDefaultCompaction()` adopted with an extra `thinkingLevel` parameter so the
  phi summarizer model's level (not the session's) is used; phi's ladder (`prepareNextTurnWithContext`, prune →
  background summary → checkpoint apply, `effectiveContextWindow`, soft ceiling) kept whole. Upstream's
  `<conversation>` XML summarization prompt adopted.
- Agent loop: kept phi's `consecutiveTruncatedToolCallResponses` guard and `shouldStopAfterTurn` short-circuit for
  tool-result `newContext`/`compaction` requests.
- packages/protocol, packages/server, packages/client: taken from upstream wholesale (all three are deleted upstream
  at v1.2.0). phi's additions there (model `compaction.softCeilingTokens` and `authRequired` wire schemas, the
  server-side field accounting comments) are dropped with them.
- Tests: phi's `prepareBranchEntries` test appended to upstream's new `branch-summarization.test.ts`.
- Anthropic Messages (pi-ai): adopted upstream's beta Messages API (`betas` request field, per-turn effort
  `supportsMidConvoEffort`, `input_transformations` diagnostics, `getJsonSchemaToolParameters`, User-Agent). Kept phi:
  fast mode (+ standard-speed retry and cooldown), refusal mapping, `attributeProviderError`, effort omitted when a
  level maps to `null`, `claudeCodeVersion` 2.1.280, stream-activity hook, `model` = requested / `responseModel` =
  served, mid-stream handoff instead of upstream's "unsupported fallback" error. Server-side fallback resolution is
  one function: `options.fallbacks` > `PI_ANTHROPIC_FALLBACKS` > upstream's catalog `compat.allowedFallbackModels` >
  `"default"`; it stays OFF on OAuth and injected clients (phi rule; upstream sends it on OAuth), per-turn-effort
  models with no allow-list get no implicit `"default"`, and a turn served by a fallback model is billed at that
  model's catalog price. Consequence: Fable 5 on an API key now defaults to upstream's allow-list instead of
  Anthropic's `"default"` routing (`PI_ANTHROPIC_FALLBACKS=default` restores it).
- Tool renderers: upstream moved them to `core/tools/renderers/*.ts`; phi's minimal-display and `collapsedLines`
  tweaks were ported there (straight port, same base).
- Tests rewritten for the new persist semantics (`agent-session-model-extension.test.ts`): explicit selections pass
  `{ persist: true }`; "applies per-model thinking level override" expects the session's level on switch-back.
  `anthropic-sse-parsing.test.ts`'s "unsupported mid-output fallback" case now asserts phi's mid-stream handoff.
  phi's fast-mode/server-side-fallback tests mock `beta.messages.create` and read the `betas` field.

### v0.86.0
- System prompt in the transcript (upstream): adopted whole. The prompt is built from named sections
  (`buildSystemPromptSections`/`diffSystemPromptSections`); the leading system message declares them and later
  system messages patch sections and declare tool additions/removals (`declareToolChanges` in the agent loop).
  `AgentState.systemPrompt` is read-only (replayed); `AgentContext` has no `systemPrompt`/`tools` for providers
  (`TranscriptContext`). phi's `_baseSystemPrompt` string, `_systemPromptOverride` and `_lastSentSystemPrompt`
  are gone; phi's runtime line (date/time, model, thinking, speed) is a `runtime` section that is refreshed at
  run start and goes out as a section patch when it changes. `_prepareAgentStart()` stays the single run-start
  entry point (prompt() and sendCustomMessage(triggerTurn)) and now applies upstream's loadout flow.
- Request preflight (phi) kept on top: the agent loop still calls `prepareProviderRequest` after
  `declareToolChanges`, compaction-at-request-time, pending-provider-message restore and the usage-prefix
  tracking read the prompt with `getCurrentSystemPrompt(messages)`. System messages are persisted like other
  transcript messages; user/custom messages during a run are still deferred until the request goes out.
- Compaction: upstream's per-model budgets (`getCompactionSettings(model)`, `compaction.modelOverrides`) adopted
  alongside phi's per-model `softCeilingTokens`; phi's adaptive `keepRecentTokens` kept (unset = adaptive, no
  fixed 20000). Compaction entries carry upstream's `systemMessage` snapshot and it is replayed ahead of phi's
  summary + pinned context; system messages before the cut are dropped from rebuilt context. phi's
  `context_window` entries and prune markers kept; upstream's `usage` entries (cache warming) added.
  `_runAutoCompaction` uses one abort controller, phi's summarizer auth (with the signal), `cancelledByExtension`.
- Agent loop: kept phi's `prepareProviderRequest` + steering re-poll, phi's tool-result `newContext`/`compaction`
  requests; dropped `AgentToolResult.addedToolNames` (upstream declares tool changes from `context.tools`).
- Retry: upstream's `_finishCancelledRetry`/abort-aware post-run handling composed with phi's refusal and error
  fallback ladders. steer()/followUp(): upstream's `_queueUserInput` with the `input` extension event, plus
  phi's image-path auto-attach and call ordering.
- SDK: upstream's `buildRequestOptions` + prompt cache warming (`CacheWarmer`) adopted; phi's service tier
  override and stream idle timeout ride inside `buildRequestOptions`.
- pi-ai TranscriptContext: adopted (see pi-ai resolver report in the PR).
- TUI/settings (resolver report): cache warming, `/bug`, `retry.maxAgentDelayMs` added; phi's startup progress,
  jump-to-bottom pill, scroll fast path, service-tier row kept; `main.ts` drops the experimental client/server
  imports (upstream moved them to `experimental/cli.ts`); models.json schema drops `supportsToolSearch` /
  `supportsAdditionalTools` as upstream did.
- Tests: `settings-manager-compaction.test.ts` (new upstream) adjusted for phi's `softCeilingTokens` and adaptive
  keep-recent; `system-prompt.test.ts` asserts `APP_NAME`; "does not recognize the old uiMode setting" became
  "reads the legacy uiMode setting as a fallback"; `agent-session-system-prompt-runtime.test.ts` rewritten for
  the sections model (runtime line is a section patch, not a rebuilt base prompt).

### v0.87.1
- Canonical session context (upstream): `buildSessionProjection()` / `ProjectedSessionEntry` / `ContextEditEntry`
  adopted; the projection is installed before every request through upstream's `prepareRequest`. phi's own
  `prepareProviderRequest` hook (agent-core) and its steering re-poll loop are RETIRED: upstream's loop re-polls
  steering after `prepareNextTurn` itself, and phi's request preflight (compaction at request time, pending-input
  restore, usage-prefix tracking) now wraps `agent.prepareRequest` on top of upstream's projection install.
- `finishTurn` replaces `shouldStopAfterTurn` (upstream); the loop still continues when a tool result requested
  `newContext`/`compaction` even if the turn would end. Upstream's turn_end boundary hooks
  (`_installAgentBoundaryHooks`, `_entryIdsByMessage`, `_lastAssistantToolResults`) adopted; phi's deferred
  persistence records entry ids when it flushes.
- `prepareCompaction()` re-expressed on projected entries: prune markers (empty projection) never count as the
  previous summary compaction; checkpoint notes/keep, pinned first-user text and the adaptive keep-recent budget
  are computed over the projected entries; `estimateProjectedContextTokens` is the tokensBefore source.
- `_checkCompaction()` keeps phi's prelude (no stacking, queued /compact, background apply at the window boundary)
  and phi's reported-usage estimate; upstream's `toolResults` parameter is accepted for the boundary path.
- Kept phi: `_prepareAgentStart()` run-start flow and image-path auto-attach instead of upstream's
  `_normalizePromptImages` hints; `sendCustomMessage(triggerTurn)` honours both phi's compaction queueing and
  upstream's settled-deferral. `getContextUsage()` keeps phi's effective-window + reported-usage logic.
- pi-agent-core tests: phi tests written against `prepareProviderRequest`/`shouldStopAfterTurn` need rewriting
  onto `prepareRequest`/`finishTurn` (green phase).

### v0.99.0
- Built-in MCP: upstream's `extensions/mcp/*` (cli.lazy, log, oauth, resources, runtime.lazy and its versions of
  index/config/runtime/tools/ui/cli) is NOT shipped; phi's native MCP directory is kept wholesale, so there is
  exactly one `mcp_*`/`/mcp`/`phi mcp` surface. phi's registration keeps upstream's `replaceable`/`builtin` flags.
  Upstream's MCP test suite (mcp-command, mcp-extension, mcp-oauth-refresh, agent-session-mcp*, mcp-oauth-server)
  is dropped with it; phi's `mcp-native-extension` / `mcp-oauth` tests stay. Upstream's `core/mcp-servers.ts` /
  `registerMcpServer` extension API and `mcp_servers_change` event come in (P3's extension template feature-detects
  them); phi's runtime does not consume `registerMcpServer` declarations (noted as a follow-up).
- Codemode and tool-search come in as upstream ships them (`replaceable`, `builtin`); they import nothing from the
  MCP directory, and MCP tools reach them through phi's normal tool registry.
- Virtual models (extension routing): adopted; compaction-threshold checks skip virtual selections and run in
  `prepareRequest` against the routed model; `_runDefaultCompaction` resolves the request (routing-aware) itself,
  with phi's summarizer thinking level winning over the routed level.
- Nested tool calls (`ctx.executeTool`, `parentToolCallId`) and the failed-response omission on retry
  (`_failedResponse`) adopted on top of phi's post-run ladder.
- prompt(): upstream's `PromptDisposition` ack ("handled" | "queued" | "started") adopted on phi's prompt flow
  (command forwarding, image-path auto-attach, queue-during-compaction); RPC `prompt` responds with `{ disposition }`.
- Resource loader: upstream's built-in final-pass loading + package manifest warnings adopted; phi's legacy
  `mcp-bridge` suppression re-applied on both passes.
- Provider composer: upstream's `ProviderModelConfig` union (chat/image/classifier) adopted; phi's `inputLimits`
  and per-model `compaction` live on the chat config; phi's Exowatt gateway alias compatibility applies to chat
  models only.
- Branding: system prompt keeps `APP_NAME`; the startup header keeps phi's name (TUI resolver).

### v1.0.0
- `packages/agent/src/harness` is gone upstream; phi's harness mirror (and its tests) went with it as planned.
- MCP: upstream's modified `extensions/mcp/oauth.ts`, its MCP SDK example and its MCP test suite are dropped again;
  phi's MCP directory stays wholesale (same rule as v0.99.0).
- Fullscreen is the default TUI mode now (`tuiMode: "regular"` / `--tui-mode regular` to opt out); phi's `uiMode`
  fallback still applies. `quietStartup: "header"` adopted. The startup header keeps `APP_NAME`.
- Anthropic login: upstream's method picker ("Browser login" / "Copy code login (headless)") and its copy-code
  option come in whole, but "Browser login" runs phi's flow (auto-opened localhost link, `copyUrl` with the
  code-showing link, pasted `code#state` accepted in parallel, redirect chosen from the paste, port-taken
  fallback) because upstream's browser option has no copyable code link. `/login anthropic` now asks for the
  method first; "press c to copy" works on both. phi's `MANUAL_REDIRECT_URI` took upstream's name
  `COPY_CODE_REDIRECT_URI`. Five phi OAuth tests answer the new method prompt; nothing dropped.
- Test harness keeps phi's injectable `settingsManager`/`sessionManager` options.

### v1.1.0
- MCP: same rule as v0.99/v1.0 (phi's directory wholesale; upstream's oauth/resources files and MCP tests dropped).
- Upstream's `createToolNameMatcher`/`isMcpToolName` (core/mcp-servers) and `applyToolModifiers` (`--tools +name/-name`)
  come into agent-session; phi's side-question wiring stays. Extension runner: phi's `registerBuiltinEntryRenderer`
  and upstream's `resolveToolRenderers` both kept. Provider chat config: upstream's `samplingParamsByThinkingLevel`
  next to phi's `inputLimits`/`compaction`. Image resize core: phi's Claude-native limits + upstream's tagged worker
  replies. `agent-session-concurrent` test uses upstream's `waitForStreaming()` helper.
- package.json: upstream's file with phi's `piConfig.name`, `phi` bin and bundled-extensions re-applied.
- TUI (resolver): OSC 7501 program status adopted whole (reported after phi's startup progress mounts; dialog hides clear
  the blocked state then restore phi's editor container); `outputPad` on tool/compaction renderers next to phi's
  minimal display + `collapsedLines`; login dialog uses upstream's `AuthUrlComponent` built from phi's `copyUrl`
  with phi's "c to copy" key kept; upstream's pi logo + click animation not used (`APP_NAME` header).
  `local-release.mjs`: upstream's artifact-set structure in phi's order (check → build/test on committed data →
  generate models → offline build/pack, `phi-*` names). ci.yml gains upstream's pi-env daemon build step only.
  Upstream workflows env.yml / env-daemons.yml / nix.yml deleted again. Tests: program-status uses `APP_NAME`;
  the upstream MCP sign-in copy case is dropped (phi's MCP has no `McpManagerView`); pill shortcut is `ctrl+end`.
- pi-ai (resolver): phi's OAuth refresh singleflight kept under upstream's `refreshStoredOAuthCredential` name and
  signature (15 s timeout, invalid_grant removal under the lock, `authRequiredError`); upstream's free-port callback
  fallback (53692 → port 0) runs under phi's browser flow, so phi's "paste-only when the port is taken" path is now
  only used when no callback server can start; `provider-retry` keeps phi's `shouldRetry` and gains upstream's
  `noRetryStatuses`; `lazy.ts` keeps `authRequired`. Tests: phi's port-taken OAuth test rewritten to "still accepts a
  pasted code when the preferred port is taken"; models-runtime invalid_grant test adjusted to the two-phase refresh.

### v1.2.0
- Run start: upstream's `_startRun(trigger)` / `_prepareRun(trigger)` (before_agent_start as a `messageType` union
  for user prompts and `triggerTurn` custom messages; session busy while a run starts; abort during start honoured)
  replace phi's `_prepareAgentStart`/`_runAgentPrompt`. phi additions ride inside: runtime-section refresh at run
  start, `ephemeral` handler messages, images already fitted/path-attached by phi's prompt flow (no
  `_normalizePromptImages`), `_skipNextProviderRequestPreflight`, pending-provider-message flush and the refusal/error
  fallback finishers in the run's finally. phi's prompt() keeps command forwarding, `_inCallOrder` image prep,
  queue-while-compacting, `_promptsStarting` and the EARLY RPC ack (`"started"` is sent before compaction and
  before_agent_start, not after `_prepareRun` as upstream does), and `sendCustomMessage(triggerTurn)` keeps
  queueing behind an idle-time compaction.
- Model catalog overlay: upstream's OpenRouter per-key personalization rides on the remote-catalog path and is
  therefore also gated behind an explicitly configured catalog URL (hardening: no pi.dev traffic by default).
- `src/experimental`, `src/cli/experimental`, packages/server|client|protocol and `@earendil-works/chord` removed
  upstream; nothing phi-authored lived there. MCP: same rule (phi's directory wholesale, upstream's resources.ts and
  MCP tests dropped).
- pi-ai (resolver): upstream's strict-tools retry (rebuild without strict mode when Anthropic rejects large/many
  strict schemas) adopted with phi's fast mode running inside each attempt (no `speed` re-added after a refusal);
  compat/model types moved to upstream's generated schema files, phi's compat fields (`sendReasoningEffortOff`,
  `supportsExplicitPromptCacheBreakpoints`, `fastServiceTier`, `fastServiceTierCostMultiplier`, `sortToolSchemaKeys`,
  `supportsFastMode`, `fastModeCostMultiplier`) re-added on the exported types and documented in
  `providers/compat-schema.ts` so the published models schema lists them.

### v1.3.0
- Resumed sessions keep their active tools with `--tools +name/-name` modifiers applied (upstream); phi's
  `agentSessionRegistry.created()` stays next to it. `sessionShareDestination` (auto/gist/radius) comes in but
  `/share` remains off unless `PHI_ENABLE_SHARE=1` (hardening gate wraps upstream's `shareSession`).
  `phi auth token` keeps `APP_NAME` wording with upstream's `resolveModelReference`.
- pi-ai (resolver): `providerThinkingLevel` recorded from what was sent (absent when thinking is off); "off" sends
  `thinking: disabled`; clean model switching (thinking from a different model dropped on switch) adopted, keyed on
  the requested `model` so fallback-served turns keep their reasoning; `supportsMidConvoEffort` on Responses compat
  next to phi's fields; Kimi Code on Chat Completions (upstream's Anthropic-payload Kimi test removed as obsolete);
  OpenRouter Sonnet test id follows upstream's `claude-sonnet-4.5`.

### v1.4.0
- Summaries without a fixed output cap (upstream): `generateSummary*` ignore `reserveTokens`; phi's turn-prefix
  summary drops its `0.5 × reserveTokens` cap too and keeps the ephemeral-message filter; `reserveTokens` only
  decides when compaction starts (docs updated, phi's `softCeilingTokens`/`model`/adaptive `keepRecentTokens` rows
  kept). `_checkCompaction` is back to upstream's two-argument signature; phi's prelude (no stacking, queued
  `/compact`, background apply at the window boundary) stays.
- models.json schema: upstream's described fields plus phi's `api` override and per-model `compaction` ceiling.
- Default models follow upstream (GitHub Copilot `gpt-6.1-sol`, NVIDIA nemotron-3.5-super, Xiaomi mimo-v2.6-pro).

### After the merge (phase 2–4 fixes)
- phi's built-in `mcp` extension is **not** `replaceable`. Upstream marks its MCP/codemode/tool-search built-ins
  replaceable so a user extension that registers `/mcp` replaces them; with phi that rule unloaded the whole native
  MCP runtime whenever the hub's `agent-cli-compat` bundle (Claude Code `/mcp` alias) was installed. Command-name
  overlap is not a load conflict (only tools and flags are), so both keep loading as in 0.83.
- `prepareRequest` projection: inputs that land during a run are persisted only when the request goes out (phi's
  deferral, so they never end up inside a preflight summary). The canonical request context appends them to the
  session projection, otherwise the virtual-model router saw every prompt as a continuation and the threshold check
  undercounted the request.
- `context_window` entries carry the current system message and replay it ahead of the window marker, as
  compaction entries do, so a rollover keeps the prompt and tool declarations in the transcript-carried model.
- `estimateContextTokens` counts the prompt and tools once (options or transcript system message, not both); the
  context breakdown keeps phi's "prompt as last sent" between runs; the estimate counts the session prompt before
  the first request declares it.
- Compaction preparation on projected entries: a trailing prune does not hide the cut point (keep-recent is measured
  on the full tool results the prune shortened), the first user request comes from the session path (a message kept
  by the previous compaction is not re-pinned), checkpoint/pinned scans run in path order.
- `Agent.continue()` follows upstream (queued steering/follow-ups drain only from an assistant tail; a custom tail
  runs a continuation and keeps queued follow-ups deferred until it would stop — upstream's actionable boundaries
  rely on it). phi's rollover continuity is kept through `continue({ queuedInputFirst: true })`, which the session
  passes only when the tail is its `context-window` marker, so a queued follow-up still opens the new window.
- `_checkCompaction` case 3 follows upstream's shape: edited projections re-estimate from the projection, the
  error/zero-usage fallback estimates the transcript as the model saw it (`declaredOnly`), and usage captured
  before a later context edit or compaction is not trusted; phi's prefix rules and effective window stay.
  Summaries routed through a virtual model use the route's thinking level. Deferred in-run input is flushed
  before a summary so it forms the cut's newest turn. Image fitting moved after `before_agent_start` (upstream
  order: the selected model's limits apply), phi's path-attached images included.
- Tests: upstream-only tests of upstream's MCP runtime (conformance suite, OAuth store, manager view, #10285
  renderers) were deleted; every phi test that referenced a retired API was rewritten onto the new one (list in the
  sync PR). `scripts/check-entry-graphs.mjs` budgets allow phi's stream idle guard and OAuth error module.
