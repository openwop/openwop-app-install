/**
 * ADR 1169 RI-12 — `knowledge-sync:filestate`: a cursor whose source is gone is swept.
 *
 * `deleteSyncSource` cascades the cursors, then deletes the source row, then sweeps
 * once more best-effort. A pass that outlived its lease and writes a cursor after that
 * last sweep, or a document delete that fails in it, leaves a cursor no source names, and
 * nothing else ever reached it (tenant teardown only does, for a stamped row). Pins:
 *  1. the retention daemon's default-window sweep removes a stamped cursor written after
 *     its source was deleted;
 *  2. it keeps a live source's cursors, a legacy tenant-less orphan (its tenant's legal
 *     hold cannot be read: the stated residual), and an orphan under legal hold.
 *
 * Sabotage: not registering `sweepOrphanSyncCursors` reds 1.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import {
  createSyncSource, deleteSyncSource, listFileStates, upsertFileState,
} from '../src/features/knowledge-sync/knowledgeSyncService.js';
import { runDefaultWindowSweeps } from '../src/host/retentionPurger.js';
import { setRetentionHold, clearRetentionHold } from '../src/host/retentionHold.js';

const NOW = '2026-06-22T00:00:00.000Z';
let seq = 0;
const nextTenant = (): string => `t-ri12-ks-${Date.now()}-${(seq += 1)}`;
const mk = (tenantId: string) => createSyncSource(
  tenantId, 'org1',
  { connectionId: 'c1', provider: 'google', externalFolderId: 'F', collectionId: 'col', cadence: 'hourly' },
  NOW,
);
const cursor = (sourceId: string, fileId: string, tenantId?: string) => ({
  sourceId, externalFileId: fileId, documentId: `sync:${sourceId}:${fileId}`, revision: 'r1', ...(tenantId ? { tenantId } : {}),
});

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
});

describe('ADR 1169 RI-12 — orphan sync cursors are swept', () => {
  it('1. a cursor a late pass wrote after its source was deleted is removed', async () => {
    const tenantId = nextTenant();
    const s = await mk(tenantId);
    await upsertFileState(cursor(s.id, 'f1', tenantId));
    expect(await deleteSyncSource(tenantId, s.id)).toBe(true);
    expect(await listFileStates(s.id), 'fixture: the cascade dropped the cursor').toEqual([]);
    // The pass that outlived its lease writes its cursor after the post-delete sweep.
    await upsertFileState(cursor(s.id, 'f2', tenantId));
    expect(await listFileStates(s.id)).toHaveLength(1);

    await runDefaultWindowSweeps(Date.now());

    expect(await listFileStates(s.id)).toEqual([]);
  });

  it('2. keeps a live source\'s cursors, a legacy tenant-less orphan, and an orphan under legal hold', async () => {
    const tenantId = nextTenant();
    const live = await mk(tenantId);
    await upsertFileState(cursor(live.id, 'f1', tenantId));
    const legacyOrphan = `sync-ri12-legacy-${seq += 1}`;
    await upsertFileState(cursor(legacyOrphan, 'f1'));
    const heldTenant = nextTenant();
    const heldOrphan = `sync-ri12-held-${seq += 1}`;
    await upsertFileState(cursor(heldOrphan, 'f1', heldTenant));

    await setRetentionHold(heldTenant, 'ri12 test');
    try {
      await runDefaultWindowSweeps(Date.now());
    } finally {
      await clearRetentionHold(heldTenant);
    }

    expect(await listFileStates(live.id)).toHaveLength(1);
    expect(await listFileStates(legacyOrphan), 'the stated residual').toHaveLength(1);
    expect(await listFileStates(heldOrphan), 'legal hold').toHaveLength(1);
  });
});
