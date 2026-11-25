# Embedding phi in an Exowatt app, on the person's own key

An Exowatt desktop or web app that wants an agent inside it — PhiCad's Agent View, ExoLoop's
chat, anything next — runs **phi as a child process**, on the **key the person already has**,
and interoperates with their P3 Code sign-in instead of asking for a second credential. This
page is the pattern, with the reasons each rule exists. PhiCad's `phicad/plugins/ai-view`
(`phi_agent.py`, `gateway_key.py`, `phi_agent_guard.mjs`) is the reference implementation.

Three properties the app gets by following it: the person's identity and budget own every
request, the app's own spend is visible per person, and nothing the app runs can reach beyond
the folder the person opened.

## 1. One process per turn, JSON mode

```sh
phi --mode json --print --model exowatt/sol:medium --session-id <uuid> --session-dir <app dir> …
```

- `--mode json` streams the events to translate into the app's UI: `session`, `turn_start`,
  `message_start`, `message_update` (`text_start`/`text_delta`/`text_end`), `tool_execution_start`
  / `_end`, `message_end`, `turn_end`, `agent_end`.
- Keep **one `--session-id` per conversation** so the next turn resumes it. Mint it yourself
  (a uuid) and store it with the conversation; a conversation moved to another engine gets a
  fresh one.
- Cost comes per assistant message in `usage.cost.total` — **sum the turn's messages**. Do not
  carry a running total across turns (Claude Code's `total_cost_usd` is cumulative; phi's is
  not, and mixing the two double-counts).
- `streamIdleTimeoutMs` must stay above the gateway's own request timeout (LiteLLM: 300 s);
  phi's default is 420 s.

## 2. The person's own key, in this order

Never ship a shared key, and never parse someone else's credential file:

1. **`phi auth token`** ([the sanctioned contract](auth-token.md)) — covers everyone signed in
   to P3 Code or who ran `/login` in phi. One pipe, no TTY, key only.
2. **The platform's managed credential**, where the app's installer put one: on Windows,
   Exowatt Phi Setup's Credential Manager item `Exowatt/Phi/LiteLLM`.
3. **A key the person pastes into the app**, stored in the **app's own** secret-store item
   (macOS Keychain service, Windows Credential Manager target), for that account only, with a
   visible way to remove it.

Rules that keep this safe, all of them testable:

- The key goes **only into the phi child's environment** (`EXOWATT_API_KEY`). Never on argv
  (visible in `ps`), never into a file the app writes, never into a log, a URL, an error
  message, an issue or a diagnostic bundle. Report only *state*, *source* and a *label*
  ("your phi sign-in (P3 Code / phi)") — the app's status API and doctor output should be
  assertably free of `sk-`.
- The app's phi profile holds a **reference**, not a secret: `"key": "$EXOWATT_API_KEY"` in
  `auth.json` / `models.json`.
- Writing a pasted key into the OS store goes over **stdin**, not argv
  (`security add-generic-password -i`).
- The app **never writes into phi's, P3 Code's or Phi Setup's** credential stores, and never
  reads an existing one to copy it somewhere else. It reads its own item, and asks phi for the
  rest.
- No credential ever reaches the app's MCP servers or tool subprocesses.

## 3. The app owns its own phi profile

Point `PHI_CODING_AGENT_DIR` (alias `PI_CODING_AGENT_DIR`) at a directory the app owns — not
`~/.pi/agent`, and **never a symlink to it**:

- the person's hub bundles, shared instructions, skills, extensions, prompt templates, themes
  and memory do not leak into the app's turns (an enabled hub bundle injects instructions
  through `settings.json` `packages`, which is exactly what a product surface must not inherit);
- the app's own settings cannot change the person's;
- the profile is the app's to version: mode 0700, files 0600, rewritten from code so a
  corrupted profile self-heals.

Take the **model catalog** from the installed `exowatt/gateway-models` hub bundle when it is
present, newer than the app's snapshot, and still points at an `*.exowatt.com` base URL;
otherwise use a snapshot shipped with the app. That keeps a retiered fleet working without an
app release, and a tampered catalog from redirecting requests.

## 4. Fence the tools twice

A product surface must not expose a general coding agent. Two independent mechanisms, because
one of them is a list that ages:

1. **`--exclude-tools`** removes the command and agent tools before the turn starts: `bash`,
   `powershell`, `codemode`, `subagent`, `overseer`, `web_*`, `hub_*`, anything else the app
   has no business running.
2. **A `tool_call` extension that fails closed** (`-e guard.mjs`): it decides on *every* call,
   allows only what the app reviewed, and refuses everything else — **including tools that do
   not exist yet**. Path tools are allowed only inside the folder the person opened, resolved
   through `realpath` so a symlink cannot point out of it, and writes exclude the dotfiles that
   are not the app's business (`.git`, `.pi`, `.claude`, `agents.md`, MCP configs). A missing or
   relative root blocks every path tool rather than widening the fence.

Do **not** use a `--tools` allowlist as the fence: it hides deferred MCP tools, and the loader
(`find_mcp_tools`) is what makes a large MCP surface affordable. Exclude plus guard instead.

## 5. Tag the spend, keep the identity

Send LiteLLM's request tag `client=<app>` (PhiCad: `client=phicad`) on the person's own key.
The per-person key stays the identity and the budget owner; the tag gives the app a spend slice
without a service credential. phi's own attribution (repo, project, thread, session, host,
client) rides along — see [Spend attribution and telemetry](attribution.md).

## 6. Interoperate with P3 Code, don't compete with it

- P3 Code runs `phi --mode rpc` against the person's `~/.pi/agent`. An app embedding phi for a
  *product* surface uses its own profile (§3) but the **same credential source** (§2), so
  signing in once in P3 Code is enough for every Exowatt app.
- Prefer the published contracts (`phi auth token`, hub bundles, `--mode json`/`rpc`) over
  reading P3's or phi's internals, so a phi release cannot break the app silently.
- If the app needs the person's full agent — their memory, skills and hub config — that is a
  P3 Code or Forca session, not an embedded product turn. Keep the two apart deliberately.

## 7. Routing, not one big model

Route per message and show what answered: a cheap tier for lookups that change nothing, a
standard tier for anything that edits or needs judgement, a deep tier only on request. PhiCad's
2026-11-24 bake-off (312 graded runs over 12 engine/model setups) found the cheap tier reliable
on lookups but wrong on engineering judgement, so "does nothing change?" is the wrong test on
its own — ratings, margins, arithmetic and physics belong on the standard tier. Pin the tiers to
gateway aliases, never to a vendor model name in code.

## Checklist for a new app

- [ ] one `phi --mode json --print` per turn, one session id per conversation, per-turn cost
- [ ] key from `phi auth token` → managed credential → the app's own store, in that order
- [ ] no key on argv, in a file, in a log or in any API payload; only a source label is shown
- [ ] `PHI_CODING_AGENT_DIR` at the app's own profile; catalog from the hub bundle when valid
- [ ] `--exclude-tools` **and** a fail-closed `tool_call` guard rooted at the open folder
- [ ] `client=<app>` request tag on the person's own key
- [ ] doctor/status that reports engine, version, key source and MCP state without secrets
- [ ] tests: redaction, the stdin write, no `sk-` in payloads, the guard's refusals, and a
      fake-phi end-to-end run so CI needs no gateway
