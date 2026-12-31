/**
 * Organizations / teams / members + roles — host-extension (non-normative).
 *
 * Two layers:
 *   1. HTTP integration over /host/openwop-app/{roles,access,orgs,...} — CRUD,
 *      validation, cascade delete, effective-access, scope-gated mutations.
 *   2. Service-level unit tests for the protocol-safety guardrails the
 *      architect review called out: tenant isolation, fail-closed resolution,
 *      and decoupling from the descriptive org-chart (RFC 0087 §B — org
 *      position confers no authority).
 *
 * Tracker TST-BG1-18 (ADR 0006 Phases 1-3, ADR 0797, ADR 0015). Red when
 * (probe-witnessed, wave 58): an unmatched subject resolves to owner instead of
 * zero; the demo bypass reaches a shared `ws:` tenant; a foreign tenant's group
 * leaks its roles in; group roles stop unioning in; `listOrgs` reads beyond the
 * tenant slice; `requireScope` stops refusing; an unknown role id or a `host:`
 * scope on a custom role is accepted; superadmin is projected into a preview;
 * `loadOrgOwned` stops checking the org's tenant.
 *
 * ADR 0942 D13 (Campaign Studio GOV-01): a custom role carrying `host:content:publish`
 * publishes, schedules and takes down a page and still cannot add a member; an admin
 * still does both; managing members implies both job rights. Red when the publish
 * routes ask for `host:members:manage` again, when the two rights leave the admin
 * list, or when the implication is dropped.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { detailOf, errorCodeOf } from './helpers/errorEnvelope.js';
import {
  resolveEffectiveAccess,
  scopesForRoles,
  createOrg,
  listOrgs,
  getOrg,
  createMember,
  createGroup,
  __resetAccessStores,
  BUILT_IN_ROLES,
  withImpliedScopes,
} from '../src/host/accessControlService.js';

let server: http.Server;
let BASE: string;
const TOKEN = 'dev-token';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const app = await createApp({
    port: 0,
    storageDsn: 'memory://',
    serviceName: 'test',
    serviceVersion: '0.0.1',
    enableConsoleTracer: false,
  });
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${TOKEN}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  return { status: res.status, body: (text.length ? JSON.parse(text) : null) as T };
}

interface Org { orgId: string; name: string; slug: string; tenantId: string }
interface Team { teamId: string; orgId: string; name: string }
interface Member { memberId: string; orgId: string; displayName: string; roles: string[]; teamIds: string[] }

describe('access-control host-extension — HTTP', () => {
  it('serves the built-in role catalog mapping roles to RFC 0049 scopes', async () => {
    const res = await api<{ roles: Array<{ id: string; scopes: string[] }> }>('/host/openwop-app/roles');
    expect(res.status).toBe(200);
    const ids = res.body.roles.map((r) => r.id);
    expect(ids).toEqual(['viewer', 'editor', 'admin', 'owner']);
    const viewer = res.body.roles.find((r) => r.id === 'viewer')!;
    expect(viewer.scopes).toContain('runs:read');
    expect(viewer.scopes).not.toContain('runs:create');
    const owner = res.body.roles.find((r) => r.id === 'owner')!;
    expect(owner.scopes).toContain('host:org:manage');
  });

  it('creates, lists, fetches, patches, and cascade-deletes an org with teams + members', async () => {
    const created = await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'Acme Inc' }) });
    expect(created.status).toBe(201);
    expect(created.body.slug).toBe('acme-inc');
    const orgId = created.body.orgId;

    const team = await api<Team>(`/host/openwop-app/orgs/${orgId}/teams`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Growth', color: '#abc' }),
    });
    expect(team.status).toBe(201);

    const member = await api<Member>(`/host/openwop-app/orgs/${orgId}/members`, {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Dana', email: 'dana@acme.test', roles: ['editor'], teamIds: [team.body.teamId] }),
    });
    expect(member.status).toBe(201);
    expect(member.body.roles).toEqual(['editor']);

    const list = await api<{ orgs: Org[] }>('/host/openwop-app/orgs');
    expect(list.body.orgs.some((o) => o.orgId === orgId)).toBe(true);

    const patched = await api<Org>(`/host/openwop-app/orgs/${orgId}`, { method: 'PATCH', body: JSON.stringify({ name: 'Acme Corp' }) });
    expect(patched.body.slug).toBe('acme-corp');

    const del = await api<{ deleted: { teams: number; members: number } }>(`/host/openwop-app/orgs/${orgId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(del.body.deleted.teams).toBe(1);
    // 2 members: the explicit owner seeded at creation (ADR 0006) + Dana.
    expect(del.body.deleted.members).toBe(2);

    const gone = await api(`/host/openwop-app/orgs/${orgId}`);
    expect(gone.status).toBe(404);
  });

  it('rejects an unknown role id at the boundary (fail-closed)', async () => {
    const org = await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'RoleTest' }) });
    const bad = await api<{ message?: string }>(`/host/openwop-app/orgs/${org.body.orgId}/members`, {
      method: 'POST',
      body: JSON.stringify({ displayName: 'X', roles: ['superuser'] }),
    });
    expect(bad.status).toBe(400);
    expect(errorCodeOf(bad.body)).toBe('validation_error');
    expect(bad.body.message).toBe('Unknown role id `superuser`.');
  });

  it('effective access is MEMBERSHIP-derived (ADR 0006 Phase 2): creator is owner in-org; non-member is fail-closed', async () => {
    const org = await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'Preview Co' }) });
    const orgId = org.body.orgId;

    // The creator was seeded as an explicit owner member, so scoped to the org
    // the caller resolves to `owner` — NOT via an implicit tenant-owner shortcut.
    const mine = await api<{ basis: string; roles: string[] }>(`/host/openwop-app/access/effective?orgId=${orgId}`);
    expect(mine.body.basis).toBe('member');
    expect(mine.body.roles).toEqual(['owner']);

    // An authenticated NON-member subject gets ZERO authority (the multi-principal
    // fix: no implicit tenant-owner for someone who isn't a member).
    const stranger = await api<{ basis: string; roles: string[]; scopes: string[] }>(
      `/host/openwop-app/access/effective?orgId=${orgId}&subject=not-a-member`,
    );
    expect(stranger.body.basis).toBe('none');
    expect(stranger.body.scopes).toEqual([]);

    const m = await api<Member>(`/host/openwop-app/orgs/${orgId}/members`, {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Read Only', subject: 'subj-ro', roles: ['viewer'] }),
    });
    const preview = await api<{ basis: string; roles: string[]; scopes: string[] }>(
      `/host/openwop-app/access/effective?memberId=${m.body.memberId}`,
    );
    expect(preview.body.basis).toBe('member');
    expect(preview.body.roles).toEqual(['viewer']);
    expect(preview.body.scopes).toContain('runs:read');
    expect(preview.body.scopes).not.toContain('runs:create');
  });

  it('projects the CALLER\'s superadmin authority into its own resolution — and never into a preview of someone else', async () => {
    // `dev-token` is the wildcard bearer, which `isSuperadmin` accepts — the same
    // predicate every admin route gates on. Before this field existed a pure
    // superadmin with no org role read `basis:'none'` here and the SPA hid the
    // Admin entry while every admin route answered 200 (white-label bring-up,
    // 2026-09-06).
    const own = await api<{ basis: string; superadmin?: boolean }>('/host/openwop-app/access/effective');
    expect(own.status).toBe(200);
    expect(own.body.superadmin).toBe(true);

    // A preview describes SOMEONE ELSE: superadmin is the caller's property.
    const bySubject = await api<{ basis: string; superadmin?: boolean }>('/host/openwop-app/access/effective?subject=not-a-member');
    expect(bySubject.body.basis).toBe('none');
    expect(bySubject.body.superadmin, 'a subject preview must not inherit the caller\'s superadmin').toBeUndefined();
    const org = await api<{ orgId: string }>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'sa-preview' }) });
    const m = await api<{ memberId: string }>(`/host/openwop-app/orgs/${org.body.orgId}/members`, {
      method: 'POST', body: JSON.stringify({ displayName: 'Viewer', subject: 'subj-sa-viewer', roles: ['viewer'] }),
    });
    const byMember = await api<{ basis: string; superadmin?: boolean }>(`/host/openwop-app/access/effective?memberId=${m.body.memberId}`);
    expect(byMember.body.basis).toBe('member');
    expect(byMember.body.superadmin).toBeUndefined();

    // The service itself never sets it — the route owns the projection.
    const svc = await resolveEffectiveAccess('any-tenant');
    expect('superadmin' in svc).toBe(false);
  });

  it('groups carry roles and grant them to members (batch RBAC, group-derived scopes)', async () => {
    const org = await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'Group Co' }) });
    const orgId = org.body.orgId;
    // A member with NO direct role beyond viewer.
    const m = await api<Member>(`/host/openwop-app/orgs/${orgId}/members`, {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Grace', roles: ['viewer'] }),
    });
    // A group that carries `editor` and contains the member.
    const grp = await api<{ groupId: string; roles: string[]; memberIds: string[] }>(
      `/host/openwop-app/orgs/${orgId}/groups`,
      { method: 'POST', body: JSON.stringify({ name: 'Editors', roles: ['editor'], memberIds: [m.body.memberId] }) },
    );
    expect(grp.status).toBe(201);

    const list = await api<{ groups: Array<{ groupId: string }> }>(`/host/openwop-app/orgs/${orgId}/groups`);
    expect(list.body.groups.some((g) => g.groupId === grp.body.groupId)).toBe(true);

    // Effective access now unions direct (viewer) + group (editor) → editor scopes.
    const eff = await api<{ roles: string[]; scopes: string[]; directRoles: string[]; groupRoles: string[] }>(
      `/host/openwop-app/access/effective?memberId=${m.body.memberId}`,
    );
    expect(eff.body.directRoles).toEqual(['viewer']);
    expect(eff.body.groupRoles).toContain('editor');
    expect(eff.body.scopes).toContain('runs:create'); // came from the group, not the direct role
  });

  it('enforces scopes via the act-as seam: a viewer member is DENIED a management mutation', async () => {
    const org = await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'Enforce Co' }) });
    const orgId = org.body.orgId;
    const viewer = await api<Member>(`/host/openwop-app/orgs/${orgId}/members`, {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Val', roles: ['viewer'] }),
    });
    const admin = await api<Member>(`/host/openwop-app/orgs/${orgId}/members`, {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Ada', roles: ['admin'] }),
    });

    // No header → the caller's own membership (the seeded owner of this org) → allowed.
    const asOwner = await api(`/host/openwop-app/orgs/${orgId}/teams`, { method: 'POST', body: JSON.stringify({ name: 'T-owner' }) });
    expect(asOwner.status).toBe(201);

    // Acting as a viewer (lacks host:teams:manage) → 403 forbidden_scope.
    const asViewer = await api<unknown>(`/host/openwop-app/orgs/${orgId}/teams`, {
      method: 'POST',
      headers: { 'x-openwop-act-as': viewer.body.memberId },
      body: JSON.stringify({ name: 'T-viewer' }),
    });
    expect(asViewer.status).toBe(403);
    expect(errorCodeOf(asViewer.body)).toBe('forbidden_scope');
    expect(detailOf(asViewer.body, 'requiredScope')).toBe('host:teams:manage');

    // Acting as an admin (has host:teams:manage) → allowed.
    const asAdmin = await api(`/host/openwop-app/orgs/${orgId}/teams`, {
      method: 'POST',
      headers: { 'x-openwop-act-as': admin.body.memberId },
      body: JSON.stringify({ name: 'T-admin' }),
    });
    expect(asAdmin.status).toBe(201);

    // /access/effective honors the header too.
    const eff = await api<{ basis: string; scopes: string[] }>('/host/openwop-app/access/effective', {
      headers: { 'x-openwop-act-as': viewer.body.memberId },
    });
    expect(eff.body.basis).toBe('member');
    expect(eff.body.scopes).not.toContain('host:teams:manage');
  });

  it('custom roles: define a role with scopes (unknown scope rejected), assign it, and it resolves', async () => {
    const org = await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'Custom Co' }) });
    const orgId = org.body.orgId;

    // Unknown scope rejected fail-closed.
    const bad = await api<{ message?: string }>(`/host/openwop-app/orgs/${orgId}/roles`, { method: 'POST', body: JSON.stringify({ name: 'X', scopes: ['not-a-scope'] }) });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain('Scope `not-a-scope` is not assignable to a custom role');

    // A `host:` management scope is NOT assignable to a custom role (reserved to
    // built-in admin/owner) — a custom role can't administer the access surface.
    const mgmt = await api<{ message?: string }>(`/host/openwop-app/orgs/${orgId}/roles`, { method: 'POST', body: JSON.stringify({ name: 'Sneaky', scopes: ['host:roles:manage'] }) });
    expect(mgmt.status).toBe(400);
    expect(mgmt.body.message).toContain('Scope `host:roles:manage` is not assignable to a custom role');

    // Define a custom role carrying two protocol scopes.
    const role = await api<{ roleId: string; scopes: string[] }>(`/host/openwop-app/orgs/${orgId}/roles`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Runner', scopes: ['runs:create', 'runs:read'] }),
    });
    expect(role.status).toBe(201);

    // The org role catalog returns built-in (4) + custom.
    const cat = await api<{ roles: Array<{ id: string }>; customRoles: Array<{ roleId: string }> }>(`/host/openwop-app/orgs/${orgId}/roles`);
    expect(cat.body.roles.length).toBe(4);
    expect(cat.body.customRoles.some((r) => r.roleId === role.body.roleId)).toBe(true);

    // Assign ONLY the custom role to a member, then resolve effective access.
    const m = await api<Member>(`/host/openwop-app/orgs/${orgId}/members`, {
      method: 'POST',
      body: JSON.stringify({ displayName: 'Runner Person', roles: [role.body.roleId] }),
    });
    expect(m.status).toBe(201);
    const eff = await api<{ scopes: string[]; roles: string[] }>(`/host/openwop-app/access/effective?memberId=${m.body.memberId}`);
    expect(eff.body.roles).toEqual([role.body.roleId]);
    expect(eff.body.scopes).toContain('runs:create'); // from the custom role
    expect(eff.body.scopes).not.toContain('artifacts:read'); // NOT in the custom role, no built-in role assigned
  });

  it('custom roles: an edit keeps what it leaves out, reaches the people who hold the role, and takes no management scope', async () => {
    const newOrg = async (name: string): Promise<string> => (await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name }) })).body.orgId;
    const orgId = await newOrg('Role Edit Co');
    interface Role { roleId: string; name: string; scopes: string[] }
    const role = await api<Role>(`/host/openwop-app/orgs/${orgId}/roles`, { method: 'POST', body: JSON.stringify({ name: 'Reader', scopes: ['runs:read'] }) });
    const path = `/host/openwop-app/orgs/${orgId}/roles/${role.body.roleId}`;
    const patch = (to: string, body: unknown) => api<Role>(to, { method: 'PATCH', body: JSON.stringify(body) });
    const m = await api<Member>(`/host/openwop-app/orgs/${orgId}/members`, { method: 'POST', body: JSON.stringify({ displayName: 'Holder', roles: [role.body.roleId] }) });

    const renamed = await patch(path, { name: 'Reviewer' });
    expect([renamed.status, renamed.body.name, renamed.body.scopes]).toEqual([200, 'Reviewer', ['runs:read']]);
    const widened = await patch(path, { scopes: ['runs:read', 'host:ads:spend'] });
    expect([widened.status, widened.body.name]).toEqual([200, 'Reviewer']);
    expect((await patch(path, { scopes: ['host:members:manage'] })).status).toBe(400);
    const eff = await api<{ scopes: string[] }>(`/host/openwop-app/access/effective?memberId=${m.body.memberId}`);
    expect([...eff.body.scopes].sort()).toEqual(['host:ads:spend', 'runs:read']);

    // The role is not reachable through another org.
    const other = await newOrg('Role Edit Other');
    expect((await patch(`/host/openwop-app/orgs/${other}/roles/${role.body.roleId}`, { name: 'Taken' })).status).toBe(404);
  });

  it('ADR 0942 D13: both job rights are delegable, held by admin and owner, and implied by managing members', async () => {
    const org = await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'Publisher Co' }) });
    const orgId = org.body.orgId;
    const role = await api<{ roleId: string }>(`/host/openwop-app/orgs/${orgId}/roles`, {
      method: 'POST', body: JSON.stringify({ name: 'Publisher', scopes: ['workspace:read', 'workspace:write', 'host:content:publish'] }),
    });
    expect(role.status).toBe(201);
    // (The custom Publisher publishing over HTTP is in adr0748-cms-delete-live-tier:
    // page routes need a signed-in user, which this file's bearer token is not.)

    // Both rights are delegable and held by admin and owner; managing members implies them.
    for (const r of ['admin', 'owner'] as const) expect(BUILT_IN_ROLES[r].scopes).toEqual(expect.arrayContaining(['host:content:publish', 'host:ads:spend']));
    expect(BUILT_IN_ROLES.editor.scopes).not.toContain('host:content:publish');
    expect(withImpliedScopes(['host:members:manage'])).toEqual(expect.arrayContaining(['host:content:publish', 'host:ads:spend']));
    const spender = await api(`/host/openwop-app/orgs/${orgId}/roles`, { method: 'POST', body: JSON.stringify({ name: 'Spender', scopes: ['workspace:read', 'approvals:respond', 'host:ads:spend'] }) });
    expect(spender.status).toBe(201);
  });

  it('404s a foreign/unknown orgId rather than leaking it', async () => {
    // A REAL org in ANOTHER tenant: a missing id alone never reaches the tenant
    // fence in `loadOrgOwned` (wave 58 `ac-orgfence` was vacuous on that shape).
    const foreign = await createOrg({ tenantId: 'iso-foreign-404', createdBy: 'iso-foreign-404', name: 'Foreign Co' });
    const res = await api<unknown>(`/host/openwop-app/orgs/${foreign.orgId}`);
    expect(res.status).toBe(404);
    expect(errorCodeOf(res.body)).toBe('not_found');
    // Positive control: an org in the caller's own tenant reads 200.
    const mine = await api<Org>('/host/openwop-app/orgs', { method: 'POST', body: JSON.stringify({ name: 'Mine 404 Control' }) });
    expect((await api(`/host/openwop-app/orgs/${mine.body.orgId}`)).status).toBe(200);
    // And a missing id is the same answer.
    expect((await api('/host/openwop-app/orgs/org-doesnotexist')).status).toBe(404);
  });
});

describe('access-control — protocol-safety guardrails (service unit)', () => {
  beforeAll(async () => {
    await __resetAccessStores();
  });

  it('isolates orgs by tenant (no cross-tenant listing)', async () => {
    const a = await createOrg({ tenantId: 'iso-A', createdBy: 'iso-A', name: 'A Org' });
    await createOrg({ tenantId: 'iso-B', createdBy: 'iso-B', name: 'B Org' });
    const listA = await listOrgs('iso-A');
    expect(listA.map((o) => o.orgId)).toEqual([a.orgId]);
    // The store returns the row by id, but routes gate on tenant — the row
    // itself carries the owning tenant so a route can 404 a foreign read.
    expect((await getOrg(a.orgId))!.tenantId).toBe('iso-A');
  });

  it('resolves scopes ONLY from explicit member.roles, fail-closed on no match', async () => {
    const org = await createOrg({ tenantId: 'iso-C', createdBy: 'iso-C', name: 'C Org' });
    await createMember({ orgId: org.orgId, tenantId: 'iso-C', displayName: 'Ed', subject: 'ed@c', roles: ['editor'] });

    // Matched subject → that member's role scopes.
    const matched = await resolveEffectiveAccess('iso-C', { subject: 'ed@c' });
    expect(matched.basis).toBe('member');
    expect(matched.scopes).toContain('runs:create');

    // Unknown subject → zero scopes (fail-closed), NOT owner.
    const miss = await resolveEffectiveAccess('iso-C', { subject: 'nobody@c' });
    expect(miss.basis).toBe('none');
    expect(miss.scopes).toEqual([]);
  });

  it('demo mode: an unknown subject is its own tenant owner (single-user sandbox), granting workspace:read for /advisors', async () => {
    // Regression: anonymous demo users hit /advisors → requireTenantScope(workspace:read)
    // → resolveEffectiveAccess({ subject: principalId }) with no member record →
    // previously 403'd ('none'). In demo mode the tenant IS the principal, so the
    // subject is the de-facto owner. Outside demo mode the assertion above keeps
    // fail-closed behavior.
    const prev = process.env.OPENWOP_DEMO_MODE;
    process.env.OPENWOP_DEMO_MODE = 'true';
    try {
      // GC-6 / ADR 0508 — the tenant is now `anon:<sid>`, which is what a real
      // anonymous demo caller actually presents (`middleware/cookieSession.ts:150`
      // mints `tenantId: anon:${sid}`). The previous fixture paired an `anon:`
      // SUBJECT with the arbitrary tenant `'iso-demo'`, a combination no flow
      // produces; the bypass is now scoped to single-principal tenants, so the
      // fixture had to model the real one. The behaviour under test — an anonymous
      // demo user must not 403 on /advisors — is unchanged and still asserted.
      const demo = await resolveEffectiveAccess('anon:demo-session', { subject: 'anon:demo-session' });
      expect(demo.basis).toBe('tenant-owner');
      expect(demo.scopes).toContain('workspace:read');

      // And the narrowing itself: the SAME unknown subject in a shared `ws:`
      // workspace stays fail-closed, because a multi-member workspace is not the
      // single-principal sandbox this exception is for.
      const shared = await resolveEffectiveAccess('ws:iso-demo-shared', { subject: 'anon:demo-session' });
      expect(shared.basis).toBe('none');
      expect(shared.scopes).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_DEMO_MODE;
      else process.env.OPENWOP_DEMO_MODE = prev;
    }
  });

  it('drops unknown role ids when computing scopes (fail-closed union)', () => {
    const scopes = scopesForRoles(['viewer', 'not-a-role']);
    expect(scopes).toContain('runs:read');
    // No scope from the unknown role; viewer-only set, no escalation.
    expect(scopes).not.toContain('runs:create');
    expect(scopes.length).toBe(BUILT_IN_ROLES.viewer.scopes.length);
  });

  it('decoupling: resolver never consults org-chart — same member.roles → same scopes regardless of any org structure (RFC 0087 §B)', async () => {
    const org = await createOrg({ tenantId: 'iso-D', createdBy: 'iso-D', name: 'D Org' });
    const m = await createMember({ orgId: org.orgId, tenantId: 'iso-D', displayName: 'Mgr', subject: 'mgr@d', roles: ['viewer'] });
    // The resolver reads member.roles exclusively; there is no input by which
    // an org-chart reportsTo/manager edge could widen this. A 'viewer' resolves
    // to viewer scopes, period — no authority from position.
    const access = await resolveEffectiveAccess('iso-D', { memberId: m.memberId });
    expect(access.scopes.sort()).toEqual([...BUILT_IN_ROLES.viewer.scopes].sort());
  });

  it('unions group-carried roles into a member\'s effective access (and stays tenant-scoped)', async () => {
    const org = await createOrg({ tenantId: 'iso-E', createdBy: 'iso-E', name: 'E Org' });
    const m = await createMember({ orgId: org.orgId, tenantId: 'iso-E', displayName: 'Gina', subject: 'gina@e', roles: ['viewer'] });
    await createGroup({ orgId: org.orgId, tenantId: 'iso-E', name: 'Admins', roles: ['admin'], memberIds: [m.memberId] });
    // A group in ANOTHER tenant must not leak its roles in.
    await createGroup({ orgId: org.orgId, tenantId: 'iso-OTHER', name: 'Foreign', roles: ['owner'], memberIds: [m.memberId] });

    const eff = await resolveEffectiveAccess('iso-E', { memberId: m.memberId });
    expect(eff.directRoles).toEqual(['viewer']);
    expect(eff.groupRoles).toContain('admin');
    expect(eff.groupRoles).not.toContain('owner'); // foreign-tenant group ignored
    expect(eff.scopes).toContain('webhooks:manage'); // admin-only, via the group
    expect(eff.scopes).not.toContain('host:org:manage'); // owner-only, correctly absent
  });
});
