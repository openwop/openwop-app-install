/**
 * unique-kill: backend/typescript/src/features/campaign-studio/routes.ts — dropping the canvas.orgId check in loadPlan lets one client's org-owned plan be linked to another client's campaign, and the new plans list would leak another org's project plans
 *
 * ADR 0570 follow-up (superseded by ADR 0941 + ADR 1246; the UI rides 1246 P3) —
 * the plan↔campaign link route as the new UI calls it.
 *
 * The plan editor ("Part of campaign X": Link / Change / Unlink) and the
 * campaign's Plan step ("Link a plan") both call ONE writer,
 * `PUT/DELETE …/campaign-studio/orgs/:orgId/canvases/:canvasId/campaign`, and the
 * picker reads `GET …/campaign-studio/orgs/:orgId/plans`. Real app, real sign-ins:
 *   - another client org's campaign is the uniform 404 (`campaign_not_found`),
 *     and so is an org-owned plan reached through another org's path (ADR 1160 D2);
 *   - an org viewer (no `workspace:write`) gets 403 and writes nothing;
 *   - a member who can READ the plan but not WRITE it gets 403 (`forbidden_scope`,
 *     not the 404 that would make the plan look deleted) and writes nothing;
 *   - the picker list holds only this org's readable plans, never another
 *     client's, never another org's project plan, and names each plan's campaign.
 *
 * Sabotage witnesses (2026-12-19): dropping the `canvas.orgId` check in
 * `loadPlan` reds "an org-owned plan of another client"; dropping the
 * `need === 'write'` branch reds "a member who can read the plan but not write
 * it"; dropping the project-org filter in the list reds "the picker list".
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createMember } from '../src/host/accessControlService.js';
import { createCanvasForTenant } from '../src/host/canvasSurface.js';
import { registerSubjectAccessResolver } from '../src/host/subjectAccess.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { createProject, resolveProjectAccess } from '../src/features/projects/projectsService.js';
import { getPlanLink } from '../src/features/campaign-studio/planLinks.js';

let BASE: string;
let server: http.Server;
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['campaign-orchestration', 'campaign-studio', 'projects']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res { status: number; body: unknown }
function at(v: unknown, ...path: string[]): unknown {
  let cur = v;
  for (const k of path) {
    if (typeof cur !== 'object' || cur === null || Array.isArray(cur)) return undefined;
    cur = Object.getOwnPropertyDescriptor(cur, k)?.value;
  }
  return cur;
}
function str(v: unknown, what: string): string {
  if (typeof v !== 'string') throw new Error(`expected a string for ${what}, got ${JSON.stringify(v)}`);
  return v;
}
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
    return { status: res.status, body: await res.json().catch(() => undefined) };
  };
  return { get: (p: string) => call('GET', p), put: (p: string, b?: unknown) => call('PUT', p, b), del: (p: string) => call('DELETE', p), post: (p: string, b?: unknown) => call('POST', p, b) };
}
type Client = ReturnType<typeof client>;

const planRoute = (orgId: string, canvasId: string): string => `/host/openwop-app/campaign-studio/orgs/${orgId}/canvases/${canvasId}/campaign`;
const plansList = (orgId: string, q?: string): string => `/host/openwop-app/campaign-studio/orgs/${orgId}/plans${q ? `?q=${encodeURIComponent(q)}` : ''}`;
const STATE = { name: 'Plan', channels: [{ name: 'c', type: 'email' }] };

/** One agency tenant, two client orgs (A and B), a campaign in each, and a second
 *  signed-in person whose role in org A each test chooses. */
async function world() {
  const tenantId = `org:u0570-${Date.now()}-${n++}`;
  const owner = client();
  const ownerId = str(at((await owner.post('/host/openwop-app/test/login', { email: `own-${n++}@acme.test`, tenantId })).body, 'user', 'userId'), 'ownerId');
  const orgA = str(at((await owner.post('/host/openwop-app/orgs', { name: 'Client A' })).body, 'orgId'), 'orgA');
  const orgB = str(at((await owner.post('/host/openwop-app/orgs', { name: 'Client B' })).body, 'orgId'), 'orgB');
  const campaignOf = async (orgId: string): Promise<string> => {
    const brief = await createBrief(tenantId, orgId, ownerId, { name: `B ${n++}`, channels: [{ type: 'email_sequence', enabled: true, config: {} }] });
    return (await ensureDraftCampaign(tenantId, brief, ownerId)).campaign.id;
  };
  const campaignA = await campaignOf(orgA);
  const campaignB = await campaignOf(orgB);
  const person = async (role: 'viewer' | 'editor'): Promise<{ c: Client; userId: string }> => {
    const c = client();
    const userId = str(at((await c.post('/host/openwop-app/test/login', { email: `p-${n++}@acme.test`, tenantId })).body, 'user', 'userId'), 'userId');
    await createMember({ tenantId, orgId: orgA, subject: userId, displayName: 'P', roles: [role] });
    return { c, userId };
  };
  return { tenantId, ownerId, owner, orgA, orgB, campaignA, campaignB, person };
}

describe('ADR 0570 follow-up — the plan link route the new UI calls', () => {
  it('another client org\'s campaign is the uniform 404, and nothing is written', async () => {
    const w = await world();
    const plan = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.campaign', orgId: w.orgA, initialState: STATE });
    const foreign = await w.owner.put(planRoute(w.orgA, plan.canvasId), { campaignId: w.campaignB });
    expect(foreign.status).toBe(404);
    expect(foreign.body, JSON.stringify(foreign.body)).toMatchObject({ error: 'not_found', message: 'Campaign not found.', details: { reason: 'campaign_not_found', campaignId: w.campaignB } });
    expect(await getPlanLink(w.tenantId, plan.canvasId)).toBeNull();
    expect(at((await w.owner.get(planRoute(w.orgA, plan.canvasId))).body, 'campaignId')).toBeNull();
  });

  it('an org-owned plan of another client cannot be read, linked or unlinked through this org\'s path', async () => {
    const w = await world();
    const planB = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.campaign', orgId: w.orgB, initialState: STATE });
    expect((await w.owner.put(planRoute(w.orgB, planB.canvasId), { campaignId: w.campaignB })).status).toBe(200);
    // The owner holds write in BOTH orgs; still, B's plan is not reachable through A.
    for (const r of [
      await w.owner.get(planRoute(w.orgA, planB.canvasId)),
      await w.owner.put(planRoute(w.orgA, planB.canvasId), { campaignId: w.campaignA }),
      await w.owner.del(planRoute(w.orgA, planB.canvasId)),
    ]) {
      expect(r.status).toBe(404);
      expect(r.body, JSON.stringify(r.body)).toMatchObject({ error: 'not_found', message: 'Canvas not found.' });
    }
    expect((await getPlanLink(w.tenantId, planB.canvasId))?.campaignId).toBe(w.campaignB);
  });

  it('an org viewer reads the link but gets 403 on link and unlink, and nothing changes', async () => {
    const w = await world();
    const plan = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.campaign', orgId: w.orgA, initialState: STATE });
    expect((await w.owner.put(planRoute(w.orgA, plan.canvasId), { campaignId: w.campaignA })).status).toBe(200);
    const viewer = await w.person('viewer');
    const read = await viewer.c.get(planRoute(w.orgA, plan.canvasId));
    expect(read.status).toBe(200);
    expect(at(read.body, 'campaignId')).toBe(w.campaignA);
    expect((await viewer.c.del(planRoute(w.orgA, plan.canvasId))).status).toBe(403);
    expect((await viewer.c.put(planRoute(w.orgA, plan.canvasId), { campaignId: w.campaignA })).status).toBe(403);
    expect((await getPlanLink(w.tenantId, plan.canvasId))?.campaignId).toBe(w.campaignA);
  });

  it('a member who can read the plan but not write it gets 403 forbidden_scope, never a 404', async () => {
    const w = await world();
    const project = await createProject(w.tenantId, w.orgA, { name: 'Launch' }, w.ownerId);
    const plan = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.campaign', orgId: w.orgA, projectId: project.id, ownerSubject: { kind: 'project', id: project.id }, initialState: STATE });
    const editor = await w.person('editor');
    // Project policy gives every org editor write; the canvas WRITE predicate is
    // what this route must ask, so hold this one person at READ on the project.
    registerSubjectAccessResolver('project', async (tenantId, subject, caller) =>
      (caller === editor.userId ? 'read' : resolveProjectAccess(tenantId, subject.id, caller)));
    try {
      expect((await editor.c.get(planRoute(w.orgA, plan.canvasId))).status).toBe(200);
      for (const r of [
        await editor.c.put(planRoute(w.orgA, plan.canvasId), { campaignId: w.campaignA }),
        await editor.c.del(planRoute(w.orgA, plan.canvasId)),
      ]) {
        expect(r.status).toBe(403);
        expect(r.body, JSON.stringify(r.body)).toMatchObject({ error: 'forbidden_scope', details: { requiredScope: 'workspace:write' } });
      }
      expect(await getPlanLink(w.tenantId, plan.canvasId)).toBeNull();
      // Positive control: the owner (write on the project) links it.
      expect((await w.owner.put(planRoute(w.orgA, plan.canvasId), { campaignId: w.campaignA })).status).toBe(200);
    } finally {
      registerSubjectAccessResolver('project', async (tenantId, subject, caller) => resolveProjectAccess(tenantId, subject.id, caller));
    }
  });

  it('the picker list holds this org\'s plans with their campaign, never another client\'s', async () => {
    const w = await world();
    const mine = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.campaign', name: 'Spring plan', orgId: w.orgA, initialState: STATE });
    const linked = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.campaign', name: 'Summer plan', orgId: w.orgA, initialState: STATE });
    const theirs = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.campaign', name: 'Their plan', orgId: w.orgB, initialState: STATE });
    const notAPlan = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.slides', name: 'Deck', orgId: w.orgA, initialState: { title: 'Deck', slides: [] } });
    const projectB = await createProject(w.tenantId, w.orgB, { name: 'B project' }, w.ownerId);
    const theirProjectPlan = await createCanvasForTenant(w.tenantId, { canvasTypeId: 'canvas.campaign', name: 'B project plan', projectId: projectB.id, initialState: STATE });
    expect((await w.owner.put(planRoute(w.orgA, linked.canvasId), { campaignId: w.campaignA })).status).toBe(200);

    const list = await w.owner.get(plansList(w.orgA));
    expect(list.status).toBe(200);
    const plans = at(list.body, 'plans');
    if (!Array.isArray(plans)) throw new Error(JSON.stringify(list.body));
    const ids = plans.map((p) => at(p, 'canvasId'));
    expect(ids).toEqual(expect.arrayContaining([mine.canvasId, linked.canvasId]));
    for (const absent of [theirs.canvasId, notAPlan.canvasId, theirProjectPlan.canvasId]) expect(ids).not.toContain(absent);
    expect(plans.find((p) => at(p, 'canvasId') === linked.canvasId)).toMatchObject({ name: 'Summer plan', campaignId: w.campaignA });
    expect(plans.find((p) => at(p, 'canvasId') === mine.canvasId)).toMatchObject({ name: 'Spring plan', campaignId: null });
    expect(at(list.body, 'total')).toBe(plans.length);

    const searched = await w.owner.get(plansList(w.orgA, 'spring'));
    expect(at(searched.body, 'plans')).toEqual([expect.objectContaining({ canvasId: mine.canvasId })]);

    // A person outside the org is told the org does not exist.
    const outsider = client();
    await outsider.post('/host/openwop-app/test/login', { email: `out-${n++}@acme.test`, tenantId: `org:u0570-other-${n++}` });
    expect((await outsider.get(plansList(w.orgA))).status).toBe(404);
  });
});
