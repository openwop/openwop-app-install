/**
 * ADR 0945 P1 — composite mode end to end through a REAL run, with the mock
 * image provider (no spend), and the replay-fork witness for the reclassified
 * generation nodes.
 *
 *  - `compose-product-shot` cuts out the catalog photo (recorded edit call),
 *    composes it on a scene, and the stored result is a `composite` asset whose
 *    product layer IS the cut-out's bytes and whose verdict is `pass`;
 *  - its outputs carry ids only — no serve token, no bytes;
 *  - a replay `:fork` serves the recorded output: no second render, no second
 *    asset, the SAME mediaAssetId (G5 — it used to re-dispatch and pay again);
 *  - the reclassified `render` node is served on a fork the same way;
 *  - with the sub-toggle OFF the node fails closed;
 *  - a cut-out that is NOT this product's photo is refused
 *    `product_depiction_ungrounded`: a plain upload, and an honest
 *    background-remove of another image (the hash half of `verifyCutout`).
 *  - a photo in a private project (ADR 1211 D5.1): the cut-out and the shot stay in that
 *    project, for the person's own run and for one they started; a run they only set up
 *    is refused, and a fork forgets who started its source.
 * Each case owns its product: the re-check repoints one at another photo, which
 * must not reach any other case (a compose after it used to fail under shuffle).
 * The photos differ per product, because an identical composite dedups onto the
 * first asset and keeps that asset's write-once grounding.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Resvg } from '@resvg/resvg-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { registerWorkflow } from '../src/host/workflowsRegistry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { MANIFEST_SIDE_EFFECT_FLOOR, MANIFEST_FAST_PATH_SERVED } from '../src/executor/sideEffectFloor.generated.js';
import { createProduct, updateProduct } from '../src/features/commerce/commerceService.js';
import { createBrief } from '../src/features/creative-briefs/creativeBriefsService.js';
import { listRenders } from '../src/features/creative-briefs/render/renderService.js';
import { composeProductShot, checkFidelity } from '../src/features/creative-briefs/fidelityService.js';
import { getAsset, listAssets } from '../src/features/media/mediaService.js';
import { getVerdict } from '../src/host/creativeFidelity/index.js';
import { OpenwopError } from '../src/types.js';
import type { Storage } from '../src/storage/storage.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { startWorkflowRun } from '../src/host/runStarter.js';
import { addProjectMember, createProject, setProjectVisibility } from '../src/features/projects/projectsService.js';
import { invalidatePrivateProjects } from '../src/host/runProjectAccess.js';
import { getSetCookies } from './headerCookies.js';
import { bareRunId } from './support/bareRunId.js';
import { toWireRunId } from '../src/host/v2Ids.js';

const png = (svg: string): string => Buffer.from(new Resvg(svg).render().asPng()).toString('base64');
const MUG = png('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect x="30" y="20" width="120" height="160" fill="#c62828"/></svg>');
const MUG_TWO = png('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect x="30" y="20" width="120" height="160" fill="#ad1457"/></svg>');
const MUG_THREE = png('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect x="30" y="20" width="120" height="160" fill="#4527a0"/></svg>');
const OTHER = png('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><circle cx="100" cy="100" r="80" fill="#1565c0"/></svg>');
const SCENE = png('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#2e7d32"/></svg>');

let server: http.Server;
let BASE = '';
let cookie = '';
interface Ev { type: string; nodeId?: string; payload?: { outputs?: Record<string, unknown>; error?: { code?: string } } }
interface Body { user?: { userId: string }; runId?: string; status?: string; error?: unknown; orgId?: string; assetId?: string; serveUrl?: string; assets?: Array<{ assetId: string }>; events?: Ev[] }
const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
  const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]; }
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Body };
};
const settle = async (runId: string): Promise<{ status: string; error: unknown }> => {
  let snap: Body = {};
  await vi.waitFor(async () => {
    snap = (await call('GET', `/runs/${runId}`)).body ?? snap;
    expect(['completed', 'failed', 'cancelled']).toContain(snap.status ?? '');
  }, { timeout: 15_000, interval: 50 });
  return { status: snap.status ?? '', error: snap.error };
};
const startedRun = async (workflowId: string): Promise<string> => {
  const run = await call('POST', '/runs', { workflowId, inputs: {} });
  expect(run.status, JSON.stringify(run.body)).toBe(201);
  return String(run.body.runId);
};
const completed = async (runId: string): Promise<void> => { const s = await settle(runId); expect(s.status, JSON.stringify(s.error)).toBe('completed'); };
const nodeDone = async (runId: string, nodeId: string): Promise<Ev | undefined> =>
  ((await call('GET', `/host/openwop-app/runs/${bareRunId(runId)}/debug-bundle`)).body.events ?? []).find((e) => e.type === 'node.completed' && e.nodeId === nodeId);

const TENANT = `org:g945p1-${Date.now()}`;
let orgId = '';
let userId = '';
let storage: Storage;
let hostSuite: HostAdapterSuite;
let productId = '';
let briefId = '';
let backgroundAssetId = '';
let otherAssetId = '';
let otherToken = '';
const tokenOf = (serveUrl: string): string => serveUrl.split('/').pop()!;
const upload = async (b64: string, name: string, extra: Record<string, unknown> = {}): Promise<{ assetId: string; serveUrl: string }> => {
  const r = await call('POST', `/host/openwop-app/media/orgs/${encodeURIComponent(orgId)}/assets`, { contentBase64: b64, contentType: 'image/png', name, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  if (!r.body.assetId || !r.body.serveUrl) throw new Error(`upload returned ${JSON.stringify(r.body)}`);
  return { assetId: r.body.assetId, serveUrl: r.body.serveUrl };
};
/** Compose `product`'s shot through a real run; the node's recorded outputs. */
let composeRuns = 0;
function composeWorkflow(product: string): string {
  const workflowId = `g945p1.compose.${Date.now()}.${++composeRuns}`;
  registerWorkflow({ workflowId, nodes: [{ nodeId: 'n1', typeId: 'feature.creative-briefs.nodes.compose-product-shot', inputs: { orgId, productId: product, briefId, templateId: 'meta.feed.1x1', backgroundAssetId, editProvider: 'mock' } }], edges: [] });
  return workflowId;
}
async function composeRun(product: string): Promise<{ runId: string; out: Record<string, unknown> }> {
  const runId = await startedRun(composeWorkflow(product));
  await completed(runId);
  return { runId, out: (await nodeDone(runId, 'n1'))?.payload?.outputs ?? {} };
}

async function setToggle(id: string, status: 'on' | 'off'): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status }, 'test');
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  hostSuite = app.locals.hostSuite as HostAdapterSuite;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['commerce', 'creative-briefs', 'creative-briefs.product-grounded']) await setToggle(id, 'on');
  const login = await call('POST', '/host/openwop-app/test/login', { email: 'g945p1@acme.test', tenantId: TENANT });
  expect(login.status).toBe(201);
  userId = String(login.body.user?.userId);
  const org = await call('POST', '/host/openwop-app/orgs', { name: 'Acme' });
  orgId = String(org.body.orgId);
  const mug = await upload(MUG, 'mug.png');
  backgroundAssetId = (await upload(SCENE, 'scene.png')).assetId;
  const other = await upload(OTHER, 'other.png');
  otherAssetId = other.assetId;
  otherToken = tokenOf(other.serveUrl);
  productId = (await createProduct({ tenantId: TENANT, orgId, createdBy: 'u', type: 'physical', name: 'Mug', price: 12, imageAssetTokens: [tokenOf(mug.serveUrl)] })).productId;
  briefId = (await createBrief(TENANT, orgId, 'u', { title: 'Mug launch', assetType: 'image', sceneDescription: 'Kitchen.' })).briefId;
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('classification', () => {
  it('the new nodes and the G5 generation nodes are side-effect and served on a fork', () => {
    for (const id of [
      'feature.creative-briefs.nodes.compose-product-shot', 'feature.creative-briefs.nodes.fidelity-check',
      'feature.creative-briefs.nodes.render', 'feature.creative-briefs.nodes.render-variants', 'feature.creative-briefs.nodes.generate-reel',
      'feature.creative-video.nodes.generate', 'feature.creative-video.nodes.text-to-video', 'feature.campaign-channels.nodes.render-concepts',
    ]) {
      expect(MANIFEST_SIDE_EFFECT_FLOOR.has(id), id).toBe(true);
      expect(MANIFEST_FAST_PATH_SERVED.has(id), id).toBe(true);
    }
  });
});

describe('compose-product-shot through a run', () => {
  it('composes a passing composite from the product photo; a replay fork serves it without a second render', async () => {
    const { runId, out } = await composeRun(productId);
    expect(out.outcome).toBe('pass');
    // Ids only: no serve path, no token, no bytes anywhere in the recorded output.
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/\/assets\/[A-Za-z0-9_-]{8,}|serveToken|serveUrl|contentBase64/);

    const asset = await getAsset(TENANT, orgId, String(out.mediaAssetId));
    const g = asset?.lineage?.grounding;
    expect(g?.mode).toBe('composite');
    expect(g?.productId).toBe(productId);
    expect(g?.fidelity).toMatchObject({ verdictId: out.verdictId, outcome: 'pass' });
    const verdict = await getVerdict(TENANT, orgId, String(out.verdictId));
    expect(verdict?.checks.find((c) => c.id === 'byte_identity')?.status).toBe('pass');
    expect(verdict?.checks.find((c) => c.id === 'source_product')?.status).toBe('pass');
    // The cut-out records the product photo it came from, by hash.
    const cut = await getAsset(TENANT, orgId, String(out.cutoutAssetId));
    expect(cut?.lineage?.grounding).toMatchObject({ mode: 'edit', op: 'background-remove' });

    const rendersBefore = (await listRenders(TENANT, orgId, briefId)).length;
    const assetsBefore = (await listAssets(TENANT, orgId)).length;
    const fork = await call('POST', `/runs/${runId}:fork`, { mode: 'replay' });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    const forkId = String(fork.body.runId);
    await completed(forkId);
    expect((await listRenders(TENANT, orgId, briefId)).length, 'the fork rendered again').toBe(rendersBefore);
    expect((await listAssets(TENANT, orgId)).length, 'the fork minted assets').toBe(assetsBefore);
    expect((await nodeDone(forkId, 'n1'))?.payload?.outputs?.mediaAssetId).toBe(out.mediaAssetId);
  }, 60_000);

  it('a photo in a private project keeps the cut-out and the shot in that project', async () => {
    const project = { kind: 'project', id: (await createProject(TENANT, orgId, { name: 'Unreleased mug' }, userId)).id };
    await addProjectMember(TENANT, project.id, `user:${userId}`, 'contributor');
    await setProjectVisibility(TENANT, project.id, 'private');
    invalidatePrivateProjects(TENANT);
    const photo = await upload(MUG_THREE, 'mug-three.png', { ownerSubject: project });
    const mine = (await createProduct({ tenantId: TENANT, orgId, createdBy: 'u', type: 'physical', name: 'Mug three', price: 12, imageAssetTokens: [tokenOf(photo.serveUrl)] })).productId;
    const { out } = await composeRun(mine);
    for (const id of [out.cutoutAssetId, out.mediaAssetId]) expect((await getAsset(TENANT, orgId, String(id)))?.ownerSubject).toEqual(project);

    // With no acting user: the person who started it can open the photo; one who only set it up is not there.
    const workflowId = composeWorkflow(mine);
    const run = async (started: boolean): Promise<string> => {
      const id = await startWorkflowRun({ storage, hostSuite }, { tenantId: TENANT, workflowId, orgScopeSubject: userId, ...(started ? { orgScopeSubjectStartedRun: true as const } : {}) });
      if (!id) throw new Error('the run did not start');
      await vi.waitFor(async () => expect(['completed', 'failed']).toContain((await storage.getRun(id))?.status), { timeout: 15_000, interval: 50 });
      return id;
    };
    const startedByThem = await storage.getRun(await run(true));
    expect(startedByThem?.status, JSON.stringify(startedByThem?.error)).toBe('completed');
    const setUpByThem = await storage.getRun(await run(false));
    expect(setUpByThem?.status).toBe('failed');
    expect(JSON.stringify(setUpByThem?.error)).toContain('This run has no person');

    const fork = await call('POST', `/runs/${encodeURIComponent(toWireRunId(startedByThem!.runId, TENANT))}:fork`, { mode: 'replay' });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    await completed(String(fork.body.runId));
    const forked = await storage.getRun(bareRunId(String(fork.body.runId)));
    expect(forked?.metadata).toMatchObject({ orgScopeSubject: userId });
    expect(forked?.metadata).not.toHaveProperty('orgScopeSubjectStartedRun');
  }, 90_000);

  it('the reclassified render node is served on a fork too', async () => {
    const workflowId = `g945p1.render.${Date.now()}`;
    registerWorkflow({ workflowId, nodes: [{ nodeId: 'r1', typeId: 'feature.creative-briefs.nodes.render', inputs: { orgId, briefId, templateId: 'meta.feed.1x1', copy: { cta: 'Fork me' }, layers: { background: backgroundAssetId } } }], edges: [] });
    const runId = await startedRun(workflowId);
    await completed(runId);
    const before = (await listRenders(TENANT, orgId, briefId)).length;
    const fork = await call('POST', `/runs/${runId}:fork`, { mode: 'replay' });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    const forkId = String(fork.body.runId);
    await completed(forkId);
    expect((await listRenders(TENANT, orgId, briefId)).length).toBe(before);
    expect((await nodeDone(forkId, 'r1'))?.payload?.outputs?.mediaAssetId).toBe((await nodeDone(runId, 'r1'))?.payload?.outputs?.mediaAssetId);
  }, 60_000);

  it('a cut-out that is not this product\'s photo is refused', async () => {
    const refused = (cutoutAssetId: string): Promise<unknown> => composeProductShot(TENANT, orgId, 'u', { productId, briefId, templateId: 'meta.feed.1x1', cutoutAssetId, backgroundAssetId }).catch((e: unknown) => e);
    const notThisProduct = { code: 'product_depiction_ungrounded', message: 'The cut-out is not a background-removed copy of one of this product\'s photos.' };
    const plain = await refused(otherAssetId);
    expect(plain).toBeInstanceOf(OpenwopError);
    expect(plain).toMatchObject(notThisProduct);
    // An honest background-remove, of a photo that is not this product's: only the hash can refuse it.
    const edit = await call('POST', `/host/openwop-app/media/orgs/${encodeURIComponent(orgId)}/assets/${encodeURIComponent(otherAssetId)}/ai-edit`, { op: 'background-remove', provider: 'mock' });
    expect(edit.status, JSON.stringify(edit.body)).toBe(201);
    const honest = edit.body.assets?.[0]?.assetId;
    if (!honest) throw new Error(`ai-edit returned ${JSON.stringify(edit.body)}`);
    expect((await getAsset(TENANT, orgId, honest))?.lineage?.grounding).toMatchObject({ mode: 'edit', op: 'background-remove' });
    const foreign = await refused(honest);
    expect(foreign).toBeInstanceOf(OpenwopError);
    expect(foreign).toMatchObject(notThisProduct);
  });

  it('with the sub-toggle OFF the node fails closed', async () => {
    await setToggle('creative-briefs.product-grounded', 'off');
    try {
      const workflowId = `g945p1.off.${Date.now()}`;
      registerWorkflow({ workflowId, nodes: [{ nodeId: 'n1', typeId: 'feature.creative-briefs.nodes.fidelity-check', inputs: { orgId, assetId: backgroundAssetId } }], edges: [] });
      const runId = await startedRun(workflowId);
      const s = await settle(runId);
      expect(s.status).toBe('failed');
      expect(JSON.stringify(s.error)).toContain('Product-grounded creative is not enabled');
    } finally {
      await setToggle('creative-briefs.product-grounded', 'on');
    }
  }, 30_000);

  it('a re-check after the product photo changed is a NEW verdict that fails — never the old pass', async () => {
    const photo = await upload(MUG_TWO, 'mug-two.png');
    const mine = (await createProduct({ tenantId: TENANT, orgId, createdBy: 'u', type: 'physical', name: 'Mug two', price: 12, imageAssetTokens: [tokenOf(photo.serveUrl)] })).productId;
    const { out } = await composeRun(mine);
    expect(out.outcome).toBe('pass');
    const shot = { mediaAssetId: String(out.mediaAssetId), verdictId: String(out.verdictId) };
    await updateProduct(TENANT, orgId, mine, { imageAssetTokens: [otherToken] }, { actor: 'test' });
    const v = await checkFidelity(TENANT, orgId, shot.mediaAssetId);
    expect(v.outcome).toBe('fail');
    expect(v.verdictId).not.toBe(shot.verdictId);
    expect(v.checks.find((c) => c.id === 'source_product')?.status).toBe('fail');
    expect((await getAsset(TENANT, orgId, shot.mediaAssetId))?.lineage?.grounding?.fidelity).toMatchObject({ verdictId: v.verdictId, outcome: 'fail' });
  }, 60_000);
});
