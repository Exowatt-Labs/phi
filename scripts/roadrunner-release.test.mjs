import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isComparablePhiRelease, isDifferentRelease } from "../packages/coding-agent/src/extensions/updater/version.ts";
import {
	findPromotableRelease,
	promoteRequest,
	releaseManifests,
	roadrunnerReleaseId,
	runStamp,
	writeManifests,
} from "./roadrunner-release.mjs";

const EXO17_COMMIT = "9a22f6501ef67320b824f767989fc94ea041d3bd";
const EXO18_COMMIT = "0123456789abcdef0123456789abcdef01234567";
// 2026-11-09T19:30:00Z
const CREATED = String(Date.UTC(2026, 10, 9, 19, 30, 0) / 1000);

function release(version, releaseId, commit) {
	return { version, releaseId, commit, publishedAt: "2026-11-09T19:30:00Z", installer: "phi-install.sh" };
}

// What GitHub Actions installed on the team's machines.
const installedGha = release("1.4.0-exo.17", "1.4.0-exo.17+9a22f6501ef6.r42655991136.1", EXO17_COMMIT);

test("release id: version, sha12, UTC timestamp of CI_PIPELINE_CREATED, pipeline number", () => {
	assert.equal(runStamp(CREATED), "20261109193000");
	assert.equal(
		roadrunnerReleaseId({ version: "1.4.0-exo.18", commit: EXO18_COMMIT, created: CREATED, pipelineNumber: "132" }),
		"1.4.0-exo.18+0123456789ab.r20261109193000.132",
	);
	// No CI_PIPELINE_CREATED: fall back to now.
	assert.equal(runStamp(undefined, () => Date.UTC(2027, 0, 2, 3, 4, 5)), "20270102030405");
	assert.throws(() => roadrunnerReleaseId({ version: "1.4.0", commit: "abc", created: CREATED, pipelineNumber: "1" }));
	assert.throws(() => roadrunnerReleaseId({ version: "1.4.0", commit: EXO18_COMMIT, created: CREATED, pipelineNumber: "0" }));
	assert.throws(() =>
		roadrunnerReleaseId({ version: "1.4.0+x", commit: EXO18_COMMIT, created: CREATED, pipelineNumber: "1" }),
	);
});

test("updater accepts a Roadrunner release over an installed GitHub Actions release", () => {
	const roadrunnerId = roadrunnerReleaseId({
		version: "1.4.0-exo.18",
		commit: EXO18_COMMIT,
		created: CREATED,
		pipelineNumber: "132",
	});
	const latest = release("1.4.0-exo.18", roadrunnerId, EXO18_COMMIT);
	assert.ok(isComparablePhiRelease(latest));
	assert.equal(isDifferentRelease(installedGha, latest), true);
	// Even a rebuild of the same version on Roadrunner sorts after the GitHub run id.
	const sameVersion = release(
		"1.4.0-exo.17",
		roadrunnerReleaseId({ version: "1.4.0-exo.17", commit: EXO17_COMMIT, created: CREATED, pipelineNumber: "1" }),
		EXO17_COMMIT,
	);
	assert.equal(isDifferentRelease(installedGha, sameVersion), true);
	// And never the other way round.
	assert.equal(isDifferentRelease(latest, installedGha), false);
	// Why not r<pipeline number>: the updater would refuse it as older than the GitHub run id.
	const byNumber = release("1.4.0-exo.18", "1.4.0-exo.18+0123456789ab.r132.1", EXO18_COMMIT);
	assert.equal(isDifferentRelease(installedGha, byNumber), false);
});

test("later Roadrunner pipelines order after earlier ones", () => {
	const at = (created, number, version = "1.4.0-exo.19") =>
		release(
			version,
			roadrunnerReleaseId({ version, commit: EXO18_COMMIT, created, pipelineNumber: number }),
			EXO18_COMMIT,
		);
	assert.equal(isDifferentRelease(at(CREATED, "132"), at(String(Number(CREATED) + 1), "133")), true);
	assert.equal(isDifferentRelease(at(CREATED, "132"), at(CREATED, "133")), true);
	assert.equal(isDifferentRelease(at(CREATED, "133"), at(CREATED, "132")), false);
	assert.equal(isDifferentRelease(at(CREATED, "132", "1.4.0-exo.19"), at(CREATED, "140", "1.4.0-exo.18")), false);
});

test("manifests keep the GitHub Actions shapes", () => {
	const input = {
		version: "1.4.0-exo.18",
		releaseId: "1.4.0-exo.18+0123456789ab.r20261109193000.132",
		commit: EXO18_COMMIT,
		publishedAt: "2026-11-09T19:31:00Z",
	};
	const latest = { ...input, installer: "phi-install.sh" };
	assert.deepEqual(releaseManifests(input), {
		phiVersion: latest,
		versions: { schemaVersion: 1, channel: "main", latest },
	});
	const dir = mkdtempSync(path.join(tmpdir(), "rr-manifests-"));
	try {
		writeManifests(dir, input);
		assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "phi-version.json"), "utf8")), latest);
		assert.equal(
			readFileSync(path.join(dir, "versions.json"), "utf8"),
			`${JSON.stringify({ schemaVersion: 1, channel: "main", latest }, null, 2)}\n`,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function catalogEntry(releaseId, version, commit, status, publishedAt) {
	return { release_id: releaseId, version, commit, status, published_at: publishedAt, product: "phi" };
}

const catalog = {
	releases: {
		phi: {
			"1.4.0-exo.18+0123456789ab.r20261109193000.132": catalogEntry(
				"1.4.0-exo.18+0123456789ab.r20261109193000.132",
				"1.4.0-exo.18",
				EXO18_COMMIT,
				"candidate",
				"2026-11-09T19:40:00Z",
			),
			"1.4.0-exo.18+0123456789ab.r20261109200000.140": catalogEntry(
				"1.4.0-exo.18+0123456789ab.r20261109200000.140",
				"1.4.0-exo.18",
				EXO18_COMMIT,
				"candidate",
				"2026-11-09T20:10:00Z",
			),
			"1.4.0-exo.17+9a22f6501ef6.r42655991136.1": catalogEntry(
				"1.4.0-exo.17+9a22f6501ef6.r42655991136.1",
				"1.4.0-exo.17",
				EXO17_COMMIT,
				"lkg",
				"2026-11-09T16:35:25Z",
			),
		},
	},
	tags: {
		"lkg/phi/v1.4.0-exo.17": { product: "phi", release_id: "1.4.0-exo.17+9a22f6501ef6.r42655991136.1" },
	},
};

test("promotion picks the newest archived build of the tagged commit", () => {
	const found = findPromotableRelease(catalog, {
		version: "1.4.0-exo.18",
		commit: EXO18_COMMIT,
		tag: "lkg/phi/v1.4.0-exo.18",
	});
	assert.equal(found.releaseId, "1.4.0-exo.18+0123456789ab.r20261109200000.140");
});

test("a tag the feed already bound keeps its release", () => {
	const found = findPromotableRelease(catalog, {
		version: "1.4.0-exo.17",
		commit: EXO17_COMMIT,
		tag: "lkg/phi/v1.4.0-exo.17",
	});
	assert.equal(found.releaseId, "1.4.0-exo.17+9a22f6501ef6.r42655991136.1");
	// The same tag on another commit is a reuse the feed would refuse.
	assert.throws(
		() => findPromotableRelease(catalog, { version: "1.4.0-exo.17", commit: EXO18_COMMIT, tag: "lkg/phi/v1.4.0-exo.17" }),
		/cannot be reused/,
	);
});

test("promotion refuses a wrong tag or a commit with no archived candidate", () => {
	assert.throws(
		() => findPromotableRelease(catalog, { version: "1.4.0-exo.18", commit: EXO18_COMMIT, tag: "v1.4.0-exo.18" }),
		/exactly lkg\/phi\/v1\.4\.0-exo\.18/,
	);
	assert.throws(
		() =>
			findPromotableRelease(catalog, {
				version: "1.4.0-exo.19",
				commit: EXO18_COMMIT,
				tag: "lkg/phi/v1.4.0-exo.19",
			}),
		/No archived phi candidate .*rerun this promote pipeline/,
	);
});

test("the dry-run request is the one upload-to-forca-feed.mjs sends", () => {
	assert.deepEqual(promoteRequest({ releaseId: "1.4.0-exo.18+0123456789ab.r20261109193000.132", tag: "lkg/phi/v1.4.0-exo.18" }), {
		method: "POST",
		url: "https://forca.apps.exowatt.com/api/releases/phi/1.4.0-exo.18%2B0123456789ab.r20261109193000.132/promote-lkg",
		body: {
			tag: "lkg/phi/v1.4.0-exo.18",
			mappings: [{ source_target: "downloads", destination_target: "downloads" }],
		},
	});
});
