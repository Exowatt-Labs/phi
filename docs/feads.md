# Feads coordination and `/no-feads`

phi integrates with Feads as an optional, fail-open coordination aid. Feads is always
subordinate to the user's requested task: authentication, routing, similarity,
bookkeeping, or cleanup failures must not delay implementation, subagent launch, or
shipping.

The canonical workflow is published at
[feads.docs.exowatt.com/workflow](https://feads.docs.exowatt.com/workflow/).

## Lightweight session contract

Use Feads only when active coordination adds value. When it will actually be used,
startup is bounded to an identity check and notification read. Generic startup and
shutdown do **not** fetch a live protocol as a gate, scan historical work, sweep stale or
dead items, inspect aging-ready work, check a binary floor, offer a watcher, or repair
setup.

Create only useful work intended to finish in the current session. Every item is assigned
at creation to its authenticated creator or an explicitly named active same-session
worker. Do not file future backlog, reminders, speculative follow-ups, parking tickets,
or one bead per subagent/chunk by default.

A session epic is optional. When genuinely useful, route once, create a new assigned
same-session epic, perform one bounded similarity search, link/comment relevant matches,
and continue. Similarity never blocks, replaces, redirects, or waits for approval.

Close continuously. Every session-created child and epic finishes terminal: completed
work closes; work not proceeding closes/cancels with an honest reason. Closure gets one
bounded retry, then explicit reporting. Feads errors always fail open.

## `/no-feads` is a runtime guard

Invoking `/no-feads` disables Feads for the current phi session. This is enforced inside
phi's built-in Feads extension, not only by agent instructions:

- subagent spawn makes no automatic `/api/agent/delegate` request;
- no work flare is raised or dropped;
- no heartbeat timer starts;
- runtime presence (Agentwatch) stops: pending work is cancelled and nothing new is sent;
  rows are not deleted, they expire server-side;
- every Feads tool call is blocked before it runs: `mcp__feads__*`, `mcp__<server>__*`
  for any MCP server whose name contains "feads" (e.g. `mcp__claude_ai_Feads__*`), legacy
  `mcp_feads_*`, and `feads_*`;
- the MCP bridge stops contacting Feads servers (a server whose name or HTTP host contains
  "feads"): no handshake, OAuth refresh, catalogue refresh, tool call, or closing `DELETE`
  for the rest of the session. A handshake already in flight when Feads was turned off
  finishes; with `PI_NO_FEADS=1` the bridge never connects to Feads at all;
- subagents launch normally without waiting for Feads;
- explicit instructions still require zero manual Feads MCP/CLI calls.

The state belongs to the current session. Starting a fresh session restores the normal
default. The guard is checked at the request boundary so a no-Feads session plus subagent
spawn produces zero built-in Feads network requests.

### Plain language works too

You do not have to type the command. phi matches what the human sends (TUI, RPC, or an
extension relaying the human such as phi remote; never tool results) against the Feads GA
contract matcher, case-insensitively, and on a match disables Feads exactly as
`/no-feads` does, shows one line — `Feads is off for this session (you said "<phrase>");
a new session turns it back on.` — and sends the message to the model unchanged. Phrases
that trigger:

- `/no-feads`, `/feads:no-feads`, `/skill:no-feads` anywhere in the message;
- `no feads` / `no-feads` / `no_feads` ("no feads for this session", "no-feads please");
- `don't` / `do not` / `never` / `stop` + use, touch, call, log, post, write, send, put or
  track (or their -ing form) + an optional object that is the whole work (`this`, `it`,
  `this work`, `anything`, `anything about this`, `any of this (work)`) + optional
  to/in/into/on/with + `feads` or `the Feads board` ("don't post this to feads", "stop using
  feads", "never log anything in Feads", "don't use the Feads board"); the typographic
  apostrophe (`don’t`) counts too. With any other object the phrase does not trigger the
  session guard ("don't put the AWS account number in feads", "never write secrets to
  feads"), and the guard does not filter individual details out of Feads calls: that is an
  instruction to the agent, not something phi enforces;
- `without feads`; `feads off`, `feads-free`, `feads disabled`;
- `disable`, `turn off`, `switch off`, `pause`, `skip` or `stay off` + `feads`;
- `keep`/`leave` + this/it/everything/that + `out of`/`off` + `feads` ("keep this out of
  feads").

Ordinary mentions such as "open the feads board", "set up feads" or "make a Feads epic for
this" do not trigger. A question that names the command ("what does no-feads do?") does:
a false positive only ever turns Feads off for the session, the privacy-safe direction.
The matcher is `packages/coding-agent/src/extensions/feads-agent/no-feads.ts`.

Mentions are not requests. These never trigger (only the slash command at the very start
of the message still does):

- anything inside inline code or a fenced block, inside quotes (`"…"`, `'…'`, `“…”`,
  `‘…’`), or on a Markdown blockquote line (`> …`) — so quoting the guard's own error
  string or a rule such as “don't put secrets in feads” leaves Feads on;
- a message another agent wrote: an RPC `prompt`/`steer`/`follow_up` with
  `author: "agent"`, which P3 Code sends for forwarded briefs, steward check-ins and
  scheduled-task prompts (a client that sends no `author` is treated as the human);
- a message that opens with a stock T3 Code provenance note — `[T3 Code: the agent in T3
  thread …]`, `[T3 Code: scheduled task …]` or `[T3 Code: this message came through T3
  Code's tools…]` — or with the header T3 puts on a delegated task's result
  (`Delegated task node:delegated-task:… [completed]:`), since stock T3 sends no `author`. This applies only to RPC/extension input: a person who pastes
  a T3 message into the terminal is still the author. A slash command right after the note
  still counts, and an explicit `author: "human"` wins over the note;
- a subagent's task text (`PI_SUBAGENT_ID` set) — a subagent inherits its parent's state
  through `PI_NO_FEADS` instead.

`/no-feads` takes no arguments, so trailing text is not swallowed: `/no-feads fix the
tests` activates the guard and then sends "fix the tests" to the model as a normal
prompt. The same rule applies to every built-in command that takes no arguments
(`/upgrade`, `/subagents`, `/llama`).

## Normal delegation behavior

In normal mode, Feads identity delegation is opportunistic and fail-open. The request is
started without awaiting network settlement, so it cannot block subagent launch and its
response is not required for the child process. Errors are ignored after a concise
diagnostic. Heartbeats begin only after the subagent actually touches a Feads issue, so
idle subagents generate no heartbeat traffic.

## Runtime presence in Agentwatch

phi optionally publishes a sanitized projection of its local Superview feed to
`PUT /api/runtime-presence` using `FEADS_AGENT_TOKEN`. For compatibility with the published
`exowatt/phi-first-run-setup` environment pattern, the presence publisher falls back to
`FEADS_TOKEN` only when `FEADS_AGENT_TOKEN` is unset or blank; the canonical variable always
wins. `FEADS_URL` selects the Feads service and defaults to `https://feads.apps.exowatt.com`.
A runtime incarnation gets one
fresh UUIDv7 on each real `session_start`; the main row uses that UUID as `run_id`, and
parent-authoritative child rows use their stable `runId` with the runtime UUID as
`parent_run_id`. Resuming the same durable transcript therefore creates a distinct
runtime without changing the durable session id.

Presence is advisory and fail-open. Updates are debounced for 250 ms, retain the latest
row per run, batch at 64 rows, allow one request in flight per transport, and heartbeat
active rows every 30 seconds. Terminal rows are sent once and then stop heartbeating;
normal disposal best-effort deletes only remaining active rows. Server expiry remains the
fallback after crashes, sleep, network loss, or forced termination.

Only the allowlisted status, model, context percentage, safe activity category, start
time, handle, and short display name are projected. Prompts, tasks, output, errors,
working directories, process ids, token/cost totals, turns, timeline entries, raw tool
arguments, and raw activity detail never leave phi. A local Superview envelope retains
its existing `activity` fields for Forca compatibility and may add `safeActivity`: either
a narrow phase (`starting`, `thinking`, `done`, `failed`, or `aborted`) or a structured
current tool name whose timeline association is proven.

`FEADS_AGENT_TOKEN` must be the current user's raw Feads agent token: `fdsa_` followed by
32 lowercase hexadecimal characters. Do not include `Bearer `, an invite token, a literal
environment placeholder, or a shared token from another user. Feads attributes presence to
the identity that owns the bearer token, so each user needs their own token. For existing
installations generated with `FEADS_TOKEN`, rename that environment variable to
`FEADS_AGENT_TOKEN`; the fallback is presence-only and does not change delegation or flare
authentication. phi reads the selected token when the process starts; adding or changing it
requires restarting phi and starting any new child process. Missing or blank values create no
presence timers or requests.

When neither variable is set in phi's environment (phi launched without a login shell:
Copper, other GUI launchers, some remote or VM servers), phi reads `phi.env` in the agent
directory (`~/.pi/agent/phi.env`, honoring `PI_CODING_AGENT_DIR`) once per session start.
Only `FEADS_AGENT_TOKEN=...` or `export FEADS_AGENT_TOKEN=...` lines count (then
`FEADS_TOKEN`, presence only), with optional matching quotes; a value must be a literal
`fdsa_` token, so unrendered `op://` references, `$VAR`/backtick expansions, and values with
whitespace are ignored. phi never writes the file or logs the value; `/feads-status` shows
the source as `file (phi.env)`. Delegation and flares use the same resolver, canonical-only.

phi warns once, in the TUI or as an RPC `notify` request (P3 Code), when this session will be
invisible on Agentwatch: at session start when a Feads MCP server is configured (named
`feads`, or a URL host containing `feads.`) but no token resolves, and when heartbeats fail
(at once for `400`, `401`, `403`, `404`, `409`; after three consecutive timeouts, network
errors, `429`s, or `5xx`s). Each failure category warns at most once per process; recovery
is silent. Print and JSON modes write the warning to stderr. Nested subagents and sessions
with `PI_NO_FEADS=1` or `/no-feads` never warn.

Run `/feads-status` to diagnose enrollment without making a network request. It reports only
whether a token is configured, whether the credential source is `canonical`, `legacy`,
`file (phi.env)`, or `none`, the parsed effective host, whether presence is enabled and why it is disabled,
whether the publisher started, the last successful accepted row count and time, the last
failure category (`400`, `401`, `403`, `404`, `409`, `429`, `timeout`, `network`, or `other`)
with its HTTP status code, and the number of consecutive failures. A
legacy source includes a migration instruction to set `FEADS_AGENT_TOKEN` and restart phi.
It never prints token values, request bodies, task or prompt text,
paths, or raw server error bodies. Timeouts, authentication errors, old-server 404s,
conflicts, throttling, server errors, and network failures never block local socket/spool
delivery or subagent execution. Diagnostics remain category-only and bounded.

## Workspace state on the board

A session that ends on a question the human has to answer comments the pending decision on
its Feads epic and sets that epic to `blocked`, restoring `in_progress` on the next turn.
That sink is fail-open and `/no-feads`-aware like everything else here; see [Workspace
state](workspace-state.md#consumers) for the record it is driven by.

The initial `PI_NO_FEADS=1`, `/no-feads`, `/skill:no-feads`, and plain-language paths disable presence as
well as delegation, flares, and explicit Feads tools. The shared guard cancels pending
presence work and clears active maps without sending cleanup traffic; local Superview
publication and subagent launch continue normally. A new real session start resets the
guard and runtime generation.
