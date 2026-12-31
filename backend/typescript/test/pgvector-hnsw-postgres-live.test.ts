/**
 * unique-kill: backend/typescript/src/host/vector/pgVectorVector.ts — build the per-embedder HNSW index without its
 * embedder predicate, or build it in the boot path, and the planner, scan-counter and background-build cases go
 * red here; `pgvector-hnsw.test.ts` pins only the SQL text and cannot see the planner
 *
 * ADR 1184 VEC-4 — the per-embedder HNSW index against a REAL Postgres + pgvector.
 *
 * Pins what the builders in `pgvector-hnsw.test.ts` cannot: that the index is built in
 * the background without blocking boot, that the planner actually USES the partial
 * index for the adapter's real query shape (EXPLAIN, and the index's own scan counter
 * after a query through the registered adapter), that a small namespace stays exact,
 * that ANN results match the exact top-k within the stated recall, that a second
 * builder backs off, and that `OPENWOP_VECTOR_PG_HNSW=off` builds nothing.
 *
 * Same gating as `pgvector-embedder-identity-postgres-live.test.ts`: a task-owned local database
 * (`OPENWOP_PGVECTOR_EMBEDDER_TEST_DSN`, loopback, name starting `openwop_vec`), else a
 * pgvector testcontainer when Docker is reachable, else skip. `OPENWOP_PGVECTOR_LIVE=1`
 * hard-requires it. Fresh, randomly named tables, dropped afterwards.
 *
 * The seeded set: 20,000 rows of `vector(32)`. One large namespace (tenant `big`,
 * namespace `kb`) holds 12,000 rows of embedder A, drawn around 100 cluster centres (as
 * real embeddings cluster). 5 tenants x 2 namespaces hold 800 rows each, split
 * A 480 / B 240 / C 80. The ANN threshold is lowered to 2,000 rows for the test, so
 * `big/kb` takes the ANN branch and every other namespace stays exact.
 *
 * ADR 1225 P6b: named `*-postgres-live` so the real-Postgres lane (`npm run ci:pg-live`) runs it.
 * With `OPENWOP_PG_TEST_DSN` set (the lane's scratch database) it runs there and never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool, type PoolClient } from 'pg';
import {
  ADVISORY_LOCK_CLASS, HNSW_EXACT_ONLY, createPgVectorVector, createTableSql, ensureHnswIndex, hnswIndexName, hnswLockKey, nearestSql,
  pgVectorEmbedderIndexTask, pgVectorHnswIndexTask, registerPgVectorAdapter, toVectorLiteral, verifyPgVectorBackend,
  type SqlRunner,
} from '../src/host/vector/pgVectorVector.js';
import { resolveSurface } from '../src/host/surfaceBackends.js';
import type { VectorSurface } from '../src/host/inMemorySurfaces.js';

// ADR 1225 P6b — the real-Postgres lane's scratch database, when the lane runs this file.
const laneDsn = process.env.OPENWOP_PG_TEST_DSN;
const ownDsn = process.env.OPENWOP_PGVECTOR_EMBEDDER_TEST_DSN;
if (ownDsn && !laneDsn) {
  const parsed = new URL(ownDsn);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
    || !parsed.pathname.startsWith('/openwop_vec')) throw new Error('A local dedicated openwop_vec* test database is required');
}
const fixtureDsn = laneDsn ?? ownDsn;
async function isDockerReachable(): Promise<boolean> {
  if (process.env.OPENWOP_SKIP_TESTCONTAINERS === '1') return false;
  try {
    const { execSync } = await import('node:child_process');
    const server = execSync("docker version --format '{{.Server.Version}}'", { timeout: 15_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^\d+\./.test(server);
  } catch { return false; }
}
const live = Boolean(fixtureDsn) || process.env.OPENWOP_PGVECTOR_LIVE === '1' || await isDockerReachable();
if (!live) {
  // eslint-disable-next-line no-console
  console.warn('[pgvector-hnsw-live] no fixture DSN and no Docker — skipping. Set OPENWOP_PGVECTOR_LIVE=1 to require it.');
}

const DIM = 32;
const A = 'openai:text-embedding-3-small@32';
const B = 'google:gemini-embedding-001@32';
const C = 'local:local-hash-v1@32';
const MIN_ROWS = 2000;
const K = 10;
/**
 * The recall this test states for the ANN branch on the seeded set. MEASURED 2026-12-29 on
 * PostgreSQL 15.20 + pgvector 0.8.7, rows and queries seeded: 0.954 to 0.994 over ten index
 * builds at ef_search 100 (the graph build has its own randomness), and ef_search 200 was no
 * better (0.970 to 0.998). Unseeded, two runs read 0.934 and 0.940, which is why it is seeded.
 */
const RECALL_FLOOR = 0.95;
const T = `vec4_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const tables: string[] = [T, `${T}_cent`];
let container: StartedPostgreSqlContainer | null = null;
let pool: Pool | null = null;
let run: SqlRunner;
let dsn = '';
let centres: number[][] = [];

const BOOT_ENV = ['OPENWOP_SURFACE_VECTOR', 'OPENWOP_VECTOR_PG_DSN', 'OPENWOP_VECTOR_PG_DIM', 'OPENWOP_VECTOR_PG_TABLE',
  'OPENWOP_VECTOR_PG_POOL_MAX', 'OPENWOP_VECTOR_PG_HNSW', 'OPENWOP_VECTOR_PG_HNSW_MIN_ROWS', 'OPENWOP_VECTOR_PG_HNSW_EMBEDDER_ID',
  'OPENWOP_VECTOR_PG_HNSW_EF_SEARCH'] as const;
const saved = new Map<string, string | undefined>(BOOT_ENV.map((k) => [k, process.env[k]]));
const restore = () => { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };

/** A table of `vector(DIM)` with the seeded rows (see the header). */
async function seed(table: string, bigRows: number, smallRows: number): Promise<void> {
  await pool!.query(createTableSql(table, DIM));
  // A fixed seed on one session: the rows are the same every run, so the recall
  // floor below measures the index, not the luck of the draw (it read 0.934 and
  // 0.940 on two unseeded runs, and passed on four others).
  const c = await pool!.connect();
  try {
    await c.query('SELECT setseed(0.42)');
    await seedRows(c, table, bigRows, smallRows);
  } finally { c.release(); }
  await pool!.query(`ANALYZE ${table}`);
}
async function seedRows(c: PoolClient, table: string, bigRows: number, smallRows: number): Promise<void> {
  // 12,000 clustered rows of A in one namespace.
  await c.query(`INSERT INTO ${table} (tenant, namespace, id, embedding, embedder_id)
    SELECT 'big', 'kb', 'l' || g, (SELECT array_agg(c.v[d] + (random() - 0.5) * 0.25)::vector FROM generate_series(1, ${DIM}) d), $1
    FROM generate_series(1, ${bigRows}) g JOIN ${T}_cent c ON c.c = g % 100`, [A]);
  // 5 tenants x 2 namespaces, A 60 % / B 30 % / C 10 %.
  await c.query(`INSERT INTO ${table} (tenant, namespace, id, embedding, embedder_id)
    SELECT 't' || (g % 5), 'n' || ((g / 5) % 2), 's' || g,
      (SELECT array_agg(c.v[d] + (random() - 0.5) * 0.25)::vector FROM generate_series(1, ${DIM}) d),
      CASE WHEN (g / 10) % 10 < 6 THEN $1 WHEN (g / 10) % 10 < 9 THEN $2 ELSE $3 END
    FROM generate_series(1, ${smallRows}) g JOIN ${T}_cent c ON c.c = g % 100`, [A, B, C]);
}

function boot(table: string, extra: Record<string, string> = {}): Promise<void> {
  restore();
  Object.assign(process.env, {
    OPENWOP_SURFACE_VECTOR: 'pgvector', OPENWOP_VECTOR_PG_DSN: dsn, OPENWOP_VECTOR_PG_DIM: String(DIM),
    OPENWOP_VECTOR_PG_TABLE: table, OPENWOP_VECTOR_PG_POOL_MAX: '1', OPENWOP_VECTOR_PG_HNSW_MIN_ROWS: String(MIN_ROWS), ...extra,
  });
  registerPgVectorAdapter();
  return verifyPgVectorBackend();
}
/** The registered adapter, as a caller resolves it (the real pool, the SET LOCAL ANN transaction and `annMinRows`).
 *  ADR 1184 review: the first query of a namespace in a process is exact (it learns the size), so a test that
 *  wants the ANN branch queries once first. */
const adapter = (tenantId: string): VectorSurface =>
  resolveSurface<VectorSurface>('vector', () => { throw new Error('memory backend not expected'); }, { tenantId });
/** The exact reference: no `annMinRows`, so `$6` = HNSW_EXACT_ONLY and no index can serve the order. */
const exact = (tenantId: string, table = T) => createPgVectorVector({ tenantId }, { run, dim: DIM, table });
/** mulberry32: a fixed sequence of queries, for the same reason the rows are seeded. */
let rngState = 0x5eed;
const rand = (): number => {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const near = () => {
  const c = centres[Math.floor(rand() * centres.length)]!;
  return c.map((x) => Number((x + (rand() - 0.5) * 0.25).toFixed(4)));
};
type Q = { matches: Array<{ id: string; score: number }> };
const indexValid = async (name: string) => (await run(
  'SELECT i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass($1)', [name])).rows[0]?.valid as boolean | undefined;
/** EXPLAIN ANALYZE of the real statement, through node-pg's unnamed (custom-planned) statement. */
async function plan(table: string, tenant: string, ns: string, embedderId: string, annMin: number): Promise<string> {
  const { rows } = await pool!.query(`EXPLAIN (ANALYZE, COSTS OFF) ${nearestSql(table)}`,
    [toVectorLiteral(near()), tenant, ns, K, embedderId, annMin]);
  return rows.map((r) => String(r['QUERY PLAN'])).join('\n');
}
/** The HNSW scan's line and the line after it ("actual … loops=N" or "never executed"). */
const hnswScan = (p: string, name: string) => p.split('\n').find((l) => l.includes(`Index Scan using ${name}`)) ?? '';

beforeAll(async () => {
  if (!live) return;
  if (!fixtureDsn) container = await new PostgreSqlContainer('pgvector/pgvector:pg16').start();
  dsn = fixtureDsn ?? container!.getConnectionUri();
  pool = new Pool({ connectionString: dsn, max: 4 });
  run = async (sql, params) => pool!.query(sql, params as unknown[]).then((r) => ({ rows: r.rows }));
  await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
  const cc = await pool.connect();
  try {
    await cc.query('SELECT setseed(0.17)');
    await cc.query(`CREATE TABLE ${T}_cent AS SELECT c, (SELECT array_agg(random() - 0.5) FROM generate_series(1, ${DIM}) WHERE c >= 0) AS v
    FROM generate_series(0, 99) c`);
  } finally { cc.release(); }
  centres = (await pool.query(`SELECT v FROM ${T}_cent ORDER BY c`)).rows.map((r) => (r.v as number[]).map(Number));
  await seed(T, 12_000, 8_000);
}, 180_000);

afterAll(async () => {
  restore();
  if (pool) {
    for (const t of tables) { try { await pool.query(`DROP TABLE IF EXISTS ${t}`); } catch { /* ignore */ } }
    try { await pool.end(); } catch { /* ignore */ }
  }
  if (container) { try { await container.stop(); } catch { /* ignore */ } }
}, 60_000);

describe('pgvector HNSW per embedder (live, ADR 1184 VEC-4)', () => {
  const name = hnswIndexName(T, A);

  it.skipIf(!live)('boot is not blocked: the index for the most common embedder builds in the background, after the B-tree', async () => {
    expect(await indexValid(name)).toBeUndefined();
    const started = Date.now();
    await boot(T);
    const bootMs = Date.now() - started;
    const task = pgVectorHnswIndexTask();
    expect(task).not.toBeNull();
    // Boot returned while the build was still running.
    expect(await Promise.race([task!.then(() => 'settled'), new Promise((r) => setTimeout(() => r('pending'), 0))])).toBe('pending');
    expect(await pgVectorEmbedderIndexTask()).toBe('built');
    const buildStarted = Date.now();
    expect(await task).toBe('built');
    // eslint-disable-next-line no-console
    console.log(`[pgvector-hnsw-live] boot ${bootMs} ms; hnsw build settled ${Date.now() - buildStarted} ms after the B-tree`);
    expect(await indexValid(name)).toBe(true);
    const def = String((await run('SELECT indexdef FROM pg_indexes WHERE indexname = $1', [name])).rows[0]!.indexdef);
    expect(def).toContain('USING hnsw (embedding vector_cosine_ops)');
    expect(def).toContain(`WHERE (embedder_id = '${A}'::text)`);
    // Only the current embedder is indexed (B and C have none).
    expect(await indexValid(hnswIndexName(T, B))).toBeUndefined();
    // The next boot finds it valid.
    await boot(T);
    expect(await pgVectorHnswIndexTask()).toBe('present');
  }, 120_000);

  it.skipIf(!live)('the planner uses the partial index for the real query shape on a large namespace, and never runs it for a small one', async () => {
    const big = await plan(T, 'big', 'kb', A, MIN_ROWS);
    expect(hnswScan(big, name)).toMatch(/actual time=.*loops=1/);
    const small = await plan(T, 't1', 'n0', A, MIN_ROWS);
    // Planned (the branch exists) but its one-time filter is false: never executed.
    expect(hnswScan(small, name)).toMatch(/never executed/);
    // Another embedder's query cannot use A's partial index at all.
    const other = await plan(T, 'big', 'kb', B, MIN_ROWS);
    expect(other).not.toContain(name);
    // HNSW_EXACT_ONLY (what HNSW=off sends) never runs the ANN branch.
    expect(hnswScan(await plan(T, 'big', 'kb', A, HNSW_EXACT_ONLY), name)).toMatch(/never executed/);
  }, 60_000);

  it.skipIf(!live)('a query through the registered adapter scans the HNSW index (its own counter moves)', async () => {
    await boot(T);
    await pgVectorHnswIndexTask();
    const scans = async () => {
      await pool!.query('SELECT pg_stat_clear_snapshot()');
      return Number((await pool!.query('SELECT idx_scan FROM pg_stat_user_indexes WHERE indexrelname = $1', [name])).rows[0]?.idx_scan ?? 0);
    };
    // The first query learns big/kb's size (exact); the second takes the ANN branch.
    await adapter('big').query({ namespace: 'kb', vector: near(), topK: K, embedderId: A });
    const before = await scans();
    const r = await adapter('big').query({ namespace: 'kb', vector: near(), topK: K, embedderId: A }) as Q;
    expect(r.matches).toHaveLength(K);
    // Backend stats are flushed when the session goes idle (at most ~10 s later).
    let after = before;
    for (let i = 0; i < 30 && after === before; i++) { await new Promise((res) => setTimeout(res, 500)); after = await scans(); }
    expect(after).toBeGreaterThan(before);
  }, 60_000);

  it.skipIf(!live)(`ANN results match the exact top-${K} with recall >= ${RECALL_FLOOR}; small namespaces are exactly the exact answer`, async () => {
    await boot(T);
    await pgVectorHnswIndexTask();
    await adapter('big').query({ namespace: 'kb', vector: near(), topK: K, embedderId: A });
    let hit = 0; let total = 0; let short = 0;
    for (let i = 0; i < 50; i++) {
      const q = near();
      const got = (await adapter('big').query({ namespace: 'kb', vector: q, topK: K, embedderId: A }) as Q).matches.map((m) => m.id);
      const want = new Set((await exact('big').query({ namespace: 'kb', vector: q, topK: K, embedderId: A }) as Q).matches.map((m) => m.id));
      if (got.length < K) short++;
      hit += got.filter((id) => want.has(id)).length; total += want.size;
    }
    const recall = hit / total;
    // eslint-disable-next-line no-console
    console.log(`[pgvector-hnsw-live] recall@${K} on big/kb (12,000 rows of A): ${recall.toFixed(3)}, short pages: ${short}`);
    expect(short).toBe(0);
    expect(recall).toBeGreaterThanOrEqual(RECALL_FLOOR);
    for (const [tenant, ns, e] of [['t1', 'n0', A], ['t2', 'n1', B], ['t3', 'n0', C]] as const) {
      const q = near();
      const got = (await adapter(tenant).query({ namespace: ns, vector: q, topK: K, embedderId: e }) as Q).matches.map((m) => m.id);
      const want = (await exact(tenant).query({ namespace: ns, vector: q, topK: K, embedderId: e }) as Q).matches.map((m) => m.id);
      expect(got).toEqual(want);
      expect(got).toHaveLength(K);
    }
    // Tenant isolation holds through the ANN branch: big's index rows never reach t1.
    const t1 = (await adapter('t1').query({ namespace: 'kb', vector: near(), topK: K, embedderId: A }) as Q).matches;
    expect(t1).toEqual([]);
  }, 120_000);

  it.skipIf(!live)('a second builder that does not hold the advisory lock backs off; once released, it builds', async () => {
    const t = `${T}_lock`;
    tables.push(t);
    await seed(t, 300, 0);
    const idx = hnswIndexName(t, A);
    const holder = await pool!.connect();
    const c = await pool!.connect();
    try {
      // ADR 1184 review: the lock is per TABLE, taken before the embedder is chosen.
      // The same two-key lock the builder tries (ADVISORY_TRY_LOCK_SQL). The one-key
      // form is a different lock space, so holding it never made the builder back off.
      await holder.query(`SELECT pg_advisory_lock(hashtext($1), ${ADVISORY_LOCK_CLASS})`, [hnswLockKey(t)]);
      const cfg = { mode: 'on' as const, minRows: MIN_ROWS, efSearch: 100 };
      expect(await ensureHnswIndex(c, t, cfg, { lockTimeoutMs: 1000 })).toBe('busy');
      expect(await indexValid(idx)).toBeUndefined();
      await holder.query(`SELECT pg_advisory_unlock(hashtext($1), ${ADVISORY_LOCK_CLASS})`, [hnswLockKey(t)]);
      expect(await ensureHnswIndex(c, t, cfg, { lockTimeoutMs: 1000 })).toBe('built');
      expect(await indexValid(idx)).toBe(true);
    } finally {
      await c.query('SELECT pg_advisory_unlock_all()');
      await c.query('RESET ALL');
      c.release(); holder.release();
    }
  }, 60_000);

  it.skipIf(!live)('OPENWOP_VECTOR_PG_HNSW=off builds nothing; auto below the trigger builds nothing; queries stay exact', async () => {
    const t = `${T}_off`;
    tables.push(t);
    await seed(t, 3000, 0);
    const idx = hnswIndexName(t, A);
    await boot(t, { OPENWOP_VECTOR_PG_HNSW: 'off' });
    expect(await pgVectorHnswIndexTask()).toBe('off');
    expect(await indexValid(idx)).toBeUndefined();
    const q = near();
    const got = (await adapter('big').query({ namespace: 'kb', vector: q, topK: K, embedderId: A }) as Q).matches.map((m) => m.id);
    const want = (await exact('big', t).query({ namespace: 'kb', vector: q, topK: K, embedderId: A }) as Q).matches.map((m) => m.id);
    expect(got).toEqual(want);
    // auto, with the trigger above the largest namespace (3000 rows): below-trigger, no index.
    await boot(t, { OPENWOP_VECTOR_PG_HNSW_MIN_ROWS: '5000' });
    expect(await pgVectorHnswIndexTask()).toBe('below-trigger');
    expect(await indexValid(idx)).toBeUndefined();
  }, 60_000);
});
