/**
 * Campaign Brief — Personas (ADR 0156 Phase 1) — ROUTE harness. Boots the real
 * app and drives the persona surface over HTTP:
 *   - toggle gating (404 when `campaign-brief` is off)
 *   - create / list / get / update / delete a persona (org-scoped)
 *   - buyer-stage clamp + list filtering by brandId
 *   - IDOR: a co-tenant member without read in the org gets 404
 *   - CMP-04: proof needs and the persona's own words are stored, cleaned like the
 *     other lists, kept by an edit that does not mention them, absent on a persona
 *     that never had them, and reach the brief context a model reads
 *     (sabotage: dropping either line in `personaSection` reds the context case;
 *     writing `[]` on every update reds the "kept by an unrelated edit" case)
 *
 * Wave 30 (grade-tests): the IDOR stranger is a SAME-tenant user with no org
 * membership (it used to be a personal-tenant stranger, refused by the tenant key
 * before the org gate ran — sabotaging the gate stayed green), with the owner's
 * read as the positive control. The toggle-off leg restores in `finally`.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createOrg } from '../src/host/accessControlService.js';
import type { CampaignBrief, Persona } from '../src/features/campaign-brief/types.js';
import { assembleBriefContextText } from '../src/features/campaign-brief/briefContext.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';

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
  await enable('on');
}, 120_000);
afterAll(async () => { if (server) await new Promise<void>((res) => server.close(() => res())); });

/** The response bodies this file reads (each route fills a subset). */
interface Body { persona?: Persona; personas?: Persona[]; orgId?: string; user?: { userId: string } }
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

const uniqEmail = (who: string): string => `${who}-${Date.now()}-${n++}@acme.test`;
async function signup(c: Client, tenantId?: string): Promise<{ userId: string }> {
  const r = await c.post('/host/openwop-app/test/login', { email: uniqEmail('cb'), ...(tenantId ? { tenantId } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user!;
}
const enable = async (status: 'on' | 'off'): Promise<void> => { const d = getToggleDefault('campaign-brief'); if (d) await saveConfig({ ...d, status }, 'test'); };

async function ownerWithOrg(): Promise<{ owner: Client; orgId: string }> {
  const owner = client();
  await signup(owner);
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  return { owner, orgId: org.body.orgId! };
}

const P = '/host/openwop-app/campaign-brief/personas';

describe('campaign-brief personas — toggle gating', () => {
  it('404s when the toggle is off', async () => {
    await enable('off');
    try {
      const c = client();
      await signup(c);
      expect((await c.get(P)).status).toBe(404);
    } finally { await enable('on'); }
  });
});

describe('campaign-brief personas — CRUD', () => {
  it('creates, lists, gets, updates, deletes; clamps buyer stage', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const r = await owner.post(P, { orgId, name: 'Ops Director', role: 'Operations Director', buyerStage: 'not_a_stage', painPoints: ['labor shortage'], objections: ['too expensive'] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.persona!.buyerStage).toBe('problem_aware'); // clamped
    expect(r.body.persona!.painPoints).toEqual(['labor shortage']);
    const id = r.body.persona!.id;

    const list = await owner.get(`${P}?orgId=${orgId}`);
    expect(list.status).toBe(200);
    expect(list.body.personas!.map((p) => p.id)).toContain(id);

    const patched = await owner.patch(`${P}/${id}`, { buyerStage: 'product_aware', goals: ['cut cost'] });
    expect(patched.status).toBe(200);
    expect(patched.body.persona!.buyerStage).toBe('product_aware');
    expect(patched.body.persona!.goals).toEqual(['cut cost']);

    const del = await owner.del(`${P}/${id}`);
    expect(del.status).toBe(200);
    expect((await owner.get(`${P}/${id}`)).status).toBe(404);
  });

  it('filters personas by brandId', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const a = await owner.post(P, { orgId, name: 'A', brandId: 'brand-1' });
    await owner.post(P, { orgId, name: 'B', brandId: 'brand-2' });
    const list = await owner.get(`${P}?orgId=${orgId}&brandId=brand-1`);
    expect(list.body.personas!.map((p) => p.id)).toEqual([a.body.persona!.id]);
  });

  it('requires a name', async () => {
    const { owner, orgId } = await ownerWithOrg();
    expect((await owner.post(P, { orgId, name: '  ' })).status).toBe(400);
  });
});

describe('campaign-brief personas — isolation', () => {
  it('a member without read in the persona org gets a uniform 404', async () => {
    // ONE explicit tenant for owner + stranger: the stranger is a co-tenant user
    // with no membership in the org, so the ORG gate (not the tenant key) refuses.
    const tenantId = `cb-persona-iso-${Date.now()}-${n++}`;
    const owner = client();
    const { userId: ownerId } = await signup(owner, tenantId);
    const org = await createOrg({ tenantId, createdBy: ownerId, name: 'Acme', ownerSubject: ownerId });
    const created = await owner.post(P, { orgId: org.orgId, name: 'Secret' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.persona!.id;
    expect((await owner.get(`${P}/${id}`)).status).toBe(200); // positive control
    const stranger = client();
    await signup(stranger, tenantId);
    expect((await stranger.get(`${P}/${id}`)).status).toBe(404);
    expect((await stranger.patch(`${P}/${id}`, { name: 'x' })).status).toBe(404);
    expect((await owner.get(`${P}/${id}`)).body.persona!.name).toBe('Secret'); // the refused patch did not land
  });
});

describe('campaign-brief personas — proof needs and language (CMP-04)', () => {
  it('stores both lists cleaned, keeps them through an unrelated edit, replaces and clears them', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const made = await owner.post(P, { orgId, name: 'Ops Director', proofNeeds: ['  a case study from a 3PL  ', '', '   ', 'an audited number'], language: ['pick rate', 'mis-picks'] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.persona!.proofNeeds).toEqual(['a case study from a 3PL', 'an audited number']);
    expect(made.body.persona!.language).toEqual(['pick rate', 'mis-picks']);
    const id = made.body.persona!.id;

    const renamed = await owner.patch(`${P}/${id}`, { name: 'Operations Director' });
    expect(renamed.body.persona).toMatchObject({ name: 'Operations Director', proofNeeds: ['a case study from a 3PL', 'an audited number'], language: ['pick rate', 'mis-picks'] });

    const replaced = await owner.patch(`${P}/${id}`, { proofNeeds: ['an independent benchmark'], language: [] });
    expect(replaced.body.persona!.proofNeeds).toEqual(['an independent benchmark']);
    expect(replaced.body.persona!.language).toEqual([]);
    expect((await owner.get(`${P}/${id}`)).body.persona).toMatchObject({ proofNeeds: ['an independent benchmark'], language: [] });

    // Not a list: stored as none, never as the raw value.
    const odd = await owner.patch(`${P}/${id}`, { proofNeeds: 'a case study', language: { a: 1 } });
    expect([odd.body.persona!.proofNeeds, odd.body.persona!.language]).toEqual([[], []]);
  });

  it('both reach the brief context a model reads; a persona without them adds no line', async () => {
    const base: Persona = { id: 'p1', tenantId: 't', orgId: 'o', name: 'Ops Director', role: 'Operations', buyerStage: 'problem_aware', painPoints: [], objections: [], goals: [], demographics: '', createdBy: 'u', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
    const brief: CampaignBrief = await createBrief('t-cmp04', 'o', 'u', { name: 'Launch', productName: 'FlashPick' });
    const withThem = assembleBriefContextText(brief, [{ ...base, proofNeeds: ['a case study from a 3PL', 'an independent benchmark'], language: ['pick rate', 'mis-picks'] }]);
    expect(withThem).toContain('  Proof they need before believing a claim: a case study from a 3PL; an independent benchmark');
    expect(withThem).toContain('  Words and phrases they use (write in these where it fits; do not quote them as testimonials): pick rate; mis-picks');
    const without = assembleBriefContextText(brief, [base]);
    expect(without).toContain('- Ops Director (Operations)');
    expect(without).not.toMatch(/Proof they need|Words and phrases they use/);
    expect(assembleBriefContextText(brief, [{ ...base, proofNeeds: [], language: [] }])).toBe(without);
  });
});

