/**
 * Load the router v6 wide-types data files (wide-types.ts) from disk. Paths are repo-relative; the repo root defaults
 * to this checkout (two levels above this file). Used by the arm builder, the extension (session start, fail closed)
 * and the offline recognition scorer.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { WIDE_FILE_KEYS, WIDE_TYPES_DEFAULT_FILES, buildWideTypesBundle, parseWideTypesParams, type WideFileKey, type WideTypesBundle, type WideTypesParams } from "./wide-types.ts";

export const REPO_ROOT_URL = new URL("../../", import.meta.url);

export function readRepoJson(path: string, root: URL = REPO_ROOT_URL): unknown {
  if (path.startsWith("/") || path.split("/").includes("..")) throw new Error(`wide-types: path must be repo-relative without '..': ${path}`);
  return JSON.parse(readFileSync(fileURLToPath(new URL(path, root)), "utf8"));
}

/** Bundle from the given repo-relative paths (default: the shipped v1 files). */
export function loadWideTypesBundle(paths: Readonly<Record<WideFileKey, string>> = WIDE_TYPES_DEFAULT_FILES, root: URL = REPO_ROOT_URL): WideTypesBundle {
  return buildWideTypesBundle(Object.fromEntries(WIDE_FILE_KEYS.map((k) => [k, readRepoJson(paths[k], root)])) as Record<WideFileKey, unknown>);
}

/** params.v6.wideTypes raw → (bundle loaded from the paths it names, validated params). Throws on any mismatch. */
export function loadWideTypes(raw: unknown, root: URL = REPO_ROOT_URL): { readonly bundle: WideTypesBundle; readonly params: WideTypesParams } {
  const files = (raw as { files?: Record<string, { path?: unknown }> } | null)?.files;
  if (files === undefined || files === null) throw new Error("params.v6.wideTypes.files missing");
  const paths = Object.fromEntries(WIDE_FILE_KEYS.map((k) => {
    const p = files[k]?.path;
    if (typeof p !== "string") throw new Error(`params.v6.wideTypes.files.${k}.path missing`);
    return [k, p];
  })) as Record<WideFileKey, string>;
  const pref = files.preferences?.path;
  const bundle = typeof pref === "string"
    ? buildWideTypesBundle({ ...Object.fromEntries(WIDE_FILE_KEYS.map((k) => [k, readRepoJson(paths[k], root)])) as Record<WideFileKey, unknown>, preferences: readRepoJson(pref, root) })
    : loadWideTypesBundle(paths, root);
  return { bundle, params: parseWideTypesParams(raw, bundle) };
}
