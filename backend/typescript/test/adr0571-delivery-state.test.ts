/**
 * ADR 0571 (revised 2026-12-19) — campaign delivery state, read back from the ad
 * platforms.
 *
 * unique-kill: backend/typescript/src/features/campaign-connectors/deliveryState.ts — listDeliveryStates dropping the org from its prefix or filter, so client B's campaign page shows client A's platform state for the same platform campaign id
 *
 * Pins:
 *  - D2 pure mappers: Meta `effective_status` and Google `primary_status` onto the
 *    closed enum, DISAPPROVED / WITH_ISSUES / LEARNING included; an unknown literal
 *    is `unknown`, never a guessed state. Platform text is sanitized and truncated.
 *  - D2 the reader has its OWN sandbox gate: off ⇒ `unsupported` with no platform
 *    call. On ⇒ Meta per-ad states (with review feedback) and Google
 *    campaign states from a local fixture platform.
 *  - D1/D3 `readDeliveryForPlan`: an unverified reader is `unavailable` and writes
 *    no row; a failed account is a `delivery:` failure; a campaign outside the
 *    plan is dropped.
 *  - D6 a transition into `rejected` flags the campaign ONCE; a re-sync with the
 *    same state adds nothing.
 *  - D4/D5 over real HTTP: the dispatches route carries the app's own request
 *    stamp; the `delivery` results section shows this org's observations and
 *    stamps only (the stamp is keyed by client org: review fix, PR 7067).
 *  - D5 a sync whose metrics half landed but whose delivery read failed is
 *    `partial`, and the delivery failure is recorded on its own so the page can
 *    mark the observation possibly out of date (review fix, PR 7067).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign, getCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { makeAdsAdapter, __putDispatchRecordForTests, listTenantDispatchRecords, type AdsAdapter, type ReadDeliveryStatesResult } from '../src/host/adsAdapter.js';
import { runMetricsSync, getSyncStatus } from '../src/features/campaign-connectors/syncService.js';
import { mapMetaEffectiveStatus, mapGooglePrimaryStatus, sanitizeDeliveryReason, sanitizeDeliveryReasons, adsDeliveryReaderEnabled, DELIVERY_REASON_MAX_CHARS } from '../src/host/adsWire.js';
import { stampDeliveryRequest } from '../src/host/adsDeliveryRequests.js';
import { readDeliveryForPlan as readWithFlag, listDeliveryStates } from '../src/features/campaign-connectors/deliveryState.js';
import { flagAdDeliveryIssue } from '../src/features/campaign-orchestration/deliveryAttention.js';

/** The sync's wiring: the campaign owner's flag (syncService passes the same function). */
const readDeliveryForPlan = (...a: [Parameters<typeof readWithFlag>[0], string, string, Parameters<typeof readWithFlag>[3], Parameters<typeof readWithFlag>[4]]) => readWithFlag(...a, flagAdDeliveryIssue);
import { __resetCircuitBreakers, __resetConnectionsStore, createSecretConnection } from '../src/features/connections/connectionsService.js';
import { registerProvider } from '../src/features/connections/providerRegistry.js';

let BASE: string;
let server: http.Server;
let platform: http.Server;
let storage: Storage;
let TENANT: string;
let userA: string;
let userB: string;
let cookieA: string;
let cookieB: string;
let orgA: string;
let orgB: string;
let n = 0;
const hits: string[] = [];
const googleQueries: string[] = [];

const ORCH = '/host/openwop-app/campaign-orchestration';
const ADAPTER_T = 'deliv0571-t';

function cookieFor(userId: string, personalTenant: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}
async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}
async function campaignIn(orgId: string, by: string): Promise<MarketingCampaign> {
  const brief = await createBrief(TENANT, orgId, by, {
    name: `Delivery ${n++}`, productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
  });
  return (await ensureDraftCampaign(TENANT, brief, by)).campaign;
}
async function dispatchFor(c: MarketingCampaign, platformCampaignId: string, adId = `${platformCampaignId}0`): Promise<void> {
  await __putDispatchRecordForTests({
    tenantId: TENANT, platform: 'meta', platformCampaignId, platformAdSetId: `${platformCampaignId}9`, platformAdId: adId,
    createdAt: new Date().toISOString(), campaignId: c.id, orgId: c.orgId, briefId: c.briefId, adAccountId: 'act_77', idemKey: `ads:t-${platformCampaignId}-${c.orgId}`,
  });
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
  process.env.OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN = 'DEV';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await setToggle('campaign-orchestration', true);
  await setToggle('campaign-brief', true);
  await setToggle('campaign-connectors', true);
  const ws = await createWorkspace({ name: 'Delivery Agency', ownerSubject: 'oidc:0571-owner' });
  TENANT = ws.tenantId;
  const a = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:0571-a', source: 'oidc' });
  const b = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:0571-b', source: 'oidc' });
  userA = a.userId; userB = b.userId;
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  orgB = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client B' })).orgId;
  // The ADR 0942 route-test shape: a workspace viewer who edits ONE client org.
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: userA, displayName: 'A', roles: ['viewer'] });
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: userB, displayName: 'B', roles: ['viewer'] });
  await createMember({ tenantId: TENANT, orgId: orgA, subject: userA, displayName: 'A', roles: ['editor'] });
  await createMember({ tenantId: TENANT, orgId: orgB, subject: userB, displayName: 'B', roles: ['editor'] });
  cookieA = cookieFor(userA, 'ws:home-0571-a');
  cookieB = cookieFor(userB, 'ws:home-0571-b');

  // A local stand-in for the two platforms' delivery reads.
  platform = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url?.startsWith('/meta/act_77/ads')) {
        res.end(JSON.stringify({ data: [
          { id: '9001', campaign_id: '111', effective_status: 'DISAPPROVED', ad_review_feedback: { global: { 'Misleading claims': 'Ads must not make\u202e misleading claims.\u0007' } } },
          { id: '9002', campaign_id: '111', effective_status: 'ACTIVE' },
          { id: '9003', campaign_id: '999', effective_status: 'ACTIVE' }, // not asked for
        ] }));
        return;
      }
      if (req.url?.endsWith('googleAds:search')) {
        googleQueries.push(String((JSON.parse(raw) as { query: string }).query));
        res.end(JSON.stringify({ results: [{ campaign: { id: '222', status: 'ENABLED', primaryStatus: 'LEARNING', primaryStatusReasons: ['BIDDING_STRATEGY_LEARNING'] } }] }));
        return;
      }
      res.end('{}');
    });
  });
  await new Promise<void>((r) => platform.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(platform.address() as AddressInfo).port}`;
  process.env.OPENWOP_META_API_BASE = `${base}/meta`;
  process.env.OPENWOP_GOOGLE_ADS_API_BASE = `${base}/google`;
  await __resetConnectionsStore();
  for (const id of ['meta-ads', 'google-ads']) {
    registerProvider({ id, label: id, kind: 'oauth2', authFlow: 'manual', reach: 'openapi', scopes: { read: [] }, refreshable: true, defaultScopes: [], consumerNodes: [], apiHosts: ['127.0.0.1'] });
    await createSecretConnection({ tenantId: ADAPTER_T, provider: id, kind: 'bearer', secret: 'TOK', scope: 'user', userId: 'u1' });
  }
  await storage.insertRun({ runId: 'r0571', workflowId: 'w', tenantId: ADAPTER_T, status: 'pending', inputs: null, metadata: {}, configurable: {}, createdAt: 'x', updatedAt: 'x' });
});

afterAll(async () => {
  for (const k of ['OPENWOP_META_API_BASE', 'OPENWOP_GOOGLE_ADS_API_BASE', 'OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN', 'OPENWOP_ADS_VERIFIED_DELIVERY_READERS']) delete process.env[k];
  await new Promise<void>((res) => server.close(() => res()));
  await new Promise<void>((res) => platform.close(() => res()));
});

beforeEach(() => { hits.length = 0; __resetCircuitBreakers(); delete process.env.OPENWOP_ADS_VERIFIED_DELIVERY_READERS; });

describe('ADR 0571 D2 — the mappers', () => {
  it('Meta effective_status onto the closed enum', () => {
    expect([
      'ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED', 'PENDING_REVIEW', 'IN_PROCESS', 'DISAPPROVED', 'WITH_ISSUES', 'ARCHIVED', 'DELETED', 'SOMETHING_NEW', undefined,
    ].map(mapMetaEffectiveStatus)).toEqual([
      'active', 'paused', 'paused', 'paused', 'pending_review', 'pending_review', 'rejected', 'limited', 'ended', 'ended', 'unknown', 'unknown',
    ]);
  });
  it('Google primary_status: NOT_ELIGIBLE is rejected only when a reason names a disapproval', () => {
    expect(mapGooglePrimaryStatus('ELIGIBLE')).toBe('active');
    expect(mapGooglePrimaryStatus('PAUSED')).toBe('paused');
    expect(mapGooglePrimaryStatus('PENDING')).toBe('pending_review');
    expect(mapGooglePrimaryStatus('LEARNING')).toBe('learning');
    expect(mapGooglePrimaryStatus('LIMITED', ['BUDGET_CONSTRAINED'])).toBe('limited');
    expect(mapGooglePrimaryStatus('NOT_ELIGIBLE', ['HAS_ADS_DISAPPROVED'])).toBe('rejected');
    expect(mapGooglePrimaryStatus('NOT_ELIGIBLE', ['CAMPAIGN_DRAFT'])).toBe('limited');
    expect(mapGooglePrimaryStatus('ENDED')).toBe('ended');
    expect(mapGooglePrimaryStatus('UNSPECIFIED')).toBe('unknown');
  });
  it('platform text is untrusted: control and bidi characters go, length is bounded', () => {
    expect(sanitizeDeliveryReason('a\u202eb\u0000c\n  d')).toBe('a b c d');
    expect(sanitizeDeliveryReason('x'.repeat(500))!.length).toBe(DELIVERY_REASON_MAX_CHARS);
    expect(sanitizeDeliveryReason(42)).toBeNull();
    expect(sanitizeDeliveryReasons(['a', 'a', '', 'b', 'c', 'd', 'e', 'f'])).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('ADR 0571 D2 — the adapter reader', () => {
  // A non-signed-in tenant (no KMS in this lane), as ads-delivery-status.test.ts does.
  const adapter = () => makeAdsAdapter({ storage, tenantId: ADAPTER_T, runId: 'r0571', actingUserId: 'u1', orgId: ADAPTER_T });

  it('is unsupported until sandbox-verified, and makes no platform call', async () => {
    expect(adsDeliveryReaderEnabled('meta')).toBe(false);
    expect(await adapter().readDeliveryStates!({ platform: 'meta', adAccountId: 'act_77', platformCampaignIds: ['111'] }))
      .toEqual({ outcome: 'unsupported', platform: 'meta', reason: 'not_sandbox_verified' });
    expect(await adapter().readDeliveryStates!({ platform: 'tiktok', adAccountId: '1', platformCampaignIds: ['1'] })).toEqual({ outcome: 'unsupported', platform: 'tiktok' });
    expect(hits).toHaveLength(0);
  });

  it('refuses non-numeric ids before any call', async () => {
    process.env.OPENWOP_ADS_VERIFIED_DELIVERY_READERS = 'meta,google';
    expect(await adapter().readDeliveryStates!({ platform: 'google', adAccountId: '123', platformCampaignIds: ['1) OR (1=1'] })).toEqual({ outcome: 'failed', error: 'invalid_ids' });
    expect(hits).toHaveLength(0);
  });

  it('verified: Meta per-ad states with sanitized review feedback; Google campaign state', async () => {
    process.env.OPENWOP_ADS_VERIFIED_DELIVERY_READERS = 'meta,google';
    const m = await adapter().readDeliveryStates!({ platform: 'meta', adAccountId: 'act_77', platformCampaignIds: ['111'] });
    expect(m.outcome).toBe('ok');
    const obs = (m as Extract<ReadDeliveryStatesResult, { outcome: 'ok' }>).observations;
    expect(obs.map((o) => [o.platformAdId, o.state])).toEqual([['9001', 'rejected'], ['9002', 'active']]);
    expect(obs[0]!.reasons).toEqual(['Ads must not make misleading claims.']);
    const g = await adapter().readDeliveryStates!({ platform: 'google', adAccountId: '123-456-7890', platformCampaignIds: ['222'] });
    expect(googleQueries.at(-1)).toBe('SELECT campaign.id, campaign.status, campaign.primary_status, campaign.primary_status_reasons FROM campaign WHERE campaign.id IN (222)');
    expect(g).toMatchObject({ outcome: 'ok', observations: [{ platformCampaignId: '222', state: 'learning', rawStatus: 'LEARNING', reasons: ['BIDDING_STRATEGY_LEARNING'] }] });
  });
});

describe('ADR 0571 D1/D3/D6 — readDeliveryForPlan', () => {
  const plan = (ids: string[]) => ({ platform: 'meta' as const, ledger: ids.map((id) => ({ platformCampaignId: id, adAccountId: 'act_77' })) });
  const fake = (r: ReadDeliveryStatesResult) => ({ readDeliveryStates: async () => r });

  it('an unverified reader is unavailable and writes no row', async () => {
    const out = await readDeliveryForPlan(fake({ outcome: 'unsupported', platform: 'meta', reason: 'not_sandbox_verified' }), TENANT, orgA, plan(['301']), async () => null);
    expect(out).toEqual({ outcome: 'unavailable' });
    expect(await listDeliveryStates(TENANT, orgA, [{ platform: 'meta', platformCampaignId: '301' }])).toEqual([]);
  });

  it('a failed account is a delivery failure; an unplanned campaign is dropped', async () => {
    expect(await readDeliveryForPlan(fake({ outcome: 'failed', error: 'http_500' }), TENANT, orgA, plan(['302']), async () => null))
      .toEqual({ outcome: 'read', observed: 0, flagged: 0, failures: [{ adAccountId: 'act_77', reason: 'delivery:http_500' }] });
    const at = new Date().toISOString();
    await readDeliveryForPlan(fake({ outcome: 'ok', platform: 'meta', truncated: false, observations: [{ platformCampaignId: '303', state: 'active', rawStatus: 'ACTIVE', reasons: [], observedAt: at }] }), TENANT, orgA, plan(['302']), async () => null);
    expect(await listDeliveryStates(TENANT, orgA, [{ platform: 'meta', platformCampaignId: '303' }])).toEqual([]);
  });

  it('a transition into rejected flags the campaign once; a re-sync adds nothing', async () => {
    const c = await campaignIn(orgA, userA);
    const rejected = (at: string): ReadDeliveryStatesResult => ({ outcome: 'ok', platform: 'meta', truncated: false, observations: [{ platformCampaignId: '304', platformAdId: '3040', state: 'rejected', rawStatus: 'DISAPPROVED', reasons: ['policy'], observedAt: at }] });
    const first = await readDeliveryForPlan(fake(rejected('2026-12-19T10:00:00.000Z')), TENANT, orgA, plan(['304']), async () => c.id);
    expect(first).toMatchObject({ outcome: 'read', observed: 1, flagged: 1 });
    const again = await readDeliveryForPlan(fake(rejected('2026-12-19T11:00:00.000Z')), TENANT, orgA, plan(['304']), async () => c.id);
    expect(again).toMatchObject({ outcome: 'read', observed: 1, flagged: 0 });
    const flags = (await getCampaign(TENANT, c.id))!.attention ?? [];
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ reason: 'ad_delivery_issue', platform: 'meta', platformCampaignId: '304', platformAdId: '3040', state: 'rejected' });
    const [row] = await listDeliveryStates(TENANT, orgA, [{ platform: 'meta', platformCampaignId: '304' }]);
    expect(row).toMatchObject({ state: 'rejected', observedAt: '2026-12-19T11:00:00.000Z', changedAt: '2026-12-19T10:00:00.000Z' });
  });
});

describe('ADR 0571 D4/D5 — over HTTP', () => {
  type Section = { status: string; data?: { items: Array<{ platformCampaignId: string; requested?: { status: string; by: string }; reader: string; observed: Array<{ state: string }> }> } };
  const results = async (cookie: string, id: string) => (await (await fetch(`${BASE}${ORCH}/campaigns/${id}/results`, { headers: { cookie } })).json()) as { sections: Record<string, Section> };

  it('the dispatches route carries the app\'s own request stamp', async () => {
    const c = await campaignIn(orgA, userA);
    await dispatchFor(c, '401');
    await dispatchFor(c, '402');
    await stampDeliveryRequest(TENANT, orgA, 'meta', '401', { status: 'active', by: 'launch', at: '2026-12-19T14:02:00.000Z' });
    const res = await fetch(`${BASE}${ORCH}/campaigns/${c.id}/dispatches`, { headers: { cookie: cookieA } });
    expect(res.status).toBe(200);
    const { dispatches } = (await res.json()) as { dispatches: Array<{ platformCampaignId: string; requested?: unknown }> };
    expect(dispatches.find((d) => d.platformCampaignId === '401')?.requested).toEqual({ status: 'active', by: 'launch', at: '2026-12-19T14:02:00.000Z' });
    expect(dispatches.find((d) => d.platformCampaignId === '402')?.requested).toBeUndefined();
  });

  it('the delivery section shows this org\'s observations and stamps only: client B never sees client A\'s state or request', async () => {
    const ca = await campaignIn(orgA, userA);
    const cb = await campaignIn(orgB, userB);
    // The same platform campaign id under both orgs (two accounts can collide on ids).
    await dispatchFor(ca, '555');
    await dispatchFor(cb, '555', '5551');
    const at = new Date().toISOString();
    await readDeliveryForPlan({ readDeliveryStates: async () => ({ outcome: 'ok', platform: 'meta', truncated: false, observations: [{ platformCampaignId: '555', state: 'rejected', rawStatus: 'DISAPPROVED', reasons: [], observedAt: at }] }) },
      TENANT, orgA, { platform: 'meta', ledger: [{ platformCampaignId: '555', adAccountId: 'act_77' }] }, async () => null);
    // Client A's operator turned it on: the stamp is A's, keyed by A's org.
    await stampDeliveryRequest(TENANT, orgA, 'meta', '555', { status: 'active', by: 'launch', at: '2026-12-19T14:05:00.000Z' });

    const a = await results(cookieA, ca.id);
    expect(a.sections.delivery?.status).toBe('ok');
    expect(a.sections.delivery?.data?.items).toEqual([expect.objectContaining({ platformCampaignId: '555', reader: 'unavailable', requested: expect.objectContaining({ status: 'active', by: 'launch' }), observed: [expect.objectContaining({ state: 'rejected' })] })]);
    const dispatchesOf = async (cookie: string, id: string) => ((await (await fetch(`${BASE}${ORCH}/campaigns/${id}/dispatches`, { headers: { cookie } })).json()) as { dispatches: Array<{ platformCampaignId: string; requested?: unknown }> }).dispatches;
    expect((await dispatchesOf(cookieA, ca.id)).find((d) => d.platformCampaignId === '555')?.requested).toMatchObject({ status: 'active', by: 'launch' });

    const b = await results(cookieB, cb.id);
    expect(b.sections.delivery?.status).toBe('ok');
    expect(b.sections.delivery?.data?.items).toEqual([expect.objectContaining({ platformCampaignId: '555', observed: [] })]);
    expect(b.sections.delivery?.data?.items[0]?.requested).toBeUndefined();
    const bDispatch = (await dispatchesOf(cookieB, cb.id)).find((d) => d.platformCampaignId === '555');
    expect(bDispatch).toBeDefined();
    expect(bDispatch?.requested).toBeUndefined();
    // And B cannot read A's campaign at all.
    expect((await fetch(`${BASE}${ORCH}/campaigns/${ca.id}/results`, { headers: { cookie: cookieB } })).status).toBe(404);
  });
});

describe('ADR 0571 D5 — a failed delivery read is recorded apart from the sync', () => {
  it('metrics land, the delivery read fails: the sync is partial, the delivery attempt is failed, and the section says so', async () => {
    const c = await campaignIn(orgA, userA);
    await dispatchFor(c, '601');
    // An earlier, successful delivery read.
    const observedAt = new Date(Date.now() - 3 * 3600_000).toISOString();
    await readDeliveryForPlan({ readDeliveryStates: async () => ({ outcome: 'ok', platform: 'meta', truncated: false, observations: [{ platformCampaignId: '601', state: 'active', rawStatus: 'ACTIVE', reasons: [], observedAt }] }) },
      TENANT, orgA, { platform: 'meta', ledger: [{ platformCampaignId: '601', adAccountId: 'act_77' }] }, async () => null);

    const adapter: AdsAdapter = {
      publishAd: async () => ({ outcome: 'no_connection' }),
      syncAudience: async () => ({ outcome: 'unsupported', platform: 'meta' }),
      sendConversion: async () => ({ outcome: 'no_connection' }),
      listDispatches: async () => listTenantDispatchRecords(TENANT),
      getMetrics: async () => ({ outcome: 'unsupported', platform: 'meta' }),
      getAccountMetrics: async (args) => ({ outcome: 'ok', platform: args.platform, pages: 1, truncated: false, rows: [
        { date: args.until, campaignId: '601', campaignName: 'Delivery', impressions: 10, clicks: 1, spend: 1, conversions: 0, revenue: 0, currency: 'USD' },
      ] }),
      updateBudget: async () => ({ outcome: 'unsupported', platform: 'meta' }),
      setDeliveryStatus: async () => ({ outcome: 'unsupported', platform: 'meta' }),
      getCampaignBudget: async () => ({ outcome: 'no_connection' }),
      readDeliveryStates: async () => ({ outcome: 'failed', error: 'http_500' }),
    };
    process.env.OPENWOP_ADS_VERIFIED_READERS = 'meta';
    try {
      const r = await runMetricsSync(adapter, TENANT, orgA, 'meta');
      expect(r).toMatchObject({ outcome: 'synced', failures: [], delivery: { outcome: 'read', failures: [{ adAccountId: 'act_77', reason: 'delivery:http_500' }] } });
    } finally {
      delete process.env.OPENWOP_ADS_VERIFIED_READERS;
    }
    const [status] = (await getSyncStatus(TENANT, orgA)).filter((s) => s.platform === 'meta');
    // The sync's own outcome hides the failure: the metrics half landed.
    expect(status?.lastAttempt).toMatchObject({ outcome: 'partial', reason: 'delivery:http_500' });
    expect(status?.lastDeliveryAttempt).toMatchObject({ outcome: 'failed', reason: 'delivery:http_500' });
    expect(status!.lastDeliveryAttempt!.at > observedAt).toBe(true);

    // The section carries it, so the page marks the observation possibly out of date.
    const body = (await (await fetch(`${BASE}${ORCH}/campaigns/${c.id}/results`, { headers: { cookie: cookieA } })).json()) as { sections: Record<string, { status: string; data?: { lastAttempt: Record<string, { outcome: string }>; lastDeliveryAttempt: Record<string, { at: string; outcome: string }>; items: Array<{ observed: Array<{ state: string; observedAt: string }> }> } }> };
    const delivery = body.sections.delivery!;
    expect(delivery.status).toBe('ok');
    expect(delivery.data!.items[0]!.observed[0]).toMatchObject({ state: 'active', observedAt });
    expect(delivery.data!.lastAttempt.meta?.outcome).toBe('partial');
    expect(delivery.data!.lastDeliveryAttempt.meta).toMatchObject({ outcome: 'failed' });
    expect(delivery.data!.lastDeliveryAttempt.meta!.at > observedAt).toBe(true);
  });
});
