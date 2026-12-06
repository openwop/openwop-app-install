/**
 * ADR 1192 (ANA-3 / ANA-4) — the embedded analytics engine: DuckDB, in-process,
 * through the OPTIONAL `@duckdb/node-api` package.
 *
 * OPTIONAL BY CONSTRUCTION. The package is an `optionalDependency`, loaded with
 * a dynamic `import()` of a NON-LITERAL specifier (the `kmsEncryption.ts`
 * precedent), so typecheck, the esbuild bundle (`packages: 'external'`) and
 * boot are unchanged when it is absent. Absent or broken ⇒ the engine reports
 * `unavailable` with the reason, the exporter does nothing, the query route
 * answers 503, and Data Health says so. Nothing else in the app notices.
 *
 * ISOLATION (ANA-8). Every call opens its OWN short-lived in-memory database
 * and, before any caller-influenced statement, locks it down:
 *   - `allowed_paths` = exactly the files this call may touch, then
 *   - `enable_external_access = false`, which DuckDB refuses to undo for the
 *     life of the database (MEASURED on 1.5.6: re-enabling and changing
 *     `allowed_paths` both throw once it is set), then
 *   - `lock_configuration = true` (review L2), so no later `SET` of any option
 *     is accepted either.
 * So a query can read ONLY the Parquet files the query module selected for
 * the caller's tenant, never a sibling file, never the network. Extension
 * autoload/autoinstall are off, so nothing is ever downloaded at runtime.
 * No caller-supplied SQL exists: the API is typed functions.
 */
import { createLogger } from '../../observability/logger.js';

const log = createLogger('analytics.engine');

/** One row of an exported Parquet file. Column names are the snake_case of
 *  these fields (see `PARQUET_COLUMNS`). */
export interface AnalyticsParquetRow {
  /** The outbox row id. */
  eventId: string;
  /** The event's own identity (`<source>:…`, ADR 1186 D4). THE dedupe key:
   *  a row re-delivered after a crash carries the same value. */
  dedupeKey: string;
  tenantId: string;
  subjectRef: string;
  eventType: string;
  source: string;
  /** ISO-8601. Stored as a UTC `TIMESTAMP`. */
  occurredAt: string;
  /** JSON text. */
  propertiesJson: string;
  batchId: string;
  /** ISO-8601, the outbox row's `created_at`. */
  outboxCreatedAt: string;
}

export const PARQUET_COLUMNS = [
  'event_id VARCHAR', 'dedupe_key VARCHAR', 'tenant_id VARCHAR', 'subject_ref VARCHAR',
  'event_type VARCHAR', 'source VARCHAR', 'occurred_at TIMESTAMP', 'properties VARCHAR',
  'batch_id VARCHAR', 'outbox_created_at TIMESTAMP',
] as const;

export interface EventCountRow {
  eventType: string;
  /** `YYYY-MM-DD`, UTC. */
  day: string;
  count: number;
}

export interface AnalyticsEngine {
  readonly name: string;
  /** Write each `rows` set to its own Parquet file at `path` (absolute). */
  writeParquet(files: ReadonlyArray<{ path: string; rows: readonly AnalyticsParquetRow[] }>): Promise<void>;
  /**
   * Distinct events (deduplicated on `dedupe_key`) per type per UTC day, over
   * exactly `files`, for rows of `tenantId` with `fromIso <= occurred_at <
   * toExclusiveIso`. The tenant predicate is defence in depth: `files` is
   * already only that tenant's partitions.
   */
  countEventsByTypeAndDay(input: { files: readonly string[]; tenantId: string; fromIso: string; toExclusiveIso: string }): Promise<EventCountRow[]>;
}

export type AnalyticsEngineStatus =
  | { available: true; engine: AnalyticsEngine }
  | { available: false; reason: string };

// ── the structural slice of @duckdb/node-api this file uses ──────────────────
// Typed structurally so this file never depends on the optional package's types.

interface DuckResultReader { getRowObjectsJS(): Record<string, unknown>[] }
interface DuckConnection {
  run(sql: string, values?: unknown[]): Promise<unknown>;
  runAndReadAll(sql: string, values?: unknown[]): Promise<DuckResultReader>;
  closeSync(): void;
}
interface DuckInstance {
  connect(): Promise<DuckConnection>;
  closeSync(): void;
}
interface DuckModule {
  DuckDBInstance: { create(path: string, options?: Record<string, string>): Promise<DuckInstance> };
}

function isDuckModule(m: unknown): m is DuckModule {
  if (m === null || typeof m !== 'object' || !('DuckDBInstance' in m)) return false;
  const inst: unknown = m.DuckDBInstance;
  return (typeof inst === 'function' || (inst !== null && typeof inst === 'object')) && inst !== null && 'create' in inst && typeof inst.create === 'function';
}

export const DUCKDB_PACKAGE = '@duckdb/node-api';

/** A SQL string literal. Paths come from `analyticsLayout` (a closed alphabet)
 *  under a base directory the operator chose; the base may contain a quote. */
export function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** UTC `TIMESTAMP` literal text from an ISO-8601 timestamp. */
export function toDuckTimestamp(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) throw new Error(`analytics: not a timestamp: ${iso}`);
  return new Date(t).toISOString().replace('T', ' ').replace('Z', '');
}

const INSERT_CHUNK = 100;

/** ADR 1192 grade fix PQ-3 — 128MB, not 256MB. A 512 MiB Cloud Run container
 *  ran two queries at 256MB each plus their downloads plus the exporter's own
 *  engine, which can exceed the container. With one shared engine slot
 *  (`tryAcquireAnalyticsEngineSlot`) and 128MB, the analytics tier stays well
 *  inside it. Raise `OPENWOP_ANALYTICS_ENGINE_MEMORY` on a larger instance. */
export const DEFAULT_ENGINE_MEMORY = '128MB';
const MEMORY_RE = /^\d{1,6}(?:\.\d{1,3})?\s?(?:KB|MB|GB|KiB|MiB|GiB)$/i;

/** `OPENWOP_ANALYTICS_ENGINE_MEMORY`, validated (review L2): a size such as
 *  `256MB` or `1GiB`. Anything else falls back to the default and is logged,
 *  rather than reaching DuckDB as an option string. */
export function analyticsEngineMemory(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.OPENWOP_ANALYTICS_ENGINE_MEMORY ?? '').trim();
  if (!raw) return DEFAULT_ENGINE_MEMORY;
  if (MEMORY_RE.test(raw)) return raw;
  log.warn('analytics_engine_memory_invalid', { value: raw.slice(0, 40), using: DEFAULT_ENGINE_MEMORY });
  return DEFAULT_ENGINE_MEMORY;
}

/** A connection opened by `openLocked`: it can touch the listed paths and
 *  nothing else, and its configuration can no longer change. */
export interface LockedConnection {
  run(sql: string, values?: unknown[]): Promise<unknown>;
  readRows(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]>;
  close(): void;
}

/**
 * A fresh in-memory database that can touch `paths` and nothing else:
 *   1. `allowed_paths` = exactly `paths`;
 *   2. `enable_external_access = false` (DuckDB refuses to undo it);
 *   3. `lock_configuration = true` (review L2): no later `SET` of any option.
 */
async function openLocked(mod: DuckModule, paths: readonly string[]): Promise<LockedConnection> {
  const instance = await mod.DuckDBInstance.create(':memory:', {
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
    threads: '1',
    memory_limit: analyticsEngineMemory(),
  });
  let conn: DuckConnection | null = null;
  try {
    conn = await instance.connect();
    await conn.run(`SET allowed_paths = [${paths.map(sqlString).join(', ')}]`);
    await conn.run('SET enable_external_access = false');
    await conn.run('SET lock_configuration = true');
  } catch (err) {
    try { conn?.closeSync(); } catch { /* closing */ }
    instance.closeSync();
    throw err;
  }
  const c = conn;
  return {
    run: (sql, values) => c.run(sql, values),
    readRows: async (sql, values) => (await c.runAndReadAll(sql, values)).getRowObjectsJS(),
    close: () => { try { c.closeSync(); } finally { instance.closeSync(); } },
  };
}

function createDuckEngine(mod: DuckModule): AnalyticsEngine {
  return {
    name: 'duckdb',

    async writeParquet(files) {
      if (files.length === 0) return;
      const conn = await openLocked(mod, files.map((f) => f.path));
      try {
        await conn.run(`CREATE TEMP TABLE batch_rows (${PARQUET_COLUMNS.join(', ')})`);
        for (const f of files) {
          await conn.run('DELETE FROM batch_rows');
          for (let i = 0; i < f.rows.length; i += INSERT_CHUNK) {
            const chunk = f.rows.slice(i, i + INSERT_CHUNK);
            const values: unknown[] = [];
            const tuples = chunk.map((r) => {
              const p = values.length;
              values.push(r.eventId, r.dedupeKey, r.tenantId, r.subjectRef, r.eventType, r.source, toDuckTimestamp(r.occurredAt), r.propertiesJson, r.batchId, toDuckTimestamp(r.outboxCreatedAt));
              return `($${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}, $${p + 5}, $${p + 6}, CAST($${p + 7} AS TIMESTAMP), $${p + 8}, $${p + 9}, CAST($${p + 10} AS TIMESTAMP))`;
            });
            await conn.run(`INSERT INTO batch_rows VALUES ${tuples.join(', ')}`, values);
          }
          await conn.run(`COPY (SELECT * FROM batch_rows ORDER BY occurred_at, dedupe_key) TO ${sqlString(f.path)} (FORMAT parquet, COMPRESSION zstd)`);
        }
      } finally {
        conn.close();
      }
    },

    async countEventsByTypeAndDay({ files, tenantId, fromIso, toExclusiveIso }) {
      if (files.length === 0) return [];
      const conn = await openLocked(mod, files);
      try {
        // DISTINCT ON (dedupe_key): at-least-once delivery may have written the
        // same event into two part files; it is counted once.
        const rows = await conn.readRows(
          `SELECT event_type, strftime(occurred_at, '%Y-%m-%d') AS day, count(*)::BIGINT AS n
           FROM (
             SELECT DISTINCT ON (dedupe_key) dedupe_key, tenant_id, event_type, occurred_at
             FROM read_parquet([${files.map(sqlString).join(', ')}])
             WHERE tenant_id = $1
           )
           WHERE occurred_at >= CAST($2 AS TIMESTAMP) AND occurred_at < CAST($3 AS TIMESTAMP)
           GROUP BY ALL
           ORDER BY day, event_type`,
          [tenantId, toDuckTimestamp(fromIso), toDuckTimestamp(toExclusiveIso)],
        );
        return rows.map((r) => ({ eventType: String(r.event_type), day: String(r.day), count: Number(r.n) }));
      } finally {
        conn.close();
      }
    },
  };
}

// ── one engine budget for the process (PQ-3) ─────────────────────────────────

let engineSlotsInUse = 0;

/**
 * ADR 1192 grade fix PQ-3 — ONE process-wide budget of engine instances,
 * shared by queries and the exporter (before it, the exporter's engine ran
 * outside the query limit). `limit` is the query concurrency
 * (`OPENWOP_ANALYTICS_QUERY_CONCURRENCY`, default 1). Returns a release
 * function, or null when every slot is taken: callers refuse (a query answers
 * 503) or wait for their next tick (the exporter); nothing queues here.
 * The release is idempotent.
 */
export function tryAcquireAnalyticsEngineSlot(limit: number): (() => void) | null {
  if (engineSlotsInUse >= Math.max(1, Math.floor(limit))) return null;
  engineSlotsInUse += 1;
  let released = false;
  return () => { if (!released) { released = true; engineSlotsInUse -= 1; } };
}

/** How many engine slots are held now (Data Health, tests). */
export function analyticsEngineSlotsInUse(): number {
  return engineSlotsInUse;
}

/** Test seam: forget every held slot. */
export function __resetAnalyticsEngineSlotsForTests(): void {
  engineSlotsInUse = 0;
}

// ── loading, once per process ────────────────────────────────────────────────

let loading: Promise<AnalyticsEngineStatus> | null = null;
let override: AnalyticsEngineStatus | null = null;
let loadedModule: DuckModule | null = null;

async function loadOnce(): Promise<AnalyticsEngineStatus> {
  let mod: unknown;
  try {
    // Non-literal specifier: TypeScript and esbuild skip resolution, so the
    // build stays green when the optional package is omitted.
    const pkg = DUCKDB_PACKAGE;
    mod = await import(pkg);
  } catch (err) {
    const reason = `${DUCKDB_PACKAGE} is not installed or its native binding failed to load: ${err instanceof Error ? err.message : String(err)}`;
    log.info('analytics_engine_unavailable', { reason });
    return { available: false, reason };
  }
  if (!isDuckModule(mod)) {
    const reason = `${DUCKDB_PACKAGE} loaded but does not expose DuckDBInstance.create`;
    log.warn('analytics_engine_unavailable', { reason });
    return { available: false, reason };
  }
  const engine = createDuckEngine(mod);
  // Smoke: the native library must actually open a database.
  try {
    // PQ-7 — the smoke database is bounded too (it opens before any limit applies).
    const probe = await mod.DuckDBInstance.create(':memory:', { autoinstall_known_extensions: 'false', autoload_known_extensions: 'false', threads: '1', memory_limit: '16MB' });
    probe.closeSync();
  } catch (err) {
    const reason = `${DUCKDB_PACKAGE} could not open a database: ${err instanceof Error ? err.message : String(err)}`;
    log.warn('analytics_engine_unavailable', { reason });
    return { available: false, reason };
  }
  log.info('analytics_engine_loaded', { engine: engine.name });
  loadedModule = mod;
  return { available: true, engine };
}

/** The engine, loaded lazily on first call and cached for the process. Never
 *  throws: an absent package is `{ available: false, reason }`. */
export function loadAnalyticsEngine(): Promise<AnalyticsEngineStatus> {
  if (override) return Promise.resolve(override);
  // #3056 detached-latch rule: an attempt that REJECTS (loadOnce maps the expected
  // failures to `available: false`, but createDuckEngine or the import machinery can
  // still throw) clears the latch, so the next call re-attempts instead of every later
  // caller inheriting the same rejection for the life of the process.
  if (!loading) loading = loadOnce().catch((err: unknown) => { loading = null; throw err; });
  return loading;
}

/** Test seam: force an engine (a stub), force `unavailable` (a string reason),
 *  or `null` to go back to the real loader (re-attempted on the next call). */
export function __setAnalyticsEngineForTests(e: AnalyticsEngine | string | null): void {
  override = e === null ? null : typeof e === 'string' ? { available: false, reason: e } : { available: true, engine: e };
  if (e === null) loading = null;
}

/**
 * Test seam (review H3): the REAL locked connection the engine uses, so a test
 * can prove the sandbox holds (an unlisted `read_parquet` fails; re-enabling
 * external access or changing `allowed_paths` fails after the lock). Null when
 * the optional package is not loaded. Never called by production code.
 */
export async function __openLockedForTests(paths: readonly string[]): Promise<LockedConnection | null> {
  const status = await loadAnalyticsEngine();
  if (!status.available || !loadedModule) return null;
  return openLocked(loadedModule, paths);
}
