/**
 * ADR 1177 — retention by declared class, report only.
 *
 * Red when: a row past its declared window is not counted, or a fresh row is
 * (1); a permanent collection is counted as sweepable (1); scratch windows are
 * read as days instead of hours (2); the two backends disagree on the age test
 * (3, real Postgres, skipped without OPENWOP_PG_TEST_DSN); the dry run stops
 * carrying the report (4).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { defineCollection } from '../src/host/dataCatalog.js';
import { buildRetentionClassReport, retentionWindowMs } from '../src/host/retentionClassReport.js';
import { reportRetentionDryRun } from '../src/host/retentionSweepDaemon.js';

const DAY = 86_400_000;
const ops = defineCollection<{ id: string }>({ name: 't1177:ops', idOf: (r) => r.id, owner: 'test', description: 'operational test rows', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 } });
const perm = defineCollection<{ id: string }>({ name: 't1177:perm', idOf: (r) => r.id, owner: 'test', description: 'permanent test rows', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'test' } });

async function seed(storage: Storage): Promise<void> {
  initHostExtPersistence(storage);
  for (const id of ['a', 'b', 'c']) await ops.put({ id });
  await perm.put({ id: 'p' });
}

describe('ADR 1177 — retention class report (SQLite)', () => {
  it('1. counts rows past the declared window, never permanent ones', async () => {
    const storage = await openStorage('memory://');
    await seed(storage);
    const fresh = await buildRetentionClassReport(storage);
    expect(fresh.rows.find((r) => r.namespace === 't1177:ops')).toMatchObject({ pastWindow: 0, total: 3 });
    const later = await buildRetentionClassReport(storage, Date.now() + 2 * DAY); // two days on: past a 1-day window
    expect(later.rows.find((r) => r.namespace === 't1177:ops')).toMatchObject({ pastWindow: 3, total: 3 });
    expect(later.rows.some((r) => r.namespace === 't1177:perm')).toBe(false);
    expect(later.permanent).toBeGreaterThanOrEqual(1);
  });

  it('2. windows: days for operational and event, hours for scratch', () => {
    expect(retentionWindowMs({ kind: 'operational', days: 7 })).toBe(7 * DAY);
    expect(retentionWindowMs({ kind: 'event', days: 1 })).toBe(DAY);
    expect(retentionWindowMs({ kind: 'scratch', hours: 6 })).toBe(6 * 3_600_000);
  });

  it('4. the retention dry run carries the class report', async () => {
    const storage = await openStorage('memory://');
    await seed(storage);
    const report = await reportRetentionDryRun({ storage }, Date.now() + 2 * DAY);
    expect(report.classes?.rows.find((r) => r.namespace === 't1177:ops')?.pastWindow).toBe(3);
  });

  it('4b. a failing class report is logged, and the dry run still answers without it (grade-code RET-1)', async () => {
    const storage = await openStorage('memory://');
    await seed(storage);
    const broken = new Proxy(storage, {
      get(t, k, r) {
        if (k === 'kvCountOlderThan') return async () => { throw new Error('count exploded'); };
        const v = Reflect.get(t, k, r) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const lines: string[] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => { lines.push(String(c)); return true; });
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => { lines.push(String(c)); return true; });
    try {
      const report = await reportRetentionDryRun({ storage: broken }, Date.now() + 2 * DAY);
      expect(report.classes).toBeUndefined();
    } finally { out.mockRestore(); err.mockRestore(); }
    const logged = lines.join('');
    expect(logged).toContain('retention_class_report_failed');
    expect(logged).toContain('count exploded');
  });
});

const dsn = process.env.OPENWOP_PG_TEST_DSN;
describe.skipIf(!dsn)('ADR 1177 — the age test on real Postgres', () => {
  let storage: Storage;
  beforeAll(async () => { storage = await openPostgresStorage(dsn!); }, 120_000);
  afterAll(async () => { await storage?.close(); });
  it('3. kvCountOlderThan agrees with SQLite', async () => {
    const p = `hostext:t1177pg-${Date.now().toString(36)}:`;
    await storage.kvSet(`${p}1`, '{}');
    await storage.kvSet(`${p}2`, '{}');
    expect(await storage.kvCountOlderThan!(p, new Date(Date.now() - DAY).toISOString())).toBe(0);
    expect(await storage.kvCountOlderThan!(p, new Date(Date.now() + DAY).toISOString())).toBe(2);
  });
});
