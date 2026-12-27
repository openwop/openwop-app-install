/**
 * ADR 0398 Phase 2 — media-collection → KB bridge.
 *
 * Pins: extractable assets ingest as untrusted-fenced, stable-id (`media:<assetId>`)
 * documents; non-extractable assets are SKIPPED with a per-asset reason (typed, itemized —
 * never a silent drop); re-running is IDEMPOTENT (no duplicate docs / no count drift); and
 * an unknown media collection is a typed 404.
 *
 * (Not asserted here: that the bridge is a one-directional kb→media read is an import-graph
 * property of `kbService`, not a runtime behaviour.)
 *
 * Sabotage witnesses (grade-tests wave 6): a non-stable doc id reds the idempotent case;
 * dropping the skip push or the `source.kind !== 'text' ⇒ untrusted` rule reds the first;
 * returning empty instead of the 404 reds the last.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initInMemorySurfaces, storeMediaAsset } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { createCollection, deleteCollection, ingestMediaCollection, getCollection, getDocument, listDocuments, setDocumentList, KB_MAINTENANCE_CALLER } from '../src/features/kb/kbService.js';
import { createCollection as createMediaCollection, createAsset } from '../src/features/media/mediaService.js';

const tenantId = 'tenant-bridge';
const orgId = 'org-bridge';

async function seedAsset(mediaCollectionId: string, name: string, contentType: string, body: string): Promise<string> {
  const stored = await storeMediaAsset(tenantId, { owner: { orgId: tenantId }, contentBase64: Buffer.from(body).toString('base64'), contentType });
  const asset = await createAsset({ tenantId, orgId, collectionId: mediaCollectionId, name, contentType, sizeBytes: stored.bytes, storageRef: stored.token, serveToken: stored.token, uploadedBy: 'actor' });
  return asset.assetId;
}

describe('ingestMediaCollection (ADR 0398 P2)', () => {
  beforeAll(async () => {
    initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-kbbridge-')) });
    initHostExtPersistence(await openStorage('memory://'));
  });

  it('ingests extractable assets untrusted-fenced + skips non-extractable ones with a reason', async () => {
    const kb = await createCollection(tenantId, orgId, 'actor', { name: 'From Media' });
    const media = await createMediaCollection(tenantId, orgId, 'Docs', 'actor');
    await seedAsset(media.collectionId, 'notes.txt', 'text/plain', '# Notes\nQuarterly revenue rose sharply.');
    await seedAsset(media.collectionId, 'clip.mp4', 'video/mp4', 'not-really-a-video');

    const result = await ingestMediaCollection(tenantId, orgId, 'actor', kb.collectionId, media.collectionId);
    expect(result.ingested).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.name).toBe('clip.mp4');
    expect(result.skipped[0]!.reason).toMatch(/extract|supported|video/i);

    const docs = await listDocuments(tenantId, orgId, kb.collectionId);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.documentId.startsWith('media:')).toBe(true);
    expect(docs[0]!.contentTrust).toBe('untrusted'); // file-extracted content is never trusted
  });

  it('is idempotent — a re-run does not duplicate docs or drift the collection count', async () => {
    const kb = await createCollection(tenantId, orgId, 'actor', { name: 'Idem' });
    const media = await createMediaCollection(tenantId, orgId, 'Docs2', 'actor');
    await seedAsset(media.collectionId, 'a.md', 'text/markdown', '# A\nAlpha section body.');
    await seedAsset(media.collectionId, 'b.md', 'text/markdown', '# B\nBeta section body.');

    const first = await ingestMediaCollection(tenantId, orgId, 'actor', kb.collectionId, media.collectionId);
    expect(first.ingested).toBe(2);
    const second = await ingestMediaCollection(tenantId, orgId, 'actor', kb.collectionId, media.collectionId);
    expect(second.ingested).toBe(2); // re-ingests (snapshot), but…

    const col = await getCollection(tenantId, orgId, kb.collectionId);
    expect(col!.documentCount).toBe(2); // …NO duplicate docs / count drift (stable-id upsert)
    const docs = await listDocuments(tenantId, orgId, kb.collectionId);
    expect(docs).toHaveLength(2);
    expect(docs.every((d) => d.documentId.startsWith('media:'))).toBe(true); // media:<assetId> ids
  });

  it('ADR 1285: a re-import keeps who may read the document, and someone who may not read it replaces nothing', async () => {
    const AS = KB_MAINTENANCE_CALLER;
    const kb = await createCollection(tenantId, orgId, 'actor', { name: 'Restricted' });
    const other = await createCollection(tenantId, orgId, 'actor', { name: 'Elsewhere' });
    const media = await createMediaCollection(tenantId, orgId, 'Docs3', 'actor');
    const documentId = `media:${await seedAsset(media.collectionId, 'plan.md', 'text/markdown', '# Plan\nThe plan body.')}`;
    await ingestMediaCollection(tenantId, orgId, 'actor', kb.collectionId, media.collectionId);
    await setDocumentList(tenantId, orgId, kb.collectionId, documentId, 'restrictedTo', ['viewer'], 'actor', AS);

    expect(await ingestMediaCollection(tenantId, orgId, 'actor', kb.collectionId, media.collectionId, AS)).toEqual({ ingested: 1, skipped: [] });
    expect(await getDocument(tenantId, orgId, kb.collectionId, documentId, AS)).toMatchObject({ revision: 2, restrictedTo: ['viewer'] });

    // Into this collection or another one: the same refusal, and nothing moved.
    const here = await ingestMediaCollection(tenantId, orgId, 'other', kb.collectionId, media.collectionId, { subject: 'other' });
    const there = await ingestMediaCollection(tenantId, orgId, 'other', other.collectionId, media.collectionId, { subject: 'other' });
    expect([here.ingested, here.skipped.length, there.ingested]).toEqual([0, 1, 0]);
    expect(there.skipped).toEqual(here.skipped);
    expect(await getDocument(tenantId, orgId, kb.collectionId, documentId, AS)).toMatchObject({ revision: 2, restrictedTo: ['viewer'] });
    expect(await listDocuments(tenantId, orgId, other.collectionId, AS)).toEqual([]);
  });

  it('a file that another collection holds is not taken from it; once that collection is gone it can be imported', async () => {
    const AS = KB_MAINTENANCE_CALLER;
    const first = await createCollection(tenantId, orgId, 'actor', { name: 'First' });
    const second = await createCollection(tenantId, orgId, 'actor', { name: 'Second' });
    const media = await createMediaCollection(tenantId, orgId, 'Docs4', 'actor');
    const documentId = `media:${await seedAsset(media.collectionId, 'terms.md', 'text/markdown', '# Terms\nThe terms body.')}`;
    await ingestMediaCollection(tenantId, orgId, 'actor', first.collectionId, media.collectionId);
    // The document itself is not restricted; only its collection could be.
    const taken = await ingestMediaCollection(tenantId, orgId, 'actor', second.collectionId, media.collectionId);
    expect([taken.ingested, taken.skipped.length]).toEqual([0, 1]);
    expect(await getDocument(tenantId, orgId, first.collectionId, documentId, AS)).toMatchObject({ documentId });
    expect(await listDocuments(tenantId, orgId, second.collectionId, AS)).toEqual([]);

    await deleteCollection(tenantId, orgId, first.collectionId, AS);
    expect((await ingestMediaCollection(tenantId, orgId, 'actor', second.collectionId, media.collectionId)).ingested).toBe(1);
  });

  it('404s on an unknown media collection', async () => {
    const kb = await createCollection(tenantId, orgId, 'actor', { name: 'X' });
    await expect(ingestMediaCollection(tenantId, orgId, 'actor', kb.collectionId, 'mcol:does-not-exist')).rejects.toMatchObject({ httpStatus: 404 });
  });
});
