/**
 * Campaign Studio KNO-02 — a web page in a knowledge collection has a capture date
 * and can be read again.
 *  - Ingest stamps `source.fetchedAt` (when the stored text was read).
 *  - Refresh, page UNCHANGED: `changed:false`, `source.checkedAt` set, and the text,
 *    revision, `fetchedAt` and chunk count are exactly as before. No change event.
 *  - Refresh, page CHANGED: `changed:true`, same document id and title, new text,
 *    revision + 1, a later `fetchedAt`, still fenced untrusted, still a `url` source,
 *    search finds the new text and not the old, and the staleness seam fires once.
 *  - A page that now reads back empty, a document that is not from a web address, an
 *    unknown document and a managed collection are each a typed refusal that leaves
 *    the stored document unchanged.
 *
 * Sabotage witness (kbService.ts `refreshUrlDocument`): dropping the unchanged branch
 * reds the unchanged case (the revision moves); replacing without `resolved` reds the
 * changed case (the page is read twice); dropping `refuseManagedCollection` reds the
 * managed case; dropping the `kind !== 'url'` refusal reds the pasted-text case.
 *
 * ADR 1283 (KNO-03) — a person corrects a document's text: exact passages, against the
 * revision they read. The source, trust and pages stay; the revision moves; search
 * finds the corrected figure; a stale revision, a missing or repeated passage and a
 * managed collection are refused with the document unchanged. (Same file: a correction
 * is the other in-place replace of a document's text beside the URL refresh.)
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const page = { text: 'Overview. Robotic picking speeds grocery fulfillment substantially.', title: 'FlashPick Spec', fetches: 0 };
// Mock the web-research surface at the MODULE seam (see kb-url-enrichment.test.ts).
vi.mock('../src/host/webResearchSurface.js', () => ({
  createWebResearchSurface: () => ({
    search: async () => ({ results: [], engine: 'mock' }),
    fetchBatch: async ({ urls }: { urls: string[] }) => {
      page.fetches += 1;
      return { pages: urls.map((url) => ({ url, status: 200, title: page.title, extractedText: page.text })) };
    },
    research: async () => ({ citations: [] }),
  }),
}));
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { OpenwopError } from '../src/types.js';
import { PREAUTHORIZED_CALLER } from '../src/host/subjectAccess.js';
import {
  createCollection, ingestDocument, getDocument, refreshUrlDocument, searchDetailed, setDocumentList, upsertDocument, correctDocumentText, documentStructure, KB_MAINTENANCE_CALLER,
} from '../src/features/kb/kbService.js';
import { onKnowledgeDocumentChanged, __resetKnowledgeLifecycleHooks } from '../src/host/knowledgeLifecycle.js';

const T = 'kbrefresh-tenant'; const ORG = 'o1'; const URL_ = 'https://example.com/spec';
const OLD = 'Overview. Robotic picking speeds grocery fulfillment substantially.';
const NEW = 'Overview. Drone delivery now reaches suburban customers within the hour.';

beforeAll(() => { initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kbrefresh-')) }); });
beforeEach(() => { initHostExtPersistence(openSqliteStorage(':memory:')); page.text = OLD; page.title = 'FlashPick Spec'; page.fetches = 0; });

async function refusal(run: () => Promise<unknown>): Promise<{ code: string; status: number }> {
  try { await run(); } catch (e) {
    if (e instanceof OpenwopError) return { code: e.code, status: e.httpStatus };
    throw e;
  }
  throw new Error('expected a refusal, and the call succeeded');
}
async function urlDoc() {
  const col = await createCollection(T, ORG, 'u1', { name: `C-${Math.random()}` });
  const doc = await ingestDocument(T, ORG, 'u1', col.collectionId, { url: URL_, title: 'My title' });
  page.fetches = 0;
  return { col, doc };
}
const tick = (): Promise<void> => new Promise((res) => setTimeout(res, 5));

describe('KNO-02 — capture date', () => {
  it('a web page is stamped with when it was read', async () => {
    const before = Date.now();
    const { doc } = await urlDoc();
    if (doc.source.kind !== 'url') throw new Error('not a url source');
    expect(doc.source.url).toBe(URL_);
    expect(doc.source.checkedAt).toBeUndefined();
    const at = Date.parse(doc.source.fetchedAt ?? '');
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });
});

describe('KNO-02 — refresh', () => {
  it('unchanged page: checked, nothing else moves, the page is read once, no change event', async () => {
    const { col, doc } = await urlDoc();
    const events: unknown[] = [];
    onKnowledgeDocumentChanged('kno-02-test', async (e) => { events.push(e); });
    const before = await getDocument(T, ORG, col.collectionId, doc.documentId);
    await tick();
    const r = await refreshUrlDocument(T, ORG, col.collectionId, doc.documentId, 'u2');
    __resetKnowledgeLifecycleHooks();
    expect(r.changed).toBe(false);
    expect(page.fetches).toBe(1);
    const after = await getDocument(T, ORG, col.collectionId, doc.documentId);
    if (after?.source.kind !== 'url' || before?.source.kind !== 'url') throw new Error('not a url source');
    expect(Date.parse(after.source.checkedAt ?? '')).toBeGreaterThan(Date.parse(before.source.fetchedAt ?? ''));
    const { checkedAt: _c, ...sourceAfter } = after.source;
    expect({ ...after, source: sourceAfter }).toEqual(before);
    expect(r.document).toMatchObject({ documentId: doc.documentId, source: after.source });
    expect('text' in r.document).toBe(false);
    expect(events).toEqual([]);
  });

  it('changed page: same id and title, new text, revision + 1, later capture, still untrusted, one change event', async () => {
    const { col, doc } = await urlDoc();
    const events: Array<{ documentId: string; revision: number }> = [];
    onKnowledgeDocumentChanged('kno-02-test', async (e) => { events.push({ documentId: e.documentId, revision: e.revision }); });
    const before = await getDocument(T, ORG, col.collectionId, doc.documentId);
    page.text = NEW; page.title = 'A different page title';
    await tick();
    const r = await refreshUrlDocument(T, ORG, col.collectionId, doc.documentId, 'u2');
    __resetKnowledgeLifecycleHooks();
    expect(r.changed).toBe(true);
    expect(page.fetches).toBe(1); // read once: compared, then stored from the same read
    const after = await getDocument(T, ORG, col.collectionId, doc.documentId);
    if (after?.source.kind !== 'url' || before?.source.kind !== 'url') throw new Error('not a url source');
    expect(after).toMatchObject({ documentId: doc.documentId, title: 'My title', text: NEW, contentTrust: 'untrusted', revision: (before.revision ?? 1) + 1 });
    expect(after.source.url).toBe(URL_);
    expect(after.source.checkedAt).toBeUndefined();
    expect(Date.parse(after.source.fetchedAt ?? '')).toBeGreaterThan(Date.parse(before.source.fetchedAt ?? ''));
    expect(events).toEqual([{ documentId: doc.documentId, revision: (before.revision ?? 1) + 1 }]);

    const drone = await searchDetailed(T, ORG, col.collectionId, 'drone delivery suburban', { topK: 3 });
    expect(drone.hits.map((h) => h.text).join(' ')).toContain('Drone delivery');
    const robot = await searchDetailed(T, ORG, col.collectionId, 'robotic picking grocery', { topK: 3 });
    expect(robot.hits.map((h) => h.text).join(' ')).not.toContain('Robotic picking');
  });

  it('a page that now reads back empty is refused and the stored document is unchanged', async () => {
    const { col, doc } = await urlDoc();
    const before = await getDocument(T, ORG, col.collectionId, doc.documentId);
    page.text = '   ';
    expect(await refusal(() => refreshUrlDocument(T, ORG, col.collectionId, doc.documentId, 'u2'))).toEqual({ code: 'validation_error', status: 422 });
    expect(await getDocument(T, ORG, col.collectionId, doc.documentId)).toEqual(before);
  });

  it('a pasted-text document cannot be refreshed, and no page is read', async () => {
    const col = await createCollection(T, ORG, 'u1', { name: 'Pasted' });
    const doc = await ingestDocument(T, ORG, 'u1', col.collectionId, { title: 'Notes', text: 'Some pasted notes about picking.' });
    const before = await getDocument(T, ORG, col.collectionId, doc.documentId);
    expect(await refusal(() => refreshUrlDocument(T, ORG, col.collectionId, doc.documentId, 'u2'))).toEqual({ code: 'conflict', status: 409 });
    expect(page.fetches).toBe(0);
    expect(await getDocument(T, ORG, col.collectionId, doc.documentId)).toEqual(before);
  });

  it('an unknown document, another org and another tenant are each not found', async () => {
    const { col, doc } = await urlDoc();
    expect(await refusal(() => refreshUrlDocument(T, ORG, col.collectionId, 'no-such-doc', 'u2'))).toEqual({ code: 'not_found', status: 404 });
    expect(await refusal(() => refreshUrlDocument(T, 'other-org', col.collectionId, doc.documentId, 'u2'))).toEqual({ code: 'not_found', status: 404 });
    expect(await refusal(() => refreshUrlDocument('other-tenant', ORG, col.collectionId, doc.documentId, 'u2'))).toEqual({ code: 'not_found', status: 404 });
    expect(page.fetches).toBe(0);
  });

  it('a managed collection is refused at the service, before any page is read', async () => {
    const col = await createCollection(T, ORG, 'u1', { name: 'Managed' }, { collectionId: `mgd-strategy-${ORG}`, managed: 'strategy' });
    const doc = await ingestDocument(T, ORG, 'u1', col.collectionId, { url: URL_ }, { managedWrite: true }, PREAUTHORIZED_CALLER);
    page.fetches = 0; page.text = NEW;
    const r = await refusal(() => refreshUrlDocument(T, ORG, col.collectionId, doc.documentId, 'u2', PREAUTHORIZED_CALLER));
    expect(r).toEqual({ code: 'validation_error', status: 400 });
    // No page was read, so nothing could have been replaced. (The text of a managed
    // Strategy document is itself entitlement-gated, so it is not read back here.)
    expect(page.fetches).toBe(0);
  });
});

describe('KNO-03 — correcting a document', () => {
  const PAGE1 = '# Pricing\nThe starter plan costs $49 per month.\n';
  const PAGE2 = '# Results\nConversion rose 12% in 2025 across 40 stores.\n';
  async function pagedDoc() {
    const col = await createCollection(T, ORG, 'u1', { name: `P-${Math.random()}` });
    await upsertDocument(T, ORG, col.collectionId, 'paged', 'u1', { title: 'Report', resolved: { text: PAGE1 + PAGE2, source: { kind: 'text' }, pageOffsets: [0, PAGE1.length] } });
    return col;
  }

  it('replaces exact passages; pages shift with the text; revision +1; search finds the corrected figure; the structure reads it back', async () => {
    const col = await pagedDoc();
    const before = await documentStructure(T, ORG, col.collectionId, 'paged');
    expect(before?.revision).toBe(1);
    expect(before?.facts.map((f) => [f.text, f.page, f.kinds])).toEqual([
      ['The starter plan costs $49 per month.', 1, ['money']],
      ['Conversion rose 12% in 2025 across 40 stores.', 2, ['percent', 'date']],
    ]);
    const r = await correctDocumentText(T, ORG, col.collectionId, 'paged', { edits: [{ find: '$49 per month', replace: '$59 per month, billed yearly' }], expectedRevision: 1 }, 'u2');
    expect(r.applied).toBe(1);
    expect(r.document.revision).toBe(2);
    expect(r.document.corrected).toMatchObject({ count: 1 });
    expect(r.document.source).toEqual({ kind: 'text' });
    const doc = await getDocument(T, ORG, col.collectionId, 'paged');
    const page1 = PAGE1.replace('$49 per month', '$59 per month, billed yearly');
    expect(doc?.text).toBe(page1 + PAGE2);
    expect(doc?.pageOffsets).toEqual([0, page1.length]);
    const after = await documentStructure(T, ORG, col.collectionId, 'paged');
    expect(after?.facts.map((f) => [f.text, f.page])).toEqual([
      ['The starter plan costs $59 per month, billed yearly.', 1],
      ['Conversion rose 12% in 2025 across 40 stores.', 2],
    ]);
    expect(after?.headings.map((h) => [h.text, h.page])).toEqual([['Pricing', 1], ['Results', 2]]);
    const found = (await searchDetailed(T, ORG, col.collectionId, 'billed yearly starter plan', { topK: 3 })).hits.find((h) => h.text.includes('billed yearly'));
    expect([found?.documentId, found?.pageNumber]).toEqual(['paged', 1]);
    // A second correction counts on.
    const r2 = await correctDocumentText(T, ORG, col.collectionId, 'paged', { edits: [{ find: '40 stores', replace: '42 stores' }, { find: '12%', replace: '14%' }], expectedRevision: 2 }, 'u2');
    expect(r2.document.corrected?.count).toBe(3);
    expect((await getDocument(T, ORG, col.collectionId, 'paged'))?.pageOffsets).toEqual([0, page1.length]);
  });

  it('a web page stays an untrusted web source after a correction', async () => {
    const { col, doc } = await urlDoc();
    await correctDocumentText(T, ORG, col.collectionId, doc.documentId, { edits: [{ find: 'substantially', replace: 'by about a third' }], expectedRevision: 1 }, 'u2');
    const after = await getDocument(T, ORG, col.collectionId, doc.documentId);
    expect(after?.text).toBe(OLD.replace('substantially', 'by about a third'));
    expect(after?.contentTrust).toBe('untrusted');
    expect(after?.source.kind).toBe('url');
    expect(page.fetches).toBe(0);
  });

  it('refusals leave the document as it was: stale revision, missing or repeated passage, bad shapes, emptying it, a managed collection', async () => {
    const col = await pagedDoc();
    const text = (await getDocument(T, ORG, col.collectionId, 'paged'))?.text;
    const cases: Array<[unknown, number, number, string | undefined]> = [
      [[{ find: '$49', replace: '$59' }], 2, 409, 'revision_conflict'],
      [[{ find: 'not in the text', replace: 'x' }], 1, 409, 'edit_not_found'],
      [[{ find: '\n', replace: ' ' }], 1, 409, 'edit_ambiguous'],
      [[], 1, 400, 'edit_invalid'],
      [[{ find: '', replace: 'x' }], 1, 400, 'edit_invalid'],
      [[{ find: '$49', replace: '$49' }], 1, 400, 'edit_invalid'],
      [[{ find: PAGE1 + PAGE2, replace: '   ' }], 1, 400, 'edit_empties'],
      [[{ find: '$49', replace: '$59' }, { find: '$49', replace: '$69' }], 1, 409, 'edit_not_found'],
    ];
    for (const [edits, expectedRevision, status, reason] of cases) {
      let got: { status: number; reason?: unknown } | null = null;
      try { await correctDocumentText(T, ORG, col.collectionId, 'paged', { edits, expectedRevision }, 'u2'); }
      catch (e) { if (e instanceof OpenwopError) got = { status: e.httpStatus, reason: e.details?.reason }; else throw e; }
      expect(got, JSON.stringify(edits)).toEqual({ status, reason });
    }
    const still = await getDocument(T, ORG, col.collectionId, 'paged');
    expect([still?.text, still?.revision ?? 1, still?.corrected]).toEqual([text, 1, undefined]);
    expect(await refusal(() => correctDocumentText(T, ORG, col.collectionId, 'nope', { edits: [{ find: 'a', replace: 'b' }], expectedRevision: 1 }, 'u2'))).toEqual({ code: 'not_found', status: 404 });

    const mgd = await createCollection(T, ORG, 'u1', { name: 'Managed' }, { collectionId: `mgd-strategy-c-${ORG}`, managed: 'strategy' });
    const mdoc = await ingestDocument(T, ORG, 'u1', mgd.collectionId, { text: 'Our goal is 10% growth this year.' }, { managedWrite: true }, PREAUTHORIZED_CALLER);
    const refused = await refusal(() => correctDocumentText(T, ORG, mgd.collectionId, mdoc.documentId, { edits: [{ find: '10%', replace: '20%' }], expectedRevision: 1 }, 'u2', PREAUTHORIZED_CALLER));
    expect(refused).toEqual({ code: 'validation_error', status: 400 });
  });
});

describe('ADR 1285 — a refreshed or corrected document keeps who may read it', () => {
  const AS = KB_MAINTENANCE_CALLER;
  const FIX = { edits: [{ find: 'substantially', replace: 'by a third' }], expectedRevision: 1 };

  it('a refresh and a correction keep the restriction', async () => {
    const { col, doc } = await urlDoc();
    await setDocumentList(T, ORG, col.collectionId, doc.documentId, 'restrictedTo', ['viewer'], 'u1', AS);
    await correctDocumentText(T, ORG, col.collectionId, doc.documentId, FIX, 'u1', AS);
    expect(await getDocument(T, ORG, col.collectionId, doc.documentId, AS)).toMatchObject({ text: OLD.replace('substantially', 'by a third'), restrictedTo: ['viewer'] });
    page.text = NEW;
    expect((await refreshUrlDocument(T, ORG, col.collectionId, doc.documentId, 'u1', AS)).changed).toBe(true);
    expect(await getDocument(T, ORG, col.collectionId, doc.documentId, AS)).toMatchObject({ text: NEW, revision: 3, restrictedTo: ['viewer'] });
  });

  it('someone who may not read it can do neither, and the page is not fetched', async () => {
    const { col, doc } = await urlDoc();
    await setDocumentList(T, ORG, col.collectionId, doc.documentId, 'restrictedTo', ['viewer'], 'u1', AS);
    page.text = NEW;
    expect(await refusal(() => correctDocumentText(T, ORG, col.collectionId, doc.documentId, FIX, 'u2', { subject: 'u2' }))).toEqual({ code: 'not_found', status: 404 });
    expect(await refusal(() => refreshUrlDocument(T, ORG, col.collectionId, doc.documentId, 'u2', { subject: 'u2' }))).toEqual({ code: 'not_found', status: 404 });
    expect(page.fetches).toBe(0);
    expect(await getDocument(T, ORG, col.collectionId, doc.documentId, AS)).toMatchObject({ text: OLD, restrictedTo: ['viewer'] });
  });
});
