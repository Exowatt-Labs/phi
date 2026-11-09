#!/usr/bin/env node

// Helpers for the Roadrunner release (.woodpecker/release.yaml, .woodpecker/promote.yaml),
// called by scripts/roadrunner-release.sh and scripts/roadrunner-promote.sh. Node builtins only.
//
//   node scripts/roadrunner-release.mjs release-id --version V --commit SHA
//       Release id for this pipeline: <version>+<sha12>.r<UTC YYYYMMDDHHMMSS>.<pipeline number>,
//       from CI_PIPELINE_CREATED (epoch seconds; now when unset) and CI_PIPELINE_NUMBER.
//   node scripts/roadrunner-release.mjs manifests --out DIR --version V --release-id ID \
//       --commit SHA --published-at ISO
//       Writes DIR/phi-version.json (embedded in each tarball) and DIR/versions.json.
//   node scripts/roadrunner-release.mjs find-release --version V --commit SHA --tag T
//       Prints the archived phi release that LKG tag T promotes (read-only catalog GET).
//   node scripts/roadrunner-release.mjs promote-request --release-id ID --tag T
//       Prints the promote-lkg request upload-to-forca-feed.mjs would send (for --dry-run).
//
// Why the run component is a UTC timestamp: the updater (packages/coding-agent/src/extensions/
// updater/version.ts) refuses a newer version whose run number is smaller than the installed
// one's. Installed GitHub Actions builds carry run ids around 4.3e10; a 14-digit timestamp
// (~2.0e13) sorts after all of them and keeps growing, and the pipeline number orders reruns.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPromotionPayload } from "./upload-to-forca-feed.mjs";

export const PRODUCT = "phi";
export const DEFAULT_FEED_URL = "https://forca.apps.exowatt.com";
const FULL_COMMIT = /^[0-9a-f]{40}$/;

function requireCommit(commit) {
	const value = String(commit ?? "").toLowerCase();
	if (!FULL_COMMIT.test(value)) throw new Error(`commit must be a full 40-character SHA, got "${commit}"`);
	return value;
}

function requireVersion(version) {
	const value = String(version ?? "");
	if (!/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/.test(value)) {
		throw new Error(`version must be X.Y.Z or X.Y.Z-pre, got "${version}"`);
	}
	return value;
}

/** UTC YYYYMMDDHHMMSS of an epoch-seconds value (or now). */
export function runStamp(createdEpochSeconds, now = () => Date.now()) {
	const text = String(createdEpochSeconds ?? "").trim();
	const millis = /^[1-9][0-9]*$/.test(text) ? Number(text) * 1000 : now();
	const date = new Date(millis);
	if (Number.isNaN(date.getTime())) throw new Error(`invalid pipeline timestamp "${createdEpochSeconds}"`);
	return date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

/** <version>+<sha12>.r<UTC YYYYMMDDHHMMSS>.<pipeline number> */
export function roadrunnerReleaseId({ version, commit, created, pipelineNumber, now }) {
	const number = String(pipelineNumber ?? "").trim();
	if (!/^[1-9][0-9]*$/.test(number)) throw new Error(`pipeline number must be a positive integer, got "${pipelineNumber}"`);
	return `${requireVersion(version)}+${requireCommit(commit).slice(0, 12)}.r${runStamp(created, now)}.${number}`;
}

/** The two release identity files, in the shapes the updater and phi-install.sh read. */
export function releaseManifests({ version, releaseId, commit, publishedAt }) {
	const latest = { version, releaseId, commit, publishedAt, installer: "phi-install.sh" };
	return { phiVersion: latest, versions: { schemaVersion: 1, channel: "main", latest } };
}

export function writeManifests(outDir, release) {
	const { phiVersion, versions } = releaseManifests(release);
	mkdirSync(outDir, { recursive: true });
	writeFileSync(path.join(outDir, "phi-version.json"), `${JSON.stringify(phiVersion, null, 2)}\n`);
	writeFileSync(path.join(outDir, "versions.json"), `${JSON.stringify(versions, null, 2)}\n`);
}

/**
 * Pick the archived release that LKG tag `tag` promotes. Candidates are only ever built from
 * main, so an archived release for (version, commit) is also the proof the commit is on main.
 * A tag the feed already bound to a release keeps that release (an exact replay or rollback);
 * otherwise the newest archived release of that version and commit wins.
 */
export function findPromotableRelease(catalog, { version, commit, tag }) {
	const wantVersion = requireVersion(version);
	const wantCommit = requireCommit(commit);
	const expectedTag = `lkg/phi/v${wantVersion}`;
	if (tag !== expectedTag) throw new Error(`tag must be exactly ${expectedTag}, got ${tag}`);

	const releases = catalog?.releases?.[PRODUCT];
	if (!releases || typeof releases !== "object") throw new Error("Forca catalog has no phi releases");
	const matches = (release) =>
		release &&
		release.version === wantVersion &&
		String(release.commit ?? "").toLowerCase() === wantCommit &&
		(release.status === "candidate" || release.status === "lkg");

	const owner = catalog?.tags?.[tag];
	if (owner) {
		const bound = owner.product === PRODUCT ? releases[owner.release_id] : undefined;
		if (!matches(bound)) {
			throw new Error(
				`${tag} is already bound on the feed to ${owner.product}/${owner.release_id}, not to an archived ` +
					`${wantVersion} build of ${wantCommit}. A promoted LKG tag cannot be reused: bump to the next -exo.N.`,
			);
		}
		return { releaseId: owner.release_id, release: bound, reason: "tag already bound on the feed (replay)" };
	}

	const found = Object.entries(releases)
		.filter(([, release]) => matches(release))
		.map(([releaseId, release]) => ({ releaseId, release }))
		.sort(
			(a, b) =>
				String(b.release.published_at ?? "").localeCompare(String(a.release.published_at ?? "")) ||
				b.releaseId.localeCompare(a.releaseId),
		);
	if (found.length === 0) {
		throw new Error(
			`No archived phi candidate for ${wantVersion} at ${wantCommit} in the Forca catalog. Candidates come ` +
				`only from the Roadrunner release pipeline on main: wait for it to archive this commit ` +
				`(gh rr watch ${wantCommit.slice(0, 12)}), then rerun this promote pipeline (gh rr rerun <pipeline#>).`,
		);
	}
	const prefix = `${wantVersion}+${wantCommit.slice(0, 12)}.r`;
	if (!found[0].releaseId.startsWith(prefix)) {
		throw new Error(`archived release id ${found[0].releaseId} does not start with ${prefix}`);
	}
	return { ...found[0], reason: `newest of ${found.length} archived build(s) of this commit` };
}

export async function fetchCatalog(baseUrl = DEFAULT_FEED_URL, { attempts = 3, fetchImpl = fetch } = {}) {
	const url = `${baseUrl.replace(/\/+$/, "")}/api/releases/catalog`;
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			const response = await fetchImpl(url, {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(30_000),
			});
			if (!response.ok) throw new Error(`GET ${url} -> ${response.status}`);
			return await response.json();
		} catch (error) {
			lastError = error;
			if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
		}
	}
	throw lastError;
}

export function promoteRequest({ baseUrl = DEFAULT_FEED_URL, releaseId, tag }) {
	return {
		method: "POST",
		url: `${baseUrl.replace(/\/+$/, "")}/api/releases/${PRODUCT}/${encodeURIComponent(releaseId)}/promote-lkg`,
		body: buildPromotionPayload({ tag, mappings: [{ source: "downloads", target: "downloads" }] }),
	};
}

function parseOptions(argv) {
	const options = {};
	for (let index = 0; index < argv.length; index += 2) {
		const name = argv[index];
		const value = argv[index + 1];
		if (!name?.startsWith("--") || value === undefined || value.startsWith("--")) {
			throw new Error(`expected --option value pairs, got "${argv.slice(index).join(" ")}"`);
		}
		options[name.slice(2)] = value;
	}
	return options;
}

function required(options, name) {
	if (!options[name]) throw new Error(`--${name} is required`);
	return options[name];
}

export async function main(argv = process.argv.slice(2), env = process.env) {
	const [command, ...rest] = argv;
	const options = parseOptions(rest);
	const baseUrl = options["base-url"] ?? env.FORCA_FEED_BASE_URL ?? DEFAULT_FEED_URL;
	switch (command) {
		case "release-id":
			console.log(
				roadrunnerReleaseId({
					version: required(options, "version"),
					commit: required(options, "commit"),
					created: env.CI_PIPELINE_CREATED,
					pipelineNumber: env.CI_PIPELINE_NUMBER,
				}),
			);
			return;
		case "manifests":
			writeManifests(required(options, "out"), {
				version: requireVersion(required(options, "version")),
				releaseId: required(options, "release-id"),
				commit: requireCommit(required(options, "commit")),
				publishedAt: required(options, "published-at"),
			});
			return;
		case "find-release": {
			const { releaseId, release, reason } = findPromotableRelease(await fetchCatalog(baseUrl), {
				version: required(options, "version"),
				commit: required(options, "commit"),
				tag: required(options, "tag"),
			});
			console.error(
				`Selected ${releaseId} (status ${release.status}, published ${release.published_at}; ${reason})`,
			);
			console.log(releaseId);
			return;
		}
		case "promote-request":
			console.log(
				JSON.stringify(
					promoteRequest({ baseUrl, releaseId: required(options, "release-id"), tag: required(options, "tag") }),
					null,
					2,
				),
			);
			return;
		default:
			throw new Error("usage: roadrunner-release.mjs release-id|manifests|find-release|promote-request [--option value]...");
	}
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	main().catch((error) => {
		console.error(`roadrunner-release: ${error instanceof Error ? error.message : error}`);
		process.exitCode = 1;
	});
}
