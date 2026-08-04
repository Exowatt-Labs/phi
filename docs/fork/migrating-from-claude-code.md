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

**`CLAUDE.md` is the Exowatt convention for project instructions** — 45 of our 46
repos already use it, and phi reads it natively, so there is nothing to rename.
Don't add an `AGENTS.md` beside an existing `CLAUDE.md`: because `AGENTS.md`
wins, doing so silently orphans the `CLAUDE.md` under phi while Claude Code
keeps reading it, and the two drift apart with no warning from either tool.

- Global instructions live in `~/.pi/agent/AGENTS.md`, not `~/.claude/CLAUDE.md`
  — port that file once, per machine. (The global file is phi-owned, so it uses
  phi's name; the per-project convention is separate.)
- A project `CLAUDE.md` keeps working as-is. Keep **one** context file per
  directory whichever name you choose.
- Note `@other-file.md` imports are a **Claude Code** feature. phi has no import
  directive: it loads the one file it picks and stops. A `CLAUDE.md` containing
  only `@AGENTS.md` is therefore harmless under phi (it reads `AGENTS.md`
  directly), but a `CLAUDE.md` that imports *several* fragments will lose them.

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

## 3. Accumulated knowledge ("memory") — no port; use reference skills

Claude Code's bespoke agent-memory conventions (an `.claude/agent-memory/` tree
with an always-loaded `MEMORY.md` index and on-demand detail files) have **no
phi equivalent that reads them automatically.** The files are still valuable —
they're often the only record of why an app broke and how it was fixed — but
phi will never open them on its own.

The good news: the pattern those files use (a small always-loaded index that
points at detail files read only when relevant) is **exactly what phi skills do
natively.** A skill's `description` is always in the system prompt; its full
`SKILL.md` (and any `references/` files) load only when the agent judges them
relevant. That progressive disclosure *is* the "look it up when needed"
mechanism — you do not need to build one.

So the recommended shape for durable project knowledge on phi:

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

Migrating the old tree is therefore a re-home, not a rewrite: an
`.claude/agent-memory/<topic>.md` becomes `references/<topic>.md` under a
reference skill (or its own skill), and the `MEMORY.md` index becomes the set of
skill descriptions.

## 4. MCP servers — separate wiring

MCP servers are configured in `~/.pi/agent/mcp.json`, not `.claude`'s MCP
config. Port each server there; secrets come from the environment (see the
launch-secrets pattern in the fork's `phi-op.sh` convention), never inline.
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
- **New env vars need a full relaunch, not a reload.** Secrets are injected at
  launch (`op run` / `phi-op.sh`); a `/reload` does not re-exec phi, so a token
  added mid-session is absent and the server is dropped for bad auth. Quit and
  relaunch.

## The one-glance checklist

| From Claude Code | phi equivalent | Auto-loaded? |
|---|---|---|
| Global `~/.claude/CLAUDE.md` | `~/.pi/agent/AGENTS.md` | Yes |
| Project `CLAUDE.md` | Same file — the Exowatt default | Yes — **one** per directory (`AGENTS.md` shadows it), walking up from `cwd` |
| Project `.claude/skills/` | Reference from `.pi/settings.json` `skills` | Only after trust |
| Global `~/.claude/skills/` | `~/.pi/agent/settings.json` `skills` | Yes |
| `.claude/agent-memory/` tree | Reference skills (`SKILL.md` + `references/`) | Description always; body on match |
| Claude Code MCP config | `~/.pi/agent/mcp.json` | Tools load on demand — re-check the auth identity |
