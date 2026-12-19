/**
 * Homebrew side of the phi updater.
 *
 * phi is also published as the `exowatt-labs/exowatt/phi` formula, with the same
 * archives as the internal Forca feed. A Homebrew install updates through brew;
 * a Forca install falls back to brew when the Forca feed cannot be reached (off
 * the Exowatt network its DNS does not resolve). Every process and filesystem
 * call goes through `HomebrewSystem` so tests never run the real brew.
 */
import { spawn } from "node:child_process";
import {
	accessSync,
	constants,
	lstatSync,
	readlinkSync,
	realpathSync,
	renameSync,
	statSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, join, sep } from "node:path";
import { getPackageDir } from "../../config.ts";
import { isDifferentRelease, type PhiRelease, readCurrentPhiRelease } from "./version.ts";

export const PHI_HOMEBREW_FORMULA = "exowatt-labs/exowatt/phi";
/** The tap that holds the formula (`Exowatt-Labs/homebrew-exowatt`). */
export const PHI_HOMEBREW_TAP = "exowatt-labs/exowatt";
/** Public twin of the Forca downloads directory; `versions.json` has the same schema. */
export const PHI_HOMEBREW_RELEASES_BASE_URL = "https://github.com/Exowatt-Labs/phi/releases/latest/download";
/** GitHub answers with a redirect to objects.githubusercontent.com, so allow more than Forca's 3 s. */
export const HOMEBREW_CHECK_TIMEOUT_MS = 10_000;
/** Where brew usually lives when it is not on PATH (Apple silicon, Intel macOS, Linux). */
export const HOMEBREW_DEFAULT_BREW_PATHS = [
	"/opt/homebrew/bin/brew",
	"/usr/local/bin/brew",
	"/home/linuxbrew/.linuxbrew/bin/brew",
];

const OUTPUT_TAIL_BYTES = 16_384;
/** `brew info --json=v2` for one formula is a few KB; this only bounds a runaway child. */
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const HOMEBREW_KEG_LIBEXEC_PATTERN = /^(.+)\/Cellar\/phi\/[^/]+\/libexec$/;

export interface CommandResult {
	/** Everything the child wrote to stdout (empty with inherited stdio). */
	stdout: string;
	/** The last 16 KB of stdout and stderr together, trimmed. */
	output: string;
}

export interface RunOptions {
	env: NodeJS.ProcessEnv;
	/** Stream to the terminal (CLI) instead of capturing. */
	inheritStdio: boolean;
}

/** Process and filesystem access for the Homebrew code; tests replace it. */
export interface HomebrewSystem {
	/** PATH, HOMEBREW_PREFIX and PHI_BIN_DIR come from here, and it is the base of every brew child's env. */
	readonly env: NodeJS.ProcessEnv;
	readonly homedir: string;
	run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult>;
	isExecutable(path: string): boolean;
	readFile(path: string): Promise<string>;
	realpath(path: string): string;
	lstat(path: string): { isSymbolicLink(): boolean };
	readlink(path: string): string;
	symlink(target: string, path: string): void;
	rename(from: string, to: string): void;
	unlink(path: string): void;
}

export class CommandFailedError extends Error {
	readonly code: number | null;
	readonly output: string;

	constructor(display: string, code: number | null, signal: NodeJS.Signals | null, output: string) {
		const reason = signal ? `${display} stopped by ${signal}` : `${display} exited with status ${code ?? "?"}`;
		super(output ? `${reason}: ${output}` : reason);
		this.name = "CommandFailedError";
		this.code = code;
		this.output = output;
	}
}

function runProcess(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
	const display = [basename(command), ...args].join(" ");
	return new Promise<CommandResult>((resolve, reject) => {
		const child = spawn(command, args, {
			stdio: options.inheritStdio ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
			env: options.env,
		});
		let stdout = "";
		let output = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			const text = chunk.toString();
			if (stdout.length < MAX_STDOUT_BYTES) stdout += text;
			output = (output + text).slice(-OUTPUT_TAIL_BYTES);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			output = (output + chunk.toString()).slice(-OUTPUT_TAIL_BYTES);
		});
		child.once("error", reject);
		// `close`, not `exit`: stdout must be complete before brew info's JSON is parsed.
		child.once("close", (code, signal) => {
			if (code === 0) resolve({ stdout, output: output.trim() });
			else reject(new CommandFailedError(display, code, signal, output.trim()));
		});
	});
}

function isExecutableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export const nodeHomebrewSystem: HomebrewSystem = {
	get env() {
		return process.env;
	},
	get homedir() {
		return homedir();
	},
	run: runProcess,
	isExecutable: isExecutableFile,
	readFile: (path) => readFile(path, "utf8"),
	realpath: (path) => realpathSync(path),
	lstat: (path) => lstatSync(path),
	readlink: (path) => readlinkSync(path),
	symlink: (target, path) => symlinkSync(target, path),
	rename: (from, to) => renameSync(from, to),
	unlink: (path) => unlinkSync(path),
};

export function getHomebrewBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	return env.PHI_HOMEBREW_BASE_URL || PHI_HOMEBREW_RELEASES_BASE_URL;
}

/** The keg's libexec through the stable `opt` link: the release `brew` installed last. */
export function getHomebrewPhiDir(prefix: string): string {
	return join(prefix, "opt", "phi", "libexec");
}

export function readHomebrewPhiRelease(
	prefix: string,
	system: HomebrewSystem = nodeHomebrewSystem,
): Promise<PhiRelease | undefined> {
	return readCurrentPhiRelease(getHomebrewPhiDir(prefix), (path) => system.readFile(path));
}

export interface HomebrewInstall {
	/** Homebrew prefix, e.g. /opt/homebrew. */
	prefix: string;
	/** `<prefix>/bin/brew`. */
	brew: string;
}

/**
 * A Homebrew phi runs from `<prefix>/Cellar/phi/<version>/libexec`, whichever
 * link (`<prefix>/bin/phi`, `opt/phi`) started it, so resolve before matching.
 */
export function detectHomebrewInstall(
	packageDir = getPackageDir(),
	system: HomebrewSystem = nodeHomebrewSystem,
): HomebrewInstall | undefined {
	let resolved: string;
	try {
		resolved = system.realpath(packageDir);
	} catch {
		return undefined;
	}
	const prefix = HOMEBREW_KEG_LIBEXEC_PATTERN.exec(resolved)?.[1];
	return prefix ? { prefix, brew: join(prefix, "bin", "brew") } : undefined;
}

/** Places to look for brew, most specific first, without duplicates. */
export function getBrewCandidates(
	options: { prefix?: string } = {},
	system: HomebrewSystem = nodeHomebrewSystem,
): string[] {
	const candidates: string[] = [];
	if (options.prefix) candidates.push(join(options.prefix, "bin", "brew"));
	const envPrefix = system.env.HOMEBREW_PREFIX;
	if (envPrefix && isAbsolute(envPrefix)) candidates.push(join(envPrefix, "bin", "brew"));
	for (const entry of (system.env.PATH ?? "").split(delimiter)) {
		// A relative PATH entry would pick up whatever `brew` sits in the cwd.
		if (entry && isAbsolute(entry)) candidates.push(join(entry, "brew"));
	}
	candidates.push(...HOMEBREW_DEFAULT_BREW_PATHS, join(system.homedir, ".linuxbrew", "bin", "brew"));
	return [...new Set(candidates)];
}

export function findBrew(
	options: { prefix?: string } = {},
	system: HomebrewSystem = nodeHomebrewSystem,
): string | undefined {
	return getBrewCandidates(options, system).find((path) => system.isExecutable(path));
}

/**
 * Env for a brew child. HOMEBREW_NO_INSTALL_CLEANUP keeps the running version's
 * Cellar dir, so open phi sessions keep their assets. Every call except our own
 * `brew update` also gets HOMEBREW_NO_AUTO_UPDATE, so brew does not update twice.
 */
export function getHomebrewEnv(base: NodeJS.ProcessEnv, subcommand: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base, HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_ENV_HINTS: "1" };
	if (subcommand !== "update") env.HOMEBREW_NO_AUTO_UPDATE = "1";
	return env;
}

/** Run brew; rejects with `CommandFailedError` (carrying the output tail) on a non-zero exit. */
export function runBrew(
	brew: string,
	args: readonly string[],
	options: { inheritStdio?: boolean } = {},
	system: HomebrewSystem = nodeHomebrewSystem,
): Promise<CommandResult> {
	return system.run(brew, args, {
		env: getHomebrewEnv(system.env, args[0] ?? ""),
		inheritStdio: options.inheritStdio === true,
	});
}

export async function getBrewPrefix(brew: string, system: HomebrewSystem = nodeHomebrewSystem): Promise<string> {
	const prefix = (await runBrew(brew, ["--prefix"], {}, system)).stdout.trim();
	if (!isAbsolute(prefix)) throw new Error(`brew --prefix printed no usable path: ${prefix || "(nothing)"}`);
	return prefix;
}

/** The formula's stable version, as the tap has it after `brew update`. */
export async function getPhiFormulaVersion(brew: string, system: HomebrewSystem = nodeHomebrewSystem): Promise<string> {
	const { stdout } = await runBrew(brew, ["info", "--json=v2", PHI_HOMEBREW_FORMULA], {}, system);
	let info: { formulae?: Array<{ versions?: { stable?: unknown } }> };
	try {
		info = JSON.parse(stdout);
	} catch {
		throw new Error(`brew info printed no JSON for ${PHI_HOMEBREW_FORMULA}`);
	}
	const stable = info.formulae?.[0]?.versions?.stable;
	if (typeof stable !== "string" || !stable.trim()) {
		throw new Error(`brew info shows no stable version for ${PHI_HOMEBREW_FORMULA}`);
	}
	return stable.trim();
}

export async function isPhiFormulaInstalled(
	brew: string,
	system: HomebrewSystem = nodeHomebrewSystem,
): Promise<boolean> {
	try {
		const { stdout } = await runBrew(brew, ["list", "--versions", PHI_HOMEBREW_FORMULA], {}, system);
		return stdout.trim().length > 0;
	} catch (error) {
		// `brew list --versions` exits 1 for a formula that is not installed. Checked by
		// shape, not instanceof, so a runner from another module instance still counts.
		if (error instanceof Error && "code" in error && error.code === 1) return false;
		throw error;
	}
}

/** `brew update`, then `brew upgrade` the formula, or `brew reinstall` it with force. */
export async function brewUpgradePhi(
	brew: string,
	options: { force?: boolean; inheritStdio?: boolean } = {},
	system: HomebrewSystem = nodeHomebrewSystem,
): Promise<void> {
	await runBrew(brew, ["update"], options, system);
	await runBrew(brew, [options.force ? "reinstall" : "upgrade", PHI_HOMEBREW_FORMULA], options, system);
}

/**
 * Unattended upgrade of a Homebrew phi to `release` (auto-update). Never
 * relinks anything. `brew upgrade` exits 0 when the tap has nothing newer yet,
 * so check what landed instead of reporting that as installed.
 */
export async function upgradeHomebrewPhiTo(
	install: HomebrewInstall,
	release: PhiRelease,
	system: HomebrewSystem = nodeHomebrewSystem,
): Promise<PhiRelease> {
	const brew = findBrew({ prefix: install.prefix }, system);
	if (!brew) throw new Error(`brew not found (looked for ${install.brew} first)`);
	await brewUpgradePhi(brew, {}, system);
	const installed = await readHomebrewPhiRelease(install.prefix, system);
	if (!installed || isDifferentRelease(installed, release)) {
		throw new Error(
			`brew upgrade did not install phi ${release.version} (Homebrew has ${installed?.version ?? "no phi"}); the formula may not have it yet`,
		);
	}
	return installed;
}

export function getPhiBinDir(system: HomebrewSystem = nodeHomebrewSystem): string {
	return system.env.PHI_BIN_DIR || join(system.homedir, ".local", "bin");
}

export interface RelinkResult {
	changed: Array<{ path: string; previous: string; target: string }>;
	errors: Array<{ path: string; target: string; error: string }>;
}

function isInside(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * Point the `phi` and `pi` links in the bin dir at `<prefix>/opt/phi/bin/*`, so
 * the next `phi` is the Homebrew one. Only symlinks that resolve into the
 * running install are touched; a wrapper script or a link to some other phi is
 * someone else's choice. Each swap is atomic: a new link under a temp name,
 * then rename over the old one, so `phi` never goes missing.
 */
export function relinkBinsToHomebrew(
	options: { packageDir: string; prefix: string; binDir?: string },
	system: HomebrewSystem = nodeHomebrewSystem,
): RelinkResult {
	const result: RelinkResult = { changed: [], errors: [] };
	const binDir = options.binDir ?? getPhiBinDir(system);
	let installRoot: string;
	try {
		installRoot = system.realpath(options.packageDir);
	} catch {
		return result;
	}
	for (const name of ["phi", "pi"]) {
		const path = join(binDir, name);
		const target = join(options.prefix, "opt", "phi", "bin", name);
		let previous: string;
		let resolved: string;
		try {
			if (!system.lstat(path).isSymbolicLink()) continue;
			previous = system.readlink(path);
			resolved = system.realpath(path);
		} catch {
			// Missing or dangling: not a link into the running install.
			continue;
		}
		if (!isInside(resolved, installRoot)) continue;
		const temp = join(binDir, `.${name}.phi-relink-${process.pid}-${Date.now()}`);
		try {
			system.symlink(target, temp);
			system.rename(temp, path);
			result.changed.push({ path, previous, target });
		} catch (error) {
			try {
				system.unlink(temp);
			} catch {}
			result.errors.push({ path, target, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return result;
}
