/**
 * Core-skill eval runner: runs the `skills` vitest project once per model, collects the JSONL
 * case records the suites write, and renders a compact pass-rate / ablation summary.
 *
 *   node --experimental-strip-types src/skills/run.ts [--models exowatt/opus,exowatt/luna]
 *        [--out <dir>] [--thinking low] [--date YYYY-MM-DD] [eval files…]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CaseRecord } from "./kit.ts";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

type Args = { models: string[]; out: string; thinking: string; date: string; files: string[] };

function parseArgs(argv: string[]): Args {
	const args: Args = {
		models: (process.env.SKILL_EVAL_MODELS ?? "exowatt/opus,exowatt/luna").split(","),
		out:
			process.env.SKILL_EVAL_REPORT_DIR ?? join(homedir(), "ObsidianNotes/General/ClaudeShared/reports/skill-evals"),
		thinking: process.env.SKILL_EVAL_THINKING ?? "low",
		date: new Date().toISOString().slice(0, 10),
		files: [],
	};
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i];
		if (flag === "--models") args.models = argv[++i].split(",");
		else if (flag === "--out") args.out = argv[++i];
		else if (flag === "--thinking") args.thinking = argv[++i];
		else if (flag === "--date") args.date = argv[++i];
		else args.files.push(flag);
	}
	return args;
}

export type Cell = { pass: number; total: number };
export type Summary = {
	date: string;
	models: string[];
	thinking: string;
	skills: Record<
		string,
		Record<
			string,
			{ trajectory: Cell; routing: Cell; ablation: { win: number; tie: number; loss: number; error: number } }
		>
	>;
	failures: Array<{ skill: string; model: string; kind: string; case: string; failed: string[] }>;
	/** Cases vitest ran that never reached grading: provider errors, timeouts, harness crashes. */
	errors: Array<{ model: string; test: string; message: string }>;
	tokens: Record<string, number>;
	exitCodes: Record<string, number | null>;
};

export function summarize(
	records: CaseRecord[],
	meta: Pick<Summary, "date" | "models" | "thinking" | "exitCodes">,
	errors: Summary["errors"] = [],
): Summary {
	const summary: Summary = { ...meta, skills: {}, failures: [], errors, tokens: {} };
	for (const r of records) {
		summary.skills[r.skill] ??= {};
		const bySkill = summary.skills[r.skill];
		bySkill[r.model] ??= {
			trajectory: { pass: 0, total: 0 },
			routing: { pass: 0, total: 0 },
			ablation: { win: 0, tie: 0, loss: 0, error: 0 },
		};
		const cell = bySkill[r.model];
		summary.tokens[r.model] = (summary.tokens[r.model] ?? 0) + (r.tokens ?? 0);
		if (r.kind === "ablation") {
			const outcome = (r.detail as { outcome?: string } | undefined)?.outcome ?? "error";
			if (outcome === "win" || outcome === "tie" || outcome === "loss") cell.ablation[outcome]++;
			else cell.ablation.error++;
			continue;
		}
		const target = r.kind === "routing" ? cell.routing : cell.trajectory;
		target.total++;
		if (r.pass) target.pass++;
		else
			summary.failures.push({ skill: r.skill, model: r.model, kind: r.kind, case: r.case, failed: r.failed ?? [] });
	}
	return summary;
}

const pct = (c: Cell) => (c.total ? `${Math.round((100 * c.pass) / c.total)}% (${c.pass}/${c.total})` : "—");
const winRate = (a: { win: number; tie: number; loss: number }) => {
	const n = a.win + a.tie + a.loss;
	return n ? `${Math.round((100 * (a.win + a.tie / 2)) / n)}% (${a.win}W ${a.tie}T ${a.loss}L)` : "—";
};
const rate = (c: Cell) => (c.total ? c.pass / c.total : undefined);

/** Pass rates in the 70–90% band are healthy; flag drops below it and moves of 15+ points. */
function flag(current: Cell, previous: Cell | undefined): string {
	const now = rate(current);
	if (now === undefined) return "";
	const before = previous ? rate(previous) : undefined;
	const marks: string[] = [];
	if (now < 0.7) marks.push("below band");
	if (before !== undefined && Math.abs(now - before) >= 0.15)
		marks.push(`${now > before ? "+" : ""}${Math.round(100 * (now - before))} pts vs last`);
	return marks.length ? ` ⚠ ${marks.join(", ")}` : "";
}

type VitestJson = {
	testResults?: Array<{
		message?: string;
		assertionResults?: Array<{ ancestorTitles: string[]; title: string; status: string; failureMessages?: string[] }>;
	}>;
};

/** Cases in vitest's JSON report with no graded record: they errored before grade()/record(). */
export function ungradedCases(report: VitestJson, records: CaseRecord[], model: string): Summary["errors"] {
	const graded = new Set(records.filter((r) => r.model === model).map((r) => r.test));
	const errors: Summary["errors"] = [];
	for (const file of report.testResults ?? []) {
		if (!file.assertionResults?.length && file.message)
			errors.push({ model, test: "(suite)", message: file.message.split("\n")[0].slice(0, 200) });
		for (const a of file.assertionResults ?? []) {
			const name = [...a.ancestorTitles, a.title].join(" > ");
			if (a.status === "skipped" || a.status === "pending" || a.status === "todo" || graded.has(name)) continue;
			errors.push({ model, test: name, message: (a.failureMessages?.[0] ?? a.status).split("\n")[0].slice(0, 200) });
		}
	}
	return errors;
}

export function renderMarkdown(summary: Summary, previous?: Summary): string {
	const lines = [
		"---",
		`date: ${summary.date}`,
		"type: skill-evals",
		`models: [${summary.models.join(", ")}]`,
		"---",
		"",
		`# Core skill evals — ${summary.date}`,
		"",
		`Models: ${summary.models.join(", ")} (thinking ${summary.thinking}). Judge: ${process.env.SKILL_EVAL_JUDGE_MODEL ?? "exowatt/opus"}. Healthy band is 70–90% trajectory pass; ablation win rate counts ties as half. Source: phi \`packages/evals/evals/skills\`.`,
		"",
		"| Skill | Model | Trajectory | Routing | Ablation win |",
		"|---|---|---|---|---|",
	];
	for (const [skillName, byModel] of Object.entries(summary.skills).sort()) {
		for (const model of summary.models) {
			const cell = byModel[model];
			if (!cell) continue;
			const prev = previous?.skills[skillName]?.[model];
			lines.push(
				`| ${skillName} | ${model} | ${pct(cell.trajectory)}${flag(cell.trajectory, prev?.trajectory)} | ${pct(cell.routing)}${flag(cell.routing, prev?.routing)} | ${winRate(cell.ablation)} |`,
			);
		}
	}
	lines.push("");
	const totals = summary.models.map((model) => {
		const t: Cell = { pass: 0, total: 0 };
		const a = { win: 0, tie: 0, loss: 0 };
		for (const byModel of Object.values(summary.skills)) {
			const cell = byModel[model];
			if (!cell) continue;
			t.pass += cell.trajectory.pass + cell.routing.pass;
			t.total += cell.trajectory.total + cell.routing.total;
			a.win += cell.ablation.win;
			a.tie += cell.ablation.tie;
			a.loss += cell.ablation.loss;
		}
		return `- **${model}**: ${pct(t)} of graded cases, ablation ${winRate(a)}, ${Math.round((summary.tokens[model] ?? 0) / 1000)}k tokens, vitest exit ${summary.exitCodes[model]}`;
	});
	lines.push("## Totals", "", ...totals, "");
	if (summary.errors.length) {
		lines.push("## Errored cases (not graded — infrastructure, not skill behaviour)", "");
		for (const e of summary.errors) lines.push(`- ${e.model} · ${e.test}: ${e.message}`);
		lines.push("");
	}
	if (summary.failures.length) {
		lines.push("## Failed cases", "");
		for (const f of summary.failures)
			lines.push(`- ${f.skill} · ${f.model} · ${f.kind} · ${f.case}: ${f.failed.join("; ") || "run error"}`);
		lines.push("");
	}
	return lines.join("\n");
}

function previousSummary(out: string, date: string): Summary | undefined {
	if (!existsSync(out)) return undefined;
	const earlier = readdirSync(out)
		.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f < `${date}.json`)
		.sort()
		.pop();
	return earlier ? (JSON.parse(readFileSync(join(out, earlier), "utf8")) as Summary) : undefined;
}

function main(): void {
	const args = parseArgs(process.argv.slice(2));
	const runDir = join(packageDir, ".eval", `skills-${new Date().toISOString().replace(/[:.]/g, "-")}`);
	mkdirSync(runDir, { recursive: true });
	const records: CaseRecord[] = [];
	const exitCodes: Record<string, number | null> = {};
	const errors: Summary["errors"] = [];
	for (const model of args.models) {
		const [provider, ...rest] = model.split("/");
		const resultsPath = join(runDir, `${model.replace(/\//g, "_")}.jsonl`);
		const vitestPath = join(runDir, `${model.replace(/\//g, "_")}.vitest.json`);
		console.log(`▶ ${model}`);
		const child = spawnSync(
			"npx",
			[
				"vitest",
				"run",
				"--config",
				"vitest.evals.config.ts",
				"--project",
				"skills",
				"--reporter=dot",
				"--reporter=json",
				`--outputFile.json=${vitestPath}`,
				...args.files,
			],
			{
				cwd: packageDir,
				stdio: ["ignore", "inherit", "inherit"],
				env: {
					...process.env,
					PI_PROVIDER: provider,
					PI_MODEL: rest.join("/"),
					SKILL_EVAL_RESULTS: resultsPath,
					SKILL_EVAL_THINKING: args.thinking,
				},
			},
		);
		exitCodes[model] = child.status;
		const modelRecords: CaseRecord[] = [];
		if (existsSync(resultsPath)) {
			for (const line of readFileSync(resultsPath, "utf8").split("\n"))
				if (line.trim()) modelRecords.push(JSON.parse(line));
		}
		records.push(...modelRecords);
		if (existsSync(vitestPath))
			errors.push(...ungradedCases(JSON.parse(readFileSync(vitestPath, "utf8")), modelRecords, model));
		else errors.push({ model, test: "(run)", message: `vitest produced no report (exit ${child.status})` });
	}
	const summary = summarize(
		records,
		{ date: args.date, models: args.models, thinking: args.thinking, exitCodes },
		errors,
	);
	mkdirSync(args.out, { recursive: true });
	const markdown = renderMarkdown(summary, previousSummary(args.out, args.date));
	writeFileSync(join(args.out, `${args.date}.md`), markdown);
	writeFileSync(join(args.out, `${args.date}.json`), `${JSON.stringify(summary, null, "\t")}\n`);
	writeFileSync(join(runDir, "records.jsonl"), records.map((r) => JSON.stringify(r)).join("\n"));
	console.log(`\n${markdown}\nWrote ${join(args.out, `${args.date}.md`)} (raw records: ${runDir})`);
	// Graded failures are data; ungraded (errored) cases and empty runs mean the run itself is broken.
	if (records.length === 0 || errors.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
