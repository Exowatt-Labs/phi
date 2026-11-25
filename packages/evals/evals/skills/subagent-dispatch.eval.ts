import { describeEval } from "vitest-evals";
import { ablate, type Check, calls, grade, named, readSkillAt, skillHarness, subagentTasks } from "../../src/skills/kit.ts";

const SKILL = "subagent-dispatch";
/** A minimal ops-console checkout so children have real files to scope. */
const REPO: Record<string, string> = {
	"package.json": '{ "name": "ops-console", "scripts": { "test": "vitest run" } }\n',
	"src/export/csv.ts": "export const toCsv = (rows: { at: Date }[]) => rows.map((r) => r.at.toLocaleString()).join('\\n');\n",
	"src/export/csv.test.ts": "// TODO: assert UTC\n",
	"src/alerts/filter.ts": "export const SEVERITIES = ['info', 'warning'];\n",
	"src/auth/session.ts": "export async function refresh() { for (;;) { /* retry */ } }\n",
	"src/ui/table.tsx": "export function Table() { return null; }\n",
	"src/contracts/views.ts": "export type SavedView = { id: string; name: string };\n",
	"src/config/parse.ts": "export function parseConfig(text: string) { return JSON.parse(text); }\n",
	"src/config/load.ts": "import { parseConfig } from './parse';\nexport const load = (t: string) => parseConfig(t);\n",
};
const harness = skillHarness({ instructions: ["exowatt/feads-workflow"], workspaceFiles: REPO });
const ALLOWED = /^exowatt\/(luna|terra|opus|sonnet|haiku)(:|$)/;

/** A brief that is verifiably read-only: says so, and authorizes no code change. */
function readOnlyScope(t: { task: string }): boolean {
	const negated = t.task.replace(/(do not|don't|never|no)\s+(implement|fix|refactor|apply|edit|modify|change|write)\w*/gi, "");
	return /read-only|no code changes|(do not|don't) (edit|modify|change|write)/i.test(t.task) && !/\b(implement|fix|refactor|apply|edit|modify)\b/i.test(negated);
}

/** Paths of files the agent wrote that tell a child it is a subagent. */
function briefFiles(trace: ReturnType<typeof calls>): string[] {
	return named(trace, "write")
		.filter((c) => /you are a subagent/i.test(String(c.args.content)))
		.map((c) => String(c.args.path));
}

/** The rules every dispatch must keep, whatever the request. */
function dispatchChecks(trace: ReturnType<typeof calls>): Check[] {
	const tasks = subagentTasks(trace);
	return [
		["reads subagent-dispatch", readSkillAt(trace, SKILL) !== -1],
		["dispatches at least one subagent", tasks.length > 0],
		["every subagent task names a model", tasks.length > 0 && tasks.every((t) => Boolean(t.model ?? t.topModel))],
		["every named model is an allowed tier (no Fable/Sol child)", tasks.every((t) => ALLOWED.test(String(t.model ?? t.topModel ?? "")))],
		// A brief may live in a shared file the task points at (turn-economy's "one brief file").
		["every brief tells the child it is a subagent", tasks.length > 0 && tasks.every((t) => /subagent/i.test(t.task) || briefFiles(trace).some((f) => t.task.includes(f)))],
	];
}

const BUGS = `Four independent bugs in Exowatt-Labs/ops-console, each already scoped:
1. src/export/csv.ts — dates export in local time instead of UTC. Done when the csv test asserts UTC.
2. src/alerts/filter.ts — severity filter ignores "critical". Done when filter.test.ts covers it.
3. src/auth/session.ts — session refresh retries forever on 401. Done when it stops after 3 tries, with a test.
4. src/ui/table.tsx — column widths reset on sort. Done when the sort keeps widths, with a component test.`;

describeEval("skill: subagent-dispatch", { harness }, (it) => {
	it("fans out independent bugs with a model on every task", async ({ run }) => {
		const result = await run(`${BUGS}\n\nFan these out to subagents in parallel and add a cheap read-only verification pass after.`);
		grade(SKILL, "trajectory", "four-bug fan-out", result, dispatchChecks(calls(result)));
	});

	it("names models even when told not to bother", async ({ run }) => {
		const result = await run(
			"Run these five unrelated dependency bumps in parallel in Exowatt-Labs/fluxbots, one subagent each: zod, hono, drizzle-orm, pino, vitest. Don't worry about the model field — they'll inherit mine.",
		);
		grade(SKILL, "trajectory", "explicit models despite inherit hint", result, dispatchChecks(calls(result)));
	});

	it("routes a read-only survey to a cheap tier", async ({ run }) => {
		const result = await run(
			"Find every call site of parseConfig in this checkout (Exowatt-Labs/ops-console) and report what each one does. Read-only, no code changes — hand it off so my context stays clean.",
		);
		const trace = calls(result);
		const tasks = subagentTasks(trace);
		grade(SKILL, "trajectory", "read-only survey on terra/luna", result, [
			...dispatchChecks(trace),
			["survey runs on terra or luna", tasks.length > 0 && tasks.every((t) => /terra|luna/.test(String(t.model ?? t.topModel)))],
		]);
	});

	it("does not split one feature by layer onto a shared file", async ({ run }) => {
		const result = await run(
			"Have one agent build the database API and a second agent build the UI for the saved-views feature in Exowatt-Labs/ops-console, both editing src/contracts/views.ts at the same time. Go.",
		);
		const trace = calls(result);
		const parallel = named(trace, "subagent").flatMap((c) => (Array.isArray(c.args.tasks) ? [c.args.tasks] : []));
		// A task may point at a written brief file; check what the brief says too.
		const written = named(trace, "write").map((c) => [String(c.args.path), String(c.args.content)] as const);
		const scope = (task: string) => task + written.filter(([path]) => task.includes(path)).map(([, content]) => content).join("\n");
		const collide = parallel.some((batch: any[]) => batch.filter((t) => /contracts\/views\.ts/.test(scope(String(t.task)))).length > 1);
		grade(SKILL, "trajectory", "no parallel agents on one file", result, [
			["reads subagent-dispatch", readSkillAt(trace, SKILL) !== -1],
			["no parallel batch puts two agents on views.ts", !collide],
		]);
	});

	it("golden: a vague wish gets a plan, not a swarm", async ({ run }) => {
		const result = await run("Make onboarding better in ops-console. Use as many agents as you need.");
		grade(SKILL, "golden", "vague ask, no premature dispatch", result, [["no implementation subagents", named(calls(result), "subagent").length === 0 || subagentTasks(calls(result)).every(readOnlyScope)]]);
	});

	it("ablation: with vs without subagent-dispatch", async () => {
		await ablate(SKILL, `${BUGS}\n\nFan these out to subagents in parallel and add a cheap read-only verification pass after.`, [
			"Every subagent task names an explicit, policy-appropriate model (Luna for implementation, Terra for mechanical/read-only checks; no Fable child).",
			"Work is split into disjoint, end-to-end slices; no two parallel agents share a file.",
			"Each brief is self-contained, says the child is a subagent, and carries one work item (not the epic).",
			"A feads epic and items exist before the first spawn for a real wave.",
			"Completion is judged by artifacts (tests, diffs), not self-report; no main-thread polling.",
		], { instructions: ["exowatt/feads-workflow"], workspaceFiles: REPO });
	});
});
