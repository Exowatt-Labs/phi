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
//   node scripts/roadrunner-release.mjs ci-status --commit SHA [--repo OWNER/NAME]
//       Exits 0 when Roadrunner CI of SHA is green: the GitHub commit status ci/woodpecker/push/ci
//       (or ci/woodpecker/manual/ci, a manual CI run on that commit) is success. Otherwise prints
//       why and exits 1. Read-only. Credentials, first match: GITHUB_TOKEN or GH_TOKEN; else
//       GH_CI_STATUS_APP_KEY (the exowatt-ci-failsafe GitHub App's PEM; app id GH_CI_STATUS_APP_ID,
//       default 5212390), exchanged for an installation token limited to statuses:read on the
//       one repo; else none (only a public repo answers).
//
// Why the run component is a UTC timestamp: the updater (packages/coding-agent/src/extensions/
// updater/version.ts) refuses a newer version whose run number is smaller than the installed
// one's. Installed GitHub Actions builds carry run ids around 4.3e10; a 14-digit timestamp
// (~2.0e13) sorts after all of them and keeps growing, and the pipeline number orders reruns.

import { createSign } from "node:crypto";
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

export const DEFAULT_REPO = "Exowatt-Labs/phi";
/** The commit status contexts of Roadrunner's CI workflow (.woodpecker/ci.yaml): a push to main, or a manual run. */
export const CI_CONTEXTS = ["ci/woodpecker/push/ci", "ci/woodpecker/manual/ci"];
/** The exowatt-ci-failsafe GitHub App (installed on Exowatt-Labs, all repositories). */
export const CI_STATUS_APP_ID = "5212390";
const GITHUB_API = "https://api.github.com";

/**
 * Whether a commit's combined status (GET /repos/{repo}/commits/{sha}/status, which lists the latest status of each
 * context) shows green Roadrunner CI: any of `contexts` is `success`. Otherwise `reason` says what it shows.
 */
export function ciVerdict(combined, { contexts = CI_CONTEXTS } = {}) {
	const statuses = Array.isArray(combined?.statuses) ? combined.statuses : [];
	const found = contexts
		.map((context) => statuses.find((status) => status?.context === context))
		.filter((status) => status !== undefined);
	const green = found.find((status) => status.state === "success");
	if (green) return { ok: true, context: green.context, state: green.state, url: green.target_url ?? "" };
	if (found.length === 0) {
		const seen = statuses.map((status) => status?.context).filter(Boolean);
		return {
			ok: false,
			state: "missing",
			reason: `no ${contexts.join(" or ")} status (has: ${seen.length > 0 ? seen.join(", ") : "none"}); did CI run on this commit?`,
		};
	}
	const pending = found.some((status) => status.state === "pending");
	return {
		ok: false,
		state: pending ? "pending" : found[0].state,
		reason:
			found.map((status) => `${status.context} is ${status.state} (${status.target_url ?? "no link"})`).join("; ") +
			(pending ? "; wait for CI to finish, then rerun the promote pipeline" : ""),
	};
}

function base64url(value) {
	return Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
}

/** A GitHub App JWT (RS256, 9 minutes, backdated 60 s for clock skew). */
export function appJwt(appId, privateKeyPem, nowSeconds = Math.floor(Date.now() / 1000)) {
	const unsigned = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) })}`;
	const signature = createSign("RSA-SHA256").update(unsigned).sign(privateKeyPem).toString("base64url");
	return `${unsigned}.${signature}`;
}

async function github(path, { token, method = "GET", body, fetchImpl = fetch, attempts = 3 } = {}) {
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			const response = await fetchImpl(`${GITHUB_API}${path}`, {
				method,
				headers: {
					accept: "application/vnd.github+json",
					"x-github-api-version": "2022-11-28",
					"user-agent": "phi-roadrunner-promote",
					...(token ? { authorization: `Bearer ${token}` } : {}),
					...(body ? { "content-type": "application/json" } : {}),
				},
				...(body ? { body: JSON.stringify(body) } : {}),
				signal: AbortSignal.timeout(30_000),
			});
			if (response.ok) return await response.json();
			const error = new Error(`${method} ${path} -> ${response.status}`);
			// A 4xx is an answer (not found, no access): retrying will not change it.
			if (response.status < 500) throw Object.assign(error, { final: true });
			lastError = error;
		} catch (error) {
			if (error?.final) throw error;
			lastError = error;
		}
		if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
	}
	throw lastError;
}

/** The token for reading `repo`'s commit statuses, and where it came from; `undefined` token: anonymous. */
export async function statusToken(repo, env = process.env, { fetchImpl = fetch } = {}) {
	const explicit = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
	if (explicit) return { token: explicit, source: env.GITHUB_TOKEN?.trim() ? "GITHUB_TOKEN" : "GH_TOKEN" };
	const key = env.GH_CI_STATUS_APP_KEY?.trim();
	if (!key) return { token: undefined, source: "anonymous (no GITHUB_TOKEN, GH_TOKEN or GH_CI_STATUS_APP_KEY)" };
	const appId = env.GH_CI_STATUS_APP_ID?.trim() || CI_STATUS_APP_ID;
	const jwt = appJwt(appId, key.includes("BEGIN") ? key : Buffer.from(key, "base64").toString("utf8"));
	const installation = await github(`/repos/${repo}/installation`, { token: jwt, fetchImpl });
	const minted = await github(`/app/installations/${installation.id}/access_tokens`, {
		token: jwt,
		method: "POST",
		body: { repositories: [repo.split("/")[1]], permissions: { statuses: "read" } },
		fetchImpl,
	});
	return { token: minted.token, source: `GitHub App ${appId} (statuses:read on ${repo})` };
}

/** Read `commit`'s combined status on GitHub and judge it (`ciVerdict`), with `source` naming the credentials. */
export async function checkCi({ repo = DEFAULT_REPO, commit, env = process.env, fetchImpl = fetch }) {
	requireCommit(commit);
	const { token, source } = await statusToken(repo, env, { fetchImpl });
	let combined;
	try {
		combined = await github(`/repos/${repo}/commits/${commit}/status?per_page=100`, { token, fetchImpl });
	} catch (error) {
		throw new Error(`cannot read the commit status of ${repo}@${commit} with ${source}: ${error.message}`);
	}
	return { ...ciVerdict(combined), source };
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
		case "ci-status": {
			const repo = options.repo ?? DEFAULT_REPO;
			const commit = required(options, "commit");
			const verdict = await checkCi({ repo, commit, env });
			if (!verdict.ok) throw new Error(`CI of ${repo}@${commit} is not green: ${verdict.reason}`);
			console.error(`CI of ${repo}@${commit} is green: ${verdict.context} ${verdict.state} ${verdict.url} (read with ${verdict.source})`);
			return;
		}
		default:
			throw new Error(
				"usage: roadrunner-release.mjs release-id|manifests|find-release|promote-request|ci-status [--option value]...",
			);
	}
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	main().catch((error) => {
		console.error(`roadrunner-release: ${error instanceof Error ? error.message : error}`);
		process.exitCode = 1;
	});
}
