/**
 * Resource-loading steps shared by the runtime resource loader and `phi config check`.
 *
 * These are the parts of `DefaultResourceLoader` that turn resolved resource paths into skills,
 * prompt templates and themes plus their startup diagnostics. They live here, not in
 * `resource-loader.ts`, so the config checker can run the exact same steps without importing the
 * extension loader.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TerminalColorMode } from "@earendil-works/pi-tui";
import { loadThemeFromPath, type Theme, type ThemeJsonValidator } from "../modes/interactive/theme/theme.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import type { PathMetadata, ResolvedResource } from "./package-manager.ts";
import type { PromptTemplate } from "./prompt-templates.ts";

/**
 * Auto-discovered and package skill directories load through their `SKILL.md`, so the skill's
 * source metadata attaches to the file. Records that metadata in `metadataByPath` when given.
 */
export function mapSkillResourcePath(resource: ResolvedResource, metadataByPath?: Map<string, PathMetadata>): string {
	if (resource.metadata.source !== "auto" && resource.metadata.origin !== "package") {
		return resource.path;
	}
	try {
		const stats = statSync(resource.path);
		if (!stats.isDirectory()) {
			return resource.path;
		}
	} catch {
		return resource.path;
	}
	const skillFile = join(resource.path, "SKILL.md");
	if (existsSync(skillFile)) {
		if (metadataByPath && !metadataByPath.has(skillFile)) {
			metadataByPath.set(skillFile, resource.metadata);
		}
		return skillFile;
	}
	return resource.path;
}

/** First prompt template of each name wins; later ones are reported as collisions. */
export function dedupePromptTemplates(prompts: PromptTemplate[]): {
	prompts: PromptTemplate[];
	diagnostics: ResourceDiagnostic[];
} {
	const seen = new Map<string, PromptTemplate>();
	const diagnostics: ResourceDiagnostic[] = [];

	for (const prompt of prompts) {
		const existing = seen.get(prompt.name);
		if (existing) {
			diagnostics.push({
				type: "collision",
				message: `name "/${prompt.name}" collision`,
				path: prompt.filePath,
				collision: {
					resourceType: "prompt",
					name: prompt.name,
					winnerPath: existing.filePath,
					loserPath: prompt.filePath,
				},
			});
		} else {
			seen.set(prompt.name, prompt);
		}
	}

	return { prompts: Array.from(seen.values()), diagnostics };
}

/** First theme of each name wins; later ones are reported as collisions. */
export function dedupeThemes(themes: Theme[]): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
	const seen = new Map<string, Theme>();
	const diagnostics: ResourceDiagnostic[] = [];

	for (const t of themes) {
		const name = t.name ?? "unnamed";
		const existing = seen.get(name);
		if (existing) {
			diagnostics.push({
				type: "collision",
				message: `name "${name}" collision`,
				path: t.sourcePath,
				collision: {
					resourceType: "theme",
					name,
					winnerPath: existing.sourcePath ?? "<builtin>",
					loserPath: t.sourcePath ?? "<builtin>",
				},
			});
		} else {
			seen.set(name, t);
		}
	}

	return { themes: Array.from(seen.values()), diagnostics };
}

export interface LoadThemeFilesOptions {
	/** Theme JSON validator; defaults to the one installed with `setThemeJsonValidator()`. */
	validator?: ThemeJsonValidator;
}

/**
 * Load themes from resolved files and directories (directories: their direct `*.json` children).
 * Unreadable or invalid themes become diagnostics, exactly as at startup.
 */
export function loadThemeFiles(
	resolvedPaths: string[],
	colorMode: TerminalColorMode,
	options: LoadThemeFilesOptions = {},
): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
	const themes: Theme[] = [];
	const diagnostics: ResourceDiagnostic[] = [];

	for (const resolved of resolvedPaths) {
		if (!existsSync(resolved)) {
			diagnostics.push({ type: "warning", message: "theme path does not exist", path: resolved });
			continue;
		}

		try {
			const stats = statSync(resolved);
			if (stats.isDirectory()) {
				loadThemesFromDir(resolved, themes, diagnostics, colorMode, options);
			} else if (stats.isFile() && resolved.endsWith(".json")) {
				loadThemeFromFile(resolved, themes, diagnostics, colorMode, options);
			} else {
				diagnostics.push({ type: "warning", message: "theme path is not a json file", path: resolved });
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : "failed to read theme path";
			diagnostics.push({ type: "warning", message, path: resolved });
		}
	}

	return { themes, diagnostics };
}

/** Load the direct `*.json` children of `dir` as themes. A missing directory is not an error. */
export function loadThemesFromDir(
	dir: string,
	themes: Theme[],
	diagnostics: ResourceDiagnostic[],
	colorMode: TerminalColorMode,
	options: LoadThemeFilesOptions = {},
): void {
	if (!existsSync(dir)) {
		return;
	}

	try {
		const entries = readdirSync(dir, { withFileTypes: true });
		for (const entry of entries) {
			let isFile = entry.isFile();
			if (entry.isSymbolicLink()) {
				try {
					isFile = statSync(join(dir, entry.name)).isFile();
				} catch {
					continue;
				}
			}
			if (!isFile) {
				continue;
			}
			if (!entry.name.endsWith(".json")) {
				continue;
			}
			loadThemeFromFile(join(dir, entry.name), themes, diagnostics, colorMode, options);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : "failed to read theme directory";
		diagnostics.push({ type: "warning", message, path: dir });
	}
}

function loadThemeFromFile(
	filePath: string,
	themes: Theme[],
	diagnostics: ResourceDiagnostic[],
	colorMode: TerminalColorMode,
	options: LoadThemeFilesOptions,
): void {
	try {
		themes.push(loadThemeFromPath(filePath, colorMode, options.validator));
	} catch (error) {
		const message = error instanceof Error ? error.message : "failed to load theme";
		diagnostics.push({ type: "warning", message, path: filePath });
	}
}
