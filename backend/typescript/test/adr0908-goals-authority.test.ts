/**
 * ADR 0908 — standing goals: who may act on a goal, and what the judge may read
 * (feature loop round 2, row 51).
 *
 * Every probe drives the real routes. Each was written RED against `origin/main`
 * before the fix; each refusal is paired with the accept that proves the door is
 * not simply shut.
 *
 *   D1  write floor — every goal mutation needs `workspace:write` in the tenant.
 *       A viewer could create, abandon, bind runs to, and judge any principal-less
 *       goal.
 *   D2  the arm door — `/goals/:id/arm` is a door into the scheduler. It now asks
 *       what the scheduler route asks (ADR 0787 D3), names the arming person on the
 *       job (ADR 0815 cascade), refuses a workflow the tenant cannot run (ADR 0823),
 *       and refuses to retarget a job a feature armed.
 *   D3  the judge reads only the goal's own evidence — probed over KickTodo's
 *       verifier, so it lives with its owner (ADR 1031 P2):
 *       test/kicktodo/kicktodo-goals-authority.test.ts.
 *   D4  no fixture in real workspaces — `GET /goals` seeded a demo goal into every
 *       tenant that looked, and the chat agent read it as the user's own.
 *   D5  a contributing run is a run — `POST /goals/:id/runs` took any string, and the
 *       cost bound was enforced on a cost the caller chose.
 *   D2b the scheduler's own doors cannot replace, squat, re-enable or re-mark a goal's
 *       continuation job (architect A1/A2).
 *   D6  the run surface acts for the run's person, behind the route's scopes.
 *   D7  a person's goals are erased with them.
 *   D8  bounds stop the continuation at fire time, not only the judge.
 *   D9  closed-world create — unadvertised judges/modes, malformed bounds and a
 *       client-written `armRef` were stored.
 *
 * Tracker TST-BJM. Red when (probe-witnessed, w65): the workspace:write floor goes;
 * a foreign or unknown run binds; the caller's cost replaces the host-stamped one; a
 * closed goal's job fires; a breached bound does not close the goal at fire time; the
 * verifier accepts another enrollment's snapshot (the KickTodo file).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { eraseSubjectSchedules, getJob } from '../src/host/schedulingService.js';
import { startWorkflowRun } from '../src/host/runStarter.js';
import { registerWorkflow } from '../src/host/workflowsRegistry.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { registerSessionAuthority } from '../src/host/sessionAuthority.js';
import { usersSessionAuthority } from '../src/features/users/feature.js';
import { deleteMember } from '../src/host/accessControlService.js';
import { fireJob } from '../src/host/scheduleDaemon.js';
import type { StartRunDeps } from '../src/host/runStarter.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { buildFeatureSurfaces } from '../src/host/featureSurfaces.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { eraseGoalsForSubject, ensureDemoGoal, FIXTURE_GOAL_ID, __test as goalsStore } from '../src/features/goals/goalsService.js';
import { buildRunRecord } from '../src/host/runDispatch.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { armContinuation, continuationJobId, createGoal, getGoal } from '../src/features/goals/goalsService.js';
import { GOALS_LIST_TOOL_ID } from '../src/features/goals/agentTools.js';
import { registerGoalVerifier } from '../src/features/goals/goalVerifiers.js';
import { registerScheduledJobFireGate, scheduledJobFireRefusal } from '../src/host/scheduledJobFireGates.js';
import type { ScheduledJob } from '../src/host/schedulingService.js';
import type { Storage } from '../src/storage/storage.js';

let BASE: string; let server: http.Server; let storage: Storage; let deps: StartRunDeps;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_GOALS_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  deps = { storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  registerGoalVerifier('g908:v', async () => ({ satisfied: true, confidence: 1, runId: 'run-g908' }));
  for (const id of ['users']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** The goal wire shape and the other bodies these cases read (local narrow types). */
interface GoalWire { id: string; state: string; objective?: string; owner: { tenant: string; principal?: string }; progress?: { contributingRunIds?: string[] }; bounds?: Record<string, unknown> }
interface ResBody {
  id?: string; state?: string; owner?: GoalWire['owner']; progress?: GoalWire['progress']; bounds?: GoalWire['bounds'];
  goals?: GoalWire[]; goal?: GoalWire; goalId?: string;
  user?: { userId: string }; memberId?: string;
  error?: string; message?: string;
}
interface Res { status: number; body: ResBody }
function client(bearer?: string) {
  let cookie = '';
  return async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    return { status: res.status, body: res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as ResBody) };
  };
}
type Client = ReturnType<typeof client>;
let n = 0;
let T = '';
/** Founds a fresh tenant: the first login owns it. */
async function owner(kind: 'org' | 'ws' = 'org'): Promise<{ c: Client; userId: string; tenant: string }> {
  const c = client();
  T = `${kind}:g908-${Date.now()}-${n++}`;
  const r = await c('POST', '/host/openwop-app/test/login', { email: `owner-${n++}@g908.test`, tenantId: T });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { c, userId: r.body.user!.userId, tenant: T };
}
/** A second person in the CURRENT tenant, as a real member with `role`. */
async function member(own: Client, role: 'editor' | 'viewer'): Promise<{ c: Client; userId: string; memberId: string }> {
  const c = client();
  const r = await c('POST', '/host/openwop-app/test/login', { email: `${role}-${n++}@g908.test`, tenantId: T });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const userId = r.body.user!.userId;
  const add = await own('POST', `/host/openwop-app/test/orgs/${encodeURIComponent(T)}/members`, { displayName: role, subject: userId, roles: [role] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return { c, userId, memberId: add.body.memberId! };
}
const G = (id = '', suffix = ''): string => `/host/openwop-app/goals${id ? `/${encodeURIComponent(id)}` : ''}${suffix}`;
const BOUNDED = { objective: 'Keep the backlog under 20', completion: { check: 'verifier', verifierRef: 'g908:v' }, continuation: { mode: 'schedule' }, bounds: { maxLoopIterations: 5 } };
/** A goal with no principal — what the run surface (`ctx.features.goals.create`) writes. */
async function tenantGoal(tenant: string): Promise<string> {
  return (await createGoal({ objective: 'Tenant goal', completion: { check: 'verifier', verifierRef: 'g908:v' }, continuation: { mode: 'schedule' }, bounds: { maxLoopIterations: 5 }, owner: { tenant } })).id;
}

describe('D1 — every goal mutation needs workspace:write', () => {
  it('a viewer cannot create a goal (403); an editor can (200)', async () => {
    const o = await owner();
    const viewer = await member(o.c, 'viewer');
    const editor = await member(o.c, 'editor');
    const refused = await viewer.c('POST', G(), BOUNDED);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('forbidden_scope');
    const ok = await editor.c('POST', G(), BOUNDED);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.owner?.principal).toBe(editor.userId);
  });

  it('a viewer cannot abandon, edit, bind to or judge a principal-less goal; an editor can abandon it', async () => {
    const o = await owner();
    const viewer = await member(o.c, 'viewer');
    const editor = await member(o.c, 'editor');
    const id = await tenantGoal(o.tenant);
    expect((await viewer.c('POST', G(id, '/abandon'))).status).toBe(403);
    expect((await viewer.c('PATCH', G(id), { objective: 'hijacked' })).status).toBe(403);
    expect((await viewer.c('POST', G(id, '/runs'), { runId: 'run-x' })).status).toBe(403);
    expect((await viewer.c('POST', G(id, '/evaluate'), { snapshotRef: 'r', snapshotHash: 'h' })).status).toBe(403);
    expect((await getGoal(o.tenant, id))?.state).toBe('active');
    expect((await getGoal(o.tenant, id))?.objective).toBe('Tenant goal');
    const ok = await editor.c('POST', G(id, '/abandon'));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.state).toBe('abandoned');
  });

  it('a viewer can still READ the workspace goals (200)', async () => {
    const o = await owner();
    const viewer = await member(o.c, 'viewer');
    const id = await tenantGoal(o.tenant);
    const list = await viewer.c('GET', G());
    expect(list.status).toBe(200);
    expect((list.body.goals as Array<{ id: string }>).map((g) => g.id)).toContain(id);
    expect((await viewer.c('GET', G(id))).status).toBe(200);
  });
});

describe('D2 — arming a continuation is a scheduler write', () => {
  it('a viewer cannot arm (403) and no job is registered', async () => {
    const o = await owner();
    const viewer = await member(o.c, 'viewer');
    const id = await tenantGoal(o.tenant);
    const r = await viewer.c('POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('forbidden_scope');
    expect(await getJob(continuationJobId(o.tenant, id))).toBeNull();
  });

  it('an editor cannot arm a workflow the tenant cannot run (422 workflow_not_found)', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const id = (await editor.c('POST', G(), BOUNDED)).body.id as string;
    const r = await editor.c('POST', G(id, '/arm'), { workflowId: 'no-such-workflow', cronExpr: '0 9 * * *' });
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(await getJob(continuationJobId(o.tenant, id))).toBeNull();
  });

  it('an editor arms a real workflow, and the job names the person it acts for', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const id = (await editor.c('POST', G(), BOUNDED)).body.id as string;
    const r = await editor.c('POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const job = await getJob(continuationJobId(o.tenant, id));
    expect(job?.workflowId).toBe(WF);
    expect(job?.metadata?.actingUserId).toBe(editor.userId);
    expect(job?.metadata?.personalTenant, 'a shared workspace is nobody\'s own').toBeUndefined();
  });

  it('in the person\'s own workspace the job, and the run it fires, say whose workspace it is', async () => {
    const c = client();
    const me = (await c('POST', '/host/openwop-app/test/login', { email: `personal-${n++}@g908.test` })).body.user!.userId;
    const goal = (await c('POST', G(), BOUNDED)).body;
    const home = goal.owner!.tenant;
    const armed = await c('POST', G(goal.id, '/arm'), { workflowId: 'openwop-app.uppercase', cronExpr: '0 9 * * *' });
    expect(armed.status, JSON.stringify(armed.body)).toBe(200);
    const jobId = continuationJobId(home, goal.id!);
    expect((await getJob(jobId))?.metadata).toMatchObject({ actingUserId: me, personalTenant: home });
    const outcome = await fireJob(deps, (await getJob(jobId))!, { trigger: 'schedule', applyBudget: false });
    if (!('runId' in outcome) || !outcome.runId) throw new Error(`no run: ${JSON.stringify(outcome)}`);
    expect((await storage.getRun(outcome.runId))?.metadata).toMatchObject({ actingUserId: me, personalTenant: home });
    // The run surface arms with the same stamp, and only for the run's own workspace.
    for (const [personalTenant, expected] of [[home, home], ['user:someone-else', undefined]] as const) {
      const surface = buildFeatureSurfaces({ tenantId: home, runId: `run-908-${n++}`, actingUserId: me, personalTenant }).goals!;
      expect((await surface.arm!({ goalId: goal.id, workflowId: 'openwop-app.uppercase', cronExpr: '0 9 * * *' })).goal).toBeTruthy();
      expect((await getJob(jobId))?.metadata?.personalTenant).toBe(expected);
    }
  });
});

describe('D4 — no conformance fixture in a person\'s workspace', () => {
  it('a person\'s GET /goals seeds nothing and the chat tool sees no demo goal', async () => {
    const o = await owner();
    const list = await o.c('GET', G());
    expect(list.status).toBe(200);
    expect(list.body.goals).toEqual([]);
    expect(await goalsStore.collection.get(`${o.tenant}::${FIXTURE_GOAL_ID}`)).toBeNull(); // nothing was seeded
    const tool = await createAgentToolProvider({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: o.userId }).executeTool({ name: GOALS_LIST_TOOL_ID, input: {} });
    expect(JSON.parse(tool.content as string).goals).toEqual([]);
  });

  it('a fixture already seeded into a real workspace is hidden from its people and the chat tool', async () => {
    const o = await owner();
    await ensureDemoGoal(o.tenant);
    const list = await o.c('GET', G());
    expect((list.body.goals as Array<{ id: string }>).map((g) => g.id)).not.toContain(FIXTURE_GOAL_ID);
    expect((await o.c('GET', G(FIXTURE_GOAL_ID))).status).toBe(404);
    const tool = await createAgentToolProvider({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: o.userId }).executeTool({ name: GOALS_LIST_TOOL_ID, input: {} });
    expect(JSON.parse(tool.content as string).goals).toEqual([]);
  });

  it('the chat tool refuses a non-member (typed error, not an empty list); a member reads', async () => {
    const o = await owner();
    const id = await tenantGoal(o.tenant);
    const stranger = await owner(); // a person with no membership in o's tenant
    const refused = await createAgentToolProvider({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: stranger.userId }).executeTool({ name: GOALS_LIST_TOOL_ID, input: {} });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content as string).goals).toBeUndefined();
    const ok = await createAgentToolProvider({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: o.userId }).executeTool({ name: GOALS_LIST_TOOL_ID, input: {} });
    expect((JSON.parse(ok.content as string).goals as Array<{ id: string }>).map((g) => g.id)).toEqual([id]);
  });

  it('the conformance credential still sees a goal to run the judge-only leg against, and that leg refuses', async () => {
    const op = client('dev-token');
    const list = await op('GET', `${G()}?state=active`);
    expect(list.status).toBe(200);
    const goals = list.body.goals as Array<{ id: string }>;
    expect(goals.length).toBeGreaterThan(0);
    const r = await op('POST', G(goals[0]!.id), { state: 'satisfied' });
    expect(r.status).toBe(422);
  });
});

describe('D5 — a contributing run is a real run of this tenant, and its cost is the host\'s', () => {
  it('an unknown run id is refused (404); a run of another tenant is refused (404)', async () => {
    const o = await owner();
    const id = (await o.c('POST', G(), BOUNDED)).body.id as string;
    expect((await o.c('POST', G(id, '/runs'), { runId: 'no-such-run' })).status).toBe(404);
    const foreign = buildRunRecord({ workflowId: 'wf', tenantId: 'org:someone-else' });
    await storage.insertRun(foreign);
    expect((await o.c('POST', G(id, '/runs'), { runId: foreign.runId })).status).toBe(404);
    expect((await getGoal(o.tenant, id))?.progress?.contributingRunIds).toEqual([]);
  });

  it('a run\'s host-stamped cost counts even when the caller reports less, and crosses the bound', async () => {
    const o = await owner();
    const id = (await o.c('POST', G(), { ...BOUNDED, bounds: { maxCostUsd: 1 } })).body.id as string;
    const run = buildRunRecord({ workflowId: 'wf', tenantId: o.tenant });
    await storage.insertRun({ ...run, metadata: { ...(run.metadata ?? {}), costUsd: 3 } });
    const r = await o.c('POST', G(id, '/runs'), { runId: run.runId, costUsd: 0 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.progress?.contributingRunIds).toEqual([run.runId]);
    expect(r.body.state).toBe('bound-exceeded');
  });
});

describe('D9 — create is closed-world', () => {
  it('refuses an unadvertised judge or mode, malformed bounds, and a client armRef; accepts the advertised shape', async () => {
    const o = await owner();
    const host = await o.c('POST', G(), { ...BOUNDED, completion: { check: 'host' } });
    expect(host.status).toBe(422);
    // The refusal names the field and the supported value (the old CLI prints `message`).
    expect(host.body.message).toMatch(/completion\.check.*host.*not supported.*use `"verifier"`/);
    expect((await o.c('POST', G(), { ...BOUNDED, completion: { check: 'verifier' } })).status).toBe(400);
    expect((await o.c('POST', G(), { ...BOUNDED, continuation: { mode: 'heartbeat' } })).status).toBe(422);
    expect((await o.c('POST', G(), { ...BOUNDED, bounds: { maxLoopIterations: -1 } })).status).toBe(400);
    expect((await o.c('POST', G(), { ...BOUNDED, bounds: { maxLoopIterations: 5, extra: true } })).status).toBe(400);
    expect((await o.c('POST', G(), { ...BOUNDED, continuation: { mode: 'schedule', armRef: 'job-forged' } })).status).toBe(400);
    expect((await o.c('POST', G(), { ...BOUNDED, objective: 'x'.repeat(5000) })).status).toBe(400);
    const ok = await o.c('POST', G(), BOUNDED);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.bounds).toEqual({ maxLoopIterations: 5 });
  });

  it('refuses a verifier nobody registered (422); accepts a registered one', async () => {
    const o = await owner();
    const r = await o.c('POST', G(), { ...BOUNDED, completion: { check: 'verifier', verifierRef: 'nobody:registered' } });
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect((await o.c('POST', G(), BOUNDED)).status).toBe(200);
  });

  it('without bounds the create is still 422 (the conformance leg), whatever judge it names', async () => {
    const o = await owner();
    const r = await o.c('POST', G(), { objective: 'unbounded work', completion: { check: 'host' }, continuation: { mode: 'manual' } });
    expect(r.status).toBe(422);
  });
});

/** Any workflow this tenant can run (a first-party chain-backed builtin). */
const WF = 'campaign-studio.campaign-orchestration';
async function armedGoal(): Promise<{ o: Awaited<ReturnType<typeof owner>>; editor: Awaited<ReturnType<typeof member>>; id: string; jobId: string }> {
  const o = await owner();
  const editor = await member(o.c, 'editor');
  const id = (await editor.c('POST', G(), BOUNDED)).body.id as string;
  expect((await editor.c('POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' })).status).toBe(200);
  return { o, editor, id, jobId: continuationJobId(o.tenant, id) };
}
const J = (jobId: string): string => `/host/openwop-app/scheduler/jobs/${encodeURIComponent(jobId)}`;

describe('D2b — the scheduler route cannot write a goal\'s continuation job', () => {
  it('refuses to replace an armed goal job, or squat an unarmed one, by explicit id (409)', async () => {
    const { o, editor, jobId } = await armedGoal();
    const replace = await editor.c('POST', '/host/openwop-app/scheduler/jobs', { jobId, cronExpr: '* * * * *', workflowId: 'other-wf' });
    expect(replace.status, JSON.stringify(replace.body)).toBe(409);
    expect((await getJob(jobId))?.workflowId).toBe(WF);
    const unarmed = (await editor.c('POST', G(), BOUNDED)).body.id as string;
    const squat = await editor.c('POST', '/host/openwop-app/scheduler/jobs', { jobId: continuationJobId(o.tenant, unarmed), cronExpr: '* * * * *', workflowId: WF });
    expect(squat.status).toBe(409);
    expect(await getJob(continuationJobId(o.tenant, unarmed))).toBeNull();
    // Accept: the same writer still creates an ordinary schedule.
    const plain = await editor.c('POST', '/host/openwop-app/scheduler/jobs', { jobId: `plain-${n++}`, cronExpr: '0 9 * * *', workflowId: WF });
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
  });

  it('refuses re-enable, retarget and metadata edits (409); allows disable (200)', async () => {
    const { editor, id, jobId } = await armedGoal();
    expect((await editor.c('PATCH', J(jobId), { enabled: false })).status).toBe(200);
    expect((await getJob(jobId))?.enabled).toBe(false);
    expect((await editor.c('PATCH', J(jobId), { enabled: true })).status).toBe(409);
    expect((await editor.c('PATCH', J(jobId), { metadata: { purpose: 'x', goalId: 'other' } })).status).toBe(409);
    expect((await editor.c('PATCH', J(jobId), { cronExpr: '* * * * *' })).status).toBe(409);
    const job = await getJob(jobId);
    expect(job?.enabled).toBe(false);
    expect(job?.metadata?.goalId).toBe(id);
    // Accept: the goal's own resume re-enables it.
    expect((await editor.c('POST', G(id, '/resume'))).status).toBe(200);
    expect((await getJob(jobId))?.enabled).toBe(true);
  });

  it('a key arms as the PERSON who minted it, and its goal is theirs (A7); a key reads goals (A3)', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const token = (await issueApiKey({ scopes: ['*'], tenantId: o.tenant, name: `k-${n++}`, createdBy: editor.userId })).token;
    const key = client(token);
    expect((await key('GET', G())).status).toBe(200);
    // A key that declared itself narrower than workspace:read is refused the read.
    // (Layered: the vendor-route key gate refuses it before the goals read floor,
    // which is defense in depth — no caller reaches the floor without the scope.)
    const narrow = client((await issueApiKey({ tenantId: o.tenant, name: `k-${n++}`, createdBy: editor.userId, scopes: ['runs:read'] })).token);
    const nr = await narrow('GET', G());
    expect(nr.status, JSON.stringify(nr.body)).toBe(403);
    const created = await key('POST', G(), BOUNDED);
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.owner?.principal).toBe(editor.userId);
    const id = created.body.id as string;
    expect((await key('POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' })).status).toBe(200);
    // The job acts as the KEY, as the scheduler POST stamps it (GL2CD-2): never as
    // the person, whose own credentials would then outlive the key's scopes. The
    // person rides as the narrowing-only orgScopeSubject.
    const job = await getJob(continuationJobId(o.tenant, id));
    expect(job?.metadata?.actingUserId).toMatch(/^apikey:/);
    expect(job?.metadata?.orgScopeSubject).toBe(editor.userId);
    // The person themself can still act on the goal the key created.
    expect((await editor.c('POST', G(id, '/pause'))).status).toBe(200);
  });

});

describe('D4b — the fixture stays usable for the harness', () => {
  it('a fixture flipped terminal is re-seeded active for the operator, and nobody can mutate it', async () => {
    const op = client('dev-token');
    const first = await op('GET', `${G()}?state=active`);
    const tenant = (first.body.goals as Array<{ id: string; owner: { tenant: string } }>).find((g) => g.id === FIXTURE_GOAL_ID)!.owner.tenant;
    const row = await goalsStore.collection.get(`${tenant}::${FIXTURE_GOAL_ID}`);
    await goalsStore.collection.put({ ...row!, state: 'bound-exceeded' });
    const again = await op('GET', `${G()}?state=active`);
    expect((again.body.goals as Array<{ id: string }>).map((g) => g.id)).toContain(FIXTURE_GOAL_ID);
    expect((await op('POST', G(FIXTURE_GOAL_ID, '/abandon'))).status).toBe(404);
    expect((await op('POST', G(FIXTURE_GOAL_ID, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' })).status).toBe(404);
    expect((await goalsStore.collection.get(`${tenant}::${FIXTURE_GOAL_ID}`))?.state).toBe('active');
  });
});

describe('D6 — the run surface acts for the run\'s person, behind the route\'s scopes', () => {
  it('a run acting for another member cannot touch a principal-owned goal; the owner\'s run can', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const id = (await o.c('POST', G(), BOUNDED)).body.id as string;
    const theirs = buildFeatureSurfaces({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: editor.userId }).goals!;
    expect((await theirs.transition!({ goalId: id, action: 'abandon' })).goal).toBeNull();
    expect((await getGoal(o.tenant, id))?.state).toBe('active');
    const mine = buildFeatureSurfaces({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: o.userId }).goals!;
    expect(((await mine.transition!({ goalId: id, action: 'abandon' })).goal as { state: string }).state).toBe('abandoned');
  });

  it('a viewer\'s run cannot create or arm (the seam refuses workspace:write); it can list', async () => {
    const o = await owner();
    const viewer = await member(o.c, 'viewer');
    const surface = buildFeatureSurfaces({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: viewer.userId }).goals!;
    await expect(surface.create!({ objective: 'x', verifierRef: 'v', mode: 'manual', bounds: { maxLoopIterations: 2 } })).rejects.toThrow(/workspace:write/);
    expect(Array.isArray((await surface.list!({})).goals)).toBe(true);
  });

  it('a run creates a goal owned by its actor, closed-world like the route', async () => {
    const o = await owner();
    const surface = buildFeatureSurfaces({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: o.userId }).goals!;
    expect(((await surface.create!({ objective: 'x', check: 'host', mode: 'manual', bounds: { maxLoopIterations: 2 } })) as { error?: { code: string } }).error?.code).toBe('validation_error');
    const ok = (await surface.create!({ objective: 'x', verifierRef: 'v', mode: 'manual', bounds: { maxLoopIterations: 2 } })) as { goal: { owner: { principal?: string } } };
    expect(ok.goal.owner.principal).toBe(o.userId);
  });
});

describe('D2 — a continuation armed from a sub-workflow names the person who caused it', () => {
  /** Arm through real runs: the goal's `arm` in a step of a parent run, or of its child. */
  async function armIn(tenant: string, goalId: string, by: { actor?: string }, nested: boolean): Promise<{ jobId: string; armRun: string }> {
    const arm = `g908.arm-${n++}`;
    let armRun = '';
    getNodeRegistry().register({
      typeId: arm, version: '1.0.0',
      execute: async (ctx) => {
        armRun = ctx.runId;
        return { status: 'success', outputs: { out: await ctx.features!.goals!.arm!({ goalId, workflowId: 'openwop-app.uppercase', cronExpr: '0 9 * * *' }) } };
      },
    });
    registerWorkflow({ workflowId: arm, nodes: [{ nodeId: 'arm', typeId: arm, config: {}, inputs: {} }], edges: [] });
    const parent = `${arm}-parent`;
    registerWorkflow({ workflowId: parent, nodes: [{ nodeId: 'call', typeId: 'core.subWorkflow', config: { workflowId: arm }, inputs: {} }], edges: [] });
    await startWorkflowRun(deps, { tenantId: tenant, workflowId: nested ? parent : arm, metadata: by.actor ? { actingUserId: by.actor } : {} });
    const jobId = continuationJobId(tenant, goalId);
    await expect.poll(async () => (await getJob(jobId))?.enabled, { timeout: 10_000 }).toBe(true);
    return { jobId, armRun };
  }

  it('the job names them without acting as them, and so does the run it fires', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const { jobId, armRun } = await armIn(o.tenant, await tenantGoal(o.tenant), { actor: editor.userId }, true);
    const child = await storage.getRun(armRun);
    expect(child?.parentRunId, 'armed in a real child run').toBeTruthy();
    expect(child?.metadata?.actingUserId).toBeUndefined();
    const job = (await getJob(jobId))!;
    expect(job.metadata?.orgScopeSubject).toBe(editor.userId);
    expect(job.metadata?.actingUserId, 'never their own credentials').toBeUndefined();
    const fired = await fireJob(deps, job, { trigger: 'schedule', applyBudget: false });
    if (!('runId' in fired)) throw new Error(`no run: ${JSON.stringify(fired)}`);
    const meta = (await storage.getRun(fired.runId))?.metadata;
    expect(meta?.orgScopeSubject).toBe(editor.userId);
    expect(meta?.actingUserId).toBeUndefined();
    expect(meta?.orgScopeSubjectStartedRun, 'nobody pressed anything for this run').toBeUndefined();
  });

  it.each([['a sub-workflow', true], ['a run of their own', false]] as const)('armed from %s, it pauses when they leave and stays paused; a colleague can arm it again', async (_name, nested) => {
    const o = await owner('ws'); // where membership is how one is present
    const editor = await member(o.c, 'editor');
    const id = await tenantGoal(o.tenant);
    const { jobId } = await armIn(o.tenant, id, { actor: editor.userId }, nested);
    expect(await deleteMember(editor.memberId)).toBe(true);
    const paused = await getJob(jobId);
    expect(paused?.enabled).toBe(false);
    expect(paused?.metadata?.disabledReason).toBe('acting_member_removed');
    // Neither resuming the goal nor saving the same person again restarts it.
    expect((await o.c('POST', G(id, '/resume'))).status).toBe(200);
    expect((await getJob(jobId))?.enabled).toBe(false);
    await armContinuation(o.tenant, id, { workflowId: WF, cronExpr: '0 9 * * *', ...(nested ? { causedBy: editor.userId } : { actingUserId: editor.userId }) });
    expect((await getJob(jobId))?.enabled).toBe(false);
    expect((await o.c('POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' })).status).toBe(200);
    expect((await getJob(jobId))?.enabled).toBe(true);
    expect((await getJob(jobId))?.metadata?.orgScopeSubject).toBeUndefined();
  });

  it('armed with a key through the route, it pauses when the person who issued the key leaves', async () => {
    const o = await owner('ws');
    const editor = await member(o.c, 'editor');
    const id = await tenantGoal(o.tenant);
    const key = client((await issueApiKey({ scopes: ['*'], tenantId: o.tenant, name: `k-${n++}`, createdBy: editor.userId })).token);
    const armed = await key('POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' });
    expect(armed.status, JSON.stringify(armed.body)).toBe(200);
    const jobId = continuationJobId(o.tenant, id);
    expect((await getJob(jobId))?.enabled).toBe(true);
    expect(await deleteMember(editor.memberId)).toBe(true);
    expect(await getJob(jobId)).toMatchObject({ enabled: false, metadata: { disabledReason: 'acting_member_removed' } });
  });

  it('it is stopped and no longer names them once they are erased', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const { jobId } = await armIn(o.tenant, await tenantGoal(o.tenant), { actor: editor.userId }, true);
    await eraseSubjectSchedules(o.tenant, editor.userId);
    const job = await getJob(jobId);
    expect(job?.enabled).toBe(false);
    expect(JSON.stringify(job)).not.toContain(editor.userId);
  });

  it('it skips while their account is off', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const { jobId } = await armIn(o.tenant, await tenantGoal(o.tenant), { actor: editor.userId }, true);
    const job = (await getJob(jobId))!;
    registerSessionAuthority(async (id) => ({ status: id === editor.userId ? 'disabled' : 'active', sessionEpoch: 0 }));
    try {
      expect(await fireJob(deps, job, { trigger: 'schedule', applyBudget: false })).toEqual({ skipped: 'actor-inactive' });
    } finally { registerSessionAuthority(usersSessionAuthority); }
  });

  it('in a personal workspace it never saves who owns it: a member row answers for the later runs, and without one they are refused', async () => {
    const write = async (home: string, jobId: string): Promise<unknown> => {
      const fired = await fireJob(deps, (await getJob(jobId))!, { trigger: 'schedule', applyBudget: false });
      if (!('runId' in fired) || !fired.runId) throw new Error(`no run: ${JSON.stringify(fired)}`);
      const meta = (await storage.getRun(fired.runId))?.metadata;
      expect(meta?.personalTenant).toBeUndefined();
      return buildFeatureSurfaces({ tenantId: home, runId: fired.runId, orgScopeSubject: String(meta?.orgScopeSubject) }).goals!.create!({ objective: 'next', check: 'verifier', bounds: { maxAttempts: 2 } });
    };
    const c = client();
    const me = (await c('POST', '/host/openwop-app/test/login', { email: `home-${n++}@g908.test` })).body.user!.userId;
    const mine = (await c('POST', G(), BOUNDED)).body;
    const { jobId } = await armIn(mine.owner!.tenant, mine.id!, { actor: me }, true);
    expect(Object.keys((await getJob(jobId))?.metadata ?? {}).sort()).toEqual(['goalId', 'orgScopeSubject', 'purpose']);
    expect(await write(mine.owner!.tenant, jobId)).toHaveProperty('goal');
    // A trial has no member row. Armed directly, its job carries the workspace; from the cause alone it does not.
    const trial = (await client()('POST', G(), BOUNDED)).body;
    const { tenant: home, principal } = trial.owner as { tenant: string; principal: string };
    await armContinuation(home, trial.id!, { workflowId: 'openwop-app.uppercase', cronExpr: '0 9 * * *', causedBy: principal });
    await expect(write(home, continuationJobId(home, trial.id!))).rejects.toMatchObject({ code: 'forbidden_scope' });
  });

  it.each([['a sub-workflow', true], ['a run', false]] as const)('armed from %s with nobody behind it, it names nobody and still runs', async (_name, nested) => {
    const o = await owner();
    const { jobId } = await armIn(o.tenant, await tenantGoal(o.tenant), {}, nested);
    const job = (await getJob(jobId))!;
    expect(Object.keys(job.metadata ?? {}).sort()).toEqual(['goalId', 'purpose']);
    const fired = await fireJob(deps, job, { trigger: 'schedule', applyBudget: false });
    if (!('runId' in fired)) throw new Error(`no run: ${JSON.stringify(fired)}`);
    const meta = (await storage.getRun(fired.runId))?.metadata;
    expect([meta?.actingUserId, meta?.orgScopeSubject]).toEqual([undefined, undefined]);
  });
});

describe('D7 — a person\'s goals are erased with them', () => {
  it('deletes the subject\'s goals and disarms their continuation; leaves a colleague\'s', async () => {
    const { o, editor, id, jobId } = await armedGoal();
    const keep = (await o.c('POST', G(), BOUNDED)).body.id as string;
    const report = await eraseGoalsForSubject(o.tenant, editor.userId);
    expect(report.rowsTouched).toBe(1);
    expect(await getGoal(o.tenant, id)).toBeNull();
    expect((await getJob(jobId))?.enabled).toBe(false);
    expect(await getGoal(o.tenant, keep)).not.toBeNull();
  });
});

describe('D8 — bounds stop the continuation at fire time', () => {
  it('a goal past its wall-clock bound is closed at its next fire, and no run starts', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const id = (await editor.c('POST', G(), { ...BOUNDED, bounds: { runTimeoutMs: 60_000 } })).body.id as string;
    expect((await editor.c('POST', G(id, '/arm'), { workflowId: WF, cronExpr: '0 9 * * *' })).status).toBe(200);
    const jobId = continuationJobId(o.tenant, id);
    const outcome = await fireJob(deps, (await getJob(jobId))!, { trigger: 'manual', applyBudget: false, now: Date.now() + 3_600_000 });
    expect(outcome).toEqual({ skipped: 'goal-closed' });
    expect((await getGoal(o.tenant, id))?.state).toBe('bound-exceeded');
    expect((await getJob(jobId))?.enabled).toBe(false);
  });

  it('a closed goal\'s job does not fire even if something re-enabled it', async () => {
    const { o, editor, id, jobId } = await armedGoal();
    expect((await editor.c('POST', G(id, '/abandon'))).status).toBe(200);
    const outcome = await fireJob(deps, { ...(await getJob(jobId))!, enabled: true }, { trigger: 'manual', applyBudget: false });
    expect(outcome).toEqual({ skipped: 'goal-closed' });
    expect((await getGoal(o.tenant, id))?.state).toBe('abandoned');
  });

  it('an active goal inside its bounds is not refused by the gate', async () => {
    const { jobId } = await armedGoal();
    const outcome = await fireJob(deps, (await getJob(jobId))!, { trigger: 'manual', applyBudget: false });
    expect(outcome).not.toEqual({ skipped: 'goal-closed' });
  });
});

describe('closing grades — GL2CD-1/5, GL2UX-2/6, GL2CD-4', () => {
  it('a client transition never overwrites a verdict: pause/resume of a satisfied goal is 409, abandon is a no-op', async () => {
    const o = await owner();
    const id = (await o.c('POST', G(), BOUNDED)).body.id as string;
    const done = await o.c('POST', G(id, '/evaluate'), { snapshotRef: 'r', snapshotHash: 'h' });
    expect(done.body.goal?.state).toBe('satisfied');
    expect((await o.c('POST', G(id, '/resume'))).status).toBe(409);
    expect((await o.c('POST', G(id, '/pause'))).status).toBe(409);
    const ab = await o.c('POST', G(id, '/abandon'));
    expect(ab.status).toBe(200);
    expect(ab.body.state).toBe('satisfied');
    // Accept: an active goal still pauses and resumes.
    const live = (await o.c('POST', G(), BOUNDED)).body.id as string;
    expect((await o.c('POST', G(live, '/pause'))).status).toBe(200);
    expect((await o.c('POST', G(live, '/resume'))).status).toBe(200);
  });

  it('Run now refuses a paused goal continuation (409); it runs an enabled one', async () => {
    const { editor, id, jobId } = await armedGoal();
    expect((await editor.c('POST', G(id, '/pause'))).status).toBe(200);
    expect((await editor.c('POST', `${J(jobId)}/trigger`)).status).toBe(409);
    expect((await editor.c('POST', G(id, '/resume'))).status).toBe(200);
    expect((await editor.c('POST', `${J(jobId)}/trigger`)).status).toBeLessThan(300);
  });

  it('the chat tool marks the user\'s own goals, hides person ids, and refuses an unknown filter', async () => {
    const o = await owner();
    const editor = await member(o.c, 'editor');
    const mineId = (await o.c('POST', G(), BOUNDED)).body.id as string;
    const theirsId = (await editor.c('POST', G(), BOUNDED)).body.id as string;
    const tool = (input: Record<string, unknown>) => createAgentToolProvider({ tenantId: o.tenant, runId: `run-908-${n++}`, actingUserId: o.userId }).executeTool({ name: GOALS_LIST_TOOL_ID, input });
    const out = JSON.parse((await tool({})).content as string).goals as Array<{ id: string; mine: boolean; personal: boolean; owner?: unknown }>;
    expect(out.find((g) => g.id === mineId)).toMatchObject({ mine: true, personal: true });
    expect(out.find((g) => g.id === theirsId)).toMatchObject({ mine: false, personal: true });
    expect(out.every((g) => g.owner === undefined)).toBe(true);
    const bad = await tool({ state: 'paused' });
    expect(bad.isError).toBe(true);
  });

  it('a gate that throws refuses the slot under its error reason, not a verdict', async () => {
    registerScheduledJobFireGate('g908-throws', { owns: (j) => j.jobId.startsWith('g908throw:'), gate: async () => { throw new Error('storage down'); }, refusal: 'dispatch-error' });
    const job: ScheduledJob = { jobId: 'g908throw:1', tenantId: 't', cronExpr: '* * * * *', lastFiredTick: null, enabled: true };
    expect(await scheduledJobFireRefusal(job, Date.now())).toBe('dispatch-error');
  });
});

describe('D4c — the prod harness credential is a SCOPED env key, and both conformance legs stay live for it', () => {
  const saved = process.env.OPENWOP_API_KEYS;
  const KEY = 'g908-conformance-key';
  const TENANT = `conformance-g908-${Date.now()}`;
  beforeAll(() => { process.env.OPENWOP_API_KEYS = `${KEY}:${TENANT},dev-token:*`; });
  afterAll(() => { if (saved === undefined) delete process.env.OPENWOP_API_KEYS; else process.env.OPENWOP_API_KEYS = saved; });

  it('a `<key>:<tenant>` env key is seeded the fixture, and the judge-only and bounds legs answer 422 (not 403, not a soft-skip)', async () => {
    const harness = client(KEY);
    const list = await harness('GET', `${G()}?state=active`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const goals = list.body.goals as Array<{ id: string; owner: { tenant: string } }>;
    expect(goals.map((g) => g.id)).toContain(FIXTURE_GOAL_ID);
    expect(goals.every((g) => g.owner.tenant === TENANT)).toBe(true);
    expect((await harness('POST', G(FIXTURE_GOAL_ID), { state: 'satisfied' })).status).toBe(422);
    expect((await harness('POST', G(), { objective: 'unbounded work', completion: { check: 'host' }, continuation: { mode: 'manual' } })).status).toBe(422);
  });
});
