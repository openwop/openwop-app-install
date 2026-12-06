/**
 * ADR 1167 — Data Health: the report an operator reads before an upgrade.
 *
 * WHY THIS EXISTS. Operators run this app on their own infrastructure, and the
 * Data A+ plan asks them to do things only they can do (configure object
 * storage, keep the wrapping key, rehearse a restore, wait for a conversion).
 * This page and `scripts/doctor.mjs` are how they find out. The property that
 * matters most is HONESTY: a check may say `ok` only for something the process
 * can observe. A green tick over backups the app cannot see would be worse than
 * no page.
 *
 * Red when: a non-superadmin can read it (1); backups are ever reported `ok`
 * (2); a check's status stops following what the install actually has (3, 4);
 * an unfinished or failing conversion is hidden (5); the pause route accepts
 * anything but `{ paused: boolean }` or stops auditing (6); the script's exit
 * code stops tracking `attention` (7); the deep pass stops carrying the
 * feature-store shape, or a storage that cannot measure it (or a measurement
 * that throws) takes the report down instead of degrading the section (8).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import type { Storage } from '../src/storage/storage.js';
import { buildDataHealthReport, tenantContextCheck, type DataHealthReport } from '../src/features/data-health/service.js';
import { registerBackfill, runBackfillSlice, isBackfillPaused, __resetBackfillsForTests, type BackfillJob } from '../src/host/backfill/backfillRunner.js';
import { formatReport, exitCodeFor, parseArgs } from '../../../scripts/doctor.mjs';
import { seedAdr1180 } from './helpers/adr1180StoreShapeFixture.js';
import { TEARDOWN_SUMMARY_KEY, TEARDOWN_PROGRESS_PREFIX, TEARDOWN_MAX_ATTEMPTS } from '../src/host/tenantTeardownWalk.js';
import { ORPHAN_SCAN_REPORT_KEY } from '../src/host/orphanScan.js';
import { DELETE_ENGINE_SUMMARY_KEY, readDeleteEngineSummary, recordDeleteCompare, type DeleteCompareResult } from '../src/host/deleteEngine.js';
import { probeTenantTxContext, resetTenantContextLatchForTests } from '../src/storage/tenantTxContext.js';

const byId = (r: DataHealthReport, id: string) => r.checks.find((c) => c.id === id)!;

describe('ADR 1167 — the report follows what the install has', () => {
  afterEach(() => { __resetBackfillsForTests(); });

  it('2. backups are NEVER reported ok: the app cannot see them', async () => {
    const storage = await openStorage('memory://');
    for (const env of [{}, { OPENWOP_STORAGE_DSN: 'postgres://u:p@h/db', OPENWOP_BYOK_KMS_KEY: 'projects/x' }]) {
      const r = await buildDataHealthReport({ storage, env });
      expect(byId(r, 'backups').status).toBe('unknown');
      expect(byId(r, 'backups').action).toMatch(/restore-drill\.sh/);
    }
  });

  it('3. an evaluation install is named as one, with what to change', async () => {
    const storage = await openStorage('memory://');
    const r = await buildDataHealthReport({ storage, env: {} });
    expect(r.profile).toBe('evaluation');
    expect(byId(r, 'database')).toMatchObject({ status: 'attention' });
    expect(byId(r, 'object-storage')).toMatchObject({ status: 'attention' });
    expect(byId(r, 'secret-wrapping')).toMatchObject({ status: 'attention' });
    expect(byId(r, 'run-retention')).toMatchObject({ status: 'info' });
    expect(r.summary.attention).toBeGreaterThanOrEqual(3);
    for (const c of r.checks) if (c.status === 'attention' || c.status === 'unknown') expect(c.action, c.id).toBeTruthy();
    // Every check carries a stable code the page localizes from.
    for (const c of r.checks) expect(c.code, c.id).toMatch(/^[a-z][a-z-]*$/);
    expect(byId(r, 'database').code).toBe('sqlite');
    expect(byId(r, 'backups').code).toBe('unobservable');
    // The summary is the count of the checks, not a separate tally.
    expect(Object.values(r.summary).reduce((a, b) => a + b, 0)).toBe(r.checks.length);
  });

  it('4. Postgres, a KMS key and retention each flip their own check, and only their own', async () => {
    const storage = await openStorage('memory://');
    const r = await buildDataHealthReport({ storage, env: { OPENWOP_STORAGE_DSN: 'postgresql://u:p@h/db', OPENWOP_BYOK_KMS_KEY: 'projects/x/keys/y', OPENWOP_RUN_RETENTION_DAYS: '180' } });
    expect(byId(r, 'database').status).toBe('ok');
    expect(byId(r, 'secret-wrapping').status).toBe('ok');
    expect(byId(r, 'run-retention')).toMatchObject({ status: 'ok', code: 'bounded', params: { days: 180 }, detail: expect.stringContaining('180 days') });
    // Object storage is still the test host's memory blob, so this is NOT production.
    expect(byId(r, 'object-storage').status).toBe('attention');
    expect(r.profile).toBe('evaluation');
    expect((await buildDataHealthReport({ storage, env: { OPENWOP_RUN_RETENTION_DAYS: 'soon' } })).checks.find((c) => c.id === 'run-retention')!.status).toBe('info');
  });

  it('5. an unfinished, failing or paused conversion is reported, and a finished set is ok', async () => {
    const storage = await openStorage('memory://');
    expect(byId(await buildDataHealthReport({ storage, env: {} }), 'conversions')).toMatchObject({ status: 'ok', detail: 'No conversions are registered.' });

    const good: BackfillJob = { id: 'dh-good', description: 'good', async runBatch() { return { cursor: null, processed: 3 }; }, async remaining() { return 3; } };
    const bad: BackfillJob = { id: 'dh-bad', description: 'bad', async runBatch() { throw new Error('disk full'); } };
    registerBackfill(good);
    let r = await buildDataHealthReport({ storage, env: {} });
    expect(byId(r, 'conversions')).toMatchObject({ status: 'info', detail: expect.stringContaining('1 of 1') });
    // The shallow report does not count (review H2); the deep one does.
    expect(r.conversions.jobs).toEqual([expect.objectContaining({ id: 'dh-good', status: 'pending', remaining: null })]);
    initHostExtPersistence(storage);
    expect((await buildDataHealthReport({ storage, env: {} }, { deep: true })).conversions.jobs)
      .toEqual([expect.objectContaining({ id: 'dh-good', remaining: 3 })]);

    await runBackfillSlice(storage, good, { batchDelayMs: 0, sleep: async () => {} });
    expect(byId(await buildDataHealthReport({ storage, env: {} }), 'conversions')).toMatchObject({ status: 'ok', detail: 'All 1 conversion(s) are complete.' });

    registerBackfill(bad);
    await runBackfillSlice(storage, bad, { batchDelayMs: 0, sleep: async () => {}, maxConsecutiveErrors: 1 });
    r = await buildDataHealthReport({ storage, env: {} });
    expect(byId(r, 'conversions')).toMatchObject({ status: 'attention', detail: expect.stringContaining('dh-bad') });

    const deep = await buildDataHealthReport({ storage, env: {} }, { deep: true });
    expect(byId(deep, 'tenant-keys').status).toBe('ok');
    expect(byId(deep, 'media-bytes')).toBeDefined();
  });

  it('7. the doctor script renders the same report, and exits 1 only when something needs attention', async () => {
    const storage = await openStorage('memory://');
    const r = await buildDataHealthReport({ storage, env: {} });
    const text = formatReport(r);
    expect(text).toContain('evaluation profile');
    expect(text).toMatch(/FIX {3}Database: Running on SQLite/);
    expect(text).toMatch(/\?\? {4}Backups and restore/);
    expect(text).toContain('→ Run scripts/restore-drill.sh');
    expect(exitCodeFor(r)).toBe(1);
    const clean = { ...r, summary: { ...r.summary, attention: 0 } };
    expect(exitCodeFor(clean)).toBe(0); // `unknown` and `info` never fail the run
    expect(parseArgs(['--url', 'http://x', '--token', 't', '--deep', '--json'])).toMatchObject({ url: 'http://x', token: 't', deep: true, json: true });
    expect(() => parseArgs(['--nope'])).toThrow(/unknown argument/);
  });
});

describe('ADR 1167 × ADR 1180 P1 — the feature store on the deep pass', () => {
  it('8a. the deep pass measures the store; the cheap pass does not scan it', async () => {
    const storage = await openStorage('memory://');
    await seedAdr1180(storage);
    expect((await buildDataHealthReport({ storage, env: {} })).storeShape).toBeUndefined();
    const deep = await buildDataHealthReport({ storage, env: {} }, { deep: true });
    const shape = deep.storeShape;
    if (shape?.status !== 'measured') throw new Error(`expected a measured store, got ${JSON.stringify(shape)}`);
    expect(shape.totalRows).toBeGreaterThan(0);
    expect(shape.groupCount).toBeGreaterThan(0);
    expect(shape.top.length).toBeLessThanOrEqual(25);
    expect(shape.top.reduce((a, g) => a + g.rows, 0)).toBeLessThanOrEqual(shape.totalRows);
    expect(formatReport(deep)).toMatch(/Feature store: \d+ row\(s\)/);
    await storage.close();
  });

  it('8b. a storage without kvNamespaceStats is "unsupported", and a throwing one is "failed" — never a thrown report', async () => {
    const storage = await openStorage('memory://');
    const without = new Proxy(storage, { get: (t, k) => (k === 'kvNamespaceStats' ? undefined : Reflect.get(t, k)) }) as Storage;
    const r1 = await buildDataHealthReport({ storage: without, env: {} }, { deep: true });
    expect(r1.storeShape).toEqual({ status: 'unsupported' });
    expect(byId(r1, 'tenant-keys')).toBeDefined(); // the rest of the deep pass still ran
    expect(formatReport(r1)).toContain('Feature store: this storage cannot measure it.');

    const throwing = new Proxy(storage, { get: (t, k) => (k === 'kvNamespaceStats' ? async () => { throw new Error('relation does not exist'); } : Reflect.get(t, k)) }) as Storage;
    const r2 = await buildDataHealthReport({ storage: throwing, env: {} }, { deep: true });
    expect(r2.storeShape).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(r2.storeShape)).not.toContain('relation does not exist'); // DB internals stay in the log
    await storage.close();
  });
});

describe('ADR 1167 — routes (superadmin, HTTP)', () => {
  let server: http.Server;
  let BASE: string;
  let storage: Storage;
  const PATH = '/host/openwop-app/data-health';
  const admin = { authorization: 'Bearer dev-token', 'content-type': 'application/json' };

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    storage = app.locals.storage as Storage;
    await new Promise<void>((res) => {
      server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
    });
  });
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  it('1. denies a non-superadmin on both routes — 403', async () => {
    const g = await fetch(`${BASE}${PATH}`);
    expect(g.status).toBe(403);
    const p = await fetch(`${BASE}${PATH}/conversions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paused: true }) });
    expect(p.status).toBe(403);
    expect(await isBackfillPaused(storage)).toBe(false);
  });

  it('a superadmin reads the report; ?deep=true adds the table-scan checks', async () => {
    const shallow = (await (await fetch(`${BASE}${PATH}`, { headers: admin })).json()) as DataHealthReport;
    expect(shallow.checks.map((c) => c.id)).toEqual(expect.arrayContaining(['database', 'backups', 'object-storage', 'secret-wrapping', 'run-retention', 'conversions', 'media-bytes']));
    expect(shallow.checks.some((c) => c.id === 'tenant-keys')).toBe(false);
    expect(shallow.install.stamp).not.toBeNull();
    const deep = (await (await fetch(`${BASE}${PATH}?deep=true`, { headers: admin })).json()) as DataHealthReport;
    expect(deep.checks.some((c) => c.id === 'tenant-keys')).toBe(true);
    expect(shallow.storeShape).toBeUndefined();
    expect(deep.storeShape?.status).toBe('measured');
  });

  it('6. the pause route takes exactly { paused: boolean }, changes the switch, and audits it', async () => {
    for (const body of [{}, { paused: 'yes' }, { paused: true, extra: 1 }, [true], null]) {
      const res = await fetch(`${BASE}${PATH}/conversions`, { method: 'POST', headers: admin, body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await isBackfillPaused(storage)).toBe(false);

    const on = await fetch(`${BASE}${PATH}/conversions`, { method: 'POST', headers: admin, body: JSON.stringify({ paused: true }) });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ paused: true });
    expect(await isBackfillPaused(storage)).toBe(true);
    const report = (await (await fetch(`${BASE}${PATH}`, { headers: admin })).json()) as DataHealthReport;
    expect(report.checks.find((c) => c.id === 'conversions')).toMatchObject({ status: 'attention', detail: 'Data conversions are paused.' });

    const off = await fetch(`${BASE}${PATH}/conversions`, { method: 'POST', headers: admin, body: JSON.stringify({ paused: false }) });
    expect(await off.json()).toEqual({ paused: false });
    expect(await isBackfillPaused(storage)).toBe(false);

    const audit = await storage.listAudit({ actionPrefix: 'data_health.' });
    expect(audit.map((a) => a.action).sort()).toEqual(['data_health.conversions_paused', 'data_health.conversions_resumed']);
  });
});

/**
 * ADR 1188 / 1189 / 1191 grade fixes — each new signal reaches Data Health as
 * its own code or caveat. Red when: a teardown summary with no finished compare
 * reads `clean` (TDW-3); unread stores are dropped (TDW-4); anonymous teardowns
 * out of retries stay a quiet retrying note, or are still promised a retry
 * (TDW-1); a probe that could not reach the database reads as counting or as a
 * refusal (TXC-2); a delete compare with unverified references hides why it is
 * incomplete.
 */
describe('ADR 1188/1189/1191 grade fixes — the new Data Health codes', () => {
  const NOW = new Date('2026-11-29T12:00:00.000Z');
  const teardownSummary = (o: Record<string, unknown>): string => JSON.stringify({
    version: 1, since: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-29T00:00:00.000Z',
    compares: 0, withLeftover: 0, complete: 0, incomplete: 0, completeInWindow: 0, skipped: 0,
    byLane: {}, byStore: {}, undeclared: {}, unprobed: {}, ...o,
  });

  it('orphans: an `unchecked` reference is not counted as checked, is named as not checked, and is never `ok` (review, PR #6455)', async () => {
    const storage = await openStorage('memory://');
    const report = (unchecked: number | undefined): string => JSON.stringify({
      version: 1, generatedAt: '2026-11-29T03:00:00.000Z', rowsPerSource: 2000, references: [], needsRowKey: [],
      totals: {
        references: 12, resolvable: 10, unresolvable: 1, unsupported: 1, rowsRead: 50, orphans: 0, referencesWithOrphans: 0,
        keptDangling: 0, crossTenant: 0, suspect: 1, truncated: 0, ...(unchecked === undefined ? {} : { unchecked }),
      },
    });
    await storage.kvSet(ORPHAN_SCAN_REPORT_KEY, report(3));
    const c = byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'orphans');
    expect(c).toMatchObject({ status: 'info', code: 'unchecked', params: { checked: 6, unchecked: 3, unresolvable: 2, suspect: 1 } });
    expect(c.detail).toContain('in 6 checked reference(s)');
    expect(c.detail).toContain('5 reference(s) could not be checked.');
    expect(c.action).toBeTruthy();

    // Nothing unchecked: `clean` and `ok`, still net of the suspect one.
    await storage.kvSet(ORPHAN_SCAN_REPORT_KEY, report(0));
    const clean = byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'orphans');
    expect(clean).toMatchObject({ status: 'ok', code: 'clean', params: { checked: 9, unchecked: 0 } });
    expect(clean.detail).toContain('2 reference(s) could not be checked.');

    // A report stored before `unchecked` existed reads as zero.
    await storage.kvSet(ORPHAN_SCAN_REPORT_KEY, report(undefined));
    expect(byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'orphans')).toMatchObject({ status: 'ok', params: { unchecked: 0 } });
  });

  it('teardown-walk: no finished compare is `unverified`, never `clean`, and unread stores are named (TDW-3, TDW-4)', async () => {
    const storage = await openStorage('memory://');
    await storage.kvSet(TEARDOWN_SUMMARY_KEY, teardownSummary({
      compares: 2, incomplete: 2, unprobed: { wfreg: { count: 2, lastAt: '2026-11-29T00:00:00.000Z' }, blob: { count: 1, lastAt: '2026-11-29T00:00:00.000Z' } },
    }));
    const c = byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'teardown-walk');
    expect(c).toMatchObject({ status: 'info', code: 'unverified', params: { unprobed: 2, unprobedStores: 'blob, wfreg' } });
    expect(c.detail).toContain('not proof yet');
    expect(c.detail).toContain('2 store(s) the walk cannot read.');

    // A finished, leftover-free compare in the window is the only `clean`; no unread store, no sentence.
    await storage.kvSet(TEARDOWN_SUMMARY_KEY, teardownSummary({ compares: 3, complete: 3, completeInWindow: 3 }));
    const clean = byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'teardown-walk');
    expect(clean).toMatchObject({ code: 'clean', params: { unprobed: 0 } });
    expect(clean.detail).not.toContain('cannot read');
  });

  it('teardown-progress: anonymous teardowns out of retries are `failed-permanent` attention, and are not promised a retry (TDW-1)', async () => {
    const storage = await openStorage('memory://');
    const at = new Date(NOW.getTime() - 3_600_000).toISOString();
    const record = (tenant: string, attempts: number): string => JSON.stringify({
      version: 1, tenant, lane: 'anon', status: 'failed', startedAt: at, updatedAt: at, failedAt: at,
      expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(), attempts, steps: [],
    });
    await storage.kvSet(`${TEARDOWN_PROGRESS_PREFIX}anon-a`, record('anon-a', TEARDOWN_MAX_ATTEMPTS));
    await storage.kvSet(`${TEARDOWN_PROGRESS_PREFIX}anon-b`, record('anon-b', 1));
    const c = byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'teardown-progress');
    expect(c).toMatchObject({ status: 'attention', code: 'failed-permanent', params: { failedPermanent: 1, maxAttempts: TEARDOWN_MAX_ATTEMPTS, anon: 2 } });
    expect(c.detail).toContain(`1 anonymous teardown(s) failed ${TEARDOWN_MAX_ATTEMPTS} times and are no longer retried; an operator needs to look.`);
    expect(c.action).toContain('1 anonymous-tenant teardown(s) are retried automatically');
    expect(c.action).toContain('anon tenant teardown retry failed');

    // Only retryable anon records: still the quiet retrying note.
    await storage.kvDelete(`${TEARDOWN_PROGRESS_PREFIX}anon-a`);
    const retrying = byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'teardown-progress');
    expect(retrying).toMatchObject({ status: 'info', code: 'retrying', params: { failedPermanent: 0 } });
    expect(retrying.detail).not.toContain('no longer retried');
  });

  it('tenant-context: a probe that could not reach the database is `deferred`, distinct from `latched-off` (TXC-2)', async () => {
    resetTenantContextLatchForTests();
    try {
      const unreachable = { connect: async (): Promise<never> => { throw new Error('connect ECONNREFUSED'); } };
      await expect(probeTenantTxContext(unreachable, () => undefined)).resolves.toBe(false);
      const c = tenantContextCheck('postgres', {});
      expect(c).toMatchObject({ id: 'tenant-context', status: 'attention', code: 'deferred', params: { error: 'connect ECONNREFUSED', attempts: 1 } });
      expect(c.detail).toContain('it stays off until a re-probe succeeds');
      expect(c.action).toContain('pg_tenant_context_probe_deferred');
      // The switch turned off still wins: nothing to probe.
      expect(tenantContextCheck('postgres', { OPENWOP_DB_TENANT_CONTEXT: 'off' }).code).toBe('off');
    } finally {
      resetTenantContextLatchForTests();
    }
    expect(tenantContextCheck('postgres', {}).code).toBe('counting');
  });

  it('delete-engine: compares with unverified references are counted and explained (ADR 1188 grade fix)', async () => {
    const storage = await openStorage('memory://');
    const result: DeleteCompareResult = {
      version: 1, collection: 't:parent', id: 'p1', target: 'gone', complete: false, orphanReport: 'absent', references: [],
      totals: { references: 1, diffs: 0, missed: 0, refuseViolated: 0, kept: 0, ambiguous: 0, suspect: 0, notReached: 0, incomplete: 0, unverified: 1, reads: 1 },
    };
    await recordDeleteCompare(storage, result, NOW.getTime());
    expect(await readDeleteEngineSummary(storage)).toMatchObject({ withUnverified: 1, lastUnverifiedAt: NOW.toISOString(), incomplete: 1 });
    const c = byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'delete-engine');
    // DEL-11 — this used to assert `clean` over a compare that never fully
    // checked (the defect); with no complete compare it is `unverified`.
    expect(c).toMatchObject({ code: 'unverified', params: { unverified: 1, complete: 0 } });
    expect(c.detail).toContain('until the nightly orphan scan has marked those references verified');

    // A row written before the counter existed reads 0, and says nothing.
    const raw = JSON.parse((await storage.kvGet(DELETE_ENGINE_SUMMARY_KEY)) ?? '{}') as Record<string, unknown>;
    delete raw.withUnverified; delete raw.lastUnverifiedAt;
    await storage.kvSet(DELETE_ENGINE_SUMMARY_KEY, JSON.stringify(raw));
    const old = byId(await buildDataHealthReport({ storage, env: {}, now: () => NOW }), 'delete-engine');
    expect(old.params).toMatchObject({ unverified: 0 });
    expect(old.detail).not.toContain('orphan scan');
  });
});
