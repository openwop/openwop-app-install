/**
 * Campaign Intelligence (ADR 0160) — pure budget optimizer + forecaster units,
 * the budget/forecast routes over the performance store, the nodes, and the
 * Campaign Intelligence Analyst agent.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { loadAgentsFromManifest } from '../src/packs/agentLoader.js';
import { optimizeBudget, forecastCampaigns, forecastRange, recommendCampaigns } from '../src/features/campaign-intel/intelligence.js';
import { forecastOutcomes, type Prediction } from '../src/features/campaign-intel/predictions.js';
import { landingByCampaign } from '../src/features/campaign-intel/attribution.js';
import type { AnalyticsEvent } from '../src/features/analytics/analyticsService.js';
import type { TouchPath } from '../src/features/campaign-intel/touchPaths.js';
import { nodes as nodePack } from '../../../packs/feature.campaign-intel.nodes/index.mjs';
import type { CampaignPerformanceRecord } from '../src/features/campaign-connectors/types.js';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

function rec(o: Partial<CampaignPerformanceRecord>): CampaignPerformanceRecord {
  return { id: 'r', tenantId: 't', orgId: 'o', platform: 'google', campaignName: 'C', adSet: '', date: '2026-01-01', spend: 0, impressions: 0, clicks: 0, conversions: 0, revenue: 0, ctr: 0, cpc: 0, cvr: 0, cpa: 0, roas: 0, source: 'csv', createdAt: 'now', ...o } as CampaignPerformanceRecord;
}

describe('intelligence — budget optimizer (pure)', () => {
  it('shifts budget from low-ROAS to high-ROAS platform', () => {
    const records = [
      rec({ platform: 'meta', spend: 1000, revenue: 1500 }),    // ROAS 1.5
      rec({ platform: 'google', spend: 1000, revenue: 4000 }),  // ROAS 4.0
    ];
    const r = optimizeBudget(records, { maxShiftPct: 0.2 });
    expect(r.reallocations).toHaveLength(2);
    const meta = r.reallocations.find((x) => x.platform === 'meta')!;
    const google = r.reallocations.find((x) => x.platform === 'google')!;
    // shift = min(20% of 2000, 1000) = 400; gain = 400 x (4.0 - 1.5).
    expect(meta.changeAmount).toBe(-400); // trimmed
    expect(google.changeAmount).toBe(400); // scaled
    expect(r.projectedRoasGain).toBe(1000);
    // R2 CI-SP-3 — the structured note the FE localizes (the prose mirror no
    // longer mints a '$').
    expect(r.noteCode).toBe('shift');
    expect(r.noteParams).toMatchObject({ from: 'meta', to: 'google' });
    expect(r.noteParams!.shift).toBe(400);
    expect(r.note).not.toContain('$');
  });

  it('no reallocation when a single platform dominates', () => {
    const r = optimizeBudget([rec({ platform: 'google', spend: 1000, revenue: 4000 })]);
    expect(r.reallocations).toHaveLength(0);
    expect(r.noteCode).toBe('not_enough_platforms');
  });
});

describe('intelligence — forecaster (pure)', () => {
  it('detects creative fatigue when CTR declines in the second half', () => {
    const records = [
      rec({ date: '2026-01-01', impressions: 1000, clicks: 100 }), // CTR .10
      rec({ date: '2026-01-02', impressions: 1000, clicks: 90 }),  // .09
      rec({ date: '2026-01-03', impressions: 1000, clicks: 40 }),  // .04
      rec({ date: '2026-01-04', impressions: 1000, clicks: 30 }),  // .03
    ];
    const [f] = forecastCampaigns(records);
    expect(f.creativeFatigue.detected).toBe(true);
    // impression-weighted halves: (.10+.09)/2 = .095 vs (.04+.03)/2 = .035.
    expect(f.creativeFatigue.dropPercent).toBe(63.16);
  });

  it('R2 CI-SP-6: a multi-ad-set campaign projects per DAY, not per record', () => {
    // A record is one day of ONE AD-SET. Two ad-sets over four days = eight
    // records; dividing by record count halved the daily run-rate and
    // projected HALF of truth. Aggregate per date first.
    const records = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'].flatMap((date) => [
      rec({ date, adSet: 'a', spend: 60, conversions: 3, impressions: 1000, clicks: 50 }),
      rec({ date, adSet: 'b', spend: 40, conversions: 2, impressions: 1000, clicks: 50 }),
    ]);
    const [f] = forecastCampaigns(records, { horizonDays: 30 });
    // 100/day x 30 = 3000 (the per-record math said 50/day -> 1500).
    expect(f.projection.projectedSpend).toBe(3000);
    expect(f.projection.projectedConversions).toBe(150);
    // Flat CTR across halves - no fatigue false-positive from ad-set mixing.
    expect(f.creativeFatigue.detected).toBe(false);
  });
});

// ADR 1305 D4 (INT-06) — a forecast's range comes from the campaign's own rolling
// 7-day averages, and a missing day is never a zero day.
describe('intelligence — forecast range and outcome (ADR 1305 D4)', () => {
  const day = (n: number): string => `2026-01-${String(n).padStart(2, '0')}`;

  it('the range is the 10th to 90th percentile of rolling 7-day averages; under 14 days there is none', () => {
    const fourteen = Array.from({ length: 14 }, (_, i) => ({ date: day(i + 1), spend: i + 1, conversions: 1 }));
    // Windows average 4..11 a day; nearest rank of 8 windows: p10 = 4, p90 = 11.
    expect(forecastRange(fourteen, 30)).toEqual({ spend: { low: 120, high: 330 }, conversions: { low: 30, high: 30 } });
    expect(forecastRange(fourteen.slice(1), 30)).toBeUndefined();
    const [f] = forecastCampaigns(fourteen.map((d) => rec({ ...d })), { horizonDays: 30 });
    expect([f!.range?.spend, f!.historyDays, f!.assumptions]).toEqual([{ low: 120, high: 330 }, 14, ['recent_average', 'no_seasonality', 'budget_unchanged', 'platform_reported_conversions']]);
    const [short] = forecastCampaigns(fourteen.slice(1).map((d) => rec({ ...d })), { horizonDays: 30 });
    expect([short!.range, short!.assumptions.at(-1)]).toEqual([undefined, 'too_little_history']);
  });

  it('a window across a missing day is skipped, not read as a slow week', () => {
    // 14 recorded days, never 7 in a row: no window, so no range.
    const gappy = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 15, 16].map((n) => ({ date: day(n), spend: 10, conversions: 1 }));
    expect(forecastRange(gappy, 30)).toBeUndefined();
  });

  it('fatigue is one of the assumptions when it is detected', () => {
    const [f] = forecastCampaigns([
      rec({ date: day(1), impressions: 1000, clicks: 100 }), rec({ date: day(2), impressions: 1000, clicks: 90 }),
      rec({ date: day(3), impressions: 1000, clicks: 40 }), rec({ date: day(4), impressions: 1000, clicks: 30 }),
    ]);
    expect(f!.assumptions).toEqual(['recent_average', 'no_seasonality', 'budget_unchanged', 'platform_reported_conversions', 'too_little_history', 'fatigue_detected']);
  });

  const saved = (campaignId?: string): Prediction => ({
    key: 't::o::p1', predictionId: 'p1', tenantId: 't', orgId: 'o', ...(campaignId ? { campaignId } : {}), kind: 'forecast',
    inputs: { horizonDays: 3 }, assumptions: [], currency: 'USD', historyFrom: '2026-02-01', historyTo: '2026-02-28',
    windowStart: '2026-03-01', windowEnd: '2026-03-03', createdBy: 'u', createdAt: '2026-03-01T00:00:00Z',
    result: [{ campaignName: 'C', platform: 'meta', creativeFatigue: { detected: false, firstHalfCtr: 0, secondHalfCtr: 0, dropPercent: 0 },
      projection: { days: 3, projectedSpend: 30, projectedConversions: 3 }, range: { spend: { low: 20, high: 40 }, conversions: { low: 2, high: 4 } }, historyDays: 28, assumptions: [] }],
  });
  const march = (conversions: number[], campaignId?: string) => conversions.map((c, i) => rec({ platform: 'meta', date: `2026-03-0${i + 1}`, spend: 10, conversions: c, ...(campaignId ? { campaignId } : {}) }));
  const at = (iso: string): Date => new Date(`${iso}T12:00:00Z`);

  it('a finished forecast shows its actual, whether it fell in the range, and by how much it missed', () => {
    expect(forecastOutcomes(saved(), march([1, 1, 1]), at('2026-03-03'))).toEqual([expect.objectContaining({ actual: null, reason: 'not_finished' })]);
    const hit = forecastOutcomes(saved(), march([1, 1, 1]), at('2026-03-04'))[0]!;
    expect([hit.actual, hit.inRange, hit.pctDiff, hit.reason]).toEqual([{ spend: 30, conversions: 3 }, true, 0, undefined]);
    const miss = forecastOutcomes(saved(), march([2, 2, 2]), at('2026-03-04'))[0]!;
    expect([miss.actual, miss.inRange, miss.pctDiff]).toEqual([{ spend: 30, conversions: 6 }, false, 100]);
  });

  it('a day with no record makes the actual unknown, never a low score', () => {
    const records = march([1, 1, 1]).filter((r) => r.date !== '2026-03-02');
    const o = forecastOutcomes(saved(), records, at('2026-03-10'))[0]!;
    expect([o.actual, o.reason, o.inRange, o.pctDiff]).toEqual([null, 'days_missing', undefined, undefined]);
  });

  it('a campaign\'s forecast reads only that campaign\'s records', () => {
    const records = [...march([1, 1, 1], 'camp-1'), ...march([5, 5, 5], 'camp-2')];
    expect(forecastOutcomes(saved('camp-1'), records, at('2026-03-04'))[0]!.actual).toEqual({ spend: 30, conversions: 3 });
  });
});

// ADR 1305 D5 (INT-08) — advice per campaign, by rule. Each rule is tried on both
// sides of its limit; the volume rule (14 days and 1,000 impressions) comes first.
describe('intelligence — advice per campaign (ADR 1305 D5)', () => {
  const day = (n: number): string => `2026-03-${String(n).padStart(2, '0')}`;
  /** A campaign over `days` days: 100 impressions and 10 clicks a day unless said. */
  const camp = (o: { name?: string; platform?: CampaignPerformanceRecord['platform']; days?: number; spend?: number; conv?: number; impressions?: number; clicks?: (d: number) => number; campaignId?: string; revenue?: number; day1Spend?: number }): CampaignPerformanceRecord[] =>
    Array.from({ length: o.days ?? 14 }, (_, i) => rec({
      platform: o.platform ?? 'google', campaignName: o.name ?? 'C', date: day(i + 1),
      spend: o.day1Spend !== undefined ? (i === 0 ? o.day1Spend : 0) : (o.spend ?? 10),
      conversions: o.conv ?? 1, impressions: o.impressions ?? 100, clicks: o.clicks ? o.clicks(i + 1) : 10,
      revenue: o.revenue ?? 0, ...(o.campaignId ? { campaignId: o.campaignId } : {}),
    }));
  const T = { targetCpaMinor: 1000 };
  const one = (records: CampaignPerformanceRecord[], ctx: Parameters<typeof recommendCampaigns>[1] = T) => {
    const { items } = recommendCampaigns(records, ctx);
    return [items[0]!.advice, items[0]!.reasonCode];
  };

  it('needs 14 days and 1,000 impressions before any advice', () => {
    // CPA 1300 would be `reduce` — but not on 13 days, nor on 999 impressions.
    expect(one(camp({ days: 13, spend: 13, impressions: 100 }))).toEqual([null, 'not_enough_data']);
    expect(one(camp({ days: 14, spend: 13, impressions: 71 }))).toEqual([null, 'not_enough_data']); // 994
    expect(one(camp({ days: 14, spend: 13, impressions: 72 }))).toEqual(['reduce', 'cpa_above_benchmark']); // 1,008
    const [thin] = recommendCampaigns(camp({ days: 13 }), T).items;
    expect(thin!.evidence.map((e) => [e.metric, e.value, e.compareTo])).toEqual([['days', 13, 14], ['impressions', 1300, 1000]]);
  });

  it('scale at 20% under the benchmark, not a cent above it', () => {
    expect(one(camp({ spend: 8 }))).toEqual(['scale', 'cpa_below_benchmark']); // 800
    expect(one(camp({ spend: 8.01 }))).toEqual([null, 'no_rule_met']); // 801
  });

  it('reduce at 30% over the benchmark, not a cent under it', () => {
    expect(one(camp({ spend: 13 }))).toEqual(['reduce', 'cpa_above_benchmark']); // 1300
    expect(one(camp({ spend: 12.99 }))).toEqual([null, 'no_rule_met']); // 1299
  });

  it('pause at three benchmark conversions spent with none', () => {
    expect(one(camp({ conv: 0, day1Spend: 30 }))).toEqual(['pause', 'spend_without_conversions']); // 3000
    expect(one(camp({ conv: 0, day1Spend: 29.99 }))).toEqual([null, 'no_rule_met']); // 2999
  });

  it('refresh on creative fatigue (CTR down more than 15%), not at 10%', () => {
    expect(one(camp({ clicks: (d) => (d <= 7 ? 10 : 8) }))).toEqual(['refresh', 'creative_fatigue']); // 20% drop
    expect(one(camp({ clicks: (d) => (d <= 7 ? 10 : 9) }))).toEqual([null, 'no_rule_met']); // 10% drop
    // A campaign with no conversions that is also tired is paused first.
    expect(one(camp({ conv: 0, day1Spend: 30, clicks: (d) => (d <= 7 ? 10 : 8) }))).toEqual(['pause', 'spend_without_conversions']);
  });

  it('retarget above 200 landing visits with a lead rate under half the median', () => {
    const others: [string, { visits: number; leads: number }][] = [['y', { visits: 1000, leads: 100 }], ['z', { visits: 1000, leads: 100 }]];
    const at = (visits: number) => ({ ...T, landing: new Map([['x', { visits, leads: 2 }], ...others]) });
    expect(one(camp({ campaignId: 'x' }), at(201))).toEqual(['retarget', 'landing_leads_low']);
    expect(one(camp({ campaignId: 'x' }), at(200))).toEqual([null, 'no_rule_met']);
    // Under the median but not under half of it (15 in 201 is 7.5%, half the median is 5%).
    expect(one(camp({ campaignId: 'x' }), { ...T, landing: new Map([['x', { visits: 201, leads: 15 }], ...others]) })).toEqual([null, 'no_rule_met']);
    // 2 leads in 201 visits is ~1%; the median of 1%, 10% and 10% is 10%.
    const [item] = recommendCampaigns(camp({ campaignId: 'x' }), at(201)).items;
    expect(item!.evidence.slice(0, 2).map((e) => [e.metric, e.value, e.compareTo, e.source])).toEqual([['landing_visits', 201, 200, 'site_analytics'], ['lead_rate', 1, 10, 'site_analytics']]);
  });

  it('reallocate the weaker platform of the pair when no other rule is met', () => {
    const records = [...camp({ name: 'G', platform: 'google', revenue: 40 }), ...camp({ name: 'M', platform: 'meta', revenue: 15 })];
    const { items } = recommendCampaigns(records, T);
    expect(items.map((i) => [i.platform, i.advice, i.reasonCode])).toEqual([['google', null, 'no_rule_met'], ['meta', 'reallocate', 'platform_pair']]);
    expect(items[1]!.evidence[0]).toEqual({ metric: 'roas', value: 1.5, compareTo: 4, from: day(1), to: day(14), source: 'platform_records' });
  });

  it('a spend cap at near holds back scale, and says why', () => {
    const near = { ...T, capNear: { client: false, campaignIds: new Set(['x']) } };
    expect(one(camp({ spend: 8, campaignId: 'x' }), near)).toEqual([null, 'scale_blocked_by_cap']);
    expect(one(camp({ spend: 8, campaignId: 'w' }), near)).toEqual(['scale', 'cpa_below_benchmark']);
    expect(one(camp({ spend: 8, campaignId: 'w' }), { ...T, capNear: { client: true, campaignIds: new Set() } })).toEqual([null, 'scale_blocked_by_cap']);
  });

  it('landing visits are distinct sessions that came in on a campaign\'s links; leads are paths it touched last', () => {
    const ev = (sessionKey: string | undefined, campaign: string | undefined): AnalyticsEvent =>
      ({ type: 'pageview', ts: '2026-03-01T00:00:00Z', ...(sessionKey ? { sessionKey } : {}), ...(campaign ? { utm: { campaign } } : {}) }) as unknown as AnalyticsEvent;
    const path = (...ids: Array<string | null>): TouchPath => ({ conversionEventId: 'c', conversionAt: '2026-03-02T00:00:00Z', unit: { kind: 'session', id: 's' }, value: null,
      touches: ids.map((campaignId) => ({ at: '2026-03-01T00:00:00Z', campaignId, channel: 'cpc' })) });
    const resolve = (u: string): string | null => ({ spring: 'x', summer: 'y' } as Record<string, string>)[u] ?? null;
    const events = [ev('s1', 'spring'), ev('s1', 'spring'), ev('s2', 'spring'), ev('s3', 'summer'), ev(undefined, 'spring'), ev('s4', undefined), ev('s5', 'unknown')];
    // Last touch decides: x, x and y (the first touches were y, y and y).
    expect(Object.fromEntries(landingByCampaign({ events, paths: [path('y', 'x'), path('y', 'x'), path('y'), path(null)], resolve })))
      .toEqual({ x: { visits: 2, leads: 2 }, y: { visits: 1, leads: 1 } });
  });

  it('without a target the median of the converting campaigns is the benchmark; with nothing to compare, no CPA advice', () => {
    const records = [...camp({ name: 'A', spend: 8 }), ...camp({ name: 'B', spend: 10 }), ...camp({ name: 'C', spend: 14 })];
    const r = recommendCampaigns(records);
    expect(r.benchmark).toEqual({ kind: 'median', cpaMinor: 1000 });
    expect(r.items.map((i) => [i.campaignName, i.advice])).toEqual([['A', 'scale'], ['B', null], ['C', 'reduce']]);
    expect(r.items[0]!.evidence[0]).toEqual({ metric: 'cpa_minor', value: 800, compareTo: 1000, from: day(1), to: day(14), source: 'platform_records' });
    expect(recommendCampaigns(camp({ conv: 0, day1Spend: 100 })).benchmark).toEqual({ kind: 'none' });
    expect(one(camp({ conv: 0, day1Spend: 100 }), {})).toEqual([null, 'no_rule_met']);
  });
});

describe('campaign-intel — nodes + agent', () => {
  it('budget-optimize fails closed without the surface', async () => {
    await expect(nodePack['feature.campaign-intel.nodes.budget-optimize']({ features: {} })).rejects.toMatchObject({ code: 'host_capability_missing' });
  });

  it('budget-optimize returns the recommendation; narrate adds an AI narrative', async () => {
    const features = { 'campaign-intel': { optimizeBudget: async () => ({ totalSpend: 2000, reallocations: [{ platform: 'meta' }], projectedRoasGain: 500, note: 'shift' }), forecast: async () => ({ forecasts: [] }) } };
    const plain = await nodePack['feature.campaign-intel.nodes.budget-optimize']({ features, inputs: { orgId: 'o1' } });
    expect((plain.outputs?.recommendation as Record<string, unknown>).totalSpend).toBe(2000);
    expect(plain.outputs?.narrative).toBeUndefined();
    const narrated = await nodePack['feature.campaign-intel.nodes.budget-optimize']({ features, callAI: async () => ({ content: 'Shift Meta to Google.' }), inputs: { orgId: 'o1', narrate: true } });
    expect(narrated.outputs?.narrative).toBe('Shift Meta to Google.');
    expect(narrated.outputs?.narrativeError).toBeUndefined();
    // ADR 1022 (CP71WF-26) — a narrative that was asked for and failed is said;
    // the deterministic recommendation still stands.
    const failed = await nodePack['feature.campaign-intel.nodes.budget-optimize']({ features, callAI: async () => { throw Object.assign(new Error('provider down'), { code: 'provider_unavailable' }); }, inputs: { orgId: 'o1', narrate: true } });
    expect(failed.status).toBe('success');
    expect(failed.outputs).toMatchObject({ narrativeError: 'provider_unavailable', recommendation: { totalSpend: 2000 } });
    expect(failed.outputs?.narrative).toBeUndefined();
    const empty = await nodePack['feature.campaign-intel.nodes.budget-optimize']({ features, callAI: async () => ({ content: '  ' }), inputs: { orgId: 'o1', narrate: true } });
    expect(empty.outputs?.narrativeError).toBe('empty_response');
  });

  it('plan-budget narrates from the host callAI `content` field (XCH-CI-1 regression)', async () => {
    // The node once read `ai.completion`, which the host never returns — the
    // narrative silently stayed empty. Pin the `.content` read.
    const features = { 'campaign-intel': { planBudget: async () => ({ plan: { totalBudgetMinor: 500000, channels: [] } }) } };
    const narrated = await nodePack['feature.campaign-intel.nodes.plan-budget']({ features, callAI: async () => ({ content: 'Half a million minor units across channels.' }), inputs: { orgId: 'o1', totalBudgetMinor: 500000, targetConversions: 100 } });
    expect(narrated.outputs?.narrative).toBe('Half a million minor units across channels.');
  });

  // ADR 1305 D1 — the node hands limits to the host's one parser untouched.
  it('plan-budget passes limits through to the host planner', async () => {
    const seen: unknown[] = [];
    const features = { 'campaign-intel': { planBudget: async (args: unknown) => { seen.push(args); return { plan: {} }; } } };
    const limits = [{ platform: 'google', maxMinor: 100 }];
    await nodePack['feature.campaign-intel.nodes.plan-budget']({ features, inputs: { orgId: 'o1', totalBudgetMinor: 1000, targetConversions: 1, limits, narrate: false } });
    expect(seen[0]).toMatchObject({ orgId: 'o1', limits });
  });

  it('loads the Campaign Intelligence Analyst', () => {
    const loaded = loadAgentsFromManifest(join(REPO_ROOT, 'packs', 'vendor.openwop-app.campaign-intel.agents'));
    expect(loaded[0].agentId).toBe('vendor.openwop-app.campaign-intel.agents.intelligence-analyst');
    // CFP-1: the allowlist now points at REGISTERED chat tools (agentTools.ts),
    // not the surface-backed node typeIds that never resolved at dispatch. That
    // these ids are actually offerable is asserted in campaign-intel-agent-tools.test.ts.
    expect(loaded[0].toolAllowlist).toContain('openwop:campaign-intel.budget-optimize');
  });
});

let BASE: string; let server: http.Server; let n = 0;
describe('campaign-intel — routes', () => {
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    for (const id of ['campaign-intel', 'campaign-connectors']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  });
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  it('computes budget recommendations over imported performance', async () => {
    let cookie = '';
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
      return { status: res.status, body: (await res.json().catch(() => undefined)) as unknown };
    };
    expect((await call('POST', '/host/openwop-app/test/login', { email: `ci-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const org = await call('POST', '/host/openwop-app/orgs', { name: 'Acme' });
    const orgId = (org.body as { orgId: string }).orgId;
    const csv = 'Platform,Campaign,Day,Cost,Impr.,Clicks,Conversions,Revenue\nMeta,A,2026-01-01,1000,10000,100,10,1500\nGoogle,B,2026-01-01,1000,10000,100,40,4000';
    expect((await call('POST', '/host/openwop-app/campaign-connectors/import', { orgId, csv })).status).toBe(201);
    const budget = await call('GET', `/host/openwop-app/campaign-intel/budget?orgId=${orgId}`);
    expect(budget.status).toBe(200);
    const recommendation = budget.body as { reallocations: { platform: string; changeAmount: number }[]; projectedRoasGain: number };
    // Meta 1000/1500 (ROAS 1.5), Google 1000/4000 (4.0): shift 400, gain 1000.
    expect(recommendation.reallocations.map((x) => [x.platform, x.changeAmount])).toEqual([['meta', -400], ['google', 400]]);
    expect(recommendation.projectedRoasGain).toBe(1000);
  });

  // ADR 1305 D5 / P3 — the advice read and split comparison, on the client's own
  // records, behind read access on the client.
  it('advises per campaign and compares splits; a stranger is refused and bad input is a typed 400', async () => {
    const jar: Record<string, string> = {};
    const call = async (who: string, method: string, path: string, body?: unknown) => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(jar[who] ? { cookie: jar[who] } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) jar[who] = m[1]!; }
      return { status: res.status, body: (await res.json().catch(() => undefined)) as Record<string, unknown> };
    };
    for (const who of ['owner', 'stranger']) expect((await call(who, 'POST', '/host/openwop-app/test/login', { email: `adv-${who}-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const orgId = ((await call('owner', 'POST', '/host/openwop-app/orgs', { name: 'Acme' })).body as { orgId: string }).orgId;
    const csv = 'Platform,Campaign,Day,Cost,Impr.,Clicks,Conversions,Revenue\nMeta,A,2026-01-01,1000,10000,100,10,1500\nGoogle,B,2026-01-01,1000,10000,100,40,4000';
    expect((await call('owner', 'POST', '/host/openwop-app/campaign-connectors/import', { orgId, csv })).status).toBe(201);

    const advice = await call('owner', 'GET', `/host/openwop-app/campaign-intel/advice?orgId=${orgId}&targetCpaMinor=5000`);
    expect(advice.status).toBe(200);
    // One day of history is below the volume every rule needs.
    expect([advice.body.benchmark, (advice.body.items as Array<{ campaignName: string; advice: unknown; reasonCode: string }>).map((i) => [i.campaignName, i.advice, i.reasonCode])])
      .toEqual([{ kind: 'target', cpaMinor: 5000 }, [['B', null, 'not_enough_data'], ['A', null, 'not_enough_data']]]);
    expect((await call('owner', 'GET', `/host/openwop-app/campaign-intel/advice?orgId=${orgId}&targetCpaMinor=abc`)).body).toMatchObject({ error: 'validation_error', details: { field: 'targetCpaMinor' } });
    expect((await call('stranger', 'GET', `/host/openwop-app/campaign-intel/advice?orgId=${orgId}`)).status).toBe(403);

    const goal = { orgId, totalBudgetMinor: 100_000, targetConversions: 10, horizonDays: 7 };
    const compared = await call('owner', 'POST', '/host/openwop-app/campaign-intel/plan-budget', { ...goal, splits: [[{ platform: 'google', allocationMinor: 100_000 }], [{ platform: 'meta', allocationMinor: 100_000 }]] });
    expect(compared.status).toBe(200);
    // CPA google 2,500, meta 10,000.
    expect((compared.body.comparison as Array<{ expectedConversions: number }>).map((c) => c.expectedConversions)).toEqual([40, 10]);
    const bad = await call('owner', 'POST', '/host/openwop-app/campaign-intel/plan-budget', { ...goal, splits: [[{ platform: 'tiktok', allocationMinor: 1 }]] });
    expect([bad.status, bad.body.error, bad.body.details]).toEqual([400, 'validation_error', { field: 'splits', reason: 'platform_without_history', platform: 'tiktok' }]);
  });
});
