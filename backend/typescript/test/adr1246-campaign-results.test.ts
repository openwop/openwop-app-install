/**
 * ADR 1246 D2 — the Measure step's ONE results read, over a keyed section
 * registry, with ONE aggregation.
 *
 * Real app (memory storage, cookie sessions), real HTTP.
 *
 *   Base.     With campaign-connectors on and campaign-intel off, the read returns
 *             this campaign's performance totals (another campaign's rows are not
 *             in them, and an unreported conversion is not counted as 0) and the
 *             intel sections as `unavailable`, never as empty results.
 *   Intel.    With campaign-intel on, its sections come back `ok`.
 *   Parity.   campaign-intel's funnel equals the KPI summary's per-platform sums
 *             on the same records (the one aggregation, D2.5).
 *   Failure.  A section that throws or runs past its bound is `failed` alone; the
 *             other sections still answer.
 *   Scope.    404 for an unknown campaign and with campaign-orchestration off.
 *   Experiment (P7). The suggested experiment comes from the experiments engine
 *             and the campaign's own funnels: `unavailable` with experiments or
 *             funnels off; `none` with no funnel or none published; `suggest`
 *             names the first step of the published funnel; an experiment already
 *             set up on one of its steps is `active`, never a second suggestion;
 *             another campaign's funnel is never read.
 *
 * Red when (sabotage-witnessed in the PR): `funnelByPlatform` goes back to a
 * private loop that sums differently from `summarizePerformance`.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { kpiSummary, listRecords, persistRecords } from '../src/features/campaign-connectors/performanceService.js';
import type { ParsedRow } from '../src/features/campaign-connectors/csvImport.js';
import { funnelByPlatform } from '../src/features/campaign-intel/budgetPlanner.js';
import { campaignResultsSectionKeys, readCampaignResults, registerCampaignResultsSection } from '../src/host/campaignResults.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';
import { createFunnel, publishFunnel } from '../src/features/funnels/funnelsService.js';
import { createDraft } from '../src/features/experiments/experimentsService.js';

declare module '../src/host/campaignResults.js' {
  interface CampaignResultsSectionMap {
    testBoom: { never: true };
    testSlow: { never: true };
  }
}

let BASE: string;
let server: http.Server;
let TENANT: string;
let adminCookie: string;
let adminUser: string;
let orgA: string;
let n = 0;

const ORCH = '/host/openwop-app/campaign-orchestration';

function cookieFor(userId: string, personalTenant: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}

type Section = { status: 'ok'; data: Record<string, unknown> } | { status: 'unavailable'; reason: string } | { status: 'failed'; error: string };
type ResultsBody = { campaignId: string; sections: Record<string, Section> };

async function results(campaignId: string): Promise<{ status: number; body: ResultsBody }> {
  const res = await fetch(`${BASE}${ORCH}/campaigns/${campaignId}/results`, { headers: { cookie: adminCookie } });
  const raw = await res.text();
  return { status: res.status, body: (raw ? JSON.parse(raw) : undefined) as ResultsBody };
}

async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}

async function campaignIn(orgId: string): Promise<MarketingCampaign> {
  const brief = await createBrief(TENANT, orgId, adminUser, {
    name: `Refill ${n++}`, productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
  });
  return (await ensureDraftCampaign(TENANT, brief, adminUser)).campaign;
}

const row = (p: Partial<ParsedRow> & Pick<ParsedRow, 'platform' | 'date'>): ParsedRow => ({
  campaignName: 'Refill', adSet: 'all', spend: 0, impressions: 0, clicks: 0, conversions: 0, revenue: 0,
  ctr: 0, cpc: 0, cvr: 0, cpa: 0, roas: 0, ...p,
});

const okData = (s: Section | undefined): Record<string, unknown> => {
  expect(s?.status, JSON.stringify(s)).toBe('ok');
  return (s as { data: Record<string, unknown> }).data;
};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await setToggle('campaign-orchestration', true);
  await setToggle('campaign-brief', true);
  await setToggle('campaign-connectors', true);
  await setToggle('campaign-intel', false);
  const ws = await createWorkspace({ name: 'Results Agency', ownerSubject: 'oidc:1246-owner' });
  TENANT = ws.tenantId;
  const admin = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:1246-admin', source: 'oidc' });
  adminUser = admin.userId;
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: admin.userId, displayName: 'Admin', roles: ['admin'] });
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  await createMember({ tenantId: TENANT, orgId: orgA, subject: admin.userId, displayName: 'Admin', roles: ['editor'] });
  adminCookie = cookieFor(admin.userId, 'ws:home-1246-admin');
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

describe('ADR 1246 D2 — the campaign results read', () => {
  it('base layer: this campaign\'s totals only; intel sections unavailable while intel is off', async () => {
    const mine = await campaignIn(orgA);
    const other = await campaignIn(orgA);
    await persistRecords(TENANT, orgA, [
      row({ platform: 'meta', date: '2026-12-01', spend: 100, impressions: 1000, clicks: 50, conversions: 5, revenue: 400 }),
      row({ platform: 'meta', date: '2026-12-02', spend: 50, impressions: 500, clicks: 20, conversions: 2, revenue: 100 }),
      // TikTok cannot report revenue or conversions here: unreported, not zero.
      row({ platform: 'tiktok', date: '2026-12-01', spend: 30, impressions: 900, clicks: 30, conversions: null, revenue: null }),
    ], 'csv', mine.id);
    await persistRecords(TENANT, orgA, [
      row({ platform: 'meta', campaignName: 'Other', date: '2026-12-01', spend: 999, impressions: 9999, clicks: 99, conversions: 9, revenue: 9 }),
    ], 'csv', other.id);

    const { status, body } = await results(mine.id);
    expect(status).toBe(200);
    expect(body.campaignId).toBe(mine.id);

    const perf = okData(body.sections.performance) as { totals: { spend: number; conversions: number; revenue: number; roas: number }; recordCount: number; unreported?: { conversions: number; revenue: number } };
    expect(perf.recordCount, 'the other campaign\'s row is not counted').toBe(3);
    expect(perf.totals.spend).toBe(180);
    expect(perf.totals.conversions).toBe(7);
    expect(perf.totals.revenue).toBe(500);
    expect(perf.totals.roas, 'ROAS divides by the spend of rows that reported revenue').toBeCloseTo(500 / 150, 3);
    expect(perf.unreported).toEqual({ conversions: 1, revenue: 1 });

    const tracking = okData(body.sections.tracking) as { scope: string };
    expect(tracking.scope, 'tracking is labelled as an org-level fact').toBe('org');

    for (const key of ['pacing', 'anomalies', 'reallocations', 'funnel']) {
      expect(body.sections[key], key).toEqual({ status: 'unavailable', reason: 'feature_off' });
    }
  });

  it('intel layer: with campaign-intel on, its sections answer for this campaign', async () => {
    const mine = await campaignIn(orgA);
    await persistRecords(TENANT, orgA, [
      row({ platform: 'google', campaignName: 'Intel', date: '2026-12-03', spend: 40, impressions: 400, clicks: 10, conversions: 1, revenue: 80 }),
    ], 'csv', mine.id);
    await setToggle('campaign-intel', true);
    try {
      const { status, body } = await results(mine.id);
      expect(status).toBe(200);
      const funnel = okData(body.sections.funnel) as { funnel: Array<{ platform: string; impressions: number }> };
      expect(funnel.funnel).toEqual([{ platform: 'google', impressions: 400, clicks: 10, conversions: 1, conversionsReported: true }]);
      expect(okData(body.sections.anomalies)).toEqual({ anomalies: [] });
      expect(okData(body.sections.reallocations)).toEqual({ plans: [] });
      const pacing = okData(body.sections.pacing) as { row: unknown };
      expect(pacing.row, 'a campaign with no budget plan has no pacing row').toBeNull();
    } finally {
      await setToggle('campaign-intel', false);
    }
  });

  it('404s for an unknown campaign, and when campaign-orchestration is off', async () => {
    expect((await results('nope')).status).toBe(404);
    const mine = await campaignIn(orgA);
    await setToggle('campaign-orchestration', false);
    try {
      expect((await results(mine.id)).status).toBe(404);
    } finally {
      await setToggle('campaign-orchestration', true);
    }
  });
});

describe('ADR 1246 D8 / P7 — the suggested experiment', () => {
  async function publishedPage(): Promise<string> {
    const page = await createPage({ tenantId: TENANT, orgId: orgA, title: `Landing ${n++}`, createdBy: adminUser, sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
    await transitionPage(TENANT, orgA, page.pageId, 'publish', adminUser);
    return page.pageId;
  }
  async function funnelFor(campaignId: string, publish: boolean): Promise<{ funnelId: string; steps: string[] }> {
    const pageId = await publishedPage();
    const f = await createFunnel({ tenantId: TENANT, orgId: orgA, createdBy: adminUser, name: `F ${n++}`, campaignId,
      steps: [{ stepId: 'land', kind: 'landing', pageId }, { stepId: 'buy', kind: 'sales', pageId }] });
    if (publish) await publishFunnel(TENANT, orgA, f.funnelId, { direct: true });
    return { funnelId: f.funnelId, steps: f.steps.map((s) => s.stepId) };
  }

  it('unavailable while experiments or funnels is off; none, then suggest, then active as the records change', async () => {
    const mine = await campaignIn(orgA);
    await setToggle('experiments', false);
    await setToggle('funnels', true);
    try {
      expect((await results(mine.id)).body.sections.experiment).toEqual({ status: 'unavailable', reason: 'feature_off' });
      await setToggle('experiments', true);
      await setToggle('funnels', false);
      expect((await results(mine.id)).body.sections.experiment, 'funnels off: the section does not read funnels').toEqual({ status: 'unavailable', reason: 'feature_off' });
      await setToggle('funnels', true);

      expect(okData((await results(mine.id)).body.sections.experiment)).toEqual({ state: 'none', reason: 'no_funnel' });
      // Another campaign's published funnel is not this campaign's landing page.
      await funnelFor((await campaignIn(orgA)).id, true);
      expect(okData((await results(mine.id)).body.sections.experiment)).toEqual({ state: 'none', reason: 'no_funnel' });

      const draft = await funnelFor(mine.id, false);
      expect(okData((await results(mine.id)).body.sections.experiment)).toEqual({ state: 'none', reason: 'not_published' });

      await publishFunnel(TENANT, orgA, draft.funnelId, { direct: true });
      const suggested = okData((await results(mine.id)).body.sections.experiment) as { state: string; target: { ref: string; stepId: string; stepKind: string } };
      expect(suggested.state).toBe('suggest');
      expect(suggested.target).toMatchObject({ ref: `${draft.funnelId}:land`, stepId: 'land', stepKind: 'landing' });

      const variant = await publishedPage();
      const exp = await createDraft(TENANT, orgA, adminUser, {
        name: 'Second headline', surface: { kind: 'funnel.step', ref: `${draft.funnelId}:buy` },
        arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: variant, weight: 50 }],
      });
      const active = okData((await results(mine.id)).body.sections.experiment);
      expect(active).toEqual({
        state: 'active', target: expect.objectContaining({ ref: `${draft.funnelId}:buy` }),
        experiment: { experimentId: exp.experimentId, name: 'Second headline', status: 'draft' },
      });
    } finally {
      await setToggle('experiments', false);
      await setToggle('funnels', false);
    }
  });
});

describe('ADR 1246 D2.5 — one aggregation', () => {
  it("campaign-intel's funnel equals the KPI summary's per-platform sums on the same records", async () => {
    const mine = await campaignIn(orgA);
    await persistRecords(TENANT, orgA, [
      row({ platform: 'meta', campaignName: 'Parity', date: '2026-12-05', spend: 10, impressions: 300, clicks: 12, conversions: 3, revenue: 30 }),
      row({ platform: 'meta', campaignName: 'Parity', date: '2026-12-06', spend: 20, impressions: 200, clicks: 8, conversions: null, revenue: null }),
      row({ platform: 'tiktok', campaignName: 'Parity', date: '2026-12-05', spend: 5, impressions: 700, clicks: 4, conversions: null, revenue: null }),
      row({ platform: 'google', campaignName: 'Parity', date: '2026-12-05', spend: 9, impressions: 90, clicks: 9, conversions: 0, revenue: 0 }),
    ], 'csv', mine.id);

    const records = await listRecords(TENANT, orgA, mine.id);
    expect(records).toHaveLength(4);
    const kpi = await kpiSummary(TENANT, orgA, mine.id);
    // ANL-17 — the funnel's "reported" flag agrees with the summary's count too.
    const fromKpi = Object.fromEntries(kpi.byPlatform.map((p) => [p.platform, { impressions: p.impressions, clicks: p.clicks, conversions: p.conversions, conversionsReported: (p.reportedConversionRecordCount ?? 0) > 0 }]));
    const fromFunnel = Object.fromEntries(funnelByPlatform(records).map(({ platform, ...v }) => [platform, v]));
    expect(fromFunnel).toEqual(fromKpi);
    // And the numbers are the honest ones, not merely equal to each other.
    expect(fromFunnel.meta).toEqual({ impressions: 500, clicks: 20, conversions: 3, conversionsReported: true });
    expect(fromFunnel.tiktok, 'no tiktok row reports conversions').toEqual({ impressions: 700, clicks: 4, conversions: 0, conversionsReported: false });
    expect(fromFunnel.google, 'a reported 0 is reported').toMatchObject({ conversions: 0, conversionsReported: true });
  });
});

describe('ADR 1246 D2.2 — a section fails alone', () => {
  it('a throwing and a slow section are `failed`; the others still answer', async () => {
    const mine = await campaignIn(orgA);
    registerCampaignResultsSection('testBoom', { featureId: 'campaign-connectors', read: async () => { throw new Error('boom'); } });
    registerCampaignResultsSection('testSlow', { featureId: 'campaign-connectors', read: () => new Promise(() => { /* never settles */ }) });
    expect(campaignResultsSectionKeys()).toEqual(expect.arrayContaining(['performance', 'tracking', 'testBoom', 'testSlow']));

    const on = async (): Promise<boolean> => true;
    const out = await readCampaignResults({ tenantId: TENANT, orgId: orgA, campaignId: mine.id }, on, { timeoutMs: 200 });
    expect(out.testBoom).toEqual({ status: 'failed', error: 'read_failed' });
    expect(out.testSlow).toEqual({ status: 'failed', error: 'timeout' });
    expect(out.performance?.status).toBe('ok');

    // A toggle read that itself fails is `failed`, never a guess either way.
    const broken = async (): Promise<boolean> => { throw new Error('toggle store down'); };
    const out2 = await readCampaignResults({ tenantId: TENANT, orgId: orgA, campaignId: mine.id }, broken, { timeoutMs: 200 });
    expect(out2.performance).toEqual({ status: 'failed', error: 'read_failed' });
  });
});
