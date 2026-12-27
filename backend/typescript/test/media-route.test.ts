/**
 * Media library (ADR 0007) — ROUTE-level harness. Boots the real app and drives
 * the org-scoped, RBAC-gated media surface over HTTP: toggle gating, collections
 * + asset upload/serve/search/usage, the re-home-on-collection-delete behavior,
 * and the workspace:read/write authority (owner writes; a viewer member is
 * read-only; a non-member is fail-closed).
 *
 * Breaks if a write route drops to workspace:read, collection delete stops
 * re-homing, tags stop normalizing, the uncategorized/search filters or usage
 * count break, base64 validation goes, or a foreign collection stops being a
 * 404 (probes w5g2-rt-*). The html/svg 415 is a DOUBLE guard — the route's
 * allowlist check AND `storableContentType` (which re-checks the allowlist) —
 * so removing either alone stays green by design.
 *
 * ADR 0352 D7 (Campaign Studio MED-01): an MP4 and a WebM upload, single and bulk; an
 * `.mp4` or `.webm` holding HTML is refused 415 `type_mismatch`. Red when the video
 * signatures leave the shared table (`MIME_SIGNATURES`).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { mp4, track } from './helpers/mp4Fixture.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true'; // mint authenticated users (ADR 0026)
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
  for (const id of ['users', 'media']) {
    const def = getToggleDefault(id);
    if (def) await saveConfig({ ...def, status: 'on' }, 'test');
  }
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

interface Res<T> { status: number; body: T }
interface ApiErr { error?: string; message?: string }
interface AssetView { assetId: string; name: string; sizeBytes: number; tags: string[]; serveUrl: string; collectionId?: string; usageCount: number; lastUsedAt?: string }
interface AssetsBody { assets: AssetView[] }
interface CollectionView { collectionId: string; name: string }
interface CollectionsBody { collections: CollectionView[] }
interface Client {
  get: <T = ApiErr>(p: string) => Promise<Res<T>>;
  post: <T = ApiErr>(p: string, b?: unknown) => Promise<Res<T>>;
  patch: <T = ApiErr>(p: string, b?: unknown) => Promise<Res<T>>;
  del: <T = ApiErr>(p: string) => Promise<Res<T>>;
  raw: (p: string) => Promise<{ status: number; contentType: string | null }>;
  snapshot: () => string;
}
function client(initialCookie = ''): Client {
  let cookie = initialCookie;
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const sc = getSetCookies(res.headers);
    for (const c of sc as string[]) {
      const m = /(__session=[^;]+)/.exec(c);
      if (m) cookie = m[1];
    }
    const out = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    return { status: res.status, body: out as T };
  };
  return {
    get: <T>(p: string) => call<T>('GET', p),
    post: <T>(p: string, b?: unknown) => call<T>('POST', p, b),
    patch: <T>(p: string, b?: unknown) => call<T>('PATCH', p, b),
    del: <T>(p: string) => call<T>('DELETE', p),
    raw: async (p) => {
      const res = await fetch(`${BASE}${p}`, { headers: cookie ? { cookie } : {} });
      return { status: res.status, contentType: res.headers.get('content-type') };
    },
    snapshot: () => cookie,
  };
}

let n = 0;
const uniqEmail = (who: string): string => `${who}-${Date.now()}-${n++}@acme.test`;
// ADR 0026: real sign-in is Firebase OIDC; tests mint an authenticated user via
// the env-gated auth test seam. Pass a shared `tenantId` to make co-tenant users.
async function signup(c: Client, opts: { tenantId?: string } = {}): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: uniqEmail('m'), ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** An owner with an org, plus a second same-tenant user added as a viewer member.
 *  Mint each into one shared explicit tenantId, each in its own client. */
async function ownerWithViewer(): Promise<{ owner: Client; viewer: Client; viewerId: string; orgId: string }> {
  const tenantId = `org:test-${Date.now()}-${n++}`;
  const owner = client();
  await signup(owner, { tenantId });
  const viewer = client();
  const viewerUser = await signup(viewer, { tenantId });
  const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body.orgId;
  const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'Viewer', subject: viewerUser.userId, roles: ['viewer'] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return { owner, viewer, viewerId: viewerUser.userId, orgId };
}
const m = (orgId: string, suffix = ''): string => `/host/openwop-app/media/orgs/${encodeURIComponent(orgId)}${suffix}`;

describe('media library — always-on (ADR 0027)', () => {
  it('has no media toggle in the catalog and serves regardless', async () => {
    // ADR 0027: Media is always-on — no `toggleDefault`, so it cannot be turned
    // off. A member with workspace:read reads its surface unconditionally.
    expect(getToggleDefault('media')).toBeNull();
    const { owner, orgId } = await ownerWithViewer();
    const r = await owner.get<CollectionsBody>(m(orgId, '/collections'));
    expect(r.status).toBe(200);
  });
});

describe('media library — a video is measured on upload (ADR-1313 D1)', () => {
  it('answers the file\'s own length and size, and ignores facts the client sends', async () => {
    const { owner, orgId } = await ownerWithViewer();
    type Video = AssetView & { videoFacts?: Record<string, unknown> };
    const forged = { probeVersion: 'mp4-1', durationSec: 1, width: 1, height: 1 };
    const file = mp4([track({ width: 1280, height: 720, duration: 2500 }), track({ handler: 'soun' })]);
    const up = await owner.post<Video>(m(orgId, '/assets'), { name: 'v.mp4', contentType: 'video/mp4', contentBase64: file.toString('base64'), videoFacts: forged });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const measured = { probeVersion: 'mp4-1', contentHash: expect.any(String), durationSec: 2.5, width: 1280, height: 720, hasAudioTrack: true, hasTextTrack: false };
    expect(up.body.videoFacts).toEqual(measured);
    const patched = await owner.patch<Video>(m(orgId, `/assets/${encodeURIComponent(up.body.assetId)}`), { tags: ['t'], videoFacts: forged });
    expect(patched.body.videoFacts).toEqual(measured);
    const webm = await owner.post<Video>(m(orgId, '/assets'), { name: 'v.webm', contentType: 'video/webm', contentBase64: Buffer.from('1a45dfa39f42868101', 'hex').toString('base64') });
    expect([webm.status, webm.body.videoFacts?.unmeasured, webm.body.videoFacts?.durationSec]).toEqual([201, 'not_mp4', undefined]);
  });
});

describe('media library — collections + assets (owner = workspace:write)', () => {
  it('full lifecycle: collection, upload, serve, search, move, usage, delete', async () => {
    const { owner, orgId } = await ownerWithViewer();

    // Collection.
    const col = await owner.post<CollectionView>(m(orgId, '/collections'), { name: 'Brand' });
    expect(col.status, JSON.stringify(col.body)).toBe(201);
    const collectionId = col.body.collectionId;
    expect((await owner.get<CollectionsBody>(m(orgId, '/collections'))).body.collections).toHaveLength(1);

    // Upload an asset into the collection.
    const up = await owner.post<AssetView>(m(orgId, '/assets'), { contentBase64: PNG_1x1, contentType: 'image/png', name: 'logo.png', collectionId, tags: ['Logo', 'logo'] });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const assetId = up.body.assetId;
    expect(up.body.sizeBytes).toBeGreaterThan(0);
    expect(up.body.tags).toEqual(['logo']); // deduped + lowercased
    expect(up.body.serveUrl).toContain('/host/openwop-app/assets/'); expect(up.body.serveUrl.startsWith('/v1')).toBe(false);

    // The serve URL streams the bytes (capability token, public).
    const served = await owner.raw(up.body.serveUrl);
    expect(served.status).toBe(200);
    expect(served.contentType).toContain('image/png');

    // Search by tag + by name substring.
    expect((await owner.get<AssetsBody>(m(orgId, '/assets?tag=logo'))).body.assets).toHaveLength(1);
    expect((await owner.get<AssetsBody>(m(orgId, '/assets?q=log'))).body.assets).toHaveLength(1);
    expect((await owner.get<AssetsBody>(m(orgId, '/assets?q=nope'))).body.assets).toHaveLength(0);
    expect((await owner.get<AssetsBody>(m(orgId, `/assets?collectionId=${encodeURIComponent(collectionId)}`))).body.assets).toHaveLength(1);

    // Rename + retag.
    const patched = await owner.patch<AssetView>(m(orgId, `/assets/${encodeURIComponent(assetId)}`), { name: 'wordmark.png', tags: ['brand'] });
    expect(patched.body.name).toBe('wordmark.png');
    expect(patched.body.tags).toEqual(['brand']);

    // Usage tracking.
    const used = await owner.post<AssetView>(m(orgId, `/assets/${encodeURIComponent(assetId)}/use`));
    expect(used.body.usageCount).toBe(1);
    expect(used.body.lastUsedAt).toBeTruthy();

    // Deleting the collection re-homes the asset to uncategorized (not orphaned).
    const delCol = await owner.del<{ deleted: { rehomed: number } }>(m(orgId, `/collections/${encodeURIComponent(collectionId)}`));
    expect(delCol.body.deleted.rehomed).toBe(1);
    const afterCol = await owner.get<AssetView>(m(orgId, `/assets/${encodeURIComponent(assetId)}`));
    expect(afterCol.body.collectionId).toBeUndefined();

    // Delete the asset.
    expect((await owner.del(m(orgId, `/assets/${encodeURIComponent(assetId)}`))).status).toBe(204);
    expect((await owner.get<AssetsBody>(m(orgId, '/assets'))).body.assets).toHaveLength(0);
  });

  it('rejects an upload into a foreign collection (404)', async () => {
    const { owner, orgId } = await ownerWithViewer();
    const up = await owner.post(m(orgId, '/assets'), { contentBase64: PNG_1x1, contentType: 'image/png', name: 'x.png', collectionId: 'mcol:does-not-exist' });
    expect(up.status).toBe(404);
    expect(up.body.error).toBe('not_found');
  });
});

describe('media library — RBAC authority', () => {
  it('a viewer member can read but NOT write (403)', async () => {
    const { owner, viewer, orgId } = await ownerWithViewer();
    await owner.post(m(orgId, '/collections'), { name: 'Shared' });

    // Viewer (workspace:read) can list.
    const read = await viewer.get<CollectionsBody>(m(orgId, '/collections'));
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.collections).toHaveLength(1);

    // Viewer lacks workspace:write → create/upload denied fail-closed.
    const write = await viewer.post(m(orgId, '/collections'), { name: 'Nope' });
    expect(write.status).toBe(403);
    expect(write.body.error).toBe('forbidden_scope');
    const upload = await viewer.post(m(orgId, '/assets'), { contentBase64: PNG_1x1, contentType: 'image/png', name: 'v.png' });
    expect(upload.status).toBe(403);
  });

  it('a non-member (different tenant) is fail-closed (404 — org not in their tenant)', async () => {
    const { orgId } = await ownerWithViewer();
    const stranger = client();
    await signup(stranger); // fresh anon tenant
    const r = await stranger.get(m(orgId, '/collections'));
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('not_found');
    const w = await stranger.post(m(orgId, '/collections'), { name: 'x' });
    expect(w.status).toBe(404);
    expect(w.body.error).toBe('not_found');
  });
});

describe('media library — followup hardening', () => {
  it('rejects a disallowed contentType (415: text/html, svg) and invalid base64 (400)', async () => {
    const { owner, orgId } = await ownerWithViewer();
    const html = await owner.post(m(orgId, '/assets'), { contentBase64: Buffer.from('<script>alert(1)</script>').toString('base64'), contentType: 'text/html', name: 'x.html' });
    expect(html.status, JSON.stringify(html.body)).toBe(415);
    const svg = await owner.post(m(orgId, '/assets'), { contentBase64: Buffer.from('<svg onload="alert(1)"/>').toString('base64'), contentType: 'image/svg+xml', name: 'x.svg' });
    expect(svg.status).toBe(415);
    const bad = await owner.post(m(orgId, '/assets'), { contentBase64: 'not valid base64 @@@', contentType: 'image/png', name: 'x.png' });
    expect(bad.status).toBe(400);
  });

  it('ADR 0352 D7: real MP4 and WebM video upload; an .mp4 or .webm holding HTML is refused', async () => {
    const { owner, orgId } = await ownerWithViewer();
    // ISO base media: a box size, then `ftyp`. WebM: the EBML magic.
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32)]);
    const okMp4 = await owner.post<AssetView & { contentType?: string }>(m(orgId, '/assets'), { contentBase64: mp4.toString('base64'), contentType: 'video/mp4', name: 'clip.mp4' });
    expect(okMp4.status, JSON.stringify(okMp4.body)).toBe(201);
    expect(okMp4.body.contentType).toBe('video/mp4');
    const bulk = await owner.post<{ results: Array<{ status: string }> }>(m(orgId, '/assets/bulk'), { items: [{ contentBase64: webm.toString('base64'), contentType: 'video/webm', name: 'clip.webm' }] });
    expect(bulk.status, JSON.stringify(bulk.body)).toBeLessThan(300);
    expect(bulk.body.results[0]).toMatchObject({ status: 'created' });
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    for (const [type, name] of [['video/mp4', 'x.mp4'], ['video/webm', 'x.webm']] as const) {
      const r = await owner.post<ApiErr & { details?: { reason?: string } }>(m(orgId, '/assets'), { contentBase64: html.toString('base64'), contentType: type, name });
      expect(r.status, `${type}: ${JSON.stringify(r.body)}`).toBe(415);
      expect(r.body.details?.reason).toBe('type_mismatch');
    }
  });

  it('an EDITOR (non-owner) can write; a same-tenant member of ANOTHER org is denied (403)', async () => {
    // Owner with two orgs in one tenant; Bob is an EDITOR of orgA only.
    const tenantId = `org:test-${Date.now()}-${n++}`;
    const owner = client();
    await signup(owner, { tenantId });
    const bob = client();
    const bobUser = await signup(bob, { tenantId });
    const orgA = (await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'A' })).body.orgId;
    const orgB = (await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'B' })).body.orgId;
    const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgA)}/members`, { displayName: 'Bob', subject: bobUser.userId, roles: ['editor'] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);

    // Editor of A (not owner) holds workspace:write → can create in A.
    const write = await bob.post(m(orgA, '/collections'), { name: 'Editorial' });
    expect(write.status, JSON.stringify(write.body)).toBe(201);

    // Bob is NOT a member of orgB (same tenant) → per-org authority fails closed.
    const crossRead = await bob.get(m(orgB, '/collections'));
    expect(crossRead.status).toBe(403);
    expect(crossRead.body.error).toBe('forbidden_scope');
    const crossWrite = await bob.post(m(orgB, '/collections'), { name: 'x' });
    expect(crossWrite.status).toBe(403);
  });

  it('uncategorized filter is applied server-side (?collectionId=none)', async () => {
    const { owner, orgId } = await ownerWithViewer();
    const col = (await owner.post<CollectionView>(m(orgId, '/collections'), { name: 'C' })).body.collectionId;
    await owner.post(m(orgId, '/assets'), { contentBase64: PNG_1x1, contentType: 'image/png', name: 'in.png', collectionId: col });
    await owner.post(m(orgId, '/assets'), { contentBase64: PNG_1x1, contentType: 'image/png', name: 'out.png' });
    const uncat = await owner.get<AssetsBody>(m(orgId, '/assets?collectionId=none'));
    expect(uncat.body.assets).toHaveLength(1);
    expect(uncat.body.assets[0].name).toBe('out.png');
  });
});

describe('media library — width and height on the record (#5928 ask 4)', () => {
  // Real 5×3 fixtures (see test/media-image-dimensions.test.ts for how they were made).
  const JPEG_5x3 = '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAABaADAAQAAAABAAAAAwAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAwAFAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A77w54B8G+LNa1DRNd0iCWx0eEC0ijXyBEE1DULBQPJ2EgW1jboASR8hb77uzdr/woL4R/wDQvp/3/uP/AI5UPw5/5G/xF/1xb/0+a3Xs9fofC2DoyyzDSlBNuEG3ZatxTbfm3qz4L/WTMaN6VLEzjFbJTkkvRJn/2Q==';
  const WEBP_5x3 = 'UklGRlQAAABXRUJQVlA4IEgAAADwAQCdASoFAAMAAsBMJbACdAD0kBm9oAAAywst0f8Af1FP6WI+P2MIx234jfQPPhy4ZBLamgRBj22ZhUl/ltMQ7ig+lEIAAAA=';
  interface Dimmed { assetId: string; width?: number; height?: number }
  it('single and bulk uploads come back with width and height, read from the header; a non-image has none', async () => {
    const { owner, orgId } = await ownerWithViewer();
    const one = await owner.post<Dimmed>(m(orgId, '/assets'), { contentBase64: PNG_1x1, contentType: 'image/png', name: 'dot.png' });
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    expect([one.body.width, one.body.height]).toEqual([1, 1]);
    // A JPEG declared as PNG is relabelled (ADR 0818 §2) and still measured.
    const jpg = await owner.post<Dimmed>(m(orgId, '/assets'), { contentBase64: JPEG_5x3, contentType: 'image/png', name: 'photo.png' });
    expect(jpg.status, JSON.stringify(jpg.body)).toBe(201);
    expect([jpg.body.width, jpg.body.height]).toEqual([5, 3]);
    const bulk = await owner.post<{ results: Array<{ status: string; asset?: Dimmed }> }>(m(orgId, '/assets/bulk'), {
      items: [{ contentBase64: WEBP_5x3, contentType: 'image/webp', name: 'w.webp' }, { contentBase64: Buffer.from('hello').toString('base64'), contentType: 'text/plain', name: 'n.txt' }],
    });
    expect(bulk.status).toBe(207);
    expect(bulk.body.results.map((r) => r.status)).toEqual(['created', 'created']);
    expect([bulk.body.results[0]!.asset!.width, bulk.body.results[0]!.asset!.height]).toEqual([5, 3]);
    expect(bulk.body.results[1]!.asset!.width).toBeUndefined();
    // The read routes carry them too.
    const read = await owner.get<Dimmed>(m(orgId, `/assets/${encodeURIComponent(jpg.body.assetId)}`));
    expect([read.body.width, read.body.height]).toEqual([5, 3]);
    const list = await owner.get<{ assets: Dimmed[] }>(m(orgId, '/assets'));
    expect(list.body.assets.find((a) => a.assetId === one.body.assetId)).toMatchObject({ width: 1, height: 1 });
  });
});

describe('media library — opt-in keyset paging (#5928)', () => {
  it('without limit/cursor the list is the whole org list (unchanged shape); with them, pages + nextCursor + total', async () => {
    const { owner, orgId } = await ownerWithViewer();
    // Distinct bytes per upload (same bytes in one collection context would dedup).
    const png = (i: number): string => Buffer.concat([Buffer.from(PNG_1x1, 'base64'), Buffer.from([i])]).toString('base64');
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const up = await owner.post<AssetView>(m(orgId, '/assets'), { contentBase64: png(i), contentType: 'image/png', name: `p${i}.png` });
      expect(up.status, JSON.stringify(up.body)).toBe(201);
      ids.push(up.body.assetId);
    }
    const whole = await owner.get<AssetsBody & { nextCursor?: string }>(m(orgId, '/assets'));
    expect(whole.body.assets.map((a) => a.assetId).sort()).toEqual([...ids].sort());
    expect(Object.keys(whole.body)).toEqual(['assets']);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await owner.get<AssetsBody & { nextCursor?: string; total?: number }>(m(orgId, `/assets?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
      expect(page.status).toBe(200);
      expect(page.body.total).toBe(5);
      expect(page.body.assets.length).toBeLessThanOrEqual(2);
      expect(page.body.assets[0]?.serveUrl).toBeTruthy();
      seen.push(...page.body.assets.map((a) => a.assetId));
      cursor = page.body.nextCursor;
    } while (cursor);
    expect(seen.sort()).toEqual([...ids].sort());
    expect((await owner.get(m(orgId, '/assets?limit=lots'))).status).toBe(400);
    const cols = await owner.get<CollectionsBody & { nextCursor?: string }>(m(orgId, '/collections?limit=10'));
    expect(cols.status).toBe(200);
    expect(cols.body.collections).toEqual([]);
  });
});
