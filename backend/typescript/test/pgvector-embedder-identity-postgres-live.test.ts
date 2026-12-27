/**
 * unique-kill: backend/typescript/src/host/vector/pgVectorVector.ts — drop the embedder filter from the counts CTE
 * or the lateral scan of nearestSql, and a query from embedder A returns B's rows here; the SQL literals in
 * `vector-embedder-identity.test.ts` still match
 *
 * ADR 1184 (WS13 VEC-2) — the embedder rule against a REAL Postgres + pgvector.
 *
 * Pins what the SQL literals in `vector-embedder-identity.test.ts` cannot: that the
 * one-statement `nearestSql` (counts CTE + lateral scan) actually filters by embedder
 * in pgvector, that legacy rows follow the migration-window rule, and that a table
 * created BEFORE `embedder_id` existed is upgraded idempotently with its rows intact.
 *
 * Runs against a task-owned local database (`OPENWOP_PGVECTOR_EMBEDDER_TEST_DSN`, a
 * loopback DSN whose database name starts with `openwop_vec`), else a pgvector
 * testcontainer when Docker is reachable, else skips. `OPENWOP_PGVECTOR_LIVE=1`
 * hard-requires the live run (`npm run ci:full`). Never a production database: each
 * run uses a fresh, randomly named table and drops it.
 *
 * ADR 1225 P6b: named `*-postgres-live` so the real-Postgres lane (`npm run ci:pg-live`) runs it.
 * With `OPENWOP_PG_TEST_DSN` set (the lane's scratch database) it runs there and never skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import {
  ADVISORY_LOCK_CLASS, createPgVectorVector, createTableSql, embedderColumnSql, embedderIndexSql, ensureEmbedderIndex, verifyPgVectorDimension,
  registerPgVectorAdapter, verifyPgVectorBackend, pgVectorEmbedderIndexTask, type SqlRunner,
} from '../src/host/vector/pgVectorVector.js';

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
  console.warn('[pgvector-embedder-identity-live] no fixture DSN and no Docker — skipping. Set OPENWOP_PGVECTOR_LIVE=1 to require it.');
}

const DIM = 3;
const A = 'openai:text-embedding-3-small@3';
const B = 'google:gemini-embedding-001@3';
const TABLE = `vec2_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const OLD_TABLE = `${TABLE}_old`;
let container: StartedPostgreSqlContainer | null = null;
let pool: Pool | null = null;
let run: SqlRunner;
/** Tables created by the boot tests below (dropped in afterAll). */
const bootTables: string[] = [];

beforeAll(async () => {
  if (!live) return;
  if (!fixtureDsn) container = await new PostgreSqlContainer('pgvector/pgvector:pg16').start();
  pool = new Pool({ connectionString: fixtureDsn ?? container!.getConnectionUri(), max: 4 });
  await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
  await pool.query(createTableSql(TABLE, DIM));
  await pool.query(embedderColumnSql(TABLE));
  await pool.query(embedderIndexSql(TABLE));
  run = async (sql, params) => pool!.query(sql, params as unknown[]).then((r) => ({ rows: r.rows }));
}, 180_000);

afterAll(async () => {
  if (pool) {
    for (const t of [TABLE, OLD_TABLE, ...bootTables]) {
      try { await pool.query(`DROP TABLE IF EXISTS ${t}`); } catch { /* ignore */ }
    }
    try { await pool.end(); } catch { /* ignore */ }
  }
  if (container) { try { await container.stop(); } catch { /* ignore */ } }
}, 60_000);

const vec = (tenantId: string, table = TABLE) => createPgVectorVector({ tenantId }, { run, dim: DIM, table });
type Q = { matches: Array<{ id: string; score: number }>; reembedNeeded?: boolean };

describe('pgvector embedder identity (live)', () => {
  it.skipIf(!live)('two embedders at the same width: a query from A never returns B\'s rows', async () => {
    const v = vec('t1');
    await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'a1', vector: [1, 0, 0] }, { id: 'a2', vector: [0, 1, 0] }] });
    await v.upsert({ namespace: 'n', embedderId: B, items: [{ id: 'b1', vector: [0, 0, 1] }] });
    const fromA = await v.query({ namespace: 'n', vector: [0, 0, 1], topK: 10, embedderId: A }) as Q;
    expect(fromA.matches.map((m) => m.id).sort()).toEqual(['a1', 'a2']);
    expect(fromA.reembedNeeded).toBe(true);
    const fromB = await v.query({ namespace: 'n', vector: [0, 0, 1], topK: 10, embedderId: B }) as Q;
    expect(fromB.matches.map((m) => m.id)).toEqual(['b1']);
    expect(fromB.matches[0]!.score).toBeCloseTo(1, 5);
    // The row really carries its stamp.
    const { rows } = await run(`SELECT id, embedder_id FROM ${TABLE} WHERE tenant = 't1' ORDER BY id`, []);
    expect(rows).toEqual([{ id: 'a1', embedder_id: A }, { id: 'a2', embedder_id: A }, { id: 'b1', embedder_id: B }]);
  });

  it.skipIf(!live)('legacy rows: served in the migration window, hidden after the first stamped write; empty namespace is not an error', async () => {
    const v = vec('t2');
    expect(await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A })).toEqual({ matches: [] });
    await v.upsert({ namespace: 'n', items: [{ id: 'old', vector: [1, 0, 0] }] }); // legacy
    const open = await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q;
    expect(open.matches.map((m) => m.id)).toEqual(['old']);
    expect(open.reembedNeeded).toBe(true);
    await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'new', vector: [0, 1, 0] }] });
    const closed = await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q;
    expect(closed.matches.map((m) => m.id)).toEqual(['new']);
    expect(closed.reembedNeeded).toBe(true);
    // A legacy (unstamped) query sees legacy rows only.
    expect((await v.query({ namespace: 'n', vector: [0, 1, 0] }) as Q).matches.map((m) => m.id)).toEqual(['old']);
    // Re-embedding restamps through ON CONFLICT and clears the signal.
    await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'old', vector: [1, 0, 0] }] });
    const healed = await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q;
    expect(healed.matches.map((m) => m.id)).toEqual(['old', 'new']);
    expect(healed.reembedNeeded).toBeUndefined();
  });

  it.skipIf(!live)('the embedder counts are tenant-scoped: another tenant\'s rows never raise the signal', async () => {
    await vec('t3-other').upsert({ namespace: 'n', embedderId: B, items: [{ id: 'x', vector: [1, 0, 0] }] });
    await vec('t3').upsert({ namespace: 'n', embedderId: A, items: [{ id: 'y', vector: [1, 0, 0] }] });
    expect(await vec('t3').query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q)
      .toEqual({ matches: [{ id: 'y', score: expect.closeTo(1, 5) as unknown as number, metadata: undefined }] });
  });

  it.skipIf(!live)('upgrades a table created before embedder_id: idempotent, rows kept as legacy', async () => {
    // The pre-ADR-1184 DDL, verbatim.
    await pool!.query(`CREATE TABLE ${OLD_TABLE} (tenant text NOT NULL, namespace text NOT NULL, id text NOT NULL, `
      + `embedding vector(${DIM}) NOT NULL, metadata jsonb, PRIMARY KEY (tenant, namespace, id))`);
    await pool!.query(`INSERT INTO ${OLD_TABLE} (tenant, namespace, id, embedding, metadata) VALUES ('t4', 'n', 'pre', '[1,0,0]', '{"k":1}')`);
    // Boot order: CREATE IF NOT EXISTS (a no-op on the old table), verify, upgrade — twice.
    for (let i = 0; i < 2; i++) {
      await pool!.query(createTableSql(OLD_TABLE, DIM));
      await verifyPgVectorDimension(run, OLD_TABLE, DIM);
      await pool!.query(embedderColumnSql(OLD_TABLE));
      await pool!.query(embedderIndexSql(OLD_TABLE));
    }
    const cols = await run(`SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'embedder_id' AND NOT attisdropped`, [OLD_TABLE]);
    expect(cols.rows[0]!.n).toBe(1);
    const idx = await run(`SELECT count(*)::int AS n FROM pg_indexes WHERE tablename = $1 AND indexname = $2`, [OLD_TABLE, `${OLD_TABLE}_embedder_idx`]);
    expect(idx.rows[0]!.n).toBe(1);
    const v = vec('t4', OLD_TABLE);
    const res = await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q & { matches: Array<{ metadata?: unknown }> };
    expect(res.matches.map((m) => m.id)).toEqual(['pre']); // migration window: the legacy row still serves
    expect(res.matches[0]!.metadata).toEqual({ k: 1 });
    expect(res.reembedNeeded).toBe(true);
  });
});

/**
 * ADR 1184 (review) — the REAL boot path (`registerPgVectorAdapter` + `verifyPgVectorBackend`)
 * against a pre-ADR table. Pins: the column is added under a bounded lock wait, the index is
 * built CONCURRENTLY after boot and never blocks it, a held lock never hangs or loops the boot,
 * and an INVALID index left by a cancelled build is replaced.
 */
describe('pgvector embedder upgrade at boot (live)', () => {
  const BOOT_ENV = ['OPENWOP_SURFACE_VECTOR', 'OPENWOP_VECTOR_PG_DSN', 'OPENWOP_VECTOR_PG_DIM', 'OPENWOP_VECTOR_PG_TABLE',
    'OPENWOP_VECTOR_PG_POOL_MAX', 'OPENWOP_VECTOR_PG_DDL_LOCK_TIMEOUT_MS', 'OPENWOP_VECTOR_PG_DDL_ATTEMPTS',
    'OPENWOP_VECTOR_PG_DDL_BACKOFF_MS', 'OPENWOP_VECTOR_PG_INDEX_LOCK_TIMEOUT_MS', 'OPENWOP_VECTOR_PG_EMBEDDER_INDEX'] as const;
  const saved = new Map<string, string | undefined>(BOOT_ENV.map((k) => [k, process.env[k]]));
  const restore = () => { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };

  /** A pre-ADR-1184 table holding `rows` legacy rows; returns its name. */
  async function oldTable(rows: number): Promise<string> {
    const t = `${TABLE}_b${bootTables.length}`;
    bootTables.push(t);
    await pool!.query(`CREATE TABLE ${t} (tenant text NOT NULL, namespace text NOT NULL, id text NOT NULL, `
      + `embedding vector(${DIM}) NOT NULL, metadata jsonb, PRIMARY KEY (tenant, namespace, id))`);
    await pool!.query(`INSERT INTO ${t} (tenant, namespace, id, embedding, metadata) `
      + `SELECT 't' || (g % 20), 'n', 'r' || g, '[1,0,0]', NULL FROM generate_series(1, ${rows}) g`);
    return t;
  }
  function boot(table: string, extra: Record<string, string> = {}) {
    restore();
    Object.assign(process.env, {
      OPENWOP_SURFACE_VECTOR: 'pgvector', OPENWOP_VECTOR_PG_DSN: fixtureDsn ?? container!.getConnectionUri(),
      OPENWOP_VECTOR_PG_DIM: String(DIM), OPENWOP_VECTOR_PG_TABLE: table, OPENWOP_VECTOR_PG_POOL_MAX: '1', ...extra,
    });
    registerPgVectorAdapter();
    return verifyPgVectorBackend();
  }
  const hasColumn = async (t: string) => (await run(
    `SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'embedder_id' AND NOT attisdropped`, [t])).rows[0]!.n === 1;
  const indexValid = async (t: string) => (await run(
    'SELECT i.indisvalid AS valid FROM pg_index i WHERE i.indexrelid = to_regclass($1)', [`${t}_embedder_idx`])).rows[0]?.valid as boolean | undefined;
  /** A second session holding `mode` on `t` until released. */
  async function holdLock(t: string, mode: string): Promise<() => Promise<void>> {
    const c = await pool!.connect();
    await c.query('BEGIN');
    await c.query(`LOCK TABLE ${t} IN ${mode} MODE`);
    return async () => { await c.query('ROLLBACK'); c.release(); };
  }

  afterAll(restore);

  it.skipIf(!live)('a pre-existing table with rows: boot adds the column, then builds the index CONCURRENTLY in the background', async () => {
    const t = await oldTable(5000);
    await boot(t);
    expect(await hasColumn(t)).toBe(true);
    expect(await pgVectorEmbedderIndexTask()).toBe('built');
    expect(await indexValid(t)).toBe(true);
    // The rows survived as legacy rows and still filter by embedder.
    const v = vec('t1', t);
    expect((await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 3, embedderId: A }) as Q).reembedNeeded).toBe(true);
    await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'fresh', vector: [0, 1, 0] }] });
    await v.upsert({ namespace: 'n', embedderId: B, items: [{ id: 'other', vector: [0, 1, 0] }] });
    expect((await v.query({ namespace: 'n', vector: [0, 1, 0], topK: 10, embedderId: A }) as Q).matches.map((m) => m.id)).toEqual(['fresh']);
    // The next boot finds the column and a valid index: no DDL, no dedicated connection.
    await boot(t);
    expect(await pgVectorEmbedderIndexTask()).toBe('present');
  }, 60_000);

  it.skipIf(!live)('a lock held through every attempt fails the boot check in bounded time with an operator message, and the next boot recovers', async () => {
    const t = await oldTable(10);
    const release = await holdLock(t, 'ACCESS SHARE'); // a long scan from an old revision
    const started = Date.now();
    try {
      await expect(boot(t, { OPENWOP_VECTOR_PG_DDL_LOCK_TIMEOUT_MS: '200', OPENWOP_VECTOR_PG_DDL_ATTEMPTS: '2', OPENWOP_VECTOR_PG_DDL_BACKOFF_MS: '50' }))
        .rejects.toThrow(/could not add the embedder_id column .*conflicting lock through 2 attempts of 200 ms.*previous one keeps serving/s);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(await hasColumn(t)).toBe(false);
      expect(pgVectorEmbedderIndexTask()).toBeNull(); // never started for a failed boot
    } finally {
      await release();
    }
    await boot(t);
    expect(await hasColumn(t)).toBe(true);
    expect(await pgVectorEmbedderIndexTask()).toBe('built');
  }, 60_000);

  it.skipIf(!live)('once the column exists, boot takes no table lock: it completes even while another session holds ACCESS EXCLUSIVE; a blocked index build is deferred, not fatal', async () => {
    const t = await oldTable(10);
    await pool!.query(embedderColumnSql(t)); // upgraded earlier; index never built
    const release = await holdLock(t, 'ACCESS EXCLUSIVE');
    try {
      await boot(t, { OPENWOP_VECTOR_PG_INDEX_LOCK_TIMEOUT_MS: '300' });
      expect(await pgVectorEmbedderIndexTask()).toBe('deferred');
    } finally {
      await release();
    }
    expect(await indexValid(t)).toBeUndefined();
    // Queries stay correct on the PK range without the index.
    const v = vec('t2', t);
    await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'a', vector: [1, 0, 0] }] });
    await v.upsert({ namespace: 'n', embedderId: B, items: [{ id: 'b', vector: [1, 0, 0] }] });
    expect((await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 10, embedderId: B }) as Q).matches.map((m) => m.id)).toEqual(['b']);
    // The next boot builds it.
    await boot(t);
    expect(await pgVectorEmbedderIndexTask()).toBe('built');
  }, 60_000);

  it.skipIf(!live)('an INVALID index left by a cancelled concurrent build is dropped and rebuilt; a second builder backs off', async () => {
    const t = await oldTable(10);
    await pool!.query(embedderColumnSql(t));
    // A failed CONCURRENTLY build leaves an invalid index under the name (duplicates break UNIQUE).
    await expect(pool!.query(`CREATE UNIQUE INDEX CONCURRENTLY ${t}_embedder_idx ON ${t} (namespace)`)).rejects.toThrow();
    expect(await indexValid(t)).toBe(false);
    // Another instance holding the builder lock: this one backs off and drops nothing.
    const holder = await pool!.connect();
    // The same two-key lock the builder tries (ADVISORY_TRY_LOCK_SQL); the one-key form
    // is a different lock space and never made the second builder back off.
    await holder.query(`SELECT pg_advisory_lock(hashtext($1), ${ADVISORY_LOCK_CLASS})`, [`openwop:embedder_idx:${t}_embedder_idx`]);
    const c = await pool!.connect();
    try {
      expect(await ensureEmbedderIndex(c, t, { lockTimeoutMs: 1000 })).toBe('busy');
      expect(await indexValid(t)).toBe(false);
      await holder.query(`SELECT pg_advisory_unlock(hashtext($1), ${ADVISORY_LOCK_CLASS})`, [`openwop:embedder_idx:${t}_embedder_idx`]);
      expect(await ensureEmbedderIndex(c, t, { lockTimeoutMs: 1000 })).toBe('built');
    } finally {
      await c.query('SELECT pg_advisory_unlock_all()');
      await c.query('RESET ALL');
      c.release(); holder.release();
    }
    expect(await indexValid(t)).toBe(true);
    const def = await run('SELECT indexdef FROM pg_indexes WHERE indexname = $1', [`${t}_embedder_idx`]);
    expect(String(def.rows[0]!.indexdef)).toMatch(/\(tenant, namespace, embedder_id\)/);
  }, 60_000);
});

describe('subject memory re-index over pgvector (live, grade-data VEC-1)', () => {
  it.skipIf(!live)('600 live rows (over the 500-row read cap) with legacy vectors: all re-stamped, none deleted; only the orphan goes', async () => {
    const { initInMemorySurfaces, writeMemoryEntry } = await import('../src/host/inMemorySurfaces.js');
    const { registerSurfaceAdapter } = await import('../src/host/surfaceBackends.js');
    const { createSubjectMemoryPort, _resetSubjectMemoryReindexForTesting } = await import('../src/host/subjectMemory.js');
    const { embedText, effectiveEmbedDims } = await import('../src/aiProviders/localEmbedding.js');
    const { localEmbedderId } = await import('../src/host/vector/embedderIdentity.js');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-vec1-live-')) });
    const dim = effectiveEmbedDims();
    const table = `${TABLE}_mem`;
    bootTables.push(table);
    await pool!.query(createTableSql(table, dim));
    await pool!.query(embedderColumnSql(table));
    await pool!.query(embedderIndexSql(table));
    registerSurfaceAdapter('vector', 'vec1-pg-live', (scope) => createPgVectorVector(scope, { run, dim, table }));
    const saved = process.env.OPENWOP_SURFACE_VECTOR;
    process.env.OPENWOP_SURFACE_VECTOR = 'vec1-pg-live';
    try {
      const tenantId = 'vec1-live';
      const scope = 'user:big';
      const v = createPgVectorVector({ tenantId }, { run, dim, table });
      const live: string[] = [];
      for (let i = 0; i < 600; i++) live.push((await writeMemoryEntry(tenantId, scope, { content: `fact number ${i}`, tags: [] })).id);
      await v.upsert({ namespace: scope, items: [
        ...live.map((id, i) => ({ id, vector: embedText(`fact number ${i}`, dim), metadata: { content: `fact number ${i}` } })),
        { id: 'orphan', vector: embedText('gone', dim), metadata: { content: 'gone' } },
      ] });
      _resetSubjectMemoryReindexForTesting();
      await createSubjectMemoryPort(tenantId).read(scope, 'fact number 7');
      const { rows } = await run(`SELECT embedder_id, count(*)::int AS n FROM ${table} WHERE tenant = $1 AND namespace = $2 GROUP BY embedder_id`, [tenantId, scope]);
      expect(rows).toEqual([{ embedder_id: localEmbedderId(dim), n: 600 }]);
      const ids = await run(`SELECT id FROM ${table} WHERE tenant = $1 AND namespace = $2`, [tenantId, scope]);
      expect(ids.rows.map((r) => String(r.id)).sort()).toEqual([...live].sort());
    } finally {
      if (saved === undefined) delete process.env.OPENWOP_SURFACE_VECTOR; else process.env.OPENWOP_SURFACE_VECTOR = saved;
    }
  }, 120_000);
});
