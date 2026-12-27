/**
 * ADR 1121 (#5929 item 1) — a run FOR a client is read only by people who may
 * read that client.
 *
 * `runs:read` is a union across a subject's org memberships, so a member of
 * client org A held it tenant-wide, and the run reads and `GET /runs` checked
 * only the scope and the tenant. A's members could list and open B's runs.
 *
 * Driven over HTTP in a shared workspace with two client orgs, on both
 * contracts. The client stamp is written straight to the run row, because
 * `CAMPAIGN_ATTRIBUTION_KEYS` strips it from caller metadata: only feature
 * services stamp it.
 *
 * The "door" cases drive the reads that take a run id outside the run routes (two chat
 * tools, the eval workflow surface and baseline, the compensation console, the CRM provenance read, the App Builder review
 * tool). Each goes red when that door stops asking the run rule. The scope case goes red when
 * `runUserReader` drops the scope it is given and asks only for read.
 *
 * The review of a step waiting on a client's run follows the same rule (the second
 * describe): the inbox list, the single read, the decide route, the resume token and
 * the live `review.updated` hint. Red when any one of these stops asking the client
 * floor: the list or the single read (`interruptVisible`), the decide floor
 * (`holdsDecideFloor`), `canDecide`, the stream's check, or the arm that keeps a
 * named approver in.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { listReviews } from '../src/host/reviewProjection.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { seedShowcaseWorkforces } from '../src/host/workforceService.js';
import { builtinAgentTool, createScopedAgentToolProvider } from '../src/host/agentToolProvider.js';
import { createCustomRole } from '../src/host/accessControlService.js';
import { AGENT_SUITE_KIND } from '../src/host/evals/agentEvalRun.js';
import { registerScriptedEvalAgent, SCRIPTED_AGENT_ID } from '../src/host/evals/fixtureSuites.js';
import { buildFeatureSurfaces } from '../src/host/featureSurfaces.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import type { NodeContext, NodeOutcome } from '../src/executor/types.js';
import { MCP_NODE_PREFIX } from '../src/features/app-builder/mcpControlNodes.js';
import { runUserReader } from '../src/host/runClientAccess.js';
import type { RunRecord } from '../src/types.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { CAMPAIGN_CHANNELS_GENERATE_TOOL_ID } from '../src/features/campaign-channels/agentTools.js';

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
  for (const id of ['users', 'evals', 'operations', 'crm', 'app-builder', 'campaign-brief', 'campaign-channels', 'campaign-orchestration']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  await seedShowcaseWorkforces(storage, 1_750_000_000_000); // registers the workforce catalog the dashboards read
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T = unknown> { status: number; body: T }
interface RunList { runs: { runId: string }[] }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...headers, ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const text = res.status === 204 ? '' : await res.text();
    let out: unknown;
    try { out = text ? JSON.parse(text) : undefined; } catch { out = text; }
    return { status: res.status, body: out as T };
  };
  return {
    /** Open the live notification stream as this person; frames collect until `close`. */
    stream: async () => {
      const ac = new AbortController();
      const res = await fetch(`${BASE}/host/openwop-app/notifications/stream`, { headers: { cookie }, signal: ac.signal });
      expect(res.status).toBe(200);
      const seen: string[] = [];
      const reader = res.body!.getReader();
      const done = (async () => {
        const dec = new TextDecoder();
        for (;;) { const r = await reader.read(); if (r.done) return; seen.push(dec.decode(r.value, { stream: true })); }
      })().catch(() => { /* aborted by close() */ });
      return { text: () => seen.join(''), close: async () => { ac.abort(); await done; } };
    },
    get: <T = unknown>(p: string, h?: Record<string, string>) => call<T>('GET', p, undefined, h),
    post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b),
    put: <T = unknown>(p: string, b?: unknown) => call<T>('PUT', p, b),
    del: <T = unknown>(p: string) => call<T>('DELETE', p),
  };
}
type Client = ReturnType<typeof client>;
async function signup(c: Client): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `client-run-${Date.now()}-${n++}@acme.test` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
const raw = (id: string): string => id.slice(id.lastIndexOf('/') + 1);
const V2 = { 'OpenWOP-Version': '2' };
const OPS = 'openwop-app.campaignOps';
const enc = encodeURIComponent;
/** Raw run id → the id `POST /runs` answered with, which the HTTP paths take. */
const wire = new Map<string, string>();
const at = (id: string): string => enc(wire.get(id) ?? id);

/** A shared workspace with two client orgs. `join` adds a person at the root
 *  with `rootRole`, and in each named client org as a viewer. */
async function agency() {
  const owner = client();
  await signup(owner);
  const ws = (await owner.post<{ workspaceId: string }>('/host/openwop-app/workspaces', { name: `Agency-${n++}` })).body.workspaceId;
  expect((await owner.post(`/host/openwop-app/workspaces/${enc(ws)}/switch`)).status).toBe(200);
  const org = async (name: string): Promise<string> => {
    const r = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.orgId;
  };
  const orgA = await org('Client A');
  const orgB = await org('Client B');
  const ids = new Map<Client, string>();
  const join = async (rootRole: string, clients: string[], clientRole: string | Record<string, string> = 'viewer'): Promise<Client> => {
    const c = client();
    const u = await signup(c);
    ids.set(c, u.userId);
    for (const [orgId, roles] of [[ws, [rootRole]], ...clients.map((o) => [o, [typeof clientRole === 'string' ? clientRole : clientRole[o]!]] as const)] as const) {
      const add = await owner.post(`/host/openwop-app/test/orgs/${enc(orgId)}/members`, { displayName: 'P', subject: u.userId, roles });
      expect(add.status, JSON.stringify(add.body)).toBe(201);
    }
    expect((await c.post(`/host/openwop-app/workspaces/${enc(ws)}/switch`)).status).toBe(200);
    return c;
  };
  /** Start a run as the owner and stamp it for `stamp` (a client org, or raw metadata). */
  const run = async (stamp?: string | Record<string, unknown>): Promise<string> => {
    const r = await owner.post<{ runId: string }>('/runs', { workflowId: 'conformance-noop', inputs: {} });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const id = raw(r.body.runId);
    wire.set(id, r.body.runId);
    if (stamp !== undefined) {
      const row = await storage.getRun(id);
      await storage.updateRun(id, { metadata: { ...(row?.metadata ?? {}), ...(typeof stamp === 'string' ? { [OPS]: { orgId: stamp } } : stamp) } });
    }
    return id;
  };
  /** A stored run of `workflowId` for client `orgId`, as a feature service writes one. */
  const stored = async (orgId: string, over: Partial<RunRecord> & { workflowId: string }): Promise<string> => {
    const now = new Date().toISOString();
    // The run-id grammar (identity.md §5) wants 16 characters or more. A shorter id is
    // never bound to its tenant on the wire, so an eval baseline would record a bad event.
    const runId = `door-1121-${String(n++).padStart(8, '0')}`;
    await storage.insertRun({ runId, tenantId: ws, status: 'completed', inputs: {}, configurable: {}, createdAt: now, updatedAt: now, ...over, metadata: { ...(over.metadata ?? {}), [OPS]: { orgId } } });
    return runId;
  };
  /** A run waiting at a real approval gate, stamped for `stamp`; its review id. */
  const gate = async (stamp?: string | Record<string, unknown>, config: Record<string, unknown> = {}): Promise<{ runId: string; interruptId: string; review: string }> => {
    const workflowId = `client-gate-${n++}`;
    const reg = await owner.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.approvalGate', config: { prompt: GATE_TEXT, ...config } }], edges: [] });
    expect(reg.status, JSON.stringify(reg.body)).toBeLessThan(300);
    const r = await owner.post<{ runId: string }>('/runs', { workflowId, inputs: {} });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const runId = raw(r.body.runId);
    wire.set(runId, r.body.runId);
    const it = await vi.waitFor(async () => {
      const open = (await storage.listOpenInterrupts(runId))[0];
      if (!open || !(await storage.getRun(runId))?.status.startsWith('waiting')) throw new Error('the gate is not open yet');
      return open;
    }, { timeout: 5000, interval: 20 });
    if (stamp !== undefined) await storage.updateRun(runId, { metadata: { ...((await storage.getRun(runId))?.metadata ?? {}), ...(typeof stamp === 'string' ? { [OPS]: { orgId: stamp } } : stamp) } });
    return { runId, interruptId: it.interruptId, review: `interrupt:${it.interruptId}` };
  };
  return { owner, ws, orgA, orgB, join, run, stored, gate, userIdOf: (c: Client): string => ids.get(c)! };
}
const GATE_TEXT = 'Approve the launch copy';

const listed = async (c: Client, h?: Record<string, string>): Promise<Set<string>> => {
  const r = await c.get<RunList>('/runs?limit=200', h);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return new Set(r.body.runs.map((x) => raw(x.runId)));
};

describe('ADR 1121 — a client\'s runs are read by that client\'s people', () => {
  it('a member of client A opens and lists A\'s run and the unstamped run, never B\'s, on both contracts', async () => {
    const a = await agency();
    const memberA = await a.join('viewer', [a.orgA]);
    const runA = await a.run(a.orgA);
    const runB = await a.run(a.orgB);
    const plain = await a.run();

    for (const h of [undefined, V2]) {
      expect((await memberA.get(`/runs/${at(runA)}`, h)).status, 'own client').toBe(200);
      expect((await memberA.get(`/runs/${at(plain)}`, h)).status, 'no client: unchanged').toBe(200);
      const other = await memberA.get<{ error?: string }>(`/runs/${at(runB)}`, h);
      expect(other.status, 'another client\'s run reads as absent').toBe(404);
      const ids = await listed(memberA, h);
      expect(ids.has(runA)).toBe(true);
      expect(ids.has(plain)).toBe(true);
      expect(ids.has(runB), 'another client\'s run is not listed').toBe(false);
    }
    // Same answer as a run that does not exist: no existence leak.
    const wB = wire.get(runB) ?? runB;
    const absent = `${wB.slice(0, wB.lastIndexOf('/') + 1)}00000000-0000-4000-8000-000000000000`;
    const missing = await memberA.get<{ error?: string }>(`/runs/${enc(absent)}`);
    const foreign = await memberA.get<{ error?: string }>(`/runs/${at(runB)}`);
    expect(foreign.status).toBe(missing.status);
    expect(foreign.body.error).toBe(missing.body.error);
  });

  it('the event poll, :diff and DELETE refuse another client\'s run as absent', async () => {
    const a = await agency();
    const editorA = await a.join('editor', [a.orgA], 'editor');
    const runA = await a.run(a.orgA);
    const runB = await a.run(a.orgB);
    expect((await editorA.get(`/runs/${at(runA)}/events/poll`)).status).toBe(200);
    expect((await editorA.get(`/runs/${at(runB)}/events/poll`)).status).toBe(404);
    expect((await editorA.get(`/runs/${at(runA)}:diff?against=${at(runB)}`)).status).toBe(404);
    expect((await editorA.del(`/runs/${at(runB)}`)).status).toBe(404);
    expect(await storage.getRun(runB), 'the refused delete removed nothing').not.toBeNull();
  });

  it('a workspace admin who belongs to no client reads every client\'s runs', async () => {
    const a = await agency();
    const admin = await a.join('admin', []);
    const runA = await a.run(a.orgA);
    const runB = await a.run(a.orgB);
    for (const h of [undefined, V2]) {
      expect((await admin.get(`/runs/${at(runA)}`, h)).status).toBe(200);
      expect((await admin.get(`/runs/${at(runB)}`, h)).status).toBe(200);
      const ids = await listed(admin, h);
      expect(ids.has(runA) && ids.has(runB)).toBe(true);
    }
  });

  it('a root viewer who belongs to no client sees none of its runs', async () => {
    const a = await agency();
    const rootOnly = await a.join('viewer', []);
    const runA = await a.run(a.orgA);
    expect((await rootOnly.get(`/runs/${at(runA)}`)).status).toBe(404);
    expect((await listed(rootOnly)).has(runA)).toBe(false);
  });

  it('/reviews lists, opens and answers a run\'s question for the people who may read the run', async () => {
    const R = '/host/openwop-app/reviews';
    const a = await agency();
    const editorA = await a.join('editor', [a.orgA], 'editor');
    const admin = await a.join('admin', []);
    const workflowId = `wf.adr1121.ask.${n++}`;
    const made = await a.owner.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'ask', typeId: 'core.interrupt', config: { kind: 'clarification', data: { question: 'Which one?' } } }], edges: [] });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    /** A run that waits on a question, stamped for `orgId`. */
    const ask = async (orgId?: string): Promise<{ interruptId: string; review: string }> => {
      const r = await a.owner.post<{ runId: string }>('/runs', { workflowId, inputs: {} });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      const id = raw(r.body.runId);
      let open = (await storage.listOpenInterrupts(id))[0];
      for (let i = 0; i < 150 && !(open && (await storage.getRun(id))?.status.startsWith('waiting')); i++) {
        await new Promise((res) => setTimeout(res, 20));
        open = (await storage.listOpenInterrupts(id))[0];
      }
      if (!open) throw new Error(`no open question on ${id}`);
      if (orgId) await storage.updateRun(id, { metadata: { ...((await storage.getRun(id))?.metadata ?? {}), [OPS]: { orgId } } });
      return { interruptId: open.interruptId, review: `interrupt:${open.interruptId}` };
    };
    const [forA, forB, plain] = [await ask(a.orgA), await ask(a.orgB), await ask()];
    const inbox = async (c: Client): Promise<string[]> => {
      const r = await c.get<{ items: { reviewId: string }[] }>(R);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.items.map((x) => x.reviewId).sort();
    };
    const answer = (c: Client, review: string) => c.post<{ error?: string }>(`${R}/${review}/actions/resolve`, { value: { answer: 'the blue one' } });

    // The list.
    expect(await inbox(editorA)).toEqual([forA.review, plain.review].sort());
    expect(await inbox(admin)).toEqual([forA.review, forB.review, plain.review].sort());

    // One review: the other client's reads exactly as a missing one.
    const none = 'interrupt:00000000-0000-4000-8000-000000000000';
    const missing = await editorA.get<Record<string, unknown>>(`${R}/${none}`);
    const other = await editorA.get<Record<string, unknown>>(`${R}/${forB.review}`);
    expect(missing.status).toBe(404);
    expect(other.status).toBe(404);
    expect(other.body).toMatchObject({ error: missing.body.error, message: missing.body.message });
    expect((await editorA.get(`${R}/${forA.review}`)).status).toBe(200);
    expect((await admin.get(`${R}/${forB.review}`)).status).toBe(200);

    // Handing it on: neither end can be someone who may not read the run.
    const handoff = { intent: 'Please pick one' };
    expect((await editorA.get(`${R}/${forB.review}/handoff`)).status).toBe(404);
    expect((await admin.post(`${R}/${forB.review}/handoff`, { to: a.userIdOf(editorA), handoff })).status).toBe(422);
    expect((await admin.post(`${R}/${forA.review}/handoff`, { to: a.userIdOf(editorA), handoff })).status).toBe(201);

    // The answer: refused as absent, and the question stays open.
    const refused = await answer(editorA, forB.review);
    const absent = await answer(editorA, none);
    expect(refused.status).toBe(404);
    expect(refused.body.error).toBe(absent.body.error);
    expect((await storage.getInterrupt(forB.interruptId))?.resolvedAt, 'still open').toBeUndefined();
    for (const [c, q] of [[editorA, forA], [editorA, plain], [admin, forB]] as const) {
      const ok = await answer(c, q.review);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    }
  });

  it('a stamp that disagrees with itself fails closed for members, and admins still read it', async () => {
    const a = await agency();
    const memberA = await a.join('viewer', [a.orgA]);
    const admin = await a.join('admin', []);
    const split = await a.run({ [OPS]: { orgId: a.orgA }, campaignOrchestration: { orgId: a.orgB } });
    expect((await memberA.get(`/runs/${at(split)}`)).status).toBe(404);
    expect((await listed(memberA)).has(split)).toBe(false);
    expect((await admin.get(`/runs/${at(split)}`)).status).toBe(200);
  });

  it('residue: the workforce trace search finds only runs whose client the caller may read', async () => {
    const HERO = 'workforce.finance.invoice-exception';
    const a = await agency();
    const memberA = await a.join('viewer', [a.orgA]);
    const admin = await a.join('admin', []);
    const runA = await a.run({ [OPS]: { orgId: a.orgA }, workforceId: HERO, correlationId: 'corr-1121-a' });
    const runB = await a.run({ [OPS]: { orgId: a.orgB }, workforceId: HERO, correlationId: 'corr-1121-b' });
    const trace = async (c: Client, q: string) => {
      const r = await c.get<{ matches: { runId: string }[]; scanned: number }>(`/host/openwop-app/workforces/${HERO}/trace?q=${q}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body;
    };
    expect((await trace(memberA, 'corr-1121-a')).matches.map((m) => raw(m.runId))).toEqual([runA]);
    expect((await trace(memberA, 'corr-1121-b')).matches, 'another client\'s run is not searchable').toEqual([]);
    expect((await trace(memberA, 'corr-1121')).scanned, 'nor counted').toBe(1);
    expect((await trace(admin, 'corr-1121-b')).matches.map((m) => raw(m.runId))).toEqual([runB]);
  });

  it('door: the failure-diagnosis tool answers for another client\'s run as for one that does not exist', async () => {
    const a = await agency();
    const [memberA, admin] = [await a.join('viewer', [a.orgA]), await a.join('admin', [])];
    const failed = { workflowId: 'wf-1121', status: 'failed' as const, error: { code: 'provider_error', message: 'Down.' } };
    const [runA, runB] = [await a.stored(a.orgA, failed), await a.stored(a.orgB, failed)];
    const read = async (c: Client, runId: string) => (await builtinAgentTool('openwop:runs.diagnose')!.run({ runId }, { tenantId: a.ws, actingUserId: a.userIdOf(c) })).content;
    expect(await read(memberA, runA)).toContain('provider_error');
    expect(await read(memberA, runB)).toBe(await read(memberA, 'no-such-run'));
    expect(await read(admin, runB)).toContain('provider_error');
  });

  it('door: the eval-summary tool does too', async () => {
    const a = await agency();
    const memberA = await a.join('viewer', [a.orgA]);
    const evalRun = { workflowId: 'eval:test.acme.evals.door@1.0.0', metadata: { mode: 'eval', eval: { kind: AGENT_SUITE_KIND, suiteRef: 'test.acme.evals.door@1.0.0', suiteSource: 'tenant', agentId: 'agent-1121' }, evalSummary: { passed: true } } };
    const [runA, runB] = [await a.stored(a.orgA, evalRun), await a.stored(a.orgB, evalRun)];
    const read = async (runId: string) => builtinAgentTool('openwop:agent-evals.get-summary')!.run({ runId }, { tenantId: a.ws, actingUserId: a.userIdOf(memberA) });
    expect(JSON.parse((await read(runA)).content)).toMatchObject({ runId: runA, summary: { passed: true } });
    expect(await read(runB)).toEqual(await read('no-such-run'));
  });

  it('door: the eval workflow surface reads and cancels a run only for its client\'s people', async () => {
    const a = await agency();
    const editorA = await a.join('editor', [a.orgA], 'editor');
    const readerB = await a.join('editor', [a.orgB], 'viewer');
    const evalRun = { workflowId: 'eval:test.acme.evals.door@1.0.0', status: 'running' as const, metadata: { mode: 'eval', eval: { kind: AGENT_SUITE_KIND, suiteRef: 'test.acme.evals.door@1.0.0', suiteSource: 'tenant', agentId: 'agent-1121' }, evalSummary: { passed: true } } };
    const [runA, runB] = [await a.stored(a.orgA, evalRun), await a.stored(a.orgB, evalRun)];
    const evals = (c: Client) => buildFeatureSurfaces({ tenantId: a.ws, actingUserId: a.userIdOf(c), runId: 'wf-door-1121' })['evals']!;
    const absent = { code: 'not_found', message: 'Eval run not found.' };

    expect(await evals(editorA)['getRun']!({ runId: runA })).toMatchObject({ runId: runA, summary: { passed: true } });
    await expect(evals(editorA)['getRun']!({ runId: runB })).rejects.toMatchObject(absent);
    await expect(evals(editorA)['getRun']!({ runId: 'no-such-run' })).rejects.toMatchObject(absent);
    // Reading B is not cancelling for B: `runs:cancel` must be held in the client.
    expect(await evals(readerB)['getRun']!({ runId: runB })).toMatchObject({ runId: runB });
    await expect(evals(readerB)['cancelRun']!({ runId: runB })).rejects.toMatchObject(absent);
    await expect(evals(editorA)['cancelRun']!({ runId: runB })).rejects.toMatchObject(absent);
    expect((await storage.getRun(runB))?.status, 'a refused cancel changes nothing').toBe('running');
    expect(await evals(editorA)['cancelRun']!({ runId: runA })).toMatchObject({ outcome: 'cancelled' });
  });

  it('door: another client\'s eval run is no baseline, over HTTP and from the chat tool', async () => {
    registerScriptedEvalAgent();
    const a = await agency();
    const editorA = await a.join('editor', [a.orgA], 'editor');
    const suiteId = 'test.acme.evals.baseline-door';
    const ref = `${suiteId}@1.0.0`;
    const put = await editorA.put(`/host/openwop-app/agent-evals/suites/${ref}`, {
      suiteId, version: '1.0.0', targetAgentId: SCRIPTED_AGENT_ID, modes: ['golden', 'regression'], thresholds: { passScore: 1 },
      tasks: [{ taskId: 't1', input: { script: [], output: 'all done' }, expected: { kind: 'golden', match: { strategy: 'contains', value: 'all done' } } }],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const done = { workflowId: `eval:${ref}`, metadata: { mode: 'eval', eval: { kind: AGENT_SUITE_KIND, suiteRef: ref, suiteSource: 'tenant', agentId: SCRIPTED_AGENT_ID }, evalSummary: { suiteId, suiteVersion: '1.0.0', aggregateScore: 0.5, passed: false, taskCount: 1, passedCount: 0, totalCostUsd: 0, tasks: [] } } };
    const [runA, runB] = [await a.stored(a.orgA, done), await a.stored(a.orgB, done)];

    const http = async (baselineRunId: string) => {
      const r = await editorA.post<{ error?: string; details?: { reason?: string } }>('/runs', { mode: 'eval', evalSuiteRef: ref, agentId: SCRIPTED_AGENT_ID, evalModes: ['golden', 'regression'], baselineRunId });
      return [r.status, r.body.error, r.body.details?.reason];
    };
    expect(await http(runB)).toEqual([400, 'validation_error', 'baseline_unusable']);
    expect(await http('no-such-run')).toEqual(await http(runB));
    expect((await http(runA))[0]).toBe(201);

    const tool = async (baselineRunId: string) => builtinAgentTool('openwop:agent-evals.run')!.run({ suiteRef: ref, agentId: SCRIPTED_AGENT_ID, baselineRunId }, { tenantId: a.ws, actingUserId: a.userIdOf(editorA) });
    expect(await tool(runB)).toMatchObject({ isError: true });
    expect(await tool(runB)).toEqual(await tool('no-such-run'));
    expect(JSON.parse((await tool(runA)).content)).toMatchObject({ status: 'pending' });
  });

  it('door: the compensation console reads and acts on a run only for its client\'s people', async () => {
    const a = await agency();
    // Admins pass every client, so the door is only open to a custom operator role.
    const scopes = ['runs:read', 'workspace:read', 'host:compensation:start', 'host:compensation:retry'] as const;
    const atRoot = (await createCustomRole({ tenantId: a.ws, orgId: a.ws, name: 'Recovery', scopes: [...scopes] })).roleId;
    const inA = (await createCustomRole({ tenantId: a.ws, orgId: a.orgA, name: 'Recovery A', scopes: [...scopes] })).roleId;
    const operatorA = await a.join(atRoot, [a.orgA], inA);
    const readerA = await a.join(atRoot, [a.orgA]);
    const [runA, runB] = [await a.stored(a.orgA, { workflowId: 'wf-1121' }), await a.stored(a.orgB, { workflowId: 'wf-1121' })];
    const url = (id: string) => `/host/openwop-app/operations/runs/${id}/compensation`;
    const read = (id: string) => operatorA.get<{ error?: string }>(url(id));
    const act = (c: Client, id: string) => c.post<{ error?: string }>(`${url(id)}/actions`, { action: 'retry' });
    const answer = (x: Res<{ error?: string }>) => [x.status, x.body.error];

    const own = await read(runA);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(answer(await read(runB))).toEqual([404, 'not_found']);
    expect(answer(await read('no-such-run'))).toEqual([404, 'not_found']);
    // Past the gate, the body is what is refused: it names no obligation.
    expect(answer(await act(operatorA, runA))).toEqual([400, 'validation_error']);
    expect(answer(await act(operatorA, runB))).toEqual([404, 'not_found']);
    expect((await storage.listEvents(runB)), 'a refused action writes nothing on the run').toEqual([]);
    expect(answer(await act(readerA, runA)), 'reads the client, holds no recovery scope in it').toEqual([404, 'not_found']);
  });

  it('door: the CRM provenance read', async () => {
    const a = await agency();
    const memberA = await a.join('viewer', [a.orgA]);
    const crm = { workflowId: 'crm.triage', metadata: { featureVariant: { feature: 'crm', variant: 'basic' }, crm: { contactId: 'c-1' } } };
    const [runA, runB] = [await a.stored(a.orgA, crm), await a.stored(a.orgB, crm)];
    const read = (id: string) => memberA.get<{ error?: string; runId?: string }>(`/host/openwop-app/crm/runs/${id}`);
    expect((await read(runA)).body.runId).toBe(runA);
    const [foreign, missing] = [await read(runB), await read('no-such-run')];
    expect([foreign.status, foreign.body.error]).toEqual([404, missing.body.error]);
    expect(missing.status).toBe(404);
  });

  it('door: the App Builder review tool answers a review only for people who approve in its client', async () => {
    const a = await agency();
    const editorA = await a.join('editor', [a.orgA], 'editor');
    const readerB = await a.join('editor', [a.orgB], 'viewer');
    const review = async (orgId: string): Promise<string> => {
      const runId = await a.stored(orgId, { workflowId: 'app-builder.repair', status: 'waiting-approval' });
      await storage.insertInterrupt({ interruptId: `int-${runId}`, runId, nodeId: 'app-builder_repair_0123456789ab_review', kind: 'approval', token: `tok-${runId}`, data: {}, createdAt: new Date().toISOString() });
      return `int-${runId}`;
    };
    const [rA, rB] = [await review(a.orgA), await review(a.orgB)];
    const node = await getNodeRegistry().resolve(`${MCP_NODE_PREFIX}resolve-paused-task`);
    // No answer is sent, so a caller who passes every check is told only that.
    const ask = async (c: Client, interruptId: string) => {
      const ctx: NodeContext = { runId: 'mcp-run', nodeId: 'n', tenantId: a.ws, actingUserId: a.userIdOf(c), inputs: { interruptId }, config: {}, configurable: {}, attempt: 1, secrets: {}, emit: async () => ({ eventId: '', sequence: 0 }) };
      return ((await node!.execute(ctx)) as NodeOutcome & { error?: { code: string; message?: string } }).error;
    };
    expect((await ask(editorA, rA))?.code).toBe('validation_error');
    expect(await ask(editorA, rB)).toEqual({ code: 'not_found', message: `Interrupt '${rB}' not found.` });
    expect((await ask(readerB, rB))?.code, 'may read the client, not approve for it').toBe('forbidden');
  });

  it('a door that acts on a run asks for its own scope in the client, not for read', async () => {
    const a = await agency();
    // An editor of the workspace who may only read client B.
    const readerB = a.userIdOf(await a.join('editor', [a.orgB], 'viewer'));
    const editorB = a.userIdOf(await a.join('editor', [a.orgB], 'editor'));
    const run = (await storage.getRun(await a.stored(a.orgB, { workflowId: 'wf-scope-1121' })))!;
    expect(await runUserReader(run)(readerB)).toBe(true);
    for (const scope of ['runs:cancel', 'approvals:respond'] as const) {
      expect(await runUserReader(run, scope)(readerB), `reads, does not hold ${scope}`).toBe(false);
      expect(await runUserReader(run, scope)(editorB), scope).toBe(true);
    }
  });

  it('residue: an eval run\'s progress is read only by its client\'s people', async () => {
    const a = await agency();
    const memberA = await a.join('viewer', [a.orgA]);
    const evalMeta = { kind: 'agent-suite', suiteRef: 'suite-1121', agentId: 'agent-1121' };
    const runA = await a.run({ [OPS]: { orgId: a.orgA }, eval: evalMeta });
    const runB = await a.run({ [OPS]: { orgId: a.orgB }, eval: evalMeta });
    const progress = (id: string) => memberA.get<{ runId?: string }>(`/host/openwop-app/agent-evals/runs/${at(id)}/progress`);
    const own = await progress(runA);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect((await progress(runB)).status, 'another client\'s eval run reads as absent').toBe(404);
  });
});

interface ReviewRow { reviewId: string; canDecide?: boolean }
const REVIEWS = '/host/openwop-app/reviews';
const inbox = async (c: Client): Promise<Map<string, ReviewRow>> => {
  const r = await c.get<{ items: ReviewRow[] }>(REVIEWS);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return new Map(r.body.items.map((x) => [x.reviewId, x]));
};
const one = (c: Client, review: string) => c.get<ReviewRow & { error?: string }>(`${REVIEWS}/${enc(review)}`);
const decide = (c: Client, review: string) => c.post<{ error?: string }>(`${REVIEWS}/${enc(review)}/actions/approve`, {});
const isOpen = async (interruptId: string): Promise<boolean> => (await storage.getInterrupt(interruptId))?.resolvedAt === undefined;

describe('ADR 1121 — a review of a client\'s run is that client\'s people\'s', () => {
  it('an editor of client A sees and decides A\'s review and the one with no client; B\'s is absent and cannot be decided', async () => {
    const a = await agency();
    const editorA = await a.join('editor', [a.orgA], 'editor');
    const gA = await a.gate(a.orgA);
    const gB = await a.gate(a.orgB);
    const plain = await a.gate();

    const rows = await inbox(editorA);
    expect(rows.get(gA.review)?.canDecide).toBe(true);
    expect(rows.get(plain.review)?.canDecide, 'no client: unchanged').toBe(true);
    expect(rows.has(gB.review), 'another client\'s review is not listed, so not counted').toBe(false);

    const foreign = await one(editorA, gB.review);
    const missing = await one(editorA, 'interrupt:does-not-exist');
    expect([foreign.status, foreign.body.error], 'the same answer as a review that does not exist').toEqual([404, missing.body.error]);
    expect(missing.status).toBe(404);
    expect((await decide(editorA, gB.review)).status).toBe(404);
    expect(await isOpen(gB.interruptId), 'the refused decision changed nothing').toBe(true);

    expect((await decide(editorA, gA.review)).status).toBe(200);
    expect((await decide(editorA, plain.review)).status).toBe(200);
  });

  it('an agent tool\'s read (a person, no request) follows the same rule', async () => {
    const a = await agency();
    const memberA = await a.join('viewer', [a.orgA]);
    const admin = await a.join('admin', []);
    const gA = await a.gate(a.orgA);
    const gB = await a.gate(a.orgB);
    const seen = async (subjectRef?: string) => new Set((await listReviews(storage, { tenantId: a.ws, ...(subjectRef ? { subjectRef } : {}) })).map((r) => r.reviewId as string));
    const mine = await seen(a.userIdOf(memberA));
    expect([mine.has(gA.review), mine.has(gB.review)]).toEqual([true, false]);
    const all = await seen(a.userIdOf(admin));
    expect([all.has(gA.review), all.has(gB.review)]).toEqual([true, true]);
    const nobody = await seen();
    expect([nobody.has(gA.review), nobody.has(gB.review)], 'no person reads no client').toEqual([false, false]);
  });

  it('who may read a client but not approve for it sees the review and cannot decide it, on any lane', async () => {
    const a = await agency();
    // An editor of the workspace and of A who only reads B: neither is authority in B.
    const mixed = await a.join('editor', [a.orgA, a.orgB], { [a.orgA]: 'editor', [a.orgB]: 'viewer' });
    const editorB = await a.join('editor', [a.orgB], 'editor');
    const gB = await a.gate(a.orgB);
    const token = async (c: Client): Promise<string | undefined> => {
      const r = await c.get<{ interrupts: { token?: string }[] }>(`/host/openwop-app/runs/${enc(gB.runId)}/interrupts`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.interrupts).toHaveLength(1);
      return r.body.interrupts[0]!.token;
    };
    expect((await inbox(mixed)).get(gB.review)?.canDecide).toBe(false);
    expect((await one(mixed, gB.review)).body.canDecide).toBe(false);
    const refused = await decide(mixed, gB.review);
    expect([refused.status, refused.body.error]).toEqual([403, 'forbidden_scope']);
    expect(await token(mixed), 'no resume token: it is the authority to decide').toBeUndefined();
    expect(await isOpen(gB.interruptId)).toBe(true);

    expect((await inbox(editorB)).get(gB.review)?.canDecide).toBe(true);
    expect(await token(editorB)).toEqual(expect.any(String));
    expect((await decide(editorB, gB.review)).status).toBe(200);
  });

  it('a run whose stamp cannot be read, or names two clients, shows its review to workspace admins only', async () => {
    const a = await agency();
    const both = await a.join('editor', [a.orgA, a.orgB], 'editor');
    const admin = await a.join('admin', []);
    const split = await a.gate({ [OPS]: { orgId: a.orgA }, campaignOrchestration: { orgId: a.orgB } });
    const unreadable = await a.gate({ campaignOrchestration: { campaignId: 'c-1' } });
    for (const g of [split, unreadable]) {
      expect((await inbox(both)).has(g.review)).toBe(false);
      expect((await one(both, g.review)).status).toBe(404);
      expect((await decide(both, g.review)).status).toBe(404);
      expect((await inbox(admin)).has(g.review)).toBe(true);
      expect((await decide(admin, g.review)).status).toBe(200);
    }
  });

  // Sabotage: replacing `clientRunStamp(brief.orgId)` with `{}` in `runChannelGenerateTool`
  // reds this case.
  it('a channel draft started from chat for a brief with no campaign belongs to the brief\'s client', async () => {
    const a = await agency();
    const editorA = await a.join('editor', [a.orgA], 'editor');
    const editorB = await a.join('editor', [a.orgB], 'editor');
    const author = a.userIdOf(editorA);
    const brief = await createBrief(a.ws, a.orgA, author, { name: 'No campaign yet', productName: 'Acme', channels: [{ type: 'email_sequence', enabled: true, config: {} }] });
    const started = await createScopedAgentToolProvider({ runId: 'chat-turn', tenantId: a.ws, actingUserId: author })
      .executeTool({ name: CAMPAIGN_CHANNELS_GENERATE_TOOL_ID, input: { briefId: brief.id, channel: 'email_sequence' } });
    expect(started.isError, started.content).toBeFalsy();
    const runId = (JSON.parse(started.content) as { runId: string }).runId;
    const metadata = (await storage.getRun(runId))?.metadata as Record<string, unknown>;
    expect(metadata.campaignOrchestration, 'the brief has no campaign').toBeUndefined();
    expect((await listed(editorA)).has(runId)).toBe(true);
    expect((await listed(editorB)).has(runId), 'the run itself').toBe(false);

    // The draft needs a model, so the approval is opened on a gate run carrying what
    // the tool wrote about the brief and its client.
    const g = await a.gate(Object.fromEntries(['campaignChannel', OPS].filter((k) => k in metadata).map((k) => [k, metadata[k]])));
    expect((await inbox(editorB)).has(g.review)).toBe(false);
    expect((await one(editorB, g.review)).status).toBe(404);
    expect((await decide(editorB, g.review)).status).toBe(404);
    expect(await isOpen(g.interruptId), 'the refused decision changed nothing').toBe(true);
    expect((await inbox(editorA)).get(g.review)?.canDecide).toBe(true);
    expect((await decide(editorA, g.review)).status).toBe(200);
  });

  it('an approver the gate names sees and decides it, whatever client they read', async () => {
    const a = await agency();
    const named = await a.join('editor', [a.orgA], 'editor');
    const other = await a.join('editor', [a.orgA], 'editor');
    const gB = await a.gate(a.orgB, { approverRefs: [a.userIdOf(named)] });
    expect((await inbox(other)).has(gB.review), 'not named: absent').toBe(false);
    expect((await decide(other, gB.review)).status).toBe(404);
    expect((await inbox(named)).get(gB.review)?.canDecide).toBe(true);
    expect((await one(named, gB.review)).status).toBe(200);
    expect((await decide(named, gB.review)).status).toBe(200);
  });

  it('being named on one gate opens that review only: not the run, and not another review there', async () => {
    const a = await agency();
    const named = await a.join('editor', [a.orgA], 'editor');
    const gB = await a.gate(a.orgB, { approverRefs: [a.userIdOf(named)] });
    const otherB = await a.gate(a.orgB);
    const seen = await inbox(named);
    expect(seen.has(gB.review), 'named: listed').toBe(true);
    expect(seen.has(otherB.review), 'not named: absent').toBe(false);
    expect((await one(named, gB.review)).status).toBe(200);
    expect((await one(named, otherB.review)).status).toBe(404);
    expect((await named.get(`/runs/${at(gB.runId)}`, V2)).status, 'the run itself').toBe(404);
    expect((await a.owner.get(`/runs/${at(gB.runId)}`, V2)).status, 'an admin opens it').toBe(200);
  });

  it('the live hint for a decided review reaches that client\'s people, not another client\'s', async () => {
    const a = await agency();
    const memberA = await a.join('viewer', [a.orgA]);
    const memberB = await a.join('viewer', [a.orgB]);
    const gB = await a.gate(a.orgB);
    const plain = await a.gate();
    const [sA, sB] = [await memberA.stream(), await memberB.stream()];
    try {
      expect((await decide(a.owner, gB.review)).status).toBe(200);
      await vi.waitFor(() => { expect(sB.text()).toContain(gB.review); }, { timeout: 5000, interval: 20 });
      // A later hint A may have arrives, so B's would have arrived by now too.
      expect((await decide(a.owner, plain.review)).status).toBe(200);
      await vi.waitFor(() => { expect(sA.text()).toContain(plain.review); }, { timeout: 5000, interval: 20 });
      expect(sA.text()).not.toContain(gB.interruptId);
    } finally {
      await sA.close();
      await sB.close();
    }
  });

  it('a personal workspace and a workspace with one client see what they saw before', async () => {
    const solo = client();
    await signup(solo);
    const reg = await solo.post('/host/openwop-app/workflows', { workflowId: `solo-gate-${n}`, nodes: [{ nodeId: 'gate', typeId: 'core.approvalGate', config: { prompt: GATE_TEXT } }], edges: [] });
    expect(reg.status, JSON.stringify(reg.body)).toBeLessThan(300);
    const runId = raw((await solo.post<{ runId: string }>('/runs', { workflowId: `solo-gate-${n++}`, inputs: {} })).body.runId);
    const it = await vi.waitFor(async () => { const open = (await storage.listOpenInterrupts(runId))[0]; if (!open) throw new Error('not open yet'); return open; }, { timeout: 5000, interval: 20 });
    await storage.updateRun(runId, { metadata: { ...((await storage.getRun(runId))?.metadata ?? {}), [OPS]: { orgId: 'any-client' } } });
    expect((await inbox(solo)).get(`interrupt:${it.interruptId}`)?.canDecide, 'the owner of a personal workspace').toBe(true);
    expect((await decide(solo, `interrupt:${it.interruptId}`)).status).toBe(200);

    const a = await agency();
    const [viewer, editor] = [await a.join('viewer', [a.orgA]), await a.join('editor', [a.orgA], 'editor')];
    const gA = await a.gate(a.orgA);
    const plain = await a.gate();
    for (const [who, can] of [[viewer, false], [editor, true], [a.owner, true]] as const) {
      const rows = await inbox(who);
      expect([rows.get(gA.review)?.canDecide, rows.get(plain.review)?.canDecide]).toEqual([can, can]);
    }
  });
});
