import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CaseRecord } from "../src/skills/kit.ts";
import { renderMarkdown, summarize } from "../src/skills/run.ts";
import { confinedReadTool, stubBashTool, stubFeadsTools, stubHubTools } from "../src/skills/stubs.ts";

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
});
