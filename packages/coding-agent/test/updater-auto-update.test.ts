import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { autoUpdatePhi, tryAcquireUpdateLock } from "../src/extensions/updater/auto-update.ts";
import { PHI_HOMEBREW_FORMULA } from "../src/extensions/updater/homebrew.ts";
import { resolvePhiUpdateRoute } from "../src/extensions/updater/index.ts";
import type { PhiRelease } from "../src/extensions/updater/version.ts";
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

const latest: PhiRelease = {
	version: "1.4.0-exo.15",
	releaseId: "1.4.0-exo.15+bbbbbbbbbbbb.r101.1",
	commit: "b".repeat(40),
	publishedAt: "2026-11-07T00:00:00Z",
	installer: "phi-install.sh",
};

const dirs: string[] = [];
function lockPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "phi-auto-update-"));
	dirs.push(dir);
	return join(dir, "phi-auto-update.lock");
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	cleanupRoots();
});

describe("tryAcquireUpdateLock", () => {
	it("is exclusive until released", () => {
		const path = lockPath();
		const release = tryAcquireUpdateLock(path);
		expect(release).toBeTypeOf("function");
		expect(tryAcquireUpdateLock(path)).toBeUndefined();
		release?.();
		expect(existsSync(path)).toBe(false);
		expect(tryAcquireUpdateLock(path)).toBeTypeOf("function");
	});

	it("takes over a stale lock left by a dead installer", () => {
		const path = lockPath();
		writeFileSync(path, "12345");
		const old = (Date.now() - 20 * 60_000) / 1000;
		utimesSync(path, old, old);
		expect(tryAcquireUpdateLock(path)).toBeTypeOf("function");
	});
});

describe("autoUpdatePhi", () => {
	it("does nothing when the feed has nothing newer", async () => {
		const upgrade = vi.fn();
		await expect(
			autoUpdatePhi({ checkForUpdate: async () => undefined, upgrade, lockPath: lockPath() }),
		).resolves.toEqual({ status: "current" });
		expect(upgrade).not.toHaveBeenCalled();
	});

	it("installs the newer release and releases the lock", async () => {
		const path = lockPath();
		const upgrade = vi.fn(async () => "ok");
		await expect(
			autoUpdatePhi({ checkForUpdate: async () => ({ latest }), upgrade, lockPath: path }),
		).resolves.toEqual({ status: "updated", release: latest });
		expect(upgrade).toHaveBeenCalledWith(latest);
		expect(existsSync(path)).toBe(false);
	});

	it("leaves the install to the session holding the lock", async () => {
		const path = lockPath();
		const held = tryAcquireUpdateLock(path);
		const upgrade = vi.fn();
		await expect(
			autoUpdatePhi({ checkForUpdate: async () => ({ latest }), upgrade, lockPath: path }),
		).resolves.toEqual({ status: "busy" });
		expect(upgrade).not.toHaveBeenCalled();
		held?.();
	});

	it("re-checks under the lock so a release another session installed is not reinstalled", async () => {
		const check = vi.fn().mockResolvedValueOnce({ latest }).mockResolvedValueOnce(undefined);
		const upgrade = vi.fn();
		await expect(autoUpdatePhi({ checkForUpdate: check, upgrade, lockPath: lockPath() })).resolves.toEqual({
			status: "current",
		});
		expect(upgrade).not.toHaveBeenCalled();
	});

	it("reports a failed install and still releases the lock", async () => {
		const path = lockPath();
		await expect(
			autoUpdatePhi({
				checkForUpdate: async () => ({ latest }),
				upgrade: async () => {
					throw new Error("installer exited with status 1");
				},
				lockPath: path,
			}),
		).resolves.toEqual({ status: "failed", release: latest, error: "installer exited with status 1" });
		expect(existsSync(path)).toBe(false);
	});
});

describe("auto-update route", () => {
	const exo54 = phiRelease("1.4.0-exo.54", 100, "a".repeat(12));
	const exo55 = phiRelease("1.4.0-exo.55", 101, "b".repeat(12));

	function manifestFetch(latestRelease: PhiRelease) {
		return vi.fn(
			async (_url: string | URL | Request, _init?: RequestInit) =>
				new Response(JSON.stringify({ schemaVersion: 1, channel: "lkg", latest: latestRelease }), { status: 200 }),
		);
	}

	it("checks the public GitHub release and upgrades with brew update and brew upgrade for a Homebrew install", async () => {
		allowNetwork();
		const root = makeRoot();
		const prefix = makePrefix(root);
		const packageDir = installKeg(prefix, exo54);
		const { system, calls } = fakeHomebrewSystem({ root, prefix, installs: exo55 });
		const fetchImpl = manifestFetch(exo55);

		const timeout = vi.spyOn(AbortSignal, "timeout");

		const route = resolvePhiUpdateRoute({ packageDir, system, fetchImpl });
		expect(route.homebrew).toEqual({ prefix, brew: join(prefix, "bin", "brew") });
		expect(route.installedDir).toBe(join(prefix, "opt", "phi", "libexec"));
		await expect(route.checkForUpdate()).resolves.toEqual({ current: exo54, latest: exo55 });
		expect(fetchImpl.mock.calls[0]?.[0]).toBe(
			"https://github.com/Exowatt-Labs/phi/releases/latest/download/versions.json",
		);
		// GitHub redirects to objects.githubusercontent.com; Forca's 3 s is too tight.
		expect(timeout).toHaveBeenCalledWith(10_000);
		timeout.mockRestore();

		const result = await autoUpdatePhi({
			checkForUpdate: route.checkForUpdate,
			upgrade: route.install,
			lockPath: lockPath(),
		});
		expect(result).toEqual({ status: "updated", release: exo55 });
		// Auto-update never taps, installs or relinks: update, then upgrade.
		expect(calls.map((call) => call.args)).toEqual([["update"], ["upgrade", PHI_HOMEBREW_FORMULA]]);
		expect(calls[1]?.env).toMatchObject({
			HOMEBREW_NO_INSTALL_CLEANUP: "1",
			HOMEBREW_NO_ENV_HINTS: "1",
			HOMEBREW_NO_AUTO_UPDATE: "1",
		});
		// The next check compares against what opt/phi points at now, so it is current.
		await expect(route.checkForUpdate()).resolves.toBeUndefined();
	});

	it("honours PHI_HOMEBREW_BASE_URL and reports a brew upgrade that installed nothing", async () => {
		allowNetwork();
		vi.stubEnv("PHI_HOMEBREW_BASE_URL", "https://mirror.example/phi/");
		const root = makeRoot();
		const prefix = makePrefix(root);
		const packageDir = installKeg(prefix, exo54);
		const { system } = fakeHomebrewSystem({ root, prefix });
		const fetchImpl = manifestFetch(exo55);
		const route = resolvePhiUpdateRoute({ packageDir, system, fetchImpl });

		const result = await autoUpdatePhi({
			checkForUpdate: route.checkForUpdate,
			upgrade: route.install,
			lockPath: lockPath(),
		});
		expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://mirror.example/phi/versions.json");
		expect(result).toEqual({
			status: "failed",
			release: exo55,
			error: "brew upgrade did not install phi 1.4.0-exo.55 (Homebrew has 1.4.0-exo.54); the formula may not have it yet",
		});
	});

	it("keeps a Forca install on the Forca feed and never calls brew", async () => {
		allowNetwork();
		vi.stubEnv("PHI_UPDATE_BASE_URL", undefined);
		const root = makeRoot();
		makePrefix(root);
		const { packageDir } = makeForcaInstall(root, exo54);
		const { system, calls } = fakeHomebrewSystem({ root, env: { PATH: join(root, "homebrew", "bin") } });
		const fetchImpl = manifestFetch(exo55);

		const route = resolvePhiUpdateRoute({ packageDir, system, fetchImpl });
		expect(route.homebrew).toBeUndefined();
		expect(route.installedDir).toBe(packageDir);
		await expect(route.checkForUpdate()).resolves.toEqual({ current: exo54, latest: exo55 });
		expect(fetchImpl.mock.calls[0]?.[0]).toBe("https://forca.apps.exowatt.com/downloads/versions.json");
		expect(calls).toEqual([]);
	});
});
