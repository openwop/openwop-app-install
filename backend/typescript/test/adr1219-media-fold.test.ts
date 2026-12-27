/**
 * ADR 1219 P1 (D7) — a media object survives a tenant fold.
 *
 * WHY THIS EXISTS. ADR 1168 puts media bytes in the blob backend at
 * `media/<tenant>/<token>` and used to recompute that key from the row's
 * `tenantId` on every read. The tenant fold (an anonymous visitor signs in,
 * ADR 1175) rewrites `tenantId` inside every `host_ext_kv` row, but the object
 * stays where it was written. So after a fold the read asked for
 * `media/<new>/<token>`, found nothing, and the asset resolved `null`; teardown
 * of the new tenant listed only `media/<new>/` and left the object behind. The
 * row now stores the key it was written under (`blobKey`), and reads, deletes
 * and teardown use it.
 *
 * Runs the REAL fold (`storage.reassignTenant` on the SQLite adapter, the same
 * one host-ext persistence writes through) and the real in-process blob surface,
 * forced on with `OPENWOP_MEDIA_BYTES=blob`.
 *
 * Red when: a folded asset stops resolving (1); deleting a folded asset leaves
 * its object (2); teardown of the destination tenant leaves the object or the
 * row (3); the conversion moves bytes without recording where (4); a row written
 * before this change stops resolving or stops being purged (5); inline mode
 * changes (6); a later purge of the OLD tenant deletes an object the
 * destination tenant's row still names (7, MEDIA-1).
 *
 * ADR 1219 P6 (D4), same file: red when the indexed row-expiry sweep leaves an
 * expired asset's object behind, removes an unexpired, extended or held asset,
 * or removes anything in `report` mode (8, 9).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initHostExtPersistence, DurableCollection, purgeTenantHostExt } from '../src/host/hostExtPersistence.js';
import { runRowExpirySweepOnce } from '../src/host/retentionClassSweep.js';
import { setRetentionHold, clearRetentionHold } from '../src/host/retentionHold.js';
import {
  storeMediaAsset,
  resolveMediaAsset,
  deleteMediaAsset,
  extendMediaAssetExpiry,
  mediaBlobKey,
  mediaBlobTenantPrefix,
  moveInlineMediaBytesPage,
  buildHostSurfaceBundle,
  initInMemorySurfaces,
} from '../src/host/inMemorySurfaces.js';

interface StoredRow { token: string; tenantId: string; orgId?: string; contentBase64: string; bytesAt?: 'blob'; blobKey?: string; contentType: string; bytes: number; expiresAtMs: number }
const rows = (): DurableCollection<StoredRow> => new DurableCollection<StoredRow>('media:bytes', (e) => e.token);
const PNG = Buffer.from('a fake png that an anonymous visitor uploaded').toString('base64');
const MEDIA_ROOT = '__openwop_media_bytes__';

const blob = () => buildHostSurfaceBundle({ tenantId: MEDIA_ROOT }).storage.blob;
async function objectAt(key: string): Promise<string | null> {
  const got = (await blob().get({ key })) as { found?: boolean; contentBase64?: string };
  return got.found ? (got.contentBase64 ?? null) : null;
}
async function keysUnder(tenantId: string): Promise<string[]> {
  const r = (await blob().list({ prefix: mediaBlobTenantPrefix(tenantId) })) as { entries?: Array<{ key?: unknown }> };
  return (r.entries ?? []).map((e) => String(e.key));
}

// The in-process blob store is shared by every case in this file, so each
// case uses tenants of its own.
let n = 0;
const pair = (): { from: string; to: string } => { n += 1; return { from: `anon:fold-${n}`, to: `user:fold-${n}` }; };

let storage: Storage;
let surfacesReady = false;
beforeEach(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  if (!surfacesReady) { initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'adr1219-')) }); surfacesReady = true; }
  process.env.OPENWOP_MEDIA_BYTES = 'blob';
});
afterEach(() => { delete process.env.OPENWOP_MEDIA_BYTES; });

describe('ADR 1219 D7 — a blob-backed asset after a tenant fold', () => {
  it('1. still resolves for the destination tenant, and the object did not move', async () => {
    const { from, to } = pair();
    const r = await storeMediaAsset(from, { owner: { orgId: from }, contentBase64: PNG, contentType: 'image/png' });

    await storage.reassignTenant(from, to);

    expect(await resolveMediaAsset(r.token)).toMatchObject({ tenantId: to, contentBase64: PNG, contentType: 'image/png' });
    // Why it resolves: the fold re-stamped the row's tenant, left the stored key
    // alone, and the object never moved.
    expect(await rows().get(r.token)).toMatchObject({ tenantId: to, orgId: to, bytesAt: 'blob', contentBase64: '', blobKey: mediaBlobKey(from, r.token) });
    expect(await objectAt(mediaBlobKey(from, r.token))).toBe(PNG);
    expect(await objectAt(mediaBlobKey(to, r.token))).toBeNull();
    // An expiry change keeps the key (and keeps the bytes out of the row).
    expect(await extendMediaAssetExpiry(to, r.token, Date.now() + 3_600_000)).toBe(true);
    expect(await rows().get(r.token)).toMatchObject({ blobKey: mediaBlobKey(from, r.token), contentBase64: '' });
    expect((await resolveMediaAsset(r.token))?.contentBase64).toBe(PNG);
  });

  it('2. deleting the folded asset removes its object', async () => {
    const { from, to } = pair();
    const r = await storeMediaAsset(from, { owner: { orgId: from }, contentBase64: PNG, contentType: 'image/png' });
    await storage.reassignTenant(from, to);
    expect(await deleteMediaAsset(from, r.token)).toBe(false); // the old tenant no longer owns it
    expect(await deleteMediaAsset(to, r.token)).toBe(true);
    expect(await objectAt(mediaBlobKey(from, r.token))).toBeNull();
    expect(await rows().get(r.token)).toBeNull();
  });

  it('3. teardown of the destination tenant removes the object it adopted, and its own', async () => {
    const { from, to } = pair();
    const adopted = await storeMediaAsset(from, { owner: { orgId: from }, contentBase64: PNG, contentType: 'image/png' });
    const own = await storeMediaAsset(to, { owner: { orgId: to }, contentBase64: PNG, contentType: 'image/png' });
    // A bystander under neither prefix must survive.
    const other = pair();
    const bystander = await storeMediaAsset(other.from, { owner: { orgId: other.from }, contentBase64: PNG, contentType: 'image/png' });
    await storage.reassignTenant(from, to);

    await purgeTenantHostExt(to);

    expect(await keysUnder(from)).toEqual([]);
    expect(await keysUnder(to)).toEqual([]);
    expect(await rows().get(adopted.token)).toBeNull();
    expect(await rows().get(own.token)).toBeNull();
    expect(await objectAt(mediaBlobKey(other.from, bystander.token))).toBe(PNG);
    expect((await resolveMediaAsset(bystander.token))?.contentBase64).toBe(PNG);
  });

  it('7. purging the OLD tenant after a fold leaves the object the destination still names (MEDIA-1)', async () => {
    const { from, to } = pair();
    const adopted = await storeMediaAsset(from, { owner: { orgId: from }, contentBase64: PNG, contentType: 'image/png' });
    // An object under the old prefix that no row names (a crash between the
    // object write and the row write) must still be swept.
    const strayKey = mediaBlobKey(from, `stray-${n}`);
    await blob().put({ key: strayKey, contentBase64: PNG, contentType: 'image/png' });
    await storage.reassignTenant(from, to);

    await purgeTenantHostExt(from);

    expect(await objectAt(mediaBlobKey(from, adopted.token))).toBe(PNG);
    expect(await rows().get(adopted.token)).toMatchObject({ tenantId: to, blobKey: mediaBlobKey(from, adopted.token) });
    expect(await resolveMediaAsset(adopted.token)).toMatchObject({ tenantId: to, contentBase64: PNG });
    expect(await objectAt(strayKey)).toBeNull();
    expect(await keysUnder(from)).toEqual([mediaBlobKey(from, adopted.token)]);
  });

  it('4. bytes the conversion moves out of a row are found after a fold too', async () => {
    const { from, to } = pair();
    const token = `inline-${n}`;
    await rows().put({ token, tenantId: from, contentBase64: PNG, contentType: 'image/png', bytes: 10, expiresAtMs: Date.now() + 3_600_000 });
    const out = await moveInlineMediaBytesPage(null, 100);
    expect(out.moved).toBeGreaterThanOrEqual(1);
    await storage.reassignTenant(from, to);
    expect(await resolveMediaAsset(token)).toMatchObject({ tenantId: to, contentBase64: PNG });
    expect(await rows().get(token)).toMatchObject({ bytesAt: 'blob', blobKey: mediaBlobKey(from, token), contentBase64: '' });
  });
});

describe('ADR 1219 D7 — existing installs', () => {
  it('5. a blob row written before this change (no blobKey) still resolves and is still purged by prefix', async () => {
    const { from } = pair();
    const token = `pre-1219-${n}`;
    await blob().put({ key: mediaBlobKey(from, token), contentBase64: PNG, contentType: 'image/png' });
    await rows().put({ token, tenantId: from, contentBase64: '', bytesAt: 'blob', contentType: 'image/png', bytes: 10, expiresAtMs: Date.now() + 3_600_000 });
    expect((await resolveMediaAsset(token))?.contentBase64).toBe(PNG);
    await purgeTenantHostExt(from);
    expect(await objectAt(mediaBlobKey(from, token))).toBeNull();
  });

  it('6. inline mode is unchanged: bytes in the row, no key, and a fold keeps them readable', async () => {
    process.env.OPENWOP_MEDIA_BYTES = 'inline';
    const { from, to } = pair();
    const r = await storeMediaAsset(from, { owner: { orgId: from }, contentBase64: PNG, contentType: 'image/png' });
    const stored = await rows().get(r.token);
    expect(stored).toMatchObject({ contentBase64: PNG });
    expect(stored?.bytesAt).toBeUndefined();
    expect(stored?.blobKey).toBeUndefined();
    expect(await objectAt(mediaBlobKey(from, r.token))).toBeNull();
    await storage.reassignTenant(from, to);
    expect(await resolveMediaAsset(r.token)).toMatchObject({ tenantId: to, contentBase64: PNG });
  });
});

describe('ADR 1219 D4 / P6 — expired media leaves by the indexed row-expiry sweep', () => {
  it('8. an expired asset goes with its object; an unexpired, an extended and a held one stay', async () => {
    const { from: t, to: heldT } = pair();
    const expired = await storeMediaAsset(t, { owner: { orgId: t }, contentBase64: PNG, contentType: 'image/png', ttlSeconds: 1 });
    const fresh = await storeMediaAsset(t, { owner: { orgId: t }, contentBase64: PNG, contentType: 'image/png' });
    const extended = await storeMediaAsset(t, { owner: { orgId: t }, contentBase64: PNG, contentType: 'image/png', ttlSeconds: 1 });
    expect(await extendMediaAssetExpiry(t, extended.token, Date.now() + 3_600_000)).toBe(true);
    const held = await storeMediaAsset(heldT, { owner: { orgId: heldT }, contentBase64: PNG, contentType: 'image/png', ttlSeconds: 1 });
    await setRetentionHold(heldT, 'legal');
    try {
      const r = await runRowExpirySweepOnce({ storage, now: Date.now() + 10_000, env: {} });
      const ns = r.namespaces.find((x) => x.ns === 'media:bytes');
      // The held row has no tenant column, so it is selected; the handler keeps it.
      expect(ns).toMatchObject({ selected: 2, removed: 1, kept: 1, failed: 0 });

      expect(await rows().get(expired.token)).toBeNull();
      expect(await objectAt(mediaBlobKey(t, expired.token))).toBeNull();
      for (const [tenant, tok] of [[t, fresh.token], [t, extended.token], [heldT, held.token]] as const) {
        expect(await rows().get(tok)).not.toBeNull();
        expect(await objectAt(mediaBlobKey(tenant, tok))).toBe(PNG);
      }
    } finally {
      await clearRetentionHold(heldT);
    }
  });

  it('9. report mode (and the dry-run flag) counts and removes nothing', async () => {
    const { from: t } = pair();
    const a = await storeMediaAsset(t, { owner: { orgId: t }, contentBase64: PNG, contentType: 'image/png', ttlSeconds: 1 });
    for (const env of [{ OPENWOP_ROW_EXPIRY_SWEEP: 'report' }, { OPENWOP_RETENTION_SWEEP_DRY_RUN: 'true' }]) {
      const r = await runRowExpirySweepOnce({ storage, now: Date.now() + 10_000, env });
      expect(r.mode).toBe('report');
      expect(r.namespaces.find((x) => x.ns === 'media:bytes')).toMatchObject({ selected: 1, removed: 0 });
    }
    expect(await objectAt(mediaBlobKey(t, a.token))).toBe(PNG);
    expect(await rows().get(a.token)).not.toBeNull();
  });
});
