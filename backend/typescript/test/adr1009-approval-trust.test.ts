/**
 * ADR 1009 / RFC 0256 §C — an approval in a run that read untrusted content is
 * refused on the capability-token lane and stays open in the app.
 *
 * Route-level, through the real stack and the deterministic `mock` provider.
 * Each refusal has a control: the same token on an unmarked run succeeds, so a
 * 403 cannot pass by the path being unreachable.
 *
 * Sabotage-witnessed (2026-10-30): dropping the check in `resolveAndResume` reds
 * the token and boundary cases; dropping the wrapper in `agentRunnerNode` reds
 * the tool case; treating every run as marked reds the token control and the
 * empty-metadata assertion.
 *
 * Re-probed /grade-tests w81: each refusal asserts its exact body, and the
 * boundary case has its in-app control too. The tool case asserts the WRITER
 * (the bit on `run.metadata`), not the reader: dropping the reader's
 * `untrustedContext` arm reds the token cases, never the tool case, by design.
 *
 * 2026-12-20 (ADR 1009 correction): the `owk_` key cases. Red on 569a27d78f,
 * before the fix (`expected 200 to be 403`): the lane check keyed on a
 * `bearer:` id, which only an env key carries. Restoring that check
 * (`capabilityToken` alone) reds the key refusal; the key control proves the
 * key reaches a trusted run's gate at all.
 */
import http from 'node:http';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { actor } from './helpers/deciderIdentity.js';
import { createApp } from '../src/index.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { __clearAgentIdentityCache } from '../src/host/agentIdentity.js';
import { programMock, resetMockPrograms } from '../src/providers/dispatchMock.js';
import { markRunUntrustedContext, RUN_UNTRUSTED_CONTEXT_KEY, runHasUntrustedContext } from '../src/host/approvalTrust.js';
import type { Storage } from '../src/storage/storage.js';
import { bareRunId } from './support/bareRunId.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { getEventLog } from '../src/executor/eventLog.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { executeRun } from '../src/executor/executor.js';
import { resolveLaunchWorkflow } from '../src/host/resolveLaunchDefinition.js';
import { HOLD_APPROVAL_REQUIRED, HOLD_NO_APPROVER, UNTRUSTED_HOLD_PROFILE } from '../src/host/untrustedWriteHold.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import type { RunRecord } from '../src/types.js';
import { approvalReaderOf, namesApprovalDecision } from '../src/executor/interruptActions.js';
import { upsertOAuthConnection } from '../src/features/connections/connectionsService.js';
import { __setInboundSessionForTest, handleInboundEvent, setInboundConfig } from '../src/features/connections/inboundWebhooks.js';
import { listDeliveries, listSubscriptions } from '../src/host/triggerBridgeService.js';
import { registerWorkflow as registerHostWorkflow } from '../src/host/workflowsRegistry.js';
import { resolveAndResume } from '../src/routes/interrupts.js';
import { AGENT_RUNNER_TYPE_ID } from '../src/host/agentRunnerNode.js';
import { toWireRunId } from '../src/host/v2Ids.js';

let BASE = '';
let server: http.Server;
let storage: Storage;
let hostSuite: HostAdapterSuite;
let n = 0;
const AGENT = 'probe.trust.aide';
const TOOL = 'openwop:schema.lookup';
// ADR 1009 P2b — an outside read (an imported document) and a workspace write.
const OUTSIDE = 'openwop:knowledge.search';
const WRITE = 'openwop:kanban.add-todo';
const HOLD_AGENT = 'probe.trust.holder';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true'; // gates the `mock` provider
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  hostSuite = app.locals.hostSuite as HostAdapterSuite;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  getAgentRegistry().register({
    agentId: AGENT, persona: 'Trust Aide', modelClass: 'chat', systemPrompt: 'You prepare reports.',
    packName: 'test.trust', packVersion: '0.0.1', toolAllowlist: [TOOL], confidence: { defaultThreshold: 0.1 },
  });
  getAgentRegistry().register({
    agentId: HOLD_AGENT, persona: 'Trust Holder', modelClass: 'chat', systemPrompt: 'You file follow-ups.',
    packName: 'test.trust', packVersion: '0.0.1', toolAllowlist: [TOOL, OUTSIDE, WRITE], confidence: { defaultThreshold: 0.1 },
  });
  __clearAgentIdentityCache();
}, 120_000);
afterAll(async () => {
  delete process.env.OPENWOP_TEST_SEAM_ENABLED;
  await new Promise<void>((res) => server.close(() => res()));
});

interface Res<T> { status: number; body: T }
function client() {
  let cookie = '';
  const call = async <T,>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
    return { status: res.status, body: (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T };
  };
  return {
    get: <T = unknown>(p: string) => call<T>('GET', p),
    post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b),
    anon: async <T = unknown>(p: string, b?: unknown): Promise<Res<T>> => {
      const res = await fetch(`${BASE}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return { status: res.status, body: await res.json().catch(() => undefined) as T };
    },
  };
}
type Client = ReturnType<typeof client>;
async function login(): Promise<Client> {
  return (await loginAs()).c;
}
async function loginAs(into?: string): Promise<{ c: Client; userId: string; tenantId: string }> {
  const c = client();
  const stamp = `${Date.now()}-${n++}`;
  const tenantId = into ?? `org:trust-${stamp}`;
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `trust-${stamp}@acme.test`, tenantId });
  return { c, userId: r.body.user.userId, tenantId };
}
/** An `owk_` key the workspace owner minted, declaring the decide scope. */
async function ownerKey(tenantId: string, createdBy: string): Promise<(p: string, b: unknown) => Promise<Res<Refusal>>> {
  const { token } = await issueApiKey({ tenantId, name: 'adr1009-key', createdBy, scopes: ['runs:read', 'approvals:respond'] });
  return async (p, b) => {
    const res = await fetch(`${BASE}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(b) });
    return { status: res.status, body: await res.json().catch(() => undefined) as Refusal };
  };
}
/** Run settle: no hook to await, so poll the real condition (bounded; fails naming the state). */
async function waitStatus(c: Client, runId: string, pred: (s: string) => boolean): Promise<string> {
  return vi.waitFor(async () => {
    const s = (await c.get<{ status?: string }>(`/runs/${encodeURIComponent(runId)}`)).body?.status ?? '';
    if (!pred(s)) throw new Error(`run ${runId} stuck at ${s}`);
    return s;
  }, { timeout: 20_000, interval: 50 });
}
const terminal = (s: string): boolean => ['completed', 'failed', 'cancelled'].includes(s);
const waiting = (s: string): boolean => s.startsWith('waiting') || terminal(s);

interface Open { nodeId: string; kind: string; token?: string }
async function gate(c: Client, metadata?: Record<string, unknown>): Promise<{ runId: string; open: Open & { token: string } }> {
  const created = await c.post<{ runId: string }>('/runs', { workflowId: 'openwop-app.approval-gate', inputs: {}, ...(metadata ? { metadata } : {}) });
  expect([200, 201, 202], JSON.stringify(created.body)).toContain(created.status);
  const runId = created.body.runId;
  await waitStatus(c, runId, waiting);
  const list = await c.get<{ interrupts: Open[] }>(`/host/openwop-app/runs/${bareRunId(runId)}/interrupts`);
  const open = list.body.interrupts?.[0];
  expect(open?.kind).toBe('approval');
  if (!open?.token) throw new Error('no token projected');
  return { runId, open: { ...open, token: open.token } };
}
const accept = { resumeValue: { action: 'accept' } };
interface Refusal { error?: string; message?: string; details?: { reason?: string } }
/** The token lane's refusal, exactly: a 403 from any other guard carries another reason. */
function expectSessionOnly(r: Res<Refusal>): void {
  expect(r.status, JSON.stringify(r.body)).toBe(403);
  expect(r.body?.error).toBe('forbidden');
  expect(r.body?.details?.reason).toBe('approval_requires_session');
}

describe('ADR 1009 — the token lane on a run that read untrusted content', () => {
  it('control: an unmarked run resolves over the token', async () => {
    const c = await login();
    const { runId, open } = await gate(c);
    const viaToken = await c.anon(`/interrupts/${open.token}`, accept);
    expect(viaToken.status, JSON.stringify(viaToken.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
  });

  it('refuses the token on a marked run, and the person in the app can still decide', async () => {
    const c = await login();
    const { runId, open } = await gate(c);
    await markRunUntrustedContext(storage, bareRunId(runId));
    expectSessionOnly(await c.anon<Refusal>(`/interrupts/${open.token}`, accept));
    const inApp = await c.post(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept);
    expect(inApp.status, JSON.stringify(inApp.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
  });

  it.each([false, null])('a mark is written whatever the key held before: %s', async (before) => {
    const c = await login();
    const { runId, open } = await gate(c, { [RUN_UNTRUSTED_CONTEXT_KEY]: before });
    const metadata = async (): Promise<Record<string, unknown> | undefined> => (await storage.getRun(bareRunId(runId)))?.metadata;
    expect((await metadata())?.[RUN_UNTRUSTED_CONTEXT_KEY], 'the run holds the earlier value').toBe(before);
    expect(runHasUntrustedContext(await metadata()), 'not marked yet').toBe(false);
    await markRunUntrustedContext(storage, bareRunId(runId));
    expect(runHasUntrustedContext(await metadata())).toBe(true);
    expectSessionOnly(await c.anon<Refusal>(`/interrupts/${open.token}`, accept));
  });

  it('refuses the token on a run started across the untrusted boundary', async () => {
    const c = await login();
    const { runId, open } = await gate(c);
    await storage.mergeRunMetadata(bareRunId(runId), { trustBoundary: 'untrusted' });
    expectSessionOnly(await c.anon<Refusal>(`/interrupts/${open.token}`, accept));
    // The gate stays open to the person in the app.
    const inApp = await c.post(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept);
    expect(inApp.status, JSON.stringify(inApp.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
  });

  // CORRECTED 2026-12-20: the lane check keyed on a `bearer:` principal id, which
  // only an ENV key carries. An `owk_` key is `apikey:<keyId>`, so it decided a
  // marked run's approval with no check at all.
  it('control: an owk_ key holding approvals:respond decides an unmarked run', async () => {
    const { c, userId, tenantId } = await loginAs();
    const { runId, open } = await gate(c);
    const viaKey = await (await ownerKey(tenantId, userId))(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept);
    expect(viaKey.status, JSON.stringify(viaKey.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
  });

  it('refuses an owk_ key on a marked run, on the node route and /reviews, and the person in the app can still decide', async () => {
    const { c, userId, tenantId } = await loginAs();
    const { runId, open } = await gate(c);
    await markRunUntrustedContext(storage, bareRunId(runId));
    const key = await ownerKey(tenantId, userId);
    expectSessionOnly(await key(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept));
    const list = await c.get<{ interrupts: Array<Open & { interruptId: string }> }>(`/host/openwop-app/runs/${bareRunId(runId)}/interrupts`);
    const interruptId = list.body.interrupts?.[0]?.interruptId;
    expect(interruptId).toBeTruthy();
    expectSessionOnly(await key(`/host/openwop-app/reviews/interrupt:${interruptId}/actions/approve`, {}));
    const inApp = await c.post(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept);
    expect(inApp.status, JSON.stringify(inApp.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
  });

  // CORRECTED 2026-12-21 (ADR 1009 P2, user decision): this case said "an agent
  // turn that ran a tool marks its run", any tool. Only a tool that brings in
  // OUTSIDE content marks it now; a read of the workspace's own data does not.
  it('an agent turn that read outside content marks its run; a workspace read, or no tool, does not', async () => {
    const c = await login();
    const run = async (agentId: string, offerTools: string[]): Promise<Record<string, unknown>> => {
      const created = await c.post<{ runId: string }>('/runs', {
        workflowId: 'openwop-app.agent-mention',
        inputs: { agentId, task: 'prepare the report', provider: 'mock', model: 'mock-1', offerTools },
      });
      expect(await waitStatus(c, created.body.runId, terminal)).toBe('completed');
      return (await storage.getRun(bareRunId(created.body.runId)))?.metadata ?? {};
    };
    resetMockPrograms();
    programMock('run', [{ content: 'DONE' }]);
    expect((await run(AGENT, []))[RUN_UNTRUSTED_CONTEXT_KEY]).toBeUndefined();
    resetMockPrograms();
    programMock('run', [{ toolCalls: [{ name: TOOL, input: { kind: 'node' } }] }, { content: 'DONE' }]);
    expect((await run(AGENT, [TOOL]))[RUN_UNTRUSTED_CONTEXT_KEY], 'a workspace read').toBeUndefined();
    resetMockPrograms();
    programMock('run', [{ toolCalls: [{ name: OUTSIDE, input: { query: 'q' } }] }, { content: 'DONE' }]);
    expect((await run(HOLD_AGENT, [OUTSIDE]))[RUN_UNTRUSTED_CONTEXT_KEY], 'an outside read').toBe(true);
  });

  it('fails closed when the run row is missing', () => {
    expect(runHasUntrustedContext(undefined)).toBe(true);
    expect(runHasUntrustedContext({})).toBe(false);
  });
});

/**
 * ADR 1009 P2b (RFC 0256 §C, user decision 2026-12-21) — the untrusted-write hold
 * on the run lane, through the real stack: an agent reads an imported document
 * (`knowledge.search`, outside), then calls a write. Rules 3 and 4: a run a person
 * started in the app waits for THAT person, in a session; anyone else, any key
 * (the creator's own included) and the token link are refused; a run nobody
 * started (a trigger) refuses the write and goes on. Sabotage-witnessed: letting
 * the hold through reds the approval cases, and dropping the session-only check
 * in `resolveAndResume` reds the auth case.
 */
describe('ADR 1009 P2b — a write after outside content waits for the run creator', () => {
  type Ev = { type: string; payload?: Record<string, unknown> };
  const toolEvents = async (runId: string, type: string, tool: string): Promise<Ev[]> =>
    (await getEventLog().list(bareRunId(runId)) as readonly Ev[]).filter((e) => e.type === type && e.payload?.toolName === tool);
  const program = (): void => {
    resetMockPrograms();
    programMock('run', [
      { toolCalls: [{ name: OUTSIDE, input: { query: 'renewal terms' } }] },
      { toolCalls: [{ name: WRITE, input: { title: 'Follow up on renewal' } }] },
      { content: 'DONE' },
    ]);
  };
  const start = async (c: Client): Promise<string> => {
    const created = await c.post<{ runId: string }>('/runs', {
      workflowId: 'openwop-app.agent-mention',
      inputs: { agentId: HOLD_AGENT, task: 'file the follow-up', provider: 'mock', model: 'mock-1', offerTools: [OUTSIDE, WRITE] },
    });
    expect([200, 201, 202], JSON.stringify(created.body)).toContain(created.status);
    return created.body.runId;
  };
  const openHold = async (c: Client, runId: string): Promise<Open & { interruptId: string; data: Record<string, unknown> }> => {
    const list = await c.get<{ interrupts: Array<Open & { interruptId: string; data: Record<string, unknown> }> }>(`/host/openwop-app/runs/${bareRunId(runId)}/interrupts`);
    const open = list.body.interrupts?.[0];
    if (!open) throw new Error(`no open interrupt on ${runId}`);
    return open;
  };

  it('holds the write, and the creator approving in the app runs it exactly once', async () => {
    program();
    const { c, userId } = await loginAs();
    const runId = await start(c);
    await waitStatus(c, runId, waiting);
    const open = await openHold(c, runId);
    expect(open.kind).toBe('approval');
    expect(open.data).toMatchObject({ profile: UNTRUSTED_HOLD_PROFILE, approverRefs: [userId], allowDelegation: false, decide: 'signed-in', tool: WRITE });
    expect(await toolEvents(runId, 'agent.toolCalled', WRITE), 'held, not run').toHaveLength(0);
    const held = await toolEvents(runId, 'agent.toolReturned', WRITE);
    expect(held.map((e) => (e.payload?.error as { code?: string } | undefined)?.code)).toEqual([HOLD_APPROVAL_REQUIRED]);
    const inApp = await c.post(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept);
    expect(inApp.status, JSON.stringify(inApp.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
    expect(await toolEvents(runId, 'agent.toolCalled', WRITE), 'ran once, after the approval').toHaveLength(1);
  });

  it('the creator declining it: the write never runs and the run completes', async () => {
    program();
    const { c } = await loginAs();
    const runId = await start(c);
    await waitStatus(c, runId, waiting);
    const open = await openHold(c, runId);
    const no = await c.post(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, { resumeValue: { action: 'reject' } });
    expect(no.status, JSON.stringify(no.body)).toBeLessThan(300);
    expect(await waitStatus(c, runId, terminal)).not.toBe('waiting');
    expect(await toolEvents(runId, 'agent.toolCalled', WRITE)).toHaveLength(0);
  });

  it('only the creator in a session decides it: another member, the creator\'s own key and the token link are refused', async () => {
    program();
    const { c, userId, tenantId } = await loginAs();
    const runId = await start(c);
    await waitStatus(c, runId, waiting);
    const open = await openHold(c, runId);
    const other = (await loginAs(tenantId)).c;
    const byOther = await other.post<Refusal>(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept);
    expect(byOther.status, JSON.stringify(byOther.body)).toBe(403);
    expectSessionOnly(await (await ownerKey(tenantId, userId))(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept));
    if (open.token) expect((await c.anon<Refusal>(`/interrupts/${open.token}`, accept)).status).toBe(403);
    expect(await toolEvents(runId, 'agent.toolCalled', WRITE), 'no refused lane ran it').toHaveLength(0);
    expect((await openHold(c, runId)).interruptId, 'still open').toBe(open.interruptId);
    const inApp = await c.post(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept);
    expect(inApp.status, JSON.stringify(inApp.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
    expect(await toolEvents(runId, 'agent.toolCalled', WRITE)).toHaveLength(1);
  });

  // Rule 4 with an API key (the openwop 2.51.2 bound-person leg): a person's own
  // `owk_` key started the run, so THAT person decides, but only in a session.
  it('a run a person\'s API key started waits for that person: the key is refused, their session decides', async () => {
    program();
    const { c, userId, tenantId } = await loginAs();
    const { token } = await issueApiKey({ tenantId, name: 'adr1009-p2b-key', createdBy: userId, scopes: ['runs:create', 'runs:read', 'approvals:respond'] });
    const viaKey = async (p: string, b: unknown): Promise<Res<Refusal & { runId?: string }>> => {
      const res = await fetch(`${BASE}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(b) });
      return { status: res.status, body: await res.json().catch(() => undefined) as Refusal & { runId?: string } };
    };
    const created = await viaKey('/runs', {
      workflowId: 'openwop-app.agent-mention',
      inputs: { agentId: HOLD_AGENT, task: 'file the follow-up', provider: 'mock', model: 'mock-1', offerTools: [OUTSIDE, WRITE] },
    });
    expect([200, 201, 202], JSON.stringify(created.body)).toContain(created.status);
    const runId = created.body.runId!;
    await waitStatus(c, runId, waiting);
    const open = await openHold(c, runId);
    expect(open.data).toMatchObject({ profile: UNTRUSTED_HOLD_PROFILE, approverRefs: [userId] });
    expectSessionOnly(await viaKey(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept));
    expect(await toolEvents(runId, 'agent.toolCalled', WRITE)).toHaveLength(0);
    const inApp = await c.post(`/runs/${encodeURIComponent(runId)}/interrupts/${open.nodeId}`, accept);
    expect(inApp.status, JSON.stringify(inApp.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
    expect(await toolEvents(runId, 'agent.toolCalled', WRITE)).toHaveLength(1);
  });

  it('a workspace read before the write holds nothing', async () => {
    resetMockPrograms();
    programMock('run', [
      { toolCalls: [{ name: TOOL, input: { kind: 'node' } }] },
      { toolCalls: [{ name: WRITE, input: { title: 'Follow up' } }] },
      { content: 'DONE' },
    ]);
    const { c } = await loginAs();
    const created = await c.post<{ runId: string }>('/runs', {
      workflowId: 'openwop-app.agent-mention',
      inputs: { agentId: HOLD_AGENT, task: 'file the follow-up', provider: 'mock', model: 'mock-1', offerTools: [TOOL, WRITE] },
    });
    expect(await waitStatus(c, created.body.runId, terminal)).toBe('completed');
    expect(await toolEvents(created.body.runId, 'agent.toolCalled', WRITE)).toHaveLength(1);
  });

  it('a run no person started refuses the write, and the run goes on', async () => {
    program();
    const { c, tenantId } = await loginAs();
    const wf = await resolveLaunchWorkflow(hostSuite.workflowCatalog, tenantId, 'openwop-app.agent-mention');
    if (!wf) throw new Error('agent-mention is not launchable');
    const now = new Date().toISOString();
    const run: RunRecord = {
      runId: `run-hold-${Date.now()}-${n++}`, workflowId: 'openwop-app.agent-mention', tenantId, status: 'pending',
      inputs: { agentId: HOLD_AGENT, task: 'file the follow-up', provider: 'mock', model: 'mock-1', offerTools: [OUTSIDE, WRITE] },
      metadata: { launchResolved: wf.launchResolved },
      configurable: {}, createdAt: now, updatedAt: now,
    };
    await insertRunWithStartContext(storage, run, { definition: wf.definition, admission: { plan: 'exempt:test-fixture' } });
    const done = await executeRun(storage, (await storage.getRun(run.runId))!, wf.definition, { policyResolver: hostSuite.providerPolicyResolver });
    expect(done.status).toBe('completed');
    expect(await storage.listOpenInterrupts(run.runId)).toHaveLength(0);
    expect(await toolEvents(run.runId, 'agent.toolCalled', WRITE)).toHaveLength(0);
    const refused = await toolEvents(run.runId, 'agent.toolReturned', WRITE);
    expect(refused.map((e) => (e.payload?.error as { code?: string } | undefined)?.code)).toEqual([HOLD_NO_APPROVER]);
    void c;
  });

  it('the operator kill switch lets the write through', async () => {
    program();
    process.env.OPENWOP_UNTRUSTED_WRITE_HOLD = 'off';
    try {
      const { c } = await loginAs();
      const runId = await start(c);
      expect(await waitStatus(c, runId, terminal)).toBe('completed');
      expect(await toolEvents(runId, 'agent.toolCalled', WRITE)).toHaveLength(1);
    } finally {
      delete process.env.OPENWOP_UNTRUSTED_WRITE_HOLD;
    }
  });
});


/**
 * ADR 0175 Phase 3, corrected 2026-12-23 — which open step a channel message may
 * answer, through the real signed webhook. Each refusal has its control: the same
 * delivery answers a question, and the person in the app still decides the gate.
 */
describe('ADR 0175 Phase 3 — what a channel message may answer', () => {
  const SIGNING = 'slack-signing-secret-adr0175';
  const QUESTION_WF = 'adr0175.channel-question';
  async function channel(workflowId: string) {
    const { c, userId, tenantId } = await loginAs();
    const conn = await upsertOAuthConnection({ tenantId, provider: 'slack', userId, tokens: { accessToken: 'AT', tokenType: 'Bearer', scopes: ['channels:read'] } });
    await setInboundConfig({ tenantId, connectionId: conn.connectionId, provider: 'slack', workflowId, signingSecret: SIGNING });
    const say = async (text: string): Promise<string | null> => {
      const now = Date.now();
      const raw = JSON.stringify({ type: 'event_callback', event_id: `Ev-0175-${now}-${n++}`, event: { type: 'message', text } });
      const ts = String(Math.floor(now / 1000));
      const signature = `v0=${createHmac('sha256', SIGNING).update(`v0:${ts}:${raw}`).digest('hex')}`;
      const out = await handleInboundEvent({ storage, hostSuite }, { connectionId: conn.connectionId, rawBody: raw, body: JSON.parse(raw), headers: { timestamp: ts, signature }, now });
      if (out.status !== 'accepted') throw new Error(`delivery not accepted: ${JSON.stringify(out)}`);
      return out.runId;
    };
    const recorded = async (): Promise<Array<string | undefined>> =>
      (await Promise.all((await listSubscriptions(tenantId)).map((s) => listDeliveries(s.subscriptionId)))).flat().map((d) => d.runId);
    const runCount = async (): Promise<number> => (await storage.listRuns({ tenantId, limit: 50 })).length;
    return { c, userId, tenantId, connectionId: conn.connectionId, say, recorded, runCount };
  }
  const started = (runId: string | null): string => { if (!runId) throw new Error('no run started'); return runId; };

  it('a message leaves an approval open, starts no second run and is recorded; the person in the app decides', async () => {
    const ch = await channel('openwop-app.approval-gate');
    const runId = started(await ch.say('please start'));
    await vi.waitFor(async () => { expect(await storage.listOpenInterrupts(runId)).toHaveLength(1); }, { timeout: 20_000, interval: 50 });
    expect(await ch.say('yes, go ahead')).toBeNull();
    const [open] = await storage.listOpenInterrupts(runId);
    expect(open?.kind, 'still open').toBe('approval');
    expect(await ch.runCount(), 'no second run').toBe(1);
    const rows = await ch.recorded();
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r?.startsWith('nofire:'))).toHaveLength(1);
    const inApp = await ch.c.post(`/runs/${encodeURIComponent(toWireRunId(runId, ch.tenantId))}/interrupts/${open!.nodeId}`, accept);
    expect(inApp.status, JSON.stringify(inApp.body)).toBe(200);
  });

  it('control: a message answers a question, and the run goes on', async () => {
    registerHostWorkflow({ workflowId: QUESTION_WF, nodes: [{ nodeId: 'ask', typeId: 'core.interrupt', config: { kind: 'clarification', data: { prompt: 'Which one?' } } }], edges: [] });
    const ch = await channel(QUESTION_WF);
    const runId = started(await ch.say('please start'));
    await vi.waitFor(async () => { expect(await storage.listOpenInterrupts(runId)).toHaveLength(1); }, { timeout: 20_000, interval: 50 });
    expect(await ch.say('the blue one')).toBe(runId);
    await vi.waitFor(async () => { expect((await storage.getRun(runId))?.status).toBe('completed'); }, { timeout: 20_000, interval: 50 });
    expect(await ch.runCount()).toBe(1);
  });

  // ADR 1009 — a run a message starts or answers holds content from outside the workspace.
  const AGENT_WF = 'adr1009.message-agent';
  const ASK_AGENT_WF = 'adr1009.message-ask-agent';
  const agentNode = { nodeId: 'run', typeId: AGENT_RUNNER_TYPE_ID, config: { agentId: HOLD_AGENT, task: 'file the follow-up', provider: 'mock', model: 'mock-1', offerTools: [WRITE] } };
  const askNode = { nodeId: 'ask', typeId: 'core.interrupt', config: { kind: 'clarification', data: { prompt: 'Which one?' } } };
  /** The agent writes at once: no tool of its own brings in outside content. */
  const writeAtOnce = (): void => {
    resetMockPrograms();
    programMock('run', [{ toolCalls: [{ name: WRITE, input: { title: 'Follow up' } }] }, { content: 'DONE' }]);
  };
  const writes = async (runId: string, type: string): Promise<Array<{ code?: string } | undefined>> =>
    (await getEventLog().list(runId) as ReadonlyArray<{ type: string; payload?: Record<string, unknown> }>)
      .filter((e) => e.type === type && e.payload?.toolName === WRITE).map((e) => e.payload?.error as { code?: string } | undefined);

  it('a run a message starts, and its fork, take an approval only from a person in the app', async () => {
    const ch = await channel('openwop-app.approval-gate');
    const runId = started(await ch.say('please start'));
    const open = await vi.waitFor(async () => {
      const [it_] = await storage.listOpenInterrupts(runId);
      if (!it_) throw new Error('no gate yet');
      return it_;
    }, { timeout: 20_000, interval: 50 });
    expectSessionOnly(await ch.c.anon<Refusal>(`/interrupts/${open.token}`, accept));
    const wire = encodeURIComponent(toWireRunId(runId, ch.tenantId));
    const fork = await ch.c.post<{ runId: string }>(`/runs/${wire}:fork`, { mode: 'replay', fromSeq: 0 });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    expect(runHasUntrustedContext((await storage.getRun(bareRunId(fork.body.runId)))?.metadata), 'the fork keeps the mark').toBe(true);
    const inApp = await ch.c.post(`/runs/${wire}/interrupts/${open.nodeId}`, accept);
    expect(inApp.status, JSON.stringify(inApp.body)).toBe(200);
  });

  it('a run a message starts has nobody to ask, so an agent change in it is refused', async () => {
    writeAtOnce();
    registerHostWorkflow({ workflowId: AGENT_WF, nodes: [agentNode], edges: [] });
    const ch = await channel(AGENT_WF);
    const runId = started(await ch.say('please start'));
    await vi.waitFor(async () => { expect((await storage.getRun(runId))?.status).toBe('completed'); }, { timeout: 20_000, interval: 50 });
    expect(await writes(runId, 'agent.toolCalled')).toHaveLength(0);
    expect((await writes(runId, 'agent.toolReturned')).map((e) => e?.code)).toEqual([HOLD_NO_APPROVER]);
  });

  /** A run a person started in the app, waiting on a question their channel may answer. */
  async function askedInApp() {
    registerHostWorkflow({ workflowId: ASK_AGENT_WF, nodes: [askNode, agentNode], edges: [{ edgeId: 'e1', sourceNodeId: 'ask', targetNodeId: 'run' }] });
    const ch = await channel(ASK_AGENT_WF);
    const created = await ch.c.post<{ runId: string }>('/runs', { workflowId: ASK_AGENT_WF, inputs: {} });
    expect([200, 201, 202], JSON.stringify(created.body)).toContain(created.status);
    const runId = bareRunId(created.body.runId);
    await vi.waitFor(async () => { expect(await storage.listOpenInterrupts(runId)).toHaveLength(1); }, { timeout: 20_000, interval: 50 });
    expect(runHasUntrustedContext((await storage.getRun(runId))?.metadata), 'not marked before the message').toBe(false);
    await __setInboundSessionForTest(ch.connectionId, runId);
    return { ch, runId };
  }

  it('a message that answers a run marks it first, so the agent change after it waits for the person who started it', async () => {
    writeAtOnce();
    const { ch, runId } = await askedInApp();
    expect(await ch.say('the blue one')).toBe(runId);
    const hold = await vi.waitFor(async () => {
      const [it_] = await storage.listOpenInterrupts(runId);
      if (it_?.kind !== 'approval') throw new Error(`waiting on ${it_?.kind ?? (await storage.getRun(runId))?.status}`);
      return it_;
    }, { timeout: 20_000, interval: 50 }).catch((err: unknown) => err);
    expect(hold).toMatchObject({ kind: 'approval', data: { profile: UNTRUSTED_HOLD_PROFILE, approverRefs: [ch.userId], tool: WRITE } });
    expect(await writes(runId, 'agent.toolCalled'), 'held, not run').toHaveLength(0);
  });

  it('a message whose run cannot be marked does not resume it', async () => {
    writeAtOnce();
    const { ch, runId } = await askedInApp();
    const merge = storage.mergeRunMetadata.bind(storage);
    const spy = vi.spyOn(storage, 'mergeRunMetadata').mockImplementation(async (id, patch, opts) => {
      if (RUN_UNTRUSTED_CONTEXT_KEY in patch) throw new Error('store unavailable');
      return merge(id, patch, opts);
    });
    try {
      expect(await ch.say('the blue one')).toBeNull();
    } finally { spy.mockRestore(); }
    expect((await storage.listOpenInterrupts(runId)).map((i) => i.kind), 'the question is still open').toEqual(['clarification']);
    expect(await ch.runCount(), 'no second run').toBe(1);
  });
});

describe('ADR 0778 D11 — an approval is decided by a value that says so', () => {
  it('a value with no action is refused on the link lane and on a session lane, and the gate stays open', async () => {
    const { c, userId } = await loginAs();
    const { runId, open } = await gate(c);
    const [row] = await storage.listOpenInterrupts(bareRunId(runId));
    for (const resumeValue of [{}, { message: 'yes' }, { comment: 'fine' }, { action: '' }, { decision: 'rejected' }]) {
      const viaLink = await c.anon<Refusal>(`/interrupts/${open.token}`, { resumeValue });
      expect(viaLink.status, JSON.stringify(resumeValue)).toBe(400);
      expect(viaLink.body).toMatchObject({ error: 'validation_error', details: { reason: 'approval_action_required' } });
      await expect(resolveAndResume(storage, hostSuite, row!.interruptId, resumeValue, { decider: actor(userId) }), JSON.stringify(resumeValue))
        .rejects.toMatchObject({ code: 'validation_error', details: { reason: 'approval_action_required' } });
    }
    for (const bare of ['approve', true, null]) {
      await expect(resolveAndResume(storage, hostSuite, row!.interruptId, bare), String(bare)).rejects.toMatchObject({ details: { reason: 'approval_action_required' } });
    }
    expect((await storage.getInterrupt(row!.interruptId))?.resolvedAt, 'still open').toBeUndefined();
    const ok = await c.anon(`/interrupts/${open.token}`, accept);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
  });

  it('an action the gate does not list is refused on every lane, and the gate stays open', async () => {
    const { c, userId } = await loginAs();
    const { runId, open } = await gate(c);
    const [row] = await storage.listOpenInterrupts(bareRunId(runId));
    const page = async (action: string): Promise<number> => (await fetch(`${BASE}/host/openwop-app/interrupt-action`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: open.token, action }).toString() })).status;
    for (const resumeValue of [{ action: 'rejected' }, { action: 'nope' }, { action: 'deny' }, { action: 'request-changes' }, { action: 'override' }, { action: 'approve', decision: 'rejected' }, { action: 'reject', decision: 'edit-accept' }, { action: 'reject', approved: true }, { action: 'approve', approved: false }, { action: 7 }]) {
      const refused = { code: 'validation_error', details: { reason: 'approval_action_required', allowed: ['approve', 'reject'] } };
      const viaLink = await c.anon<Refusal>(`/interrupts/${open.token}`, { resumeValue });
      expect(viaLink.status, JSON.stringify(resumeValue)).toBe(400);
      expect(viaLink.body?.details).toMatchObject(refused.details);
      // The lanes App Builder's MCP tool and `/reviews` resolve through.
      await expect(resolveAndResume(storage, hostSuite, row!.interruptId, resumeValue, { decider: actor(userId), sessionLane: false }), JSON.stringify(resumeValue)).rejects.toMatchObject(refused);
      await expect(resolveAndResume(storage, hostSuite, row!.interruptId, resumeValue, { decider: actor(userId) }), JSON.stringify(resumeValue)).rejects.toMatchObject(refused);
    }
    expect((await storage.getInterrupt(row!.interruptId))?.resolvedAt, 'still open').toBeUndefined();
    expect(await page('approve')).toBe(200);
    expect(await waitStatus(c, runId, terminal)).toBe('completed');
  });

  it('a gate whose node reads an older field takes that field, and only when it names a listed action', () => {
    const node = { reader: 'node' } as const;
    const listed = { reader: 'node', actions: ['approve', 'reject'] } as const;
    for (const v of [{ decision: 'approve' }, { approved: false }, { ratified: true }, { rejected: true }, { action: 'use-existing' }]) expect(namesApprovalDecision(v, node), JSON.stringify(v)).toBe(true);
    for (const v of [{ decision: 'accept' }, { decision: 'rejected' }, { approved: true }, { action: 'accept' }]) expect(namesApprovalDecision(v, listed), JSON.stringify(v)).toBe(true);
    for (const v of [{ decision: 'maybe' }, { decision: 'constructor' }, { approved: false }, { message: 'yes' }, {}, { action: 'rejected' }, { action: 'reject', decision: 'accept' }]) expect(namesApprovalDecision(v, listed), JSON.stringify(v)).toBe(false);
  });

  it('an older field beside the action says the same thing, or nothing is decided', () => {
    const node = { reader: 'node' } as const;
    for (const v of [
      { action: 'approve', decision: 'approved' }, { action: 'reject', decision: 'rejected' }, { action: 'refine', decision: 'refine' },
      { action: 'approve', approved: true }, { action: 'accept', approved: true }, { action: 'edit-accept', approved: true },
      { action: 'reject', approved: false }, { action: 'reject', rejected: true }, { action: 'approve', editedArtifact: { title: 'x' } },
    ]) expect(namesApprovalDecision(v, node), JSON.stringify(v)).toBe(true);
    for (const v of [{ action: 'reject', decision: 'edit-accept' }, { action: 'refine', decision: 'approve' }, { action: 'approve', decision: 'refine' }]) {
      expect(namesApprovalDecision(v, node), JSON.stringify(v)).toBe(false);
    }
    for (const v of [{ action: 'defer', approved: true }, { action: 'reject', approved: 'yes' }]) expect(namesApprovalDecision(v, node), JSON.stringify(v)).toBe(false);
    expect(namesApprovalDecision({ action: 'defer', editedArtifact: { title: 'x' } }, node), 'an edited artifact').toBe(false);
    expect(namesApprovalDecision({ action: 'approve', approved: false }, node), 'approved: false').toBe(false);
    expect(namesApprovalDecision({ action: 'edit-accept', rejected: true }, node), 'rejected: true').toBe(false);
  });

  it('a gate the host reads takes only the known actions when it lists none', () => {
    expect([undefined, 'core.approvalGate', 'core.interrupt', 'core.chat.approvalGate'].map(approvalReaderOf)).toEqual(['gate', 'gate', 'interrupt', 'node']);
    for (const reader of ['gate', 'interrupt'] as const) {
      for (const v of [{ action: 'approve' }, { action: 'accept' }, { action: 'reject' }]) expect(namesApprovalDecision(v, { reader }), JSON.stringify(v)).toBe(true);
      for (const v of [{ action: 'rejected' }, { action: 'deny' }, { action: 'override' }, { decision: 'rejected' }, { approved: true }]) expect(namesApprovalDecision(v, { reader }), JSON.stringify(v)).toBe(false);
    }
    // The approval card's default set reaches the workflow through `core.interrupt` only.
    expect(namesApprovalDecision({ action: 'request-changes' }, { reader: 'interrupt' })).toBe(true);
    expect(namesApprovalDecision({ action: 'request-changes' }, { reader: 'gate' })).toBe(false);
  });
});
