/**
 * unique-kill: backend/typescript/src/features/campaign-orchestration/routes.ts — a person outside the campaign's client accepted as its owner, or the member list given to a reader
 *
 * Campaign Studio CMP-01 (part) — a campaign's owner, through the real app:
 *  1. the campaign PATCH sets an owner who is a member of the campaign's client,
 *     reads it back by name, and `null` clears it; the same owner again writes nothing;
 *  2. a member of ANOTHER client of the same workspace, an unknown id, and a value
 *     that is not an id are each refused, and the campaign is unchanged;
 *  3. a viewer reads the owner by name but is not given the member list, and
 *     cannot change the owner;
 *  4. an owner who has left the client is still reported as the owner, marked as
 *     no longer a member;
 *  5. erasing the owner leaves the campaign with no owner, and the export lists
 *     the campaigns a person owns; another tenant's erasure touches nothing;
 *  6. a caller in another tenant gets a 404 on the owner read.
 *
 * Sabotage (each run, each red): the route not checking membership (2); the list
 * built from every member of the tenant (2); `options` sent to a reader (3); the
 * departed owner reported as none (4); the eraser not clearing the owner (5); the
 * export without `campaignsOwned` (5); the no-change return dropped (1).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign, getCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { eraseCampaignVariantSetSubject, exportCampaignVariantSetSubject } from '../src/features/campaign-orchestration/variants/erasure.js';
import { listMembers, deleteMember } from '../src/host/accessControlService.js';

let BASE: string; let server: http.Server; let n = 0;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const d = getToggleDefault('campaign-orchestration');
  if (d) await saveConfig({ ...d, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface OwnerBody { owner?: { userId: string; displayName: string; member: boolean } | null; canAssign?: boolean; options?: Array<{ userId: string; displayName: string }> }
interface Body extends OwnerBody { campaign?: { ownerUserId?: string; updatedAt?: string }; user?: { userId?: string }; orgId?: string; details?: { reason?: string; field?: string } }
type Client = ReturnType<typeof client>;
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body; text: string }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
    const text = await res.text();
    // The wire is untyped: `Body` names only the fields the cases below assert.
    let parsed: unknown; try { parsed = JSON.parse(text); } catch { parsed = {}; }
    return { status: res.status, body: parsed as Body, text };
  };
  return { get: (p: string) => call('GET', p), post: (p: string, b?: unknown) => call('POST', p, b), patch: (p: string, b?: unknown) => call('PATCH', p, b) };
}
const C = '/host/openwop-app/campaign-orchestration';

async function signup(c: Client, tenantId: string): Promise<string> {
  const r = await c.post('/host/openwop-app/test/login', { email: `own-${n++}@acme.test`, tenantId });
  expect(r.status, r.text).toBe(201);
  return r.body.user?.userId ?? '';
}
async function join(owner: Client, orgId: string, subject: string, displayName: string, roles: string[]): Promise<void> {
  const r = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName, subject, roles });
  expect(r.status, r.text).toBeLessThan(300);
}

/** A workspace with two clients. Client A: the admin, an editor (Edith) and a
 *  viewer (Vic). Client B: one member (Bo) who is in nothing of client A. */
async function setup() {
  const tenantId = `org:own-${Date.now()}-${n++}`;
  const admin = client(); const adminId = await signup(admin, tenantId);
  const orgA = (await admin.post('/host/openwop-app/orgs', { name: 'Client A' })).body.orgId ?? '';
  const orgB = (await admin.post('/host/openwop-app/orgs', { name: 'Client B' })).body.orgId ?? '';
  const editor = client(); const editorId = await signup(editor, tenantId); await join(admin, orgA, editorId, 'Edith', ['editor']);
  const viewer = client(); const viewerId = await signup(viewer, tenantId); await join(admin, orgA, viewerId, 'Vic', ['viewer']);
  const other = client(); const otherId = await signup(other, tenantId); await join(admin, orgB, otherId, 'Bo', ['admin']);
  const brief = await createBrief(tenantId, orgA, adminId, { name: `Launch ${n}`, channels: [{ type: 'email_sequence', enabled: true, config: {} }] });
  const { campaign } = await ensureDraftCampaign(tenantId, brief, adminId);
  const path = `${C}/campaigns/${campaign.id}`;
  return { tenantId, orgA, admin, adminId, editor, editorId, viewer, viewerId, otherId, id: campaign.id, path };
}

describe('CMP-01: a campaign owner', () => {
  it('1. sets a member of the client as owner, reads the name back, clears it, and writes nothing for the same owner again', async () => {
    const s = await setup();
    const before = await s.admin.get(`${s.path}/owner`);
    expect(before.status, before.text).toBe(200);
    expect(before.body.owner).toBeNull();
    expect(before.body.canAssign).toBe(true);
    // The people offered are client A's three members; Bo (client B) is not one.
    expect((before.body.options ?? []).map((o) => o.userId).sort()).toEqual([s.adminId, s.editorId, s.viewerId].sort());

    const set = await s.admin.patch(s.path, { ownerUserId: s.editorId });
    expect(set.status, set.text).toBe(200);
    expect(set.body.campaign?.ownerUserId).toBe(s.editorId);
    expect((await s.admin.get(`${s.path}/owner`)).body.owner).toEqual({ userId: s.editorId, displayName: 'Edith', member: true });

    const stamp = set.body.campaign?.updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const again = await s.admin.patch(s.path, { ownerUserId: s.editorId });
    expect(again.status).toBe(200);
    expect(again.body.campaign?.updatedAt).toBe(stamp);

    const cleared = await s.admin.patch(s.path, { ownerUserId: null });
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.body.campaign).not.toHaveProperty('ownerUserId');
    expect((await s.admin.get(`${s.path}/owner`)).body.owner).toBeNull();
  });

  it('2. refuses a member of another client, an unknown id and a non-id, leaving the campaign unchanged', async () => {
    const s = await setup();
    const outsider = await s.admin.patch(s.path, { ownerUserId: s.otherId });
    expect(outsider.status, outsider.text).toBe(422);
    expect(outsider.body.details).toMatchObject({ reason: 'owner_not_a_member', field: 'ownerUserId' });
    const unknown = await s.admin.patch(s.path, { ownerUserId: 'user:nobody-at-all' });
    expect(unknown.status).toBe(422);
    // Another client's member and a stranger read the same: no hint that the first exists.
    expect(unknown.text.replace('user:nobody-at-all', '')).toBe(outsider.text.replace(s.otherId, ''));
    for (const bad of [42, '', { id: s.editorId }, 'x'.repeat(201)]) {
      const r = await s.admin.patch(s.path, { ownerUserId: bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.details?.field).toBe('ownerUserId');
    }
    // A refused owner beside a valid field changes neither.
    const mixed = await s.admin.patch(s.path, { name: 'Renamed', ownerUserId: s.otherId });
    expect(mixed.status).toBe(422);
    const stored = await getCampaign(s.tenantId, s.id);
    expect(stored).not.toHaveProperty('ownerUserId');
    expect(stored?.name).not.toBe('Renamed');
  });

  it('3. a viewer sees the owner by name, is not given the member list, and cannot change the owner', async () => {
    const s = await setup();
    expect((await s.admin.patch(s.path, { ownerUserId: s.editorId })).status).toBe(200);
    const seen = await s.viewer.get(`${s.path}/owner`);
    expect(seen.status, seen.text).toBe(200);
    expect(seen.body.owner).toEqual({ userId: s.editorId, displayName: 'Edith', member: true });
    expect(seen.body.canAssign).toBe(false);
    expect(seen.body).not.toHaveProperty('options');
    expect(seen.text).not.toContain('Vic');
    const tried = await s.viewer.patch(s.path, { ownerUserId: s.viewerId });
    expect(tried.status).toBe(403);
    expect((await getCampaign(s.tenantId, s.id))?.ownerUserId).toBe(s.editorId);
    // An editor may assign.
    expect((await s.editor.get(`${s.path}/owner`)).body.canAssign).toBe(true);
  });

  it('4. an owner who has left the client is still the owner on record, marked as no longer a member', async () => {
    const s = await setup();
    expect((await s.admin.patch(s.path, { ownerUserId: s.editorId })).status).toBe(200);
    const row = (await listMembers(s.tenantId, s.orgA)).find((m) => m.subject === s.editorId);
    if (!row) throw new Error('editor member row missing');
    await deleteMember(row.memberId);
    const after = await s.admin.get(`${s.path}/owner`);
    expect(after.body.owner).toEqual({ userId: s.editorId, displayName: '', member: false });
    expect((after.body.options ?? []).map((o) => o.userId)).not.toContain(s.editorId);
    // They cannot be chosen again once cleared.
    expect((await s.admin.patch(s.path, { ownerUserId: null })).status).toBe(200);
    expect((await s.admin.patch(s.path, { ownerUserId: s.editorId })).status).toBe(422);
  });

  it('5. erasing the owner leaves no owner; the export lists what a person owns; another tenant is untouched', async () => {
    const s = await setup();
    expect((await s.admin.patch(s.path, { ownerUserId: s.editorId })).status).toBe(200);
    const exported = await exportCampaignVariantSetSubject(s.tenantId, s.editorId);
    expect(exported.campaignsOwned).toEqual([{ campaignId: s.id, orgId: s.orgA, name: expect.any(String) }]);
    expect(await exportCampaignVariantSetSubject(s.tenantId, s.viewerId)).not.toHaveProperty('campaignsOwned');
    expect(await exportCampaignVariantSetSubject('org:someone-else', s.editorId)).not.toHaveProperty('campaignsOwned');

    expect((await eraseCampaignVariantSetSubject('org:someone-else', s.editorId)).rowsTouched).toBe(0);
    expect((await getCampaign(s.tenantId, s.id))?.ownerUserId).toBe(s.editorId);
    const report = await eraseCampaignVariantSetSubject(s.tenantId, s.editorId);
    expect(report.rowsTouched).toBe(1);
    const stored = await getCampaign(s.tenantId, s.id);
    expect(stored).not.toHaveProperty('ownerUserId');
    expect(stored?.createdBy).toBe(s.adminId); // the creator is someone else and is kept
    expect(await exportCampaignVariantSetSubject(s.tenantId, s.editorId)).not.toHaveProperty('campaignsOwned');
  });

  it('6. a caller in another tenant gets a 404 on the owner read', async () => {
    const s = await setup();
    const stranger = client(); await signup(stranger, `org:own-stranger-${Date.now()}-${n++}`);
    const r = await stranger.get(`${s.path}/owner`);
    expect(r.status).toBe(404);
    expect(r.text).not.toContain('Edith');
  });
});
