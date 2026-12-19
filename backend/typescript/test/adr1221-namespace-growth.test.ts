/**
 * ADR 1221 D8 / P6 (RET-6) — the daily namespace pass of the storage-growth
 * gauge and the Data Health `storage-growth` check, on sqlite storage.
 *
 *   - a seeded namespace over its class budget is stored as over budget, logs
 *     `namespace_over_budget`, and reads `storage-growth/over-budget` (`info`
 *     while the budgets are provisional), with no tenant id in any line;
 *   - a measurement that times out (or throws) is stored as `unmeasured` with
 *     no counts and reads `storage-growth/unmeasured`, never as zero rows;
 *   - the daily pass has its own lease: two calls in one UTC day run it once;
 *   - 90 snapshots are kept, the older rows deleted;
 *   - `OPENWOP_STORAGE_GROWTH_GAUGE=false` stores nothing and reads `off`.
 *
 * Red when: a timeout is stored as an empty measured day (the sabotage this
 * phase names); the daily lease is dropped; pruning stops.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { declareCollection } from '../src/host/dataCatalog.js';
import {
  runNamespaceGrowthDailyOnce, runStorageGrowthGaugeOnce, readLatestNamespaceSnapshot, readNamespaceSnapshot,
  listNamespaceSnapshotDays, namespacesOverBudget, NAMESPACE_SNAPSHOT_KEEP, CLASS_BUDGETS,
} from '../src/host/storageGrowthGauge.js';
import { storageGrowthCheck } from '../src/features/data-health/service.js';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1, 3, 0, 0);
const NS = 'adr1221-test:scratch';
const TENANT = 'tenant-secret-1221';

beforeAll(() => {
  declareCollection(NS, {
    owner: 'host', description: 'ADR 1221 P6 test rows.', tenantKey: 'id-prefix', pii: [],
    erasure: 'not-subject-keyed', retention: { kind: 'scratch', hours: 24 },
  });
});

let storage: Storage;
let out: string[] = [];
beforeEach(async () => {
  storage = await openStorage('memory://');
  out = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true; }) as typeof process.stdout.write);
});
afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.OPENWOP_STORAGE_GROWTH_GAUGE;
  await storage.close();
});

/** A storage whose namespace measurement never answers, or throws. */
function withStats(s: Storage, impl: Storage['kvNamespaceStats']): Storage {
  return Object.assign(Object.create(s) as Storage, { kvNamespaceStats: impl });
}

describe('daily namespace pass (ADR 1221 P6)', () => {
  it('a seeded namespace over its class budget is over-budget, logs the line, and names no tenant', async () => {
    // Just over the provisional scratch byte budget (50 MiB): 51 rows of 1 MiB + a bit.
    const value = 'x'.repeat(1024 * 1024 + 64);
    for (let i = 0; i < 51; i++) await storage.kvSet(`hostext:${NS}:${TENANT}:row-${i}`, value);

    const snap = await runNamespaceGrowthDailyOnce(storage, T0);
    expect(snap?.status).toBe('measured');
    if (snap?.status !== 'measured') throw new Error('unreachable');
    const g = snap.groups.find((x) => x.group === `hostext:${NS}:`);
    expect(g).toMatchObject({ class: 'scratch', rows: 51 });
    expect(g!.bytes).toBeGreaterThan(CLASS_BUDGETS.scratch.bytes);
    expect(snap.overBudget).toEqual([expect.objectContaining({ namespace: NS, class: 'scratch', rule: 'bytes', rows: 51 })]);

    const over = out.filter((l) => l.includes('namespace_over_budget'));
    expect(over).toHaveLength(1);
    expect(over[0]).toContain(`"namespace":"${NS}"`);
    expect(out.some((l) => l.includes('namespace_growth_gauge') && l.includes('"class":"scratch"'))).toBe(true);
    for (const l of out.filter((x) => x.includes('namespace_'))) expect(l).not.toContain(TENANT);

    const check = await storageGrowthCheck(storage, {}, new Date(T0));
    expect(check).toMatchObject({ id: 'storage-growth', code: 'over-budget', status: 'info' });
    expect(check.overBudget?.map((o) => o.namespace)).toEqual([NS]);
    expect(JSON.stringify(check)).not.toContain(TENANT);
  });

  it('within budget reads within-budget', async () => {
    await storage.kvSet(`hostext:${NS}:${TENANT}:one`, '{}');
    await runNamespaceGrowthDailyOnce(storage, T0);
    const check = await storageGrowthCheck(storage, {}, new Date(T0));
    expect(check).toMatchObject({ code: 'within-budget', status: 'ok' });
    expect(out.some((l) => l.includes('namespace_over_budget'))).toBe(false);
  });

  it('a timeout stores unmeasured with no counts, never zero rows', async () => {
    await storage.kvSet(`hostext:${NS}:${TENANT}:one`, '{}');
    const slow = withStats(storage, () => new Promise(() => {}));
    const snap = await runNamespaceGrowthDailyOnce(slow, T0, { statsTimeoutMs: 20 });
    expect(snap).toMatchObject({ status: 'unmeasured', reason: 'timeout' });
    expect(snap).not.toHaveProperty('groups');
    const stored = await readLatestNamespaceSnapshot(storage);
    expect(stored).toMatchObject({ status: 'unmeasured', reason: 'timeout' });
    expect(stored).not.toHaveProperty('groups');
    expect(out.some((l) => l.includes('namespace_growth_gauge'))).toBe(false);

    const check = await storageGrowthCheck(storage, {}, new Date(T0));
    expect(check).toMatchObject({ code: 'unmeasured', status: 'unknown', params: { reason: 'timeout' } });
  });

  it('a throw stores unmeasured too', async () => {
    const broken = withStats(storage, async () => { throw new Error('boom'); });
    expect(await runNamespaceGrowthDailyOnce(broken, T0)).toMatchObject({ status: 'unmeasured', reason: 'error' });
    expect((await storageGrowthCheck(storage, {}, new Date(T0))).code).toBe('unmeasured');
  });

  it('runs once per UTC day across two calls (its own lease, independent of the hour)', async () => {
    expect(await runStorageGrowthGaugeOnce(storage, T0)).toBe(true);
    // Next hour: the hourly half runs again, the daily pass does not.
    out = [];
    expect(await runStorageGrowthGaugeOnce(storage, T0 + 3_600_000)).toBe(true);
    expect(out.some((l) => l.includes('namespace_growth_gauge'))).toBe(false);
    expect(await runNamespaceGrowthDailyOnce(storage, T0 + 5 * 3_600_000)).toBeNull();
    expect(await listNamespaceSnapshotDays(storage)).toEqual(['2026-12-01']);
    // The next UTC day runs it.
    expect(await runNamespaceGrowthDailyOnce(storage, T0 + DAY)).not.toBeNull();
    expect(await listNamespaceSnapshotDays(storage)).toEqual(['2026-12-01', '2026-12-02']);
  });

  it('logs the 7-day change once a snapshot 7 days back exists', async () => {
    await storage.kvSet(`hostext:${NS}:${TENANT}:a`, '{}');
    await runNamespaceGrowthDailyOnce(storage, T0);
    expect(out.some((l) => l.includes('namespace_growth_gauge') && l.includes('rows7d'))).toBe(false);
    await storage.kvSet(`hostext:${NS}:${TENANT}:b`, '{}');
    out = [];
    await runNamespaceGrowthDailyOnce(storage, T0 + 7 * DAY);
    const line = out.find((l) => l.includes('namespace_growth_gauge') && l.includes('"class":"scratch"'));
    expect(line).toContain('"rows7d":1');
  });

  it(`keeps ${NAMESPACE_SNAPSHOT_KEEP} snapshots and deletes the older rows`, async () => {
    for (let d = 0; d < NAMESPACE_SNAPSHOT_KEEP + 3; d++) await runNamespaceGrowthDailyOnce(storage, T0 + d * DAY);
    const days = await listNamespaceSnapshotDays(storage);
    expect(days).toHaveLength(NAMESPACE_SNAPSHOT_KEEP);
    expect(days[0]).toBe(new Date(T0 + 3 * DAY).toISOString().slice(0, 10));
    for (let d = 0; d < 3; d++) expect(await readNamespaceSnapshot(storage, new Date(T0 + d * DAY).toISOString().slice(0, 10))).toBeNull();
    expect(await readNamespaceSnapshot(storage, days[0]!)).not.toBeNull();
  }, 60_000);

  it('OPENWOP_STORAGE_GROWTH_GAUGE=false stores nothing and reads off', async () => {
    process.env.OPENWOP_STORAGE_GROWTH_GAUGE = 'false';
    expect(await runNamespaceGrowthDailyOnce(storage, T0)).toBeNull();
    expect(await runStorageGrowthGaugeOnce(storage, T0)).toBe(false);
    expect(await listNamespaceSnapshotDays(storage)).toEqual([]);
    expect((await storageGrowthCheck(storage, process.env, new Date(T0))).code).toBe('off');
  });

  it('no snapshot yet reads unmeasured (not-run), and a stale one reads unmeasured (stale)', async () => {
    expect(await storageGrowthCheck(storage, {}, new Date(T0))).toMatchObject({ code: 'unmeasured', params: { reason: 'not-run' } });
    await runNamespaceGrowthDailyOnce(storage, T0);
    expect(await storageGrowthCheck(storage, {}, new Date(T0 + 5 * DAY))).toMatchObject({ code: 'unmeasured', params: { reason: 'stale' } });
  });
});

describe('the permanent growth rule', () => {
  const MIB = 1024 * 1024;
  const g = (bytes: number) => [{ group: 'hostext:p:', kind: 'registered' as const, class: 'permanent' as const, rows: 1, bytes }];
  const then = (bytes: number) => ({ version: 1 as const, day: 'd', at: 'a', status: 'measured' as const, tableBytes: null, groups: g(bytes), overBudget: [], provisional: true });

  it('needs over 50% AND over 100 MiB of growth against a measured snapshot 30 days back', () => {
    expect(namespacesOverBudget(g(400 * MIB), then(200 * MIB))).toEqual([expect.objectContaining({ namespace: 'p', rule: 'growth' })]);
    // +150 MiB but only +37.5%: not over.
    expect(namespacesOverBudget(g(550 * MIB), then(400 * MIB))).toEqual([]);
    // +60%, but only +60 MiB: not over.
    expect(namespacesOverBudget(g(160 * MIB), then(100 * MIB))).toEqual([]);
    // No snapshot 30 days back, or an unmeasured one: never judged.
    expect(namespacesOverBudget(g(10_000 * MIB), null)).toEqual([]);
    expect(namespacesOverBudget(g(10_000 * MIB), { version: 1, day: 'd', at: 'a', status: 'unmeasured', reason: 'timeout' })).toEqual([]);
  });
});
