/**
 * ADR 1225 D1 / P1 (VEC-5) — the local embedder is labelled keyword matching.
 *
 * `local-hash-v1` is feature hashing: its cosine tracks word overlap, so a collection on
 * it matches words, not meaning. Before this the KB page called it "Embedded by: built-in
 * model" and the model-facing tool text promised "semantic and keyword retrieval" in
 * every configuration. Now ONE predicate (`embedderIsSemantic`, over the ADR 1184 id)
 * answers, and the quality report carries the answer as `embedder.kind`.
 *
 * Sabotage (recorded in the ADR's implementation record): make `embedderIsSemantic`
 * return `true` for `local` ⇒ the predicate leg AND the local-collection leg go red.
 *
 * ADR 1225 D5 (P4): under the pgvector `keyword` fallback the KB stores the document,
 * writes no vector and answers search lexical-only, labelled. Red when the hydrate or the
 * inline upsert ignores `vectorDenseAvailable()`.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollection, ingestDocument, setRetrievalConfig, collectionQuality, searchDetailed, KB_MAINTENANCE_CALLER } from '../src/features/kb/kbService.js';
import { __setVectorDenseAvailableForTest } from '../src/host/vector/pgVectorVector.js';
import { buildHostSurfaceBundle } from '../src/host/inMemorySurfaces.js';
import { registerKbEmbeddingBudget } from '../src/features/kb/embedBudget.js';
import { __setHeadlessEmbedderForTest, __setHostEmbedderForTest, type HeadlessEmbedder } from '../src/host/headlessAi.js';
import { embedderIsSemantic, formatEmbedderId, localEmbedderId } from '../src/host/vector/embedderIdentity.js';
import { embedText, DEFAULT_EMBEDDING_DIMS } from '../src/aiProviders/localEmbedding.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { openStorage } from '../src/storage/index.js';
import { KNOWLEDGE_TOOL_DESCRIPTION, KNOWLEDGE_RETRIEVER_DESCRIPTION } from '../src/host/agentToolProvider.js';

const ORG = 'org-1';
let n = 0;
const tenant = () => `org:kb1225p1-${Date.now()}-${n++}`;

beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kb1225p1-')) });
  initHostExtPersistence(await openStorage('memory://'));
  registerKbEmbeddingBudget();
});
afterEach(() => {
  __setHeadlessEmbedderForTest(null);
  __setHostEmbedderForTest(null);
  delete process.env.OPENWOP_KB_HOST_EMBEDDER;
});

function fake(label: Partial<HeadlessEmbedder> & { model: string; provider: string }): HeadlessEmbedder {
  return { ...label, embed: async (texts) => texts.map((t) => embedText(`${label.model}:${t}`, DEFAULT_EMBEDDING_DIMS)) };
}

async function collectionWith(tenantId: string, cfg: Record<string, unknown> = {}): Promise<string> {
  const c = await createCollection(tenantId, ORG, 'u', { name: 'c' });
  if (Object.keys(cfg).length > 0) await setRetrievalConfig(tenantId, ORG, c.collectionId, 'u', cfg);
  await ingestDocument(tenantId, ORG, 'u', c.collectionId, { title: 'Leave', text: 'Parental leave is sixteen weeks at full pay for every employee.' });
  return c.collectionId;
}

describe('ADR 1225 D1 — embedderIsSemantic', () => {
  it('is false for the local hash and true for every learned provider, BYOK or operator', () => {
    expect(embedderIsSemantic(localEmbedderId(256))).toBe(false);
    expect(embedderIsSemantic(localEmbedderId(DEFAULT_EMBEDDING_DIMS))).toBe(false);
    expect(embedderIsSemantic(formatEmbedderId({ provider: 'openai', model: 'text-embedding-3-small', dim: 1536 }))).toBe(true);
    expect(embedderIsSemantic(formatEmbedderId({ provider: 'google', model: 'gemini-embedding-001', dim: 768, version: 'q1' }))).toBe(true);
    expect(embedderIsSemantic(formatEmbedderId({ provider: 'host-vertex', model: 'gemini-embedding-001', dim: 256 }))).toBe(true);
    // The provider is the id's FIRST component: a model merely named "local…" is not the hash.
    expect(embedderIsSemantic(formatEmbedderId({ provider: 'cohere', model: 'local', dim: 1024 }))).toBe(true);
  });

  it('refuses a malformed id rather than guessing', () => {
    expect(() => embedderIsSemantic('has a space')).toThrow(/embedderId/);
  });
});

describe('ADR 1225 D1 — CollectionQuality.embedder.kind', () => {
  it('a local collection reports keyword; a resolved provider collection reports semantic', async () => {
    __setHeadlessEmbedderForTest(async () => fake({ model: 'text-embedding-3-small', provider: 'openai', funding: 'byok' }));
    const t = tenant();
    const local = await collectionWith(t, { embedder: 'local' });
    const dflt = await collectionWith(t); // no operator embedder ⇒ the deployment default is the local hash
    const byok = await collectionWith(t, { embedder: 'provider' });
    const q = new Map((await collectionQuality(t, ORG, KB_MAINTENANCE_CALLER)).map((c) => [c.collectionId, c]));
    expect(q.get(local)!.embedder).toMatchObject({ mode: 'local', provider: 'local', kind: 'keyword' });
    expect(q.get(dflt)!.embedder).toMatchObject({ mode: 'local', kind: 'keyword' });
    expect(q.get(byok)!.embedder).toMatchObject({ mode: 'provider', provider: 'openai', available: true, kind: 'semantic' });
  });

  it('the operator arm reports semantic', async () => {
    process.env.OPENWOP_KB_HOST_EMBEDDER = 'vertex:gemini-embedding-001';
    __setHostEmbedderForTest(async () => fake({ model: 'gemini-embedding-001', provider: 'vertex', funding: 'host', embedVersion: 'q1' }));
    const t = tenant();
    const dflt = await collectionWith(t);
    const q = (await collectionQuality(t, ORG, KB_MAINTENANCE_CALLER)).find((c) => c.collectionId === dflt)!;
    expect(q.embedder).toMatchObject({ funding: 'host', available: true, kind: 'semantic' });
  });

  it('a provider collection whose embedder does not resolve reports keyword (its search runs lexical-only)', async () => {
    const t = tenant();
    const byok = await collectionWith(t, { embedder: 'provider' });
    const q = (await collectionQuality(t, ORG, KB_MAINTENANCE_CALLER)).find((c) => c.collectionId === byok)!;
    expect(q.embedder).toMatchObject({ mode: 'provider', available: false, kind: 'keyword' });
  });
});

describe('ADR 1225 D1 — the model-facing knowledge tool text', () => {
  it('names the per-collection choice, and promises meaning only where an AI embedding provider is configured', () => {
    for (const text of [KNOWLEDGE_TOOL_DESCRIPTION, KNOWLEDGE_RETRIEVER_DESCRIPTION]) {
      // True in every configuration: a `dense` collection has no keyword channel, and the
      // local hash embedder matches no meaning (#6724 review correction, 2026-12-10).
      expect(text).toMatch(/keyword matching, meaning-based matching, or both, depending on each collection's settings/);
      expect(text).toMatch(/meaning-based matching only where a collection uses an AI embedding provider/);
      expect(text).not.toMatch(/semantic and keyword|plus meaning-based|keyword matching over/);
    }
  });
});

describe('ADR 1225 D5 — the KB under the pgvector keyword fallback', () => {
  afterEach(() => __setVectorDenseAvailableForTest(true));
  const vectorsIn = async (tenantId: string, collectionId: string): Promise<number> => {
    const res = await buildHostSurfaceBundle({ tenantId }).db.vector.query({
      namespace: `${ORG}/${collectionId}`, vector: embedText('parental leave weeks', DEFAULT_EMBEDDING_DIMS), topK: 10,
      embedderId: localEmbedderId(DEFAULT_EMBEDDING_DIMS),
    }) as { matches: unknown[] };
    return res.matches.length;
  };

  it('stores the document, writes no vector, and answers search lexical-only; dense works again once available', async () => {
    const off = tenant();
    __setVectorDenseAvailableForTest(false);
    const cOff = await collectionWith(off, { mode: 'hybrid' });
    const r = await searchDetailed(off, ORG, cOff, 'parental leave', 5, 'hybrid', KB_MAINTENANCE_CALLER);
    expect(r.embedding.mode).toBe('lexical-only');
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits[0]?.text).toMatch(/Parental leave/);
    expect(await vectorsIn(off, cOff)).toBe(0);

    // Positive control: the same path writes and reads vectors when dense is available.
    __setVectorDenseAvailableForTest(true);
    const on = tenant();
    const cOn = await collectionWith(on, { mode: 'hybrid' });
    const r2 = await searchDetailed(on, ORG, cOn, 'parental leave', 5, 'hybrid', KB_MAINTENANCE_CALLER);
    expect(r2.embedding.mode).toBe('local');
    expect(await vectorsIn(on, cOn)).toBeGreaterThan(0);
  });
});
