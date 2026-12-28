/**
 * ADR 0401 P1 + P3 — editor-facing image generation / edit / upscale over the
 * ONE ADR 0115 dispatch: the media routes mint DURABLE library assets
 * (hash-dedup, lineage provenance, derived assets never mutate the source), the
 * provider list is BYOK-honest, RBAC (a viewer cannot write) and IDOR (a
 * foreign tenant's org/asset is a uniform 404) hold, and no credential material
 * ever reaches a response.
 *
 * Breaks if the provider list stops filtering on stored keys, generate/derive
 * drop to `workspace:read`, dedup or lineage stamping is removed, the missing-
 * credential 409 or the route's op/provider validation is removed, or the
 * per-provider op matrix changes (probes w5g2-img-*).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Resvg } from '@resvg/resvg-js';
import { createApp } from '../src/index.js';
import { cutoutBounds, layoutPieces } from '../src/features/scene-composer/compose.js';
import { buildSceneComposerSurface } from '../src/features/scene-composer/surface.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { setSecret } from '../src/byok/secretResolver.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { storeMediaAsset } from '../src/host/inMemorySurfaces.js';
import { createProject } from '../src/features/projects/projectsService.js';
import { createAsset, getAsset } from '../src/features/media/mediaService.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T }
interface ApiErr { error?: string; message?: string; details?: Record<string, unknown> }
interface OrgBody { orgId: string }
interface LoginBody { user: { userId: string } }
interface ProviderRow { provider: string; credentialRefs: string[]; ops: string[] }
interface ProvidersBody { providers: ProviderRow[] }
interface AssetView { assetId: string; name: string; contentType: string; serveUrl: string; lineage?: Record<string, unknown> }
interface AssetsBody { assets: AssetView[] }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    return { status: res.status, body: (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T };
  };
  return {
    get: <T = ApiErr>(p: string) => call<T>('GET', p),
    post: <T = ApiErr>(p: string, b?: unknown) => call<T>('POST', p, b),
  };
}

const M = (orgId: string, s = ''): string => `/host/openwop-app/media/orgs/${encodeURIComponent(orgId)}${s}`;

const uniq = (): string => `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function ownerWithOrg() {
  const c = client();
  const tenantId = `org:img-${uniq()}`;
  const r = await c.post<LoginBody>('/host/openwop-app/test/login', { email: `img-${uniq()}@t.test`, tenantId });
  expect(r.status).toBe(201);
  const org = await c.post<OrgBody>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  return { c, orgId: org.body.orgId, tenantId };
}

/** An owner's org plus a SAME-TENANT second user added as a `viewer` member
 *  (workspace:read only) — the media-route `ownerWithViewer` pattern. */
async function ownerWithViewer() {
  const { c: owner, orgId, tenantId } = await ownerWithOrg();
  const viewer = client();
  const v = await viewer.post<LoginBody>('/host/openwop-app/test/login', { email: `img-viewer-${uniq()}@t.test`, tenantId });
  expect(v.status).toBe(201);
  const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'Viewer', subject: v.body.user.userId, roles: ['viewer'] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return { owner, viewer, orgId };
}

describe('image-providers listing (ADR 0401 P1)', () => {
  it('is BYOK-honest: empty without a stored key, lists the provider once a key exists', async () => {
    const { c, orgId, tenantId } = await ownerWithOrg();
    const before = await c.get<ProvidersBody>(M(orgId, '/image-providers'));
    expect(before.status).toBe(200);
    expect(before.body.providers).toEqual([]);

    await setSecret('openai-images', 'sk-test-not-a-real-key', { tenantId });
    const after = await c.get<ProvidersBody>(M(orgId, '/image-providers'));
    expect(after.body.providers).toEqual([{ provider: 'openai', credentialRefs: ['openai-images'], ops: ['generate', 'edit', 'inpaint'] }]);
    // The key value itself never appears anywhere in the response.
    expect(JSON.stringify(after.body)).not.toContain('sk-test');
  });
});

describe('POST assets/generate (ADR 0401 P1)', () => {
  it('generates via the mock seam and mints a DURABLE library asset with provenance lineage', async () => {
    const { c, orgId } = await ownerWithOrg();
    const r = await c.post<AssetsBody>(M(orgId, '/assets/generate'), { prompt: 'A calm mountain lake at dawn', provider: 'mock' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.assets.length).toBe(1);
    const asset = r.body.assets[0];
    expect(asset.assetId).toMatch(/^masset:/);
    expect(asset.contentType).toBe('image/png');
    expect(asset.lineage).toMatchObject({ generatedBy: 'ai', provider: 'mock', op: 'generate' });
    expect(asset.lineage?.prompt).toContain('mountain lake');

    // The asset appears in the org library and serves real bytes.
    const list = await c.get<AssetsBody>(M(orgId, '/assets'));
    expect(list.body.assets.some((a) => a.assetId === asset.assetId)).toBe(true);
    const served = await fetch(`${BASE}${asset.serveUrl}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type') ?? '').toContain('image/png');

    // Identical pixels (the deterministic mock) hash-dedup to the SAME row.
    const again = await c.post<AssetsBody>(M(orgId, '/assets/generate'), { prompt: 'A calm mountain lake at dawn', provider: 'mock' });
    expect(again.status).toBe(201);
    expect(again.body.assets[0].assetId).toBe(asset.assetId);
  });

  it('fails honestly without a stored credential for a real provider', async () => {
    const { c, orgId } = await ownerWithOrg();
    const r = await c.post(M(orgId, '/assets/generate'), { prompt: 'x', provider: 'openai' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('host_capability_missing');
  });

  it('validates prompt and provider', async () => {
    const { c, orgId } = await ownerWithOrg();
    const noPrompt = await c.post(M(orgId, '/assets/generate'), { provider: 'mock' });
    expect(noPrompt.status).toBe(400);
    expect(noPrompt.body.error).toBe('validation_error');
    const badProvider = await c.post(M(orgId, '/assets/generate'), { prompt: 'x', provider: 'nonsense' });
    expect(badProvider.status).toBe(400);
    expect(badProvider.body.error).toBe('validation_error');
    expect(badProvider.body.details?.field).toBe('provider');
  });

  it('cross-org access is denied (IDOR)', async () => {
    const { c: owner, orgId } = await ownerWithOrg();
    const { c: other } = await ownerWithOrg();
    // A foreign TENANT's org is a uniform 404 (the org is not in their tenant), never a 403 that confirms it exists.
    const r = await other.post(M(orgId, '/assets/generate'), { prompt: 'x', provider: 'mock' });
    expect(r.status).toBe(404);
    expect((await owner.get<AssetsBody>(M(orgId, '/assets'))).body.assets).toEqual([]);
  });

  it('a viewer (read-only) cannot generate', async () => {
    const { owner, viewer, orgId } = await ownerWithViewer();
    const source = await owner.post<AssetView>(M(orgId, '/assets'), { contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', contentType: 'image/png', name: 'source.png' });
    expect(source.status).toBe(201);
    // workspace:read is enough to see which providers exist…
    expect((await viewer.get<ProvidersBody>(M(orgId, '/image-providers'))).status).toBe(200);
    // …but generate and derive need workspace:write.
    const gen = await viewer.post(M(orgId, '/assets/generate'), { prompt: 'x', provider: 'mock' });
    expect(gen.status).toBe(403);
    expect(gen.body.error).toBe('forbidden_scope');
    const edit = await viewer.post(M(orgId, `/assets/${source.body.assetId}/ai-edit`), { op: 'edit', prompt: 'x', provider: 'mock' });
    expect(edit.status).toBe(403);
    expect(edit.body.error).toBe('forbidden_scope');
    // Nothing was minted: the library still holds only the owner's source.
    const lib = await owner.get<AssetsBody>(M(orgId, '/assets'));
    expect(lib.body.assets.map((a) => a.assetId)).toEqual([source.body.assetId]);
  });
});

describe('ai-edit / ai-upscale routes (ADR 0401 P3)', () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  async function seededAsset(c: ReturnType<typeof client>, orgId: string): Promise<string> {
    const up = await c.post<AssetView>(M(orgId, '/assets'), { contentBase64: PNG, contentType: 'image/png', name: 'source.png' });
    expect(up.status).toBe(201);
    return up.body.assetId;
  }

  it('edits an asset into a NEW derived asset with derivedFrom lineage (source untouched)', async () => {
    const { c, orgId } = await ownerWithOrg();
    const sourceId = await seededAsset(c, orgId);
    const r = await c.post<AssetsBody>(M(orgId, `/assets/${sourceId}/ai-edit`), { op: 'edit', prompt: 'make it night', provider: 'mock' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const derived = r.body.assets[0];
    expect(derived.assetId).not.toBe(sourceId);
    expect(derived.lineage).toMatchObject({ derivedFrom: sourceId, generatedBy: 'ai', provider: 'mock', op: 'edit' });
    // Source row still exists unmodified.
    const src = await c.get<AssetView>(M(orgId, `/assets/${sourceId}`));
    expect(src.status).toBe(200);
    expect(src.body.name).toBe('source.png');
  });

  it('upscales into a derived asset with op lineage', async () => {
    const { c, orgId } = await ownerWithOrg();
    const sourceId = await seededAsset(c, orgId);
    const r = await c.post<AssetsBody>(M(orgId, `/assets/${sourceId}/ai-upscale`), { scale: 4, provider: 'mock' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.assets[0].lineage).toMatchObject({ derivedFrom: sourceId, op: 'upscale' });
  });

  it('rejects an unknown op and a foreign asset (uniform 404)', async () => {
    const { c, orgId } = await ownerWithOrg();
    const sourceId = await seededAsset(c, orgId);
    const badOp = await c.post(M(orgId, `/assets/${sourceId}/ai-edit`), { op: 'liquify', prompt: 'x', provider: 'mock' });
    expect(badOp.status).toBe(400);
    // The ROUTE refuses it (validation_error). The adapter re-checks the op too, but
    // its refusal maps to `invalid_request` — so this pins the route's own guard.
    expect(badOp.body.error).toBe('validation_error');
    const { c: other, orgId: otherOrg } = await ownerWithOrg();
    const r = await other.post(M(otherOrg, `/assets/${sourceId}/ai-edit`), { op: 'edit', prompt: 'x', provider: 'mock' });
    expect(r.status).toBe(404);
  });

  it('the provider capability matrix is honest at the route (google cannot edit)', async () => {
    const { c, orgId, tenantId } = await ownerWithOrg();
    const sourceId = await seededAsset(c, orgId);
    await setSecret('google-images', 'g-test-key', { tenantId });
    const r = await c.post(M(orgId, `/assets/${sourceId}/ai-edit`), { op: 'edit', prompt: 'x', provider: 'google' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('host_capability_missing');
    expect(JSON.stringify(r.body)).not.toContain('g-test-key');
  });

  it('the image-providers listing carries the per-provider op set', async () => {
    const { c, orgId, tenantId } = await ownerWithOrg();
    await setSecret('replicate', 'r8-test-key', { tenantId });
    const r = await c.get<ProvidersBody>(M(orgId, '/image-providers'));
    const rep = r.body.providers.find((p) => p.provider === 'replicate');
    expect(rep?.ops.sort()).toEqual(['background-remove', 'edit', 'generate', 'inpaint', 'upscale']);
  });
});

/** ADR 1383. Red when: an image with a background is placed; the paid room is bought before
 *  the pieces are checked; a product's pixels change; the provenance loses a source; the
 *  toggle or `workspace:write` stops gating; another org's image is accepted. */
describe('scene composer (ADR 1383)', () => {
  const png = (w: number, h: number, body: string): string =>
    Buffer.from(new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${body}</svg>`).render().asPng()).toString('base64');
  const SOFA = png(200, 100, '<rect x="20" y="20" width="160" height="60" fill="#12a34b"/>');
  const LAMP = png(50, 100, '<rect x="10" y="10" width="30" height="80" fill="#a01070"/>');
  const SOLID = png(100, 100, '<rect width="100" height="100" fill="#cccccc"/>');
  const ROOM = png(1200, 800, '<rect width="1200" height="800" fill="#f0f0f0"/>');
  const C = (orgId: string): string => `/host/openwop-app/scene-composer/orgs/${encodeURIComponent(orgId)}/compose`;
  interface Composed { asset: AssetView; sceneAssetId: string; placed: Array<{ assetId: string; x: number; y: number; w: number; h: number }> }
  const upload = async (c: ReturnType<typeof client>, orgId: string, contentBase64: string, name: string): Promise<string> => {
    const r = await c.post<AssetView>(M(orgId, '/assets'), { contentBase64, contentType: 'image/png', name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.assetId;
  };
  const toggle = (status: 'on' | 'off') => saveConfig({ ...getToggleDefault('scene-composer')!, status }, 'test');
  afterAll(() => toggle('off'));

  it('places the pieces in a room from the library, pixels unchanged, with every source on record', async () => {
    const { c, orgId, tenantId } = await ownerWithOrg();
    const [sofa, lamp, room] = [await upload(c, orgId, SOFA, 'sofa.png'), await upload(c, orgId, LAMP, 'lamp.png'), await upload(c, orgId, ROOM, 'room.png')];
    const body = { scene: { assetId: room }, items: [{ assetId: sofa, scale: 0.4 }, { assetId: lamp, place: 'tabletop' }], name: 'Den' };
    await toggle('off');
    expect((await c.post(C(orgId), body)).status, 'off by default').toBe(404);
    await toggle('on');
    const r = await c.post<Composed>(C(orgId), body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const [s, l] = r.body.placed;
    expect(s!.w).toBeCloseTo(0.4, 2);
    expect(l!.y + l!.h, 'the lamp stands on the sofa').toBeCloseTo(s!.y, 5);
    expect(r.body.asset.lineage).toMatchObject({ grounding: { mode: 'composite', op: 'compose-scene', sources: [{ assetId: room }, { assetId: sofa }, { assetId: lamp }] } });
    expect(r.body.asset.lineage, 'nothing in it was made by AI').not.toHaveProperty('generatedBy');

    const bytes = Buffer.from(await (await fetch(`${BASE}${r.body.asset.serveUrl}`)).arrayBuffer());
    const at = (x: number, y: number): number[] => {
      const g = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><image width="1200" height="800" href="data:image/png;base64,${bytes.toString('base64')}"/></svg>`).render();
      const o = (Math.round(y * 800) * 1200 + Math.round(x * 1200)) * 4;
      return [...g.pixels.subarray(o, o + 3)];
    };
    expect(at(s!.x + s!.w / 2, s!.y + s!.h / 2)).toEqual([0x12, 0xa3, 0x4b]);
    expect(at(l!.x + l!.w / 2, l!.y + l!.h / 2)).toEqual([0xa0, 0x10, 0x70]);
    expect(at(0.02, 0.05)).toEqual([0xf0, 0xf0, 0xf0]);

    // The same request is the same picture, so it is the same library image.
    expect((await c.post<Composed>(C(orgId), body)).body.asset.assetId).toBe(r.body.asset.assetId);
    // A workflow gets ids, never a link that opens the file.
    const fromRun = await buildSceneComposerSurface({ tenantId }).compose!({ orgId, sceneAssetId: room, items: body.items });
    expect(fromRun).toEqual({ assetId: r.body.asset.assetId, placed: r.body.placed });
  });

  it('takes a project write check on whoever acts in a run, not on someone who only approved it (ADR 1211 D5.1)', async () => {
    const tenantId = `user:scene-${uniq()}`, orgId = tenantId;
    const ownerSubject = { kind: 'project' as const, id: (await createProject(tenantId, orgId, { name: 'Launch' }, tenantId)).id };
    const reader = `apikey:${(await issueApiKey({ tenantId, name: 'k', createdBy: tenantId, scopes: ['workspace:read'] })).key.keyId}`;
    const inProject = async (contentBase64: string, name: string): Promise<string> => {
      const { token } = await storeMediaAsset(tenantId, { contentBase64, contentType: 'image/png', owner: { orgId, ownerSubject } });
      return (await createAsset({ tenantId, orgId, name, contentType: 'image/png', sizeBytes: 70, storageRef: token, serveToken: token, uploadedBy: tenantId, ownerSubject })).assetId;
    };
    const [sofa, room] = [await inProject(SOFA, 'sofa.png'), await inProject(ROOM, 'room.png')];
    const compose = (who: object) => buildSceneComposerSurface({ tenantId, ...who }).compose!({ orgId, sceneAssetId: room, items: [{ assetId: sofa }] });
    await expect(compose({ actingUserId: reader })).rejects.toMatchObject({ code: 'not_found', message: 'Owning project not found in this organization.' });
    const made = await compose({ orgScopeSubject: reader, orgScopeSubjectStartedRun: true });
    expect(await getAsset(tenantId, orgId, String(made.assetId))).toMatchObject({ ownerSubject, uploadedBy: 'system' });
  });

  it('makes the room from a brief, and checks the pieces before paying for it', async () => {
    const { c, orgId } = await ownerWithOrg();
    await toggle('on');
    const [sofa, solid] = [await upload(c, orgId, SOFA, 'sofa.png'), await upload(c, orgId, SOLID, 'solid.png')];
    const scene = { brief: 'A bright living room with oak floors', provider: 'mock' };
    const names = async (): Promise<string[]> => (await c.get<AssetsBody>(M(orgId, '/assets'))).body.assets.map((a) => a.name).sort();
    const refused = await c.post(C(orgId), { scene, items: [{ assetId: sofa }, { assetId: solid }] });
    expect(refused.status).toBe(422);
    expect(refused.body.details).toMatchObject({ reason: 'background_not_removed', items: [1] });
    expect(await names(), 'no room was made').toEqual(['sofa.png', 'solid.png']);

    const ok = await c.post<Composed>(C(orgId), { scene, items: [{ assetId: sofa }] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.asset.lineage).toMatchObject({ generatedBy: 'ai', derivedFrom: ok.body.sceneAssetId });
    expect(await names()).toHaveLength(4);
    const noKey = await c.post(C(orgId), { scene: { brief: 'A den' }, items: [{ assetId: sofa }] });
    expect(noKey.status).toBe(409);
  });

  it('refuses a bad request, a reader, and another organization\'s image', async () => {
    const { owner, viewer, orgId } = await ownerWithViewer();
    await toggle('on');
    const [sofa, room] = [await upload(owner, orgId, SOFA, 'sofa.png'), await upload(owner, orgId, ROOM, 'room.png')];
    const items = [{ assetId: sofa }];
    for (const bad of [{ items }, { scene: { assetId: room, brief: 'x' }, items }, { scene: { assetId: room }, items: [] }, { scene: { assetId: room }, items: Array(9).fill(items[0]) }, { scene: { assetId: room }, items: [{ assetId: sofa, place: 'ceiling' }] }, { scene: { assetId: room }, items: [{ assetId: sofa, scale: 2 }] }, { scene: { assetId: room }, items: [{ assetId: sofa, rotate: 1 }] }]) {
      expect((await owner.post(C(orgId), bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await viewer.post(C(orgId), { scene: { assetId: room }, items })).status).toBe(403);
    const other = await ownerWithOrg();
    expect((await other.c.post(C(orgId), { scene: { assetId: room }, items })).status).toBe(404);
    expect((await other.c.post(C(other.orgId), { scene: { assetId: room }, items })).status).toBe(404);
  });

  it('keeps every piece inside the picture, however many or tall', () => {
    const pieces = Array.from({ length: 8 }, (_, i) => ({ place: (['floor', 'wall', 'tabletop'] as const)[i % 3]!, aspect: i % 2 ? 0.05 : 9, x: i / 7 }));
    for (const b of layoutPieces(pieces, 1.5)) {
      expect(Math.min(b.x, b.y)).toBeGreaterThanOrEqual(0);
      expect(b.x + b.w).toBeLessThanOrEqual(1.000001);
      expect(b.y + b.h).toBeLessThanOrEqual(1);
    }
    expect(cutoutBounds({ mime: 'image/png', base64: png(10, 10, '') }), 'an empty picture is not a piece').toBeNull();
  });
});
