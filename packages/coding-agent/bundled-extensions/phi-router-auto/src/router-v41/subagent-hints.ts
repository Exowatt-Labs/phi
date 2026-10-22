/**
 * Router v7 sub-agent hints from AGENTS.md preference blocks (docs/spec/router-v7.md §v7.8.3: "preference blocks in
 * AGENTS.md files … are never pins: a preference-block ref is a hint"). Reads the `## Subagent dispatch preferences`
 * block the dispatch skill documents (`- \`key\`: \`value\`` lines). Nothing here is a pin and nothing is required:
 * a missing file or block is no hint. Pure except `loadHintFiles`.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface PreferenceHints {
  /** `swarm_default_model`: the hint for an unnamed implement / explore brief. */
  readonly swarmDefaultModel: string | null;
  /** `swarm_review_gate: model:<ref>`: the hint for an unnamed review / verify brief. */
  readonly reviewGateModel: string | null;
  /** `main_thread_tiers` (`plan=<ref>, work=<ref>, quick=<ref>`): main-thread hints, never read for briefs. */
  readonly mainThreadTiers: Readonly<Record<string, string>> | null;
  /** Files whose block contributed (later files override earlier keys). */
  readonly sources: readonly string[];
}
export const NO_PREFERENCE_HINTS: PreferenceHints = Object.freeze({ swarmDefaultModel: null, reviewGateModel: null, mainThreadTiers: null, sources: Object.freeze([]) as readonly string[] });

const HEADING = /^#{1,6}\s+subagent dispatch preferences\s*$/i;
const KV = /^\s*[-*]\s*`?([a-z_]+)`?\s*:\s*`?([^`]*?)`?\s*$/i;
const REF = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:-]+)?(?:[:@][a-z]+)?$/;

/** The preference block of one AGENTS.md text (keys outside the block are ignored). */
export function parsePreferenceBlock(markdown: string, source: string): PreferenceHints {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => HEADING.test(l));
  if (start < 0) return { ...NO_PREFERENCE_HINTS, sources: [] };
  let swarm: string | null = null, gate: string | null = null, tiers: Record<string, string> | null = null;
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(l)) break;
    const kv = KV.exec(l);
    if (kv === null) continue;
    const [key, value] = [kv[1]!.toLowerCase(), kv[2]!.trim()];
    if (key === "swarm_default_model" && REF.test(value)) swarm = value;
    else if (key === "swarm_review_gate") { const m = /^model:(.+)$/.exec(value); gate = m !== null && REF.test(m[1]!.trim()) ? m[1]!.trim() : null; }
    else if (key === "main_thread_tiers") {
      const t: Record<string, string> = {};
      for (const part of value.split(",")) { const p = /^\s*([a-z]+)\s*=\s*(\S+)\s*$/i.exec(part); if (p !== null && REF.test(p[2]!)) t[p[1]!.toLowerCase()] = p[2]!; }
      tiers = Object.keys(t).length > 0 ? t : null;
    }
  }
  return Object.freeze({ swarmDefaultModel: swarm, reviewGateModel: gate, mainThreadTiers: tiers === null ? null : Object.freeze(tiers), sources: Object.freeze([source]) });
}

/** Later hints override earlier keys (global ~/.pi/agent/AGENTS.md first, then the project's). */
export function mergeHints(list: readonly PreferenceHints[]): PreferenceHints {
  let out: PreferenceHints = NO_PREFERENCE_HINTS;
  for (const h of list) {
    if (h.sources.length === 0) continue;
    out = Object.freeze({
      swarmDefaultModel: h.swarmDefaultModel ?? out.swarmDefaultModel, reviewGateModel: h.reviewGateModel ?? out.reviewGateModel,
      mainThreadTiers: h.mainThreadTiers ?? out.mainThreadTiers, sources: Object.freeze([...out.sources, ...h.sources]),
    });
  }
  return out;
}

/** params.v7.subagents.hintFiles read in order (`~` = home, relative = cwd); unreadable files are skipped and listed. */
export function loadHintFiles(paths: readonly string[], at: { readonly cwd: string; readonly home?: string }): { readonly hints: PreferenceHints; readonly unreadable: readonly string[] } {
  const home = at.home ?? homedir();
  const unreadable: string[] = [];
  const list = paths.map((p) => {
    const abs = p.startsWith("~/") ? join(home, p.slice(2)) : isAbsolute(p) ? p : join(at.cwd, p);
    try { return parsePreferenceBlock(readFileSync(abs, "utf8"), p); } catch { unreadable.push(p); return NO_PREFERENCE_HINTS; }
  });
  return { hints: mergeHints(list), unreadable: Object.freeze(unreadable) };
}
