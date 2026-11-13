/**
 * `phi config check` — a static checker for phi's configuration, in the spirit of `nginx -t`.
 *
 * It answers "would phi complain about this config at startup?" BEFORE anyone starts phi, by
 * running the same loaders and validators phi itself runs (skills, prompt templates, themes,
 * settings.json, models.json, keybindings.json, mcp.json, hub bundle state), without network,
 * without installing missing packages and without executing extension code.
 *
 * Consumers:
 *  - the `phi config check` CLI (full scan, or targeted paths),
 *  - the built-in `config-guard` extension (checks a config file right after a tool touches it),
 *  - the hub (refuses to publish a bundle with errors; reports findings after import/update).
 *
 * The exported names and shapes below are a contract shared with those consumers; keep them stable.
 *
 * Read-only by construction: settings are read through a storage that never takes the settings
 * lock or writes, the package manager runs in `readOnly` mode (no install, clone, or npm spawn),
 * and extension code is never imported.
 */

import { existsSync, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Compile } from "typebox/compile";
import type { TLocalizedValidationError } from "typebox/error";
import { CONFIG_DIR_NAME } from "../config.ts";
import { enabledModelBundlePaths } from "../extensions/hub/model-bundles.ts";
import { MODELS_BUNDLE_PATH } from "../extensions/hub/models-guard.ts";
import { createHubPaths } from "../extensions/hub/paths.ts";
import { type HubState, readHubStateFile } from "../extensions/hub/state.ts";
import { loadBridgeConfig, resolveConfigPath as resolveMcpConfigPath } from "../extensions/mcp/config.ts";
import { asRecord, safeJsonParse } from "../extensions/mcp/json.ts";
import { validateThemeJson } from "../modes/interactive/theme/theme-schema.ts";
import { parseGitUrl } from "../utils/git.ts";
import { isLocalPath, resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import { KeybindingValueSchema } from "./key-id-schema.ts";
import { migrateKeybindingsConfig } from "./keybindings.ts";
import { ModelConfig } from "./model-config.ts";
import { DefaultPackageManager, type ResolvedPaths, type ResolvedResource } from "./package-manager.ts";
import { readPiManifest } from "./pi-manifest.ts";
import { loadPromptTemplates } from "./prompt-templates.ts";
import { dedupePromptTemplates, dedupeThemes, loadThemeFiles, mapSkillResourcePath } from "./resource-loading.ts";
import { SettingsManager, type SettingsScope, type SettingsStorage } from "./settings-manager.ts";
import { SettingsSchema } from "./settings-schema.ts";
import { loadSkills } from "./skills.ts";

export type ConfigFindingSeverity = "error" | "warning";

/** What kind of config a file is. `undefined` from {@link classifyConfigPath} means "not phi config". */
export type ConfigKind =
	| "skill"
	| "prompt"
	| "theme"
	| "settings"
	| "models"
	| "keybindings"
	| "mcp"
	| "hub"
	| "bundle"
	| "extension";

export interface ConfigFinding {
	severity: ConfigFindingSeverity;
	kind: ConfigKind;
	/** Absolute path of the offending file (or directory, for a missing path). */
	path: string;
	/** Human-readable problem, phrased like phi's own startup diagnostic where one exists. */
	message: string;
	/** 1-based line in `path`, when known (e.g. the YAML frontmatter line, not the frontmatter-relative one). */
	line?: number;
	/** 1-based column, when known. */
	column?: number;
}

export interface ConfigCheckedItem {
	kind: ConfigKind;
	path: string;
}

export interface ConfigCheckResult {
	findings: ConfigFinding[];
	/** Everything that was looked at, for the summary line ("checked 64 skills, 3 prompts, ..."). */
	checked: ConfigCheckedItem[];
	/** Convenience: findings with severity "error". */
	errorCount: number;
	warningCount: number;
}

export interface ConfigCheckOptions {
	cwd: string;
	agentDir: string;
	/**
	 * Include project-scoped config (`<cwd>/.pi/...`). Default: true. Project config is checked
	 * statically even when the project is untrusted — reading files executes nothing.
	 */
	includeProject?: boolean;
}

export interface FormatConfigCheckOptions {
	/** ANSI colors. Default false. */
	color?: boolean;
	/** Replace the home directory with `~` in paths. Default true. */
	tildify?: boolean;
	/** Print the trailing nginx-style verdict line. Default true. */
	verdict?: boolean;
	/** Print the "checked N skills, ..." line. Default true. */
	summary?: boolean;
	/** Warnings fail the test too (`phi config check --strict`). Default false. */
	strict?: boolean;
	/** Continuation lines shown per multi-line message before "… N more lines". Default 12. */
	maxMessageLines?: number;
}

// ============================================================================
// Collected result
// ============================================================================

const SEVERITY_ORDER: Record<ConfigFindingSeverity, number> = { error: 0, warning: 1 };

class Report {
	private readonly findings: ConfigFinding[] = [];
	private readonly checked: ConfigCheckedItem[] = [];
	private readonly findingKeys = new Set<string>();
	private readonly checkedKeys = new Set<string>();

	add(finding: ConfigFinding): void {
		const key = [
			finding.severity,
			finding.kind,
			finding.path,
			finding.line ?? "",
			finding.column ?? "",
			finding.message,
		].join("\0");
		if (this.findingKeys.has(key)) return;
		this.findingKeys.add(key);
		const clean: ConfigFinding = {
			severity: finding.severity,
			kind: finding.kind,
			path: finding.path,
			message: finding.message,
		};
		if (finding.line !== undefined) clean.line = finding.line;
		if (finding.column !== undefined) clean.column = finding.column;
		this.findings.push(clean);
	}

	check(kind: ConfigKind, path: string): void {
		const key = `${kind}\0${path}`;
		if (this.checkedKeys.has(key)) return;
		this.checkedKeys.add(key);
		this.checked.push({ kind, path });
	}

	result(): ConfigCheckResult {
		const findings = [...this.findings].sort(
			(a, b) =>
				SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
				compareStrings(a.path, b.path) ||
				(a.line ?? 0) - (b.line ?? 0) ||
				(a.column ?? 0) - (b.column ?? 0),
		);
		return {
			findings,
			checked: [...this.checked],
			errorCount: findings.filter((finding) => finding.severity === "error").length,
			warningCount: findings.filter((finding) => finding.severity === "warning").length,
		};
	}
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

interface CheckContext {
	cwd: string;
	agentDir: string;
	/** `<cwd>/.pi` */
	projectDir: string;
	includeProject: boolean;
	homeDir: string;
}

function createContext(options: ConfigCheckOptions): CheckContext {
	const cwd = resolvePath(options.cwd);
	return {
		cwd,
		agentDir: resolvePath(options.agentDir),
		projectDir: join(cwd, CONFIG_DIR_NAME),
		includeProject: options.includeProject ?? true,
		// Same home the package manager resolves `~` against.
		homeDir: process.env.HOME || homedir(),
	};
}

function statOrUndefined(path: string): Stats | undefined {
	try {
		return statSync(path);
	} catch {
		return undefined;
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// ============================================================================
// Locating problems inside files
// ============================================================================

interface Location {
	line?: number;
	column?: number;
}

/** 1-based line/column of a character offset. */
function offsetToLocation(text: string, offset: number): Location {
	let line = 1;
	let lineStart = 0;
	for (let index = 0; index < offset && index < text.length; index++) {
		if (text.charCodeAt(index) === 10) {
			line++;
			lineStart = index + 1;
		}
	}
	return { line, column: offset - lineStart + 1 };
}

/** `JSON.parse` messages carry `(line L column C)` on current V8; older ones only `at position N`. */
function locateJsonParseError(message: string, text?: string): Location {
	const lineColumn = /\(line (\d+) column (\d+)\)/.exec(message);
	if (lineColumn) return { line: Number(lineColumn[1]), column: Number(lineColumn[2]) };
	const position = /at position (\d+)/.exec(message);
	if (position && text !== undefined) return offsetToLocation(text, Number(position[1]));
	return {};
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Best-effort location of a JSON property path (`["retry", "maxRetries"]`): each key is searched
 * after the previous one. Array indices are skipped. Falls back to the deepest key found.
 */
function locateJsonPath(text: string, segments: readonly string[]): Location {
	let searchFrom = 0;
	let found = -1;
	for (const segment of segments) {
		if (/^\d+$/.test(segment)) continue;
		const pattern = new RegExp(`${escapeRegExp(JSON.stringify(segment))}\\s*:`, "g");
		pattern.lastIndex = searchFrom;
		const match = pattern.exec(text);
		if (!match) break;
		found = match.index;
		searchFrom = match.index + match[0].length;
	}
	return found >= 0 ? offsetToLocation(text, found) : {};
}

function readTextOrUndefined(path: string): string | undefined {
	try {
		return readFileSync(path, "utf-8");
	} catch {
		return undefined;
	}
}

/**
 * Line and value column of a top-level frontmatter key (`description: ...` → column of the value),
 * using the same frontmatter boundaries as `parseFrontmatter`.
 */
function locateFrontmatterKey(path: string, key: string): Location {
	const raw = readTextOrUndefined(path);
	if (raw === undefined) return {};
	const lines = stripBom(raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
	if (!lines[0]?.startsWith("---")) return {};
	const pattern = new RegExp(`^${escapeRegExp(key)}\\s*:\\s*`);
	for (let index = 1; index < lines.length; index++) {
		const line = lines[index];
		if (line.startsWith("---")) break;
		const match = pattern.exec(line);
		if (match) return { line: index + 1, column: match[0].length + 1 };
	}
	return {};
}

const YAML_LOCATION = /^([\s\S]*? at line (\d+), column (\d+)):?(?:\n|$)/;

/**
 * Turn a skill/prompt loader message into a finding message and file location. YAML errors are
 * reported by phi relative to the frontmatter; the frontmatter starts on file line 2 (after the
 * opening `---`), so the file line is one more. The code frame the YAML parser appends is dropped:
 * the location points at it.
 */
function locateFrontmatterDiagnostic(path: string | undefined, message: string): { message: string } & Location {
	const yaml = YAML_LOCATION.exec(message);
	if (yaml) {
		return { message: yaml[1], line: Number(yaml[2]) + 1, column: Number(yaml[3]) };
	}
	if (path && /^description /.test(message)) return { message, ...locateFrontmatterKey(path, "description") };
	if (path && /^name /.test(message)) return { message, ...locateFrontmatterKey(path, "name") };
	return { message };
}

// ============================================================================
// Skills, prompt templates, themes, extensions
// ============================================================================

type ResourceKind = "skill" | "prompt" | "theme";

/**
 * Startup diagnostics → findings. A collision between two valid resources is a warning (phi still
 * loads one of them); everything else phi lists for a resource is a broken or missing file.
 */
function addResourceDiagnostics(report: Report, kind: ResourceKind, diagnostics: readonly ResourceDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const path = diagnostic.path ?? diagnostic.collision?.loserPath ?? "";
		if (path) report.check(kind, path);
		if (diagnostic.type === "collision") {
			const winner = diagnostic.collision?.winnerPath;
			report.add({
				severity: "warning",
				kind,
				path,
				message: winner ? `${diagnostic.message}: skipped, ${winner} is loaded instead` : diagnostic.message,
			});
			continue;
		}
		const located =
			kind === "theme"
				? { message: diagnostic.message, ...locateJsonParseError(diagnostic.message) }
				: locateFrontmatterDiagnostic(diagnostic.path, diagnostic.message);
		report.add({ severity: "error", kind, path, ...located });
	}
}

function checkSkillFiles(context: CheckContext, report: Report, skillPaths: string[]): void {
	if (skillPaths.length === 0) return;
	const result = loadSkills({
		cwd: context.cwd,
		agentDir: context.agentDir,
		skillPaths,
		includeDefaults: false,
	});
	for (const skill of result.skills) report.check("skill", skill.filePath);
	addResourceDiagnostics(report, "skill", result.diagnostics);
}

function checkPromptFiles(context: CheckContext, report: Report, promptPaths: string[]): void {
	if (promptPaths.length === 0) return;
	const loaded = loadPromptTemplates({
		cwd: context.cwd,
		agentDir: context.agentDir,
		promptPaths,
		includeDefaults: false,
	});
	const deduped = dedupePromptTemplates(loaded.templates);
	for (const template of loaded.templates) report.check("prompt", template.filePath);
	addResourceDiagnostics(report, "prompt", [...loaded.diagnostics, ...deduped.diagnostics]);
}

function checkThemeFiles(report: Report, themePaths: string[]): void {
	if (themePaths.length === 0) return;
	// The color mode only changes how colors are rendered, never whether a theme is valid.
	const loaded = loadThemeFiles(themePaths, "truecolor", { validator: validateThemeJson });
	const deduped = dedupeThemes(loaded.themes);
	for (const theme of loaded.themes) {
		if (theme.sourcePath) report.check("theme", theme.sourcePath);
	}
	addResourceDiagnostics(report, "theme", [...loaded.diagnostics, ...deduped.diagnostics]);
}

function checkExtensionPaths(report: Report, paths: string[]): void {
	for (const path of paths) {
		report.check("extension", path);
		if (!existsSync(path)) {
			report.add({ severity: "error", kind: "extension", path, message: "extension path does not exist" });
		}
	}
}

/** Load resolved resources exactly as `DefaultResourceLoader.reload()` does, minus extension code. */
function checkResolvedResources(
	context: CheckContext,
	report: Report,
	resolved: ResolvedPaths,
	options: { skipExtensionPath?: string } = {},
): void {
	const enabled = (resources: ResolvedResource[]) => resources.filter((resource) => resource.enabled);
	checkSkillFiles(
		context,
		report,
		enabled(resolved.skills).map((resource) => mapSkillResourcePath(resource)),
	);
	checkPromptFiles(
		context,
		report,
		enabled(resolved.prompts).map((resource) => resource.path),
	);
	checkThemeFiles(
		report,
		enabled(resolved.themes).map((resource) => resource.path),
	);
	checkExtensionPaths(
		report,
		enabled(resolved.extensions)
			.map((resource) => resource.path)
			.filter((path) => !path.startsWith("builtin:") && path !== options.skipExtensionPath),
	);
}

// ============================================================================
// settings.json
// ============================================================================

/** Reads settings files like `FileSettingsStorage`, but never takes the settings lock or writes. */
class ReadOnlySettingsStorage implements SettingsStorage {
	private readonly paths: Partial<Record<SettingsScope, string>>;

	constructor(paths: Partial<Record<SettingsScope, string>>) {
		this.paths = paths;
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = this.paths[scope];
		fn(path && existsSync(path) ? readFileSync(path, "utf-8") : undefined);
	}
}

let settingsValidator: ReturnType<typeof Compile<typeof SettingsSchema>> | undefined;

function getSettingsValidator(): ReturnType<typeof Compile<typeof SettingsSchema>> {
	settingsValidator ??= Compile(SettingsSchema);
	return settingsValidator;
}

interface SchemaProblem {
	instancePath: string;
	message: string;
}

function schemaBranch(error: TLocalizedValidationError, anyOfSchemaPath: string): string | undefined {
	const prefix = `${anyOfSchemaPath}/anyOf/`;
	return error.schemaPath.startsWith(prefix) ? error.schemaPath.slice(prefix.length).split("/")[0] : undefined;
}

function describeAlternative(errors: TLocalizedValidationError[]): string | undefined {
	const params = (error: TLocalizedValidationError) => error.params as Record<string, unknown>;
	const constant = errors.find((error) => error.keyword === "const");
	if (constant) return JSON.stringify(params(constant).allowedValue);
	const enumeration = errors.find((error) => error.keyword === "enum");
	const allowed = enumeration ? params(enumeration).allowedValues : undefined;
	if (Array.isArray(allowed)) return allowed.map((value) => JSON.stringify(value)).join(" or ");
	const type = errors.find((error) => error.keyword === "type");
	if (type) {
		const expected = params(type).type;
		return Array.isArray(expected) ? expected.join(" or ") : String(expected);
	}
	return undefined;
}

/**
 * Typebox reports every failed `anyOf` branch. Collapse them into one readable problem: the deep
 * errors of a branch whose shape matched, or "must be A or B" when no branch's shape matched.
 */
function summarizeSchemaErrors(errors: TLocalizedValidationError[]): SchemaProblem[] {
	const anyOfErrors = errors.filter((error) => error.keyword === "anyOf");
	const isBranchDetail = (error: TLocalizedValidationError) =>
		anyOfErrors.some((anyOf) => anyOf !== error && schemaBranch(error, anyOf.schemaPath) !== undefined);
	const problems: SchemaProblem[] = [];

	for (const error of errors) {
		if (isBranchDetail(error)) continue;
		if (error.keyword !== "anyOf") {
			problems.push({ instancePath: error.instancePath, message: error.message });
			continue;
		}
		const branches = new Map<string, TLocalizedValidationError[]>();
		for (const candidate of errors) {
			const branch = schemaBranch(candidate, error.schemaPath);
			if (branch === undefined) continue;
			branches.set(branch, [...(branches.get(branch) ?? []), candidate]);
		}
		const deepBranches = [...branches.values()].filter((list) =>
			list.every((candidate) => candidate.instancePath !== error.instancePath),
		);
		if (deepBranches.length > 0) {
			for (const candidate of deepBranches.flat()) {
				if (candidate.keyword === "anyOf") continue;
				problems.push({ instancePath: candidate.instancePath, message: candidate.message });
			}
			continue;
		}
		const alternatives = [...branches.values()].map(describeAlternative);
		problems.push({
			instancePath: error.instancePath,
			message: alternatives.every((alternative) => alternative !== undefined)
				? `must be ${[...new Set(alternatives)].join(" or ")}`
				: error.message,
		});
	}

	const seen = new Set<string>();
	return problems.filter((problem) => {
		const key = `${problem.instancePath}\0${problem.message}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

function jsonPointerSegments(instancePath: string): string[] {
	return instancePath
		.split("/")
		.slice(1)
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/** A settings file that parsed: schema mismatches are warnings (phi falls back or ignores the value). */
function checkSettingsSchema(report: Report, path: string): void {
	const text = readTextOrUndefined(path);
	if (text === undefined) return;
	let json: unknown;
	try {
		json = JSON.parse(stripBom(text));
	} catch {
		return;
	}
	if (json === null || typeof json !== "object" || Array.isArray(json)) {
		report.add({ severity: "warning", kind: "settings", path, message: "settings must be a JSON object" });
		return;
	}
	const validator = getSettingsValidator();
	if (validator.Check(json)) return;
	for (const problem of summarizeSchemaErrors(Array.from(validator.Errors(json)))) {
		const segments = jsonPointerSegments(problem.instancePath);
		const name = segments.join(".") || "root";
		report.add({
			severity: "warning",
			kind: "settings",
			path,
			message: `${name}: ${problem.message}`,
			...locateJsonPath(text, segments),
		});
	}
}

/**
 * Settings parse errors exactly as phi reports them at startup (`collectSettingsDiagnostics`):
 * the manager loads the file, failures are drained. Errors, since phi then runs on defaults.
 */
function addSettingsFindings(
	report: Report,
	manager: SettingsManager,
	paths: Partial<Record<SettingsScope, string>>,
): void {
	const failed = new Set<SettingsScope>();
	for (const { scope, error } of manager.drainErrors()) {
		const path = paths[scope];
		if (!path) continue;
		failed.add(scope);
		report.add({
			severity: "error",
			kind: "settings",
			path,
			message: error.message,
			...locateJsonParseError(error.message, readTextOrUndefined(path)),
		});
	}
	for (const scope of ["global", "project"] as const) {
		const path = paths[scope];
		if (!path || !existsSync(path)) continue;
		report.check("settings", path);
		if (!failed.has(scope)) checkSettingsSchema(report, path);
	}
}

function checkSettingsFile(report: Report, path: string): void {
	const paths = { global: path };
	const manager = SettingsManager.fromStorage(new ReadOnlySettingsStorage(paths), { projectTrusted: false });
	addSettingsFindings(report, manager, paths);
}

// ============================================================================
// models.json, keybindings.json, mcp.json, hub state
// ============================================================================

/** Each models.json layer is parsed and schema-checked on its own by the loader phi uses. */
async function checkModelsFile(report: Report, path: string): Promise<void> {
	if (!existsSync(path)) return;
	report.check("models", path);
	const error = (await ModelConfig.load(path)).getError();
	if (!error) return;
	const message = error.replace(/\n\nFile: [^\n]*$/, "");
	report.add({
		severity: "error",
		kind: "models",
		path,
		message,
		...locateJsonParseError(message, readTextOrUndefined(path)),
	});
}

let keybindingValueValidator: ReturnType<typeof Compile<typeof KeybindingValueSchema>> | undefined;

/**
 * phi silently drops an unparseable keybindings.json (every custom binding is lost) and silently
 * skips each invalid value, so both are reported: the first as an error, the second as a warning.
 */
function checkKeybindingsFile(report: Report, path: string): void {
	const text = readTextOrUndefined(path);
	if (text === undefined) return;
	report.check("keybindings", path);
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(text));
	} catch (error) {
		const message = errorText(error);
		report.add({
			severity: "error",
			kind: "keybindings",
			path,
			message: `${message} (phi ignores this file)`,
			...locateJsonParseError(message, text),
		});
		return;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		report.add({
			severity: "error",
			kind: "keybindings",
			path,
			message: "expected a JSON object of keybinding ids to keys (phi ignores this file)",
		});
		return;
	}
	keybindingValueValidator ??= Compile(KeybindingValueSchema);
	const validator = keybindingValueValidator;
	const { config } = migrateKeybindingsConfig(parsed as Record<string, unknown>);
	for (const [id, value] of Object.entries(config)) {
		if (id === "$schema" || validator.Check(value)) continue;
		report.add({
			severity: "warning",
			kind: "keybindings",
			path,
			message: `"${id}": ${JSON.stringify(value)} is not a key or list of keys (phi ignores this binding)`,
			...locateJsonPath(text, [id]),
		});
	}
}

/**
 * mcp.json through the bridge's own loader. A thrown error means phi starts no MCP server at all;
 * warnings (a malformed server, chmod advice, an invalid project overlay) are non-fatal.
 */
async function checkMcp(
	report: Report,
	options: { configDir: string; project?: { cwd: string; path: string }; only?: "global" | "project" },
): Promise<void> {
	const globalPath = resolveMcpConfigPath(options.configDir);
	const projectPath = options.project?.path;
	const wantGlobal = options.only !== "project";
	if (wantGlobal && existsSync(globalPath)) report.check("mcp", globalPath);
	if (projectPath && existsSync(projectPath)) report.check("mcp", projectPath);
	let warnings: string[];
	try {
		const config = await loadBridgeConfig(
			options.configDir,
			options.project ? { cwd: options.project.cwd, trusted: true } : undefined,
		);
		warnings = config.warnings;
	} catch (error) {
		if (wantGlobal) report.add({ severity: "error", kind: "mcp", path: globalPath, message: errorText(error) });
		return;
	}
	for (const warning of warnings) {
		const isProject = projectPath !== undefined && warning.includes(projectPath);
		if (options.only === "project" && !isProject) continue;
		if (options.only === "global" && isProject) continue;
		report.add({ severity: "warning", kind: "mcp", path: isProject ? projectPath : globalPath, message: warning });
	}
}

/** An mcp.json phi would not read from `dir` (PHI_MCP_CONFIG points elsewhere): check its shape only. */
function checkStandaloneMcpFile(report: Report, path: string): void {
	const text = readTextOrUndefined(path);
	if (text === undefined) return;
	report.check("mcp", path);
	if (!asRecord(safeJsonParse(text))) {
		report.add({
			severity: "error",
			kind: "mcp",
			path,
			message: `${path} is not a JSON object. Expected {"mcpServers": { ... }}.`,
		});
	}
}

/** Every `hub/state.json` row must point at its materialized bundle directory. */
async function checkHubState(context: CheckContext, report: Report): Promise<void> {
	const statePath = createHubPaths(context.agentDir).statePath;
	if (!existsSync(statePath)) return;
	let bundles: HubState;
	try {
		bundles = (await readHubStateFile(statePath)).bundles;
	} catch (error) {
		report.add({ severity: "error", kind: "hub", path: statePath, message: errorText(error) });
		return;
	}
	for (const key of Object.keys(bundles).sort()) {
		const row = bundles[key];
		report.check("hub", row.path);
		if (!existsSync(row.path)) {
			report.add({
				severity: "error",
				kind: "hub",
				path: row.path,
				message: `path does not exist (hub/state.json row "${key}" v${row.version})`,
			});
		}
	}
}

// ============================================================================
// Full scan
// ============================================================================

const SETTINGS_RESOURCE_KINDS = {
	skills: "skill",
	prompts: "prompt",
	themes: "theme",
	extensions: "extension",
} as const satisfies Record<string, ConfigKind>;

function isSettingsPattern(entry: string): boolean {
	return (
		entry.startsWith("!") ||
		entry.startsWith("+") ||
		entry.startsWith("-") ||
		entry.includes("*") ||
		entry.includes("?")
	);
}

/** `npm:` and git sources, classified the way the package manager parses a source. */
function isRemotePackageSource(source: string): boolean {
	return source.startsWith("npm:") || (!isLocalPath(source) && parseGitUrl(source) !== null);
}

/**
 * Plain `skills`/`prompts`/`themes`/`extensions` entries and local `packages` must exist: phi
 * silently loads nothing for a missing one. A missing npm/git package is installed at the next start
 * (outside `--offline`), so it is only a warning: its resources could not be checked.
 */
function checkSettingsReferences(
	context: CheckContext,
	report: Report,
	manager: SettingsManager,
	packageManager: DefaultPackageManager,
): void {
	const scopes = [{ settings: manager.getGlobalSettings(), baseDir: context.agentDir }];
	if (context.includeProject) scopes.push({ settings: manager.getProjectSettings(), baseDir: context.projectDir });

	for (const { settings, baseDir } of scopes) {
		for (const [field, kind] of Object.entries(SETTINGS_RESOURCE_KINDS)) {
			const entries = settings[field as keyof typeof SETTINGS_RESOURCE_KINDS];
			if (!Array.isArray(entries)) continue;
			for (const entry of entries) {
				if (typeof entry !== "string" || isSettingsPattern(entry) || entry.startsWith("builtin:")) continue;
				const path = resolvePath(entry, baseDir, { homeDir: context.homeDir, trim: true });
				if (existsSync(path)) continue;
				report.add({ severity: "error", kind, path, message: `path does not exist (settings.json "${field}")` });
			}
		}

		for (const pkg of settings.packages ?? []) {
			const source = (typeof pkg === "string" ? pkg : pkg.source)?.trim();
			if (typeof source !== "string" || !source || isRemotePackageSource(source)) continue;
			const path = resolvePath(source, baseDir, { homeDir: context.homeDir, trim: true });
			if (!existsSync(path)) {
				report.add({
					severity: "error",
					kind: "bundle",
					path,
					message: `package path does not exist (settings.json "packages")`,
				});
			}
		}
	}

	// npm/git packages: the package manager knows where each one is installed.
	let configured: ReturnType<DefaultPackageManager["listConfiguredPackages"]>;
	try {
		configured = packageManager.listConfiguredPackages();
	} catch {
		return; // Reported by the resolve step, which fails the same way.
	}
	for (const entry of configured) {
		const source = entry.source.trim();
		if (!isRemotePackageSource(source) || entry.installedPath) continue;
		const scopeDir = entry.scope === "project" ? context.projectDir : context.agentDir;
		report.add({
			severity: "warning",
			kind: "bundle",
			path: join(scopeDir, "settings.json"),
			message: `package ${source} is not installed; phi installs it at the next start (its resources were not checked)`,
		});
	}
}

/**
 * Full scan: everything phi would load at startup in `cwd` — user + project skills/prompts/themes,
 * `skills`/`prompts`/`themes` settings entries, every enabled package (hub bundles included; never
 * installs a missing package), global + project settings.json, models.json (layered with enabled
 * hub model bundles), keybindings.json, mcp.json, hub state rows.
 */
export async function checkConfig(options: ConfigCheckOptions): Promise<ConfigCheckResult> {
	const context = createContext(options);
	const report = new Report();

	// settings.json: parse errors as phi reports them, then schema mismatches.
	const settingsPaths: Partial<Record<SettingsScope, string>> = {
		global: join(context.agentDir, "settings.json"),
	};
	if (context.includeProject) settingsPaths.project = join(context.projectDir, "settings.json");
	const settingsManager = SettingsManager.fromStorage(new ReadOnlySettingsStorage(settingsPaths), {
		projectTrusted: context.includeProject,
	});
	addSettingsFindings(report, settingsManager, settingsPaths);

	// Skills, prompts, themes and extensions, discovered by the package manager exactly as at startup.
	const packageManager = new DefaultPackageManager({
		cwd: context.cwd,
		agentDir: context.agentDir,
		settingsManager,
		readOnly: true,
	});
	checkSettingsReferences(context, report, settingsManager, packageManager);
	try {
		checkResolvedResources(context, report, await packageManager.resolve(async () => "skip"));
	} catch (error) {
		report.add({
			severity: "error",
			kind: "bundle",
			path: settingsPaths.global ?? context.agentDir,
			message: `failed to resolve packages: ${errorText(error)}`,
		});
	}

	// models.json: enabled hub model bundles first, the user's own file last (highest precedence).
	let modelLayers: string[] = [];
	try {
		modelLayers = await enabledModelBundlePaths(context.agentDir);
	} catch {
		// Same as the model runtime: a broken layer resolver falls back to the user's file alone.
	}
	for (const path of [...modelLayers, join(context.agentDir, "models.json")]) {
		await checkModelsFile(report, path);
	}

	checkKeybindingsFile(report, join(context.agentDir, "keybindings.json"));

	await checkMcp(report, {
		configDir: context.agentDir,
		project: context.includeProject ? { cwd: context.cwd, path: join(context.projectDir, "mcp.json") } : undefined,
	});

	await checkHubState(context, report);

	return report.result();
}

// ============================================================================
// Path classification
// ============================================================================

/** Path segments of `target` below `root`, or undefined when `target` is not inside `root`. */
function segmentsBelow(root: string, target: string): string[] | undefined {
	if (target === root) return [];
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	if (!target.startsWith(prefix)) return undefined;
	return target.slice(prefix.length).split(sep).filter(Boolean);
}

/** Config kind of a path inside `<agentDir>` or `<cwd>/.pi`, given its segments below that root. */
function classifyScopeSegments(segments: string[]): ConfigKind | undefined {
	const [first] = segments;
	const last = segments[segments.length - 1] ?? "";
	if (segments.length === 1) {
		switch (first) {
			case "settings.json":
				return "settings";
			case "models.json":
				return "models";
			case "keybindings.json":
				return "keybindings";
			case "mcp.json":
				return "mcp";
		}
	}
	switch (first) {
		case "skills":
			return "skill";
		case "prompts":
			return segments.length === 1 || last.endsWith(".md") ? "prompt" : undefined;
		case "themes":
			return segments.length === 1 || last.endsWith(".json") ? "theme" : undefined;
		case "extensions":
			return "extension";
		default:
			return undefined;
	}
}

/** Config kind of a path inside a materialized hub bundle, given its segments below `hub/bundles`. */
function classifyBundleSegments(segments: string[]): ConfigKind {
	// <owner>/<slug>/v<N>/<resource dir>/...
	const inner = segments.slice(3);
	const [first] = inner;
	const last = inner[inner.length - 1] ?? "";
	switch (first) {
		case "skills":
			return "skill";
		case "prompts":
			return last.endsWith(".md") ? "prompt" : "bundle";
		case "themes":
			return last.endsWith(".json") ? "theme" : "bundle";
		case "extensions":
			return "extension";
		case "models":
			return inner.length === 2 && last === "models.json" ? "models" : "bundle";
		case "settings":
			if (inner.length === 2 && last === "settings.json") return "settings";
			if (inner.length === 2 && last === "keybindings.json") return "keybindings";
			return "bundle";
		default:
			return "bundle";
	}
}

/**
 * Is `absolutePath` phi configuration, and which kind? Pure path logic (no I/O), cheap enough to
 * run on every tool call. Recognizes:
 *  - any file named `SKILL.md`, anywhere (skills are authored in many repos) → "skill"
 *  - `<agentDir>|<cwd>/.pi` : `settings.json`, `models.json`, `keybindings.json`, `mcp.json`,
 *    files under `skills/`, `prompts/` (*.md), `themes/` (*.json), `extensions/`
 *  - files under `<agentDir>/hub/bundles/` → the matching resource kind, else "bundle";
 *    `<agentDir>/hub/state.json` → "hub"
 *
 * Paths are compared as given (no symlink resolution); a relative path resolves against `cwd`.
 */
export function classifyConfigPath(
	absolutePath: string,
	options: Pick<ConfigCheckOptions, "cwd" | "agentDir">,
): ConfigKind | undefined {
	const cwd = resolve(options.cwd);
	const target = resolve(cwd, absolutePath);
	if (basename(target) === "SKILL.md") return "skill";

	const agentSegments = segmentsBelow(resolve(cwd, options.agentDir), target);
	if (agentSegments && agentSegments.length > 0) {
		if (agentSegments[0] === "hub") {
			if (agentSegments.length === 2 && agentSegments[1] === "state.json") return "hub";
			if (agentSegments[1] === "bundles") return classifyBundleSegments(agentSegments.slice(2));
			return undefined;
		}
		const kind = classifyScopeSegments(agentSegments);
		if (kind) return kind;
	}

	const projectSegments = segmentsBelow(join(cwd, CONFIG_DIR_NAME), target);
	if (projectSegments && projectSegments.length > 0) return classifyScopeSegments(projectSegments);
	return undefined;
}

// ============================================================================
// Targeted checks
// ============================================================================

/**
 * The nearest `SKILL.md` at or above `startDir`, never leaving a `skills/` container, the agent or
 * project config dir, or the home directory.
 */
function findEnclosingSkillFile(context: CheckContext, startDir: string): string | undefined {
	const stopDirs = new Set([context.homeDir, context.agentDir, context.projectDir]);
	let dir = startDir;
	for (let depth = 0; depth < 8; depth++) {
		if (stopDirs.has(dir)) return undefined;
		const candidate = join(dir, "SKILL.md");
		if (existsSync(candidate)) return candidate;
		if (basename(dir) === "skills") return undefined;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
	return undefined;
}

/** The skill file (or skills container) a skill-kind path stands for; undefined: nothing to check. */
function skillPathFor(context: CheckContext, target: string, stats: Stats): string | undefined {
	if (stats.isDirectory()) {
		const ownSkillFile = join(target, "SKILL.md");
		if (existsSync(ownSkillFile)) return ownSkillFile;
		// A directory inside a skill (scripts/) stands for that skill; anything else is a skills
		// container whose every skill is checked (collisions among them included).
		return findEnclosingSkillFile(context, dirname(target)) ?? target;
	}
	if (basename(target) === "SKILL.md") return target;
	const enclosing = findEnclosingSkillFile(context, dirname(target));
	if (enclosing) return enclosing;
	// A markdown file directly inside a skills container is itself a skill.
	return target.endsWith(".md") && basename(dirname(target)) === "skills" ? target : undefined;
}

/** A directory phi would load as a package: a pi manifest, or conventional resource dirs. */
function looksLikePackageRoot(dir: string): boolean {
	for (const name of ["skills", "prompts", "themes", "extensions"]) {
		if (statOrUndefined(join(dir, name))?.isDirectory()) return true;
	}
	if (existsSync(join(dir, MODELS_BUNDLE_PATH))) return true;
	if (existsSync(join(dir, "settings", "settings.json")) || existsSync(join(dir, "settings", "keybindings.json"))) {
		return true;
	}
	return readPiManifest(join(dir, "package.json")) !== null;
}

/**
 * One package root (a hub bundle version dir, or any pi package): its resources resolve through the
 * package manager as a local source, exactly as when `packages` links it; hub-only kinds
 * (`models/models.json`, the `settings/` fragment) are checked too.
 */
async function checkBundleRoot(context: CheckContext, report: Report, root: string): Promise<void> {
	report.check("bundle", root);
	const packageManager = new DefaultPackageManager({
		cwd: context.cwd,
		agentDir: context.agentDir,
		settingsManager: SettingsManager.inMemory(),
		readOnly: true,
	});
	const resolved = await packageManager.resolveExtensionSources([root], { temporary: true });
	// A root with no loadable resources resolves as one extension: itself. Nothing to check there.
	checkResolvedResources(context, report, resolved, { skipExtensionPath: root });
	await checkModelsFile(report, join(root, MODELS_BUNDLE_PATH));
	const settingsFragment = join(root, "settings", "settings.json");
	if (existsSync(settingsFragment)) checkSettingsFile(report, settingsFragment);
	checkKeybindingsFile(report, join(root, "settings", "keybindings.json"));
}

/** Version directories (`<owner>/<slug>/v<N>`) at or below `dir`, a directory inside `hub/bundles`. */
function bundleVersionDirs(dir: string, depth: number): string[] {
	if (depth >= 3) return [dir];
	let entries: string[];
	try {
		entries = readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
	return entries.flatMap((name) => bundleVersionDirs(join(dir, name), depth + 1));
}

async function checkBundleTarget(context: CheckContext, report: Report, target: string, stats: Stats): Promise<void> {
	const bundlesDir = createHubPaths(context.agentDir).bundlesDir;
	const segments = segmentsBelow(bundlesDir, target);
	if (segments) {
		if (segments.length >= 3) {
			await checkBundleRoot(context, report, join(bundlesDir, ...segments.slice(0, 3)));
			return;
		}
		for (const root of bundleVersionDirs(target, segments.length)) await checkBundleRoot(context, report, root);
		return;
	}
	await checkBundleRoot(context, report, stats.isDirectory() ? target : dirname(target));
}

/** A file that may be named or may be a directory holding it (`settings` kind on `.pi/`, ...). */
function fileIn(target: string, stats: Stats, name: string): string | undefined {
	if (!stats.isDirectory()) return target;
	const path = join(target, name);
	return existsSync(path) ? path : undefined;
}

async function checkMcpTarget(context: CheckContext, report: Report, path: string): Promise<void> {
	const dir = dirname(path);
	if (dir !== context.agentDir && basename(dir) === CONFIG_DIR_NAME) {
		// A project's mcp.json is an enablement overlay for the global servers, validated against them.
		await checkMcp(report, { configDir: context.agentDir, project: { cwd: dirname(dir), path }, only: "project" });
	} else if (resolveMcpConfigPath(dir) === path) {
		await checkMcp(report, { configDir: dir, only: "global" });
	} else {
		checkStandaloneMcpFile(report, path);
	}
}

/** `<agentDir>` or `<cwd>/.pi` itself: every config file and resource directory directly in it. */
async function checkConfigDir(context: CheckContext, report: Report, dir: string): Promise<void> {
	for (const name of ["settings.json", "models.json", "keybindings.json", "mcp.json", "skills", "prompts", "themes"]) {
		const path = join(dir, name);
		if (existsSync(path)) await checkTargetPath(context, report, path, undefined);
	}
	const extensionsDir = join(dir, "extensions");
	if (existsSync(extensionsDir)) report.check("extension", extensionsDir);
	if (dir === context.agentDir) await checkHubState(context, report);
}

async function checkTargetPath(
	context: CheckContext,
	report: Report,
	target: string,
	kindHint: ConfigKind | undefined,
): Promise<void> {
	const kind = kindHint ?? classifyConfigPath(target, context);
	const stats = statOrUndefined(target);
	if (!stats) {
		report.add({ severity: "error", kind: kind ?? "bundle", path: target, message: "path does not exist" });
		return;
	}

	switch (kind) {
		case "skill": {
			const path = skillPathFor(context, target, stats);
			if (path) checkSkillFiles(context, report, [path]);
			return;
		}
		case "prompt":
			checkPromptFiles(context, report, [target]);
			return;
		case "theme":
			checkThemeFiles(report, [target]);
			return;
		case "settings": {
			const path = fileIn(target, stats, "settings.json");
			if (path) checkSettingsFile(report, path);
			return;
		}
		case "models": {
			const path = fileIn(target, stats, "models.json");
			if (path) await checkModelsFile(report, path);
			return;
		}
		case "keybindings": {
			const path = fileIn(target, stats, "keybindings.json");
			if (path) checkKeybindingsFile(report, path);
			return;
		}
		case "mcp": {
			const path = fileIn(target, stats, "mcp.json");
			if (path) await checkMcpTarget(context, report, path);
			return;
		}
		case "hub":
			if (stats.isDirectory()) await checkBundleTarget(context, report, target, stats);
			else await checkHubState(context, report);
			return;
		case "extension":
			report.check("extension", target);
			return;
		case "bundle":
			await checkBundleTarget(context, report, target, stats);
			return;
		case undefined:
			break;
	}

	// Not recognizable from the path alone.
	if (stats.isDirectory()) {
		if (target === context.agentDir || target === context.projectDir) {
			await checkConfigDir(context, report, target);
		} else if (existsSync(join(target, "SKILL.md"))) {
			checkSkillFiles(context, report, [join(target, "SKILL.md")]);
		} else if (looksLikePackageRoot(target)) {
			await checkBundleRoot(context, report, target);
		}
		return;
	}
	const enclosing = findEnclosingSkillFile(context, dirname(target));
	if (enclosing) checkSkillFiles(context, report, [enclosing]);
}

/**
 * Targeted check of specific files or directories. Each path is classified with
 * {@link classifyConfigPath}; `kindHint` forces a kind (e.g. the hub checking a skill directory it
 * is about to publish, or a SKILL.md being authored inside some repo).
 *
 * - A skill directory or any file inside one → its SKILL.md is checked.
 * - A directory that holds skills/prompts/themes subdirectories (a hub bundle or package root) →
 *   every resource inside it is checked.
 * - A path that does not exist → an error finding ("path does not exist").
 * - A path that is not phi config and has no hint → ignored (not in `checked`).
 *
 * Each path is checked on its own, so a single resource is never reported as colliding with the
 * rest of the installed config; collisions inside one directory or bundle are reported.
 */
export async function checkConfigPaths(
	paths: string[],
	options: ConfigCheckOptions & { kindHint?: ConfigKind },
): Promise<ConfigCheckResult> {
	const context = createContext(options);
	const report = new Report();
	for (const path of paths) {
		await checkTargetPath(context, report, resolvePath(path, context.cwd), options.kindHint);
	}
	return report.result();
}

// ============================================================================
// Report formatting
// ============================================================================

const ANSI = {
	red: "\x1b[31m",
	yellow: "\x1b[33m",
	green: "\x1b[32m",
	bold: "\x1b[1m",
	dim: "\x1b[2m",
	reset: "\x1b[0m",
} as const;

const SUMMARY_ORDER: ConfigKind[] = [
	"skill",
	"prompt",
	"theme",
	"extension",
	"settings",
	"models",
	"keybindings",
	"mcp",
	"hub",
	"bundle",
];

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

function summaryLabel(kind: ConfigKind, count: number): string {
	switch (kind) {
		case "skill":
			return plural(count, "skill");
		case "prompt":
			return plural(count, "prompt");
		case "theme":
			return plural(count, "theme");
		case "extension":
			return plural(count, "extension path");
		case "settings":
			return plural(count, "settings file");
		case "models":
		case "keybindings":
		case "mcp":
			return count === 1 ? `${kind}.json` : `${count} ${kind}.json files`;
		case "hub":
			return plural(count, "hub bundle");
		case "bundle":
			return plural(count, "bundle");
	}
}

function formatSummary(checked: readonly ConfigCheckedItem[]): string {
	const counts = new Map<ConfigKind, number>();
	for (const item of checked) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
	const parts = SUMMARY_ORDER.filter((kind) => counts.has(kind)).map((kind) =>
		summaryLabel(kind, counts.get(kind) ?? 0),
	);
	return parts.length > 0 ? `checked ${parts.join(", ")}` : "checked nothing: no phi config found";
}

/** nginx -t style report. Ends with "phi config: test is successful" or "phi config: test failed". */
export function formatConfigCheck(result: ConfigCheckResult, options: FormatConfigCheckOptions = {}): string {
	const color = options.color ?? false;
	const maxMessageLines = Math.max(0, options.maxMessageLines ?? 12);
	const home = options.tildify === false ? undefined : homedir();
	const paint = (text: string, code: string) => (color ? `${code}${text}${ANSI.reset}` : text);
	const displayText = (text: string) =>
		home && home !== sep
			? text
					.split(`${home}${sep}`)
					.join(`~${sep}`)
					.replace(new RegExp(`${escapeRegExp(home)}$`), "~")
			: text;

	const lines: string[] = [];
	for (const finding of result.findings) {
		const mark = finding.severity === "error" ? paint("✗", ANSI.red) : paint("!", ANSI.yellow);
		let location = displayText(finding.path);
		if (finding.line !== undefined) {
			location += `:${finding.line}`;
			if (finding.column !== undefined) location += `:${finding.column}`;
		}
		const [first = "", ...rest] = displayText(finding.message)
			.split("\n")
			.filter((line) => line.trim() !== "");
		lines.push(`  ${mark} ${paint(location, ANSI.bold)}  ${first}`);
		const shown = rest.length > maxMessageLines + 1 ? rest.slice(0, maxMessageLines) : rest;
		for (const line of shown) lines.push(`      ${line}`);
		if (shown.length < rest.length) lines.push(paint(`      … ${rest.length - shown.length} more lines`, ANSI.dim));
	}

	// With nothing checked, findings (a missing path) already say why.
	if ((options.summary ?? true) && (result.checked.length > 0 || result.findings.length === 0)) {
		lines.push(paint(formatSummary(result.checked), ANSI.dim));
	}

	if (options.verdict ?? true) {
		const errors = plural(result.errorCount, "error");
		const warnings = plural(result.warningCount, "warning");
		if (result.errorCount > 0) {
			const counts = result.warningCount > 0 ? `${errors}, ${warnings}` : errors;
			lines.push(paint(`phi config: test failed (${counts})`, ANSI.red));
		} else if (options.strict && result.warningCount > 0) {
			lines.push(paint(`phi config: test failed (${warnings}, --strict)`, ANSI.red));
		} else if (result.warningCount > 0) {
			lines.push(paint(`phi config: test is successful with ${warnings}`, ANSI.yellow));
		} else {
			lines.push(paint("phi config: test is successful", ANSI.green));
		}
	}

	return lines.join("\n");
}

/** Whether a result passes: no errors, and no warnings either under `strict`. */
export function configCheckPassed(result: ConfigCheckResult, options: { strict?: boolean } = {}): boolean {
	return result.errorCount === 0 && (!options.strict || result.warningCount === 0);
}
