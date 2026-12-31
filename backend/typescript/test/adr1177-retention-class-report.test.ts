/**
 * ADR 1177 — retention by declared class, report only.
 *
 * Red when: a row past its declared window is not counted, or a fresh row is
 * (1); a permanent collection is counted as sweepable (1); scratch windows are
 * read as days instead of hours (2); the two backends disagree on the age test
 * (3, real Postgres, skipped without OPENWOP_PG_TEST_DSN); the dry run stops
 * carrying the report (4); ADR 1221 P2: a held tenant's expired row is counted
 * as deletable, or a failed hold read still yields a count (5); ADR 1221 P2b:
 * the daily pass runs twice in one UTC day, skips a day, or stores nothing,
 * or Data Health sums the stored report wrongly or calls it attention (7); ADR 1221 P3,
 * the class sweep: it deletes with no confirmation, before the expiry stamps
 * are done, in report mode, after a failed hold read, a row a hold may own, a
 * row inside its current window (a stale stamp), or a row rewritten after the
 * page; or it fails to delete a covered expired row through its collection (8).
 * ADR 1221 P4, confirmations (9): a confirmation covers a namespace added after
 * it, or a shortened window (sabotage-witnessed: match on class only); a stale
 * or mismatched `wouldDelete`, a stale report or a short report history is
 * accepted; first-seen-empty is not covered, or a namespace first seen with rows
 * is; a keep override, a revoke or the pause still lets the sweep delete.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { openPostgresStorage, pgKvExpiredWhere } from '../src/storage/postgres/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { defineCollection } from '../src/host/dataCatalog.js';
import { buildRetentionClassReport, readLatestRetentionClassReport, retentionWindowMs, runRetentionClassReportDailyOnce } from '../src/host/retentionClassReport.js';
import { classRetentionCheck } from '../src/features/data-health/service.js';
import { reportRetentionDryRun } from '../src/host/retentionSweepDaemon.js';
import { setRetentionHold } from '../src/host/retentionHold.js';
import { classSweepMode, declarePlainClassExpiry, foldAgeOutIntoClassSweep, runRetentionClassSweepOnce, EXPIRY_STAMP_CONVERSION_ID } from '../src/host/retentionClassSweep.js';
import { AI_CRAWLERS, flushAiCrawlerHits, noteAiCrawlerHit } from '../src/host/traffic/aiCrawlers.js';
import { keepSimulatedVisit } from '../src/features/cms/simulatedVisitStore.js';
import { createOrg } from '../src/host/accessControlService.js';
import { __runKvAgeOutOnce, registerKvAgeOut } from '../src/host/kvAgeOut.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { stateKey } from '../src/host/backfill/backfillRunner.js';
import { CLASS_REPORT_FIRST_KEY, CLASS_REPORT_LATEST_KEY } from '../src/host/retentionClassReport.js';
import { classCoverage, classWouldDelete, confirmClass, declareFoldedAgeOut, readNamespaceRetentionState, revokeClass, setClassSweepPaused, setNamespaceKeep } from '../src/host/retentionClassConfirm.js';

const DAY = 86_400_000;
const ops = defineCollection<{ id: string }>({ name: 't1177:ops', idOf: (r) => r.id, owner: 'test', description: 'operational test rows', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 } });
const tenanted = defineCollection<{ id: string; tenantId: string }>({ name: 't1177:tenanted', idOf: (r) => r.id, tenantOf: (r) => r.tenantId, owner: 'test', description: 'tenant-indexed operational test rows', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 } });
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

  it('5. ADR 1221 P2: expired counts by expires_at, and a held tenant\'s rows are kept, not counted', async () => {
    const storage = await openStorage('memory://');
    await seed(storage);
    await tenanted.put({ id: 'x1', tenantId: 't-free' });
    await tenanted.put({ id: 'x2', tenantId: 't-free' });
    await tenanted.put({ id: 'x3', tenantId: 't-held' });
    await setRetentionHold('t-held', 'litigation');
    const row = (r: Awaited<ReturnType<typeof buildRetentionClassReport>>) => r.rows.find((x) => x.namespace === 't1177:tenanted');
    // Not expired yet: written now with a one-day window.
    expect(row(await buildRetentionClassReport(storage))).toMatchObject({ expired: 0, heldKept: 0 });
    // With no hold, an untenanted row is plainly expired (D4).
    const noHold = await openStorage('memory://');
    await seed(noHold);
    expect((await buildRetentionClassReport(noHold, Date.now() + 2 * DAY)).rows.find((x) => x.namespace === 't1177:ops')).toMatchObject({ expired: 3, unresolved: 0 });
    initHostExtPersistence(storage);
    const later = await buildRetentionClassReport(storage, Date.now() + 2 * DAY);
    expect(row(later)).toMatchObject({ expired: 2, heldKept: 1, unresolved: 0, pastWindow: 3 });
    expect(later.holdsUnreadable).toBeUndefined();
    // A collection with no tenantOf writes no tenant_id: while a hold exists its
    // expired rows may be the held tenant's, so they are unresolved, never expired.
    expect(later.rows.find((x) => x.namespace === 't1177:ops')).toMatchObject({ expired: 0, unresolved: 3, heldKept: 0 });
    // The permanent collection is still not a row.
    expect(later.rows.find((x) => x.namespace === 't1177:perm')).toBeUndefined();
  });

  it('5b. ADR 1221 D4: a failed hold read counts nothing as expired', async () => {
    const storage = await openStorage('memory://');
    await seed(storage);
    await tenanted.put({ id: 'y1', tenantId: 't-free' });
    const broken = new Proxy(storage, {
      get(t, k, r) {
        if (k === 'kvList') return async () => { throw new Error('hold read failed'); };
        const v = Reflect.get(t, k, r) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const report = await buildRetentionClassReport(broken, Date.now() + 2 * DAY);
    expect(report.holdsUnreadable).toBe(true);
    expect(report.rows.find((x) => x.namespace === 't1177:tenanted')).toMatchObject({ expired: null, heldKept: null, unresolved: null });
  });

  it('7. ADR 1221 P2b: the report runs once per UTC day with no dry run, is stored, and Data Health reads it', async () => {
    const prev = process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN;
    delete process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN;
    try {
      const storage = await openStorage('memory://');
      await seed(storage);
      await tenanted.put({ id: 'z1', tenantId: 't-free' });
      await tenanted.put({ id: 'z2', tenantId: 't-held' });
      await setRetentionHold('t-held', 'litigation');
      expect(classRetentionCheck(await readLatestRetentionClassReport(storage))).toMatchObject({ id: 'class-retention', status: 'info', code: 'not-run' });
      const day0 = Date.UTC(2031, 0, 10, 12) + 2 * DAY; // fixed day, past the one-day windows
      const first = await runRetentionClassReportDailyOnce(storage, day0);
      expect(first).not.toBeNull();
      // Same UTC day, a later hour (another instance's tick): it holds no lease, so it runs nothing.
      expect(await runRetentionClassReportDailyOnce(storage, day0 + 3_600_000)).toBeNull();
      const stored = await readLatestRetentionClassReport(storage);
      expect(stored?.generatedAt).toBe(first?.generatedAt);
      const check = classRetentionCheck(stored);
      expect(check).toMatchObject({ status: 'info', code: 'reported' });
      // ops: 3 untenanted rows, unresolved while a hold exists; tenanted: 1 expired, 1 held.
      expect(check.params).toMatchObject({ expired: 1, heldKept: 1, unresolved: 3, withExpired: 1 });
      // The next UTC day runs again and overwrites the one stored copy.
      const next = await runRetentionClassReportDailyOnce(storage, day0 + DAY);
      expect(next).not.toBeNull();
      expect((await readLatestRetentionClassReport(storage))?.generatedAt).toBe(next?.generatedAt);
      expect(next?.generatedAt).not.toBe(first?.generatedAt);
      // A failed hold read is unknown, never a count.
      expect(classRetentionCheck({ ...first!, holdsUnreadable: true })).toMatchObject({ status: 'unknown', code: 'holds-unreadable' });
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN; else process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN = prev;
    }
  });

  // Runs before describe 8 declares its namespaces (file order), so nothing here is declared.
  it('7z. a covered, ready namespace not declared plain-delete-safe is never swept: it needs an expiry handler (review of #7484)', async () => {
    const storage = await openStorage('memory://');
    await seed(storage);
    await storage.setAppMeta(stateKey(EXPIRY_STAMP_CONVERSION_ID), JSON.stringify({ status: 'done' }));
    const r = await runRetentionClassSweepOnce({ storage, now: Date.now() + 2 * DAY, env: { OPENWOP_RETENTION_CLASS_BATCH_DELAY_MS: '0' } as NodeJS.ProcessEnv, covered: () => true, ignoreLease: true });
    expect(r.deleted).toBe(0);
    expect(r.namespaces.find((x) => x.ns === 't1177:ops')).toMatchObject({ ready: true, covered: true, selected: 3, deleted: 0, needsExpiryHandler: true });
    for (const id of ['a', 'b', 'c']) expect(await storage.kvGet(`hostext:t1177:ops:${id}`)).not.toBeNull();
  });

  describe('8. ADR 1221 P3 — the class sweep', () => {
    // Test namespaces hold no outside reference, so a plain delete is complete.
    beforeAll(() => { declarePlainClassExpiry('t1177:ops'); declarePlainClassExpiry('t1177:tenanted'); });
    const later = (): number => Date.now() + 2 * DAY; // past the one-day windows
    const env = { OPENWOP_RETENTION_CLASS_BATCH_DELAY_MS: '0' } as NodeJS.ProcessEnv;
    const stampsDone = async (s: Storage): Promise<void> => { await s.setAppMeta(stateKey(EXPIRY_STAMP_CONVERSION_ID), JSON.stringify({ status: 'done' })); };
    const ns = (r: Awaited<ReturnType<typeof runRetentionClassSweepOnce>>, n: string) => r.namespaces.find((x) => x.ns === n);
    const opsKeys = ['a', 'b', 'c'].map((id) => `hostext:t1177:ops:${id}`);
    const all = (): true => true;

    it('8a. with no confirmation, or before the expiry stamps are done, or in report mode, it deletes nothing', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      // Not ready: the conversion has not run, even with every namespace covered.
      let r = await runRetentionClassSweepOnce({ storage, now: later(), env, covered: all, ignoreLease: true });
      expect(ns(r, 't1177:ops')).toMatchObject({ ready: false, selected: 3, deleted: 0 });
      await stampsDone(storage);
      // Ready, but nothing confirmed: the production default.
      r = await runRetentionClassSweepOnce({ storage, now: later(), env, ignoreLease: true });
      expect(ns(r, 't1177:ops')).toMatchObject({ ready: true, covered: false, selected: 3, deleted: 0 });
      // Report mode, and the dry-run flag, never delete.
      r = await runRetentionClassSweepOnce({ storage, now: later(), env: { ...env, OPENWOP_RETENTION_CLASS_SWEEP: 'report' }, covered: all, ignoreLease: true });
      expect(r.deleted).toBe(0);
      expect(classSweepMode({ OPENWOP_RETENTION_SWEEP_DRY_RUN: 'true' })).toBe('report');
      expect((await runRetentionClassSweepOnce({ storage, now: later(), env: { ...env, OPENWOP_RETENTION_CLASS_SWEEP: 'off' }, covered: all })).ran).toBe(false);
      for (const k of opsKeys) expect(await storage.kvGet(k)).not.toBeNull();
      // Never a permanent namespace.
      expect(ns(r, 't1177:perm')).toBeUndefined();
    });

    it('8b. covered and ready: deletes the expired rows through the collection, once per hour', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      await tenanted.put({ id: 'x1', tenantId: 't-free' });
      await stampsDone(storage);
      const now = later();
      const r = await runRetentionClassSweepOnce({ storage, now, env, covered: all });
      expect(r.ran).toBe(true);
      expect(ns(r, 't1177:ops')).toMatchObject({ deleted: 3, recheckKept: 0, changed: 0 });
      expect(ns(r, 't1177:tenanted')).toMatchObject({ deleted: 1 });
      for (const k of opsKeys) expect(await storage.kvGet(k)).toBeNull();
      expect(await storage.kvGet('hostext:t1177:perm:p')).not.toBeNull();
      // Another instance in the same hour holds no lease.
      expect((await runRetentionClassSweepOnce({ storage, now: now + 60_000, env, covered: all })).ran).toBe(false);
    });

    // ADR 1377 items 19 and 20. Sabotage: drop either store's `declarePlainClassExpiry` → red.
    it('8b2. AI crawler counts and simulated visits go when their time is up, and not before', async () => {
      const storage = await openStorage('memory://');
      initHostExtPersistence(storage);
      await stampsDone(storage);
      // The report is Analytics's: with it off nothing is counted.
      registerToggleDefault({ id: 'analytics', label: 'Analytics', status: 'on', bucketUnit: 'tenant', salt: 'analytics' });
      const { orgId } = await createOrg({ tenantId: 't-exp', createdBy: 'u', name: 'O' });
      noteAiCrawlerHit({ tenantId: 't-exp', orgId, crawler: AI_CRAWLERS[0]!, path: '/', ip: '10.0.0.1' });
      await flushAiCrawlerHits({ load: false });
      await keepSimulatedVisit({ visitId: 'sim-exp', tenantId: 't-exp', orgId: 'o', pageId: 'p', version: 1, task: 'x', tries: [] });
      const left = async (days: number): Promise<number[]> => {
        await runRetentionClassSweepOnce({ storage, now: Date.now() + days * DAY, env, covered: all, ignoreLease: true });
        return Promise.all(['traffic:ai-crawler-daily', 'cms:simulated-visit'].map(async (x) => (await storage.kvList(`hostext:${x}:`)).length));
      };
      expect(await left(170)).toEqual([1, 1]);
      expect(await left(190)).toEqual([1, 0]);
      expect(await left(400)).toEqual([0, 0]);
    });

    it('8c. a failed hold read deletes nothing', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      await stampsDone(storage);
      const broken = new Proxy(storage, {
        get(t, k, r) {
          if (k === 'kvList') return async () => { throw new Error('hold read failed'); };
          const v = Reflect.get(t, k, r) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
      const r = await runRetentionClassSweepOnce({ storage: broken, now: later(), env, covered: all, ignoreLease: true });
      expect(r.holdsUnreadable).toBe(true);
      expect(r.deleted).toBe(0);
      for (const k of opsKeys) expect(await storage.kvGet(k)).not.toBeNull();
    });

    it('8d. under a hold: the held tenant is excluded, and a row with no tenant that cannot be resolved is kept', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      await tenanted.put({ id: 'f1', tenantId: 't-free' });
      await tenanted.put({ id: 'h1', tenantId: 't-held' });
      await setRetentionHold('t-held', 'litigation');
      await stampsDone(storage);
      const r = await runRetentionClassSweepOnce({ storage, now: later(), env, covered: all, ignoreLease: true });
      // ops rows carry no tenant column and no tenantId in the value: kept.
      expect(ns(r, 't1177:ops')).toMatchObject({ deleted: 0, unresolvedKept: 3 });
      expect(ns(r, 't1177:tenanted')).toMatchObject({ deleted: 1, heldKept: 1 });
      expect(await storage.kvGet('hostext:t1177:tenanted:h1')).not.toBeNull();
      expect(await storage.kvGet('hostext:t1177:tenanted:f1')).toBeNull();
      for (const k of opsKeys) expect(await storage.kvGet(k)).not.toBeNull();
    });

    it('8e. the delete-time re-check: a stale stamp inside the current window is kept (the sabotage target)', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      await stampsDone(storage);
      // Written now with an expiry already past, as after a window was shortened
      // and lengthened again: the stamp selects it, the current window keeps it.
      await storage.kvSet('hostext:t1177:ops:stale', JSON.stringify({ id: 'stale' }), { ns: 't1177:ops', expiresAt: '2001-01-01T00:00:00.000Z' });
      const r = await runRetentionClassSweepOnce({ storage, now: Date.now(), env, covered: all, ignoreLease: true });
      expect(ns(r, 't1177:ops')).toMatchObject({ selected: 1, deleted: 0, recheckKept: 1 });
      expect(await storage.kvGet('hostext:t1177:ops:stale')).not.toBeNull();
    });

    it('8f. a row rewritten after the page read it is not deleted on the stale reading', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      await stampsDone(storage);
      let rewrote = false;
      const racing = new Proxy(storage, {
        get(t, k, r) {
          if (k === 'kvExpiredPage') {
            return async (q: Parameters<NonNullable<Storage['kvExpiredPage']>>[0]) => {
              const page = await t.kvExpiredPage!(q);
              if (!rewrote && q.ns === 't1177:ops') { rewrote = true; await t.kvSet('hostext:t1177:ops:a', JSON.stringify({ id: 'a', again: true }), { ns: 't1177:ops' }); }
              return page;
            };
          }
          const v = Reflect.get(t, k, r) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
      const r = await runRetentionClassSweepOnce({ storage: racing, now: later(), env, covered: all, ignoreLease: true });
      expect(ns(r, 't1177:ops')).toMatchObject({ deleted: 2, changed: 1 });
      expect(JSON.parse((await storage.kvGet('hostext:t1177:ops:a'))!)).toEqual({ id: 'a', again: true });
    });
  });

  describe('9. ADR 1221 P4 — confirmations, system covers, keep, pause', () => {
    const env = { OPENWOP_RETENTION_CLASS_BATCH_DELAY_MS: '0' } as NodeJS.ProcessEnv;
    const stampsDone = async (s: Storage): Promise<void> => { await s.setAppMeta(stateKey(EXPIRY_STAMP_CONVERSION_ID), JSON.stringify({ status: 'done' })); };
    /** A stored report, `now` old, and a first report `days` before it. */
    async function reported(storage: Storage, now: number, days = 30): Promise<void> {
      await storage.kvSet(CLASS_REPORT_LATEST_KEY, JSON.stringify(await buildRetentionClassReport(storage, now)));
      await storage.kvSet(CLASS_REPORT_FIRST_KEY, new Date(now - days * DAY).toISOString());
    }

    it('9a. confirm refuses with no report, a stale one, a short history or a changed count; then covers exactly what it listed', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      const now = Date.now() + 2 * DAY;
      const confirm = (wouldDelete: number, at = now, e: NodeJS.ProcessEnv = {}) => confirmClass(storage, { kind: 'operational', wouldDelete, principalId: 'op-1' }, { now: at, env: e });
      expect(await confirm(3)).toMatchObject({ ok: false, code: 'no_report' });
      await reported(storage, now, 3);
      expect(await confirm(3, now + 2 * DAY)).toMatchObject({ ok: false, code: 'report_stale' });
      // This store has no install stamp, so it predates the release: 14 days of reports first.
      expect(await confirm(3)).toMatchObject({ ok: false, code: 'report_history_short', details: { minReportDays: 14 } });
      expect(await confirm(3, now, { OPENWOP_RETENTION_CLASS_MIN_REPORT_DAYS: '2' })).toMatchObject({ ok: true });
      await revokeClass(storage, 'operational');
      await reported(storage, now);
      const report = (await readLatestRetentionClassReport(storage))!;
      expect(classWouldDelete(report, 'operational')).toBe(3);
      expect(await confirm(2)).toMatchObject({ ok: false, code: 'would_delete_mismatch', details: { wouldDelete: 3 } });
      const ok = await confirm(3);
      expect(ok).toMatchObject({ ok: true, confirmation: { class: 'operational', confirmedBy: 'op-1', wouldDelete: 3 } });
      const covered = await classCoverage(storage, now);
      expect(await covered('t1177:ops', DAY)).toBe(true);
      // D2: a shortened window, or a namespace the class gains later, is not covered (the sabotage target).
      expect(await covered('t1177:ops', DAY / 2)).toBe(false);
      await storage.kvSet('hostext:t1177:later:x', '{}', { ns: 't1177:later' });
      expect(await covered('t1177:later', DAY)).toBe(false);
      // Revoked: nothing covered at the next read.
      expect(await revokeClass(storage, 'operational')).toBe(true);
      expect(await (await classCoverage(storage, now))('t1177:ops', DAY)).toBe(false);
    });

    it('9b. first seen empty is covered for its window; first seen with rows is not, and a later empty count does not change that', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      const covered = await classCoverage(storage);
      expect(await covered('t1177:empty', DAY)).toBe(true);
      expect(await readNamespaceRetentionState(storage, 't1177:empty')).toMatchObject({ firstSeenRows: 0, auto: { reason: 'first-seen-empty', windowMs: DAY } });
      expect(await covered('t1177:empty', DAY / 2)).toBe(false);
      expect(await covered('t1177:ops', DAY)).toBe(false);
      for (const id of ['a', 'b', 'c']) await storage.kvDelete(`hostext:t1177:ops:${id}`);
      expect(await (await classCoverage(storage))('t1177:ops', DAY)).toBe(false);
    });

    it('9c. through the sweep: a confirmed class deletes; a keep override, a revoke and the pause each stop it', async () => {
      declarePlainClassExpiry('t1177:ops');
      const storage = await openStorage('memory://');
      await seed(storage);
      await stampsDone(storage);
      const now = Date.now() + 2 * DAY;
      await reported(storage, now);
      expect(await confirmClass(storage, { kind: 'operational', wouldDelete: 3, principalId: 'op-1' }, { now })).toMatchObject({ ok: true });
      const sweep = async () => runRetentionClassSweepOnce({ storage, now, env, covered: await classCoverage(storage, now), ignoreLease: true });
      await setNamespaceKeep(storage, 't1177:ops', true, 'op-1');
      expect((await sweep()).namespaces.find((x) => x.ns === 't1177:ops')).toMatchObject({ covered: false, deleted: 0 });
      await setNamespaceKeep(storage, 't1177:ops', false, 'op-1');
      await setClassSweepPaused(storage, true);
      const paused = await sweep();
      expect(paused.paused).toBe(true);
      expect(paused.deleted).toBe(0);
      await setClassSweepPaused(storage, false);
      const live = await sweep();
      expect(live.namespaces.find((x) => x.ns === 't1177:ops')).toMatchObject({ covered: true, deleted: 3 });
      for (const id of ['a', 'b', 'c']) expect(await storage.kvGet(`hostext:t1177:ops:${id}`)).toBeNull();
    });

    it('9e. ADR 1221 P7a: a store folded from kvAgeOut is covered at its old TTL, even when first seen with rows; never at a shorter window, never over a keep', async () => {
      const storage = await openStorage('memory://');
      await seed(storage);
      await tenanted.put({ id: 'f1', tenantId: 'org:fold' });
      // First seen with rows: no system cover (9b).
      expect(await (await classCoverage(storage))('t1177:tenanted', DAY)).toBe(false);
      declareFoldedAgeOut('t1177:tenanted', DAY);
      const covered = await classCoverage(storage);
      expect(await covered('t1177:tenanted', DAY)).toBe(true);
      expect(await readNamespaceRetentionState(storage, 't1177:tenanted')).toMatchObject({ auto: { reason: 'migrated-age-out', windowMs: DAY } });
      expect(await covered('t1177:tenanted', DAY / 2)).toBe(false);
      await setNamespaceKeep(storage, 't1177:tenanted', true, 'op-1');
      expect(await (await classCoverage(storage))('t1177:tenanted', DAY)).toBe(false);
      expect(() => declareFoldedAgeOut('t1177:bad', 0)).toThrow(/positive/);
    });

    it('9f. ADR 1221 P7a: the fold deletes the same rows as the kvAgeOut registration it replaces, on one fixture', async () => {
      type Row = { id: string; tenantId: string; updatedAt: string };
      const folded = defineCollection<Row>({ name: 't1177:folded', idOf: (r) => r.id, owner: 'test', description: 'a counter folded from kvAgeOut', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 2 } });
      const fixture = async (): Promise<Storage> => {
        const s = await openStorage('memory://');
        initHostExtPersistence(s);
        for (const id of ['x', 'y']) await folded.put({ id, tenantId: 't-a', updatedAt: new Date().toISOString() });
        await stampsDone(s);
        return s;
      };
      const left = async (s: Storage): Promise<string[]> => (await s.kvList('hostext:t1177:folded:')).map((r) => r.key).sort();
      // The old lane, on its own fixture.
      registerKvAgeOut({ id: 't1177:folded', prefix: 'hostext:t1177:folded:', ttlDays: 2, timestampField: 'updatedAt' });
      const oldLane = await fixture();
      await __runKvAgeOutOnce(oldLane, new Date(Date.now() + 1 * DAY));
      const oldAt1 = await left(oldLane);
      await __runKvAgeOutOnce(oldLane, new Date(Date.now() + 3 * DAY));
      const oldAt3 = await left(oldLane);
      // The fold, on an identical fixture.
      foldAgeOutIntoClassSweep('t1177:folded', { days: 2 });
      const newLane = await fixture();
      const sweep = async (at: number) => runRetentionClassSweepOnce({ storage: newLane, now: at, env, covered: await classCoverage(newLane, at), ignoreLease: true });
      await sweep(Date.now() + 1 * DAY);
      const newAt1 = await left(newLane);
      expect((await sweep(Date.now() + 3 * DAY)).namespaces.find((x) => x.ns === 't1177:folded')).toMatchObject({ covered: true, deleted: 2 });
      const newAt3 = await left(newLane);
      expect(oldAt1).toEqual(['hostext:t1177:folded:x', 'hostext:t1177:folded:y']);
      expect(newAt1).toEqual(oldAt1);
      expect(oldAt3).toEqual([]);
      expect(newAt3).toEqual(oldAt3);
    });

    it('9d. the daily pass records the first report once', async () => {
      const prev = process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN;
      delete process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN;
      try {
        const storage = await openStorage('memory://');
        await seed(storage);
        const day0 = Date.UTC(2031, 1, 10, 12);
        const first = await runRetentionClassReportDailyOnce(storage, day0);
        await runRetentionClassReportDailyOnce(storage, day0 + DAY);
        expect(await storage.kvGet(CLASS_REPORT_FIRST_KEY)).toBe(first?.generatedAt);
      } finally {
        if (prev === undefined) delete process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN; else process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN = prev;
      }
    });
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
  it('6. ADR 1221 P2: the expired selection reads host_ext_kv_ns_expires (the plan\'s exit test)', async () => {
    // Seq scans off so a near-empty test table still shows which index the
    // planner would use; the SQL is the adapter's own fragment.
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: dsn! });
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL enable_seqscan = off');
      const { rows } = await c.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT k FROM host_ext_kv WHERE ${pgKvExpiredWhere('$1', '$2', '$3')} ORDER BY expires_at, k LIMIT 200`,
        ['t1177pg', '2020-01-01T00:00:00.000Z', ['t-held']],
      );
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('host_ext_kv_ns_expires');
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
      await pool.end();
    }
  });
});
