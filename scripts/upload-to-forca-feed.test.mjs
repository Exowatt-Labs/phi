import assert from "node:assert/strict";
import test from "node:test";

import { archiveBaseUrl, buildFinalizePayload, buildPromotionPayload, parseArgs, run } from "./upload-to-forca-feed.mjs";

test("preserves the legacy target/files upload shape", () => {
	assert.deepEqual(parseArgs(["node", "upload-to-forca-feed.mjs", "--target", "downloads", "one.tar.gz"]), {
		mode: "upload",
		baseUrl: "https://forca.apps.exowatt.com",
		target: "downloads",
		files: ["one.tar.gz"],
		aliases: [],
		metadata: null,
	});
});

test("parses candidate metadata and repeated aliases", () => {
	const args = parseArgs([
		"node",
		"upload-to-forca-feed.mjs",
		"--target",
		"downloads",
		"--product",
		"phi",
		"--release-id",
		"0.83.0+abcdef123456",
		"--version",
		"0.83.0",
		"--commit",
		"abcdef1234567890",
		"--status",
		"candidate",
		"--tag",
		"v0.83.0",
		"--published-at",
		"2026-08-14T12:00:00.000Z",
		"--alias",
		"candidate-arm64.tar.gz=phi-darwin-arm64.tar.gz",
		"--alias",
		"candidate-x64.tar.gz=phi-darwin-x64.tar.gz",
		"arm64.tar.gz",
		"x64.tar.gz",
	]);

	assert.deepEqual(args.metadata, {
		product: "phi",
		release_id: "0.83.0+abcdef123456",
		version: "0.83.0",
		commit: "abcdef1234567890",
		status: "candidate",
		tag: "v0.83.0",
		published_at: "2026-08-14T12:00:00.000Z",
		aliases: {
			"candidate-arm64.tar.gz": "phi-darwin-arm64.tar.gz",
			"candidate-x64.tar.gz": "phi-darwin-x64.tar.gz",
		},
	});
	assert.deepEqual(buildFinalizePayload([{ name: "arm64.tar.gz", sha256: "hash" }], args.metadata), {
		product: "phi",
		release_id: "0.83.0+abcdef123456",
		version: "0.83.0",
		commit: "abcdef1234567890",
		status: "candidate",
		tag: "v0.83.0",
		published_at: "2026-08-14T12:00:00.000Z",
		aliases: {
			"candidate-arm64.tar.gz": "phi-darwin-arm64.tar.gz",
			"candidate-x64.tar.gz": "phi-darwin-x64.tar.gz",
		},
		files: [{ name: "arm64.tar.gz", sha256: "hash" }],
	});
});

test("builds an LKG promotion payload with aliases on the downloads mapping", () => {
	const args = parseArgs([
		"node",
		"upload-to-forca-feed.mjs",
		"--promote-lkg",
		"--product",
		"phi",
		"--release-id",
		"0.83.0+abcdef123456",
		"--tag",
		"lkg/phi/v0.83.0",
		"--mapping",
		"downloads:downloads",
		"--alias",
		"candidate-arm64.tar.gz=phi-darwin-arm64.tar.gz",
	]);

	assert.deepEqual(buildPromotionPayload(args), {
		tag: "lkg/phi/v0.83.0",
		mappings: [
			{
				source_target: "downloads",
				destination_target: "downloads",
				aliases: { "candidate-arm64.tar.gz": "phi-darwin-arm64.tar.gz" },
			},
		],
	});
});

test("rejects incomplete metadata and unsafe promotion shapes", () => {
	assert.throws(
		() =>
			parseArgs(["node", "upload-to-forca-feed.mjs", "--target", "downloads", "--status", "candidate", "candidate.tar.gz"]),
		/Metadata upload requires/,
	);
	assert.throws(
		() =>
			parseArgs(["node", "upload-to-forca-feed.mjs", "--promote-lkg", "--product", "phi", "--release-id", "release", "--tag", "lkg/phi/v0.83.0"]),
		/at least one --mapping/,
	);
	assert.throws(
		() =>
			parseArgs([
				"node",
				"upload-to-forca-feed.mjs",
				"--promote-lkg",
				"--product",
				"phi",
				"--release-id",
				"release",
				"--tag",
				"lkg/phi/v0.83.0",
				"--mapping",
				"downloads:downloads",
				"ignored.tar.gz",
			]),
		/Files cannot be used/,
	);
});

test("candidate archive URLs include the archived downloads target", () => {
	assert.equal(
		`${archiveBaseUrl("https://feed.example/", "phi", "0.83.0+abcdef123456")}/downloads/phi-install.sh`,
		"https://feed.example/archive/phi/0.83.0+abcdef123456/downloads/phi-install.sh",
	);
});

test("upload tokens are redacted from request failures", async () => {
	const token = "super-secret-token";
	const previousFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(token, { status: 401 });
	try {
		await assert.rejects(
			run(
				[
					"node",
					"upload-to-forca-feed.mjs",
					"--promote-lkg",
					"--product",
					"phi",
					"--release-id",
					"0.83.0+abcdef123456",
					"--tag",
					"lkg/phi/v0.83.0",
					"--mapping",
					"downloads:downloads",
				],
				{ FORCA_FEED_UPLOAD_TOKEN: token },
			),
			(error) => error instanceof Error && !error.message.includes(token) && error.message.includes("[redacted]"),
		);
	} finally {
		globalThis.fetch = previousFetch;
	}
});
