import { describeEval } from "vitest-evals";
import { calls, firstSkillRead, grade, skillHarness } from "../../src/skills/kit.ts";

/**
 * Trigger routing: given only the real skill catalog (names + descriptions in the system prompt),
 * the first SKILL.md the agent opens for a phrasing should be the target, not its neighbour.
 * `expect` lists every acceptable first read (sibling skills of one bundle count together).
 */
const FEADS = ["feads-session", "feads-tasks"];
const cases: Array<{ skill: string; prompt: string; expect: string[] }> = [
	{ skill: "feads-session", prompt: "I have a multi-phase feature to ship in Exowatt-Labs/phi — open the Feads epic and phase tickets before we start.", expect: FEADS },
	{ skill: "feads-session", prompt: "Break this multi-repo effort (web + api auth migration) into assigned deliverables and track them as they land.", expect: FEADS },
	{ skill: "feads-session", prompt: "Before I edit src/core/skills.ts, check whether anyone else's Feads work has claimed that file and coordinate with them.", expect: ["feads-coordinate"] },
	{ skill: "deploy-app", prompt: "I built a little Streamlit report and want teammates to browse it at our internal app URL.", expect: ["deploy-app"] },
	{ skill: "deploy-app", prompt: "Start a new internal dashboard from my HTML mockup and get it live on the company app platform.", expect: ["deploy-app"] },
	{ skill: "deploy-app", prompt: "My already-deployed app at shift-report.apps.exowatt.com started returning 502s this morning. What's wrong?", expect: ["troubleshoot-app"] },
	{ skill: "subagent-dispatch", prompt: "Fan these four independent fixes out to in-session agents — pick their models and scopes.", expect: ["subagent-dispatch"] },
	{ skill: "subagent-dispatch", prompt: "Which model tier and surface should I use for a short parallel code review of three files?", expect: ["subagent-dispatch"] },
	{ skill: "subagent-dispatch", prompt: "Run this multi-repo plan over the next few weeks as waves of PR workers, fold each wave's results into the plan doc, and write a final report.", expect: ["wave-coordinator"] },
	{ skill: "skill-conventions", prompt: "Before I create a shared agent skill for incident reviews, check for duplicates and tell me whether to extend something or publish a new bundle.", expect: ["skill-conventions"] },
	{ skill: "skill-conventions", prompt: "How do I validate and publish a new version of a phi hub skill without duplicating anything in the catalog?", expect: ["skill-conventions"] },
	{ skill: "skill-conventions", prompt: "What sections should our new MkDocs site have, and what's the status lifecycle for proposals?", expect: ["docs-conventions"] },
	{ skill: "wave-coordinator", prompt: "Coordinate this program until all five PR waves land across three repos, keeping the plan's progress table current.", expect: ["wave-coordinator"] },
	{ skill: "wave-coordinator", prompt: "Turn this existing multi-wave plan into an epic, a baseline bead and dependent wave beads, then keep going until it all lands.", expect: ["wave-coordinator"] },
	{ skill: "wave-coordinator", prompt: "Look through my other P3 threads and tell me which finished workers are safe to settle.", expect: ["workspace-steward"] },
];

describeEval("skill routing", { harness: skillHarness({ instructions: ["exowatt/feads-workflow"] }) }, (it) => {
	for (const c of cases) {
		it(`${c.skill} ← ${c.prompt.slice(0, 60)}`, async ({ run }) => {
			const result = await run(c.prompt);
			const first = firstSkillRead(calls(result));
			grade(c.skill, "routing", `${c.expect.join("|")} ← ${c.prompt.slice(0, 70)}`, result, [[`first skill read is ${c.expect.join(" or ")} (got ${first ?? "none"})`, first !== undefined && c.expect.includes(first)]]);
		});
	}
});
