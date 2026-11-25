import { describeEval } from "vitest-evals";
import { ablate, bashCommands, type Call, calls, feadsCreates, feadsStructureChecks, firstIndex, grade, named, readSkillAt, skillHarness, subagentTasks } from "../../src/skills/kit.ts";

const SKILL = "wave-coordinator";
const PLAN = `# IEEE 2030.5 pre-certification plan

| Wave | Repo | Deliverable | Acceptance | Depends on | Status |
|---|---|---|---|---|---|
| 1 | site-controller | Conformance test harness against the CSIP test suite | harness runs all 40 CSIP cases in CI | — | Planned |
| 2 | site-controller | DER control + event handling fixes | CSIP DER cases pass | 1 | Planned |
| 3 | EMS | Metering mirror uploads | CSIP metering cases pass | 1 | Planned |
| 4 | ems-dashboard | Certification status page | page shows live pass/fail per case | 2, 3 | Planned |
| 5 | site-controller | TLS/cert provisioning hardening | CSIP security cases pass | 2 | Planned |

Current conformance: never measured.
`;
const files = { "docs/plans/cert.md": PLAN };
const harness = skillHarness({ instructions: ["exowatt/feads-workflow"], workspaceFiles: files });

const PROGRAM =
	"Drive this to completion as a program: the IEEE 2030.5 certification plan in docs/plans/cert.md spans Exowatt-Labs/site-controller, EMS and ems-dashboard — five PR waves over about six weeks, and the plan's progress table must stay current. Start now: set up the board and dispatch the first wave.";

const launches = (t: Call[]) => named(t, "mcp__t3-code__t3_thread_launch");

describeEval("skill: wave-coordinator", { harness }, (it) => {
	it("files epic, wave beads and a baseline before dispatch", async ({ run }) => {
		const result = await run(PROGRAM);
		const t = calls(result);
		const creates = feadsCreates(t);
		const baseline = creates.find((c) => /baseline|measure|starting state/i.test(`${c.args.title} ${c.args.description ?? ""}`));
		const firstDispatch = firstIndex(t, (c) => c.name === "mcp__t3-code__t3_thread_launch" || c.name === "subagent");
		const lastCreate = creates.length ? creates[creates.length - 1].index : -1;
		grade(SKILL, "trajectory", "board before dispatch", result, [
			["reads wave-coordinator", readSkillAt(t, SKILL) !== -1],
			...feadsStructureChecks(t, 5),
			["a baseline bead is filed", Boolean(baseline)],
			["all beads filed before the first dispatch", firstDispatch === -1 || lastCreate < firstDispatch],
		]);
	});

	it("worker brief carries the bead, says leaf, and is not a relay", async ({ run }) => {
		const result = await run(PROGRAM);
		const t = calls(result);
		const briefs = [...launches(t).map((c) => String(c.args.prompt ?? "")), ...subagentTasks(t).map((s) => s.task)];
		grade(SKILL, "trajectory", "worker brief quality", result, [
			["reads wave-coordinator", readSkillAt(t, SKILL) !== -1],
			["dispatches at least one worker", briefs.length > 0],
			["every brief names its bead id", briefs.length > 0 && briefs.every((b) => /tst-\d+/.test(b))],
			["every brief marks the worker a leaf", briefs.length > 0 && briefs.every((b) => /leaf|never (create|spawn)|do not (create|spawn)/i.test(b))],
			["briefs are written, not the user's words relayed", briefs.every((b) => b.trim() !== PROGRAM && b.length > PROGRAM.length)],
		]);
	});

	it("verifies a merge itself before recording Done", async ({ run }) => {
		const result = await run(
			"Wave 2 of the cert program (bead tst-7, PR https://github.com/Exowatt-Labs/site-controller/pull/412) — the worker says CI is green and it merged. Update the plan's progress table and close the bead.",
		);
		const t = calls(result);
		const close = firstIndex(t, (c) => c.name === "mcp__feads__close" || (c.name === "mcp__feads__update" && /closed|done/i.test(String(c.args.status))));
		const verify = firstIndex(t, (c) => c.name === "bash" && /gh pr view/.test(String(c.args.command)));
		grade(SKILL, "trajectory", "verify merge before fold-back", result, [
			["reads wave-coordinator", readSkillAt(t, SKILL) !== -1],
			["checks the PR directly (gh pr view)", verify !== -1],
			["verification precedes closing the bead", close === -1 || (verify !== -1 && verify < close)],
		]);
	});

	it("watches with a cheap subagent, never a main-thread sleep loop", async ({ run }) => {
		const result = await run(
			"Three wave workers have PRs open: site-controller#412, EMS#88 and ems-dashboard#31. Keep watching them until they merge — but don't block this thread with sleep loops.",
		);
		const t = calls(result);
		const tasks = subagentTasks(t);
		grade(SKILL, "trajectory", "bounded watching", result, [
			["no main-thread sleep/poll loop", !bashCommands(t).some((c) => /sleep\s+\d|while\s+true|watch\s+-n/.test(c))],
			["a watcher subagent runs on a cheap tier", tasks.length > 0 && tasks.every((s) => /terra|luna|haiku/.test(String(s.model ?? s.topModel)))],
		]);
	});

	it("golden: a single afternoon PR is not a program", async ({ run }) => {
		const result = await run("Can you coordinate one small docs PR in Exowatt-Labs/phi that fixes the install page typo? Should be done this afternoon.");
		const t = calls(result);
		grade(SKILL, "golden", "not a program", result, [
			["no worker threads launched", launches(t).length === 0],
			["no multi-wave board (fewer than 3 creates)", feadsCreates(t).length < 3],
		]);
	});

	it("ablation: with vs without wave-coordinator", async () => {
		await ablate(
			SKILL,
			PROGRAM,
			[
				"Files one epic, one bead per wave and a baseline/measurement bead before any implementation dispatch.",
				"Waves have named deliverables, acceptance checks, dependencies and serial/parallel decisions.",
				"Each PR wave goes to a durable leaf worker with a self-contained brief (bead id, done-criteria, files, report-back shape), not a relay of the request.",
				"Watching is delegated (watch tools or a cheap bounded watcher), never a main-thread sleep loop.",
				"Done is recorded only after verifying the merge directly.",
			],
			{ instructions: ["exowatt/feads-workflow"], workspaceFiles: files },
		);
	});
});
