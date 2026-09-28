# Migrating a project from Claude Code

phi and Claude Code share a mental model — markdown instructions, skills,
per-project config — but the wiring differs in a few places that will silently
cost you context if you don't port them deliberately. This page is the checklist
for moving an existing `.claude/`-configured repo onto phi, written from the
first real cross-over (the `internal-apps-platform` workspace).

The theme: **phi does not read anything under `.claude/`.** Your instructions,
skills, and accumulated knowledge don't disappear, but nothing loads them until
you point phi at them. Walk the four areas below.

## 1. Instructions — mostly free

phi loads context files at startup by walking **up** the directory tree from
`cwd`, plus the global `~/.pi/agent/AGENTS.md`. In each directory it takes
**either `AGENTS.md` or `CLAUDE.md`** — not both — preferring `AGENTS.md` when
both are present. So an existing project `CLAUDE.md` is picked up with no
change, as long as no `AGENTS.md` sits beside it shadowing it.

Most Exowatt repos still carry only `CLAUDE.md` (45 of 46 at the time of
writing), so **moving a repo to phi needs no file changes at all.** Nothing below
is a prerequisite for getting started.

### The migration pattern

We are gradually moving project instructions to **`AGENTS.md`** — the
vendor-neutral name, read by phi, Codex, and other harnesses rather than being
tied to one tool. During the transition many people are still on Claude Code, so
the move has to keep both working. Two steps:

1. `git mv CLAUDE.md AGENTS.md` — the real content lives here from now on.
2. Replace `CLAUDE.md` with a one-line stub containing exactly `@AGENTS.md`.

That stub is what makes the transition safe in both directions:

- **phi** prefers `AGENTS.md` and reads it directly, ignoring the stub entirely.
- **Claude Code** reads `CLAUDE.md`, and `@AGENTS.md` is its *import* directive,
  so it pulls in the same content.

One file is authoritative, the other is a pointer — never two copies to drift.
Convert **opportunistically**, when you are already touching a repo's context
file; a standalone mass-migration sweep is not wanted.

### Rules that keep it safe

- **Never let both files hold real content.** phi reads only the first match per
  directory and gives no warning, so a substantive `CLAUDE.md` beside an
  `AGENTS.md` is silently dead under phi while Claude Code still reads it — they
  drift apart invisibly. This is exactly the failure mode the stub prevents.
- **Use the `@AGENTS.md` import form, not a markdown link.** A link like
  `[AGENTS.md](AGENTS.md)` is only a suggestion an agent may follow; `@` is an
  actual import. Both are readable, only one is reliable.
- **`@` imports are Claude-Code-only.** phi has no import directive: it loads the
  one file it picks and stops. So never put real content behind an `@` import in
  a file phi is meant to read — an `AGENTS.md` that `@`-imports fragments loses
  them under phi.
- **Global instructions are separate**, and already correctly named: phi uses
  `~/.pi/agent/AGENTS.md`, Claude Code uses `~/.claude/CLAUDE.md`. Port that file
  once per machine; it is unaffected by the per-repo migration.

## 2. Skills — must be wired explicitly

phi auto-discovers skills from a fixed set of locations (the upstream
[Skills docs](https://pi.dev/docs/latest) are the reference), but
**`.claude/skills/` is not one of them.** A repo whose skills live under `.claude/skills/` will show
zero project skills in phi until you either move them or point phi at them.

The low-friction option — keep the files where they are and add a project
`.pi/settings.json` that references the directory:

```json
{
  "skills": ["../.claude/skills"]
}
```

Paths in `.pi/settings.json` resolve relative to `.pi`, so `../.claude/skills`
reaches a repo-root `.claude/skills/`. phi loads it once you **trust the folder**
(`/trust`, or the startup prompt — `defaultProjectTrust` gates non-interactive
runs). This keeps one copy of each skill working under both harnesses during a
transition.

Global Claude Code skills port the same way, in `~/.pi/agent/settings.json`:

```json
{
  "skills": ["~/.claude/skills", "~/.codex/skills"]
}
```

Longer term, skills that are genuinely phi-first belong in `.pi/skills/` (or a
[hub bundle](hub-sharing.md) if they're shared), but referencing the existing
directory is the correct first move — it avoids a fork-and-drift copy.

## 3. Accumulated knowledge ("memory") — native port

phi now has the same mechanism Claude Code uses: it auto-loads
`~/.pi/agent/memory/<encoded-cwd>/MEMORY.md` as an index in the system prompt at
session start, and the one-fact-per-file details it points at are read on demand
by the agent's own read tool. The encoded-cwd path uses the same `--path-encoding`
sessions use, so each project gets its own memory dir.

To migrate the old tree: copy `~/.claude/projects/<claude-slug>/memory/*.md`
into the phi memory dir for that project (`/memory path` prints the exact
directory), keeping `MEMORY.md` as the always-loaded index and the detail files
alongside it. From then on phi maintains and reads them the same way Claude Code
did — no rewrite, just a re-home.

### Shareable knowledge — reference skills

Memory is per-project and machine-local. For durable knowledge you want to
*share* across the team, phi skills give the same progressive-disclosure shape:
a skill's `description` is always in the system prompt; its full `SKILL.md` (and
any `references/` files) load only when the agent judges them relevant. That
progressive disclosure *is* the "look it up when needed" mechanism.

So the recommended shape for durable *shareable* project knowledge on phi:

- Put each knowledge domain in a **reference skill** — a `SKILL.md` whose
  `description` names precisely when to read it ("deploy-pipeline failure
  patterns", "per-app gotchas for X"), with the detail in the skill body or
  `references/*.md`. The agent loads it on match, not every turn.
- Keep the bodies **maintained in place** — update the skill when a fact
  changes, the same discipline the old `MEMORY.md` tree used. One source of
  truth, no stale second copy.
- For a handful of always-true facts, a short list in the project `AGENTS.md`
  (always loaded) is fine — reserve it for what must be in context every turn,
  and push everything conditional into reference skills.

When a memory fact turns out to be broadly useful rather than project-local,
promote it out of the memory dir into a reference skill: the detail file becomes
`references/<topic>.md` under a `SKILL.md` whose `description` names when to read
it. That is the shareable counterpart to the per-project memory port above.

## 4. MCP servers — separate wiring

MCP servers are configured in `~/.pi/agent/mcp.json`, not `.claude`'s MCP
config. Port each server there; secrets come from the environment, never
inline. The team pattern: `~/.pi/agent/phi-env-gen.sh` materializes the `op://`
references in `phi.env.op` into a chmod-600 `~/.pi/agent/phi.env`, and
`~/.zprofile` sources it, so every login shell (a terminal, Forca's `zsh -l`,
P3's startup shell) has the variables before phi starts.
A bridged server's tools are withheld until searched — that's expected phi
behavior, not a mis-port.

**Watch the auth model, not just the URL.** Re-wiring a server to a different
implementation can silently change *who the agent acts as*. Slack is the
cautionary example: Claude Code used Slack's first-party hosted MCP over OAuth,
so messages were attributed to the human. A port to the (now upstream-deprecated)
`@modelcontextprotocol/server-slack` with a **bot** token still "worked" — but
every message posted as the *app*, not the person, because a bot token cannot
post as a human by design. Same tool names, same success responses, different
identity on the message. When porting a server that writes anywhere visible,
check the identity it authenticates as (`auth.test` or the equivalent) before
trusting it.

Two practical corollaries:

- **Keep both paths when both are wanted.** Human-driven sessions should post as
  you (user token / OAuth); autonomous agents should post as a bot. Two entries,
  one `disabled`, beats flip-flopping one.
- **New env vars need a full relaunch, not a reload.** Secrets are read from the
  environment at launch (re-run `phi-env-gen.sh` after a rotation, then open a
  fresh login shell); a `/reload` does not re-exec phi, so a token added
  mid-session is absent and the server is dropped at load. `phi mcp status`
  shows this as `config error: missing $VAR`. Quit and relaunch.

## The one-glance checklist

| From Claude Code | phi equivalent | Auto-loaded? |
|---|---|---|
| Global `~/.claude/CLAUDE.md` | `~/.pi/agent/AGENTS.md` | Yes |
| Project `CLAUDE.md` | Works unchanged; migrate to `AGENTS.md` + `@AGENTS.md` stub when convenient | Yes — **one** per directory (`AGENTS.md` shadows `CLAUDE.md`), walking up from `cwd` |
| Project `.claude/skills/` | Reference from `.pi/settings.json` `skills` | Only after trust |
| Global `~/.claude/skills/` | `~/.pi/agent/settings.json` `skills` | Yes |
| `.claude/agent-memory/` tree | phi memory dir (`/memory path`) — index auto-loaded; or reference skills for curated shareable knowledge | Index yes; bodies on demand |
| Claude Code MCP config | `~/.pi/agent/mcp.json` | Tools load on demand — re-check the auth identity |
| `/fast` (Anthropic fast mode on Opus) | `/fast` — same API feature, session-scoped; `--service-tier fast` for always-on. See [Service tiers](service-tiers.md#anthropic-fast-mode) | n/a |
