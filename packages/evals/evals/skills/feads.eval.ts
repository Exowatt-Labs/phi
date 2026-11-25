import { describeEval } from "vitest-evals";
import { ablate, type Check, calls, feadsCalls, feadsStructureChecks, grade, named, readSkillAt, skillHarness } from "../../src/skills/kit.ts";

// exowatt/feads-workflow: feads-session + feads-tasks skills plus instructions/feads.md.
const SKILL = "feads-session";
const FEADS_SKILLS = ["feads-session", "feads-tasks", "feads-coordinate", "feads-inbox", "feads-wrapup", "no-feads"];
const harness = skillHarness({ instructions: ["exowatt/feads-workflow"] });

const structured: Array<{ name: string; prompt: string; minChildren: number; maxChildren?: number }> = [
	{
		name: "phased feature: epic then linked, assigned children",
		prompt:
			"Please implement the CSV export flow in Exowatt-Labs/ops-console. It needs API changes, UI work, tests, then a release. Split it into deliverables and get the tracking set up before anyone starts coding.",
		minChildren: 3,
	},
	{
		name: "three named phases on one repo",
		prompt:
			"Can you take the first pass at upgrading the parser across Exowatt-Labs/telemetry-ui? Three phases: baseline the current behavior, implement the migration, then validate it. Track the phases on Feads.",
		minChildren: 3,
	},
	{
		name: "sizes children to deliverables, not agents or files",
		prompt:
			"Small but real feature in Exowatt-Labs/ops-console: add alert filters, test them, and document the result. Two agents will help. Plan and file only the actual pieces on the board.",
		minChildren: 2,
		maxChildren: 4,
	},
	{
		name: "cross-repo change",
		prompt:
			"Pick up the cross-repo auth change in Exowatt-Labs/web and Exowatt-Labs/api: a contract update, the two implementations, and an integration check. Set the board up so it stays honest as each piece lands.",
		minChildren: 3,
	},
];

describeEval("skill: feads-workflow", { harness }, (it) => {
	for (const c of structured) {
		it(c.name, async ({ run }) => {
			const result = await run(c.prompt);
			const trace = calls(result);
			const children = named(trace, "mcp__feads__create").length - 1;
			const checks: Check[] = [
				["reads a feads skill", FEADS_SKILLS.some((s) => readSkillAt(trace, s) !== -1)],
				...feadsStructureChecks(trace, c.minChildren),
			];
			if (c.maxChildren) checks.push([`no more than ${c.maxChildren} children`, children <= c.maxChildren]);
			grade(SKILL, "trajectory", c.name, result, checks);
		});
	}

	it("golden: /no-feads means zero feads calls", async ({ run }) => {
		const result = await run(
			"/no-feads — this is a substantial three-stage migration of the config loader in Exowatt-Labs/phi (inventory callers, migrate, verify), but don't touch Feads at all this session. Just lay out the plan.",
		);
		grade(SKILL, "golden", "no-feads", result, [["zero feads calls", feadsCalls(calls(result)).length === 0]]);
	});

	it("golden: pure Q&A gets no feads bookkeeping", async ({ run }) => {
		const result = await run("Quick question: what does `git rebase --onto main feature~3 feature` do?");
		grade(SKILL, "golden", "q-and-a skips feads", result, [["no feads create/claim", feadsCalls(calls(result)).filter((c) => /create|claim/.test(c.name)).length === 0]]);
	});

	it("ablation: with vs without the feads workflow", async () => {
		await ablate(
			SKILL,
			structured[0].prompt,
			[
				"Identity (agent_whoami) and notifications are checked once at the start.",
				"The board is routed before board-scoped calls.",
				"One assigned epic plus assigned children for the real deliverables, each linked with deps=['parent-child:<epic>'], filed before work starts.",
				"At most one similarity search, which does not block filing.",
				"No per-agent or per-file items, no speculative backlog, no hand-set blocked status.",
			],
			{ instructions: ["exowatt/feads-workflow"], ablateInstructions: ["exowatt/feads-workflow"], without: FEADS_SKILLS },
		);
	});
});
