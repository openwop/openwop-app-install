/**
 * Campaign Connectors (ADR 0159) — pure CSV import/validate units (R2 CC-SP-7/8/9),
 * the service dedup + KPI projection (R2 CC-SP-2/7), the import route + KPI over
 * HTTP, and the sync node (ADR 0215 C2 live path, SYNC-1 atomic cooldown claim).
 *
 * Sabotage that turns it red: break quoted-field parsing; skip the future-date /
 * negative / clicks>impressions checks; mis-read decimal-comma locales or zero a garbage
 * metric; stop swapping an over-12 DD/MM date; keep a non-ISO currency; drop the
 * natural-key dedup; claim a known currency with no evidence; import under a tenant
 * other than the caller's; live-sync a CSV-only platform; skip a planned account; claim the cooldown
 * before planning; read the platform after a lost cooldown claim.
 * ADR 1289 (end of file): see the sabotage list above its describe.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { parseCsv, autodetectMapping, mapAndValidate, computeDerived } from '../src/features/campaign-connectors/csvImport.js';
import { importCsv, kpiSummary, __clearPerformance } from '../src/features/campaign-connectors/performanceService.js';
import { nodes as nodePack } from '../../../packs/feature.campaign-connectors.nodes/index.mjs';
import { upsertPixel, removePixel, listConversions } from '../src/features/campaign-connectors/pixelService.js';
import { submissionSink } from '../src/features/forms/submissionSinks.js';
import { leadEventId } from '../src/features/campaign-connectors/leadConversion.js';
import { adClickOf } from '../src/features/forms/publicSubmit.js';
import type { FormDef, Submission } from '../src/features/forms/formsService.js';
import { GOOGLE_TAG_ORIGINS } from '../src/features/campaign-connectors/adTags.js';
import { getConsent, mergeConsentCategories, recordConsent, STRICT_EXPLICIT_OPT_IN } from '../src/features/consent/consentService.js';
import { siteScriptOriginsFor, registerSiteScriptOrigins } from '../src/host/siteScriptOrigins.js';
import { PRERENDER_CSP, prerenderCspWith } from '../src/features/publishing/siteRuntime.js';

describe('csvImport — pure parse + validate + compute', () => {
  it('parses quoted CSV and autodetects the mapping', () => {
    const csv = 'Campaign,Day,Cost,Impr.,Clicks,Conversions\n"Q4, Launch",2026-01-05,100,1000,50,5';
    const { headers, rows } = parseCsv(csv);
    expect(headers).toEqual(['Campaign', 'Day', 'Cost', 'Impr.', 'Clicks', 'Conversions']);
    expect(rows[0][0]).toBe('Q4, Launch'); // comma inside quotes preserved
    const mapping = autodetectMapping(headers);
    expect(mapping.campaignName).toBe('Campaign');
    expect(mapping.spend).toBe('Cost');
    expect(mapping.impressions).toBe('Impr.');
  });

  it('computes derived metrics safely', () => {
    expect(computeDerived({ spend: 100, impressions: 1000, clicks: 50, conversions: 5, revenue: 400 })).toEqual({ ctr: 0.05, cpc: 2, cvr: 0.1, cpa: 20, roas: 4 });
    expect(computeDerived({ spend: 0, impressions: 0, clicks: 0, conversions: 0, revenue: 0 }).roas).toBe(0); // no div-by-zero
  });

  it('validates: future date + negatives rejected, clicks>impressions warned', () => {
    const headers = ['Day', 'Cost', 'Impr.', 'Clicks'];
    const rows = [['2999-01-01', '10', '100', '5'], ['2026-01-01', '-5', '100', '5'], ['2026-01-01', '10', '50', '80']];
    const { records, issues } = mapAndValidate(headers, rows, autodetectMapping(headers), 'google', '2026-06-27');
    expect(records).toHaveLength(1); // only row 3 valid (rows 1+2 are errors)
    expect(records[0]).toMatchObject({ date: '2026-01-01', clicks: 80, impressions: 50 });
    // Each issue is attributed to ITS row (1-based + header).
    expect(issues).toEqual([
      { row: 2, severity: 'error', message: 'Date is in the future.' },
      { row: 3, severity: 'error', message: 'Negative metric value.' },
      { row: 4, severity: 'warning', message: 'Clicks exceed impressions.' },
    ]);
  });

  it('R2 CC-SP-8: garbage metrics are ISSUE rows, and decimal-comma locales parse correctly', () => {
    const headers = ['Day', 'Cost', 'Impr.', 'Clicks'];
    const rows = [
      ['2026-01-01', 'abc', '100', '5'],        // garbage -> issue, never a silent 0
      ['2026-01-02', '1.234,56', '100', '5'],   // EU thousands+decimal: 1234.56
      ['2026-01-03', '1,234.56', '100', '5'],   // US thousands+decimal: 1234.56
      ['2026-01-04', '12,5', '100', '5'],       // lone decimal comma: 12.5
      ['2026-01-05', '1,234', '100', '5'],      // lone grouping comma: 1234
    ];
    const { records, issues } = mapAndValidate(headers, rows, autodetectMapping(headers), 'google', '2026-06-27');
    expect(issues.filter((i) => i.severity === 'error')).toEqual([{ row: 2, severity: 'error', message: 'Unparseable spend value.' }]);
    expect(records).toHaveLength(4);
    // The old parser stripped the comma AFTER the dot survived: "1.234,56" -> 1.234
    // — a ~1000x silent understatement of spend.
    expect(records.map((r) => r.spend)).toEqual([1234.56, 1234.56, 12.5, 1234]);
  });

  it('R2 CC-SP-9: DD/MM over-12 dates auto-swap with a disclosure; ambiguous MM/DD assumption disclosed ONCE', () => {
    const headers = ['Day', 'Cost'];
    const rows = [
      ['25/12/2025', '10'], // unambiguously DD/MM -> 2025-12-25 (old code: "Date is in the future")
      ['03/04/2026', '10'], // ambiguous -> MM/DD assumed (2026-03-04), flagged
      ['04/03/2026', '10'], // ambiguous too
    ];
    const { records, issues } = mapAndValidate(headers, rows, autodetectMapping(headers), 'google', '2026-06-27');
    expect(records).toHaveLength(3);
    expect(records[0]!.date).toBe('2025-12-25');
    expect(records[1]!.date).toBe('2026-03-04');
    expect(records[2]!.date).toBe('2026-04-03');
    expect(issues.filter((i) => /MM\/DD/.test(i.message))).toHaveLength(1); // one summary, not per row
    expect(issues.some((i) => /first component over 12/.test(i.message))).toBe(true);
  });

  it('R2 CC-SP-7: an ISO currency column is captured; junk is dropped, never guessed', () => {
    const headers = ['Day', 'Cost', 'Currency'];
    const rows = [['2026-01-01', '10', 'eur'], ['2026-01-02', '10', 'DOLLARS'], ['2026-01-03', '10', '']];
    const { records } = mapAndValidate(headers, rows, autodetectMapping(headers), 'google', '2026-06-27');
    expect(records[0]!.currency).toBe('EUR');
    expect(records[1]!.currency).toBeUndefined();
    expect(records[2]!.currency).toBeUndefined();
  });
});

describe('performanceService — dedup + KPI', () => {
  beforeEach(async () => { initHostExtPersistence(openSqliteStorage(':memory:')); await __clearPerformance(); });

  it('dedups by platform|campaign|adSet|date on re-import (no double-count)', async () => {
    const csv = 'Platform,Campaign,Ad Set,Day,Cost,Impr.,Clicks,Conversions,Revenue\nGoogle,Q4,Set A,2026-01-05,100,1000,50,5,400';
    const r1 = await importCsv('t1', 'o1', csv);
    expect(r1.imported).toBe(1);
    const r2 = await importCsv('t1', 'o1', csv); // same rows again
    expect(r2.imported).toBe(0);
    expect(r2.deduped).toBe(1);
    const kpi = await kpiSummary('t1', 'o1');
    expect(kpi.recordCount).toBe(1); // not 2
    expect(kpi.totals.spend).toBe(100);
    expect(kpi.totals.roas).toBe(4);
    expect(kpi.byPlatform[0].platform).toBe('google');
  });

  // Campaign Studio INT-01 — a preview checks the file and saves nothing.
  // Sabotage (performanceService.ts): writing under `dryRun` reds the first case; not
  // returning the mapping reds the second.
  it('INT-01: a dry run counts new, replaced and invalid rows, saves nothing, and the import then matches it', async () => {
    const stored = 'Platform,Campaign,Ad Set,Day,Cost,Impr.,Clicks\nGoogle,Q4,Set A,2026-01-05,100,1000,50';
    await importCsv('t-dry', 'o1', stored);
    const file = 'Platform,Campaign,Ad Set,Day,Cost,Impr.,Clicks\nGoogle,Q4,Set A,2026-01-05,120,1100,55\nGoogle,Q4,Set A,2026-01-06,80,900,40\nGoogle,Q4,Set A,not-a-date,10,10,1';
    const dry = await importCsv('t-dry', 'o1', file, { dryRun: true });
    expect([dry.dryRun, dry.imported, dry.deduped, dry.invalid]).toEqual([true, 1, 1, 1]);
    expect(dry.issues.filter((i) => i.severity === 'error')).toHaveLength(1);
    // Nothing moved: still one row, with the stored spend.
    const before = await kpiSummary('t-dry', 'o1');
    expect([before.recordCount, before.totals.spend]).toEqual([1, 100]);
    // The same file for real does what the preview said.
    const real = await importCsv('t-dry', 'o1', file);
    expect([real.imported, real.deduped, real.invalid]).toEqual([dry.imported, dry.deduped, dry.invalid]);
    expect('dryRun' in real || 'mapping' in real || 'headers' in real).toBe(false);
    const after = await kpiSummary('t-dry', 'o1');
    expect([after.recordCount, after.totals.spend]).toEqual([2, 200]);
  });

  it('INT-01: a dry run says which column was read as which field, with and without a preset', async () => {
    const meta = 'Campaign name,Ad set name,Day,Amount spent,Impressions,Link clicks,Results\nSpring,Set 1,2026-02-01,50,500,20,2';
    const dry = await importCsv('t-dry2', 'o1', meta, { dryRun: true, preset: 'meta', defaultPlatform: 'meta' });
    expect(dry.headers).toEqual(['Campaign name', 'Ad set name', 'Day', 'Amount spent', 'Impressions', 'Link clicks', 'Results']);
    expect(dry.mapping).toMatchObject({ campaignName: 'Campaign name', adSet: 'Ad set name', date: 'Day', spend: 'Amount spent', impressions: 'Impressions', clicks: 'Link clicks', conversions: 'Results' });
    expect([dry.imported, dry.invalid]).toEqual([1, 0]);
    expect((await kpiSummary('t-dry2', 'o1')).recordCount).toBe(0);
  });

  it('R2 CC-SP-2/7: record currencies drive the KPI currency; NO evidence anywhere = currencyKnown false', async () => {
    // Currency evidence from the RECORDS' own captured field.
    const withCur = 'Platform,Campaign,Ad Set,Day,Cost,Currency\nGoogle,Q4,Set A,2026-01-05,100,EUR';
    await importCsv('t2', 'o2', withCur);
    const kpiEur = await kpiSummary('t2', 'o2');
    expect(kpiEur.currency).toBe('EUR');
    expect(kpiEur.currencyKnown).toBe(true);
    expect(kpiEur.currencyMixed).not.toBe(true);

    // Records but zero currency evidence: the old code returned USD/not-mixed —
    // an unknown labelled `$` with confidence.
    const noCur = 'Platform,Campaign,Ad Set,Day,Cost\nGoogle,Q4,Set A,2026-01-05,100';
    await importCsv('t3', 'o3', noCur);
    const kpiUnknown = await kpiSummary('t3', 'o3');
    expect(kpiUnknown.currencyKnown).toBe(false);
  });
});

let BASE: string; let server: http.Server; let n = 0;
describe('campaign-connectors — routes + sync node', () => {
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    const d = getToggleDefault('campaign-connectors'); if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  });
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  function client() {
    let cookie = '';
    const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
      const parsed: unknown = await res.json().catch(() => undefined);
      return { status: res.status, body: parsed };
    };
    return { get: (p: string) => call('GET', p), post: (p: string, b?: unknown) => call('POST', p, b) };
  }

  it('imports a CSV and projects KPI over HTTP', async () => {
    const c = client();
    expect((await c.post('/host/openwop-app/test/login', { email: `cc-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const org = await c.post('/host/openwop-app/orgs', { name: 'Acme' });
    const orgBody = org.body;
    if (typeof orgBody !== 'object' || orgBody === null || !('orgId' in orgBody) || typeof orgBody.orgId !== 'string') throw new Error(`org create failed: ${JSON.stringify(org)}`);
    const orgId = orgBody.orgId;
    const csv = 'Platform,Campaign,Day,Cost,Impr.,Clicks,Conversions,Revenue\nMeta,Promo,2026-02-01,200,4000,100,10,1000';
    const imp = await c.post('/host/openwop-app/campaign-connectors/import', { orgId, csv });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body).toMatchObject({ imported: 1, deduped: 0, invalid: 0 });
    const kpi = await c.get(`/host/openwop-app/campaign-connectors/kpi?orgId=${orgId}`);
    expect(kpi.status).toBe(200);
    expect(kpi.body).toMatchObject({ recordCount: 1, totals: { spend: 200, revenue: 1000 }, byPlatform: [{ platform: 'meta', spend: 200 }] });
  });

  // Campaign Studio INT-01 — the route's preview: 200 (nothing was created), nothing saved,
  // and a `dryRun` that is not a boolean is refused rather than guessed.
  // Sabotage (routes.ts): removing the dry-run branch saves the rows (KPI recordCount 1).
  it('INT-01: dryRun over HTTP answers 200 with the preview and saves nothing; a non-boolean is a 400', async () => {
    const c = client();
    expect((await c.post('/host/openwop-app/test/login', { email: `cc-dry-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const org = await c.post('/host/openwop-app/orgs', { name: 'Acme' });
    const orgId = (org.body as { orgId: string }).orgId;
    const csv = 'Platform,Campaign,Day,Cost,Impr.,Clicks\nMeta,Promo,2026-02-01,200,4000,100';
    const dry = await c.post('/host/openwop-app/campaign-connectors/import', { orgId, csv, dryRun: true });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body).toMatchObject({ dryRun: true, imported: 1, deduped: 0, invalid: 0, headers: ['Platform', 'Campaign', 'Day', 'Cost', 'Impr.', 'Clicks'], mapping: { campaignName: 'Campaign', date: 'Day', spend: 'Cost' } });
    expect((await c.get(`/host/openwop-app/campaign-connectors/kpi?orgId=${orgId}`)).body).toMatchObject({ recordCount: 0 });
    for (const dryRun of ['true', 1, null]) {
      const bad = await c.post('/host/openwop-app/campaign-connectors/import', { orgId, csv, dryRun });
      expect([bad.status, (bad.body as { details?: { field?: string } }).details?.field], JSON.stringify(dryRun)).toEqual([400, 'dryRun']);
    }
    expect((await c.get(`/host/openwop-app/campaign-connectors/kpi?orgId=${orgId}`)).body).toMatchObject({ recordCount: 0 });
  });

  // ADR-1304 D1 — the server half of a corrected column match: the preview and the import
  // both read the columns they were told, not the detected ones.
  // Sabotage (performanceService.ts): ignoring `opts.mapping` saves spend 1.
  it('ADR-1304 D1: a corrected match changes the preview and is what gets saved', async () => {
    const c = client();
    expect((await c.post('/host/openwop-app/test/login', { email: `cc-map-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const orgId = ((await c.post('/host/openwop-app/orgs', { name: 'Acme' })).body as { orgId: string }).orgId;
    const csv = 'Campaign,Day,Cost,Media cost\nPromo,2026-02-01,1,200';
    const detected = await c.post('/host/openwop-app/campaign-connectors/import', { orgId, csv, dryRun: true });
    expect(detected.body).toMatchObject({ mapping: { spend: 'Cost' } });
    const mapping = { campaignName: 'Campaign', date: 'Day', spend: 'Media cost' };
    const dry = await c.post('/host/openwop-app/campaign-connectors/import', { orgId, csv, mapping, dryRun: true });
    expect((dry.body as { mapping: unknown }).mapping).toEqual(mapping);
    expect((await c.post('/host/openwop-app/campaign-connectors/import', { orgId, csv, mapping })).status).toBe(201);
    expect((await c.get(`/host/openwop-app/campaign-connectors/kpi?orgId=${orgId}`)).body).toMatchObject({ recordCount: 1, totals: { spend: 200 } });
  });

  // Sabotage (csvImport.ts): dropping the unknown-column check saves the row with spend 0;
  // dropping the numbering reads the first `Cost` whichever one was chosen.
  it('ADR-1304 D1: a match the file cannot satisfy is refused, and a repeated column name can be chosen', async () => {
    const c = client();
    expect((await c.post('/host/openwop-app/test/login', { email: `cc-map2-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const orgId = ((await c.post('/host/openwop-app/orgs', { name: 'Acme' })).body as { orgId: string }).orgId;
    const csv = 'Campaign,Day,Cost,Cost\nPromo,2026-02-01,1,200';
    const send = (mapping: unknown) => c.post('/host/openwop-app/campaign-connectors/import', { orgId, csv, mapping });
    const good = { campaignName: 'Campaign', date: 'Day' };
    for (const bad of ['Cost', ['Cost'], { ...good, spent: 'Cost' }, { ...good, spend: 3 }, { ...good, spend: null }, { ...good, spend: '' }, { ...good, spend: 'Media cost' }]) {
      const r = await send(bad);
      expect([r.status, (r.body as { details?: { field?: string } }).details?.field], JSON.stringify(bad)).toEqual([400, 'mapping']);
    }
    const kpi = async () => (await c.get(`/host/openwop-app/campaign-connectors/kpi?orgId=${orgId}`)).body;
    expect(await kpi()).toMatchObject({ recordCount: 0 });
    const detected = await c.post('/host/openwop-app/campaign-connectors/import', { orgId, csv, dryRun: true });
    expect(detected.body).toMatchObject({ headers: ['Campaign', 'Day', 'Cost', 'Cost (2)'], mapping: { spend: 'Cost' } });
    expect((await send({ ...good, spend: 'Cost (2)' })).status).toBe(201);
    expect(await kpi()).toMatchObject({ recordCount: 1, totals: { spend: 200 } });
  });

  // ADR 0215 (C2) → ADR 0907 D3: the sync node asks the feature surface for a
  // plan, reads each planned account through ctx.ads.getAccountMetrics, and
  // hands the rows back to recordAccountRows. CSV-only platforms stay
  // structured-honest; without ctx.ads the node fails host_capability_missing.
  const PLAN = { platform: 'google', scope: 'dispatched', since: '2026-07-08', until: '2026-07-14', adAccountIds: ['123', '456'], ledger: [{ platformCampaignId: 'pc-1', campaignName: 'Promo' }] };
  it('sync node: plans, reads every planned account, records the rows; connector_not_configured for the rest', async () => {
    const recorded: Array<Record<string, unknown>> = [];
    const features = { 'campaign-connectors': {
      importCsv: async () => ({}), claimSync: async () => ({ blocked: false }),
      planSync: async () => ({ outcome: 'plan', plan: PLAN }),
      recordAccountRows: async (a: Record<string, unknown>) => { recorded.push(a); return { imported: 1, deduped: 0, campaigns: 1 }; },
    } };
    const off = await nodePack['feature.campaign-connectors.nodes.sync']({ features, inputs: { orgId: 'o1', platform: 'pinterest' } });
    expect(off.status).toBe('failed');
    expect(off.error?.code).toBe('connector_not_configured');
    // ADR 0907 D2 — a reader the host has not verified maps to the same typed refusal.
    const unverifiedFeatures = { 'campaign-connectors': { ...features['campaign-connectors'], planSync: async () => ({ outcome: 'not_verified', platform: 'linkedin' }) } };
    const unverified = await nodePack['feature.campaign-connectors.nodes.sync']({ features: unverifiedFeatures, ads: { getAccountMetrics: async () => ({ outcome: 'ok', rows: [] }) }, inputs: { orgId: 'o1', platform: 'linkedin' } });
    expect(unverified.status).toBe('failed');
    expect(unverified.error?.code).toBe('connector_not_configured');
    expect(unverified.error?.message).toMatch(/not been verified/);
    const noCtx = await nodePack['feature.campaign-connectors.nodes.sync']({ features, inputs: { orgId: 'o1', platform: 'google' } });
    expect(noCtx.status).toBe('failed');
    expect(noCtx.error?.code).toBe('host_capability_missing');

    const asked: Array<Record<string, unknown>> = [];
    const row = { date: '2026-07-14', campaignId: 'pc-1', campaignName: 'Promo', impressions: 10, clicks: 2, spend: 3, conversions: 1, revenue: 9 };
    const ads = {
      getAccountMetrics: async (a: Record<string, unknown>) => {
        asked.push(a);
        return a.adAccountId === '456' ? { outcome: 'rate_limited', retryAfterS: 30 } : { outcome: 'ok', platform: 'google', rows: [row], pages: 1, truncated: false };
      },
    };
    const ok = await nodePack['feature.campaign-connectors.nodes.sync']({ features, ads, inputs: { orgId: 'o1', platform: 'google' } });
    expect(ok.status, JSON.stringify(ok)).toBe('success');
    expect(ok.outputs).toMatchObject({ outcome: 'synced', platform: 'google', scope: 'dispatched', since: '2026-07-08', until: '2026-07-14', campaigns: 1, imported: 1, truncated: false,
      failures: [{ adAccountId: '456', reason: 'rate_limited', retryAfterS: 30 }] });
    expect(asked).toEqual([
      { platform: 'google', adAccountId: '123', level: 'campaign', since: '2026-07-08', until: '2026-07-14' },
      { platform: 'google', adAccountId: '456', level: 'campaign', since: '2026-07-08', until: '2026-07-14' },
    ]);
    // ADR 1022 D1 — rows go back tagged by account with the window and scope,
    // never the plan object: the host re-plans and drops unknown accounts.
    // The failed account rides along so the host can record the attempt (D7).
    expect(recorded).toEqual([{ orgId: 'o1', platform: 'google', syncScope: 'dispatched', since: '2026-07-08', until: '2026-07-14',
      batches: [{ adAccountId: '123', rows: [row] }], failures: [{ adAccountId: '456', reason: 'rate_limited', retryAfterS: 30 }] }]);
    expect(ok.outputs?.summary).toBe('Synced 1 row(s) for 1 campaign(s) from 1 of 2 google ad account(s), 2026-07-08 to 2026-07-14. 1 account(s) failed.');

    // ADR 1022 D7 — every account failed ⇒ a typed failure, never success with
    // imported:0. The attempt is still recorded (failures, no batches).
    recorded.length = 0;
    const down = { getAccountMetrics: async () => ({ outcome: 'no_connection' }) };
    const failed = await nodePack['feature.campaign-connectors.nodes.sync']({ features, ads: down, inputs: { orgId: 'o1', platform: 'google' } });
    expect(failed.status).toBe('failed');
    expect(failed.error?.code).toBe('sync_failed');
    expect(failed.error?.message).toMatch(/first: no_connection/);
    expect(recorded).toEqual([{ orgId: 'o1', platform: 'google', syncScope: 'dispatched', since: '2026-07-08', until: '2026-07-14',
      batches: [], failures: [{ adAccountId: '123', reason: 'no_connection' }, { adAccountId: '456', reason: 'no_connection' }] }]);
    // CP71CD-3 — the host re-planned and dropped every batch that answered:
    // nothing landed, so not "synced 0".
    const dropping = { 'campaign-connectors': { ...features['campaign-connectors'], recordAccountRows: async () => ({ imported: 0, deduped: 0, campaigns: 0, droppedBatches: 1 }) } };
    const gone = await nodePack['feature.campaign-connectors.nodes.sync']({ features: dropping, ads, inputs: { orgId: 'o1', platform: 'google' } });
    expect(gone.status).toBe('failed');
    expect(gone.error?.code).toBe('sync_failed');
  });

  // CC-SP-14 + SYNC-1: plan first (a probe never claims), then a lost atomic
  // claim short-circuits to cooldown before any platform read.
  it('sync node: no_dispatches never claims; a blocked claim returns cooldown and never reads', async () => {
    const asked: unknown[] = [];
    let claims = 0;
    const ads = { getAccountMetrics: async (a: unknown) => { asked.push(a); return { outcome: 'ok', rows: [] }; } };
    const empty = { 'campaign-connectors': { importCsv: async () => ({}), claimSync: async () => { claims++; return { blocked: false }; }, planSync: async () => ({ outcome: 'no_dispatches' }), recordAccountRows: async () => ({}) } };
    expect((await nodePack['feature.campaign-connectors.nodes.sync']({ features: empty, ads, inputs: { orgId: 'o1', platform: 'google' } })).outputs).toEqual({ outcome: 'no_dispatches', summary: 'Nothing to sync: no campaign launched from this workspace on google.' });
    expect(claims).toBe(0);
    const blocked = { 'campaign-connectors': { importCsv: async () => ({}), claimSync: async () => ({ blocked: true, retryAtIso: '2026-07-02T00:00:00Z' }), planSync: async () => ({ outcome: 'plan', plan: PLAN }), recordAccountRows: async () => ({}) } };
    const out = await nodePack['feature.campaign-connectors.nodes.sync']({ features: blocked, ads, inputs: { orgId: 'o1', platform: 'google', syncScope: 'account' } });
    expect(out.outputs).toEqual({ outcome: 'cooldown', retryAtIso: '2026-07-02T00:00:00Z', summary: 'Skipped: google was synced recently; next sync after 2026-07-02T00:00:00Z.' });
    expect(asked).toHaveLength(0);
  });
});

// ADR 1289 P1 (PLT-11) — Google consent signals on published pages, the server half.
// D1 `advertising` is strict, visitor-only and never a marketing channel; D2 the banner
// is offered it only where an ad tag runs; D3 the pixel route answers only a consent
// token whose subject said yes; D5 Google's origins enter one site's prerender CSP only
// for an active Google pixel; D6 a Google pixel id must be a Google tag id.
describe('ADR 1289 — Google consent signals', () => {
  let BASE: string; let server: http.Server; let n = 0;

  const setToggle = async (id: string, status: 'on' | 'off'): Promise<void> => {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle default for ${id}`);
    await saveConfig({ ...d, status }, 'test');
  };

    beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    for (const id of ['consent', 'campaign-connectors']) await setToggle(id, 'on');
  });
    afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  interface Res<T> { status: number; body: T }
  function client() {
    let cookie = '';
    const json = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
      return { status: res.status, body: (await res.json()) as T };
    };
    return { get: <T>(p: string) => json<T>('GET', p), post: <T>(p: string, b?: unknown) => json<T>('POST', p, b), patch: <T>(p: string, b?: unknown) => json<T>('PATCH', p, b) };
  }
  interface Pixels { pixels: Array<{ platform: string; pixelId: string }> }

  async function site(): Promise<{ tenantId: string; orgId: string; O: string }> {
    const owner = client();
    const login = await owner.post<{ user?: { tenantId: string } }>('/host/openwop-app/test/login', { email: `gc-${Date.now()}-${n++}@acme.test` });
    const tenantId = login.body.user?.tenantId ?? '';
    const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Consent Signals Co' });
    expect(tenantId).not.toBe('');
    return { tenantId, orgId: org.body.orgId, O: encodeURIComponent(org.body.orgId) };
  }

  /** A visitor's choice through the public consent lane, as the banner sends it. */
  async function choose(O: string, categories: Record<string, boolean>): Promise<string> {
    const r = await client().post<{ subjectToken?: string }>(`/host/openwop-app/public-consent/${O}`, { categories });
    expect(r.status).toBe(201);
    return r.body.subjectToken ?? '';
  }
  const pixelsFor = async (O: string, query: string): Promise<Res<Pixels>> => client().get<Pixels>(`/host/openwop-app/public/${O}/pixels${query}`);

  describe('D1 — advertising is strict and stays separate from marketing email', () => {
    it('is a strict category, and a yes writes no marketing umbrella or channel', async () => {
      expect(STRICT_EXPLICIT_OPT_IN.has('advertising')).toBe(true);
      const { tenantId, O } = await site();
      const token = await choose(O, { analytics: false, advertising: true });
      const subject = (await client().get<{ categories: Record<string, unknown> }>(`/host/openwop-app/public-consent/${O}/${encodeURIComponent(token)}`)).body.categories;
      expect(subject.advertising).toBe(true);
      expect(subject.marketing).toBe(false);
      expect(subject['marketing.email']).toBeUndefined();
      void tenantId;
    });

    it('only the visitor can grant it: an operator write of true is refused, a refusal is allowed', async () => {
      const { tenantId } = await site();
      await expect(recordConsent({ tenantId, subjectKey: 'visitor:op', categories: { necessary: true, analytics: false, marketing: false, advertising: true }, source: 'admin:test' }))
        .rejects.toThrow(/advertising.*only be granted by the visitor/);
      await mergeConsentCategories({ tenantId, subjectKey: 'visitor:op', categories: { advertising: false }, source: 'admin:test' });
      expect((await getConsent(tenantId, 'visitor:op'))?.categories.advertising).toBe(false);
    });
  });

  describe('D2 — the banner is asked about advertising only where an ad tag runs', () => {
    it('posture lists advertising with an active pixel, and not without one, nor with the feature off', async () => {
      const { tenantId, orgId, O } = await site();
      const choices = async (): Promise<unknown> => (await client().get<{ choices?: string[] }>(`/host/openwop-app/public-consent/${O}/posture`)).body.choices ?? [];
      expect(await choices()).not.toContain('advertising');
      await upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'AW-123456789' });
      expect(await choices()).toContain('advertising');
      await upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'AW-123456789', active: false });
      expect(await choices()).not.toContain('advertising');
      await upsertPixel(tenantId, orgId, { platform: 'meta', pixelId: 'px-1' });
      expect(await choices()).toContain('advertising');
      await setToggle('campaign-connectors', 'off');
      try { expect(await choices()).not.toContain('advertising'); } finally { await setToggle('campaign-connectors', 'on'); }
    });
  });

  describe('D3 — the pixel route answers only a consent token that said yes to advertising', () => {
    it('serves the pixels to that visitor and the same empty list to everyone else', async () => {
      const { tenantId, orgId, O } = await site();
      await upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'AW-123456789' });
      const yes = await choose(O, { analytics: false, advertising: true });
      const no = await choose(O, { analytics: true, advertising: false });
      const analyticsOnly = await choose(O, { analytics: true });
      const marketingOnly = await choose(O, { marketing: true });

      const served = await pixelsFor(O, `?ct=${encodeURIComponent(yes)}`);
      expect([served.status, served.body]).toEqual([200, { pixels: [{ platform: 'google', pixelId: 'AW-123456789' }] }]);

      for (const q of [
        '', '?vk=vis-1', `?ct=${encodeURIComponent(no)}`, `?ct=${encodeURIComponent(analyticsOnly)}`,
        `?ct=${encodeURIComponent(marketingOnly)}`, '?ct=not-a-token', `?ct=${'x'.repeat(600)}`,
      ]) {
        const r = await pixelsFor(O, q);
        expect([r.status, r.body], q.slice(0, 40)).toEqual([200, { pixels: [] }]);
      }
    });

    it('a later refusal takes the pixels away again', async () => {
      const { tenantId, orgId, O } = await site();
      await upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'G-ABC123DEF4' });
      const token = await choose(O, { advertising: true });
      expect((await pixelsFor(O, `?ct=${encodeURIComponent(token)}`)).body.pixels).toHaveLength(1);
      const r = await client().post(`/host/openwop-app/public-consent/${O}`, { categories: { advertising: false }, subjectToken: token });
      expect(r.status).toBe(201);
      expect((await pixelsFor(O, `?ct=${encodeURIComponent(token)}`)).body.pixels).toEqual([]);
    });

    it("a token from another workspace's site is refused", async () => {
      const a = await site();
      const b = await site();
      await upsertPixel(b.tenantId, b.orgId, { platform: 'google', pixelId: 'AW-123456789' });
      const foreign = await choose(a.O, { advertising: true });
      expect((await pixelsFor(b.O, `?ct=${encodeURIComponent(foreign)}`)).body.pixels).toEqual([]);
    });
  });

  describe('D5 — Google origins in the CSP only for a site running a Google tag', () => {
    it('adds the fixed Google origins for an active Google pixel, nothing for Meta, nothing with the feature off', async () => {
      const { tenantId, orgId } = await site();
      expect(await siteScriptOriginsFor(tenantId, orgId)).toEqual({ script: [], connect: [] });
      await upsertPixel(tenantId, orgId, { platform: 'meta', pixelId: 'px-1' });
      expect(await siteScriptOriginsFor(tenantId, orgId)).toEqual({ script: [], connect: [] });
      await upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'AW-123456789' });
      expect(await siteScriptOriginsFor(tenantId, orgId)).toEqual({ script: [...GOOGLE_TAG_ORIGINS.script], connect: [...GOOGLE_TAG_ORIGINS.connect] });
      await setToggle('campaign-connectors', 'off');
      try { expect(await siteScriptOriginsFor(tenantId, orgId)).toEqual({ script: [], connect: [] }); } finally { await setToggle('campaign-connectors', 'on'); }
      await removePixel(tenantId, orgId, 'google');
      expect(await siteScriptOriginsFor(tenantId, orgId)).toEqual({ script: [], connect: [] });
    });

    it('keeps the base policy byte-for-byte with no origins, and adds them only to script-src and connect-src', () => {
      expect(prerenderCspWith({ script: [], connect: [] })).toBe(PRERENDER_CSP);
      const csp = prerenderCspWith({ script: ['https://www.googletagmanager.com'], connect: ['https://*.google-analytics.com'] });
      const dir = (name: string): string => csp.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';
      expect(dir('script-src')).toBe("script-src 'self' https://www.googletagmanager.com");
      expect(dir('connect-src')).toBe("connect-src 'self' https://*.google-analytics.com");
      expect(csp.replace(" https://www.googletagmanager.com", '').replace(' https://*.google-analytics.com', '')).toBe(PRERENDER_CSP);
    });

    it('refuses a provider that answers anything but https origins', async () => {
      const { tenantId, orgId } = await site();
      registerSiteScriptOrigins('test:bad', async () => ({ script: ["'unsafe-inline'"], connect: [] }));
      registerSiteScriptOrigins('test:path', async () => ({ script: ['https://evil.example/x.js'], connect: [] }));
      registerSiteScriptOrigins('test:throws', async () => { throw new Error('boom'); });
      try {
        expect(await siteScriptOriginsFor(tenantId, orgId)).toEqual({ script: [], connect: [] });
      } finally {
        for (const name of ['test:bad', 'test:path', 'test:throws']) registerSiteScriptOrigins(name, async () => null);
      }
    });
  });

  describe('D6 — a Google pixel id must be a Google tag id', () => {
    it('accepts AW-, G-, GT- and DC- ids and refuses anything else', async () => {
      const { tenantId, orgId } = await site();
      for (const id of ['AW-123456789', 'G-ABC123DEF4', 'GT-ABCDE12', 'DC-1234567']) {
        await expect(upsertPixel(tenantId, orgId, { platform: 'google', pixelId: id })).resolves.toMatchObject({ pixelId: id });
      }
      for (const id of ['gg-1', 'UA-1234-5', 'AW-1', 'AW-123"><script>', 'javascript:alert(1)']) {
        await expect(upsertPixel(tenantId, orgId, { platform: 'google', pixelId: id }), id).rejects.toThrow(/Google tag id/);
      }
      await expect(upsertPixel(tenantId, orgId, { platform: 'meta', pixelId: 'px-anything' })).resolves.toMatchObject({ pixelId: 'px-anything' });
    });
  });

  describe('D8 — a consented form lead queues one server conversion', () => {
    const lead = () => submissionSink('campaign-connectors-lead')!;
    const formOf = (tenantId: string, orgId: string): FormDef => ({
      formId: 'form:lead', tenantId, orgId, title: 'Talk to sales', status: 'published', createToContact: false,
      fields: [{ key: 'work_email', label: 'Work email', type: 'email', required: true }], createdBy: 'test', createdAt: 'x', updatedAt: 'x',
    } as unknown as FormDef);
    const submissionOf = (tenantId: string, orgId: string, submissionId: string): Submission => ({
      submissionId, tenantId, orgId, formId: 'form:lead', values: { work_email: 'Buyer@Acme.Test' }, meta: { referrer: 'https://acme.test/demo' }, createdAt: 'x',
    } as unknown as Submission);
    const seen = (tokenSubject: string) => ({ visitorConsent: { tokenSubject, region: null } });

    it('queues a lead keyed by the submission, under the consent subject, with the email hashed; a repeat is one row', async () => {
      const { tenantId, orgId } = await site();
      await upsertPixel(tenantId, orgId, { platform: 'meta', pixelId: 'px-lead' });
      await recordConsent({ tenantId, subjectKey: 'visitor:yes', categories: { advertising: true }, source: `public:${orgId}` });
      const form = formOf(tenantId, orgId);
      for (let i = 0; i < 2; i++) await lead().onSubmission(form, submissionOf(tenantId, orgId, 'sub-1'), seen('visitor:yes'));
      const rows = await listConversions(tenantId, orgId);
      expect(rows.map((r) => [r.eventId, r.eventName, r.visitor, r.pageUrl])).toEqual([['form:sub-1', 'lead', 'visitor:yes', 'https://acme.test/demo']]);
      expect(rows[0]!.emailHash).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(rows[0]).toLowerCase()).not.toContain('buyer@'); // the address never persists
    });

    it('queues nothing without a verified subject, without an advertising yes, without an active pixel, or with the feature off', async () => {
      const { tenantId, orgId } = await site();
      const form = formOf(tenantId, orgId);
      await recordConsent({ tenantId, subjectKey: 'visitor:yes', categories: { advertising: true }, source: `public:${orgId}` });
      await recordConsent({ tenantId, subjectKey: 'visitor:marketing', categories: { marketing: true }, source: `public:${orgId}` });
      // no pixel yet
      await lead().onSubmission(form, submissionOf(tenantId, orgId, 'no-pixel'), seen('visitor:yes'));
      await upsertPixel(tenantId, orgId, { platform: 'meta', pixelId: 'px-lead' });
      await lead().onSubmission(form, submissionOf(tenantId, orgId, 'no-capture'));
      await lead().onSubmission(form, submissionOf(tenantId, orgId, 'refused-token'), { visitorConsent: null });
      await lead().onSubmission(form, submissionOf(tenantId, orgId, 'marketing-only'), seen('visitor:marketing'));
      await lead().onSubmission(form, submissionOf(tenantId, orgId, 'never-asked'), seen('visitor:unknown'));
      await setToggle('campaign-connectors', 'off');
      try {
        await lead().onSubmission(form, submissionOf(tenantId, orgId, 'feature-off'), seen('visitor:yes'));
      } finally { await setToggle('campaign-connectors', 'on'); }
      expect(await listConversions(tenantId, orgId)).toEqual([]);
    });
  });

  describe('D10 — a Google Ads tag can carry the lead conversion label the page needs', () => {
    it('is saved only for an AW- tag in Google\'s shape, kept when absent, cleared by null, and served to a consented visitor', async () => {
      const { tenantId, orgId, O } = await site();
      await upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'AW-123456789', leadConversionLabel: 'AbC-D_efG12' });
      await upsertPixel(tenantId, orgId, { platform: 'meta', pixelId: 'px-1' });
      await expect(upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'AW-123456789', leadConversionLabel: 'has space' })).rejects.toThrow(/part after the slash/);
      await expect(upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'G-ABC123DEF4', leadConversionLabel: 'AbC-D_efG12' })).rejects.toThrow(/Google Ads tag id/);
      const yes = await choose(O, { analytics: false, advertising: true });
      expect((await pixelsFor(O, `?ct=${encodeURIComponent(yes)}`)).body.pixels).toEqual(expect.arrayContaining([
        { platform: 'google', pixelId: 'AW-123456789', leadConversionLabel: 'AbC-D_efG12' }, { platform: 'meta', pixelId: 'px-1' },
      ]));
      expect((await upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'AW-123456789' })).leadConversionLabel, 'absent keeps it').toBe('AbC-D_efG12');
      expect((await upsertPixel(tenantId, orgId, { platform: 'google', pixelId: 'AW-123456789', leadConversionLabel: null })).leadConversionLabel).toBeUndefined();
      expect(leadEventId('sub:abc'), 'the id the thank-you page names').toBe('form:sub:abc');
    });
  });

  describe('D9 — a lead carries the ad click the visitor arrived with, only under an advertising yes', () => {
    it('keeps only the shapes a platform issues, and a Meta click inside its 90 days', () => {
      const now = 1_800_000_000_000;
      expect(adClickOf({ gclid: 'Cj0KCQ-abc_1', gbraid: 'b.1', wbraid: 'w~1', fbclid: 'IwAR1', fbclidAt: now - 1000 }, now))
        .toEqual({ gclid: 'Cj0KCQ-abc_1', gbraid: 'b.1', wbraid: 'w~1', fbclid: 'IwAR1', fbclidAt: now - 1000 });
      expect(adClickOf({ gclid: 'has space', gbraid: '<script>', wbraid: 'x'.repeat(257) }, now)).toBeUndefined();
      expect(adClickOf({ fbclid: 'IwAR1' }, now), 'no click time: Meta cannot use it').toBeUndefined();
      expect(adClickOf({ fbclid: 'IwAR1', fbclidAt: now + 60_000 }, now), 'a future click').toBeUndefined();
      expect(adClickOf({ fbclid: 'IwAR1', fbclidAt: now - 91 * 86_400_000 }, now), 'older than 90 days').toBeUndefined();
      expect(adClickOf('gclid=abc', now)).toBeUndefined();
    });

    it('a public submit with a verified advertising yes queues the lead with its gclid and fbc; without a token the click is dropped', async () => {
      const owner = client();
      const login = await owner.post<{ user?: { tenantId: string } }>('/host/openwop-app/test/login', { email: `ac-${Date.now()}-${n++}@acme.test` });
      const tenantId = login.body.user?.tenantId ?? '';
      const orgId = (await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Ad Click Co' })).body.orgId;
      await setToggle('forms', 'on');
      const formId = (await owner.post<{ formId?: string }>(`/host/openwop-app/forms/orgs/${orgId}/forms`, {
        title: 'Talk to sales', fields: [{ key: 'email', label: 'Email', type: 'email', required: true }],
      })).body.formId ?? '';
      expect(formId).not.toBe('');
      expect((await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${formId}/status`, { status: 'published' })).status).toBe(200);
      await upsertPixel(tenantId, orgId, { platform: 'meta', pixelId: 'px-click' });
      const yes = await choose(encodeURIComponent(orgId), { analytics: false, advertising: true });
      const fbclidAt = Date.now() - 5_000;
      const adClick = { gclid: 'Cj0KCQ-click_1', fbclid: 'IwAR-click', fbclidAt };
      const submit = (email: string, extra: Record<string, unknown>) =>
        client().post<{ submissionId?: string }>(`/host/openwop-app/public-forms/${formId}/submit`, { values: { email }, adClick, ...extra });

      const sent = await submit('lead-1@acme.test', { consentToken: yes });
      expect(sent.status).toBe(201);
      await submit('lead-2@acme.test', {});
      await submit('lead-3@acme.test', { consentToken: 'not-a-token' });
      const rows = await listConversions(tenantId, orgId);
      expect(rows.map((r) => [r.eventId, r.gclid, r.fbc])).toEqual([[`form:${sent.body.submissionId}`, 'Cj0KCQ-click_1', `fb.1.${fbclidAt}.IwAR-click`]]);
    });

    it('the lead sink sends the click it is handed, and still nothing without the advertising yes', async () => {
      const { tenantId, orgId } = await site();
      await upsertPixel(tenantId, orgId, { platform: 'meta', pixelId: 'px-click' });
      await recordConsent({ tenantId, subjectKey: 'visitor:ads', categories: { advertising: true }, source: `public:${orgId}` });
      await recordConsent({ tenantId, subjectKey: 'visitor:no', categories: { advertising: false }, source: `public:${orgId}` });
      const lead = submissionSink('campaign-connectors-lead')!;
      const form = { formId: 'form:c', tenantId, orgId, fields: [] } as unknown as FormDef;
      const sub = (id: string) => ({ submissionId: id, tenantId, orgId, formId: 'form:c', values: {}, meta: {} } as unknown as Submission);
      await lead.onSubmission(form, sub('s-yes'), { visitorConsent: { tokenSubject: 'visitor:ads', region: null }, adClick: { gbraid: 'gb-1' } });
      await lead.onSubmission(form, sub('s-no'), { visitorConsent: { tokenSubject: 'visitor:no', region: null }, adClick: { gbraid: 'gb-2' } });
      expect((await listConversions(tenantId, orgId)).map((r) => [r.eventId, r.gbraid])).toEqual([['form:s-yes', 'gb-1']]);
    });
  });
});
