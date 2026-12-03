# Questionnaire

`questionnaire` lets the agent ask you several questions at once in a form that takes the editor's place. You check your answers, move between questions, review, and finish; the agent gets every answer back in one tool result.

```
──────────────────────────────────────────────────────────────────────────
 Release plan                                                        1 of 3
  □ Strategy  □ Checks  □ Notes  ✓ Finish

 Which rollout strategy should we use for this release?
 Pick one

 › 1 ○ Canary (recommended)
       Ship to a small slice of users first, then widen if metrics stay healthy
   2 ○ Big bang
       Release to everyone at once; fastest but highest risk
   3 ○ Other…

 ↑↓ move  enter pick  1-9 quick pick  tab skip  esc cancel
──────────────────────────────────────────────────────────────────────────
```

The agent decides the answer options for each question:

- **Pick one** (radio dots `○ ●`): picking an option moves on to the next unanswered question.
- **Check all that apply** (`multiSelect`, boxes `□ ■`): space toggles, enter moves on.
- **Other…**: every list has a row you can type your own answer into, unless the agent turns it off (`allowOther: false`).
- **Free text**: a question without options is a text field.

After the last question the form shows a review tab with every answer. Enter finishes; a digit jumps back to that question. A single question finishes as soon as it is answered.

## Keys

| Key | Action |
|-----|--------|
| `↑` `↓` (or `k` `j`) | Move between options |
| `1`-`9` | Pick that option (pick one) or toggle it (check all that apply); on the review tab, open that question |
| `space` | Check or toggle the option under the cursor |
| `enter` | Pick and move on; save typed text; on the review tab, finish |
| `tab` / `shift+tab` (or `→` `←` outside a text field) | Next / previous question |
| `esc` | Leave the "Other…" field; otherwise close the form. With answers on it, press `esc` twice so a stray key does not discard them. |
| `ctrl+c` | Close the form at once |

Finishing with unanswered questions is allowed; the agent sees them as `(no answer)`. Closing the form early returns the answers given so far and tells the agent not to guess the rest.

## When it is available

Like [`inline_display`](inline-display.md), the tool and the `/questionnaire` command are offered only when all of these hold:

| Condition | Why |
|-----------|-----|
| `PI_TUI_MODE=1` (or `true`, `on`, `yes`) | The form is part of phi's own terminal UI. Embedding hosts (P3 Code, RPC clients) do not get it. |
| The session is not a nested subagent (`PI_SUBAGENT_ID` unset) | Nobody answers a subagent's form. |
| `PHI_QUESTIONNAIRE` is not `0`, `false`, `off` or `no` | Opt-out for terminal users who do not want it. |

One more case: a headless session started from the [phi remote](remote.md) iPhone app (`PHI_REMOTE_SPAWN_ID` set, not an overseer's thread) offers the tool too, and its form opens on the phone only.

If the session runs without the terminal UI anyway (print or RPC mode, not started from the phone), the call fails with a message telling the agent to ask in its reply instead. Answers already stored in a session render in the transcript either way.

## On your phone (phi remote)

With [phi remote](remote.md) connected, an open form is on the phone as well: a "needs your answer" push, then the same questions as a native sheet in the app (radio buttons, check boxes, "Other…" and free-text fields, a review step). Answer in either place; the first answer wins and closes the form on the other side. Cancel on the phone works like `esc` in the form, keeping the answers given so far. The agent receives exactly the result it would get from the terminal.

Extension dialogs (`ctx.ui.select`, `confirm`, `input`) reach the phone the same way. The wire format is in [the phi remote protocol](remote-protocol.md#questions-v1-addition).

## `/questionnaire`

`/questionnaire` asks the agent to put every open question it has into one form. `/questionnaire <topic>` scopes it, e.g. `/questionnaire the deploy plan`. While the agent is working, the request is queued as a follow-up.

## Parameters

| Parameter | Meaning |
|-----------|---------|
| `questions` | 1-30 questions, shown in order. |
| `questions[].question` | The question, one sentence. |
| `questions[].header` | 1-2 word tab label (default `Q1`, `Q2`, ...). |
| `questions[].options` | Answer choices: `{ label, description? }`, up to 30. Omit for a free-text question. |
| `questions[].multiSelect` | Let the user check several options (default: pick exactly one). |
| `questions[].allowOther` | Offer the "Other…" row (default `true`). |
| `title` | Short heading for the form. |

The tool forgives common slips before validation: options as plain strings, a question as a plain string, `questions` sent as a JSON string, and aliases such as `prompt`, `label`, `choices` and `multiple`.

## Result

The model receives one block of text:

```
The user answered the questionnaire.

1. Strategy: Which rollout strategy should we use for this release?
   → Canary (recommended)
2. Checks: Which pre-release checks should gate the release? (several allowed)
   → Unit tests; Integration tests; typed: soak test overnight
3. Notes: Any constraints or deadlines?
   → Ship before Friday
```

The transcript shows one line per question (`✓ Strategy  Canary (recommended)`), stored in the result's `details`, so a resumed session shows the same answers.
