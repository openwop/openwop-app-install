/**
 * ADR 1192 (ANA-3 / ANA-4) — where exported Parquet files are kept.
 *
 *  - `local`: a directory. `OPENWOP_ANALYTICS_DIR` when set; otherwise
 *    `./data/analytics` beside the default SQLite file.
 *  - `blob`: the install's existing blob surface (`OPENWOP_SURFACE_BLOB=gcs|s3`,
 *    `host/blob/`), under its own host root, the way media bytes use
 *    `__openwop_media_bytes__` (ADR 1168). No new credentials, no new client.
 *
 * DURABILITY (ADR 1192 review H2). `resolveAnalyticsStorePlan` says whether the
 * chosen store survives a restart. The default `./data/analytics` on a Postgres
 * install is the container's own disk (on Cloud Run, memory): an export there
 * stamps rows exported and the next restart loses the files, i.e. silent data
 * loss. So in `auto` mode the exporter writes only to a DURABLE store (D2).
 *
 * Reads go through `withLocalFiles`: a local store hands back its own paths; a
 * blob store downloads the requested keys (at most `DOWNLOAD_PARALLELISM` at a
 * time, inside the caller's deadline and byte budget) into a fresh temporary
 * directory and deletes it after the callback.
 */
import { mkdir, mkdtemp, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { resolveBackendId, resolveSurface, hasAdapter, MEMORY_BACKEND } from '../surfaceBackends.js';
import type { BlobSurface } from '../inMemorySurfaces.js';

/** The blob-surface "tenant" root the analytics files live under. Never a real
 *  tenant id (real ids are `user:…`, `anon:…`, `org:…`, or host-chosen). */
export const ANALYTICS_BLOB_ROOT = '__openwop_analytics__';

/** Most concurrent downloads one query runs (review H1). */
export const ANALYTICS_DOWNLOAD_PARALLELISM = 8;

export interface AnalyticsFileEntry {
  key: string;
  /** As the backend reports it. `null` when the backend did not say. */
  sizeBytes: number | null;
}

export interface WithLocalFilesOptions {
  /** Epoch ms. Past it, no further download starts and the call rejects with
   *  `AnalyticsDeadlineError`. */
  deadlineAt?: number;
  /** Bytes the downloads may total. Exceeding it rejects with
   *  `AnalyticsBudgetError` (a backend that under-reported sizes in `list`). */
  maxBytes?: number;
}

export interface AnalyticsFileStore {
  readonly kind: 'local' | 'blob';
  /** Human-readable location for logs and Data Health (no secrets). */
  readonly location: string;
  put(key: string, bytes: Buffer): Promise<void>;
  /** Every key under `prefix` at any depth (all pages), with sizes. */
  list(prefix: string): Promise<AnalyticsFileEntry[]>;
  /** Delete one key. True when something was deleted. */
  delete(key: string): Promise<boolean>;
  /** Run `fn` with a readable local path for each key (same order). */
  withLocalFiles<T>(keys: readonly string[], fn: (paths: string[]) => Promise<T>, opts?: WithLocalFilesOptions): Promise<T>;
}

export class AnalyticsDeadlineError extends Error {
  constructor(message = 'analytics: the query ran out of time') {
    super(message);
    this.name = 'AnalyticsDeadlineError';
  }
}

export class AnalyticsBudgetError extends Error {
  constructor(readonly bytes: number, readonly maxBytes: number) {
    super(`analytics: the range holds ${bytes} bytes of export files, over the ${maxBytes}-byte budget; narrow it`);
    this.name = 'AnalyticsBudgetError';
  }
}

/** Resolve `key` under `base`, refusing anything that would land outside it. */
export function safeJoin(base: string, key: string): string {
  const root = path.resolve(base);
  const full = path.resolve(root, key);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error(`analytics: key escapes the store: ${key}`);
  return full;
}

const isEnoent = (err: unknown): boolean => err instanceof Error && 'code' in err && err.code === 'ENOENT';

export function createLocalAnalyticsStore(baseDir: string): AnalyticsFileStore {
  const base = path.resolve(baseDir);
  return {
    kind: 'local',
    location: base,
    async put(key, bytes) {
      const full = safeJoin(base, key);
      await mkdir(path.dirname(full), { recursive: true });
      // Write then rename, so a reader never sees a half-written file.
      const tmp = `${full}.tmp-${randomBytes(4).toString('hex')}`;
      await writeFile(tmp, bytes);
      await rename(tmp, full);
    },
    async list(prefix) {
      // `prefix` names a directory (the layout's prefixes all end in `/`).
      const out: AnalyticsFileEntry[] = [];
      const walk = async (relDir: string): Promise<void> => {
        let names: string[];
        try { names = await readdir(safeJoin(base, relDir)); } catch (err) {
          if (isEnoent(err)) return;
          throw err;
        }
        for (const n of names) {
          if (n.includes('.tmp-')) continue;
          const rel = relDir.endsWith('/') || relDir === '' ? `${relDir}${n}` : `${relDir}/${n}`;
          const st = await stat(safeJoin(base, rel)).catch((err: unknown) => { if (isEnoent(err)) return null; throw err; });
          if (st === null) continue;
          if (st.isDirectory()) await walk(`${rel}/`);
          else out.push({ key: rel, sizeBytes: st.size });
        }
      };
      await walk(prefix);
      return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
    async delete(key) {
      try { await unlink(safeJoin(base, key)); return true; } catch (err) {
        if (isEnoent(err)) return false;
        throw err;
      }
    },
    async withLocalFiles(keys, fn, opts) {
      if (opts?.deadlineAt !== undefined && Date.now() > opts.deadlineAt) throw new AnalyticsDeadlineError();
      return fn(keys.map((k) => safeJoin(base, k)));
    },
  };
}

function base64Of(v: unknown): Buffer {
  if (typeof v !== 'string') throw new Error('analytics: blob get returned no content');
  return Buffer.from(v, 'base64');
}

/** Run `task` over `items`, at most `limit` at a time, stopping at the first
 *  failure (later items are not started). Results keep the input order. */
export async function mapBounded<I, O>(items: readonly I[], limit: number, task: (item: I, index: number) => Promise<O>): Promise<O[]> {
  const out = new Array<O>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try { out[i] = await task(items[i], i); } catch (err) { failed = true; throw err; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()));
  return out;
}

export function createBlobAnalyticsStore(blob: BlobSurface, opts: { location: string; tmpRoot?: string } ): AnalyticsFileStore {
  return {
    kind: 'blob',
    location: opts.location,
    async put(key, bytes) {
      const res = await blob.put({ key, contentBase64: bytes.toString('base64'), contentType: 'application/vnd.apache.parquet' });
      if (res.ok !== true) throw new Error(`analytics: blob put of ${key} was not acknowledged`);
    },
    async list(prefix) {
      const entries: AnalyticsFileEntry[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10_000; page++) {
        const res = await blob.list({ prefix, ...(cursor ? { cursor } : {}) });
        const rows = Array.isArray(res.entries) ? res.entries : [];
        for (const e of rows) {
          if (e === null || typeof e !== 'object' || !('key' in e) || typeof e.key !== 'string') continue;
          const size = 'sizeBytes' in e && typeof e.sizeBytes === 'number' && Number.isFinite(e.sizeBytes) ? e.sizeBytes : null;
          entries.push({ key: e.key, sizeBytes: size });
        }
        cursor = typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
        if (!cursor) break;
      }
      return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
    async delete(key) {
      const res = await blob.delete({ key });
      return res.deleted === true || (res.ok === true && res.deleted === undefined);
    },
    async withLocalFiles(keys, fn, wopts) {
      const dir = await mkdtemp(path.join(opts.tmpRoot ?? tmpdir(), 'openwop-analytics-'));
      try {
        let total = 0;
        const paths = await mapBounded(keys, ANALYTICS_DOWNLOAD_PARALLELISM, async (key, i) => {
          if (wopts?.deadlineAt !== undefined && Date.now() > wopts.deadlineAt) throw new AnalyticsDeadlineError();
          const res = await blob.get({ key });
          if (res.found !== true) throw new Error(`analytics: listed file is gone: ${key}`);
          const bytes = base64Of(res.contentBase64);
          total += bytes.byteLength;
          if (wopts?.maxBytes !== undefined && total > wopts.maxBytes) throw new AnalyticsBudgetError(total, wopts.maxBytes);
          // Index-named, so two keys can never collide in the scratch directory.
          const full = path.join(dir, `${i}.parquet`);
          await writeFile(full, bytes);
          return full;
        });
        if (wopts?.deadlineAt !== undefined && Date.now() > wopts.deadlineAt) throw new AnalyticsDeadlineError();
        return await fn(paths);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** Delete every key under `prefix`. Returns how many were deleted. */
export async function deleteAnalyticsPrefix(store: AnalyticsFileStore, prefix: string): Promise<number> {
  let deleted = 0;
  for (const e of await store.list(prefix)) if (await store.delete(e.key)) deleted += 1;
  return deleted;
}

/** `OPENWOP_ANALYTICS_DIR`, else the default evaluation directory.
 *  PQ-7 (grade fix) — a directory holding `*`, `?` or `[` is refused: every
 *  file path the engine is handed starts with it, and DuckDB's `read_parquet`
 *  treats those characters as a glob, so such a base could widen a read past the
 *  files the query module selected. A loud misconfiguration, never a silent
 *  fallback to another directory. */
export function analyticsLocalDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = (env.OPENWOP_ANALYTICS_DIR ?? '').trim();
  if (/[*?[]/.test(dir)) throw new Error('analytics: OPENWOP_ANALYTICS_DIR must not contain *, ? or [ (DuckDB reads them as a glob)');
  return dir || path.resolve('data', 'analytics');
}

/** Same predicate as Data Health's database check: a `postgres://` DSN is
 *  Postgres, anything else is the SQLite evaluation database. */
export function isPostgresStorage(env: NodeJS.ProcessEnv = process.env): boolean {
  const dsn = env.OPENWOP_STORAGE_DSN ?? '';
  return dsn.startsWith('postgres://') || dsn.startsWith('postgresql://');
}

export interface AnalyticsStorePlan {
  store: AnalyticsFileStore;
  /** Survives a restart of this instance. */
  durable: boolean;
  /** Why: `explicit-dir`, `blob`, `sqlite-local` (the files sit beside the
   *  SQLite database and share its fate), or `ephemeral-local`. */
  basis: 'explicit-dir' | 'blob' | 'sqlite-local' | 'ephemeral-local' | 'injected';
}

let storeOverride: AnalyticsFileStore | null = null;

/**
 * The store this install uses, and whether it is durable.
 *  1. An explicit `OPENWOP_ANALYTICS_DIR` always wins (the operator mounted a
 *     volume, or chose the directory): durable by the operator's word.
 *  2. A DURABLE blob backend with a registered adapter; the process-local
 *     `memory` blob never is, because it loses everything on restart.
 *  3. Otherwise `./data/analytics`: durable on a SQLite install (it shares the
 *     database file's disk), EPHEMERAL on a Postgres install (the database is
 *     elsewhere and this disk is the container's).
 */
export function resolveAnalyticsStorePlan(env: NodeJS.ProcessEnv = process.env): AnalyticsStorePlan {
  if (storeOverride) return { store: storeOverride, durable: true, basis: 'injected' };
  if ((env.OPENWOP_ANALYTICS_DIR ?? '').trim()) return { store: createLocalAnalyticsStore(analyticsLocalDir(env)), durable: true, basis: 'explicit-dir' };
  const backend = resolveBackendId('blob');
  if (backend !== MEMORY_BACKEND && hasAdapter('blob', backend)) {
    const blob = resolveSurface<BlobSurface>('blob', () => { throw new Error('analytics: the memory blob is never the analytics store'); }, { tenantId: ANALYTICS_BLOB_ROOT });
    return { store: createBlobAnalyticsStore(blob, { location: `${backend}:${ANALYTICS_BLOB_ROOT}` }), durable: true, basis: 'blob' };
  }
  const store = createLocalAnalyticsStore(analyticsLocalDir(env));
  return isPostgresStorage(env)
    ? { store, durable: false, basis: 'ephemeral-local' }
    : { store, durable: true, basis: 'sqlite-local' };
}

export function resolveAnalyticsFileStore(env: NodeJS.ProcessEnv = process.env): AnalyticsFileStore {
  return resolveAnalyticsStorePlan(env).store;
}

/** Test seam: every resolver returns `store` (durable) until reset with null. */
export function __setAnalyticsFileStoreForTests(store: AnalyticsFileStore | null): void {
  storeOverride = store;
}

/** A scratch directory for the exporter's own Parquet output before upload. */
export async function makeExportScratchDir(tmpRoot: string = tmpdir()): Promise<{ dir: string; dispose: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpRoot, 'openwop-analytics-export-'));
  return { dir, dispose: () => rm(dir, { recursive: true, force: true }) };
}
