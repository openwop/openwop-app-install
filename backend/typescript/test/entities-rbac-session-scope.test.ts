/**
 * ENTC-1 / ADR 0731 — TST-DAA-6. The entities (and environments) REST doors
 * ENFORCE their documented three-tier RBAC on the session path:
 *     read = workspace:read · entity write = workspace:write
 *     type admin = host:members:manage · "missing scope → 403"
 *
 * History: the route used to resolve access with `actingMember ? { memberId } : {}`;
 * with neither `memberId` nor `subject`, `resolveEffectiveAccess` returns
 * tenant-owner scopes, so a `viewer` member created types and wrote rows (both
 * 201). ADR 0731 made the doors resolve the SESSION caller through
 * `resolveTenantLevelScopes(tenantId, subject)`; these legs are its regression
 * witnesses. (The empty-options default of `resolveEffectiveAccess` itself is a
 * grade-code row, TST-DAA-6 / ADR 0731 D5 — the D5 ratchet below keeps route
 * helpers from calling it that way; this file no longer pins that default.)
 *
 * Red when (sabotage-witnessed, wave 70): the entities or environments route
 * stops checking `access.scopes.includes(scope)`; `resolveTenantLevelScopes`
 * grants a shared `ws:` non-member owner scopes; the single-principal exit
 * (`anon:` / `default`, and a `user:` workspace's own person) stops being self-owned.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { storeMediaAsset, type BundleScope } from '../src/host/inMemorySurfaces.js';
import { createProject, setProjectVisibility } from '../src/features/projects/projectsService.js';
import { buildEntitiesSurface } from '../src/features/entities/surface.js';
import { createOrg, createWorkspace, createMember, resolveEffectiveAccess, resolveSubjectScopesUnion, resolveTenantLevelScopes } from '../src/host/accessControlService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { stripComments } from './helpers/stripComments.js';

const BASE = '/host/openwop-app/entities';
let server: http.Server;
let ORIGIN = '';
let WS = '';
let n = 0;

interface Body { error?: string; message?: string; user?: { userId: string } }
type Send = (p: string, b?: unknown) => Promise<{ status: number; body: Body | undefined }>;
interface Client { userId: string; post: Send; patch: Send }

/** The scope refusal itself — not a 403 from some other gate. */
function expectMissingScope(r: { status: number; body: Body | undefined }, scope: string, why: string): void {
  expect(r.status, why).toBe(403);
  expect(r.body?.error).toBe('forbidden_scope');
  expect(r.body?.message).toBe(`Missing required scope: ${scope}`);
}

async function loginTo(tenantId: string, who: string): Promise<Client> {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body | undefined }> => {
    const res = await fetch(`${ORIGIN}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    return { status: res.status, body: res.status === 204 ? undefined : ((await res.json().catch(() => undefined)) as Body | undefined) };
  };
  const r = await call('POST', '/host/openwop-app/test/login', { email: `${who}-${Date.now()}-${n++}@acme.test`, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const userId = r.body?.user?.userId;
  if (!userId) throw new Error(`test login returned no user: ${JSON.stringify(r.body)}`);
  return { userId, post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b) };
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_DEMO_MODE; // the demo single-principal exception must not mask this
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { ORIGIN = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const ws = await createWorkspace({ name: 'Entities RBAC', ownerSubject: 'oidc:ent-founder' });
  WS = ws.orgId ?? ws.tenantId;
  for (const id of ['entities', 'environments', 'users']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ENTC-1 — a VIEWER must not pass the entities write/admin gates', () => {
  it('the premise: the route resolver gives a shared-workspace NON-member no scopes at all', async () => {
    // The question the doors ask (ADR 0731): the session caller's tenant-level
    // scopes. A logged-in caller with no member row in a `ws:` workspace holds none.
    const stranger = await loginTo(WS, 'no-member');
    const level = await resolveTenantLevelScopes(WS, stranger.userId);
    expect(level.basis).toBe('none');
    expect(level.scopes).toEqual([]);
  });

  it('control: a viewer MEMBER genuinely lacks the write and admin scopes', async () => {
    const viewer = await loginTo(WS, 'viewer');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'Viewer', subject: viewer.userId, roles: ['viewer'] });
    const access = await resolveEffectiveAccess(WS, { subject: viewer.userId, orgId: WS });
    expect(access.basis).toBe('member');
    expect(access.scopes).toContain('workspace:read');
    expect(access.scopes).not.toContain('workspace:write');
    expect(access.scopes).not.toContain('host:members:manage');
  });

  it('a viewer is REFUSED at the type-admin door (contract: host:members:manage → 403)', async () => {
    const viewer = await loginTo(WS, 'viewer-types');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'V2', subject: viewer.userId, roles: ['viewer'] });
    const r = await viewer.post(`${BASE}/types`, { name: `t_${n++}`, fields: [{ key: 'title', label: 'Title', type: 'string' }] });
    expectMissingScope(r, 'host:members:manage', `a viewer created an entity TYPE: ${JSON.stringify(r.body)}`);
  });

  it('a viewer is REFUSED at the entity-write door (contract: workspace:write → 403)', async () => {
    // The author needs a REAL admin member row. Before ADR 0731 any session caller
    // resolved to tenant-owner, so a memberless "owner" passed — and a control that
    // passes for the wrong reason cannot detect the fix OVER-blocking.
    const owner = await loginTo(WS, 'owner-w');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'Owner', subject: owner.userId, roles: ['admin'] });
    const typeName = `w_${n++}`;
    const made = await owner.post(`${BASE}/types`, { name: typeName, fields: [{ key: 'title', label: 'Title', type: 'string' }] });
    expect([200, 201], `owner must be able to author the type: ${JSON.stringify(made.body)}`).toContain(made.status);
    const viewer = await loginTo(WS, 'viewer-rows');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'V3', subject: viewer.userId, roles: ['viewer'] });
    const r = await viewer.post(`${BASE}/types/${typeName}/entities`, { values: { title: 'x' } });
    expectMissingScope(r, 'workspace:write', `a viewer wrote an entity row: ${JSON.stringify(r.body)}`);
  });
});

// ADR 1367 D3 / ADR 1211 D5.1: a live record shows its pictures to everyone. Sabotage: drop
// `mayShowPicture` from any of the five writers, or the org rule from `subjectReadsAsset`.
describe('a record shows only a picture its writer can open', () => {
  it('refuses another organisation\'s picture on create, save, import and in a run, and keeps what is there', async () => {
    const admin = await loginTo(WS, 'pic-admin');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'PA', subject: admin.userId, roles: ['admin'] });
    const editor = await loginTo(WS, 'pic-editor');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'PE', subject: editor.userId, roles: ['editor'] });
    const other = (await createOrg({ tenantId: WS, createdBy: admin.userId, name: `Pics_${n++}` })).orgId;
    const picture = async (orgId: string, ownerSubject?: { kind: 'project'; id: string }): Promise<string> => (await storeMediaAsset(WS, { owner: { orgId, ...(ownerSubject ? { ownerSubject } : {}) }, contentBase64: 'AAAA', contentType: 'image/png' })).token;
    const [theirs, ours] = [await picture(other), await picture(WS)];
    const type = `${BASE}/types/pic_${n}`;
    const made = await admin.post(`${BASE}/types`, { name: `pic_${n}`, fields: [{ key: 'title', label: 'Title', type: 'string' }, { key: 'photo', label: 'Photo', type: 'media' }] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const refused = (r: { status: number; body: Body | undefined }, what: string): void => expect([r.status, r.body?.message], what).toEqual([404, 'Media asset not found.']);
    refused(await editor.post(`${type}/entities`, { values: { title: 'x', photo: theirs } }), 'create');
    expect((await editor.post(`${type}/entities`, { entityId: 'mine', values: { title: 'x', photo: ours } })).status).toBe(201);
    refused(await editor.patch(`${type}/entities/mine`, { values: { photo: theirs } }), 'save');
    const imported = await editor.post(`${type}/import`, { ndjson: JSON.stringify({ values: { title: 'x', photo: theirs } }) });
    expect(imported.body).toMatchObject({ created: 0, errors: [{ line: 1, message: 'Media asset not found.' }] });
    const run = buildEntitiesSurface({ tenantId: WS, runId: 'r1', actingUserId: editor.userId } as BundleScope);
    const typeName = type.split('/').pop();
    await expect(run.create!({ typeName, values: { title: 'x', photo: theirs } })).rejects.toThrow('Media asset not found.');
    await expect(run.update!({ typeName, entityId: 'mine', values: { photo: theirs } })).rejects.toThrow('Media asset not found.');
    // A run nobody started: whoever set up its trigger limits the organization and opens no private project.
    const inRun = (who: Partial<BundleScope>, photo: string): Promise<unknown> => buildEntitiesSurface({ tenantId: WS, runId: 'r2', ...who } as BundleScope).create!({ typeName, values: { title: 'x', photo } });
    const hidden = (await createProject(WS, WS, { name: `Hidden_${n}` }, admin.userId)).id;
    await setProjectVisibility(WS, hidden, 'private');
    const secret = await picture(WS, { kind: 'project', id: hidden });
    for (const [who, photo] of [[{}, theirs], [{}, secret], [{ orgScopeSubject: editor.userId }, theirs], [{ orgScopeSubject: admin.userId }, secret]] as const) {
      await expect(inRun(who, photo), JSON.stringify(who)).rejects.toThrow('Media asset not found.');
    }
    for (const [who, photo] of [[{}, ours], [{ orgScopeSubject: admin.userId }, theirs], [{ actingUserId: admin.userId }, secret]] as const) await inRun(who, photo);
    // Someone who can open it may show it, and a later save by someone else keeps it.
    expect((await admin.patch(`${type}/entities/mine`, { values: { photo: theirs } })).status).toBe(200);
    expect((await editor.patch(`${type}/entities/mine`, { values: { title: 'y', photo: theirs } })).status).toBe(200);
  });
});

describe('ADR 0731 — the gate still has an EXIT, and resolves the TENANT-LEVEL union', () => {
  it('an admin member passes BOTH doors (a gate with no exit would be a worse defect)', async () => {
    const admin = await loginTo(WS, 'admin-exit');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'A', subject: admin.userId, roles: ['admin'] });
    const typeName = `e_${n++}`;
    const made = await admin.post(`${BASE}/types`, { name: typeName, fields: [{ key: 'title', label: 'Title', type: 'string' }] });
    expect([200, 201], `admin refused the type door: ${JSON.stringify(made.body)}`).toContain(made.status);
    const row = await admin.post(`${BASE}/types/${typeName}/entities`, { values: { title: 'ok' } });
    expect([200, 201], `admin refused the row door: ${JSON.stringify(row.body)}`).toContain(row.status);
  });

  it('a MULTI-ORG subject resolves deterministically: in a shared workspace, the ROOT membership (ADR 0815 D1b)', async () => {
    // This is the leg that distinguishes the resolvers. `resolveEffectiveAccess
    // ({ subject })` used to be org-scoped FIRST-MATCH: viewer-in-A / admin-in-B
    // resolved to whichever row the store returned first — a coin flip.
    //
    // CORRECTED by ADR 0815 D1b. This leg used to assert that the sub-org ADMIN
    // row conferred `host:members:manage` over the whole workspace. That WAS the
    // sub-org door: any member could mint a sub-org, own it, and manage the
    // workspace. In a `ws:` workspace tenant-wide authority is now the root row's,
    // deterministically, and a sub-org role is authority inside that sub-org.
    const user = await loginTo(WS, 'multi-org');
    // A non-owner cannot create an org inside the workspace over HTTP any more
    // (ADR 0815 D1a), so org B is minted directly — this leg is about the resolver.
    const orgB = (await createOrg({ tenantId: WS, createdBy: 'oidc:ent-founder', name: `B_${n++}` })).orgId;
    expect(typeof orgB, 'a second org must exist or this leg is vacuous').toBe('string');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'LowInA', subject: user.userId, roles: ['viewer'] });
    await createMember({ orgId: orgB, tenantId: WS, displayName: 'HighInB', subject: user.userId, roles: ['admin'] });
    const union = await resolveSubjectScopesUnion(WS, user.userId);
    expect(union.basis).toBe('member');
    expect(union.scopes, 'the root viewer row is what counts').toContain('workspace:read');
    expect(union.scopes, 'a sub-org role must not confer workspace management').not.toContain('host:members:manage');
    expect(union.scopes, 'nor workspace-wide protocol writes').not.toContain('workspace:write');
    expect((await resolveEffectiveAccess(WS, { subject: user.userId })).roles, 'no-org resolution is the root row, not first-match').toEqual(['viewer']);
    // ...and the door agrees, deterministically: refused, while a ROOT admin is admitted.
    const refused = await user.post(`${BASE}/types`, { name: `m_${n++}`, fields: [{ key: 'title', label: 'Title', type: 'string' }] });
    expectMissingScope(refused, 'host:members:manage', `sub-org admin created a type: ${JSON.stringify(refused.body)}`);
    const rootAdmin = await loginTo(WS, 'root-admin-mo');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'RA', subject: rootAdmin.userId, roles: ['admin'] });
    const made = await rootAdmin.post(`${BASE}/types`, { name: `mo_${n++}`, fields: [{ key: 'title', label: 'Title', type: 'string' }] });
    expect([200, 201], `root admin refused the type door: ${JSON.stringify(made.body)}`).toContain(made.status);
  });
});

describe('ADR 0731 D4 — ENVIRONMENTS is the same defect in the same shape', () => {
  const ENV = '/host/openwop-app/environments';

  it('a viewer is REFUSED at the environment-create door (contract: host:members:manage → 403)', async () => {
    const viewer = await loginTo(WS, 'viewer-env');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'VE', subject: viewer.userId, roles: ['viewer'] });
    const r = await viewer.post(ENV, { name: `env_${n++}` });
    expectMissingScope(r, 'host:members:manage', `a viewer created an environment: ${JSON.stringify(r.body)}`);
  });

  it('...and an admin member still passes it (the exit)', async () => {
    const admin = await loginTo(WS, 'admin-env');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'AE', subject: admin.userId, roles: ['admin'] });
    const r = await admin.post(ENV, { name: `env_${n++}` });
    expect([200, 201], `admin refused the environment door: ${JSON.stringify(r.body)}`).toContain(r.status);
  });
});

describe('ADR 0731 D5 — the CLASS ratchet: a route helper must not resolve authz without a caller', () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const routeHelpers = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '__tests__') walk(full); }
        else if (e.name.endsWith('.ts')) out.push(full);
      }
    };
    walk(join(SRC, 'features'));
    walk(join(SRC, 'routes'));
    return out;
  };

  const offenders = (files: string[]): string[] => files.filter((f) => {
    const code = stripComments(readFileSync(f, 'utf8'));
    return /resolveEffectiveAccess\(\s*[A-Za-z_$][\w$.]*\s*,\s*\{\s*\}\s*\)/.test(code);
  }).map((f) => f.slice(SRC.length + 1));

  it('no feature/route file resolves authz with a literal empty options object', () => {
    const files = routeHelpers();
    expect(files.length, 'the walk must find files or this leg is vacuous').toBeGreaterThan(50);
    expect(offenders(files)).toEqual([]);
  });

  it('the ternary form that caused ADR 0731 is gone from BOTH instances', () => {
    for (const rel of ['features/entities/routes.ts', 'features/environments/routes.ts']) {
      const code = readFileSync(join(SRC, rel), 'utf8');
      expect(code, `${rel} must not resolve authz with {} again`).not.toMatch(/actingMember \? \{ memberId: actingMember\.trim\(\) \} : \{\}/);
      expect(code, `${rel} must resolve the session caller`).toMatch(/resolveTenantLevelScopes\(tenantId, subject\)/);
    }
  });

  it('control: the detector FIRES on a planted instance (so the empty list is a measurement)', () => {
    const planted = 'const a = await resolveEffectiveAccess(tenantId, {});';
    expect(/resolveEffectiveAccess\(\s*[A-Za-z_$][\w$.]*\s*,\s*\{\s*\}\s*\)/.test(planted)).toBe(true);
    // ...and the deliberate env-key site (no second argument at all) is NOT matched.
    expect(/resolveEffectiveAccess\(\s*[A-Za-z_$][\w$.]*\s*,\s*\{\s*\}\s*\)/.test('await resolveEffectiveAccess(tenantId)')).toBe(false);
  });
});

describe('ADR 0731 D6 — the single-principal sandbox keeps its exit (ADR 0372)', () => {
  it('an anon tenant and `default` are their OWN owner with no member row; a personal one is its person\'s', async () => {
    expect((await resolveTenantLevelScopes('user:personal-1', 'nobody-in-particular')).basis).toBe('none');
    expect((await resolveTenantLevelScopes('user:personal-1', 'user:personal-1')).scopes).toContain('host:members:manage');
    for (const t of ['anon:sandbox-1', 'default']) {
      const r = await resolveTenantLevelScopes(t, 'nobody-in-particular');
      expect(r.basis, `${t} must stay self-owned`).toBe('tenant-owner');
      expect(r.scopes, t).toContain('host:members:manage');
    }
  });

  it('a SHARED ws: workspace with no member row FAILS CLOSED (the escalation being fixed)', async () => {
    const r = await resolveTenantLevelScopes(WS, 'not-a-member-of-this-workspace');
    expect(r.basis).toBe('none');
    expect(r.scopes).toEqual([]);
  });

  it('...and a real member of that shared workspace still resolves their own scopes', async () => {
    const u = await loginTo(WS, 'member-exit');
    await createMember({ orgId: WS, tenantId: WS, displayName: 'ME', subject: u.userId, roles: ['viewer'] });
    const r = await resolveTenantLevelScopes(WS, u.userId);
    expect(r.basis).toBe('member');
    expect(r.scopes).toContain('workspace:read');
    expect(r.scopes).not.toContain('host:members:manage');
  });
});
