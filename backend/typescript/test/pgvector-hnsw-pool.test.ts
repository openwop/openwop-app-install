/**
 * ADR 1184 (review, HIGH-3 + LOW-3) — the vector pool sends NO `options` startup
 * parameter, so a pooler that refuses one (PgBouncer: "unsupported startup parameter:
 * options") keeps working on upgrade, and a DSN's own `?options=` can no longer silently
 * drop the HNSW settings. The settings ride `SET LOCAL` in a transaction, and only on the
 * ANN branch: once the build task found the index AND an earlier query saw the namespace
 * at or over the threshold.
 *
 * `pg` is mocked: the Pool records its constructor options and every statement (plain
 * pool queries and checked-out clients separately); the dedicated build `Client` reports
 * a valid index, so the build task ends `present`.
 *
 * Red when: the Pool config carries `options` (under any HNSW mode, with or without a DSN
 * `?options=`); an exact query opens a transaction; the ANN query skips `BEGIN; SET
 * LOCAL …` or runs outside it; ANN runs before the build task settled `present`/`built`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pg = vi.hoisted(() => ({
  poolOpts: [] as Array<Record<string, unknown>>,
  poolQueries: [] as Array<{ sql: string; params?: unknown[] }>,
  clientQueries: [] as Array<{ sql: string; params?: unknown[] }>,
  released: [] as unknown[],
  indexValid: true,
  /** HNSW-8 — what `pg_get_indexdef` prints for the index (default: the one we build). */
  indexDef: '' as string,
}));

vi.mock('pg', async (importOriginal) => {
  const original = await importOriginal<typeof import('pg')>();
  const { createHash } = await import('node:crypto');
  const answer = (sql: string, params?: unknown[]): { rows: Array<Record<string, unknown>>; rowCount: number } => {
    if (/format_type/.test(sql)) return { rows: [{ embedding_type: `vector(${process.env.OPENWOP_VECTOR_PG_DIM})` }], rowCount: 1 };
    if (/attname = 'embedder_id' AND NOT attisdropped/.test(sql)) return { rows: [{ present: 1 }], rowCount: 1 };
    // ADR 1184 HNSW-4 (grade fix, c6febb344) — ANN readiness is per embedder, read from the
    // catalog's VALID `<table>_hnsw_<sha10>` names (HNSW_VALID_INDEXES_SQL; it also says
    // `indisvalid`, so it is matched first). Report this embedder's index when valid.
    if (/left\(c\.relname/.test(sql)) {
      const name = `${String(params?.[1])}${createHash('sha256').update('openai:text-embedding-3-small@3').digest('hex').slice(0, 10)}`;
      return pg.indexValid ? { rows: [{ name, def: pg.indexDef }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/indisvalid/.test(sql)) return { rows: [{ valid: pg.indexValid }], rowCount: 1 };
    // ADR 1184 HNSW-5 (grade fix, c6febb344) — a valid index is `present` only when its
    // definition is the one we build; answer with exactly that (else it reads `mismatch`).
    if (/pg_get_indexdef/.test(sql)) return { rows: [{ def: pg.indexDef }], rowCount: 1 };
    if (/extversion/.test(sql)) return { rows: [{ extversion: '0.8.7' }], rowCount: 1 };
    if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ got: true }], rowCount: 1 };
    if (/pg_stats/.test(sql)) return { rows: [{ id: 'openai:text-embedding-3-small@3' }], rowCount: 1 };
    if (/WITH st AS/.test(sql)) {
      return { rows: [{ legacy: 0, stamped: 500, other: 0, mine: 500, id: 'a', metadata: null, score: 0.9 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  class Pool {
    constructor(opts: Record<string, unknown>) { pg.poolOpts.push(opts); }
    async query(sql: string, params?: unknown[]) { pg.poolQueries.push({ sql, ...(params ? { params } : {}) }); return answer(sql, params); }
    async connect() {
      return {
        query: async (sql: string, params?: unknown[]) => { pg.clientQueries.push({ sql, ...(params ? { params } : {}) }); return answer(sql, params); },
        release: (err?: unknown) => { pg.released.push(err); },
      };
    }
  }
  class Client {
    async connect() { /* the dedicated build connection */ }
    async query(sql: string) { return answer(sql); }
    async end() { /* closed */ }
  }
  return { ...original, default: { ...original.default, Pool, Client }, Pool, Client };
});

import {
  HNSW_EXACT_ONLY, pgVectorHnswIndexTask, registerPgVectorAdapter, verifyPgVectorBackend,
} from '../src/host/vector/pgVectorVector.js';
import { resolveSurface } from '../src/host/surfaceBackends.js';
import type { VectorSurface } from '../src/host/inMemorySurfaces.js';

const A = 'openai:text-embedding-3-small@3';
const ENV_KEYS = [
  'OPENWOP_SURFACE_VECTOR', 'OPENWOP_VECTOR_PG_DSN', 'OPENWOP_VECTOR_PG_DIM', 'OPENWOP_VECTOR_PG_POOL_MAX',
  'OPENWOP_VECTOR_PG_HNSW', 'OPENWOP_VECTOR_PG_HNSW_MIN_ROWS', 'OPENWOP_VECTOR_PG_HNSW_EF_SEARCH',
  'OPENWOP_VECTOR_PG_EMBEDDER_INDEX',
] as const;
const saved = new Map<string, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  pg.poolOpts.length = 0; pg.poolQueries.length = 0; pg.clientQueries.length = 0; pg.released.length = 0;
  pg.indexValid = true;
  pg.indexDef = "CREATE INDEX x ON public.host_vectors USING hnsw (embedding vector_cosine_ops) WHERE (embedder_id = 'openai:text-embedding-3-small@3'::text)";
});
afterEach(() => {
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

async function boot(extra: Record<string, string> = {}): Promise<void> {
  Object.assign(process.env, {
    OPENWOP_SURFACE_VECTOR: 'pgvector', OPENWOP_VECTOR_PG_DSN: 'postgres://u:p@127.0.0.1:5432/openwop_vec', OPENWOP_VECTOR_PG_DIM: '3',
    OPENWOP_VECTOR_PG_POOL_MAX: '1', OPENWOP_VECTOR_PG_HNSW_MIN_ROWS: '100', OPENWOP_VECTOR_PG_HNSW_EF_SEARCH: '120', ...extra,
  });
  registerPgVectorAdapter();
  await verifyPgVectorBackend();
}
const adapter = (tenantId: string): VectorSurface =>
  resolveSurface<VectorSurface>('vector', () => { throw new Error('memory backend not expected'); }, { tenantId });
const nearest = (qs: Array<{ sql: string; params?: unknown[] }>) => qs.filter((q) => q.sql.startsWith('WITH st AS'));

describe('pgvector pool — HNSW settings never ride the startup packet (ADR 1184 review)', () => {
  it.each(['auto', 'on', 'off'])('HNSW=%s: the Pool config has no `options`', async (mode) => {
    await boot({ OPENWOP_VECTOR_PG_HNSW: mode });
    expect(pg.poolOpts).toHaveLength(1);
    expect(pg.poolOpts[0]).not.toHaveProperty('options');
  });

  it('a DSN carrying its own ?options= is passed through untouched, and the HNSW settings still apply (SET LOCAL)', async () => {
    await boot({ OPENWOP_VECTOR_PG_DSN: 'postgres://u:p@127.0.0.1:5432/openwop_vec?options=-c%20search_path%3Dapp' });
    expect(pg.poolOpts[0]).not.toHaveProperty('options');
    expect(String(pg.poolOpts[0]!['connectionString'])).toContain('options=');
    expect(await pgVectorHnswIndexTask()).toBe('present');
    const v = adapter('t');
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    expect(pg.clientQueries.map((q) => q.sql)).toContain('BEGIN; SET LOCAL hnsw.iterative_scan = relaxed_order; SET LOCAL hnsw.ef_search = 120');
  });

  it('exact queries are one plain round trip; the ANN query runs inside BEGIN; SET LOCAL …; COMMIT', async () => {
    await boot();
    expect(await pgVectorHnswIndexTask()).toBe('present');
    const v = adapter('t');
    // First query of the namespace: exact, on the pool, no transaction.
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    expect(nearest(pg.poolQueries)).toHaveLength(1);
    expect(nearest(pg.poolQueries)[0]!.params![5]).toBe(HNSW_EXACT_ONLY);
    expect(pg.clientQueries.some((q) => q.sql.startsWith('BEGIN'))).toBe(false);
    // It saw 500 >= 100 rows: the next one takes the ANN branch, in a transaction.
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    const sqls = pg.clientQueries.map((q) => q.sql);
    const begin = sqls.indexOf('BEGIN; SET LOCAL hnsw.iterative_scan = relaxed_order; SET LOCAL hnsw.ef_search = 120');
    const ann = sqls.findIndex((q) => q.startsWith('WITH st AS'));
    expect(begin).toBeGreaterThanOrEqual(0);
    // TXC-N7: the transaction binds the VECTOR's tenant ('t'), not the ambient
    // scope, in the statement between BEGIN and the ANN query.
    expect(sqls[begin + 1]).toBe("SELECT set_config('app.tenant_id', $1, true)");
    expect(pg.clientQueries[begin + 1]!.params).toEqual(['t']);
    expect(ann).toBe(begin + 2);
    expect(sqls[ann + 1]).toBe('COMMIT');
    expect(pg.clientQueries[ann]!.params![5]).toBe(100);
    expect(pg.released).toEqual([false]);
  });

  it('while the index is absent (build task not present/built), a large namespace stays exact and plain', async () => {
    pg.indexValid = false;
    await boot({ OPENWOP_VECTOR_PG_HNSW_MIN_ROWS: '100000' });
    // The trigger is not reached by the mock's empty HAVING answer: below-trigger.
    expect(await pgVectorHnswIndexTask()).toBe('below-trigger');
    const v = adapter('t');
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    expect(pg.clientQueries.some((q) => q.sql.startsWith('BEGIN; SET LOCAL hnsw'))).toBe(false);
    expect(nearest(pg.poolQueries).every((q) => q.params![5] === HNSW_EXACT_ONLY)).toBe(true);
  });

  it('HNSW-8: a valid index under our name that is not the one we build never takes the ANN branch', async () => {
    pg.indexDef = "CREATE INDEX x ON public.host_vectors USING hnsw (embedding vector_l2_ops) WHERE (embedder_id = 'openai:text-embedding-3-small@3'::text)";
    await boot();
    expect(await pgVectorHnswIndexTask()).toBe('mismatch');
    const v = adapter('t');
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    expect(pg.clientQueries.some((q) => q.sql.startsWith('BEGIN; SET LOCAL hnsw'))).toBe(false);
    expect(nearest(pg.poolQueries).every((q) => q.params![5] === HNSW_EXACT_ONLY)).toBe(true);
  });

  it('HNSW=off: never a transaction, every query exact', async () => {
    await boot({ OPENWOP_VECTOR_PG_HNSW: 'off' });
    const v = adapter('t');
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1, embedderId: A });
    expect(pg.clientQueries.some((q) => q.sql.startsWith('BEGIN'))).toBe(false);
    expect(nearest(pg.poolQueries).every((q) => q.params![5] === HNSW_EXACT_ONLY)).toBe(true);
  });
});
