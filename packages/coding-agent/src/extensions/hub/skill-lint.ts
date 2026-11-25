import { lstatSync, readFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, normalize, relative, sep } from "path";
import { parseFrontmatter } from "../../utils/frontmatter.ts";

/**
 * Authoring-quality lint for skills about to be published.
 *
 * `phi config check` (the publish gate) answers "will phi load this skill?" and blocks on
 * errors. This answers "is it written the way skills that work well are written?" — smells
 * distilled from reviewing real skill runs (Uber's skill linter, Nov 2026, plus our own
 * hub-lifecycle notes). They never block a publish and are deliberately kept out of
 * `phi config check` and the write/edit config guard, where they would be noise on every edit.
 */

/** Lines of SKILL.md body past which detail should move into reference files loaded on demand. */
export const MAX_SKILL_BODY_LINES = 500;

export interface SkillLintWarning {
	path: string;
	message: string;
}

const ERROR_RECOVERY_HEADING =
	/^#{1,6}\s.*\b(troubleshoot\w*|errors?|recover\w*|fail\w*|gotchas?|pitfalls?|(if|when) (it|something|this) (breaks|fails|goes wrong))\b/im;
/** Markdown links that are not URLs, anchors, absolute or home paths. */
const RELATIVE_LINK = /\]\((?!https?:|mailto:|#|\/|~)([^)\s#]+)(#[^)\s]*)?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\)/g;

function isInside(path: string, root: string): boolean {
	const rel = relative(root, path);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
}

/** Whether a link target will be in the uploaded bundle: a real file or directory (publish skips symlinks) inside a published root. */
function shipsInBundle(target: string, bundleRoots: readonly string[]): boolean {
	if (!bundleRoots.some((root) => isInside(target, root))) return false;
	try {
		const stats = lstatSync(target);
		return stats.isFile() || stats.isDirectory();
	} catch {
		return false;
	}
}

/**
 * Lint one skill file (a SKILL.md or a single-file skill). `bundleRoots` are the source paths
 * being published; a link is only good if its target ships with them. Unreadable or unparseable
 * files yield nothing: the config check owns those.
 */
export function lintSkillFile(path: string, bundleRoots: readonly string[] = [dirname(path)]): SkillLintWarning[] {
	let body: string;
	try {
		body = parseFrontmatter(readFileSync(path, "utf-8")).body;
	} catch {
		return [];
	}
	const warnings: SkillLintWarning[] = [];
	const warn = (message: string) => warnings.push({ path, message });

	const lines = body.split("\n").length;
	if (lines > MAX_SKILL_BODY_LINES) {
		warn(`body is ${lines} lines (> ${MAX_SKILL_BODY_LINES}); move detail into reference files loaded on demand`);
	}
	if (!ERROR_RECOVERY_HEADING.test(body)) {
		warn("no error-recovery section (a Troubleshooting / Errors / Gotchas heading listing failures and their fixes)");
	}

	const base = dirname(path);
	const seen = new Set<string>();
	for (const match of body.matchAll(RELATIVE_LINK)) {
		let linked = match[1];
		// Placeholders such as `<slug>.md` or `(url)` are prose, not links.
		if (/[<>{}]/.test(linked) || !/[./]/.test(linked) || seen.has(linked)) continue;
		seen.add(linked);
		try {
			linked = decodeURI(linked);
		} catch {}
		if (!shipsInBundle(normalize(join(base, linked)), bundleRoots)) {
			warn(`relative link "${match[1]}" points at a file that is not in the published bundle`);
		}
	}
	return warnings;
}

export function formatSkillLintWarnings(warnings: readonly SkillLintWarning[]): string {
	const home = homedir();
	return warnings
		.map((warning) => {
			const path = warning.path.startsWith(`${home}/`) ? `~${warning.path.slice(home.length)}` : warning.path;
			return `  ${path}: ${warning.message}`;
		})
		.join("\n");
}
