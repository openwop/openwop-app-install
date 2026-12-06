/**
 * ADR 1211 P2 — the owner backfill for byte rows written before ADR 1211 (D6).
 *
 * Over the real app (memory storage), a workspace with client orgs A and B and
 * projects P and Q in A. "Pre-ADR" rows are written with no owner (the cast stands in
 * for a writer from before the required argument). Covered:
 *  - a pre-ADR library row takes the library's owner (`backfill:library`);
 *  - a pre-ADR AI output takes its run's org and project (`backfill:run`);
 *  - a row shown only by an org-A document is stamped A (`backfill:refs`);
 *  - a row shown by an A document and a B canvas stays unscoped, counted `ambiguous`;
 *  - two A references with different projects stamp the org only;
 *  - a row nothing names stays unscoped, counted `unresolved`;
 *  - a stamped row is never rewritten, except to match its library row;
 *  - a step stops at the first row of a fourth tenant and the next step resumes;
 *  - `asset_scope_backfill_complete` carries the counts, and Data Health reads them;
 *  - nothing runs while `OPENWOP_ASSET_SCOPE=off`.
 *
 * Sabotage witnesses are recorded in the P2 PR body.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { getSetCookies } from './headerCookies.js';
import { resolveMediaAsset, storeMediaAsset, type MediaOwner } from '../src/host/inMemorySurfaces.js';
import { createAsset } from '../src/features/media/mediaService.js';
import { addVersion, createDocument } from '../src/features/documents/documentsService.js';
import { createCanvasForTenant } from '../src/host/canvasSurface.js';
import { assetServeUrl } from '../src/host/assetServePath.js';
import { __resetAssetScopeBackfill, __unregisterAssetOwnerRefSource, backfillAssetOwnerScopeStep, byKey, readAssetScopeBackfillProgress, registerAssetOwnerRefSource } from '../src/host/assetOwnerBackfill.js';
import { reconcilePublicAssetGrantsOnce } from '../src/host/assetGrants.js';
import { assetOwnerScopeCheck } from '../src/features/data-health/service.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
let server: http.Server;
let BASE = '';
let storage: Storage;
let ws = '';
let orgA = '';
let orgB = '';
let projectP = '';
let projectQ = '';
let ownerClient: ReturnType<typeof client>;
let n = 0;

function client() {
  let cookie = '';
  return async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
    const text = res.status === 204 ? '' : await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
}

/** A byte row as a pre-ADR writer left it: no owner. */
const preAdr = async (tenantId = ws, extra: { aiOrigin?: { provider: string; op: string; runId?: string } } = {}): Promise<string> =>
  (await storeMediaAsset(tenantId, { contentBase64: PNG, contentType: 'image/png', owner: undefined as unknown as MediaOwner, ...extra })).token;
const stamp = async (token: string) => resolveMediaAsset(token);

/** Run steps until a pass completes; return the log lines written meanwhile. */
async function completePass(): Promise<Array<Record<string, unknown>>> {
  const lines: Array<Record<string, unknown>> = [];
  const grab = (chunk: unknown): void => {
    for (const l of String(chunk).split('\n')) { if (l.trim().startsWith('{')) { try { lines.push(JSON.parse(l) as Record<string, unknown>); } catch { /* not a log line */ } } }
  };
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { grab(c); return true; });
  try {
    for (let i = 0; i < 500; i++) if ((await backfillAssetOwnerScopeStep()).done) return lines;
  } finally { out.mockRestore(); }
  throw new Error('the backfill did not complete a pass in 500 steps');
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  ownerClient = client();
  expect((await ownerClient('POST', '/host/openwop-app/test/login', { email: `adr1211-p2-${Date.now()}@acme.test` })).status).toBe(201);
  ws = (await ownerClient<{ workspaceId: string }>('POST', '/host/openwop-app/workspaces', { name: 'Backfill' })).body.workspaceId;
  expect((await ownerClient('POST', `/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
  orgA = (await ownerClient<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Client A' })).body.orgId;
  orgB = (await ownerClient<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Client B' })).body.orgId;
  projectP = (await ownerClient<{ id: string }>('POST', '/host/openwop-app/projects', { orgId: orgA, name: 'P' })).body.id;
  projectQ = (await ownerClient<{ id: string }>('POST', '/host/openwop-app/projects', { orgId: orgA, name: 'Q' })).body.id;
});
beforeEach(async () => { process.env.OPENWOP_ASSET_SCOPE = 'report'; await __resetAssetScopeBackfill(); });
afterEach(() => { delete process.env.OPENWOP_ASSET_SCOPE; delete process.env.OPENWOP_ASSET_ACCESS; });
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const docShowing = async (orgId: string, tokens: string[], ownerSubject?: { kind: 'project'; id: string }): Promise<void> => {
  const d = await createDocument({ tenantId: ws, orgId, title: `doc-${n++}`, kind: 'sow', ...(ownerSubject ? { ownerSubject } : {}), provenance: { producedBy: { kind: 'user', id: 'u1' } }, createdBy: 'u1' });
  await addVersion(ws, orgId, d.documentId, { content: tokens.map((t) => `![x](${assetServeUrl(t)})`).join('\n'), producedBy: { kind: 'user', id: 'u1' } });
};

describe('ADR 1211 P2 — sources, in priority order', () => {
  it('a pre-ADR library row takes the library’s owner', async () => {
    const t = await preAdr();
    await createAsset({ tenantId: ws, orgId: orgA, ownerSubject: { kind: 'project', id: projectP }, name: 'x.png', contentType: 'image/png', sizeBytes: 1, storageRef: t, serveToken: t, uploadedBy: 'u1' });
    expect((await stamp(t))?.scopedBy).toBeUndefined();
    await completePass();
    expect(await stamp(t)).toMatchObject({ orgId: orgA, ownerSubject: { kind: 'project', id: projectP }, scopedBy: 'backfill:library' });
  });

  it('a pre-ADR AI output takes its run’s org and project', async () => {
    const r = await ownerClient<{ runId: string }>('POST', '/runs', { workflowId: 'conformance-noop', inputs: {} });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const runId = r.body.runId.slice(r.body.runId.lastIndexOf('/') + 1);
    const row = await storage.getRun(runId);
    await storage.updateRun(runId, { metadata: { ...(row?.metadata ?? {}), schedule: { ownerScope: `project:${projectP}` } } });
    const t = await preAdr(ws, { aiOrigin: { provider: 'mock', op: 'generate', runId } });
    await completePass();
    expect(await stamp(t)).toMatchObject({ orgId: orgA, ownerSubject: { kind: 'project', id: projectP }, scopedBy: 'backfill:run' });
  });

  it('refs: one A document stamps A; an A document and a B canvas stay unscoped (ambiguous); two A projects stamp the org only', async () => {
    const onlyA = await preAdr();
    const split = await preAdr();
    const twoProjects = await preAdr();
    const nobody = await preAdr();
    await docShowing(orgA, [onlyA, split]);
    await createCanvasForTenant(ws, { canvasTypeId: 'canvas.drawing', orgId: orgB, initialState: { shapes: [{ src: assetServeUrl(split) }] } });
    await docShowing(orgA, [twoProjects], { kind: 'project', id: projectP });
    await createCanvasForTenant(ws, { canvasTypeId: 'canvas.drawing', orgId: orgA, ownerSubject: { kind: 'project', id: projectQ }, initialState: { img: assetServeUrl(twoProjects) } });
    const lines = await completePass();
    expect(await stamp(onlyA)).toMatchObject({ orgId: orgA, scopedBy: 'backfill:refs' });
    expect((await stamp(onlyA))?.ownerSubject).toBeUndefined();
    expect((await stamp(split))?.scopedBy).toBeUndefined();
    expect((await stamp(split))?.orgId).toBeUndefined();
    expect(await stamp(twoProjects)).toMatchObject({ orgId: orgA, scopedBy: 'backfill:refs' });
    expect((await stamp(twoProjects))?.ownerSubject).toBeUndefined();
    expect((await stamp(nobody))?.scopedBy).toBeUndefined();
    const ambiguous = lines.filter((l) => l.msg === 'asset_scope_backfill_ambiguous');
    expect(ambiguous.some((l) => l.tenantId === ws && l.orgCount === 2)).toBe(true);
    expect(JSON.stringify(ambiguous)).not.toContain(split); // never the token
    const done = lines.find((l) => l.msg === 'asset_scope_backfill_complete');
    expect(done).toBeDefined();
    expect(Number(done!.ambiguous)).toBeGreaterThanOrEqual(1);
    expect(Number(done!.unresolved)).toBeGreaterThanOrEqual(1);
    expect(Number(done!.stampedRefs)).toBeGreaterThanOrEqual(2);
    // Data Health reads the completed pass.
    const check = await assetOwnerScopeCheck();
    expect(check).toMatchObject({ id: 'asset-owner-scope', code: 'residue' });
    expect(Number(check.params?.ambiguous)).toBe(Number(done!.ambiguous));
    expect((await readAssetScopeBackfillProgress())?.lastPass?.counts.ambiguous).toBe(Number(done!.ambiguous));
  });
});

describe('ADR 1211 P2 — a stamped row is never rewritten, except to match its library row', () => {
  it('a write stamp survives a contrary reference; a library row repairs a disagreeing byte row', async () => {
    const stampedB = (await storeMediaAsset(ws, { contentBase64: PNG, contentType: 'image/png', owner: { orgId: orgB } })).token;
    await docShowing(orgA, [stampedB]);
    const drifted = (await storeMediaAsset(ws, { contentBase64: PNG, contentType: 'image/png', owner: { orgId: ws } })).token;
    await createAsset({ tenantId: ws, orgId: orgA, ownerSubject: { kind: 'project', id: projectQ }, name: 'y.png', contentType: 'image/png', sizeBytes: 1, storageRef: drifted, serveToken: drifted, uploadedBy: 'u1' });
    await completePass();
    expect(await stamp(stampedB)).toMatchObject({ orgId: orgB, scopedBy: 'write' });
    expect(await stamp(drifted)).toMatchObject({ orgId: orgA, ownerSubject: { kind: 'project', id: projectQ }, scopedBy: 'backfill:library' });
  });
});

describe('ADR 1211 P2 — bounded steps', () => {
  it('a step stops at the first row of a fourth tenant; the next step resumes after it', async () => {
    for (const t of ['org:p2-t1', 'org:p2-t2', 'org:p2-t3', 'org:p2-t4']) await preAdr(t);
    // The expected stop: the key order of every byte row in the store now.
    const rows = [...(await hostExtStorage().kvList('hostext:media:bytes:'))].sort((a, b) => byKey(a.key, b.key)); // the storage's page order
    const seen = new Set<string>();
    let stopAt = rows.length;
    for (const [i, r] of rows.entries()) {
      const tenantId = (JSON.parse(r.value) as { tenantId: string }).tenantId;
      if (!seen.has(tenantId)) { if (seen.size === 3) { stopAt = i; break; } seen.add(tenantId); }
    }
    expect(stopAt).toBeLessThan(rows.length); // non-vacuous: there are ≥ 4 tenants
    // Only the tenant rule is under test here: lift the one-scan-per-step rule.
    const first = await backfillAssetOwnerScopeStep(10_000, { refBuildsPerStep: Infinity });
    expect(first.rows).toBe(stopAt);
    expect(first.done).toBe(false);
    expect((await readAssetScopeBackfillProgress())?.cursor).toBe(`b:${rows[stopAt - 1]!.key}`);
    let done = false;
    for (let i = 0; i < 100 && !done; i++) done = (await backfillAssetOwnerScopeStep(10_000)).done;
    expect(done).toBe(true);
  });

  it('nothing runs while OPENWOP_ASSET_SCOPE=off, from the step or from the reconcile tick', async () => {
    const t = await preAdr();
    await createAsset({ tenantId: ws, orgId: orgA, name: 'z.png', contentType: 'image/png', sizeBytes: 1, storageRef: t, serveToken: t, uploadedBy: 'u1' });
    process.env.OPENWOP_ASSET_SCOPE = 'off';
    expect(await backfillAssetOwnerScopeStep()).toMatchObject({ rows: 0 });
    process.env.OPENWOP_ASSET_ACCESS = 'report';
    const report = await reconcilePublicAssetGrantsOnce();
    expect(report.ownerRows).toBeUndefined();
    expect(await readAssetScopeBackfillProgress()).toBeNull();
    expect((await stamp(t))?.scopedBy).toBeUndefined();
    // With the switch on, the reconcile tick drives a step.
    process.env.OPENWOP_ASSET_SCOPE = 'report';
    const on = await reconcilePublicAssetGrantsOnce();
    expect(on.ownerRows).toBeGreaterThan(0);
  });
});

describe('ADR 1211 P2 — bounded work, not only rows (review F2)', () => {
  afterEach(() => { __unregisterAssetOwnerRefSource('test-probe'); });

  it('a step builds at most one tenant\'s reference map, and a pass scans each tenant once', async () => {
    for (const t of ['org:p2-w1', 'org:p2-w2', 'org:p2-w3']) { await preAdr(t); await preAdr(t); }
    let stepNo = 0;
    const scans: Array<{ step: number; tenantId: string }> = [];
    registerAssetOwnerRefSource('test-probe', async function* (tenantId) { scans.push({ step: stepNo, tenantId }); });
    let done = false;
    for (; stepNo < 500 && !done; stepNo++) done = (await backfillAssetOwnerScopeStep()).done;
    expect(done).toBe(true);
    const mine = scans.filter((s) => s.tenantId.startsWith('org:p2-w'));
    expect(mine.map((s) => s.tenantId).sort()).toEqual(['org:p2-w1', 'org:p2-w2', 'org:p2-w3']); // once each (cached)
    const perStep = new Map<number, number>();
    for (const s of scans) perStep.set(s.step, (perStep.get(s.step) ?? 0) + 1);
    expect(Math.max(...perStep.values())).toBe(1); // non-vacuous: scans happened, one per step at most
  });

  it('a step that is out of budget stops after one row and resumes there', async () => {
    await preAdr(); await preAdr();
    const r = await backfillAssetOwnerScopeStep(200, { budgetMs: -1 });
    expect(r.rows).toBe(1);
    expect(r.done).toBe(false);
    const cursor = (await readAssetScopeBackfillProgress())?.cursor;
    const again = await backfillAssetOwnerScopeStep(200, { budgetMs: -1 });
    expect(again.rows).toBe(1);
    expect((await readAssetScopeBackfillProgress())?.cursor).not.toBe(cursor); // it moved on, one row
  });

  it('steps never overlap: a second step while one runs is busy and moves nothing', async () => {
    await preAdr('org:p2-sf');
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    let entered!: () => void;
    const inside = new Promise<void>((res) => { entered = res; });
    registerAssetOwnerRefSource('test-probe', async function* (tenantId) { if (tenantId === 'org:p2-sf') { entered(); await gate; } });
    // Walk until the step that reaches org:p2-sf's row parks in the probe.
    let first: Promise<unknown> | undefined;
    for (let i = 0; i < 500 && !first; i++) {
      const p = backfillAssetOwnerScopeStep();
      const parked = await Promise.race([inside.then(() => true), p.then(() => false)]);
      if (parked) first = p;
    }
    expect(first).toBeDefined();
    const before = await readAssetScopeBackfillProgress();
    const second = await backfillAssetOwnerScopeStep();
    expect(second).toMatchObject({ rows: 0, busy: true });
    expect(await readAssetScopeBackfillProgress()).toEqual(before);
    release();
    await first;
    expect(await backfillAssetOwnerScopeStep()).not.toHaveProperty('busy');
  });
});
