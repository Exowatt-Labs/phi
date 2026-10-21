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
import { appendFile, chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { renameSync } from "node:fs";
import { join } from "node:path";

export const SPOOL_CAP_BYTES = 50 * 1024 * 1024;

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
  /** The append primitive (tests inject ENOSPC / EACCES); default fs/promises appendFile. */
  readonly appendFile?: (path: string, data: string) => Promise<void>;
}

export interface Claimed { readonly path: string; readonly readyName: string; readonly lines: string[] }

const defaultAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
const pad = (n: number): string => String(Math.max(0, Math.floor(n))).padStart(15, "0");

export class Spool {
  readonly dir: string;
  readonly capBytes: number;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly tok: string;
  private readonly alive: (pid: number) => boolean;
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

  /** Queue one event line (fire and forget). Over the size cap, the live file is sealed and the oldest files dropped first. */
  append(event: object): void {
    let line: string;
    try { line = `${JSON.stringify(event)}\n`; } catch { return; }
    this.unsealed += 1;
    this.queue = this.queue.then(async () => {
      await this.ensureDir();
      if (this.approxBytes === null) this.approxBytes = await this.totalBytes();
      if (this.approxBytes + line.length > this.capBytes) {
        await this.sealNow();
        await this.enforceCap();
      }
      await this.appendFn(this.livePath, line);
      this.approxBytes = (this.approxBytes ?? 0) + Buffer.byteLength(line, "utf8");
    }).catch(() => { this.unsealed = Math.max(0, this.unsealed - 1); return this.bumpStats({ writeErrors: 1 }).catch(() => undefined); });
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
    try { return (await readdir(this.dir)).sort(); } catch { return []; }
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
      try { n += (await readFile(join(this.dir, f), "utf8")).split("\n").filter((l) => l.trim() !== "").length; await unlink(join(this.dir, f)); } catch { /* gone */ }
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
