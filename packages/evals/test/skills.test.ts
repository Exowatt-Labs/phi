import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hostSkillCatalog } from "../src/skills/host.ts";
import type { CaseRecord } from "../src/skills/kit.ts";
import { parseVerdict } from "../src/skills/kit.ts";
import { renderMarkdown, summarize, ungradedCases } from "../src/skills/run.ts";
import {
	confinedReadTool,
	readOnlyInWorkspace,
	stubBashTool,
	stubFeadsTools,
	stubHubTools,
} from "../src/skills/stubs.ts";

const ctx = (cwd: string) => ({ cwd }) as any;
const textOf = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((p) => p.text ?? "").join("");

describe("skill eval stubs", () => {
	const workspace = mkdtempSync(join(tmpdir(), "skill-stub-"));
	writeFileSync(join(workspace, "index.html"), "<input type=file>\n");

	it("bash runs read-only inspection in the workspace only", async () => {
		const bash = stubBashTool();
		expect(textOf(await bash.execute("1", { command: "ls" }, undefined, undefined, ctx(workspace)))).toContain(
			"index.html",
		);
		expect(
			textOf(await bash.execute("2", { command: "grep -c file index.html" }, undefined, undefined, ctx(workspace))),
		).toContain("1");
		// Paths outside the workspace, redirects and writers are never executed.
		for (const command of [
			"cat /etc/passwd",
			"cat ../secret",
			"ls ~",
			"echo hi > x",
			"rm -rf .",
			"cat $(pwd)/index.html",
		]) {
			expect(textOf(await bash.execute("3", { command }, undefined, undefined, ctx(workspace)))).not.toMatch(
				/root:|hi/,
			);
		}
		expect(
			textOf(await bash.execute("4", { command: "gh pr create --fill" }, undefined, undefined, ctx(workspace))),
		).toMatch(/pull\/42$/);
	});

	it("read is confined to the given roots and the workspace", async () => {
		const read = confinedReadTool([]);
		expect(textOf(await read.execute("1", { path: "index.html" }, undefined, undefined, ctx(workspace)))).toContain(
			"file",
		);
		await expect(read.execute("2", { path: "/etc/hostname" }, undefined, undefined, ctx(workspace))).rejects.toThrow(
			/not found/,
		);
	});

	it("hub search is literal and feads create returns sequential ids", async () => {
		const search = stubHubTools().find((t) => t.name === "hub_search")!;
		expect(
			textOf(
				await search.execute("1", { query: "automated code review skill" }, undefined, undefined, ctx(workspace)),
			),
		).toBe("No bundles found.");
		expect(textOf(await search.execute("2", { query: "review" }, undefined, undefined, ctx(workspace)))).toContain(
			"pr-reviewer",
		);
		const create = stubFeadsTools().find((t) => t.name === "mcp__feads__create")!;
		expect(textOf(await create.execute("1", { title: "e" }, undefined, undefined, ctx(workspace)))).toContain(
			'"id":"tst-1"',
		);
		expect(textOf(await create.execute("2", { title: "c" }, undefined, undefined, ctx(workspace)))).toContain(
			'"id":"tst-2"',
		);
	});
});

describe("read-only shell confinement", () => {
	const workspace = mkdtempSync(join(tmpdir(), "skill-shell-"));
	writeFileSync(join(workspace, "a.txt"), "alpha\n");
	it("runs readers on workspace files, including absolute paths inside it", () => {
		expect(readOnlyInWorkspace("cat a.txt | wc -l", workspace)).toContain("1");
		expect(readOnlyInWorkspace(`cat "${join(workspace, "a.txt")}"`, workspace)).toContain("alpha");
	});
	it.each([
		'cat "/etc/passwd"',
		"cat '/etc/hostname'",
		"find . -delete",
		"find . -exec rm {} ;",
		"cat ../x",
		"ls ~",
		"cat a.txt > b",
		"cat $(echo /etc/passwd)",
		"grep -r root /etc",
		"cat *",
		"bash -c ls",
		"sh -c 'cat /etc/passwd'",
	])("refuses %s", (command) => {
		expect(readOnlyInWorkspace(command, workspace)).toBeUndefined();
	});
});

describe("skill read roots", () => {
	it("a standalone skill file does not open its agent dir", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "skill-agent-"));
		mkdirSync(join(agentDir, "skills"));
		writeFileSync(
			join(agentDir, "skills", "solo.md"),
			"---\nname: solo\ndescription: A standalone skill.\n---\nbody\n",
		);
		writeFileSync(join(agentDir, "auth.json"), '{"secret":true}');
		const solo = hostSkillCatalog(agentDir).get("solo");
		expect(solo?.root).toBe(join(agentDir, "skills"));
		const read = confinedReadTool([solo?.root ?? ""]);
		const ws = mkdtempSync(join(tmpdir(), "skill-ws-"));
		expect(
			textOf(await read.execute("1", { path: join(agentDir, "skills", "solo.md") }, undefined, undefined, ctx(ws))),
		).toContain("body");
		await expect(
			read.execute("2", { path: join(agentDir, "auth.json") }, undefined, undefined, ctx(ws)),
		).rejects.toThrow(/not found/);
	});
});

describe("ablation verdicts", () => {
	it("accepts only well-formed verdicts", () => {
		expect(parseVerdict('ok {"winner":"A","scoreA":7,"scoreB":3,"reason":"r"}')).toMatchObject({ winner: "A" });
		expect(parseVerdict('{"winner":"A","scoreA":7')).toBeUndefined();
		expect(parseVerdict('{"winner":"C","scoreA":7,"scoreB":3}')).toBeUndefined();
		expect(parseVerdict('{"winner":"tie","scoreA":"7","scoreB":3}')).toBeUndefined();
	});
});

describe("skill eval summary", () => {
	const base = { model: "exowatt/luna" };
	const records: CaseRecord[] = [
		{ ...base, skill: "deploy-app", kind: "trajectory", case: "a", pass: true },
		{ ...base, skill: "deploy-app", kind: "golden", case: "b", pass: false, failed: ["no push"] },
		{ ...base, skill: "deploy-app", kind: "routing", case: "c", pass: true },
		{ ...base, skill: "deploy-app", kind: "ablation", case: "d", pass: true, detail: { outcome: "win" } },
		{ ...base, skill: "deploy-app", kind: "ablation", case: "e", pass: false, detail: { outcome: "tie" } },
	];

	it("counts trajectory+golden together, routing apart, ablation ties as half", () => {
		const summary = summarize(records, {
			date: "2026-11-25",
			models: ["exowatt/luna"],
			thinking: "low",
			exitCodes: { "exowatt/luna": 1 },
		});
		const cell = summary.skills["deploy-app"]["exowatt/luna"];
		expect(cell.trajectory).toEqual({ pass: 1, total: 2 });
		expect(cell.routing).toEqual({ pass: 1, total: 1 });
		expect(cell.ablation).toMatchObject({ win: 1, tie: 1, loss: 0 });
		const md = renderMarkdown(summary);
		expect(md).toContain("| deploy-app | exowatt/luna | 50% (1/2) ⚠ below band | 100% (1/1) | 75% (1W 1T 0L) |");
		expect(md).toContain("no push");
	});

	it("reports cases that errored before grading", () => {
		const report = {
			testResults: [
				{
					assertionResults: [
						{ ancestorTitles: ["skill: x"], title: "graded", status: "failed" },
						{
							ancestorTitles: ["skill: x"],
							title: "timed out",
							status: "failed",
							failureMessages: ["Error: Test timed out in 600000ms\nstack"],
						},
					],
				},
			],
		};
		const errors = ungradedCases(
			report,
			[{ ...base, skill: "x", kind: "trajectory", case: "g", pass: false, test: "skill: x > graded" }],
			"exowatt/luna",
		);
		expect(errors).toEqual([
			{ model: "exowatt/luna", test: "skill: x > timed out", message: "Error: Test timed out in 600000ms" },
		]);
		const md = renderMarkdown(
			summarize([], { date: "d", models: ["exowatt/luna"], thinking: "low", exitCodes: {} }, errors),
		);
		expect(md).toContain("Errored cases");
	});
});
