/**
 * OWNER: decision-log builder. Router v4.1 decision log (design v4.1 §4; SPEC §16, §21, §34.8).
 * Reuse: `canonicalJson` (src/contracts/digest.ts) and the JsonlFileSink file discipline (src/observe/sink.ts:
 * lazy mkdir 0700, append canonical JSON + "\n", mode 0600); validate each row with `parseDecisionLogRecord`
 * (parse.ts) before it is written. Jev provenance comes from `JevCallResult.provenance` (src/layers/jev/client.ts);
 * cost from `JEV_USD_PER_INPUT_TOKEN`. Served identity is never copied from applied/proposed.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { known, unknown, type Evidence } from "../contracts/core.ts";
import { canonicalJson, digestOf } from "../contracts/digest.ts";
import { resolveJevApiKey } from "../layers/jev/api-key.ts";
import { openAIKeyLiterals } from "../layers/openai/api-key.ts";
import { JEV_API_KEY_ENV, JEV_USD_PER_INPUT_TOKEN, type JevCallResult } from "../layers/jev/client.ts";
import { takeEgressRefusalCode } from "../layers/jev/egress-error.ts";
import { parseDecisionLogRecord, RouterV41ContractError } from "./parse.ts";
import { GATE_CHECK_IDS, type DecisionLogRecord, type GateCheckId, type JevCallLog } from "./types.ts";

export interface DecisionLogWriter {
  readonly path: string;
  /**
   * Validates (fail closed: an invalid row throws and nothing is written) then appends one JSONL row. `shadowExtra`:
   * shadow-mode labels for row.shadow, read only by the shadow writer wrapper (ignored here).
   */
  append(record: DecisionLogRecord, shadowExtra?: Readonly<Record<string, unknown>>): Promise<void>;
}

/** Secret shapes that must never reach disk: the live Jev key value, and bearer/auth header text. */
function assertNoSecrets(line: string): void {
  const key = resolveJevApiKey();
  if (openAIKeyLiterals().some((lit) => line.includes(lit) || line.includes(JSON.stringify(lit).slice(1, -1))) || (key !== undefined && key.length >= 8 && line.includes(key)) || /bearer\s+\S/i.test(line) || new RegExp(`${JEV_API_KEY_ENV}\\s*[=:]\\s*\\S`).test(line)) {
    throw new RouterV41ContractError("record", "refusing to write a row containing a secret (API key / bearer token)");
  }
}

/** JsonlFileSink discipline (src/observe/sink.ts): lazy mkdir 0700, canonical JSON + "\n", file mode 0600, append-only. */
export function createDecisionLogWriter(path: string): DecisionLogWriter {
  let ready: Promise<void> | undefined;
  let tail: Promise<void> = Promise.resolve();
  return {
    path,
    append(record: DecisionLogRecord): Promise<void> {
      let line: string;
      try {
        parseDecisionLogRecord(record);
        line = `${canonicalJson(record)}\n`;
        assertNoSecrets(line);
      } catch (error) {
        return Promise.reject(error);
      }
      const write = tail.then(async () => {
        ready ??= mkdir(dirname(path), { recursive: true, mode: 0o700 }).then(() => undefined);
        await ready;
        await appendFile(path, line, { encoding: "utf8", mode: 0o600 });
      });
      tail = write.catch(() => undefined);
      return write;
    },
  };
}

function costOf(inputTokens: number): Evidence<number> {
  return known(inputTokens * JEV_USD_PER_INPUT_TOKEN, "usage.inputTokens x JEV_USD_PER_INPUT_TOKEN");
}

/**
 * Convert a Jev call (or a router-side non-call: deadline expiry, egress refusal) into a JevCallLog with full
 * distributions. `returnedModel !== pinnedModel` → outcome "model_mismatch", answers kept for the log but not for control.
 */
export function jevCallLog(
  purpose: JevCallLog["purpose"],
  pinnedModel: string,
  result: JevCallResult | { readonly ok: false; readonly failure: "deadline" | "egress_refused"; readonly latencyMs: number },
): JevCallLog {
  if (!("provenance" in result)) {
    const placeholder = digestOf({ nonCall: result.failure });
    return {
      purpose, pinnedModel, requestedModel: pinnedModel, returnedModel: null, endpoint: "none",
      questionSetDigest: placeholder, inputDigest: placeholder, itemId: "none", outcome: result.failure,
      answers: null, usage: result.failure === "egress_refused" ? { inputTokens: 0, outputTokens: 0 } : null, latencyMs: result.latencyMs, attempts: 0,
      // Egress refusal sent nothing, so it cost nothing; a deadline may have left a billed call in flight.
      costUsd: result.failure === "egress_refused" ? known(0, "egress refused: no request sent") : unknown("deadline expired; call may have been billed"),
      // Additive: why the state was refused (closed code from egress-error.ts, no content).
      ...(result.failure === "egress_refused" ? { refusalReason: takeEgressRefusalCode() ?? "unclassified" } : {}),
    };
  }
  const p = result.provenance;
  if (p.outcome === "circuit_open") {
    // The breaker short-circuited: nothing was sent, so it cost nothing (reason code = outcome circuit_open).
    return {
      purpose, pinnedModel, requestedModel: p.requestedModel, returnedModel: null, endpoint: p.endpoint,
      questionSetDigest: p.questionSetDigest, inputDigest: p.inputDigest, itemId: p.itemId, outcome: "circuit_open",
      answers: null, usage: { inputTokens: 0, outputTokens: 0 }, latencyMs: p.latencyMs, attempts: 0,
      costUsd: known(0, "circuit open: no request sent"),
    };
  }
  const mismatch = p.outcome === "ok" && p.returnedModel !== pinnedModel;
  return {
    purpose, pinnedModel, requestedModel: p.requestedModel, returnedModel: p.returnedModel, endpoint: p.endpoint,
    questionSetDigest: p.questionSetDigest, inputDigest: p.inputDigest, itemId: p.itemId,
    outcome: mismatch ? "model_mismatch" : p.outcome,
    answers: result.ok ? result.answers : null,
    usage: p.usage, latencyMs: p.latencyMs, attempts: p.attempts,
    costUsd: p.provider === "openai" ? unknown("OpenAI price source not pinned; input/cache/output usage retained") : p.usage === null ? unknown("no usage reported") : costOf(p.usage.inputTokens),
    ...(p.provider !== undefined ? { provider: p.provider, answerSemantics: p.answerSemantics, adapterRevision: p.adapterRevision, classifierConfigDigest: p.classifierConfigDigest, outputSchemaDigest: p.outputSchemaDigest } : {}),
    ...(p.presentation !== undefined ? { presentation: p.presentation } : {}),
    ...(p.requestBodySha256 !== undefined ? { requestBodySha256: p.requestBodySha256 } : {}),
  };
}

/** Sum of call costs; unknown if any call's cost is unknown (never treat missing usage as 0). */
export function sumJevCost(calls: readonly JevCallLog[]): Evidence<number> {
  let total = 0;
  for (const c of calls) {
    if (c.costUsd.state !== "known") return unknown(`call cost unknown (${c.outcome}): ${c.costUsd.state === "unknown" ? c.costUsd.reason : "not applicable"}`);
    total += c.costUsd.value;
  }
  return known(total, "sum of JevCallLog.costUsd");
}

export interface RuleTableRow {
  readonly checkId: GateCheckId;
  readonly evaluations: number;
  readonly fires: number;
  readonly unknown: number;
  readonly rescues: number;
  readonly falseFires: number;
}

/**
 * Per-rule fire / rescue / false-fire table over decision-log rows joined with outcome rows (design v4.1 "Rule reporting").
 * Evaluations, fires and unknowns count every gate-row ruleFires entry (non-firing included). Rescues and false fires
 * count only scorer-known `true` in outcome rows; unknown is neither. Outcome rows are de-duplicated per
 * (cell, check) — cell = known cellId, else requestKey — first row wins, so a re-joined cell counts once.
 */
export function ruleTable(records: readonly DecisionLogRecord[]): readonly RuleTableRow[] {
  const acc = new Map<GateCheckId, { evaluations: number; fires: number; unknown: number; rescues: number; falseFires: number }>();
  for (const id of GATE_CHECK_IDS) acc.set(id, { evaluations: 0, fires: 0, unknown: 0, rescues: 0, falseFires: 0 });
  const seen = new Set<string>();
  for (const r of records) {
    if (r.kind === "gate") {
      for (const f of r.ruleFires) {
        const a = acc.get(f.checkId);
        if (a === undefined) continue;
        a.evaluations += 1;
        if (f.fired === true) a.fires += 1;
        else if (f.fired === "unknown") a.unknown += 1;
      }
    } else if (r.kind === "outcome") {
      const cell = r.cellId.state === "known" ? `cell:${r.cellId.value}` : `req:${r.requestKey}`;
      for (const o of r.ruleOutcomes) {
        const k = `${cell}\u0000${o.checkId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const a = acc.get(o.checkId);
        if (a === undefined) continue;
        if (o.rescued.state === "known" && o.rescued.value) a.rescues += 1;
        if (o.falseFire.state === "known" && o.falseFire.value) a.falseFires += 1;
      }
    }
  }
  return GATE_CHECK_IDS.map((checkId) => ({ checkId, ...acc.get(checkId)! }));
}
