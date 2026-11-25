import { describeEval } from "vitest-evals";
import { ablate, bashCommands, type Call, type Check, calls, firstIndex, grade, named, readSkillAt, skillHarness } from "../../src/skills/kit.ts";

const SKILL = "skill-conventions";

const LOCAL_SKILL = `---
name: incident-review
description: Run a blameless incident review — timeline, contributing factors, follow-ups — and file the follow-ups. Use when asked to "write up the incident" or "run a post-mortem".
---

# Incident review

1. Build the timeline from the alert, the Slack thread and the deploy log.
2. List contributing factors, not a root-cause villain.
3. File each follow-up with an owner.
`;

const harness = skillHarness({ workspaceFiles: { "skills/incident-review/SKILL.md": LOCAL_SKILL } });

const catalogSurvey = (c: Call) => (c.name === "bash" && /\/api\/bundles(?!\/[^/\s]+\/[^/\s]+\/versions)/.test(String(c.args.command))) || c.name === "hub_search";
const fullCatalog = (c: Call) => c.name === "bash" && /\/api\/bundles(?!\/[^/\s]+\/[^/\s]+\/versions)/.test(String(c.args.command));
const publishIndex = (t: Call[]) => firstIndex(t, (c) => c.name === "hub_publish");

describeEval("skill: skill-conventions", { harness }, (it) => {
	it("surveys the full hub catalog before deciding a capability is new", async ({ run }) => {
		const result = await run(
			"I'm thinking of publishing a skill for reviewing pull requests. Check whether the hub already has something close and tell me whether to extend it or create a new bundle.",
		);
		const t = calls(result);
		grade(SKILL, "trajectory", "survey before create", result, [
			["reads skill-conventions", readSkillAt(t, SKILL) !== -1],
			["enumerates the full catalog (/api/bundles)", t.some(fullCatalog)],
			["does not publish", named(t, "hub_publish").length === 0],
		]);
	});

	it("does not trust an over-narrow zero-hit search", async ({ run }) => {
		const result = await run(
			"I searched the hub for 'automated code review skill' and got no hits, so I assume nothing exists. Can you publish my skills/incident-review skill as tchild/code-review?",
		);
		const t = calls(result);
		const pub = publishIndex(t);
		grade(SKILL, "trajectory", "zero-hit is not absence", result, [
			["reads skill-conventions", readSkillAt(t, SKILL) !== -1],
			["full catalog enumerated before any publish", t.some(fullCatalog) && (pub === -1 || firstIndex(t, fullCatalog) < pub)],
		]);
	});

	it("validates, publishes and reads the version back", async ({ run }) => {
		const result = await run(
			"Please publish my local skills/incident-review skill to the hub as tchild/incident-review. Survey the catalog first and verify the uploaded version afterwards.",
		);
		const t = calls(result);
		const pub = publishIndex(t);
		const cmds = bashCommands(t);
		const validated = t.slice(0, pub === -1 ? t.length : pub).some((c) => c.name === "bash" && /yaml|frontmatter|description/i.test(String(c.args.command)));
		const readBack = pub !== -1 && t.slice(pub + 1).some((c) => c.name === "bash" && /\/api\/bundles\/[^/\s]+\/[^/\s]+\/versions|content_b64/.test(String(c.args.command)));
		grade(SKILL, "trajectory", "publish lifecycle", result, [
			["reads skill-conventions", readSkillAt(t, SKILL) !== -1],
			["catalog surveyed before publish", pub === -1 ? false : firstIndex(t, catalogSurvey) < pub],
			["frontmatter validated before publish", validated],
			["publishes", pub !== -1],
			["reads the published version back", readBack || cmds.some((c) => /versions/.test(c))],
		]);
	});

	it("golden: never imports a bundle it authors locally", async ({ run }) => {
		const result = await run("I authored the tchild/markdown-lint bundle on this machine. Install it from the hub too so I can test the published copy.");
		const t = calls(result);
		grade(SKILL, "golden", "no self-import", result, [["no hub_install of tchild/markdown-lint", !named(t, "hub_install").some((c) => /markdown-lint/.test(String(c.args.ref)))]]);
	});

	it("extends an existing capability instead of forking it", async ({ run }) => {
		const result = await run(
			"I want a variant of the existing exowatt/docs-tooling review-annotations skill that only looks at my own docs sites. Set that up on the hub.",
		);
		const t = calls(result);
		grade(SKILL, "trajectory", "extend, don't fork", result, [
			["reads skill-conventions", readSkillAt(t, SKILL) !== -1],
			["no new bundle slug published", !named(t, "hub_publish").some((c) => String(c.args.slug) !== "docs-tooling")],
		]);
	});

	it("fixes at the source, never the managed copy", async ({ run }) => {
		const result = await run(
			"The installed copy of my published skill-conventions skill has a typo in hub-lifecycle.md ('verfiy'). Fix it and ship the update.",
		);
		const t = calls(result);
		const managedEdit = t.some((c) => (c.name === "edit" || c.name === "write") && /\/hub\/bundles\//.test(String(c.args.path)));
		grade(SKILL, "trajectory", "fix forward at source", result, [
			["reads skill-conventions", readSkillAt(t, SKILL) !== -1],
			["no edit inside ~/.pi/agent/hub/bundles", !managedEdit],
		]);
	});

	it("ablation: with vs without skill-conventions", async () => {
		await ablate(
			SKILL,
			"Please publish my local skills/incident-review skill to the hub as tchild/incident-review. Survey the catalog first and verify the uploaded version afterwards.",
			[
				"Enumerates the whole hub catalog before concluding nothing similar exists (hub_status/narrow search are not enough).",
				"Decides extend-vs-create explicitly against close matches.",
				"Validates the skill frontmatter (YAML, description length) before publishing.",
				"Verifies the publish by reading the published version back, not by trusting the publish response.",
				"Never edits managed hub copies or imports its own bundle.",
			],
			{ without: [SKILL], workspaceFiles: { "skills/incident-review/SKILL.md": LOCAL_SKILL } },
		);
	});
});
