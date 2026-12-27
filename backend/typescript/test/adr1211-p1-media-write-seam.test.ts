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
 *    `p` they include it; so do the Library's list, open and revisions, and a knowledge
 *    import of a media folder;
 *  - `/media/upload`: `orgId: B` as `a` (404, quota unchanged); `ownerSubject: P` as
 *    `p` (201, stamped, `orgId` derived); nothing (stamped root);
 *  - the node surface copy (D5.3, as corrected): an unstamped scratch token copied
 *    into A takes A; a token stamped for B is 404; a P-stamped token keeps P;
 *  - a feature that takes an asset id (AI edits, creative briefs, renders, the product
 *    check) reads it as the person asking, and what it makes stays in the project;
 *  - a feature that takes a file's token (a page's share image, a product, a profile, a
 *    document export) asks the same question, and keeps what the record already held;
 *  - alt text, a campaign's list of linked files and a page's `total` follow the same rule;
 *  - a video made from a project's picture, and its job, stay in the project;
 *  - a page of the library answers someone outside the project as if its files were not there;
 *  - a run opens those files for its acting user, or for the person who started it, and
 *    not for whoever set up its trigger or schedule.
 *
 * Sabotage witnesses are recorded in the P1 PR body.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createWorkspace, createMember, createOrg } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { resolveMediaAsset, storeMediaAsset, type MediaOwner } from '../src/host/inMemorySurfaces.js';
import { addProjectMember, createProject, deleteProject, removeProjectMember, setProjectVisibility } from '../src/features/projects/projectsService.js';
import { invalidatePrivateProjects } from '../src/host/runProjectAccess.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { getArtifact, listArtifactRevisions, listArtifacts } from '../src/host/artifactProjection.js';
import { createAsset, createCollection as createMediaCollection, getAsset, listAssets, ownerOfDerived } from '../src/features/media/mediaService.js';
import { createCollection as createKbCollection, ingestMediaCollection, listDocuments } from '../src/features/kb/kbService.js';
import { MEDIA_LIST_TOOL_ID } from '../src/features/media/agentTools.js';
import { buildMediaSurface } from '../src/features/media/surface.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { stepFailure, stepInRun, stepInSubWorkflow } from './helpers/subWorkflowStep.js';
import { Resvg } from '@resvg/resvg-js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { imageToVideo, resolveVideoJob } from '../src/features/creative-video/videoService.js';
import { getJob } from '../src/features/creative-video/entities/videoJob.js';
import { buildCreativeVideoSurface } from '../src/features/creative-video/surface.js';
import type { VideoAdapter } from '../src/features/creative-video/host/videoProviderAdapter.js';
import { FIDELITY_RULESET_VERSION, recordVerdict } from '../src/host/creativeFidelity/index.js';
import { createProduct } from '../src/features/commerce/commerceService.js';
import JSZip from 'jszip';
import { createPage } from '../src/features/cms/cmsService.js';
import { addVersion, createDocument } from '../src/features/documents/documentsService.js';
import { buildDocumentsSurface } from '../src/features/documents/surface.js';
import { createBrief } from '../src/features/creative-briefs/creativeBriefsService.js';
import { briefToSharedMarkdown } from '../src/features/creative-briefs/routes.js';
import { buildCreativeBriefsSurface } from '../src/features/creative-briefs/surface.js';
import { checkFidelity, composeProductShot, protectionMask } from '../src/features/creative-briefs/fidelityService.js';
import { setGroundingSettings } from '../src/features/creative-briefs/groundingSettings.js';
import type { Storage } from '../src/storage/storage.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { ACCESSIBILITY_ALT_TEXT_TOOL_ID } from '../src/features/accessibility/agentTools.js';
import { buildAccessibilitySurface } from '../src/features/accessibility/surface.js';
import { createBrief as createCampaignBrief } from '../src/features/campaign-brief/briefService.js';
import { attachCampaignAssets, finalizeFromBrief, getCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import { buildCampaignStudioSurface } from '../src/features/campaign-orchestration/surface.js';
import { CREATIVE_BRIEFS_GET_TOOL_ID } from '../src/features/creative-briefs/agentTools.js';
import type { CreativeRender } from '../src/features/creative-briefs/render/renderService.js';
import type { BundleScope } from '../src/host/inMemorySurfaces.js';
import { publishBrandAsset } from '../src/host/brandAssets.js';
import { addPortfolioToken, setAvatarToken } from '../src/features/profiles/profilesService.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** A distinct valid PNG per call (a tEXt-free trailing byte after IEND is still a PNG to the sniffer). */
let pngN = 0;
const uniquePng = (): string => Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.from([pngN++ % 256, (pngN >> 8) % 256])]).toString('base64');

let BASE = '';
let server: http.Server;
let storage: Storage;
let policyResolver: HostAdapterSuite['providerPolicyResolver'];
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
  process.env.OPENWOP_RATELIMIT_DISABLED = 'true'; // more than 60 writes a minute
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  policyResolver = (app.locals.hostSuite as HostAdapterSuite).providerPolicyResolver;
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

  it('the Library: a gets the P asset in no list and by no id; p does, and a sees it once the project is open', async () => {
    const r = await createIn(cookie.p, orgA, { ownerSubject: Pown() });
    const plain = await createIn(cookie.p, orgA);
    const [ofP, ofA] = [`media:${r.body.assetId}`, `media:${plain.body.assetId}`];
    const listed = async (uid: string): Promise<boolean[]> => {
      const ids = (await listArtifacts(ws, uid)).map((x) => x.artifactId);
      return [ids.includes(ofP), ids.includes(ofA)];
    };
    const opened = async (uid: string): Promise<boolean[]> => Promise.all([ofP, ofA].map(async (id) => (await getArtifact(ws, uid, id)) !== null));
    expect([await listed(userId.p), await opened(userId.p)]).toEqual([[true, true], [true, true]]);
    expect([await listed(userId.a), await opened(userId.a)]).toEqual([[false, true], [false, true]]);
    expect(await listArtifactRevisions(ws, userId.a, ofP)).toBeNull();
    await setProjectVisibility(ws, projectP, 'org');
    try { expect([await listed(userId.a), await opened(userId.a)]).toEqual([[true, true], [true, true]]); }
    finally { await setProjectVisibility(ws, projectP, 'private'); }
  });

  it('a project check that fails leaves its file out of the Library and keeps the rest', async () => {
    const r = await createIn(cookie.p, orgA, { ownerSubject: Pown() });
    const plain = await createIn(cookie.p, orgA);
    const storage = hostExtStorage();
    const get = storage.kvGet.bind(storage);
    const spy = vi.spyOn(storage, 'kvGet').mockImplementation(async (...args) => {
      if (args[0].includes(projectP)) throw new Error('storage unavailable');
      return get(...args);
    });
    try {
      const ids = (await listArtifacts(ws, userId.p)).map((x) => x.artifactId);
      expect([ids.includes(`media:${r.body.assetId}`), ids.includes(`media:${plain.body.assetId}`)]).toEqual([false, true]);
    } finally { spy.mockRestore(); }
  });

  it('a knowledge import of a media folder takes only the files its caller can open', async () => {
    const imported = async (uid: string): Promise<string[]> => {
      const folder = (await createMediaCollection(ws, orgA, `Launch notes ${uid}`, userId.p)).collectionId;
      for (const [name, owner] of [['open.txt', undefined], ['launch.txt', Pown()]] as const) {
        const stored = await storeMediaAsset(ws, { contentBase64: Buffer.from(`Notes of ${name} for ${uid}.`).toString('base64'), contentType: 'text/plain', owner: { orgId: orgA, ...(owner ? { ownerSubject: owner } : {}) } });
        await createAsset({ tenantId: ws, orgId: orgA, collectionId: folder, name, contentType: 'text/plain', sizeBytes: stored.bytes, storageRef: stored.token, serveToken: stored.token, uploadedBy: userId.p, ...(owner ? { ownerSubject: owner } : {}) });
      }
      const kb = await createKbCollection(ws, orgA, uid, { name: `Import ${uid}` });
      const out = await ingestMediaCollection(ws, orgA, uid, kb.collectionId, folder, { subject: uid });
      expect(out.skipped).toEqual([]);
      return (await listDocuments(ws, orgA, kb.collectionId, { subject: uid })).map((d) => d.title).sort();
    };
    expect(await imported(userId.p)).toEqual(['launch.txt', 'open.txt']);
    expect(await imported(userId.a)).toEqual(['open.txt']);
  });
});

describe('ADR 1211 D5.1 — what is said about a file follows its project', () => {
  beforeAll(async () => {
    for (const id of ['accessibility', 'campaign-orchestration']) {
      const toggle = getToggleDefault(id);
      if (!toggle) throw new Error(`no ${id} toggle`);
      await saveConfig({ ...toggle, status: 'on' }, 'test');
    }
  });
  const made = async (c: string, orgId: string, extra: Record<string, unknown> = {}): Promise<View> => {
    const r = await createIn(c, orgId, extra);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };

  it('a page has no total for someone the organization hides a file from', async () => {
    await made(cookie.p, orgA, { ownerSubject: Pown() });
    await made(cookie.b, orgB);
    const routeTotal = async (c: string, orgId: string): Promise<unknown> => {
      const r = await call<{ total?: number }>(c, 'GET', `${M(orgId)}/assets?limit=5`);
      expect(r.status).toBe(200);
      return typeof r.body.total;
    };
    const toolTotal = async (uid: string, orgId: string): Promise<unknown> => {
      const out = await createAgentToolProvider({ tenantId: ws, runId: 'run-adr1211-total', actingUserId: uid }).executeTool({ name: MEDIA_LIST_TOOL_ID, input: { orgId } });
      return typeof (JSON.parse(out.content) as { total?: number }).total;
    };
    // `b` works in the other client, which has no private project: nothing is hidden there.
    expect([await routeTotal(cookie.a, orgA), await routeTotal(cookie.p, orgA), await routeTotal(cookie.b, orgB)]).toEqual(['undefined', 'number', 'number']);
    expect([await toolTotal(userId.a, orgA), await toolTotal(userId.p, orgA), await toolTotal(userId.b, orgB)]).toEqual(['undefined', 'number', 'number']);
  });

  it('a search and a page walk answer someone outside the project as if its files were not there', async () => {
    interface Page { assets: Array<View & { name: string }>; nextCursor?: string }
    const open = await made(cookie.a, orgA, { name: 'visible.png' });
    const hidden = [await made(cookie.p, orgA, { ownerSubject: Pown(), name: 'zebracrossing-1.png', tags: ['quokka'] }), await made(cookie.p, orgA, { ownerSubject: Pown(), name: 'zebracrossing-2.png', tags: ['quokka'] })];
    const page = async (c: string, q: string): Promise<Page> => {
      const r = await call<Page>(c, 'GET', `${M(orgA)}/assets?${q}`);
      expect(r.status).toBe(200);
      return r.body;
    };
    const tool = async (uid: string, input: Record<string, unknown>): Promise<string> =>
      (await createAgentToolProvider({ tenantId: ws, runId: 'run-adr1211-page', actingUserId: uid }).executeTool({ name: MEDIA_LIST_TOOL_ID, input: { orgId: orgA, limit: 1, ...input } })).content;
    // The whole answer is the same, cursor included, for the hidden name and for a made-up one.
    expect(await page(cookie.a, 'limit=1&q=zebracrossing')).toEqual(await page(cookie.a, 'limit=1&q=no-such-name'));
    expect(await page(cookie.a, 'limit=1&tag=quokka')).toEqual(await page(cookie.a, 'limit=1&tag=no-such-tag'));
    expect(await tool(userId.a, { q: 'zebracrossing' })).toBe(await tool(userId.a, { q: 'no-such-name' }));
    for (const q of ['q=zebracrossing', 'tag=quokka']) expect((await page(cookie.p, `limit=1&${q}`)).assets).toHaveLength(1);
    expect(await tool(userId.p, { q: 'zebracrossing' })).toContain('zebracrossing-');

    const walk = async (c: string): Promise<{ sizes: number[]; ids: string[]; cursors: string }> => {
      const [sizes, ids, cursors]: [number[], string[], string[]] = [[], [], []];
      let cursor: string | undefined;
      do {
        const p: Page = await page(c, `limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        sizes.push(p.assets.length);
        ids.push(...p.assets.map((x) => x.assetId));
        cursor = p.nextCursor;
        if (cursor) cursors.push(Buffer.from(cursor.slice(2), 'base64url').toString('utf8')); // `k.` and the last row's key
      } while (cursor && sizes.length < 300);
      return { sizes, ids, cursors: cursors.join('\n') };
    };
    const whole = async (c: string): Promise<string[]> => (await page(c, '')).assets.map((x) => x.assetId);
    const [a, p] = [await walk(cookie.a), await walk(cookie.p)];
    expect(a.ids).toEqual(await whole(cookie.a));
    expect(a.ids[0]).toBe(open.assetId); // the two newer files are passed over, not shown as empty pages
    // The page after the last visible file is empty for everyone, so it says nothing.
    for (const { sizes, ids } of [a, p]) expect(sizes).toEqual([...ids.map(() => 1), 0]);
    expect(a.cursors).toContain(encodeURIComponent(open.assetId)); // the ids are readable there, so the next line can fail
    for (const h of hidden) expect(a.cursors).not.toContain(encodeURIComponent(h.assetId));
    expect(p.ids).toEqual(await whole(cookie.p));
    expect(p.ids).toEqual(expect.arrayContaining(hidden.map((h) => h.assetId)));
  });

  it('alt text describes only an image the person can open: the tool and a run', async () => {
    const { assetId } = await made(cookie.p, orgA, { ownerSubject: Pown() });
    const tool = async (uid: string): Promise<string> =>
      (await createAgentToolProvider({ tenantId: ws, runId: 'run-adr1211-alt', actingUserId: uid }).executeTool({ name: ACCESSIBILITY_ALT_TEXT_TOOL_ID, input: { orgId: orgA, assetId } })).content;
    const run = async (who: Partial<BundleScope>): Promise<string> =>
      buildAccessibilitySurface({ tenantId: ws, runId: 'run-adr1211-alt', ...who }).generateAltText!({ orgId: orgA, assetId }).then(() => 'described', (e: unknown) => (e as Error).message);
    // This host has no vision model, so opening the image ends at that refusal.
    expect(await tool(userId.a)).toContain('Asset not found.');
    expect(await tool(userId.p)).not.toContain('not found');
    expect(await run({ actingUserId: userId.a })).toBe('Asset not found.');
    expect(await run({ actingUserId: userId.p })).not.toContain('not found');
    expect(await run({ orgScopeSubject: userId.p, orgScopeSubjectStartedRun: true })).not.toContain('not found');
    for (const who of [{ orgScopeSubject: userId.p }, {}]) expect(await run(who)).toBe('Asset not found. This run has no person, so it cannot open images from private projects.');
  });

  it('a campaign names a linked file only to someone who can open it: the route and a run', async () => {
    const [secret, open] = [await made(cookie.p, orgA, { ownerSubject: Pown(), name: 'secret.png' }), await made(cookie.a, orgA, { name: 'open.png' })];
    const { id } = await finalizeFromBrief(ws, await createCampaignBrief(ws, orgA, userId.p, { name: 'Launch', productName: 'Lamp' }), userId.p);
    await attachCampaignAssets(ws, id, [secret.assetId, open.assetId]);
    const campaign = (await getCampaign(ws, id))!;
    const at = new Date().toISOString();
    const runId = 'run-adr1211-links';
    await storage.insertRun({ runId, workflowId: 'w', tenantId: ws, status: 'running', inputs: {}, configurable: {}, metadata: { campaignOrchestration: stampCampaignRun(campaign, { role: 'stage' }) }, createdAt: at, updatedAt: at });
    const names = (body: unknown): unknown => (body as { links: { assets: unknown } }).links.assets;
    const route = async (c: string): Promise<unknown> => names((await call(c, 'GET', `/host/openwop-app/campaign-orchestration/campaigns/${encodeURIComponent(id)}/links`)).body);
    const run = async (who: Partial<BundleScope>): Promise<unknown> => names(await buildCampaignStudioSurface({ tenantId: ws, runId, ...who }).links!({}));
    const opened = { assetId: open.assetId, state: 'linked', name: 'open.png' };
    const all = { status: 'ok', items: [{ assetId: secret.assetId, state: 'linked', name: 'secret.png' }, opened] };
    const some = { status: 'ok', items: [{ assetId: secret.assetId, state: 'unavailable' }, opened] };
    expect([await route(cookie.a), await route(cookie.p)]).toEqual([some, all]);
    expect([await run({ actingUserId: userId.a }), await run({ actingUserId: userId.p })]).toEqual([some, all]);
    expect([await run({ orgScopeSubject: userId.p, orgScopeSubjectStartedRun: true }), await run({ orgScopeSubject: userId.p }), await run({})]).toEqual([all, some, some]);
  });
});

/** Someone who can open project P and holds no write in the organization. */
const projectReader = async (name: string): Promise<string> => {
  const { userId: id } = await upsertFromPrincipal({ tenantId: ws, principalId: `oidc:adr1211p1-${name}`, source: 'oidc' });
  for (const orgId of [ws, orgA]) await createMember({ tenantId: ws, orgId, subject: id, displayName: name, roles: ['viewer'] });
  await addProjectMember(ws, projectP, `user:${id}`, 'observer');
  return id;
};
/** The metadata of a run `subject` started from a board card, and of one they approved. */
const cardRun = (subject: string): Record<string, unknown> => ({ orgScopeSubject: subject, orgScopeSubjectStartedRun: true, kanbanWorkItem: { workItemId: 'w1' } });
const approvedRun = (subject: string): Record<string, unknown> => ({ orgScopeSubject: subject, orgScopeSubjectStartedRun: true, approval: { approvalId: 'a1' } });
/** Why a step failed for `subject`, each way a run can be theirs: in that run, and in a sub-workflow of it. */
const failures = async (subject: string, typeId: string, inputs: () => Record<string, unknown>, tenantId = ws, ways: readonly string[] = ['direct', 'card', 'approval']): Promise<Record<string, string | undefined>> => {
  const out: Record<string, string | undefined> = {};
  for (const [how, metadata] of [['direct', { actingUserId: subject }], ['card', cardRun(subject)], ['approval', approvedRun(subject)]] as const) {
    if (!ways.includes(how)) continue;
    out[how] = await stepFailure(await stepInRun(policyResolver, tenantId, metadata, typeId, inputs()));
    out[`${how}, sub-workflow`] = await stepFailure((await stepInSubWorkflow(tenantId, metadata, typeId, inputs())).childRunId);
  }
  return out;
};
const everyWay = (message: string | undefined): Record<string, string | undefined> =>
  Object.fromEntries(['direct', 'card', 'approval'].flatMap((how) => [[how, message], [`${how}, sub-workflow`, message]]));
const NO_ORG_WRITE = 'Missing required scope: workspace:write';
const NO_PROJECT_WRITE = 'Owning project not found in this organization.';
/** The runs someone acts in: their own, their board card's, and a sub-workflow of each. */
const acting = async (subject: string, typeId: string, inputs: () => Record<string, unknown>, tenantId: string): Promise<Array<string | undefined>> => {
  const why = await failures(subject, typeId, inputs, tenantId, ['direct', 'card']);
  return [why.direct, why['direct, sub-workflow'], why.card, why['card, sub-workflow']];
};
/** A personal workspace's root organization, with a project in it and two keys: one reads, one writes too. */
const personalRoot = async (name: string) => {
  const tenantId = `user:adr1211p1-${name}`;
  const key = async (scopes: string[]): Promise<string> => `apikey:${(await issueApiKey({ tenantId, name: 'k', createdBy: tenantId, scopes })).key.keyId}`;
  const ownerSubject = { kind: 'project' as const, id: (await createProject(tenantId, tenantId, { name: 'Launch' }, tenantId)).id };
  return { at: { tenantId, orgId: tenantId }, ownerSubject, reads: await key(['workspace:read']), writes: await key(['workspace:read', 'workspace:write']) };
};

describe('ADR 1211 D5.1 — a video made from a picture stays in its project', () => {
  beforeAll(async () => {
    process.env.OPENWOP_MEDIA_DAILY_VIDEO_JOBS = 'unlimited'; // the shipped cap stops at the fourth job of the day
    for (const id of ['creative-video', 'creative-video.t2v']) {
      const toggle = getToggleDefault(id);
      if (!toggle) throw new Error(`no ${id} toggle`);
      await saveConfig({ ...toggle, status: 'on' }, 'test');
    }
  });
  afterAll(() => { delete process.env.OPENWOP_MEDIA_DAILY_VIDEO_JOBS; });
  /** A checked product shot: only one with a stored `pass` may be animated. */
  const shot = async (name: string, contentBase64: string, ownerSubject?: { kind: 'project'; id: string }, at = { tenantId: ws, orgId: orgA }): Promise<string> => {
    const sha = createHash('sha256').update(Buffer.from(contentBase64, 'base64')).digest('hex');
    const { token } = await storeMediaAsset(at.tenantId, { contentBase64, contentType: 'image/png', owner: { orgId: at.orgId, ...(ownerSubject ? { ownerSubject } : {}) } });
    const verdictId = `fvd:adr1211-${name}`;
    const sources = [{ assetId: 'masset:x', sha256: 'a'.repeat(64) }];
    const { assetId } = await createAsset({
      ...at, name: `${name}.png`, contentType: 'image/png', sizeBytes: 70, storageRef: token, serveToken: token, uploadedBy: userId.p, contentHash: sha, lineage: { generatedBy: 'ai' },
      grounding: { mode: 'composite', productId: 'prod:lamp', sources, provider: 'openwop', model: 'r', op: 'render', fidelity: { verdictId, outcome: 'pass', rulesetVersion: FIDELITY_RULESET_VERSION } }, ...(ownerSubject ? { ownerSubject } : {}),
    });
    await recordVerdict({ verdictId, ...at, assetId, assetSha256: sha, productId: 'prod:lamp', mode: 'composite', sources, checks: [], outcome: 'pass', rulesetVersion: FIDELITY_RULESET_VERSION, checkedAt: '2026-12-23T00:00:00Z' });
    return assetId;
  };

  it('the request, the finished video and its job follow the picture: the routes and a run', async () => {
    const bytes = uniquePng();
    // The same bytes twice: once in the project, once open to the organization.
    const [secret, open] = [await shot('secret', bytes, Pown()), await shot('open', bytes)];
    let submits = 0;
    const adapter: VideoAdapter = {
      async hasConnection() { return true; },
      async submitJob() { submits += 1; return { ok: true, value: { providerJobId: `p-${submits}` } }; },
      async pollJob() { return { ok: true, value: { status: 'completed', resultUrl: 'https://example.invalid/out.mp4' } }; },
      async downloadResult() { return { ok: true, value: { base64: Buffer.from('fake-mp4-adr1211').toString('base64'), bytes: 16, contentType: 'video/mp4' } }; },
    };
    const animate = async (uid: string, sourceAssetId: string): Promise<{ jobId: string; assetId: string }> => {
      const out = await imageToVideo({ storage, tenantId: ws, runId: 'run-adr1211-video', actingUserId: uid, orgId: orgA }, { tenantId: ws, orgId: orgA, sourceAssetId, prompt: 'Slow spin.', createdBy: uid, reader: { subject: uid } }, adapter);
      if (out.status !== 'completed') throw new Error(JSON.stringify(out));
      return out;
    };
    await expect(animate(userId.a, secret)).rejects.toMatchObject({ httpStatus: 404, message: 'Source image not found.' });
    expect(submits, 'refused before any spend').toBe(0);

    const made = await animate(userId.p, secret);
    const video = (await getAsset(ws, orgA, made.assetId))!;
    expect(video.ownerSubject).toEqual(Pown());
    expect((await resolveMediaAsset(video.serveToken))!.ownerSubject).toEqual(Pown());
    // Someone animating the open copy gets their own video, though both providers' answers are the same bytes.
    const other = await animate(userId.a, open);
    expect(other.assetId).not.toBe(made.assetId);
    expect((await getAsset(ws, orgA, other.assetId))!.ownerSubject).toBeUndefined();
    expect(await animate(userId.p, secret), 'the same request is still one job').toEqual(made);
    expect(submits).toBe(2);

    const jobs = `/host/openwop-app/creative-video/orgs/${encodeURIComponent(orgA)}/jobs`;
    const listed = async (c: string): Promise<boolean[]> => {
      const ids = (await call<{ jobs: Array<{ jobId: string }> }>(c, 'GET', jobs)).body.jobs.map((j) => j.jobId);
      return [ids.includes(made.jobId), ids.includes(other.jobId)];
    };
    expect([await listed(cookie.a), await listed(cookie.p)]).toEqual([[false, true], [true, true]]);
    const one = async (c: string): Promise<number> => (await call(c, 'GET', `${jobs}/${encodeURIComponent(made.jobId)}`)).status;
    expect([await one(cookie.a), await one(cookie.p)]).toEqual([404, 200]);

    const surface = (who: Partial<BundleScope>) => buildCreativeVideoSurface({ tenantId: ws, runId: 'run-adr1211-video', ...who });
    const status = async (who: Partial<BundleScope>): Promise<unknown> => (await surface(who).getVideoStatus!({ orgId: orgA, jobId: made.jobId })).success;
    // Past the picture, a run stops at the missing provider connection: a new prompt is a new job.
    const request = (who: Partial<BundleScope>): Promise<unknown> => surface(who).imageToVideo!({ orgId: orgA, sourceAssetId: secret, prompt: 'Zoom in.' }).then((r) => r.error, (e: unknown) => (e as Error).message);
    const started = { orgScopeSubject: userId.p, orgScopeSubjectStartedRun: true }, setUp = { orgScopeSubject: userId.p };
    expect([await status({ actingUserId: userId.a }), await status({ actingUserId: userId.p }), await status(started), await status(setUp)]).toEqual([false, true, true, false]);
    expect([await request({ actingUserId: userId.a }), await request({ actingUserId: userId.p }), await request(started), await request(setUp)])
      .toEqual(['Source image not found.', 'no_connection', 'no_connection', 'Source image not found. This run has no person, so it cannot open images from private projects.']);
  });

  it('a video step needs write in the organization, however the run was started', async () => {
    const sourceAssetId = await shot('floor', uniquePng(), Pown());
    const inputs = () => ({ orgId: orgA, sourceAssetId, prompt: `Turn ${pngN++}.` });
    const node = 'feature.creative-video.nodes.image-to-video';
    expect(await failures(await projectReader('video-reader'), node, inputs)).toEqual(everyWay(NO_ORG_WRITE));
    // Someone who has it gets as far as the missing provider connection.
    expect(await failures(userId.p, node, inputs)).toEqual(everyWay('Image-to-video failed: no_connection'));
  }, 60_000);

  it('a video step asks about the project in a sub-workflow as in the direct run', async () => {
    const { at, ownerSubject, reads, writes } = await personalRoot('video');
    const sourceAssetId = await shot('root', uniquePng(), ownerSubject, at);
    const steps = (key: string) => acting(key, 'feature.creative-video.nodes.image-to-video', () => ({ orgId: at.orgId, sourceAssetId, prompt: `Turn ${pngN++}.` }), at.tenantId);
    expect(await steps(reads), 'reads').toEqual(Array(4).fill(NO_PROJECT_WRITE));
    expect(await steps(writes), 'writes').toEqual(Array(4).fill('Image-to-video failed: no_connection'));
  }, 60_000);

  const provider = (done: () => boolean = () => true): { adapter: VideoAdapter; submits: () => number } => {
    let submits = 0;
    return {
      submits: () => submits,
      adapter: {
        async hasConnection() { return true; },
        async submitJob() { submits += 1; return { ok: true, value: { providerJobId: `q-${submits}` } }; },
        async pollJob() { return done() ? { ok: true, value: { status: 'completed', resultUrl: 'https://example.invalid/out.mp4' } } : { ok: false, error: 'not_ready' }; },
        async downloadResult() { return { ok: true, value: { base64: uniquePng(), bytes: 70, contentType: 'video/mp4' } }; },
      },
    };
  };
  const send = (uid: string, sourceAssetId: string, adapter: VideoAdapter): ReturnType<typeof imageToVideo> =>
    imageToVideo({ storage, tenantId: ws, runId: 'run-adr1211-video', actingUserId: uid, orgId: orgA }, { tenantId: ws, orgId: orgA, sourceAssetId, prompt: 'Slow spin.', createdBy: uid, reader: { subject: uid } }, adapter);

  it('a job in flight with no project on its row takes the one its picture is in now', async () => {
    let done = false;
    const { adapter, submits } = provider(() => done);
    const still = await shot('in-flight', uniquePng());
    const sent = await send(userId.p, still, adapter);
    expect(sent.status).toBe('pending');
    expect((await getJob(ws, orgA, sent.jobId))!.ownerSubject).toBeUndefined(); // the row an older version wrote
    expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${still}`, { ownerSubject: Pown() })).status).toBe(200);
    done = true;
    const resolve = (uid: string): ReturnType<typeof resolveVideoJob> => resolveVideoJob({ storage, tenantId: ws, runId: 'run-adr1211-video', actingUserId: uid, orgId: orgA }, ws, orgA, sent.jobId, uid, adapter);
    // The person outside finishes it with a status check, and is not told what it made.
    expect(await resolve(userId.a)).toBeNull();
    const job = (await resolve(userId.p))!;
    expect(job).toMatchObject({ status: 'completed', ownerSubject: Pown() });
    const video = (await getAsset(ws, orgA, job.assetId!))!;
    expect(video.ownerSubject).toEqual(Pown());
    expect((await resolveMediaAsset(video.serveToken))!.ownerSubject).toEqual(Pown());
    expect(submits()).toBe(1);
  });

  it('a video that went to a private project is no answer for someone asking from an open copy', async () => {
    let done = false;
    const { adapter, submits } = provider(() => done);
    const bytes = uniquePng();
    const [still, copy] = [await shot('moved', bytes), await shot('moved-copy', bytes)];
    const sent = await send(userId.p, still, adapter);
    expect(sent.status).toBe('pending');
    expect((await send(userId.a, copy, adapter)).jobId, 'both open: one job').toBe(sent.jobId);
    expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${still}`, { ownerSubject: Pown() })).status).toBe(200);
    // The first job is still in flight and its row names no project yet: they do not wait for it.
    const waiting = await send(userId.a, copy, adapter);
    expect(waiting.status).toBe('pending');
    expect(waiting.jobId).not.toBe(sent.jobId);
    done = true;
    const own = await send(userId.a, copy, adapter);
    if (own.status !== 'completed') throw new Error(JSON.stringify(own));
    expect(own.jobId).toBe(waiting.jobId);
    expect((await getAsset(ws, orgA, own.assetId))!.ownerSubject).toBeUndefined();
    const first = (await resolveVideoJob({ storage, tenantId: ws, runId: 'run-adr1211-video', actingUserId: userId.p, orgId: orgA }, ws, orgA, sent.jobId, userId.p, adapter))!;
    expect(first).toMatchObject({ status: 'completed', ownerSubject: Pown() });
    expect(first.assetId).not.toBe(own.assetId);
    // Now the first row names the project. The same answer, and no third job.
    expect([await send(userId.a, copy, adapter), await send(userId.a, copy, adapter)]).toEqual([own, own]);
    expect(submits(), 'one for the first request, one new').toBe(2);
  });

  it('a picture that moves while its video is fetched: the asker is not charged twice, a copy gets its own', async () => {
    const bytes = uniquePng();
    const [still, copy] = [await shot('late-move', bytes), await shot('late-move-copy', bytes)];
    let ready = false;
    let move = false;
    const { adapter: base, submits } = provider(() => ready);
    const adapter: VideoAdapter = {
      ...base,
      async downloadResult(url) {
        if (move) {
          move = false;
          expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${still}`, { ownerSubject: Pown() })).status).toBe(200);
        }
        return base.downloadResult(url);
      },
    };
    const sent = await send(userId.p, still, adapter);
    expect(sent.status).toBe('pending');
    [ready, move] = [true, true];
    // The copy's request is the one that finishes the first job, after the picture moved.
    const own = await send(userId.a, copy, adapter);
    if (own.status !== 'completed') throw new Error(JSON.stringify(own));
    expect(own.jobId).not.toBe(sent.jobId);
    expect((await getJob(ws, orgA, sent.jobId))!).toMatchObject({ status: 'completed', ownerSubject: Pown() });
    expect((await getAsset(ws, orgA, own.assetId))!.ownerSubject).toBeUndefined();
    expect(submits()).toBe(2);

    // The asker's own picture moves in the same way: one job, one charge.
    const again = await shot('late-own', uniquePng());
    const mover: VideoAdapter = { ...base, async downloadResult(url) { await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${again}`, { ownerSubject: Pown() }); return base.downloadResult(url); } };
    const mine = await send(userId.p, again, mover);
    expect(mine.status).toBe('completed');
    expect((await getJob(ws, orgA, mine.jobId))!.ownerSubject).toEqual(Pown());
    expect(submits()).toBe(3);
  });

  it('a finished open video answers for its picture after the picture joins a project; one in another project never does', async () => {
    const { adapter, submits } = provider();
    const bytes = uniquePng();
    const still = await shot('older-row', bytes);
    // A picture with no project still has the old hash, so this is the row an older version wrote.
    const older = await send(userId.p, still, adapter);
    expect([older.status, submits()]).toEqual(['completed', 1]);
    expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${still}`, { ownerSubject: Pown() })).status).toBe(200);
    expect([await send(userId.p, still, adapter), await send(userId.p, still, adapter)]).toEqual([older, older]);
    expect(submits(), 'no second job').toBe(1);
    if (older.status !== 'completed') throw new Error(JSON.stringify(older));
    expect((await getAsset(ws, orgA, older.assetId))!.ownerSubject, 'the video stays where it is').toBeUndefined();

    // From other copies of the picture in the project: exactly one new job, for all of them.
    const copies = [await shot('older-copy-1', bytes, Pown()), await shot('older-copy-2', bytes, Pown())];
    const fromCopy = await send(userId.p, copies[0]!, adapter);
    expect(fromCopy.status).toBe('completed');
    expect(fromCopy.jobId).not.toBe(older.jobId);
    expect(await send(userId.p, copies[1]!, adapter)).toEqual(fromCopy);
    expect(submits()).toBe(2);

    // The video sits in another project: it is not handed to the picture's project.
    const other = await createProject(ws, orgA, { name: 'Elsewhere' }, userId.p);
    await addProjectMember(ws, other.id, `user:${userId.p}`, 'observer');
    await setProjectVisibility(ws, other.id, 'private');
    invalidatePrivateProjects(ws);
    expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${older.assetId}`, { ownerSubject: { kind: 'project', id: other.id } })).status).toBe(200);
    const own = await send(userId.p, still, adapter);
    expect(own, "the project's own video answers").toEqual(fromCopy);
    if (own.status !== 'completed') throw new Error(JSON.stringify(own));
    expect((await getAsset(ws, orgA, own.assetId))!.ownerSubject).toEqual(Pown());
    expect(submits()).toBe(2);
  });

  it('a picture that changes project between two requests: the same person pays once', async () => {
    const moveTo = async (assetId: string, ownerSubject: { kind: 'project'; id: string } | null): Promise<void> => {
      expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${assetId}`, { ownerSubject })).status).toBe(200);
    };
    // Into a project, once while the first submit is still on its way and again after it.
    let done = false;
    const { adapter: base, submits } = provider(() => done);
    const still = await shot('ask-again', uniquePng());
    let during: Awaited<ReturnType<typeof send>> | undefined;
    const adapter: VideoAdapter = {
      ...base,
      async submitJob(input) {
        const out = await base.submitJob(input);
        if (submits() > 1) return out;
        await moveTo(still, Pown());
        during = await send(userId.p, still, adapter);
        return out;
      },
    };
    const sent = await send(userId.p, still, adapter);
    expect(sent.status).toBe('pending');
    expect([during, await send(userId.p, still, adapter)]).toEqual([sent, sent]);
    done = true;
    const made = await send(userId.p, still, adapter);
    if (made.status !== 'completed') throw new Error(JSON.stringify(made));
    expect(made.jobId).toBe(sent.jobId);
    expect((await getAsset(ws, orgA, made.assetId))!.ownerSubject).toEqual(Pown());
    expect(await send(userId.p, still, adapter), 'finished: the same answer').toEqual(made);
    expect(submits()).toBe(1);

    // A submit the provider may have taken is never sent again, wherever the picture went.
    const lost = await shot('ask-lost', uniquePng());
    let lostSubmits = 0;
    const loses: VideoAdapter = { ...base, async submitJob() { lostSubmits += 1; return { ok: false, error: 'timeout' }; } };
    const unknown = await send(userId.p, lost, loses);
    expect(unknown).toMatchObject({ status: 'failed', error: 'submit_unconfirmed' });
    await moveTo(lost, Pown());
    expect(await send(userId.p, lost, loses)).toEqual(unknown);
    expect(lostSubmits).toBe(1);
  });

  it('a project deleted while its video is made does not start a second one', async () => {
    let done = false;
    const { adapter, submits } = provider(() => done);
    const { id } = await createProject(ws, orgA, { name: 'Short-lived' }, userId.p);
    await addProjectMember(ws, id, `user:${userId.p}`, 'observer');
    await setProjectVisibility(ws, id, 'private');
    invalidatePrivateProjects(ws);
    const still = await shot('doomed', uniquePng(), { kind: 'project', id });
    const sent = await send(userId.p, still, adapter);
    expect(sent.status).toBe('pending');
    expect((await getJob(ws, orgA, sent.jobId))!.ownerSubject).toEqual({ kind: 'project', id });
    await deleteProject(ws, id);
    expect(await send(userId.p, still, adapter)).toEqual(sent);
    // Taking the picture out of the deleted project changes nothing either.
    expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${still}`, { ownerSubject: null })).status).toBe(200);
    expect(await send(userId.p, still, adapter)).toEqual(sent);
    done = true;
    const made = await send(userId.p, still, adapter);
    if (made.status !== 'completed') throw new Error(JSON.stringify(made));
    expect(made.jobId).toBe(sent.jobId);
    expect((await getAsset(ws, orgA, made.assetId))!.ownerSubject).toBeUndefined();
    expect(submits()).toBe(1);
  });

  it('a finished video that was moved to a private project later is no answer outside it', async () => {
    const { adapter, submits } = provider();
    const still = await shot('video-moved', uniquePng());
    const first = await send(userId.p, still, adapter);
    if (first.status !== 'completed') throw new Error(JSON.stringify(first));
    expect(await send(userId.a, still, adapter), 'open: one video for both').toEqual(first);
    expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${first.assetId}`, { ownerSubject: Pown() })).status).toBe(200);
    const own = await send(userId.a, still, adapter);
    if (own.status !== 'completed') throw new Error(JSON.stringify(own));
    expect(own.assetId).not.toBe(first.assetId);
    expect((await getAsset(ws, orgA, own.assetId))!.ownerSubject).toBeUndefined();
    expect(await send(userId.a, still, adapter)).toEqual(own);
    expect(submits(), 'one new video, however often it is asked for').toBe(2);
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

  it('a sub-workflow adds a file to a project only for a person who can write in it', async () => {
    getNodeRegistry().register({
      typeId: 'test.adr1211-copy-asset',
      version: '1.0.0',
      async execute(ctx) {
        const media = ctx.features?.media as ReturnType<typeof buildMediaSurface>;
        return { status: 'success', outputs: (await media.createAssetFromServeUrl!(ctx.inputs as Record<string, unknown>)) as Record<string, unknown> };
      },
    });
    const step = async (parent: Record<string, unknown>, from: MediaOwner, extra: Record<string, unknown> = {}) =>
      stepInSubWorkflow(ws, parent, 'test.adr1211-copy-asset', { orgId: orgA, url: `/host/openwop-app/assets/${await scratch(from)}`, name: 'gen.png', ...extra });
    const inProject = async (out: Awaited<ReturnType<typeof step>>, what: string): Promise<void> => {
      expect(out.status, what).toBe('completed');
      expect((await getAsset(ws, orgA, String(out.outputs?.assetId)))?.ownerSubject, what).toEqual(Pown());
    };
    // Named by the step, or kept from the file it copies.
    const lanes: Array<[string, MediaOwner, Record<string, unknown>]> = [['named', { orgId: orgA }, { ownerSubject: Pown() }], ['kept', { orgId: orgA, ownerSubject: Pown() }, {}]];
    for (const [what, from, extra] of lanes) {
      await inProject(await step({ actingUserId: userId.p }, from, extra), `${what}: can write`);
      expect((await step({ actingUserId: userId.a }, from, extra)).status, `${what}: outside the project`).toBe('failed');
      // Nobody behind the run, or only the person who set up its trigger: as before.
      await inProject(await step({}, from, extra), `${what}: nobody`);
      await inProject(await step({ orgScopeSubject: userId.a }, from, extra), `${what}: set up by`);
      // Run on a board card is that person acting; approving a proposal is not.
      await inProject(await step(cardRun(userId.p), from, extra), `${what}: their card`);
      expect((await step(cardRun(userId.a), from, extra)).status, `${what}: a card, outside the project`).toBe('failed');
      await inProject(await step(approvedRun(userId.a), from, extra), `${what}: approved`);
    }
    expect((await step({ actingUserId: userId.a }, { orgId: orgA })).status, 'no project').toBe('completed');
  });
});

describe('ADR 1211 D5.1 — a feature reads a file as the person asking, and keeps its project', () => {
  const CB = (path: string): string => `/host/openwop-app/creative-briefs/orgs/${encodeURIComponent(orgA)}${path}`;
  const TEMPLATE = 'meta.feed.1x1';
  const NO_PERSON = 'This run has no person, so it cannot open images from private projects.';
  const seam = process.env.OPENWOP_TEST_SEAM_ENABLED;
  beforeAll(async () => {
    process.env.OPENWOP_TEST_SEAM_ENABLED = 'true'; // the `mock` image provider
    for (const id of ['commerce', 'creative-briefs', 'creative-briefs.product-grounded']) {
      const toggle = getToggleDefault(id);
      if (!toggle) throw new Error(`no ${id} toggle`);
      await saveConfig({ ...toggle, status: 'on' }, 'test');
    }
  });
  afterAll(() => { if (seam === undefined) delete process.env.OPENWOP_TEST_SEAM_ENABLED; else process.env.OPENWOP_TEST_SEAM_ENABLED = seam; });

  /** A file made through the API, checked to exist. */
  const file = async (c: string, extra: Record<string, unknown> = {}, content = uniquePng()): Promise<View> => {
    const r = await createIn(c, orgA, extra, content);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };
  const privateFile = (extra: Record<string, unknown> = {}, content?: string): Promise<View> => file(cookie.p, { ownerSubject: Pown(), ...extra }, content);
  const privateProject = async (name: string): Promise<string> => {
    const { id } = await createProject(ws, orgA, { name }, userId.admin);
    await addProjectMember(ws, id, `user:${userId.p}`, 'observer');
    await setProjectVisibility(ws, id, 'private');
    invalidatePrivateProjects(ws);
    return id;
  };
  const brief = async (moodBoard: string[] = []): Promise<string> =>
    (await createBrief(ws, orgA, userId.admin, { title: 'Spring', sceneDescription: 'A table.', moodBoard: moodBoard.map((mediaAssetId) => ({ mediaAssetId })) })).briefId;
  const statusFor = async (c: string, assetId: string): Promise<number> => (await call(c, 'GET', `${M(orgA)}/assets/${assetId}`)).status;

  it('AI edit and upscale: not found for a; for p the result stays in the project', async () => {
    const run = (c: string, id: string, op: 'ai-edit' | 'ai-upscale'): Promise<Res<{ assets: View[] }>> =>
      call(c, 'POST', `${M(orgA)}/assets/${id}/${op}`, { provider: 'mock', ...(op === 'ai-edit' ? { op: 'edit', prompt: 'at night' } : { scale: 2 }) });
    // The mock answers every edit with the same bytes, so an open result exists to merge with.
    const open = await run(cookie.a, (await file(cookie.a)).assetId, 'ai-edit');
    expect(open.status, JSON.stringify(open.body)).toBe(201);
    expect(open.body.assets[0]!.ownerSubject).toBeUndefined();
    const source = await privateFile();
    for (const op of ['ai-edit', 'ai-upscale'] as const) {
      // The read refuses, not the later write check on the project.
      expect(await run(cookie.a, source.assetId, op), op).toMatchObject({ status: 404, body: { message: 'Asset not found.' } });
      const made = await run(cookie.p, source.assetId, op);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const [asset] = made.body.assets;
      expect(asset!.assetId).not.toBe(open.body.assets[0]!.assetId);
      expect(asset!.ownerSubject).toEqual(Pown());
      expect(await resolveMediaAsset(asset!.serveToken)).toMatchObject({ orgId: orgA, ownerSubject: Pown() });
      expect([await statusFor(cookie.a, asset!.assetId), await statusFor(cookie.p, asset!.assetId)]).toEqual([404, 200]);
    }
  });

  it('assembling a mood board offers only files the person can open', async () => {
    const hidden = await privateFile({ marketing: { product: 'Quartz lamp' } });
    const open = await file(cookie.a, { marketing: { product: 'Quartz lamp' } });
    const board = async (c: string): Promise<string[]> => {
      const r = await call<{ moodBoard: Array<{ mediaAssetId: string }> }>(c, 'POST', CB(`/briefs/${await brief()}/moodboard`), { product: 'Quartz lamp' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.moodBoard.map((m) => m.mediaAssetId).sort();
    };
    expect(await board(cookie.p)).toEqual([hidden.assetId, open.assetId].sort());
    expect(await board(cookie.a)).toEqual([open.assetId]);
  });

  it('a brief names a file only to a reader who can open it: PDF, agent tool, public page', async () => {
    const hidden = await privateFile({ name: 'Unreleased.png' });
    const open = await file(cookie.a, { name: 'Storefront.png' });
    const briefId = await brief([hidden.assetId, open.assetId]);
    const pdf = async (c: string): Promise<string> => {
      const res = await fetch(`${BASE}${CB(`/briefs/${briefId}/pdf`)}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: c }, body: '{}' });
      expect(res.status).toBe(200);
      const { loadUnpdf } = await import('../src/host/fileText/parseFileText.js');
      const { getDocument } = await (await loadUnpdf()).getResolvedPDFJS();
      const task = getDocument({ data: new Uint8Array(await res.arrayBuffer()), isEvalSupported: false, useSystemFonts: true });
      const doc = await task.promise;
      try {
        const pages: string[] = [];
        for (let n = 1; n <= doc.numPages; n++) pages.push((await (await doc.getPage(n)).getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join(' '));
        return pages.join(' ');
      } finally { await task.destroy(); }
    };
    const tool = async (uid: string): Promise<string> =>
      (await createAgentToolProvider({ tenantId: ws, runId: 'run-adr1211-brief', actingUserId: uid }).executeTool({ name: CREATIVE_BRIEFS_GET_TOOL_ID, input: { orgId: orgA, briefId } })).content;
    const named = (text: string): boolean[] => ['Unreleased.png', 'Storefront.png'].map((n) => text.includes(n));
    expect([named(await pdf(cookie.p)), named(await tool(userId.p))]).toEqual([[true, true], [true, true]]);
    expect([named(await pdf(cookie.a)), named(await tool(userId.a))]).toEqual([[false, true], [false, true]]);
    const stored = await createBrief(ws, orgA, userId.p, { title: 'Shared', sceneDescription: 'S', moodBoard: [{ mediaAssetId: hidden.assetId }, { mediaAssetId: open.assetId }] });
    expect(named(await briefToSharedMarkdown(stored))).toEqual([false, true]);
  });

  it('a render uses only images its maker can open, and stays in their project', async () => {
    const hidden = await privateFile();
    const briefId = await brief([hidden.assetId]);
    const one = async (c: string): Promise<CreativeRender> => {
      const r = await call<CreativeRender>(c, 'POST', CB(`/briefs/${briefId}/renders`), { templateId: TEMPLATE });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body;
    };
    const many = async (c: string): Promise<CreativeRender> => {
      const r = await call<{ renders: CreativeRender[] }>(c, 'POST', CB(`/briefs/${briefId}/renders`), { templateIds: [TEMPLATE] });
      expect(r.body.renders, JSON.stringify(r.body)).toHaveLength(1);
      return r.body.renders[0]!;
    };
    const run = async (method: 'render' | 'renderVariants', actingUserId?: string): Promise<CreativeRender> => {
      const surface = buildCreativeBriefsSurface({ tenantId: ws, runId: 'run-adr1211-render', ...(actingUserId ? { actingUserId } : {}) } as unknown as BundleScope);
      const out = await surface[method]!({ orgId: orgA, briefId, templateId: TEMPLATE, templateIds: [TEMPLATE] }) as { render?: CreativeRender; renders?: CreativeRender[] };
      return (out.render ?? out.renders?.[0])!;
    };
    for (const [who, made] of [['a', await one(cookie.a)], ['a, variants', await many(cookie.a)], ['a, run', await run('render', userId.a)], ['a, run variants', await run('renderVariants', userId.a)], ['a run with no person', await run('render')]] as const) {
      expect(made.layerAssets.background, who).toBeUndefined();
      expect(made.warnings.map((w) => w.code), who).toContain('layer-asset-missing');
      expect(await statusFor(cookie.a, made.mediaAssetId), who).toBe(200);
    }
    for (const [who, made] of [['p', await one(cookie.p)], ['p, variants', await many(cookie.p)], ['p, run', await run('render', userId.p)], ['p, run variants', await run('renderVariants', userId.p)]] as const) {
      expect(made.layerAssets.background?.mediaAssetId, who).toBe(hidden.assetId);
      const kept = await call<View>(cookie.p, 'GET', `${M(orgA)}/assets/${made.mediaAssetId}`);
      expect(kept.body.ownerSubject, who).toEqual(Pown());
      expect(await resolveMediaAsset(kept.body.serveToken), who).toMatchObject({ ownerSubject: Pown() });
      expect(await statusFor(cookie.a, made.mediaAssetId), who).toBe(404);
    }
    // Someone who left the project is a stranger to it.
    await removeProjectMember(ws, projectP, `user:${userId.p}`);
    try { expect((await one(cookie.p)).layerAssets.background).toBeUndefined(); }
    finally { await addProjectMember(ws, projectP, `user:${userId.p}`, 'observer'); }
  }, 60_000);

  it('a render of the same pixels does not merge into an open file', async () => {
    const bytes = uniquePng();
    const open = await createIn(cookie.p, orgA, {}, bytes);
    const hidden = await createIn(cookie.p, orgA, { ownerSubject: Pown() }, bytes);
    const briefId = await brief();
    const render = async (background: string): Promise<string> =>
      (await call<CreativeRender>(cookie.p, 'POST', CB(`/briefs/${briefId}/renders`), { templateId: TEMPLATE, layers: { background } })).body.mediaAssetId;
    const first = await render(open.body.assetId);
    expect(first).toMatch(/^masset:/);
    const second = await render(hidden.body.assetId);
    expect(second).not.toBe(first);
    expect([await statusFor(cookie.a, first), await statusFor(cookie.a, second)]).toEqual([200, 404]);
  }, 60_000);

  it('what is made from several projects: one private wins, two are refused, open ones own nothing', async () => {
    const q = await privateProject('Second launch');
    const [o1, o2, gone] = [(await createProject(ws, orgA, { name: 'Open one' }, userId.p)).id, (await createProject(ws, orgA, { name: 'Open two' }, userId.p)).id, (await createProject(ws, orgA, { name: 'Gone' }, userId.p)).id];
    await deleteProject(ws, gone);
    const from = (...ids: Array<string | null>): Array<{ ownerSubject?: { kind: 'project'; id: string } }> => ids.map((id) => (id ? { ownerSubject: { kind: 'project' as const, id } } : {}));
    const owner = async (...ids: Array<string | null>): Promise<string | undefined> => (await ownerOfDerived(ws, orgA, from(...ids), userId.p))?.id;
    expect(await owner(null, null)).toBeUndefined();
    expect(await owner(null, projectP)).toBe(projectP);
    expect(await owner(projectP, projectP)).toBe(projectP);
    expect(await owner(o1, projectP)).toBe(projectP);
    expect(await owner(o1)).toBe(o1);
    expect(await owner(o1, o2)).toBeUndefined();
    expect(await owner(gone)).toBeUndefined();
    // A run with no person can read an open project's file, so it can also make one.
    expect((await ownerOfDerived(ws, orgA, from(o1), undefined))?.id).toBe(o1);
    await expect(owner(projectP, q)).rejects.toMatchObject({ httpStatus: 422, details: { reason: 'mixed_private_projects' } });
    const [inP, inQ] = [await privateFile(), await privateFile({ ownerSubject: { kind: 'project', id: q } })];
    const r = await call(cookie.p, 'POST', CB(`/briefs/${await brief()}/renders`), { templateId: TEMPLATE, layers: { background: inP.assetId, product: inQ.assetId } });
    expect(r.status, JSON.stringify(r.body)).toBe(422);
  });

  it('a run opens private files for the person who started it, never for whoever set it up', async () => {
    // Reads the project and cannot write in it.
    const reader = await projectReader('reader');
    // The run they approved, as the host stores it.
    const at = new Date().toISOString();
    await hostExtStorage().insertRun({ runId: 'run-adr1211-cause', workflowId: 'wf.adr1211', tenantId: ws, status: 'running', inputs: {}, metadata: approvedRun(reader), configurable: {}, createdAt: at, updatedAt: at });
    const lamp = '<svg xmlns="http://www.w3.org/2000/svg" width="110" height="110"><rect x="30" y="20" width="50" height="70" fill="#00695c"/></svg>';
    const photo = await file(cookie.p, { ownerSubject: Pown() }, Buffer.from(new Resvg(lamp).render().asPng()).toString('base64'));
    const cut = await call<{ assets: View[] }>(cookie.p, 'POST', `${M(orgA)}/assets/${photo.assetId}/ai-edit`, { provider: 'mock', op: 'background-remove' });
    expect(cut.status, JSON.stringify(cut.body)).toBe(201);
    const cutoutAssetId = cut.body.assets[0]!.assetId;
    const { productId } = await createProduct({ tenantId: ws, orgId: orgA, createdBy: userId.p, type: 'physical', name: 'Green lamp', price: 5, imageAssetTokens: [photo.serveToken] });
    await setGroundingSettings(ws, orgA, userId.admin, { editModeEnabled: true });
    const hidden = await privateFile();
    const briefId = await brief([hidden.assetId]);
    const as = (who: Partial<BundleScope>): ReturnType<typeof buildCreativeBriefsSurface> => buildCreativeBriefsSurface({ tenantId: ws, runId: 'run-adr1211-cause', ...who } as unknown as BundleScope);
    const drawn = async (who: Partial<BundleScope>, layers?: { background: string }): Promise<CreativeRender[]> => {
      const args = { orgId: orgA, briefId, templateId: TEMPLATE, templateIds: [TEMPLATE], ...(layers ? { layers } : {}) };
      return [(await as(who).render!(args) as { render: CreativeRender }).render, ...(await as(who).renderVariants!(args) as { renders: CreativeRender[] }).renders];
    };
    const shot = { orgId: orgA, productId, briefId, templateId: TEMPLATE, cutoutAssetId, backgroundAssetId: hidden.assetId };

    const started = { orgScopeSubject: reader, orgScopeSubjectStartedRun: true };
    const made = await drawn(started);
    expect(made).toHaveLength(2);
    const composed = (await as(started).composeProductShot!(shot) as { mediaAssetId: string }).mediaAssetId;
    for (const r of made) expect(r.layerAssets.background?.mediaAssetId).toBe(hidden.assetId);
    for (const id of [...made.map((r) => r.mediaAssetId), composed]) {
      expect((await call<View>(cookie.p, 'GET', `${M(orgA)}/assets/${id}`)).body.ownerSubject).toEqual(Pown());
      expect(await statusFor(cookie.a, id)).toBe(404);
    }
    expect(await as(started).productShotSource!({ orgId: orgA, productId })).toMatchObject({ assetId: photo.assetId, ownerSubject: Pown() });
    expect(await as(started).checkFidelity!({ orgId: orgA, assetId: composed })).toMatchObject({ verdict: { assetId: composed } });
    expect(await as(started).protectionMask!({ orgId: orgA, productId, cutoutAssetId, provider: 'replicate' })).toMatchObject({ sourceAssetId: photo.assetId });
    // The same person ACTING is checked as a writer, before the photo leaves the host.
    const acting = { actingUserId: reader };
    await expect(as(acting).productShotSource!({ orgId: orgA, productId })).rejects.toMatchObject({ message: 'Owning project not found in this organization.' });
    await expect(as(acting).render!({ orgId: orgA, briefId, templateId: TEMPLATE })).rejects.toMatchObject({ message: 'Owning project not found in this organization.' });

    // Set up by them (a trigger, a schedule), or by nobody: no person, and the run is told so.
    for (const who of [{ orgScopeSubject: reader }, {}]) {
      for (const id of [hidden.assetId, 'masset:never-existed']) {
        for (const r of await drawn(who, { background: id })) {
          expect(r.layerAssets.background).toBeUndefined();
          expect(r.warnings.find((w) => w.code === 'layer-asset-missing')?.message).toBe(`Asset ${id} not found in this org — 'background' layer left empty. ${NO_PERSON}`);
        }
      }
      for (const [method, args] of [
        ['productShotSource', { orgId: orgA, productId }], ['composeProductShot', shot], ['checkFidelity', { orgId: orgA, assetId: composed }],
        ['protectionMask', { orgId: orgA, productId, cutoutAssetId, provider: 'replicate' }],
      ] as const) await expect(as(who)[method]!(args), method).rejects.toMatchObject({ message: expect.stringContaining(NO_PERSON) as string });
    }
    // Someone outside the project gets the plain answer.
    await expect(as({ actingUserId: userId.a }).productShotSource!({ orgId: orgA, productId })).rejects.toMatchObject({ code: 'product_media_unresolved', message: 'A product image is not in the media library, or you cannot open it.' });
  }, 60_000);

  /** A product with one photo of its own. */
  const productWith = async (photo: View): Promise<string> =>
    (await createProduct({ tenantId: ws, orgId: orgA, createdBy: userId.p, type: 'physical', name: 'Step lamp', price: 5, imageAssetTokens: [photo.serveToken] })).productId;
  const lampPhoto = (fill: string): string => Buffer.from(new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"><rect x="20" y="20" width="50" height="50" fill="${fill}"/></svg>`).render().asPng()).toString('base64');
  const NODE = 'feature.creative-briefs.nodes.';
  const CALLED_PROVIDER = expect.stringContaining('Image background-remove for provider "replicate" requires a BYOK credential on this host.') as string;

  it('a render and a product step need write in the organization, however the run was started', async () => {
    const reader = await projectReader('render-reader');
    const productId = await productWith(await privateFile({}, lampPhoto('#ad1457')));
    const backgroundAssetId = (await privateFile()).assetId;
    const briefId = await brief([backgroundAssetId]);
    await setGroundingSettings(ws, orgA, userId.admin, { editModeEnabled: true });
    const stored = async (): Promise<number> => (await listAssets(ws, orgA)).length;
    const before = await stored();
    for (const [node, inputs] of [
      ['render', { briefId, templateId: TEMPLATE }],
      ['render-variants', { briefId, templateIds: [TEMPLATE] }],
      ['compose-product-shot', { productId, briefId, templateId: TEMPLATE, backgroundAssetId, editProvider: 'mock' }],
      ['edit-product-scene', { productId, prompt: 'A garden table.', provider: 'mock' }],
    ] as const) expect(await failures(reader, `${NODE}${node}`, () => ({ orgId: orgA, ...inputs })), node).toEqual(everyWay(NO_ORG_WRITE));
    expect(await stored(), 'nothing was made').toBe(before);
    expect(await failures(userId.p, `${NODE}render`, () => ({ orgId: orgA, briefId, templateId: TEMPLATE })), 'someone who has it').toEqual(everyWay(undefined));
  }, 60_000);

  it('a render and a product step ask about the project in a sub-workflow as in the direct run', async () => {
    const { at, ownerSubject, reads, writes } = await personalRoot('render');
    const image = async (contentBase64: string, grounding?: Record<string, unknown>): Promise<{ assetId: string; token: string; sha256: string }> => {
      const sha256 = createHash('sha256').update(Buffer.from(contentBase64, 'base64')).digest('hex');
      const { token } = await storeMediaAsset(at.tenantId, { contentBase64, contentType: 'image/png', owner: { orgId: at.orgId, ownerSubject } });
      const { assetId } = await createAsset({ ...at, name: 'x.png', contentType: 'image/png', sizeBytes: 70, storageRef: token, serveToken: token, uploadedBy: at.tenantId, contentHash: sha256, ownerSubject, ...(grounding ? { lineage: { generatedBy: 'ai' }, grounding } : {}) });
      return { assetId, token, sha256 };
    };
    const [background, photo] = [(await image(uniquePng())).assetId, await image(lampPhoto('#ef6c00'))];
    const cutout = await image(uniquePng(), { mode: 'edit', sources: [{ assetId: photo.assetId, sha256: photo.sha256 }], provider: 'mock', model: 'm', op: 'background-remove' });
    const { briefId } = await createBrief(at.tenantId, at.orgId, at.tenantId, { title: 'Spring', sceneDescription: 'A table.', moodBoard: [{ mediaAssetId: background }] });
    const { productId } = await createProduct({ ...at, createdBy: at.tenantId, type: 'physical', name: 'Root lamp', price: 5, imageAssetTokens: [photo.token] });
    await setGroundingSettings(at.tenantId, at.orgId, at.tenantId, { editModeEnabled: true });
    const stored = async (): Promise<number> => (await listAssets(at.tenantId, at.orgId)).length;
    const render = { orgId: at.orgId, briefId, templateId: TEMPLATE };
    const before = await stored();
    expect(await acting(reads, `${NODE}render`, () => render, at.tenantId), 'render').toEqual(Array(4).fill(NO_PROJECT_WRITE));
    // No key is set for the image provider, so a step that calls it says that: these end before the call.
    for (const [node, inputs] of [
      ['compose-product-shot', { ...render, productId, backgroundAssetId: background, editProvider: 'replicate' }],
      ['edit-product-scene', { orgId: at.orgId, productId, prompt: 'A garden table.', provider: 'replicate' }],
    ] as const) {
      expect(await acting(reads, `${NODE}${node}`, () => inputs, at.tenantId), node).toEqual(Array(4).fill(NO_PROJECT_WRITE));
      expect(await acting(writes, `${NODE}${node}`, () => inputs, at.tenantId), `${node}: writes`).toEqual(Array(4).fill(CALLED_PROVIDER));
    }
    // The two methods no step reaches on its own, asked in a sub-workflow of the same run.
    const { childRunId } = await stepInSubWorkflow(at.tenantId, { actingUserId: reads }, `${NODE}render`, render);
    const child = buildCreativeBriefsSurface({ tenantId: at.tenantId, runId: childRunId, orgScopeSubject: reads, orgScopeSubjectStartedRun: true } as unknown as BundleScope);
    expect(await child.renderVariants!({ ...render, templateIds: [TEMPLATE] })).toMatchObject({ renders: [], failures: [{ error: NO_PROJECT_WRITE }] });
    await expect(child.composeProductShot!({ ...render, productId, cutoutAssetId: cutout.assetId, backgroundAssetId: background })).rejects.toMatchObject({ message: NO_PROJECT_WRITE });
    expect(await stored(), 'nothing was made').toBe(before);
    expect(await acting(writes, `${NODE}render`, () => render, at.tenantId), 'writes').toEqual(Array(4).fill(undefined));
  }, 60_000);

  it('a product shot reads its background before it calls the image provider', async () => {
    const [open, secret] = [await productWith(await file(cookie.p, {}, lampPhoto('#2e7d32'))), await productWith(await privateFile({}, lampPhoto('#1565c0')))];
    const [hidden, shown] = [(await privateFile()).assetId, (await file(cookie.p)).assetId];
    const elsewhere = (await privateFile({ ownerSubject: { kind: 'project', id: await privateProject('Second launch') } })).assetId;
    const briefId = await brief();
    const shot = (who: string, productId: string, backgroundAssetId: string): Promise<Record<string, string | undefined>> =>
      failures(who, `${NODE}compose-product-shot`, () => ({ orgId: orgA, productId, briefId, templateId: TEMPLATE, backgroundAssetId, editProvider: 'replicate' }));
    // No key is set, so a step that gets as far as the provider says that.
    const reached = everyWay(CALLED_PROVIDER);
    expect(await shot(userId.p, open, hidden), 'can open it').toEqual(reached);
    expect(await shot(userId.a, open, shown), 'an open background').toEqual(reached);
    expect(await shot(userId.a, open, hidden), 'outside its project').toEqual(everyWay('Background asset not found.'));
    expect(await shot(userId.p, open, 'masset:never-existed'), 'no such file').toEqual(everyWay('Background asset not found.'));
    expect(await shot(userId.p, secret, elsewhere), 'two private projects')
      .toEqual(everyWay('These images belong to different private projects, so they cannot be combined. Use images from one project.'));
  }, 60_000);

  it('the product check and the product shot read the images a run names as its person', async () => {
    // A shape on a clear ground, so the cut-out and the repainted edit are different images.
    const lamp = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect x="30" y="20" width="60" height="80" fill="#c62828"/></svg>';
    const photo = await file(cookie.a, {}, Buffer.from(new Resvg(lamp).render().asPng()).toString('base64'));
    const derive = async (op: string): Promise<View> => {
      const r = await call<{ assets: View[] }>(cookie.a, 'POST', `${M(orgA)}/assets/${photo.assetId}/ai-edit`, { provider: 'mock', op, ...(op === 'inpaint' ? { prompt: 'a red lamp', maskBase64: PNG } : {}) });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.assets[0]!;
    };
    const cutout = await derive('background-remove');
    const edited = await derive('inpaint');
    const { productId } = await createProduct({ tenantId: ws, orgId: orgA, createdBy: userId.a, type: 'physical', name: 'Lamp', price: 5, imageAssetTokens: [photo.serveToken] });
    const scene = await privateFile();
    const briefId = await brief();
    const shot = (uid: string | undefined): Promise<CreativeRender> => composeProductShot(ws, orgA, 'u', { productId, briefId, templateId: TEMPLATE, cutoutAssetId: cutout.assetId, backgroundAssetId: scene.assetId, subject: uid });
    await expect(shot(userId.a)).rejects.toMatchObject({ httpStatus: 404, message: 'Background asset not found.' });
    await expect(shot(undefined)).rejects.toMatchObject({ httpStatus: 404, message: `Background asset not found. ${NO_PERSON}` });
    const made = await shot(userId.p);
    expect(Object.keys(made.layerAssets).sort()).toEqual(['background', 'product']);
    expect(await statusFor(cookie.a, made.mediaAssetId)).toBe(404);
    await expect(checkFidelity(ws, orgA, made.mediaAssetId, { subject: userId.a })).rejects.toMatchObject({ httpStatus: 404 });
    expect((await checkFidelity(ws, orgA, made.mediaAssetId, { subject: userId.p })).assetId).toBe(made.mediaAssetId);

    // The cut-out moves into the project: a can no longer name it.
    expect((await call(cookie.p, 'PATCH', `${M(orgA)}/assets/${cutout.assetId}`, { ownerSubject: Pown() })).status).toBe(200);
    await setGroundingSettings(ws, orgA, userId.admin, { editModeEnabled: true });
    const refused = { httpStatus: 404, message: 'Cut-out asset not found.' };
    await expect(shot(userId.a)).rejects.toMatchObject(refused);
    await expect(protectionMask(ws, orgA, productId, cutout.assetId, 'replicate', userId.a)).rejects.toMatchObject(refused);
    expect((await protectionMask(ws, orgA, productId, cutout.assetId, 'replicate', userId.p)).sourceAssetId).toBe(photo.assetId);
    const maskRefused = async (uid: string): Promise<boolean> =>
      (await checkFidelity(ws, orgA, edited.assetId, { maskAssetId: cutout.assetId, subject: uid })).checks.some((c) => c.id === 'byte_identity' && c.status === 'fail');
    expect([await maskRefused(userId.a), await maskRefused(userId.p)]).toEqual([true, false]);
  }, 60_000);
});

describe('ADR 1211 D5.1 — a file picked by its token must be one the person can open', () => {
  beforeAll(async () => {
    const commerce = getToggleDefault('commerce');
    if (!commerce) throw new Error('no commerce toggle');
    await saveConfig({ ...commerce, status: 'on' }, 'test');
  });
  const token = async (c: string, orgId: string, extra: Record<string, unknown> = {}): Promise<string> => {
    const r = await createIn(c, orgId, extra);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.serveToken;
  };
  const privateToken = (): Promise<string> => token(cookie.p, orgA, { ownerSubject: Pown() });
  /** A library file of org B whose stored bytes name no owner (written before ADR 1211). */
  const oldTokenOfB = async (): Promise<string> => {
    const t = (await storeMediaAsset(ws, { contentBase64: uniquePng(), contentType: 'image/png', owner: undefined as unknown as MediaOwner })).token;
    await createAsset({ tenantId: ws, orgId: orgB, name: 'old.png', contentType: 'image/png', sizeBytes: 70, storageRef: t, serveToken: t, uploadedBy: userId.b });
    return t;
  };
  const seoPath = async (): Promise<string> => {
    const page = await createPage({ tenantId: ws, orgId: orgA, title: 'Launch', createdBy: userId.a });
    return `/host/openwop-app/publishing/orgs/${encodeURIComponent(orgA)}/pages/${page.pageId}/seo`;
  };
  const products = (): string => `/host/openwop-app/commerce/orgs/${encodeURIComponent(orgA)}/products`;

  it('a share image, a product and a profile picture refuse a file the person cannot open', async () => {
    const [secret, open, ofB, oldB] = [await privateToken(), await token(cookie.a, orgA), await token(cookie.b, orgB), await oldTokenOfB()];
    const root = (await storeMediaAsset(ws, { contentBase64: uniquePng(), contentType: 'image/png', owner: { orgId: ws } })).token;
    const seo = await seoPath();
    const doors: Record<string, (c: string, t: string) => Promise<Res>> = {
      'share image': (c, t) => call(c, 'PUT', seo, { ogImageToken: t }),
      'product image': (c, t) => call(c, 'POST', products(), { name: 'Lamp', price: 5, imageAssetTokens: [t] }),
      'product download': (c, t) => call(c, 'POST', products(), { name: 'Guide', type: 'digital', price: 5, downloadAssetTokens: [t] }),
      avatar: (c, t) => call(c, 'PUT', '/host/openwop-app/profiles/me/avatar', { token: t }),
      portfolio: (c, t) => call(c, 'POST', '/host/openwop-app/profiles/me/portfolio', { token: t }),
    };
    for (const [name, pick] of Object.entries(doors)) {
      const ok = async (c: string, t: string): Promise<boolean> => { const r = await pick(c, t); expect([200, 201, 404], `${name}: ${JSON.stringify(r.body)}`).toContain(r.status); return r.status !== 404; };
      expect({ secret: await ok(cookie.a, secret), ofB: await ok(cookie.a, ofB), open: await ok(cookie.a, open), root: await ok(cookie.a, root) }, name)
        .toEqual({ secret: false, ofB: false, open: true, root: true });
      expect(await ok(cookie.p, secret), `${name}: a member of the project`).toBe(true);
    }
    // The library's record decides for bytes that name no owner.
    expect((await doors['product image']!(cookie.a, oldB)).status).toBe(404);
  });

  it('saving something else keeps a picture that was already chosen', async () => {
    const [first, second] = [await privateToken(), await privateToken()];
    const seo = await seoPath();
    expect((await call(cookie.p, 'PUT', seo, { ogImageToken: first })).status).toBe(200);
    expect(await call(cookie.a, 'PUT', seo, { ogImageToken: first, metaTitle: 'Spring' })).toMatchObject({ status: 200, body: { seo: { ogImageToken: first, metaTitle: 'Spring' } } });
    expect((await call(cookie.a, 'PUT', seo, { ogImageToken: second })).status).toBe(404);

    const made = await call<{ productId: string }>(cookie.p, 'POST', products(), { name: 'Lamp', price: 5, imageAssetTokens: [first] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const patch = (body: Record<string, unknown>): Promise<Res> => call(cookie.a, 'PATCH', `${products()}/${made.body.productId}`, body);
    expect((await patch({ imageAssetTokens: [first, await token(cookie.a, orgA)] })).status).toBe(200);
    expect((await patch({ imageAssetTokens: [first, second] })).status).toBe(404);
    // Each list keeps only its own files: a private download is not public until someone who
    // can open it puts it among the images.
    const guide = await call<{ productId: string }>(cookie.p, 'POST', products(), { name: 'Guide', type: 'digital', price: 5, downloadAssetTokens: [second] });
    const guidePath = `${products()}/${guide.body.productId}`;
    expect((await call(cookie.a, 'PATCH', guidePath, { downloadAssetTokens: [second] })).status).toBe(200);
    expect((await call(cookie.a, 'PATCH', guidePath, { imageAssetTokens: [second] })).status).toBe(404);
    expect((await call(cookie.p, 'PATCH', guidePath, { imageAssetTokens: [second] })).status).toBe(200);
    // A profile keeps its own picture after the person leaves the project; a new one is asked.
    const me = '/host/openwop-app/profiles/me';
    await setAvatarToken(ws, userId.a, first);
    await addPortfolioToken(ws, userId.a, first);
    expect((await call(cookie.a, 'PUT', `${me}/avatar`, { token: first })).status).toBe(200);
    expect((await call(cookie.a, 'POST', `${me}/portfolio`, { token: first })).status).toBe(201);
    expect((await call(cookie.a, 'PUT', `${me}/avatar`, { token: second })).status).toBe(404);
    // A token that names no stored file is still commerce's own business.
    expect((await patch({ imageAssetTokens: [first, 'not-a-stored-file'] })).status).toBe(200);
  });

  it('a document export holds only images its reader can open: the route and a run', async () => {
    let madeOwner: { kind: string; id: string } | undefined;
    const [secret, open] = [await privateToken(), await token(cookie.a, orgA)];
    const doc = await createDocument({ tenantId: ws, orgId: orgA, title: 'Notes', kind: 'doc', provenance: { producedBy: { kind: 'user', id: userId.a } }, createdBy: userId.a });
    await addVersion(ws, orgA, doc.documentId, { content: [open, secret].map((t) => `![pic](/host/openwop-app/assets/${t})`).join('\n\n'), producedBy: { kind: 'user', id: userId.a } });
    const pictures = async (out: string): Promise<number> => {
      madeOwner = (await resolveMediaAsset(out))!.ownerSubject;
      const zip = await JSZip.loadAsync(Buffer.from((await resolveMediaAsset(out))!.contentBase64, 'base64'));
      return Object.keys(zip.files).filter((f) => f.startsWith('word/media/') && !f.endsWith('/')).length;
    };
    const byRoute = async (c: string): Promise<number> => {
      const r = await call<{ renderedMediaToken: string }>(c, 'POST', `/host/openwop-app/documents/orgs/${encodeURIComponent(orgA)}/documents/${encodeURIComponent(doc.documentId)}/render`, { format: 'docx' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return pictures(r.body.renderedMediaToken);
    };
    const byRun = async (who: string | { orgScopeSubject: string; orgScopeSubjectStartedRun?: boolean }): Promise<number> => {
      const r = await buildDocumentsSurface({ tenantId: ws, runId: 'run-adr1211-doc', ...(typeof who === 'string' ? { actingUserId: who } : who) } as unknown as BundleScope).render!({ orgId: orgA, documentId: doc.documentId, format: 'docx' });
      return pictures(String(r.renderedMediaToken));
    };
    expect([await byRoute(cookie.a), await byRoute(cookie.p)]).toEqual([1, 2]);
    expect(madeOwner, 'a private image: the file stays in its project').toEqual(Pown());
    expect(await byRun(userId.a)).toBe(1);
    expect(madeOwner, 'no private image: the document is in no project, and so is the file').toBeUndefined();
    expect(await byRun(userId.p)).toBe(2);
    // The person who started the run counts; whoever set up its trigger does not.
    expect(await byRun({ orgScopeSubject: userId.p, orgScopeSubjectStartedRun: true })).toBe(2);
    expect(await byRun({ orgScopeSubject: userId.p })).toBe(1);
    // The app's own published logo is everyone's.
    const logo = await publishBrandAsset('mark', PNG, 'image/png');
    await addVersion(ws, orgA, doc.documentId, { content: `![logo](${logo.ok ? logo.url : ''})`, producedBy: { kind: 'user', id: userId.a } });
    expect(await byRun(userId.a)).toBe(1);
  });
});
