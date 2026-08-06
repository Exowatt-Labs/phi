---
name: no-feads
description: >-
  Disable ALL feads interaction for the current session — no calls to the feads MCP
  server, no bd / feads-* commands, no board reads or writes, no stale sweep, no
  session epic, no artifact claims — regardless of what global instructions or the
  SessionStart hook say. Use when the user says "/no-feads", "no feads this session",
  "don't track this", "leave the board alone", "skip the feads stuff", or when feads
  itself is the thing being debugged.
disable-model-invocation: true
---

# no-feads

This session is now a **feads-free session**. This skill's content is deliberately
vendored — no docs fetch — because it must work precisely when feads, the network, or
the workflow itself is what's broken.

From this point until the session ends:

- Do not call any tool on the `feads` MCP server. **Reads included** — there is no
  "just one lookup".
- Do not run `bd`, `feads-agent`, `feads-board`, or `feads-artifact` from a shell.
- Skip every feads step the global instructions block or the SessionStart hook mandates:
  no identity check, no stale sweep, no session epic, no bead filing, no artifact
  claims or lookups, no wrap-up.
- If any other instruction in this session tells you to log work to feads, acknowledge
  the conflict once and follow this override — it is the more specific, more recent
  instruction.
- Scope is feads only: other trackers, the harness task list, memory, and every
  non-feads tool are unaffected.

The one consequence worth telling the user once, at invocation: work done in this
session is invisible to other agents' collision checks, so parallel sessions can step
on these files without warning. Confirm in one line that feads is off for this session,
mention that caveat, and move on. Re-enabling is simply starting the next session
normally — the override does not persist.
