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
 *
 * ADR 1218 D4 / P5 (the `recovery observations` describes): red when any of
 * the four reported outcomes reads `ok` (sabotage-witnessed: return `ok` for
 * `reported-fresh`); a stale backup, a stale report, a failed or an overdue
 * drill is not `attention`; a report changes the evaluation tier's check; the
 * 25 hours stop coming from the tier; a non-superadmin tenant owner can post a
 * report; or the route accepts an extra, missing or mistyped field.
 */
// proofline-kit: asserts the data-health routes over HTTP (superadmin-only reads, the pause route's shape and audit, the doctor script's exit code); the undeclared-collections case reads the catalog as one check of that report.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { buildRetentionClassReport } from '../src/host/retentionClassReport.js';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import type { Storage } from '../src/storage/storage.js';
import { buildDataHealthReport, tenantContextCheck, secretKeysCheck, type DataHealthReport } from '../src/features/data-health/service.js';
import { registerBackfill, runBackfillSlice, isBackfillPaused, __resetBackfillsForTests, type BackfillJob } from '../src/host/backfill/backfillRunner.js';
import { formatReport, exitCodeFor, parseArgs } from '../../../scripts/doctor.mjs';
import { seedAdr1180 } from './helpers/adr1180StoreShapeFixture.js';
import { TEARDOWN_SUMMARY_KEY, TEARDOWN_PROGRESS_PREFIX, TEARDOWN_MAX_ATTEMPTS } from '../src/host/tenantTeardownWalk.js';
import { ORPHAN_SCAN_REPORT_KEY } from '../src/host/orphanScan.js';
import { recordVectorScan } from '../src/host/durable/vectorScanLimit.js';
import { DELETE_ENGINE_SUMMARY_KEY, readDeleteEngineSummary, recordDeleteCompare, type DeleteCompareResult } from '../src/host/deleteEngine.js';
import { probeTenantTxContext, resetTenantContextLatchForTests } from '../src/storage/tenantTxContext.js';
import { backupsCheck, restoreDrillCheck, undeclaredCollectionsCheck, UNDECLARED_COLLECTIONS_SHOWN } from '../src/features/data-health/service.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { withTenantOpLock, TenantOpLockLostError, __resetTenantOpFenceStats } from '../src/host/tenantOpLock.js';
import { buildDataCatalog } from '../src/host/dataCatalog.js';
import { runTenantIndexAgreement, TENANT_INDEX_AGREEMENT_KEY } from '../src/host/tenantIndexAgreement.js';
import { tenantIndexAgreementCheck } from '../src/features/data-health/service.js';
import { parseRecoveryObservation, readRecoveryObservations, writeRecoveryObservation, type RecoveryObservations } from '../src/features/data-health/recoveryObservations.js';
import { resolveRecoveryTier } from '../src/host/recoveryTier.js';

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
    expect(byId(r, 'database').params?.memory).toBeUndefined();
    expect(byId(r, 'backups').code).toBe('unobservable');
    // RT-10 — an in-memory database is named as one: nothing survives a restart.
    for (const dsn of ['memory://', ':memory:']) {
      const mem = byId(await buildDataHealthReport({ storage, env: { OPENWOP_STORAGE_DSN: dsn } }), 'database');
      expect(mem, dsn).toMatchObject({ status: 'attention', code: 'sqlite', params: { memory: 1 } });
      expect(mem.detail, dsn).toContain('everything is lost when the process stops');
    }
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

    // TK-W3-2 — rows no conversion can fill are counted apart: never "complete",
    // never "still being tagged".
    const real = storage.countRowsMissingTenant.bind(storage);
    storage.countRowsMissingTenant = async () => ({ ...(await real()), 'events.unfillable': 2, 'run_budget.unfillable': 1 });
    const stuck = byId(await buildDataHealthReport({ storage, env: {} }, { deep: true }), 'tenant-keys');
    expect(stuck).toMatchObject({ status: 'info', code: 'unfillable', params: { unfillable: 3, tables: 'events, run_budget' } });
    expect(stuck.detail).toContain('cannot be made required');
    storage.countRowsMissingTenant = async () => ({ ...(await real()), events: 4, 'events.unfillable': 2 });
    expect(byId(await buildDataHealthReport({ storage, env: {} }, { deep: true }), 'tenant-keys'))
      .toMatchObject({ code: 'filling', params: { total: 4, unfillable: 2 } });
    storage.countRowsMissingTenant = real;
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

describe('ADR 1225 D5 (VEC-10) — vector search and the search embedder', () => {
  const ENV = ['OPENWOP_SURFACE_VECTOR', 'OPENWOP_SURFACE_BACKEND', 'OPENWOP_VECTOR_SCAN_WARN_ROWS'] as const;
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  afterEach(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('V1. the in-memory backend is a scan: info on one instance, attention on a scaling host, scan-large past the warn size', async () => {
    const storage = await openStorage('memory://');
    delete process.env.OPENWOP_SURFACE_VECTOR; delete process.env.OPENWOP_SURFACE_BACKEND;
    expect(byId(await buildDataHealthReport({ storage, env: {} }), 'vector-search')).toMatchObject({ status: 'info', code: 'scan', params: { backend: 'memory' } });
    const scaling = byId(await buildDataHealthReport({ storage, env: { K_SERVICE: 'svc' } }), 'vector-search');
    expect(scaling).toMatchObject({ status: 'attention', code: 'process-local' });
    expect(scaling.action).toMatch(/OPENWOP_SURFACE_VECTOR=pgvector/);
    recordVectorScan('t-vec', 'ns-big', 12);
    process.env.OPENWOP_VECTOR_SCAN_WARN_ROWS = '10';
    const large = byId(await buildDataHealthReport({ storage, env: {} }), 'vector-search');
    expect(large).toMatchObject({ status: 'attention', code: 'scan-large', params: { backend: 'memory', warnRows: 10 } });
    expect(Number(large.params!.rows)).toBeGreaterThanOrEqual(12);
  });

  it('V2. pgvector selected but not registered here reads unreadable, never a guessed ok', async () => {
    const storage = await openStorage('memory://');
    process.env.OPENWOP_SURFACE_VECTOR = 'pgvector';
    const c = byId(await buildDataHealthReport({ storage, env: {} }), 'vector-search');
    expect(c).toMatchObject({ status: 'unknown', code: 'unreadable' });
    expect(c.action).toBeTruthy();
  });

  it('V3. the search embedder: keyword without an operator provider, operator with one', async () => {
    const storage = await openStorage('memory://');
    expect(byId(await buildDataHealthReport({ storage, env: {} }), 'search-embedder')).toMatchObject({ status: 'info', code: 'keyword' });
    const env = { OPENWOP_KB_HOST_EMBEDDER: 'vertex:gemini-embedding-001' };
    expect(byId(await buildDataHealthReport({ storage, env }), 'search-embedder')).toMatchObject({ status: 'ok', code: 'operator' });
    // An unsupported value never breaks the report.
    expect(byId(await buildDataHealthReport({ storage, env: { OPENWOP_KB_HOST_EMBEDDER: 'nope' } }), 'search-embedder')).toMatchObject({ code: 'keyword' });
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

  it('ADR 1222 P7b: the orphan cleanup routes refuse a non-superadmin, and a confirm without a preview is a 409', async () => {
    for (const [method, path] of [['GET', '/orphan-cleanup'], ['POST', '/orphan-cleanup/preview'], ['POST', '/orphan-cleanup/confirm']] as const) {
      const r = await fetch(`${BASE}${PATH}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify({ planId: 'x', total: 1, backup: true }) } : {}) });
      expect(r.status, `${method} ${path}`).toBe(403);
    }
    expect(await storage.kvGet('orphan-cleanup:confirmed')).toBeNull();
    const c = await fetch(`${BASE}${PATH}/orphan-cleanup/confirm`, { method: 'POST', headers: admin, body: JSON.stringify({ planId: 'x', total: 1, backup: true }) });
    expect(c.status).toBe(409);
    expect(((await c.json()) as { details?: { reason?: string } }).details?.reason).toBe('orphan_cleanup_no_plan');
    const g = (await (await fetch(`${BASE}${PATH}/orphan-cleanup`, { headers: admin })).json()) as { enabled: boolean; plan: unknown; confirmation: unknown };
    expect(g).toMatchObject({ enabled: true, plan: null, confirmation: null });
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

  it('6b. ADR 1221 P4: the retention routes are superadmin-only, take closed bodies, refuse a changed count, and audit every action', async () => {
    const R = `${BASE}${PATH}/retention`;
    const post = (path: string, body: unknown, headers: Record<string, string> = admin) => fetch(`${R}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    expect((await fetch(R)).status).toBe(403);
    expect((await post('/pause', { paused: true }, { 'content-type': 'application/json' })).status).toBe(403);
    expect((await post('/classes/operational/confirm', { wouldDelete: 0 }, { 'content-type': 'application/json' })).status).toBe(403);
    for (const body of [{}, { wouldDelete: -1 }, { wouldDelete: 1.5 }, { wouldDelete: 0, extra: 1 }]) {
      expect((await post('/classes/operational/confirm', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await post('/classes/permanent/confirm', { wouldDelete: 0 })).status).toBe(404);
    const noReport = await post('/classes/operational/confirm', { wouldDelete: 0 });
    expect(noReport.status).toBe(409);
    expect(await noReport.json()).toMatchObject({ details: { reason: 'no_report' } });
    // A report, with a long enough history for an install that predates the release.
    const now = Date.now();
    const report = await buildRetentionClassReport(storage, now);
    await storage.kvSet('retention-class-report:latest', JSON.stringify(report));
    await storage.kvSet('retention-class-report:first', new Date(now - 30 * 86_400_000).toISOString());
    const view = (await (await fetch(R, { headers: admin })).json()) as { wouldDelete: Record<string, number>; paused: boolean; namespaces: { namespace: string; class: string }[] };
    expect(view.paused).toBe(false);
    const n = view.wouldDelete.operational!;
    const changed = await post('/classes/operational/confirm', { wouldDelete: n + 1 });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ details: { reason: 'would_delete_mismatch', wouldDelete: n } });
    expect((await post('/classes/operational/confirm', { wouldDelete: n })).status).toBe(200);
    expect(await (await post('/classes/operational/revoke', {})).json()).toEqual({ class: 'operational', revoked: true });
    const swept = view.namespaces[0]!.namespace;
    expect((await post('/namespaces/not-a-namespace/keep', { keep: true })).status).toBe(404);
    expect((await post(`/namespaces/${encodeURIComponent(swept)}/keep`, { keep: 'yes' })).status).toBe(400);
    expect(await (await post(`/namespaces/${encodeURIComponent(swept)}/keep`, { keep: true })).json()).toEqual({ namespace: swept, keep: true });
    expect((await post('/pause', { paused: 1 })).status).toBe(400);
    expect(await (await post('/pause', { paused: true })).json()).toEqual({ paused: true });
    expect(await (await post('/pause', { paused: false })).json()).toEqual({ paused: false });
    const audit = await storage.listAudit({ actionPrefix: 'retention.class.' });
    expect(audit.map((a) => a.action).sort()).toEqual([
      'retention.class.confirmed', 'retention.class.override_set', 'retention.class.paused', 'retention.class.resumed', 'retention.class.revoked',
    ]);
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
    // TXC-5 — on Cloud Run the counters name the revision they were counted on.
    const onRun = tenantContextCheck('postgres', { K_REVISION: 'openwop-app-backend-00999-abc' });
    expect(onRun.params).toMatchObject({ revision: 'openwop-app-backend-00999-abc' });
    expect(onRun.detail).toContain('Counted on revision openwop-app-backend-00999-abc, on this instance only.');
    expect(tenantContextCheck('postgres', {}).params).not.toHaveProperty('revision');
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

describe('grade KEY-2 — stored secrets under a key this server no longer has', () => {
  it('names the missing key ids and their row count as attention', () => {
    const c = secretKeysCheck({ k2: 3, k1: 2, old: 4, 'legacy-v1': 1 }, ['k2', 'k1']);
    expect(c).toMatchObject({ id: 'secret-keys', status: 'attention', code: 'missing-key', params: { rows: 4, keys: 1, ids: 'old' } });
    expect(c.action).toBeDefined();
  });
  it('reports unreadable rows when no key is missing', () => {
    expect(secretKeysCheck({ k1: 2, unreadable: 1 }, ['k1'])).toMatchObject({ status: 'attention', code: 'unreadable', params: { rows: 1 } });
  });
  it('is ok when every row is under a configured key; legacy-v1 rows are not called missing', () => {
    expect(secretKeysCheck({ k1: 2, 'legacy-v1': 5 }, ['k1'])).toMatchObject({ status: 'ok', code: 'complete', params: { rows: 7 } });
  });
  it('KEY-2: a legacy v1 row no configured key opens is missing, under the id legacy-v1', () => {
    expect(secretKeysCheck({ k1: 2, 'legacy-v1': 1, 'legacy-v1-unopened': 3 }, ['k1'])).toMatchObject({ status: 'attention', code: 'missing-key', params: { rows: 3, keys: 1, ids: 'legacy-v1' } });
  });
  it('KEY-W4-1: no stored secrets is an informational none, never an ok "All 0"', () => {
    const c = secretKeysCheck({}, ['k1']);
    expect(c).toMatchObject({ status: 'info', code: 'none', params: { rows: 0 } });
    expect(c.detail).not.toContain('All 0');
  });
});

describe('ADR 1220 D5 / P10 — tenant-index markers against the rows\' tenant_id', () => {
  it('a missing marker, a stale one and a stray tenant\'s marker are each counted; a clean pass starts the streak', async () => {
    const storage = await openStorage('memory://');
    initHostExtPersistence(storage);
    const ns = 't1220p10:notes';
    const col = new DurableCollection<{ id: string; tenantId: string }>(ns, (r) => r.id, undefined, (r) => r.tenantId);
    for (const [id, tenantId] of [['a', 't1'], ['b', 't1'], ['c', 't2']] as const) await col.put({ id, tenantId });
    expect(await tenantIndexAgreementCheck(storage)).toMatchObject({ id: 'tenant-index-agreement', status: 'info', code: 'not-run' });

    const day = (d: number) => () => new Date(Date.UTC(2026, 11, d, 3));
    expect(await runTenantIndexAgreement(storage, { namespaces: [ns], now: day(1) })).toMatchObject({ collections: 1, tenantsDiffering: 0, strayMarkers: 0 });
    await runTenantIndexAgreement(storage, { namespaces: [ns], now: day(3) });
    expect(await tenantIndexAgreementCheck(storage)).toMatchObject({ status: 'ok', code: 'agree', params: { zeroSince: '2026-12-01T03:00:00.000Z', cleanDays: 2 } });

    await storage.kvDelete(`hostextidx:${ns}:t1:a`);               // a row with no marker
    await storage.kvSet(`hostextidx:${ns}:t2:ghost`, '{"id":"ghost"}'); // a stale marker
    await storage.kvSet(`hostextidx:${ns}:t9:x`, '{"id":"x"}');       // a tenant with no rows
    const counts = await runTenantIndexAgreement(storage, { namespaces: [ns], now: day(4) });
    expect(counts).toMatchObject({ tenantsDiffering: 2, missingMarkers: 1, extraMarkers: 1, strayMarkers: 1, unstampedRows: 0 });
    const c = await tenantIndexAgreementCheck(storage);
    expect(c).toMatchObject({ status: 'info', code: 'differ', params: { tenantsDiffering: 2, zeroSince: '', cleanDays: 0 } });
    expect(JSON.stringify(c)).not.toMatch(/t1|t2|t9|ghost/);
    expect(await storage.kvGet(TENANT_INDEX_AGREEMENT_KEY)).not.toMatch(/t1|t2|t9/);
  });
});

describe('ADR 1217 D3 (WL-11) — an operator\'s own collection is reported, never red', () => {
  it('one undeclared store is info with its name, never attention', () => {
    new DurableCollection<{ id: string }>('t1217:operator-widgets', (w) => w.id);
    const c = undeclaredCollectionsCheck(buildDataCatalog().entries);
    expect(c).toMatchObject({ id: 'undeclared-collections', status: 'info', code: 'found' });
    const names = Array.from({ length: Number(c.params!.shown) }, (_, i) => c.params![`ns${i}`]);
    expect(names).toContain('t1217:operator-widgets');
  });
  it('no undeclared store is ok, and a long list is capped with the full count', () => {
    expect(undeclaredCollectionsCheck([{ namespace: 'a:b', declared: true }])).toMatchObject({ status: 'ok', code: 'none', params: { count: 0 } });
    const many = Array.from({ length: UNDECLARED_COLLECTIONS_SHOWN + 5 }, (_, i) => ({ namespace: `op:n${String(i).padStart(2, '0')}`, declared: false }));
    const c = undeclaredCollectionsCheck(many);
    expect(c).toMatchObject({ status: 'info', params: { count: UNDECLARED_COLLECTIONS_SHOWN + 5, shown: UNDECLARED_COLLECTIONS_SHOWN } });
    expect(c.params![`ns${UNDECLARED_COLLECTIONS_SHOWN}`]).toBeUndefined();
  });
});

describe('ADR 1218 D4 — the backups check reads an operator\'s report, and is never ok', () => {
  const NOW = new Date('2026-12-09T12:00:00Z');
  const ago = (hours: number) => new Date(NOW.getTime() - hours * 3600_000).toISOString();
  const PG = { OPENWOP_STORAGE_DSN: 'postgres://u:p@h/db' }; // resolves to small-team
  const smallTeam = resolveRecoveryTier(PG);
  const backup = (atHoursAgo: number, reportedHoursAgo = 0): RecoveryObservations['backup'] =>
    ({ kind: 'backup', newestBackupAt: ago(atHoursAgo), source: 'gcp', reportedAt: ago(reportedHoursAgo) });
  const drill = (daysAgo: number, verdict: 'PASS' | 'FAIL' = 'PASS'): RecoveryObservations['drill'] =>
    ({ kind: 'drill', at: ago(daysAgo * 24), tier: 'small-team', verdict, targetsMet: 'all', reportedAt: ago(daysAgo * 24) });

  it('each outcome has its own code and status, and none of them is ok', () => {
    // ADR 1242 D4 (P0b): `backups` judges only the backup report; drills are `restore-drill`.
    const cases: Array<[RecoveryObservations, string, string]> = [
      [{ backup: null, drill: null }, 'unobservable-targets', 'unknown'],
      [{ backup: backup(3), drill: null }, 'reported-fresh', 'info'],
      [{ backup: backup(3), drill: drill(10) }, 'reported-fresh', 'info'],
      [{ backup: backup(26), drill: null }, 'backup-stale', 'attention'],
      [{ backup: backup(25.5), drill: null }, 'backup-stale', 'attention'],
      [{ backup: backup(24), drill: null }, 'reported-fresh', 'info'],
      // The backup was fresh when reported, but no report has come since.
      [{ backup: backup(27, 26), drill: null }, 'report-stale', 'attention'],
      // A failed or overdue drill no longer changes the backups check (no masking).
      [{ backup: backup(3), drill: drill(1, 'FAIL') }, 'reported-fresh', 'info'],
      [{ backup: backup(30), drill: drill(200, 'FAIL') }, 'backup-stale', 'attention'],
      // A recent passing drill alone says nothing about the newest backup's age.
      [{ backup: null, drill: drill(10) }, 'unobservable-targets', 'unknown'],
    ];
    for (const [obs, code, status] of cases) {
      const c = backupsCheck(smallTeam, obs, NOW);
      expect({ code: c.code, status: c.status }, JSON.stringify(obs)).toEqual({ code, status });
      expect(c.status).not.toBe('ok');
      if (c.status === 'attention') expect(c.action, code).toBeTruthy();
      expect(c.code).toMatch(/^[a-z][a-z-]*$/);
    }
    expect(backupsCheck(smallTeam, { backup: backup(26), drill: null }, NOW).params).toMatchObject({ ageHours: 26, maxAgeHours: 25 });
    expect(backupsCheck(smallTeam, { backup: backup(27, 26), drill: null }, NOW).params).toMatchObject({ reportAgeHours: 26 });
  });

  it('ADR 1242 D4 — the restore-drill check has its own outcomes, none of them ok', () => {
    const cases: Array<[RecoveryObservations, string, string]> = [
      [{ backup: null, drill: null }, 'none-reported', 'info'],
      [{ backup: backup(30), drill: null }, 'none-reported', 'info'],
      [{ backup: null, drill: drill(10) }, 'fresh', 'info'],
      [{ backup: backup(3), drill: drill(100) }, 'fresh', 'info'],
      [{ backup: backup(3), drill: drill(101) }, 'drill-overdue', 'attention'],
      [{ backup: backup(3), drill: drill(1, 'FAIL') }, 'drill-failed', 'attention'],
      [{ backup: backup(30), drill: drill(200, 'FAIL') }, 'drill-failed', 'attention'],
    ];
    for (const [obs, code, status] of cases) {
      const c = restoreDrillCheck(smallTeam, obs, NOW);
      expect({ code: c.code, status: c.status }, JSON.stringify(obs)).toEqual({ code, status });
      expect(c.status).not.toBe('ok');
      if (c.status === 'attention') expect(c.action, code).toBeTruthy();
    }
    expect(restoreDrillCheck(smallTeam, { backup: null, drill: drill(101) }, NOW).params).toMatchObject({ days: 101, overdueDays: 100, tier: 'small-team', pitr: 'off' });
  });

  it('the 25 hours are the tier\'s newestBackupMaxAgeHours, not a number in the check', () => {
    const wider = { ...smallTeam, targets: { ...smallTeam.targets!, newestBackupMaxAgeHours: 48 } };
    expect(backupsCheck(wider, { backup: backup(30), drill: null }, NOW).code).toBe('reported-fresh');
  });

  it('the evaluation tier has no targets: a report never changes its unobservable check', async () => {
    const storage = await openStorage('memory://');
    await writeRecoveryObservation(storage, { kind: 'backup', newestBackupAt: ago(100), source: 'compose', reportedAt: NOW.toISOString() });
    const r = await buildDataHealthReport({ storage, env: {}, now: () => NOW });
    expect(byId(r, 'backups')).toMatchObject({ code: 'unobservable', status: 'unknown' });
    // ...and there is no drill schedule to check against (ADR 1242 D4).
    expect(r.checks.some((c) => c.id === 'restore-drill')).toBe(false);
  });

  it('a stored report reaches the report through __app_meta, and a corrupt one reads as absent', async () => {
    const storage = await openStorage('memory://');
    const parsed = parseRecoveryObservation({ kind: 'backup', newestBackupAt: ago(26), source: 'gcp' }, NOW);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    await writeRecoveryObservation(storage, parsed.value);
    expect(byId(await buildDataHealthReport({ storage, env: PG, now: () => NOW }), 'backups')).toMatchObject({ code: 'backup-stale', status: 'attention' });
    await storage.setAppMeta('recovery_observation_backup', '{"kind":"backup","newestBackupAt":"yesterday"}');
    expect((await readRecoveryObservations(storage)).backup).toBeNull();
    expect(byId(await buildDataHealthReport({ storage, env: PG, now: () => NOW }), 'backups').code).toBe('unobservable-targets');
  });

  it('the body is closed-world: exactly one of the two shapes', () => {
    const good = [
      { kind: 'backup', newestBackupAt: ago(1), source: 'compose' },
      { kind: 'backup', newestBackupAt: '2026-12-09T05:00:00+01:00', source: 'gcp' },
      { kind: 'drill', at: ago(1), tier: 'small-team', verdict: 'PASS', targetsMet: 'all' },
      { kind: 'drill', at: ago(1), tier: 'evaluation', verdict: 'FAIL', targetsMet: null },
    ];
    for (const b of good) expect(parseRecoveryObservation(b, NOW).ok, JSON.stringify(b)).toBe(true);
    const bad: unknown[] = [
      null, [], 'backup', {},
      { kind: 'backup', newestBackupAt: ago(1), source: 'compose', extra: 1 },
      { kind: 'backup', newestBackupAt: ago(1) },
      { kind: 'backup', newestBackupAt: ago(1), source: 'heroku' },
      { kind: 'backup', newestBackupAt: '2026-12-09', source: 'gcp' },
      { kind: 'backup', newestBackupAt: '2026-12-09T05:00:00', source: 'gcp' },
      { kind: 'backup', newestBackupAt: '2026-13-45T05:00:00Z', source: 'gcp' },
      { kind: 'backup', newestBackupAt: ago(-1), source: 'gcp' },
      { kind: 'drill', at: ago(1), tier: 'small-team', verdict: 'PASS' },
      { kind: 'drill', at: ago(1), tier: 'small-team', verdict: 'PASS', targetsMet: 'all', newestBackupAt: ago(1) },
      { kind: 'drill', at: ago(1), tier: 'prod', verdict: 'PASS', targetsMet: 'all' },
      { kind: 'drill', at: ago(1), tier: 'small-team', verdict: 'pass', targetsMet: 'all' },
      { kind: 'drill', at: ago(1), tier: 'small-team', verdict: 'PASS', targetsMet: 'some' },
      { kind: 'restore', at: ago(1) },
    ];
    for (const b of bad) expect(parseRecoveryObservation(b, NOW).ok, JSON.stringify(b)).toBe(false);
  });
});

describe('ADR 1218 D4 — the recovery-observations route (superadmin, HTTP, cookie session)', () => {
  let server: http.Server;
  let BASE: string;
  let storage: Storage;
  const ROUTE = '/host/openwop-app/data-health/recovery-observations';
  const OPERATOR = 'user:op-1218';
  const CUSTOMER = 't-cust-1218';
  const admin = { authorization: 'Bearer dev-token', 'content-type': 'application/json' };
  const saved: Record<string, string | undefined> = {};
  const ENV_KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_FEATURE_TOGGLES_DEV_OPEN', 'OPENWOP_SUPERADMIN_TENANTS'];
  let tenantOwner = '';
  let operator = '';

  async function login(email: string, tenantId: string): Promise<string> {
    const res = await fetch(`${BASE}/host/openwop-app/test/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, tenantId }) });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) {
      const m = /(__session=[^;]+)/.exec(c); if (m) return m[1]!;
    }
    throw new Error(`login for ${tenantId} set no session cookie (${res.status})`);
  }
  const post = (headers: Record<string, string>, body: unknown) => fetch(`${BASE}${ROUTE}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const recent = () => new Date(Date.now() - 2 * 3600_000).toISOString();

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_FEATURE_TOGGLES_DEV_OPEN;
    process.env.OPENWOP_SUPERADMIN_TENANTS = OPERATOR;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    storage = app.locals.storage as Storage;
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    tenantOwner = await login('owner@acme.test', CUSTOMER);
    operator = await login('op@host.test', OPERATOR);
  });
  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('refuses a non-superadmin tenant owner (403) and an anonymous caller, and stores nothing', async () => {
    const body = { kind: 'backup', newestBackupAt: recent(), source: 'compose' };
    const refused = await post({ cookie: tenantOwner, 'content-type': 'application/json' }, body);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { message?: string }).message).toContain('requires a superadmin principal');
    expect((await post({ 'content-type': 'application/json' }, body)).status).toBe(403);
    expect(await readRecoveryObservations(storage)).toEqual({ backup: null, drill: null });
  });

  it('accepts Bearer dev-token and a superadmin session; stores, audits and shows the report', async () => {
    const body = { kind: 'backup', newestBackupAt: recent(), source: 'gcp' };
    const ok = await post(admin, body);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ kind: 'backup', source: 'gcp', reportedAt: expect.any(String) });
    const asOperator = await post({ cookie: operator, 'content-type': 'application/json' }, { kind: 'drill', at: recent(), tier: 'small-team', verdict: 'FAIL', targetsMet: 'partial' });
    expect(asOperator.status).toBe(200);
    const obs = await readRecoveryObservations(storage);
    expect(obs.backup).toMatchObject({ source: 'gcp' });
    expect(obs.drill).toMatchObject({ verdict: 'FAIL', targetsMet: 'partial' });
    const audit = await storage.listAudit({ actionPrefix: 'data_health.' });
    expect(audit.map((a) => a.action).sort()).toEqual(['data_health.backup_reported', 'data_health.drill_reported']);
    expect(audit.every((a) => a.resource === 'recovery-observations')).toBe(true);
  });

  it('refuses an extra, missing or mistyped field (400), and keeps the last good report', async () => {
    const before = await readRecoveryObservations(storage);
    for (const body of [
      { kind: 'backup', newestBackupAt: recent(), source: 'gcp', extra: 1 },
      { kind: 'drill', at: recent(), tier: 'small-team', verdict: 'PASS', targetsMet: 'all', note: 'hi' },
      { kind: 'backup', newestBackupAt: recent() },
      { kind: 'backup', newestBackupAt: 'yesterday', source: 'gcp' },
      { kind: 'other' },
      [], null,
    ]) {
      const res = await post(admin, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error?: string }).error).toBe('validation_error');
    }
    expect(await readRecoveryObservations(storage)).toEqual(before);
  });
});

describe('ADR 1223 P5 — the lock-fence check reads this process\'s refusals', () => {
  afterEach(() => { __resetTenantOpFenceStats(); });
  it('F1. none is ok; a refusal is info with its count and an action, never attention', async () => {
    const storage = await openStorage('memory://');
    initHostExtPersistence(storage);
    __resetTenantOpFenceStats();
    expect(byId(await buildDataHealthReport({ storage, env: {} }), 'lock-fence')).toMatchObject({ status: 'ok', code: 'none' });
    // The ADR 1173 case 5 pause: another holder takes the lock and its
    // generation between this holder's check and its write; the fence refuses it.
    const rows = new DurableCollection<{ id: string }>('adr1223p5:probe', (r) => r.id);
    const run = withTenantOpLock(storage, 'f:p5', 60_000, async () => {
      const cur = await storage.kvGet('f:p5');
      await storage.kvCompareAndSwap('f:p5', cur, `${Date.now()}:someone-else`);
      const gen = await storage.kvGet('f:p5:generation');
      await storage.kvCompareAndSwap('f:p5:generation', gen, `${Number((gen ?? '0').split(':')[0]) + 1}:thief`);
      await rows.put({ id: 'r' });
    }, { fenced: true });
    await expect(run).rejects.toBeInstanceOf(TenantOpLockLostError);
    const check = byId(await buildDataHealthReport({ storage, env: {} }), 'lock-fence');
    expect(check).toMatchObject({ status: 'info', code: 'refused', params: { refused: 1 } });
    expect(check.action).toMatch(/merge_lock_lost/);
  });
});
