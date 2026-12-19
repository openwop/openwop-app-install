/**
 * ADR 1250 — folder and grouped tags on knowledge documents, at the service.
 *
 * What is pinned, and what turns it red:
 *  - the limits refuse, and never cut (raise or drop a check in `documentLabels.ts`);
 *  - a filtered search ranks ONLY matching documents, and finds one that ranks below the
 *    unfiltered page. The control asserts that it does rank below (filter the returned page
 *    instead of passing `documentIds` / `only` ⇒ the filtered result is empty);
 *  - an unknown tag, and a collection of unlabelled old rows, return nothing (treat an empty
 *    id set as "no filter" ⇒ red);
 *  - a label edit keeps what another writer stored in between, and the re-chunk count and the
 *    stable-id replace keep a label stored in between (a blind put, the old single try in
 *    `reconcileChunkCounts`, or a replace that reads the labels before the delete ⇒ red).
 *
 * Interference is injected at the storage seam: `beforeSwap` / `beforeRemove` run once, just
 * before the KB's own compare-and-swap or delete of a document row reaches storage.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { __setHeadlessEmbedderForTest } from '../src/host/headlessAi.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { exportSubjectKb, bulkUpdateDocumentLabels, createCollection, eraseSubjectKb, getDocument, ingestDocument, listDocuments, ragQuery, search, setRetrievalConfig, startReindex, tenantRetrieve, updateDocumentLabels, upsertDocument, KB_MAINTENANCE_CALLER, type KnowledgeDocument } from '../src/features/kb/kbService.js';
import { applyLabelEdit, LABEL_LIMITS, matchesDocumentFilter, parseBulkLabelEdit, parseDocumentFilter, parseFilterQuery, parseLabelEdit, parseNewLabels } from '../src/features/kb/documentLabels.js';

const ORG = 'org-1';
const docs = new DurableCollection<KnowledgeDocument>('kb:document', (d) => `${d.tenantId}:${d.orgId}:${d.documentId}`);
let beforeSwap: (() => Promise<void>) | null = null;
let beforeRemove: (() => Promise<void>) | null = null;
let n = 0;
let T = '';

beforeAll(() => { initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kb1250-')) }); });
beforeEach(() => {
  T = `kb1250-${n++}`;
  beforeSwap = null; beforeRemove = null;
  const storage = openSqliteStorage(':memory:');
  initHostExtPersistence(new Proxy(storage, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop);
      if (typeof v !== 'function') return v;
      const call = v.bind(target) as (...a: unknown[]) => unknown;
      const hooked = prop === 'kvCompareAndSwap' ? 'swap' : prop === 'kvCompareAndDelete' || prop === 'kvDelete' ? 'remove' : null;
      if (!hooked) return call;
      return async (...args: unknown[]) => {
        if (String(args[0]).startsWith('hostext:kb:document:')) {
          const hook = hooked === 'swap' ? beforeSwap : beforeRemove;
          if (hooked === 'swap') beforeSwap = null; else beforeRemove = null;
          await hook?.();
        }
        return call(...args);
      };
    },
  }));
});

const row = async (documentId: string): Promise<KnowledgeDocument> => {
  const d = await docs.get(`${T}:${ORG}:${documentId}`);
  if (!d) throw new Error(`no document row ${documentId}`);
  return d;
};
const newCollection = async (): Promise<string> => (await createCollection(T, ORG, 'owner', { name: 'Library' })).collectionId;
const add = async (col: string, title: string, text: string, labels: { folder?: string; tags?: Record<string, string[]> } = {}): Promise<string> =>
  (await ingestDocument(T, ORG, 'owner', col, { title, text, ...labels })).documentId;

describe('limits and normalisation', () => {
  it('trims, lowercases and dedupes tags, and keeps the folder as typed', () => {
    expect(parseNewLabels({ folder: '  Case   Studies ', tags: { product: [' Shuttle ', 'SHUTTLE', 'sorter', ''], industry: [] } }))
      .toEqual({ folder: 'Case Studies', tags: { product: ['shuttle', 'sorter'] } });
    expect(parseNewLabels({})).toEqual({});
    expect(parseNewLabels({ folder: null, tags: null })).toEqual({});
    expect(parseNewLabels({ folder: ' ' })).toEqual({});
  });

  it('refuses what is over a limit, unknown or the wrong type, instead of cutting it', () => {
    const many = (count: number): string[] => Array.from({ length: count }, (_v, i) => `tag ${i}`);
    expect(parseNewLabels({ tags: { type: many(LABEL_LIMITS.tagsPerGroup) } }).tags?.type).toHaveLength(LABEL_LIMITS.tagsPerGroup);
    for (const bad of [
      { tags: { type: many(LABEL_LIMITS.tagsPerGroup + 1) } },
      { tags: { type: ['x '.repeat(LABEL_LIMITS.tagChars)] } },
      { tags: { type: 'not a list' } },
      { tags: { type: [7] } },
      { tags: { colour: ['red'] } },
      { tags: ['red'] },
      { folder: 'f '.repeat(LABEL_LIMITS.folderChars) },
      { folder: 7 },
    ]) expect(() => parseNewLabels(bad), JSON.stringify(bad).slice(0, 60)).toThrow(expect.objectContaining({ httpStatus: 400 }));
  });

  it('an edit replaces only the groups it names, and the per-group limit counts the stored tags', () => {
    const current = { folder: 'Old', tags: { product: ['a'], type: ['guide'] } };
    expect(applyLabelEdit(current, parseLabelEdit({ tags: { product: [] } }))).toEqual({ folder: 'Old', tags: { type: ['guide'] } });
    expect(applyLabelEdit(current, parseLabelEdit({ folder: null }))).toEqual({ tags: { product: ['a'], type: ['guide'] } });
    expect(() => parseLabelEdit({})).toThrow(expect.objectContaining({ httpStatus: 400 }));
    const full = { tags: { product: Array.from({ length: LABEL_LIMITS.tagsPerGroup }, (_v, i) => `p${i}`) } };
    expect(() => applyLabelEdit(full, { addTags: { product: ['one more'] } })).toThrow(expect.objectContaining({ httpStatus: 400 }));
    expect(() => parseBulkLabelEdit({ documentIds: ['a'] })).toThrow(expect.objectContaining({ httpStatus: 400 }));
    expect(() => parseBulkLabelEdit({ documentIds: [], folder: 'x' })).toThrow(expect.objectContaining({ httpStatus: 400 }));
    expect(() => parseBulkLabelEdit({ documentIds: Array.from({ length: LABEL_LIMITS.bulkDocuments + 1 }, (_v, i) => `d${i}`), folder: 'x' })).toThrow(expect.objectContaining({ httpStatus: 400 }));
  });

  it('a filter means every dimension, any tag inside a group, and never "everything" by accident', () => {
    const doc = { folder: 'Case Studies', tags: { product: ['shuttle'], industry: ['grocery'] } };
    const matches = (raw: { folder?: unknown; tags?: unknown }): boolean => matchesDocumentFilter(doc, parseDocumentFilter(raw)!);
    expect(matches({ folder: 'case studies' })).toBe(true);
    expect(matches({ tags: { product: ['sorter', 'Shuttle'], industry: ['grocery'] } })).toBe(true);
    expect(matches({ tags: { product: ['shuttle'], industry: ['fashion'] } })).toBe(false);
    expect(matches({ folder: 'Case' })).toBe(false);
    expect(matchesDocumentFilter({}, parseDocumentFilter({ folder: 'x' })!)).toBe(false);
    expect(parseDocumentFilter({})).toBeUndefined();
    expect(parseDocumentFilter({ tags: {} })).toBeUndefined();
    for (const blank of [{ folder: ' ' }, { tags: { product: [] } }, { tags: { product: [' '] } }]) {
      expect(() => parseDocumentFilter(blank), JSON.stringify(blank)).toThrow(expect.objectContaining({ httpStatus: 400 }));
    }
    expect(parseFilterQuery({ folder: 'A', product: 'x', type: ['y', 'z'], cb: '1' })).toEqual({ folder: 'A', tags: { product: ['x'], type: ['y', 'z'] } });
    expect(() => parseFilterQuery({ folder: ['A', 'B'] })).toThrow(expect.objectContaining({ httpStatus: 400 }));
  });
});

describe('the filter applies before ranking', () => {
  const QUERY = 'forklift certification renewal';
  /** 30 documents that match the query better than the one labelled document. */
  async function crowded(): Promise<{ col: string; target: string }> {
    const col = await newCollection();
    for (let i = 0; i < 30; i += 1) await add(col, `Forklift ${i}`, `Forklift certification renewal ${i}.`, { tags: { industry: ['fashion'] } });
    const target = await add(col, 'Racking', 'Pallet racking inspection covers load signs, aisle width, beam damage and the one forklift route beside the dock doors.', { folder: 'Safety', tags: { industry: ['grocery'] } });
    return { col, target };
  }

  it.each(['dense', 'hybrid', 'hybrid+rerank'] as const)('%s: finds a labelled document that ranks below the unfiltered page', async (mode) => {
    const { col, target } = await crowded();
    const wide = await search(T, ORG, col, QUERY, 24, mode);
    expect(wide).toHaveLength(24);
    expect(wide.map((h) => h.documentId), 'control: the target must rank below the candidate page').not.toContain(target);
    for (const raw of [{ tags: { industry: ['Grocery'] } }, { folder: 'safety' }]) {
      const hits = await search(T, ORG, col, QUERY, 5, mode, undefined, parseDocumentFilter(raw));
      expect(hits.map((h) => h.documentId)).toEqual([target]);
    }
    const fashion = await search(T, ORG, col, QUERY, 5, mode, undefined, parseDocumentFilter({ tags: { industry: ['fashion'] } }));
    expect(fashion, 'a broad filter still fills the page').toHaveLength(5);
    expect(fashion.map((h) => h.documentId)).not.toContain(target);
  });

  it('an unknown tag or folder returns nothing, for search, the answer prompt and retrieve', async () => {
    const { col } = await crowded();
    const none = parseDocumentFilter({ tags: { industry: ['no such tag'] } });
    expect(await search(T, ORG, col, QUERY, 5, 'hybrid', undefined, none)).toEqual([]);
    expect(await search(T, ORG, col, QUERY, 5, 'dense', undefined, parseDocumentFilter({ folder: 'no such folder' }))).toEqual([]);
    expect(await ragQuery(T, ORG, col, QUERY, 5, undefined, undefined, none)).toMatchObject({ contexts: [], citations: [], coverage: 'none' });
    expect(await tenantRetrieve(T, { query: QUERY, ...(none ? { filter: none } : {}) }, KB_MAINTENANCE_CALLER)).toMatchObject({ chunks: [], hasResults: false });
  });

  it('the answer prompt and retrieve read only matching documents', async () => {
    const { col, target } = await crowded();
    await setRetrievalConfig(T, ORG, col, 'owner', { mode: 'hybrid' });
    const filter = parseDocumentFilter({ folder: 'Safety' });
    const rag = await ragQuery(T, ORG, col, QUERY, 5, undefined, undefined, filter);
    expect(rag.citations.map((c) => c.documentId)).toEqual([target]);
    expect(rag.augmentedPrompt).not.toContain('certification renewal 1.');
    const got = await tenantRetrieve(T, { query: QUERY, ...(filter ? { filter } : {}) }, KB_MAINTENANCE_CALLER);
    expect([...new Set(got?.chunks.map((c) => c.assetId))]).toEqual([target]);
  });

  it('a label edit changes the next filtered search at once, with no new revision', async () => {
    const { col, target } = await crowded();
    const filter = parseDocumentFilter({ tags: { campaign: ['spring'] } });
    expect(await search(T, ORG, col, QUERY, 5, 'dense', undefined, filter)).toEqual([]);
    await updateDocumentLabels(T, ORG, col, target, { tags: { campaign: ['Spring'] } });
    expect((await search(T, ORG, col, QUERY, 5, 'dense', undefined, filter)).map((h) => h.documentId)).toEqual([target]);
    expect((await row(target)).revision ?? 1).toBe(1);
  });
});

describe('rows written before ADR 1250', () => {
  async function oldRow(col: string, documentId: string, chunkCount = 1): Promise<void> {
    await docs.put({ documentId, collectionId: col, tenantId: T, orgId: ORG, title: 'Old', source: { kind: 'text' }, text: 'Old forklift manual.', chunkCount, createdBy: 'owner', createdAt: '2026-01-01T00:00:00.000Z' });
  }

  it('list, open, search and take labels with no migration, and match no filter until labelled', async () => {
    const col = await newCollection();
    await oldRow(col, 'old-1');
    const [listed] = await listDocuments(T, ORG, col);
    expect(listed).not.toHaveProperty('folder');
    expect(listed).not.toHaveProperty('tags');
    expect((await search(T, ORG, col, 'forklift', 5)).map((h) => h.documentId)).toEqual(['old-1']);
    const filter = parseDocumentFilter({ folder: 'Manuals' });
    expect(await search(T, ORG, col, 'forklift', 5, 'dense', undefined, filter)).toEqual([]);
    await updateDocumentLabels(T, ORG, col, 'old-1', { folder: 'Manuals' });
    expect((await search(T, ORG, col, 'forklift', 5, 'dense', undefined, filter)).map((h) => h.documentId)).toEqual(['old-1']);
    expect((await listDocuments(T, ORG, col, undefined, filter)).map((d) => d.documentId)).toEqual(['old-1']);
  });

  it('the first index build corrects the chunk count and keeps a tag saved in between', async () => {
    const col = await newCollection();
    await oldRow(col, 'old-2', 9);
    beforeSwap = async () => { await docs.put({ ...(await row('old-2')), tags: { product: ['sorter'] } }); };
    await search(T, ORG, col, 'forklift', 5);
    expect(beforeSwap, 'the build must have written the row').toBeNull();
    expect(await row('old-2')).toMatchObject({ chunkCount: 1, tags: { product: ['sorter'] } });
  });
});

describe('concurrent writes', () => {
  it('an edit keeps an enrichment write and another person\'s tag that landed first', async () => {
    const col = await newCollection();
    const id = await add(col, 'Guide', 'Forklift guide.');
    beforeSwap = async () => {
      await docs.put({ ...(await row(id)), tags: { product: ['sorter'] }, enrichmentCache: [{ tenantId: T, collectionId: col, documentId: id, chunkIndex: 0, chunkHash: 'c', docHash: 'd', titleHash: 't', provider: 'p', model: 'm', prefix: 'stored prefix' }] });
    };
    const saved = await updateDocumentLabels(T, ORG, col, id, { folder: 'Guides' });
    expect(saved).toMatchObject({ folder: 'Guides', tags: { product: ['sorter'] } });
    expect(saved, 'internal fields stay internal').not.toHaveProperty('enrichmentCache');
    const stored = await row(id);
    expect(stored).toMatchObject({ folder: 'Guides', tags: { product: ['sorter'] } });
    expect(stored.enrichmentCache?.[0]?.prefix).toBe('stored prefix');
  });

  it('gives up with a 409 when it never wins, and says so per document in a bulk change', async () => {
    const col = await newCollection();
    const id = await add(col, 'Guide', 'Forklift guide.');
    let writes = 0;
    const keepWinning = async (): Promise<void> => { await docs.put({ ...(await row(id)), tags: { product: [`p${writes++}`] } }); beforeSwap = keepWinning; };
    beforeSwap = keepWinning;
    await expect(updateDocumentLabels(T, ORG, col, id, { folder: 'Guides' })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'document_cas_exhausted' } });
    expect(await bulkUpdateDocumentLabels(T, ORG, col, { documentIds: [id], folder: 'Guides' })).toEqual({ updated: [], failed: [{ documentId: id, reason: 'conflict' }] });
    beforeSwap = null;
    expect(await row(id)).not.toHaveProperty('folder');
  });

  it('works while a reindex holds the collection, because no chunk or vector changes', async () => {
    const col = await newCollection();
    const id = await add(col, 'Guide', 'Forklift guide.');
    __setHeadlessEmbedderForTest(async () => ({ provider: 'openai', model: 'text-embedding-3-small', embed: async (texts) => texts.map(() => new Array<number>(256).fill(1)) }));
    try {
      expect((await startReindex(T, ORG, col, { provider: 'openai' })).status).toBe('running');
      await expect(ingestDocument(T, ORG, 'owner', col, { title: 'X', text: 'x' }), 'control: the reindex does hold the collection').rejects.toMatchObject({ httpStatus: 409 });
      expect(await updateDocumentLabels(T, ORG, col, id, { folder: 'Guides' })).toMatchObject({ folder: 'Guides' });
    } finally { __setHeadlessEmbedderForTest(null); }
  });

  it('a source re-sync keeps the labels, including one saved while the old row was being removed', async () => {
    const col = await newCollection();
    await upsertDocument(T, ORG, col, 'synced', 'owner', { title: 'Sheet', text: 'Version one.', labels: { folder: 'First' } });
    expect(await row('synced')).toMatchObject({ folder: 'First' });
    beforeRemove = async () => { await docs.put({ ...(await row('synced')), folder: 'Renamed', tags: { type: ['sheet'] } }); };
    await upsertDocument(T, ORG, col, 'synced', 'owner', { title: 'Sheet', text: 'Version two.', labels: { folder: 'First' } });
    expect(await row('synced')).toMatchObject({ text: 'Version two.', revision: 2, folder: 'Renamed', tags: { type: ['sheet'] } });
  });
});

describe('bulk edit', () => {
  it('adds and removes tags on each document, and reports the ones it could not change', async () => {
    const col = await newCollection(); const other = await newCollection();
    const a = await add(col, 'A', 'Text a.', { tags: { product: ['sorter'], type: ['guide'] } });
    const b = await add(col, 'B', 'Text b.');
    const full = await add(col, 'C', 'Text c.', { tags: { product: Array.from({ length: LABEL_LIMITS.tagsPerGroup }, (_v, i) => `p${i}`) } });
    const elsewhere = await add(other, 'D', 'Text d.');
    const r = await bulkUpdateDocumentLabels(T, ORG, col, { documentIds: [a, b, a, full, elsewhere, 'missing'], folder: 'Shared', addTags: { product: ['Shuttle'] }, removeTags: { type: ['guide'] } });
    expect(r.updated.map((d) => [d.documentId, d.folder, d.tags])).toEqual([
      [a, 'Shared', { product: ['sorter', 'shuttle'] }],
      [b, 'Shared', { product: ['shuttle'] }],
    ]);
    expect(r.failed).toEqual([{ documentId: full, reason: 'tag_limit' }, { documentId: elsewhere, reason: 'not_found' }, { documentId: 'missing', reason: 'not_found' }]);
    expect(await row(full), 'a refused document is unchanged').not.toHaveProperty('folder');
    expect(await row(elsewhere)).not.toHaveProperty('folder');
  });

  it('refuses a collection another feature manages', async () => {
    const col = (await createCollection(T, ORG, 'owner', { name: 'Managed' }, { managed: 'strategy' })).collectionId;
    await expect(bulkUpdateDocumentLabels(T, ORG, col, { documentIds: ['x'], folder: 'F' }, KB_MAINTENANCE_CALLER)).rejects.toMatchObject({ httpStatus: 400, details: { managed: 'strategy' } });
    await expect(updateDocumentLabels(T, ORG, col, 'x', { folder: 'F' }, KB_MAINTENANCE_CALLER)).rejects.toMatchObject({ httpStatus: 400, details: { managed: 'strategy' } });
  });
});

it('a subject export carries the labels, and erasure removes them with the person\'s document', async () => {
  const col = await newCollection();
  await ingestDocument(T, ORG, 'user:a', col, { title: 'Profile', text: 'About a.', folder: 'People', tags: { persona: ['buyer'] } }, { documentId: 'profile:user:a' });
  await ingestDocument(T, ORG, 'user:a', col, { title: 'Policy', text: 'Org text.', folder: 'Policies' });
  expect(await exportSubjectKb(T, 'user:a')).toMatchObject({
    kbSubjectDocuments: [{ title: 'Profile', folder: 'People', tags: { persona: ['buyer'] } }],
    kbDocumentsAuthored: [{ title: 'Policy', folder: 'Policies' }],
  });
  await eraseSubjectKb(T, 'user:a');
  expect(await getDocument(T, ORG, col, 'profile:user:a')).toBeNull();
  expect(await listDocuments(T, ORG, col, undefined, parseDocumentFilter({ folder: 'People' }))).toEqual([]);
  expect(await listDocuments(T, ORG, col, undefined, parseDocumentFilter({ folder: 'Policies' }))).toHaveLength(1);
});
