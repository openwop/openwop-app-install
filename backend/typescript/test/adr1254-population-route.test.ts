/**
 * ADR 1254 §4.2 (B9) — `GET /host/openwop-app/workflows/:workflowId/population`,
 * the builder's "here now" read, over HTTP.
 *
 *  - the owner gets the in-flight counts per revision and node (terminal runs
 *    excluded), with the published version number;
 *  - another tenant, and an unknown id, get the SAME 404 (no existence leak);
 *  - an invalid id is a 400;
 *  - two clients, one tenant: a member of client A counts A's runs and the
 *    unstamped ones, never client B's.
 *
 * The client stamp is written straight to the run row, as in the ADR 1121 test:
 * `POST /runs` strips it from caller metadata.
 *
 * Sabotage witness (B10): drop the `mayRead` filter in the route and "a client-A
 * member counts only A" goes red (B's waiting contact is counted).
 *
 * unique-kill: backend/typescript/src/routes/workflows.ts — the population read counting another client's runs or answering another tenant with anything but the same 404
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { listRevisions, markRevisionPublished } from '../src/host/workflowRevisions.js';

let server: http.Server;
let BASE = '';
let n = 0;
let storage: Storage;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T = unknown> { status: number; body: T }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
    const text = res.status === 204 ? '' : await res.text();
    let out: unknown;
    try { out = text ? JSON.parse(text) : undefined; } catch { out = text; }
    return { status: res.status, body: out as T };
  };
  return { get: <T = unknown>(p: string) => call<T>('GET', p), post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b) };
}
type Client = ReturnType<typeof client>;
async function signup(c: Client): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `pop-${Date.now()}-${n++}@acme.test` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
const enc = encodeURIComponent;
const OPS = 'openwop-app.campaignOps';

interface Population {
  workflowId: string; truncated: boolean;
  byRevision: Array<{ revision: string | null; version?: number; published: boolean; total: number; byNode: Record<string, { waiting: number; running: number }> }>;
}

/** A shared workspace with two client orgs, a workflow the workspace owns, and
 *  runs of it written straight to storage. */
async function agency() {
  const owner = client();
  await signup(owner);
  const ws = (await owner.post<{ workspaceId: string }>('/host/openwop-app/workspaces', { name: `Pop-${n++}` })).body.workspaceId;
  expect((await owner.post(`/host/openwop-app/workspaces/${enc(ws)}/switch`)).status).toBe(200);
  const org = async (name: string): Promise<string> => {
    const r = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.orgId;
  };
  const orgA = await org('Client A');
  const orgB = await org('Client B');
  const wf = `wf.adr1254-pop-${n++}`;
  const created = await owner.post('/host/openwop-app/workflows', {
    workflowId: wf, nodes: [{ nodeId: 'wait', typeId: 'core.flow.noop' }, { nodeId: 'send', typeId: 'core.flow.noop' }],
    edges: [{ edgeId: 'e', sourceNodeId: 'wait', targetNodeId: 'send' }], metadata: { name: 'Pop' },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  // The tenant id the workspace runs under: read it off a real run.
  const probe = await owner.post<{ runId: string }>('/runs', { workflowId: 'conformance-noop', inputs: {} });
  const tenantId = (await storage.getRun(probe.body.runId.slice(probe.body.runId.lastIndexOf('/') + 1)))!.tenantId;
  const [rev] = await listRevisions(wf);
  expect(rev, 'the save recorded a revision').toBeTruthy();
  let k = 0;
  const run = async (o: Partial<RunRecord>): Promise<void> => {
    const now = new Date().toISOString();
    await storage.insertRun({ runId: `pop-${wf}-${k++}`, workflowId: wf, tenantId, status: 'waiting-external', inputs: {}, metadata: {}, configurable: {}, createdAt: now, updatedAt: now, ...o });
  };
  const join = async (clients: string[]): Promise<Client> => {
    const c = client();
    const u = await signup(c);
    for (const [orgId, roles] of [[ws, ['viewer']], ...clients.map((o) => [o, ['viewer']] as const)] as const) {
      const add = await owner.post(`/host/openwop-app/test/orgs/${enc(orgId)}/members`, { displayName: 'P', subject: u.userId, roles });
      expect(add.status, JSON.stringify(add.body)).toBe(201);
    }
    expect((await c.post(`/host/openwop-app/workspaces/${enc(ws)}/switch`)).status).toBe(200);
    return c;
  };
  return { owner, wf, tenantId, rev: rev!.revisionHash, orgA, orgB, run, join };
}

const cell = (p: Population, rev: string | null, node: string) => p.byRevision.find((r) => r.revision === rev)?.byNode[node];

describe('ADR 1254 — GET …/workflows/:id/population', () => {
  it('the owner gets in-flight counts per revision and node; terminal runs are not counted; the version is numbered', async () => {
    const a = await agency();
    await markRevisionPublished(a.tenantId, a.wf, a.rev, '2026-12-01T00:00:00.000Z');
    await a.run({ currentNodeId: 'wait', metadata: { definitionRevision: a.rev } });
    await a.run({ currentNodeId: 'wait', metadata: { definitionRevision: a.rev } });
    await a.run({ status: 'running', currentNodeId: 'send', metadata: { definitionRevision: a.rev } });
    await a.run({ status: 'completed', currentNodeId: 'send', metadata: { definitionRevision: a.rev } });
    await a.run({ status: 'running', currentNodeId: 'wait', metadata: {} }); // a draft test run: no revision
    const r = await a.owner.get<Population>(`/host/openwop-app/workflows/${enc(a.wf)}/population`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.truncated).toBe(false);
    const pinned = r.body.byRevision.find((x) => x.revision === a.rev)!;
    expect(pinned).toMatchObject({ version: 1, total: 3 });
    expect(pinned.byNode).toEqual({ wait: { waiting: 2, running: 0 }, send: { waiting: 0, running: 1 } });
    const draft = r.body.byRevision.find((x) => x.revision === null)!;
    expect(draft).toMatchObject({ total: 1, published: false });
    expect(draft).not.toHaveProperty('version');
  });

  it('another tenant and an unknown id get the same 404; an invalid id is a 400', async () => {
    const a = await agency();
    const stranger = client();
    await signup(stranger);
    const foreign = await stranger.get<{ error: string; message: string }>(`/host/openwop-app/workflows/${enc(a.wf)}/population`);
    const unknown = await a.owner.get<{ error: string; message: string }>(`/host/openwop-app/workflows/${enc('wf.adr1254-none')}/population`);
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body.error).toBe(unknown.body.error);
    expect(foreign.body.message).toBe(unknown.body.message);
    expect((await a.owner.get(`/host/openwop-app/workflows/${enc('bad~id')}/population`)).status).toBe(400);
  });

  it('two clients, one tenant: a client-A member counts only A and the unstamped runs', async () => {
    const a = await agency();
    await a.run({ currentNodeId: 'wait', metadata: { definitionRevision: a.rev, [OPS]: { orgId: a.orgA } } });
    await a.run({ currentNodeId: 'wait', metadata: { definitionRevision: a.rev, [OPS]: { orgId: a.orgB } } });
    await a.run({ currentNodeId: 'wait', metadata: { definitionRevision: a.rev, [OPS]: { orgId: a.orgB } } });
    await a.run({ currentNodeId: 'wait', metadata: { definitionRevision: a.rev } });
    const all = await a.owner.get<Population>(`/host/openwop-app/workflows/${enc(a.wf)}/population`);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(cell(all.body, a.rev, 'wait'), 'the owner (tenant-wide) counts every run').toEqual({ waiting: 4, running: 0 });
    const memberA = await a.join([a.orgA]);
    const mine = await memberA.get<Population>(`/host/openwop-app/workflows/${enc(a.wf)}/population`);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(cell(mine.body, a.rev, 'wait'), 'a client-A member never counts client B').toEqual({ waiting: 2, running: 0 });
  });
});
