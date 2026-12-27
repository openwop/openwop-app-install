/**
 * unique-kill: backend/typescript/src/host/vector/pgVectorVector.ts — drop the embedder filter from nearestSql, or score with the wrong operator, and the KB eval on real pgvector falls under the ADR 1225 floor; the gate lane runs memory vectors only
 *
 * Live pgvector integration test — exercises the `pgvector` vector adapter
 * against a REAL Postgres + pgvector instance, closing the one validation
 * boundary the unit tests can't cover (the `<=>` cosine SQL and
 * fixed-dimension `vector(N)` column behaviour).
 *
 * ADR 1225 P6 (D3, the live half): renamed from `pgvector-live.test.ts` so the
 * real-Postgres lane (`npm run ci:pg-live`, `*-postgres-live`) drives it. With
 * `OPENWOP_PG_TEST_DSN` set (the lane's scratch database) it runs there, needs
 * the `vector` extension, and never skips. The second block runs the 200-query
 * KB eval through the registered pgvector adapter and the persisted lexical
 * index, and asserts the same recall@10 floor as the memory run
 * (`kb-0904-fair-fusion.test.ts`). It lives here, not in the
 * `kb-eval-postgres-live.test.ts` D3 named, because the test-file cap had no
 * free slot (2026-12-23).
 *
 * Without the lane DSN it is gated on Docker: skips locally when Docker is absent, and does NOT run in the
 * default gate (`npm run ci` sets OPENWOP_SKIP_TESTCONTAINERS=1). The only runner
 * is `npm run ci:full` (OPENWOP_CI_LIVE=1, `scripts/ci.sh`), which sets
 * OPENWOP_PGVECTOR_LIVE=1. (Hosted CI, which this header used to cite as "the
 * dedicated `pgvector-live` CI job", is disabled.) The gate-lane twin is
 * `pgvector-vector.test.ts`, which pins the SQL text, tenant predicate included.
 * Order: `upsert is idempotent` and `delete removes by id` read the previous
 * case's rows, so this file is not shuffle-safe (no Docker here to verify a
 * rewrite; an honest ceiling, /grade-tests 8f w1). The Docker probe
 * is a TOP-LEVEL await so the `it.skipIf(...)` gate has the right value at
 * collection time (a beforeAll-set flag would still be false when skipIf reads it).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPgVectorVector, createTableSql, registerPgVectorAdapter, verifyPgVectorBackend, verifyPgVectorDimension, type SqlRunner,
} from '../src/host/vector/pgVectorVector.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { floorFailures, loadCorpus, runKbEval, splitBaseline } from '../scripts/kb-eval/harness.js';
import { DEFAULT_EMBEDDING_DIMS } from '../src/aiProviders/localEmbedding.js';

async function isDockerReachable(): Promise<boolean> {
  if (process.env.OPENWOP_SKIP_TESTCONTAINERS === '1') return false;
  try {
    const { execSync } = await import('node:child_process');
    // Generous timeout: a cold `docker info` on a CI runner can take several
    // seconds; a 2s probe spuriously reports "no Docker" and silently skips.
    execSync('docker info > /dev/null 2>&1', { timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

// OPENWOP_PGVECTOR_LIVE=1 (set by `npm run ci:full`'s live lane) HARD-REQUIRES the live
// run: the probe is bypassed, so if Docker is genuinely unavailable the
// container start throws and the job goes RED — a green job then MEANS the live
// path was actually exercised, never a silent skip. Locally (flag unset) it
// probes and skips cleanly when Docker is absent.
const forceLive = process.env.OPENWOP_PGVECTOR_LIVE === '1';
// ADR 1225 P6 — the real-Postgres lane's scratch database, when the lane runs this file.
const laneDsn = process.env.OPENWOP_PG_TEST_DSN;
// Top-level await: resolved BEFORE describe/it collection, so skipIf is correct.
const dockerAvailable = Boolean(laneDsn) || forceLive || await isDockerReachable();
if (!dockerAvailable) {
  // eslint-disable-next-line no-console
  console.warn('[pgvector-live] Docker not reachable — skipping. Set OPENWOP_PGVECTOR_LIVE=1 to require it.');
}

const TABLE = 'host_vectors_test';
const DIM = 3;
let container: StartedPostgreSqlContainer | null = null;
let dsn = '';
let pool: Pool | null = null;
let run: SqlRunner;

beforeAll(async () => {
  if (!dockerAvailable) return;
  // pgvector/pgvector ships Postgres with the `vector` extension available.
  if (!laneDsn) container = await new PostgreSqlContainer('pgvector/pgvector:pg16').start();
  dsn = laneDsn ?? container!.getConnectionUri();
  pool = new Pool({ connectionString: dsn });
  await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
  await pool.query(createTableSql(TABLE, DIM));
  run = async (sql, params) => pool!.query(sql, params as unknown[]).then((r) => ({ rows: r.rows }));
}, 180_000); // first-run image pull can be slow

afterAll(async () => {
  if (pool) { try { await pool.end(); } catch { /* ignore */ } }
  if (container) { try { await container.stop(); } catch { /* ignore */ } }
}, 60_000);

const vec = (tenantId: string) => createPgVectorVector({ tenantId }, { run, dim: DIM, table: TABLE });

describe('pgvector live integration', () => {
  it.skipIf(!dockerAvailable)('checks the real existing column width without altering or dropping tenant data', async () => {
    await expect(verifyPgVectorDimension(run, TABLE, DIM)).resolves.toBeUndefined();
    await expect(verifyPgVectorDimension(run, TABLE, DIM + 1)).rejects.toThrow(/migrate explicitly/i);
    await expect(verifyPgVectorDimension(run, TABLE, DIM)).resolves.toBeUndefined();
  });
  it.skipIf(!dockerAvailable)('upsert + real <=> nearest-neighbour query, ordered with cosine score', async () => {
    const v = vec('t1');
    await v.upsert({ namespace: 'n', items: [
      { id: 'a', vector: [1, 0, 0], metadata: { tag: 'x' } },
      { id: 'b', vector: [0, 1, 0] },
      { id: 'c', vector: [0.9, 0.1, 0] },
    ] });
    const res = await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 2 }) as { matches: Array<{ id: string; score: number; metadata?: unknown }> };
    expect(res.matches.map((m) => m.id)).toEqual(['a', 'c']);  // nearest two by cosine
    expect(res.matches[0].score).toBeCloseTo(1, 5);            // identical vector → cosine sim 1
    expect(res.matches[0].metadata).toEqual({ tag: 'x' });     // jsonb round-trips
  });

  it.skipIf(!dockerAvailable)('upsert is idempotent on (tenant,namespace,id) via ON CONFLICT', async () => {
    const v = vec('t1');
    await v.upsert({ namespace: 'n', items: [{ id: 'a', vector: [0, 0, 1], metadata: { tag: 'y' } }] });
    const res = await v.query({ namespace: 'n', vector: [0, 0, 1], topK: 1 }) as { matches: Array<{ id: string; metadata?: unknown }> };
    expect(res.matches[0].id).toBe('a');
    expect(res.matches[0].metadata).toEqual({ tag: 'y' }); // overwritten, not duplicated
  });

  it.skipIf(!dockerAvailable)('delete removes by id', async () => {
    expect(await vec('t1').delete({ namespace: 'n', ids: ['a', 'missing'] })).toEqual({ deleted: 1 });
  });

  it.skipIf(!dockerAvailable)('isolates tenants in the shared table', async () => {
    await vec('tenant-a').upsert({ namespace: 'n', items: [{ id: 'secret', vector: [1, 1, 1] }] });
    const other = await vec('tenant-b').query({ namespace: 'n', vector: [1, 1, 1], topK: 5 }) as { matches: unknown[] };
    expect(other.matches).toEqual([]);
  });

  it.skipIf(!dockerAvailable)('a document restriction fills the page from the named documents only (ADR 1250)', async () => {
    const v = vec('t-docs');
    const near = Array.from({ length: 5 }, (_v, i) => ({ id: `near:${i}`, vector: [1, i / 100, 0], metadata: { documentId: 'near' } }));
    await v.upsert({ namespace: 'n', items: [...near, { id: 'far:0', vector: [0, 1, 0], metadata: { documentId: 'far' } }, { id: 'far:1', vector: [0, 0, 1], metadata: { documentId: 'far' } }, { id: 'none', vector: [1, 0, 0] }] });
    const ids = async (documentIds?: string[]): Promise<string[]> =>
      ((await v.query({ namespace: 'n', vector: [1, 0.5, 0], topK: 2, ...(documentIds ? { documentIds } : {}) })) as { matches: Array<{ id: string }> }).matches.map((m) => m.id);
    expect((await ids()).some((id) => id.startsWith('far'))).toBe(false);
    expect(await ids(['far'])).toEqual(['far:0', 'far:1']);
    expect(await ids(['unknown'])).toEqual([]);
    expect(await ids([])).toEqual([]);
  });

  it.skipIf(!dockerAvailable)('rejects a dimension mismatch before hitting the DB', async () => {
    await expect(vec('t1').upsert({ namespace: 'n', items: [{ id: 'bad', vector: [1, 2] }] }))
      .rejects.toThrow(/dim 2 != configured 3/);
  });
});

// ADR 1225 P6 (D3 live half) — the KB eval through the REGISTERED pgvector adapter and
// the persisted lexical index, against the floor the memory run holds. Last in the file:
// it registers the adapter process-wide, and restores the environment after.
describe('ADR 1225 D3 — the KB eval on real pgvector', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const ENV = {
    OPENWOP_SURFACE_VECTOR: 'pgvector', OPENWOP_VECTOR_PG_TABLE: 'host_vectors_kbeval', OPENWOP_VECTOR_PG_POOL_MAX: '2',
    // Every collection uses the persisted lexical index, not the in-memory BM25 (default 5,000 chunks).
    OPENWOP_KB_LEXICAL_PERSIST_MIN_CHUNKS: '0',
  } as const;
  const saved: Record<string, string | undefined> = {};

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it.skipIf(!dockerAvailable)('hybrid recall@10 holds the floor, and the dense lanes ran on pgvector', async () => {
    for (const k of [...Object.keys(ENV), 'OPENWOP_VECTOR_PG_DSN', 'OPENWOP_VECTOR_PG_DIM']) saved[k] = process.env[k];
    // The adapter requires the width; the local embedder reads the same variable, so they agree.
    Object.assign(process.env, ENV, { OPENWOP_VECTOR_PG_DSN: dsn, OPENWOP_VECTOR_PG_DIM: String(DEFAULT_EMBEDDING_DIMS) });
    registerPgVectorAdapter();
    await verifyPgVectorBackend();
    initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kbeval-pg-')) });
    initHostExtPersistence(await openStorage('memory://'));

    const report = await runKbEval(loadCorpus(join(here, 'fixtures/kb-eval/corpus.json')), { tenantPrefix: 'kb-eval-pg' });
    const { floors } = splitBaseline(JSON.parse(readFileSync(join(here, '../scripts/kb-eval/baseline.json'), 'utf8')) as unknown);
    // The vectors are in the table, not in process memory: a fallback to the memory
    // backend would pass the floor and prove nothing about pgvector.
    const { rows } = await pool!.query(`SELECT count(*)::int AS n FROM host_vectors_kbeval WHERE tenant LIKE 'kb-eval-pg-%'`);
    expect(rows[0].n, 'the eval wrote its vectors to pgvector').toBeGreaterThan(0);
    // eslint-disable-next-line no-console
    console.log(`[kb-eval pgvector] hybrid r@10 ${report.single.hybrid.overall.recallAt10.toFixed(3)} dense r@10 ${report.single.dense.overall.recallAt10.toFixed(3)} default(${report.default.mode}) r@10 ${report.default.lane.overall.recallAt10.toFixed(3)} multi r@10 ${report.multi.overall.recallAt10.toFixed(3)}`);
    expect(floorFailures(report, floors), 'ADR 1225 D3 floor on real pgvector').toEqual([]);
  }, 600_000);
});
