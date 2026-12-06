/**
 * RI-13 — a deleted user agent leaves no approval and no policy for the agent
 * that takes its id next.
 *
 * A user agent's id is `user.<persona slug>` and its revisions restart once the
 * old ones are purged, so deleting "Deployable" and creating "Deployable" again
 * yields the same id and the same version strings. Before RI-13 the delete
 * removed only the deployment rows. The old agent's open promotion approval kept
 * its run waiting and its claim on the version, so a second person could still
 * accept it and have it re-planned against the NEW agent's rows. The old
 * agent's stored policy also became the new agent's policy, set by someone who
 * never saw it.
 *
 * Driven over HTTP with real sessions, like `adr1005-p3a-approval-gate`.
 *
 * Sabotage (each run by hand, each red): drop `abandonApprovalsOfDeletedAgent`
 * from the deleted hook in `agent-deployments/feature.ts`, and the old run
 * stays `waiting-input` and the new agent's promote is refused 409
 * `approval_pending`. Drop `clearPolicyOfDeletedAgent`, and the re-created
 * agent reads the old approval policy, and its promote answers 202, not 200.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { getSetCookies } from './headerCookies.js';
import { enableToggle } from './planningHarness.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { __listUserAgentDeletedRetriesForTests, retryFailedUserAgentDeletedCascades } from '../src/host/userAgentRevisions.js';

let server: http.Server;
let BASE = '';
let seq = 0;

interface Body { [k: string]: unknown; user?: { userId: string }; orgId?: string; agentId?: string; transitionRunId?: string; state?: string; details?: Record<string, unknown>; error?: unknown }
interface Res<T = Body> { status: number; body: T }
interface Client { userId: string; call<T = Body>(method: string, path: string, body?: unknown): Promise<Res<T>> }

function client(): Omit<Client, 'userId'> {
  let cookie = '';
  return {
    async call<T = Body>(method: string, path: string, body?: unknown): Promise<Res<T>> {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'openwop-version': '2', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
    },
  };
}

async function signIn(tenantId: string): Promise<Client> {
  const c = client();
  const r = await c.call('POST', '/host/openwop-app/test/login', { email: `ri13-${Date.now()}-${seq++}@acme.test`, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { ...c, userId: r.body.user?.userId ?? '' };
}

async function team(persona: string) {
  const tenantId = `org:ri13-ad-${Date.now()}-${seq++}`;
  const owner = await signIn(tenantId);
  const org = await owner.call('POST', '/host/openwop-app/orgs', { name: 'Deployers' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body.orgId ?? '';
  const member = async (roles: string[]): Promise<Client> => {
    const c = await signIn(tenantId);
    const r = await owner.call('POST', `/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject: c.userId, roles });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return c;
  };
  const adminA = await member(['admin']);
  const adminB = await member(['admin']);
  const create = async (): Promise<string> => {
    const agent = await owner.call('POST', '/host/openwop-app/agents', { persona, modelClass: 'chat', systemPrompt: 'v1' });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    return agent.body.agentId ?? '';
  };
  const agentId = await create();
  return {
    tenantId, owner, adminA, adminB, agentId, create,
    dep: `/agents/${encodeURIComponent(agentId)}/deployments`,
    policy: `/host/openwop-app/agent-deployments/${encodeURIComponent(agentId)}/policy`,
  };
}
type Team = Awaited<ReturnType<typeof team>>;

interface Rec { version: string; state: string }
const versionOf = async (t: Team): Promise<Rec> => {
  const r = await t.adminA.call<Rec[]>('GET', t.dep);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body[0]!;
};
const runStatus = async (c: Client, wireRunId: string): Promise<{ status: string; error?: { code: string } }> =>
  (await c.call<{ status: string; error?: { code: string } }>('GET', `/runs/${encodeURIComponent(wireRunId)}`)).body;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_AGENT_DEPLOYMENT = 'on';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await enableToggle('users', 'on');
}, 60_000);
afterAll(async () => {
  delete process.env.OPENWOP_AGENT_DEPLOYMENT;
  await new Promise<void>((res) => server.close(() => res()));
});

describe('RI-13 — deleting a user agent clears its approvals and policy before the id is reused', () => {
  it('the open approval is closed, the policy is tombstoned, and the re-created agent starts clean', async () => {
    const t = await team(`Reused ${seq}`);
    expect((await t.owner.call('PUT', t.policy, { approval: { onActivate: true } })).status).toBe(200);
    const { version } = await versionOf(t);
    expect((await t.adminA.call('POST', t.dep, { version, transition: 'pause' })).status).toBe(200);
    const asked = await t.adminA.call('POST', t.dep, { version, transition: 'promote' });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const oldRun = asked.body.transitionRunId ?? '';
    expect((await runStatus(t.adminA, oldRun)).status).toBe('waiting-input');

    const del = await t.owner.call('DELETE', `/host/openwop-app/agents/${encodeURIComponent(t.agentId)}`);
    expect(del.status, JSON.stringify(del.body)).toBe(204);

    // The old approval can no longer be decided into anything.
    const run = await runStatus(t.adminA, oldRun);
    expect(run.status).toBe('failed');
    expect(run.error?.code).toMatch(/agent_deleted$/);

    // Same persona, same id.
    expect(await t.create()).toBe(t.agentId);
    const policy = await t.adminA.call('GET', t.policy);
    expect(policy.status, JSON.stringify(policy.body)).toBe(200);
    expect(policy.body.policy).toEqual({});
    // The revision did not restart (a tombstone, not a hard delete: no ABA on If-Match).
    expect(policy.body.revision).toBe(2);

    // The new agent's own promote is neither held by the old claim nor gated by the old policy.
    const fresh = await versionOf(t);
    expect((await t.adminA.call('POST', t.dep, { version: fresh.version, transition: 'pause' })).status).toBe(200);
    const back = await t.adminA.call('POST', t.dep, { version: fresh.version, transition: 'promote' });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.state).toBe('active');

    // A late accept of the old run changes nothing.
    const late = await t.adminB.call('POST', `/runs/${encodeURIComponent(oldRun)}/interrupts/deployment-approval`, { resumeValue: { action: 'accept' } });
    expect(late.status).not.toBe(200);
    expect((await versionOf(t)).state).toBe('active');
  });

  it('another agent of the same tenant keeps its policy and its open approval', async () => {
    const t = await team(`Doomed ${seq}`);
    const keptId = await (async () => {
      const r = await t.owner.call('POST', '/host/openwop-app/agents', { persona: `Kept ${seq}`, modelClass: 'chat', systemPrompt: 'v1' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.agentId ?? '';
    })();
    const keptDep = `/agents/${encodeURIComponent(keptId)}/deployments`;
    const keptPolicy = `/host/openwop-app/agent-deployments/${encodeURIComponent(keptId)}/policy`;
    expect((await t.owner.call('PUT', keptPolicy, { approval: { onActivate: true } })).status).toBe(200);
    const keptVersion = (await t.adminA.call<Rec[]>('GET', keptDep)).body[0]!.version;
    expect((await t.adminA.call('POST', keptDep, { version: keptVersion, transition: 'pause' })).status).toBe(200);
    const asked = await t.adminA.call('POST', keptDep, { version: keptVersion, transition: 'promote' });
    expect(asked.status).toBe(202);

    expect((await t.owner.call('DELETE', `/host/openwop-app/agents/${encodeURIComponent(t.agentId)}`)).status).toBe(204);

    expect((await runStatus(t.adminA, asked.body.transitionRunId ?? '')).status).toBe('waiting-input');
    expect((await t.adminA.call('GET', keptPolicy)).body.policy).toEqual({ approval: { onActivate: true } });
  });
});

/** Make every run read fail while `fn` runs (a store outage seen by the cascade). */
async function withRunReadsFailing<T>(fn: () => Promise<T>): Promise<T> {
  const st = hostExtStorage();
  const getRun = st.getRun.bind(st);
  st.getRun = async () => { throw new Error('run store down'); };
  try { return await fn(); } finally { st.getRun = getRun; }
}

/** A gated promote left open, so the agent has a claimed approval. */
async function openApproval(t: Team): Promise<string> {
  expect((await t.owner.call('PUT', t.policy, { approval: { onActivate: true } })).status).toBe(200);
  const { version } = await versionOf(t);
  expect((await t.adminA.call('POST', t.dep, { version, transition: 'pause' })).status).toBe(200);
  const asked = await t.adminA.call('POST', t.dep, { version, transition: 'promote' });
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return asked.body.transitionRunId ?? '';
}

describe('RI-13 review — the agent-deleted cascade fails closed and is retried', () => {
  it('a run read that fails keeps the claim, records a retry, and the retry closes the approval', async () => {
    const t = await team(`Flaky ${seq}`);
    const oldRun = await openApproval(t);

    const del = await withRunReadsFailing(() => t.owner.call('DELETE', `/host/openwop-app/agents/${encodeURIComponent(t.agentId)}`));
    expect(del.status, JSON.stringify(del.body)).toBe(204);
    // Not treated as "run gone": the run was not closed, and the failure is on the ledger.
    expect((await runStatus(t.adminA, oldRun)).status).toBe('waiting-input');
    const pending = (await __listUserAgentDeletedRetriesForTests()).filter((r) => r.tenantId === t.tenantId && r.agentId === t.agentId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.attempts).toBe(1);

    // The sweep retries it and completes.
    const swept = await retryFailedUserAgentDeletedCascades();
    expect(swept.deleted).toBeGreaterThanOrEqual(1);
    const run = await runStatus(t.adminA, oldRun);
    expect(run.status).toBe('failed');
    expect(run.error?.code).toMatch(/agent_deleted$/);
    expect((await __listUserAgentDeletedRetriesForTests()).filter((r) => r.tenantId === t.tenantId && r.agentId === t.agentId)).toEqual([]);
  });

  it('re-creating the id finishes a pending cascade first, and refuses while it cannot', async () => {
    const persona = `Recreated ${seq}`;
    const t = await team(persona);
    const oldRun = await openApproval(t);
    expect((await withRunReadsFailing(() => t.owner.call('DELETE', `/host/openwop-app/agents/${encodeURIComponent(t.agentId)}`))).status).toBe(204);
    expect((await runStatus(t.adminA, oldRun)).status).toBe('waiting-input');

    // Still failing: the create is refused rather than inherit the old approval.
    const refused = await withRunReadsFailing(() => t.owner.call('POST', '/host/openwop-app/agents', { persona, modelClass: 'chat', systemPrompt: 'v1' }));
    expect(refused.status, JSON.stringify(refused.body)).toBe(503);

    // Recovered: the create runs the cascade, then the new agent starts clean.
    expect(await t.create()).toBe(t.agentId);
    expect((await runStatus(t.adminA, oldRun)).status).toBe('failed');
    expect((await __listUserAgentDeletedRetriesForTests()).filter((r) => r.tenantId === t.tenantId && r.agentId === t.agentId)).toEqual([]);
    const fresh = await versionOf(t);
    expect((await t.adminA.call('POST', t.dep, { version: fresh.version, transition: 'pause' })).status).toBe(200);
    const back = await t.adminA.call('POST', t.dep, { version: fresh.version, transition: 'promote' });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
  });
});
