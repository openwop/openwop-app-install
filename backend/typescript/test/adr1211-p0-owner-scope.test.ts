/**
 * ADR 1211 P0 — the session arm of `GET /host/openwop-app/assets/:token` checks the
 * org and project stamped on the byte row, behind `OPENWOP_ASSET_SCOPE`.
 *
 * Through the real HTTP boundary (`createApp` + listen + signed session cookies), in
 * ONE membership-rooted workspace with client orgs A and B and a PRIVATE project P in
 * A. Readers: `a` (A, not in P), `p` (A, member of P), `b` (B), `admin` (a workspace
 * admin, `host:members:manage`), `adminA` (an admin of org A, P's org). Rows are written with `storeMediaAsset` owners.
 *
 * Covered:
 *  - under ACCESS=enforce, SCOPE=enforce: who reads an A-row, a P-row, a root row, a
 *    `system:` row and an unscoped row (counted); a refusal equals the unknown-token
 *    404 (status, body, headers); a public grant still admits `b`; a valid signature
 *    admits with no session;
 *  - the D3 matrix, all six cells, including `report` serving byte for byte as `off`
 *    and logging exactly one `asset_access_scope_would_deny` with the right reason,
 *    and no such line when the public arm admits;
 *  - fail closed: a throwing org lookup, a throwing project resolver, and a missing
 *    (`null`) project resolver each give 404 under enforce;
 *  - F4 (DeckTalk review): an in-process read (`resolveMediaAsset`, the hosted
 *    render's path) is NOT gated — only the serve route decides.
 *
 * Sabotage witnesses are recorded in the P0 PR body.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The org step's lookup (`resolveEffectiveAccess`) made to throw on demand, to pin
// the fail-closed rule. Every other caller sees the real function.
const fault = vi.hoisted(() => ({ orgLookupThrows: false }));
vi.mock('../src/host/accessControlService.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/host/accessControlService.js')>();
  return {
    ...real,
    resolveEffectiveAccess: (...args: Parameters<typeof real.resolveEffectiveAccess>) => {
      if (fault.orgLookupThrows) return Promise.reject(new Error('member store unavailable'));
      return real.resolveEffectiveAccess(...args);
    },
  };
});

import { createApp } from '../src/index.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createWorkspace, createMember, createOrg, isMembershipRootedWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { resolveMediaAsset, storeMediaAsset, type MediaOwner } from '../src/host/inMemorySurfaces.js';
import { grantPublicAsset, resetUnscopedReadCounters, unscopedReadsPending } from '../src/host/assetAccess.js';
import { signedAssetUrl } from '../src/host/assetSigning.js';
import { addProjectMember, createProject, resolveProjectAccess, setProjectVisibility } from '../src/features/projects/projectsService.js';
import { registerSubjectAccessResolver } from '../src/host/subjectAccess.js';
import { invalidatePrivateProjects } from '../src/host/runProjectAccess.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
let BASE = '';
let server: http.Server;
let ws = '';
let orgA = '';
let orgB = '';
let projectP = '';
const cookie = { a: '', p: '', b: '', admin: '', adminA: '' };
const userId = { a: '', p: '', b: '', admin: '', adminA: '' };

const now = (): number => Math.floor(Date.now() / 1000);
const cookieFor = (userId: string, personal: string): string =>
  `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: ws, tier: 'user', userId, personalTenant: personal, iat: now(), exp: now() + COOKIE_TTL_SECONDS })}`;

interface Read { status: number; body: string; cache: string | null; type: string | null }
const read = async (pathOrToken: string, c?: string): Promise<Read> => {
  const url = pathOrToken.startsWith('/') ? `${BASE}${pathOrToken}` : `${BASE}/host/openwop-app/assets/${pathOrToken}`;
  const res = await fetch(url, c ? { headers: { cookie: c } } : {});
  return { status: res.status, body: await res.text(), cache: res.headers.get('cache-control'), type: res.headers.get('content-type') };
};
const status = async (token: string, c?: string): Promise<number> => (await read(token, c)).status;
const store = async (owner: MediaOwner): Promise<string> => (await storeMediaAsset(ws, { contentBase64: PNG, contentType: 'image/png', owner })).token;
/** A row written before ADR 1211 (no stamp). The cast stands in for a pre-ADR writer. */
const storeUnscoped = async (): Promise<string> => (await storeMediaAsset(ws, { contentBase64: PNG, contentType: 'image/png', owner: undefined as unknown as MediaOwner })).token;
const P = (): MediaOwner => ({ orgId: orgA, ownerSubject: { kind: 'project', id: projectP } });
const setModes = (access: 'off' | 'report' | 'enforce', scope: 'off' | 'report' | 'enforce'): void => {
  process.env.OPENWOP_ASSET_ACCESS = access;
  process.env.OPENWOP_ASSET_SCOPE = scope;
};

/** Log lines written while `fn` runs, as parsed JSON. */
async function captureLogs<T>(fn: () => Promise<T>): Promise<{ result: T; lines: Array<Record<string, unknown>> }> {
  const lines: Array<Record<string, unknown>> = [];
  const grab = (chunk: unknown): void => {
    for (const l of String(chunk).split('\n')) {
      if (!l.trim().startsWith('{')) continue;
      try { lines.push(JSON.parse(l) as Record<string, unknown>); } catch { /* not a log line */ }
    }
  };
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { grab(c); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { grab(c); return true; });
  try { return { result: await fn(), lines }; } finally { out.mockRestore(); err.mockRestore(); }
}
const named = (lines: Array<Record<string, unknown>>, msg: string): Array<Record<string, unknown>> => lines.filter((l) => l.msg === msg);

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });

  const owner = await upsertFromPrincipal({ tenantId: 'seed', principalId: 'oidc:adr1211-owner', source: 'oidc' });
  ws = (await createWorkspace({ name: 'Agency 1211', ownerSubject: owner.userId })).tenantId;
  orgA = (await createOrg({ tenantId: ws, createdBy: owner.userId, name: 'Client A' })).orgId;
  orgB = (await createOrg({ tenantId: ws, createdBy: owner.userId, name: 'Client B' })).orgId;
  const seat = async (name: string, orgs: Array<[string, string]>): Promise<string> => {
    const u = await upsertFromPrincipal({ tenantId: ws, principalId: `oidc:adr1211-${name}`, source: 'oidc' });
    await createMember({ tenantId: ws, orgId: ws, subject: u.userId, displayName: name, roles: [name === 'admin' ? 'admin' : 'viewer'] });
    for (const [orgId, role] of orgs) await createMember({ tenantId: ws, orgId, subject: u.userId, displayName: name, roles: [role] });
    cookie[name as keyof typeof cookie] = cookieFor(u.userId, `ws:home-adr1211-${name}`);
    userId[name as keyof typeof userId] = u.userId;
    return u.userId;
  };
  await seat('a', [[orgA, 'editor']]);
  const pUser = await seat('p', [[orgA, 'viewer']]);
  await seat('b', [[orgB, 'editor']]);
  await seat('admin', []);
  await seat('adminA', [[orgA, 'admin']]);
  const project = await createProject(ws, orgA, { name: 'Private launch' }, owner.userId);
  projectP = project.id;
  await addProjectMember(ws, projectP, `user:${pUser}`, 'observer');
  await setProjectVisibility(ws, projectP, 'private');
  invalidatePrivateProjects(ws);
});
beforeEach(() => { resetUnscopedReadCounters(); });
afterEach(() => {
  delete process.env.OPENWOP_ASSET_ACCESS;
  delete process.env.OPENWOP_ASSET_SCOPE;
  fault.orgLookupThrows = false;
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 1211 P0 — the fixture is what the ADR describes', () => {
  it('one membership-rooted workspace; P is private and admits p, not a', async () => {
    expect(isMembershipRootedWorkspace(ws)).toBe(true);
    // The project rule the asset check reuses (not a new predicate).
    expect(await resolveProjectAccess(ws, projectP, userId.a)).toBe('none');
    expect(await resolveProjectAccess(ws, projectP, userId.p)).not.toBe('none');
    expect(await resolveProjectAccess(ws, projectP, userId.b)).toBe('none');
  });
});

describe('ADR 1211 P0 — ACCESS=enforce, SCOPE=enforce: the session arm checks org and project', () => {
  beforeEach(() => setModes('enforce', 'enforce'));

  it('an A-row reads for a, p and admin; 404 for b', async () => {
    const t = await store({ orgId: orgA });
    expect(await status(t, cookie.a)).toBe(200);
    expect(await status(t, cookie.p)).toBe(200);
    expect(await status(t, cookie.admin)).toBe(200);
    expect(await status(t, cookie.b)).toBe(404);
  });

  it('a P-row reads for p and for P\'s org admin; 404 for a and b; the workspace admin gets what the project rule gives', async () => {
    const t = await store(P());
    expect(await status(t, cookie.p)).toBe(200);
    expect(await status(t, cookie.adminA)).toBe(200);
    // D2 rule 4 has no admin exit of its own: the asset answer is the project's
    // answer. A workspace admin with no seat in A is not P's org admin (ADR 1118).
    const viaProject = (await resolveProjectAccess(ws, projectP, userId.admin)) !== 'none';
    expect(await status(t, cookie.admin)).toBe(viaProject ? 200 : 404);
    expect(await status(t, cookie.a)).toBe(404);
    expect(await status(t, cookie.b)).toBe(404);
  });

  it('a root row and a system: row read for every member', async () => {
    const root = await store({ orgId: ws });
    const sys = await store({ orgId: null, why: 'system:test-seam' });
    for (const c of [cookie.a, cookie.p, cookie.b, cookie.admin]) {
      expect(await status(root, c)).toBe(200);
      expect(await status(sys, c)).toBe(200);
    }
  });

  it('an unscoped (pre-ADR) row reads for every member, and each read is counted', async () => {
    const t = await storeUnscoped();
    const { lines } = await captureLogs(async () => {
      for (const c of [cookie.a, cookie.p, cookie.b, cookie.admin]) expect(await status(t, c)).toBe(200);
    });
    // The first read of the window flushes at once; the other three wait for the next flush.
    const flushed = named(lines, 'asset_access_scope_unscoped');
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toMatchObject({ tenantId: ws, reads: 1 });
    expect(unscopedReadsPending(ws)).toBe(3);
    // A system: row is deliberate, not unscoped: it is not counted.
    const sys = await store({ orgId: null, why: 'system:test-seam' });
    expect(await status(sys, cookie.a)).toBe(200);
    expect(unscopedReadsPending(ws)).toBe(3);
  });

  it('a refusal is the unknown-token 404: same status, body and headers', async () => {
    const t = await store(P());
    const refused = await read(t, cookie.a);
    const unknown = await read(randomBytes(32).toString('base64url'), cookie.a);
    expect(refused).toEqual(unknown);
    expect(refused.status).toBe(404);
    expect(refused.cache).toBe('no-store');
  });

  it('a public grant still admits b (and no session at all); a valid signature admits with no session', async () => {
    const pub = await store(P());
    await grantPublicAsset(ws, pub, 'cms-page:adr1211');
    expect(await status(pub, cookie.b)).toBe(200);
    expect(await status(pub)).toBe(200);
    const signed = await store(P());
    expect(await status(signed)).toBe(404);
    const r = await read(signedAssetUrl(signed, 60));
    expect(r.status).toBe(200);
    expect(r.cache).toMatch(/^private, max-age=/);
  });
});

describe('ADR 1211 P0 — the D3 matrix (b reads an A-row: the owner scope fails on org)', () => {
  const run = async (access: 'off' | 'report' | 'enforce', scope: 'off' | 'report' | 'enforce', token: string): Promise<{ r: Read; lines: Array<Record<string, unknown>> }> => {
    setModes(access, scope);
    const { result, lines } = await captureLogs(() => read(token, cookie.b));
    return { r: result, lines };
  };

  it('off/enforce: served, nothing evaluated', async () => {
    const t = await store({ orgId: orgA });
    const { r, lines } = await run('off', 'enforce', t);
    expect(r.status).toBe(200);
    expect(named(lines, 'asset_access_scope_would_deny')).toHaveLength(0);
    expect(named(lines, 'asset_access_would_deny')).toHaveLength(0);
  });

  it('report/off: served, the owner scope is not evaluated', async () => {
    const t = await store({ orgId: orgA });
    const { r, lines } = await run('report', 'off', t);
    expect(r.status).toBe(200);
    expect(named(lines, 'asset_access_scope_would_deny')).toHaveLength(0);
    expect(named(lines, 'asset_access_would_deny')).toHaveLength(0);
  });

  it('report/report: served byte for byte as off, one scope would-deny line with reason org', async () => {
    const t = await store({ orgId: orgA });
    const off = await run('off', 'off', t);
    const { r, lines } = await run('report', 'report', t);
    expect(r.status).toBe(200);
    expect(r.body).toBe(off.r.body);
    expect(r.type).toBe(off.r.type);
    const deny = named(lines, 'asset_access_scope_would_deny');
    expect(deny).toHaveLength(1);
    expect(deny[0]).toMatchObject({ tenantId: ws, scopeFailedOn: 'org', scopedBy: 'write' });
    expect(JSON.stringify(deny[0])).not.toContain(t); // never the token
    expect(named(lines, 'asset_access_would_deny')).toHaveLength(0);
  });

  it('report/report on a P-row read by a: reason subject', async () => {
    const t = await store(P());
    setModes('report', 'report');
    const { result, lines } = await captureLogs(() => read(t, cookie.a));
    expect(result.status).toBe(200);
    expect(named(lines, 'asset_access_scope_would_deny').map((l) => l.scopeFailedOn)).toEqual(['subject']);
  });

  it('report/report: no scope line when the public arm would admit', async () => {
    const t = await store({ orgId: orgA });
    await grantPublicAsset(ws, t, 'cms-page:adr1211-matrix');
    const { r, lines } = await run('report', 'report', t);
    expect(r.status).toBe(200);
    expect(named(lines, 'asset_access_scope_would_deny')).toHaveLength(0);
  });

  it('report/enforce: the session arm fails, the outer report logs the ordinary would-deny and serves', async () => {
    const t = await store({ orgId: orgA });
    const { r, lines } = await run('report', 'enforce', t);
    expect(r.status).toBe(200);
    expect(named(lines, 'asset_access_would_deny')).toHaveLength(1);
    expect(named(lines, 'asset_access_scope_would_deny')).toHaveLength(0);
  });

  it('enforce/report: served, one scope would-deny line', async () => {
    const t = await store({ orgId: orgA });
    const { r, lines } = await run('enforce', 'report', t);
    expect(r.status).toBe(200);
    expect(named(lines, 'asset_access_scope_would_deny')).toHaveLength(1);
    expect(named(lines, 'asset_access_would_deny')).toHaveLength(0);
  });

  it('enforce/enforce: the uniform 404', async () => {
    const t = await store({ orgId: orgA });
    const { r } = await run('enforce', 'enforce', t);
    expect(r.status).toBe(404);
  });
});

describe('ADR 1211 P0 — lookups fail closed under enforce', () => {
  beforeEach(() => setModes('enforce', 'enforce'));

  it('a throwing org lookup gives 404 to a reader who would otherwise pass', async () => {
    const t = await store({ orgId: orgA });
    expect(await status(t, cookie.a)).toBe(200);
    fault.orgLookupThrows = true;
    const { result, lines } = await captureLogs(() => status(t, cookie.a));
    expect(result).toBe(404);
    expect(named(lines, 'asset_scope_lookup_failed')[0]).toMatchObject({ tenantId: ws, step: 'org' });
  });

  it('a throwing project resolver gives 404; a missing (null) one gives 404 too', async () => {
    const t = await store(P());
    expect(await status(t, cookie.p)).toBe(200);
    const real = (tenantId: string, subject: { id: string }, caller: string | undefined) => resolveProjectAccess(tenantId, subject.id, caller);
    try {
      registerSubjectAccessResolver('project', async () => { throw new Error('projects store unavailable'); });
      const { result, lines } = await captureLogs(() => status(t, cookie.p));
      expect(result).toBe(404);
      expect(named(lines, 'asset_scope_lookup_failed')[0]).toMatchObject({ tenantId: ws, step: 'subject' });
      registerSubjectAccessResolver('project', async () => null);
      expect(await status(t, cookie.p)).toBe(404);
    } finally {
      registerSubjectAccessResolver('project', real);
    }
    expect(await status(t, cookie.p)).toBe(200);
  });
});

describe('ADR 1211 P0 (DeckTalk F4) — only the serve route decides', () => {
  it('an in-process read of a P-row (the hosted-render path) is not gated by the switches', async () => {
    setModes('enforce', 'enforce');
    const t = await store(P());
    expect(await status(t, cookie.b)).toBe(404); // the HTTP door refuses b
    const entry = await resolveMediaAsset(t); // the in-process read a render job makes
    expect(entry?.contentBase64).toBe(PNG);
    expect(entry).toMatchObject({ tenantId: ws, orgId: orgA, ownerSubject: { kind: 'project', id: projectP }, scopedBy: 'write' });
  });
});
