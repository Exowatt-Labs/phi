import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	archiveUrl,
	assetUrl,
	downloadAndVerify,
	parseArgs,
	publishToGithub,
	releaseBody,
	renderFormula,
	sha256sumsText,
} from "./publish-homebrew.mjs";

const VERSION = "1.4.0-exo.54";
const RELEASE_ID = "1.4.0-exo.54+427b8c3bbd6e.r20261219051032.451";
const COMMIT = "427b8c3bbd6e119c6061d20e8fac25b942d68e48";
const TAG = `lkg/phi/v${VERSION}`;
const sha = (char) => char.repeat(64);
const ASSETS = {
	"darwin-arm64": { sha256: sha("a") },
	"darwin-x64": { sha256: sha("b") },
	"linux-x64": { sha256: sha("c") },
	"linux-arm64": { sha256: sha("d") },
};
const BASE = `https://github.com/Exowatt-Labs/phi/releases/download/${TAG}`;

const EXPECTED_FORMULA = `# frozen_string_literal: true

# Written by Exowatt-Labs/phi scripts/publish-homebrew.mjs on every LKG promotion. Do not edit.
class Phi < Formula
  desc "Exowatt's coding agent, a fork of pi"
  homepage "https://github.com/Exowatt-Labs/phi"
  version "1.4.0-exo.54"
  license "MIT"

  livecheck do
    skip "Published by the phi LKG promotion"
  end

  on_macos do
    on_arm do
      url "${BASE}/phi-darwin-arm64.tar.gz"
      sha256 "${sha("a")}"
    end
    on_intel do
      url "${BASE}/phi-darwin-x64.tar.gz"
      sha256 "${sha("b")}"
    end
  end
  on_linux do
    on_arm do
      url "${BASE}/phi-linux-arm64.tar.gz"
      sha256 "${sha("d")}"
    end
    on_intel do
      url "${BASE}/phi-linux-x64.tar.gz"
      sha256 "${sha("c")}"
    end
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

test("renderFormula renders the contract's formula exactly", () => {
	assert.equal(renderFormula({ version: VERSION, repo: "Exowatt-Labs/phi", assets: ASSETS }), EXPECTED_FORMULA);
});

test("renderFormula puts each url and sha in its on_macos/on_linux + on_arm/on_intel block", () => {
	const formula = renderFormula({ version: VERSION, assets: ASSETS });
	const section = (start, end) => formula.slice(formula.indexOf(start), formula.indexOf(end));
	const mac = section("  on_macos do", "  on_linux do");
	const linux = section("  on_linux do", "  def install");
	const arm = (text) => text.slice(text.indexOf("on_arm do"), text.indexOf("on_intel do"));
	const intel = (text) => text.slice(text.indexOf("on_intel do"));
	assert.match(arm(mac), /phi-darwin-arm64\.tar\.gz"\n\s+sha256 "a{64}"/);
	assert.match(intel(mac), /phi-darwin-x64\.tar\.gz"\n\s+sha256 "b{64}"/);
	assert.match(arm(linux), /phi-linux-arm64\.tar\.gz"\n\s+sha256 "d{64}"/);
	assert.match(intel(linux), /phi-linux-x64\.tar\.gz"\n\s+sha256 "c{64}"/);
	assert.equal(formula.match(/^\s+url "/gm).length, 4);
	assert.equal(formula.match(/^\s+sha256 "/gm).length, 4);
	// Ruby structure: every do/def/class opens a block that an `end` closes.
	const opens = formula.match(/(\bdo$|^\s*def |^class )/gm).length;
	const ends = formula.match(/^\s*end$/gm).length;
	assert.equal(opens, ends);
	const ruby = spawnSync("ruby", ["-c"], { input: formula, encoding: "utf8" });
	if (!ruby.error) assert.equal(ruby.status, 0, ruby.stderr);
});

test("renderFormula refuses a missing or malformed sha256 and a bad version", () => {
	assert.throws(() => renderFormula({ version: VERSION, assets: { ...ASSETS, "linux-arm64": undefined } }), /linux-arm64/);
	assert.throws(() => renderFormula({ version: VERSION, assets: { ...ASSETS, "darwin-x64": { sha256: "xyz" } } }), /darwin-x64/);
	assert.throws(() => renderFormula({ version: "v1", assets: ASSETS }), /version/);
});

test("assetUrl and archiveUrl", () => {
	assert.equal(assetUrl({ version: VERSION, asset: "versions.json" }), `${BASE}/versions.json`);
	assert.equal(
		archiveUrl({ feedUrl: "https://forca.apps.exowatt.com/", releaseId: RELEASE_ID, file: "versions.json" }),
		"https://forca.apps.exowatt.com/archive/phi/1.4.0-exo.54%2B427b8c3bbd6e.r20261219051032.451/downloads/versions.json",
	);
});

test("sha256sumsText matches sha256sum output", () => {
	assert.equal(
		sha256sumsText([
			{ name: "phi-darwin-arm64.tar.gz", sha256: sha("a") },
			{ name: "versions.json", sha256: sha("e") },
		]),
		`${sha("a")}  phi-darwin-arm64.tar.gz\n${sha("e")}  versions.json\n`,
	);
	assert.throws(() => sha256sumsText([{ name: "x", sha256: "ABC" }]), /bad sha256/);
});

test("releaseBody is plain and carries the install commands", () => {
	const body = releaseBody({ version: VERSION, feedUrl: "https://forca.apps.exowatt.com" });
	assert.match(body, /brew install exowatt-labs\/exowatt\/phi/);
	assert.match(body, /brew upgrade exowatt-labs\/exowatt\/phi/);
	assert.match(body, /curl -fsSL https:\/\/forca\.apps\.exowatt\.com\/downloads\/phi-install\.sh \| sh/);
	assert.doesNotMatch(body, /\u2014|\*\*/);
});

test("parseArgs: defaults, overrides and errors", () => {
	assert.deepEqual(parseArgs(["--version", VERSION, "--release-id", RELEASE_ID]), {
		version: VERSION,
		releaseId: RELEASE_ID,
		feedUrl: "https://forca.apps.exowatt.com",
		repo: "Exowatt-Labs/phi",
		tap: "Exowatt-Labs/homebrew-exowatt",
		workDir: "dist/homebrew",
		dryRun: false,
	});
	const custom = parseArgs([
		"--dry-run",
		"--version",
		VERSION,
		"--release-id",
		RELEASE_ID,
		"--feed-url",
		"http://stub:8080",
		"--repo",
		"me/phi",
		"--tap",
		"me/homebrew-x",
		"--work-dir",
		"/w",
	]);
	assert.equal(custom.dryRun, true);
	assert.equal(custom.feedUrl, "http://stub:8080");
	assert.equal(custom.repo, "me/phi");
	assert.equal(custom.tap, "me/homebrew-x");
	assert.equal(custom.workDir, "/w");
	assert.throws(() => parseArgs(["--release-id", RELEASE_ID]), /--version is required/);
	assert.throws(() => parseArgs(["--version", VERSION]), /--release-id is required/);
	assert.throws(() => parseArgs(["--version", VERSION, "--release-id", "1.4.0-exo.53+abc"]), /not a build of/);
	assert.throws(() => parseArgs(["--version", VERSION, "--release-id"]), /requires a value/);
	assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
	assert.throws(() => parseArgs(["--version", VERSION, "--release-id", RELEASE_ID, "--repo", "nope"]), /OWNER\/NAME/);
});

// ---------------------------------------------------------------------------------------------
// The GitHub flow against a mocked fetch.

function fakeFiles(dir) {
	const files = [];
	for (const [name, text] of [
		["phi-darwin-arm64.tar.gz", "darwin-arm64"],
		["versions.json", "{}\n"],
		["SHA256SUMS", "sums\n"],
	]) {
		const file = join(dir, name);
		writeFileSync(file, text);
		files.push({
			name,
			path: file,
			size: Buffer.byteLength(text),
			sha256: createHash("sha256").update(text).digest("hex"),
			contentType: name.endsWith(".gz") ? "application/gzip" : name.endsWith(".json") ? "application/json" : "text/plain",
		});
	}
	return files;
}

const json = (status, value) =>
	new Response(value === undefined ? null : JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});

/** A tiny GitHub: routes keyed by "METHOD path" (path without host); records every call. */
function mockGithub({ tagExists = true, release, assets = [], formula } = {}) {
	const calls = [];
	const state = { release, assets: [...assets], formula, nextAssetId: 100 };
	const fetchImpl = async (url, init = {}) => {
		const method = init.method ?? "GET";
		const { pathname, search, host } = new URL(url);
		const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
		calls.push({ method, host, path: pathname + search, body, headers: init.headers });
		const route = `${method} ${pathname}`;
		if (route === `GET /repos/Exowatt-Labs/phi/git/ref/tags/${TAG}`) {
			return tagExists ? json(200, { object: { sha: "f".repeat(40), type: "tag" } }) : json(404, { message: "Not Found" });
		}
		if (route === `GET /repos/Exowatt-Labs/phi/git/tags/${"f".repeat(40)}`) return json(200, { object: { sha: COMMIT } });
		if (route === `GET /repos/Exowatt-Labs/phi/releases/tags/${TAG}`) {
			return state.release ? json(200, state.release) : json(404, { message: "Not Found" });
		}
		if (route === "POST /repos/Exowatt-Labs/phi/releases") {
			state.release = { id: 7, html_url: "https://github.com/r/7", ...body };
			return json(201, state.release);
		}
		if (route === "GET /repos/Exowatt-Labs/phi/releases/7/assets") return json(200, state.assets);
		if (route === "PATCH /repos/Exowatt-Labs/phi/releases/7") return json(200, { ...state.release, ...body });
		const deleteMatch = pathname.match(/^\/repos\/Exowatt-Labs\/phi\/releases\/assets\/(\d+)$/);
		if (method === "DELETE" && deleteMatch) {
			state.assets = state.assets.filter((asset) => asset.id !== Number(deleteMatch[1]));
			return new Response(null, { status: 204 });
		}
		if (host === "uploads.github.com" && route === "POST /repos/Exowatt-Labs/phi/releases/7/assets") {
			const name = new URL(url).searchParams.get("name");
			const asset = { id: state.nextAssetId++, name, size: init.body.length, state: "uploaded" };
			state.assets.push(asset);
			return json(201, asset);
		}
		if (route === "GET /repos/Exowatt-Labs/homebrew-exowatt/contents/Formula/phi.rb") {
			return state.formula === undefined
				? json(404, { message: "Not Found" })
				: json(200, { sha: "oldsha", content: Buffer.from(state.formula).toString("base64").replace(/(.{60})/g, "$1\n") });
		}
		if (route === "PUT /repos/Exowatt-Labs/homebrew-exowatt/contents/Formula/phi.rb") {
			state.formula = Buffer.from(body.content, "base64").toString("utf8");
			return json(200, { commit: { sha: "c0ffee" } });
		}
		return json(500, { message: `unmocked ${route}` });
	};
	return { fetchImpl, calls, state };
}

function run(mock, files, overrides = {}) {
	return publishToGithub({
		version: VERSION,
		commit: COMMIT,
		files,
		formula: "FORMULA\n",
		token: "t0ken",
		fetchImpl: mock.fetchImpl,
		attempts: 1,
		retryDelayMs: 0,
		log: () => {},
		...overrides,
	});
}

function tempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), "phi-homebrew-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("publish: a missing release is created with make_latest false, assets uploaded, formula written, then latest", async (t) => {
	const files = fakeFiles(tempDir(t));
	const mock = mockGithub();
	const summary = await run(mock, files);

	const create = mock.calls.find((call) => call.method === "POST" && call.path === "/repos/Exowatt-Labs/phi/releases");
	assert.equal(create.body.make_latest, "false");
	assert.equal(create.body.tag_name, TAG);
	assert.equal(create.body.name, `phi ${VERSION}`);
	assert.equal(create.body.draft, false);
	assert.equal(create.headers.authorization, "Bearer t0ken");

	const uploads = mock.calls.filter((call) => call.host === "uploads.github.com");
	assert.deepEqual(
		uploads.map((call) => call.path),
		files.map((file) => `/repos/Exowatt-Labs/phi/releases/7/assets?name=${file.name}`),
	);
	assert.equal(uploads[0].headers["content-type"], "application/gzip");
	assert.equal(uploads[2].headers["content-type"], "text/plain");
	assert.deepEqual(summary.assets.uploaded, files.map((file) => file.name));

	const putIndex = mock.calls.findIndex((call) => call.method === "PUT");
	const latestIndex = mock.calls.findIndex((call) => call.method === "PATCH" && call.body?.make_latest === "true");
	assert.ok(putIndex > 0, "formula written");
	assert.ok(latestIndex > putIndex, "make_latest true only after the formula write");
	assert.equal(latestIndex, mock.calls.length - 1);
	assert.equal(mock.calls[putIndex].body.sha, undefined);
	assert.equal(mock.state.formula, "FORMULA\n");
	assert.equal(summary.formula, "created");
	assert.equal(summary.release, "created");
});

test("publish: same-size assets are kept, different ones deleted and re-uploaded, identical formula not rewritten", async (t) => {
	const files = fakeFiles(tempDir(t));
	const [tarball, versions, sums] = files;
	const mock = mockGithub({
		release: { id: 7, name: `phi ${VERSION}`, body: releaseBody({ version: VERSION }), draft: false, prerelease: false },
		assets: [
			{ id: 1, name: tarball.name, size: tarball.size, state: "uploaded" },
			{ id: 2, name: versions.name, size: versions.size + 5, state: "uploaded" },
			{ id: 3, name: sums.name, size: sums.size, state: "uploaded", digest: `sha256:${sha("0")}` },
		],
		formula: "FORMULA\n",
	});
	const summary = await run(mock, files);

	assert.equal(summary.release, "reused");
	assert.deepEqual(summary.assets.kept, [tarball.name]);
	assert.deepEqual(summary.assets.replaced, [versions.name, sums.name]);
	assert.ok(!mock.calls.some((call) => call.method === "POST" && call.path === "/repos/Exowatt-Labs/phi/releases"));
	const deletes = mock.calls.filter((call) => call.method === "DELETE").map((call) => call.path);
	assert.deepEqual(deletes, ["/repos/Exowatt-Labs/phi/releases/assets/2", "/repos/Exowatt-Labs/phi/releases/assets/3"]);
	const uploads = mock.calls.filter((call) => call.host === "uploads.github.com").map((call) => call.path);
	assert.deepEqual(uploads, [
		`/repos/Exowatt-Labs/phi/releases/7/assets?name=${versions.name}`,
		`/repos/Exowatt-Labs/phi/releases/7/assets?name=${sums.name}`,
	]);
	assert.ok(!mock.calls.some((call) => call.method === "PUT"), "identical formula: no PUT");
	assert.equal(summary.formula, "unchanged");
	const last = mock.calls.at(-1);
	assert.equal(last.method, "PATCH");
	assert.deepEqual(last.body, { make_latest: "true" });
});

test("publish: a changed formula is updated with the current blob sha", async (t) => {
	const mock = mockGithub({
		release: { id: 7, name: `phi ${VERSION}`, body: releaseBody({ version: VERSION }), draft: false, prerelease: false },
		formula: "OLD\n",
	});
	const summary = await run(mock, fakeFiles(tempDir(t)));
	const put = mock.calls.find((call) => call.method === "PUT");
	assert.equal(put.body.sha, "oldsha");
	assert.equal(put.body.message, `phi ${VERSION}`);
	assert.equal(summary.formula, "updated");
	assert.equal(summary.formulaCommit, "c0ffee");
});

test("publish: refuses when the tag is missing on GitHub, before any write", async (t) => {
	const mock = mockGithub({ tagExists: false });
	await assert.rejects(run(mock, fakeFiles(tempDir(t))), /tag lkg\/phi\/v1\.4\.0-exo\.54 does not exist/);
	assert.ok(mock.calls.every((call) => call.method === "GET"));
});

test("publish: refuses when the tag points at another commit", async (t) => {
	const mock = mockGithub();
	await assert.rejects(run(mock, fakeFiles(tempDir(t)), { commit: "1".repeat(40) }), /points at 427b8c3/);
	assert.ok(mock.calls.every((call) => call.method === "GET"));
});

test("publish: refuses without a token unless dry run", async (t) => {
	const mock = mockGithub();
	await assert.rejects(run(mock, fakeFiles(tempDir(t)), { token: undefined }), /GITHUB_TOKEN/);
	assert.equal(mock.calls.length, 0);
});

test("publish --dry-run reads anonymously and sends no writes", async (t) => {
	const files = fakeFiles(tempDir(t));
	const mock = mockGithub();
	const summary = await run(mock, files, { token: undefined, dryRun: true });
	assert.ok(mock.calls.every((call) => call.method === "GET"));
	assert.ok(mock.calls.every((call) => call.headers.authorization === undefined));
	const planned = summary.writes.map((write) => `${write.method} ${new URL(write.url).pathname}`);
	assert.deepEqual(planned, [
		"POST /repos/Exowatt-Labs/phi/releases",
		...files.map(() => "POST /repos/Exowatt-Labs/phi/releases/NEW_RELEASE_ID/assets"),
		"PUT /repos/Exowatt-Labs/homebrew-exowatt/contents/Formula/phi.rb",
		"PATCH /repos/Exowatt-Labs/phi/releases/NEW_RELEASE_ID",
	]);
	assert.equal(summary.writes[0].body.make_latest, "false");
	assert.equal(summary.writes.at(-1).body.make_latest, "true");
});

// ---------------------------------------------------------------------------------------------
// Download + verify against a mocked feed with real (tiny) tarballs.

function mockFeed(t, { tarballReleaseId = RELEASE_ID, bindTag = true, corrupt } = {}) {
	const dir = tempDir(t);
	const bytes = {};
	for (const platform of ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]) {
		const stage = join(dir, platform);
		mkdirSync(join(stage, "phi"), { recursive: true });
		writeFileSync(join(stage, "phi", "phi"), "#!/bin/sh\n");
		writeFileSync(
			join(stage, "phi", "phi-version.json"),
			JSON.stringify({ version: VERSION, releaseId: tarballReleaseId, commit: COMMIT }),
		);
		const tarball = join(dir, `phi-${platform}.tar.gz`);
		const result = spawnSync("tar", ["-czf", tarball, "-C", stage, "phi"]);
		assert.equal(result.status, 0);
		bytes[`phi-${platform}.tar.gz`] = readFileSync(tarball);
	}
	bytes["versions.json"] = Buffer.from(
		JSON.stringify({ schemaVersion: 1, channel: "main", latest: { version: VERSION, releaseId: RELEASE_ID, commit: COMMIT } }),
	);
	const artifacts = Object.fromEntries(
		Object.entries(bytes).map(([name, data]) => [
			`downloads/${name}`,
			{ name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") },
		]),
	);
	if (corrupt) artifacts[`downloads/${corrupt}`].sha256 = sha("0");
	const catalog = {
		releases: { phi: { [RELEASE_ID]: { version: VERSION, commit: COMMIT, status: "lkg", artifacts } } },
		tags: bindTag ? { [TAG]: { product: "phi", release_id: RELEASE_ID } } : {},
	};
	const fetchImpl = async (url) => {
		const name = url.split("/").pop();
		assert.ok(url.startsWith(archiveUrl({ releaseId: RELEASE_ID, file: "" })), url);
		return bytes[name] ? new Response(bytes[name]) : new Response("nope", { status: 404 });
	};
	return { catalog, fetchImpl, workDir: join(dir, "work") };
}

test("downloadAndVerify downloads, verifies and writes SHA256SUMS", async (t) => {
	const feed = mockFeed(t);
	const { files, commit } = await downloadAndVerify({
		version: VERSION,
		releaseId: RELEASE_ID,
		workDir: feed.workDir,
		catalog: feed.catalog,
		fetchImpl: feed.fetchImpl,
		attempts: 1,
		log: () => {},
	});
	assert.equal(commit, COMMIT);
	assert.deepEqual(
		files.map((file) => file.name),
		["phi-darwin-arm64.tar.gz", "phi-darwin-x64.tar.gz", "phi-linux-x64.tar.gz", "phi-linux-arm64.tar.gz", "versions.json", "SHA256SUMS"],
	);
	const sums = readFileSync(join(feed.workDir, "SHA256SUMS"), "utf8");
	assert.equal(sums.trim().split("\n").length, 5);
	for (const file of files.slice(0, 5)) assert.ok(sums.includes(`${file.sha256}  ${file.name}\n`));
	const check = spawnSync("shasum", ["-a", "256", "-c", "SHA256SUMS"], { cwd: feed.workDir, encoding: "utf8" });
	if (!check.error) assert.equal(check.status, 0, check.stdout + check.stderr);
});

test("downloadAndVerify refuses a sha256 mismatch, a wrong embedded release, and an unpromoted tag", async (t) => {
	const options = (feed) => ({
		version: VERSION,
		releaseId: RELEASE_ID,
		workDir: feed.workDir,
		catalog: feed.catalog,
		fetchImpl: feed.fetchImpl,
		attempts: 1,
		log: () => {},
	});
	const corrupt = mockFeed(t, { corrupt: "phi-linux-x64.tar.gz" });
	await assert.rejects(downloadAndVerify(options(corrupt)), /phi-linux-x64\.tar\.gz: sha256/);
	const wrong = mockFeed(t, { tarballReleaseId: "1.4.0-exo.54+000000000000.r1.1" });
	await assert.rejects(downloadAndVerify(options(wrong)), /carries 1\.4\.0-exo\.54 1\.4\.0-exo\.54\+000000000000/);
	const unbound = mockFeed(t, { bindTag: false });
	await assert.rejects(downloadAndVerify(options(unbound)), /has not promoted/);
	const warnings = [];
	await downloadAndVerify({ ...options(unbound), dryRun: true, log: (line) => warnings.push(line) });
	assert.ok(warnings.some((line) => line.startsWith("warning:")));
});
