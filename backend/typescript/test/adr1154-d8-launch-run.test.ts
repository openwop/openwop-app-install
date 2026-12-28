/**
 * ADR 1154 D8 — launch is a run.
 *
 * Real app (memory storage, cookie sessions) for the routes and the run; the
 * launch nodes with a stand-in ctx for the ad outcomes the platform writer can
 * return (the live status writer is not sandbox-verified, so a real call reads
 * `unsupported`).
 *
 *   - the launch plan blocks on a channel whose newest run is not approved and
 *     on a closed campaign; it lists paused ads (deduped, a row with no account
 *     counted apart) and the channels handed off as drafts;
 *   - `go-live` refuses a plan that is not ready (422, typed blockers), needs
 *     write access (403 for a viewer), and is gated by both toggles;
 *   - a ready campaign with no ads runs check → ads → active and ends `active`;
 *     a second go-live joins the live run;
 *   - `markLaunched` is refused to any run that is not the launch run;
 *   - `launch-ads`: updated/unchanged → activated; unsupported/no_connection →
 *     notActivated, run continues; requires_approval → suspends on the approval;
 *     a refusal fails the step typed `ads_launch_failed`;
 *   - the chain is check → ads → active, with the ads step classed ads.launch.
 *
 * Sabotage witnesses (each reds the named case):
 *   - `NOT_APPROVED` emptied in golive.ts: "the plan blocks…" and "go-live refuses…";
 *   - the `sourceRun.workflowId !== LAUNCH_CHAIN_ID` check removed: "markLaunched is refused…";
 *   - the `requires_approval` branch in launchAds made a notActivated: "a pending approval suspends…";
 *   - `failed.length > 0` check removed: "a refusal fails the step…".
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign, getCampaign, recordChannelOutcome, updateCampaignStatus } from '../src/features/campaign-orchestration/campaignService.js';
import { readCampaignRunTag, stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { buildCampaignAutopilotSurface } from '../src/features/campaign-autopilot/surface.js';
import { AUTOPILOT_CHAIN_ID, LAUNCH_CHAIN_ID } from '../src/features/campaign-autopilot/ids.js';
import { launchPlan } from '../src/features/campaign-autopilot/golive.js';
import { __putDispatchRecordForTests } from '../src/host/adsAdapter.js';
import { NODE_ACTION_CLASSES } from '../src/host/autonomyPolicy/actionClasses.js';
import { __resetIgnitionClaims } from '../src/host/ignitionGuard.js';
import { bareRunId } from './support/bareRunId.js';
import { launchAds, launchCheck, launchEmails, launchPages, markActive } from '../../../packs/feature.campaign-autopilot.nodes/index.mjs';

let BASE: string;
let server: http.Server;
let storage: Storage;
let TENANT: string;
let adminCookie: string;
let viewerCookie: string;
let adminUser: string;
let orgA: string;

function cookieFor(userId: string, personalTenant: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}

interface Res<T> { status: number; body: T }
async function call<T = Record<string, unknown>>(cookie: string, method: string, p: string, body?: unknown): Promise<Res<T>> {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as T };
}
const ap = (id: string, leaf: 'launch-plan' | 'go-live'): string => `/host/openwop-app/campaign-autopilot/campaigns/${encodeURIComponent(id)}/${leaf}`;

async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}

/** A campaign with a complete brief and the given channels, owned by orgA. */
async function campaignWith(types: string[]): Promise<MarketingCampaign> {
  const brief = await createBrief(TENANT, orgA, adminUser, {
    name: `Go live ${randomBytes(3).toString('hex')}`,
    productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: types.map((type) => ({ type, enabled: true, config: {} })),
  } as Parameters<typeof createBrief>[3]);
  return (await ensureDraftCampaign(TENANT, brief, adminUser)).campaign;
}

const runOf = async (runId: string) => storage.getRun(bareRunId(runId));
/** Every feature on: the launch plan's preflight read asks per feature. */
const ON = async (): Promise<boolean> => true;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['campaign-orchestration', 'campaign-autopilot']) await setToggle(id, true);
  const ws = await createWorkspace({ name: 'Golive Agency', ownerSubject: 'oidc:gl-owner' });
  TENANT = ws.tenantId;
  const admin = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gl-admin', source: 'oidc' });
  const viewer = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gl-viewer', source: 'oidc' });
  adminUser = admin.userId;
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: admin.userId, displayName: 'Admin', roles: ['viewer'] });
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: viewer.userId, displayName: 'Viewer', roles: ['viewer'] });
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  await createMember({ tenantId: TENANT, orgId: orgA, subject: admin.userId, displayName: 'Admin', roles: ['editor'] });
  await createMember({ tenantId: TENANT, orgId: orgA, subject: viewer.userId, displayName: 'Viewer', roles: ['viewer'] });
  adminCookie = cookieFor(admin.userId, 'ws:home-gl-admin');
  viewerCookie = cookieFor(viewer.userId, 'ws:home-gl-viewer');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 1154 D8 — the launch plan', () => {
  it('the plan blocks on an unapproved channel and a closed campaign, and lists ads and handoffs', async () => {
    const c = await campaignWith(['email_sequence', 'ad_variants', 'social_posts']);
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-email', state: 'approved' });
    await recordChannelOutcome(TENANT, c.id, 'social_posts', { runId: 'r-social', state: 'awaiting-review' });
    const base = { tenantId: TENANT, orgId: orgA, campaignId: c.id, briefId: c.briefId, createdAt: new Date().toISOString() };
    await __putDispatchRecordForTests({ ...base, platform: 'meta', platformCampaignId: 'pc-1', platformAdSetId: 's1', platformAdId: 'a1', adAccountId: 'act_1' });
    await __putDispatchRecordForTests({ ...base, platform: 'meta', platformCampaignId: 'pc-1', platformAdSetId: 's1', platformAdId: 'a2', adAccountId: 'act_1' });
    await __putDispatchRecordForTests({ ...base, platform: 'google', platformCampaignId: 'pc-2', platformAdSetId: 's2', platformAdId: 'a3' });

    let plan = await launchPlan(TENANT, (await getCampaign(TENANT, c.id))!, ON);
    expect(plan.ready).toBe(false);
    expect(plan.blockers).toEqual([{ reason: 'channel-not-approved', channel: 'social_posts', state: 'awaiting-review' }]);
    expect(plan.ads).toEqual([{ platform: 'meta', adAccountId: 'act_1', platformCampaignId: 'pc-1' }]);
    expect(plan.adsWithoutAccount).toBe(1);
    expect(plan.handoffs).toEqual([{ channel: 'email_sequence', state: 'approved' }]);

    await recordChannelOutcome(TENANT, c.id, 'social_posts', { runId: 'r-social', state: 'approved' });
    plan = await launchPlan(TENANT, (await getCampaign(TENANT, c.id))!, ON);
    expect(plan.ready).toBe(true);
    expect(plan.handoffs.map((h) => h.channel)).toEqual(['email_sequence', 'social_posts']);

    await updateCampaignStatus(TENANT, c.id, 'archived');
    plan = await launchPlan(TENANT, (await getCampaign(TENANT, c.id))!, ON);
    expect(plan.blockers).toEqual([{ reason: 'campaign-closed', status: 'archived' }]);
  });

  it('an incomplete brief blocks the launch with its missing fields (local walk, 2026-12-05)', async () => {
    // The walk's campaign: a brief with a name and a product, nothing else. It
    // went live, because the plan read no preflight. Now the brief items block.
    const brief = await createBrief(TENANT, orgA, adminUser, { name: `Thin ${randomBytes(3).toString('hex')}`, productName: 'Widget' } as Parameters<typeof createBrief>[3]);
    const c = (await ensureDraftCampaign(TENANT, brief, adminUser)).campaign;
    const plan = await launchPlan(TENANT, (await getCampaign(TENANT, c.id))!, ON);
    expect(plan.ready).toBe(false);
    expect(plan.blockers).toEqual([{ reason: 'preflight', item: 'brief-complete', missing: expect.arrayContaining(['personaIds', 'messaging.primaryValueProp', 'channels']) }]);
    const r = await call<{ details: { reason: string; blockers: unknown[] } }>(adminCookie, 'POST', ap(c.id, 'go-live'));
    expect(r.status).toBe(422);
    expect(r.body.details).toMatchObject({ reason: 'launch_not_ready', blockers: [{ reason: 'preflight', item: 'brief-complete' }] });
    expect((await getCampaign(TENANT, c.id))?.status).toBe('draft');
  });

  it('a rejected draft blocks as rejected, not as waiting for review', async () => {
    const c = await campaignWith(['email_sequence']);
    const now = new Date().toISOString();
    const runId = `r-rej-${randomBytes(4).toString('hex')}`;
    await storage.insertRun({ runId, workflowId: 'campaign-studio.channel.email-sequence', tenantId: TENANT, status: 'failed', inputs: {}, metadata: {}, configurable: {}, error: { code: 'approval_rejected', message: 'Rejected.' }, createdAt: now, updatedAt: now });
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId, state: 'awaiting-review' });
    const plan = await launchPlan(TENANT, (await getCampaign(TENANT, c.id))!, ON);
    expect(plan.blockers).toEqual([{ reason: 'channel-not-approved', channel: 'email_sequence', state: 'rejected' }]);
  });

  it('with no platform campaign, approved ad copy is a handoff; a channel no run recorded reads unknown', async () => {
    const c = await campaignWith(['ad_variants', 'landing_page']);
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId: 'r-ads', state: 'approved' });
    const plan = await launchPlan(TENANT, (await getCampaign(TENANT, c.id))!, ON);
    expect(plan.ready).toBe(true);
    expect(plan.ads).toEqual([]);
    expect(plan.handoffs).toEqual([{ channel: 'landing_page', state: 'unknown' }, { channel: 'ad_variants', state: 'approved' }]);
  });
});

describe('ADR 1154 D8 — go-live', () => {
  it('both toggles gate the routes, and a viewer cannot launch', async () => {
    const c = await campaignWith(['email_sequence']);
    for (const off of ['campaign-autopilot', 'campaign-orchestration']) {
      await setToggle(off, false);
      try {
        expect((await call(adminCookie, 'GET', ap(c.id, 'launch-plan'))).status, off).toBe(404);
        expect((await call(adminCookie, 'POST', ap(c.id, 'go-live'))).status, off).toBe(404);
      } finally { await setToggle(off, true); }
    }
    const view = await call<{ canLaunch: boolean }>(viewerCookie, 'GET', ap(c.id, 'launch-plan'));
    expect(view.status).toBe(200);
    expect(view.body.canLaunch).toBe(false);
    expect((await call<{ canLaunch: boolean }>(adminCookie, 'GET', ap(c.id, 'launch-plan'))).body.canLaunch).toBe(true);
    expect((await call(viewerCookie, 'POST', ap(c.id, 'go-live'))).status).toBe(403);
  });

  it('go-live refuses a plan that is not ready, with its blockers', async () => {
    const c = await campaignWith(['email_sequence']);
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-e', state: 'rejected' });
    const r = await call<{ error: string; details: { reason: string; blockers: unknown[] } }>(adminCookie, 'POST', ap(c.id, 'go-live'));
    expect(r.status).toBe(422);
    expect(r.body.details).toMatchObject({ reason: 'launch_not_ready', blockers: [{ reason: 'channel-not-approved', channel: 'email_sequence', state: 'rejected' }] });
    // Nothing was latched: once the channel is approved, a launch starts.
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-e2', state: 'approved' });
    expect((await call(adminCookie, 'POST', ap(c.id, 'go-live'))).status).toBe(201);
  });

  it('a ready campaign with no ads runs check → ads → active and ends active; a second go-live joins it', async () => {
    const c = await campaignWith(['email_sequence']);
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-ok', state: 'approved' });
    const first = await call<{ runId: string; reused: boolean }>(adminCookie, 'POST', ap(c.id, 'go-live'));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await call<{ runId: string; reused: boolean }>(adminCookie, 'POST', ap(c.id, 'go-live'));
    expect(again.body).toMatchObject({ runId: first.body.runId, reused: true });
    await vi.waitFor(async () => {
      expect((await runOf(first.body.runId))?.status).toBe('completed');
    }, { timeout: 15_000, interval: 50 });
    const run = await runOf(first.body.runId);
    expect(run?.workflowId).toBe(LAUNCH_CHAIN_ID);
    expect(readCampaignRunTag(run?.metadata as Record<string, unknown>)).toMatchObject({ campaignId: c.id, orgId: orgA, role: 'stage' });
    expect((await getCampaign(TENANT, c.id))?.status).toBe('active');
    // The run has ended: a later go-live starts a fresh one (and leaves the campaign active).
    await __resetIgnitionClaims();
    expect((await call(adminCookie, 'POST', ap(c.id, 'go-live'))).status).toBe(201);
  });

  it('markLaunched is refused to any run that is not the launch run', async () => {
    const c = await campaignWith(['email_sequence']);
    const now = new Date().toISOString();
    const other = { runId: `r-spine-${randomBytes(4).toString('hex')}`, workflowId: AUTOPILOT_CHAIN_ID, tenantId: TENANT, status: 'running' as const, inputs: {}, metadata: { campaignOrchestration: stampCampaignRun(c, { role: 'spine' }) }, configurable: {}, createdAt: now, updatedAt: now };
    await storage.insertRun(other);
    await expect(buildCampaignAutopilotSurface({ tenantId: TENANT, runId: other.runId, actingUserId: adminUser }).markLaunched({})).rejects.toMatchObject({ code: 'forbidden_scope', details: { reason: 'not_launch_run' } });
    expect((await getCampaign(TENANT, c.id))?.status).toBe('draft');

    const launch = { ...other, runId: `r-launch-${randomBytes(4).toString('hex')}`, workflowId: LAUNCH_CHAIN_ID, metadata: { campaignOrchestration: stampCampaignRun(c, { role: 'stage' }) } };
    await storage.insertRun(launch);
    const surface = buildCampaignAutopilotSurface({ tenantId: TENANT, runId: launch.runId, actingUserId: adminUser });
    await expect(surface.markLaunched({})).resolves.toEqual({ status: 'active', changed: true });
    await expect(surface.markLaunched({})).resolves.toEqual({ status: 'active', changed: false });
    await updateCampaignStatus(TENANT, c.id, 'completed');
    await expect(surface.markLaunched({})).rejects.toMatchObject({ code: 'conflict', details: { reason: 'campaign_closed' } });
  });
});

describe('ADR 1154 D8 — the launch nodes', () => {
  const ads = [
    { platform: 'meta', adAccountId: 'act_1', platformCampaignId: 'pc-1' },
    { platform: 'google', adAccountId: 'cust_2', platformCampaignId: 'pc-2' },
  ];
  const ctxWith = (outcomes: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => {
    const calls: unknown[] = [];
    let i = 0;
    return {
      calls,
      ctx: {
        runId: 'run-launch-1',
        features: { 'campaign-autopilot': { launchPlan: async () => ({ ready: true, blockers: [], ads, adsWithoutAccount: 0, handoffs: [] }) } },
        ads: { setDeliveryStatus: async (args: unknown) => { calls.push(args); return outcomes[i++] ?? { outcome: 'unchanged' }; } },
        ...extra,
      },
    };
  };

  it('launch-check refuses a plan that is not ready, typed with its blockers', async () => {
    const blockers = [{ reason: 'channel-not-approved', channel: 'email_sequence', state: 'awaiting-review' }];
    const out = await launchCheck({ features: { 'campaign-autopilot': { launchPlan: async () => ({ ready: false, blockers }) } } });
    expect(out).toMatchObject({ status: 'failed', error: { code: 'launch_not_ready', blockers } });
    expect(out.error?.message).toContain('email_sequence is awaiting-review');
  });

  it('activated and not-activated ads both let the run continue', async () => {
    const { ctx, calls } = ctxWith([{ outcome: 'updated', platform: 'meta', status: 'active' }, { outcome: 'unsupported', platform: 'google', reason: 'not_sandbox_verified' }]);
    const out = await launchAds(ctx);
    expect(out.status).toBe('success');
    expect(out.outputs?.activated).toEqual([{ ...ads[0], outcome: 'updated' }]);
    expect(out.outputs?.notActivated).toEqual([{ ...ads[1], reason: 'not_sandbox_verified' }]);
    expect(calls[0]).toEqual({ platform: 'meta', adAccountId: 'act_1', campaignId: 'pc-1', status: 'active', reason: { kind: 'launch', ref: 'run-launch-1' } });
  });

  it('a pending approval suspends the run on it', async () => {
    const suspend = vi.fn(async () => undefined);
    const { ctx } = ctxWith([{ outcome: 'unchanged' }, { outcome: 'requires_approval', approvalId: 'apr-9' }], { suspend });
    const out = await launchAds(ctx);
    expect(suspend).toHaveBeenCalledWith({ kind: 'external-event', key: 'approval:apr-9', approvalId: 'apr-9' });
    expect(out).toMatchObject({ status: 'failed', error: { code: 'spend_approval_pending' } });
  });

  it('a refusal fails the step typed, so the campaign is not marked active', async () => {
    const { ctx } = ctxWith([{ outcome: 'updated' }, { outcome: 'refused', error: 'cap_exceeded' }]);
    const out = await launchAds(ctx);
    expect(out).toMatchObject({ status: 'failed', error: { code: 'ads_launch_failed', failed: [{ ...ads[1], error: 'cap_exceeded' }] } });
  });

  it('turns on no ad when the plan is no longer ready (the campaign was completed after the check)', async () => {
    const { ctx, calls } = ctxWith([{ outcome: 'updated' }], {
      features: { 'campaign-autopilot': { launchPlan: async () => ({ ready: false, blockers: [{ reason: 'campaign-closed', status: 'completed' }], ads }) } },
    });
    const out = await launchAds(ctx);
    expect(out).toMatchObject({ status: 'failed', error: { code: 'launch_not_ready' } });
    expect(out.error?.message).toContain('the campaign is completed');
    expect(calls).toEqual([]);
  });

  it('an ad that may be running is reported as running, not as one that could not be turned on', async () => {
    const { ctx } = ctxWith([{ outcome: 'refused', error: 'ad_may_be_running', stopReason: 'campaign_paused' }, { outcome: 'refused', error: 'campaign_paused' }]);
    const out = await launchAds(ctx);
    expect(out).toMatchObject({ status: 'failed', error: { code: 'ads_may_be_running' } });
    expect(out.error?.message).toContain('1 of 2 ad campaigns may be running and spending. Check them on the platform: meta pc-1');
    expect(out.error?.message).toMatch(/1 of 2 ad campaigns could not be turned on: \S+ pc-2/);
  });

  it('a launch the platform left undecided says the ad may be running, not that it could not be turned on', async () => {
    const { ctx } = ctxWith([{ outcome: 'failed', error: 'timeout', mayBeRunning: true }, { outcome: 'refused', error: 'launch_outcome_unknown' }]);
    const out = await launchAds(ctx);
    expect(out).toMatchObject({ status: 'failed', error: { code: 'ads_may_be_running' } });
    expect(out.error?.message).toContain('did not confirm 2 of 2 ad campaigns, so they may be running and spending');
    expect(out.error?.message).toContain('meta pc-1 (timeout), google pc-2 (launch_outcome_unknown)');
    expect(out.error?.message).not.toContain('could not be turned on');
    expect(out.error?.message).not.toContain('campaign was stopped');
  });

  it('no ads needs no ads capability; mark-active reports the surface result', async () => {
    const out = await launchAds({ features: { 'campaign-autopilot': { launchPlan: async () => ({ ready: true, ads: [] }) } } });
    expect(out).toEqual({ status: 'success', outputs: { activated: [], notActivated: [], total: 0 } });
    expect(await markActive({ features: { 'campaign-autopilot': { markLaunched: async () => ({ status: 'active', changed: true }) } } }))
      .toEqual({ status: 'success', outputs: { status: 'active', changed: true } });
  });

  it('the chain is check → ads → active, and turning ads on is classed ads.launch', () => {
    const pack = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../examples/workflow-chain-packs/campaign-autopilot/pack.json'), 'utf8')) as { chains: Array<{ chainId: string; dag: { nodes: Array<{ id: string; typeId: string }>; edges: Array<{ from: string; to: string }> } }> };
    const chain = pack.chains.find((c) => c.chainId === LAUNCH_CHAIN_ID);
    expect(chain?.dag.nodes.map((n) => n.typeId)).toEqual([
      'feature.campaign-autopilot.nodes.launch-check@1.0.0',
      'feature.campaign-autopilot.nodes.launch-ads@1.0.0',
      'feature.campaign-autopilot.nodes.launch-pages@1.0.0',
      'feature.campaign-autopilot.nodes.launch-emails@1.0.0',
      'feature.campaign-autopilot.nodes.mark-active@1.0.0',
    ]);
    expect(chain?.dag.edges).toEqual([{ from: 'check', to: 'ads' }, { from: 'ads', to: 'pages' }, { from: 'pages', to: 'emails' }, { from: 'emails', to: 'active' }]);
    expect(NODE_ACTION_CLASSES['feature.campaign-autopilot.nodes.launch-ads']?.class).toBe('ads.launch');
    expect(NODE_ACTION_CLASSES['feature.campaign-autopilot.nodes.launch-pages']?.class).toBe('content.publish');
    expect(NODE_ACTION_CLASSES['feature.campaign-autopilot.nodes.launch-emails']?.class).toBe('email.campaign-send');
  });

  const runIdsSurface = { 'campaign-autopilot': { campaignRunIds: async () => ({ orgId: 'org-1', runIds: ['r-lp'] }) } };

  it('launch-pages submits each drafted page for review and leaves the rest', async () => {
    const submitPage = vi.fn(async (a: { pageId: string }) => (a.pageId === 'p-bad' ? { submitted: false, reason: 'not_found' } : { submitted: true, status: 'in_review' }));
    const listPagesCreatedBy = vi.fn(async () => ({ pages: [
      { pageId: 'p-1', title: 'Spring', status: 'draft' },
      { pageId: 'p-2', title: 'Old', status: 'published' },
      { pageId: 'p-bad', title: 'Gone', status: 'draft' },
    ] }));
    const out = await launchPages({ features: { ...runIdsSurface, cms: { listPagesCreatedBy, submitPage } } });
    expect(listPagesCreatedBy).toHaveBeenCalledWith({ orgId: 'org-1', runIds: ['r-lp'] });
    expect(submitPage).toHaveBeenCalledTimes(2);
    expect(out).toEqual({ status: 'success', outputs: {
      submitted: [{ pageId: 'p-1', title: 'Spring', status: 'in_review' }],
      unchanged: [{ pageId: 'p-2', title: 'Old', status: 'published' }],
      failed: [{ pageId: 'p-bad', title: 'Gone', error: 'not_found' }],
    } });
  });

  it('launch-emails submits each draft for review marked send-on-approval, and lists what it could not', async () => {
    const submitForReview = vi.fn(async (a: { campaignId: string }) => {
      if (a.campaignId === 'c-nosender') throw Object.assign(new Error('Set the sender address'), { code: 'validation_error' });
      return { campaignId: a.campaignId, status: 'in_review', approvalId: `appr-${a.campaignId}` };
    });
    const listCampaignEmails = vi.fn(async () => ({ campaigns: [{ campaignId: 'c-1', status: 'draft' }, { campaignId: 'c-2', status: 'sent' }, { campaignId: 'c-nosender', status: 'draft' }] }));
    const out = await launchEmails({ features: { ...runIdsSurface, email: { listCampaignEmails, submitForReview } } });
    expect(listCampaignEmails).toHaveBeenCalledWith({ orgId: 'org-1' });
    expect(submitForReview).toHaveBeenCalledWith({ orgId: 'org-1', campaignId: 'c-1', sendOnApproval: true });
    expect(out.outputs?.submitted).toEqual([{ campaignId: 'c-1', approvalId: 'appr-c-1', status: 'in_review' }]);
    expect(out.outputs?.unchanged).toEqual([{ campaignId: 'c-2', status: 'sent' }]);
    expect(out.outputs?.failed).toEqual([{ campaignId: 'c-nosender', error: 'validation_error', message: 'Set the sender address' }]);
  });

  it('with Email or the CMS surface absent, those steps skip cleanly', async () => {
    for (const node of [launchPages, launchEmails]) {
      expect(await node({ features: runIdsSurface })).toMatchObject({ status: 'success', outputs: { skipped: true, reason: 'feature_disabled' } });
    }
    // The host builds the surface even when the feature is off; every call then
    // refuses `host_capability_disabled`. That is a skip too, never a failed launch.
    const off = async () => { throw Object.assign(new Error('off'), { code: 'host_capability_disabled' }); };
    const offSurfaces = { ...runIdsSurface, cms: { listPagesCreatedBy: off, submitPage: off }, email: { listCampaignEmails: off, submitForReview: off } };
    for (const node of [launchPages, launchEmails]) {
      expect(await node({ features: offSurfaces })).toMatchObject({ status: 'success', outputs: { skipped: true, reason: 'feature_disabled' } });
    }
  });
});
