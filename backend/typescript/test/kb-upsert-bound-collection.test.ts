/**
 * #5756 — `upsertDocument` on a SUBJECT-BOUND collection.
 *
 * The defect: the upsert gated the collection WITH its caller, removed the prior
 * row, then called `ingestDocument` WITHOUT the caller. The inner gate refused
 * every bound collection, so an authorized replace threw AFTER the old version was
 * gone. These legs pin the three outcomes the issue names:
 *   (a) an authorized caller replaces the document on a bound collection;
 *   (b) a replace that fails after the gate leaves the prior row present and
 *       readable at its old revision, both for a refusal (an unresolvable source)
 *       and for a durable write fault on the replacement row;
 *   (c) an unauthorized or absent caller is refused and the prior row is intact.
 *
 * The resolver is a stub for `kind:'project'` so the legs exercise the KB gate
 * alone, not the projects feature's membership model.
 *
 * SABOTAGE-WITNESSED: passing `undefined` instead of `caller` to `prepareIngest`
 * reds all four legs ("Collection not found." — the fixture's first-time upsert is
 * refused too, so (a) can never replace); moving `prepareIngest` back after
 * `removeDocumentRow` (the old delete-first order) reds the unresolvable-source
 * leg (prior text undefined); deleting the row before writing the new one reds the
 * write-fault leg.
 *
 * And what a replace keeps: who may read the document and its brands, taken from the row
 * it actually replaces, with no moment in which the stored row lacks them. Each case names
 * its own break in the job that lands it: deciding `restrictedTo` or `brands` as `new` in
 * `ON_REPLACE`; keeping the row read earlier (`prior`) instead of the one swapped out;
 * recreating a document deleted meanwhile; a first write over one created meanwhile.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { buildHostSurfaceBundle, initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { registerSubjectAccessResolver } from '../src/host/subjectAccess.js';
import {
  collectionNamespace, correctDocumentText, createCollection, deleteDocument, getCollection, getDocument, ingestDocument, listDocumentRevisions, setDocumentList, upsertDocument,
  KB_MAINTENANCE_CALLER,
  _kbUpsertsInFlightForTest,
} from '../src/features/kb/kbService.js';
import { localEmbedderId } from '../src/host/vector/embedderIdentity.js';
import { registerOrgBrandDirectory } from '../src/host/orgBrandDirectory.js';

const T = 'kb5756-tenant';
const ORG = 'o1';
const MEMBER = { subject: 'alice' };
const OUTSIDER = { subject: 'mallory' };
const V1 = 'v1 — the original corpus text';
const V2 = 'v2 — the replacement corpus text';
const FAULT_MARK = 'FAULT-ON-DURABLE-PUT';

/** Arms one failure of the durable write whose value carries `FAULT_MARK`. */
let faultArmed = false;
/** Runs once, just before the next compare-and-swap of a document row reaches storage. */
let beforeSwap: (() => Promise<void>) | null = null;
/** Every value written to a document row, in order (`null` = the row was deleted). */
let docWrites: Array<string | null> = [];
const DOC_KEYS = 'hostext:kb:document:';

beforeAll(() => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kb5756-')) });
  registerOrgBrandDirectory(async () => [{ brandId: 'brand-alpha', name: 'Alpha', archived: false }]);
  registerSubjectAccessResolver('project', async (_t, subject, caller) =>
    subject.id === 'p1' && caller === 'alice' ? 'write' : 'none');
});
beforeEach(() => {
  faultArmed = false; beforeSwap = null; docWrites = [];
  const storage = openSqliteStorage(':memory:');
  initHostExtPersistence(new Proxy(storage, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if ((prop === 'kvSet' || prop === 'kvCompareAndSwap' || prop === 'kvDelete' || prop === 'kvCompareAndDelete') && typeof v === 'function') {
        return async (...args: unknown[]) => {
          const written = prop === 'kvSet' ? args[1] : prop === 'kvCompareAndSwap' ? args[2] : null;
          const value = typeof written === 'string' ? written : null;
          if (faultArmed && value?.includes(FAULT_MARK)) { faultArmed = false; throw new Error('simulated durable write fault'); }
          const isDoc = String(args[0]).startsWith(DOC_KEYS);
          if (isDoc && prop === 'kvCompareAndSwap') { const hook = beforeSwap; beforeSwap = null; await hook?.(); }
          const out = await (v as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (isDoc && !(prop === 'kvCompareAndSwap' && (out as { swapped?: boolean }).swapped === false)) docWrites.push(value);
          return out;
        };
      }
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }));
});

async function boundCollectionWithV1(): Promise<string> {
  const col = await createCollection(T, ORG, 'alice', { name: 'Project corpus' }, { boundSubject: { kind: 'project', id: 'p1' } });
  // First-time upsert: no prior row, so this is a create through the same path.
  await upsertDocument(T, ORG, col.collectionId, 'doc-1', 'alice', { title: 'Plan', text: V1 }, MEMBER);
  return col.collectionId;
}

async function expectPriorIntact(collectionId: string): Promise<void> {
  const doc = await getDocument(T, ORG, collectionId, 'doc-1', MEMBER);
  expect(doc?.text).toBe(V1);
  expect(doc?.revision ?? 1).toBe(1); // no revision burnt by the failed replace
  expect((await getCollection(T, ORG, collectionId, MEMBER))?.documentCount).toBe(1);
  expect(_kbUpsertsInFlightForTest()).toEqual([]); // KB-8 marker cleared on the failure path
}

describe('#5756 — upsertDocument on a subject-bound collection', () => {
  it('(a) an authorized caller replaces the document', async () => {
    const collectionId = await boundCollectionWithV1();
    expect((await getDocument(T, ORG, collectionId, 'doc-1', MEMBER))?.text).toBe(V1);

    const out = await upsertDocument(T, ORG, collectionId, 'doc-1', 'alice', { title: 'Plan', text: V2 }, MEMBER);
    expect(out.revision).toBe(2);
    const doc = await getDocument(T, ORG, collectionId, 'doc-1', MEMBER);
    expect(doc?.text).toBe(V2);
    expect((await listDocumentRevisions(T, ORG, collectionId, 'doc-1', MEMBER)).map((r) => r.revision)).toEqual([2, 1]);
    expect((await getCollection(T, ORG, collectionId, MEMBER))?.documentCount).toBe(1);
  });

  it('(b) a source that fails to resolve after the gate leaves the prior row intact', async () => {
    const collectionId = await boundCollectionWithV1();
    await expect(upsertDocument(T, ORG, collectionId, 'doc-1', 'alice', { title: 'Plan', url: 'ftp://not-http.example' }, MEMBER))
      .rejects.toThrow(/http\(s\) URL/);
    await expectPriorIntact(collectionId);
    expect((await listDocumentRevisions(T, ORG, collectionId, 'doc-1', MEMBER)).map((r) => r.revision)).toEqual([1]);
  });

  it('(b) a durable write fault on the replacement leaves the prior row as it was', async () => {
    const collectionId = await boundCollectionWithV1();
    faultArmed = true;
    await expect(upsertDocument(T, ORG, collectionId, 'doc-1', 'alice', { title: 'Plan', text: `${V2} ${FAULT_MARK}` }, MEMBER))
      .rejects.toThrow(/simulated durable write fault/);
    expect(faultArmed).toBe(false); // the fault actually fired on the new row's write
    await expectPriorIntact(collectionId);
    // The next replace goes through normally.
    const out = await upsertDocument(T, ORG, collectionId, 'doc-1', 'alice', { title: 'Plan', text: V2 }, MEMBER);
    expect(out.revision).toBe(2);
  });

  it('(c) an unauthorized or absent caller is refused and the prior row is intact', async () => {
    const collectionId = await boundCollectionWithV1();
    await expect(upsertDocument(T, ORG, collectionId, 'doc-1', 'mallory', { title: 'Plan', text: V2 }, OUTSIDER)).rejects.toThrow(/not found/i);
    await expect(upsertDocument(T, ORG, collectionId, 'doc-1', 'system', { title: 'Plan', text: V2 })).rejects.toThrow(/not found/i);
    await expectPriorIntact(collectionId);
  });
});

describe('a replaced document keeps its access settings', () => {
  const AS = KB_MAINTENANCE_CALLER;
  const row = async (collectionId: string, id = 'doc-1') => getDocument(T, ORG, collectionId, id, AS);
  const restrict = (collectionId: string, id = 'doc-1', roles: string[] = ['viewer']) => setDocumentList(T, ORG, collectionId, id, 'restrictedTo', roles, 'alice', AS);
  async function library(): Promise<string> {
    const col = await createCollection(T, ORG, 'alice', { name: 'Library' });
    await upsertDocument(T, ORG, col.collectionId, 'doc-1', 'alice', { title: 'Plan', text: V1 });
    return col.collectionId;
  }

  it('who may read it and its brands, at every write of the row, and the counts stay right', async () => {
    const collectionId = await library();
    const brandId = 'brand-alpha';
    await setDocumentList(T, ORG, collectionId, 'doc-1', 'brands', [brandId], 'alice', AS);
    await restrict(collectionId, 'doc-1', []); // owners and admins only: an empty list is a restriction too
    docWrites = [];
    const out = await upsertDocument(T, ORG, collectionId, 'doc-1', 'sync', { title: 'Plan', text: V2 });
    expect([out.revision, out.restrictedTo, out.brands]).toEqual([2, [], [brandId]]);
    expect(await row(collectionId)).toMatchObject({ text: V2, restrictedTo: [], brands: [brandId] });
    expect(docWrites.length).toBeGreaterThan(0);
    for (const value of docWrites) expect(value === null ? 'deleted' : (JSON.parse(value) as { restrictedTo?: string[] }).restrictedTo).toEqual([]);
    expect(await getCollection(T, ORG, collectionId, AS)).toMatchObject({ documentCount: 1, chunkCount: out.chunkCount, hasRestricted: true, hasBrands: true });
    expect(await getDocument(T, ORG, collectionId, 'doc-1', {})).toBeNull();
  });

  it('a restriction set while the replace was running is kept', async () => {
    const collectionId = await library();
    beforeSwap = async () => { await restrict(collectionId); };
    await upsertDocument(T, ORG, collectionId, 'doc-1', 'sync', { title: 'Plan', text: V2 });
    expect(await row(collectionId)).toMatchObject({ text: V2, restrictedTo: ['viewer'] });
  });

  it('a person who may not open the document cannot replace it; an indexer and a sync job can, and it stays restricted', async () => {
    const collectionId = await library();
    await restrict(collectionId);
    const as = (text: string, caller?: { subject: string }, syncJob?: true) => upsertDocument(T, ORG, collectionId, 'doc-1', 'x', { title: 'Plan', text, ...(syncJob ? { syncJob } : {}) }, caller);
    // Refused for the same text too: "unchanged" would say what the document holds.
    for (const text of [V2, V1]) await expect(as(text, OUTSIDER)).rejects.toMatchObject({ httpStatus: 404 });
    expect(await row(collectionId)).toMatchObject({ text: V1, restrictedTo: ['viewer'] });
    await as(V2);
    expect(await row(collectionId)).toMatchObject({ text: V2, restrictedTo: ['viewer'] });
    await as(V1, OUTSIDER, true);
    expect(await row(collectionId)).toMatchObject({ text: V1, revision: 3, restrictedTo: ['viewer'] });
  });

  it('a document deleted while the replace was running stays deleted', async () => {
    const collectionId = await library();
    beforeSwap = async () => { await deleteDocument(T, ORG, collectionId, 'doc-1', AS); };
    await expect(upsertDocument(T, ORG, collectionId, 'doc-1', 'sync', { title: 'Plan', text: V2 })).rejects.toMatchObject({ httpStatus: 404 });
    expect(await row(collectionId)).toBeNull();
    expect((await getCollection(T, ORG, collectionId, AS))?.documentCount).toBe(0);
  });

  it('two corrections of the same revision: the second is refused, and the first is kept', async () => {
    const collectionId = await library();
    const correct = (find: string, replace: string) => correctDocumentText(T, ORG, collectionId, 'doc-1', { edits: [{ find, replace }], expectedRevision: 1 }, 'alice', AS);
    beforeSwap = async () => { await correct('corpus', 'library'); };
    await expect(correct('original', 'first')).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'revision_conflict', currentRevision: 2, expectedRevision: 1 } });
    expect(await row(collectionId)).toMatchObject({ text: V1.replace('corpus', 'library'), revision: 2 });
  });

  it('a correction of an old revision is refused before anything is dropped: the current chunks stay', async () => {
    const collectionId = await library();
    await upsertDocument(T, ORG, collectionId, 'doc-1', 'alice', { title: 'Plan', text: V2 });
    const col = (await getCollection(T, ORG, collectionId, AS))!;
    const chunks = async (): Promise<string[]> => {
      const { matches } = await buildHostSurfaceBundle({ tenantId: T }).db.vector.query({ namespace: collectionNamespace(col), vector: new Array(256).fill(0.02), topK: 50, embedderId: localEmbedderId(256) });
      return (matches as Array<{ id: string }>).map((m) => m.id);
    };
    expect(await chunks(), 'control: revision 2 is indexed').toEqual(['doc-1:0']);
    await expect(upsertDocument(T, ORG, collectionId, 'doc-1', 'alice', { title: 'Plan', text: 'a correction of revision 1', expectedRevision: 1 }))
      .rejects.toMatchObject({ httpStatus: 409, details: { reason: 'revision_conflict', currentRevision: 2, expectedRevision: 1 } });
    expect(await chunks()).toEqual(['doc-1:0']);
    expect(await row(collectionId)).toMatchObject({ text: V2, revision: 2 });
  });

  it('a sync that meets a newer revision does not fail: it is the revision after it, and no old chunk stays', async () => {
    const collectionId = await library();
    const long = Array.from({ length: 400 }, (_, i) => `Sentence ${i} of the longer corpus text.`).join('\n\n');
    let longChunks = 0;
    beforeSwap = async () => { longChunks = (await upsertDocument(T, ORG, collectionId, 'doc-1', 'alice', { title: 'Plan', text: long })).chunkCount; };
    const out = await upsertDocument(T, ORG, collectionId, 'doc-1', 'sync', { title: 'Plan', text: V2 });
    expect(longChunks, 'control: the newer revision had more chunks').toBeGreaterThan(1);
    expect(out).toMatchObject({ revision: 3, chunkCount: 1 });
    expect((await listDocumentRevisions(T, ORG, collectionId, 'doc-1', AS)).map((r) => r.revision)).toEqual([3, 2, 1]);
    const col = await getCollection(T, ORG, collectionId, AS);
    expect(col).toMatchObject({ documentCount: 1, chunkCount: 1 });
    const { matches } = await buildHostSurfaceBundle({ tenantId: T }).db.vector.query({ namespace: collectionNamespace(col!), vector: new Array(256).fill(0.02), topK: 50, embedderId: localEmbedderId(256) });
    expect((matches as Array<{ id: string }>).map((m) => m.id)).toEqual(['doc-1:0']);
  });

  it('a first write does not land over a document created under the same id meanwhile', async () => {
    const collectionId = await library();
    beforeSwap = async () => {
      await upsertDocument(T, ORG, collectionId, 'doc-2', 'alice', { title: 'Other', text: V1 });
      await restrict(collectionId, 'doc-2');
    };
    await expect(ingestDocument(T, ORG, 'sync', collectionId, { title: 'Other', text: V2 }, { documentId: 'doc-2' })).rejects.toMatchObject({ httpStatus: 409 });
    expect(await row(collectionId, 'doc-2')).toMatchObject({ text: V1, restrictedTo: ['viewer'] });
  });
});
