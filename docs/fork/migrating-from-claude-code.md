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

phi loads context files at startup from the directory tree, and it reads **both
`AGENTS.md` and `CLAUDE.md`** (global `~/.pi/agent/AGENTS.md`, then every
`AGENTS.md` / `CLAUDE.md` from the repo root down to `cwd`). So an existing
project `CLAUDE.md` is picked up with no change.

- Global instructions live in `~/.pi/agent/AGENTS.md`, not `~/.claude/CLAUDE.md`
  — port that file once, per machine.
- A project `CLAUDE.md` keeps working as-is. If you rename it to `AGENTS.md`,
  keep only one to avoid drift.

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

## The one-glance checklist

| From Claude Code | phi equivalent | Auto-loaded? |
|---|---|---|
| Global `~/.claude/CLAUDE.md` | `~/.pi/agent/AGENTS.md` | Yes |
| Project `CLAUDE.md` | Same file (or `AGENTS.md`) | Yes, up the tree |
| Project `.claude/skills/` | Reference from `.pi/settings.json` `skills` | Only after trust |
| Global `~/.claude/skills/` | `~/.pi/agent/settings.json` `skills` | Yes |
| `.claude/agent-memory/` tree | Reference skills (`SKILL.md` + `references/`) | Description always; body on match |
| Claude Code MCP config | `~/.pi/agent/mcp.json` | Tools load on demand |
