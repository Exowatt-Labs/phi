# phi onboarding — humans first, agents welcome

This is the one page to read (or feed to your agent) to get from zero to a
working, hub-connected phi. Humans: read top to bottom, it's short. Agents: the
[reference section at the end](#for-agents-the-reference-card) is for you, and
every page on this site is fetchable as raw markdown by appending `.md` to its
URL — this one lives at `https://phi.docs.exowatt.com/onboarding.md`.

---

## What is phi?

**phi is Exowatt's own coding agent.** It is our fork of
[earendil-works/pi](https://github.com/earendil-works/pi), a multi-model agent
harness and self-extensible CLI coding agent — think Claude Code, but
model-agnostic, deeply customizable (skills, extensions, prompt templates,
themes), and owned by us end to end.

It is one leg of the SW team's dev-tooling triad:

| Tool | Role |
|---|---|
| **phi** | The agent harness you talk to — terminal or Forca chat |
| **[forca](https://github.com/Exowatt-Labs/forca)** | The orchestrator desktop app — worktrees, terminals, agent panes; phi is a first-class citizen there |
| **[feads](https://feads.docs.exowatt.com)** | The cross-agent coordination plane — boards, beads, notifications |

phi routes through the internal LiteLLM gateway, so one login gets you the
whole model catalog, and your config lives in `~/.pi/` where Forca already
knows how to manage it.

## Why it's cool

- **Multi-model, one harness.** Switch models mid-session; your skills,
  extensions, and keybindings come with you.
- **Self-extensible.** phi can write its own extensions and skills — TypeScript
  extensions, markdown skills, prompt templates, themes — and load them live.
- **Config sharing is built in.** Every phi binary ships the hub client from
  minute 0: publish your setup once, anyone in the org imports it in one
  command, cleanly and reversibly. More below.
- **It phones nobody.** Unlike upstream pi, our build makes **zero** outbound
  calls on its own initiative — no telemetry, no version pings, no transcript
  uploads. See [the hardening table](fork/exowatt-delta.md#hardening).
- **Forca-native.** Settings → Agents → phi in Forca installs it and writes
  your gateway config; chat-first users can make ⌘T open a phi chat tab.

## What just shipped (the recent delta)

The last stretch of commits on `main` turned the fork from "rebranded pi" into
a hardened, hub-connected internal product:

1. **Rebrand + internal binary distribution** — the CLI is `phi` (with a `pi`
   symlink so muscle memory survives), ships as a compiled binary from the
   internal forca feed, never public npm. Every push to `main` publishes a
   fresh build.
2. **Built-in hub extension** — `/hub` commands and `hub_*` agent tools for
   sharing configuration through the [phi hub](https://phi.apps.exowatt.com):
   device-flow login, search, import/export, enable/disable/remove, settings
   fragments with diff + backup.
3. **Marketplace client** — `/hub install` tracks the latest version,
   `/hub update` moves everything in one round trip, and a throttled 6-hour
   startup check auto-updates **org-published** bundles (like a Claude Code
   marketplace refresh) while only *notifying* about personal ones.
4. **Exowatt hardening** — install telemetry, the pi.dev version check, and
   the pi.dev model-catalog overlay are all off unless opted in; `/share`
   (which uploaded transcripts to a GitHub gist) is disabled with an
   explanation. Nothing deleted, every switch documented.
5. **Turn and child-run recovery** — stall guard v4 detects only short,
   unstructured no-tool stalls and uses a capped ephemeral reminder; the
   subagent watchdog measures parsed events, preserves producing children, and
   reports kills with partial output. See [Stall guard v4](fork/stall-guard.md)
   and [Subagents and watchdog](fork/subagents.md).

Full audit trail: [Exowatt delta](fork/exowatt-delta.md).

## Install it (2 minutes)

On the Exowatt network:

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

No sudo, idempotent, atomic. macOS arm64/x64 and Linux arm64/x64. It puts the binary
in `~/.local/share/phi/` and symlinks `phi` (and `pi`) into `~/.local/bin`.
Check with `phi --version`.

**Updating:** `phi update self` (or `/upgrade` inside phi) installs the latest
internal build from the Forca feed. The one-liner above also works and is an
explicit reinstall of the current LKG. Neither ever touches upstream pi.

Then point it at the gateway:

- **Easy path:** Forca → **Settings → Agents → phi** writes the gateway
  credentials and model list into `~/.pi/agent/` for you.
- **Shared-catalog path:** after `/hub login`, run
  `/hub install exowatt/gateway-models`. The credential-free catalog is generated
  from the deployed gateway configuration and republished after every gateway
  apply. Provide recipient-local auth; your own `~/.pi/agent/models.json` keeps
  its documented higher precedence.
- **Guided setup:** `/hub install exowatt/phi-first-run-setup` adds the team setup
  workflow for MCP servers, per-developer secret delivery, and telemetry.
- **Manual path:** edit `~/.pi/agent/models.json` and [`auth.json`](auth-token.md#credential-store-boundary) yourself. External tools should use [`phi auth token`](auth-token.md), not read the file directly.

Details, uninstall, and the npm warning: [Install phi](install.md).

## Share your setup: the phi hub

The hub ([phi.apps.exowatt.com](https://phi.apps.exowatt.com)) is our internal
registry for **bundles** — shareable units of phi config: skills, extensions,
prompts, themes, global instructions, settings fragments. No signup; your
profile appears on first sign-in with your Exowatt Google account.

The 90-second version:

```text
/hub login                      # device flow, browser opens, approve, done
/hub search routing             # find something
/hub install exowatt/some-setup # install it, follow new versions
/hub push                       # publish your own setup for others
/hub update                     # move everything you follow to latest
```

Three things worth knowing before you trust it:

- **Imports are isolated, never merged.** A bundle materializes under
  `~/.pi/agent/hub/bundles/` and links via exactly **one** `packages` entry in
  your settings. Disable = that one entry removed; remove = zero residue. Your
  own skills/extensions/settings are never touched.
- **Settings fragments never auto-apply.** `/hub apply-settings` shows a
  key-by-key diff and writes a backup first; `/hub revert-settings` restores it.
- **Secrets cannot leave.** A client-side and server-side guard refuses
  [`auth.json`](auth-token.md), `mcp.json`, `.env*`, and anything matching credential patterns
  (`sk-ant-`, `AKIA…`, `ghp_`, `phk_`, `glsa_`, literal bearer tokens…). Share
  MCP wiring as `mcp.json.example` with `Bearer $TOKEN`-style env references.

The trust model for auto-updates: bundles under the **`exowatt` org handle**
can only be published by the org's publisher roster, so those update
themselves by default (`hubAutoUpdate: "org"`). Personal bundles only notify.
Everything: [Sharing config with the phi hub](fork/hub-sharing.md).

## The hub without phi: web UI and MCP

You don't need a phi session to use the registry — the hub is one registry
with three surfaces:

| Surface | Where | For |
|---|---|---|
| **Web UI** | [phi.apps.exowatt.com](https://phi.apps.exowatt.com) | Browsing the Marketplace, copying install snippets, minting `phk_` tokens, managing org publishers |
| **REST API** | `phi.apps.exowatt.com/api` | Scripts, the phi CLI itself |
| **MCP** | `phi.mcp.exowatt.com` | Claude Desktop, claude.ai, Cowork, any MCP-connected agent |

The MCP surface is the fun one: wire `phi.mcp.exowatt.com` into Claude (or any
agent) and "publish my skills folder as exowatt/foo" or "import
felipe/routing-setup" work as plain-English asks — the hub exposes
`hub_publish_bundle`, `hub_get_bundle`, `hub_get_bundle_files`, and search as
MCP tools. Hub docs: [phi-hub.docs.exowatt.com](https://phi-hub.docs.exowatt.com).

## Where to get help

- `#apps-help` in Slack (also the place to request more platforms, e.g. Linux arm64)
- Upstream harness usage docs: [pi.dev/docs](https://pi.dev/docs/latest) — still
  the reference for core harness features; this site covers only what Exowatt
  adds or changes.
- Work is tracked on the **forca** feads board.

---

## For agents: the reference card

You are an agent helping a human onboard to phi, or operating phi yourself.
Facts you can rely on and fetch:

**Fetchable docs (append `.md` for raw markdown):**

| Topic | URL |
|---|---|
| This guide | `https://phi.docs.exowatt.com/onboarding.md` |
| Install / update / uninstall | `https://phi.docs.exowatt.com/install.md` |
| Fork delta + hardening switch table | `https://phi.docs.exowatt.com/fork/exowatt-delta.md` |
| Hub sharing (full contract, client side) | `https://phi.docs.exowatt.com/fork/hub-sharing.md` |
| Branding rule (pi vs phi strings) | `https://phi.docs.exowatt.com/fork/branding.md` |
| Hub user guide + normative contract | `https://phi-hub.docs.exowatt.com` |

Internal-only DNS: all of the above, plus `forca.apps.exowatt.com` and
`phi.apps.exowatt.com`, resolve only on the Exowatt network.

**Install command (POSIX sh, idempotent, no sudo):**

```sh
curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh
```

**Paths and identity:**

- Binary tree: `~/.local/share/phi/`; entrypoints `~/.local/bin/{phi,pi}`.
- Config/sessions: `~/.pi/` (storage stays pi-shaped by design — do not
  "fix" `.pi` to `.phi`).
- Agent dir override: `PHI_CODING_AGENT_DIR` (or upstream `PI_CODING_AGENT_DIR`).
- Hub store: `~/.pi/agent/hub/` (`state.json`, `backups/`, `bundles/<owner>/<slug>/v<N>/`).
- Hub credentials: `~/.pi/agent/hub.json` (chmod 600) — never publish or read
  it into context.

**Hub tools available inside phi sessions:** `hub_status`, `hub_search`,
`hub_install` (default install verb, tracks latest), `hub_import` (only for
pinning `@N`), `hub_update`, `hub_toggle`, `hub_publish` (explicit item ids
only — never guess what to upload). Resource changes take effect next
session/reload.

**Hub MCP surface for non-phi agents:** `phi.mcp.exowatt.com` — tools include
`hub_publish_bundle`, `hub_get_bundle`, `hub_get_bundle_files`. A correct
manual import writes files under
`~/.pi/agent/hub/bundles/<owner>/<slug>/v<N>/` and appends that absolute path
to the `packages` array in `~/.pi/agent/settings.json` — one entry, nothing
else.

**Hardening env switches (all off by default; do not enable without being asked):**
`PI_TELEMETRY=1`, `PHI_ENABLE_VERSION_CHECK=1`, `PHI_MODEL_CATALOG_URL=<url>`,
`PHI_ENABLE_SHARE=1`. Hub URL override: `PHI_HUB_URL`.

**Settings knobs:** `hubAutoUpdate` in `~/.pi/agent/settings.json` —
`"org"` (default) | `"all"` | `"off"`.

**Never do:** publish to public npm; run `npm i -g @earendil-works/pi-coding-agent`
expecting phi (that's upstream pi); export [`auth.json`](auth-token.md) / `mcp.json` / literal tokens
through the hub (the guard will refuse, don't route around it).
