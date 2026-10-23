/**
 * Local telemetry spool: one JSON event per line, files mode 0600 in a 0700 directory. Several phir processes may share it,
 * so every file has one owner at a time and ownership moves only by atomic rename:
 *   live-<pid>-<tok>.jsonl          appended by its process only (appends are queued, never awaited by a turn);
 *   ready-<ts>-<pid>-<tok>-<n>.jsonl  sealed (renamed from live) and waiting for upload;
 *   work-<pid>-<tok>--<ready name>   claimed by one uploader (renamed from ready; released back on failure);
 *   held-<ts>-<pid>-<tok>-<n>.jsonl  rejected by the collector or too large: kept locally, never re-sent.
 * Files of a dead process (live or work) are adopted back to ready. Over the size cap the oldest ready / held files are
 * deleted and counted (stats.json). Nothing here throws to the caller of append(); I/O errors are counted.
 */
import { randomUUID } from "node:crypto";
import { appendFile, chmod, link, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { readFileSync, renameSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export const SPOOL_CAP_BYTES = 50 * 1024 * 1024;
export const DELETE_LEASE_WAIT_MS = 15_000;

export type SpoolAcceptance = { readonly accepted: true; readonly why: "queued locally" } | { readonly accepted: false; readonly why: string };
export type CoordinationStatus =
  | { readonly kind: "ready"; readonly generation: number }
  | { readonly kind: "blocked"; readonly why: string; readonly owner: "live" | "dead" | "unknown"; readonly generation: number | null };
/** Hot-path gate: barrier presence and readable state only, never owner classification. */
export type GateStatus = { readonly kind: "ready"; readonly generation: number } | { readonly kind: "blocked"; readonly why: string };

/** A deletion that has rotated the generation under a barrier this object created. Only its holder can finish it. */
export interface DeleteTransaction {
  /** The epoch the deletion rotated to. */
  readonly generation: number;
  /** Throws unless the barrier still holds this transaction's exact bytes and the generation is still the rotated epoch. */
  verify(): Promise<void>;
  /** verify(), then remove the barrier. */
  release(): Promise<void>;
}

/** The server copy a deletion erases. Held in memory only; the token is kept as a digest and never written. */
export interface DeleteTarget { readonly url: string; readonly installId: string | null; readonly tokenDigest: string }

/** Cached account labels cannot attest that a replacement credential erases the original target. */
export const sameDeleteTarget = (a: DeleteTarget, b: DeleteTarget): boolean =>
  a.url === b.url && a.installId === b.installId && a.tokenDigest === b.tokenDigest;

/** A granted deletion attempt: complete() after confirmed local and remote deletion, fail() otherwise (barrier retained). */
export interface DeleteAttempt {
  /** Whether this live owner can retry a failed attempt in-process. */
  readonly retryable: boolean;
  complete(): Promise<void>;
  fail(why: string): void;
}

export interface SpoolStats {
  droppedEvents: number;
  droppedFiles: number;
  heldEvents: number;
  corruptLines: number;
  writeErrors: number;
  /** Events the collector rejected as store_failed on every one of STORE_RETRIES attempts (dropped). */
  storeFailedDropped: number;
  lastUpload: { at: string; result: string; accepted: number; duplicates: number; rejected: number } | null;
}
const EMPTY_STATS: SpoolStats = { droppedEvents: 0, droppedFiles: 0, heldEvents: 0, corruptLines: 0, writeErrors: 0, storeFailedDropped: 0, lastUpload: null };

export interface SpoolOptions {
  readonly dir: string;
  readonly capBytes?: number;
  readonly now?: () => number;
  readonly pid?: number;
  /** Whether a process id is alive (default: process.kill(pid, 0); EPERM counts as alive). */
  readonly pidAlive?: (pid: number) => boolean;
  /** Process start identity lookup. Only this spool's own immutable identity is cached. */
  readonly processStart?: (pid: number) => string | null;
  /** Maximum lease drain wait before deletion remains visibly blocked (default 15 s). */
  readonly deleteLeaseWaitMs?: number;
  /** The append primitive (tests inject ENOSPC / EACCES); default fs/promises appendFile. */
  readonly appendFile?: (path: string, data: string) => Promise<void>;
}

export interface Claimed { readonly path: string; readonly readyName: string; readonly lines: string[] }

const defaultAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
};
const pad = (n: number): string => String(Math.max(0, Math.floor(n))).padStart(15, "0");
const BARRIER = "delete.lock";
const GENERATION = "delete.generation";
const DRAIN_TIMEOUT = "telemetry delete timed out waiting for upload leases to finish";

interface Owner { pid: number; start: string; token: string }

function readProcessStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    return fields[19] ?? null; // /proc stat field 22 (starttime), after fields 1-2
  } catch { /* macOS / non-proc platforms */ }
  try { return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 1_000 }).trim() || null; }
  catch { return null; }
}


let ownProcessStart: string | null | undefined;
function processStart(pid: number): string | null {
  if (pid !== process.pid) return readProcessStart(pid);
  if (ownProcessStart === undefined) ownProcessStart = readProcessStart(pid);
  return ownProcessStart;
}

function parseOwner(text: string): Owner | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || !("pid" in value) || !("start" in value) || !("token" in value)) return null;
    const { pid, start, token } = value;
    return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && typeof start === "string" && start.length > 0 && typeof token === "string" && token.length > 0
      ? { pid, start, token } : null;
  } catch { return null; }
}

export class Spool {
  readonly dir: string;
  readonly capBytes: number;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly tok: string;
  private readonly alive: (pid: number) => boolean;
  private readonly lookupStart: (pid: number) => string | null;
  private ownStart: string | null | undefined;
  private readonly deleteLeaseWaitMs: number;
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;
  private dirReady = false;
  private readonly appendFn: (path: string, data: string) => Promise<void>;
  /** Bytes on disk as last measured plus bytes appended since (null = not measured yet). */
  private approxBytes: number | null = null;
  /** Events appended since the live file was last sealed. */
  unsealed = 0;

  constructor(o: SpoolOptions) {
    this.dir = o.dir;
    this.capBytes = o.capBytes ?? SPOOL_CAP_BYTES;
    this.now = o.now ?? Date.now;
    this.pid = o.pid ?? process.pid;
    this.tok = randomUUID().slice(0, 8);
    this.alive = o.pidAlive ?? defaultAlive;
    this.lookupStart = o.processStart ?? processStart;
    this.deleteLeaseWaitMs = o.deleteLeaseWaitMs ?? DELETE_LEASE_WAIT_MS;
    if (!Number.isFinite(this.deleteLeaseWaitMs) || this.deleteLeaseWaitMs < 0) throw new Error("telemetry delete lease wait must be finite and nonnegative");
    this.appendFn = o.appendFile ?? ((p, d) => appendFile(p, d, { mode: 0o600 }));
  }

  get livePath(): string { return join(this.dir, `live-${this.pid}-${this.tok}.jsonl`); }
  private get me(): string { return `${this.pid}-${this.tok}`; }

  private async ensureDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700); // an existing directory too
    this.dirReady = true;
  }

  /** Missing generation is the initial epoch; malformed/unreadable state fails closed. */
  readGenerationSync(): number | null {
    try {
      const raw = readFileSync(join(this.dir, GENERATION), "utf8").trim();
      return /^(0|[1-9][0-9]*)$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
    } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null; }
  }

  private async publishExclusive(path: string, text: string): Promise<void> {
    const tmp = join(this.dir, `.coord-${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
      await link(tmp, path); // atomic publication: readers never observe a partial owner record
    } finally { await unlink(tmp).catch(() => undefined); }
  }

  private startOf(pid: number): string | null {
    if (pid !== this.pid) return this.lookupStart(pid);
    if (this.ownStart === undefined) this.ownStart = this.lookupStart(pid);
    return this.ownStart;
  }

  private ownerState(owner: Owner): "live" | "dead" | "unknown" {
    try {
      if (!this.alive(owner.pid)) return "dead";
      const start = this.startOf(owner.pid);
      return start === null ? "unknown" : start === owner.start ? "live" : "dead";
    } catch { return "unknown"; }
  }

  /** Whether a barrier is present; an unreadable directory counts as present (fail closed). */
  barrierPresentSync(): boolean {
    try { statSync(join(this.dir, BARRIER)); return true; }
    catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; }
  }

  gateStatus(): GateStatus {
    const generation = this.readGenerationSync();
    try {
      readFileSync(join(this.dir, BARRIER), "utf8");
      return { kind: "blocked", why: "telemetry deletion is blocked by a retained barrier; no events are accepted or uploaded (/auto telemetry status shows its owner)" };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "blocked", why: "telemetry deletion barrier is unreadable; blocked fail-closed" };
    }
    if (generation === null) return { kind: "blocked", why: "telemetry delete generation is unreadable; blocked fail-closed" };
    if (this.startOf(this.pid) === null) return { kind: "blocked", why: "telemetry coordination cannot identify this process; blocked fail-closed" };
    return { kind: "ready", generation };
  }

  /** Read-only diagnostics. A dead owner never authorizes releasing an interrupted deletion. */
  coordinationStatus(): CoordinationStatus {
    const generation = this.readGenerationSync();
    try {
      const owner = parseOwner(readFileSync(join(this.dir, BARRIER), "utf8"));
      const state = owner === null ? "unknown" : this.ownerState(owner);
      return { kind: "blocked", why: `telemetry deletion is blocked by a retained barrier (owner ${state}); no events are accepted or uploaded`, owner: state, generation };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "blocked", why: "telemetry deletion barrier is unreadable; blocked fail-closed", owner: "unknown", generation };
    }
    if (generation === null) return { kind: "blocked", why: "telemetry delete generation is unreadable; blocked fail-closed", owner: "unknown", generation };
    if (this.startOf(this.pid) === null) return { kind: "blocked", why: "telemetry coordination cannot identify this process; blocked fail-closed", owner: "unknown", generation };
    return { kind: "ready", generation };
  }

  private ownerRecord(): Owner {
    const start = this.startOf(this.pid);
    if (start === null) throw new Error("telemetry coordination cannot identify this process; failing closed");
    return { pid: this.pid, start, token: randomUUID() };
  }

  private async acquireLease(expectedGeneration?: number): Promise<{ generation: number; release: () => Promise<void> } | null> {
    await this.ensureDir();
    if (await this.exists(BARRIER)) return null;
    const generation = this.readGenerationSync();
    if (generation === null || (expectedGeneration !== undefined && generation !== expectedGeneration)) return null;
    const owner = this.ownerRecord();
    const path = join(this.dir, `lease-${owner.pid}-${owner.token}.json`);
    try { await this.publishExclusive(path, JSON.stringify(owner)); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw e;
    }
    let released = false;
    const release = async () => { if (!released) { released = true; await unlink(path); } };
    // Close the check/create race: if deletion won meanwhile, this lease must never perform work.
    if (await this.exists(BARRIER) || this.readGenerationSync() !== generation) { await release(); return null; }
    return { generation, release };
  }

  private async exists(name: string): Promise<boolean> {
    try { await stat(join(this.dir, name)); return true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
  }

  private async liveLeases(deadline: number): Promise<string[]> {
    const leases = (await this.names()).filter((n) => n.startsWith("lease-") && n.endsWith(".json"));
    const live: string[] = [];
    for (const name of leases) {
      if (performance.now() >= deadline) throw new Error(DRAIN_TIMEOUT);
      let owner: Owner | null;
      try { owner = parseOwner(await readFile(join(this.dir, name), "utf8")); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // released after names() observed it
        throw new Error("telemetry lease is unreadable; delete is blocked fail-closed");
      }
      if (owner === null) throw new Error("telemetry lease is invalid; delete is blocked fail-closed");
      if (this.ownerState(owner) === "dead") { await unlink(join(this.dir, name)).catch(() => undefined); continue; }
      live.push(name); // unknown start identity is treated as live, never guessed stale
    }
    return live;
  }

  /**
   * Atomically exclude new appends/uploads, drain granted leases, and advance the durable event epoch. A failure before
   * the rotation withdraws this call's own barrier only when its bytes and the original generation are unchanged;
   * anything else, and any failure from the rotation on, retains it.
   */
  async beginDelete(): Promise<DeleteTransaction> {
    await this.ensureDir();
    const owner = this.ownerRecord();
    const lockPath = join(this.dir, BARRIER);
    const generation = this.readGenerationSync();
    const barrier = JSON.stringify({ ...owner, generation, nextGeneration: generation === null || generation >= Number.MAX_SAFE_INTEGER ? null : generation + 1 });
    try { await this.publishExclusive(lockPath, barrier); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error("telemetry deletion is blocked by an existing barrier; retaining its original generation fail-closed");
      throw e;
    }
    const ownsBarrier = async (): Promise<boolean> => (await readFile(lockPath, "utf8").catch(() => null)) === barrier;
    try {
      const deadline = performance.now() + this.deleteLeaseWaitMs;
      while ((await this.liveLeases(deadline)).length > 0) {
        if (performance.now() >= deadline) throw new Error(DRAIN_TIMEOUT);
        await new Promise<void>((r) => setTimeout(r, Math.min(5, Math.max(0, deadline - performance.now()))));
      }
    } catch (e) {
      // Nothing rotated, cleared or sent yet: withdraw only a barrier that is provably this call's, at the original epoch.
      if (generation !== null && this.readGenerationSync() === generation && await ownsBarrier()) {
        await unlink(lockPath);
        throw new Error(`${(e as Error).message}; nothing was deleted and telemetry continues; run phir-telemetry delete to retry`);
      }
      throw new Error(`${(e as Error).message}; the barrier or generation changed meanwhile, so the barrier is retained fail-closed`);
    }
    if (!(await ownsBarrier())) throw new Error("telemetry delete barrier ownership changed before rotation; retaining it without erasure");
    const current = this.readGenerationSync();
    if (current === null || current >= Number.MAX_SAFE_INTEGER || current !== generation) throw new Error("telemetry delete generation is invalid or changed; the deletion barrier is retained fail-closed");
    const next = current + 1;
    const tmp = join(this.dir, `.generation-${owner.token}.tmp`);
    await writeFile(tmp, `${next}\n`, { mode: 0o600 });
    await rename(tmp, join(this.dir, GENERATION));
    const verify = async (): Promise<void> => {
      if (!(await ownsBarrier()) || this.readGenerationSync() !== next) throw new Error("telemetry delete barrier ownership or generation changed; not retrying, and the barrier is left as it is");
    };
    let released = false;
    return {
      generation: next,
      verify,
      release: async () => {
        if (released) return;
        await verify();
        await unlink(lockPath);
        released = true;
      },
    };
  }

  /** Queue an event without blocking its observer. Acceptance means the leased local append succeeded, not delivery. */
  append(event: object, generation?: number | null): Promise<SpoolAcceptance> {
    let line: string;
    const epoch = generation === undefined ? this.readGenerationSync() : generation;
    try {
      if (epoch === null) return Promise.resolve({ accepted: false, why: "telemetry delete generation is unreadable" });
      line = `${JSON.stringify({ ...event, _phir_generation: epoch })}\n`;
    } catch { return Promise.resolve({ accepted: false, why: "telemetry event could not be serialized" }); }
    this.unsealed += 1;
    const result = this.queue.then(async (): Promise<SpoolAcceptance> => {
      const lease = await this.acquireLease(epoch);
      if (lease === null) {
        this.unsealed = Math.max(0, this.unsealed - 1);
        return { accepted: false, why: "telemetry deletion blocked acceptance or the event generation changed" };
      }
      try {
        if (this.approxBytes === null) this.approxBytes = await this.totalBytes();
        if (this.approxBytes + line.length > this.capBytes) {
          await this.sealNow();
          await this.enforceCap();
        }
        await this.appendFn(this.livePath, line);
        this.approxBytes = (this.approxBytes ?? 0) + Buffer.byteLength(line, "utf8");
        return { accepted: true, why: "queued locally" };
      } finally { await lease.release(); }
    }).catch(async (): Promise<SpoolAcceptance> => {
      this.unsealed = Math.max(0, this.unsealed - 1);
      await this.bumpStats({ writeErrors: 1 }).catch(() => undefined);
      return { accepted: false, why: "telemetry local spool write failed" };
    });
    this.queue = result.then(() => undefined);
    return result;
  }

  private async totalBytes(): Promise<number> {
    let total = 0;
    for (const n of await this.names()) {
      if (!/^(live|ready|work|held)-/.test(n)) continue;
      try { total += (await stat(join(this.dir, n))).size; } catch { /* gone */ }
    }
    return total;
  }

  /** Rename this process's live file to a ready file now (inside the queue). */
  private async sealNow(): Promise<void> {
    this.unsealed = 0;
    try {
      const s = await stat(this.livePath);
      if (s.size === 0) return;
    } catch { return; }
    await rename(this.livePath, join(this.dir, `ready-${pad(this.now())}-${this.me}-${this.seq++}.jsonl`));
  }

  /** Wait for queued appends. */
  flush(): Promise<void> { return this.queue; }

  /** Seal this process's live file into a ready file (serialized with appends). */
  seal(): Promise<void> {
    const p = this.queue.then(() => this.sealNow()).catch(() => undefined);
    this.queue = p;
    return p;
  }

  private async names(): Promise<string[]> {
    try { return (await readdir(this.dir)).sort(); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  }

  /** Adopt live / work files of dead processes back to ready. */
  async adoptOrphans(): Promise<void> {
    for (const n of await this.names()) {
      const live = /^live-(\d+)-([0-9a-f]{8})\.jsonl$/.exec(n);
      const work = /^work-(\d+)-([0-9a-f]{8})--(ready-.+\.jsonl)$/.exec(n);
      const m = live ?? work;
      if (m === null || `${m[1]}-${m[2]}` === this.me || this.alive(Number(m[1]))) continue;
      const target = work !== null ? work[3]! : `ready-${pad(await this.mtime(n))}-${m[1]}-${m[2]}-adopted.jsonl`;
      try { await rename(join(this.dir, n), join(this.dir, target)); } catch { /* another process adopted it */ }
    }
  }

  private async mtime(n: string): Promise<number> {
    try { return (await stat(join(this.dir, n))).mtimeMs; } catch { return this.now(); }
  }

  /** Enforce the size cap: delete the oldest ready / held files until the spool fits; returns events dropped. */
  async enforceCap(): Promise<number> {
    const files: { n: string; size: number }[] = [];
    let total = 0;
    for (const n of await this.names()) {
      if (!n.endsWith(".jsonl") && !/^work-/.test(n)) continue;
      try { const s = await stat(join(this.dir, n)); files.push({ n, size: s.size }); total += s.size; } catch { /* gone */ }
    }
    let dropped = 0, droppedFiles = 0;
    const victims = files.filter((f) => /^(ready|held)-/.test(f.n)).sort((a, b) => a.n.replace(/^(ready|held)-/, "").localeCompare(b.n.replace(/^(ready|held)-/, "")));
    for (const v of victims) {
      if (total <= this.capBytes) break;
      try {
        const text = await readFile(join(this.dir, v.n), "utf8");
        await unlink(join(this.dir, v.n));
        dropped += text.split("\n").filter((l) => l.trim() !== "").length;
        droppedFiles += 1;
        total -= v.size;
      } catch { /* claimed or removed meanwhile */ }
    }
    this.approxBytes = total;
    if (droppedFiles > 0) await this.bumpStats({ droppedEvents: dropped, droppedFiles }).catch(() => undefined);
    return dropped;
  }

  /** Claim every ready file, oldest first (a file another process claimed first is skipped). */
  async claim(): Promise<Claimed[]> {
    const out: Claimed[] = [];
    for (const n of await this.names()) {
      if (!n.startsWith("ready-")) continue;
      const path = join(this.dir, `work-${this.me}--${n}`);
      try { await rename(join(this.dir, n), path); } catch { continue; }
      let text = "";
      try { text = await readFile(path, "utf8"); } catch { continue; }
      const lines: string[] = [];
      let corrupt = 0;
      for (const l of text.split("\n")) {
        if (l.trim() === "") continue;
        try { JSON.parse(l); lines.push(l); } catch { corrupt += 1; }
      }
      if (corrupt > 0) await this.bumpStats({ corruptLines: corrupt }).catch(() => undefined);
      out.push({ path, readyName: n, lines });
    }
    return out;
  }

  /** Acquire a cross-process POST lease; null means a delete barrier won the race. Hold through claim, POST and finish. */
  acquireUploadLease(): Promise<{ generation: number; release: () => Promise<void> } | null> { return this.acquireLease(); }

  /** Remove lines from earlier delete epochs while retaining this claim's exclusive ownership. */
  async discardStale(c: Claimed, generation: number): Promise<boolean> {
    const current = c.lines.filter((line) => {
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        const epoch = value._phir_generation === undefined ? 0 : value._phir_generation;
        return epoch === generation;
      } catch { return false; }
    });
    if (current.length !== c.lines.length) {
      c.lines.splice(0, c.lines.length, ...current);
      if (current.length === 0) { await unlink(c.path).catch(() => undefined); return false; }
      await writeFile(c.path, `${current.join("\n")}\n`, { mode: 0o600 });
    }
    return current.length > 0;
  }

  /** Done with a claimed file: delete it when nothing remains, else write the remaining lines back as ready. */
  async finish(c: Claimed, remaining: readonly string[]): Promise<void> {
    if (remaining.length === 0) { await unlink(c.path).catch(() => undefined); return; }
    await writeFile(c.path, `${remaining.join("\n")}\n`, { mode: 0o600 });
    await rename(c.path, join(this.dir, c.readyName)).catch(() => undefined);
  }

  /** Give a claimed file back untouched. */
  async release(c: Claimed): Promise<void> {
    await rename(c.path, join(this.dir, c.readyName)).catch(() => undefined);
  }

  /** Synchronous release (shutdown path after the cap). */
  releaseSync(c: Claimed): void {
    try { renameSync(c.path, join(this.dir, c.readyName)); } catch { /* already finished */ }
  }

  /** Keep lines locally, never re-sent (collector rejection, too large). */
  async hold(lines: readonly string[]): Promise<void> {
    if (lines.length === 0) return;
    await this.ensureDir();
    await writeFile(join(this.dir, `held-${pad(this.now())}-${this.me}-${this.seq++}.jsonl`), `${lines.join("\n")}\n`, { mode: 0o600 });
    await this.bumpStats({ heldEvents: lines.length });
  }

  /** Events waiting (live + ready + work), held events, and bytes on disk. */
  async pending(): Promise<{ events: number; held: number; bytes: number; files: number }> {
    let events = 0, held = 0, bytes = 0, files = 0;
    for (const n of await this.names()) {
      if (!/^(live|ready|work|held)-/.test(n)) continue;
      try {
        const text = await readFile(join(this.dir, n), "utf8");
        const k = text.split("\n").filter((l) => l.trim() !== "").length;
        if (n.startsWith("held-")) held += k; else events += k;
        bytes += Buffer.byteLength(text, "utf8");
        files += 1;
      } catch { /* gone */ }
    }
    return { events, held, bytes, files };
  }

  /** Delete every spool file (events of every process, held ones included); returns events deleted. */
  async clear(): Promise<number> {
    await this.flush();
    let n = 0;
    for (const f of await this.names()) {
      if (!/^(live|ready|work|held)-/.test(f)) continue;
      try {
        const count = (await readFile(join(this.dir, f), "utf8")).split("\n").filter((l) => l.trim() !== "").length;
        await unlink(join(this.dir, f));
        n += count;
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    return n;
  }

  get statsPath(): string { return join(this.dir, "stats.json"); }

  async readStats(): Promise<SpoolStats> {
    try { return { ...EMPTY_STATS, ...(JSON.parse(await readFile(this.statsPath, "utf8")) as Partial<SpoolStats>) }; } catch { return { ...EMPTY_STATS }; }
  }

  /** Read-modify-write of the counters (last writer wins across processes; counts only). */
  async bumpStats(d: Partial<Omit<SpoolStats, "lastUpload">> & { lastUpload?: SpoolStats["lastUpload"] }): Promise<void> {
    await this.ensureDir();
    const s = await this.readStats();
    const next: SpoolStats = {
      droppedEvents: s.droppedEvents + (d.droppedEvents ?? 0), droppedFiles: s.droppedFiles + (d.droppedFiles ?? 0),
      heldEvents: s.heldEvents + (d.heldEvents ?? 0), corruptLines: s.corruptLines + (d.corruptLines ?? 0), writeErrors: s.writeErrors + (d.writeErrors ?? 0),
      storeFailedDropped: s.storeFailedDropped + (d.storeFailedDropped ?? 0),
      lastUpload: d.lastUpload === undefined ? s.lastUpload : d.lastUpload,
    };
    const tmp = `${this.statsPath}.${this.me}.tmp`;
    await writeFile(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    await rename(tmp, this.statsPath);
  }
}
