/**
 * ADR 1250 D3 — the `documentIds` restriction of a vector query on the two in-process
 * backends (pgvector's statement is pinned in `pgvector-vector.test.ts` and runs for real in
 * `pgvector-postgres-live.test.ts`).
 *
 * Red when a backend ranks and cuts to `topK` first and restricts afterwards (the far
 * document's page comes back empty), reads an empty list as "no restriction", lets a row with
 * no `documentId` through, ignores an unreadable restriction, or judges `reembedNeeded` from
 * the restricted rows instead of the namespace.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { buildHostSurfaceBundle, initInMemorySurfaces, type VectorSurface } from '../src/host/inMemorySurfaces.js';
import { createDurableVector } from '../src/host/durable/durableData.js';
import { _setDurableStorageForTesting } from '../src/host/durable/durableKv.js';

let storage: Storage;
beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-vecscope-')) });
  storage = await openStorage('memory://');
  _setDurableStorageForTesting(storage);
});
afterAll(async () => { await storage.close(); });

const backends: Array<[string, () => VectorSurface]> = [
  ['memory', () => buildHostSurfaceBundle({ tenantId: 'scope-t' }).db.vector],
  ['durable', () => createDurableVector({ tenantId: 'scope-t' })],
];

describe.each(backends)('%s: documentIds', (_name, open) => {
  const E = 'local:m@3';
  it('restricts before the cut, on metadata alone', async () => {
    const v = open();
    const near = Array.from({ length: 5 }, (_v, i) => ({ id: `near:${i}`, vector: [1, i / 100, 0], metadata: { documentId: 'near' } }));
    await v.upsert({ namespace: 'docs', embedderId: E, items: [...near, { id: 'far:0', vector: [0.1, 1, 0], metadata: { documentId: 'far' } }, { id: 'far:1', vector: [0, 1, 1], metadata: { documentId: 'far' } }, { id: 'bare', vector: [1, 0, 0] }] });
    const ids = async (extra: Record<string, unknown>): Promise<string[]> =>
      ((await v.query({ namespace: 'docs', vector: [1, 0, 0], topK: 2, embedderId: E, ...extra })) as { matches: Array<{ id: string }> }).matches.map((m) => m.id);
    expect((await ids({})).some((id) => id.startsWith('far')), 'control: the far document is below the page').toBe(false);
    expect(await ids({ documentIds: ['far'] })).toEqual(['far:0', 'far:1']);
    expect(await ids({ documentIds: ['near', 'unknown'] })).toEqual(['near:0', 'near:1']);
    expect(await ids({ documentIds: ['unknown'] })).toEqual([]);
    expect(await ids({ documentIds: [] })).toEqual([]);
    await expect(ids({ documentIds: 'far' })).rejects.toMatchObject({ code: 'vector_document_ids_invalid' });
  });

  it('still reports rows of another embedder anywhere in the namespace', async () => {
    const v = open();
    await v.upsert({ namespace: 'mixed', embedderId: E, items: [{ id: 'a:0', vector: [1, 0, 0], metadata: { documentId: 'a' } }] });
    await v.upsert({ namespace: 'mixed', embedderId: 'openai:x@3', items: [{ id: 'b:0', vector: [1, 0, 0], metadata: { documentId: 'b' } }] });
    const r = await v.query({ namespace: 'mixed', vector: [1, 0, 0], topK: 5, embedderId: E, documentIds: ['a'] });
    expect(r).toMatchObject({ matches: [{ id: 'a:0' }], reembedNeeded: true });
  });
});
