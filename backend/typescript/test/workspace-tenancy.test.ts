/**
 * ADR 0015 — workspace-as-tenant (B2B tenancy), route-level harness.
 *
 * Proves the multi-member workspace lifecycle over HTTP against the real app:
 *   - a signed-in user has a personal workspace (active by default);
 *   - they can create a SHARED workspace (becoming its owner) and switch into it;
 *   - the active workspace is the session tenant (switch re-binds it);
 *   - a second user invited as a member can switch in; a non-member cannot
 *     (membership-gated, fail-closed) — the RFC 0048 §D isolation boundary;
 *   - a member removed after switching in falls back to their personal workspace;
 *   - the ≥1-owner invariant, and transfer-ownership as its escape hatch.
 * (CORRECTED wave 64: this header also claimed "data created in a shared workspace is
 * scoped to it" — no case here asserts that; the claim is removed, not tested.)
 *
 * Sabotage-witnessed (wave 64, probes 8fw5g1-wt-*): the switch membership gate, the
 * anonymous-create refusal, both last-owner guards, and the HTTP middleware's
 * per-request membership re-check (wt-revalidate-mw). The SECOND copy of that re-check
 * (`resolveLiveCookieSession`, middleware/auth.ts) serves the collab WebSocket lane,
 * which no case here reaches — its witness is adr0833-collab-live-session.test.ts
 * ("a member REMOVED from the workspace is refused (403)", wt-revalidate-resolver-r2).
 * The concurrency case is NOT a forced race (parallel GETs need not interleave); the
 * guard it relies on is the deterministic owner-member id.
 *
 * The shared SAML tenant (last describe) — sabotage, each red here: `workspaces.ts`
 * `if (personal && !isPersonalTenantId(personal))` → `if (false)`; the shape guard in
 * `ensurePersonalWorkspace` → `if (false)`; `accessControl.ts` `samlSettings()?.tenantId
 * !== tenantId` → `true` (first visitor creates an org and owns it); `ssoTenantOwners.ts`
 * `requireOperator` reduced to `isSuperadmin` (a listed SAML tenant seats itself);
 * `isSinglePrincipalTenant` treating `default` as one person's whatever SAML says; the
 * owner check in `samlTenantOwnerWarning` dropped; the owners path added to the auth
 * middleware's public paths (no credential is read, so the operator is refused too);
 * `listSharedTenantOwners` skipping sub-organization rows, group owners or a `ws:` SAML
 * tenant; the assistant surface's personal-owner exit without `isPersonalTenantId`;
 * the owner route without its `non_root_org` check, or without adding the role to a row
 * the person already has; an operator key counted as the tenant's owner.
 *
 * @see docs/adr/0015-workspace-as-tenant-b2b.md
 * @see src/routes/workspaces.ts, src/host/accessControlService.ts
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getSetCookies } from './headerCookies.js';
import { mintUserSessionCookieValue } from '../src/middleware/cookieSession.js';
import { sessionEpochOf, upsertFromPrincipal } from '../src/features/users/usersService.js';
import {
  createGroup, createMember, createOrg, deleteMember, ensureOperatorWorkspaceRoot, ensurePersonalWorkspace, ensureWorkspaceRootWithOwner, getOrg, getWorkspace,
  holdsOwnerRoleInTenant,
  listOrgs, listSharedTenantOwners, listTenantMembers, rolesHeldInTenant,
} from '../src/host/accessControlService.js';
import { enqueuePendingAction } from '../src/host/actionQueue/store.js';
import { buildAssistantSurface } from '../src/features/assistant/surface.js';
import { listBoards } from '../src/host/kanbanService.js';
import { listChain } from '../src/host/auditChainService.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import { samlTenantOwnerWarning } from '../src/routes/ssoTenantOwners.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true'; // mint authenticated users (ADR 0026)
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const def = getToggleDefault('users');
  if (def) await saveConfig({ ...def, status: 'on' }, 'test');
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

/** Response bodies, typed at the call site (narrow local views of the route payloads). */
interface WorkspaceEntry { workspaceId: string; kind: 'personal' | 'shared'; active: boolean; roles: string[] }
interface WorkspacesBody { workspaces: WorkspaceEntry[]; active: string; personal: string }
interface CreatedBody { workspaceId: string; roles: string[] }
interface MemberRow { memberId: string; roles: string[] }
interface ErrorBody { error?: string; message?: string; details?: Record<string, unknown> }

interface Res<T> { status: number; body: T }
interface Client {
  get: <T>(p: string) => Promise<Res<T>>;
  post: <T>(p: string, b?: unknown) => Promise<Res<T>>;
  patch: <T>(p: string, b?: unknown) => Promise<Res<T>>;
  del: <T>(p: string) => Promise<Res<T>>;
}
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const sc of getSetCookies(res.headers)) {
      const m = /(__session=[^;]+)/.exec(sc);
      if (m) cookie = m[1]!;
    }
    // The one typed boundary: each call site names the body shape it reads.
    const out = (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T;
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p) };
}

let n = 0;
// ADR 0026: real sign-in is Firebase OIDC; tests mint an authenticated user via
// the env-gated auth test seam.
async function signup(c: Client): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `ws-${Date.now()}-${n++}@acme.test` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
const myWorkspaces = (c: Client) => c.get<WorkspacesBody>('/host/openwop-app/me/workspaces');
const wsPath = (ws: string) => `/host/openwop-app/workspaces/${encodeURIComponent(ws)}`;
const orgMembers = (ws: string) => `/host/openwop-app/orgs/${encodeURIComponent(ws)}/members`;
/** #5945 — seeding a `user:` member goes through the auth test seam (same handler). */
const seedOrgMembers = (ws: string) => `/host/openwop-app/test/orgs/${encodeURIComponent(ws)}/members`;
async function sharedWorkspace(owner: Client, name: string): Promise<string> {
  const created = await owner.post<CreatedBody>('/host/openwop-app/workspaces', { name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect((await owner.post(`${wsPath(created.body.workspaceId)}/switch`)).status).toBe(200);
  return created.body.workspaceId;
}

describe('ADR 0015 — workspace-as-tenant', () => {
  it('a signed-in user has a personal workspace, active by default', async () => {
    const c = client();
    await signup(c);
    const r = await myWorkspaces(c);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const personal = r.body.workspaces.find((w) => w.kind === 'personal');
    expect(personal).toBeTruthy();
    expect(personal!.active).toBe(true);
    expect(personal!.roles).toContain('owner');
    expect(r.body.active).toBe(r.body.personal);
  });

  it('create a shared workspace → owner → switch makes it the active tenant', async () => {
    const c = client();
    await signup(c);
    const created = await c.post<CreatedBody>('/host/openwop-app/workspaces', { name: 'Acme Corp' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.workspaceId).toMatch(/^ws:/);
    expect(created.body.roles).toContain('owner');

    // It appears in the list as a shared workspace (not yet active).
    const before = await myWorkspaces(c);
    const sharedBefore = before.body.workspaces.find((w) => w.workspaceId === created.body.workspaceId);
    expect(sharedBefore?.kind).toBe('shared');
    expect(sharedBefore?.active).toBe(false);

    // Switch re-binds the active workspace.
    const sw = await c.post<{ active: string }>(`${wsPath(created.body.workspaceId)}/switch`);
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    expect(sw.body.active).toBe(created.body.workspaceId);

    const after = await myWorkspaces(c);
    expect(after.body.active).toBe(created.body.workspaceId);
    expect(after.body.workspaces.find((w) => w.workspaceId === created.body.workspaceId)?.active).toBe(true);
  });

  it('a member invited into a shared workspace can switch in; a non-member cannot', async () => {
    const owner = client();
    await signup(owner);
    const ws = await sharedWorkspace(owner, 'TeamWS');

    // Owner adds member B (editor) bound to B's subject.
    const memberC = client();
    const b = await signup(memberC);
    const add = await owner.post(seedOrgMembers(ws), { displayName: 'B', subject: b.userId, roles: ['editor'] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);

    // B can switch into the shared workspace and sees it in their list.
    const bSwitch = await memberC.post(`${wsPath(ws)}/switch`);
    expect(bSwitch.status, JSON.stringify(bSwitch.body)).toBe(200);
    const bShared = (await myWorkspaces(memberC)).body.workspaces.find((w) => w.workspaceId === ws);
    expect(bShared).toBeTruthy();
    expect(bShared!.roles).toContain('editor');

    // A non-member cannot switch in (membership-gated, fail-closed) — the gate's own
    // refusal, and the outsider stays in their personal workspace.
    const outsider = client();
    await signup(outsider);
    const denied = await outsider.post<ErrorBody>(`${wsPath(ws)}/switch`);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ error: 'forbidden', message: 'You are not a member of that workspace.' });
    const outsiderView = await myWorkspaces(outsider);
    expect(outsiderView.body.active).toBe(outsiderView.body.personal);
  });

  it('anonymous sessions get an ephemeral personal sandbox and cannot create shared workspaces', async () => {
    const anon = client();
    // First call mints an anon session; /me/workspaces returns a synthetic personal entry.
    const list = await myWorkspaces(anon);
    expect(list.status).toBe(200);
    expect(list.body.personal).toMatch(/^anon:/);
    expect(list.body.workspaces.some((w) => w.kind === 'personal')).toBe(true);
    // Anon may not persist a shared workspace.
    const create = await anon.post<ErrorBody>('/host/openwop-app/workspaces', { name: 'Nope' });
    expect(create.status).toBe(403);
    expect(create.body).toMatchObject({ error: 'forbidden', message: 'Sign in to create a shared workspace (anonymous sessions are ephemeral).' });
  });

  // Review fix #2 — defense-in-depth: a member removed AFTER switching in loses
  // access on the next request (middleware re-validates non-personal workspaces),
  // even with authorization enforcement off. The active tenant falls back to the
  // member's personal workspace.
  it('removing a member after they switched in drops their access on the next request', async () => {
    const owner = client();
    await signup(owner);
    const ws = await sharedWorkspace(owner, 'RevokeCo');

    const member = client();
    const b = await signup(member);
    const add = await owner.post<{ memberId: string }>(seedOrgMembers(ws), { displayName: 'B', subject: b.userId, roles: ['editor'] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    const memberId = add.body.memberId;
    // B switches in — active workspace is the shared one.
    expect((await member.post(`${wsPath(ws)}/switch`)).status).toBe(200);
    expect((await myWorkspaces(member)).body.active).toBe(ws);

    // Owner (acting in the shared workspace) removes B.
    expect((await owner.post(`${wsPath(ws)}/switch`)).status).toBe(200);
    const removed = await owner.del(`${orgMembers(ws)}/${encodeURIComponent(memberId)}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(204);

    // B's next request re-validates membership → no longer a member → active
    // falls back to B's personal workspace (not the shared one).
    const after = await myWorkspaces(member);
    expect(after.body.active).not.toBe(ws);
    expect(after.body.active).toBe(after.body.personal);
  });

  // ADR 0015 ≥1-owner invariant: the last owner of a shared workspace cannot be
  // removed or demoted — the workspace would become unadministrable.
  it('refuses to remove or demote the last owner of a shared workspace (409)', async () => {
    const owner = client();
    await signup(owner);
    const ws = await sharedWorkspace(owner, 'SoloOwnerCo');

    // The owner's own member record (the only owner).
    const members = (await owner.get<{ members: MemberRow[] }>(orgMembers(ws))).body.members;
    const ownerMember = members.find((m) => m.roles.includes('owner'))!;
    const LAST_OWNER = { error: 'conflict', details: { reason: 'last_owner' } };

    // Demoting the last owner to editor is blocked.
    const patch = await owner.patch<ErrorBody>(`${orgMembers(ws)}/${encodeURIComponent(ownerMember.memberId)}`, { roles: ['editor'] });
    expect(patch.status, JSON.stringify(patch.body)).toBe(409);
    expect(patch.body).toMatchObject(LAST_OWNER);

    // Deleting the last owner is blocked too.
    const del = await owner.del<ErrorBody>(`${orgMembers(ws)}/${encodeURIComponent(ownerMember.memberId)}`);
    expect(del.status, JSON.stringify(del.body)).toBe(409);
    expect(del.body).toMatchObject(LAST_OWNER);
    // …and the owner is still the owner.
    const still = (await owner.get<{ members: MemberRow[] }>(orgMembers(ws))).body.members;
    expect(still.find((m) => m.memberId === ownerMember.memberId)?.roles).toContain('owner');
  });

  // The escape hatch: transfer ownership to another member, THEN the original
  // owner can step down (or be removed) without tripping the last-owner guard.
  it('transfer-ownership grants owner to a member and unblocks the original stepping down', async () => {
    const owner = client();
    await signup(owner);
    const ws = await sharedWorkspace(owner, 'HandoffCo');

    // Add member B (editor).
    const memberB = client();
    const b = await signup(memberB);
    const add = await owner.post<{ memberId: string }>(seedOrgMembers(ws), { displayName: 'B', subject: b.userId, roles: ['editor'] });
    const bMemberId = add.body.memberId;

    // Transfer ownership to B with stepDown — owner relinquishes in the same call.
    const transfer = await owner.post<{ transferredTo: string; steppedDown: unknown }>(`${orgMembers(ws)}/${encodeURIComponent(bMemberId)}/transfer-ownership`, { stepDown: true });
    expect(transfer.status, JSON.stringify(transfer.body)).toBe(200);
    expect(transfer.body.transferredTo).toBe(bMemberId);
    expect(transfer.body.steppedDown).toBeTruthy();

    // B is now an owner; there is exactly one owner (the original stepped down). B reads the
    // list: the original holds no role now, so the org is not theirs to read (issue 7849).
    expect((await owner.get(orgMembers(ws))).status).toBe(404);
    expect((await memberB.post(`${wsPath(ws)}/switch`)).status).toBe(200);
    const after = (await memberB.get<{ members: MemberRow[] }>(orgMembers(ws))).body.members;
    expect(after.find((m) => m.memberId === bMemberId)!.roles).toContain('owner');
    expect(after.filter((m) => m.roles.includes('owner')).length).toBe(1);
  });

  // Review fix #3 — concurrent first-access converges to exactly ONE personal
  // owner member (deterministic member id), not duplicates. Not a forced race:
  // the parallel GETs need not interleave; the deterministic id is the guard.
  it('concurrent first-access seeds exactly one personal owner member', async () => {
    const c = client();
    await signup(c);
    // Fire many parallel /me/workspaces — each ensures the personal workspace.
    await Promise.all(Array.from({ length: 8 }, () => myWorkspaces(c)));
    const personal = (await myWorkspaces(c)).body.personal;
    // List the personal workspace's members (caller is its implicit owner).
    const members = await c.get<{ members: MemberRow[] }>(orgMembers(personal));
    expect(members.status, JSON.stringify(members.body)).toBe(200);
    expect(members.body.members.filter((m) => m.roles.includes('owner')).length).toBe(1);
  });
});

describe('the tenant every SAML user shares has no automatic owner', () => {
  const SAML_TENANT = 'acme-sso';
  const OWNERS = '/host/openwop-app/sso-tenant/owners';
  const SAML_ENV = {
    OPENWOP_SAML_IDP_SSO_URL: 'https://idp.acme.test/sso', OPENWOP_SAML_IDP_CERT: 'MIIBdummy',
    OPENWOP_SAML_SP_ENTITY_ID: 'https://sp.acme.test/saml', OPENWOP_SAML_ACS_URL: 'https://sp.acme.test/acs',
    OPENWOP_SAML_TENANT: SAML_TENANT, OPENWOP_API_KEYS: 'ops-key:*',
  };
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const [k, v] of Object.entries(SAML_ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete process.env.OPENWOP_SUPERADMIN_TENANTS;
  });

  /** The session the SAML sign-in mints (`authSamlSso.ts`): the shared tenant is BOTH
   *  the active and the "personal" one, and the durable user is bound. */
  async function samlSession(nameId: string, tenantId = SAML_TENANT): Promise<{ userId: string; call: <T>(method: string, path: string, body?: unknown) => Promise<Res<T>> }> {
    const user = await upsertFromPrincipal({ tenantId, principalId: `saml:${nameId}`, source: 'saml' });
    const cookie = `__session=${mintUserSessionCookieValue({ userId: user.userId, tenantId, personalTenant: tenantId, mfa: true, epoch: sessionEpochOf(user), freshAuth: true })}`;
    return { userId: user.userId, call: (method, path, body) => hit(method, path, { cookie }, body) };
  }
  async function hit<T>(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Res<T>> {
    const res = await fetch(`${BASE}${path}`, {
      method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => undefined)) as T };
  }
  const operator = <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => hit(method, path, { authorization: 'Bearer ops-key' }, body);
  /** This route's own refusal, so a 403 from anything else is not counted as one. */
  const notOperator = { status: 403, body: { error: 'forbidden', details: { reason: 'operator_required' } } };
  interface OwnerRow { tenantId: string; orgId: string; memberId: string; viaGroupId?: string; subject?: string; tenantCreatedBy?: string; looksAutomatic: boolean }

  it('listing workspaces makes no one an owner, however many people look', async () => {
    for (const nameId of ['first@acme.test', 'second@acme.test']) {
      const s = await samlSession(nameId);
      const r = await s.call<WorkspacesBody>('GET', '/host/openwop-app/me/workspaces');
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      // Still listed and active (the app needs its active workspace), as what it is.
      expect(r.body.workspaces).toEqual([expect.objectContaining({ workspaceId: SAML_TENANT, kind: 'shared', active: true, roles: [] })]);
    }
    expect(await listTenantMembers(SAML_TENANT)).toEqual([]);
    expect(await getWorkspace(SAML_TENANT)).toBeNull();
    expect(await listBoards(SAML_TENANT)).toEqual([]);
  });

  it('the first visitor cannot become an owner by creating an organization either', async () => {
    const s = await samlSession('first@acme.test');
    const r = await s.call<ErrorBody>('POST', '/host/openwop-app/orgs', { name: 'Mine now' });
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(await listOrgs(SAML_TENANT)).toEqual([]);
    expect(await listTenantMembers(SAML_TENANT)).toEqual([]);
  });

  it('the provisioning helper itself refuses a shared tenant', async () => {
    await expect(ensurePersonalWorkspace({ tenantId: SAML_TENANT, ownerSubject: 'user:x' })).rejects.toThrow(/no personal owner/);
    expect(await getWorkspace(SAML_TENANT)).toBeNull();
  });

  it('only the operator seats an owner; that person then sees the role they hold, and nobody else gains one', async () => {
    const s = await samlSession('first@acme.test');
    const other = await samlSession('second@acme.test');
    // Listing the SAML tenant itself makes every member a superadmin; still not enough here.
    process.env.OPENWOP_SUPERADMIN_TENANTS = SAML_TENANT;
    expect(await s.call('POST', OWNERS, { nameId: 'first@acme.test' })).toMatchObject(notOperator);
    expect(await s.call('GET', OWNERS)).toMatchObject(notOperator);
    delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    expect(await s.call('POST', OWNERS, { nameId: 'first@acme.test' })).toMatchObject(notOperator);
    expect(await listTenantMembers(SAML_TENANT)).toEqual([]);

    expect((await operator('POST', OWNERS, { nameId: 'never-signed-in@acme.test' })).status).toBe(404);
    const seated = await operator<{ owner: { subject: string; roles: string[] } }>('POST', OWNERS, { nameId: 'first@acme.test' });
    expect(seated.status, JSON.stringify(seated.body)).toBe(201);
    expect(seated.body.owner).toMatchObject({ subject: s.userId, roles: ['owner'] });
    expect((await listChain(SAML_TENANT)).filter((e) => e.kind === 'security.sso_tenant.owner_seated')).toHaveLength(1);

    const mine = (await s.call<WorkspacesBody>('GET', '/host/openwop-app/me/workspaces')).body.workspaces;
    expect(mine).toEqual([expect.objectContaining({ workspaceId: SAML_TENANT, kind: 'shared', roles: ['owner'] })]);
    expect((await other.call<WorkspacesBody>('GET', '/host/openwop-app/me/workspaces')).body.workspaces[0]?.roles).toEqual([]);
    expect((await listTenantMembers(SAML_TENANT)).map((m) => m.subject)).toEqual([s.userId]);
  });

  it('OPENWOP_SAML_TENANT unset: a SAML user with no role in `default` has no owner scope, until the operator seats them', async () => {
    delete process.env.OPENWOP_SAML_TENANT;
    try {
      for (const id of ['entities', 'environments']) {
        const t = getToggleDefault(id);
        if (!t) throw new Error(`no toggle ${id}`);
        await saveConfig({ ...t, status: 'on' }, 'test');
      }
      const s = await samlSession('default-visitor@acme.test', 'default');
      const type = (name: string) => ({ name, label: 'Thing', fields: [{ name: 'title', type: 'text' }] });
      const asks = (): Promise<Array<Res<ErrorBody>>> => Promise.all([
        s.call<ErrorBody>('GET', '/host/openwop-app/entities/types'),
        s.call<ErrorBody>('POST', '/host/openwop-app/entities/types', type('saml_visitor_type')),
        s.call<ErrorBody>('GET', '/host/openwop-app/environments'),
      ]);
      for (const r of await asks()) expect([r.status, r.body.error], JSON.stringify(r.body)).toEqual([403, 'forbidden_scope']);
      expect(await samlTenantOwnerWarning()).toMatch(/Nobody owns "default".*POST \/host\/openwop-app\/sso-tenant\/owners/s);
      // It names the release an operator can check against, not a date they cannot.
      expect(await samlTenantOwnerWarning()).toMatch(/Up to version 0\.26\.1 /);

      // The control: with SAML off, `default` is one person's again and the same session reads.
      const acs = process.env.OPENWOP_SAML_ACS_URL;
      delete process.env.OPENWOP_SAML_ACS_URL;
      try {
        expect((await s.call('GET', '/host/openwop-app/entities/types')).status).toBe(200);
        expect((await s.call('GET', '/host/openwop-app/environments')).status).toBe(200);
        expect(await samlTenantOwnerWarning()).toBeNull();
      } finally { process.env.OPENWOP_SAML_ACS_URL = acs; }

      // The operator key loses its owner scopes in `default` too, but not the way back in.
      for (const path of ['/host/openwop-app/entities/types', '/host/openwop-app/environments']) {
        const r = await operator<ErrorBody>('GET', path);
        expect([r.status, r.body.error], path).toEqual([403, 'forbidden_scope']);
      }
      expect(await operator('GET', OWNERS)).toMatchObject({ status: 200, body: { samlTenant: 'default' } });
      // A blank value is "not set", not a tenant named '' with no way to seat an owner.
      for (const blank of ['', '  ']) {
        process.env.OPENWOP_SAML_TENANT = blank;
        expect(await samlTenantOwnerWarning()).toContain('Nobody owns "default"');
        expect(await operator('GET', OWNERS)).toMatchObject({ status: 200, body: { samlTenant: 'default' } });
        expect((await s.call('GET', '/host/openwop-app/entities/types')).status).toBe(403);
      }
      delete process.env.OPENWOP_SAML_TENANT;
      expect((await operator('POST', OWNERS, { nameId: 'default-visitor@acme.test' })).status).toBe(201);
      const listed = await operator<{ owners: OwnerRow[] }>('GET', OWNERS);
      expect(listed.body.owners).toContainEqual(expect.objectContaining({ tenantId: 'default', subject: s.userId }));
      expect((await s.call('GET', '/host/openwop-app/entities/types')).status).toBe(200);
      expect((await s.call('GET', '/host/openwop-app/environments')).status).toBe(200);
      expect(await samlTenantOwnerWarning()).toBeNull();
    } finally { process.env.OPENWOP_SAML_TENANT = SAML_TENANT; }
  });

  it('the operator can review owners written by an earlier version; reading changes nothing', async () => {
    // Exactly the row the workspace list used to write for a visitor.
    await ensureWorkspaceRootWithOwner({ tenantId: 'old-sso', ownerSubject: 'user:visitor' });
    const before = await listTenantMembers('old-sso');
    const r = await operator<{ samlTenant: string; owners: OwnerRow[] }>('GET', OWNERS);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.samlTenant).toBe(SAML_TENANT);
    expect(r.body.owners.find((o) => o.tenantId === 'old-sso')).toMatchObject({ subject: 'user:visitor', tenantCreatedBy: 'user:visitor', looksAutomatic: true });
    // The seated owner carries a name, and personal or `ws:` workspaces are not in the list.
    expect(r.body.owners.every((o) => !/^(user|anon|ws):/.test(o.tenantId))).toBe(true);
    expect(await listTenantMembers('old-sso')).toEqual(before);

    // The other operator: a signed-in person whose OWN tenant is on the allowlist.
    const person = client();
    await signup(person);
    expect(await person.get(OWNERS)).toMatchObject(notOperator);
    process.env.OPENWOP_SUPERADMIN_TENANTS = (await myWorkspaces(person)).body.personal;
    try {
      expect(await person.get(OWNERS)).toMatchObject({ status: 200, body: { samlTenant: SAML_TENANT } });
    } finally { delete process.env.OPENWOP_SUPERADMIN_TENANTS; }
  });

  it('the review lists every way a person is still an owner: other organizations, groups, and a `ws:` SAML tenant', async () => {
    const T = 'older-sso';
    const owners = async (tenantId: string): Promise<OwnerRow[]> =>
      (await operator<{ owners: OwnerRow[] }>('GET', OWNERS)).body.owners.filter((o) => o.tenantId === tenantId);
    // A visitor made root owner by the listing, who then created an organization.
    await ensureWorkspaceRootWithOwner({ tenantId: T, ownerSubject: 'user:visitor' });
    // The owner the operator seated since: without a second one the visitor's root row cannot be removed.
    await ensureWorkspaceRootWithOwner({ tenantId: T, ownerSubject: 'user:seated', ownerDisplayName: 'Seated' });
    const org = await createOrg({ tenantId: T, createdBy: 'user:visitor', name: 'Second', ownerSubject: 'user:visitor' });
    const root = (await owners(T)).find((o) => o.orgId === T && o.subject === 'user:visitor');
    if (!root) throw new Error('the root owner row is not listed');
    await deleteMember(root.memberId);
    // Still an owner of the whole tenant, so still listed.
    expect(await holdsOwnerRoleInTenant(T, 'user:visitor')).toBe(true);
    const left = await owners(T);
    expect(left).toHaveLength(2);
    expect(left).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: 'user:seated', orgId: T }),
      expect.objectContaining({ subject: 'user:visitor', orgId: org.orgId, looksAutomatic: false }),
    ]));

    // An owner through a group only. A plain member beside them is not listed.
    const viaGroup = await createMember({ tenantId: T, orgId: org.orgId, subject: 'user:grouped', displayName: 'Grouped', roles: ['viewer'] });
    await createMember({ tenantId: T, orgId: org.orgId, subject: 'user:plain', displayName: 'Plain', roles: ['admin'] });
    const group = await createGroup({ tenantId: T, orgId: org.orgId, name: 'Owners', roles: ['owner'], memberIds: [viaGroup.memberId] });
    expect(await owners(T)).toHaveLength(3);
    expect(await owners(T)).toContainEqual(expect.objectContaining({ subject: 'user:grouped', orgId: org.orgId, viaGroupId: group.groupId }));

    // A `ws:` tenant is listed when SAML uses it, and only then.
    const W = 'ws:sso-review';
    await ensureWorkspaceRootWithOwner({ tenantId: W, ownerSubject: 'user:visitor' });
    const sub = await createOrg({ tenantId: W, createdBy: 'user:visitor', name: 'Client', ownerSubject: 'user:visitor' });
    expect(await owners(W)).toEqual([]);
    process.env.OPENWOP_SAML_TENANT = W;
    try {
      expect((await owners(W)).map((o) => o.orgId).sort()).toEqual([W, sub.orgId].sort());
    } finally { process.env.OPENWOP_SAML_TENANT = SAML_TENANT; }
  });

  it("the operator can seat an owner in a visitor's organization, and the visitor can then be removed from it", async () => {
    const T = 'org-sso';
    process.env.OPENWOP_SAML_TENANT = T;
    try {
      const boss = await samlSession('boss@acme.test', T);
      const helper = await samlSession('helper@acme.test', T);
      const org = await createOrg({ tenantId: T, createdBy: 'user:visitor', name: 'Theirs', ownerSubject: 'user:visitor' });
      const visitor = (await listTenantMembers(T)).find((m) => m.subject === 'user:visitor');
      if (!visitor) throw new Error('the visitor has no row in the organization');
      const row = `/host/openwop-app/orgs/${org.orgId}/members/${visitor.memberId}`;
      const seats = async (): Promise<unknown[]> => (await listChain(T)).filter((e) => e.kind === 'security.sso_tenant.owner_seated');

      // An owner of the tenant's root alone cannot manage it, and the visitor is its last owner.
      expect((await operator('POST', OWNERS, { nameId: 'boss@acme.test' })).status).toBe(201);
      expect((await boss.call('DELETE', row)).status).toBe(403);
      await expect(deleteMember(visitor.memberId)).rejects.toMatchObject({ details: { reason: 'last_owner' } });

      // Another tenant's organization, an unknown one and a malformed id: refused, and nothing is recorded.
      const foreign = await createOrg({ tenantId: 'other-sso', createdBy: 'user:x', name: 'Other', ownerSubject: 'user:x' });
      for (const [orgId, status] of [[foreign.orgId, 404], ['org-none', 404], ['', 400], [7, 400]] as const) {
        expect((await operator('POST', OWNERS, { nameId: 'boss@acme.test', orgId })).status, String(orgId)).toBe(status);
      }
      expect((await listTenantMembers('other-sso')).map((m) => m.subject)).toEqual(['user:x']);
      expect(await seats()).toHaveLength(1);

      // Twice is once. A person who already has another role there keeps it.
      await createMember({ tenantId: T, orgId: org.orgId, subject: helper.userId, displayName: 'Helper', roles: ['viewer'] });
      for (const nameId of ['boss@acme.test', 'boss@acme.test', 'helper@acme.test']) {
        const r = await operator<{ owner: OwnerRow }>('POST', OWNERS, { nameId, orgId: org.orgId });
        expect([r.status, r.body.owner?.orgId], JSON.stringify(r.body)).toEqual([201, org.orgId]);
      }
      const inOrg = (await listTenantMembers(T)).filter((m) => m.orgId === org.orgId);
      expect(inOrg.filter((m) => m.subject === boss.userId).map((m) => m.roles)).toEqual([['owner']]);
      expect(inOrg.filter((m) => m.subject === helper.userId).map((m) => m.roles)).toEqual([['viewer', 'owner']]);
      expect(await seats()).toHaveLength(4);
      // Each entry says what the person held before it, in the tenant and in the organization.
      expect(await seats()).toMatchObject([
        { payload: { subject: boss.userId, previousRoles: [] } },
        { payload: { subject: boss.userId, orgId: org.orgId, previousRoles: ['owner'], previousOrgRoles: [] } },
        { payload: { subject: boss.userId, orgId: org.orgId, previousRoles: ['owner'], previousOrgRoles: ['owner'] } },
        { payload: { subject: helper.userId, orgId: org.orgId, previousRoles: [], previousOrgRoles: ['viewer'] } },
      ]);

      const removed = await boss.call('DELETE', row);
      expect(removed.status, JSON.stringify(removed.body)).toBe(204);
      expect(await holdsOwnerRoleInTenant(T, 'user:visitor')).toBe(false);
    } finally { process.env.OPENWOP_SAML_TENANT = SAML_TENANT; }
  });

  it("an owner is found even when the tenant index has no entry for them, and never another tenant's", async () => {
    const T = 'idx-sso';
    const direct = await createMember({ tenantId: T, orgId: T, subject: 'user:direct', displayName: 'Direct', roles: ['owner'] });
    const grouped = await createMember({ tenantId: T, orgId: T, subject: 'user:via-group', displayName: 'Grouped', roles: ['viewer'] });
    await createGroup({ tenantId: T, orgId: T, name: 'Owners', roles: ['owner'], memberIds: [grouped.memberId] });
    // The same person as a viewer in a tenant whose id, and a person whose id, only start the same.
    await createMember({ tenantId: `${T}-2`, orgId: `${T}-2`, subject: 'user:direct', displayName: 'Direct', roles: ['viewer'] });
    await createMember({ tenantId: T, orgId: T, subject: 'user:direct-2', displayName: 'Other', roles: ['editor'] });
    // An id the database cannot be asked for as plain text is read the long way.
    const odd = 'Soci\u00e9t\u00e9 "SSO"';
    await createMember({ tenantId: odd, orgId: odd, subject: 'user:odd', displayName: 'Odd', roles: ['owner'] });
    const storage = __hostExtStorage();
    if (!storage) throw new Error('no storage');
    for (const m of [direct, grouped]) expect(await storage.kvDelete(`hostextidx:access-members:${T}:${m.memberId}`)).toBe(true);

    expect(await rolesHeldInTenant(T, 'user:direct')).toEqual(['owner']);
    expect((await rolesHeldInTenant(T, 'user:via-group')).sort()).toEqual(['owner', 'viewer']);
    expect(await rolesHeldInTenant(`${T}-2`, 'user:direct')).toEqual(['viewer']);
    expect(await rolesHeldInTenant(odd, 'user:odd')).toEqual(['owner']);
    // One row per page: every page is read, and the answer is the same.
    const all = await listSharedTenantOwners();
    expect(all.filter((o) => o.tenantId === T).map((o) => o.subject).sort()).toEqual(['user:direct', 'user:via-group']);
    expect(all.filter((o) => o.tenantId === odd).map((o) => o.subject)).toEqual(['user:odd']);
    expect(await listSharedTenantOwners(1)).toEqual(all);
  });

  it('the operator seats an owner in an organization that already exists and has none', async () => {
    // One made without any owner, and one an operator key made with `ensure-root`.
    const cases: Array<[string, () => Promise<unknown>, string[]]> = [
      ['ownerless-sso', () => createOrg({ tenantId: 'ownerless-sso', orgId: 'ownerless-sso', createdBy: 'system', name: 'Acme' }), []],
      ['ensured-sso', () => ensureOperatorWorkspaceRoot({ tenantId: 'ensured-sso', name: 'Acme', createdBy: 'bearer:0123456789abcdef' }), ['bearer:0123456789abcdef']],
    ];
    for (const [T, make, already] of cases) {
      process.env.OPENWOP_SAML_TENANT = T;
      try {
        await make();
        const before = await getWorkspace(T);
        const s = await samlSession('first@acme.test', T);
        await createMember({ tenantId: T, orgId: T, subject: s.userId, displayName: 'First', roles: ['viewer'] });
        // Nobody who can sign in owns it, and loading the list changes nothing.
        expect(await samlTenantOwnerWarning(), T).toContain(`Nobody owns "${T}"`);
        expect((await s.call<WorkspacesBody>('GET', '/host/openwop-app/me/workspaces')).body.workspaces[0]?.roles, T).toEqual(['viewer']);

        const seated = await operator<{ owner: OwnerRow }>('POST', OWNERS, { nameId: 'first@acme.test' });
        expect([seated.status, seated.body.owner?.orgId], JSON.stringify(seated.body)).toEqual([201, T]);
        // The role was added to the row they had; the organization and its other rows are as they were.
        const rows = await listTenantMembers(T);
        expect(rows.filter((m) => m.subject === s.userId).map((m) => m.roles), T).toEqual([['viewer', 'owner']]);
        expect(rows.filter((m) => m.subject !== s.userId).map((m) => m.subject), T).toEqual(already);
        expect(await getWorkspace(T)).toEqual(before);
        expect(await samlTenantOwnerWarning(), T).toBeNull();
      } finally { process.env.OPENWOP_SAML_TENANT = SAML_TENANT; }
    }
  });

  it("an organization with the shared tenant's id that belongs to another tenant is left alone", async () => {
    const T = 'taken-sso';
    process.env.OPENWOP_SAML_TENANT = T;
    try {
      await samlSession('first@acme.test', T);
      const theirs = await createOrg({ tenantId: 'someone-else', orgId: T, createdBy: 'user:x', name: 'Theirs', ownerSubject: 'user:x' });
      expect(await operator('POST', OWNERS, { nameId: 'first@acme.test' })).toMatchObject({ status: 409, body: { error: 'conflict', details: { reason: 'non_root_org' } } });
      expect(await getOrg(T)).toEqual(theirs);
      expect(await listTenantMembers(T)).toEqual([]);
      expect((await listChain(T)).filter((e) => e.kind === 'security.sso_tenant.owner_seated')).toEqual([]);
    } finally { process.env.OPENWOP_SAML_TENANT = SAML_TENANT; }
  });

  it("a run for a SAML user with no role does not list an organization's pending actions", async () => {
    const s = await samlSession('no-role@acme.test');
    const listed = async (tenantId: string, actingUserId: string): Promise<unknown[]> => {
      await enqueuePendingAction(tenantId, { kind: 'email.send', orgId: 'org-support', draft: 'Reply', payload: { to: ['dana@acme.test'] } });
      const list = buildAssistantSurface({ tenantId, actingUserId, personalTenant: tenantId }).listPendingActions;
      if (!list) throw new Error('the assistant surface has no listPendingActions');
      return ((await list({})) as { pendingActions: unknown[] }).pendingActions;
    };
    expect(await listed(SAML_TENANT, s.userId)).toEqual([]);
    // The control: in a person's own workspace they still see it.
    expect(await listed('user:own-actions', 'user:own-actions')).toHaveLength(1);
  });
});
