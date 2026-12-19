/**
 * unique-kill: backend/typescript/src/features/kb/kbService.ts — retrieval still returning a knowledge document past its expiry date (in search, the answer prompt or tenant retrieve), or a source re-sync silently bringing an expired document back.
 *
 * Campaign Studio KNO-10 — a review date and an expiry date on a knowledge document, at the
 * service (real SQLite storage, the real index, no mocks of the KB).
 *
 * Pins:
 *  - a date is a real calendar day or a typed 400; a day that does not exist is refused,
 *    never rolled over;
 *  - the expiry day is the last good day (UTC): used through it, skipped from the next;
 *  - an expired document is left out of search in every mode, of the answer prompt and of
 *    tenant retrieve, and the search says how many it left out. The control asserts the
 *    document IS the top hit before it expires;
 *  - the document, its index and its revision are kept: clearing or moving the date brings
 *    it back at once, with no re-embed;
 *  - a review date only warns: a document past it is still retrieved;
 *  - the dates ride the labels' one writer: a tag saved in between is kept, a dates-only
 *    edit keeps the labels, and a source re-sync keeps the dates;
 *  - only a collection that has used expiry reads its document rows on an unfiltered search.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { KB_MAINTENANCE_CALLER } from '../src/features/kb/kbService.js';
import {
  createCollection, getCollection, ingestDocument, listDocuments, ragQuery, search, searchDetailed, tenantRetrieve,
  updateDocumentLabels, upsertDocument, type KnowledgeDocument,
} from '../src/features/kb/kbService.js';
import { parseDocumentFilter } from '../src/features/kb/documentLabels.js';
import { applyLifecycleEdit, isExpired, lifecycleStatus, parseLifecycleEdit } from '../src/features/kb/documentLifecycle.js';

const ORG = 'org-1';
const DAY = 24 * 60 * 60 * 1000;
const docs = new DurableCollection<KnowledgeDocument>('kb:document', (d) => `${d.tenantId}:${d.orgId}:${d.documentId}`);
let beforeSwap: (() => Promise<void>) | null = null;
/** Storage calls that touched the document rows, by method name. */
let docCalls: Record<string, number> = {};
let n = 0;
let T = '';

beforeAll(() => { initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kno10-')) }); });
beforeEach(() => {
  T = `kno10-${n++}`;
  beforeSwap = null; docCalls = {};
  const storage = openSqliteStorage(':memory:');
  initHostExtPersistence(new Proxy(storage, {
    get(target, prop) {
      const v: unknown = Reflect.get(target, prop);
      if (typeof v !== 'function') return v;
      const call = v.bind(target) as (...a: unknown[]) => unknown;
      return async (...args: unknown[]) => {
        if (String(args[0]).startsWith('hostext:kb:document:')) {
          docCalls[String(prop)] = (docCalls[String(prop)] ?? 0) + 1;
          if (prop === 'kvCompareAndSwap') { const hook = beforeSwap; beforeSwap = null; await hook?.(); }
        }
        return call(...args);
      };
    },
  }));
});

/** A calendar day (UTC) this many days from today. */
const day = (offset: number): string => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const row = async (documentId: string): Promise<KnowledgeDocument> => {
  const d = await docs.get(`${T}:${ORG}:${documentId}`);
  if (!d) throw new Error(`no document row ${documentId}`);
  return d;
};
const newCollection = async (): Promise<string> => (await createCollection(T, ORG, 'owner', { name: 'Library' })).collectionId;
const add = async (col: string, title: string, text: string, labels: { folder?: string; tags?: Record<string, string[]> } = {}): Promise<string> =>
  (await ingestDocument(T, ORG, 'owner', col, { title, text, ...labels })).documentId;
const ids = (hits: ReadonlyArray<{ documentId: string }>): string[] => hits.map((h) => h.documentId);

const QUERY = 'spring pricing for the conveyor line';
/** The old price sheet answers the query best; the new one and a bystander also match. */
async function library(): Promise<{ col: string; old: string; fresh: string; other: string }> {
  const col = await newCollection();
  const old = await add(col, 'Spring pricing 2025', 'Spring pricing for the conveyor line: the conveyor line is 4,200 per metre this spring.');
  const fresh = await add(col, 'Pricing 2026', 'The conveyor line is 4,650 per metre. Spring orders ship in six weeks.');
  const other = await add(col, 'Warranty', 'Every conveyor line carries a two year warranty on belts and motors.');
  return { col, old, fresh, other };
}

describe('the dates', () => {
  it('a date is a real calendar day; null or blank clears; an absent key leaves it alone', () => {
    expect(parseLifecycleEdit({ reviewBy: '2027-01-31', expiresAt: '2028-02-29' })).toEqual({ reviewBy: '2027-01-31', expiresAt: '2028-02-29' });
    expect(parseLifecycleEdit({ expiresAt: null })).toEqual({ expiresAt: null });
    expect(parseLifecycleEdit({ reviewBy: '' })).toEqual({ reviewBy: null });
    expect(parseLifecycleEdit({})).toEqual({});
    expect(applyLifecycleEdit({ reviewBy: '2027-01-01', expiresAt: '2027-06-01' }, { expiresAt: null })).toEqual({ reviewBy: '2027-01-01' });
    expect(applyLifecycleEdit({ reviewBy: '2027-01-01' }, { expiresAt: '2027-06-01' })).toEqual({ reviewBy: '2027-01-01', expiresAt: '2027-06-01' });
    expect(applyLifecycleEdit({ reviewBy: '2027-01-01' }, {})).toEqual({ reviewBy: '2027-01-01' });
  });

  it('refuses what is not a day that exists, instead of rolling it over', () => {
    for (const bad of ['2027-02-30', '2027-02-29', '2027-13-01', '2027-00-10', '27-01-01', '2027-1-1', '2027-01-01T00:00:00Z', 'tomorrow', '1999-12-31', '2101-01-01', 20270101, {}, true]) {
      for (const field of ['reviewBy', 'expiresAt'] as const) {
        expect(() => parseLifecycleEdit({ [field]: bad }), `${field}=${JSON.stringify(bad)}`)
          .toThrow(expect.objectContaining({ httpStatus: 400, details: expect.objectContaining({ field, reason: 'date_invalid' }) }));
      }
    }
  });

  it('the expiry day is the last good day, and a stored value that is not a date never expires a document', () => {
    const doc = { expiresAt: '2027-01-31' };
    expect(isExpired(doc, Date.parse('2027-01-31T23:59:59.999Z'))).toBe(false);
    expect(isExpired(doc, Date.parse('2027-02-01T00:00:00.000Z'))).toBe(true);
    expect(isExpired({}, Date.parse('2099-01-01T00:00:00Z'))).toBe(false);
    expect(isExpired({ expiresAt: 'garbage' }, Date.parse('2099-01-01T00:00:00Z'))).toBe(false);
    // A review date alone never expires anything.
    expect(isExpired({ reviewBy: '2020-01-01' }, Date.parse('2027-01-01T00:00:00Z'))).toBe(false);
  });

  it('the warning list says expired, overdue, or soon within 30 days', () => {
    const now = Date.parse('2027-03-10T12:00:00Z');
    expect(lifecycleStatus({ expiresAt: '2027-03-09', reviewBy: '2027-03-09' }, now)).toEqual({ expiry: 'expired', review: 'overdue' });
    expect(lifecycleStatus({ expiresAt: '2027-03-10', reviewBy: '2027-03-10' }, now)).toEqual({ expiry: 'soon', review: 'soon' });
    // 30 calendar days from today is still "soon"; a day later is not.
    expect(lifecycleStatus({ expiresAt: '2027-04-09' }, now)).toEqual({ expiry: 'soon', review: null });
    expect(lifecycleStatus({ expiresAt: '2027-04-10' }, now)).toEqual({ expiry: null, review: null });
    expect(lifecycleStatus({}, now)).toEqual({ expiry: null, review: null });
  });
});

describe('an expired document is left out of retrieval', () => {
  it.each(['dense', 'hybrid', 'hybrid+rerank'] as const)('%s: gone from search once expired, and the search says so', async (mode) => {
    const { col, old, fresh, other } = await library();
    const before = await searchDetailed(T, ORG, col, QUERY, 5, mode);
    expect(ids(before.hits)[0], 'control: the old sheet is the best answer before it expires').toBe(old);
    expect(before).not.toHaveProperty('skippedExpired');

    expect(await updateDocumentLabels(T, ORG, col, old, { expiresAt: day(-2) })).toMatchObject({ documentId: old, expiresAt: day(-2) });
    const after = await searchDetailed(T, ORG, col, QUERY, 5, mode);
    expect(ids(after.hits)).not.toContain(old);
    expect(new Set(ids(after.hits))).toEqual(new Set([fresh, other]));
    expect(after.skippedExpired).toBe(1);
  });

  it('gone from the answer prompt and from tenant retrieve; still listed, still stored', async () => {
    const { col, old } = await library();
    await updateDocumentLabels(T, ORG, col, old, { expiresAt: day(-2) });
    const rag = await ragQuery(T, ORG, col, QUERY, 5);
    expect(rag.citations.length).toBeGreaterThan(0);
    expect(rag.citations.map((c) => c.documentId)).not.toContain(old);
    expect(rag.augmentedPrompt).not.toContain('4,200');
    const got = await tenantRetrieve(T, { query: QUERY }, KB_MAINTENANCE_CALLER);
    expect(got?.hasResults).toBe(true);
    expect(got?.chunks.map((c) => c.assetId)).not.toContain(old);
    // Kept: the list shows it with its date, and the row keeps its text.
    expect((await listDocuments(T, ORG, col)).find((d) => d.documentId === old)).toMatchObject({ expiresAt: day(-2) });
    expect((await row(old)).text).toContain('4,200');
  });

  it('a date not yet passed changes nothing; clearing or moving a passed date brings the document back with no new revision', async () => {
    const { col, old } = await library();
    await updateDocumentLabels(T, ORG, col, old, { expiresAt: day(5) });
    const future = await searchDetailed(T, ORG, col, QUERY, 5, 'hybrid');
    expect(ids(future.hits)[0]).toBe(old);
    expect(future).not.toHaveProperty('skippedExpired');

    await updateDocumentLabels(T, ORG, col, old, { expiresAt: day(-2) });
    const { revision, chunkCount } = await row(old);
    expect(ids(await search(T, ORG, col, QUERY, 5, 'hybrid'))).not.toContain(old);
    await updateDocumentLabels(T, ORG, col, old, { expiresAt: null });
    expect(await row(old)).not.toHaveProperty('expiresAt');
    expect(ids(await search(T, ORG, col, QUERY, 5, 'hybrid'))[0]).toBe(old);

    await updateDocumentLabels(T, ORG, col, old, { expiresAt: day(-2) });
    await updateDocumentLabels(T, ORG, col, old, { expiresAt: day(90) });
    expect(ids(await search(T, ORG, col, QUERY, 5, 'dense'))[0]).toBe(old);
    const end = await row(old);
    expect({ revision: end.revision ?? 1, chunkCount: end.chunkCount }).toEqual({ revision: revision ?? 1, chunkCount });
  });

  it('a review date only warns: a document past it is still the answer', async () => {
    const { col, old } = await library();
    expect(await updateDocumentLabels(T, ORG, col, old, { reviewBy: day(-40) })).toMatchObject({ reviewBy: day(-40) });
    const out = await searchDetailed(T, ORG, col, QUERY, 5, 'hybrid');
    expect(ids(out.hits)[0]).toBe(old);
    expect(out).not.toHaveProperty('skippedExpired');
    expect((await getCollection(T, ORG, col))?.hasExpiry, 'a review date does not mark the collection').toBeUndefined();
  });

  it('with a folder filter, only expired documents the filter would have searched are counted', async () => {
    const col = await newCollection();
    const a = await add(col, 'Sheet A', 'Spring pricing for the conveyor line, sheet A.', { folder: 'Pricing' });
    const b = await add(col, 'Sheet B', 'Spring pricing for the conveyor line, sheet B.', { folder: 'Pricing' });
    const elsewhere = await add(col, 'Old memo', 'Spring pricing for the conveyor line, an old memo.', { folder: 'Memos' });
    await updateDocumentLabels(T, ORG, col, a, { expiresAt: day(-3) });
    await updateDocumentLabels(T, ORG, col, elsewhere, { expiresAt: day(-3) });
    const out = await searchDetailed(T, ORG, col, QUERY, 5, 'hybrid', undefined, parseDocumentFilter({ folder: 'pricing' }));
    expect(ids(out.hits)).toEqual([b]);
    expect(out.skippedExpired).toBe(1);
    // Every document the filter matches is expired: no hits, and the count says why.
    await updateDocumentLabels(T, ORG, col, b, { expiresAt: day(-1) });
    const none = await searchDetailed(T, ORG, col, QUERY, 5, 'dense', undefined, parseDocumentFilter({ folder: 'pricing' }));
    expect(none.hits).toEqual([]);
    expect(none.skippedExpired).toBe(2);
  });
});

describe('the dates ride the one writer', () => {
  it('a dates-only edit keeps the labels, a labels-only edit keeps the dates, and both can go in one edit', async () => {
    const col = await newCollection();
    const id = await add(col, 'Guide', 'A guide to belt tensioning.', { folder: 'Guides', tags: { type: ['guide'] } });
    await updateDocumentLabels(T, ORG, col, id, { reviewBy: '2031-05-01', expiresAt: '2032-05-01' });
    expect(await row(id)).toMatchObject({ folder: 'Guides', tags: { type: ['guide'] }, reviewBy: '2031-05-01', expiresAt: '2032-05-01' });
    await updateDocumentLabels(T, ORG, col, id, { folder: 'Manuals' });
    expect(await row(id)).toMatchObject({ folder: 'Manuals', reviewBy: '2031-05-01', expiresAt: '2032-05-01' });
    await updateDocumentLabels(T, ORG, col, id, { tags: { type: [] }, reviewBy: null });
    const last = await row(id);
    expect(last).toMatchObject({ folder: 'Manuals', expiresAt: '2032-05-01' });
    expect(last).not.toHaveProperty('reviewBy');
    expect(last).not.toHaveProperty('tags');
  });

  it('a tag saved by someone else in between is kept', async () => {
    const col = await newCollection();
    const id = await add(col, 'Guide', 'A guide to belt tensioning.');
    beforeSwap = async () => { await docs.put({ ...(await row(id)), tags: { product: ['belt'] } }); };
    await updateDocumentLabels(T, ORG, col, id, { expiresAt: '2032-05-01' });
    expect(await row(id)).toMatchObject({ tags: { product: ['belt'] }, expiresAt: '2032-05-01' });
  });

  it('a bad date writes nothing, and an unknown document is a 404 that does not mark the collection', async () => {
    const col = await newCollection();
    const id = await add(col, 'Guide', 'A guide to belt tensioning.');
    await expect(updateDocumentLabels(T, ORG, col, id, { folder: 'Guides', expiresAt: '2027-02-30' })).rejects.toMatchObject({ httpStatus: 400 });
    expect(await row(id)).not.toHaveProperty('folder');
    await expect(updateDocumentLabels(T, ORG, col, 'no-such-document', { expiresAt: day(-1) })).rejects.toMatchObject({ httpStatus: 404 });
    expect((await getCollection(T, ORG, col))?.hasExpiry).toBeUndefined();
  });

  it('a source re-sync keeps the dates, so an expired document stays out', async () => {
    const col = await newCollection();
    await upsertDocument(T, ORG, col, 'synced', 'owner', { title: 'Spring pricing', text: 'Spring pricing for the conveyor line: 4,200 per metre.' });
    await add(col, 'Warranty', 'Every conveyor line carries a two year warranty.');
    await updateDocumentLabels(T, ORG, col, 'synced', { reviewBy: day(-10), expiresAt: day(-2) });
    await upsertDocument(T, ORG, col, 'synced', 'owner', { title: 'Spring pricing', text: 'Spring pricing for the conveyor line: 4,300 per metre, revised.' });
    expect(await row('synced')).toMatchObject({ revision: 2, reviewBy: day(-10), expiresAt: day(-2) });
    const out = await searchDetailed(T, ORG, col, QUERY, 5, 'hybrid');
    expect(ids(out.hits)).not.toContain('synced');
    expect(out.skippedExpired).toBe(1);
  });
});

describe('what expiry costs', () => {
  it('a collection that never used expiry reads no document rows on an unfiltered dense search; one that has does', async () => {
    const { col, old } = await library();
    expect((await getCollection(T, ORG, col))?.hasExpiry).toBeUndefined();
    const reads = async (): Promise<number> => {
      docCalls = {};
      await search(T, ORG, col, QUERY, 5, 'dense');
      return Object.entries(docCalls).filter(([name]) => /list|prefix|scan/i.test(name)).reduce((sum, [, count]) => sum + count, 0);
    };
    const plain = await reads();
    await updateDocumentLabels(T, ORG, col, old, { expiresAt: day(90) });
    expect((await getCollection(T, ORG, col))?.hasExpiry).toBe(true);
    const marked = await reads();
    expect(marked, 'the marked collection lists its documents to find the expired ones').toBeGreaterThan(plain);
    // The mark is never taken back: a cleared date leaves it set.
    await updateDocumentLabels(T, ORG, col, old, { expiresAt: null });
    expect((await getCollection(T, ORG, col))?.hasExpiry).toBe(true);
  });
});
