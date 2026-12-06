/**
 * RI-11 — `managed:feature-spend` (one row per tenant per UTC day per feature),
 * `managed:plan-allowance-month` and `runs:plan-month-count` (one row per tenant
 * per UTC month) had no sweep. They now ride the ADR 0380 kvAgeOut lane on
 * `updatedAt`:
 *
 *  - daily spend rows keep 400 days. Every reader is a window (30 days for the
 *    usage rollup and the credit meter) or the superadmin per-day lookup, so a
 *    year and a month of history covers them;
 *  - monthly counters keep 62 days. Their only readers are the CURRENT month
 *    (the draw, the run reservation, the meter). 62 days keeps the previous
 *    month too: a previous-month row last written on its 1st is at most 61 days
 *    old on the last day of the current month. (The window is on the last write,
 *    so a row from two months back can outlive its month by a few days; it never
 *    goes early.)
 *
 * Sabotage: drop a registration and its store's old row survives; shorten the
 * monthly TTL below 61 days and the previous-month row in case 2 goes.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { __runKvAgeOutOnce } from '../src/host/kvAgeOut.js';
import type { Storage } from '../src/storage/storage.js';
import { listFeatureSpendForTenant, recordFeatureSpend } from '../src/host/managedCredits.js';
import { planRunsThisMonth } from '../src/host/planRunLimit.js';

const DAY = 86_400_000;
const NOW = new Date('2026-11-30T12:00:00.000Z');
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY);

interface MonthRow { tenantId: string; month: string; updatedAt: string; runs?: number; usedTokens?: number }
const runMonths = () => new DurableCollection<MonthRow>('runs:plan-month-count', (r) => `${r.tenantId}:${r.month}`, undefined, (r) => r.tenantId);
const allowanceMonths = () => new DurableCollection<MonthRow>('managed:plan-allowance-month', (r) => `${r.tenantId}:${r.month}`, undefined, (r) => r.tenantId);

let storage: Storage;
beforeEach(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
});

describe('RI-11 — managed spend + plan counters age out', () => {
  it('1. daily feature-spend rows older than 400 days go; recent ones stay', async () => {
    await recordFeatureSpend({ tenantId: 't-m', featureId: 'chat', inputTokens: 5, at: ago(401) });
    await recordFeatureSpend({ tenantId: 't-m', featureId: 'chat', inputTokens: 7, at: ago(399) });
    await recordFeatureSpend({ tenantId: 't-m', featureId: 'chat', inputTokens: 9, at: ago(1) });
    await __runKvAgeOutOnce(storage, NOW);
    const days = (await listFeatureSpendForTenant('t-m')).map((r) => r.day).sort();
    expect(days).toEqual([ago(399).toISOString().slice(0, 10), ago(1).toISOString().slice(0, 10)]);
  });

  it('2. monthly run + allowance counters keep the current and previous month only', async () => {
    const r = runMonths(); const a = allowanceMonths();
    for (const c of [r, a]) {
      await c.put({ tenantId: 't-m', month: '2026-09', runs: 3, usedTokens: 3, updatedAt: '2026-09-20T00:00:00.000Z' }); // 71 days old
      // previous month, last written on its 1st: 60.5 days old at NOW
      await c.put({ tenantId: 't-m', month: '2026-10', runs: 4, usedTokens: 4, updatedAt: '2026-10-01T00:00:00.000Z' });
      await c.put({ tenantId: 't-m', month: '2026-11', runs: 5, usedTokens: 5, updatedAt: '2026-11-29T00:00:00.000Z' });
    }
    await __runKvAgeOutOnce(storage, NOW);
    for (const c of [r, a]) {
      expect((await c.list()).map((x) => x.month).sort()).toEqual(['2026-10', '2026-11']);
    }
    expect(await planRunsThisMonth('t-m', NOW)).toBe(5);
  });
});
