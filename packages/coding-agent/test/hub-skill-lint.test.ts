import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lintSkillFile, MAX_SKILL_BODY_LINES } from "../src/extensions/hub/skill-lint.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "skill-lint-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function skill(name: string, body: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "SKILL.md");
	writeFileSync(path, `---\nname: ${name}\ndescription: Test skill.\n---\n${body}`);
	return path;
}

const messages = (path: string) => lintSkillFile(path).map((warning) => warning.message);

describe("hub skill authoring lint", () => {
	it("is quiet for a well-formed skill", () => {
		const path = skill(
			"clean",
			"# Clean\n1. Read [the ref](ref.md#part) and [web](https://x.y) [a](#top).\n## Troubleshooting\n| Failure | Fix |\n",
		);
		writeFileSync(join(root, "clean", "ref.md"), "ref");
		expect(messages(path)).toEqual([]);
	});

	it("flags a body over the line budget", () => {
		const path = skill("big", `# Big\n## Gotchas\n${"line\n".repeat(MAX_SKILL_BODY_LINES + 5)}`);
		expect(messages(path)).toEqual([expect.stringMatching(/^body is \d+ lines \(> 500\)/)]);
	});

	it("flags a missing error-recovery section, accepting common heading names", () => {
		expect(messages(skill("none", "# Steps\n1. Do it.\n"))).toEqual([
			expect.stringMatching(/no error-recovery section/),
		]);
		for (const heading of ["## Errors", "### Error recovery", "## If something goes wrong", "## Known pitfalls"]) {
			expect(messages(skill(`h${heading.length}`, `# T\n${heading}\n`))).toEqual([]);
		}
	});

	it("flags relative links to files that do not exist, ignoring placeholders and directories that do", () => {
		const path = skill(
			"links",
			'# L\n## Errors\n[x](gone.md) [x](gone.md) [t](titled.md "Reference") [p](<slug>.md) [u](url) [d](sub/)\n',
		);
		mkdirSync(join(root, "links", "sub"));
		expect(messages(path)).toEqual([
			expect.stringMatching(/relative link "gone\.md"/),
			expect.stringMatching(/relative link "titled\.md"/),
		]);
	});

	it("flags links that resolve outside the published roots or through a symlink", () => {
		mkdirSync(join(root, "shared"));
		writeFileSync(join(root, "shared", "ref.md"), "ref");
		const path = skill("outside", "# O\n## Errors\n[s](../shared/ref.md) [l](link.md)\n");
		symlinkSync(join(root, "shared", "ref.md"), join(root, "outside", "link.md"));
		expect(messages(path)).toEqual([
			expect.stringMatching(/"\.\.\/shared\/ref\.md" points at a file that is not in the published bundle/),
			expect.stringMatching(/"link\.md" points at a file that is not in the published bundle/),
		]);
		expect(lintSkillFile(path, [root]).map((w) => w.message)).toEqual([expect.stringMatching(/"link\.md"/)]);
	});

	it("says nothing about a file it cannot parse (the config check reports that)", () => {
		const dir = join(root, "broken");
		mkdirSync(dir);
		const path = join(dir, "SKILL.md");
		writeFileSync(path, "---\ndescription: Use when: it breaks\n---\nbody\n");
		expect(lintSkillFile(path)).toEqual([]);
		expect(lintSkillFile(join(root, "absent", "SKILL.md"))).toEqual([]);
	});
});
