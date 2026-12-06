/**
 * RI-1 (ADR 1179 follow-up) — the `media-legacy-asset-rows` conversion drains
 * legacy token-keyed media byte rows out of the media library namespace
 * (`media:asset`) into `media:bytes`, without touching the library's own rows.
 *
 * Red when: a legacy row stays under `media:asset` (1); it stops resolving by
 * its token after the move (1); a library-asset row is moved or deleted (1); an
 * expired legacy row is moved instead of removed (2); the job never reports done (3).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { moveLegacyMediaAssetRowsPage, countLegacyMediaAssetRows, resolveMediaAsset } from '../src/host/inMemorySurfaces.js';
import { mediaLegacyRowsBackfill } from '../src/host/backfill/mediaBytesBackfill.js';

let storage: Storage;
const legacy = (token: string, expiresAtMs: number): string => JSON.stringify({ token, tenantId: 't1', contentBase64: 'aGVsbG8=', contentType: 'text/plain', expiresAtMs });
beforeEach(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
});

describe('RI-1 — legacy media rows leave the library namespace', () => {
  it('1. a live legacy row moves and still resolves; a library row is untouched', async () => {
    await storage.kvSet('hostext:media:asset:tok-live', legacy('tok-live', Date.now() + 3_600_000));
    await storage.kvSet('hostext:media:asset:asset-1', JSON.stringify({ assetId: 'asset-1', tenantId: 't1', name: 'Logo' }));
    expect(await countLegacyMediaAssetRows()).toBe(1);
    await moveLegacyMediaAssetRowsPage(null, 50);
    expect(await countLegacyMediaAssetRows()).toBe(0);
    expect(await storage.kvGet('hostext:media:asset:tok-live')).toBeNull();
    expect(await storage.kvGet('hostext:media:bytes:tok-live')).not.toBeNull();
    expect((await resolveMediaAsset('tok-live'))?.contentBase64).toBe('aGVsbG8=');
    expect(await storage.kvGet('hostext:media:asset:asset-1')).not.toBeNull();
  });

  it('2. an expired legacy row is removed, not moved', async () => {
    await storage.kvSet('hostext:media:asset:tok-old', legacy('tok-old', Date.now() - 1000));
    await moveLegacyMediaAssetRowsPage(null, 50);
    expect(await storage.kvGet('hostext:media:asset:tok-old')).toBeNull();
    expect(await storage.kvGet('hostext:media:bytes:tok-old')).toBeNull();
  });

  it('3. the conversion pages to the end and reports nothing remaining', async () => {
    for (let i = 0; i < 25; i += 1) { const t = `tok-${String(i).padStart(2, '0')}`; await storage.kvSet(`hostext:media:asset:${t}`, legacy(t, Date.now() + 3_600_000)); }
    let cursor: string | null = null;
    for (let guard = 0; guard < 50; guard += 1) {
      const out = await mediaLegacyRowsBackfill.runBatch(storage, cursor, { batchSize: 50 });
      cursor = out.cursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(await mediaLegacyRowsBackfill.remaining!(storage)).toBe(0);
  });
});
