import {
	accessSync,
	chmodSync,
	constants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CommandFailedError,
	type CommandResult,
	type HomebrewSystem,
	PHI_HOMEBREW_FORMULA,
} from "../src/extensions/updater/homebrew.ts";
import type { PhiRelease } from "../src/extensions/updater/version.ts";

/** A release whose id, version and commit agree, so the updater can order it. */
export function phiRelease(version: string, run: number, sha = "a".repeat(12)): PhiRelease {
	return {
		version,
		releaseId: `${version}+${sha}.r${run}.1`,
		commit: `${sha}${"0".repeat(28)}`,
		publishedAt: "2026-12-19T00:00:00Z",
		installer: "phi-install.sh",
	};
}

const roots: string[] = [];

/** A fresh, realpath'd temp dir (macOS tmp lives behind /var -> /private/var). */
export function makeRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "phi-homebrew-")));
	roots.push(root);
	return root;
}

export function cleanupRoots(): void {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

function writeExecutable(path: string, content = "#!/bin/sh\nexit 0\n"): void {
	writeFileSync(path, content);
	chmodSync(path, 0o755);
}

/**
 * Install `release` as a keg the way the formula does (libexec tree, bin links
 * into libexec) and point `<prefix>/opt/phi` at it, like `brew install` and
 * `brew upgrade`. Returns the keg's libexec.
 */
export function installKeg(prefix: string, release: PhiRelease): string {
	const keg = join(prefix, "Cellar", "phi", release.version);
	const libexec = join(keg, "libexec");
	// A reinstall replaces the keg.
	rmSync(keg, { recursive: true, force: true });
	mkdirSync(libexec, { recursive: true });
	mkdirSync(join(keg, "bin"), { recursive: true });
	writeExecutable(join(libexec, "phi"));
	writeFileSync(join(libexec, "phi-version.json"), JSON.stringify(release));
	symlinkSync("../libexec/phi", join(keg, "bin", "phi"));
	symlinkSync("../libexec/phi", join(keg, "bin", "pi"));
	mkdirSync(join(prefix, "opt"), { recursive: true });
	rmSync(join(prefix, "opt", "phi"), { force: true });
	symlinkSync(`../Cellar/phi/${release.version}`, join(prefix, "opt", "phi"));
	return libexec;
}

/** A Homebrew prefix with an executable `bin/brew` stub (never run: `run` is faked). */
export function makePrefix(root: string): string {
	const prefix = join(root, "homebrew");
	mkdirSync(join(prefix, "bin"), { recursive: true });
	writeExecutable(join(prefix, "bin", "brew"));
	return prefix;
}

/** A Forca install (`~/.local/share/phi`) with `phi` and `pi` linked from the bin dir. */
export function makeForcaInstall(root: string, release: PhiRelease): { packageDir: string; binDir: string } {
	const packageDir = join(root, "share", "phi");
	const binDir = join(root, "bin");
	mkdirSync(packageDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeExecutable(join(packageDir, "phi"));
	writeFileSync(join(packageDir, "phi-version.json"), JSON.stringify(release));
	symlinkSync(join(packageDir, "phi"), join(binDir, "phi"));
	symlinkSync(join(packageDir, "phi"), join(binDir, "pi"));
	return { packageDir, binDir };
}

export interface BrewCall {
	command: string;
	args: string[];
	env: NodeJS.ProcessEnv;
	inheritStdio: boolean;
}

export interface FakeBrewOptions {
	root: string;
	prefix?: string;
	env?: NodeJS.ProcessEnv;
	/** `versions.stable` that `brew info` reports. */
	stable?: string;
	/** Whether `brew list --versions` finds the formula. */
	installed?: boolean;
	/** What `brew install`/`upgrade`/`reinstall` puts in the prefix; omit to change nothing. */
	installs?: PhiRelease;
	/** Fail this subcommand with exit 1. */
	fail?: string;
	/** Shared event log, to check ordering against progress callbacks. */
	events?: string[];
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Real filesystem, fake everything else: brew is never spawned, and only
 * executables under `root` count, so the machine's own brew is never found.
 * Uses node:fs directly, not `nodeHomebrewSystem`, which some tests replace.
 */
export function fakeHomebrewSystem(options: FakeBrewOptions): { system: HomebrewSystem; calls: BrewCall[] } {
	const calls: BrewCall[] = [];
	const system: HomebrewSystem = {
		env: options.env ?? { PATH: "" },
		homedir: join(options.root, "home"),
		isExecutable: (path) => path.startsWith(`${options.root}/`) && isExecutableFile(path),
		readFile: (path) => readFile(path, "utf8"),
		realpath: (path) => realpathSync(path),
		lstat: (path) => lstatSync(path),
		readlink: (path) => readlinkSync(path),
		symlink: (target, path) => symlinkSync(target, path),
		rename: (from, to) => renameSync(from, to),
		unlink: (path) => unlinkSync(path),
		run: async (command, args, runOptions): Promise<CommandResult> => {
			calls.push({ command, args: [...args], env: runOptions.env, inheritStdio: runOptions.inheritStdio });
			options.events?.push(`brew ${args.join(" ")}`);
			const subcommand = args[0] ?? "";
			if (options.fail === subcommand) {
				throw new CommandFailedError(`brew ${args.join(" ")}`, 1, null, `Error: ${subcommand} broke`);
			}
			switch (subcommand) {
				case "--prefix":
					return { stdout: `${options.prefix}\n`, output: "" };
				case "info":
					return {
						stdout: JSON.stringify({
							formulae: [{ full_name: PHI_HOMEBREW_FORMULA, versions: { stable: options.stable } }],
							casks: [],
						}),
						output: "",
					};
				case "list":
					if (!options.installed) throw new CommandFailedError(`brew ${args.join(" ")}`, 1, null, "");
					return { stdout: "phi 1.4.0-exo.54\n", output: "" };
				case "install":
				case "upgrade":
				case "reinstall":
					if (options.installs && options.prefix) installKeg(options.prefix, options.installs);
					return { stdout: "", output: "" };
				default:
					return { stdout: "", output: "" };
			}
		},
	};
	return { system, calls };
}
