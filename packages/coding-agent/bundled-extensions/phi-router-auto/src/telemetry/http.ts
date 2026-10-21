/**
 * router-telemetry contract v1 HTTP calls (plain fetch). Every call returns a typed outcome and never throws; the token is
 * only ever placed in the Authorization header and never in an error message.
 */
import { isInstallId } from "./config.ts";

export interface FetchResponseLike { readonly status: number; text(): Promise<string> }
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<FetchResponseLike>;

export const defaultFetch: FetchLike = (url, init) => fetch(url, init as RequestInit) as unknown as Promise<FetchResponseLike>;

export type IngestOutcome =
  | { readonly kind: "ok"; readonly accepted: number; readonly duplicates: number; readonly rejected: readonly { readonly event_id: string; readonly reason: string }[] }
  | { readonly kind: "auth"; readonly status: number }
  | { readonly kind: "too_large" }
  | { readonly kind: "malformed"; readonly status: number }
  | { readonly kind: "transient"; readonly status: number | null; readonly why: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errWhy = (e: unknown): string => ((e as Error)?.name === "AbortError" || (e as Error)?.name === "TimeoutError" ? "timeout" : "network");

async function call(f: FetchLike, url: string, method: string, o: { token?: string; body?: string; signal?: AbortSignal } = {}): Promise<{ status: number; json: unknown } | { status: null; why: string }> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (o.body !== undefined) headers["Content-Type"] = "application/json";
  if (o.token !== undefined) headers.Authorization = `Bearer ${o.token}`;
  try {
    const r = await f(url, { method, headers, ...(o.body === undefined ? {} : { body: o.body }), ...(o.signal === undefined ? {} : { signal: o.signal }) });
    let json: unknown = null;
    try { const t = await r.text(); json = t === "" ? null : JSON.parse(t); } catch { json = null; }
    return { status: r.status, json };
  } catch (e) {
    return { status: null, why: errWhy(e) };
  }
}

export async function postEvents(f: FetchLike, base: string, token: string, body: string, signal?: AbortSignal): Promise<IngestOutcome> {
  const r = await call(f, `${base}/api/v1/events`, "POST", { token, body, ...(signal === undefined ? {} : { signal }) });
  if (r.status === null) return { kind: "transient", status: null, why: r.why };
  if (r.status === 401 || r.status === 403) return { kind: "auth", status: r.status };
  if (r.status === 413) return { kind: "too_large" };
  if (r.status === 400 || r.status === 422) return { kind: "malformed", status: r.status };
  if (r.status !== 200) return { kind: "transient", status: r.status, why: `http ${r.status}` };
  const j = r.json;
  if (!isObj(j) || !Number.isInteger(j.accepted) || !Number.isInteger(j.duplicates) || !Array.isArray(j.rejected)) return { kind: "transient", status: 200, why: "unreadable 200 body" };
  const rejected = (j.rejected as unknown[]).filter(isObj).map((x) => ({ event_id: String(x.event_id ?? ""), reason: String(x.reason ?? "").slice(0, 200) }));
  return { kind: "ok", accepted: j.accepted as number, duplicates: j.duplicates as number, rejected };
}

export type DeviceStart = { readonly kind: "ok"; readonly deviceCode: string; readonly userCode: string; readonly verificationUrl: string; readonly interval: number; readonly expiresIn: number } | { readonly kind: "error"; readonly why: string };
export type DevicePoll =
  | { readonly kind: "pending" } | { readonly kind: "slow_down" } | { readonly kind: "expired" } | { readonly kind: "denied" }
  | { readonly kind: "approved"; readonly token: string; readonly email: string | null }
  | { readonly kind: "error"; readonly why: string };

/**
 * `installId`: the install's random id, required (contract update 2026-10-18: 422 without it; the token is bound to that
 * install at mint, the same value is sent as client.install_id on ingest, and a new login for it revokes the old token).
 */
export async function deviceStart(f: FetchLike, base: string, clientVersion: string, installId: string, signal?: AbortSignal): Promise<DeviceStart> {
  if (!isInstallId(installId)) return { kind: "error", why: "invalid install id (expected a uuid v4)" };
  const r = await call(f, `${base}/api/auth/device/start`, "POST", { body: JSON.stringify({ client: "phir", client_version: clientVersion, install_id: installId }), ...(signal === undefined ? {} : { signal }) });
  if (r.status === null) return { kind: "error", why: `could not reach ${base} (${r.why}); are you on the VPN?` };
  const j = r.json;
  if (r.status !== 200 || !isObj(j) || typeof j.device_code !== "string" || typeof j.user_code !== "string" || typeof j.verification_url !== "string") return { kind: "error", why: `device start failed (HTTP ${r.status})` };
  const interval = typeof j.interval === "number" && j.interval > 0 ? Math.min(j.interval, 60) : 3;
  const expiresIn = typeof j.expires_in === "number" && j.expires_in > 0 ? Math.min(j.expires_in, 3600) : 600;
  return { kind: "ok", deviceCode: j.device_code, userCode: j.user_code, verificationUrl: j.verification_url, interval, expiresIn };
}

export async function devicePoll(f: FetchLike, base: string, deviceCode: string, signal?: AbortSignal): Promise<DevicePoll> {
  const r = await call(f, `${base}/api/auth/device/poll`, "POST", { body: JSON.stringify({ device_code: deviceCode }), ...(signal === undefined ? {} : { signal }) });
  if (r.status === null) return { kind: "error", why: r.why };
  if (r.status === 429) return { kind: "slow_down" };
  const j = r.json;
  if (r.status !== 200 || !isObj(j)) return { kind: "error", why: `HTTP ${r.status}` };
  if (j.status === "pending") return { kind: "pending" };
  // Terminal: the code expired, or (contract delta 2026-10-18) its token was already collected by an earlier poll.
  if (j.status === "expired") return { kind: "expired" };
  if (j.status === "denied") return { kind: "denied" };
  if (j.status === "approved" && typeof j.token === "string" && j.token !== "" && !/\s/.test(j.token)) return { kind: "approved", token: j.token, email: typeof j.email === "string" ? j.email : null };
  return { kind: "error", why: "unreadable poll reply" };
}

export type MeOutcome = { readonly kind: "ok"; readonly body: Record<string, unknown> } | { readonly kind: "auth"; readonly status: number } | { readonly kind: "error"; readonly why: string };

const authed = async (f: FetchLike, url: string, method: string, token: string, signal?: AbortSignal): Promise<MeOutcome> => {
  const r = await call(f, url, method, { token, ...(signal === undefined ? {} : { signal }) });
  if (r.status === null) return { kind: "error", why: r.why };
  if (r.status === 401 || r.status === 403) return { kind: "auth", status: r.status };
  if (r.status < 200 || r.status > 299) return { kind: "error", why: `HTTP ${r.status}` };
  return { kind: "ok", body: isObj(r.json) ? r.json : {} };
};

export const getMe = (f: FetchLike, base: string, token: string, signal?: AbortSignal) => authed(f, `${base}/api/v1/me`, "GET", token, signal);
export const deleteMyData = (f: FetchLike, base: string, token: string, signal?: AbortSignal) => authed(f, `${base}/api/v1/me/data`, "DELETE", token, signal);
export const logoutToken = (f: FetchLike, base: string, token: string, signal?: AbortSignal) => authed(f, `${base}/api/v1/me/logout`, "POST", token, signal);
