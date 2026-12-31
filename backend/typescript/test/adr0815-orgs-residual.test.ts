/**
 * ADR 0815 — the row-12 orgs residual, through the REAL production identity path
 * (personal sign-in → real `ws:` workspace → invite → accept → switch; demo mode
 * OFF, so no gate is vacuous). Every leg was RED on `origin/main 0b772c45e`.
 *
 *  D1 — a sub-org is not a door to workspace authority (create is owner-tier;
 *       tenant-wide authority in a `ws:` workspace is the ROOT membership's).
 *  D2 — the owner tier is judged per PERSON (group-derived, legacy twin).
 *  D3 — an identity is not edited in place; an update cannot resurrect; a
 *       demotion holds against a twin.
 *  D4 — removal (and demotion) takes down invites; leaving the workspace pauses
 *       the schedules that act as you, and a paused job cannot run as you again.
 *  D5 — member lifecycle events.
 *
 * Every refusal leg also re-reads state, so a 403 from an unrelated gate cannot pass.
 *
 * Sabotage that turns it red (each witnessed by /grade-tests probe):
 *  D1  `requireOrgCreate` owner check dropped; group owners ignored by
 *      `holdsOwnerRoleInTenant`; the tenant union / distinct-holder counting sub-org
 *      rows in a `ws:` workspace (or root-only OUTSIDE one)
 *  D2  `isEffectiveOwner` reading only the row's direct roles
 *  D3  identity_locked / identity_taken (POST + PATCH) / transfer_to_self refusals
 *      dropped; `updateMember` not propagating roles to twins; its CAS made a blind put
 *  D4  the `orgs.pending-invites` hook a no-op; the member-PATCH or group-PATCH
 *      demotion cascade dropped; the inviter row taken from act-as;
 *      `disableSchedulesActingAs` a no-op; trigger not refusing a paused job;
 *      re-registration re-arming it; `jobActorIsInactive` never true
 *  D7  `assertNotDeactivated` a no-op; the owner check on reactivate reading the stored
 *      roles only, or dropped; `rekeyDeactivated` a no-op; roles deleted meanwhile restored
 *  Groups  `groupCountsFor` without its organization check, or any one reader asking the
 *      tenant and the id only; the member-id check dropped from the POST or the PATCH route
 *  D5  role-set equality no-op removed (rename fires roles-changed); saml subject not redacted
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __hostExtStorage, DurableCollection } from '../src/host/hostExtPersistence.js';
import { getSetCookies } from './headerCookies.js';
import {
  accessRowsOf, createCustomRole, createGroup, createMember, createOrg, deleteMember, getMember, getMembersWithRole, hasDistinctScopeHolder, holdsOwnerRoleInTenant, isWorkspaceMember, listGroups,
  assertNotDeactivated, deactivateMember, listMembers, deleteOrg, eraseSubjectAccessControl, exportSubjectAccessControl, listDeactivatedMembers, listSharedTenantOwners, rekeyMemberSubject, removeDeactivatedMembershipsOf, relationshipRoles, resolveEffectiveAccess, resolveTenantLevelScopes, resolveSubjectScopesUnion, rolesHeldInTenant, updateMember,
} from '../src/host/accessControlService.js';
import { getJob, jobActorIsInactive, registerJob, updateJob } from '../src/host/schedulingService.js';
import { eraseNavigationSettingsSubject } from '../src/features/navigation-settings/service.js';
import { registerSessionAuthority } from '../src/host/sessionAuthority.js';
import { initHostEventDispatcher, type HostEventEnvelope } from '../src/host/hostEventDispatcher.js';
import type { Storage } from '../src/storage/storage.js';
import type { StartRunDeps } from '../src/host/runStarter.js';

const H = '/host/openwop-app';
let BASE = '';
let server: http.Server;
let storage: Storage;
let n = 0;
const saved: Record<string, string | undefined> = {};

interface M { memberId: string; roles: string[]; subject?: string; email?: string }
/** The fields these legs read off a response. Every leg asserts the status
 *  first, so a field it then reads is present (hence the `!`s below). */
interface ResBody {
  token?: string; workspaceId?: string; orgId?: string; memberId?: string; jobId?: string; groupId?: string;
  members?: M[]; keys?: Array<{ keyId: string }>; key?: { keyId: string }; roles?: string[];
  user?: { userId: string }; metadata?: { actingUserId?: string; disabledReason?: string };
  details?: { reason?: string; code?: string };
  orgs?: Array<{ orgId: string; scopes?: string[] }>;
}
interface Res { status: number; body: ResBody; tag?: string | null }

function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', connection: 'close', ...(cookie ? { cookie } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
    const parsed = res.status === 204 ? undefined : ((await res.json().catch(() => undefined)) as ResBody | undefined);
    return { status: res.status, body: parsed ?? {}, tag: res.headers.get('etag') };
  };
  return {
    call,
    get: (p: string) => call('GET', p),
    post: (p: string, b?: unknown) => call('POST', p, b),
    patch: (p: string, b?: unknown) => call('PATCH', p, b),
    del: (p: string) => call('DELETE', p),
  };
}
type Client = ReturnType<typeof client>;

async function signIn(c: Client, email: string, tenantId?: string): Promise<void> {
  const r = await c.post(`${H}/test/login`, { email, ...(tenantId ? { tenantId } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

const membersPath = (ws: string) => `${H}/orgs/${encodeURIComponent(ws)}/members`;
const groupsPath = (ws: string) => `${H}/orgs/${encodeURIComponent(ws)}/groups`;
const reasonOf = (r: Res) => r.body.details?.reason ?? r.body.details?.code;

async function members(c: Client, ws: string): Promise<M[]> {
  const r = await c.get(membersPath(ws));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.members!;
}

async function joinAs(owner: Client, ws: string, role: string): Promise<{ c: Client; m: M }> {
  const email = `r815-${role}-${n++}@acme.test`;
  const invite = await owner.post(`${H}/orgs/${encodeURIComponent(ws)}/invites`, { email, role });
  expect(invite.status, JSON.stringify(invite.body)).toBe(201);
  const c = client();
  await signIn(c, email);
  expect((await c.post(`${H}/orgs/invitations/accept`, { token: invite.body.token })).status).toBe(201);
  expect((await c.post(`${H}/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
  const m = (await members(owner, ws)).find((x) => x.email === email)!;
  return { c, m };
}

/** A shared workspace: one owner (+ its member row) and one member at `role`. */
async function fixture(role: string) {
  const owner = client();
  await signIn(owner, `r815-owner-${n++}@acme.test`);
  const ws = await owner.post(`${H}/workspaces`, { name: `R815 ${n++}` });
  expect(ws.status, JSON.stringify(ws.body)).toBe(201);
  const id = ws.body.workspaceId!;
  expect((await owner.post(`${H}/workspaces/${encodeURIComponent(id)}/switch`)).status).toBe(200);
  const ownerMember = (await members(owner, id)).find((m) => m.roles.includes('owner'))!;
  const { c: other, m: otherMember } = await joinAs(owner, id, role);
  return { owner, ws: id, ownerMember, other, otherMember };
}

/** A legacy twin row (ADR 0697), planted the way the race wrote them. */
async function plantTwin(ws: string, memberId: string, subject: string, roles: string[]): Promise<void> {
  const storage = __hostExtStorage()!;
  const now = '2026-01-01T00:00:00.000Z'; // a fixed fixture stamp — nothing here compares times
  await storage.kvSet(`hostext:access-members:${memberId}`, JSON.stringify({ memberId, orgId: ws, tenantId: ws, subject, displayName: 'Twin', roles, teamIds: [], createdAt: now, updatedAt: now }));
}

beforeAll(async () => {
  for (const k of ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_DEMO_MODE']) saved[k] = process.env[k];
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_DEMO_MODE;
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'adr0815', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'orgs', 'cdp', 'environments', 'entities']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
}, 120_000);

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('ADR 0815 D1 — a sub-org is not a door to workspace authority', () => {
  it('a Viewer cannot mint a sub-org in the shared workspace (and so cannot reach environments); the owner can', async () => {
    const { owner, other } = await fixture('viewer');
    const r = await other.post(`${H}/orgs`, { name: 'door' });
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(reasonOf(r)).toBe('owner_required');
    expect((await other.post(`${H}/environments`, { name: 'after' })).status).toBe(403);
    expect((await owner.post(`${H}/orgs`, { name: 'Team A' })).status).toBe(201);
  });

  it('owning a SUB-org confers no workspace-wide authority: no environments, no key admin, root roles on /access/effective', async () => {
    const { owner, ws, other, otherMember } = await fixture('viewer');
    const sub = await owner.post(`${H}/orgs`, { name: 'Team B' });
    expect(sub.status).toBe(201);
    const add = await owner.post(`${H}/test/orgs/${encodeURIComponent(sub.body.orgId!)}/members`, { displayName: 'v', subject: otherMember.subject, roles: ['owner'] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect((await other.post(`${H}/environments`, { name: 'y' })).status).toBe(403);
    // Key oversight is workspace management: a sub-org owner sees only its own keys.
    const ownerKey = await owner.post(`${H}/developer-keys`, { name: 'owner-ci', scopes: ['*'] });
    expect(ownerKey.status, JSON.stringify(ownerKey.body)).toBe(201);
    const list = await other.get(`${H}/developer-keys`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.keys!.map((k) => k.keyId)).not.toContain(ownerKey.body.key!.keyId);
    // Tenant-level resolution is the root row: viewer, never the sub-org's owner.
    expect((await resolveTenantLevelScopes(ws, otherMember.subject!)).scopes).not.toContain('host:members:manage');
    expect((await resolveSubjectScopesUnion(ws, otherMember.subject!)).scopes).not.toContain('workspace:write');
    // …while it IS authority inside that sub-org.
    expect((await other.post(`${H}/orgs/${encodeURIComponent(sub.body.orgId!)}/teams`, { name: 'inside' })).status).toBe(201);
  });

  it('in a ROOT-LESS shared tenant (the SAML `default` shape) only an existing owner creates orgs; the bootstrap still works', async () => {
    const T = `t-r815-${n++}`;
    const first = client();
    await signIn(first, `r815-saml-a-${n++}@acme.test`, T);
    expect((await first.post(`${H}/orgs`, { name: 'first' })).status).toBe(201);
    const mallory = client();
    await signIn(mallory, `r815-saml-m-${n++}@acme.test`, T);
    const r = await mallory.post(`${H}/orgs`, { name: 'mine' });
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(reasonOf(r)).toBe('owner_required');
    expect((await first.post(`${H}/orgs`, { name: 'second' })).status).toBe(201);
  });
});

describe('ADR 0815 D1 — regressions: what must keep working', () => {
  it('an OWNER-created sub-org keeps its owners: root owners manage it and the workspace (the prod shape)', async () => {
    const { owner, ws, ownerMember } = await fixture('viewer');
    const { c: second, m: secondM } = await joinAs(owner, ws, 'viewer');
    expect((await owner.post(`${membersPath(ws)}/${encodeURIComponent(secondM.memberId)}/transfer-ownership`, {})).status).toBe(200);
    const sub = await owner.post(`${H}/orgs`, { name: 'Owner-made' });
    expect(sub.status).toBe(201);
    const subMembers = `${H}/test/orgs/${encodeURIComponent(sub.body.orgId!)}/members`; // #5945: the auth test seam, same handler
    expect((await owner.post(subMembers, { displayName: 's', subject: secondM.subject, roles: ['owner'] })).status).toBe(201);
    for (const c of [owner, second]) {
      expect((await c.post(`${H}/orgs/${encodeURIComponent(sub.body.orgId!)}/teams`, { name: `t-${n++}` })).status).toBe(201);
      expect((await c.post(`${H}/environments`, { name: `e-${n++}` })).status).toBe(201);
    }
    expect((await resolveTenantLevelScopes(ws, ownerMember.subject!)).scopes).toContain('host:org:manage');
  });

  it('OUTSIDE a ws: workspace the RFC 0049 protocol-scope union is unchanged (viewer in A + editor in B ⇒ workspace:write)', async () => {
    const T = `acme-r815-${n++}`;
    const a = await createOrg({ tenantId: T, createdBy: 'user:x', name: 'A' });
    const b = await createOrg({ tenantId: T, createdBy: 'user:x', name: 'B' });
    await createMember({ orgId: a.orgId, tenantId: T, displayName: 'u', subject: 'user:r815-union', roles: ['viewer'] });
    await createMember({ orgId: b.orgId, tenantId: T, displayName: 'u', subject: 'user:r815-union', roles: ['editor'] });
    expect((await resolveSubjectScopesUnion(T, 'user:r815-union')).scopes).toContain('workspace:write');
  });
});

// ADR 1377 item 8. Sabotage: answer `orgs` for a named member or while viewing as one; list an
// organization the caller holds nothing in; ignore `holding`.
describe('a person learns their own rights in each organization, and nobody else\'s', () => {
  const effective = `${H}/access/effective`;
  const rights = (r: Res) => Object.fromEntries((r.body.orgs ?? []).map((o) => [o.orgId, o.scopes ?? []]));

  it('a role in one of two organizations names that one only, and `GET /orgs?holding=` lists that one only', async () => {
    const T = `t-r1377-${n++}`;
    const boss = client();
    await signIn(boss, `r1377-boss-${n++}@acme.test`, T);
    const mine = (await boss.post(`${H}/orgs`, { name: 'Mine' })).body.orgId!;
    const theirs = (await boss.post(`${H}/orgs`, { name: 'Theirs' })).body.orgId!;
    const writer = client();
    const subject = (await writer.post(`${H}/test/login`, { email: `r1377-writer-${n++}@acme.test`, tenantId: T })).body.user!.userId;
    expect((await writer.get(effective)).body.orgs).toEqual([]);
    const added = await boss.post(`${H}/test/orgs/${encodeURIComponent(mine)}/members`, { displayName: 'w', subject, roles: ['editor'] });
    expect(added.status, JSON.stringify(added.body)).toBe(201);

    const own = await writer.get(effective);
    expect(Object.keys(rights(own))).toEqual([mine]);
    expect(rights(own)[mine]).toContain('workspace:write');
    expect((await writer.get(`${H}/orgs?holding=workspace:read`)).body.orgs!.map((o) => o.orgId)).toEqual([mine]);
    expect((await writer.get(`${H}/orgs?holding=host:content:publish`)).body.orgs).toEqual([]);
    expect((await writer.get(`${H}/orgs?holding=everything`)).status).toBe(400);
    expect((await boss.get(`${H}/orgs?holding=workspace:read`)).body.orgs!.map((o) => o.orgId)).toEqual(expect.arrayContaining([mine, theirs]));

    // Asked about one organization, or about somebody else, the list is not there.
    expect((await writer.get(`${effective}?orgId=${encodeURIComponent(mine)}`)).body.orgs).toBeUndefined();
    const id = encodeURIComponent(added.body.memberId!);
    for (const about of [await boss.call('GET', effective, undefined, { 'x-openwop-act-as': added.body.memberId! }), await boss.get(`${effective}?memberId=${id}`), await writer.get(`${effective}?memberId=${id}`), await boss.get(`${effective}?subject=${encodeURIComponent(subject)}`)]) {
      expect([about.status, about.body.orgs]).toEqual([200, undefined]);
    }
    // Nor in another workspace.
    const outsider = client();
    await signIn(outsider, `r1377-out-${n++}@acme.test`);
    expect(Object.keys(rights(await outsider.get(effective)))).not.toContain(mine);
  });

  it('in a shared workspace the workspace\'s own row and the organization\'s are told apart', async () => {
    const { owner, ws, other, otherMember } = await fixture('viewer');
    const sub = (await owner.post(`${H}/orgs`, { name: 'Client' })).body.orgId!;
    expect((await owner.post(`${H}/test/orgs/${encodeURIComponent(sub)}/members`, { displayName: 'v', subject: otherMember.subject, roles: ['editor'] })).status).toBe(201);
    const held = rights(await other.get(effective));
    expect([held[sub]?.includes('workspace:write'), held[ws]?.includes('workspace:write')]).toEqual([true, false]);
  });

  // A client's organization with no role in it refuses even the workspace owner; `holding` says so.
  it('`holding` lists only what the organization\'s own routes allow, for the workspace owner too', async () => {
    const { owner, ws } = await fixture('viewer');
    const sub = (await createOrg({ tenantId: ws, name: 'Not mine', createdBy: 'user:seed' })).orgId;
    expect((await owner.get(`${H}/cms/orgs/${encodeURIComponent(sub)}/pages`)).status).toBe(403);
    expect((await owner.get(`${H}/orgs`)).body.orgs!.map((o) => o.orgId)).toContain(sub);
    expect((await owner.get(`${H}/orgs?holding=workspace:read`)).body.orgs!.map((o) => o.orgId)).toEqual([ws]);
  });

  // A personal workspace asks who its owner is (ADR 0508 correction): once for a request, not once
  // for each organization. Sabotage: ask `isPersonalWorkspaceOwner` instead of `rows.ownsPersonal`.
  it('in a personal workspace the owner is looked up once, however many organizations are asked about', async () => {
    const home = `user:r1377-home-${n++}`;
    const at = { tenantId: home, createdBy: 'user:seed' };
    const root = await createMember({ tenantId: home, orgId: home, subject: 'user:r1377-co', displayName: 'Co', roles: ['viewer'] });
    await createGroup({ tenantId: home, orgId: home, name: 'Owners', roles: ['owner'], memberIds: [root.memberId] });
    await createMember({ tenantId: home, orgId: home, subject: 'user:r1377-guest', displayName: 'Guest', roles: ['editor'] });
    const orgIds: string[] = [];
    while (orgIds.length < 4) orgIds.push((await createOrg({ ...at, name: `Client ${n++}` })).orgId);
    process.env.OPENWOP_DEMO_MODE = 'true';
    const looked = vi.spyOn(DurableCollection.prototype, 'listContainingText');
    try {
      const rows = accessRowsOf(home, { many: true });
      for (const orgId of orgIds) expect((await resolveEffectiveAccess(home, { subject: 'user:r1377-co', orgId, rows })).basis).toBe('tenant-owner');
      expect(looked).toHaveBeenCalledTimes(1);
      // Kept per person: the owner's answer is not the guest's.
      for (const orgId of orgIds) expect((await resolveEffectiveAccess(home, { subject: 'user:r1377-guest', orgId, rows })).scopes).toEqual([]);
    } finally { looked.mockRestore(); delete process.env.OPENWOP_DEMO_MODE; }
  });

  // Sabotage: resolve each organization from rows of its own again; read a store per organization.
  it('the answer is the per-organization resolver\'s, and costs the same for 5 organizations and for 50', async () => {
    const { owner, ws, ownerMember, other, otherMember } = await fixture('viewer');
    const { c: groupie, m: groupieMember } = await joinAs(owner, ws, 'viewer');
    const { c: plain } = await joinAs(owner, ws, 'viewer');
    const at = { tenantId: ws, createdBy: 'user:seed' };
    const orgIds = [ws];
    const more = async (upTo: number): Promise<void> => { while (orgIds.length < upTo) orgIds.push((await createOrg({ ...at, name: `Client ${n++}` })).orgId); };
    await more(5);
    const [, one, two, three] = orgIds as [string, string, string, string];
    const custom = await createCustomRole({ tenantId: ws, orgId: two, name: 'Reviewer', scopes: ['workspace:read', 'host:content:publish'] });
    await createMember({ tenantId: ws, orgId: one, subject: otherMember.subject!, displayName: 'E', roles: ['editor'] });
    await createMember({ tenantId: ws, orgId: two, subject: otherMember.subject!, displayName: 'C', roles: [custom.roleId] });
    const bare = await createMember({ tenantId: ws, orgId: three, subject: groupieMember.subject!, displayName: 'G', roles: [] });
    await createGroup({ tenantId: ws, orgId: three, name: 'Editors', roles: ['editor'], memberIds: [bare.memberId] });
    await createMember({ tenantId: ws, orgId: one, subject: ownerMember.subject!, displayName: 'O', roles: ['owner'] });
    const key = await owner.post(`${H}/developer-keys`, { name: 'one client', scopes: ['workspace:read'], orgIds: [one] });
    expect(key.status, JSON.stringify(key.body)).toBe(201);

    const shared = [accessRowsOf(ws), accessRowsOf(ws, { many: true })];
    const inAll = async (subject: string) => Object.fromEntries((await Promise.all(orgIds.map(async (orgId) => {
      const alone = await resolveEffectiveAccess(ws, { subject, orgId });
      for (const rows of shared) expect(await resolveEffectiveAccess(ws, { subject, orgId, rows }), `${subject} in ${orgId}`).toEqual(alone);
      return [orgId, alone.scopes] as const;
    }))).filter(([, scopes]) => scopes.length > 0));
    const theirs = await inAll(otherMember.subject!);
    expect([Object.keys(theirs), theirs[two]]).toEqual([[ws, one, two], ['workspace:read', 'host:content:publish']]);
    expect(rights(await other.get(effective))).toEqual(theirs);
    const byGroup = await inAll(groupieMember.subject!);
    expect(byGroup[three]).toContain('workspace:write');
    expect(rights(await groupie.get(effective))).toEqual(byGroup);
    expect(Object.keys(rights(await plain.get(effective)))).toEqual([ws]);
    expect(await inAll('user:nobody')).toEqual({});
    expect(await inAll(`apikey:${key.body.key!.keyId}`)).toEqual({ [one]: ['workspace:read'] });

    // Counted by store and method, so a difference names the store. The spies see the whole process:
    // the custom-domain and the two-factor steps before the route read one fixed key again when
    // their memory runs out, and a timed job may read beside the request. The two fixed keys are left out; of
    // the rest the smallest of three counts, which a read made for each organization is in every time.
    const byTheClock = ['custom-domains:meta.get(version)', `governance:policy.get(${ws})`];
    const once = async (path: string): Promise<Map<string, number>> => {
      const methods = ['list', 'get', 'listByPrefix', 'listForTenant', 'listForTenantIndexed'] as const;
      const spies = methods.map((m) => vi.spyOn(DurableCollection.prototype, m));
      try {
        expect((await other.get(path)).status).toBe(200);
        const seen = new Map<string, number>();
        spies.forEach((spy, at) => spy.mock.calls.forEach((args, i) => {
          const store = `${(spy.mock.contexts[i] as unknown as { name: string }).name}.${methods[at]}`;
          if (!byTheClock.includes(`${store}(${String(args[0])})`)) seen.set(store, (seen.get(store) ?? 0) + 1);
        }));
        return seen;
      } finally { for (const x of spies) x.mockRestore(); }
    };
    const reads = async (path: string): Promise<Record<string, number>> => {
      const [first, ...rest] = [await once(path), await once(path), await once(path)] as const;
      return Object.fromEntries([...first].map(([store, times]) => [store, Math.min(times, ...rest.map((x) => x.get(store) ?? 0))] as const).filter(([, times]) => times > 0));
    };
    const paths = [effective, `${H}/orgs?holding=workspace:read`, `${H}/orgs`];
    const few: Array<Record<string, number>> = []; const many: Array<Record<string, number>> = [];
    for (const p of paths) { await once(p); few.push(await reads(p)); }
    await more(50);
    for (const p of paths) many.push(await reads(p));
    expect(few.every((x) => (x['access-members.list'] ?? 0) > 0), JSON.stringify(few)).toBe(true);
    expect(many).toEqual(few);
  });
});

// Here because it needs people whose home is not the workspace. `menu-config.test.ts` signs everybody
// in with the two being one, which is how the default could stand under the operator's home unseen.
// Sabotage: key the default by the resolved user's tenant again; drop the deletion hook, or its
// root check; drop the `updatedBy` leg of the eraser.
describe('ADR 0139 — the default menu of a shared workspace', () => {
  const MENU = `${H}/menu-config`;
  const hide = (path: string) => ({ items: { [path]: { hidden: true } }, headers: [] });
  const layers = async (c: Client) => (await c.get(MENU)).body as unknown as { tenant: unknown; user: unknown };
  const NONE = { items: {}, headers: [] };
  const rowOf = async (ws: string) => JSON.parse((await __hostExtStorage()!.kvGet(`hostext:navigation-settings:config:${ws}:tenant`)) ?? 'null') as { updatedBy: string } | null;

  it('reaches everybody in it and nobody else, and goes with the workspace', async () => {
    const { owner, ws, ownerMember, other } = await fixture('viewer');
    const { personal: home } = (await owner.get(`${H}/me/workspaces`)).body as unknown as { personal: string };
    expect(home).toMatch(/^user:/);
    const outsider = client();
    await signIn(outsider, `r0139-out-${n++}@acme.test`);
    const was = process.env.OPENWOP_SUPERADMIN_TENANTS;
    process.env.OPENWOP_SUPERADMIN_TENANTS = home;
    try {
      expect((await other.call('PUT', `${MENU}/tenant`, { config: hide('/cms') })).status).toBe(403);
      expect((await owner.call('PUT', `${MENU}/me`, { config: hide('/boards') })).status).toBe(200);
      expect((await owner.call('PUT', `${MENU}/tenant`, { config: hide('/widgets') })).status).toBe(200);
      expect(await layers(other)).toEqual({ tenant: hide('/widgets'), user: NONE });
      expect(await layers(owner)).toEqual({ tenant: hide('/widgets'), user: hide('/boards') });
      expect(await layers(outsider)).toEqual({ tenant: NONE, user: NONE });

      // Two operators' tabs: the tag a menu was loaded with guards this workspace's default.
      const loaded = (await owner.get(MENU)).tag!;
      await new Promise((r) => setTimeout(r, 5)); // the version is a time in milliseconds
      expect((await owner.call('PUT', `${MENU}/tenant`, { config: hide('/prompts') }, { 'if-match': loaded })).status).toBe(200);
      expect((await owner.call('PUT', `${MENU}/tenant`, { config: hide('/widgets') }, { 'if-match': loaded })).status).toBe(409);
      expect((await layers(other)).tenant).toEqual(hide('/prompts'));

      // At home the operator has their own layer, and no default from the workspace.
      expect((await owner.post(`${H}/workspaces/${encodeURIComponent(home)}/switch`)).status).toBe(200);
      expect(await layers(owner)).toEqual({ tenant: NONE, user: hide('/boards') });
    } finally { if (was === undefined) delete process.env.OPENWOP_SUPERADMIN_TENANTS; else process.env.OPENWOP_SUPERADMIN_TENANTS = was; }

    // Erased in the workspace, the operator is no longer named on it and the menu stays.
    expect((await rowOf(ws))?.updatedBy).toBe(ownerMember.subject);
    await eraseNavigationSettingsSubject(ws, ownerMember.subject!);
    expect((await rowOf(ws))?.updatedBy).toBe('erased:subject');
    expect((await layers(other)).tenant).toEqual(hide('/prompts'));

    // An organization inside the workspace takes nothing with it; the workspace does.
    const inside = await createOrg({ tenantId: ws, name: 'Client', createdBy: 'user:seed' });
    expect((await deleteOrg(inside.orgId)).org).toBe(true);
    expect(await rowOf(ws)).not.toBeNull();
    expect((await deleteOrg(ws)).org).toBe(true);
    expect(await rowOf(ws)).toBeNull();
  });
});

describe('ADR 0815 D1b — every tenant-level reader sees the root row', () => {
  it('/access/effective (no orgId) and the distinct-approver check read the ROOT membership, not a sub-org owner row', async () => {
    const { owner, ws, other, otherMember, ownerMember } = await fixture('viewer');
    const sub = await owner.post(`${H}/orgs`, { name: 'Sub' });
    expect((await owner.post(`${H}/test/orgs/${encodeURIComponent(sub.body.orgId!)}/members`, { displayName: 'v', subject: otherMember.subject, roles: ['owner'] })).status).toBe(201);
    const eff = await other.call('GET', `${H}/access/effective`);
    expect(eff.status).toBe(200);
    expect(eff.body.roles).toEqual(['viewer']);
    // A sub-org owner is not a second workspace decider: the real owner is alone.
    expect(await hasDistinctScopeHolder(ws, 'host:members:manage', ownerMember.subject!)).toBe(false);
  });

  it('in a root-less tenant, an owner through a GROUP may create orgs', async () => {
    const T = `t-r815-grp-${n++}`;
    const first = client();
    await signIn(first, `r815-g-a-${n++}@acme.test`, T);
    const boot = await first.post(`${H}/orgs`, { name: 'first' });
    expect(boot.status).toBe(201);
    const g = client();
    const login = await g.call('POST', `${H}/test/login`, { email: `r815-g-b-${n++}@acme.test`, tenantId: T });
    const subject = login.body.user!.userId;
    const row = await createMember({ orgId: boot.body.orgId!, tenantId: T, displayName: 'G', subject, roles: ['viewer'] });
    expect((await g.post(`${H}/orgs`, { name: 'not yet' })).status).toBe(403);
    await createGroup({ orgId: boot.body.orgId!, tenantId: T, name: 'owners', roles: ['owner'], memberIds: [row.memberId] });
    expect((await g.post(`${H}/orgs`, { name: 'now' })).status).toBe(201);
  });
});

describe('ADR 0815 D2 — the owner tier is judged per person', () => {
  it('an admin cannot remove a GROUP-derived owner, nor re-point its row at itself', async () => {
    const { owner, ws, other, otherMember } = await fixture('admin');
    const { m: v } = await joinAs(owner, ws, 'viewer');
    expect((await owner.post(groupsPath(ws), { name: 'owners', roles: ['owner'], memberIds: [v.memberId] })).status).toBe(201);
    const rebind = await other.patch(`${membersPath(ws)}/${encodeURIComponent(v.memberId)}`, { subject: otherMember.subject });
    expect(rebind.status, JSON.stringify(rebind.body)).toBe(403);
    const drop = await other.del(`${membersPath(ws)}/${encodeURIComponent(v.memberId)}`);
    expect(drop.status, JSON.stringify(drop.body)).toBe(403);
    expect(reasonOf(drop)).toBe('owner_required');
    expect((await getMember(v.memberId))?.subject).toBe(v.subject);
  });

  it('an admin cannot re-role a GROUP-derived owner either (D2 alone — no identity change involved)', async () => {
    const { owner, ws, other } = await fixture('admin');
    const { m: v } = await joinAs(owner, ws, 'viewer');
    expect((await owner.post(groupsPath(ws), { name: 'owners', roles: ['owner'], memberIds: [v.memberId] })).status).toBe(201);
    const r = await other.patch(`${membersPath(ws)}/${encodeURIComponent(v.memberId)}`, { roles: ['editor'] });
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(reasonOf(r)).toBe('owner_required');
    expect((await getMember(v.memberId))?.roles).toEqual(['viewer']);
  });

  it("an admin cannot remove an OWNER by deleting the owner's legacy non-owner twin", async () => {
    const { owner, ws, ownerMember, other } = await fixture('admin');
    const { m: second } = await joinAs(owner, ws, 'viewer');
    expect((await owner.post(`${membersPath(ws)}/${encodeURIComponent(second.memberId)}/transfer-ownership`, {})).status).toBe(200);
    const twinId = `mbr-r815-twin-${n++}`;
    await plantTwin(ws, twinId, ownerMember.subject!, ['viewer']);
    const drop = await other.del(`${membersPath(ws)}/${twinId}`);
    expect(drop.status, JSON.stringify(drop.body)).toBe(403);
    expect((await members(other, ws)).some((m) => m.memberId === ownerMember.memberId)).toBe(true);
  });
});

describe('ADR 0815 D3 — identity is not edited in place; updates neither resurrect nor half-apply', () => {
  it('an owner cannot re-point a member at another identity: the old person would have kept the workspace', async () => {
    const { owner, ws, other, otherMember } = await fixture('editor');
    const r = await owner.patch(`${membersPath(ws)}/${encodeURIComponent(otherMember.memberId)}`, { subject: 'user:someone-else' });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(reasonOf(r)).toBe('identity_locked');
    expect((await getMember(otherMember.memberId))?.subject).toBe(otherMember.subject);
    expect((await other.get(membersPath(ws))).status).toBe(200);
  });

  it('a sub-org cannot hold the same identity twice', async () => {
    const { owner, otherMember } = await fixture('editor');
    const sub = await owner.post(`${H}/orgs`, { name: 'Twins' });
    const path = `${H}/test/orgs/${encodeURIComponent(sub.body.orgId!)}/members`; // #5945: the auth test seam, same handler and rules
    expect((await owner.post(path, { displayName: 'a', subject: otherMember.subject, roles: ['viewer'] })).status).toBe(201);
    const dup = await owner.post(path, { displayName: 'b', subject: otherMember.subject, roles: ['viewer'] });
    expect(dup.status, JSON.stringify(dup.body)).toBe(409);
    expect(reasonOf(dup)).toBe('identity_taken');
  });

  it('transfer-ownership with stepDown onto your own twin row is refused', async () => {
    const { owner, ws, ownerMember } = await fixture('viewer');
    const twinId = `mbr-r815-self-${n++}`;
    await plantTwin(ws, twinId, ownerMember.subject!, ['viewer']);
    const r = await owner.post(`${membersPath(ws)}/${twinId}/transfer-ownership`, { stepDown: true });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(reasonOf(r)).toBe('transfer_to_self');
    expect((await getMember(ownerMember.memberId))?.roles).toContain('owner');
  });

  it('a subject-less sub-org placeholder can be bound, but not onto an identity already there', async () => {
    const { owner, otherMember } = await fixture('editor');
    const sub = await owner.post(`${H}/orgs`, { name: 'Bind' });
    const path = `${H}/test/orgs/${encodeURIComponent(sub.body.orgId!)}/members`; // #5945: the auth test seam, same handler and rules
    expect((await owner.post(path, { displayName: 'real', subject: otherMember.subject, roles: ['viewer'] })).status).toBe(201);
    const ph = await owner.post(path, { displayName: 'placeholder', roles: ['viewer'] });
    expect(ph.status).toBe(201);
    const taken = await owner.patch(`${path}/${ph.body.memberId}`, { subject: otherMember.subject });
    expect(taken.status, JSON.stringify(taken.body)).toBe(409);
    expect(reasonOf(taken)).toBe('identity_taken');
    expect((await owner.patch(`${path}/${ph.body.memberId}`, { subject: 'user:r815-new-person' })).status).toBe(200);
  });

  it('a demotion holds against a legacy twin', async () => {
    const WS = `ws:r815-demote-${n++}`;
    await createMember({ orgId: WS, tenantId: WS, displayName: 'O', subject: 'user:r815-o', roles: ['owner'] });
    const visible = await createMember({ orgId: WS, tenantId: WS, displayName: 'A', subject: 'user:r815-adm', roles: ['admin'] });
    await plantTwin(WS, `mbr-r815-adm-twin-${n++}`, 'user:r815-adm', ['admin']);
    expect((await resolveTenantLevelScopes(WS, 'user:r815-adm')).scopes).toContain('host:members:manage');
    await updateMember(visible.memberId, { roles: ['viewer'] });
    expect((await resolveTenantLevelScopes(WS, 'user:r815-adm')).scopes, 'the demotion must hold').not.toContain('host:members:manage');
  });

  it('20 forced interleavings of deleteMember ∥ updateMember: the removal always holds', async () => {
    const WS = `ws:r815-race-${n++}`;
    await createMember({ orgId: WS, tenantId: WS, displayName: 'O', subject: 'user:r815-race-owner', roles: ['owner'] });
    for (let i = 0; i < 20; i++) {
      const subject = `user:r815-race-${i}`;
      const m = await createMember({ orgId: WS, tenantId: WS, displayName: 'M', subject, roles: ['editor'] });
      await Promise.all([deleteMember(m.memberId), updateMember(m.memberId, { displayName: `renamed-${i}` }).catch(() => null)]);
      expect(await getMember(m.memberId), `interleaving ${i} resurrected the row`).toBeNull();
      expect(await isWorkspaceMember(subject, WS)).toBe(false);
    }
  });
});

describe('groups belong to one organization', () => {
  /** A shared workspace with clients A and B. `other` is a viewer at the root and in A, and holds `role` in B. */
  async function twoClients(role: 'admin' | 'owner') {
    const f = await fixture('viewer');
    const { ws, owner, otherMember } = f;
    const row = async (orgId: string, displayName: string, roles: string[], subject?: string) =>
      createMember({ orgId, tenantId: ws, displayName, roles, ...(subject ? { subject } : {}) });
    const org = async (name: string): Promise<string> => {
      const r = await owner.post(`${H}/orgs`, { name });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.orgId!;
    };
    const a = await org('A'); const b = await org('B');
    const subject = otherMember.subject!;
    return { ...f, a, b, subject, row, inA: await row(a, 'v', ['viewer'], subject), inB: await row(b, 'v', [role], subject) };
  }
  const rolesIn = async (ws: string, subject: string, orgId: string): Promise<string[]> => (await resolveEffectiveAccess(ws, { subject, orgId })).roles.slice().sort();

  it.each(['admin', 'owner'] as const)('an %s adds only members of the organization, and every other id gets one answer', async (role) => {
    const { ws, a, b, other, otherMember, subject, inA, inB, row } = await twoClients(role);
    const made = await other.post(groupsPath(b), { name: 'Team', roles: [role], memberIds: [inB.memberId] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const path = `${groupsPath(b)}/${made.body.groupId}`;
    const answers = new Set<string>();
    for (const id of [otherMember.memberId, inA.memberId, 'mbr-nobody']) {
      for (const r of [
        await other.post(groupsPath(b), { name: 'More', roles: [role], memberIds: [inB.memberId, id] }),
        await other.patch(path, { memberIds: [inB.memberId, id] }),
      ]) {
        expect(r.status, JSON.stringify(r.body)).toBe(400);
        expect(reasonOf(r)).toBe('not_a_member');
        expect(JSON.stringify(r.body)).not.toContain(id);
        answers.add(JSON.stringify(r.body.details));
      }
    }
    expect(answers.size).toBe(1);
    expect((await listGroups(ws, b)).map((g) => g.memberIds)).toEqual([[inB.memberId]]);
    expect(await rolesIn(ws, subject, ws)).toEqual(['viewer']);
    expect(await rolesIn(ws, subject, a)).toEqual(['viewer']);
    // Another member of B is added, and gets the role in B.
    const peer = await row(b, 'Peer', ['viewer'], 'user:r815-peer');
    expect((await other.patch(path, { memberIds: [inB.memberId, peer.memberId] })).status).toBe(200);
    expect(await rolesIn(ws, 'user:r815-peer', b)).toEqual([role, 'viewer'].sort());
  });

  it('a group at the workspace root works as before', async () => {
    const { owner, ws, otherMember } = await fixture('viewer');
    expect((await owner.post(groupsPath(ws), { name: 'Editors', roles: ['editor'], memberIds: [otherMember.memberId] })).status).toBe(201);
    expect(await rolesIn(ws, otherMember.subject!, ws)).toEqual(['editor', 'viewer']);
    expect((await resolveSubjectScopesUnion(ws, otherMember.subject!)).scopes).toContain('workspace:write');
  });

  it('a stored group counts only for members of its own organization, in every reader', async () => {
    const { owner, ws, a, b, ownerMember, otherMember, subject, inA, inB } = await twoClients('admin');
    const mixed = [otherMember.memberId, inA.memberId, inB.memberId];
    const g = await createGroup({ orgId: b, tenantId: ws, name: 'Older', roles: ['owner'], memberIds: mixed });
    expect(await rolesIn(ws, subject, ws)).toEqual(['viewer']);
    expect(await rolesIn(ws, subject, a)).toEqual(['viewer']);
    expect(await rolesIn(ws, subject, b)).toEqual(['admin', 'owner']);
    expect(await relationshipRoles(otherMember.memberId)).toEqual(['viewer']);
    expect((await relationshipRoles(inB.memberId)).sort()).toEqual(['admin', 'owner']);
    expect(await getMembersWithRole(ws, a, 'owner')).not.toContain(subject);
    expect(await getMembersWithRole(ws, b, 'owner')).toContain(subject);
    expect((await resolveSubjectScopesUnion(ws, subject)).scopes).not.toContain('host:org:manage');
    expect(await hasDistinctScopeHolder(ws, 'host:members:manage', ownerMember.subject!)).toBe(false);
    // Saving it from the screen, which sends every id back, drops the ones that do not belong.
    const saved = await owner.patch(`${groupsPath(b)}/${g.groupId}`, { memberIds: mixed });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await listGroups(ws, b)).map((x) => x.memberIds)).toEqual([[inB.memberId]]);
  });

  it('the same in a tenant without a workspace root, where an owner of any organization counts for all of it', async () => {
    const T = `t-r815-groups-${n++}`;
    const a = await createOrg({ tenantId: T, createdBy: 'user:x', name: 'A' });
    const b = await createOrg({ tenantId: T, createdBy: 'user:x', name: 'B' });
    const v = await createMember({ orgId: a.orgId, tenantId: T, displayName: 'V', subject: 'user:r815-gv', roles: ['viewer'] });
    const listed = async (): Promise<boolean> => (await listSharedTenantOwners()).some((o) => o.tenantId === T && o.subject === 'user:r815-gv');
    await createGroup({ orgId: b.orgId, tenantId: T, name: 'Older', roles: ['owner'], memberIds: [v.memberId] });
    expect(await holdsOwnerRoleInTenant(T, 'user:r815-gv')).toBe(false);
    expect(await rolesHeldInTenant(T, 'user:r815-gv')).toEqual(['viewer']);
    expect(await listed()).toBe(false);
    await createGroup({ orgId: a.orgId, tenantId: T, name: 'Owners', roles: ['owner'], memberIds: [v.memberId] });
    expect(await holdsOwnerRoleInTenant(T, 'user:r815-gv')).toBe(true);
    expect((await rolesHeldInTenant(T, 'user:r815-gv')).sort()).toEqual(['owner', 'viewer']);
    expect(await listed()).toBe(true);
  });

  it('no other code asks a group for its members to find a role', () => {
    // The three left: the shared rule, removing a deleted member, and moving a re-keyed id.
    const src = readFileSync(new URL('../src/host/accessControlService.ts', import.meta.url), 'utf8');
    const readers = src.split('\n').filter((l) => /\.memberIds\.(includes|some|indexOf|find)\(/.test(l)).map((l) => l.trim());
    expect(readers).toEqual([
      expect.stringContaining('removedIds.has(id)'),
      expect.stringContaining('includes(oldMemberId)'),
      expect.stringMatching(/^return g\.tenantId === m\.tenantId && g\.orgId === m\.orgId/),
    ]);
  });
});

describe('ADR 0815 D4 — removal takes down what the member delegated', () => {
  it('a pending invite minted by an admin is not redeemable after that admin is removed — or demoted', async () => {
    for (const how of ['remove', 'demote'] as const) {
      const { owner, ws, other, otherMember } = await fixture('admin');
      const email = `r815-late-${n++}@acme.test`;
      const inv = await other.post(`${H}/orgs/${encodeURIComponent(ws)}/invites`, { email, role: 'editor' });
      expect(inv.status, JSON.stringify(inv.body)).toBe(201);
      const keep = `r815-kept-${n++}@acme.test`;
      const mine = await owner.post(`${H}/orgs/${encodeURIComponent(ws)}/invites`, { email: keep, role: 'viewer' });
      const d = how === 'remove'
        ? await owner.del(`${membersPath(ws)}/${encodeURIComponent(otherMember.memberId)}`)
        : await owner.patch(`${membersPath(ws)}/${encodeURIComponent(otherMember.memberId)}`, { roles: ['viewer'] });
      expect([200, 204], JSON.stringify(d.body)).toContain(d.status);
      const late = client();
      await signIn(late, email);
      const refused = await late.post(`${H}/orgs/invitations/accept`, { token: inv.body.token });
      expect(refused.status, how).toBe(400);
      expect(reasonOf(refused), how).toBe('invalid_invite');
      // The owner's own invite is untouched.
      const kept = client();
      await signIn(kept, keep);
      expect((await kept.post(`${H}/orgs/invitations/accept`, { token: mine.body.token })).status, how).toBe(201);
    }
  });

  it('losing `host:members:manage` through a GROUP edit also cancels the pending invites', async () => {
    const { owner, ws, other, otherMember } = await fixture('viewer');
    const g = await owner.post(groupsPath(ws), { name: 'admins', roles: ['admin'], memberIds: [otherMember.memberId] });
    expect(g.status).toBe(201);
    const email = `r815-grp-${n++}@acme.test`;
    const inv = await other.post(`${H}/orgs/${encodeURIComponent(ws)}/invites`, { email, role: 'viewer' });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect((await owner.patch(`${groupsPath(ws)}/${g.body.groupId}`, { memberIds: [] })).status).toBe(200);
    const late = client();
    await signIn(late, email);
    const refused = await late.post(`${H}/orgs/invitations/accept`, { token: inv.body.token });
    expect(refused.status).toBe(400);
    expect(reasonOf(refused)).toBe('invalid_invite');
  });

  it("an invite minted while viewing as someone is the CALLER's: removing the viewed member leaves it alive", async () => {
    const { owner, ws, otherMember } = await fixture('admin');
    const email = `r815-actas-${n++}@acme.test`;
    const inv = await owner.call('POST', `${H}/orgs/${encodeURIComponent(ws)}/invites`, { email, role: 'viewer' }, { 'x-openwop-act-as': otherMember.memberId });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect((await owner.del(`${membersPath(ws)}/${encodeURIComponent(otherMember.memberId)}`)).status).toBe(204);
    const c = client();
    await signIn(c, email);
    expect((await c.post(`${H}/orgs/invitations/accept`, { token: inv.body.token })).status).toBe(201);
  });

  it("leaving the workspace pauses the schedules that act as you; the owner's are untouched; Resume re-owns", async () => {
    const { owner, ws, other, otherMember, ownerMember } = await fixture('editor');
    const mine = await other.post(`${H}/scheduler/jobs`, { cronExpr: '0 9 * * *', enabled: true });
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    expect(mine.body.metadata?.actingUserId).toBe(otherMember.subject);
    const theirs = await owner.post(`${H}/scheduler/jobs`, { cronExpr: '0 10 * * *', enabled: true });
    expect(theirs.status).toBe(201);
    expect((await owner.del(`${membersPath(ws)}/${encodeURIComponent(otherMember.memberId)}`)).status).toBe(204);
    const a = await getJob(mine.body.jobId!);
    expect(a?.enabled).toBe(false);
    expect(a?.metadata?.disabledReason).toBe('acting_member_removed');
    expect((await getJob(theirs.body.jobId!))?.enabled).toBe(true);
    // "Run now" refuses to run it as the ex-member.
    const run = await owner.post(`${H}/scheduler/jobs/${encodeURIComponent(mine.body.jobId!)}/trigger`, {});
    expect(run.status, JSON.stringify(run.body)).toBe(409);
    expect(reasonOf(run)).toBe('acting_member_removed');
    // The marker is server-owned: a client metadata patch cannot clear it.
    await owner.patch(`${H}/scheduler/jobs/${encodeURIComponent(mine.body.jobId!)}`, { metadata: { disabledReason: 'x' } });
    expect((await getJob(mine.body.jobId!))?.metadata?.disabledReason).toBe('acting_member_removed');
    // Resume RE-OWNS it.
    const re = await owner.patch(`${H}/scheduler/jobs/${encodeURIComponent(mine.body.jobId!)}`, { enabled: true });
    expect(re.status, JSON.stringify(re.body)).toBe(200);
    expect(re.body.metadata?.actingUserId).toBe(ownerMember.subject);
    expect(re.body.metadata?.disabledReason).toBeUndefined();
  });

  it('losing the ROOT row is leaving, even with a sub-org row left behind', async () => {
    const { owner, ws, other, otherMember } = await fixture('editor');
    const sub = await owner.post(`${H}/orgs`, { name: 'Kept' });
    expect((await owner.post(`${H}/test/orgs/${encodeURIComponent(sub.body.orgId!)}/members`, { displayName: 'k', subject: otherMember.subject, roles: ['viewer'] })).status).toBe(201);
    const job = await other.post(`${H}/scheduler/jobs`, { cronExpr: '0 9 * * *', enabled: true });
    expect(job.status).toBe(201);
    expect((await owner.del(`${membersPath(ws)}/${encodeURIComponent(otherMember.memberId)}`)).status).toBe(204);
    expect((await getJob(job.body.jobId!))?.enabled).toBe(false);
  });

  it('a feature re-registering a paused job does not re-arm it as the ex-member, and enabling without an actor is a typed 409', async () => {
    const T = `ws:r815-rereg-${n++}`;
    await createMember({ orgId: T, tenantId: T, displayName: 'O', subject: 'user:r815-rr-owner', roles: ['owner'] });
    const m = await createMember({ orgId: T, tenantId: T, displayName: 'L', subject: 'user:r815-rr-leaver', roles: ['editor'] });
    const id = `job-r815-${n++}`;
    const reg = await registerJob({ jobId: id, tenantId: T, cronExpr: '0 9 * * *', metadata: { actingUserId: 'user:r815-rr-leaver' } });
    expect(reg.ok).toBe(true);
    await deleteMember(m.memberId);
    expect((await getJob(id))?.enabled).toBe(false);
    const again = await registerJob({ jobId: id, tenantId: T, cronExpr: '0 9 * * *', metadata: { actingUserId: 'user:r815-rr-leaver' } });
    expect(again.ok).toBe(true);
    expect((await getJob(id))?.enabled, 're-registration re-armed the job').toBe(false);
    await expect(updateJob(id, { enabled: true })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'acting_member_removed' } });
  });
});

describe('ADR 0815 D5 — member lifecycle events', () => {
  it('added / roles-changed / removed fire once per transition, ids only', async () => {
    const seen: HostEventEnvelope[] = [];
    const hostSuite: StartRunDeps['hostSuite'] = {
      workflowCatalog: { getWorkflow: async (id) => ({ workflowId: id, definition: { workflowId: id, nodes: [] } }) },
      providerPolicyResolver: { resolveForRun: async () => [] },
    };
    initHostEventDispatcher({ storage, hostSuite, deliverWebhooks: async (e) => { if (e.type.startsWith('host.orgs.member.')) seen.push(e); }, startRun: async () => 'run:fake' });
    const { owner, ws } = await fixture('viewer');
    // No settle wait: `emitHostEvent` hands the envelope to `deliverWebhooks`
    // before its first await, and every member emit runs inside the request
    // handler, so `seen` is complete when each response returns.
    seen.length = 0;
    const add = await owner.post(membersPath(ws), { displayName: 'Ada Lovelace', email: 'ada@acme.test', subject: `saml:ada-${n++}@acme.test`, roles: ['viewer'] });
    expect(add.status).toBe(201);
    await owner.patch(`${membersPath(ws)}/${add.body.memberId}`, { displayName: 'renamed' }); // not a role change
    await owner.patch(`${membersPath(ws)}/${add.body.memberId}`, { roles: ['editor'] });
    await owner.del(`${membersPath(ws)}/${add.body.memberId}`);
    await owner.del(`${membersPath(ws)}/${add.body.memberId}`); // nothing left to remove
    expect(seen.map((e) => e.type)).toEqual(['host.orgs.member.added', 'host.orgs.member.roles-changed', 'host.orgs.member.removed']);
    // ADR 0815 D7 — `deactivated` in place of `removed`, and `reactivated`.
    const kept = await owner.post(membersPath(ws), { displayName: 'K', subject: `saml:k-${n++}`, roles: ['viewer'] });
    for (const what of ['deactivate', 'reactivate']) expect((await owner.post(`${membersPath(ws)}/${kept.body.memberId}/${what}`, {})).status).toBe(200);
    expect(seen.slice(4).map((e) => e.type)).toEqual(['host.orgs.member.deactivated', 'host.orgs.member.reactivated']);
    const blob = JSON.stringify(seen.map((e) => e.payload));
    expect(blob).not.toContain('ada@acme.test');
    expect(blob).not.toContain('Ada Lovelace');
    expect((seen[0]!.payload as Record<string, unknown>).subject).toBe('saml:(redacted)');
  });
});

describe('ADR 0815 D7 — a deactivated member (issue 7223)', () => {
  const act = (c: Client, ws: string, id: string, what: 'deactivate' | 'reactivate') => c.post(`${membersPath(ws)}/${id}/${what}`, {});
  const deactivated = async (c: Client, ws: string): Promise<M[]> => {
    const r = await c.get(`${membersPath(ws)}/deactivated`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.members!;
  };

  it('loses every access at once, stays on the list, and comes back with the same roles and groups', async () => {
    const { owner, ws, other, otherMember } = await fixture('editor');
    const g = await owner.post(groupsPath(ws), { name: 'Crew', roles: ['admin'], memberIds: [otherMember.memberId] });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect((await other.get(membersPath(ws))).status).toBe(200);

    expect((await act(owner, ws, otherMember.memberId, 'deactivate')).status).toBe(200);
    expect([403, 404]).toContain((await other.get(membersPath(ws))).status);
    expect(await isWorkspaceMember(otherMember.subject!, ws)).toBe(false);
    expect((await resolveEffectiveAccess(ws, { subject: otherMember.subject!, orgId: ws })).scopes).toEqual([]);
    expect((await members(owner, ws)).map((m) => m.memberId)).not.toContain(otherMember.memberId);
    expect(await deactivated(owner, ws)).toMatchObject([{ memberId: otherMember.memberId, email: otherMember.email, roles: ['editor'] }]);

    expect((await act(owner, ws, otherMember.memberId, 'reactivate')).status).toBe(200);
    expect(await isWorkspaceMember(otherMember.subject!, ws)).toBe(true);
    expect((await getMember(otherMember.memberId))?.roles).toEqual(['editor']);
    expect([...await relationshipRoles(otherMember.memberId)].sort()).toEqual(['admin', 'editor']);
    expect(await deactivated(owner, ws)).toEqual([]);
    expect((await act(owner, ws, otherMember.memberId, 'reactivate')).status).toBe(404);
  });

  it('no other lane lets them back in: a direct add, an invite, or linking a placeholder', async () => {
    const { owner, ws, ownerMember, other, otherMember } = await fixture('viewer');
    const invite = await owner.post(`${H}/orgs/${encodeURIComponent(ws)}/invites`, { email: otherMember.email, role: 'admin' });
    await act(owner, ws, otherMember.memberId, 'deactivate');
    await expect(createMember({ tenantId: ws, orgId: ws, subject: otherMember.subject!, displayName: 'x' })).rejects.toMatchObject({ details: { reason: 'member_deactivated' } });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    expect(reasonOf(await other.post(`${H}/orgs/invitations/accept`, { token: invite.body.token }))).toBe('member_deactivated');
    expect(await isWorkspaceMember(otherMember.subject!, ws)).toBe(false);

    const sub = await createOrg({ tenantId: ws, name: `Sub ${n++}`, createdBy: 'user:seed' });
    await createMember({ tenantId: ws, orgId: sub.orgId, subject: ownerMember.subject!, displayName: 'O', roles: ['owner'] });
    const subject = `saml:d7-${n++}`;
    const inSub = await createMember({ tenantId: ws, orgId: sub.orgId, subject, displayName: 'S', roles: ['viewer'] });
    const blank = await createMember({ tenantId: ws, orgId: sub.orgId, displayName: 'Blank', roles: ['editor'] });
    expect((await act(owner, sub.orgId, inSub.memberId, 'deactivate')).status).toBe(200);
    const bind = await owner.patch(`${membersPath(sub.orgId)}/${blank.memberId}`, { subject });
    expect([bind.status, reasonOf(bind)]).toEqual([409, 'member_deactivated']);
    expect((await getMember(blank.memberId))?.subject).toBeUndefined();
  });

  it('only an owner deactivates or brings back an owner, and the last one stays', async () => {
    const { owner, ws, ownerMember, other: admin, otherMember } = await fixture('admin');
    expect(reasonOf(await act(admin, ws, ownerMember.memberId, 'deactivate'))).toBe('owner_required');
    expect(reasonOf(await act(owner, ws, ownerMember.memberId, 'deactivate'))).toBe('last_owner');
    expect(await deactivated(owner, ws)).toEqual([]);
    expect((await getMember(ownerMember.memberId))?.roles).toContain('owner');

    // The group became an owner group while they were away: judged on what they would get now.
    const { m: ed } = await joinAs(owner, ws, 'editor');
    const g = await owner.post(groupsPath(ws), { name: 'Later owners', roles: ['viewer'], memberIds: [ed.memberId] });
    expect((await act(admin, ws, ed.memberId, 'deactivate')).status).toBe(200);
    expect((await owner.patch(`${groupsPath(ws)}/${g.body.groupId}`, { roles: ['owner'] })).status).toBe(200);
    expect(reasonOf(await act(admin, ws, ed.memberId, 'reactivate'))).toBe('owner_required');
    expect(reasonOf(await admin.del(`${membersPath(ws)}/${ed.memberId}`))).toBe('owner_required');
    expect(await getMember(ed.memberId)).toBeNull();
    // A plain member can do neither.
    const { c: viewer } = await joinAs(owner, ws, 'viewer');
    expect((await act(viewer, ws, otherMember.memberId, 'deactivate')).status).toBe(403);
    expect((await act(viewer, ws, ed.memberId, 'reactivate')).status).toBe(403);
    // Removing them from the list ends it.
    expect((await owner.del(`${membersPath(ws)}/${ed.memberId}`)).status).toBe(204);
    expect(await deactivated(owner, ws)).toEqual([]);
  });

  it('a role deleted meanwhile is not given back', async () => {
    const { owner, ws, otherMember } = await fixture('viewer');
    const role = await owner.post(`${H}/orgs/${encodeURIComponent(ws)}/roles`, { name: 'Temp', scopes: ['workspace:read'] });
    const roleId = (role.body as { roleId?: string }).roleId!;
    expect(roleId, JSON.stringify(role.body)).toBeTruthy();
    expect((await owner.patch(`${membersPath(ws)}/${otherMember.memberId}`, { roles: ['viewer', roleId] })).status).toBe(200);
    await act(owner, ws, otherMember.memberId, 'deactivate');
    await owner.del(`${H}/orgs/${encodeURIComponent(ws)}/roles/${roleId}`);
    await act(owner, ws, otherMember.memberId, 'reactivate');
    expect((await getMember(otherMember.memberId))?.roles).toEqual(['viewer']);
  });

  it('erasure, export, a changed sign-in, account deletion and org deletion all reach it', async () => {
    const { owner, ws, ownerMember } = await fixture('viewer');
    const sub = await createOrg({ tenantId: ws, name: `Sub ${n++}`, createdBy: 'user:seed' });
    await createMember({ tenantId: ws, orgId: sub.orgId, subject: ownerMember.subject!, displayName: 'O', roles: ['owner'] });
    const from = `scim:d7-${n++}`;
    const to = `user:d7-${n++}`;
    const m = await createMember({ tenantId: ws, orgId: sub.orgId, subject: from, displayName: 'Ada L', email: 'ada@acme.test', roles: ['editor'] });
    await act(owner, sub.orgId, m.memberId, 'deactivate');
    await rekeyMemberSubject(from, to, { tenantId: ws });
    await expect(assertNotDeactivated(ws, sub.orgId, to)).rejects.toMatchObject({ details: { reason: 'member_deactivated' } });
    await expect(assertNotDeactivated(ws, sub.orgId, from)).resolves.toBeUndefined();

    expect(await exportSubjectAccessControl(ws, to)).toMatchObject({ orgMembershipsDeactivated: [{ email: 'ada@acme.test', roles: ['editor'] }] });
    await eraseSubjectAccessControl(ws, to);
    expect(JSON.stringify(await listDeactivatedMembers(ws, sub.orgId))).not.toMatch(/Ada L|ada@acme/);
    expect(await removeDeactivatedMembershipsOf(to)).toBe(1);

    const again = await createMember({ tenantId: ws, orgId: sub.orgId, subject: to, displayName: 'B' });
    await act(owner, sub.orgId, again.memberId, 'deactivate');
    expect((await deleteOrg(sub.orgId)).org).toBe(true);
    await expect(assertNotDeactivated(ws, sub.orgId, to)).resolves.toBeUndefined();
  });

  it('one person under two sign-in ids: moving a live row never undoes the deactivation', async () => {
    const { owner, ws, ownerMember } = await fixture('viewer');
    const sub = await createOrg({ tenantId: ws, name: `Sub ${n++}`, createdBy: 'user:seed' });
    await createMember({ tenantId: ws, orgId: sub.orgId, subject: ownerMember.subject!, displayName: 'O', roles: ['owner'] });
    const [from, to] = [`oidc:d7-${n++}`, `user:d7-${n++}`];
    const seat = (subject: string, orgId = sub.orgId, roles = ['editor']) => createMember({ tenantId: ws, orgId, subject, displayName: 'Two Ids', roles });
    const inOrg = async (orgId = sub.orgId) => (await listMembers(ws, orgId)).map((m) => m.subject);

    // Deactivated under the new id, live under the old one: the live row ends.
    await act(owner, sub.orgId, (await seat(to)).memberId, 'deactivate');
    await seat(from);
    await rekeyMemberSubject(from, to, { tenantId: ws });
    expect(await inOrg()).toEqual([ownerMember.subject]);
    await expect(assertNotDeactivated(ws, sub.orgId, to)).rejects.toMatchObject({ details: { reason: 'member_deactivated' } });

    // The other way round, the org already sees them as active: they stay, with no leftover.
    const [from2, to2] = [`oidc:d7-${n++}`, `user:d7-${n++}`];
    await act(owner, sub.orgId, (await seat(from2)).memberId, 'deactivate');
    await seat(to2);
    await rekeyMemberSubject(from2, to2, { tenantId: ws });
    expect(await inOrg()).toContain(to2);
    await expect(assertNotDeactivated(ws, sub.orgId, to2)).resolves.toBeUndefined();

    // The org's last owner is never ended.
    const solo = await createOrg({ tenantId: ws, name: `Solo ${n++}`, createdBy: 'user:seed' });
    const [from3, to3] = [`oidc:d7-${n++}`, `user:d7-${n++}`];
    await seat(from3, solo.orgId, ['owner']);
    expect(await deactivateMember((await seat(to3, solo.orgId, ['owner'])).memberId)).not.toBeNull();
    await rekeyMemberSubject(from3, to3, { tenantId: ws });
    expect(await inOrg(solo.orgId)).toEqual([to3]);
    await expect(assertNotDeactivated(ws, solo.orgId, to3)).resolves.toBeUndefined();
  });

  it('two deactivations at once keep the groups, and a plain removal leaves no record behind', async () => {
    const { owner, ws, otherMember } = await fixture('editor');
    const g = await owner.post(groupsPath(ws), { name: 'Crew', roles: ['viewer'], memberIds: [otherMember.memberId] });
    await Promise.all([deactivateMember(otherMember.memberId), deactivateMember(otherMember.memberId)]);
    expect((await listDeactivatedMembers(ws, ws)).map((d) => d.groupIds)).toEqual([[g.body.groupId]]);

    // Operator access is let in past the record; removing that row clears both.
    const floor = await createMember({ tenantId: ws, orgId: ws, subject: otherMember.subject!, displayName: 'Operator', roles: ['viewer'], evenIfDeactivated: true });
    expect((await owner.del(`${membersPath(ws)}/${floor.memberId}`)).status).toBe(204);
    await expect(assertNotDeactivated(ws, ws, otherMember.subject!)).resolves.toBeUndefined();
  });
});

// ADR 0270 (issue 7227) — who may limit a key to which orgs. What such a key can then do is
// `adr0795-key-authority.test.ts`.
describe('creating an API key limited to organizations', () => {
  it('names orgs the issuer manages, here, with a scope that can use them; the answer and the list say which', async () => {
    const { owner, ws, ownerMember, other } = await fixture('editor');
    const mint = (c: Client, orgIds: unknown, scopes = ['workspace:read']) => c.post(`${H}/developer-keys`, { name: 'k', scopes, orgIds });
    const sub = await createOrg({ tenantId: ws, name: `Sub ${n++}`, createdBy: 'user:seed' });
    await createMember({ tenantId: ws, orgId: sub.orgId, subject: ownerMember.subject!, displayName: 'O', roles: ['owner'] });
    const ok = await mint(owner, [sub.orgId, sub.orgId]);
    expect([ok.status, (ok.body as { key?: { orgIds?: string[] } }).key?.orgIds]).toEqual([201, [sub.orgId]]);
    const listed = (await owner.get(`${H}/developer-keys`)).body as { keys?: Array<{ orgIds?: string[] }> };
    expect(listed.keys?.map((k) => k.orgIds)).toEqual([[sub.orgId]]);

    // An editor manages no org; another workspace's org is nobody's here. Both read as absent.
    const elsewhere = await createOrg({ tenantId: 'ws:other-7227', name: 'E', createdBy: 'user:seed' });
    await createMember({ tenantId: 'ws:other-7227', orgId: elsewhere.orgId, subject: ownerMember.subject!, displayName: 'O', roles: ['owner'] });
    expect((await mint(other, [ws])).status).toBe(404);
    expect((await mint(owner, [sub.orgId, elsewhere.orgId])).status).toBe(404);
    for (const bad of [[], 'x', [1], null]) expect((await mint(owner, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await mint(owner, [sub.orgId], ['runs:read'])).status, 'a scope it could never use').toBe(400);
  });
});

// LAST: registers a session authority stub for the rest of the process.
describe('ADR 0815 D4 — deactivated accounts', () => {
  it('a deactivated actor: the fire is skipped (non-destructive)', async () => {
    registerSessionAuthority(async (userId) => (userId === 'user:r815-off' ? { status: 'disabled', sessionEpoch: 0 } : { status: 'active', sessionEpoch: 0 }));
    // Real stored jobs, not hand-built literals: the predicate reads the row the daemon reads.
    const on = await registerJob({ jobId: `j-r815-on-${n++}`, tenantId: 't', cronExpr: '* * * * *', metadata: { actingUserId: 'user:r815-on' } });
    const off = await registerJob({ jobId: `j-r815-off-${n++}`, tenantId: 't', cronExpr: '* * * * *', metadata: { actingUserId: 'user:r815-off' } });
    if (!on.ok || !off.ok) throw new Error('fixture: registerJob refused');
    expect(await jobActorIsInactive(on.job)).toBe(false);
    expect(await jobActorIsInactive(off.job)).toBe(true);
  });

});
