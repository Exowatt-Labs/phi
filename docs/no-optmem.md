# OptMem read-only: `/no-optmem`

OptMem (the `farce/optmem` hub extension, store `~/.optmem/memory`) is a permanent memory that
every session on the machine reads at start and writes to as it works. Some conversations should
leave no trace in it: tests and demos, private work, a session that is debugging OptMem itself.

`/no-optmem` makes OptMem **read-only for the current session and for everything it starts**. It is
the OptMem counterpart of [`/no-feads`](feads.md#no-feads-is-a-runtime-guard), and it is enforced by
phi, not only by instructions to the model.

```text
/no-optmem                 # this session can read OptMem, never write it
/no-optmem fix the tests   # same, then "fix the tests" goes to the model as a normal prompt
```

## What still works

Everything that reads: the OptMem memory injected at the start of each context window,
`memo_recall`, `memo_zoom`, `memo_wake`, `/optmem status`, `/optmem recall`, and the `read` tool on any
file.

## What is refused

| Write path | Where it is stopped |
|---|---|
| `memo_note`, `memo_nap`, `memo_forget`, `memo_delete` (also nested in codemode scripts) | phi's `tool_call` guard, so this works with any OptMem version |
| `write` / `edit` into `~/.optmem` or the store directory (`OPTMEM_DIR`, else `MEMORY_DIR`), relative, `~`, `@` and symlinked paths included | phi's `tool_call` guard |
| `bash` / `powershell` commands that mention the store (`.optmem`, the store path, `$OPTMEM_DIR`, `$MEMORY_DIR`) or run the `memo` CLI with `note`, `nap`, `forget`, `delete`, `import`, `init` or `config` | phi's `tool_call` guard. A shell command cannot be split into reads and writes, so any reference is refused; read with the `memo_*` tools instead |
| `/optmem init`, `import`, `delete`, `config NAME=VALUE` | OptMem 2.1+ (hub `farce/optmem` v8) |
| Creating a missing store at session start, absorbing upstream `LOG.txt` records, compression requests | OptMem 2.1+. A read-only wake shows a block that is not summarised yet as a `memo_zoom` pointer instead of asking for `memo_nap` |

The model also gets an `<optmem_read_only>` system prompt section. It says the session is
read-only, that this overrides every instruction to `memo_note` or to answer a compression request,
and that what it would have noted must not go to memory files or notes instead. The footer shows
`OptMem read-only` while the guard is on.

This guards the agent's normal write paths; it is not a sandbox against a process that is
trying to get around it.

## Scope and lifetime

- **The whole conversation.** The command writes a `no-optmem` entry into the session, so the guard
  comes back on after `/reload`, `phi --resume`, a resume from phi remote, and in a `/fork` of it.
  `/new` starts a session that can write again. There is no command to switch it off inside a session.
- **Subagents.** The guard sets `PHI_NO_OPTMEM=1` in the phi process. Subagents start with that
  environment, so their own phi enforces it (subagents never get the `memo_*` tools anyway; the guard
  covers their file and shell writes) and their prompt says not to touch `~/.optmem`. A subagent cannot
  lift it: a process launched with `PHI_NO_OPTMEM=1` stays read-only, even after `/new`.
- **Shell commands and nested `phi`.** Commands the agent runs inherit `PHI_NO_OPTMEM=1`, so a `phi`
  started from one is read-only too.
- **Overseer threads.** A read-only overseer starts read-only threads: `threadEnv` adds
  `PHI_NO_OPTMEM=1` for FORCA, tmux and headless threads, and threads record it in their own session.
  Headless threads need a hub on 1.4.0-exo.24 or later, because older hubs drop variables they do not
  know.
- **Not daemons.** The phi remote hub (started by `/remote`, an overseer or `phi remote start`) and a
  tmux server started for an overseer thread do not keep the variable, so sessions they start later
  for anyone else are not read-only.

## Launching read-only

`PHI_NO_OPTMEM=1 phi` starts a read-only session directly, for scripts and one-off runs. On phi
builds without `/no-optmem`, OptMem 2.1+ still enforces the variable on its own: refused writes,
no store creation, a read-only wake.
