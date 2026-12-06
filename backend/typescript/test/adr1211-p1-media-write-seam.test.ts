/**
 * ADR 1211 P1 — the adopter write seam (D5) and library read filtering, through the
 * real HTTP boundary, in the P0 fixture: one membership-rooted workspace, client orgs
 * A and B, a PRIVATE project P in A. `a` (A editor, not in P), `p` (A editor, member
 * of P), `b` (B editor), `admin` (workspace admin). Both switches at `enforce` where a
 * serve read is asserted.
 *
 * Covered:
 *  - library create with `ownerSubject` (201, byte row stamped {A, P}); P through org
 *    B's path (404); a `user` kind (400); a caller without write on P (404); bulk;
 *  - the dedup rule: identical bytes under a different owner make a new asset;
 *  - PATCH by `p` re-stamps the byte row (then `a` gets 404 on the URL) and clearing
 *    restores `a`; PATCH from a deleted project succeeds;
 *  - library list, get, select and `openwop:media.list` as `a` omit the P asset; as
 *    `p` they include it;
 *  - `/media/upload`: `orgId: B` as `a` (404, quota unchanged); `ownerSubject: P` as
 *    `p` (201, stamped, `orgId` derived); nothing (stamped root);
 *  - the node surface copy (D5.3, as corrected): an unstamped scratch token copied
 *    into A takes A; a token stamped for B is 404; a P-stamped token keeps P.
 *
 * Sabotage witnesses are recorded in the P1 PR body.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createWorkspace, createMember, createOrg } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { resolveMediaAsset, storeMediaAsset, type MediaOwner } from '../src/host/inMemorySurfaces.js';
import { addProjectMember, createProject, deleteProject, setProjectVisibility } from '../src/features/projects/projectsService.js';
import { invalidatePrivateProjects } from '../src/host/runProjectAccess.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { MEDIA_LIST_TOOL_ID } from '../src/features/media/agentTools.js';
import { buildMediaSurface } from '../src/features/media/surface.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import type { BundleScope } from '../src/host/inMemorySurfaces.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** A distinct valid PNG per call (a tEXt-free trailing byte after IEND is still a PNG to the sniffer). */
let pngN = 0;
const uniquePng = (): string => Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from([pngN++ % 256, (pngN >> 8) % 256])]).toString('base64');

let BASE = '';
let server: http.Server;
let ws = '';
let orgA = '';
let orgB = '';
let projectP = '';
const cookie = { a: '', p: '', b: '', admin: '' };
const userId = { a: '', p: '', b: '', admin: '' };

const now = (): number => Math.floor(Date.now() / 1000);
const cookieFor = (uid: string, personal: string): string =>
  `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: ws, tier: 'user', userId: uid, personalTenant: personal, iat: now(), exp: now() + COOKIE_TTL_SECONDS })}`;

interface Res<T = Record<string, unknown>> { status: number; body: T }
async function call<T = Record<string, unknown>>(c: string, method: string, path: string, body?: unknown): Promise<Res<T>> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', cookie: c }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = res.status === 204 ? '' : await res.text();
  let out: unknown;
  try { out = text ? JSON.parse(text) : undefined; } catch { out = text; }
  return { status: res.status, body: out as T };
}
const M = (orgId: string): string => `/host/openwop-app/media/orgs/${encodeURIComponent(orgId)}`;
const serveStatus = async (token: string, c: string): Promise<number> => (await fetch(`${BASE}/host/openwop-app/assets/${token}`, { headers: { cookie: c } })).status;
const Pown = (): { kind: 'project'; id: string } => ({ kind: 'project', id: projectP });

interface View { assetId: string; serveToken: string; orgId: string; ownerSubject?: { kind: string; id: string }; deduplicated?: boolean }
const createIn = async (c: string, orgId: string, extra: Record<string, unknown> = {}, content = uniquePng()): Promise<Res<View>> =>
  call<View>(c, 'POST', `${M(orgId)}/assets`, { contentBase64: content, contentType: 'image/png', name: 'x.png', ...extra });

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });

  const owner = await upsertFromPrincipal({ tenantId: 'seed', principalId: 'oidc:adr1211p1-owner', source: 'oidc' });
  ws = (await createWorkspace({ name: 'Agency 1211 P1', ownerSubject: owner.userId })).tenantId;
  orgA = (await createOrg({ tenantId: ws, createdBy: owner.userId, name: 'Client A' })).orgId;
  orgB = (await createOrg({ tenantId: ws, createdBy: owner.userId, name: 'Client B' })).orgId;
  const seat = async (name: keyof typeof cookie, orgs: Array<[string, string]>): Promise<void> => {
    const u = await upsertFromPrincipal({ tenantId: ws, principalId: `oidc:adr1211p1-${name}`, source: 'oidc' });
    await createMember({ tenantId: ws, orgId: ws, subject: u.userId, displayName: name, roles: [name === 'admin' ? 'admin' : 'viewer'] });
    for (const [orgId, role] of orgs) await createMember({ tenantId: ws, orgId, subject: u.userId, displayName: name, roles: [role] });
    cookie[name] = cookieFor(u.userId, `ws:home-adr1211p1-${name}`);
    userId[name] = u.userId;
  };
  await seat('a', [[orgA, 'editor']]);
  await seat('p', [[orgA, 'editor']]);
  await seat('b', [[orgB, 'editor']]);
  await seat('admin', []);
  projectP = (await createProject(ws, orgA, { name: 'Private launch' }, owner.userId)).id;
  await addProjectMember(ws, projectP, `user:${userId.p}`, 'observer');
  await setProjectVisibility(ws, projectP, 'private');
  invalidatePrivateProjects(ws);
});
afterEach(() => {
  delete process.env.OPENWOP_ASSET_ACCESS;
  delete process.env.OPENWOP_ASSET_SCOPE;
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
const enforce = (): void => { process.env.OPENWOP_ASSET_ACCESS = 'enforce'; process.env.OPENWOP_ASSET_SCOPE = 'enforce'; };

describe('ADR 1211 P1 — library create with ownerSubject (D5.1)', () => {
  it('p creates a P asset in A: 201, ownerSubject echoed, byte row stamped {A, P}', async () => {
    const r = await createIn(cookie.p, orgA, { ownerSubject: Pown() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.ownerSubject).toEqual(Pown());
    expect(await resolveMediaAsset(r.body.serveToken)).toMatchObject({ orgId: orgA, ownerSubject: Pown(), scopedBy: 'write' });
  });

  it('P through org B’s path is 404; a user kind is 400; a caller without write on P is 404', async () => {
    expect((await createIn(cookie.b, orgB, { ownerSubject: Pown() })).status).toBe(404);
    expect((await createIn(cookie.p, orgA, { ownerSubject: { kind: 'user', id: userId.p } })).status).toBe(400);
    const noWrite = await createIn(cookie.a, orgA, { ownerSubject: Pown() });
    expect(noWrite.status).toBe(404);
    expect(noWrite.body).toMatchObject({ message: 'Owning project not found in this organization.' });
  });

  it('bulk: one top-level ownerSubject stamps every item', async () => {
    const r = await call<{ results: Array<{ status: string; asset: View }> }>(cookie.p, 'POST', `${M(orgA)}/assets/bulk`, {
      ownerSubject: Pown(),
      items: [{ contentBase64: uniquePng(), contentType: 'image/png', name: 'one.png' }, { contentBase64: uniquePng(), contentType: 'image/png', name: 'two.png' }],
    });
    expect(r.status).toBe(207);
    expect(r.body.results.map((x) => x.status)).toEqual(['created', 'created']);
    for (const x of r.body.results) expect(await resolveMediaAsset(x.asset.serveToken)).toMatchObject({ orgId: orgA, ownerSubject: Pown() });
    // A bulk naming a project the caller cannot write refuses the whole call.
    expect((await call(cookie.a, 'POST', `${M(orgA)}/assets/bulk`, { ownerSubject: Pown(), items: [{ contentBase64: uniquePng(), contentType: 'image/png', name: 'x.png' }] })).status).toBe(404);
  });

  it('dedup: identical bytes under a different owner make a new asset, not a merge', async () => {
    const bytes = uniquePng();
    const plain = await createIn(cookie.p, orgA, {}, bytes);
    expect(plain.status).toBe(201);
    const owned = await createIn(cookie.p, orgA, { ownerSubject: Pown() }, bytes);
    expect(owned.status).toBe(201);
    expect(owned.body.assetId).not.toBe(plain.body.assetId);
    expect(owned.body.ownerSubject).toEqual(Pown());
    // Same bytes, same owner: the existing row (200, deduplicated).
    const again = await createIn(cookie.p, orgA, { ownerSubject: Pown() }, bytes);
    expect(again.status).toBe(200);
    expect(again.body.assetId).toBe(owned.body.assetId);
  });
});

describe('ADR 1211 P1 — PATCH ownerSubject re-stamps the bytes (D5.1)', () => {
  it('p moves an A asset into P (a then gets 404 on the URL); clearing restores a', async () => {
    enforce();
    const r = await createIn(cookie.a, orgA);
    expect(r.status).toBe(201);
    expect(await serveStatus(r.body.serveToken, cookie.a)).toBe(200);
    const moved = await call<View>(cookie.p, 'PATCH', `${M(orgA)}/assets/${r.body.assetId}`, { ownerSubject: Pown() });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.ownerSubject).toEqual(Pown());
    expect(await resolveMediaAsset(r.body.serveToken)).toMatchObject({ orgId: orgA, ownerSubject: Pown() });
    expect(await serveStatus(r.body.serveToken, cookie.a)).toBe(404);
    expect(await serveStatus(r.body.serveToken, cookie.p)).toBe(200);
    // a cannot see it to PATCH it back.
    expect((await call(cookie.a, 'PATCH', `${M(orgA)}/assets/${r.body.assetId}`, { ownerSubject: null })).status).toBe(404);
    const cleared = await call<View>(cookie.p, 'PATCH', `${M(orgA)}/assets/${r.body.assetId}`, { ownerSubject: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.ownerSubject).toBeUndefined();
    expect((await resolveMediaAsset(r.body.serveToken))?.ownerSubject).toBeUndefined();
    expect(await serveStatus(r.body.serveToken, cookie.a)).toBe(200);
  });

  it('PATCH from a deleted project succeeds (recovery)', async () => {
    const gone = await createProject(ws, orgA, { name: 'Doomed' }, userId.p);
    const r = await createIn(cookie.p, orgA, { ownerSubject: { kind: 'project', id: gone.id } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await deleteProject(ws, gone.id);
    invalidatePrivateProjects(ws);
    const moved = await call<View>(cookie.p, 'PATCH', `${M(orgA)}/assets/${r.body.assetId}`, { ownerSubject: Pown() });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.ownerSubject).toEqual(Pown());
  });
});

describe('ADR 1211 P1 — library reads filter a private project’s assets (D5.1)', () => {
  it('list, page, get, select and openwop:media.list: a omits the P asset; p includes it', async () => {
    const r = await createIn(cookie.p, orgA, { ownerSubject: Pown() });
    const id = r.body.assetId;
    const ids = async (c: string, q = ''): Promise<string[]> => (await call<{ assets: View[] }>(c, 'GET', `${M(orgA)}/assets${q}`)).body.assets.map((x) => x.assetId);
    expect(await ids(cookie.p)).toContain(id);
    expect(await ids(cookie.a)).not.toContain(id);
    expect(await ids(cookie.p, '?limit=200')).toContain(id);
    expect(await ids(cookie.a, '?limit=200')).not.toContain(id);
    expect((await call(cookie.p, 'GET', `${M(orgA)}/assets/${id}`)).status).toBe(200);
    expect((await call(cookie.a, 'GET', `${M(orgA)}/assets/${id}`)).status).toBe(404);
    expect((await call(cookie.a, 'GET', `${M(orgA)}/assets/${id}/usage`)).status).toBe(404);
    expect((await call(cookie.a, 'GET', `${M(orgA)}/assets/${id}/provenance`)).status).toBe(404);
    expect((await call(cookie.a, 'DELETE', `${M(orgA)}/assets/${id}`)).status).toBe(404);
    const sel = async (c: string): Promise<string[]> => (await call<{ assets: Array<{ asset: View }> }>(c, 'POST', `${M(orgA)}/assets/select`, { limit: 20 })).body.assets.map((x) => x.asset.assetId);
    expect(await sel(cookie.p)).toContain(id);
    expect(await sel(cookie.a)).not.toContain(id);
    const tool = async (uid: string): Promise<string[]> => {
      const out = await createAgentToolProvider({ tenantId: ws, runId: 'run-adr1211-p1', actingUserId: uid }).executeTool({ name: MEDIA_LIST_TOOL_ID, input: { orgId: orgA, limit: 100 } });
      return (JSON.parse(out.content) as { assets: Array<{ assetId: string }> }).assets.map((x) => x.assetId);
    };
    expect(await tool(userId.p)).toContain(id);
    expect(await tool(userId.a)).not.toContain(id);
  });
});

describe('ADR 1211 P1 — /media/upload names an org and a project (D5.2)', () => {
  const upload = (c: string, extra: Record<string, unknown> = {}): Promise<Res<{ token: string; orgId?: string; ownerSubject?: unknown }>> =>
    call(c, 'POST', '/host/openwop-app/media/upload', { contentBase64: PNG, contentType: 'image/png', name: 'u.png', ...extra });
  const usage = async (): Promise<string | null> => {
    const rows = await hostExtStorage().kvList('hostext:media:upload-usage:');
    return rows.find((r) => r.key.endsWith(ws))?.value ?? null;
  };

  it('orgId B as a: 404, nothing stored, quota unchanged', async () => {
    process.env.OPENWOP_ASSET_SCOPE = 'report'; // refusal starts at report (review F1)
    const before = await usage();
    const r = await upload(cookie.a, { orgId: orgB });
    expect(r.status).toBe(404);
    expect(await usage()).toBe(before);
    // An unknown org reads the same.
    expect((await upload(cookie.a, { orgId: 'org:nope' })).body).toEqual(r.body);
  });

  it('ownerSubject P as p: 201, stamped {A, P}, orgId derived; nothing named: the root', async () => {
    process.env.OPENWOP_ASSET_SCOPE = 'report';
    const r = await upload(cookie.p, { ownerSubject: Pown() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ orgId: orgA, ownerSubject: Pown() });
    expect(await resolveMediaAsset(r.body.token)).toMatchObject({ orgId: orgA, ownerSubject: Pown(), scopedBy: 'write' });
    const plain = await upload(cookie.a);
    expect(plain.status).toBe(201);
    expect(await resolveMediaAsset(plain.body.token)).toMatchObject({ orgId: ws, scopedBy: 'write' });
    expect((await resolveMediaAsset(plain.body.token))?.ownerSubject).toBeUndefined();
    // a cannot name P (no write on the private project), and P with org B mismatches.
    expect((await upload(cookie.a, { ownerSubject: Pown() })).status).toBe(404);
    expect((await upload(cookie.p, { orgId: orgB, ownerSubject: Pown() })).status).toBe(404);
    expect((await upload(cookie.p, { ownerSubject: { kind: 'user', id: 'x' } })).status).toBe(400);
  });
});

describe('ADR 1211 P1 — /media/upload at OPENWOP_ASSET_SCOPE=off behaves as before (review F1)', () => {
  const upload = (c: string, extra: Record<string, unknown> = {}): Promise<Res<{ token: string; orgId?: string; ownerSubject?: unknown }>> =>
    call(c, 'POST', '/host/openwop-app/media/upload', { contentBase64: PNG, contentType: 'image/png', name: 'u.png', ...extra });

  it('a poster who cannot write the named project or org still attaches: 201 at the root', async () => {
    expect(process.env.OPENWOP_ASSET_SCOPE).toBeUndefined(); // the default, off
    // a is not in private P (no write on it); a has no seat in B; a malformed owner.
    for (const extra of [{ ownerSubject: Pown() }, { orgId: orgB }, { ownerSubject: { kind: 'user', id: 'x' } }]) {
      const r = await upload(cookie.a, extra);
      expect(r.status, JSON.stringify({ extra, body: r.body })).toBe(201);
      expect(r.body.orgId).toBe(ws);
      const row = await resolveMediaAsset(r.body.token);
      expect(row).toMatchObject({ orgId: ws });
      expect(row?.ownerSubject).toBeUndefined();
    }
    // A writer who names an owner is still stamped with it at off.
    const ok = await upload(cookie.p, { ownerSubject: Pown() });
    expect(ok.status).toBe(201);
    expect(await resolveMediaAsset(ok.body.token)).toMatchObject({ orgId: orgA, ownerSubject: Pown() });
  });

  it('the same post at report is refused (the switch, not the code, changed)', async () => {
    process.env.OPENWOP_ASSET_SCOPE = 'report';
    expect((await upload(cookie.a, { ownerSubject: Pown() })).status).toBe(404);
  });
});

describe('ADR 1211 P1 — the node surface copy (D5.3, as corrected)', () => {
  const surface = (uid: string): ReturnType<typeof buildMediaSurface> => buildMediaSurface({ tenantId: ws, runId: 'run-adr1211-p1-copy', actingUserId: uid } as unknown as BundleScope);
  const scratch = async (owner: MediaOwner): Promise<string> => (await storeMediaAsset(ws, { contentBase64: uniquePng(), contentType: 'image/png', owner })).token;
  const copy = (uid: string, token: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
    surface(uid).createAssetFromServeUrl!({ orgId: orgA, url: `/host/openwop-app/assets/${token}`, name: 'gen.png', ...extra }) as Promise<Record<string, unknown>>;

  it('an unstamped (pre-ADR) scratch token copied into A takes A', async () => {
    const t = (await storeMediaAsset(ws, { contentBase64: uniquePng(), contentType: 'image/png', owner: undefined as unknown as MediaOwner })).token;
    const out = await copy(userId.a, t);
    const view = await call<View>(cookie.a, 'GET', `${M(orgA)}/assets/${String(out.assetId)}`);
    expect(view.status).toBe(200);
    expect(await resolveMediaAsset(view.body.serveToken)).toMatchObject({ orgId: orgA, scopedBy: 'write' });
  });

  it('a token stamped for B, copied into A, is 404', async () => {
    const t = await scratch({ orgId: orgB });
    await expect(copy(userId.a, t)).rejects.toMatchObject({ httpStatus: 404 });
  });

  it('a token stamped for P keeps P; naming another project is 404', async () => {
    const t = await scratch({ orgId: orgA, ownerSubject: Pown() });
    const out = await copy(userId.p, t);
    const view = await call<View>(cookie.p, 'GET', `${M(orgA)}/assets/${String(out.assetId)}`);
    expect(view.body.ownerSubject).toEqual(Pown());
    expect(await resolveMediaAsset(view.body.serveToken)).toMatchObject({ orgId: orgA, ownerSubject: Pown() });
    // An inherited project is write-checked like a named one: a (A editor, not in
    // private P) may not mint a P asset by copying P's bytes.
    await expect(copy(userId.a, await scratch({ orgId: orgA, ownerSubject: Pown() }))).rejects.toMatchObject({ httpStatus: 404 });
    const other = await createProject(ws, orgA, { name: 'Other' }, userId.p);
    await expect(copy(userId.p, await scratch({ orgId: orgA, ownerSubject: Pown() }), { ownerSubject: { kind: 'project', id: other.id } })).rejects.toMatchObject({ httpStatus: 404 });
  });
});
