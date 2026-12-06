/**
 * ADR 1193 — a workspace's own logo (the `brand:workspace-identity` pointer).
 * Route harness (the brand-route.test.ts setup: the real app over HTTP, an `org:`
 * tenant with an owner, an org editor and a stranger in another tenant) plus the
 * service seams (the feature surface and the eraser) on in-memory persistence.
 *
 * Sabotage map — which assertion each break reddens:
 *  - the GET returns the whole brand / `identity` instead of `projectWorkspaceIdentity`
 *    → "projection carries ONLY name + logo" (colors/typography/voice present).
 *  - `projectWorkspaceIdentity` copies `faviconSrc` or drops a dark variant → same case.
 *  - `resolveWorkspaceIdentity` skips the brand lookup (returns the pointer's brand
 *    blindly) AND `deleteBrand` stops clearing the pointer → "a deleted brand reads
 *    null". DOUBLE GUARD (recorded): either one alone keeps it green; the surface case
 *    "a pointer to a vanished brand reads null" removes the cascade from the picture by
 *    deleting through the collection's own tenant key, so it reddens on the first alone.
 *  - `setWorkspaceIdentity` drops the tenant-keyed `getBrand` check → "a foreign-tenant
 *    brandId is 404" (the PUT would 200 and store a foreign id).
 *  - the PUT drops `requireTenantScope(req, 'host:members:manage')` → "an editor's PUT is
 *    403" (it would 200).
 *  - `null` does not delete the pointer → "null clears it".
 *  - `recordWorkspaceIdentityAudit` is not called, or audits a fixed actor instead of the
 *    signed-in user → "the change is audited with the actor".
 *  - the eraser does not call `eraseWorkspaceIdentitySubject` → "erasure tombstones setBy".
 *  - the surface method reads another tenant's pointer → "the surface reads its own
 *    tenant's identity".
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import type { BrandAuditRow } from '../src/features/brand/brandService.js';
import type { Brand } from '../src/features/brand/types.js';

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
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface ErrorBody { error?: string; message?: string }
interface Res<T> { status: number; body: T & ErrorBody }
interface Client {
  get: <T = unknown>(p: string) => Promise<Res<T>>;
  post: <T = unknown>(p: string, b?: unknown) => Promise<Res<T>>;
  put: <T = unknown>(p: string, b?: unknown) => Promise<Res<T>>;
  del: <T = unknown>(p: string) => Promise<Res<T>>;
}
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const text = await res.text();
    const out: T & ErrorBody = text ? JSON.parse(text) : {};
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p) };
}

async function signup(c: Client, opts: { tenantId?: string } = {}): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `ws-logo-${Date.now()}-${n++}@acme.test`, ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
interface Tenant { tenantId: string; owner: Client; ownerId: string; orgId: string }
/** An `org:` tenant whose owner (org admin, `host:members:manage`) created one org. */
async function orgTenant(): Promise<Tenant> {
  const tenantId = `org:ws-logo-${Date.now()}-${n++}`;
  const owner = client();
  const u = await signup(owner, { tenantId });
  const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Firm' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  return { tenantId, owner, ownerId: u.userId, orgId: org.body.orgId };
}
/** A same-tenant org EDITOR: workspace:write, not `host:members:manage`. */
async function editorOf(t: Tenant): Promise<Client> {
  const c = client();
  const u = await signup(c, { tenantId: t.tenantId });
  const add = await t.owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(t.orgId)}/members`, { displayName: 'Ed', subject: u.userId, roles: ['editor'] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return c;
}

const B = '/host/openwop-app/brand/brands';
const WI = '/host/openwop-app/brand/workspace-identity';
interface WiBody { identity: { productName?: string; logo?: Record<string, string> } | null; brandId: string | null }

const LOGO = {
  markSrc: '/brand/firm-mark.png',
  lockupSrc: '/brand/firm-lockup.png',
  markSrcDark: '/brand/firm-mark-dark.png',
  lockupSrcDark: '/brand/firm-lockup-dark.png',
  faviconSrc: '/brand/firm-favicon.png',
};
async function brandWithLogo(t: Tenant, name = 'Studio Firm'): Promise<Brand> {
  const r = await t.owner.post<{ brand: Brand }>(B, {
    orgId: t.orgId,
    name,
    voiceProfile: { voice: 'warm, precise' },
    identity: {
      productName: 'Studio Firm Design',
      logo: LOGO,
      colors: { accent: '#123456' },
      typography: { sans: 'Inter' },
      tagline: 'Rooms that work',
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.brand;
}

describe('ADR 1193 — workspace identity routes', () => {
  it('set → read round trip; any member reads it', async () => {
    const t = await orgTenant();
    expect((await t.owner.get<WiBody>(WI)).body).toEqual({ identity: null, brandId: null });
    const brand = await brandWithLogo(t);
    const put = await t.owner.put<WiBody>(WI, { brandId: brand.id });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.brandId).toBe(brand.id);
    // An editor (a plain member, not an admin) reads the same identity.
    const editor = await editorOf(t);
    const read = await editor.get<WiBody>(WI);
    expect(read.status).toBe(200);
    expect(read.body.brandId).toBe(brand.id);
    expect(read.body.identity?.productName).toBe('Studio Firm Design');
    expect(read.body.identity?.logo?.lockupSrc).toBe(LOGO.lockupSrc);
  });

  it('projection carries ONLY name + logo (no colors, typography, voice or favicon)', async () => {
    const t = await orgTenant();
    const brand = await brandWithLogo(t);
    await t.owner.put(WI, { brandId: brand.id });
    const { body } = await t.owner.get<WiBody>(WI);
    expect(Object.keys(body.identity ?? {}).sort()).toEqual(['logo', 'productName']);
    expect(body.identity?.logo).toEqual({
      markSrc: LOGO.markSrc, lockupSrc: LOGO.lockupSrc, markSrcDark: LOGO.markSrcDark, lockupSrcDark: LOGO.lockupSrcDark,
    });
    const raw = JSON.stringify(body);
    for (const leaked of ['#123456', 'Inter', 'warm, precise', 'Rooms that work', LOGO.faviconSrc, 'governance', 'colors', 'typography']) {
      expect(raw, `the projection leaked ${leaked}`).not.toContain(leaked);
    }
  });

  it('a deleted brand reads null (fail-closed to the app brand)', async () => {
    const t = await orgTenant();
    const brand = await brandWithLogo(t);
    await t.owner.put(WI, { brandId: brand.id });
    expect((await t.owner.del(`${B}/${brand.id}`)).status).toBe(200);
    expect((await t.owner.get<WiBody>(WI)).body).toEqual({ identity: null, brandId: null });
  });

  it('a foreign-tenant brandId is 404 and stores nothing', async () => {
    const t = await orgTenant();
    const other = await orgTenant();
    const foreign = await brandWithLogo(other, 'Other Firm');
    const put = await t.owner.put(WI, { brandId: foreign.id });
    expect([put.status, put.body.error]).toEqual([404, 'not_found']);
    expect((await t.owner.get<WiBody>(WI)).body).toEqual({ identity: null, brandId: null });
  });

  it("an editor's PUT is 403 (host:members:manage is required)", async () => {
    const t = await orgTenant();
    const brand = await brandWithLogo(t);
    const editor = await editorOf(t);
    const put = await editor.put(WI, { brandId: brand.id });
    expect([put.status, put.body.error]).toEqual([403, 'forbidden_scope']);
    expect((await t.owner.get<WiBody>(WI)).body.brandId).toBeNull();
  });

  it('null clears it; a malformed body is 400', async () => {
    const t = await orgTenant();
    const brand = await brandWithLogo(t);
    await t.owner.put(WI, { brandId: brand.id });
    const cleared = await t.owner.put<WiBody>(WI, { brandId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ identity: null, brandId: null });
    expect((await t.owner.get<WiBody>(WI)).body).toEqual({ identity: null, brandId: null });
    expect((await t.owner.put(WI, {})).status).toBe(400);
    expect((await t.owner.put(WI, { brandId: 42 })).status).toBe(400);
  });

  it('the change is audited with the actor, on the chosen and the replaced brand', async () => {
    const t = await orgTenant();
    const first = await brandWithLogo(t, 'First');
    const second = await brandWithLogo(t, 'Second');
    await t.owner.put(WI, { brandId: first.id });
    await t.owner.put(WI, { brandId: second.id });
    const auditOf = async (id: string): Promise<BrandAuditRow[]> =>
      (await t.owner.get<{ audit: BrandAuditRow[] }>(`${B}/${id}/audit`)).body.audit
        .filter((r) => r.changes.some((c) => c.field === 'workspaceIdentity'));
    const onSecond = await auditOf(second.id);
    expect(onSecond).toHaveLength(1);
    expect(onSecond[0]!.actor).toBe(t.ownerId);
    expect(onSecond[0]!.changes).toEqual([{ field: 'workspaceIdentity', from: false, to: true }]);
    const onFirst = await auditOf(first.id);
    expect(onFirst.map((r) => r.changes[0]!.to).sort()).toEqual([false, true]);
    expect(onFirst.every((r) => r.actor === t.ownerId)).toBe(true);
  });
});

// The app booted in beforeAll owns host-ext persistence (memory://); these cases
// call the service directly on it, under their own tenant ids.
describe('ADR 1193 — service seams (surface D5, eraser D3)', () => {
  it('the surface reads its own tenant\'s identity; a pointer to a vanished brand reads null', async () => {
    const { DurableCollection } = await import('../src/host/hostExtPersistence.js');
    const { createBrand } = await import('../src/features/brand/brandService.js');
    const { setWorkspaceIdentity } = await import('../src/features/brand/workspaceIdentity.js');
    const { buildBrandSurface } = await import('../src/features/brand/surface.js');
    const mine = await createBrand('t-ws-a', 'org-1', 'user:a', { name: 'Mine', identity: { logo: { markSrc: '/m.png' } } });
    const theirs = await createBrand('t-ws-b', 'org-1', 'user:b', { name: 'Theirs', identity: { logo: { markSrc: '/t.png' } } });
    await setWorkspaceIdentity('t-ws-a', mine.id, 'user:a');
    await setWorkspaceIdentity('t-ws-b', theirs.id, 'user:b');
    const out = JSON.parse(JSON.stringify(await buildBrandSurface({ tenantId: 't-ws-a' }).getWorkspaceIdentity({}))) as { identity: { logo?: { markSrc?: string } } | null };
    expect(out.identity?.logo?.markSrc).toBe('/m.png');
    // Remove the brand row WITHOUT deleteBrand's pointer cascade: the read alone must fail closed.
    const brands = new DurableCollection<Brand>('brand:brand', (b) => `${b.tenantId}::${b.id}`);
    await brands.delete(`t-ws-a::${mine.id}`);
    const after = JSON.parse(JSON.stringify(await buildBrandSurface({ tenantId: 't-ws-a' }).getWorkspaceIdentity({}))) as { identity: unknown };
    expect(after.identity).toBeNull();
  });

  it('erasure tombstones setBy and keeps the pointer', async () => {
    const { createBrand } = await import('../src/features/brand/brandService.js');
    const { setWorkspaceIdentity, getWorkspaceIdentityPointer } = await import('../src/features/brand/workspaceIdentity.js');
    const { eraseBrandSubject } = await import('../src/features/brand/erasure.js');
    const { ERASED_USER_REF } = await import('../src/host/subjectErasureRedaction.js');
    const b = await createBrand('t-ws-erase', 'org-1', 'user:keeper', { name: 'Firm' });
    await setWorkspaceIdentity('t-ws-erase', b.id, 'user:erased-admin');
    const report = await eraseBrandSubject('t-ws-erase', 'user:erased-admin');
    expect(report.rowsTouched).toBeGreaterThanOrEqual(1);
    const p = await getWorkspaceIdentityPointer('t-ws-erase');
    expect(p?.brandId).toBe(b.id);
    expect(p?.setBy).toBe(ERASED_USER_REF);
  });
});
