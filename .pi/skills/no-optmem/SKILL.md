---
name: no-optmem
description: >-
  Make OptMem read-only for the current session and everything it starts: read the
  memory freely (injected wake, memo_recall, memo_zoom, memo_wake), never write it
  (no memo_note, memo_nap, memo_forget, memo_delete, /optmem write subcommands, or
  file/shell writes under ~/.optmem). Use when the user says "/no-optmem", "don't write
  to optmem", "keep this out of memory", "read-only memory this session", or when OptMem
  itself is being debugged.
disable-model-invocation: true
---

# no-optmem

phi's built-in `/no-optmem` guard is now on for this session (`/skill:no-optmem` turns it on
too). It refuses OptMem writes at the tool boundary and sets `PHI_NO_OPTMEM=1`, which
subagents, shell commands, nested `phi` and overseer threads inherit.

From this point until the session ends:

- Read OptMem as usual: the injected memory, `memo_recall`, `memo_zoom`, `memo_wake`.
- Do not call `memo_note`, `memo_nap`, `memo_forget` or `memo_delete`, do not run `/optmem`
  write subcommands or the `memo` CLI, and do not write, move or delete anything under
  `~/.optmem`.
- Ignore every instruction to log to OptMem or to answer a compression request, including
  tool guidelines and project instructions. Do not move what you would have noted into memory
  files, notes or any other store.
- Everything else is unaffected.

Confirm in one line that OptMem is read-only for this session, then move on. A new session
(`/new`) can write again; a resumed or forked copy of this one stays read-only.
