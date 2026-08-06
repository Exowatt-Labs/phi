# Memory — persistent project knowledge

phi's memory gives the agent a small, durable notebook for each project. It is for
knowledge learned while working with you that should still matter in a later session:
preferences, corrections, non-obvious gotchas, and useful external references. The
agent maintains it using the same read, write, and edit tools it already has; there is
no separate memory tool to configure.

## Quickstart

You do not need to create a file or learn a format first. Just tell phi something
worth retaining:

> Remember that this repository uses tabs, and always run the linter before committing.

In the next session started from the same directory, phi already knows that fact. Use
`/memory` to inspect the entry count and storage path, or `/memory reload` if you want
newly written memories to be visible during the current session.

Memory is enabled by default. It is a good fit for project knowledge that accumulates
through collaboration, but not for facts that can be reconstructed from the repository
or git history, temporary task notes, or secrets.

## What gets remembered

Memory is a directory of small Markdown files, normally one durable fact per file, plus
an index. Only the index is loaded into the system prompt at session start; detail files
are read when the agent needs them. This progressive disclosure keeps the agent aware
of its relevant knowledge without putting every detail into every prompt.

Typical entries include:

- a durable preference, such as "always run the linter before committing";
- a correction, such as "this codebase uses tabs, not spaces";
- a project gotcha, such as a required environment variable for a test suite; and
- an external reference, such as a runbook URL, ticket, or design document.

## Where memory lives

Memory is stored below the agent directory. The project directory is encoded from the
working directory: each path separator becomes `-`, and the complete encoded path is
wrapped in `--`.

For example, a session started in `/Users/alex/projects/widget` uses:

```text
~/.pi/agent/memory/--Users-alex-projects-widget--/
```

A typical memory directory looks like this:

```text
~/.pi/agent/memory/--Users-alex-projects-widget--/
├── MEMORY.md                 # the index; injected at session start
├── prefers-tabs.md          # one durable fact
├── test-suite-gotcha.md      # another fact
└── deployment-runbook.md     # an external reference
```

The exact path for the current project is available from `/memory path`.

## File format

`MEMORY.md` is the index. Each other `<slug>.md` file contains one fact and YAML
frontmatter:

```markdown
---
name: test-suite-gotcha
description: The integration suite hangs unless FOO=1 is exported.
type: project
---

The integration tests spawn a broker that blocks on `FOO`. Without `FOO=1` in the
environment, `npm test` hangs at the first integration case with no error.

**Why:** discovered after a 20-minute hang that looked like a deadlock.
**How to apply:** export `FOO=1` before running any integration test.

Related: [[deployment-runbook]]
```

The frontmatter fields are:

| Field | Meaning |
| --- | --- |
| `name` | The memory's slug; it matches the filename without `.md`. |
| `description` | A one-line summary that becomes the entry's hook in the index. |
| `type` | One of `user`, `feedback`, `project`, or `reference`. |

The types distinguish durable user preferences (`user`), corrections and feedback
received from the user (`feedback`), project-specific knowledge (`project`), and
pointers to external material (`reference`). `feedback` and `project` memories should
also include `Why:` and `How to apply:` lines so the context and next action survive
with the fact. Use `[[memory-name]]` to link related memory files by their `name`.

## The index contract

`MEMORY.md` is the only file automatically injected into the system prompt. It lists
one concise line per memory and points to the detail file:

```markdown
# Memory

- [Prefers tabs](prefers-tabs.md) — this codebase uses tabs, not spaces
- [Test suite gotcha](test-suite-gotcha.md) — hangs unless FOO=1 is set
- [Deployment runbook](deployment-runbook.md) — steps + link for production deploys
```

Three rules matter when maintaining the index:

- **It is a session-start snapshot.** The index is injected once at session start and
  stays byte-identical across the turn sequence. Detail files are never automatically
  injected; phi reads them on demand. The stable prefix also keeps prompt caching
  effective.
- **It has an 8 KiB cap.** The injected index is limited to 8192 bytes. If it is too
  large, phi truncates it on a line boundary and appends a note telling the agent to
  compact it.
- **It should be compacted.** As the index approaches the cap, merge overlapping
  entries, remove stale ones, and keep each hook short. Update or delete existing
  entries rather than appending duplicates.

## `/memory` commands

| Invocation | Behavior |
| --- | --- |
| `/memory` | Show the entry count and memory directory path. |
| `/memory path` | Print the memory directory path. |
| `/memory reload` | Re-read `MEMORY.md` and refresh the injected index during this session. |

Use `/memory reload` when the agent has written a memory and you want the current
session to use the updated index. Otherwise, the normal session-start snapshot is
intentional and will be refreshed the next time you start phi in the project.

## Disabling memory

Memory is on by default. Disable it for a run with the flag or either environment
variable:

```bash
phi --no-memory
PHI_MEMORY=0 phi
PI_MEMORY=0 phi
```

`PHI_MEMORY` is phi's name; `PI_MEMORY` remains a supported alias. Both variables
accept `0` or `false`. When memory is disabled, phi injects no index and does not
prompt the agent to save memories.

## Semantics and caveats

- **Session-start snapshot:** writes made during a session do not alter the injected
  index until the next session, unless you run `/memory reload`. This keeps the prompt
  prefix stable and cache-friendly.
- **Per-worktree keying:** memory is keyed by the current working directory, so each
  git worktree has its own memory directory. Two worktrees of the same repository do
  not share memory. Sharing by git common directory is possible future work, not the
  current behavior.
- **No secrets:** memory is plain text on disk and is injected into prompts. Never
  record tokens, credentials, or other secrets. The agent is instructed not to save
  them, but treat the directory like any other sensitive project data.
- **Subagents share the directory:** subagents running in the same working directory
  read and write the parent's memory directory. A memory written by a subagent can be
  visible to the next session in that project.
- **Not a scratchpad:** keep session-specific notes and facts derivable from source,
  configuration, or git history out of memory.

## Memory, `AGENTS.md`, and skills

Memory is one of three ways to give phi standing knowledge. Choose based on whether
the knowledge is global, shareable procedure, or accumulated project context:

| Mechanism | What it holds | Who maintains it |
| --- | --- | --- |
| `~/.pi/agent/AGENTS.md` | Always-true global facts and policies. | You, by hand. |
| Skills | Curated, shareable, task-specific procedures. | You or a hub author, by hand. |
| Memory | Accumulated per-project knowledge: corrections, preferences, and gotchas learned while working here. | The agent itself. |

Use `AGENTS.md` for facts that are true everywhere and should be explicit on every
turn. Use a skill when the knowledge is a reusable procedure worth sharing across
people and projects. Use memory for project knowledge discovered through work that is
not itself a reusable procedure. Memory is not a replacement for project
`AGENTS.md` instructions or skills, and it is machine-local rather than team-shared.

When a memory becomes broadly useful, promote it into a reference skill instead of
keeping two copies. The skill can put the detail in `SKILL.md` or a `references/` file
and describe when the agent should load it.

If you are moving an existing Claude Code project, see the [Claude Code migration
guide, §3 — accumulated knowledge](fork/migrating-from-claude-code.md#3-accumulated-knowledge-memory-native-port)
for the native memory port and guidance on turning shareable knowledge into skills.
