# Inline Display

`inline_display` lets the agent paint a frame directly into the session transcript: a chart, a table, a dashboard, a timeline, a status board, or the colored output of an existing CLI. The frame stays in the transcript like any tool result, and the agent can also hand your terminal to a small interactive app until you quit it.

Frames come from one of four sources:

- an expo/exact **Contract** terminal app, rendered once by the `exact-terminal` host at your terminal's width;
- a `.contract` file, or a file of pre-rendered ANSI text;
- a shell command whose colored stdout is the frame;
- ANSI text the agent wrote itself.

## When it is available

The tool is offered only when all of these hold:

| Condition | Why |
|-----------|-----|
| `PI_TUI_MODE=1` (or `true`, `on`, `yes`) | Only phi's own terminal UI paints frames. Embedding hosts (P3 Code, RPC clients) do not. |
| The session is not a nested subagent (`PI_SUBAGENT_ID` unset) | Nobody watches a subagent's transcript. |
| `PHI_INLINE_DISPLAY` is not `0`, `false`, `off` or `no` | Opt-out for terminal users who do not want it. |

When the tool is not offered, frames already stored in a session still render: a session resumed without `PI_TUI_MODE` paints them the same way.

One exception to the terminal-mode rule: a headless session that phi remote started or resumed for a phone that shows inline displays (`PHI_REMOTE_INLINE=1`, set by the hub) offers the tool too. Its frames are for the phone: laid out 56 columns wide by default, at most 100 wide, and `interactive: true` runs the app for the phone only (see [phi remote](#phi-remote)).

## Installing `exact-terminal`

The `ansi`, `command` and plain-file modes need nothing else. Contract apps need `exact-terminal`, which phi looks for in this order:

1. `$PHI_EXACT_TERMINAL` (an explicit path; if it is not an executable file the call fails rather than falling through);
2. `~/.pi/agent/inline-display/bin/exact-terminal` (the agent directory; `PI_CODING_AGENT_DIR` moves it);
3. `exact-terminal` on `PATH`.

The `inline-display` skill (phi hub bundle `farce/inline-display`) installs it to the second location with its `scripts/install-exact-terminal.sh`. The same skill carries the Contract cheat sheet and templates (`examples/*.contract`) the agent loads before writing a Contract.

## Parameters

Exactly one of `source`, `path`, `command` or `ansi` is required.

| Parameter | Meaning |
|-----------|---------|
| `source` | Contract source of an exact terminal entry: `routes nav`, `home "/"`, and one root `component`. Written to a temporary `app.contract` (imports resolve relative to it) and rendered with `exact-terminal --print --color=always`. |
| `path` | A `.contract` file (rendered like `source`), or any other file read as pre-rendered ANSI text (`.ans`, `.txt`, ...). Relative to the session's working directory. |
| `command` | Run in phi's shell (the `shellPath` and `shellCommandPrefix` settings apply) in the working directory, with `COLUMNS` set to the layout width, `FORCE_COLOR=1`, `CLICOLOR_FORCE=1`, and `TERM` kept (or `xterm-256color`). Its stdout is the frame. |
| `ansi` | Pre-rendered text with SGR color sequences. |
| `title` | Short caption shown in the tool header. |
| `columns` | Layout width, 20 to 240. Default: your terminal's width minus 4. |
| `location` | Contract only: the launch location, such as `/active`. |
| `interactive` | Contract only: hand your terminal to the app full screen until you quit it. |
| `timeoutSeconds` | Render timeout. Default 10 s for Contract apps, 30 s for commands. |

## Examples

A status board built from data the agent already gathered:

```json
{
  "title": "Deploys",
  "source": "routes nav\n  home \"/\"\n\ncomponent Deploys\n  view\n    column color=\"transparent\" padding=\"0 1ch\"\n      text \"Deploys, last 24h\" font-weight=700\n      column border=\"1px solid #5f87af\" border-radius=4 padding=\"0 1ch\" width=\"36ch\"\n        row gap=\"2ch\"\n          text \"api\" min-width=\"10ch\"\n          text \"healthy\" color=\"#82c29a\"\n        row gap=\"2ch\"\n          text \"worker\" min-width=\"10ch\"\n          text \"degraded\" color=\"#e5c07b\""
}
```

renders as (colors omitted):

```text
 ▣ inline_display Deploys
  Deploys, last 24h
  ╭──────────────────────────────────────╮
  │ api         healthy                  │
  │ worker      degraded                 │
  ╰──────────────────────────────────────╯
```

The colored output of an existing tool:

```json
{ "command": "git log --graph --oneline --color=always -15", "title": "Recent history" }
```

An app the user wants to click through:

```json
{ "path": "tools/board.contract", "location": "/active", "interactive": true }
```

## What the agent gets back

The result the model reads starts with one line such as `Shown inline to the user (11 rows × 76 cols, laid out at 76 columns).`, followed by any notes (the frame was cut to 300 rows, color codes were repaired, the app timed out before it settled, the interactive session has ended) and then the frame as plain text. The agent uses it to check the layout and fix clipping or misaligned columns in another call. The plain frame is capped at 12 KB.

Failures are error results: a Contract compile error comes back verbatim from `exact-terminal` (`source:6:12 [syntax-refused-idiom] ...`, with a message that says how to fix it), and so do a missing binary, a command that fails with no output, and output with nothing visible in it.

**Too wide is not shown.** A frame wider than the transcript (the terminal width minus the block's left pad) is refused instead of painted with its right edge cut off: the user sees one quiet line, `nothing was shown — the frame is 115 columns wide and the user's terminal fits 103.`, and the agent gets the widest row and how to fix it, then re-renders. A torn first frame followed by a good second one was the common failure before this.

**Missing ESC bytes are repaired.** Models writing `ansi` by hand often lose the ESC control character, so `[1mTitle[0m` would paint the codes as literal text (and widen every row). For `ansi`, file and command frames that contain no real ESC at all, phi restores bare `[…m` codes (when there are at least two and one is a reset) and textual spellings followed by `[` (`\x1b`, `\u001b`, `\033`, `\e`, `^[`), and tells the agent in a note. Contract output is never touched. A command that exits non-zero but prints to stdout is still shown, with a note.

The Contract host has no data module, so a Contract cannot read files or the network at run time: the agent bakes the data into `state` initializers. The host also assumes a dark terminal (`light-dark(a, b)` picks `b`, text without a color is pure white), so templates set `color="transparent"` on the root to use the terminal's own foreground.

## How frames are painted

- Rows are painted as they are and never word-wrapped, because wrapping would tear box drawings apart. A frame that is too wide is refused when the tool runs (see above); if the terminal is narrowed later, rows are cut at the right edge and a dim caption says so.
- The frame is the result, so it shows in every [tool display](tool-display.md) mode, `minimal` included. While collapsed, frames longer than 60 rows show the first 60 and an expand hint; `ctrl+o` shows the rest.
- The tool draws its own block (`renderShell: "self"`): the one-line header keeps the tool block background, the frame keeps its own colors.
- Up to 300 rows and 64 KB of the sanitized frame are stored in the tool result's `details` (`ansi`, `rows`, `cols`, `title`, `mode`, `interactive`, `truncated`, and for phi remote `frames` and `frameMs`), so resumed sessions paint it again.

## phi remote

The phi iPhone app shows stored frames as terminal blocks (`TranscriptItem.inline`, see [remote protocol](remote-protocol.md#inline-displays-v1-addition)). While a hub that streams live displays is connected:

- `interactive: true` runs the app on a pseudo-terminal (the system `script` utility, macOS and Linux) instead of attaching it to your terminal directly. Your terminal still shows the app and takes its keys; the phone gets the same screen, up to 10 frames a second, and can type into it. Without a hub, or without `script`, the handoff works as described under Safety.
- In a phone-only session, `interactive: true` runs the app at the phone's size (56×28 to start; the phone may resize it) until the user quits it from the phone, for at most 30 minutes. With no phone connected it shows the static frame and says so.
- An animated Contract (one with `every(ms, action)`) is run on a pseudo-terminal for up to 3 s after the static frame to capture up to 24 frames (`details.frames`, `details.frameMs`), which the phone plays in a loop. Your terminal keeps painting the first frame.

## Safety

**Sanitizing.** A frame comes from an arbitrary program and is painted inside phi's own screen, so it keeps exactly two kinds of escape sequences: SGR (colors and text attributes) and OSC 8 hyperlinks. Everything else is stripped: cursor movement, erase and scroll sequences, mode switches such as the alternate screen or mouse reporting, window titles, DCS and APC strings (sixel and kitty graphics), bells and other control characters. Tabs become spaces, a bare carriage return keeps the text written last on its line (progress bars), a backspace erases the character before it, and colors that span a newline are re-opened on the next row.

**Processes.** Renders and commands run in their own process group with a timeout; the timeout, an abort (`Escape`), or phi shutting down kills the whole group. Output beyond 1 MB is dropped. The temporary directory for `source` (`$TMPDIR/phi-inline-display/<tool call id>/`) is removed after every call.

**Interactive handoff.** With `interactive: true` phi first renders the static frame, so a Contract that does not compile fails before your terminal changes hands. It then stops its TUI (raw mode off, input released), runs `exact-terminal` with your terminal attached, and waits. Quit the app with `Ctrl+C`; phi ignores `SIGINT` meanwhile, so it survives the keypress. When the app exits, phi restores and fully redraws its TUI, and the transcript keeps the static frame. Aborting the turn sends the app `SIGTERM`, then `SIGKILL` after 2 s. Without an interactive terminal (RPC, print mode, no TTY) the call shows the static frame and tells the agent why.

## For extension authors

The handoff is a general extension API: `ctx.ui.runInTerminal(run)` stops the TUI, awaits `run()`, then restores and redraws the TUI, the way the external editor does. Handoffs are serialized, and each emits `ui_prompt_start`/`ui_prompt_end` with kind `custom` and title `terminal`. Only the interactive terminal UI provides it; in RPC, JSON and print modes it is `undefined`, so check before calling. See [Extensions](extensions.md#ctxuiruninterminal).

```typescript
if (ctx.ui.runInTerminal) {
  const code = await ctx.ui.runInTerminal(
    () =>
      new Promise<number | null>((resolve) => {
        spawn("htop", [], { stdio: "inherit" }).once("exit", resolve);
      }),
  );
}
```
