/**
 * ADR 1181 (review) — on the retention daemon's tick the orphan scan runs AFTER
 * the retention sweep, on every path out of the tick, so it can never delay it.
 *
 * Red when: the scan is called before the sweep's last step (`countAuditRows`),
 * or a dry-run tick (which returns early) skips the scan.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const order: string[] = [];
vi.mock('../src/host/orphanScan.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/host/orphanScan.js')>();
  return { ...real, runOrphanScanOnce: vi.fn(async () => { order.push('orphan-scan'); return null; }) };
});

import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { startRetentionSweepDaemon } from '../src/host/retentionSweepDaemon.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';

let storage: Storage;
beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
});
afterAll(async () => { await storage.close(); });
afterEach(() => {
  order.length = 0;
  vi.restoreAllMocks();
  delete process.env.OPENWOP_RETENTION_SWEEP_ENABLED;
  delete process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN;
});

describe('ADR 1181 review — the scan runs after the sweep', () => {
  it('runs after the sweep\'s last step', async () => {
    process.env.OPENWOP_RETENTION_SWEEP_ENABLED = 'true';
    const countAudit = storage.countAuditRows.bind(storage);
    vi.spyOn(storage, 'countAuditRows').mockImplementation(async () => { order.push('sweep-done'); return countAudit(); });
    const daemon = startRetentionSweepDaemon({ storage });
    try { await daemon.tickNow(); } finally { daemon.stop(); }
    expect(order).toEqual(['sweep-done', 'orphan-scan']);
  });

  it('still runs when the tick returns early (sweep disabled)', async () => {
    const daemon = startRetentionSweepDaemon({ storage });
    try { await daemon.tickNow(); } finally { daemon.stop(); }
    expect(order).toEqual(['orphan-scan']);
  });
});
