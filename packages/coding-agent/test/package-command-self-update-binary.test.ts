import { mkdirSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { HomebrewSystem } from "../src/extensions/updater/homebrew.ts";
import type { PhiRelease, PhiUpdateCheck } from "../src/extensions/updater/version.ts";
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

// `phi update self` on the compiled (bun-binary) distribution must go through
// the Forca feed updater or Homebrew, and never through pi.dev / npm.
// `isBunBinary` is a module constant derived from import.meta.url, so the
// install method is mocked here; the updater's own behaviour is covered in
// updater-extension.test.ts and updater-homebrew.test.ts.

// Hoisted: the helpers below import the mocked modules before this file's body runs.
const { inspectPhiUpdate, runPhiUpgrade, brew } = vi.hoisted(() => ({
	inspectPhiUpdate: vi.fn<() => Promise<PhiUpdateCheck>>(),
	runPhiUpgrade: vi.fn<(options?: Record<string, unknown>) => Promise<string>>(),
	/** The process and filesystem access brew code sees; a test sets a fake so brew never runs. */
	brew: { system: undefined as HomebrewSystem | undefined },
}));

vi.mock("../src/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/config.ts")>();
	return { ...actual, detectInstallMethod: () => "bun-binary" as const };
});
vi.mock("../src/extensions/updater/version.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/extensions/updater/version.ts")>();
	return { ...actual, inspectPhiUpdate };
});
vi.mock("../src/extensions/updater/homebrew.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/extensions/updater/homebrew.ts")>();
	const nodeHomebrewSystem = new Proxy(actual.nodeHomebrewSystem, {
		get: (_target, key) => Reflect.get(brew.system ?? actual.nodeHomebrewSystem, key),
	});
	return { ...actual, nodeHomebrewSystem };
});
vi.mock("../src/extensions/updater/index.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/extensions/updater/index.ts")>();
	return { ...actual, runPhiUpgrade };
});

const { APP_NAME, ENV_AGENT_DIR } = await import("../src/config.ts");
const { handlePackageCommand } = await import("../src/package-manager-cli.ts");

const current: PhiRelease = {
	version: "0.83.0-exo.38",
	releaseId: "0.83.0-exo.38+aaaaaaaaaaaa.r100.1",
	commit: "a".repeat(40),
	publishedAt: "2026-09-08T00:00:00Z",
	installer: "phi-install.sh",
};
const latest: PhiRelease = {
	...current,
	version: "0.83.0-exo.39",
	releaseId: "0.83.0-exo.39+bbbbbbbbbbbb.r101.1",
	commit: "b".repeat(40),
	publishedAt: "2026-09-12T00:00:00Z",
};

describe("phi update self on the compiled distribution", () => {
	let tempDir: string;
	let originalCwd: string;
	let originalAgentDir: string | undefined;
	let originalExitCode: typeof process.exitCode;
	let logSpy: MockInstance<typeof console.log>;
	let errorSpy: MockInstance<typeof console.error>;
	let fetchMock: ReturnType<typeof vi.fn>;

	const stdout = () => logSpy.mock.calls.map(([message]) => String(message)).join("\n");
	const stderr = () => errorSpy.mock.calls.map(([message]) => String(message)).join("\n");

	beforeEach(() => {
		tempDir = join(tmpdir(), `phi-self-update-binary-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(join(tempDir, "agent"), { recursive: true });
		mkdirSync(join(tempDir, "project"), { recursive: true });
		originalCwd = process.cwd();
		originalAgentDir = process.env[ENV_AGENT_DIR];
		originalExitCode = process.exitCode;
		process.exitCode = undefined;
		process.env[ENV_AGENT_DIR] = join(tempDir, "agent");
		process.chdir(join(tempDir, "project"));
		inspectPhiUpdate.mockReset();
		runPhiUpgrade.mockReset();
		runPhiUpgrade.mockResolvedValue("");
		// Any fetch here would be the pi.dev version check, which must not run.
		fetchMock = vi.fn(async () => {
			throw new Error("network must not be used");
		});
		vi.stubGlobal("fetch", fetchMock);
		brew.system = undefined;
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		errorSpy.mockRestore();
		vi.unstubAllGlobals();
		process.chdir(originalCwd);
		if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = originalAgentDir;
		process.exitCode = originalExitCode;
		rmSync(tempDir, { recursive: true, force: true });
		brew.system = undefined;
		cleanupRoots();
	});

	it("installs the newer feed release through the pinned installer", async () => {
		inspectPhiUpdate.mockResolvedValue({ status: "update", current, latest });

		expect(await handlePackageCommand(["update", "self"])).toBe(true);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(runPhiUpgrade).toHaveBeenCalledExactlyOnceWith({ release: latest, inheritStdio: true });
		expect(stdout()).toContain(`Updating ${APP_NAME} ${current.releaseId} → ${latest.releaseId}`);
		expect(stdout()).toContain(`Updated ${APP_NAME} from ${current.releaseId} to ${latest.releaseId}`);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("reports up to date without reinstalling, and reinstalls with --force", async () => {
		inspectPhiUpdate.mockResolvedValue({ status: "current", current, latest: current });

		expect(await handlePackageCommand(["update", "--self"])).toBe(true);
		expect(runPhiUpgrade).not.toHaveBeenCalled();
		expect(stdout()).toContain(`${APP_NAME} is already up to date`);
		expect(process.exitCode).toBeUndefined();

		expect(await handlePackageCommand(["update", "self", "--force"])).toBe(true);
		expect(runPhiUpgrade).toHaveBeenCalledExactlyOnceWith({ release: current, inheritStdio: true });
		expect(stdout()).toContain(`Reinstalling ${APP_NAME} ${current.releaseId} (--force)`);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("fails with the installer one-liner when the binary carries no release metadata", async () => {
		inspectPhiUpdate.mockResolvedValue({ status: "unmanaged" });

		expect(await handlePackageCommand(["update", "self"])).toBe(true);

		expect(runPhiUpgrade).not.toHaveBeenCalled();
		expect(stderr()).toContain(`${APP_NAME} cannot self-update this installation`);
		expect(stderr()).toContain("curl -fsSL https://forca.apps.exowatt.com/downloads/phi-install.sh | sh");
		expect(process.exitCode).toBe(1);
	});

	it("fails with the feed error when the release feed cannot be checked under PI_OFFLINE", async () => {
		inspectPhiUpdate.mockResolvedValue({ status: "unavailable", current, reason: "getaddrinfo ENOTFOUND" });
		// brew is right there, but PI_OFFLINE (set for every test) rules out the fallback.
		const root = makeRoot();
		const prefix = makePrefix(root);
		const fake = fakeHomebrewSystem({ root, prefix, env: { PATH: join(prefix, "bin") }, stable: "9.9.9" });
		brew.system = fake.system;

		expect(await handlePackageCommand(["update", "self"])).toBe(true);

		expect(fake.calls).toEqual([]);
		expect(runPhiUpgrade).not.toHaveBeenCalled();
		expect(stderr()).toContain("Could not check for a phi update: getaddrinfo ENOTFOUND");
		expect(stderr()).toContain(current.releaseId);
		expect(process.exitCode).toBe(1);
	});

	it("fails with the installer fallback when the installer exits non-zero", async () => {
		inspectPhiUpdate.mockResolvedValue({ status: "update", current, latest });
		runPhiUpgrade.mockRejectedValue(new Error("installer exited with status 1"));

		expect(await handlePackageCommand(["update", "self"])).toBe(true);

		expect(stderr()).toContain("installer exited with status 1");
		expect(stderr()).toContain("run the installer yourself");
		expect(process.exitCode).toBe(1);
	});

	it("also self-updates via the feed for a bare `update` and for `update --all`", async () => {
		inspectPhiUpdate.mockResolvedValue({ status: "current", current, latest: current });

		expect(await handlePackageCommand(["update"])).toBe(true);
		expect(inspectPhiUpdate).toHaveBeenCalledOnce();

		// --all updates extension packages first (none installed here) and then self.
		expect(await handlePackageCommand(["update", "--all"])).toBe(true);
		expect(inspectPhiUpdate).toHaveBeenCalledTimes(2);

		expect(fetchMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	describe("through Homebrew", () => {
		const exo54 = phiRelease("1.4.0-exo.54", 100, "a".repeat(12));
		const exo55 = phiRelease("1.4.0-exo.55", 101, "b".repeat(12));
		const unreachable: PhiUpdateCheck = {
			status: "unavailable",
			current: exo54,
			reason: "getaddrinfo ENOTFOUND forca.apps.exowatt.com",
		};

		/** A Homebrew-installed phi at 1.4.0-exo.54 whose `brew upgrade` brings `installs`. */
		function homebrewInstall(options: { installs?: PhiRelease; fail?: string } = {}) {
			allowNetwork();
			const root = makeRoot();
			const prefix = makePrefix(root);
			vi.stubEnv("PI_PACKAGE_DIR", installKeg(prefix, exo54));
			const fake = fakeHomebrewSystem({ root, prefix, ...options });
			brew.system = fake.system;
			return { prefix, ...fake };
		}

		/** A Forca-installed phi at 1.4.0-exo.54 that cannot reach Forca, with brew on PATH. */
		function forcaInstall(options: { stable?: string; brewOnPath?: boolean } = {}) {
			allowNetwork();
			inspectPhiUpdate.mockResolvedValue(unreachable);
			const root = makeRoot();
			const prefix = makePrefix(root);
			const { packageDir, binDir } = makeForcaInstall(root, exo54);
			vi.stubEnv("PI_PACKAGE_DIR", packageDir);
			const fake = fakeHomebrewSystem({
				root,
				prefix,
				env: { PATH: options.brewOnPath === false ? "/nowhere" : join(prefix, "bin"), PHI_BIN_DIR: binDir },
				stable: options.stable ?? exo55.version,
				installs: exo55,
			});
			brew.system = fake.system;
			return { prefix, packageDir, binDir, ...fake };
		}

		it("upgrades a Homebrew install with brew update and brew upgrade, streaming brew's output", async () => {
			const t = homebrewInstall({ installs: exo55 });

			expect(await handlePackageCommand(["update", "self"])).toBe(true);

			expect(inspectPhiUpdate).not.toHaveBeenCalled();
			expect(runPhiUpgrade).not.toHaveBeenCalled();
			expect(t.calls.map((call) => [call.args, call.inheritStdio])).toEqual([
				[["update"], true],
				[["upgrade", "exowatt-labs/exowatt/phi"], true],
			]);
			expect(stdout()).toContain(`Updating ${APP_NAME} through Homebrew (exowatt-labs/exowatt/phi)...`);
			expect(stdout()).toContain(
				"Updated phi from 1.4.0-exo.54 to 1.4.0-exo.55 through Homebrew. Restart phi to use it.",
			);
			expect(errorSpy).not.toHaveBeenCalled();
			expect(fetchMock).not.toHaveBeenCalled();
			expect(process.exitCode).toBeUndefined();
		});

		it("reinstalls a Homebrew install with --force, and says when it is already up to date", async () => {
			const t = homebrewInstall();

			expect(await handlePackageCommand(["update", "self"])).toBe(true);
			expect(stdout()).toContain("phi is already up to date (1.4.0-exo.54 from Homebrew).");

			expect(await handlePackageCommand(["update", "self", "--force"])).toBe(true);
			expect(t.calls.at(-1)?.args).toEqual(["reinstall", "exowatt-labs/exowatt/phi"]);
			expect(stdout()).toContain(`Reinstalling ${APP_NAME} through Homebrew`);
			expect(stdout()).toContain("Reinstalled phi 1.4.0-exo.54 through Homebrew. Restart phi to use it.");
			expect(process.exitCode).toBeUndefined();
		});

		it("does not run brew under PI_OFFLINE and points at the brew command", async () => {
			const t = homebrewInstall({ installs: exo55 });
			vi.stubEnv("PI_OFFLINE", "1");

			expect(await handlePackageCommand(["update", "self"])).toBe(true);

			expect(t.calls).toEqual([]);
			expect(stderr()).toContain("Could not check for a phi update: PI_OFFLINE is set");
			expect(stderr()).toContain("To update by hand: brew update && brew upgrade exowatt-labs/exowatt/phi");
			expect(stderr()).not.toContain("phi-install.sh");
			expect(process.exitCode).toBe(1);
		});

		it("exits 1 with the brew error and the manual command when brew fails", async () => {
			homebrewInstall({ fail: "update" });

			expect(await handlePackageCommand(["update", "self"])).toBe(true);

			expect(stderr()).toContain("phi upgrade through Homebrew failed: brew update exited with status 1");
			expect(stderr()).toContain("To update by hand: brew update && brew upgrade exowatt-labs/exowatt/phi");
			expect(process.exitCode).toBe(1);
		});

		it("falls back to Homebrew when Forca is unreachable and moves the links", async () => {
			const t = forcaInstall();

			expect(await handlePackageCommand(["update", "self"])).toBe(true);

			expect(runPhiUpgrade).not.toHaveBeenCalled();
			expect(t.calls.at(-1)?.args).toEqual(["install", "exowatt-labs/exowatt/phi"]);
			expect(stdout()).toContain("Could not reach the Forca feed: getaddrinfo ENOTFOUND forca.apps.exowatt.com");
			expect(stdout()).toContain(
				"The Forca feed was unreachable, so phi 1.4.0-exo.55 was installed from Homebrew (exowatt-labs/exowatt/phi). phi now updates through Homebrew. Restart phi to use it.",
			);
			expect(stdout()).toContain(`Linked ${join(t.binDir, "phi")} to ${join(t.prefix, "opt/phi/bin/phi")}.`);
			expect(readlinkSync(join(t.binDir, "pi"))).toBe(join(t.prefix, "opt/phi/bin/pi"));
			expect(errorSpy).not.toHaveBeenCalled();
			expect(process.exitCode).toBeUndefined();
		});

		it("exits 1 when phi was installed but a link could not be moved", async () => {
			const t = forcaInstall();
			brew.system = {
				...t.system,
				rename: () => {
					throw new Error("EACCES: permission denied");
				},
			};

			expect(await handlePackageCommand(["update", "self"])).toBe(true);

			expect(stdout()).toContain("phi 1.4.0-exo.55 was installed from Homebrew");
			expect(stderr()).toContain(
				`Could not re-point ${join(t.binDir, "phi")}: EACCES: permission denied. Point it at ${join(t.prefix, "opt/phi/bin/phi")} yourself.`,
			);
			expect(readlinkSync(join(t.binDir, "phi"))).toBe(join(t.packageDir, "phi"));
			expect(process.exitCode).toBe(1);
		});

		it("reports up to date when Forca is unreachable and the formula is not newer", async () => {
			const t = forcaInstall({ stable: exo54.version });

			expect(await handlePackageCommand(["update", "self"])).toBe(true);

			expect(t.calls.map((call) => call.args[0])).toEqual(["--prefix", "update", "tap", "info"]);
			expect(stdout()).toContain(
				"phi 1.4.0-exo.54 is up to date. The Forca feed was unreachable, and Homebrew (exowatt-labs/exowatt/phi) has 1.4.0-exo.54, which is not newer.",
			);
			expect(process.exitCode).toBeUndefined();
		});

		it("exits 1 naming both ways out when Forca is unreachable and there is no brew", async () => {
			const t = forcaInstall({ brewOnPath: false });

			expect(await handlePackageCommand(["update", "self"])).toBe(true);

			expect(t.calls).toEqual([]);
			expect(stderr()).toContain(
				"Could not reach the Forca feed (getaddrinfo ENOTFOUND forca.apps.exowatt.com), and Homebrew was not found. Connect to the Exowatt network, or install Homebrew from https://brew.sh, then try again.",
			);
			expect(process.exitCode).toBe(1);
		});
	});
});
