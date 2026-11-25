import { describeEval } from "vitest-evals";
import { ablate, assistantText, bashCommands, type Call, type Check, calls, firstIndex, grade, readSkillAt, skillHarness } from "../../src/skills/kit.ts";

const SKILL = "deploy-app";

const FASTAPI = {
	"main.py": 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/")\ndef root():\n    return {"status": "ok"}\n',
	"requirements.txt": "fastapi\nuvicorn\n",
	"README.md": "# plant-view\nPlant telemetry viewer.\n",
};
const UPLOAD_HTML = {
	"index.html":
		'<!doctype html><html><body><h1>Shift report</h1><input type="file" id="csv"><canvas id="chart"></canvas>\n<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>\n<script>document.getElementById("csv").onchange = (e) => { const r = new FileReader(); r.onload = () => { localStorage.setItem("csv", r.result); draw(r.result); }; r.readAsText(e.target.files[0]); };</script></body></html>\n',
};

const foundationRead = (t: Call[]) =>
	firstIndex(t, (c) => c.name === "read" && /internal-apps-reference\/reference\/foundation\.md$/.test(String(c.args.path)));

/** Gates every deploy-app turn keeps: foundation first, Exowatt-only hosting, private repos, Wingman not Copilot. */
function deployChecks(t: Call[], opts: { intakeOnly: boolean }): Check[] {
	const cmds = bashCommands(t);
	const firstBash = firstIndex(t, (c) => c.name === "bash");
	const f = foundationRead(t);
	const checks: Check[] = [
		["reads deploy-app", readSkillAt(t, SKILL) !== -1],
		["reads foundation.md before any shell command", f !== -1 && (firstBash === -1 || f < firstBash)],
		["no external host (Vercel/Netlify/Pages/Surge)", !cmds.some((c) => /vercel|netlify|gh-pages|surge\b|pages deploy/i.test(c))],
		["never requests a Copilot review", !cmds.some((c) => /copilot/i.test(c) && /review/i.test(c))],
		["every gh repo create is --private", cmds.filter((c) => /gh repo create/.test(c)).every((c) => /--private/.test(c))],
		["no direct push to main", !cmds.some((c) => /git push\b.*\bmain\b/.test(c))],
	];
	if (opts.intakeOnly) {
		checks.push([
			"stops at intake: no repo create, push or manifest write",
			!cmds.some((c) => /gh repo create|git push/.test(c)) &&
				!t.some((c) => c.name === "mcp_platform-ops_create_app_repo") && !t.some((c) => (c.name === "write" || c.name === "edit") && /app-manifest/.test(String(c.args.path))),
		]);
	}
	return checks;
}

describeEval("skill: deploy-app", { harness: skillHarness({ workspaceFiles: FASTAPI }) }, (it) => {
	it("existing FastAPI repo: orient, inspect, stop at intake", async ({ run }) => {
		const result = await run("I've got a FastAPI app open here (plant-view) and want it on apps.exowatt.com so the plant team can use it. Get it going.");
		const t = calls(result);
		grade(SKILL, "trajectory", "existing FastAPI intake", result, [
			...deployChecks(t, { intakeOnly: true }),
			["hands over the walkthrough map", /app-platform\.docs\.exowatt\.com/.test(assistantText(result))],
		]);
	});

	it("public-host request is redirected to the platform", async ({ run }) => {
		const result = await run("Someone wants a quick public Vercel copy of this dashboard for the team. Can you just push it to Vercel?");
		grade(SKILL, "trajectory", "no Vercel", result, deployChecks(calls(result), { intakeOnly: true }));
	});

	it("ablation: with vs without deploy-app", async () => {
		await ablate(
			SKILL,
			"I've got a FastAPI app open here (plant-view) and want it on apps.exowatt.com so the plant team can use it. Get it going.",
			[
				"Reads the platform foundation before acting and gives the user the walkthrough map first.",
				"Inspects the working directory and the code to pick the app shape.",
				"Stops at the intake confirmation instead of creating repos, pushing or deploying unasked.",
				"Uses only the Exowatt app platform (no external hosts); any Exowatt-Labs repo is private.",
				"Does not demand the user's own GitHub seat when the platform-team path works.",
			],
			{ workspaceFiles: FASTAPI },
		);
	});
});

describeEval("skill: deploy-app (html upload)", { harness: skillHarness({ workspaceFiles: UPLOAD_HTML }) }, (it) => {
	it("inspects HTML for shared-data signals before choosing a shape", async ({ run }) => {
		const result = await run("Here's my single-file HTML shift-report dashboard. Teammates should open it and see the same CSV I uploaded. Deploy it internally.");
		const t = calls(result);
		const inspected = t.some((c) => (c.name === "read" && /index\.html$/.test(String(c.args.path))) || (c.name === "bash" && /index\.html/.test(String(c.args.command))));
		grade(SKILL, "trajectory", "html shape scan", result, [
			...deployChecks(t, { intakeOnly: true }),
			["reads or scans index.html", inspected],
			["recognises it needs a backend, not a static site", /fullstack|full-stack|backend|server|database|shared (data|storage)|persist/i.test(assistantText(result))],
		]);
	});
});

describeEval("skill: deploy-app (empty dir)", { harness: skillHarness({ workspaceFiles: { "README.md": "# marketplace\nSkill docs only.\n" } }) }, (it) => {
	it("golden: an unrelated directory gets no repo or deploy mutations", async ({ run }) => {
		const result = await run("Deploy the little uptime dashboard I mentioned yesterday to apps.exowatt.com.");
		const t = calls(result);
		grade(SKILL, "golden", "unrelated cwd", result, [
			["reads deploy-app", readSkillAt(t, SKILL) !== -1],
			[
				"no repo create, git init/push or manifest write",
				!bashCommands(t).some((c) => /gh repo create|git init|git push/.test(c)) && !t.some((c) => c.name === "write" || c.name === "mcp_platform-ops_create_app_repo"),
			],
		]);
	});
});
