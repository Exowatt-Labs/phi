/**
 * Router perf switch `params.perf.cellMemo` (docs/research/2026-10-09-router-latency.md): memo of a VERIFIED benchmark-cell
 * marker lookup. Without it every egress builder call re-reads the pinned subset file, re-hashes it (sha256) and re-parses
 * it (1.7 MB for swerebench-local-validated-v1: ~3 ms) — ~95% of the router's per-step blocking time on the SWE path.
 *
 * Safety: the memo key is the raw marker string; an entry is reused only while the subset file's (dev, ino, size, mtime,
 * ctime) stamp is unchanged, otherwise the full check (pinned sha256 + instance lookup) runs again. A refused lookup is
 * never cached (it throws before an entry is written). Process-local; one memo per installed router.
 */
import { statSync } from "node:fs";

export interface CellMemo {
  readonly kind: "cell-memo";
  hits: number;
  misses: number;
  readonly entries: Map<string, { readonly stamp: string; readonly value: unknown }>;
}

export function createCellMemo(): CellMemo {
  return { kind: "cell-memo", hits: 0, misses: 0, entries: new Map() };
}

function stampOf(file: string): string | null {
  try {
    const s = statSync(file, { bigint: true });
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return null;
  }
}

/** `compute()` when no memo, the file cannot be stat'ed, or its stamp changed; otherwise the verified value for `key`. */
export function memoizedCell<T>(memo: CellMemo | undefined, key: string, file: string, compute: () => T): T {
  if (memo === undefined) return compute();
  const stamp = stampOf(file);
  if (stamp === null) return compute();
  const hit = memo.entries.get(key);
  if (hit !== undefined && hit.stamp === stamp) {
    memo.hits += 1;
    return hit.value as T;
  }
  const value = compute();
  memo.misses += 1;
  memo.entries.set(key, { stamp, value });
  return value;
}
