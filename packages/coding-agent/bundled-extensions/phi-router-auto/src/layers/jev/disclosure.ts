/**
 * The Jev egress disclosure (router:v7), shown by the /auto command (extensions/router-auto.ts) before `/auto on`. An
 * agreement records the version and a sha256 prefix of this exact text, so any change to it asks for consent again.
 *
 * Numbers from the code (turn-engine.ts askTurnWave / runTurn / runCompaction): every decision-point message is sent, last
 * params.v7.question.inputChars 8,000 chars, to Q-TIER and to the involves_code facet (floor scope involves_code), and with
 * the previous user message + the last assistant message's text blocks (v6PreviousExchange; last 4,000 chars each) to Q-REL
 * after the first message; the context Q-TIER input repickInput (task opening + current message, last 4,000 each) rides every
 * follow-up wave with a task in force (runTurn: switches.turnReassess, or a cold re-pick) and every compaction. Sub-agent
 * briefs: subagent-v7-live.ts askSubagentWave ({message: task text, first inputChars 8,000}, mintSubagentBrief). The coding
 * gate sends nothing on v7 arms (params.v7.switches.codingGateJev false). Opt-in params.v7.userChannel (absent from every
 * generated arm): a listed tool's successful returned text (the answer plus any question/options the tool echoes) is a
 * message (same wave and limits; later answers in a step: the follow-up wave). MCP tools are named mcp_<server>_<tool> by
 * mcp-bridge. v6-next (rollback): REAL_SESSION_TEXT_CHARS 30,000, SWEBENCH_STEP_LIMITS (windowChars 16,000, outputChars
 * 3,000) and the gate transcript SWEBENCH_LIMITS (public-state.ts tagSwebenchLiveTrajectory: 2,000 per item, 120,000 per
 * request).
 * v3 (user decision 2026-10-19): the redaction sentence names only what the redactor catches (src/layers/jev/redact.ts; the
 * claims are checked against the redactor in test/layers/jev/disclosure.test.ts); v2 agreements are asked again.
 * v4 (user decision 2026-10-20, phir retired): the same content, naming /auto instead of phir; v3 agreements are asked again.
 * v4 text amended 2026-10-22 (PR95 review): the guide pointer is its hosted URL (Phi's built-in copy ships no docs/); the
 * sha256 changes, so agreements to the earlier v4 text are asked again.
 */
import { createHash } from "node:crypto";

export const JEV_DISCLOSURE_VERSION = "v4";

/** The GitHub token prefix the text names, built so the source holds no token-like literal (the Phi hub refuses to publish a file containing one). */
const GITHUB_TOKEN_PREFIX = ["gh", "p_"].join("");

export const JEV_DISCLOSURE = `Jev disclosure (${JEV_DISCLOSURE_VERSION}, router:v7): with a key, router v7 (/auto) sends text to the hosted Jev service (TypeSafe) to pick
models; nothing else is sent:
  - each message you type (its last 8,000 characters), asked how hard the task is and whether it involves code;
    from the second message on, also your previous message and the assistant's last reply (its text, without
    tool calls; last 4,000 characters each), to tell a new task from a follow-up, and the current task's first
    message together with your current message (last 4,000 characters each), to rate the difficulty in context
    (the same pair is sent when it picks again after /compact);
  - when the agent starts sub-agents: the task text of each sub-agent brief (its first 8,000 characters);
  - only if your params list question tools in params.v7.userChannel (no shipped arm does; MCP tools are named
    mcp_<server>_<tool>): the text those tools return (your answer, which may include the question or options the
    tool echoes), sent exactly like a message you type.
  The safety gate does not send anything to Jev on router:v7. Redaction comes first: it removes API keys and
  tokens in common formats (sk-, ${GITHUB_TOKEN_PREFIX}, AWS, Slack, JWT, Bearer), private keys, email addresses, home paths, and
  secrets written as an assignment: quoted (password = "…"), an env line (DB_PASSWORD=…), or 8+ letters and
  digits (password: hunter22x). A password written in plain words, or a short or letters-only one, is not
  caught: don't paste secrets. If anything still looks like a secret after redaction, nothing is sent. Each
  request is recorded in ~/.local/state/phi-router/jev-egress-audit.jsonl. Your decision log stays on this machine.
  Rollback (PHI_ROUTER_V7=off phi) runs router:v6-next, which sends more: the first message of each task (up to
  30,000 characters), several questions about each message, on every tool step the last few messages (up to
  16,000 characters) with the step's commands and output (3,000 characters each), and on safety-gate steps a
  transcript of the session including tool results (2,000 characters per item, up to 120,000 per request).
  Guide: https://github.com/Exowatt-Labs/phi-router/blob/main/docs/guides/auto.md`;

/** sha256 prefix (12 hex) of the exact disclosure text; an agreement records it. */
export function jevDisclosureSha(text: string = JEV_DISCLOSURE): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}
