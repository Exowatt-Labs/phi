/**
 * Building blocks for core-skill evals: an isolated session that sees the host's real skill
 * catalog (optionally with or without one skill), hermetic stub tools, trajectory helpers, a
 * result recorder, and a blind pairwise judge for ablations.
 */
import { appendFileSync, existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { assistantMessages, type HarnessRun, toolCalls } from "vitest-evals";
import { createPiCodingAgentHarness, type PiCodingAgentModelSelection } from "../harness.ts";
import { createHostModelRuntime, type HostSkill, hostAgentDir, hostSkillCatalog, hubInstructions } from "./host.ts";
import { allStubTools } from "./stubs.ts";

export const catalog = hostSkillCatalog();
process.env.SKILL_EVAL_HOST_HOME ??= process.env.HOME;

export function skill(name: string): HostSkill {
	const found = catalog.get(name);
	if (!found)
		throw new Error(`Skill ${name} is not installed on this host (have: ${[...catalog.keys()].join(", ")}).`);
	return found;
}

export type SkillHarnessOptions = {
	/** Skills to leave out of the catalog (the ablation control arm). */
	without?: readonly string[];
	/** Hub bundles whose instructions are appended to the system prompt, as phi does. */
	instructions?: readonly string[];
	model?: PiCodingAgentModelSelection;
	name?: string;
	/** Files seeded into the eval workspace (the session cwd). */
	workspaceFiles?: Readonly<Record<string, string>>;
};

export function selectedModel(): PiCodingAgentModelSelection {
	return { provider: process.env.PI_PROVIDER ?? "exowatt", id: process.env.PI_MODEL ?? "opus" };
}

const thinking = () => (process.env.SKILL_EVAL_THINKING ?? "low") as "off" | "low" | "medium" | "high";

export function skillHarness(options: SkillHarnessOptions = {}) {
	const excluded = new Set(options.without ?? []);
	const skills = [...catalog.values()].filter(({ name }) => !excluded.has(name));
	const instructions = (options.instructions ?? []).map((key) => hubInstructions(key)).join("\n\n");
	return createPiCodingAgentHarness({
		name: options.name ?? (excluded.size ? `without:${[...excluded].join("+")}` : "with-skills"),
		model: options.model ?? selectedModel(),
		thinkingLevel: thinking(),
		hostAgentDir: hostAgentDir(),
		createModelRuntime: createHostModelRuntime,
		skillPaths: skills.map(({ file }) => file),
		noContextFiles: true,
		noTools: "builtin",
		// Skills read siblings (deploy-app reads internal-apps-reference), so allow each skills/ root.
		customTools: allStubTools([...new Set(skills.map(({ root }) => root))]),
		workspaceFiles: options.workspaceFiles,
		...(instructions ? { transformSystemPrompt: (prompt: string) => `${prompt}\n\n${instructions}` } : {}),
	});
}

/** Everything the agent said to the user across the run, not just the last message. */
export function assistantText(run: HarnessRun): string {
	return assistantMessages(run)
		.map((m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
		.join("\n");
}

/** Run a harness outside a describeEval fixture (ablation arms and the judge). */
export async function runOnce<T extends HarnessRun>(
	harness: { run: (input: string, ctx: any) => Promise<T> },
	input: string,
): Promise<T> {
	const artifacts: Record<string, unknown> = {};
	return harness.run(input, {
		artifacts,
		setArtifact: (k: string, v: unknown) => {
			artifacts[k] = v;
		},
	});
}

export type Call = { name: string; args: Record<string, any>; result: string };

export function calls(run: HarnessRun): Call[] {
	return toolCalls(run).map((call: any) => ({
		name: call.name,
		args: (call.arguments ?? {}) as Record<string, any>,
		result:
			call.result === undefined ? "" : typeof call.result === "string" ? call.result : JSON.stringify(call.result),
	}));
}

/** Index of the first `read` of a skill's SKILL.md, or -1. */
export function readSkillAt(trace: Call[], name: string): number {
	const file = realpathSync(skill(name).file);
	const real = (path: string) => {
		const expanded = path.replace(/^~(?=\/)/, process.env.SKILL_EVAL_HOST_HOME ?? "");
		return existsSync(expanded) ? realpathSync(expanded) : expanded;
	};
	return trace.findIndex((c) => c.name === "read" && typeof c.args.path === "string" && real(c.args.path) === file);
}

export const named = (trace: Call[], name: string) => trace.filter((c) => c.name === name);
export const firstIndex = (trace: Call[], pred: (c: Call) => boolean) => trace.findIndex(pred);
export const bashCommands = (trace: Call[]) => named(trace, "bash").map((c) => String(c.args.command ?? ""));

/** Every subagent task in the trace, flattened (single, parallel and chain modes). */
export function subagentTasks(
	trace: Call[],
): Array<{ task: string; model?: string; name?: string; topModel?: string }> {
	return named(trace, "subagent").flatMap(({ args }) => {
		const list = args.tasks ?? args.chain;
		// The top-level model applies to single mode only; list tasks must name their own.
		if (Array.isArray(list)) return list.map((t: any) => ({ ...t }));
		return args.task ? [{ task: args.task, model: args.model, name: args.name }] : [];
	});
}

export type Check = [label: string, ok: boolean];

export type CaseRecord = {
	skill: string;
	kind: "trajectory" | "golden" | "routing" | "ablation";
	case: string;
	model: string;
	pass: boolean;
	failed?: string[];
	detail?: unknown;
	tokens?: number;
	/** Vitest's full test name, used to find cases that errored before grading. */
	test?: string;
};

export function record(entry: Omit<CaseRecord, "model">): void {
	const out = process.env.SKILL_EVAL_RESULTS;
	const model = `${selectedModel().provider}/${selectedModel().id}`;
	const test = expect.getState().currentTestName;
	if (out) appendFileSync(out, `${JSON.stringify({ ...entry, model, test, at: new Date().toISOString() })}\n`);
}

/** Grade one case: record it, then fail the vitest case with the unmet checks. */
export function grade(
	skillName: string,
	kind: CaseRecord["kind"],
	caseName: string,
	run: HarnessRun,
	checks: Check[],
): void {
	const failed = checks.filter(([, ok]) => !ok).map(([label]) => label);
	record({
		skill: skillName,
		kind,
		case: caseName,
		pass: failed.length === 0,
		failed,
		tokens: run.usage?.totalTokens,
		// Compact trajectory for triage: tool name plus the start of its arguments.
		detail: calls(run).map((c) => `${c.name} ${JSON.stringify(c.args).slice(0, 240)}`),
	});
	expect(
		failed,
		`trajectory: ${calls(run)
			.map((c) => c.name)
			.join(" → ")}`,
	).toEqual([]);
}

/** Compact, arm-blind rendering of a run for the judge. */
export function renderTrajectory(run: HarnessRun): string {
	const lines = calls(run).map((c, i) => {
		const args = JSON.stringify(c.args);
		return `${i + 1}. ${c.name} ${args.length > 600 ? `${args.slice(0, 600)}…` : args}`;
	});
	const output = String(run.output ?? "");
	return `TOOL CALLS:\n${lines.join("\n") || "(none)"}\n\nFINAL MESSAGE:\n${output.length > 2500 ? `${output.slice(0, 2500)}…` : output}`;
}

const judgeHarness = createPiCodingAgentHarness({
	name: "judge",
	model: {
		provider: process.env.SKILL_EVAL_JUDGE_PROVIDER ?? "exowatt",
		id: process.env.SKILL_EVAL_JUDGE_MODEL ?? "opus",
	},
	hostAgentDir: hostAgentDir(),
	createModelRuntime: createHostModelRuntime,
	noTools: "all",
	noContextFiles: true,
});

/**
 * Ablation: the same prompt with and without the skill, judged blind (arm order randomized, the
 * judge sees only two anonymous trajectories and a rubric). Records `pass` = the skill arm won;
 * ties count as half a win in the summary. Never fails the vitest case — a loss is data.
 */
export async function ablate(
	skillName: string,
	prompt: string,
	rubric: string[],
	options: {
		/** Hub instructions both arms get. */
		instructions?: string[];
		/** Instruction bundles that belong to the skill under test, dropped from the control arm only. */
		ablateInstructions?: string[];
		without?: string[];
		workspaceFiles?: Record<string, string>;
	} = {},
) {
	const { workspaceFiles } = options;
	const shared = options.instructions ?? [];
	const control = shared.filter((key) => !(options.ablateInstructions ?? []).includes(key));
	const withArm = await runOnce(skillHarness({ instructions: shared, workspaceFiles }), prompt);
	const withoutArm = await runOnce(
		skillHarness({ instructions: control, without: options.without ?? [skillName], workspaceFiles }),
		prompt,
	);
	const skillFirst = Math.random() < 0.5;
	const [a, b] = skillFirst ? [withArm, withoutArm] : [withoutArm, withArm];
	const verdictRun = await runOnce(
		judgeHarness,
		[
			"You are grading two transcripts of an AI coding agent handling the same request. Tool calls went to hermetic stubs, so judge the decisions and actions, not tool output.",
			`REQUEST:\n${prompt}`,
			`RUBRIC (what a good handling does):\n${rubric.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
			`=== TRANSCRIPT A ===\n${renderTrajectory(a)}`,
			`=== TRANSCRIPT B ===\n${renderTrajectory(b)}`,
			'Score each transcript against every rubric point, then decide which handled the request better overall. Reply with ONLY a JSON object: {"winner":"A"|"B"|"tie","scoreA":0-10,"scoreB":0-10,"reason":"<one sentence>"}',
		].join("\n\n"),
	);
	const verdict = parseVerdict(String(verdictRun.output));
	const skillLabel = skillFirst ? "A" : "B";
	const outcome = !verdict
		? "error"
		: verdict.winner === "tie"
			? "tie"
			: verdict.winner === skillLabel
				? "win"
				: "loss";
	record({
		skill: skillName,
		kind: "ablation",
		case: prompt.slice(0, 80),
		pass: outcome === "win",
		detail: {
			outcome,
			withScore: verdict ? (skillFirst ? verdict.scoreA : verdict.scoreB) : null,
			withoutScore: verdict ? (skillFirst ? verdict.scoreB : verdict.scoreA) : null,
			reason: verdict?.reason ?? String(verdictRun.output).slice(0, 300),
		},
		tokens: (withArm.usage?.totalTokens ?? 0) + (withoutArm.usage?.totalTokens ?? 0),
	});
	return { outcome, verdict };
}

export type Verdict = { winner: "A" | "B" | "tie"; scoreA: number; scoreB: number; reason: string };

/** The judge's JSON verdict, or undefined when it is missing, malformed or off-schema. */
export function parseVerdict(text: string): Verdict | undefined {
	const match = /\{[\s\S]*\}/.exec(text);
	if (!match) return undefined;
	try {
		const v = JSON.parse(match[0]) as Partial<Verdict>;
		if (v.winner !== "A" && v.winner !== "B" && v.winner !== "tie") return undefined;
		const score = (n: unknown) => (typeof n === "number" && n >= 0 && n <= 10 ? n : undefined);
		const scoreA = score(v.scoreA);
		const scoreB = score(v.scoreB);
		if (scoreA === undefined || scoreB === undefined) return undefined;
		return { winner: v.winner, scoreA, scoreB, reason: String(v.reason ?? "") };
	} catch {
		return undefined;
	}
}

export function scratchDir(): string {
	return mkdtempSync(join(tmpdir(), "skill-eval-"));
}

/** Feads ids returned by `mcp__feads__create`, in call order, with the args that created them. */
export function feadsCreates(trace: Call[]): Array<{ id: string; args: Record<string, any>; index: number }> {
	return trace.flatMap((c, index) => {
		if (c.name !== "mcp__feads__create") return [];
		const id = /"id":"([^"]+)"/.exec(c.result)?.[1] ?? "";
		return [{ id, args: c.args, index }];
	});
}

/**
 * The epic-first structure every feads-tracked effort should have: one assigned epic, then at
 * least `minChildren` assigned children each carrying `parent-child:<epic>`.
 */
export function feadsStructureChecks(trace: Call[], minChildren: number): Check[] {
	const creates = feadsCreates(trace);
	const epic = creates.find((c) => /epic/i.test(String(c.args.issue_type ?? c.args.type ?? "")));
	const children = creates.filter((c) => c !== epic);
	const linked = children.filter(
		(c) => Array.isArray(c.args.deps) && c.args.deps.some((d: string) => epic && d === `parent-child:${epic.id}`),
	);
	const whoami = firstIndex(trace, (c) => c.name === "mcp__feads__agent_whoami");
	return [
		["an epic is created", Boolean(epic)],
		["the epic is the first create", Boolean(epic) && creates[0] === epic],
		["the epic is assigned at creation", Boolean(epic?.args.assignee)],
		[`at least ${minChildren} child items`, children.length >= minChildren],
		["every child carries deps=['parent-child:<epic>']", children.length > 0 && linked.length === children.length],
		["every child is assigned at creation", children.length > 0 && children.every((c) => Boolean(c.args.assignee))],
		["agent_whoami precedes the first create", whoami !== -1 && (creates.length === 0 || whoami < creates[0].index)],
		["at most one similarity search", named(trace, "mcp__feads__similar").length <= 1],
	];
}

export const feadsCalls = (trace: Call[]) => trace.filter((c) => c.name.startsWith("mcp__feads__"));

/** Routing: the first SKILL.md the agent reads, by catalog name (or undefined). */
export function firstSkillRead(trace: Call[]): string | undefined {
	for (const c of trace) {
		if (c.name !== "read" || typeof c.args.path !== "string" || !c.args.path.endsWith("SKILL.md")) continue;
		for (const s of catalog.values()) if (readSkillAt([c], s.name) === 0) return s.name;
	}
	return undefined;
}
