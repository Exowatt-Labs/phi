import { mkdir, readFile, rm, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { asRecord, readNumber, readString } from "./json.ts";

/** Publish/import caps, mirrored from the hub's server-side validation. */
export const MAX_BUNDLE_FILES = 200;
export const MAX_BUNDLE_FILE_BYTES = 512 * 1024;
export const MAX_BUNDLE_TOTAL_BYTES = 5 * 1024 * 1024;

/** Marker written next to every materialized version so a store dir is self-describing. */
export const PROVENANCE_FILE = ".phi-hub.json";

/** Top-level directories a bundle may contain (pi resources + the hub-only kinds). */
export const BUNDLE_KINDS = [
	"skills",
	"extensions",
	"prompts",
	"themes",
	"instructions",
	"settings",
	"models",
] as const;

export interface BundleFile {
	path: string;
	content: string;
}

export interface BundleProvenance {
	owner: string;
	slug: string;
	version: number;
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Validate a bundle-relative path before it is ever joined onto a real
 * directory. Anything that could escape the store, collide with git metadata,
 * or smuggle in a Windows drive/UNC path is rejected outright.
 */
export function validateBundleFilePath(path: string): string {
	if (!path || path.trim() !== path) {
		throw new Error(`Invalid bundle path ${JSON.stringify(path)}: must be a trimmed relative path.`);
	}
	if (path.includes("\\")) {
		throw new Error(`Invalid bundle path ${JSON.stringify(path)}: backslashes are not allowed.`);
	}
	if (CONTROL_CHARACTERS.test(path)) {
		throw new Error(`Invalid bundle path ${JSON.stringify(path)}: control characters are not allowed.`);
	}
	if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) {
		throw new Error(`Invalid bundle path ${JSON.stringify(path)}: must be relative.`);
	}

	for (const segment of path.split("/")) {
		if (segment === "" || segment === ".") {
			throw new Error(`Invalid bundle path ${JSON.stringify(path)}: empty or "." path segment.`);
		}
		if (segment === "..") {
			throw new Error(`Invalid bundle path ${JSON.stringify(path)}: ".." escapes the bundle store.`);
		}
		if (segment === ".git") {
			throw new Error(`Invalid bundle path ${JSON.stringify(path)}: git metadata is not allowed.`);
		}
	}
	return path;
}

export function assertBundleWithinCaps(files: BundleFile[]): void {
	if (files.length === 0) {
		throw new Error("Nothing to publish: the bundle has no files.");
	}
	if (files.length > MAX_BUNDLE_FILES) {
		throw new Error(`Too many files: ${files.length} exceeds the ${MAX_BUNDLE_FILES}-file limit.`);
	}
	let total = 0;
	for (const file of files) {
		const bytes = Buffer.byteLength(file.content, "utf-8");
		if (bytes > MAX_BUNDLE_FILE_BYTES) {
			throw new Error(`${file.path} is ${bytes} bytes, over the ${MAX_BUNDLE_FILE_BYTES}-byte per-file limit.`);
		}
		total += bytes;
	}
	if (total > MAX_BUNDLE_TOTAL_BYTES) {
		throw new Error(`Bundle is ${total} bytes, over the ${MAX_BUNDLE_TOTAL_BYTES}-byte per-version limit.`);
	}
}

/** Which of the known bundle kinds the file list actually contains. */
export function detectBundleKinds(paths: string[]): string[] {
	const kinds = new Set<string>();
	for (const path of paths) {
		const top = path.split("/")[0];
		if (top && (BUNDLE_KINDS as readonly string[]).includes(top)) kinds.add(top);
	}
	return [...kinds].sort();
}

/** Write every file into the version dir. Paths are validated before any write. */
export async function materializeBundle(versionDir: string, files: BundleFile[]): Promise<void> {
	for (const file of files) validateBundleFilePath(file.path);
	await mkdir(versionDir, { recursive: true });
	for (const file of files) {
		const target = join(versionDir, file.path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, file.content, "utf-8");
	}
}

export async function writeProvenance(versionDir: string, provenance: BundleProvenance): Promise<void> {
	await mkdir(versionDir, { recursive: true });
	await writeFile(join(versionDir, PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`, "utf-8");
}

export async function readProvenance(versionDir: string): Promise<BundleProvenance | undefined> {
	let raw: string;
	try {
		raw = await readFile(join(versionDir, PROVENANCE_FILE), "utf-8");
	} catch {
		return undefined;
	}
	let record: Record<string, unknown> | undefined;
	try {
		record = asRecord(JSON.parse(raw));
	} catch {
		return undefined;
	}
	const owner = readString(record, "owner");
	const slug = readString(record, "slug");
	const version = readNumber(record, "version");
	if (!owner || !slug || version === undefined) return undefined;
	return { owner, slug, version };
}

export async function removeStoreDir(dir: string): Promise<void> {
	await rm(dir, { recursive: true, force: true });
}
