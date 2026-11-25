import { resolveToCwd } from "../../core/tools/path-utils.ts";
import type { Attributes } from "./types.ts";

/**
 * Skill usage telemetry: which skills run, how they were triggered, and what the rest of the
 * agent run cost after they loaded.
 *
 * A skill runs in one of two ways: the model reads its `SKILL.md` with the `read` tool (it chose
 * the skill from the catalogue in the system prompt), or the user types `/skill:<name>` and phi
 * inlines the body as a `<skill name=… location=…>` block. A skill is counted only once its
 * instructions actually reached the model: a successful `read`, or a delivered user message that
 * carries the expanded block (an unknown `/skill:typo` is never expanded, and a queued steer is
 * counted when it is delivered). Only the skill's canonical name and, for a hub bundle, its
 * `owner/slug` and version are exported, never its path, arguments or content.
 */

export interface SkillRef {
	name: string;
	/** Absolute path of the skill file; the identity used to count a skill once per run. */
	path: string;
	/** `owner/slug` for a skill loaded from a hub bundle; undefined for local/project skills. */
	bundle?: string;
	/** Hub bundle version (`5` for `v5`). */
	version?: string;
}

const HUB_BUNDLE = /\/hub\/bundles\/([^/]+)\/([^/]+)\/v(\d+)\//;
const SKILL_BLOCK = /<skill name="([^"]+)" location="([^"]+)">/g;

function normalize(path: string): string {
	return path.replace(/\\/g, "/");
}

function withProvenance(name: string, path: string): SkillRef {
	const hub = HUB_BUNDLE.exec(normalize(path));
	return hub ? { name, path, bundle: `${hub[1]}/${hub[2]}`, version: hub[3] } : { name, path };
}

/** Name derived from the path, used only when the loaded catalogue does not know the file. */
function nameFromPath(path: string): string | undefined {
	const parts = normalize(path).split("/").filter(Boolean);
	const file = parts[parts.length - 1];
	const parent = parts[parts.length - 2];
	if (file === "SKILL.md") return parent;
	if (parent === "skills" && file?.endsWith(".md")) return file.slice(0, -3);
	return undefined;
}

/**
 * The skill a `read` names. `catalogue` maps loaded skills' absolute file paths to their
 * canonical (frontmatter) names; a path it does not know falls back to the directory/file name.
 */
export function skillFromReadPath(
	rawPath: unknown,
	cwd: string | undefined,
	catalogue: ReadonlyMap<string, string>,
): SkillRef | undefined {
	if (typeof rawPath !== "string" || rawPath === "") return undefined;
	// Resolve exactly as the read tool does (`~`, `@`, relative), so a read and the catalogue agree.
	const path = resolveToCwd(rawPath, cwd ?? process.cwd());
	const name = catalogue.get(path) ?? nameFromPath(path);
	return name ? withProvenance(name, path) : undefined;
}

/** Skills inlined into a delivered user message by `/skill:<name>` expansion. */
export function skillsFromUserMessage(message: unknown): SkillRef[] {
	if (!message || typeof message !== "object" || (message as { role?: unknown }).role !== "user") return [];
	const content = (message as { content?: unknown }).content;
	const texts: string[] = [];
	if (typeof content === "string") texts.push(content);
	else if (Array.isArray(content)) {
		for (const part of content) {
			if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
				const text = (part as { text?: unknown }).text;
				if (typeof text === "string") texts.push(text);
			}
		}
	}
	const refs: SkillRef[] = [];
	for (const text of texts) {
		if (!text.startsWith("<skill name=")) continue;
		for (const match of text.matchAll(SKILL_BLOCK)) refs.push(withProvenance(match[1], match[2]));
	}
	return refs;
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
 * it loaded. A skill counts once per run (keyed by its file), whichever trigger loaded it first.
 */
export class SkillRunTracker {
	private readonly active = new Map<string, { attrs: Attributes; cost: number; toolErrors: number }>();

	/** Record an invocation; returns its attributes the first time this run, undefined for a repeat. */
	invoke(skill: SkillRef, trigger: "model" | "user"): Attributes | undefined {
		if (this.active.has(skill.path)) return undefined;
		const attrs = skillAttributes(skill, trigger);
		this.active.set(skill.path, { attrs, cost: 0, toolErrors: 0 });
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
