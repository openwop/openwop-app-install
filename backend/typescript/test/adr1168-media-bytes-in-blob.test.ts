/**
 * ADR 1168 — media bytes live in the blob backend, not in `host_ext_kv`.
 *
 * WHY THIS EXISTS. Every upload and every generated image used to be a base64
 * string inside a `media:bytes` row — inside the one Postgres table every
 * feature shares — even on a host with an object store selected. This file pins
 * the move: where new bytes go, that every read path still returns them, that
 * the row never silently gets the bytes copied back into it, that deleting an
 * asset removes its object, and that rows written before the upgrade are moved
 * without ever dropping the only copy.
 *
 * Runs on the real SQLite adapter and the real in-process blob surface, forced
 * on with `OPENWOP_MEDIA_BYTES=blob` (in production `auto` selects it when a
 * durable blob backend is configured).
 *
 * Red when: bytes stay in the row under the blob target (1); a read stops
 * hydrating (1, 2); an expiry change writes the bytes back inline (3); a delete
 * or an expiry leaves the object behind (4, 5); the default moves off inline,
 * `auto` stops choosing the media table with no durable backend, or `inline`
 * stops being honoured (6); a
 * blob outage fails the store instead of falling back (7, 14); the mover drops an inline copy it did not verify, moves an
 * expired row, or is not idempotent (8, 9); teardown leaves a tenant's objects
 * (10); a replay refuses the store (11); a media-table row is not moved to
 * object storage, or its table row outlives the move (13); the table move drops
 * an inline copy it did not read back, leaves a table row behind a raced row,
 * or is not idempotent (15).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence, DurableCollection, __hostExtStorage } from '../src/host/hostExtPersistence.js';
import {
  storeMediaAsset,
  resolveMediaAsset,
  deleteMediaAsset,
  extendMediaAssetExpiry,
  capMediaAssetExpiry,
  mediaBytesTarget,
  MEDIA_BYTES_DEFAULT,
  mediaBlobKey,
  moveInlineMediaBytesPage,
  countInlineMediaBytes,
  readMediaAssetHead,
  openMediaAssetBytes,
  purgeTenantMediaBlobs,
  buildHostSurfaceBundle,
  initInMemorySurfaces,
} from '../src/host/inMemorySurfaces.js';
import { runBackfillSlice, isBackfillDone, __resetBackfillsForTests } from '../src/host/backfill/backfillRunner.js';
import { mediaBytesBackfill, mediaBytesToTableBackfill, registerMediaBytesBackfill } from '../src/host/backfill/mediaBytesBackfill.js';
import { moveInlineMediaBytesToTablePage } from '../src/host/inMemorySurfaces.js';
import { runWithEffectContext } from '../src/host/runEffectContext.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface StoredRow { token: string; tenantId: string; contentBase64: string; bytesAt?: 'blob' | 'table'; contentType: string; bytes: number; expiresAtMs: number; storedAtMs?: number }
const rows = (): DurableCollection<StoredRow> => new DurableCollection<StoredRow>('media:bytes', (e) => e.token);
const PNG = Buffer.from('a fake png, long enough to be worth moving').toString('base64');
const JPG = Buffer.from('a different fake jpeg body').toString('base64');
const MEDIA_ROOT = '__openwop_media_bytes__';

/** The media object as the blob backend holds it, read through a host bundle
 *  for the media root — the same backend `storeMediaAsset` wrote to. */
async function objectFor(tenantId: string, token: string): Promise<string | null> {
  const got = (await buildHostSurfaceBundle({ tenantId: MEDIA_ROOT }).storage.blob.get({ key: mediaBlobKey(tenantId, token) })) as { found?: boolean; contentBase64?: string };
  return got.found ? (got.contentBase64 ?? null) : null;
}

let surfacesReady = false;
beforeEach(async () => {
  __resetBackfillsForTests();
  initHostExtPersistence(await openStorage('memory://'));
  if (!surfacesReady) { initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'adr1168-')) }); surfacesReady = true; }
  process.env.OPENWOP_MEDIA_BYTES = 'blob';
});
afterEach(() => {
  delete process.env.OPENWOP_MEDIA_BYTES;
  __resetBackfillsForTests();
});

describe('ADR 1168 — new media bytes go to the blob backend', () => {
  it('1. the row keeps metadata only; the object holds the bytes; a read returns them', async () => {
    const r = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png' });
    const stored = await rows().get(r.token);
    expect(stored).toMatchObject({ tenantId: 'tA', contentBase64: '', bytesAt: 'blob', contentType: 'image/png', bytes: Buffer.byteLength(PNG, 'base64') });
    expect(await objectFor('tA', r.token)).toBe(PNG);
    expect(await resolveMediaAsset(r.token)).toMatchObject({ tenantId: 'tA', contentBase64: PNG, contentType: 'image/png' });
    expect(r.bytes).toBe(Buffer.byteLength(PNG, 'base64'));
  });

  it('2. an inline row written before the upgrade still resolves, unchanged', async () => {
    await rows().put({ token: 'legacy-inline', tenantId: 'tA', contentBase64: JPG, contentType: 'image/jpeg', bytes: 5, expiresAtMs: Date.now() + 60_000 });
    expect((await resolveMediaAsset('legacy-inline'))?.contentBase64).toBe(JPG);
    expect((await rows().get('legacy-inline'))?.bytesAt).toBeUndefined();
  });

  it('3. extending or capping the expiry never copies the bytes back into the row', async () => {
    const r = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png', ttlSeconds: 60 });
    const later = Date.now() + 10 * 60_000;
    expect(await extendMediaAssetExpiry('tA', r.token, later)).toBe(true);
    expect(await rows().get(r.token)).toMatchObject({ contentBase64: '', bytesAt: 'blob', expiresAtMs: later });
    const sooner = Date.now() + 5 * 60_000;
    expect(await capMediaAssetExpiry('tA', r.token, sooner)).toBe(true);
    expect(await rows().get(r.token)).toMatchObject({ contentBase64: '', bytesAt: 'blob', expiresAtMs: sooner });
    // Still served, and a foreign tenant still cannot touch it.
    expect((await resolveMediaAsset(r.token))?.contentBase64).toBe(PNG);
    expect(await extendMediaAssetExpiry('tOther', r.token, later + 1)).toBe(false);
    expect(await capMediaAssetExpiry('tOther', r.token, 1)).toBe(false);
  });

  it('4. deleting an asset removes its object; a foreign tenant removes nothing', async () => {
    const r = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png' });
    expect(await deleteMediaAsset('tOther', r.token)).toBe(false);
    expect(await objectFor('tA', r.token)).toBe(PNG);
    expect(await deleteMediaAsset('tA', r.token)).toBe(true);
    expect(await objectFor('tA', r.token)).toBeNull();
    expect(await rows().get(r.token)).toBeNull();
    expect(await resolveMediaAsset(r.token)).toBeNull();
  });

  it('5. an expired asset is removed with its object on the next read', async () => {
    const r = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png' });
    const stored = (await rows().get(r.token))!;
    await rows().put({ ...stored, expiresAtMs: Date.now() - 1 });
    expect(await resolveMediaAsset(r.token)).toBeNull();
    expect(await rows().get(r.token)).toBeNull();
    expect(await objectFor('tA', r.token)).toBeNull();
  });

  it('6. the default is AUTO; `auto` with no durable object store means the media table; `inline` and `blob` are honoured', async () => {
    delete process.env.OPENWOP_MEDIA_BYTES;
    // ADR 1219 D6: the default flipped to `auto` with the user's approval
    // (2026-12-29). An unset variable must behave exactly like `auto`.
    expect(MEDIA_BYTES_DEFAULT).toBe('auto');
    expect(mediaBytesTarget()).toBe('table');
    process.env.OPENWOP_MEDIA_BYTES = 'auto';
    expect(mediaBytesTarget()).toBe('table'); // the test host selects the memory blob, which never counts
    const r = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png' });
    expect(await rows().get(r.token)).toMatchObject({ contentBase64: '', bytesAt: 'table' });
    expect((await __hostExtStorage()!.mediaBytesGet!('tA', r.token))?.toString('base64')).toBe(PNG);
    expect(await objectFor('tA', r.token)).toBeNull();
    expect((await resolveMediaAsset(r.token))?.contentBase64).toBe(PNG);
    expect(registerMediaBytesBackfill()).toBe(false); // no object storage to move bytes to

    process.env.OPENWOP_MEDIA_BYTES = 'inline';
    expect(mediaBytesTarget()).toBe('inline');
    const inline = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: JPG, contentType: 'image/jpeg' });
    expect(await rows().get(inline.token)).toMatchObject({ contentBase64: JPG });
    expect((await rows().get(inline.token))?.bytesAt).toBeUndefined();
    process.env.OPENWOP_MEDIA_BYTES = 'table';
    expect(mediaBytesTarget()).toBe('table');
    process.env.OPENWOP_MEDIA_BYTES = 'blob';
    expect(mediaBytesTarget()).toBe('blob');
    expect(registerMediaBytesBackfill()).toBe(true);
  });

  it('7. a row that points at a missing object resolves to null and keeps its pointer', async () => {
    const r = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png' });
    await buildHostSurfaceBundle({ tenantId: MEDIA_ROOT }).storage.blob.delete({ key: mediaBlobKey('tA', r.token) });
    expect(await resolveMediaAsset(r.token)).toBeNull();
    // NOT deleted: a transient read failure must not destroy the pointer.
    expect(await rows().get(r.token)).toMatchObject({ bytesAt: 'blob' });
  });
});

describe('ADR 1168 — moving bytes written before the upgrade', () => {
  it('8. the conversion moves inline rows, removes expired ones, and is idempotent', async () => {
    const live = Date.now() + 60 * 60_000;
    await rows().put({ token: 'old-1', tenantId: 'tA', contentBase64: PNG, contentType: 'image/png', bytes: 10, expiresAtMs: live });
    await rows().put({ token: 'old-2', tenantId: 'tB', contentBase64: JPG, contentType: 'image/jpeg', bytes: 20, expiresAtMs: live });
    await rows().put({ token: 'old-expired', tenantId: 'tA', contentBase64: PNG, contentType: 'image/png', bytes: 10, expiresAtMs: Date.now() - 1 });
    const fresh = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png' }); // already external
    expect(await countInlineMediaBytes()).toEqual({ rows: 3, bytes: 40, external: 1, inTable: 0, inTableBytes: 0 });
    expect(await mediaBytesBackfill.remaining!(await openStorage('memory://'))).toBe(3);

    // batchSize 10 ⇒ a window of ONE row per batch: proves the cursor walks.
    const storage = await openStorage('memory://');
    const out = await runBackfillSlice(storage, mediaBytesBackfill, { batchSize: 10, batchDelayMs: 0, sleep: async () => {} });
    expect(out.outcome).toBe('done');
    expect(out.processed).toBe(2);
    expect(await isBackfillDone(storage, mediaBytesBackfill.id)).toBe(true);

    expect(await rows().get('old-1')).toMatchObject({ contentBase64: '', bytesAt: 'blob' });
    expect(await rows().get('old-2')).toMatchObject({ contentBase64: '', bytesAt: 'blob' });
    expect(await rows().get('old-expired')).toBeNull();
    expect(await objectFor('tA', 'old-1')).toBe(PNG);
    expect(await objectFor('tB', 'old-2')).toBe(JPG);
    expect((await resolveMediaAsset('old-1'))?.contentBase64).toBe(PNG);
    expect((await resolveMediaAsset(fresh.token))?.contentBase64).toBe(PNG);
    expect(await countInlineMediaBytes()).toEqual({ rows: 0, bytes: 0, external: 3, inTable: 0, inTableBytes: 0 });

    // A second full pass moves nothing.
    expect(await moveInlineMediaBytesPage(null, 100)).toMatchObject({ moved: 0, cursor: null });
  });

  it('8b. a corrupt row mid-page does not end the pass early (grade-code MIG-2)', async () => {
    const storage = await openStorage('memory://');
    initHostExtPersistence(storage);
    const live = Date.now() + 60 * 60_000;
    await rows().put({ token: 'm-a', tenantId: 'tA', contentBase64: PNG, contentType: 'image/png', bytes: 10, expiresAtMs: live });
    await storage.kvSet('hostext:media:bytes:m-b', '{not json');
    await rows().put({ token: 'm-c', tenantId: 'tA', contentBase64: JPG, contentType: 'image/jpeg', bytes: 20, expiresAtMs: live });
    // A window of two keys: [m-a, m-b(corrupt)] decodes to ONE item, which is not the end.
    const first = await moveInlineMediaBytesPage(null, 2);
    expect(first).toMatchObject({ moved: 1, cursor: 'm-b' });
    const second = await moveInlineMediaBytesPage(first.cursor, 2);
    expect(second).toMatchObject({ moved: 1, cursor: null });
    expect(await rows().get('m-c')).toMatchObject({ contentBase64: '', bytesAt: 'blob' });
    // A window of only the corrupt key still advances past it.
    expect(await moveInlineMediaBytesPage('m-a', 1)).toMatchObject({ moved: 0, cursor: 'm-b' });
  });

  it('9. a row that changed during the move keeps its inline bytes (no copy is dropped unverified)', async () => {
    const live = Date.now() + 60 * 60_000;
    await rows().put({ token: 'racy', tenantId: 'tA', contentBase64: PNG, contentType: 'image/png', bytes: 10, expiresAtMs: live });
    // Interpose: after the mover reads the page, the row's expiry changes.
    const real = DurableCollection.prototype.compareAndSwap;
    let raced = false;
    DurableCollection.prototype.compareAndSwap = async function (this: DurableCollection<StoredRow>, expected: StoredRow | null, next: StoredRow): Promise<boolean> {
      if (!raced && expected?.token === 'racy') {
        raced = true;
        await rows().put({ ...expected, expiresAtMs: live + 1 });
      }
      return real.call(this, expected, next) as Promise<boolean>;
    } as typeof real;
    try {
      const out = await moveInlineMediaBytesPage(null, 100);
      expect(out).toMatchObject({ moved: 0, skipped: 1 });
    } finally {
      DurableCollection.prototype.compareAndSwap = real;
    }
    // The inline copy is intact and the newer expiry survived.
    expect(await rows().get('racy')).toMatchObject({ contentBase64: PNG, expiresAtMs: live + 1 });
    expect((await rows().get('racy'))?.bytesAt).toBeUndefined();
    // The next pass moves it.
    expect(await moveInlineMediaBytesPage(null, 100)).toMatchObject({ moved: 1 });
    expect((await resolveMediaAsset('racy'))?.contentBase64).toBe(PNG);
  });

  it('10. tenant teardown removes that tenant\'s objects and no one else\'s', async () => {
    // Tenants of their own: the in-process blob store is shared by every case
    // in this file, so a reused id would count other cases' objects.
    const a1 = await storeMediaAsset('purge-a', { owner: { orgId: 'purge-a' }, contentBase64: PNG, contentType: 'image/png' });
    const a2 = await storeMediaAsset('purge-a', { owner: { orgId: 'purge-a' }, contentBase64: JPG, contentType: 'image/jpeg' });
    const b1 = await storeMediaAsset('purge-b', { owner: { orgId: 'purge-b' }, contentBase64: PNG, contentType: 'image/png' });
    // A tenant id that is a PREFIX of another must not match it.
    const ab = await storeMediaAsset('purge-a2', { owner: { orgId: 'purge-a2' }, contentBase64: PNG, contentType: 'image/png' });
    expect(await purgeTenantMediaBlobs('purge-a')).toBe(2);
    expect(await objectFor('purge-a', a1.token)).toBeNull();
    expect(await objectFor('purge-a', a2.token)).toBeNull();
    expect(await objectFor('purge-b', b1.token)).toBe(PNG);
    expect(await objectFor('purge-a2', ab.token)).toBe(PNG);
  });
});

describe('ADR 1168 — replay', () => {
  it('11. storing media during a REPLAY is not refused (it is host bookkeeping, as the KV row was)', async () => {
    // A node's own `storage.blob.put` IS refused on replay; this proves the two
    // are distinguished, with the control alongside.
    const stored = await runWithEffectContext({ runId: 'run-replay', replaying: true }, async () => {
      const r = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png' });
      const nodePut = await Promise.resolve()
        .then(() => buildHostSurfaceBundle({ tenantId: 'tA' }).storage.blob.put({ key: 'node-key', contentBase64: PNG, contentType: 'image/png' }))
        .then(() => 'allowed', (e: unknown) => (e instanceof Error ? e.name : 'error'));
      return { token: r.token, nodePut };
    });
    expect(stored.nodePut).toBe('ReplayEffectError');
    expect(await rows().get(stored.token)).toMatchObject({ bytesAt: 'blob' });
    expect((await resolveMediaAsset(stored.token))?.contentBase64).toBe(PNG);
  });
});

describe('ADR 1219 D3 (P4) — a row whose bytes are in the media_bytes table', () => {
  it('11. resolves, reads a head and a range, counts, and deletes its bytes; a foreign tenant reads nothing', async () => {
    const storage = __hostExtStorage()!;
    const raw = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7) % 256));
    const now = Date.now();
    await rows().put({ token: 'tbl-1', tenantId: 'tA', contentBase64: '', bytesAt: 'table', contentType: 'image/png', bytes: raw.length, expiresAtMs: now + 60_000, storedAtMs: now });
    await storage.mediaBytesPut!({ tenantId: 'tA', token: 'tbl-1', content: raw, createdAt: new Date(now).toISOString() });

    expect((await resolveMediaAsset('tbl-1'))?.contentBase64).toBe(raw.toString('base64'));
    expect(Buffer.compare((await readMediaAssetHead('tA', 'tbl-1', 16))!, raw.subarray(0, 16))).toBe(0);
    expect(await readMediaAssetHead('tB', 'tbl-1', 16)).toBeNull();
    const open = (await openMediaAssetBytes('tA', 'tbl-1'))!;
    expect(open.size).toBe(1000);
    expect(Buffer.compare(await open.read(500, 20), raw.subarray(500, 520))).toBe(0);
    expect(await countInlineMediaBytes()).toEqual({ rows: 0, bytes: 0, external: 0, inTable: 1, inTableBytes: 1000 });

    // Deleting the asset deletes its bytes; a foreign tenant deletes nothing.
    expect(await deleteMediaAsset('tB', 'tbl-1')).toBe(false);
    expect(await storage.mediaBytesGet!('tA', 'tbl-1')).not.toBeNull();
    expect(await deleteMediaAsset('tA', 'tbl-1')).toBe(true);
    expect(await storage.mediaBytesGet!('tA', 'tbl-1')).toBeNull();
  });

  it('12. a table row whose bytes are missing resolves to null and keeps its pointer', async () => {
    await rows().put({ token: 'tbl-2', tenantId: 'tA', contentBase64: '', bytesAt: 'table', contentType: 'image/png', bytes: 3, expiresAtMs: Date.now() + 60_000 });
    expect(await resolveMediaAsset('tbl-2')).toBeNull();
    expect(await rows().get('tbl-2')).toMatchObject({ bytesAt: 'table' });
  });

  it('13. (P5) once object storage is added, a media-table row moves there and its table row is deleted', async () => {
    const storage = __hostExtStorage()!;
    const raw = Buffer.from('bytes that sat in the media table');
    await rows().put({ token: 'tbl-3', tenantId: 'tA', contentBase64: '', bytesAt: 'table', contentType: 'image/png', bytes: raw.length, expiresAtMs: Date.now() + 60_000 });
    await storage.mediaBytesPut!({ tenantId: 'tA', token: 'tbl-3', content: raw, createdAt: new Date().toISOString() });
    expect(await mediaBytesBackfill.remaining!(storage)).toBe(1);
    expect(await moveInlineMediaBytesPage(null, 100)).toMatchObject({ moved: 1 });
    expect(await rows().get('tbl-3')).toMatchObject({ bytesAt: 'blob', contentBase64: '' });
    expect(await objectFor('tA', 'tbl-3')).toBe(raw.toString('base64'));
    expect(await storage.mediaBytesGet!('tA', 'tbl-3')).toBeNull();
    expect((await resolveMediaAsset('tbl-3'))?.contentBase64).toBe(raw.toString('base64'));
  });

  it('14. (P5) a blob write that fails goes to the media table, not inline', async () => {
    const saved = process.env.OPENWOP_SURFACE_BLOB;
    process.env.OPENWOP_SURFACE_BLOB = 'no-such-backend'; // resolving the adapter throws inside the put
    try {
      const r = await storeMediaAsset('tA', { owner: { orgId: 'tA' }, contentBase64: PNG, contentType: 'image/png' });
      expect(await rows().get(r.token)).toMatchObject({ contentBase64: '', bytesAt: 'table' });
      expect((await __hostExtStorage()!.mediaBytesGet!('tA', r.token))?.toString('base64')).toBe(PNG);
    } finally {
      if (saved === undefined) delete process.env.OPENWOP_SURFACE_BLOB; else process.env.OPENWOP_SURFACE_BLOB = saved;
    }
  });

  it('15. (P5) media-bytes-to-table moves inline rows only after reading them back, removes expired ones, and is idempotent', async () => {
    process.env.OPENWOP_MEDIA_BYTES = 'table';
    const storage = __hostExtStorage()!;
    const live = Date.now() + 60 * 60_000;
    await rows().put({ token: 'in-1', tenantId: 'tA', contentBase64: PNG, contentType: 'image/png', bytes: 10, expiresAtMs: live });
    await rows().put({ token: 'in-2', tenantId: 'tB', contentBase64: JPG, contentType: 'image/jpeg', bytes: 20, expiresAtMs: live });
    await rows().put({ token: 'in-expired', tenantId: 'tA', contentBase64: PNG, contentType: 'image/png', bytes: 10, expiresAtMs: Date.now() - 1 });
    expect(await mediaBytesToTableBackfill.applies!(storage)).toBe(true);
    expect(await mediaBytesToTableBackfill.remaining!(storage)).toBe(3);

    // A read-back that does not match keeps the inline copy and writes no pointer.
    const realGet = storage.mediaBytesGet!;
    (storage as { mediaBytesGet?: typeof realGet }).mediaBytesGet = async () => Buffer.from('not the same bytes');
    try {
      expect(await moveInlineMediaBytesToTablePage(null, 100)).toMatchObject({ moved: 0, skipped: 2 });
    } finally {
      (storage as { mediaBytesGet?: typeof realGet }).mediaBytesGet = realGet;
    }
    expect(await rows().get('in-1')).toMatchObject({ contentBase64: PNG });
    expect((await rows().get('in-1'))?.bytesAt).toBeUndefined();

    // A row that changes underneath keeps its inline bytes, and the table row just written is removed.
    const realCas = DurableCollection.prototype.compareAndSwap;
    let raced = false;
    DurableCollection.prototype.compareAndSwap = async function (this: DurableCollection<StoredRow>, expected: StoredRow | null, next: StoredRow): Promise<boolean> {
      if (!raced && expected?.token === 'in-1') { raced = true; await rows().put({ ...expected, expiresAtMs: live + 1 }); }
      return realCas.call(this, expected, next) as Promise<boolean>;
    } as typeof realCas;
    try {
      expect(await moveInlineMediaBytesToTablePage(null, 100)).toMatchObject({ moved: 1, skipped: 1 });
    } finally {
      DurableCollection.prototype.compareAndSwap = realCas;
    }
    expect(await rows().get('in-1')).toMatchObject({ contentBase64: PNG, expiresAtMs: live + 1 });
    expect(await storage.mediaBytesGet!('tA', 'in-1')).toBeNull();

    // The conversion finishes the rest, one row per window, and a second pass moves nothing.
    const out = await runBackfillSlice(storage, mediaBytesToTableBackfill, { batchSize: 10, batchDelayMs: 0, sleep: async () => {} });
    expect(out.outcome).toBe('done');
    expect(await rows().get('in-1')).toMatchObject({ contentBase64: '', bytesAt: 'table' });
    expect(await rows().get('in-2')).toMatchObject({ contentBase64: '', bytesAt: 'table' });
    expect(await rows().get('in-expired')).toBeNull();
    expect((await resolveMediaAsset('in-1'))?.contentBase64).toBe(PNG);
    expect((await resolveMediaAsset('in-2'))?.contentBase64).toBe(JPG);
    expect(await countInlineMediaBytes()).toMatchObject({ rows: 0, inTable: 2 });
    expect(await moveInlineMediaBytesToTablePage(null, 100)).toMatchObject({ moved: 0, cursor: null });
    // With object storage selected the conversion does not apply.
    process.env.OPENWOP_MEDIA_BYTES = 'blob';
    expect(await mediaBytesToTableBackfill.applies!(storage)).toBe(false);
  });
});
