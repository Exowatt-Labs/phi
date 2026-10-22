/**
 * Deterministic digests over canonical JSON. Used to bind context, catalogue,
 * action tables, and decisions (SPEC §7, §8, §10, §16).
 */
import { createHash } from "node:crypto";
import type { Digest } from "./core.ts";

/**
 * Canonical JSON: object keys sorted recursively, arrays in order, no whitespace.
 * `undefined` object members are omitted; `undefined` array members become null
 * (matching JSON.stringify). Non-finite numbers, bigint, and non-plain objects
 * throw — they have no stable JSON form and must not silently collide.
 */
export function canonicalJson(value: unknown): string {
  return stringify(value);
}

function stringify(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: non-finite number ${value}`);
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      throw new TypeError("canonicalJson: bigint has no canonical JSON form");
    case "undefined":
      return "null";
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => stringify(v)).join(",")}]`;
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("canonicalJson: non-plain objects have no canonical JSON form");
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${stringify(obj[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Digest of the canonical JSON form of a value. */
export function digestOf(value: unknown): Digest {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}

/** Digest of raw bytes/text, for original request bodies and artifacts (SPEC §8). */
export function digestBytes(input: string | Uint8Array): Digest {
  return `sha256:${sha256Hex(input)}`;
}

export function isDigest(value: unknown): value is Digest {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}
