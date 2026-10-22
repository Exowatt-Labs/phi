/**
 * Resolution and provenance of the installed Phi rate card (`models.json`).
 *
 * Phi prices every assistant completion from its installed model registry, so a
 * ledger row is only repriceable later if the row records which registry file
 * was in force. Resolution order: `PHI_ROUTER_RATE_CARD`, else
 * `$PI_CODING_AGENT_DIR/models.json` (the agent directory Phi actually loads its
 * registry from; native τ² and BFCL launches point it at a credential-linked
 * directory while `HOME` is an isolated home), else `~/.pi/agent/models.json`.
 * Nothing here imputes a price.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Evidence } from "../contracts/core.ts";
import { known, unknown } from "../contracts/core.ts";
import { digestBytes } from "../contracts/digest.ts";
import type { RateCardProvenance } from "./ledger.ts";

export const PHI_ROUTER_RATE_CARD_ENV = "PHI_ROUTER_RATE_CARD";
/** Phi's agent-directory override; when set, Phi reads `models.json` there, not under `$HOME`. */
export const PHI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
export const INSTALLED_MODELS_JSON_RELATIVE_PATH = join(".pi", "agent", "models.json");

type Env = Readonly<Record<string, string | undefined>>;

/** The path the rate card would be read from, without checking that it exists. */
export function resolveInstalledModelsJsonPath(env: Env = process.env): string {
  const override = env[PHI_ROUTER_RATE_CARD_ENV];
  if (override !== undefined && override.trim().length > 0) return override;
  const agentDir = env[PHI_AGENT_DIR_ENV];
  if (agentDir !== undefined && agentDir.trim().length > 0) return join(agentDir, "models.json");
  return join(env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir(), INSTALLED_MODELS_JSON_RELATIVE_PATH);
}

function describeAbsence(path: string, env: Env): string {
  const override = env[PHI_ROUTER_RATE_CARD_ENV];
  const agentDir = env[PHI_AGENT_DIR_ENV];
  const origin = override !== undefined && override.trim().length > 0
    ? `${PHI_ROUTER_RATE_CARD_ENV}=${override}`
    : agentDir !== undefined && agentDir.trim().length > 0
      ? `${PHI_ROUTER_RATE_CARD_ENV} unset; ${PHI_AGENT_DIR_ENV}=${agentDir}`
      : `${PHI_ROUTER_RATE_CARD_ENV} unset; default ${INSTALLED_MODELS_JSON_RELATIVE_PATH} under the home directory (${PHI_AGENT_DIR_ENV} unset)`;
  return `installed rate card not found: tried ${path} (${origin})`;
}

/** The rate card path, or a loud error naming the path tried and how it was chosen. */
export function requireInstalledModelsJsonPath(env: Env = process.env): string {
  const path = resolveInstalledModelsJsonPath(env);
  let present = false;
  try { present = existsSync(path) && statSync(path).isFile(); } catch { present = false; }
  if (!present) throw new Error(describeAbsence(path, env));
  return path;
}

/** Provenance of the installed rate card as ledger evidence; absence is an explicit unknown with the path tried. */
export function installedRateCardProvenance(env: Env = process.env): Evidence<RateCardProvenance> {
  const path = resolveInstalledModelsJsonPath(env);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    return unknown(describeAbsence(path, env));
  }
  return known({ path, digest: digestBytes(bytes), digestBasis: "file-bytes" }, "fs:installed-models-json");
}
