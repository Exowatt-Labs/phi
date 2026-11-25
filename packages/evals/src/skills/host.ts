/**
 * Host-side resources for skill evals: the installed skill catalog, hub instructions and the
 * gateway model runtime. Everything is read from the host agent directory once, before a run
 * isolates HOME, and nothing on the host is written.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { getAgentDir, loadSkillsFromDir, ModelRuntime } from "@earendil-works/pi-coding-agent";

export type HostSkill = {
	name: string;
	description: string;
	dir: string;
	file: string;
	source: string;
	/** The skill tree it was discovered in (a skills/ directory); the only reads an eval allows. */
	root: string;
};

type HubStateRow = { enabled?: boolean; kinds?: string[]; path?: string };

/** The host agent directory skills and models are read from (never the isolated eval one). */
let capturedAgentDir: string | undefined;
/**
 * The host agent directory skills, instructions, models and credentials all come from (never the
 * isolated eval one). Captured once, before any run isolates HOME: SKILL_EVAL_AGENT_DIR, else
 * phi's own resolution (PHI_CODING_AGENT_DIR, else ~/.pi/agent).
 */
export function hostAgentDir(): string {
	capturedAgentDir ??= process.env.SKILL_EVAL_AGENT_DIR ?? getAgentDir();
	return capturedAgentDir;
}

/** Enabled hub bundles, with state paths synced from another machine remapped onto this one. */
export function enabledHubBundles(agentDir = hostAgentDir()): Array<{ key: string; path: string; kinds: string[] }> {
	const statePath = join(agentDir, "hub", "state.json");
	if (!existsSync(statePath)) return [];
	const state = JSON.parse(readFileSync(statePath, "utf8")) as { bundles?: Record<string, HubStateRow> };
	const result: Array<{ key: string; path: string; kinds: string[] }> = [];
	for (const [key, row] of Object.entries(state.bundles ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
		if (!row.enabled || !row.path) continue;
		let path = row.path;
		if (!existsSync(path)) path = join(agentDir, "hub", "bundles", key, basename(row.path));
		if (!existsSync(path)) continue;
		result.push({ key, path, kinds: row.kinds ?? [] });
	}
	return result;
}

/** Skills under a directory, discovered exactly as phi does (root .md files, nested SKILL.md roots). */
function discover(dir: string, source: string): HostSkill[] {
	if (!existsSync(dir)) return [];
	return loadSkillsFromDir({ dir, source }).skills.map((skill) => ({
		name: skill.name,
		description: skill.description,
		dir: skill.baseDir,
		file: skill.filePath,
		source,
		root: dir,
	}));
}

function skillAt(dir: string, source: string): HostSkill | undefined {
	return discover(dir, source).find((skill) => skill.file === join(dir, "SKILL.md"));
}

/**
 * The skill catalog a real session on this host sees: user skills plus enabled hub skill bundles.
 * A user skill shadows a hub skill of the same name, as an authored local copy does in phi.
 */
export function hostSkillCatalog(agentDir = hostAgentDir()): Map<string, HostSkill> {
	const catalog = new Map<string, HostSkill>();
	// Pre-publish runs: SKILL_EVAL_SKILL_DIRS=dir[:dir…] puts edited skill directories ahead of the
	// installed copies of the same name.
	for (const dir of (process.env.SKILL_EVAL_SKILL_DIRS ?? "").split(":").filter(Boolean)) {
		const skill = skillAt(dir, "override");
		if (!skill) throw new Error(`SKILL_EVAL_SKILL_DIRS entry has no SKILL.md: ${dir}`);
		catalog.set(skill.name, skill);
	}
	for (const skill of discover(join(agentDir, "skills"), "user")) {
		if (!catalog.has(skill.name)) catalog.set(skill.name, skill);
	}
	for (const bundle of enabledHubBundles(agentDir)) {
		if (!bundle.kinds.includes("skills")) continue;
		for (const skill of discover(join(bundle.path, "skills"), bundle.key)) {
			if (!catalog.has(skill.name)) catalog.set(skill.name, skill);
		}
	}
	return catalog;
}

/** Hub instruction text (for example feads.md) from an enabled bundle, formatted as phi injects it. */
export function hubInstructions(bundleKey: string, agentDir = hostAgentDir()): string {
	const bundle = enabledHubBundles(agentDir).find(({ key }) => key === bundleKey);
	if (!bundle) throw new Error(`Hub bundle ${bundleKey} is not enabled on this host.`);
	const dir = join(bundle.path, "instructions");
	const parts = existsSync(dir)
		? readdirSync(dir)
				.filter((file) => file.endsWith(".md"))
				.sort()
				.map((file) => `### ${bundleKey} — instructions/${file}\n\n${readFileSync(join(dir, file), "utf8").trim()}`)
		: [];
	if (parts.length === 0) throw new Error(`Hub bundle ${bundleKey} has no instructions.`);
	return `## Shared instructions (phi hub)\n\n${parts.join("\n\n")}`;
}

/** Model runtime over the host's models.json and enabled model bundles, so gateway models resolve. */
export async function createHostModelRuntime(args: {
	credentials: InMemoryCredentialStore;
	hostAgentDir: string;
}): Promise<ModelRuntime> {
	const layers = enabledHubBundles(args.hostAgentDir)
		.filter(({ kinds }) => kinds.includes("models"))
		.map(({ path }) => join(path, "models", "models.json"))
		.filter((path) => existsSync(path));
	const modelsPath = join(args.hostAgentDir, "models.json");
	return ModelRuntime.create({
		credentials: args.credentials,
		modelsPath: existsSync(modelsPath) ? modelsPath : null,
		modelLayerPathsResolver: () => layers,
		// Keep the catalog-refresh cache off the host: a throwaway file per run.
		modelsStorePath: join(tmpdir(), `pi-skill-eval-models-store-${process.pid}-${Date.now()}.json`),
	});
}
