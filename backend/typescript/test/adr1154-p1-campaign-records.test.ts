/**
 * ADR 1154 P1 — the campaign records the guided flow reads.
 *
 * Real app (memory storage, cookie sessions), real HTTP for the routes.
 *
 *   D3. "New campaign" creates the brief and its draft campaign together; a
 *       brief without a campaign gets one on request (create-or-return); a
 *       brief-step run tag carries role `brief`.
 *   D6. The launch checklist is a read on the campaign's owner: it answers with
 *       `campaign-autopilot` OFF, 404s with `campaign-orchestration` off, and is
 *       the same result the autopilot route returns.
 *   D5. A review carries its campaign. An approval gate on a campaign run names
 *       the campaign from the run's host-written tag; `?campaignId=` keeps only
 *       that campaign's reviews and never widens what the caller may see.
 *   D7. The campaign-intel overview and anomalies reads take `?campaignId=`
 *       and then count only that campaign's records.
 *   D4. A channel run records what it reached on its OWN campaign: the campaign
 *       and the run id come from the stored run, never from an argument; the
 *       write is idempotent by run and channel; it never moves `status`. The
 *       channel pack's `record-outcome` node is what a chain calls to make it.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief, listBriefs, setKernel, updateBrief } from '../src/features/campaign-brief/briefService.js';
import { setCampaignAdTarget, deleteCampaign, ensureDraftCampaign, getCampaign, getCampaignByBrief, listCampaigns, mutateCampaign, updateCampaignStatus } from '../src/features/campaign-orchestration/campaignService.js';
import { listPredictions, saveForecast } from '../src/features/campaign-intel/predictions.js';
import { campaignRunTagForBrief, readCampaignRunTag } from '../src/host/campaignRefs.js';
import { stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import { buildCampaignStudioSurface } from '../src/features/campaign-orchestration/surface.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import type { InterruptRecord, RunRecord } from '../src/types.js';
import { persistRecords } from '../src/features/campaign-connectors/performanceService.js';
import { computeDerived } from '../src/features/campaign-connectors/csvImport.js';
import { createCampaignSpendApproval } from '../src/host/approvalService.js';
import { nodes as channelNodes } from '../../../packs/feature.campaign-channels.nodes/index.mjs';

let BASE: string;
let server: http.Server;
let storage: Storage;
let TENANT: string;
let adminCookie: string;
let adminUser: string;
let orgA: string;
let orgB: string;
let n = 0;

function cookieFor(userId: string, personalTenant: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}

async function get<T = Record<string, unknown>>(path: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, { headers: { cookie: adminCookie } });
  const raw = await res.text();
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as T };
}

async function post<T = Record<string, unknown>>(path: string, body: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, { method: 'POST', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const raw = await res.text();
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as T };
}

async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}

async function campaignIn(orgId: string): Promise<MarketingCampaign> {
  const brief = await createBrief(TENANT, orgId, adminUser, {
    name: `Refill ${n++}`,
    productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
  });
  return (await ensureDraftCampaign(TENANT, brief, adminUser)).campaign;
}

async function runWith(metadata: Record<string, unknown>): Promise<string> {
  const now = new Date().toISOString();
  const run: RunRecord = { runId: `r-1154-${n++}`, workflowId: 'campaign-studio.channel.email-sequence', tenantId: TENANT, status: 'running', inputs: {}, metadata, configurable: {}, createdAt: now, updatedAt: now };
  await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
  return run.runId;
}

const taggedRun = (c: MarketingCampaign): Promise<string> =>
  runWith({ campaignOrchestration: stampCampaignRun(c, { role: 'stage' }), actingUserId: adminUser });

async function openGate(runId: string): Promise<string> {
  const interruptId = `int-1154-${n++}`;
  await storage.insertInterrupt({ interruptId, runId, nodeId: 'approve', kind: 'approval', token: randomBytes(8).toString('hex'), data: { prompt: 'Review the email sequence.' }, createdAt: new Date().toISOString() } as InterruptRecord);
  return interruptId;
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await setToggle('campaign-orchestration', true);
  await setToggle('campaign-brief', true);
  await setToggle('campaign-autopilot', false);
  const ws = await createWorkspace({ name: 'Northwind Agency', ownerSubject: 'oidc:gf1-owner' });
  TENANT = ws.tenantId;
  const admin = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gf1-admin', source: 'oidc' });
  adminUser = admin.userId;
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: admin.userId, displayName: 'Admin', roles: ['admin'] });
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  orgB = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client B' })).orgId;
  for (const o of [orgA, orgB]) await createMember({ tenantId: TENANT, orgId: o, subject: admin.userId, displayName: 'Admin', roles: ['editor'] });
  adminCookie = cookieFor(admin.userId, 'ws:home-gf1-admin');
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

describe('ADR 1154 D3 — a campaign exists from the first click', () => {
  const ORCH = '/host/openwop-app/campaign-orchestration';
  interface Created { campaign: { id: string; briefId: string; orgId: string; status: string; name: string }; brief?: { id: string; orgId: string } }

  it('POST /campaigns creates the brief and its draft campaign together', async () => {
    const r = await post<Created>(`${ORCH}/campaigns`, { orgId: orgA, name: 'Spring refill' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.brief).toMatchObject({ orgId: orgA });
    expect(r.body.campaign).toMatchObject({ briefId: r.body.brief?.id, orgId: orgA, status: 'draft', name: 'Spring refill' });
    // One row per brief: the stored campaign of that brief is this one.
    expect((await getCampaignByBrief(TENANT, r.body.brief!.id))?.id).toBe(r.body.campaign.id);
    expect((await get(`${ORCH}/campaigns/${r.body.campaign.id}`)).status).toBe(200);
  });

  it('confirming the brief brings its draft campaign up to date; a finalized one keeps its content', async () => {
    const made = await post<Created>(`${ORCH}/campaigns`, { orgId: orgA, name: 'Guided' });
    const { id, briefId } = made.body.campaign;
    expect((await getCampaign(TENANT, id))?.channels).toEqual([]);
    await mutateCampaign(TENANT, id, (c) => ({ ...c, name: 'Renamed by a person' }));
    const channels = (type: string) => ({ channels: [{ type, enabled: true, config: {} }] });
    // Editing alone changes nothing: the brief is still a draft.
    await updateBrief(TENANT, briefId, { productName: 'Bottle', personaIds: ['p-1'], messaging: { primaryValueProp: 'Cold' }, ...channels('ad_variants') }, adminUser);
    expect((await getCampaign(TENANT, id))?.channels).toEqual([]);

    await updateBrief(TENANT, briefId, { status: 'confirmed' }, adminUser);
    const synced = await getCampaign(TENANT, id);
    expect(synced).toMatchObject({ channels: ['ad_variants'], personaIds: ['p-1'], name: 'Renamed by a person', status: 'draft', version: 1 });
    // Confirming again writes nothing.
    await updateBrief(TENANT, briefId, { status: 'confirmed' }, adminUser);
    expect((await getCampaign(TENANT, id))?.updatedAt).toBe(synced?.updatedAt);

    await mutateCampaign(TENANT, id, (c) => ({ ...c, finalizedAt: new Date().toISOString() }));
    await updateBrief(TENANT, briefId, channels('email_sequence'), adminUser);
    await updateBrief(TENANT, briefId, { status: 'confirmed' }, adminUser);
    expect((await getCampaign(TENANT, id))?.channels).toEqual(['ad_variants']);
  });

  it('POST /campaigns needs a name and the brief toggle', async () => {
    expect((await post(`${ORCH}/campaigns`, { orgId: orgA })).status).toBe(400);
    await setToggle('campaign-brief', false);
    try {
      expect((await post(`${ORCH}/campaigns`, { orgId: orgA, name: 'Off' })).status).toBe(404);
    } finally {
      await setToggle('campaign-brief', true);
    }
  });

  it('for-brief gives an older brief its campaign once, and returns it after', async () => {
    const brief = await createBrief(TENANT, orgA, adminUser, { name: `Older ${n++}` });
    expect(await getCampaignByBrief(TENANT, brief.id)).toBeNull();
    const first = await post<Created>(`${ORCH}/campaigns/for-brief`, { briefId: brief.id });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await post<Created>(`${ORCH}/campaigns/for-brief`, { briefId: brief.id });
    expect(again.status).toBe(200);
    expect(again.body.campaign.id).toBe(first.body.campaign.id);
    expect((await post(`${ORCH}/campaigns/for-brief`, { briefId: 'no-such-brief' })).status).toBe(404);
  });

  it('a brief-step run tag names the campaign with role brief; no campaign, no tag', async () => {
    const c = await campaignIn(orgA);
    const tag = await campaignRunTagForBrief(TENANT, c.briefId, { role: 'brief' });
    expect(tag).toMatchObject({ campaignId: c.id, orgId: orgA, briefId: c.briefId, role: 'brief' });
    // The reader keeps the role (an unknown role is dropped by `readCampaignRunTag`).
    expect(readCampaignRunTag({ campaignOrchestration: tag })?.role).toBe('brief');
    const bare = await createBrief(TENANT, orgA, adminUser, { name: `Bare ${n++}` });
    expect(await campaignRunTagForBrief(TENANT, bare.id, { role: 'brief' })).toBeNull();
  });
});

describe('ADR-1346 P1 — the plan limit on active campaigns', () => {
  const ORCH = '/host/openwop-app/campaign-orchestration';
  interface Refusal { campaign?: { id: string }; details?: Record<string, unknown> }
  const billing = (status: 'on' | 'off'): Promise<unknown> => saveConfig({ id: 'billing', status, bucketUnit: 'tenant', salt: 'billing' }, 'test');
  const limit = (limits: Record<string, number>): void => { process.env.OPENWOP_BILLING_PLAN_LIMITS = JSON.stringify({ free: limits }); };
  beforeAll(() => billing('on'));
  afterEach(() => { delete process.env.OPENWOP_BILLING_PLAN_LIMITS; delete process.env.OPENWOP_BILLING_EXEMPT_TENANTS; });
  afterAll(() => billing('off'));
  const active = async (): Promise<number> => (await listCampaigns(TENANT)).filter((c) => !['completed', 'archived'].includes(c.status) && !c.pausedAfterEnd && !c.createdBy.startsWith('demo:')).length;
  const add = (name: string) => post<Refusal>(`${ORCH}/campaigns`, { orgId: orgA, name });
  const bareBrief = () => createBrief(TENANT, orgA, adminUser, { name: `Limit ${n++}` });

  it('the next campaign is refused at the limit on every way in, and no brief is left behind', async () => {
    const existing = await campaignIn(orgA);
    const waiting = await bareBrief();
    const max = (await active()) + 1;
    limit({ activeCampaigns: max });
    expect((await add('Last one that fits')).status).toBe(201);
    const briefs = (await listBriefs(TENANT)).length;
    const over = await add('One too many');
    expect(over.status, JSON.stringify(over.body)).toBe(403);
    expect(over.body.details).toMatchObject({ reason: 'plan_limit_reached', limitKey: 'activeCampaigns', limit: max, count: max, planPath: '/billing' });
    for (const r of [
      await post<Refusal>(`${ORCH}/campaigns/for-brief`, { briefId: waiting.id }),
      await post<Refusal>(`${ORCH}/campaigns/${existing.id}/follow-up`, {}),
    ]) expect(r.body.details, JSON.stringify(r.body)).toMatchObject({ reason: 'plan_limit_reached' });
    expect((await listBriefs(TENANT)).length).toBe(briefs);
    // A campaign that exists is returned as before.
    expect((await post<Refusal>(`${ORCH}/campaigns/for-brief`, { briefId: existing.briefId })).status).toBe(200);
    // Archiving one makes room.
    await updateCampaignStatus(TENANT, existing.id, 'archived');
    expect((await add('Fits again')).status).toBe(201);
  });

  it('bringing an ended campaign back needs a slot; pausing it never does and is no way round', async () => {
    const path = (id: string): string => `${ORCH}/campaigns/${id}`;
    const patch = async (id: string, body: unknown): Promise<{ status: number; body: Refusal }> => {
      const res = await fetch(`${BASE}${path(id)}`, { method: 'PATCH', headers: { cookie: adminCookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as Refusal }; // JSON boundary
    };
    for (const ended of ['completed', 'archived'] as const) {
      delete process.env.OPENWOP_BILLING_PLAN_LIMITS; // the last iteration ended at a limit of 0
      const c = await campaignIn(orgA);
      await updateCampaignStatus(TENANT, c.id, ended);
      limit({ activeCampaigns: await active() });
      for (const to of ['active', 'draft']) {
        const r = await patch(c.id, { status: to, name: 'Renamed' });
        expect(r.status, `${ended} to ${to}`).toBe(403);
        expect(r.body.details).toMatchObject({ reason: 'plan_limit_reached', limitKey: 'activeCampaigns' });
      }
      expect(await getCampaign(TENANT, c.id)).toMatchObject({ status: ended, name: c.name }); // nothing was written
      expect((await patch(c.id, { status: 'paused' })).status).toBe(200);
      expect((await patch(c.id, { status: 'active' })).status).toBe(403);
      limit({ activeCampaigns: (await active()) + 1 });
      expect((await patch(c.id, { status: 'active' })).status).toBe(200);
      limit({ activeCampaigns: 0 }); // one in use can always be paused and resumed
      expect((await patch(c.id, { status: 'paused' })).status).toBe(200);
      expect((await patch(c.id, { status: 'active' })).status).toBe(200);
    }
  });

  it('no number means no limit', async () => {
    limit({ clients: 0 });
    expect((await add('No number')).status).toBe(201);
  });

  it('sample campaigns are free, and a run cannot sign its campaign as sample data', async () => {
    limit({ activeCampaigns: await active() });
    await ensureDraftCampaign(TENANT, await bareBrief(), 'demo:campaign-showcase');
    const forged = await bareBrief();
    const surface = buildCampaignStudioSurface({ tenantId: TENANT, actingUserId: adminUser });
    await expect(surface.finalizeFromBrief({ briefId: forged.id, createdBy: 'demo:campaign-showcase' })).rejects.toMatchObject({ details: { reason: 'plan_limit_reached' } });
    expect(await getCampaignByBrief(TENANT, forged.id)).toBeNull();
    limit({ activeCampaigns: (await active()) + 1 });
    expect((await add('Fits beside the sample')).status).toBe(201);
  });
});

describe('ADR 1154 D6 — the launch checklist is a read on the campaign', () => {
  const path = (id: string): string => `/host/openwop-app/campaign-orchestration/campaigns/${id}/preflight`;

  it('answers with campaign-autopilot OFF, where the autopilot route 404s', async () => {
    const c = await campaignIn(orgA);
    const own = await get<{ preflight: { campaignId: string; ready: boolean; items: Array<{ id: string; status: string; blocking: boolean }> } }>(path(c.id));
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.preflight.campaignId).toBe(c.id);
    expect(own.body.preflight.items.map((i) => i.id)).toEqual(['brief', 'brief-complete', 'brief-setup', 'channel-features', 'goal']);
    expect(own.body.preflight.items.find((i) => i.id === 'brief')).toMatchObject({ status: 'ok', blocking: true });
    // No goal yet: a warning, never a blocker.
    expect(own.body.preflight.items.find((i) => i.id === 'goal')).toMatchObject({ status: 'warn', blocking: false });
    expect((await get(`/host/openwop-app/campaign-autopilot/campaigns/${c.id}/preflight`)).status).toBe(404);
  });

  it('is the same result the autopilot route returns once that toggle is on', async () => {
    const c = await campaignIn(orgA);
    await setToggle('campaign-autopilot', true);
    try {
      const own = await get<{ preflight: unknown }>(path(c.id));
      const auto = await get<{ preflight: unknown }>(`/host/openwop-app/campaign-autopilot/campaigns/${c.id}/preflight`);
      expect(auto.status).toBe(200);
      expect(own.body.preflight).toEqual(auto.body.preflight);
    } finally {
      await setToggle('campaign-autopilot', false);
    }
  });

  it('404s for an unknown campaign, and when campaign-orchestration is off', async () => {
    const c = await campaignIn(orgA);
    expect((await get(path('cmp_nope'))).status).toBe(404);
    await setToggle('campaign-orchestration', false);
    try {
      expect((await get(path(c.id))).status).toBe(404);
    } finally {
      await setToggle('campaign-orchestration', true);
    }
  });
});

describe('ADR 1154 D5 — a review carries its campaign', () => {
  interface Review { reviewId: string; campaignId?: string; runId?: string }
  const list = async (query = ''): Promise<Review[]> => {
    const r = await get<{ items: Review[] }>(`/host/openwop-app/reviews${query}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.items;
  };

  it('a gate on a campaign run names the campaign from the run tag; ?campaignId= keeps only its reviews', async () => {
    const a = await campaignIn(orgA);
    const b = await campaignIn(orgB);
    const gateA = await openGate(await taggedRun(a));
    const gateB = await openGate(await taggedRun(b));
    const plain = await openGate(await runWith({ actingUserId: adminUser }));

    const all = await list();
    const byId = new Map(all.map((r) => [r.reviewId, r]));
    expect(byId.get(`interrupt:${gateA}`)?.campaignId).toBe(a.id);
    expect(byId.get(`interrupt:${gateB}`)?.campaignId).toBe(b.id);
    // A run with no tag names no campaign (the field is absent, not empty).
    expect(byId.get(`interrupt:${plain}`)).toBeDefined();
    expect(byId.get(`interrupt:${plain}`)).not.toHaveProperty('campaignId');

    const onlyA = await list(`?campaignId=${encodeURIComponent(a.id)}`);
    expect(onlyA.map((r) => r.reviewId)).toEqual([`interrupt:${gateA}`]);
    // A filter narrows; an id that matches nothing lists nothing.
    expect(await list('?campaignId=cmp_nope')).toEqual([]);
  });

  it('gate data cannot name a campaign: only the run tag does', async () => {
    const a = await campaignIn(orgA);
    const runId = await runWith({ actingUserId: adminUser });
    const interruptId = `int-1154-${n++}`;
    await storage.insertInterrupt({ interruptId, runId, nodeId: 'approve', kind: 'approval', token: randomBytes(8).toString('hex'), data: { prompt: 'x', campaignId: a.id }, createdAt: new Date().toISOString() } as InterruptRecord);
    const onlyA = await list(`?campaignId=${encodeURIComponent(a.id)}`);
    expect(onlyA.map((r) => r.reviewId)).not.toContain(`interrupt:${interruptId}`);
  });

  it('a spend approval written for a campaign lists under it; one written without a campaign does not', async () => {
    const a = await campaignIn(orgA);
    const spend = (campaignId?: string) => createCampaignSpendApproval({
      tenantId: TENANT, orgId: orgA, spendKind: 'budget', platform: 'meta', adAccountId: 'act_1', dailyBudgetMinor: 5000,
      spendIdemKey: `k-1154-${n++}`, proposal: 'Raise the daily budget.', ...(campaignId ? { campaignId } : {}),
    });
    const named = await spend(a.id);
    const bare = await spend();
    const onlyA = await list(`?campaignId=${encodeURIComponent(a.id)}`);
    expect(onlyA.map((r) => r.reviewId)).toEqual([`approval:${named.approvalId}`]);
    expect(onlyA[0]?.campaignId).toBe(a.id);
    const all = new Map((await list()).map((r) => [r.reviewId, r]));
    expect(all.get(`approval:${bare.approvalId}`)).toBeDefined();
    expect(all.get(`approval:${bare.approvalId}`)).not.toHaveProperty('campaignId');
  });
});

describe('ADR 1154 D4 — a channel run records its outcome on its own campaign', () => {
  const record = (runId: string | undefined, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    buildCampaignStudioSurface({ tenantId: TENANT, ...(runId ? { runId } : {}) }).recordChannelOutcome(args) as Promise<Record<string, unknown>>;

  it('adTarget answers with the ad account of the run\'s own campaign, and only that one', async () => {
    const target = { platform: 'linkedin' as const, adAccountId: '777', landingUrl: 'https://acme.test/', dailyBudgetMinor: 1000, currency: 'USD' };
    const [mine, other] = [await campaignIn(orgA), await campaignIn(orgA)];
    await setCampaignAdTarget(TENANT, mine.id, target, adminUser);
    const read = async (runId?: string) => buildCampaignStudioSurface({ tenantId: TENANT, ...(runId ? { runId } : {}) }).adTarget({ campaignId: mine.id });
    expect(await read(await taggedRun(mine))).toEqual({ found: true, target });
    expect(await read(await taggedRun(other))).toEqual({ found: true, target: null });
    expect(await read()).toMatchObject({ found: false, error: { code: 'not_a_campaign_run' } });
  });

  it('writes the state under the run\'s own id, and never moves status', async () => {
    const c = await campaignIn(orgA);
    const runId = await taggedRun(c);
    expect(await record(runId, { channel: 'email_sequence', state: 'awaiting-review' })).toMatchObject({ recorded: true, changed: true, campaignId: c.id });
    const after = await getCampaign(TENANT, c.id);
    expect(after?.channelState?.email_sequence).toMatchObject({ runId, state: 'awaiting-review' });
    expect(after?.status).toBe('draft');
  });

  it('is idempotent by run and channel: a repeat changes nothing and keeps the first time', async () => {
    const c = await campaignIn(orgA);
    const runId = await taggedRun(c);
    await record(runId, { channel: 'email_sequence', state: 'approved' });
    const first = (await getCampaign(TENANT, c.id))?.channelState?.email_sequence;
    expect(await record(runId, { channel: 'email_sequence', state: 'approved' })).toMatchObject({ recorded: true, changed: false });
    expect((await getCampaign(TENANT, c.id))?.channelState?.email_sequence).toEqual(first);
  });

  it('a newer run of the same channel replaces the entry; another channel is untouched', async () => {
    const c = await campaignIn(orgA);
    const older = await taggedRun(c);
    const newer = await taggedRun(c);
    await record(older, { channel: 'email_sequence', state: 'rejected' });
    await record(older, { channel: 'social_posts', state: 'approved' });
    await record(newer, { channel: 'email_sequence', state: 'drafting' });
    const state = (await getCampaign(TENANT, c.id))?.channelState;
    expect(state?.email_sequence).toMatchObject({ runId: newer, state: 'drafting' });
    expect(state?.social_posts).toMatchObject({ runId: older, state: 'approved' });
  });

  // CMP-06 (ADR 1274 D3) — the record carries the core message the brief holds when the
  // run first records: the core its draft was made from. A stale core, or none, is
  // recorded as unknown (no kernelAt), never as a core the draft was not made from.
  it('CMP-06: records the brief\'s current core message; none when it has none or it is stale', async () => {
    const c = await campaignIn(orgA);
    const first = await taggedRun(c);
    await record(first, { channel: 'email_sequence', state: 'awaiting-review' });
    // Recorded as unknown (`null`), which every later record of this run keeps.
    expect((await getCampaign(TENANT, c.id))?.channelState?.email_sequence?.kernelAt).toBeNull();

    const withCore = await setKernel(TENANT, c.briefId, {
      headline: 'H', supportingStatement: 'S', proofPoints: ['P'], primaryCta: 'C', secondaryCta: '', tone: 't',
      channelTones: {}, sourceDocIds: [], generatedAt: '2026-12-20T10:00:00.000Z',
    });
    const second = await taggedRun(c);
    await record(second, { channel: 'email_sequence', state: 'awaiting-review' });
    expect((await getCampaign(TENANT, c.id))?.channelState?.email_sequence).toMatchObject({ runId: second, kernelAt: withCore!.kernel!.generatedAt });

    // The brief is confirmed, then edited: its core is stale, so a new run records none.
    await updateBrief(TENANT, c.briefId, { status: 'confirmed' }, adminUser);
    expect((await updateBrief(TENANT, c.briefId, { objective: 'Changed after approval' }, adminUser))?.kernelStale).toBe(true);
    const third = await taggedRun(c);
    await record(third, { channel: 'email_sequence', state: 'drafting' });
    expect((await getCampaign(TENANT, c.id))?.channelState?.email_sequence).toMatchObject({ runId: third, kernelAt: null });
  });

  it('an argument cannot name another campaign or run', async () => {
    const mine = await campaignIn(orgA);
    const theirs = await campaignIn(orgB);
    const runId = await taggedRun(mine);
    await record(runId, { channel: 'email_sequence', state: 'approved', campaignId: theirs.id, runId: 'r-forged' });
    expect((await getCampaign(TENANT, theirs.id))?.channelState).toBeUndefined();
    expect((await getCampaign(TENANT, mine.id))?.channelState?.email_sequence).toMatchObject({ runId, state: 'approved' });
  });

  it('refuses typed: an untagged run, no run, an unknown channel, an unknown state', async () => {
    const c = await campaignIn(orgA);
    const tagged = await taggedRun(c);
    const untagged = await runWith({ actingUserId: adminUser });
    expect(await record(untagged, { channel: 'email_sequence', state: 'approved' })).toMatchObject({ recorded: false, error: { code: 'not_a_campaign_run' } });
    expect(await record(undefined, { channel: 'email_sequence', state: 'approved' })).toMatchObject({ recorded: false, error: { code: 'not_a_campaign_run' } });
    expect(await record(tagged, { channel: 'billboard', state: 'approved' })).toMatchObject({ recorded: false, error: { code: 'unknown_channel' } });
    expect(await record(tagged, { channel: 'email_sequence', state: 'live' })).toMatchObject({ recorded: false, error: { code: 'unknown_state' } });
    expect((await getCampaign(TENANT, c.id))?.channelState).toBeUndefined();
  });
});

describe('ADR 1154 D4 — the channel pack node that makes the note', () => {
  const NODE = 'feature.campaign-channels.nodes.record-outcome';
  const note = (features: Record<string, unknown> | undefined, config: Record<string, unknown>) =>
    channelNodes[NODE]!({ config, inputs: {}, ...(features ? { features } : {}) });
  const surfaceFor = (runId: string) => ({ 'campaign-orchestration': buildCampaignStudioSurface({ tenantId: TENANT, runId }) });

  it('writes config.channel and config.state through the real surface, under the run\'s own id', async () => {
    const c = await campaignIn(orgA);
    const runId = await taggedRun(c);
    const out = await note(surfaceFor(runId), { channel: 'email_sequence', state: 'awaiting-review' });
    expect(out).toEqual({ status: 'success', outputs: { recorded: true, changed: true, channel: 'email_sequence', state: 'awaiting-review' } });
    expect((await getCampaign(TENANT, c.id))?.channelState?.email_sequence).toMatchObject({ runId, state: 'awaiting-review' });
    // The same run moving on replaces the state; a repeat changes nothing.
    await note(surfaceFor(runId), { channel: 'email_sequence', state: 'approved' });
    expect((await note(surfaceFor(runId), { channel: 'email_sequence', state: 'approved' })).outputs).toMatchObject({ recorded: true, changed: false });
    expect((await getCampaign(TENANT, c.id))?.channelState?.email_sequence).toMatchObject({ runId, state: 'approved' });
  });

  it('a channel run that is not a campaign run still succeeds, and says nothing was recorded', async () => {
    const untagged = await runWith({ actingUserId: adminUser });
    expect(await note(surfaceFor(untagged), { channel: 'email_sequence', state: 'approved' }))
      .toEqual({ status: 'success', outputs: { recorded: false, reason: 'not_a_campaign_run', channel: 'email_sequence', state: 'approved' } });
  });

  it('with Campaign orchestration off (no surface, or a disabled one) it succeeds and records nothing', async () => {
    const off = { status: 'success', outputs: { recorded: false, reason: 'orchestration_off', channel: 'email_sequence', state: 'approved' } };
    expect(await note(undefined, { channel: 'email_sequence', state: 'approved' })).toEqual(off);
    const disabled = { 'campaign-orchestration': { recordChannelOutcome: async () => { throw Object.assign(new Error('off'), { code: 'host_capability_disabled' }); } } };
    expect(await note(disabled, { channel: 'email_sequence', state: 'approved' })).toEqual(off);
  });

  it('fails typed on a channel or state outside the closed sets, and writes nothing', async () => {
    const c = await campaignIn(orgA);
    const runId = await taggedRun(c);
    expect(await note(surfaceFor(runId), { channel: 'billboard', state: 'approved' })).toMatchObject({ status: 'failed', error: { code: 'unknown_channel' } });
    expect(await note(surfaceFor(runId), { channel: 'email_sequence', state: 'live' })).toMatchObject({ status: 'failed', error: { code: 'unknown_state' } });
    expect(await note(surfaceFor(runId), {})).toMatchObject({ status: 'failed', error: { code: 'unknown_channel' } });
    expect((await getCampaign(TENANT, c.id))?.channelState).toBeUndefined();
  });

  it('any other throw from the surface is not swallowed', async () => {
    const broken = { 'campaign-orchestration': { recordChannelOutcome: async () => { throw new Error('storage down'); } } };
    await expect(note(broken, { channel: 'email_sequence', state: 'approved' })).rejects.toThrow('storage down');
  });
});

describe('ADR 1154 D7 — campaign-intel reads narrow to one campaign', () => {
  const row = (campaignName: string, impressions: number) => {
    const base = { spend: 100, impressions, clicks: 10, conversions: 1, revenue: 200 };
    return { platform: 'meta' as const, campaignName, adSet: 'a', date: '2026-07-01', ...base, ...computeDerived(base) };
  };
  interface Overview { funnel: Array<{ platform: string; impressions: number }> }
  /** A client of its own, so the whole-client count is this case's records only
   *  whatever order the cases run in (the attribution case also writes to orgA). */
  let client = '';
  const overview = (query: string) => get<Overview>(`/host/openwop-app/campaign-intel/overview?orgId=${encodeURIComponent(client)}${query}`);

  it('overview counts the whole client without the filter, and one campaign with it', async () => {
    await setToggle('campaign-intel', true);
    client = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client D7' })).orgId;
    await createMember({ tenantId: TENANT, orgId: client, subject: adminUser, displayName: 'Admin', roles: ['editor'] });
    const one = await campaignIn(client);
    const two = await campaignIn(client);
    await persistRecords(TENANT, client, [row('One', 1000)], 'csv', one.id);
    await persistRecords(TENANT, client, [row('Two', 300)], 'csv', two.id);

    const whole = await overview('');
    expect(whole.status, JSON.stringify(whole.body)).toBe(200);
    expect(whole.body.funnel).toEqual([expect.objectContaining({ platform: 'meta', impressions: 1300 })]);
    expect((await overview(`&campaignId=${encodeURIComponent(one.id)}`)).body.funnel).toEqual([expect.objectContaining({ impressions: 1000 })]);
    expect((await overview(`&campaignId=${encodeURIComponent(two.id)}`)).body.funnel).toEqual([expect.objectContaining({ impressions: 300 })]);
    // Another client's campaign id matches nothing in this client's records.
    const foreign = await campaignIn(orgB);
    expect((await overview(`&campaignId=${encodeURIComponent(foreign.id)}`)).body.funnel).toEqual([]);
  });

  // ADR 1305 D1 — the route passes limits to the one planner through the one
  // parser: a maximum holds, and a limit set it cannot honour is a typed 400.
  it('plan-budget honours a platform maximum and refuses limits it cannot honour', async () => {
    await setToggle('campaign-intel', true);
    const org = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client 1305' })).orgId;
    await createMember({ tenantId: TENANT, orgId: org, subject: adminUser, displayName: 'Admin', roles: ['editor'] });
    const day = (p: 'meta' | 'google', spend: number) => { const base = { spend, impressions: 1000, clicks: 10, conversions: 1, revenue: 200 }; return { platform: p, campaignName: 'C', adSet: 'a', date: '2026-07-01', ...base, ...computeDerived(base) }; };
    await persistRecords(TENANT, org, [day('google', 10), day('meta', 90)], 'csv');
    const plan = (limits?: unknown) => post<{ plan?: { unallocatedMinor: number; platforms: Array<{ platform: string; allocationMinor: number }> }; error?: { details?: Record<string, unknown> } }>(
      '/host/openwop-app/campaign-intel/plan-budget', { orgId: org, totalBudgetMinor: 100_000, targetConversions: 10, horizonDays: 28, ...(limits ? { limits } : {}) });
    const free = await plan();
    expect(free.status, JSON.stringify(free.body)).toBe(200);
    expect(free.body.plan!.platforms.map((x) => [x.platform, x.allocationMinor]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([['google', 90_000], ['meta', 10_000]]);
    const capped = await plan([{ platform: 'google', maxMinor: 40_000 }]);
    expect(capped.body.plan!.platforms.map((x) => [x.platform, x.allocationMinor]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([['google', 40_000], ['meta', 60_000]]);
    const refused = await plan([{ platform: 'tiktok', maxMinor: 1 }]);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('platform_without_history');
  });

  it('attribution keeps only the named campaign\'s row, with the same numbers as the whole report', async () => {
    await setToggle('campaign-intel', true);
    interface Report { rows: Array<{ campaignId: string; spend: number }>; unattributedConversions: number }
    const attribution = (query: string) => get<Report>(`/host/openwop-app/campaign-intel/attribution?orgId=${encodeURIComponent(orgA)}${query}`);
    // A second campaign's row, so the whole report has more than the named one
    // without leaning on another case having run first.
    const other = await campaignIn(orgA);
    await persistRecords(TENANT, orgA, [row('Other', 200)], 'csv', other.id);
    const one = await campaignIn(orgA);
    await persistRecords(TENANT, orgA, [row('Attributed', 500)], 'csv', one.id);

    const whole = await attribution('');
    expect(whole.status, JSON.stringify(whole.body)).toBe(200);
    expect(whole.body.rows.length).toBeGreaterThan(1);
    const mine = whole.body.rows.find((r) => r.campaignId === one.id);
    expect(mine?.spend).toBe(100);

    const narrowed = await attribution(`&campaignId=${encodeURIComponent(one.id)}`);
    expect(narrowed.body.rows).toEqual([mine]);
    expect(narrowed.body.unattributedConversions).toBe(whole.body.unattributedConversions);
    const foreign = await campaignIn(orgB);
    expect((await attribution(`&campaignId=${encodeURIComponent(foreign.id)}`)).body.rows).toEqual([]);
  });

  // Follow-up 2026-12-23: /pacing takes the same filter (rows only, like
  // /attribution). /forecast already did (routes.ts, the /budget read).
  it('pacing keeps only the named campaign\'s row; the client\'s unplanned count is unchanged', async () => {
    await setToggle('campaign-intel', true);
    interface Pacing { rows: Array<{ campaignId: string; spend: number }>; unplanned: number }
    const org = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client pacing' })).orgId;
    await createMember({ tenantId: TENANT, orgId: org, subject: adminUser, displayName: 'Admin', roles: ['editor'] });
    const pacing = (query: string) => get<Pacing>(`/host/openwop-app/campaign-intel/pacing?orgId=${encodeURIComponent(org)}${query}`);
    const budgeted = async (name: string) => {
      const c = await campaignIn(org);
      await mutateCampaign(TENANT, c.id, (cur) => ({ ...cur, budget: { totalMinor: 100_000, currency: 'USD' } as MarketingCampaign['budget'] }));
      await persistRecords(TENANT, org, [row(name, 100)], 'csv', c.id);
      return c;
    };
    const one = await budgeted('Paced one');
    const two = await budgeted('Paced two');
    await campaignIn(org); // no budget: counted as unplanned

    const whole = await pacing('');
    expect(whole.status, JSON.stringify(whole.body)).toBe(200);
    expect(whole.body.rows.map((r) => r.campaignId).sort()).toEqual([one.id, two.id].sort());
    const narrowed = await pacing(`&campaignId=${encodeURIComponent(one.id)}`);
    expect(narrowed.body.rows).toEqual([whole.body.rows.find((r) => r.campaignId === one.id)]);
    expect(narrowed.body.unplanned).toBe(whole.body.unplanned);
    expect(whole.body.unplanned).toBeGreaterThan(0);
    const foreign = await campaignIn(orgB);
    expect((await pacing(`&campaignId=${encodeURIComponent(foreign.id)}`)).body.rows).toEqual([]);
  });
});

// ADR 1305 D3/D4 (INT-03, INT-06) — saved plans and forecasts. The server computes
// what it saves, a campaign's current plan is named on the campaign, and a
// forecast's outcome is read fresh, with a missing day never a low score.
describe('ADR 1305 P2 — saved budget plans and forecasts', () => {
  type View = { predictionId: string; kind: string; campaignId?: string; createdBy: string; result: { platforms?: Array<{ platform: string; allocationMinor: number }> } };
  const day = (p: 'meta' | 'google', date: string, spend: number, conversions: number, campaignName = 'C', currency?: string) => {
    const base = { spend, impressions: 1000, clicks: 10, conversions, revenue: 200 };
    return { platform: p, campaignName, adSet: 'a', date, ...(currency ? { currency } : {}), ...base, ...computeDerived(base) };
  };
  const clientWithHistory = async (name: string) => {
    const org = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name })).orgId;
    await createMember({ tenantId: TENANT, orgId: org, subject: adminUser, displayName: 'Admin', roles: ['editor'] });
    await persistRecords(TENANT, org, [day('google', '2026-07-01', 10, 1), day('meta', '2026-07-01', 90, 1)], 'csv');
    return org;
  };
  const goal = { totalBudgetMinor: 100_000, targetConversions: 10, horizonDays: 28 };

  it('a plan saved to a campaign is the campaign\'s current plan, and is the same after a reload', async () => {
    await setToggle('campaign-intel', true);
    const org = await clientWithHistory('Client 1305 P2');
    const campaign = await campaignIn(org);
    const saved = await post<{ prediction: View }>('/host/openwop-app/campaign-intel/predictions', { orgId: org, kind: 'budget-plan', campaignId: campaign.id, goal: { ...goal, limits: [{ platform: 'google', maxMinor: 40_000 }] } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const p = saved.body.prediction;
    // Computed by the server's one planner, limits included; the caller sent no result.
    expect(p.result.platforms!.map((x) => [x.platform, x.allocationMinor]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([['google', 40_000], ['meta', 60_000]]);
    expect((await getCampaign(TENANT, campaign.id))!.budgetPlanId).toBe(p.predictionId);
    const list = () => get<{ predictions: View[]; currentPlanId?: string }>(`/host/openwop-app/campaign-intel/predictions?orgId=${encodeURIComponent(org)}&campaignId=${encodeURIComponent(campaign.id)}`);
    const first = await list();
    expect([first.status, first.body.currentPlanId, first.body.predictions.map((x) => x.predictionId)]).toEqual([200, p.predictionId, [p.predictionId]]);
    expect((await list()).body.predictions[0]).toEqual(first.body.predictions[0]);
    // A newer plan becomes current; the older one is kept.
    const second = (await post<{ prediction: View }>('/host/openwop-app/campaign-intel/predictions', { orgId: org, kind: 'budget-plan', campaignId: campaign.id, goal })).body.prediction;
    const after = (await list()).body;
    expect([after.currentPlanId, after.predictions.length]).toEqual([second.predictionId, 2]);
    // Deleting the campaign takes its predictions with it.
    await deleteCampaign(TENANT, campaign.id);
    expect((await get<{ predictions: View[] }>(`/host/openwop-app/campaign-intel/predictions?orgId=${encodeURIComponent(org)}`)).body.predictions).toEqual([]);
  });

  it('another client\'s campaign, a mixed-currency client and a bad kind are each refused, and nothing is saved', async () => {
    await setToggle('campaign-intel', true);
    const org = await clientWithHistory('Client 1305 P2 refusals');
    const foreign = await campaignIn(orgB);
    const save = (b: Record<string, unknown>) => post<{ error?: unknown }>('/host/openwop-app/campaign-intel/predictions', { orgId: org, ...b });
    const cross = await save({ kind: 'budget-plan', campaignId: foreign.id, goal });
    expect([cross.status, JSON.stringify(cross.body).includes('campaign_not_found')]).toEqual([404, true]);
    expect((await getCampaign(TENANT, foreign.id))!.budgetPlanId).toBeUndefined();
    expect((await save({ kind: 'plan', goal })).status).toBe(400);
    expect((await save({ kind: 'forecast', horizonDays: 0 })).status).toBe(400);
    const mixed = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client 1305 two currencies' })).orgId;
    await createMember({ tenantId: TENANT, orgId: mixed, subject: adminUser, displayName: 'Admin', roles: ['editor'] });
    await persistRecords(TENANT, mixed, [day('google', '2026-07-01', 10, 1, 'C', 'USD'), day('meta', '2026-07-01', 90, 1, 'C', 'EUR')], 'csv');
    const refused = await post('/host/openwop-app/campaign-intel/predictions', { orgId: mixed, kind: 'forecast' });
    expect([refused.status, JSON.stringify(refused.body).includes('currency_mixed')]).toEqual([400, true]);
    expect((await get<{ predictions: unknown[] }>(`/host/openwop-app/campaign-intel/predictions?orgId=${encodeURIComponent(org)}`)).body.predictions).toEqual([]);
  });

  it('a member who can only read the client can list saved plans but not save one', async () => {
    await setToggle('campaign-intel', true);
    const org = await clientWithHistory('Client 1305 P2 viewer');
    const viewer = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gf1-viewer-1305', source: 'oidc' });
    // Read-only in the workspace and in the client: nothing grants write anywhere.
    for (const o of [TENANT, org]) await createMember({ tenantId: TENANT, orgId: o, subject: viewer.userId, displayName: 'Viewer', roles: ['viewer'] });
    const cookie = cookieFor(viewer.userId, 'ws:home-gf1-viewer-1305');
    const asViewer = (method: 'GET' | 'POST', path: string, body?: unknown) => fetch(`${BASE}${path}`, { method, headers: { cookie, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const save = await asViewer('POST', '/host/openwop-app/campaign-intel/predictions', { orgId: org, kind: 'forecast' });
    expect(save.status).toBe(403);
    const read = await asViewer('GET', `/host/openwop-app/campaign-intel/predictions?orgId=${encodeURIComponent(org)}`);
    expect([read.status, ((await read.json()) as { predictions: unknown[] }).predictions]).toEqual([200, []]);
  });

  it('the hit rate appears from three finished forecast lines, and a line with a missing day does not count', async () => {
    await setToggle('campaign-intel', true);
    const org = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client 1305 accuracy' })).orgId;
    const feb = Array.from({ length: 14 }, (_, i) => `2026-02-${String(i + 1).padStart(2, '0')}`);
    await persistRecords(TENANT, org, ['C1', 'C2', 'C3'].flatMap((c) => feb.map((d) => day('meta', d, 10, 1, c))), 'csv');
    const saved = await saveForecast(TENANT, org, adminUser, 3, { now: new Date('2026-03-01T09:00:00Z') });
    expect([saved.windowStart, saved.windowEnd]).toEqual(['2026-03-01', '2026-03-03']);
    const march = ['2026-03-01', '2026-03-02', '2026-03-03'];
    // C1 and C2 land on 3, inside the 3..3 range; C3 is missing a day so far.
    await persistRecords(TENANT, org, [...march.flatMap((d) => [day('meta', d, 10, 1, 'C1'), day('meta', d, 10, 1, 'C2')]), day('meta', march[0]!, 10, 2, 'C3'), day('meta', march[1]!, 10, 2, 'C3')], 'csv');
    const later = new Date('2026-03-10T00:00:00Z');
    const two = await listPredictions(TENANT, org, { now: later });
    expect(two.accuracy).toBeUndefined();
    expect(two.predictions[0]!.outcomes!.map((o) => [o.campaignName, o.reason ?? null, o.inRange ?? null]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([['C1', null, true], ['C2', null, true], ['C3', 'days_missing', null]]);
    await persistRecords(TENANT, org, [day('meta', march[2]!, 10, 2, 'C3')], 'csv');
    expect((await listPredictions(TENANT, org, { now: later })).accuracy).toEqual({ finished: 3, inside: 2 });
  });
});

