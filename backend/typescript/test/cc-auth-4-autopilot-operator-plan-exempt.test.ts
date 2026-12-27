/**
 * CC-AUTH-4 — the campaign autopilot keeps the listed operator's plan exemption
 * from the launch route through to its drafting stage (ADR 1108).
 *
 * Observed live on app.openwop.dev (build 373d4863a, 2026-11-12 03:31:55Z):
 * the listed operator, in a free-plan workspace, launched the autopilot from
 * Campaign detail → Autopilot. `POST …/campaign-autopilot/campaigns/:id/launch`
 * answered 201 and the section said "The autopilot is running…", but run
 * e63186aa (`campaign-studio.autopilot`) failed at once: `forbidden` "This
 * workflow belongs to the campaign-orchestration feature, which is not included
 * in this workspace's plan." The route passed (the operator is exempt at the
 * HTTP edge); `launchAutopilot` started the spine with no exemption stamp, and
 * `startStageRun` started the drafting stage (a campaign-orchestration workflow)
 * without forwarding it, so the run-start gate refused the stage.
 *
 * Pins: the operator's launch stamps the spine `planExempt`, the spine
 * completes, and its drafting stage run exists with the stamp; control — a
 * customer in the same free workspace is refused at the launch route, up front.
 *
 * Sabotage witnesses: drop the stamp from the launch route ⇒ the spine carries
 * no `planExempt` and the stage is never started (red); drop
 * `forwardedPlanExemption` from `startStageRun` ⇒ the spine fails (red).
 *
 * 2026-12-22 — the same gap at the brief, funnel and podcast run starts: "Read and propose"
 * on a new free workspace was refused "not included in this workspace's plan" after
 * the operator had built the whole brief. The second describe pins each start: the
 * operator passes, a customer is refused (a forged body changes nothing), and the
 * exemption lifts neither a switched-off toggle nor a missing role.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { resolveCanonicalUserForTenant } from '../src/features/users/usersService.js';
import { createBrief, setKernel, updateBrief } from '../src/features/campaign-brief/briefService.js';
import { BRIEF_SEEDS_WORKFLOW_ID, COPY_BANK_WORKFLOW_ID } from '../src/features/campaign-brief/intelWorkflows.js';
import { createNotebook } from '../src/features/notebooks/notebooksService.js';
import { createEpisode, createEpisodeProfile, createSpeakerProfile } from '../src/features/podcasts/podcastsService.js';
import { PODCASTS_GENERATE_ID } from '../src/features/podcasts/generateWorkflow.js';
import { FUNNELS_GENERATE_TOOL_ID } from '../src/features/funnels/agentTools.js';
import { createScopedAgentToolProvider, type AgentToolCallScope } from '../src/host/agentToolProvider.js';
import { ensureDraftCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { stageRunId } from '../src/features/campaign-autopilot/stageRun.js';
import { bareRunId } from './support/bareRunId.js';

const OPERATOR_PERSONAL = 'user:ccauth4-operator';
const CUSTOMER_PERSONAL = 'user:ccauth4-customer';
let BASE = '';
let server: http.Server;
let storage: Storage;
let TENANT = '';
let orgA = '';
let orgViewer = ''; // a client where both people may only read
let operatorUser = '';
let customerUser = '';
let operatorCookie = '';
let customerCookie = '';
const saved: Record<string, string | undefined> = {};
const ENV = {
  OPENWOP_STORAGE_DSN: 'memory://',
  OPENWOP_SESSION_SECRET: 'test-session-secret-at-least-32-characters-long',
  OPENWOP_SUPERADMIN_TENANTS: OPERATOR_PERSONAL,
  OPENWOP_BILLING_BUNDLE_PRICES: JSON.stringify({ price_mktg: 'marketing' }),
  OPENWOP_BILLING_PLAN_FEATURES: JSON.stringify({ free: ['billing'], pro: ['billing'] }),
};

function cookieFor(userId: string, personalTenant: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}
async function launch(cookie: string, campaignId: string): Promise<{ status: number; body: Record<string, unknown>; raw: string }> {
  const res = await fetch(`${BASE}/host/openwop-app/campaign-autopilot/campaigns/${campaignId}/launch`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  const raw = await res.text();
  let body: Record<string, unknown> = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { /* keep raw */ }
  return { status: res.status, body, raw };
}
async function campaign(): Promise<string> {
  const brief = await createBrief(TENANT, orgA, operatorUser, {
    name: `Launch ${randomBytes(3).toString('hex')}`, productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
  });
  return (await ensureDraftCampaign(TENANT, brief, operatorUser)).campaign.id;
}

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['campaign-orchestration', 'campaign-autopilot', 'campaign-brief', 'billing', 'email', 'funnels', 'kb', 'notebooks', 'podcasts']) { // ISS-060: Email on for the email channel
    const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
  TENANT = (await createWorkspace({ name: 'Free Agency', ownerSubject: 'oidc:ccauth4-owner' })).tenantId;
  const operator = await resolveCanonicalUserForTenant({ homeTenant: OPERATOR_PERSONAL, principalId: OPERATOR_PERSONAL, source: 'oidc' });
  const customer = await resolveCanonicalUserForTenant({ homeTenant: CUSTOMER_PERSONAL, principalId: CUSTOMER_PERSONAL, source: 'oidc' });
  operatorUser = operator.userId;
  customerUser = customer.userId;
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  orgViewer = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client V' })).orgId;
  for (const u of [operator.userId, customer.userId]) {
    await createMember({ tenantId: TENANT, orgId: TENANT, subject: u, displayName: 'Member', roles: ['viewer'] });
    await createMember({ tenantId: TENANT, orgId: orgA, subject: u, displayName: 'Member', roles: ['editor'] });
    await createMember({ tenantId: TENANT, orgId: orgViewer, subject: u, displayName: 'Member', roles: ['viewer'] });
  }
  operatorCookie = cookieFor(operator.userId, OPERATOR_PERSONAL);
  customerCookie = cookieFor(customer.userId, CUSTOMER_PERSONAL);
});
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise<void>((res) => server.close(() => res()));
});

describe('CC-AUTH-4 — autopilot launch in a free workspace', () => {
  it("the operator's launch runs: the spine is stamped, completes, and its drafting stage starts with the stamp", async () => {
    const id = await campaign();
    const r = await launch(operatorCookie, id);
    expect(r.status, r.raw).toBe(201);
    const spineId = bareRunId(String(r.body.runId));
    expect((await storage.getRun(spineId))?.metadata).toMatchObject({ planExempt: true, personalTenant: OPERATOR_PERSONAL });
    await vi.waitFor(async () => {
      expect(['completed', 'failed', 'cancelled']).toContain((await storage.getRun(spineId))?.status);
    }, { timeout: 15_000, interval: 50 });
    const spine = await storage.getRun(spineId);
    expect(spine?.status, JSON.stringify(spine?.error ?? null)).toBe('completed');
    const stage = await storage.getRun(stageRunId(TENANT, spineId, 'drafts'));
    expect(stage?.workflowId).toBe('campaign-studio.campaign-orchestration');
    expect(stage?.metadata).toMatchObject({ planExempt: true });
  });

  it('control: a customer in the same free workspace is refused at the launch route, up front', async () => {
    const id = await campaign();
    const r = await launch(customerCookie, id);
    expect(r.status, r.raw).toBe(403);
  });
});

describe('the brief, funnel and podcast run starts keep the operator plan exemption (ADR 1108)', () => {
  const LEAD_MAGNET = 'funnels.blueprint.lead-magnet';
  /** What a caller might put in a body to claim the exemption. */
  const FORGED = { planExempt: true, personalTenant: OPERATOR_PERSONAL, exemption: { planExempt: true, personalTenant: OPERATOR_PERSONAL } };

  async function post(cookie: string, path: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown>; raw: string }> {
    const res = await fetch(`${BASE}/host/openwop-app${path}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const raw = await res.text();
    let parsed: Record<string, unknown> = {};
    try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* keep raw */ }
    return { status: res.status, body: parsed, raw };
  }
  /** A confirmed brief with an approved kernel, so every start is one step from running. */
  async function readyBrief(orgId: string): Promise<string> {
    const brief = await createBrief(TENANT, orgId, operatorUser, { name: `Brief ${randomBytes(3).toString('hex')}`, productName: 'Widget' });
    await updateBrief(TENANT, brief.id, { status: 'confirmed' });
    await setKernel(TENANT, brief.id, {
      headline: 'Faster', supportingStatement: 'It is faster.', proofPoints: ['Measured'], primaryCta: 'Try it', secondaryCta: 'Learn more',
      tone: 'plain', channelTones: {}, sourceDocIds: [], generatedAt: new Date().toISOString(),
    });
    return brief.id;
  }
  interface StartRequest { path: string; body: Record<string, unknown> }
  /** A podcast episode that has never run, in a notebook the operator owns. */
  async function episodeRetry(orgId: string): Promise<StartRequest> {
    const notebook = await createNotebook(TENANT, orgId, operatorUser, { name: `Notebook ${randomBytes(3).toString('hex')}` });
    const cast = await createSpeakerProfile(TENANT, orgId, { name: 'Cast', speakers: [{ name: 'Ana', voiceId: 'v1' }] });
    const format = await createEpisodeProfile(TENANT, orgId, { name: 'Format', speakerProfileId: cast.id });
    const episode = await createEpisode(TENANT, orgId, { notebookId: notebook.id, episodeProfileId: format.id, title: 'Pilot' });
    return { path: `/podcasts/episodes/${episode.id}/retry`, body: {} };
  }
  const STARTS: Array<{ name: string; toggle: string; workflowId: string; ok: number; request: (orgId: string, briefId: string) => StartRequest | Promise<StartRequest> }> = [
    { name: 'brief seeds', toggle: 'campaign-brief', workflowId: BRIEF_SEEDS_WORKFLOW_ID, ok: 202, request: (_org, id) => ({ path: `/campaign-brief/briefs/${id}/seeds`, body: { contentBase64: Buffer.from('We sell deck ovens to independent bakers.').toString('base64'), contentType: 'text/plain', title: 'About us' } }) },
    { name: 'copy bank', toggle: 'campaign-brief', workflowId: COPY_BANK_WORKFLOW_ID, ok: 202, request: (_org, id) => ({ path: `/campaign-brief/briefs/${id}/copy-bank`, body: { headlines: 1 } }) },
    { name: 'funnel generate', toggle: 'funnels', workflowId: LEAD_MAGNET, ok: 201, request: (org, id) => ({ path: `/funnels/orgs/${encodeURIComponent(org)}/generate`, body: { blueprintId: LEAD_MAGNET, briefId: id, params: { formId: 'form-1', name: 'Guide' } } }) },
    { name: 'podcast generation', toggle: 'podcasts', workflowId: PODCASTS_GENERATE_ID, ok: 202, request: (org) => episodeRetry(org) },
  ];

  it.each(STARTS)('$name: the operator starts the run in the free workspace, stamped', async (s) => {
    const { path, body } = await s.request(orgA, await readyBrief(orgA));
    const r = await post(operatorCookie, path, body);
    expect(r.status, r.raw).toBe(s.ok);
    // The podcast door answers with the episode, which names its run.
    const runId = r.body.runId ?? (r.body.episode as { runId?: string } | undefined)?.runId;
    const run = await storage.getRun(bareRunId(String(runId)));
    expect(run?.workflowId).toBe(s.workflowId);
    expect(run?.metadata).toMatchObject({ planExempt: true, personalTenant: OPERATOR_PERSONAL });
  });

  it.each(STARTS)('$name: a customer in the same workspace is refused by the plan, whatever the body claims', async (s) => {
    const { path, body } = await s.request(orgA, await readyBrief(orgA));
    const r = await post(customerCookie, path, { ...body, ...FORGED });
    expect(r.status, r.raw).toBe(403);
    expect(r.body.error).toBe('forbidden');
  });

  it.each(STARTS)('$name: the operator is still refused with the toggle off', async (s) => {
    const { path, body } = await s.request(orgA, await readyBrief(orgA));
    const d = getToggleDefault(s.toggle)!;
    await saveConfig({ ...d, status: 'off' }, 'test');
    try {
      const r = await post(operatorCookie, path, body);
      expect(r.status, r.raw).toBe(404);
    } finally {
      await saveConfig({ ...d, status: 'on' }, 'test');
    }
  });

  it.each(STARTS)('$name: the operator is still refused where they may only read', async (s) => {
    const { path, body } = await s.request(orgViewer, await readyBrief(orgViewer));
    const r = await post(operatorCookie, path, body);
    expect(r.status, r.raw).toBe(403);
    expect(r.body.error).toBe('forbidden_scope');
  });

  it('funnel generate from chat: the operator passes; a customer, a customer with a forged stamp and a switched-off toggle do not', async () => {
    const briefId = await readyBrief(orgA);
    const call = async (scope: Omit<AgentToolCallScope, 'runId'>): Promise<Record<string, unknown>> => {
      const out = await createScopedAgentToolProvider({ runId: 'run-test', ...scope }).executeTool({ name: FUNNELS_GENERATE_TOOL_ID, input: { orgId: orgA, blueprintId: LEAD_MAGNET, briefId, paramsJson: JSON.stringify({ formId: 'form-1', name: 'Chat guide' }) } });
      return JSON.parse(out.content) as Record<string, unknown>;
    };
    const operator = { tenantId: TENANT, actingUserId: operatorUser, personalTenant: OPERATOR_PERSONAL, planExempt: true };
    const customer = { tenantId: TENANT, actingUserId: customerUser, personalTenant: CUSTOMER_PERSONAL };
    expect((await call(customer)).error).toBe('feature_disabled');
    expect((await call({ ...customer, planExempt: true })).error).toBe('feature_disabled');
    const d = getToggleDefault('funnels')!;
    await saveConfig({ ...d, status: 'off' }, 'test');
    try {
      expect((await call(operator)).error).toBe('feature_disabled');
    } finally {
      await saveConfig({ ...d, status: 'on' }, 'test');
    }
    const started = await call(operator);
    expect(started.runId, JSON.stringify(started)).toEqual(expect.any(String));
    expect((await storage.getRun(bareRunId(String(started.runId))))?.metadata).toMatchObject({ planExempt: true, personalTenant: OPERATOR_PERSONAL });
  });
});
