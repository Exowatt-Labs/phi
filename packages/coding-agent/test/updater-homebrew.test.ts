import { chmodSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CommandFailedError,
	detectHomebrewInstall,
	findBrew,
	getBrewCandidates,
	getHomebrewEnv,
	getPhiBinDir,
	getPhiFormulaVersion,
	HOMEBREW_DEFAULT_BREW_PATHS,
	type HomebrewSystem,
	isPhiFormulaInstalled,
	nodeHomebrewSystem,
	PHI_HOMEBREW_FORMULA,
	relinkBinsToHomebrew,
	runBrew,
} from "../src/extensions/updater/homebrew.ts";
import {
	describePhiUpgrade,
	describePhiUpgradeProgress,
	type PhiUpgradeProgress,
	upgradePhi,
} from "../src/extensions/updater/index.ts";
import type { PhiUpdateCheck } from "../src/extensions/updater/version.ts";
import { allowNetwork } from "./test-network-env.ts";
import {
	cleanupRoots,
	fakeHomebrewSystem,
	installKeg,
	makeForcaInstall,
	makePrefix,
	makeRoot,
	phiRelease,
} from "./updater-homebrew-helpers.ts";

const exo54 = phiRelease("1.4.0-exo.54", 100, "a".repeat(12));
const exo55 = phiRelease("1.4.0-exo.55", 101, "b".repeat(12));

afterEach(() => cleanupRoots());

describe("detectHomebrewInstall", () => {
	it("finds the prefix of a keg install, whichever link the path goes through", () => {
		const root = makeRoot();
		const prefix = makePrefix(root);
		const libexec = installKeg(prefix, exo54);
		const expected = { prefix, brew: join(prefix, "bin", "brew") };

		expect(detectHomebrewInstall(libexec)).toEqual(expected);
		expect(detectHomebrewInstall(join(prefix, "opt", "phi", "libexec"))).toEqual(expected);
		// A prefix reached through a symlink resolves to the real one.
		symlinkSync(prefix, join(root, "linked-prefix"));
		expect(detectHomebrewInstall(join(root, "linked-prefix", "opt", "phi", "libexec"))).toEqual(expected);
	});

	it("does not mistake other layouts for Homebrew", () => {
		const root = makeRoot();
		const { packageDir } = makeForcaInstall(root, exo54);
		expect(detectHomebrewInstall(packageDir)).toBeUndefined();
		expect(detectHomebrewInstall(join(root, "missing"))).toBeUndefined();
		for (const dir of [
			join(root, "Cellar", "other", "1.0", "libexec"),
			join(root, "Cellar", "phi", "1.0", "libexec", "nested"),
			join(root, "Cellar", "phi", "libexec"),
		]) {
			mkdirSync(dir, { recursive: true });
			expect(detectHomebrewInstall(dir)).toBeUndefined();
		}
	});
});

describe("findBrew", () => {
	function systemWith(root: string, env: NodeJS.ProcessEnv): HomebrewSystem {
		return { ...fakeHomebrewSystem({ root }).system, env };
	}

	it("looks at the install prefix, HOMEBREW_PREFIX, PATH, then the usual places", () => {
		const root = makeRoot();
		const system = systemWith(root, {
			HOMEBREW_PREFIX: "/env-prefix",
			PATH: ["/a/bin", "relative/bin", "", "/env-prefix/bin", "/b/bin"].join(":"),
		});
		expect(getBrewCandidates({ prefix: "/keg-prefix" }, system)).toEqual([
			"/keg-prefix/bin/brew",
			"/env-prefix/bin/brew",
			"/a/bin/brew",
			"/b/bin/brew",
			...HOMEBREW_DEFAULT_BREW_PATHS,
			join(root, "home", ".linuxbrew", "bin", "brew"),
		]);
	});

	it("returns the first candidate that is an executable file", () => {
		const root = makeRoot();
		const prefix = makePrefix(root);
		const pathDir = join(root, "path-bin");
		mkdirSync(pathDir);
		// Not executable: skipped.
		writeFileSync(join(pathDir, "brew"), "#!/bin/sh\n");
		const envPrefix = join(root, "env-prefix");
		mkdirSync(join(envPrefix, "bin"), { recursive: true });
		writeFileSync(join(envPrefix, "bin", "brew"), "#!/bin/sh\n");
		chmodSync(join(envPrefix, "bin", "brew"), 0o755);

		const system = systemWith(root, { HOMEBREW_PREFIX: envPrefix, PATH: `${pathDir}:${join(prefix, "bin")}` });
		expect(findBrew({ prefix }, system)).toBe(join(prefix, "bin", "brew"));
		expect(findBrew({ prefix: join(root, "no-brew-here") }, system)).toBe(join(envPrefix, "bin", "brew"));
		expect(findBrew({}, { ...system, env: { PATH: `${pathDir}:${join(prefix, "bin")}` } })).toBe(
			join(prefix, "bin", "brew"),
		);
		expect(findBrew({}, { ...system, env: { PATH: pathDir } })).toBeUndefined();
	});
});

describe("brew runner", () => {
	it("sets the contract env, and HOMEBREW_NO_AUTO_UPDATE on everything but brew update", () => {
		const base = { PATH: "/usr/bin", KEEP: "me" };
		expect(getHomebrewEnv(base, "update")).toEqual({
			...base,
			HOMEBREW_NO_INSTALL_CLEANUP: "1",
			HOMEBREW_NO_ENV_HINTS: "1",
		});
		for (const subcommand of ["upgrade", "reinstall", "install", "tap", "info", "list", "--prefix"]) {
			expect(getHomebrewEnv(base, subcommand)).toEqual({
				...base,
				HOMEBREW_NO_INSTALL_CLEANUP: "1",
				HOMEBREW_NO_ENV_HINTS: "1",
				HOMEBREW_NO_AUTO_UPDATE: "1",
			});
		}
	});

	it("captures output from a real child and rejects with its output on a non-zero exit", async () => {
		const root = makeRoot();
		const brew = join(root, "brew");
		writeFileSync(
			brew,
			[
				"#!/bin/sh",
				'echo "args: $*"',
				'auto=unset; [ -n "$HOMEBREW_NO_AUTO_UPDATE" ] && auto=$HOMEBREW_NO_AUTO_UPDATE',
				'echo "auto-update: $auto cleanup: $HOMEBREW_NO_INSTALL_CLEANUP" >&2',
				'[ -n "$FAKE_BREW_NOISE" ] && head -c 20000 /dev/zero | tr "\\0" x',
				'code=0; [ -n "$FAKE_BREW_EXIT" ] && code=$FAKE_BREW_EXIT',
				'exit "$code"',
				"",
			].join("\n"),
		);
		chmodSync(brew, 0o755);
		const system = (env: NodeJS.ProcessEnv): HomebrewSystem => ({ ...nodeHomebrewSystem, env });

		const ok = await runBrew(brew, ["update"], {}, system({ PATH: process.env.PATH }));
		expect(ok.stdout).toBe("args: update\n");
		expect(ok.output).toContain("auto-update: unset cleanup: 1");

		const failed: unknown = await runBrew(
			brew,
			["upgrade", PHI_HOMEBREW_FORMULA],
			{},
			system({ PATH: process.env.PATH, FAKE_BREW_EXIT: "3" }),
		).catch((error: unknown) => error);
		expect(failed).toBeInstanceOf(CommandFailedError);
		const failure = failed as CommandFailedError;
		expect(failure.code).toBe(3);
		expect(failure.message.startsWith(`brew upgrade ${PHI_HOMEBREW_FORMULA} exited with status 3: `)).toBe(true);
		// stdout and stderr interleave in any order; both are in the tail.
		expect(failure.message).toContain(`args: upgrade ${PHI_HOMEBREW_FORMULA}`);
		expect(failure.message).toContain("auto-update: 1 cleanup: 1");

		const noisy = runBrew(
			brew,
			["upgrade", PHI_HOMEBREW_FORMULA],
			{},
			system({ PATH: process.env.PATH, FAKE_BREW_EXIT: "1", FAKE_BREW_NOISE: "1" }),
		);
		// The stderr line may be read before, between or after the stdout noise chunks, so the
		// tail need not end with "x"; it is bounded and (apart from that one line) all noise.
		await expect(noisy).rejects.toSatisfy(
			(error: CommandFailedError) =>
				error.output.length <= 16_384 && (error.output.match(/x/g) ?? []).length >= 16_000,
		);
	});

	it("reads the formula's stable version and whether it is installed", async () => {
		const root = makeRoot();
		const { system, calls } = fakeHomebrewSystem({ root, stable: "1.4.0-exo.55" });
		await expect(getPhiFormulaVersion("/b/brew", system)).resolves.toBe("1.4.0-exo.55");
		expect(calls[0]?.args).toEqual(["info", "--json=v2", PHI_HOMEBREW_FORMULA]);

		await expect(isPhiFormulaInstalled("/b/brew", system)).resolves.toBe(false);
		await expect(
			isPhiFormulaInstalled("/b/brew", fakeHomebrewSystem({ root, installed: true }).system),
		).resolves.toBe(true);
		await expect(getPhiFormulaVersion("/b/brew", fakeHomebrewSystem({ root }).system)).rejects.toThrow(
			"no stable version",
		);
		const broken: HomebrewSystem = {
			...system,
			run: async () => {
				throw new CommandFailedError("brew list", 2, null, "boom");
			},
		};
		await expect(isPhiFormulaInstalled("/b/brew", broken)).rejects.toThrow("boom");
	});
});

describe("relinkBinsToHomebrew", () => {
	it("re-points only the phi and pi links that resolve into the running install", () => {
		const root = makeRoot();
		const prefix = makePrefix(root);
		installKeg(prefix, exo55);
		const { packageDir, binDir } = makeForcaInstall(root, exo54);
		// Someone else's links and files stay as they are.
		const otherPhi = join(root, "other-phi");
		writeFileSync(otherPhi, "");
		symlinkSync(join(packageDir, "phi"), join(binDir, "phi-dev"));
		const { system } = fakeHomebrewSystem({ root });

		const result = relinkBinsToHomebrew({ packageDir, prefix, binDir }, system);

		expect(result).toEqual({
			changed: [
				{ path: join(binDir, "phi"), previous: join(packageDir, "phi"), target: join(prefix, "opt/phi/bin/phi") },
				{ path: join(binDir, "pi"), previous: join(packageDir, "phi"), target: join(prefix, "opt/phi/bin/pi") },
			],
			errors: [],
		});
		expect(readlinkSync(join(binDir, "phi"))).toBe(join(prefix, "opt/phi/bin/phi"));
		expect(readlinkSync(join(binDir, "pi"))).toBe(join(prefix, "opt/phi/bin/pi"));
		expect(readlinkSync(join(binDir, "phi-dev"))).toBe(join(packageDir, "phi"));
		// No temp link left behind.
		expect(readdirSync(binDir).sort()).toEqual(["phi", "phi-dev", "pi"]);
	});

	it("leaves links to another phi, regular files and missing names alone", () => {
		const root = makeRoot();
		const prefix = makePrefix(root);
		const { packageDir, binDir } = makeForcaInstall(root, exo54);
		const elsewhere = join(root, "elsewhere-phi");
		writeFileSync(elsewhere, "");
		const { system } = fakeHomebrewSystem({ root });
		// phi: a link to some other phi; pi: a wrapper script.
		const phiLink = join(binDir, "phi");
		const piPath = join(binDir, "pi");
		for (const path of [phiLink, piPath]) nodeHomebrewSystem.unlink(path);
		symlinkSync(elsewhere, phiLink);
		writeFileSync(piPath, '#!/bin/sh\nexec phi "$@"\n');

		expect(relinkBinsToHomebrew({ packageDir, prefix, binDir }, system)).toEqual({ changed: [], errors: [] });
		expect(readlinkSync(phiLink)).toBe(elsewhere);
		expect(relinkBinsToHomebrew({ packageDir, prefix, binDir: join(root, "no-bin") }, system)).toEqual({
			changed: [],
			errors: [],
		});
	});

	it("swaps atomically: a temp link renamed over the old one, and a failed rename changes nothing", () => {
		const root = makeRoot();
		const prefix = makePrefix(root);
		const { packageDir, binDir } = makeForcaInstall(root, exo54);
		const { system } = fakeHomebrewSystem({ root });
		const steps: string[] = [];
		const spying: HomebrewSystem = {
			...system,
			symlink: (target, path) => {
				steps.push(`symlink ${target} ${path}`);
				system.symlink(target, path);
			},
			rename: (from, to) => {
				steps.push(`rename ${from} ${to}`);
				if (to.endsWith("/pi")) throw new Error("EXDEV: rename failed");
				system.rename(from, to);
			},
		};

		const result = relinkBinsToHomebrew({ packageDir, prefix, binDir }, spying);

		const [linkPhi, renamePhi, linkPi, renamePi] = steps;
		const tempPhi = linkPhi?.split(" ")[2] ?? "";
		expect(linkPhi).toBe(`symlink ${join(prefix, "opt/phi/bin/phi")} ${tempPhi}`);
		expect(tempPhi.startsWith(`${binDir}/.phi.phi-relink-`)).toBe(true);
		expect(renamePhi).toBe(`rename ${tempPhi} ${join(binDir, "phi")}`);
		expect(linkPi).toMatch(new RegExp(`^symlink ${join(prefix, "opt/phi/bin/pi")} ${binDir}/\\.pi\\.phi-relink-`));
		expect(renamePi).toMatch(/\/pi$/);
		expect(result.changed.map((change) => change.path)).toEqual([join(binDir, "phi")]);
		expect(result.errors).toEqual([
			{ path: join(binDir, "pi"), target: join(prefix, "opt/phi/bin/pi"), error: "EXDEV: rename failed" },
		]);
		// pi still runs the old install, and the temp link is gone.
		expect(readlinkSync(join(binDir, "pi"))).toBe(join(packageDir, "phi"));
		expect(readdirSync(binDir).sort()).toEqual(["phi", "pi"]);
	});

	it("uses PHI_BIN_DIR, else ~/.local/bin", () => {
		const root = makeRoot();
		const { system } = fakeHomebrewSystem({ root });
		expect(getPhiBinDir({ ...system, env: { PHI_BIN_DIR: "/custom/bin" } })).toBe("/custom/bin");
		expect(getPhiBinDir({ ...system, env: {} })).toBe(join(root, "home", ".local", "bin"));
	});
});

describe("upgradePhi on a Homebrew install", () => {
	function setup(options: { installs?: typeof exo55; fail?: string } = {}) {
		const root = makeRoot();
		const prefix = makePrefix(root);
		const packageDir = installKeg(prefix, exo54);
		const events: string[] = [];
		const fake = fakeHomebrewSystem({ root, prefix, installs: options.installs, fail: options.fail, events });
		const inspect = vi.fn<() => Promise<PhiUpdateCheck>>();
		const forcaUpgrade = vi.fn(async () => "");
		const onProgress = (progress: PhiUpgradeProgress) => events.push(`progress ${progress.step}`);
		return { prefix, packageDir, events, ...fake, inspect, forcaUpgrade, onProgress };
	}

	it("runs brew update then brew upgrade with the contract env and reports the versions", async () => {
		allowNetwork();
		const t = setup({ installs: exo55 });
		const result = await upgradePhi({
			packageDir: t.packageDir,
			system: t.system,
			inspect: t.inspect,
			forcaUpgrade: t.forcaUpgrade,
			onProgress: t.onProgress,
		});

		expect(result).toEqual({ status: "updated", via: "homebrew", from: exo54, to: exo55 });
		expect(t.events).toEqual(["progress homebrew", "brew update", `brew upgrade ${PHI_HOMEBREW_FORMULA}`]);
		expect(t.calls.map((call) => call.command)).toEqual([
			join(t.prefix, "bin", "brew"),
			join(t.prefix, "bin", "brew"),
		]);
		expect(t.calls[0]?.env).toMatchObject({ HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_ENV_HINTS: "1" });
		expect(t.calls[0]?.env.HOMEBREW_NO_AUTO_UPDATE).toBeUndefined();
		expect(t.calls[1]?.env).toMatchObject({
			HOMEBREW_NO_INSTALL_CLEANUP: "1",
			HOMEBREW_NO_ENV_HINTS: "1",
			HOMEBREW_NO_AUTO_UPDATE: "1",
		});
		expect(t.inspect).not.toHaveBeenCalled();
		expect(t.forcaUpgrade).not.toHaveBeenCalled();
		expect(describePhiUpgrade(result).lines).toEqual([
			"Updated phi from 1.4.0-exo.54 to 1.4.0-exo.55 through Homebrew. Restart phi to use it.",
		]);
	});

	it("reinstalls with force and says so", async () => {
		allowNetwork();
		const t = setup({ installs: exo54 });
		const result = await upgradePhi({ packageDir: t.packageDir, system: t.system, force: true, inheritStdio: true });
		expect(t.calls.map((call) => [call.args, call.inheritStdio])).toEqual([
			[["update"], true],
			[["reinstall", PHI_HOMEBREW_FORMULA], true],
		]);
		expect(result).toEqual({ status: "updated", via: "homebrew", from: exo54, to: exo54 });
		expect(describePhiUpgrade(result).lines).toEqual([
			"Reinstalled phi 1.4.0-exo.54 through Homebrew. Restart phi to use it.",
		]);
	});

	it("reports up to date when brew upgrade changes nothing", async () => {
		allowNetwork();
		const t = setup();
		const result = await upgradePhi({ packageDir: t.packageDir, system: t.system });
		expect(result).toEqual({ status: "current", via: "homebrew", current: exo54 });
		expect(describePhiUpgrade(result)).toEqual({
			level: "info",
			lines: ["phi is already up to date (1.4.0-exo.54 from Homebrew)."],
		});
	});

	it("reports a brew failure with its output", async () => {
		allowNetwork();
		const t = setup({ fail: "upgrade" });
		const result = await upgradePhi({ packageDir: t.packageDir, system: t.system });
		expect(result).toEqual({
			status: "failed",
			via: "homebrew",
			error: `brew upgrade ${PHI_HOMEBREW_FORMULA} exited with status 1: Error: upgrade broke`,
		});
		expect(describePhiUpgrade(result).level).toBe("error");
	});

	it("does not run brew under PI_OFFLINE", async () => {
		const t = setup({ installs: exo55 });
		await expect(upgradePhi({ packageDir: t.packageDir, system: t.system })).resolves.toEqual({
			status: "unavailable",
			via: "homebrew",
			current: exo54,
			reason: "PI_OFFLINE is set",
		});
		expect(t.calls).toEqual([]);
	});
});

describe("upgradePhi on a Forca install", () => {
	function setup() {
		const root = makeRoot();
		const prefix = makePrefix(root);
		const { packageDir, binDir } = makeForcaInstall(root, exo54);
		const events: string[] = [];
		const fake = fakeHomebrewSystem({
			root,
			prefix,
			env: { PATH: join(prefix, "bin"), PHI_BIN_DIR: binDir },
			stable: exo55.version,
			installs: exo55,
			events,
		});
		const forcaUpgrade = vi.fn(async () => {
			events.push("forca installer");
			return "";
		});
		const onProgress = (progress: PhiUpgradeProgress) => events.push(`progress ${progress.step}`);
		return { root, prefix, packageDir, binDir, events, ...fake, forcaUpgrade, onProgress };
	}

	it("uses only the Forca installer when the feed answers", async () => {
		allowNetwork();
		const t = setup();
		const inspect = vi.fn(async (): Promise<PhiUpdateCheck> => ({ status: "update", current: exo54, latest: exo55 }));
		const result = await upgradePhi({ ...t, inspect });
		expect(inspect).toHaveBeenCalledWith({ packageDir: t.packageDir });
		expect(result).toEqual({ status: "updated", via: "forca", from: exo54, to: exo55 });
		expect(t.forcaUpgrade).toHaveBeenCalledExactlyOnceWith(exo55);
		expect(t.events).toEqual(["progress forca", "forca installer"]);
		expect(t.calls).toEqual([]);
		expect(describePhiUpgrade(result).lines).toEqual([
			`Updated phi from ${exo54.releaseId} to ${exo55.releaseId}. Restart phi to use it.`,
		]);
	});

	it("keeps the nothing-newer notice, reinstalls with force, and reports installer failures", async () => {
		allowNetwork();
		const t = setup();
		const inspect = async (): Promise<PhiUpdateCheck> => ({ status: "current", current: exo54, latest: exo54 });
		const current = await upgradePhi({ ...t, inspect });
		expect(current).toEqual({ status: "current", via: "forca", current: exo54 });
		expect(describePhiUpgrade(current).lines).toEqual([
			"No strictly newer phi release is available; refusing to reinstall or downgrade.",
		]);
		expect(t.forcaUpgrade).not.toHaveBeenCalled();

		const progress: PhiUpgradeProgress[] = [];
		await expect(upgradePhi({ ...t, inspect, force: true, onProgress: (p) => progress.push(p) })).resolves.toEqual({
			status: "updated",
			via: "forca",
			from: exo54,
			to: exo54,
		});
		expect(progress).toEqual([{ step: "forca", from: exo54, to: exo54, reinstall: true }]);

		t.forcaUpgrade.mockRejectedValueOnce(new Error("installer exited with status 1"));
		await expect(upgradePhi({ ...t, inspect, force: true })).resolves.toEqual({
			status: "failed",
			via: "forca",
			error: "installer exited with status 1",
		});
		expect(t.calls).toEqual([]);
	});

	it("does not fall back under PI_OFFLINE, for unmanaged installs, or without local metadata", async () => {
		const t = setup();
		// The real check, offline: vitest runs with PI_OFFLINE=1.
		await expect(upgradePhi({ ...t })).resolves.toEqual({
			status: "unavailable",
			via: "forca",
			current: exo54,
			reason: "PI_OFFLINE is set",
		});
		await expect(
			upgradePhi({
				...t,
				inspect: async () => ({ status: "unavailable", current: exo54, reason: "getaddrinfo ENOTFOUND" }),
			}),
		).resolves.toMatchObject({ status: "unavailable" });

		allowNetwork();
		const unmanaged = await upgradePhi({ ...t, inspect: async () => ({ status: "unmanaged" }) });
		expect(unmanaged).toEqual({ status: "unmanaged" });
		expect(describePhiUpgrade(unmanaged)).toEqual({
			level: "info",
			lines: ["No strictly newer phi release is available; refusing to reinstall or downgrade."],
		});
		await expect(
			upgradePhi({
				...t,
				inspect: async () => ({ status: "unavailable", current: undefined, reason: "metadata is unreadable" }),
			}),
		).resolves.toEqual({ status: "unavailable", via: "forca", current: undefined, reason: "metadata is unreadable" });
		expect(t.calls).toEqual([]);
		expect(t.forcaUpgrade).not.toHaveBeenCalled();
	});
});

describe("upgradePhi falls back to Homebrew when Forca is unreachable", () => {
	const unreachable = async (): Promise<PhiUpdateCheck> => ({
		status: "unavailable",
		current: exo54,
		reason: "getaddrinfo ENOTFOUND forca.apps.exowatt.com",
	});

	function setup(
		options: { stable?: string; installed?: boolean; fail?: string; installs?: typeof exo55 | null } = {},
	) {
		const root = makeRoot();
		const prefix = makePrefix(root);
		const { packageDir, binDir } = makeForcaInstall(root, exo54);
		const events: string[] = [];
		const fake = fakeHomebrewSystem({
			root,
			prefix,
			env: { PATH: `/nowhere:${join(prefix, "bin")}`, PHI_BIN_DIR: binDir },
			stable: options.stable ?? exo55.version,
			installed: options.installed,
			installs: options.installs === null ? undefined : (options.installs ?? exo55),
			fail: options.fail,
			events,
		});
		const forcaUpgrade = vi.fn(async () => "");
		const onProgress = (progress: PhiUpgradeProgress) => events.push(`progress ${progress.step}`);
		return { root, prefix, packageDir, binDir, events, ...fake, forcaUpgrade, onProgress, inspect: unreachable };
	}

	it("installs the formula, moves the links, and says phi now updates through Homebrew", async () => {
		allowNetwork();
		const t = setup();
		const result = await upgradePhi({ ...t });

		expect(t.events).toEqual([
			"progress homebrew-fallback",
			"brew --prefix",
			"brew update",
			"brew tap exowatt-labs/exowatt",
			`brew info --json=v2 ${PHI_HOMEBREW_FORMULA}`,
			`brew list --versions ${PHI_HOMEBREW_FORMULA}`,
			`brew install ${PHI_HOMEBREW_FORMULA}`,
		]);
		for (const call of t.calls) {
			expect(call.command).toBe(join(t.prefix, "bin", "brew"));
			expect(call.env).toMatchObject({ HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_ENV_HINTS: "1" });
			expect(call.env.HOMEBREW_NO_AUTO_UPDATE).toBe(call.args[0] === "update" ? undefined : "1");
		}
		expect(result).toMatchObject({
			status: "switched",
			to: exo55,
			forcaReason: "getaddrinfo ENOTFOUND forca.apps.exowatt.com",
			prefix: t.prefix,
			binDir: t.binDir,
		});
		expect(readlinkSync(join(t.binDir, "phi"))).toBe(join(t.prefix, "opt/phi/bin/phi"));
		expect(readlinkSync(join(t.binDir, "pi"))).toBe(join(t.prefix, "opt/phi/bin/pi"));
		expect(t.forcaUpgrade).not.toHaveBeenCalled();
		expect(describePhiUpgrade(result)).toEqual({
			level: "info",
			lines: [
				"The Forca feed was unreachable, so phi 1.4.0-exo.55 was installed from Homebrew (exowatt-labs/exowatt/phi). phi now updates through Homebrew. Restart phi to use it.",
				`Linked ${join(t.binDir, "phi")} to ${join(t.prefix, "opt/phi/bin/phi")}.`,
				`Linked ${join(t.binDir, "pi")} to ${join(t.prefix, "opt/phi/bin/pi")}.`,
			],
			problems: [],
		});
	});

	it("upgrades an installed formula instead of installing it, and reinstalls with force", async () => {
		allowNetwork();
		const t = setup({ installed: true });
		await expect(upgradePhi({ ...t })).resolves.toMatchObject({ status: "switched" });
		expect(t.calls.at(-1)?.args).toEqual(["upgrade", PHI_HOMEBREW_FORMULA]);

		const forced = setup({ installed: true, stable: exo54.version, installs: exo54 });
		await expect(upgradePhi({ ...forced, force: true })).resolves.toMatchObject({ status: "switched", to: exo54 });
		expect(forced.calls.at(-1)?.args).toEqual(["reinstall", PHI_HOMEBREW_FORMULA]);
	});

	it("installs nothing when the formula is not newer than the running phi", async () => {
		allowNetwork();
		const t = setup({ stable: exo54.version });
		const result = await upgradePhi({ ...t });
		expect(result).toEqual({
			status: "current",
			via: "homebrew-fallback",
			current: exo54,
			formulaVersion: "1.4.0-exo.54",
			forcaReason: "getaddrinfo ENOTFOUND forca.apps.exowatt.com",
		});
		expect(t.calls.map((call) => call.args[0])).toEqual(["--prefix", "update", "tap", "info"]);
		expect(readlinkSync(join(t.binDir, "phi"))).toBe(join(t.packageDir, "phi"));
		expect(describePhiUpgrade(result)).toEqual({
			level: "info",
			lines: [
				"phi 1.4.0-exo.54 is up to date. The Forca feed was unreachable, and Homebrew (exowatt-labs/exowatt/phi) has 1.4.0-exo.54, which is not newer.",
			],
		});
	});

	it("never downgrades, even with force", async () => {
		allowNetwork();
		const t = setup({ installed: true, stable: "1.4.0-exo.53" });
		await expect(upgradePhi({ ...t, force: true })).resolves.toMatchObject({
			status: "current",
			via: "homebrew-fallback",
			formulaVersion: "1.4.0-exo.53",
		});
		expect(t.calls.map((call) => call.args[0])).toEqual(["--prefix", "update", "tap", "info"]);
		expect(readlinkSync(join(t.binDir, "phi"))).toBe(join(t.packageDir, "phi"));
	});

	it("names both ways out when there is no brew", async () => {
		allowNetwork();
		const t = setup();
		const result = await upgradePhi({ ...t, system: { ...t.system, env: { PATH: "/nowhere" } } });
		expect(result).toEqual({ status: "no-brew", forcaReason: "getaddrinfo ENOTFOUND forca.apps.exowatt.com" });
		expect(t.events).toEqual([]);
		expect(describePhiUpgrade(result)).toEqual({
			level: "error",
			lines: [
				"Could not reach the Forca feed (getaddrinfo ENOTFOUND forca.apps.exowatt.com), and Homebrew was not found. Connect to the Exowatt network, or install Homebrew from https://brew.sh, then try again.",
			],
		});
	});

	it("leaves the links alone when brew fails or installs nothing", async () => {
		allowNetwork();
		const failing = setup({ fail: "install" });
		const result = await upgradePhi({ ...failing });
		expect(result).toEqual({
			status: "failed",
			via: "homebrew-fallback",
			error: `brew install ${PHI_HOMEBREW_FORMULA} exited with status 1: Error: install broke`,
			forcaReason: "getaddrinfo ENOTFOUND forca.apps.exowatt.com",
		});
		expect(readlinkSync(join(failing.binDir, "phi"))).toBe(join(failing.packageDir, "phi"));
		expect(describePhiUpgrade(result).lines[0]).toBe(
			`The Forca feed was unreachable (getaddrinfo ENOTFOUND forca.apps.exowatt.com), and the Homebrew upgrade failed: brew install ${PHI_HOMEBREW_FORMULA} exited with status 1: Error: install broke`,
		);

		const empty = setup({ installs: null });
		await expect(upgradePhi({ ...empty })).resolves.toMatchObject({
			status: "failed",
			error: expect.stringContaining("opt/phi/libexec/phi-version.json is missing"),
		});
		expect(readlinkSync(join(empty.binDir, "phi"))).toBe(join(empty.packageDir, "phi"));
	});
});

describe("upgrade progress in the TUI", () => {
	it("says what is about to run", () => {
		expect(describePhiUpgradeProgress({ step: "homebrew", force: false })).toBe("Installing the latest phi release…");
		expect(describePhiUpgradeProgress({ step: "forca", from: exo54, to: exo55, reinstall: false })).toBe(
			"Installing the latest phi release…",
		);
		expect(describePhiUpgradeProgress({ step: "homebrew-fallback", reason: "ENOTFOUND" })).toBe(
			"Forca feed unreachable, upgrading through Homebrew…",
		);
	});
});
