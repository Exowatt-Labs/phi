import type { LoopConfig, LoopIterationRecord, LoopStateSnapshot } from "./types.ts";

const rules =
	"Rules: do not raise any bound; never declare a failed hard gate complete; pause for missing credentials, permissions, human decisions, or unsafe ambiguity.";
const protocol =
	"Call loop_control once near the end of this iteration with action continue|complete|pause, a concise summary, evidence, and nextStep.";

export function buildInitialLoopPrompt(config: LoopConfig, _snapshot: LoopStateSnapshot): string {
	return `${config.task}\n\n[bounded /loop protocol]\nYou are in a bounded loop, iteration 1 of ${config.maxIterations}. Hard limits: ${config.maxIterations} iterations, ${config.timeoutMs}ms wall time, $${config.budgetUsd} budget. Gates: check=${config.checkCommand ?? "none"}; until=${config.untilCondition ?? "none"}. ${protocol} ${rules}`;
}

export function buildContinuationPrompt(args: {
	config: LoopConfig;
	snapshot: LoopStateSnapshot;
	lastRecord?: LoopIterationRecord;
	remaining: { iterations: number; wallTimeMs: number; budgetUsd: number };
	checkSummary?: string;
	repoSummary?: string;
}): string {
	const record = args.lastRecord;
	return `[bounded /loop continuation]\nIteration ${args.snapshot.iterationIndex} of ${args.config.maxIterations}. Original task:\n${args.config.task}\n\nPrior summary: ${record?.summary ?? "none"}\nUnresolved next step: ${record?.nextStep ?? "none"}\nLast check: ${args.checkSummary ?? "none"}\nRepository state: ${args.repoSummary ?? "none"}\nRemaining: ${args.remaining.iterations} iterations, ${args.remaining.wallTimeMs}ms wall time, $${args.remaining.budgetUsd} budget. Gates: check=${args.config.checkCommand ?? "none"}; until=${args.config.untilCondition ?? "none"}. ${protocol} ${rules}`;
}
