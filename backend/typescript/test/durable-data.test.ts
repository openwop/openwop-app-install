/**
 * Durable host-surface adapters for host.db.vector / host.db.search /
 * host.db.nosql (`src/host/durable/durableData.ts` + `queryHelpers.ts`; the
 * Phase 2 durable surfaces registered by `initDurableSurfaces`), exercised on the
 * dialect-agnostic sqlite store. TST-CWD-1. Tenant isolation for these surfaces
 * is durable-isolation.test.ts (CTI-1).
 *
 * Red when (sabotage-witnessed, wave 69): vector results sort ascending; search
 * scores ignore term frequency or `delete` stops removing the indexed doc;
 * nosql ignores `$unset`, the `$`-operator filter guard is removed, projection
 * includes nothing, or `upsert:true` stops inserting.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { VectorSurface, SearchSurface, NoSqlSurface } from '../src/host/inMemorySurfaces.js';
import { createDurableVector, createDurableSearch, createDurableNosql } from '../src/host/durable/durableData.js';
import { _setDurableStorageForTesting } from '../src/host/durable/durableKv.js';
import { _resetVectorScanForTesting, largestScannedVectorNamespace, vectorScanLimitMode, VECTOR_SCAN_LIMIT_DEFAULT_FROM } from '../src/host/durable/vectorScanLimit.js';
import { applyInstallVectorScanLimitDefault } from '../src/host/runRetentionDefault.js';

let storage: Storage;
beforeAll(async () => { storage = await openStorage('memory://'); _setDurableStorageForTesting(storage); });
afterAll(async () => { await storage.close(); });

describe('durable vector surface', () => {
  const v: VectorSurface = createDurableVector({ tenantId: 'vec-t' });
  it('upsert + nearest-neighbour query (cosine, topK) + delete', async () => {
    await v.upsert({ namespace: 'n', items: [
      { id: 'a', vector: [1, 0, 0], metadata: { tag: 'x' } },
      { id: 'b', vector: [0, 1, 0] },
      { id: 'c', vector: [0.9, 0.1, 0] },
    ] });
    const res = await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 2 }) as { matches: Array<{ id: string; metadata?: unknown }> };
    expect(res.matches.map((m) => m.id)).toEqual(['a', 'c']); // closest two
    expect(res.matches[0].metadata).toEqual({ tag: 'x' });
    expect(await v.delete({ namespace: 'n', ids: ['a'] })).toEqual({ deleted: 1 });
    const res2 = await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1 }) as { matches: Array<{ id: string }> };
    expect(res2.matches[0].id).toBe('c');
  });
});

describe('durable search surface', () => {
  const s: SearchSurface = createDurableSearch({ tenantId: 'srch-t' });
  it('index + bag-of-words query ranks by term frequency', async () => {
    await s.index({ index: 'i', docs: [
      { id: '1', fields: { title: 'the quick brown fox' } },
      { id: '2', fields: { title: 'quick quick rabbit' } },
      { id: '3', fields: { title: 'slow turtle' } },
    ] });
    const res = await s.query({ index: 'i', q: 'quick' }) as { hits: Array<{ id: string }> };
    expect(res.hits.map((h) => h.id)).toEqual(['2', '1']); // doc 2 has 'quick' twice
    expect(await s.query({ index: 'i', q: 'nonexistent' })).toEqual({ hits: [] });
    expect(await s.delete({ index: 'i', ids: ['2'] })).toEqual({ deleted: 1 });
    // …and the doc is really gone from the index, not just counted.
    expect(((await s.query({ index: 'i', q: 'quick' })) as { hits: Array<{ id: string }> }).hits.map((h) => h.id)).toEqual(['1']);
  });
});

describe('durable nosql surface', () => {
  const n: NoSqlSurface = createDurableNosql({ tenantId: 'no-t' });
  it('insert assigns _id; find with filter/sort/limit/projection', async () => {
    const ins = await n.insert({ datasource: 'd', collection: 'c', docs: [
      { name: 'a', age: 30 }, { name: 'b', age: 20 }, { name: 'c', age: 40 },
    ] }) as { inserted: number; ids: string[] };
    expect(ins.inserted).toBe(3);
    const found = await n.find({ datasource: 'd', collection: 'c', sort: { age: 1 }, limit: 2, projection: { name: 1 } }) as { docs: Array<Record<string, unknown>> };
    expect(found.docs.map((d) => d.name)).toEqual(['b', 'a']);
    expect(found.docs[0]).not.toHaveProperty('age'); // projected out
  });
  it('exact-match filter; update $set/$unset; delete', async () => {
    await n.insert({ datasource: 'd', collection: 'u', docs: [{ _id: 'x', status: 'new', tmp: 1 }] });
    const upd = await n.update({ datasource: 'd', collection: 'u', filter: { status: 'new' }, update: { $set: { status: 'done' }, $unset: { tmp: '' } } }) as { matched: number };
    expect(upd.matched).toBe(1);
    const after = await n.find({ datasource: 'd', collection: 'u', filter: { _id: 'x' } }) as { docs: Array<Record<string, unknown>> };
    expect(after.docs[0]).toEqual({ _id: 'x', status: 'done' });
    expect(await n.delete({ datasource: 'd', collection: 'u', filter: { _id: 'x' } })).toEqual({ deleted: 1 });
  });
  it('rejects $-operator injection in filters', async () => {
    await expect(n.find({ datasource: 'd', collection: 'c', filter: { age: { $gt: 10 } } }))
      .rejects.toThrow(/not supported/);
  });
  it('upsert creates when no match', async () => {
    const res = await n.update({ datasource: 'd', collection: 'up', filter: { k: 'v' }, update: { $set: { a: 1 } }, upsert: true }) as { matched: number; upsertedId?: string };
    expect(res.matched).toBe(0);
    expect(typeof res.upsertedId).toBe('string');
    // The inserted doc is the filter merged with the $set, under the minted id.
    const back = await n.find({ datasource: 'd', collection: 'up', filter: { k: 'v' } }) as { docs: Array<Record<string, unknown>> };
    expect(back.docs).toEqual([{ k: 'v', a: 1, _id: res.upsertedId }]);
  });
});

// ADR 1225 D4 (VEC-9). Red when: a query is refused; the limit counts an overwrite as
// growth; `warn` refuses; an unscanned namespace is refused on a guess; the install
// default enforces on an older install or warns on a new one; the env var does not win.
describe('ADR 1225 D4 — the full-scan vector limit', () => {
  const ENV = ['OPENWOP_VECTOR_SCAN_LIMIT', 'OPENWOP_VECTOR_SCAN_MAX_ROWS', 'OPENWOP_VECTOR_SCAN_WARN_ROWS'] as const;
  // The remembered sizes are process-wide: a file that ran earlier in this worker leaves its own.
  beforeEach(() => { _resetVectorScanForTesting(); });
  afterEach(() => { _resetVectorScanForTesting(); for (const k of ENV) delete process.env[k]; });
  const item = (id: string) => ({ id, vector: [1, 0, 0] });
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));

  it('enforce refuses growth past the limit, never a query, and never an overwrite', async () => {
    process.env.OPENWOP_VECTOR_SCAN_LIMIT = 'enforce';
    process.env.OPENWOP_VECTOR_SCAN_MAX_ROWS = '3';
    const v = createDurableVector({ tenantId: 'scan-enf' });
    // Not scanned by this process yet: a bound, not a guess, so the first write passes.
    expect(await code(v.upsert({ namespace: 'n', items: [item('a'), item('b'), item('c')] }))).toBe('ok');
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1 });
    expect(largestScannedVectorNamespace()).toBe(3);
    expect(await code(v.upsert({ namespace: 'n', items: [item('d')] }))).toBe('vector_namespace_scan_limit');
    // An overwrite of rows that exist is not growth.
    expect(await code(v.upsert({ namespace: 'n', items: [item('a'), item('b')] }))).toBe('ok');
    // Stored data stays readable at and over the limit.
    const res = await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 5 }) as { matches: unknown[] };
    expect(res.matches).toHaveLength(3);
    // A delete makes room.
    await v.delete({ namespace: 'n', ids: ['c'] });
    expect(await code(v.upsert({ namespace: 'n', items: [item('d')] }))).toBe('ok');
  });

  it('warn (the default until the install default is applied) never refuses', async () => {
    process.env.OPENWOP_VECTOR_SCAN_MAX_ROWS = '2';
    process.env.OPENWOP_VECTOR_SCAN_WARN_ROWS = '1';
    expect(vectorScanLimitMode()).toBe('warn');
    const v = createDurableVector({ tenantId: 'scan-warn' });
    await v.upsert({ namespace: 'n', items: [item('a'), item('b')] });
    await v.query({ namespace: 'n', vector: [1, 0, 0], topK: 1 });
    expect(await code(v.upsert({ namespace: 'n', items: [item('c'), item('d')] }))).toBe('ok');
  });

  it('the install default: enforce from the release that ships it, warn on every older install; the env var wins', async () => {
    const at = (stamp: string | null) => ({ getAppMeta: async () => stamp }) as unknown as Storage;
    expect(await applyInstallVectorScanLimitDefault(at(VECTOR_SCAN_LIMIT_DEFAULT_FROM))).toBe('enforce');
    expect(vectorScanLimitMode()).toBe('enforce');
    process.env.OPENWOP_VECTOR_SCAN_LIMIT = 'warn';
    expect(vectorScanLimitMode()).toBe('warn');
    delete process.env.OPENWOP_VECTOR_SCAN_LIMIT;
    for (const older of ['0.26.1', `pre:${VECTOR_SCAN_LIMIT_DEFAULT_FROM}`, null]) {
      expect(await applyInstallVectorScanLimitDefault(at(older))).toBe('warn');
    }
    process.env.OPENWOP_VECTOR_SCAN_LIMIT = 'enforce';
    expect(vectorScanLimitMode()).toBe('enforce');
  });
});
