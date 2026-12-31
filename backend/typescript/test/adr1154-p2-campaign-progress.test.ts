/**
 * ADR 1154 P2 — a campaign's place on the guided path is a READ.
 *
 * Real app (memory storage, cookie sessions), real HTTP for the routes; the
 * fold itself is pure and is driven with real rows changed one field at a time.
 *
 *   Fold.   The six steps come out in order; the current step is the first one
 *           not done; a waiting decision outranks the path; a brief or approvals
 *           read that failed is `unknown`, never done and never not started; a
 *           brief of another client is no brief.
 *   Route.  `GET …/campaigns/:id/progress` returns that fold plus detail, counts
 *           an open gate on the campaign's own run as waiting, writes nothing,
 *           and 404s for an unknown campaign and with the toggle off.
 *   Home.   `GET …/home` lists each campaign with the SAME current step the
 *           workspace read gives, and a brief that has no campaign yet.
 *   Chat.   The Strategist's status tool returns the same fold for a campaign,
 *           and nothing without an acting user.
 *   Client requests (ADR 1154 P6). The home's "Needs you" and a campaign's Review
 *           step list the client requests that wait on the agency (questions to
 *           answer, a change ready to send), only those the caller may act on;
 *           with campaign-ops off they are `unavailable`, never "nothing waiting";
 *           a change sent for review counts in its campaign's waiting number.
 *           Sabotage: reading every client in the attention source (dropping the
 *           `mayAct` check) reds the editor case; not stamping the request's
 *           campaign on the change-set approval reds the waiting case.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief, getBrief, markKernelReview } from '../src/features/campaign-brief/briefService.js';
import type { CampaignBrief } from '../src/features/campaign-brief/types.js';
import { claimChannelRetry, claimChannelStart, ensureDraftCampaign, getCampaign, mutateCampaign, recordChannelOutcome, updateCampaignStatus } from '../src/features/campaign-orchestration/campaignService.js';
import { stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import { CAMPAIGN_STEPS, CHANNEL_OUTCOMES_RECORDED_SINCE, REASON_CODES, foldProgress, type CampaignProgress } from '../src/features/campaign-orchestration/progress.js';
import { onChannelRunTerminal } from '../src/features/campaign-orchestration/channelRejection.js';
import { runStatusTool } from '../src/features/campaign-orchestration/agentTools.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import type { InterruptRecord, RunRecord } from '../src/types.js';
import { registerCampaignAttention } from '../src/host/campaignAttention.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { createClient } from '../src/features/campaign-ops/clientService.js';
import { addAsset } from '../src/features/campaign-ops/assetService.js';
import { createRequest, recordInterpretation } from '../src/features/campaign-ops/requestService.js';
import { proposeChangeSet } from '../src/features/campaign-ops/changeSetService.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';

let BASE: string;
let server: http.Server;
let storage: Storage;
let TENANT: string;
let adminCookie: string;
let adminUser: string;
let orgA: string;
let orgB: string;
let n = 0;

const ORCH = '/host/openwop-app/campaign-orchestration';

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

async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}

async function briefIn(orgId: string): Promise<CampaignBrief> {
  return createBrief(TENANT, orgId, adminUser, {
    name: `Refill ${n++}`,
    productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
  });
}

async function campaignIn(orgId: string): Promise<{ campaign: MarketingCampaign; brief: CampaignBrief }> {
  const brief = await briefIn(orgId);
  return { campaign: (await ensureDraftCampaign(TENANT, brief, adminUser)).campaign, brief };
}

/** A tagged channel run of this campaign, running. */
async function channelRunOf(c: MarketingCampaign): Promise<string> {
  const now = new Date().toISOString();
  const run: RunRecord = {
    runId: `r-1154p2-${n++}`, workflowId: 'campaign-studio.channel.email-sequence', tenantId: TENANT, status: 'running', inputs: {},
    metadata: { campaignOrchestration: stampCampaignRun(c, { role: 'stage' }), actingUserId: adminUser }, configurable: {}, createdAt: now, updatedAt: now,
  };
  await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
  return run.runId;
}

async function openGateOn(c: MarketingCampaign): Promise<void> {
  const now = new Date().toISOString();
  const run: RunRecord = {
    runId: `r-1154p2-${n++}`, workflowId: 'campaign-studio.channel.email-sequence', tenantId: TENANT, status: 'running', inputs: {},
    metadata: { campaignOrchestration: stampCampaignRun(c, { role: 'stage' }), actingUserId: adminUser }, configurable: {}, createdAt: now, updatedAt: now,
  };
  await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
  await storage.insertInterrupt({ interruptId: `int-1154p2-${n++}`, runId: run.runId, nodeId: 'approve', kind: 'approval', token: randomBytes(8).toString('hex'), data: { prompt: 'Review the email sequence.' }, createdAt: now } as InterruptRecord);
}

const stateOf = (p: CampaignProgress, step: string): string | undefined => p.steps.find((s) => s.step === step)?.state;

/** A brief that asks for nothing more: complete, message approved, confirmed. */
const finished = (b: CampaignBrief): CampaignBrief => ({
  ...b, status: 'confirmed', brandId: 'brand-1', kbCollectionId: 'kb-1', kernelStale: false,
  kernel: { headline: 'Faster refills', supportingStatement: 'In a day.', proofPoints: ['9 in 10 reorder'], primaryCta: 'Reorder', secondaryCta: '', tone: 'warm', channelTones: {}, sourceDocIds: [], generatedAt: '2026-11-21T00:00:00.000Z' },
});
const GOAL = { outcome: { metric: 'purchases' as const, target: 500 }, version: 1 };

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await setToggle('campaign-orchestration', true);
  await setToggle('campaign-brief', true);
  const ws = await createWorkspace({ name: 'Northwind Agency', ownerSubject: 'oidc:gf2-owner' });
  TENANT = ws.tenantId;
  const admin = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gf2-admin', source: 'oidc' });
  adminUser = admin.userId;
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: admin.userId, displayName: 'Admin', roles: ['admin'] });
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  orgB = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client B' })).orgId;
  for (const o of [orgA, orgB]) await createMember({ tenantId: TENANT, orgId: o, subject: admin.userId, displayName: 'Admin', roles: ['editor'] });
  adminCookie = cookieFor(admin.userId, 'ws:home-gf2-admin');
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

describe('ADR 1154 D1 — the fold', () => {
  it('walks the path one step at a time as the records fill in', async () => {
    const { campaign, brief } = await campaignIn(orgA);

    // A fresh campaign: the brief exists but has no approved message.
    let p = foldProgress({ campaign, brief, waiting: 0 });
    expect(p.steps.map((s) => s.step)).toEqual([...CAMPAIGN_STEPS]);
    expect(p).toMatchObject({ current: 'brief', next: 'complete-brief' });
    expect(p.steps[0]).toMatchObject({ state: 'in-progress' });
    expect(p.steps[0]!.missing).toContain('message');
    // Setup is advice: named apart from what the step needs, never as missing.
    const bare = foldProgress({ campaign, brief: { ...brief, brandId: undefined, kbCollectionId: undefined } as unknown as CampaignBrief, waiting: 0 }).steps[0]!;
    expect(bare.recommended).toEqual(expect.arrayContaining(['brand', 'kb']));
    expect(bare.missing).not.toContain('brand');
    expect(bare.missing).not.toContain('kb');

    // Brief done; no goal and no plan.
    const done = finished(brief);
    p = foldProgress({ campaign, brief: done, waiting: 0 });
    expect(p).toMatchObject({ current: 'plan', next: 'set-goal' });
    expect(p.steps[1]).toMatchObject({ state: 'not-started', missing: ['goal', 'plan'] });

    // Goal set: the plan is half made.
    let c: MarketingCampaign = { ...campaign, goal: GOAL };
    p = foldProgress({ campaign: c, brief: done, waiting: 0 });
    expect(p).toMatchObject({ current: 'plan', next: 'make-plan' });
    expect(p.steps[1]).toMatchObject({ state: 'in-progress', missing: ['plan'] });

    // Plan done: channels have nothing yet.
    c = { ...c, productionPlanId: 'plan-1' };
    p = foldProgress({ campaign: c, brief: done, waiting: 0 });
    expect(p).toMatchObject({ current: 'create', next: 'draft-channels' });
    expect(p.steps[2]).toMatchObject({ state: 'not-started', channels: [{ channel: 'email_sequence', state: 'not-started' }] });
    expect(stateOf(p, 'review')).toBe('not-started');

    // The channel draft is approved: nothing waits, so the next move is to launch.
    c = { ...c, channelState: { email_sequence: { runId: 'r-1', state: 'approved', at: '2026-11-21T00:00:00.000Z' } } };
    p = foldProgress({ campaign: c, brief: done, waiting: 0 });
    expect(stateOf(p, 'create')).toBe('done');
    expect(stateOf(p, 'review')).toBe('done');
    expect(p).toMatchObject({ current: 'launch', next: 'launch' });

    // Live: launch is done and measuring has started.
    p = foldProgress({ campaign: { ...c, status: 'active' }, brief: done, waiting: 0 });
    expect(stateOf(p, 'launch')).toBe('done');
    expect(p).toMatchObject({ current: 'measure', next: 'view-results' });
    expect(foldProgress({ campaign: { ...c, status: 'paused' }, brief: done, waiting: 0 }).next).toBe('resume');
    expect(stateOf(foldProgress({ campaign: { ...c, status: 'completed' }, brief: done, waiting: 0 }), 'measure')).toBe('done');
  });

  // CMP-06 (ADR 1274 D3) — a draft made from a core message the brief no longer holds
  // is out of date: a different core, none, or one marked stale by a brief edit. With
  // no record of the core it was made from, it is never called out of date.
  it('CMP-06: a channel made from an older core message is out of date', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const done = finished(brief);
    const at = done.kernel!.generatedAt;
    const withState = (kernelAt?: string): MarketingCampaign => ({ ...campaign, goal: GOAL, productionPlanId: 'plan-1',
      channelState: { email_sequence: { runId: 'r-1', state: 'approved', at: '2026-11-21T00:00:00.000Z', ...(kernelAt ? { kernelAt } : {}) } } });
    const ch = (c: MarketingCampaign, b: CampaignBrief | null | 'unknown') => foldProgress({ campaign: c, brief: b, waiting: 0 }).steps[2]!.channels![0]!;
    expect(ch(withState(at), done)).not.toHaveProperty('outOfDate');
    expect(ch(withState('2026-01-01T00:00:00.000Z'), done)).toMatchObject({ outOfDate: true });
    expect(ch(withState(at), { ...done, kernelStale: true })).toMatchObject({ outOfDate: true });
    const noCore: CampaignBrief = { ...done };
    delete noCore.kernel;
    expect(ch(withState(at), noCore)).toMatchObject({ outOfDate: true });
    // Unknown is never out of date: no record of the core, or no readable brief.
    expect(ch(withState(), { ...done, kernelStale: true })).not.toHaveProperty('outOfDate');
    expect(ch(withState('2026-01-01T00:00:00.000Z'), 'unknown')).not.toHaveProperty('outOfDate');
  });

  // ADR 1274 D3 correction 2026-12-28 — "Next" never says launch over an approved draft
  // made from an earlier core message.
  it('CMP-06: an approved, out-of-date draft holds the Create step open until it is drafted again', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const done = finished(brief);
    const at = (kernelAt: string, over: Partial<MarketingCampaign> = {}, state: 'approved' | 'published' = 'approved'): MarketingCampaign => ({ ...campaign, goal: GOAL, productionPlanId: 'plan-1',
      channelState: { email_sequence: { runId: 'r-1', state, at: '2026-11-21T00:00:00.000Z', kernelAt } }, ...over });
    const old = '2026-01-01T00:00:00.000Z';
    const stale = foldProgress({ campaign: at(old), brief: done, waiting: 0 });
    expect(stale).toMatchObject({ current: 'create', next: 'redraft-out-of-date' });
    expect(stale.steps[2]).toMatchObject({ state: 'in-progress', reason: 'create_out_of_date' });
    expect(stateOf(stale, 'review')).toBe('in-progress');
    expect(foldProgress({ campaign: at(done.kernel!.generatedAt), brief: done, waiting: 0 })).toMatchObject({ current: 'launch', next: 'launch' });
    // Work already out, or a live campaign, is not sent back.
    expect(stateOf(foldProgress({ campaign: at(old, {}, 'published'), brief: done, waiting: 0 }), 'create')).toBe('done');
    expect(stateOf(foldProgress({ campaign: at(old, { status: 'active' }), brief: done, waiting: 0 }), 'create')).toBe('done');
  });

  it('CMP-06: a run records the core at its first record and keeps it for its later ones', async () => {
    const { campaign } = await campaignIn(orgA);
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-k', state: 'awaiting-review', kernelAt: 'core-1' });
    // The core changed while the draft waited: the approval of THAT draft keeps core-1.
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-k', state: 'approved', kernelAt: 'core-2' });
    expect((await getCampaign(TENANT, campaign.id))!.channelState!.email_sequence).toMatchObject({ runId: 'r-k', state: 'approved', kernelAt: 'core-1' });
    // A new run of the channel records its own.
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-k2', state: 'awaiting-review', kernelAt: 'core-2' });
    expect((await getCampaign(TENANT, campaign.id))!.channelState!.email_sequence).toMatchObject({ runId: 'r-k2', kernelAt: 'core-2' });
  });

  // Review of #7235: a later record must never fill in a core the run's first record
  // did not have, or a draft made from an old core reads as current.
  it('CMP-06: a run whose first record had no core stays unknown; a run under way before this existed is never filled in', async () => {
    const { campaign } = await campaignIn(orgA);
    const entry = async () => (await getCampaign(TENANT, campaign.id))!.channelState!.email_sequence!;
    // The core was stale (or there was none) when the draft first recorded …
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-u', state: 'awaiting-review' });
    expect((await entry()).kernelAt).toBeNull();
    // … and a new core is current when the same draft is approved: still unknown.
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-u', state: 'approved', kernelAt: 'core-new' });
    expect(await entry()).toMatchObject({ runId: 'r-u', state: 'approved', kernelAt: null });
    // A record written before this field existed (no value at all, not a claim).
    await mutateCampaign(TENANT, campaign.id, (c) => ({ ...c, channelState: { email_sequence: { runId: 'r-old', state: 'awaiting-review', at: '2026-12-01T00:00:00.000Z' } } }));
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-old', state: 'approved', kernelAt: 'core-new' });
    expect(await entry()).toMatchObject({ runId: 'r-old', state: 'approved', kernelAt: null });
  });

  it('CMP-06: a retried or started run records its own core at its first record, not the claim\'s', async () => {
    const { campaign } = await campaignIn(orgA);
    const entry = async () => (await getCampaign(TENANT, campaign.id))!.channelState!.email_sequence!;
    // A start claim, then the run's own first record.
    expect(await claimChannelStart(TENANT, campaign.id, 'email_sequence', { newRunId: 'r-s' })).toBe(true);
    expect(await entry()).toMatchObject({ runId: 'r-s', state: 'drafting', claimed: true });
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-s', state: 'drafting', kernelAt: 'core-1' });
    expect(await entry()).toMatchObject({ runId: 'r-s', state: 'drafting', kernelAt: 'core-1' });
    expect((await entry()).claimed).toBeUndefined();
    // It ends, a retry claims the channel for a new run, and that run records the core it was made from.
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-s', state: 'rejected', kernelAt: 'core-1' });
    expect(await claimChannelRetry(TENANT, campaign.id, 'email_sequence', { endedRunId: 'r-s', newRunId: 'r-r' })).toBe(true);
    expect(await entry()).toMatchObject({ runId: 'r-r', state: 'drafting', claimed: true });
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-r', state: 'awaiting-review', kernelAt: 'core-2' });
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-r', state: 'approved', kernelAt: 'core-3' });
    expect(await entry()).toMatchObject({ runId: 'r-r', state: 'approved', kernelAt: 'core-2' });
  });

  it('a live status alone is not a review: Review reads done only once every draft was decided (local walk, 2026-12-05)', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const done = finished(brief);
    const c: MarketingCampaign = { ...campaign, goal: GOAL, productionPlanId: 'plan-1' };
    // Active with no draft decided (set active by hand, or launched before the
    // launch gate read the brief): nothing was reviewed, so Review has not started.
    expect(stateOf(foldProgress({ campaign: { ...c, status: 'active' }, brief: done, waiting: 0 }), 'review')).toBe('not-started');
    // One draft decided and another still drafting: the review is under way.
    const two: MarketingCampaign = { ...c, status: 'active', channels: ['email_sequence', 'landing_page'],
      channelState: { email_sequence: { runId: 'r-1', state: 'rejected', at: '2026-11-21T00:00:00.000Z' }, landing_page: { runId: 'r-2', state: 'drafting', at: '2026-11-21T00:00:00.000Z' } } };
    expect(stateOf(foldProgress({ campaign: two, brief: done, waiting: 0 }), 'review')).toBe('in-progress');
    // Drafts this read cannot see (finalized before D4) stay unknown, never done.
    expect(stateOf(foldProgress({ campaign: { ...c, status: 'active', finalizedAt: '2026-11-01T00:00:00.000Z' }, brief: done, waiting: 0 }), 'review')).toBe('unknown');
  });

  it('a waiting decision is the next action, and Review needs you', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const c: MarketingCampaign = { ...campaign, goal: GOAL, productionPlanId: 'plan-1', channelState: { email_sequence: { runId: 'r-1', state: 'awaiting-review', at: '2026-11-21T00:00:00.000Z' } } };
    const p = foldProgress({ campaign: c, brief: finished(brief), waiting: 2 });
    expect(stateOf(p, 'create')).toBe('needs-you');
    expect(p.steps[3]).toMatchObject({ state: 'needs-you', waiting: 2 });
    expect(p).toMatchObject({ current: 'create', next: 'review-waiting' });
  });

  it('a draft noted as awaiting review needs you only while a review is waiting (D4 correction)', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const c: MarketingCampaign = { ...campaign, goal: GOAL, productionPlanId: 'plan-1', channelState: { email_sequence: { runId: 'r-1', state: 'awaiting-review', at: '2026-11-21T00:00:00.000Z' } } };
    // Nothing is waiting: the run was rejected or stopped, so there is no decision to find.
    const none = foldProgress({ campaign: c, brief: finished(brief), waiting: 0 });
    expect(stateOf(none, 'create')).toBe('in-progress');
    expect(none).toMatchObject({ current: 'create', next: 'draft-channels' });
    // The approvals read failed: the stored note stands.
    expect(stateOf(foldProgress({ campaign: c, brief: finished(brief), waiting: 'unknown' }), 'create')).toBe('needs-you');
  });

  it('a rejected draft sends the user back to redo it', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const c: MarketingCampaign = { ...campaign, goal: GOAL, productionPlanId: 'plan-1', channelState: { email_sequence: { runId: 'r-1', state: 'rejected', at: '2026-11-21T00:00:00.000Z' } } };
    expect(foldProgress({ campaign: c, brief: finished(brief), waiting: 0 })).toMatchObject({ current: 'create', next: 'redo-rejected' });
  });

  it('a pre-0941 row with neither stamp has unknown creation and review progress', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    // This fold consumes a historical record shape; it does not recreate an old writer.
    const legacy: MarketingCampaign = { ...campaign };
    delete legacy.ignitedAt;
    delete legacy.finalizedAt;
    delete legacy.channelState;
    expect(legacy).not.toHaveProperty('ignitedAt');
    expect(legacy).not.toHaveProperty('finalizedAt');
    expect(legacy).not.toHaveProperty('channelState');
    expect(legacy.channels).toEqual(['email_sequence']);

    const p = foldProgress({ campaign: legacy, brief, waiting: 0 });
    expect(stateOf(p, 'create')).toBe('unknown');
    expect(stateOf(p, 'review')).toBe('unknown');
  });

  it('an actual ignition draft without outcomes remains not started', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    expect(await getCampaign(TENANT, campaign.id)).toEqual(campaign);
    expect(campaign.ignitedAt?.length).toBeGreaterThan(0);
    expect(campaign.finalizedAt).toBeUndefined();
    expect(campaign.channelState).toBeUndefined();
    expect(campaign.channels).toEqual(['email_sequence']);

    const p = foldProgress({ campaign, brief, waiting: 0 });
    expect(stateOf(p, 'create')).toBe('not-started');
    expect(stateOf(p, 'review')).toBe('not-started');
  });

  it('what could not be read is unknown: never done, never not started', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const c: MarketingCampaign = { ...campaign, goal: GOAL, productionPlanId: 'plan-1' };

    let p = foldProgress({ campaign: c, brief: 'unknown', waiting: 0 });
    expect(stateOf(p, 'brief')).toBe('unknown');
    expect(p.current).toBe('brief');

    p = foldProgress({ campaign: c, brief: finished(brief), waiting: 'unknown' });
    expect(stateOf(p, 'review')).toBe('unknown');

    // Finalized before channel outcomes were recorded: drafts exist that this read cannot see.
    p = foldProgress({ campaign: { ...c, finalizedAt: '2026-10-01T00:00:00.000Z' }, brief: finished(brief), waiting: 0 });
    expect(stateOf(p, 'create')).toBe('unknown');
    expect(stateOf(p, 'review')).toBe('unknown');
    expect(p.current).toBe('create');
  });

  it('a campaign finalized after outcomes were recorded, with no channel run yet, is not started (D4 correction)', async () => {
    // MEASURED in production 2026-12-04: a campaign finalized minutes earlier
    // read "drafts were made before drafts were recorded" until its first run.
    const { campaign, brief } = await campaignIn(orgA);
    const c: MarketingCampaign = { ...campaign, goal: GOAL, productionPlanId: 'plan-1', finalizedAt: '2026-12-04T19:40:00.000Z' };
    expect(Date.parse(c.finalizedAt as string)).toBeGreaterThan(Date.parse(CHANNEL_OUTCOMES_RECORDED_SINCE));
    const p = foldProgress({ campaign: c, brief: finished(brief), waiting: 0 });
    expect(stateOf(p, 'create')).toBe('not-started');
    expect(stateOf(p, 'review')).toBe('not-started');
    // The boundary itself: an instant before the cutoff is still unknown.
    const before = new Date(Date.parse(CHANNEL_OUTCOMES_RECORDED_SINCE) - 1).toISOString();
    expect(stateOf(foldProgress({ campaign: { ...c, finalizedAt: before }, brief: finished(brief), waiting: 0 }), 'create')).toBe('unknown');
  });

  it('a brief of another client is no brief for this campaign', async () => {
    const { campaign } = await campaignIn(orgA);
    const foreign = finished(await briefIn(orgB));
    const p = foldProgress({ campaign, brief: foreign, waiting: 0 });
    expect(p.steps[0]).toMatchObject({ state: 'not-started' });
    expect(p.next).toBe('write-brief');
  });
});

describe('ADR 1246 D6 — a reason code on every step that is not done', () => {
  const reasonOf = (p: CampaignProgress, step: string): string | undefined => p.steps.find((s) => s.step === step)?.reason;
  /** Every not-done step carries exactly one known code; a done step carries none. */
  const wellFormed = (p: CampaignProgress): void => {
    for (const s of p.steps) {
      if (s.state === 'done') expect(s.reason, s.step).toBeUndefined();
      else expect(REASON_CODES as readonly string[], `${s.step} ${s.state}`).toContain(s.reason);
    }
  };

  it('names why each step stands where it does, along the whole path', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const done = finished(brief);
    const cases: Array<[CampaignProgress, Record<string, string | undefined>]> = [
      [foldProgress({ campaign, brief: null, waiting: 0 }), { brief: 'brief_missing', plan: 'plan_goal_missing', create: 'create_not_started', review: 'review_drafts_pending', launch: 'launch_earlier_steps', measure: 'measure_not_live' }],
      [foldProgress({ campaign, brief: 'unknown', waiting: 'unknown' }), { brief: 'brief_unreadable', review: 'review_unreadable' }],
      [foldProgress({ campaign, brief, waiting: 0 }), { brief: 'brief_message_missing' }],
      [foldProgress({ campaign, brief: { ...brief, productName: '' }, waiting: 0 }), { brief: 'brief_incomplete' }],
      [foldProgress({ campaign, brief: { ...done, kernelReview: { runId: 'r-k' } } as unknown as CampaignBrief, waiting: 0 }), { brief: 'brief_message_waiting' }],
      [foldProgress({ campaign, brief: { ...done, status: 'draft' }, waiting: 0 }), { brief: 'brief_not_confirmed' }],
      [foldProgress({ campaign: { ...campaign, goal: GOAL }, brief: done, waiting: 0 }), { brief: undefined, plan: 'plan_plan_missing' }],
      [foldProgress({ campaign: { ...campaign, goal: GOAL, productionPlanId: 'p', channels: [] }, brief: done, waiting: 0 }), { create: 'create_no_channels' }],
      [foldProgress({ campaign: { ...campaign, goal: GOAL, productionPlanId: 'p', channelState: { email_sequence: { runId: 'r', state: 'awaiting-review', at: '2026-12-10T00:00:00.000Z' } } }, brief: done, waiting: 1 }),
        { create: 'create_waiting_review', review: 'review_waiting' }],
      [foldProgress({ campaign: { ...campaign, goal: GOAL, productionPlanId: 'p', channelState: { email_sequence: { runId: 'r', state: 'rejected', at: '2026-12-10T00:00:00.000Z' } } }, brief: done, waiting: 0 }),
        { create: 'create_rejected', review: 'review_drafts_pending' }],
      [foldProgress({ campaign: { ...campaign, goal: GOAL, productionPlanId: 'p', channelState: { email_sequence: { runId: 'r', state: 'drafting', at: '2026-12-10T00:00:00.000Z' } } }, brief: done, waiting: 0 }),
        { create: 'create_drafting' }],
      [foldProgress({ campaign: { ...campaign, goal: GOAL, productionPlanId: 'p', finalizedAt: '2026-10-01T00:00:00.000Z' }, brief: done, waiting: 0 }), { create: 'create_unreadable' }],
    ];
    const approved = { ...campaign, goal: GOAL, productionPlanId: 'p', channelState: { email_sequence: { runId: 'r', state: 'approved' as const, at: '2026-12-10T00:00:00.000Z' } } };
    cases.push(
      [foldProgress({ campaign: approved, brief: done, waiting: 0 }), { create: undefined, review: undefined, launch: 'launch_ready', measure: 'measure_not_live' }],
      [foldProgress({ campaign: { ...approved, status: 'active' }, brief: done, waiting: 0 }), { launch: undefined, measure: 'measure_live' }],
      [foldProgress({ campaign: { ...approved, status: 'paused' }, brief: done, waiting: 0 }), { measure: 'measure_paused' }],
      [foldProgress({ campaign: { ...approved, status: 'completed' }, brief: done, waiting: 0 }), { measure: undefined }],
    );
    for (const [p, want] of cases) {
      wellFormed(p);
      for (const [step, code] of Object.entries(want)) expect(reasonOf(p, step), `${step} in ${JSON.stringify(want)}`).toBe(code);
    }
  });

  it('the route returns the codes the fold gives', async () => {
    const { campaign } = await campaignIn(orgA);
    const p = (await get<{ progress: CampaignProgress }>(`${ORCH}/campaigns/${campaign.id}/progress`)).body.progress;
    wellFormed(p);
    expect(reasonOf(p, 'brief')).toBe('brief_message_missing');
    expect(reasonOf(p, 'launch')).toBe('launch_earlier_steps');
  });
});

describe('ADR 1154 D1 — GET …/campaigns/:id/progress', () => {
  interface Body { progress: CampaignProgress & { detail: Record<string, { status: string; value?: Record<string, unknown> }> } }

  it('returns the fold of the stored rows plus detail, and writes nothing', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const before = await getCampaign(TENANT, campaign.id);
    const r = await get<Body>(`${ORCH}/campaigns/${campaign.id}/progress`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { detail, ...fold } = r.body.progress;
    expect(fold).toEqual(foldProgress({ campaign, brief, waiting: 0 }));
    expect(detail.preflight).toMatchObject({ status: 'ok', value: { campaignId: campaign.id } });
    // Campaign Studio CMP-08 — the launch estimate rides the same read: one row per
    // channel of the campaign, in order, and a total that is a number or null (never absent).
    expect(detail.estimate.status).toBe('ok');
    const est = (detail.estimate as unknown as { value: { channels: Array<{ channel: string }>; floorUsd: number | null } }).value;
    expect(est.channels.map((c) => c.channel)).toEqual(campaign.channels);
    expect(est.floorUsd === null || typeof est.floorUsd === 'number').toBe(true);
    expect(detail.runs).toEqual({ status: 'ok', value: { count: 0 } });
    expect(detail.reviewWindows).toEqual({ status: 'ok', value: { count: 0 } });
    expect(detail.plans).toEqual({ status: 'ok', value: { count: 0 } });
    // With the canvas feature off the section says so; it is not shown as zero plans.
    await setToggle('campaign-studio', false);
    try {
      const off = await get<Body>(`${ORCH}/campaigns/${campaign.id}/progress`);
      expect(off.body.progress.detail.plans).toEqual({ status: 'unavailable' });
      expect(off.body.progress.current).toBe(fold.current);
    } finally {
      await setToggle('campaign-studio', true);
    }
    expect(await getCampaign(TENANT, campaign.id)).toEqual(before);
    expect((await getBrief(TENANT, brief.id))?.updatedAt).toBe(brief.updatedAt);
  });

  it('names the channels whose run ended before approval: rejected, stopped, and not a run still waiting', async () => {
    const { campaign } = await campaignIn(orgA);
    const ended = async (): Promise<unknown> => (await get<Body>(`${ORCH}/campaigns/${campaign.id}/progress`)).body.progress.detail.channelRuns;
    expect(await ended()).toEqual({ status: 'ok', value: { ended: [] } });
    const runId = await channelRunOf(campaign);
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId, state: 'awaiting-review' });
    // Still waiting at its gate: not ended.
    expect(await ended()).toEqual({ status: 'ok', value: { ended: [] } });
    await storage.updateRun(runId, { status: 'failed', error: { code: 'approval_rejected', message: 'Rejected.' } });
    expect(await ended()).toEqual({ status: 'ok', value: { ended: [{ channel: 'email_sequence', how: 'rejected' }] } });
    await storage.updateRun(runId, { status: 'failed', error: { code: 'provider_error', message: 'Down.' } });
    expect(await ended()).toEqual({ status: 'ok', value: { ended: [{ channel: 'email_sequence', how: 'stopped' }] } });
    await storage.updateRun(runId, { status: 'cancelled' });
    expect(await ended()).toEqual({ status: 'ok', value: { ended: [{ channel: 'email_sequence', how: 'stopped' }] } });
    // An approved channel is settled, whatever became of its run afterwards.
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId, state: 'approved' });
    expect(await ended()).toEqual({ status: 'ok', value: { ended: [] } });
    // A note whose run no longer exists reads as stopped, never as waiting.
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId: 'r-gone', state: 'awaiting-review' });
    expect(await ended()).toEqual({ status: 'ok', value: { ended: [{ channel: 'email_sequence', how: 'stopped' }] } });
  });

  // ADR 1154 D4 (correction 2026-12-26). Sabotage: `onChannelRunTerminal` returning before
  // its write reds the recorded state; `withRejectedChannels` returning its input reds the
  // first progress read; dropping its `waiting` guard changes nothing here (it saves reads).
  it('a rejected draft is recorded on its channel, and reads as rejected on the page, the home and in chat even before that', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    await mutateCampaign(TENANT, campaign.id, (c) => ({ ...c, goal: GOAL, productionPlanId: 'plan-1' }));
    const runId = await channelRunOf(campaign);
    await recordChannelOutcome(TENANT, campaign.id, 'email_sequence', { runId, state: 'awaiting-review', kernelAt: 'core-1' });
    await storage.updateRun(runId, { status: 'failed', error: { code: 'approval_rejected', message: 'Rejected.' } });
    const reads = async (): Promise<Array<string | undefined>> => {
      const page = (await get<Body>(`${ORCH}/campaigns/${campaign.id}/progress`)).body.progress;
      const home = (await get<{ home: { campaigns: Array<{ id: string; steps: Array<{ step: string; reason?: string }> }> } }>(`${ORCH}/home`)).body.home;
      const chat = JSON.parse((await runStatusTool({ campaignId: campaign.id }, { tenantId: TENANT, actingUserId: adminUser } as never)).content) as { progress: CampaignProgress };
      return [page.steps[2]!.reason, home.campaigns.find((c) => c.id === campaign.id)?.steps[2]?.reason, chat.progress.steps[2]!.reason];
    };
    // The run-end notice never arrived (or the draft was rejected before it existed).
    expect(await reads()).toEqual(['create_rejected', 'create_rejected', 'create_rejected']);
    expect((await getCampaign(TENANT, campaign.id))!.channelState!.email_sequence!.state).toBe('awaiting-review');
    // Only a failure by rejection is one.
    await onChannelRunTerminal(runId, 'cancelled');
    expect((await getCampaign(TENANT, campaign.id))!.channelState!.email_sequence!.state).toBe('awaiting-review');
    await onChannelRunTerminal(runId, 'failed');
    const after = (await getCampaign(TENANT, campaign.id))!;
    expect(after.channelState!.email_sequence).toMatchObject({ runId, state: 'rejected', kernelAt: 'core-1' });
    expect(foldProgress({ campaign: after, brief: finished(brief), waiting: 0 }).next).toBe('redo-rejected');
    expect(await reads()).toEqual(['create_rejected', 'create_rejected', 'create_rejected']);
    // The page still offers the retry, and a retried channel is not marked by the old run.
    expect((await get<Body>(`${ORCH}/campaigns/${campaign.id}/progress`)).body.progress.detail.channelRuns).toEqual({ status: 'ok', value: { ended: [{ channel: 'email_sequence', how: 'rejected' }] } });
    expect(await claimChannelRetry(TENANT, campaign.id, 'email_sequence', { endedRunId: runId, newRunId: 'r-again' })).toBe(true);
    await onChannelRunTerminal(runId, 'failed');
    expect((await getCampaign(TENANT, campaign.id))!.channelState!.email_sequence).toMatchObject({ runId: 'r-again', state: 'drafting' });
  });

  // Prod acceptance walk, 2026-12-27: the Brief step stayed "Needs you" after the
  // generated message was rejected, because progress trusted the brief's
  // `kernelReview` marker, which nothing clears on a reject. Sabotage: folding the
  // stored brief (no `withLiveKernelReview`) in any one reader reds its entry in
  // the rejected expectation; a predicate that ignores the run's tenant reds the
  // last one.
  it('a generated message is waiting only while its run is at the gate: page, home and chat agree, and nothing is written', async () => {
    const { campaign, brief } = await campaignIn(orgA);
    const now = new Date().toISOString();
    const runId = `r-kernel-${n++}`;
    await insertRunWithStartContext(storage, { runId, workflowId: 'campaign-studio.messaging-kernel', tenantId: TENANT, status: 'waiting-approval', inputs: { briefId: brief.id }, metadata: { actingUserId: adminUser }, configurable: {}, createdAt: now, updatedAt: now } as RunRecord, { admission: { plan: 'exempt:test-fixture' } });
    expect(await markKernelReview(TENANT, brief.id, runId)).toBe(true);
    const reads = async (): Promise<Array<[string | undefined, string | undefined]>> => {
      const page = (await get<Body>(`${ORCH}/campaigns/${campaign.id}/progress`)).body.progress;
      const home = (await get<{ home: { campaigns: Array<{ id: string; steps: Array<{ step: string; state: string; reason?: string }> }> } }>(`${ORCH}/home`)).body.home;
      const chat = JSON.parse((await runStatusTool({ campaignId: campaign.id }, { tenantId: TENANT, actingUserId: adminUser } as never)).content) as { progress: CampaignProgress };
      const homeBrief = home.campaigns.find((c) => c.id === campaign.id)?.steps[0];
      return [[page.steps[0]!.state, page.steps[0]!.reason], [homeBrief?.state, homeBrief?.reason], [chat.progress.steps[0]!.state, chat.progress.steps[0]!.reason]];
    };
    const waiting: [string, string] = ['needs-you', 'brief_message_waiting'];
    expect(await reads()).toEqual([waiting, waiting, waiting]);
    expect((await get<Body>(`${ORCH}/campaigns/${campaign.id}/progress`)).body.progress.next).toBe('approve-message');

    // Rejected: the run fails at its gate. The brief still holds the marker.
    await storage.updateRun(runId, { status: 'failed', error: { code: 'approval_rejected', message: 'Rejected.' } });
    const open: [string, string] = ['in-progress', 'brief_message_missing'];
    expect(await reads()).toEqual([open, open, open]);
    expect((await get<Body>(`${ORCH}/campaigns/${campaign.id}/progress`)).body.progress.next).toBe('complete-brief');
    expect((await getBrief(TENANT, brief.id))?.kernelReview?.runId).toBe(runId);

    // A run of the same id in another tenant is not this brief's gate.
    await storage.updateRun(runId, { status: 'waiting-approval' });
    expect(await reads()).toEqual([waiting, waiting, waiting]);
    const other = `r-kernel-${n++}`;
    await insertRunWithStartContext(storage, { runId: other, workflowId: 'campaign-studio.messaging-kernel', tenantId: `${TENANT}-other`, status: 'waiting-approval', inputs: {}, metadata: {}, configurable: {}, createdAt: now, updatedAt: now } as RunRecord, { admission: { plan: 'exempt:test-fixture' } });
    expect(await markKernelReview(TENANT, brief.id, other)).toBe(true);
    expect(await reads()).toEqual([open, open, open]);
  });

  it('counts an open gate on the campaign\'s own run, and not another campaign\'s', async () => {
    const a = await campaignIn(orgA);
    const b = await campaignIn(orgA);
    await openGateOn(a.campaign);
    const pa = (await get<Body>(`${ORCH}/campaigns/${a.campaign.id}/progress`)).body.progress;
    expect(pa.steps[3]).toMatchObject({ step: 'review', state: 'needs-you', waiting: 1 });
    expect(pa.detail.runs).toEqual({ status: 'ok', value: { count: 1 } });
    const pb = (await get<Body>(`${ORCH}/campaigns/${b.campaign.id}/progress`)).body.progress;
    expect(pb.steps[3]).toMatchObject({ step: 'review', waiting: 0 });
  });

  // ADR-1307 D7 — a chat start on a brief with no campaign leaves the run untagged.
  // Sabotage: dropping `withBriefCampaign` from `listReviews` reds the first case;
  // dropping its `mayReadClient` check reds the reader case; reading `inputs.briefId`
  // reds the caller-chosen case.
  describe('an untagged channel run', () => {
    type Listed = { items: Array<{ runId?: string; campaignId?: string }> };
    async function untaggedGate(briefId: string, over: Partial<RunRecord> = {}): Promise<string> {
      const now = new Date().toISOString();
      const run: RunRecord = {
        runId: `r-1307d7-${n++}`, workflowId: 'campaign-studio.channel.email-sequence', tenantId: TENANT, status: 'running', inputs: { briefId },
        metadata: { campaignChannel: { channel: 'email_sequence', briefId }, actingUserId: adminUser }, configurable: {}, createdAt: now, updatedAt: now, ...over,
      };
      await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
      await storage.insertInterrupt({ interruptId: `int-1307d7-${n++}`, runId: run.runId, nodeId: 'approve', kind: 'approval', token: randomBytes(8).toString('hex'), data: { prompt: 'Review the email sequence.' }, createdAt: now } as InterruptRecord);
      return run.runId;
    }
    const reviewStep = async (id: string) => (await get<Body>(`${ORCH}/campaigns/${id}/progress`)).body.progress.steps[3];
    const listed = async (cookie: string, campaignId: string): Promise<string[]> => {
      const res = await fetch(`${BASE}/host/openwop-app/reviews?campaignId=${campaignId}`, { headers: { cookie } });
      expect(res.status).toBe(200);
      return ((await res.json()) as Listed).items.map((i) => i.runId ?? '');
    };

    it('its open gate joins the brief\'s campaign, made after the run started', async () => {
      const brief = await briefIn(orgA);
      const runId = await untaggedGate(brief.id);
      const other = (await campaignIn(orgA)).campaign;
      const { campaign } = await ensureDraftCampaign(TENANT, brief, adminUser);
      expect(await reviewStep(campaign.id)).toMatchObject({ step: 'review', state: 'needs-you', waiting: 1 });
      expect(await listed(adminCookie, campaign.id)).toEqual([runId]);
      expect(await reviewStep(other.id)).toMatchObject({ waiting: 0 });
    });

    it('names the campaign only to someone who may read its client', async () => {
      const { campaign, brief } = await campaignIn(orgA);
      const runId = await untaggedGate(brief.id);
      const outsider = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:d7-outsider', source: 'oidc' });
      await createMember({ tenantId: TENANT, orgId: orgB, subject: outsider.userId, displayName: 'B only', roles: ['editor'] });
      const cookie = cookieFor(outsider.userId, 'ws:home-d7-outsider');
      expect(await listed(adminCookie, campaign.id)).toEqual([runId]);
      expect(await listed(cookie, campaign.id)).toEqual([]);
      const p = await fetch(`${BASE}${ORCH}/campaigns/${campaign.id}/progress`, { headers: { cookie } });
      expect(p.status).toBe(404);
    });

    it('a brief id the caller chose, or a tag that names two clients, joins nothing', async () => {
      const { campaign, brief } = await campaignIn(orgA);
      await untaggedGate(brief.id, { metadata: { actingUserId: adminUser } });
      await untaggedGate(brief.id, { metadata: { campaignChannel: { briefId: brief.id }, campaignOrchestration: stampCampaignRun(campaign, { role: 'stage' }), 'openwop-app.campaignOps': { orgId: orgB } } });
      expect(await reviewStep(campaign.id)).toMatchObject({ waiting: 0 });
    });
  });

  it('404s for an unknown campaign, and when campaign-orchestration is off', async () => {
    const { campaign } = await campaignIn(orgA);
    expect((await get(`${ORCH}/campaigns/nope/progress`)).status).toBe(404);
    await setToggle('campaign-orchestration', false);
    try {
      expect((await get(`${ORCH}/campaigns/${campaign.id}/progress`)).status).toBe(404);
      expect((await get(`${ORCH}/home`)).status).toBe(404);
    } finally {
      await setToggle('campaign-orchestration', true);
    }
  });
});

describe('ADR 1154 D9 (correction 2026-12-22) — campaigns.guided is retired', () => {
  it('declares no default for it, keeps `campaigns`, and deletes its stored overrides at boot', () => {
    expect(getToggleDefault('campaigns.guided')).toBeNull();
    expect(getToggleDefault('campaigns')?.status).toBe('on');
    const src = readFileSync(join(import.meta.dirname, '../src/features/index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\] as const;/.exec(src)?.[1] ?? '';
    expect(list).toContain(`'campaigns.guided'`);
    expect(list).not.toContain(`'campaigns',`);
  });
});

describe('ADR 1154 — GET …/home', () => {
  interface Home {
    home: {
      campaigns: Array<{ id: string; orgId: string; current: string; next: string; waiting: number | null; steps: Array<{ step: string; state: string; reason?: string }> }>;
      briefsWithoutCampaign: Array<{ briefId: string; orgId: string }>;
      sections: Record<string, string>;
    };
  }

  it('lists each campaign at the same step its workspace read gives, with its waiting count', async () => {
    const a = await campaignIn(orgA);
    await openGateOn(a.campaign);
    const r = await get<Home>(`${ORCH}/home`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.home.sections).toEqual({ briefs: 'ok', waiting: 'ok' });
    const row = r.body.home.campaigns.find((c) => c.id === a.campaign.id);
    const one = (await get<{ progress: CampaignProgress }>(`${ORCH}/campaigns/${a.campaign.id}/progress`)).body.progress;
    expect(row).toMatchObject({ orgId: orgA, current: one.current, next: one.next, waiting: 1 });
    // ADR 1246 D6 — the reason codes too: the home's needs-you and the overview read the same code.
    expect(row?.steps).toEqual(one.steps.map((s) => ({ step: s.step, state: s.state, ...(s.reason ? { reason: s.reason } : {}) })));
    expect(row?.steps.find((s) => s.step === 'review')).toMatchObject({ state: 'needs-you', reason: 'review_waiting' });
  });

  it('lists a brief that has no campaign yet, and stops once it has one', async () => {
    const lone = await briefIn(orgB);
    let home = (await get<Home>(`${ORCH}/home`)).body.home;
    expect(home.briefsWithoutCampaign).toContainEqual(expect.objectContaining({ briefId: lone.id, orgId: orgB }));
    await ensureDraftCampaign(TENANT, lone, adminUser);
    home = (await get<Home>(`${ORCH}/home`)).body.home;
    expect(home.briefsWithoutCampaign.some((b) => b.briefId === lone.id)).toBe(false);
  });

  it('?orgId= keeps one client', async () => {
    await campaignIn(orgA);
    await campaignIn(orgB);
    const home = (await get<Home>(`${ORCH}/home?orgId=${orgB}`)).body.home;
    expect(home.campaigns.length).toBeGreaterThan(0);
    expect(home.campaigns.every((c) => c.orgId === orgB)).toBe(true);
    expect(home.briefsWithoutCampaign.every((b) => b.orgId === orgB)).toBe(true);
  });

  // ADR 1246 D7 (P4). Sabotage: dropping the archived skip from `all` reds the
  // first expectation; counting after the filter reds the counts; serving the
  // lone brief on `live` reds the last.
  it('?view= filters the list; counts are over every readable campaign, archived only when asked', async () => {
    const orgC = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client C' })).orgId;
    await createMember({ tenantId: TENANT, orgId: orgC, subject: adminUser, displayName: 'Admin', roles: ['editor'] });
    const draft = (await campaignIn(orgC)).campaign;
    const live = (await campaignIn(orgC)).campaign;
    const archived = (await campaignIn(orgC)).campaign;
    await updateCampaignStatus(TENANT, live.id, 'active', adminUser);
    await updateCampaignStatus(TENANT, archived.id, 'archived', adminUser);
    await mutateCampaign(TENANT, draft.id, (c) => ({ ...c, goal: { outcome: { metric: 'purchases', target: 10 }, version: 1 } }));
    const lone = await briefIn(orgC);
    type View = Omit<Home['home'], 'campaigns'> & { view: string; counts: Record<string, number>; campaigns: Array<{ id: string; goalSet: boolean }> };
    const at = async (view?: string): Promise<View> =>
      (await get<{ home: View }>(`${ORCH}/home?orgId=${orgC}${view ? `&view=${view}` : ''}`)).body.home;
    const ids = (h: View): string[] => h.campaigns.map((c) => c.id).sort();

    const all = await at();
    expect(all.view).toBe('all');
    expect(ids(all)).toEqual([draft.id, live.id].sort());
    expect(all.counts).toEqual({ all: 2, 'in-progress': 1, live: 1, archived: 1 });
    expect(all.campaigns.find((c) => c.id === draft.id)?.goalSet).toBe(true);
    expect(all.campaigns.find((c) => c.id === live.id)?.goalSet).toBe(false);
    expect(all.briefsWithoutCampaign.map((b) => b.briefId)).toEqual([lone.id]);

    expect(ids(await at('in-progress'))).toEqual([draft.id]);
    const liveView = await at('live');
    expect(ids(liveView)).toEqual([live.id]);
    expect(liveView.counts).toEqual(all.counts);
    expect(liveView.briefsWithoutCampaign).toEqual([]);
    expect(ids(await at('archived'))).toEqual([archived.id]);
    expect((await get(`${ORCH}/home?view=everything`)).status).toBe(400);
  });
});

describe('ADR 1154 D10 — the status tool returns the same read', () => {
  const tool = async (input: Record<string, unknown>, actingUserId?: string): Promise<Record<string, unknown>> =>
    JSON.parse((await runStatusTool(input, { tenantId: TENANT, ...(actingUserId ? { actingUserId } : {}) } as never)).content) as Record<string, unknown>;

  it('a campaignId gives the fold the route gives', async () => {
    const a = await campaignIn(orgA);
    await openGateOn(a.campaign);
    const { detail: _detail, ...fold } = (await get<{ progress: CampaignProgress & { detail: unknown } }>(`${ORCH}/campaigns/${a.campaign.id}/progress`)).body.progress;
    expect((await tool({ campaignId: a.campaign.id }, adminUser)).progress).toEqual(fold);
  });

  it('fails empty without an acting user, and for a campaign that does not exist', async () => {
    const a = await campaignIn(orgA);
    expect(await tool({ campaignId: a.campaign.id })).toEqual({ campaigns: [], brief: null });
    expect(await tool({ campaignId: 'nope' }, adminUser)).toEqual({ campaigns: [], brief: null });
  });
});

declare module '../src/host/campaignAttention.js' {
  interface CampaignAttentionMap { testProbe: { n: number } }
}

describe('ADR 1154 P6 — client requests in Needs you and the Review step', () => {
  interface Item { orgId: string; clientName: string; requestId: string; campaignId?: string; reason: string; text: string }
  type Section = { status: 'ok'; items: Item[]; truncated?: true } | { status: string; reason?: string };
  const itemsOf = (s: Section | undefined): Item[] => (s && s.status === 'ok' && 'items' in s ? s.items : []);
  const getAs = async <T,>(cookie: string, path: string): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${BASE}${path}`, { headers: { cookie } });
    return { status: res.status, body: (await res.json()) as T };
  };
  let editorCookie = '';
  let cA: MarketingCampaign;
  const ids = { needsFacts: '', ready: '', other: '', readyCs: '', assetB: '' };

  beforeAll(async () => {
    await setToggle('campaign-ops', true);
    const cms = getToggleDefault('cms'); // CMS has no toggle on every build; on when it does.
    if (cms) await saveConfig({ ...cms, status: 'on' }, 'test');
    for (const o of [orgA, orgB]) await createClient({ tenantId: TENANT, orgId: o, name: o === orgA ? 'Client A' : 'Client B', createdBy: 'seed' });
    // An editor of client A who can only read client B, and is not an agency admin.
    const ed = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gf2-p6-editor', source: 'oidc' });
    await createMember({ tenantId: TENANT, orgId: TENANT, subject: ed.userId, displayName: 'Editor', roles: ['viewer'] });
    await createMember({ tenantId: TENANT, orgId: orgA, subject: ed.userId, displayName: 'Editor', roles: ['editor'] });
    await createMember({ tenantId: TENANT, orgId: orgB, subject: ed.userId, displayName: 'Editor', roles: ['viewer'] });
    editorCookie = cookieFor(ed.userId, 'ws:home-gf2-p6-editor');

    cA = (await campaignIn(orgA)).campaign;
    // A live page asset per client: every request names 1–10 assets.
    const pageAsset = async (orgId: string, title: string): Promise<{ assetId: string; field: string }> => {
      const page = await createPage({ tenantId: TENANT, orgId, title, createdBy: 'seed', sections: [{ type: 'hero', data: { heading: `${title} — Tuesday, Nov 3` } }] });
      await transitionPage(TENANT, orgId, page.pageId, 'publish', 'seed');
      const field = `sections[${page.sections[0].sectionId}].data.heading`;
      const asset = await addAsset({ tenantId: TENANT, orgId, destination: 'openwop.cms.page', locator: { pageId: page.pageId }, label: title, editableFields: [field], createdBy: 'seed' });
      return { assetId: asset.assetId, field };
    };
    const a = await pageAsset(orgA, 'Webinar');
    const b0 = await pageAsset(orgB, 'Hero');
    // Client A, on campaign cA: the planner asked a question.
    const q = await createRequest({ tenantId: TENANT, orgId: orgA, text: 'Move   the webinar\n to Thursday', assetIds: [a.assetId], campaignId: cA.id, createdBy: adminUser });
    await recordInterpretation(TENANT, orgA, q.requestId, 1, { intents: [], questions: [{ id: 'q1', slot: 'date', prompt: 'Which Thursday?' }] });
    ids.needsFacts = q.requestId;
    // Client A, on campaign cA: a change is prepared and not yet sent.
    const r = await createRequest({ tenantId: TENANT, orgId: orgA, text: 'Change the webinar date', assetIds: [a.assetId], campaignId: cA.id, createdBy: adminUser });
    await recordInterpretation(TENANT, orgA, r.requestId, 1, { intents: [{ kind: 'replace_text', find: 'Tuesday, Nov 3', replace: 'Thursday, Nov 5', evidence: 'date' }], questions: [] });
    const out = await proposeChangeSet({
      tenantId: TENANT, orgId: orgA, requestId: r.requestId, version: 1, idempotencyKey: `t:${r.requestId}`, createdBy: adminUser,
      proposal: { assets: [{ assetId: a.assetId, edits: [{ field: a.field, find: 'Tuesday, Nov 3', replace: 'Thursday, Nov 5' }] }] },
    });
    if (out.kind !== 'created') throw new Error(JSON.stringify(out));
    ids.ready = r.requestId; ids.readyCs = out.changeSet.changeSetId;
    // Client B, no campaign: a question too.
    const b = await createRequest({ tenantId: TENANT, orgId: orgB, text: 'Swap the hero image', assetIds: [b0.assetId], createdBy: adminUser });
    await recordInterpretation(TENANT, orgB, b.requestId, 1, { intents: [], questions: [{ id: 'q1', slot: 'image', prompt: 'Which one?' }] });
    ids.other = b.requestId; ids.assetB = b0.assetId;
  });

  it('the home lists every request waiting on the agency, for an agency admin', async () => {
    const home = (await get<{ home: { attention: { clientRequests: Section } } }>(`${ORCH}/home`)).body.home;
    const items = itemsOf(home.attention.clientRequests);
    expect(home.attention.clientRequests.status).toBe('ok');
    expect(items.find((i) => i.requestId === ids.needsFacts)).toMatchObject({ orgId: orgA, clientName: 'Client A', campaignId: cA.id, reason: 'needs_facts', text: 'Move the webinar to Thursday' });
    expect(items.find((i) => i.requestId === ids.ready)).toMatchObject({ orgId: orgA, campaignId: cA.id, reason: 'ready_to_send' });
    expect(items.find((i) => i.requestId === ids.other)).toMatchObject({ orgId: orgB, reason: 'needs_facts' });
    expect(items.find((i) => i.requestId === ids.other)?.campaignId).toBeUndefined();
    // ?orgId= keeps one client here too.
    const onlyB = itemsOf((await get<{ home: { attention: { clientRequests: Section } } }>(`${ORCH}/home?orgId=${orgB}`)).body.home.attention.clientRequests);
    expect(onlyB.map((i) => i.requestId)).toEqual([ids.other]);
  });

  it('an editor of one client sees only the requests they can act on; a campaign lists only its own', async () => {
    const home = await getAs<{ home: { attention: { clientRequests: Section } } }>(editorCookie, `${ORCH}/home`);
    expect(home.status).toBe(200);
    const mine = itemsOf(home.body.home.attention.clientRequests).map((i) => i.requestId).sort();
    expect(mine).toEqual([ids.needsFacts, ids.ready].sort()); // client B is read-only for them
    const p = await getAs<{ attention: { clientRequests: Section } }>(editorCookie, `${ORCH}/campaigns/${cA.id}/progress`);
    expect(p.status).toBe(200);
    expect(itemsOf(p.body.attention.clientRequests).map((i) => i.requestId).sort()).toEqual([ids.needsFacts, ids.ready].sort());
    const other = (await campaignIn(orgA)).campaign;
    const none = (await get<{ attention: { clientRequests: Section } }>(`${ORCH}/campaigns/${other.id}/progress`)).body.attention.clientRequests;
    expect(none).toEqual({ status: 'ok', items: [] });
  });

  // ADR-1307 D6 — the inbox reads the same section on its own.
  it('GET …/attention gives the home\'s section to the same person, each request once, and 404s with the studio off', async () => {
    type Attention = { attention: { clientRequests: Section } };
    for (const cookie of [adminCookie, editorCookie]) {
      const home = (await getAs<{ home: Attention }>(cookie, `${ORCH}/home`)).body.home.attention;
      const own = await getAs<Attention>(cookie, `${ORCH}/attention`);
      expect(own.status).toBe(200);
      expect(own.body.attention).toEqual(home);
      const seen = itemsOf(own.body.attention.clientRequests).map((i) => i.requestId);
      expect(seen).toContain(ids.ready);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.includes(ids.other)).toBe(cookie === adminCookie);
    }
    await setToggle('campaign-orchestration', false);
    try { expect((await get(`${ORCH}/attention`)).status).toBe(404); } finally { await setToggle('campaign-orchestration', true); }
  });

  it('with campaign-ops off the source is unavailable, never an empty list', async () => {
    await setToggle('campaign-ops', false);
    try {
      const home = (await get<{ home: { attention: { clientRequests: Section } } }>(`${ORCH}/home`)).body.home;
      expect(home.attention.clientRequests).toEqual({ status: 'unavailable', reason: 'feature_off' });
      const p = (await get<{ attention: { clientRequests: Section } }>(`${ORCH}/campaigns/${cA.id}/progress`)).body.attention;
      expect(p.clientRequests).toEqual({ status: 'unavailable', reason: 'feature_off' });
    } finally {
      await setToggle('campaign-ops', true);
    }
  });

  it('a change sent for review leaves Needs you and counts in its campaign\'s waiting number', async () => {
    const before = (await get<{ progress: CampaignProgress }>(`${ORCH}/campaigns/${cA.id}/progress`)).body.progress;
    const waitingBefore = before.steps.find((s) => s.step === 'review')?.waiting ?? 0;
    const sent = await fetch(`${BASE}/host/openwop-app/campaign-ops/clients/${orgA}/change-sets/${ids.readyCs}/request-approval`, { method: 'POST', headers: { cookie: adminCookie } });
    expect(sent.status, await sent.text()).toBe(201);
    const after = (await get<{ progress: CampaignProgress; attention: { clientRequests: Section } }>(`${ORCH}/campaigns/${cA.id}/progress`)).body;
    expect(after.progress.steps.find((s) => s.step === 'review')?.waiting).toBe(waitingBefore + 1);
    expect(itemsOf(after.attention.clientRequests).map((i) => i.requestId)).toEqual([ids.needsFacts]);
  });

  it('a toggle that could not be read is a failed section, never "off"', async () => {
    const st = hostExtStorage();
    const real = st.kvGet;
    let failures = 0;
    st.kvGet = (key, onVersion) => {
      if (!key.endsWith('feature-toggle:campaign-ops')) return real.call(st, key, onVersion);
      failures += 1;
      return Promise.reject(new Error('storage down'));
    };
    try {
      for (const path of ['/attention?source=clientRequests', '/home']) {
        const { body } = await get<{ attention?: { clientRequests: Section }; home?: { attention: { clientRequests: Section } } }>(`${ORCH}${path}`);
        expect({ path, section: (body.attention ?? body.home?.attention)?.clientRequests }).toEqual({ path, section: { status: 'failed', error: 'read_failed' } });
      }
      expect(failures).toBeGreaterThan(0);
    } finally { st.kvGet = real; }
  });

  // ADR-1307 D6 — the last two cases leave state behind (a source, 50 requests), so they stay last.
  it('GET …/attention?source= runs only that source, and refuses a name that is none', async () => {
    let reads = 0;
    registerCampaignAttention('testProbe', { featureId: 'campaign-ops', read: async () => { reads += 1; return [{ n: 1 }]; } });
    const all = (await get<{ attention: Record<string, Section> }>(`${ORCH}/attention`)).body.attention;
    expect(Object.keys(all).sort()).toEqual(['clientRequests', 'testProbe']);
    expect(reads).toBe(1);
    const one = (await get<{ attention: Record<string, Section> }>(`${ORCH}/attention?source=clientRequests`)).body.attention;
    expect(one).toEqual({ clientRequests: all.clientRequests });
    expect(reads).toBe(1);
    expect((await get(`${ORCH}/attention?source=nope`)).status).toBe(400);
  });

  it('a list cut at 50 says so; a whole list does not', async () => {
    const read = async (cookie: string): Promise<Section | undefined> =>
      (await getAs<{ attention: { clientRequests: Section } }>(cookie, `${ORCH}/attention?source=clientRequests`)).body.attention.clientRequests;
    expect(await read(adminCookie)).not.toHaveProperty('truncated');
    for (let i = 0; i < 50; i += 1) {
      const r = await createRequest({ tenantId: TENANT, orgId: orgB, text: `Swap image ${i}`, assetIds: [ids.assetB], createdBy: adminUser });
      await recordInterpretation(TENANT, orgB, r.requestId, 1, { intents: [], questions: [{ id: 'q1', slot: 'image', prompt: 'Which one?' }] });
    }
    const cut = await read(adminCookie);
    expect(itemsOf(cut)).toHaveLength(50);
    expect(cut).toMatchObject({ status: 'ok', truncated: true });
    // The editor cannot act on client B: their list is whole, and says nothing about the rest.
    expect(await read(editorCookie)).not.toHaveProperty('truncated');
  });
});
