/**
 * ADR 1184 (WS13 VEC-2) — every vector records its embedder, and a query never
 * compares vectors from different embedders.
 *
 * Covers, in the default gate: the identity format; the shared rule
 * (`selectComparable`); the in-memory and durable backends; the pgvector SQL pins
 * (the live semantics are `pgvector-embedder-identity-postgres-live.test.ts`); and the KB
 * wiring — every KB upsert and query carries the local embedder's id.
 *
 * Sabotage-witnessed (run while writing): dropping the `embedderId` filter in the
 * memory or durable query reds "never returns B's rows"; letting legacy rows through
 * after a stamped write reds the migration-window case; removing `embedderId` from any
 * KB call site reds the KB wiring case.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BundleScope, VectorSurface } from '../src/host/inMemorySurfaces.js';
import { buildHostSurfaceBundle, initInMemorySurfaces, writeMemoryEntry } from '../src/host/inMemorySurfaces.js';
import { createDurableMemory } from '../src/host/durable/durableMemory.js';
import { rebuildProductEmbeddings, registerProductEmbeddingCleanup } from '../src/features/discovery/productEmbeddingIndex.js';
import { createProduct, deleteProduct, updateProduct } from '../src/features/commerce/commerceService.js';
import { createDurableVector } from '../src/host/durable/durableData.js';
import { _setDurableStorageForTesting } from '../src/host/durable/durableKv.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { formatEmbedderId, localEmbedderId, readEmbedderId, selectComparable } from '../src/host/vector/embedderIdentity.js';
import { createTableSql, embedderColumnSql, embedderIndexSql, nearestSql, upsertSql } from '../src/host/vector/pgVectorVector.js';
import { registerSurfaceAdapter } from '../src/host/surfaceBackends.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { createCollection, ingestDocument, search } from '../src/features/kb/kbService.js';
import { createSubjectMemoryPort, _resetSubjectMemoryReindexForTesting } from '../src/host/subjectMemory.js';
import { embedText, effectiveEmbedDims } from '../src/aiProviders/localEmbedding.js';

const A = 'openai:text-embedding-3-small@3';
const B = 'google:gemini-embedding-001@3';
type Q = { matches: Array<{ id: string }>; reembedNeeded?: boolean };

describe('embedder identity', () => {
  it('formats provider:model@dim#version and never accepts an empty or spaced id', () => {
    expect(formatEmbedderId({ provider: 'openai', model: 'text-embedding-3-small', dim: 1536 })).toBe('openai:text-embedding-3-small@1536');
    expect(formatEmbedderId({ provider: 'google', model: 'gemini-embedding-001', dim: 768, version: 'q1' })).toBe('google:gemini-embedding-001@768#q1');
    expect(localEmbedderId(256)).toBe('local:local-hash-v1@256');
    // A space in a model name is encoded, not rejected, and does not collide with `_`.
    expect(formatEmbedderId({ provider: 'x', model: 'a b', dim: 2 })).toBe('x:a%20b@2');
    expect(() => formatEmbedderId({ provider: 'x', model: 'm', dim: 0 })).toThrow(/positive integer/);
    expect(readEmbedderId(undefined)).toBeUndefined();
    expect(() => readEmbedderId('')).toThrow(/embedderId/);
    expect(() => readEmbedderId('has space')).toThrow(/embedderId/);
    expect(() => readEmbedderId(42)).toThrow(/embedderId/);
  });

  it('selectComparable: same embedder only; legacy only inside the migration window', () => {
    const legacy: { id: string; embedderId?: string } = { id: 'l' };
    const a = { id: 'a', embedderId: A };
    const b = { id: 'b', embedderId: B };
    // Window open (no stamped row): a stamped query sees legacy, and is told to re-embed.
    expect(selectComparable([legacy], A)).toEqual({ eligible: [legacy], reembedNeeded: true });
    // Window closed by any stamped row: legacy is hidden.
    expect(selectComparable([legacy, a, b], A)).toEqual({ eligible: [a], reembedNeeded: true });
    expect(selectComparable([a], A)).toEqual({ eligible: [a], reembedNeeded: false });
    // A legacy (unstamped) query never sees a stamped row.
    expect(selectComparable([legacy, a], undefined)).toEqual({ eligible: [legacy], reembedNeeded: false });
  });
});

/** Runs the same backend contract over each JSON-row backend. */
function backendContract(name: string, make: (scope: BundleScope) => VectorSurface) {
  describe(`${name} backend`, () => {
    it('two embedders at the same width: a query from A never returns B\'s rows', async () => {
      const v = make({ tenantId: `${name}-t1` });
      await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'a1', vector: [1, 0, 0] }, { id: 'a2', vector: [0, 1, 0] }] });
      // B's row is the exact query vector: if it were compared, it would rank first.
      await v.upsert({ namespace: 'n', embedderId: B, items: [{ id: 'b1', vector: [0, 0, 1] }] });
      const fromA = await v.query({ namespace: 'n', vector: [0, 0, 1], topK: 10, embedderId: A }) as Q;
      expect(fromA.matches.map((m) => m.id).sort()).toEqual(['a1', 'a2']);
      expect(fromA.reembedNeeded).toBe(true); // B's row is in the namespace
      const fromB = await v.query({ namespace: 'n', vector: [0, 0, 1], topK: 10, embedderId: B }) as Q;
      expect(fromB.matches.map((m) => m.id)).toEqual(['b1']);
    });

    it('a per-item embedderId is ignored: the call stamps the row', async () => {
      const v = make({ tenantId: `${name}-t2` });
      await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'x', vector: [1, 0, 0], embedderId: B }] });
      expect((await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: B }) as Q).matches).toEqual([]);
      expect((await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q).matches.map((m) => m.id)).toEqual(['x']);
    });

    it('legacy rows: served during the migration window, hidden after the first stamped write', async () => {
      const v = make({ tenantId: `${name}-t3` });
      await v.upsert({ namespace: 'n', items: [{ id: 'old', vector: [1, 0, 0] }] }); // no embedderId = legacy
      const open = await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q;
      expect(open.matches.map((m) => m.id)).toEqual(['old']);
      expect(open.reembedNeeded).toBe(true);
      await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'new', vector: [0, 1, 0] }] });
      const closed = await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q;
      expect(closed.matches.map((m) => m.id)).toEqual(['new']);
      expect(closed.reembedNeeded).toBe(true); // `old` still needs re-embedding
      // Re-embedding the legacy row clears the signal.
      await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'old', vector: [1, 0, 0] }] });
      const healed = await v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: A }) as Q;
      expect(healed.matches.map((m) => m.id)).toEqual(['old', 'new']);
      expect(healed.reembedNeeded).toBeUndefined();
    });

    it('an unstamped (legacy) query sees legacy rows only', async () => {
      const v = make({ tenantId: `${name}-t4` });
      await v.upsert({ namespace: 'n', items: [{ id: 'old', vector: [1, 0, 0] }] });
      await v.upsert({ namespace: 'n', embedderId: A, items: [{ id: 'new', vector: [1, 0, 0] }] });
      const res = await v.query({ namespace: 'n', vector: [1, 0, 0] }) as Q;
      expect(res.matches.map((m) => m.id)).toEqual(['old']);
      expect(res.reembedNeeded).toBeUndefined();
    });

    it('rejects a malformed embedderId on upsert and query', async () => {
      const v = make({ tenantId: `${name}-t5` });
      await expect(v.upsert({ namespace: 'n', embedderId: '', items: [{ id: 'x', vector: [1, 0, 0] }] })).rejects.toThrow(/embedderId/);
      await expect(v.query({ namespace: 'n', vector: [1, 0, 0], embedderId: 'a b' })).rejects.toThrow(/embedderId/);
    });
  });
}

let storage: Storage;
beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-vec2-')) });
  storage = await openStorage('memory://');
  _setDurableStorageForTesting(storage);
  initHostExtPersistence(storage);
});
afterAll(async () => { _setDurableStorageForTesting(null); await storage.close(); });

backendContract('memory', (scope) => buildHostSurfaceBundle(scope).db.vector);
backendContract('durable', (scope) => createDurableVector(scope));

describe('pgvector SQL (ADR 1184 pins; live semantics in the -live twin)', () => {
  it('a new table carries embedder_id; an old one gains it idempotently, with an index', () => {
    expect(createTableSql('host_vectors', 3)).toContain('metadata jsonb, embedder_id text, PRIMARY KEY');
    expect(embedderColumnSql('host_vectors')).toBe('ALTER TABLE host_vectors ADD COLUMN IF NOT EXISTS embedder_id text');
    // ADR 1184 (review) — CONCURRENTLY, so a large table's build never blocks writes.
    expect(embedderIndexSql('host_vectors'))
      .toBe('CREATE INDEX CONCURRENTLY IF NOT EXISTS host_vectors_embedder_idx ON host_vectors (tenant, namespace, embedder_id)');
    expect(() => embedderColumnSql('x; DROP TABLE y')).toThrow(/unsafe/);
    expect(() => embedderIndexSql('x; DROP TABLE y')).toThrow(/unsafe/);
  });
  it('upsert writes and restamps embedder_id', () => {
    expect(upsertSql('host_vectors')).toContain('(tenant, namespace, id, embedding, metadata, embedder_id) VALUES ($1, $2, $3, $4::vector, $5::jsonb, $6::text)');
    expect(upsertSql('host_vectors')).toContain('embedder_id = EXCLUDED.embedder_id');
  });
  it('nearest compares only the querying embedder, legacy only in the window, tenant-scoped in both scans', () => {
    const sql = nearestSql('host_vectors');
    // ADR 1184 VEC-4 — the D3 predicate, split into branches: two over `$5`'s rows only
    // (ANN at or over `$6`, exact below it), one over legacy rows in the window.
    expect(sql.match(/WHERE embedder_id = \$5::text AND tenant = \$2 AND namespace = \$3 AND st\.mine (>=|<) \$6::int/g)).toHaveLength(2);
    expect(sql).toContain('WHERE embedder_id IS NULL AND tenant = $2 AND namespace = $3 AND ($5::text IS NULL OR st.stamped = 0)');
    expect(sql.match(/tenant = \$2 AND namespace = \$3/g)).toHaveLength(4);
    expect(sql).toContain('count(*) FILTER (WHERE embedder_id IS DISTINCT FROM $5::text)::int AS other');
  });
});

describe('subject memory: the once-per-process re-index converges (ADR 1184 review)', () => {
  beforeAll(() => { delete process.env.OPENWOP_SURFACE_VECTOR; });
  const stamped = () => localEmbedderId(effectiveEmbedDims());
  const vec = (text: string) => embedText(text, effectiveEmbedDims());

  it('re-stamps the memory rows and deletes legacy vectors with no memory row, so a fresh process does not re-index again', async () => {
    const tenantId = 'vec2-mem-1';
    const scope = 'user:u1';
    const port = createSubjectMemoryPort(tenantId);
    const v = buildHostSurfaceBundle({ tenantId }).db.vector;
    await port.write(scope, { content: 'The quarterly budget review is on Friday' });
    const [mine] = (await v.query({ namespace: scope, vector: vec('x'), embedderId: stamped() }) as Q).matches;
    // Pre-upgrade state: the memory row's vector is legacy, plus two legacy vectors whose
    // memory rows are gone (deleted or expired before ADR 1184 stamped anything).
    await v.upsert({ namespace: scope, items: [
      { id: mine!.id, vector: vec('The quarterly budget review is on Friday'), metadata: { content: 'The quarterly budget review is on Friday' } },
      { id: 'stray-1', vector: vec('gone one'), metadata: { content: 'gone one' } },
      { id: 'stray-2', vector: vec('gone two'), metadata: { content: 'gone two' } },
    ] });
    expect((await v.query({ namespace: scope, vector: vec('x'), embedderId: stamped() }) as Q).reembedNeeded).toBe(true);

    _resetSubjectMemoryReindexForTesting(); // a cold start
    const recalled = await port.read(scope, 'budget review');
    expect(recalled.map((r) => r.content)).toEqual(['The quarterly budget review is on Friday']);
    // Converged: no legacy row is left, and the stamped query no longer asks for a re-index,
    // so the next cold start has nothing to trigger on.
    expect((await v.query({ namespace: scope, vector: vec('x'), topK: 50 }) as Q).matches).toEqual([]);
    const after = await v.query({ namespace: scope, vector: vec('x'), topK: 50, embedderId: stamped() }) as Q;
    expect(after.matches.map((m) => m.id)).toEqual([mine!.id]);
    expect(after.reembedNeeded).toBeUndefined();
  });

  it('a scope whose only vectors are stray legacy rows is emptied; stamped rows and other scopes are untouched', async () => {
    const tenantId = 'vec2-mem-2';
    const port = createSubjectMemoryPort(tenantId);
    const v = buildHostSurfaceBundle({ tenantId }).db.vector;
    await v.upsert({ namespace: 'user:empty', items: [{ id: 'stray', vector: vec('orphan'), metadata: { content: 'orphan' } }] });
    await v.upsert({ namespace: 'user:other', items: [{ id: 'keep-legacy', vector: vec('other'), metadata: { content: 'other' } }] });
    await v.upsert({ namespace: 'user:empty', embedderId: B, items: [{ id: 'other-embedder', vector: vec('b'), metadata: { content: 'b' } }] });
    // Another tenant's legacy row in the same namespace is never reached.
    const otherTenant = buildHostSurfaceBundle({ tenantId: 'vec2-mem-2-other' }).db.vector;
    await otherTenant.upsert({ namespace: 'user:empty', items: [{ id: 'theirs', vector: vec('theirs'), metadata: { content: 'theirs' } }] });

    _resetSubjectMemoryReindexForTesting();
    await port.read('user:empty', 'orphan');
    expect((await v.query({ namespace: 'user:empty', vector: vec('x'), topK: 50 }) as Q).matches).toEqual([]);
    expect((await v.query({ namespace: 'user:empty', vector: vec('x'), topK: 50, embedderId: B }) as Q).matches.map((m) => m.id)).toEqual(['other-embedder']);
    expect((await v.query({ namespace: 'user:other', vector: vec('x'), topK: 50 }) as Q).matches.map((m) => m.id)).toEqual(['keep-legacy']);
    expect((await otherTenant.query({ namespace: 'user:empty', vector: vec('x'), topK: 50 }) as Q).matches.map((m) => m.id)).toEqual(['theirs']);
  });
});

describe('subject memory: the legacy sweep never deletes a live row\'s vector (grade-data VEC-1)', () => {
  beforeAll(() => { delete process.env.OPENWOP_SURFACE_VECTOR; });
  const stamped = () => localEmbedderId(effectiveEmbedDims());
  const vec = (text: string) => embedText(text, effectiveEmbedDims());
  const ids = async (v: VectorSurface, scope: string, embedderId?: string) =>
    ((await v.query({ namespace: scope, vector: vec('x'), topK: 5000, ...(embedderId ? { embedderId } : {}) })) as Q).matches.map((m) => m.id).sort();

  /** Pre-upgrade state: `n` live memory rows, each with a LEGACY vector, plus one orphan. */
  async function seedLegacyScope(tenantId: string, scope: string, n: number): Promise<{ v: VectorSurface; live: string[] }> {
    const v = buildHostSurfaceBundle({ tenantId }).db.vector;
    const live: string[] = [];
    for (let i = 0; i < n; i++) live.push((await writeMemoryEntry(tenantId, scope, { content: `fact number ${i}`, tags: [] })).id);
    await v.upsert({ namespace: scope, items: [
      ...live.map((id, i) => ({ id, vector: vec(`fact number ${i}`), metadata: { content: `fact number ${i}` } })),
      { id: 'orphan', vector: vec('gone'), metadata: { content: 'gone' } },
    ] });
    return { v, live };
  }

  it('a scope with 600 rows (over the 500-row read cap): every live row keeps a vector, the orphan is deleted', async () => {
    const tenantId = 'vec1-600';
    const scope = 'user:big';
    const { v, live } = await seedLegacyScope(tenantId, scope, 600);
    _resetSubjectMemoryReindexForTesting();
    await createSubjectMemoryPort(tenantId).read(scope, 'fact number 7');
    // Every live row is re-stamped; nothing legacy is left (the orphan was swept).
    expect(await ids(v, scope, stamped())).toEqual([...live].sort());
    expect(await ids(v, scope)).toEqual([]);
  });

  describe('a scope read that cannot prove it is whole deletes nothing', () => {
    let mode: 'ok' | 'throw' | 'corrupt' = 'ok';
    beforeAll(() => {
      registerSurfaceAdapter('memory', 'vec1-flaky', (scope: BundleScope) => {
        const inner = createDurableMemory(scope);
        return {
          ...inner,
          async readScopeExact(ref: string) {
            if (mode === 'throw') throw new Error('store down');
            if (mode === 'corrupt') await storage.kvSet(`hostsurf:memory:${encodeURIComponent(scope.tenantId)}:${encodeURIComponent(ref)}`, '{not json');
            return inner.readScopeExact!(ref);
          },
        };
      });
      process.env.OPENWOP_SURFACE_MEMORY = 'vec1-flaky';
    });
    afterAll(() => { delete process.env.OPENWOP_SURFACE_MEMORY; });

    for (const failure of ['throw', 'corrupt'] as const) {
      it(`${failure}: the legacy vectors (live and orphan) all survive`, async () => {
        const tenantId = `vec1-fail-${failure}`;
        const scope = 'user:f';
        mode = 'ok';
        const { v, live } = await seedLegacyScope(tenantId, scope, 3);
        mode = failure;
        _resetSubjectMemoryReindexForTesting();
        await createSubjectMemoryPort(tenantId).read(scope, 'fact');
        expect(await ids(v, scope)).toEqual([...live, 'orphan'].sort());
      });
    }
  });
});

describe('product embeddings: an inactive or deleted product\'s vector is deleted (grade-data GEN-W3-5)', () => {
  beforeAll(() => { delete process.env.OPENWOP_SURFACE_VECTOR; });
  it('rebuild drops a deactivated product; the delete seam drops a deleted one', async () => {
    const tenantId = 'gen-w3-5';
    const orgId = 'org-p';
    registerProductEmbeddingCleanup(); // what discovery's registerRoutes does at boot
    const mk = (name: string) => createProduct({ tenantId, orgId, createdBy: 'u', type: 'digital', name, description: name, price: 5, currency: 'USD' });
    const a = await mk('Alpha'); const b = await mk('Bravo'); const c = await mk('Charlie');
    await rebuildProductEmbeddings(tenantId, orgId);
    const v = buildHostSurfaceBundle({ tenantId }).db.vector;
    const ns = `commerce:product:${tenantId}:${orgId}`;
    const present = async () => ((await v.query({ namespace: ns, vector: embedText('x', effectiveEmbedDims()), topK: 50, embedderId: localEmbedderId(effectiveEmbedDims()) })) as Q).matches.map((m) => m.id).sort();
    expect(await present()).toEqual([a.productId, b.productId, c.productId].sort());
    await updateProduct(tenantId, orgId, b.productId, { active: false });
    await rebuildProductEmbeddings(tenantId, orgId);
    expect(await present()).toEqual([a.productId, c.productId].sort());
    await deleteProduct(tenantId, orgId, c.productId);
    expect(await present()).toEqual([a.productId]);
  });
});

describe('KB wiring: every KB vector write and query carries the embedder id', () => {
  const calls: Array<{ verb: 'upsert' | 'query'; embedderId: unknown }> = [];
  beforeAll(() => {
    registerSurfaceAdapter('vector', 'vec2-recorder', (scope: BundleScope): VectorSurface => {
      const inner = createDurableVector(scope);
      return {
        upsert: async (args) => { calls.push({ verb: 'upsert', embedderId: args.embedderId }); return inner.upsert(args); },
        query: async (args) => { calls.push({ verb: 'query', embedderId: args.embedderId }); return inner.query(args); },
        delete: (args) => inner.delete(args),
      };
    });
    process.env.OPENWOP_SURFACE_VECTOR = 'vec2-recorder';
  });
  afterAll(() => { delete process.env.OPENWOP_SURFACE_VECTOR; });

  it('ingest (inline + hydrate) and search all stamp/filter with the local embedder at the configured width', async () => {
    const tenantId = 'vec2-kb';
    const orgId = 'org-1';
    const col = await createCollection(tenantId, orgId, 'actor', { name: 'Docs' });
    await ingestDocument(tenantId, orgId, 'actor', col.collectionId, { title: 'Finance', text: 'The annual budget summary and revenue plan.' });
    await ingestDocument(tenantId, orgId, 'actor', col.collectionId, { title: 'Ops', text: 'The migration runbook covers every step.' });
    const hits = await search(tenantId, orgId, col.collectionId, 'annual budget', 3, 'dense');
    expect(hits.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.verb === 'upsert')).toBe(true);
    expect(calls.some((c) => c.verb === 'query')).toBe(true);
    const expected = localEmbedderId(256); // OPENWOP_VECTOR_PG_DIM unset ⇒ the default width
    expect(calls.filter((c) => c.embedderId !== expected)).toEqual([]);
  });
});

describe('KB: a reembedNeeded search drops the hydrated marker, so the next search re-stamps (grade-data VEC-2)', () => {
  const upserts: string[] = [];
  let inner: VectorSurface | null = null;
  beforeAll(() => {
    registerSurfaceAdapter('vector', 'vec2-rehydrate', (scope: BundleScope): VectorSurface => {
      const v = createDurableVector(scope);
      inner = v;
      return {
        upsert: async (args) => { upserts.push(String(args.namespace)); return v.upsert(args); },
        query: (args) => v.query(args),
        delete: (args) => v.delete(args),
      };
    });
    process.env.OPENWOP_SURFACE_VECTOR = 'vec2-rehydrate';
  });
  afterAll(() => { delete process.env.OPENWOP_SURFACE_VECTOR; });

  it('the flagged search re-hydrates on the next search, once', async () => {
    const tenantId = 'vec2-kb-rehydrate';
    const orgId = 'org-r';
    const col = await createCollection(tenantId, orgId, 'actor', { name: 'Docs' });
    await ingestDocument(tenantId, orgId, 'actor', col.collectionId, { title: 'Finance', text: 'The annual budget summary and revenue plan.' });
    await search(tenantId, orgId, col.collectionId, 'annual budget', 3, 'dense'); // hydrates, marks the collection
    const ns = upserts[upserts.length - 1]!;
    upserts.length = 0;
    await search(tenantId, orgId, col.collectionId, 'annual budget', 3, 'dense');
    expect(upserts).toEqual([]); // marked: a plain search does not re-hydrate
    // A pre-1184 vector lands in the namespace (another process, or an old row).
    await inner!.upsert({ namespace: ns, items: [{ id: 'legacy-chunk', vector: embedText('old', effectiveEmbedDims()), metadata: {} }] });
    await search(tenantId, orgId, col.collectionId, 'annual budget', 3, 'dense'); // reports reembedNeeded
    upserts.length = 0;
    await search(tenantId, orgId, col.collectionId, 'annual budget', 3, 'dense');
    expect(upserts).toEqual([ns]); // the marker was dropped: this search re-stamped the namespace
    upserts.length = 0;
    await search(tenantId, orgId, col.collectionId, 'annual budget', 3, 'dense');
    expect(upserts).toEqual([]); // once per namespace per process: the stray row does not re-hydrate every search
  });
});
