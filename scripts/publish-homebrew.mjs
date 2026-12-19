#!/usr/bin/env node

// Publish a promoted phi LKG build to GitHub Releases and the Exowatt Homebrew tap. Run by
// scripts/roadrunner-homebrew.sh in the promote pipeline (.woodpecker/promote.yaml, step homebrew)
// after the Forca promotion. Node builtins only; talks to the GitHub REST API directly.
//
//   GITHUB_TOKEN=... node scripts/publish-homebrew.mjs --version V --release-id ID \
//       [--feed-url https://forca.apps.exowatt.com] [--repo Exowatt-Labs/phi] \
//       [--tap Exowatt-Labs/homebrew-exowatt] [--work-dir dist/homebrew] [--dry-run]
//
// Order, so the public "latest" never names a version brew cannot install:
//   1. download the four tarballs and versions.json from the immutable Forca archive of ID, check
//      them against the catalog's sha256 and size, check versions.json and each tarball's
//      phi/phi-version.json name ID and V, and that the feed bound the tag lkg/phi/vV to ID;
//   2. create (or reuse) the GitHub release on the existing tag lkg/phi/vV with make_latest false and
//      upload the assets plus SHA256SUMS (an existing asset with the same digest, or the same size
//      when GitHub reports no digest, is kept; a different one is replaced);
//   3. write Formula/phi.rb in the tap through the contents API (skipped when byte-identical);
//   4. mark the release latest (make_latest true).
// Every step is idempotent, so a rerun of the promote pipeline finishes a partial publish.
//
// --dry-run does step 1 for real, renders the formula and SHA256SUMS into the work dir, reads
// GitHub (anonymously when no token is set; the repos are public) and prints every write it would
// make instead of sending it. Token: GITHUB_TOKEN, else GH_TOKEN (contents:write on the repo and
// the tap).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { DEFAULT_FEED_URL, fetchCatalog } from "./roadrunner-release.mjs";

export const DEFAULT_REPO = "Exowatt-Labs/phi";
export const DEFAULT_TAP = "Exowatt-Labs/homebrew-exowatt";
export const DEFAULT_WORK_DIR = "dist/homebrew";
export const FORMULA_PATH = "Formula/phi.rb";
export const FORMULA_NAME = "exowatt-labs/exowatt/phi";
export const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];
export const TARBALLS = PLATFORMS.map((platform) => `phi-${platform}.tar.gz`);
/** The files copied byte for byte from the Forca archive (no phi-install.sh). */
export const ARCHIVE_FILES = [...TARBALLS, "versions.json"];
const GITHUB_API = "https://api.github.com";
const GITHUB_UPLOADS = "https://uploads.github.com";
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function lkgTag(version) {
	return `lkg/phi/v${version}`;
}

/** The public download URL of a release asset. */
export function assetUrl({ repo = DEFAULT_REPO, version, asset }) {
	return `https://github.com/${repo}/releases/download/${lkgTag(version)}/${asset}`;
}

/** The immutable Forca archive URL of a release file. */
export function archiveUrl({ feedUrl = DEFAULT_FEED_URL, releaseId, file }) {
	return `${feedUrl.replace(/\/+$/, "")}/archive/phi/${encodeURIComponent(releaseId)}/downloads/${file}`;
}

/** `sha256sum` output for [{ name, sha256 }]: "<sha>  <name>" per line, in the given order. */
export function sha256sumsText(entries) {
	return entries
		.map(({ name, sha256 }) => {
			if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error(`bad sha256 for ${name}: "${sha256}"`);
			return `${sha256}  ${name}\n`;
		})
		.join("");
}

function contentType(name) {
	if (name.endsWith(".tar.gz")) return "application/gzip";
	if (name.endsWith(".json")) return "application/json";
	return "text/plain";
}

/** Formula/phi.rb for `version`; `assets` maps each platform (darwin-arm64, ...) to { sha256 }. */
export function renderFormula({ version, repo = DEFAULT_REPO, assets }) {
	if (!VERSION_RE.test(version ?? "")) throw new Error(`version must be X.Y.Z or X.Y.Z-pre, got "${version}"`);
	const block = (platform) => {
		const sha256 = assets?.[platform]?.sha256;
		if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error(`missing or bad sha256 for ${platform}`);
		const url = assetUrl({ repo, version, asset: `phi-${platform}.tar.gz` });
		return `      url "${url}"\n      sha256 "${sha256}"\n`;
	};
	return `# frozen_string_literal: true

# Written by ${repo} scripts/publish-homebrew.mjs on every LKG promotion. Do not edit.
class Phi < Formula
  desc "Exowatt's coding agent, a fork of pi"
  homepage "https://github.com/${repo}"
  version "${version}"
  license "MIT"

  livecheck do
    skip "Published by the phi LKG promotion"
  end

  on_macos do
    on_arm do
${block("darwin-arm64")}    end
    on_intel do
${block("darwin-x64")}    end
  end
  on_linux do
    on_arm do
${block("linux-arm64")}    end
    on_intel do
${block("linux-x64")}    end
  end

  def install
    libexec.install Dir["*"]
    bin.install_symlink libexec/"phi"
    bin.install_symlink libexec/"phi" => "pi"
  end

  test do
    assert_match version.to_s, shell_output("PI_OFFLINE=1 #{bin}/phi --version")
  end
end
`;
}

/** The GitHub release body: one short paragraph and the install commands. */
export function releaseBody({ version, feedUrl = DEFAULT_FEED_URL }) {
	const feed = feedUrl.replace(/\/+$/, "");
	return `phi ${version} is an LKG build of phi, Exowatt's coding agent and fork of pi. These tarballs are byte-identical copies of the ones the Forca feed serves.

Install or upgrade with Homebrew:

\`\`\`sh
brew install ${FORMULA_NAME}
brew upgrade ${FORMULA_NAME}
\`\`\`

On the Exowatt network you can also use the installer from the Forca feed:

\`\`\`sh
curl -fsSL ${feed}/downloads/phi-install.sh | sh
\`\`\`
`;
}

const OPTIONS = {
	"--version": "version",
	"--release-id": "releaseId",
	"--feed-url": "feedUrl",
	"--repo": "repo",
	"--tap": "tap",
	"--work-dir": "workDir",
};

export function parseArgs(argv) {
	const options = {
		version: undefined,
		releaseId: undefined,
		feedUrl: DEFAULT_FEED_URL,
		repo: DEFAULT_REPO,
		tap: DEFAULT_TAP,
		workDir: DEFAULT_WORK_DIR,
		dryRun: false,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--dry-run") {
			options.dryRun = true;
			continue;
		}
		const key = OPTIONS[arg];
		if (!key) throw new Error(`unknown argument: ${arg}`);
		const value = argv[++index];
		if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`${arg} requires a value`);
		options[key] = value;
	}
	if (!options.version) throw new Error("--version is required");
	if (!VERSION_RE.test(options.version)) throw new Error(`--version must be X.Y.Z or X.Y.Z-pre, got "${options.version}"`);
	if (!options.releaseId) throw new Error("--release-id is required");
	if (!options.releaseId.startsWith(`${options.version}+`)) {
		throw new Error(`--release-id ${options.releaseId} is not a build of ${options.version}`);
	}
	for (const name of ["repo", "tap"]) {
		if (!REPO_RE.test(options[name])) throw new Error(`--${name} must be OWNER/NAME, got "${options[name]}"`);
	}
	if (!/^https?:\/\//.test(options.feedUrl)) throw new Error(`--feed-url must be an http(s) URL, got "${options.feedUrl}"`);
	return options;
}

export function githubToken(env = process.env) {
	return (env.GITHUB_TOKEN || env.GH_TOKEN || "").replace(/[\r\n]/g, "").trim() || undefined;
}

function sleep(ms) {
	return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

// ---------------------------------------------------------------------------------------------
// Step 1: download and verify from the Forca archive

async function download(url, file, { fetchImpl, attempts, retryDelayMs }) {
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			const response = await fetchImpl(url, { signal: AbortSignal.timeout(15 * 60_000) });
			if (!response.ok || !response.body) {
				const error = new Error(`GET ${url} -> ${response.status}`);
				if (response.status < 500) throw Object.assign(error, { final: true });
				throw error;
			}
			const hash = createHash("sha256");
			let size = 0;
			const tap = new Transform({
				transform(chunk, _encoding, callback) {
					hash.update(chunk);
					size += chunk.length;
					callback(null, chunk);
				},
			});
			await pipeline(Readable.fromWeb(response.body), tap, createWriteStream(file));
			return { sha256: hash.digest("hex"), size };
		} catch (error) {
			if (error?.final) throw error;
			lastError = error;
			if (attempt < attempts) await sleep(retryDelayMs * attempt);
		}
	}
	throw new Error(`download of ${url} failed: ${lastError?.message ?? lastError}`);
}

/** The phi/phi-version.json inside a tarball (system tar; the top dir must be phi/). */
export function tarballIdentity(file) {
	const result = spawnSync("tar", ["-xzOf", file, "phi/phi-version.json"], { encoding: "utf8", maxBuffer: 1 << 20 });
	if (result.status !== 0) {
		throw new Error(`${path.basename(file)} has no phi/phi-version.json: ${(result.stderr || "").trim()}`);
	}
	try {
		return JSON.parse(result.stdout);
	} catch {
		throw new Error(`${path.basename(file)}: phi/phi-version.json is not JSON`);
	}
}

/**
 * Step 1. Downloads ARCHIVE_FILES of `releaseId` into `workDir` and verifies them; returns
 * { files: [{ name, path, size, sha256, contentType }], commit } with SHA256SUMS last.
 */
export async function downloadAndVerify({
	version,
	releaseId,
	feedUrl = DEFAULT_FEED_URL,
	workDir,
	dryRun = false,
	fetchImpl = fetch,
	catalog,
	attempts = 3,
	retryDelayMs = 2000,
	log = console.error,
}) {
	const tag = lkgTag(version);
	const feedCatalog = catalog ?? (await fetchCatalog(feedUrl, { fetchImpl }));
	const release = feedCatalog?.releases?.phi?.[releaseId];
	if (!release) throw new Error(`the Forca catalog has no phi release ${releaseId}`);
	if (release.version !== version) throw new Error(`Forca release ${releaseId} is version ${release.version}, not ${version}`);
	const bound = feedCatalog?.tags?.[tag];
	if (!bound || bound.product !== "phi" || bound.release_id !== releaseId) {
		const message = bound
			? `the feed bound ${tag} to ${bound.product}/${bound.release_id}, not to ${releaseId}`
			: `the feed has not promoted ${tag} yet (run the promote step first)`;
		if (!dryRun || bound) throw new Error(`refusing: ${message}`);
		log(`warning: ${message}; dry run continues`);
	}

	mkdirSync(workDir, { recursive: true });
	const files = [];
	for (const name of ARCHIVE_FILES) {
		const expected = release.artifacts?.[`downloads/${name}`];
		if (!expected?.sha256) throw new Error(`the Forca catalog lists no downloads/${name} for ${releaseId}`);
		const url = archiveUrl({ feedUrl, releaseId, file: name });
		const file = path.join(workDir, name);
		log(`Downloading ${url}`);
		const got = await download(url, file, { fetchImpl, attempts, retryDelayMs });
		if (got.sha256 !== expected.sha256) {
			throw new Error(`${name}: sha256 ${got.sha256} does not match the catalog's ${expected.sha256}`);
		}
		if (expected.size !== undefined && got.size !== expected.size) {
			throw new Error(`${name}: ${got.size} bytes, the catalog says ${expected.size}`);
		}
		files.push({ name, path: file, size: got.size, sha256: got.sha256, contentType: contentType(name) });
	}

	const versions = JSON.parse(readFileSync(path.join(workDir, "versions.json"), "utf8"));
	if (versions?.latest?.releaseId !== releaseId) {
		throw new Error(`versions.json names release ${versions?.latest?.releaseId}, not ${releaseId}`);
	}
	if (versions?.latest?.version !== version) {
		throw new Error(`versions.json names version ${versions?.latest?.version}, not ${version}`);
	}
	for (const name of TARBALLS) {
		const identity = tarballIdentity(path.join(workDir, name));
		if (identity?.releaseId !== releaseId || identity?.version !== version) {
			throw new Error(`${name} carries ${identity?.version} ${identity?.releaseId}, not ${version} ${releaseId}`);
		}
	}

	const sumsPath = path.join(workDir, "SHA256SUMS");
	const sums = sha256sumsText(files);
	writeFileSync(sumsPath, sums);
	files.push({
		name: "SHA256SUMS",
		path: sumsPath,
		size: Buffer.byteLength(sums),
		sha256: createHash("sha256").update(sums).digest("hex"),
		contentType: "text/plain",
	});
	return { files, commit: release.commit ?? versions.latest.commit };
}

// ---------------------------------------------------------------------------------------------
// Steps 2-4: GitHub

class GitHub {
	constructor({ token, fetchImpl = fetch, dryRun = false, attempts = 3, retryDelayMs = 2000, log = console.log }) {
		this.token = token;
		this.fetchImpl = fetchImpl;
		this.dryRun = dryRun;
		this.attempts = attempts;
		this.retryDelayMs = retryDelayMs;
		this.log = log;
		this.writes = [];
	}

	headers(extra = {}) {
		return {
			accept: "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
			"user-agent": "phi-publish-homebrew",
			...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
			...extra,
		};
	}

	/** A JSON request; returns the parsed body, or null for 404 when allow404. Writes are only printed in dry run. */
	async request(method, url, { body, allow404 = false, describe } = {}) {
		const full = url.startsWith("https://") ? url : `${GITHUB_API}${url}`;
		if (method !== "GET" && this.dryRun) {
			this.writes.push({ method, url: full, body });
			this.log(`would ${method} ${full}${describe ? ` (${describe})` : ""}`);
			if (body !== undefined) this.log(`  ${JSON.stringify(body, (key, value) => (key === "content" ? "<base64 formula>" : value))}`);
			return {};
		}
		let lastError;
		for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
			try {
				const response = await this.fetchImpl(full, {
					method,
					headers: this.headers(body !== undefined ? { "content-type": "application/json" } : {}),
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
					signal: AbortSignal.timeout(60_000),
				});
				if (response.status === 404 && allow404) return null;
				if (response.ok) return response.status === 204 ? {} : await response.json();
				const text = await response.text().catch(() => "");
				const error = new Error(`${method} ${full} -> ${response.status} ${text.slice(0, 300)}`.trim());
				if (response.status < 500) throw Object.assign(error, { final: true });
				lastError = error;
			} catch (error) {
				if (error?.final) throw error;
				lastError = error;
			}
			if (attempt < this.attempts) await sleep(this.retryDelayMs * attempt);
		}
		throw lastError;
	}

	async upload(repo, releaseId, file) {
		const url = `${GITHUB_UPLOADS}/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(file.name)}`;
		if (this.dryRun) {
			this.writes.push({ method: "POST", url });
			this.log(`would POST ${url} (${file.size} bytes, ${file.contentType})`);
			return { name: file.name, size: file.size };
		}
		const bytes = readFileSync(file.path);
		let lastError;
		for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
			if (attempt > 1) await this.deleteAssetsNamed(repo, releaseId, file.name);
			try {
				const response = await this.fetchImpl(url, {
					method: "POST",
					headers: this.headers({ "content-type": file.contentType, "content-length": String(bytes.length) }),
					body: bytes,
					signal: AbortSignal.timeout(15 * 60_000),
				});
				if (response.ok) return await response.json();
				const text = await response.text().catch(() => "");
				lastError = new Error(`POST ${url} -> ${response.status} ${text.slice(0, 300)}`.trim());
				if (response.status < 500 && response.status !== 422) throw Object.assign(lastError, { final: true });
			} catch (error) {
				if (error?.final) throw error;
				lastError = error;
			}
			if (attempt < this.attempts) await sleep(this.retryDelayMs * attempt);
		}
		throw lastError;
	}

	/** After a failed upload GitHub can keep a half-uploaded ("starter") asset that blocks the name. */
	async deleteAssetsNamed(repo, releaseId, name) {
		const assets = (await this.request("GET", `/repos/${repo}/releases/${releaseId}/assets?per_page=100`)) ?? [];
		for (const asset of assets) {
			if (asset.name === name) await this.request("DELETE", `/repos/${repo}/releases/assets/${asset.id}`);
		}
	}
}

/** Whether an existing release asset already holds `file`: same digest when GitHub reports one, else same size. */
export function assetMatches(asset, file) {
	if (!asset || asset.state !== "uploaded" || asset.size !== file.size) return false;
	if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:")) {
		return asset.digest.slice("sha256:".length) === file.sha256;
	}
	return true;
}

/**
 * Steps 2-4 against GitHub. `files` come from downloadAndVerify (or tests). Returns a summary of
 * what was done; in dry run nothing is written and `writes` lists the requests it would send.
 */
export async function publishToGithub({
	version,
	commit,
	repo = DEFAULT_REPO,
	tap = DEFAULT_TAP,
	feedUrl = DEFAULT_FEED_URL,
	files,
	formula,
	token,
	dryRun = false,
	fetchImpl = fetch,
	attempts = 3,
	retryDelayMs = 2000,
	log = console.error,
}) {
	if (!token && !dryRun) throw new Error("GITHUB_TOKEN (or GH_TOKEN) must be set to publish");
	const gh = new GitHub({ token, fetchImpl, dryRun, attempts, retryDelayMs, log });
	const tag = lkgTag(version);
	const summary = { tag, assets: { kept: [], uploaded: [], replaced: [] }, formula: "unchanged", writes: gh.writes };

	// The tag must already be on GitHub (the maintainer pushed it to trigger the promotion).
	const ref = await gh.request("GET", `/repos/${repo}/git/ref/tags/${tag}`, { allow404: true });
	if (!ref?.object?.sha) throw new Error(`refusing: tag ${tag} does not exist on ${repo}; push the LKG tag first`);
	let tagCommit = ref.object.sha;
	if (ref.object.type === "tag") {
		const tagObject = await gh.request("GET", `/repos/${repo}/git/tags/${ref.object.sha}`);
		tagCommit = tagObject?.object?.sha;
	}
	if (commit && tagCommit !== commit) {
		throw new Error(`refusing: ${tag} on ${repo} points at ${tagCommit}, but release ${version} was built from ${commit}`);
	}
	log(`Tag ${tag} -> ${tagCommit}`);

	// Step 2: the release, never "latest" until the formula is written.
	const name = `phi ${version}`;
	const body = releaseBody({ version, feedUrl });
	let release = await gh.request("GET", `/repos/${repo}/releases/tags/${tag}`, { allow404: true });
	if (!release) {
		release = await gh.request("POST", `/repos/${repo}/releases`, {
			body: { tag_name: tag, name, body, draft: false, prerelease: false, make_latest: "false" },
			describe: "create the release, not latest yet",
		});
		release = { ...release, id: release.id ?? "NEW_RELEASE_ID" };
		summary.release = "created";
	} else {
		if (release.name !== name || release.body !== body || release.draft || release.prerelease) {
			await gh.request("PATCH", `/repos/${repo}/releases/${release.id}`, {
				body: { name, body, draft: false, prerelease: false },
				describe: "refresh the existing release",
			});
			summary.release = "updated";
		} else {
			summary.release = "reused";
		}
	}
	summary.releaseUrl = release.html_url ?? `https://github.com/${repo}/releases/tag/${tag}`;

	const existing =
		summary.release === "created"
			? []
			: ((await gh.request("GET", `/repos/${repo}/releases/${release.id}/assets?per_page=100`)) ?? []);
	for (const file of files) {
		const current = existing.filter((asset) => asset.name === file.name);
		if (current.length === 1 && assetMatches(current[0], file)) {
			summary.assets.kept.push(file.name);
			continue;
		}
		for (const asset of current) {
			await gh.request("DELETE", `/repos/${repo}/releases/assets/${asset.id}`, {
				describe: `replace ${asset.name} (${asset.size} bytes, ${asset.state})`,
			});
		}
		await gh.upload(repo, release.id, file);
		(current.length > 0 ? summary.assets.replaced : summary.assets.uploaded).push(file.name);
	}

	// Step 3: the formula.
	const contentsUrl = `/repos/${tap}/contents/${FORMULA_PATH}`;
	const current = await gh.request("GET", contentsUrl, { allow404: true });
	const currentText = current?.content ? Buffer.from(current.content.replace(/\s/g, ""), "base64").toString("utf8") : null;
	if (currentText === formula) {
		summary.formula = "unchanged";
	} else {
		const result = await gh.request("PUT", contentsUrl, {
			body: {
				message: `phi ${version}`,
				content: Buffer.from(formula, "utf8").toString("base64"),
				...(current?.sha ? { sha: current.sha } : {}),
			},
			describe: current ? `update ${FORMULA_PATH} in ${tap}` : `create ${FORMULA_PATH} in ${tap}`,
		});
		summary.formula = current ? "updated" : "created";
		summary.formulaCommit = result?.commit?.sha;
	}

	// Step 4: only now does the public latest/download/versions.json move.
	await gh.request("PATCH", `/repos/${repo}/releases/${release.id}`, {
		body: { make_latest: "true" },
		describe: "mark the release latest",
	});
	return summary;
}

export function summaryMarkdown({ version, releaseId, tap, files, summary, dryRun, formulaFile }) {
	const tarballs = files.filter((file) => file.name.endsWith(".tar.gz"));
	const lines = [
		"",
		dryRun ? "### phi Homebrew publish (dry run, nothing written)" : "### phi published to Homebrew",
		"",
		`- version: ${version}`,
		`- release id: ${releaseId}`,
		`- GitHub release: ${summary.releaseUrl} (${summary.release})`,
		`- assets: ${summary.assets.uploaded.length} uploaded, ${summary.assets.replaced.length} replaced, ${summary.assets.kept.length} kept`,
		`- formula: ${tap}/${FORMULA_PATH} ${summary.formula}${summary.formulaCommit ? ` (${summary.formulaCommit})` : ""}`,
		`- rendered formula: ${formulaFile}`,
		`- install: brew install ${FORMULA_NAME}`,
		...tarballs.map((file) => `- ${file.name}: ${file.sha256}`),
	];
	if (dryRun) lines.push(`- writes it would send: ${summary.writes.length}`);
	return `${lines.join("\n")}\n`;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
	const options = parseArgs(argv);
	const token = githubToken(env);
	if (!token && !options.dryRun) throw new Error("GITHUB_TOKEN (or GH_TOKEN) must be set to publish");
	const workDir = path.resolve(options.workDir);
	const { files, commit } = await downloadAndVerify({ ...options, workDir });
	const assets = Object.fromEntries(
		PLATFORMS.map((platform) => [platform, files.find((file) => file.name === `phi-${platform}.tar.gz`)]),
	);
	const formula = renderFormula({ version: options.version, repo: options.repo, assets });
	const formulaFile = path.join(workDir, "phi.rb");
	writeFileSync(formulaFile, formula);
	console.error(`Verified ${files.length - 1} files of ${options.releaseId}; rendered ${formulaFile}`);
	for (const file of files) console.error(`  ${file.sha256}  ${file.name} (${statSync(file.path).size} bytes)`);
	const summary = await publishToGithub({ ...options, commit, files, formula, token });
	console.log(summaryMarkdown({ ...options, files, summary, dryRun: options.dryRun, formulaFile }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
	main().catch((error) => {
		console.error(`publish-homebrew: ${error instanceof Error ? error.message : error}`);
		process.exitCode = 1;
	});
}
