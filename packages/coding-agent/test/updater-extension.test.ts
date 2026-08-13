import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
	fetchLatestPhiRelease,
	isDifferentRelease,
	type PhiRelease,
	parseVersionsManifest,
} from "../src/extensions/updater/version.ts";
import { allowNetwork } from "./test-network-env.ts";

const current: PhiRelease = {
	version: "0.83.0",
	releaseId: "0.83.0+aaaaaaaaaaaa",
	commit: "aaaaaaaaaaaaaaaa",
	publishedAt: "2026-08-03T00:00:00Z",
	installer: "phi-install.sh",
};
const latest: PhiRelease = {
	...current,
	releaseId: "0.83.0+bbbbbbbbbbbb",
	commit: "bbbbbbbbbbbbbbbb",
	publishedAt: "2026-08-03T01:00:00Z",
};

describe("phi updater manifest", () => {
	it("parses a valid versions.json manifest", () => {
		expect(parseVersionsManifest({ schemaVersion: 1, channel: "main", latest })).toEqual({
			schemaVersion: 1,
			channel: "main",
			latest,
		});
	});

	it("rejects malformed manifests", () => {
		expect(
			parseVersionsManifest({ schemaVersion: 1, channel: "main", latest: { version: "0.83.0" } }),
		).toBeUndefined();
		expect(parseVersionsManifest({ schemaVersion: 2, channel: "main", latest })).toBeUndefined();
	});

	it("detects new builds even when the package semver did not change", () => {
		expect(isDifferentRelease(current, latest)).toBe(true);
		expect(isDifferentRelease(latest, latest)).toBe(false);
		expect(isDifferentRelease(undefined, latest)).toBe(false);
	});

	it("fetches versions.json from the configured feed", async () => {
		// vitest.config.ts sets PI_OFFLINE=1 for every test, and fetchLatestPhiRelease
		// returns undefined before fetching when it is set. `fetchImpl` below is a mock,
		// so opting back in reaches no network.
		allowNetwork();
		const fetchImpl = vi.fn(
			async () =>
				new Response(JSON.stringify({ schemaVersion: 1, channel: "main", latest }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		await expect(fetchLatestPhiRelease({ baseUrl: "https://feed.example/downloads/", fetchImpl })).resolves.toEqual(
			latest,
		);
		expect(fetchImpl).toHaveBeenCalledWith(
			"https://feed.example/downloads/versions.json",
			expect.objectContaining({ headers: { accept: "application/json" } }),
		);
	});
});

describe("phi upgrade command", () => {
	it("runs the published installer URL through curl and sh", async () => {
		vi.resetModules();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const child = Object.assign(new EventEmitter(), { stdout, stderr });
		const spawn = vi.fn(() => child);
		vi.doMock("node:child_process", () => ({ spawn }));
		const { runPhiUpgrade: runMockedUpgrade } = await import("../src/extensions/updater/index.ts");
		const result = runMockedUpgrade({ installerUrl: "https://feed.example/phi-install.sh" });
		stdout.write("Installed phi\n");
		child.emit("exit", 0, null);
		await expect(result).resolves.toBe("Installed phi");
		expect(spawn).toHaveBeenCalledWith(
			"sh",
			["-c", 'curl -fsSL "$1" | sh', "phi-upgrade", "https://feed.example/phi-install.sh"],
			expect.objectContaining({ stdio: ["ignore", "pipe", "pipe"] }),
		);
		vi.doUnmock("node:child_process");
	});
});
