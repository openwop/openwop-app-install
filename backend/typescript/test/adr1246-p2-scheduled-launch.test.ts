/**
 * ADR 1246 D5 — scheduled launch.
 *
 * Real app (memory storage, cookie sessions) and the real scheduler daemon pass
 * (`processDueSchedules` with a clock past the launch time):
 *
 *   - PUT sets the time, the launch plan reads it back, PUT again moves it,
 *     DELETE clears it; a viewer is refused, both toggles gate the routes, a past
 *     or malformed time is refused and a live campaign cannot be scheduled;
 *   - when due, a ready campaign starts the launch chain as the person who set
 *     it, tagged with the campaign, and ends active; the Launch step reads it as
 *     started with the run id;
 *   - when due, a campaign that is not ready is skipped `launch-not-ready` before
 *     any run, and stays draft; one whose scheduler lost write on the client org
 *     is skipped `client-access-lost`;
 *   - Go Live cancels a pending scheduled launch; deleting the campaign removes it;
 *   - the job is under a reserved prefix, so the generic scheduler route will not
 *     rewrite it.
 *
 * Sabotage witnesses (each reds the named case):
 *   - `planReady` made to answer true (feature.ts): "a campaign that is not ready is skipped…";
 *   - the `assertRunOrgScope` check removed from `launchFireGate`: "…lost write … is skipped";
 *   - the `cancelScheduledLaunch` call removed from `goLive`: "Go Live cancels…".
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace, listMembers, updateMember } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { deleteCampaign, ensureDraftCampaign, getCampaign, recordChannelOutcome, updateCampaignStatus } from '../src/features/campaign-orchestration/campaignService.js';
import { readCampaignRunTag } from '../src/features/campaign-orchestration/campaignRunTag.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { LAUNCH_CHAIN_ID } from '../src/features/campaign-autopilot/ids.js';
import { launchJobId, readScheduledLaunch } from '../src/features/campaign-autopilot/scheduledLaunch.js';
import { getJob } from '../src/host/schedulingService.js';
import { isFeatureReservedJobId } from '../src/host/scheduledJobFireGates.js';
import { processDueSchedules } from '../src/host/scheduleDaemon.js';
import type { StartRunDeps } from '../src/host/runStarter.js';
import { __resetIgnitionClaims } from '../src/host/ignitionGuard.js';
import { bareRunId } from './support/bareRunId.js';

let BASE: string;
let server: http.Server;
let storage: Storage;
let deps: StartRunDeps;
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
const ap = (id: string, leaf: 'launch-plan' | 'go-live' | 'launch-schedule'): string => `/host/openwop-app/campaign-autopilot/campaigns/${encodeURIComponent(id)}/${leaf}`;
const inMinutes = (m: number): string => new Date(Date.now() + m * 60_000).toISOString();

async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}

async function campaignWith(types: string[]): Promise<MarketingCampaign> {
  const brief = await createBrief(TENANT, orgA, adminUser, {
    name: `Scheduled ${randomBytes(3).toString('hex')}`,
    productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: types.map((type) => ({ type, enabled: true, config: {} })),
  } as Parameters<typeof createBrief>[3]);
  return (await ensureDraftCampaign(TENANT, brief, adminUser)).campaign;
}

/** One daemon pass with the clock just past the campaign's launch time. */
async function fireDue(campaignId: string): Promise<void> {
  const job = await getJob(launchJobId(TENANT, campaignId));
  expect(job?.nextFireAt, 'a pending launch job').toBeTypeOf('number');
  await processDueSchedules(deps, job!.nextFireAt! + 1000);
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  deps = { storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['campaign-orchestration', 'campaign-autopilot']) await setToggle(id, true);
  const ws = await createWorkspace({ name: 'Scheduled Agency', ownerSubject: 'oidc:sl-owner' });
  TENANT = ws.tenantId;
  const admin = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:sl-admin', source: 'oidc' });
  const viewer = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:sl-viewer', source: 'oidc' });
  adminUser = admin.userId;
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: admin.userId, displayName: 'Admin', roles: ['viewer'] });
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: viewer.userId, displayName: 'Viewer', roles: ['viewer'] });
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  await createMember({ tenantId: TENANT, orgId: orgA, subject: admin.userId, displayName: 'Admin', roles: ['editor'] });
  await createMember({ tenantId: TENANT, orgId: orgA, subject: viewer.userId, displayName: 'Viewer', roles: ['viewer'] });
  adminCookie = cookieFor(admin.userId, 'ws:home-sl-admin');
  viewerCookie = cookieFor(viewer.userId, 'ws:home-sl-viewer');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 1246 D5 — setting the launch time', () => {
  it('PUT sets it, the plan reads it, PUT moves it, DELETE clears it', async () => {
    const c = await campaignWith(['email_sequence']);
    const at = inMinutes(30);
    const put = await call<{ scheduled: { launchAt: string; state: string } }>(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: at });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.scheduled).toMatchObject({ launchAt: at, state: 'pending', scheduledBy: adminUser });
    const plan = await call<{ scheduled: unknown }>(adminCookie, 'GET', ap(c.id, 'launch-plan'));
    expect(plan.body.scheduled).toMatchObject({ launchAt: at, state: 'pending' });

    const later = inMinutes(90);
    expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: later })).status).toBe(200);
    expect(await readScheduledLaunch(TENANT, c.id)).toMatchObject({ launchAt: later, state: 'pending' });
    expect((await getJob(launchJobId(TENANT, c.id)))?.nextFireAt).toBe(Date.parse(later));

    const del = await call<{ cancelled: boolean }>(adminCookie, 'DELETE', ap(c.id, 'launch-schedule'));
    expect(del.body.cancelled).toBe(true);
    expect((await call<{ scheduled: unknown }>(adminCookie, 'GET', ap(c.id, 'launch-plan'))).body.scheduled).toBeNull();
    expect((await call<{ cancelled: boolean }>(adminCookie, 'DELETE', ap(c.id, 'launch-schedule'))).body.cancelled).toBe(false);
  });

  it('a viewer is refused, both toggles gate it, a bad or past time and a live campaign are refused', async () => {
    const c = await campaignWith(['email_sequence']);
    expect((await call(viewerCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: inMinutes(30) })).status).toBe(403);
    expect((await call(viewerCookie, 'DELETE', ap(c.id, 'launch-schedule'))).status).toBe(403);
    for (const off of ['campaign-autopilot', 'campaign-orchestration']) {
      await setToggle(off, false);
      try {
        expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: inMinutes(30) })).status, off).toBe(404);
      } finally { await setToggle(off, true); }
    }
    const past = await call<{ details: { reason: string } }>(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: new Date(Date.now() - 60_000).toISOString() });
    expect(past.status).toBe(400);
    expect(past.body.details.reason).toBe('launch_at_past');
    expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: 'tomorrow' })).status).toBe(400);
    expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), {})).status).toBe(400);
    await updateCampaignStatus(TENANT, c.id, 'active');
    const live = await call<{ details: { reason: string } }>(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: inMinutes(30) });
    expect(live.status).toBe(409);
    expect(live.body.details.reason).toBe('campaign_live');
    expect(await getJob(launchJobId(TENANT, c.id))).toBeNull();
  });

  it('the job is feature-managed: under a reserved prefix', async () => {
    expect(isFeatureReservedJobId(launchJobId(TENANT, 'any'))).toBe(true);
  });
});

describe('ADR 1246 D5 — when the launch time comes', () => {
  it('a ready campaign starts the launch chain as the person who set it, and ends active', async () => {
    const c = await campaignWith(['email_sequence']);
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-ok', state: 'approved' });
    expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: inMinutes(5) })).status).toBe(200);
    await fireDue(c.id);
    const s = await readScheduledLaunch(TENANT, c.id);
    expect(s?.state, JSON.stringify(s)).toBe('started');
    expect(s?.runId).toBeTypeOf('string');
    await vi.waitFor(async () => {
      expect((await storage.getRun(bareRunId(s!.runId!)))?.status).toBe('completed');
    }, { timeout: 15_000, interval: 50 });
    const run = await storage.getRun(bareRunId(s!.runId!));
    expect(run?.workflowId).toBe(LAUNCH_CHAIN_ID);
    expect(run?.metadata?.actingUserId).toBe(adminUser);
    expect(readCampaignRunTag(run?.metadata as Record<string, unknown>)).toMatchObject({ campaignId: c.id, orgId: orgA, role: 'stage' });
    expect((await getCampaign(TENANT, c.id))?.status).toBe('active');
  });

  it('a campaign that is not ready is skipped before any run, and stays draft', async () => {
    const c = await campaignWith(['email_sequence']);
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-wait', state: 'awaiting-review' });
    expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: inMinutes(5) })).status).toBe(200);
    await fireDue(c.id);
    expect(await readScheduledLaunch(TENANT, c.id)).toMatchObject({ state: 'skipped', skipReason: 'launch-not-ready' });
    expect((await getJob(launchJobId(TENANT, c.id)))?.lastRunId).toBeUndefined();
    expect((await getCampaign(TENANT, c.id))?.status).toBe('draft');
    // Fixed and set again: the spent job is replaced and fires.
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-ok2', state: 'approved' });
    expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: inMinutes(5) })).status).toBe(200);
    expect(await readScheduledLaunch(TENANT, c.id)).toMatchObject({ state: 'pending' });
    await __resetIgnitionClaims();
    await fireDue(c.id);
    expect(await readScheduledLaunch(TENANT, c.id)).toMatchObject({ state: 'started' });
  });

  it('a launch whose scheduler lost write on the client org is skipped', async () => {
    const c = await campaignWith(['email_sequence']);
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-ok3', state: 'approved' });
    expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: inMinutes(5) })).status).toBe(200);
    const member = (await listMembers(TENANT, orgA)).find((m) => m.subject === adminUser)!;
    await updateMember(member.memberId, { roles: ['viewer'] });
    try {
      await fireDue(c.id);
      expect(await readScheduledLaunch(TENANT, c.id)).toMatchObject({ state: 'skipped', skipReason: 'client-access-lost' });
      expect((await getCampaign(TENANT, c.id))?.status).toBe('draft');
    } finally { await updateMember(member.memberId, { roles: ['editor'] }); }
  });

  it('Go Live cancels a pending scheduled launch; deleting the campaign removes it', async () => {
    const c = await campaignWith(['email_sequence']);
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-ok4', state: 'approved' });
    expect((await call(adminCookie, 'PUT', ap(c.id, 'launch-schedule'), { launchAt: inMinutes(30) })).status).toBe(200);
    await __resetIgnitionClaims();
    expect((await call(adminCookie, 'POST', ap(c.id, 'go-live'))).status).toBe(201);
    expect(await getJob(launchJobId(TENANT, c.id))).toBeNull();

    const d = await campaignWith(['email_sequence']);
    expect((await call(adminCookie, 'PUT', ap(d.id, 'launch-schedule'), { launchAt: inMinutes(30) })).status).toBe(200);
    await deleteCampaign(TENANT, d.id);
    await vi.waitFor(async () => { expect(await getJob(launchJobId(TENANT, d.id))).toBeNull(); }, { timeout: 5_000, interval: 50 });
  });
});
