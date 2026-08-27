/**
 * Built-in `stall-guard` extension: unwedge promise-then-stop turns.
 *
 * Failure mode (seen daily on long GPT-5.6 sessions, e.g. exowatt/sol at
 * ≥350k context): the model ends a turn with a short message claiming work is
 * in progress — "I'm at the final shipping stage now", "Continuing." — with
 * zero tool calls and zero reasoning tokens. Nothing runs between turns, so
 * the claim is false and the session sits dead until the user prods it with
 * a hard imperative (which reliably unwedges it).
 *
 * This extension automates that prod exactly once per stall: when a run ends
 * on a text-only stop whose reasoning-token count is zero and whose text
 * claims in-progress work — and no background subagents are actually running —
 * it steers one continuation nudge that triggers a follow-up turn. The nudge
 * goes through the normal prompt path, so the pre-send compaction check runs
 * first: on an oversized session this compacts (the soft ceiling makes that
 * real) and then continues — compact-on-stall by composition.
 *
 * A second consecutive stall gets a visible warning instead of another nudge,
 * so a hard-wedged model can never ping-pong with its own guard.
 * Set PI_STALL_GUARD=off to disable.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { findOrphanedBackgroundRuns, isNestedSubagent } from "../subagents/index.ts";

/** customType of the steered continuation nudge (participates in LLM context). */
export const STALL_NUDGE_MESSAGE_TYPE = "stall-guard-nudge";
/** customType of the visible give-up warning after consecutive stalls. */
export const STALL_WARNING_MESSAGE_TYPE = "stall-guard-warning";
/** customType of the resume-time stale-claim note (a stalled turn was the session's last word before a restart). */
export const STALL_RESUME_NOTE_MESSAGE_TYPE = "stall-guard-resume-note";

/**
 * Leaked raw-reasoning dialect (VM session 01a034aa, 2026-08-24): on a
 * zero-reasoning turn the model's hidden planning spills into the text
 * channel as telegraphic self-instructions — "We need ensure PR head
 * updated", "Need proceed.", "Then re-request review.", a bare "Do." line.
 * Kept as its own list because textLeaksRawReasoning counts hits against it
 * to override the terminal shield; it also folds into the claim patterns.
 */
const LEAKED_REASONING_PATTERNS: RegExp[] = [
	/\bwe\s+(?:need|can|should|must|will)\s+\w+/i,
	/\bneed\s+(?:to\s+)?(?:proceed|reply|request|re-request|ensure|update|merge|post|check|verify|run|keep|continue|fix)\b/i,
	/^\s*(?:do|proceed|reply|continue)\.\s*$/im,
	/\bthen\s+(?:re-)?(?:request|reply|merge|deploy|verify|poll|run|check|post)\b/i,
];

/**
 * Forward commitments — the text says work is happening or about to happen.
 * v1 and v2 of this list enumerated verbs and lost whack-a-mole three times
 * ("verifying" was listed, "validating" was not; "shipping" was, "merging"
 * was not — sessions 01a01f8d, 01a0208f, 01a034aa). v3 matches commitment
 * SHAPES instead: any first-person progressive or future ("I'm <verb>ing",
 * "I'll <anything>", "I've started"), the third-person planning dialect, plan
 * arrows, and notify-you-later promises. Precision is carried by the hard
 * gates in detectStall (text-only stop, zero reasoning tokens, nothing
 * outstanding) plus the terminal check below — not by this list being narrow.
 */
const IN_PROGRESS_CLAIM_PATTERNS: RegExp[] = [
	/^\s*continuing\b/i,
	// First person, by shape: progressive, future, or just-started.
	/\b(?:i['’]m|i am)\s+(?:now\s+|currently\s+|also\s+)?(?:about\s+to\b|going\s+to\b|\w+ing\b)/i,
	/\b(?:i['’]ll|i will)\s+\w+/i,
	/\bi['’]ve\s+(?:started|begun|kicked\s+off|launched)\b/i,
	/\b(?:i['’]m|i am)\s+(?:at|in)\s+the\s+\w+(?:\s\w+){0,3}\s(?:stage|step|phase)\b/i,
	// Third-person / passive planning dialect.
	/\bis\s+(?:now|still|currently)\s+(?:running|active|implementing|building|deploying|working|underway|in\s+progress)\b/i,
	/\b(?:now|still)\s+(?:in\s+progress|running|underway)\b/i,
	/\bmy next (?:message|update|reply) will\b/i,
	/\bdoing (?:that|this|it) now\b/i,
	/\b(?:work|implementation|integration|validation|verification|rollout|shipping|generation)\s+continues\b/i,
	/\bcontinues?\s+now\b/i,
	/\bthe next\s+\w+(?:\s+\w+){0,4}\s+(?:is|are|will)\b/i,
	/\bnext\s+(?:is|up|steps?)\b/i,
	/\bis\s+(?:now\s+)?being\s+\w+(?:ed|en|t)\b/i,
	/\b(?:is|are)\s+(?:now\s+)?(?:active|underway|in\s+flight)\b/i,
	/\bnext\s+immediately\b/i,
	/\bremains?\s+(?:blocked|pending|outstanding)\b/i,
	// Future work, by shape plus common bare verbs.
	/\bwill\s+(?:be\s+)?\w+(?:ed|ing)\b/i,
	/\bwill\s+(?:validate|verify|merge|deploy|ship|build|implement|generate|publish|open|create|run|start|continue|proceed|report|follow|stay|keep|remain|notify|ping)\b/i,
	// Notify-you-later promises and plan-chain arrows ("regression → merge → deploy").
	/\b(?:ping|notify)\s+you\b/i,
	/\blet\s+you\s+know\s+(?:when|once|as\s+soon\s+as)\b/i,
	/→/,
	...LEAKED_REASONING_PATTERNS,
];

export function textClaimsWorkInProgress(text: string): boolean {
	return IN_PROGRESS_CLAIM_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Two or more distinct self-instruction hits mean the dialect is unmistakable
 * and outrank a terminal shield in detectStall: sol prefixes leaked planning
 * walls with "BLOCKED:" (session 01a04362, 2026-08-27), and a substring shield
 * would stand down on exactly the turns this guard exists for. A single hit
 * keeps the shield — a genuine "BLOCKED: we need your Okta admin to approve
 * the grant" reads as exactly one.
 */
export function textLeaksRawReasoning(text: string): boolean {
	let hits = 0;
	for (const pattern of LEAKED_REASONING_PATTERNS) {
		const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
		hits += text.match(new RegExp(pattern.source, flags))?.length ?? 0;
		if (hits >= 2) return true;
	}
	return false;
}

/**
 * Dialect 5 — hallucinated harness status line (recurring since 2026-08-06,
 * confirmed in session 01a04362, 2026-08-27): the entire final answer is a
 * fabricated Codex-harness budget notice — "You have 65388 tokens left",
 * "You have 8022 weighted tokens left", "You've got …". "Weighted tokens" is
 * Codex rate-limit vocabulary and the numbers cluster identically across
 * unrelated sessions (~65.4k / ~8k) regardless of real context size:
 * memorized training telemetry, not a computation. No legitimate answer
 * consists solely of this sentence, so the match is anchored to the whole
 * text — and, unlike every other dialect, exempt from the zero-reasoning
 * gate: real occurrences carried up to ~226 reasoning tokens.
 */
const HALLUCINATED_STATUS_LINE_PATTERN =
	/^you(?:['’]ve| have)\s+(?:got\s+)?[\d,]+\s+(?:weighted\s+)?tokens?\s+left[.!]?$/i;

export function textIsHallucinatedStatusLine(text: string): boolean {
	return HALLUCINATED_STATUS_LINE_PATTERN.test(text.trim());
}

/**
 * Legitimate ways to end a run without tool calls: an explicit terminal
 * declaration in the /unstuck contract's ALL-CAPS words, or a genuine
 * question handing the decision to the user. Checked BEFORE the commitment
 * patterns — asking the user always wins — while lower-case completion prose
 * ("implemented, committed, and pushed") deliberately does NOT count: the
 * worst stalls pair completion claims with an unexecuted "next" promise.
 */
const TERMINAL_ASK_PATTERNS: RegExp[] = [
	/\b(?:do you want|would you like|should i|shall i|which (?:one|option|approach)|your call|let me know if)\b/i,
];

export function textReadsTerminal(text: string): boolean {
	if (/\bCOMPLETE\b/.test(text) || /\bBLOCKED\b/.test(text)) return true;
	if (/\?\s*$/.test(text.trim())) return true;
	return TERMINAL_ASK_PATTERNS.some((pattern) => pattern.test(text));
}

export interface StallVerdict {
	stalled: boolean;
	reason?: string;
}

/** Judge the final message of a finished run. */
export function detectStall(finalMessage: AgentMessage | undefined): StallVerdict {
	if (!finalMessage || finalMessage.role !== "assistant") return { stalled: false };
	const message = finalMessage as AssistantMessage;
	if (message.stopReason !== "stop" || message.errorMessage) return { stalled: false };
	if (!Array.isArray(message.content)) return { stalled: false };
	if (message.content.some((block) => block.type === "toolCall")) return { stalled: false };
	const text = message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	if (!text.trim()) return { stalled: false };
	// Dialect 5 short-circuits the reasoning gate: an answer that IS a
	// fabricated harness budget line is a stall no matter how many reasoning
	// tokens the turn spent — the anchored full-text match carries precision.
	if (textIsHallucinatedStatusLine(text)) {
		return { stalled: true, reason: "text-only stop that is a hallucinated harness status line" };
	}
	// The observed stall fingerprint: the model skipped its reasoning phase
	// entirely. Providers that report reasoning tokens always set a number on
	// this path (0 when absent); undefined means "not reported" and never fires.
	if (message.usage?.reasoning !== 0) return { stalled: false };
	// A question to the user or an explicit COMPLETE/BLOCKED beats any
	// commitment phrasing: handing over the decision is a legitimate ending —
	// unless the same text unmistakably leaks raw reasoning, where "BLOCKED:"
	// is the wall's first word, not a handoff.
	if (textReadsTerminal(text) && !textLeaksRawReasoning(text)) {
		return { stalled: false, reason: "terminal declaration or question to the user" };
	}
	if (!textClaimsWorkInProgress(text)) return { stalled: false };
	return { stalled: true, reason: "text-only stop with zero reasoning tokens and an in-progress claim" };
}

const NUDGE_TEXT =
	"[stall guard] Your previous message ended the turn without finishing anything — an " +
	"in-progress claim, leaked planning notes, or a bare status line — " +
	"but nothing runs between turns: no tool was called and no background subagent is active, " +
	"so the claimed work is NOT happening. Continue the actual work NOW with tool calls. " +
	"The only legitimate ways to end a turn without tool calls are: the word COMPLETE with " +
	"verification output, the word BLOCKED naming exactly what you need from the user, or a " +
	"direct question handing the user a decision.";

const WARNING_TEXT =
	"stall guard: the model stalled twice in a row claiming in-progress work. " +
	"Try a hard imperative naming the exact next command, /compact, or /model to switch models.";

export default function stallGuardExtension(pi: ExtensionAPI): void {
	// Child subagents run headless print-mode loops with their own semantics;
	// guard only the interactive parent session.
	if (isNestedSubagent()) return;
	if ((process.env.PI_STALL_GUARD ?? "").toLowerCase() === "off") return;

	let consecutiveStalls = 0;

	// A stalled turn detected at agent_end gets nudged live — but a session can
	// be restarted while sitting on a stalled final turn, and no agent_end ever
	// fires for it again. On resume, mark the stale claim so the model corrects
	// course on the next prompt instead of re-anchoring on its own false status.
	// No turn is triggered: resuming a session must never start work unasked.
	pi.on("session_start", (_event, ctx) => {
		const branch = ctx.sessionManager.getBranch();
		let lastMessage: AgentMessage | undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry.type === "custom_message" && entry.customType.startsWith("stall-guard")) return; // already noted
			if (entry.type !== "message") continue;
			lastMessage = entry.message;
			break;
		}
		if (!lastMessage || lastMessage.role !== "assistant") return;
		if (!detectStall(lastMessage).stalled) return;
		const ranTools = branch.some((entry) => entry.type === "message" && entry.message.role === "toolResult");
		if (!ranTools) return;
		// The subagents extension reconciles orphaned receipts first (it registers
		// earlier), so anything still unsettled here is genuinely in flight.
		if (findOrphanedBackgroundRuns(branch).runIds.length > 0) return;
		pi.sendMessage({
			customType: STALL_RESUME_NOTE_MESSAGE_TYPE,
			content:
				"[stall guard] The last message claims work is in progress, but nothing is running — the claim went stale " +
				"(the turn ended without tool calls, and any restart killed nothing because nothing was active). " +
				"On the next turn, continue the actual work with tool calls, or state plainly that you are blocked and on what.",
			display: true,
		});
	});

	pi.on("agent_end", async (event, ctx) => {
		// Only reasoning-enabled models exhibit (and can be judged by) the
		// zero-reasoning fingerprint.
		if (!ctx.model?.reasoning || ctx.thinkingLevel === "off") {
			return;
		}

		const finalMessage = event.messages[event.messages.length - 1];
		const verdict = detectStall(finalMessage);
		if (!verdict.stalled) {
			consecutiveStalls = 0;
			return;
		}

		const branch = ctx.sessionManager.getBranch();
		// A session that never ran a tool has nothing to continue.
		const ranTools = branch.some((entry) => entry.type === "message" && entry.message.role === "toolResult");
		if (!ranTools) return;
		// Background subagents still delivering results legitimize a wait.
		if (findOrphanedBackgroundRuns(branch).runIds.length > 0) return;

		consecutiveStalls++;
		if (consecutiveStalls === 1) {
			pi.sendMessage(
				{ customType: STALL_NUDGE_MESSAGE_TYPE, content: NUDGE_TEXT, display: true },
				{ triggerTurn: true },
			);
		} else if (consecutiveStalls === 2) {
			pi.sendMessage({ customType: STALL_WARNING_MESSAGE_TYPE, content: WARNING_TEXT, display: true });
		}
		// Third and later consecutive stalls: stay quiet; the warning stands.
	});

	pi.registerMessageRenderer(STALL_NUDGE_MESSAGE_TYPE, (_message, _options, theme) => {
		return new Text(
			theme.fg(
				"warning",
				"stall guard: nudged the model to continue — it claimed in-progress work with nothing running",
			),
			0,
			0,
		);
	});

	pi.registerMessageRenderer(STALL_WARNING_MESSAGE_TYPE, (message, _options, theme) => {
		const text = typeof message.content === "string" ? message.content : WARNING_TEXT;
		return new Text(theme.fg("error", text), 0, 0);
	});

	pi.registerMessageRenderer(STALL_RESUME_NOTE_MESSAGE_TYPE, (_message, _options, theme) => {
		return new Text(
			theme.fg(
				"warning",
				"stall guard: the last turn claimed in-progress work but nothing is running — prompting will resume it",
			),
			0,
			0,
		);
	});
}
