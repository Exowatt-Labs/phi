import type { Attributes } from "./types.ts";

/**
 * Skill usage telemetry: which skills run, how they were triggered, and what the rest of the
 * agent run cost after they loaded.
 *
 * A skill runs in one of two ways: the model reads its `SKILL.md` with the `read` tool (it chose
 * the skill from the catalogue in the system prompt), or the user types `/skill:<name>` (phi
 * inlines the body). Only the skill's name and, for a hub bundle, its `owner/slug` and version
 * are exported, never its path, arguments or content.
 */

export interface SkillRef {
	name: string;
	/** `owner/slug` for a skill loaded from a hub bundle; undefined for local/project skills. */
	bundle?: string;
	/** Hub bundle version (`5` for `v5`). */
	version?: string;
}

const HUB_BUNDLE = /\/hub\/bundles\/([^/]+)\/([^/]+)\/v(\d+)\//;

/** The skill a `read` path names: a `SKILL.md` (named by its directory) or a `.md` directly in a `skills/` dir. */
export function skillFromReadPath(rawPath: unknown): SkillRef | undefined {
	if (typeof rawPath !== "string" || rawPath === "") return undefined;
	const path = rawPath.replace(/\\/g, "/");
	const parts = path.split("/").filter(Boolean);
	const file = parts[parts.length - 1];
	const parent = parts[parts.length - 2];
	let name: string | undefined;
	if (file === "SKILL.md") name = parent;
	else if (parent === "skills" && file?.endsWith(".md")) name = file.slice(0, -3);
	if (!name) return undefined;
	const hub = HUB_BUNDLE.exec(path);
	return hub ? { name, bundle: `${hub[1]}/${hub[2]}`, version: hub[3] } : { name };
}

/** The skill a `/skill:<name> args` input names. */
export function skillFromCommand(text: unknown): SkillRef | undefined {
	if (typeof text !== "string" || !text.startsWith("/skill:")) return undefined;
	const name = text.slice(7).split(/\s/, 1)[0];
	return name ? { name } : undefined;
}

export function skillAttributes(skill: SkillRef, trigger: "model" | "user"): Attributes {
	return {
		"phi.skill.name": skill.name,
		"phi.skill.trigger": trigger,
		...(skill.bundle ? { "phi.skill.bundle": skill.bundle } : {}),
		...(skill.version ? { "phi.skill.version": skill.version } : {}),
	};
}

/**
 * The skills invoked in the current agent run, each with the cost and tool errors accrued since
 * it loaded. A skill counts once per run, however often its file is re-read.
 */
export class SkillRunTracker {
	private readonly active = new Map<string, { attrs: Attributes; cost: number; toolErrors: number }>();

	/** Record an invocation; returns its attributes the first time this run, undefined for a repeat. */
	invoke(skill: SkillRef, trigger: "model" | "user"): Attributes | undefined {
		const key = `${skill.bundle ?? ""}:${skill.name}`;
		if (this.active.has(key)) return undefined;
		const attrs = skillAttributes(skill, trigger);
		this.active.set(key, { attrs, cost: 0, toolErrors: 0 });
		return attrs;
	}

	addCost(cost: number): void {
		if (!(cost > 0)) return;
		for (const entry of this.active.values()) entry.cost += cost;
	}

	addToolError(): void {
		for (const entry of this.active.values()) entry.toolErrors += 1;
	}

	/** Everything accrued this run, then reset for the next run. */
	drain(): Array<{ attrs: Attributes; cost: number; toolErrors: number }> {
		const entries = [...this.active.values()];
		this.active.clear();
		return entries;
	}
}
