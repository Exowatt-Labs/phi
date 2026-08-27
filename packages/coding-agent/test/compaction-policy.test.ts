import { describe, expect, it } from "vitest";
import {
	DEFAULT_COMPACTION_SETTINGS,
	DEFAULT_SOFT_CEILING_TOKENS,
	effectiveContextWindow,
	MIN_PRUNE_SAVINGS_TOKENS,
	prepareCompaction,
	preparePruning,
	resolveKeepRecentTokens,
	shouldCompact,
} from "../src/core/compaction/index.ts";
import {
	buildContextEntries,
	elideToolResultContent,
	isPruneCompaction,
	SessionManager,
} from "../src/core/session-manager.ts";
import { detectStall, textClaimsWorkInProgress, textReadsTerminal } from "../src/extensions/stall-guard/index.ts";

const SETTINGS = { ...DEFAULT_COMPACTION_SETTINGS };

describe("compaction soft ceiling", () => {
	it("caps huge advertised windows at the default 300k ceiling", () => {
		expect(effectiveContextWindow(1_000_000, SETTINGS)).toBe(DEFAULT_SOFT_CEILING_TOKENS);
	});

	it("leaves windows below the ceiling untouched", () => {
		expect(effectiveContextWindow(200_000, SETTINGS)).toBe(200_000);
	});

	it("is disabled by softCeilingTokens: 0", () => {
		expect(effectiveContextWindow(1_000_000, { ...SETTINGS, softCeilingTokens: 0 })).toBe(1_000_000);
	});

	it("honors an explicit ceiling", () => {
		expect(effectiveContextWindow(1_000_000, { ...SETTINGS, softCeilingTokens: 150_000 })).toBe(150_000);
	});

	it("triggers compaction at 350k on a 1M-window model (the sol stall scenario)", () => {
		// Before the ceiling existed the threshold was ~983k and sessions
		// degraded for hundreds of thousands of tokens without ever compacting.
		const effective = effectiveContextWindow(1_000_000, SETTINGS);
		expect(shouldCompact(350_000, effective, SETTINGS)).toBe(true);
		expect(shouldCompact(250_000, effective, SETTINGS)).toBe(false);
	});
});

describe("adaptive keep-recent budget", () => {
	it("uses 10% of the effective window when unset", () => {
		const settings = { ...SETTINGS, keepRecentTokens: undefined };
		expect(resolveKeepRecentTokens(settings, 1_000_000)).toBe(30_000); // 10% of the 300k ceiling
	});

	it("never drops below the 20k floor", () => {
		const settings = { ...SETTINGS, keepRecentTokens: undefined };
		expect(resolveKeepRecentTokens(settings, 150_000)).toBe(20_000);
	});

	it("respects an explicit override", () => {
		expect(resolveKeepRecentTokens({ ...SETTINGS, keepRecentTokens: 42_000 }, 1_000_000)).toBe(42_000);
	});
});

describe("tool-result elision", () => {
	function toolResult(text: string, isError = false) {
		return {
			role: "toolResult" as const,
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text" as const, text }],
			isError,
			timestamp: 0,
		};
	}

	it("keeps short results unchanged (identity, for cache stability)", () => {
		const message = toolResult("short output");
		expect(elideToolResultContent(message)).toBe(message);
	});

	it("elides long results to a head plus note", () => {
		const message = toolResult("x".repeat(50_000));
		const elided = elideToolResultContent(message);
		expect(elided).not.toBe(message);
		const text = (elided.content[0] as { text: string }).text;
		expect(text.length).toBeLessThan(1500);
		expect(text).toContain("[elided by context pruning");
		expect(text).toContain("full output preserved in the session file");
	});

	it("keeps a larger head for error results", () => {
		const message = toolResult("e".repeat(50_000), true);
		const text = (elideToolResultContent(message).content[0] as { text: string }).text;
		expect(text.length).toBeGreaterThan(4000);
	});

	it("drops images and notes them", () => {
		const message = {
			...toolResult("screenshot follows"),
			content: [
				{ type: "text" as const, text: "screenshot follows" },
				{ type: "image" as const, data: "abc", mimeType: "image/png" },
			],
		};
		const elided = elideToolResultContent(message);
		const text = (elided.content[0] as { text: string }).text;
		expect(elided.content).toHaveLength(1);
		expect(text).toContain("1 image");
	});

	it("is deterministic", () => {
		const message = toolResult("y".repeat(30_000));
		const first = JSON.stringify(elideToolResultContent(message));
		const second = JSON.stringify(elideToolResultContent(message));
		expect(first).toBe(second);
	});
});

describe("prune preparation and context masking", () => {
	function buildBigSession(): SessionManager {
		const manager = SessionManager.inMemory("/tmp");
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "do the big task" }],
			timestamp: 1,
		});
		// 30 turns of assistant toolCall + fat toolResult (~10k tokens each).
		for (let i = 0; i < 30; i++) {
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "toolCall", id: `call-${i}`, name: "bash", arguments: { command: `step ${i}` } }],
				timestamp: 2 + i * 2,
				stopReason: "toolUse",
			} as never);
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `call-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `output ${i}\n${"z".repeat(40_000)}` }],
				isError: false,
				timestamp: 3 + i * 2,
			});
		}
		return manager;
	}

	it("proposes a watermark on an oversized session and masks only old tool results", () => {
		const manager = buildBigSession();
		const entries = manager.getBranch();
		const prune = preparePruning(entries, SETTINGS, 1_000_000);
		expect(prune).toBeDefined();
		expect(prune!.estimatedSavingsTokens).toBeGreaterThan(MIN_PRUNE_SAVINGS_TOKENS);

		manager.appendCompaction(
			prune!.note,
			prune!.firstKeptEntryId,
			prune!.tokensBefore,
			undefined,
			false,
			undefined,
			"prune",
		);
		const context = buildContextEntries(manager.getBranch());

		const watermarkIdx = context.findIndex((entry) => entry.id === prune!.firstKeptEntryId);
		expect(watermarkIdx).toBeGreaterThan(0);
		const isElided = (entry: (typeof context)[number]) =>
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			JSON.stringify(entry.message.content).includes("[elided by context pruning");
		const before = context
			.slice(0, watermarkIdx)
			.filter((e) => e.type === "message" && e.message.role === "toolResult");
		const after = context.slice(watermarkIdx).filter((e) => e.type === "message" && e.message.role === "toolResult");
		expect(before.length).toBeGreaterThan(0);
		expect(before.every(isElided)).toBe(true);
		expect(after.length).toBeGreaterThan(0);
		expect(after.some(isElided)).toBe(false);

		// The user message and assistant tool calls survive verbatim.
		const user = context.find((e) => e.type === "message" && e.message.role === "user");
		expect(JSON.stringify(user)).toContain("do the big task");
	});

	it("does not re-propose immediately after pruning", () => {
		const manager = buildBigSession();
		const prune = preparePruning(manager.getBranch(), SETTINGS, 1_000_000);
		manager.appendCompaction(
			prune!.note,
			prune!.firstKeptEntryId,
			prune!.tokensBefore,
			undefined,
			false,
			undefined,
			"prune",
		);
		expect(preparePruning(manager.getBranch(), SETTINGS, 1_000_000)).toBeUndefined();
	});

	it("stays quiet on small sessions", () => {
		const manager = SessionManager.inMemory("/tmp");
		manager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 });
		expect(preparePruning(manager.getBranch(), SETTINGS, 1_000_000)).toBeUndefined();
	});

	it("a trailing prune entry neither blocks summary compaction nor leaks into its boundary", () => {
		const manager = buildBigSession();
		const prune = preparePruning(manager.getBranch(), SETTINGS, 1_000_000);
		manager.appendCompaction(
			prune!.note,
			prune!.firstKeptEntryId,
			prune!.tokensBefore,
			undefined,
			false,
			undefined,
			"prune",
		);
		const entries = manager.getBranch();
		expect(isPruneCompaction(entries[entries.length - 1])).toBe(true);
		const preparation = prepareCompaction(entries, SETTINGS, 1_000_000);
		expect(preparation).toBeDefined();
		// A prune's note must never masquerade as the previous summary.
		expect(preparation!.previousSummary).toBeUndefined();
	});
});

describe("stall guard detector", () => {
	function assistantStop(text: string, reasoning: number | undefined, toolCall = false) {
		const content: unknown[] = [{ type: "text", text }];
		if (toolCall) content.push({ type: "toolCall", id: "c1", name: "bash", arguments: {} });
		return {
			role: "assistant",
			content,
			stopReason: "stop",
			timestamp: 0,
			usage: {
				input: 1000,
				output: 32,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 363_707,
				...(reasoning !== undefined ? { reasoning } : {}),
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} as never;
	}

	it("flags the observed sol stall turns", () => {
		// Verbatim shapes from sessions 01a01f8d / 01a01f79 (2026-08-20).
		expect(
			detectStall(
				assistantStop(
					"Local implementation and validation are complete. I’m at the final shipping stage now: commit, PR/merge, deployment, and production verification.",
					0,
				),
			).stalled,
		).toBe(true);
		expect(
			detectStall(
				assistantStop("Continuing. All 451 backend tests are green. I’m moving directly through manifest.", 0),
			).stalled,
		).toBe(true);
		expect(
			detectStall(assistantStop("T-002 is accepted and closed. T-003 is now implementing the typed registry.", 0))
				.stalled,
		).toBe(true);
	});

	it("flags the third-person planning dialect (session 01a0208f, 2026-08-21)", () => {
		// Both sat dead — one for 13 hours overnight — because the original
		// pattern list only covered first-person claims.
		expect(
			detectStall(
				assistantStop(
					"T-002 connectivity history is accepted and fully green. The next controller slice is direct commander and router/site commitment recording.\n\nT-010 remains blocked only on honest browser evidence.",
					0,
				),
			).stalled,
		).toBe(true);
		expect(
			detectStall(
				assistantStop(
					"T-002 and the full UI workstream are complete. UI PR #369 is merged and its main-built immutable image is published.\n\nWork continues now on T-003 historical interval readers and controller-side report generation.",
					0,
				),
			).stalled,
		).toBe(true);
	});

	it("flags commitment shapes the verb allowlist missed (VM session 01a034aa, 2026-08-24)", () => {
		// v1/v2 enumerated verbs and lost whack-a-mole; these three sat stalled
		// on exo.12 because "validating", "opening", "merging", and "will
		// validate" were not in the list. v3 matches shapes, not verbs.
		expect(
			detectStall(
				assistantStop(
					"I found the current Agentwatch layout issue. The pasted temp image expired, but the live slide reproduces it. I’ve started a responsive fix and will validate it at desktop, tablet, mobile, 320px, and short landscape sizes before shipping.",
					0,
				),
			).stalled,
		).toBe(true);
		expect(
			detectStall(
				assistantStop(
					"On it. I’ve reproduced the narrow-screen failure, implemented the adaptive layout, and I’m validating the rendered breakpoints now. Next is regression suite → merge → deploy → live verification. I’ll ping you once the production URL is confirmed working.",
					0,
				),
			).stalled,
		).toBe(true);
		expect(
			detectStall(
				assistantStop(
					"You’re right — I paused again when I should have kept executing. The fix is now implemented, validated, committed, and pushed. I’m opening and merging the PR next, then I’ll stay on the deployment until production is verified.",
					0,
				),
			).stalled,
		).toBe(true);
	});

	it("flags leaked raw-reasoning finals (VM session 01a034aa, dialect 4)", () => {
		// Telegraphic self-instructions in the text channel — no first-person
		// future anywhere, so shape patterns alone missed it.
		expect(
			detectStall(
				assistantStop(
					"Oops we need not end final; but here system provided tool screenshot? Actually after tool output was enormous image attachment from prior? We are still in analysis but maybe no. Need proceed.\n\nNeed request re-review because pushed. Copilot comments fixed. Reply to comments. Could POST replies. Then re-request review. We can do one re-review. We need ensure PR head updated and checks rerun maybe CodeQL. Reply. Use gh api. Do.",
					0,
				),
			).stalled,
		).toBe(true);
	});

	it("flags hallucinated harness status-line finals regardless of reasoning tokens (dialect 5)", () => {
		// Verbatim from sessions 01a04362 (2026-08-27), 01a03ed8 (2026-08-26),
		// and 019ff64e (2026-08-12): the entire answer is a fabricated Codex
		// budget notice. Real occurrences carried 0–226 reasoning tokens, so
		// this dialect must bypass the zero-reasoning gate.
		expect(detectStall(assistantStop("You have 65388 tokens left", 0)).stalled).toBe(true);
		expect(detectStall(assistantStop("You have 62531 tokens left.", 0)).stalled).toBe(true);
		expect(detectStall(assistantStop("You have 8022 weighted tokens left", 181)).stalled).toBe(true);
		expect(detectStall(assistantStop("You've got 8017 weighted tokens left", 0)).stalled).toBe(true);
		expect(detectStall(assistantStop("You have 3586 weighted tokens left\n", 53)).stalled).toBe(true);
		// A real sentence that merely mentions a token budget is not a stall…
		expect(
			detectStall(assistantStop("You have 65388 tokens left in the gateway budget, so a full re-run fits.", 400))
				.stalled,
		).toBe(false);
		// …and turns that actually called tools stay exempt.
		expect(detectStall(assistantStop("You have 65388 tokens left", 0, true)).stalled).toBe(false);
	});

	it("unshields BLOCKED-prefixed leaked-reasoning walls (session 01a04362, 2026-08-27)", () => {
		// sol learned the /unstuck contract's ALL-CAPS vocabulary and prefixes
		// leaked planning with "BLOCKED:", which the substring shield obeyed.
		expect(
			detectStall(
				assistantStop(
					"BLOCKED: exact user must act. But no! Need keep going, user says. We need tool call now. We have no issue; continue. We should not talk. First fix progress count CSS and maybe logo.",
					0,
				),
			).stalled,
		).toBe(true);
		expect(
			detectStall(
				assistantStop(
					'BLOCKED: Need continue tools, not final. Wait this is in final accidentally? I responded final with "BLOCKED"? We need actually continue in next assistant turn? We need continue without final. Good.',
					0,
				),
			).stalled,
		).toBe(true);
		// A single self-instruction-shaped hit keeps the shield: genuine blocked
		// handoffs often contain exactly one "we need …".
		expect(
			detectStall(assistantStop("BLOCKED: we need your Okta admin to approve the SSO grant before I can log in.", 0))
				.stalled,
		).toBe(false);
	});

	it("never fires on terminal declarations or questions to the user", () => {
		expect(detectStall(assistantStop("BLOCKED: I need the Grafana admin key from you to continue.", 0)).stalled).toBe(
			false,
		);
		expect(detectStall(assistantStop("COMPLETE — all 34 tests green, feed verified.", 0)).stalled).toBe(false);
		expect(
			detectStall(assistantStop("The fix is ready. Do you want me to also update the runbook?", 0)).stalled,
		).toBe(false);
		expect(
			detectStall(assistantStop("I can take the riskier path or the safe one — which option do you prefer?", 0))
				.stalled,
		).toBe(false);
		// Lower-case completion prose does NOT count as terminal: the worst
		// stalls pair completion claims with an unexecuted "next" promise.
		expect(textReadsTerminal("implemented, validated, committed, and pushed. I’m opening the PR next.")).toBe(false);
	});

	it("ignores healthy final answers that spent reasoning tokens", () => {
		expect(detectStall(assistantStop("I’m now implementing the registry.", 250)).stalled).toBe(false);
	});

	it("ignores turns with tool calls", () => {
		expect(detectStall(assistantStop("I’m now implementing the registry.", 0, true)).stalled).toBe(false);
	});

	it("ignores providers that do not report reasoning tokens", () => {
		expect(detectStall(assistantStop("I’m now implementing the registry.", undefined)).stalled).toBe(false);
	});

	it("ignores completed-work answers", () => {
		expect(
			detectStall(assistantStop("Done. Shipped the fix as 0.83.0-exo.5 and verified the feed.", 0)).stalled,
		).toBe(false);
	});

	it("claim matcher stays narrow", () => {
		expect(textClaimsWorkInProgress("I implemented the fix and all tests pass.")).toBe(false);
		expect(textClaimsWorkInProgress("The deploy completed successfully.")).toBe(false);
		expect(textClaimsWorkInProgress("Continuing. The repair is still running.")).toBe(true);
		expect(textClaimsWorkInProgress("My next message will be the completed fix.")).toBe(true);
	});
});
