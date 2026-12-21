/**
 * Campaign Brief — Briefs (ADR 0156 Phase 2) — ROUTE harness. Drives the brief
 * surface over HTTP:
 *   - create / list / get / update / delete a brief (org-scoped)
 *   - validate → enabledChannels + completeness issues
 *   - R2 CB-SP-3: the budget currency stores only ISO-4217-shaped codes
 *   - IDOR: a co-tenant member without read in the org gets 404
 * (Kernel staleness on edit is pinned in campaign-brief-kernel.test.ts
 * "STILL demotes when a protected field genuinely changes".)
 *
 * Wave 30 (grade-tests): the IDOR stranger is a SAME-tenant user with no org
 * membership (it used to be a personal-tenant stranger, refused by the tenant key
 * before the org gate ran — sabotaging the gate stayed green), with the owner's
 * read as the positive control. Response bodies are typed (no `any`).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createOrg, createMember } from '../src/host/accessControlService.js';
import type { CampaignBrief, BriefValidationResult } from '../src/features/campaign-brief/types.js';
import type { Storage } from '../src/storage/storage.js';
import { markKernelReview, getBrief } from '../src/features/campaign-brief/briefService.js';
import { BRIEF_SEEDS_WORKFLOW_ID } from '../src/features/campaign-brief/intelWorkflows.js';
import { briefSourcesCollectionId } from '../src/features/campaign-brief/briefSeeds.js';
import { listDocuments } from '../src/features/kb/kbService.js';

let BASE: string;
let server: http.Server;
let storage: Storage;
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const d = getToggleDefault('campaign-brief'); if (d) await saveConfig({ ...d, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** The response bodies this file reads (each route fills a subset). */
interface Body extends Partial<BriefValidationResult> { brief?: CampaignBrief; pendingKernelRunId?: string; briefs?: CampaignBrief[]; orgId?: string; user?: { userId: string } }
interface Res<T = Body> { status: number; body: T }
interface Client { get: (p: string) => Promise<Res>; post: (p: string, b?: unknown) => Promise<Res>; patch: (p: string, b?: unknown) => Promise<Res>; del: (p: string) => Promise<Res> }
function client(): Client {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out = (res.status === 204 ? {} : await res.json().catch(() => ({}))) as Body;
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p) };
}

const uniqEmail = (): string => `cb-${Date.now()}-${n++}@acme.test`;
async function ownerWithOrg(): Promise<{ owner: Client; orgId: string }> {
  const owner = client();
  const r = await owner.post('/host/openwop-app/test/login', { email: uniqEmail() });
  expect(r.status).toBe(201);
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  return { owner, orgId: org.body.orgId! };
}

const B = '/host/openwop-app/campaign-brief/briefs';

describe('campaign-brief briefs — CRUD + validate', () => {
  it('creates a brief seeded with all five channels disabled', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const r = await owner.post(B, { orgId, name: 'Q4 Launch', productName: 'FlashPick' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.brief!.channels).toHaveLength(5);
    expect(r.body.brief!.channels.every((c) => c.enabled === false)).toBe(true);
    expect(r.body.brief!.status).toBe('draft');
  });

  it('R2 CB-SP-3: budget currency stores only ISO-4217-shaped codes — a malformed code is dropped, never the budget', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post(B, { orgId, name: 'Camp', productName: 'FlashPick' });
    const id = created.body.brief!.id;
    // The old sanitizer kept any <=8-char string ("DOLLARS") from agent/workflow
    // writes; money renders downstream key off this code.
    const bad = await owner.patch(`${B}/${id}`, { budget: { totalMinor: 5000, currency: 'DOLLARS' } });
    expect(bad.status).toBe(200);
    expect(bad.body.brief!.budget!.totalMinor).toBe(5000); // the budget survives
    expect(bad.body.brief!.budget!.currency).toBeUndefined(); // the junk code does not
    const good = await owner.patch(`${B}/${id}`, { budget: { totalMinor: 5000, currency: 'jpy' } });
    expect(good.body.brief!.budget!.currency).toBe('JPY'); // shaped codes normalize + store
  });

  // CMP-05 (ADR 1273) — the offer is written closed-world: a bad field is a 400 that
  // names it and the brief keeps its offer; null clears it.
  it('CMP-05: the offer is stored as sent, a bad field is refused by name, and null clears it', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const offer = {
      promise: 'Pick orders twice as fast in 30 days',
      price: { amountMinor: 49900, currency: 'usd', note: 'per site, per month' },
      bonuses: [{ name: 'Setup workshop', valueMinor: 120000 }, { name: '' }],
      guarantee: '30-day money-back',
      urgency: { deadline: '2027-01-31', note: 'Launch price' },
      riskReversal: 'Cancel any time',
      stray: 'dropped',
    };
    const created = await owner.post(B, { orgId, name: 'Offer', productName: 'FlashPick', offer });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.brief!.id;
    expect(created.body.brief!.offer).toEqual({
      promise: 'Pick orders twice as fast in 30 days',
      price: { amountMinor: 49900, currency: 'USD', note: 'per site, per month' },
      bonuses: [{ name: 'Setup workshop', valueMinor: 120000 }],
      guarantee: '30-day money-back',
      urgency: { deadline: '2027-01-31', note: 'Launch price' },
      riskReversal: 'Cancel any time',
    });
    const refusals: Array<[unknown, string]> = [
      [{ ...offer, promise: 'x'.repeat(1001) }, 'offer.promise'],
      [{ ...offer, price: { amountMinor: 499.5, currency: 'USD' } }, 'offer.price.amountMinor'],
      [{ ...offer, price: { amountMinor: 100, currency: 'DOLLARS' } }, 'offer.price.currency'],
      [{ ...offer, price: undefined }, 'offer.bonuses[0].valueMinor'],
      [{ ...offer, urgency: { deadline: '2027-02-30', note: '' } }, 'offer.urgency.deadline'],
      [{ ...offer, bonuses: Array.from({ length: 11 }, (_, i) => ({ name: `b${i}` })) }, 'offer.bonuses'],
    ];
    for (const [bad, field] of refusals) {
      const r = await owner.patch(`${B}/${id}`, { offer: bad });
      expect(r.status, field).toBe(400);
      expect(JSON.stringify(r.body), field).toContain(`"field":"${field}"`);
    }
    expect((await owner.get(`${B}/${id}`)).body.brief!.offer!.promise).toBe('Pick orders twice as fast in 30 days');
    const cleared = await owner.patch(`${B}/${id}`, { offer: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.brief!.offer).toBeUndefined();
  });

  it('validate reports completeness issues and the enabled channel set', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post(B, { orgId, name: 'Camp', productName: 'FlashPick' });
    const id = created.body.brief!.id;
    // Incomplete: no persona, no value prop, no enabled channel.
    let v = await owner.post(`${B}/${id}/validate`);
    expect(v.status).toBe(200);
    expect(v.body.valid).toBe(false);
    expect(v.body.enabledChannels).toEqual([]);
    expect(v.body.issues!.map((i) => i.field)).toEqual(expect.arrayContaining(['personaIds', 'messaging.primaryValueProp', 'channels']));

    // Complete it.
    await owner.patch(`${B}/${id}`, {
      personaIds: ['p1'],
      messaging: { primaryValueProp: 'Pick faster' },
      channels: [
        { type: 'landing_page', enabled: true, config: {} },
        { type: 'email_sequence', enabled: true, config: {} },
      ],
    });
    v = await owner.post(`${B}/${id}/validate`);
    expect(v.body.valid).toBe(true);
    expect(v.body.enabledChannels).toEqual(['landing_page', 'email_sequence']);
  });

  it('lists, gets, and deletes a brief', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post(B, { orgId, name: 'L', productName: 'P' });
    const id = created.body.brief!.id;
    expect((await owner.get(`${B}?orgId=${orgId}`)).body.briefs!.map((b) => b.id)).toContain(id);
    expect((await owner.get(`${B}/${id}`)).body.brief!.name).toBe('L');
    expect((await owner.del(`${B}/${id}`)).status).toBe(200);
    expect((await owner.get(`${B}/${id}`)).status).toBe(404);
  });
});

describe('campaign-brief briefs — isolation', () => {
  it('a member without read in the brief org gets a uniform 404', async () => {
    // ONE explicit tenant for owner + stranger: the stranger is a co-tenant user
    // with no membership in the org, so the ORG gate (not the tenant key) refuses.
    const tenantId = `cb-brief-iso-${Date.now()}-${n++}`;
    const owner = client();
    const who = await owner.post('/host/openwop-app/test/login', { email: uniqEmail(), tenantId });
    expect(who.status).toBe(201);
    const ownerId = who.body.user!.userId;
    const org = await createOrg({ tenantId, createdBy: ownerId, name: 'Acme', ownerSubject: ownerId });
    const created = await owner.post(B, { orgId: org.orgId, name: 'Secret', productName: 'P' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.brief!.id;
    expect((await owner.get(`${B}/${id}`)).status).toBe(200); // positive control
    const stranger = client();
    expect((await stranger.post('/host/openwop-app/test/login', { email: uniqEmail(), tenantId })).status).toBe(201);
    expect((await stranger.get(`${B}/${id}`)).status).toBe(404);
    expect((await stranger.del(`${B}/${id}`)).status).toBe(404);
    expect((await owner.get(`${B}/${id}`)).status).toBe(200); // the refused delete did not land
  });
});

describe('ADR 1020 D8 — a kernel waiting for approval is reported while its run waits', () => {
  it('GET reports pendingKernelRunId only while the marked run is still waiting-approval', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post(B, { orgId, name: 'Pending kernel', productName: 'P' });
    const brief = created.body.brief!;
    const now = new Date().toISOString();
    await storage.insertRun({ runId: 'run-kernel-pending', workflowId: 'campaign-studio.messaging-kernel', tenantId: brief.tenantId, status: 'waiting-approval', inputs: { briefId: brief.id }, metadata: {}, configurable: {}, createdAt: now, updatedAt: now });
    expect(await markKernelReview(brief.tenantId, brief.id, 'run-kernel-pending')).toBe(true);
    const waiting = await owner.get(`${B}/${brief.id}`);
    expect(waiting.body.pendingKernelRunId).toBe('run-kernel-pending');
    // Rejected (the run failed): the brief no longer claims a pending kernel.
    await storage.updateRun('run-kernel-pending', { status: 'failed', updatedAt: new Date().toISOString() });
    const after = await owner.get(`${B}/${brief.id}`);
    expect(after.body.pendingKernelRunId).toBeUndefined();
  });
});

// ADR 1272 D2–D3 — start from a source, over HTTP: the start stores the source and
// starts the seeds run; the apply re-reads the run, never the request body.
describe('ADR 1272 — start a brief from a source', () => {
  async function ownerBrief(): Promise<{ owner: Client; tenantId: string; orgId: string; ownerId: string; id: string }> {
    const tenantId = `cb-seeds-${Date.now()}-${n++}`;
    const owner = client();
    const who = await owner.post('/host/openwop-app/test/login', { email: uniqEmail(), tenantId });
    const ownerId = who.body.user!.userId;
    const org = await createOrg({ tenantId, createdBy: ownerId, name: 'Bakery', ownerSubject: ownerId });
    const created = await owner.post(B, { orgId: org.orgId, name: 'Ovens' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return { owner, tenantId, orgId: org.orgId, ownerId, id: created.body.brief!.id };
  }

  it('a file starts the seeds run, lands in the brief\'s sources and is the brief\'s last run', async () => {
    const { owner, tenantId, orgId, ownerId, id } = await ownerBrief();
    const r = await owner.post(`${B}/${id}/seeds`, { contentBase64: Buffer.from('We sell deck ovens to independent bakers.').toString('base64'), contentType: 'text/plain', title: 'About us' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const runId = (r.body as unknown as { runId: string }).runId;
    expect(runId).toBeTruthy();
    expect((await storage.getRun(runId))?.workflowId).toBe(BRIEF_SEEDS_WORKFLOW_ID);
    expect((await listDocuments(tenantId, orgId, briefSourcesCollectionId(id), { subject: ownerId })).map((d) => d.title)).toEqual(['About us']);
    const last = await owner.get(`${B}/${id}/seeds`);
    expect(last.status).toBe(200);
    expect((last.body as unknown as { lastRun: { runId: string } }).lastRun.runId).toBe(runId);
    expect((await owner.post(`${B}/${id}/seeds`, {})).status, 'no source').toBe(400);
  });

  it('apply takes the proposals from the run, not from the request', async () => {
    const { owner, tenantId, orgId, id } = await ownerBrief();
    const at = new Date().toISOString();
    await storage.insertRun({ runId: `seeds-${id}`, workflowId: BRIEF_SEEDS_WORKFLOW_ID, tenantId, status: 'completed', inputs: null, metadata: { campaignBrief: { briefId: id, kind: 'seeds' } }, configurable: {}, createdAt: at, updatedAt: at });
    await storage.appendEvent({ eventId: `e-seeds-${id}`, runId: `seeds-${id}`, type: 'node.completed', nodeId: 'extract_seeds', payload: { outputs: { proposals: { personas: [{ name: 'Owner-baker', role: 'Owner', buyerStage: 'problem_aware', painPoints: ['Uneven bakes'], objections: [] }], productSummary: 'Deck ovens.', competitors: ['OvenCo'] }, citations: [] } }, timestamp: at });
    const r = await owner.post(`${B}/${id}/seeds/apply`, { runId: `seeds-${id}`, version: 1, personas: [0], productSummary: true, competitors: [0], proposals: { personas: [{ name: 'Forged' }], productSummary: 'Forged' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const b = await getBrief(tenantId, id);
    expect(b!.productDescription).toBe('Deck ovens.');
    expect(b!.competitors).toEqual(['OvenCo']);
    expect((r.body as unknown as { personas: Array<{ name: string; orgId: string }> }).personas).toEqual([expect.objectContaining({ name: 'Owner-baker', orgId })]);
    // The brief moved on: the same apply again is stale.
    expect((await owner.post(`${B}/${id}/seeds/apply`, { runId: `seeds-${id}`, version: 1, personas: [0] })).status).toBe(409);
  });

  it('a viewer can read the proposals but cannot start or apply them', async () => {
    const { tenantId, orgId, id } = await ownerBrief();
    const viewer = client();
    const who = await viewer.post('/host/openwop-app/test/login', { email: uniqEmail(), tenantId });
    await createMember({ orgId, tenantId, displayName: 'Viewer', subject: who.body.user!.userId, roles: ['viewer'] });
    expect((await viewer.get(`${B}/${id}/seeds`)).status, 'positive control: the viewer reads').toBe(200);
    const at = new Date().toISOString();
    await storage.insertRun({ runId: `seeds-v-${id}`, workflowId: BRIEF_SEEDS_WORKFLOW_ID, tenantId, status: 'completed', inputs: null, metadata: { campaignBrief: { briefId: id, kind: 'seeds' } }, configurable: {}, createdAt: at, updatedAt: at });
    await storage.appendEvent({ eventId: `e-seeds-v-${id}`, runId: `seeds-v-${id}`, type: 'node.completed', nodeId: 'extract_seeds', payload: { outputs: { proposals: { personas: [], productSummary: 'Deck ovens.', competitors: [] }, citations: [] } }, timestamp: at });
    const applied = await viewer.post(`${B}/${id}/seeds/apply`, { runId: `seeds-v-${id}`, version: 1, productSummary: true });
    expect([403, 404]).toContain(applied.status);
    expect((await getBrief(tenantId, id))!.productDescription).toBe('');
    expect([403, 404]).toContain((await viewer.post(`${B}/${id}/seeds`, { url: 'https://example.com/' })).status);
  });

  it('a member without read in the org gets a uniform 404 on all three', async () => {
    const { tenantId, id } = await ownerBrief();
    const stranger = client();
    expect((await stranger.post('/host/openwop-app/test/login', { email: uniqEmail(), tenantId })).status).toBe(201);
    expect((await stranger.get(`${B}/${id}/seeds`)).status).toBe(404);
    expect((await stranger.post(`${B}/${id}/seeds`, { url: 'https://example.com/' })).status).toBe(404);
    expect((await stranger.post(`${B}/${id}/seeds/apply`, { runId: 'x', version: 1, personas: [0] })).status).toBe(404);
  });
});
