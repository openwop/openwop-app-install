/**
 * ADR 0787 D3/D4/D5 — the scheduler door: one write gate, a server-stamped actor,
 * one identity, and a "Run now" that fires what the schedule fires.
 *
 * Each refusal is paired with its positive control, so a cure that bricked the
 * door cannot read green:
 *   - a Viewer cannot create, retarget, fire or delete; the writer still can
 *     (`SCTWF-5`)
 *   - PATCH cannot set `actingUserId`; a label edit keeps the actor and the keys
 *     it did not name; a retarget re-stamps the actor to the patcher (`SCTWF-4`)
 *   - a feature-configured job cannot be retargeted here (409)
 *   - an erased job cannot be re-enabled (409)
 *   - a user-owned job in a SHARED tenant is judged by the tenant arm, never by
 *     ownership — its Viewer-owner cannot retarget it (/architect H4)
 *   - a legacy-spelled (`oidc:`) personal job is still its owner's: listed by
 *     `?owner=me` and editable (`SCTWF-7`)
 *   - a DSAR of `user:X` disables X's `oidc:`-spelled HOME-tenant job, and the
 *     same principal string in ANOTHER tenant is untouched (`SCTWF-6`, the
 *     refuse-side witness for the widening)
 *   - Run now carries the job's inputs / actor and never moves `nextFireAt`
 *     (`SCTWF-10`)
 *
 * Tracker: TST-BSC-2 (docs/steward/TEST-ASSESSMENT.md). Red when: the
 * active-tenant arm answers `write` to every member; POST skips
 * `requireTenantWrite`; the gate stops comparing the job's tenant with the
 * caller's; client metadata keeps reserved keys or REPLACES instead of merging;
 * a retarget keeps the old actor; either feature-configured guard (PATCH
 * retarget, explicit-id POST) is removed; an erased job can be re-enabled; the
 * ownership arm is not confined to the personal tenant, or trusts a
 * non-personal (SAML) tenant; `?owner=me` lists one spelling; the DSAR alias is
 * dropped, works in any tenant, or aliases an ambiguous principal; Run now
 * advances `nextFireAt`; the budget exemption ignores `configurable` or the
 * clicker; a PATCH horizon refusal loses its code; one ticking revision is
 * enough for the fleet blocker.
 *
 * DOUBLE GUARD (recorded): the D4 legacy job's PATCH is admitted by the
 * ownership arm AND by the active-tenant arm (the personal tenant is active),
 * so its listing (`?owner=me`) leg is the witness, not the PATCH.
 */

import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { createMember, createWorkspace } from '../src/host/accessControlService.js';
import { applyBoardCommand, createBoard, getWorkItem } from '../src/host/kanbanService.js';
import { sweepKanbanWorkItemOutbox } from '../src/host/kanbanWorkItemDaemon.js';
import { registerJob, getJob, updateJob, eraseSubjectSchedules, exportSubjectSchedules, ONE_SHOT_CRON, type ScheduledJob } from '../src/host/schedulingService.js';
import { createRosterEntry } from '../src/host/rosterService.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { fireJob, processDueSchedules } from '../src/host/scheduleDaemon.js';
import { assertOrgScope, assertRunScopeOrg, resolveEffectiveAccess, resolveTenantLevelScopes } from '../src/host/accessControlService.js';
import { issueApiKey, revokeApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { emitHostEvent } from '../src/host/hostEventDispatcher.js';
import { getRegisteredWorkflowAsync, readRegisteredWorkflowFresh } from '../src/host/workflowsRegistry.js';
import { definitionWriterKey, writerOfScope } from '../src/host/workflowWriter.js';
import { getRevision } from '../src/host/workflowRevisions.js';
import { recordRoomKey, workflowRoomId } from '../src/host/collab/workflowCollabResource.js';
import { joinCollabRoom } from '../src/host/collab/collabRoom.js';
import { registerExchangeObserver } from '../src/host/exchange/persistExchange.js';
import { handleConversationResolve } from '../src/host/conversationExchange.js';
import { withLifecycle } from '../src/host/workflowLifecycle.js';
import { EventEmitter } from 'node:events';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { writeUpdate } from 'y-protocols/sync';
import { startWorkflowRun } from '../src/host/runStarter.js';
import { persistAuthoredWorkflow } from '../src/features/workflow-author/workflowAuthorService.js';
import { RUN_LIMITS_METADATA_KEY, runLimitsOf, withRunLimits } from '../src/host/runLimits.js';
import { isAutonomyRequester } from '../src/host/autonomyPolicy/selfApproval.js';
import { actor as asDecider } from './helpers/deciderIdentity.js';
import { applyApprovalRedactorsForSubject, createCompensationApproval, exportApprovalSubject, getApproval, listApprovals } from '../src/host/approvalService.js';
import { assertApprovalEligibility } from '../src/host/approvalService.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';
import { buildCmsSurface } from '../src/features/cms/surface.js';
import { createCampaign, createTemplate, setEmailSender } from '../src/features/email/emailService.js';
import { buildEmailSurface } from '../src/features/email/surface.js';
import { createFunnel } from '../src/features/funnels/funnelsService.js';
import { buildFunnelsSurface } from '../src/features/funnels/surface.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { hasWorkflowScope } from '../src/host/workflowWriteAuthority.js';
import type { StartRunDeps } from '../src/host/runStarter.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import type { Storage } from '../src/storage/storage.js';
import { createUser, resolveCanonicalUserForTenant, upsertFromPrincipal, userIdFor, legacyPrincipalOf, type User } from '../src/features/users/usersService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';

let BASE: string;
let server: http.Server;
let deps: StartRunDeps;
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  // The RFC 0052 tick seam is what makes discovery advertise `scheduling` at all.
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  deps = { storage: app.locals.storage as Storage, hostSuite: app.locals.hostSuite as HostAdapterSuite };
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** Every body this door answers with, narrowed to the fields the cases read. */
interface DoorBody {
  jobId?: string;
  tenantId?: string;
  jobs?: ScheduledJob[];
  user?: { userId: string };
  runsFired?: number;
  lastFiredTick?: number;
  runId?: string;
  skipped?: string;
  error?: string;
  message?: string;
  details?: { field?: string; maxFutureHorizon?: string; requiredScope?: string };
}
interface Res { status: number; body: DoorBody }
interface Client { get: (p: string) => Promise<Res>; post: (p: string, b?: unknown) => Promise<Res>; patch: (p: string, b?: unknown) => Promise<Res>; del: (p: string) => Promise<Res> }

/** The created job's id, or a failure that names the response. */
function idOf(r: Res): string {
  const id = r.body.jobId;
  if (typeof id !== 'string') throw new Error(`no jobId in ${r.status} ${JSON.stringify(r.body)}`);
  return id;
}
const idsOf = (r: Res): string[] => (r.body.jobs ?? []).map((j) => j.jobId);

/** The write gate's refusal, by its exact code and message (never a status alone). */
function expectForbidden(r: Res): void {
  expect(r.status, JSON.stringify(r.body)).toBe(403);
  expect(r.body.error).toBe('forbidden_scope');
  expect(r.body.message).toBe('Missing required scope: workspace:write');
}
const FEATURE_MANAGED = 'This schedule is managed by its feature; change it there.';
const ERASED_JOB = 'This schedule belonged to an erased account and cannot be re-enabled. Create a new one instead.';
function client(): Client {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out = res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as DoorBody);
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p) };
}

const S = '/host/openwop-app/scheduler/jobs';
const uniq = (who: string): string => `${who}-${Date.now()}-${n++}`;

/**
 * A shared workspace with an admin WRITER, an editor WRITER2 and a VIEWER — the
 * ADR 0554 §P3 recipe (`adr0711-byok-operator-gate.test.ts`): members in the
 * workspace-ROOT org, created BEFORE login, and every login `sharedWorkspace:
 * true` so the seam does not collapse the personal tenant onto the shared one
 * (which would short-circuit the gate before membership is consulted — a green
 * that proves nothing).
 */
async function workspace() {
  const ws = await createWorkspace({ name: 'ADR 0787 workspace', ownerSubject: `oidc:${uniq('founder')}` });
  const tenantId = ws.orgId ?? ws.tenantId;
  const member = async (role: string) => {
    const subject = `oidc:${uniq(role)}`;
    const id = userIdFor(tenantId, subject);
    await createMember({ orgId: tenantId, tenantId, displayName: role, subject: id, roles: [role] });
    const c = client();
    const login = await c.post('/host/openwop-app/test/login', { subject, tenantId, displayName: role, sharedWorkspace: true });
    expect(login.body.user?.userId).toBe(id);
    return { c, id };
  };
  const w = await member('admin');
  const w2 = await member('editor');
  const v = await member('viewer');
  // The fixture is honest: every member reaches the READ door of THIS tenant.
  for (const m of [w, w2, v]) expect((await m.c.get(S)).status).toBe(200);
  return { tenantId, writer: w.c, writerId: w.id, writer2: w2.c, writer2Id: w2.id, viewer: v.c, viewerId: v.id, member };
}

describe('ADR 0787 D3 — one write gate', () => {
  it('a Viewer cannot create, retarget, fire or delete; the writer can', async () => {
    const { writer, viewer } = await workspace();
    expectForbidden(await viewer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a' }));
    const created = await writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = idOf(created);
    // READ is still open to the Viewer…
    expect(idsOf(await viewer.get(S))).toContain(id);
    // …WRITE is not.
    expectForbidden(await viewer.patch(`${S}/${id}`, { workflowId: 'wf.evil' }));
    expectForbidden(await viewer.post(`${S}/${id}/trigger`));
    expectForbidden(await viewer.del(`${S}/${id}`));
    expect((await getJob(id))?.workflowId).toBe('wf.a');
    // Positive control.
    expect((await writer.patch(`${S}/${id}`, { enabled: false })).status).toBe(200);
    expect((await writer.del(`${S}/${id}`)).status).toBe(200);
  });

  it('a caller from another tenant gets a uniform 404', async () => {
    const a = await workspace();
    const b = await workspace();
    const id = idOf(await a.writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a' }));
    for (const r of [await b.writer.patch(`${S}/${id}`, { enabled: false }), await b.writer.del(`${S}/${id}`)]) {
      expect(r.status).toBe(404);
      expect(r.body.error).toBe('not_found');
    }
    // The refusals changed nothing: the row exists and is still armed.
    expect((await getJob(id))?.enabled).toBe(true);
  });

  it('PATCH metadata cannot set the actor; a label edit keeps the actor and unnamed keys', async () => {
    const { writer, writerId, writer2 } = await workspace();
    const id = idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a', metadata: { note: 'kept', label: 'old' } }));
    expect((await getJob(id))?.metadata?.actingUserId).toBe(writerId);
    const patched = await writer2.patch(`${S}/${id}`, { metadata: { actingUserId: 'user:victim', assistantLoop: 'x', label: 'new' } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const job = await getJob(id);
    expect(job?.metadata?.actingUserId, 'a client body never sets the actor').toBe(writerId);
    expect(job?.metadata?.assistantLoop).toBeUndefined();
    expect(job?.metadata?.label).toBe('new');
    // `note`, not `tool`: since ADR 0985 `tool` is a server-owned key (the chat tools' caps count it).
    expect(job?.metadata?.note, 'a key the edit did not name survives').toBe('kept');
  });

  it('a retarget makes the job act as the patcher, never as the colleague who defined it', async () => {
    const { writer, writerId, writer2, writer2Id } = await workspace();
    const id = idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a' }));
    // A WHEN/WHETHER edit keeps the actor…
    expect((await writer2.patch(`${S}/${id}`, { cronExpr: '0 10 * * *', enabled: false })).status).toBe(200);
    expect((await getJob(id))?.metadata?.actingUserId).toBe(writerId);
    // …a WHAT edit re-stamps it.
    expect((await writer2.patch(`${S}/${id}`, { workflowId: 'wf.b' })).status).toBe(200);
    const job = await getJob(id);
    expect(job?.workflowId).toBe('wf.b');
    expect(job?.metadata?.actingUserId).toBe(writer2Id);
  });

  it('a job in the caller\'s own workspace says so; a shared one does not, and a new actor never inherits it', async () => {
    const me = client();
    await me.post('/host/openwop-app/test/login', { email: `${uniq('me')}@acme.test` });
    const mine = await me.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a', metadata: { personalTenant: 'user:forged' } });
    const id = idOf(mine);
    const home = (await getJob(id))?.tenantId;
    expect(home).toMatch(/^user:/);
    expect((await getJob(id))?.metadata?.personalTenant).toBe(home);
    // A retarget by the same person keeps it…
    expect((await me.patch(`${S}/${id}`, { workflowId: 'wf.b' })).status).toBe(200);
    expect((await getJob(id))?.metadata?.personalTenant).toBe(home);
    // …and an actor with no workspace of their own (an API key) does not take it over.
    await updateJob(id, { actingUserId: 'apikey:k1' });
    expect((await getJob(id))?.metadata?.actingUserId).toBe('apikey:k1');
    expect((await getJob(id))?.metadata?.personalTenant).toBeUndefined();

    const { writer } = await workspace();
    const shared = idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a', metadata: { personalTenant: 'user:forged' } }));
    expect((await getJob(shared))?.metadata?.personalTenant).toBeUndefined();
  });

  it('a personal schedule made and retargeted from a shared workspace still says whose it is', async () => {
    const { writer, tenantId } = await workspace();
    const made = await writer.post(S, { owner: 'me', cronExpr: '0 9 * * *', workflowId: 'wf.a' });
    const id = idOf(made);
    const home = (await getJob(id))?.tenantId;
    expect(home).toMatch(/^user:/);
    expect(home).not.toBe(tenantId);
    expect((await getJob(id))?.metadata?.personalTenant).toBe(home);
    expect((await writer.patch(`${S}/${id}`, { workflowId: 'wf.b' })).status).toBe(200);
    expect((await getJob(id))?.metadata?.personalTenant).toBe(home);
    // A new workflow chosen by nobody named (the project door) does not keep it; a label edit does.
    await updateJob(id, { cronExpr: '0 10 * * *', workflowId: 'wf.b' });
    expect((await getJob(id))?.metadata?.personalTenant).toBe(home);
    await updateJob(id, { workflowId: 'wf.c' });
    expect((await getJob(id))?.metadata?.personalTenant).toBeUndefined();
  });

  // Jobs saved before a job recorded its workspace: worked out when they fire.
  const OLD = 'openwop-app.uppercase';
  /** Someone with an account and a personal workspace that has no member row yet. */
  async function personAtHome() {
    const home = `user:${uniq('home')}`;
    const principalId = `oidc:${uniq('person')}`;
    const user = await resolveCanonicalUserForTenant({ homeTenant: home, principalId, source: 'oidc' });
    return { home, principalId, userId: user.userId };
  }
  /** Register an unstamped job, fire it, and return what its run recorded. */
  async function fireOld(input: Omit<Parameters<typeof registerJob>[0], 'jobId' | 'cronExpr' | 'workflowId'>) {
    const r = await registerJob({ ...input, jobId: uniq('old'), cronExpr: '0 9 * * *', workflowId: OLD });
    if (!r.ok) throw new Error(r.error.message);
    expect(r.job.metadata?.personalTenant, 'the fixture is an old job').toBeUndefined();
    const outcome = await fireJob(deps, r.job, { trigger: 'schedule', applyBudget: false });
    if (!('runId' in outcome) || !outcome.runId) throw new Error(`no run: ${JSON.stringify(outcome)}`);
    const stamp = (await deps.storage.getRun(outcome.runId))?.metadata?.personalTenant;
    return typeof stamp === 'string' ? stamp : undefined;
  }

  it('an old job in its owner\'s personal workspace runs with it, without being saved again', async () => {
    const me = await personAtHome();
    const may = (personalTenant?: string) => hasWorkflowScope({ tenantId: me.home, actingUserId: me.userId, personalTenant }, 'workspace:write');
    expect(await may(), 'CONTROL: without the stamp this person is refused').toBe(false);
    const stamp = await fireOld({ tenantId: me.home, metadata: { actingUserId: me.userId } });
    expect(stamp).toBe(me.home);
    expect(await may(stamp)).toBe(true);
    // Either spelling of the same person, as the actor or as the owner.
    expect(await fireOld({ tenantId: me.home, ownerUserId: me.principalId, metadata: { actingUserId: me.userId } })).toBe(me.home);
    expect(await fireOld({ tenantId: me.home, ownerUserId: me.userId, metadata: { actingUserId: me.principalId } })).toBe(me.home);
  });

  it('an old job in a shared workspace still runs without one', async () => {
    const { tenantId, viewerId } = await workspace();
    const stamp = await fireOld({ tenantId, metadata: { actingUserId: viewerId } });
    expect(stamp).toBeUndefined();
    expect(await hasWorkflowScope({ tenantId, actingUserId: viewerId, personalTenant: stamp }, 'workspace:write')).toBe(false);
  });

  it('an old job of someone else in a personal workspace runs without one', async () => {
    const me = await personAtHome();
    const other = await personAtHome();
    // A second user row in MY workspace: its tenant matches, the person does not.
    const guest = await createUser({ tenantId: me.home, principalId: `oidc:${uniq('guest')}` });
    for (const actor of [other.userId, guest.userId]) {
      const stamp = await fireOld({ tenantId: me.home, metadata: { actingUserId: actor } });
      expect(stamp, actor).toBeUndefined();
      expect(await hasWorkflowScope({ tenantId: me.home, actingUserId: actor, personalTenant: stamp }, 'workspace:write')).toBe(false);
    }
  });

  it('an old job in a workspace whose person is not on record runs without one', async () => {
    const home = `user:${uniq('home')}`;
    const principalId = `oidc:${uniq('guest')}`;
    await createUser({ tenantId: home, principalId });
    expect(await fireOld({ tenantId: home, metadata: { actingUserId: principalId } })).toBeUndefined();
  });

  it('an old job with a mixed, missing, key or project owner runs without one', async () => {
    const me = await personAtHome();
    const other = await personAtHome();
    const mine = { actingUserId: me.userId };
    expect(await fireOld({ tenantId: me.home, ownerUserId: other.userId, metadata: mine }), 'two people').toBeUndefined();
    expect(await fireOld({ tenantId: me.home }), 'nobody').toBeUndefined();
    // Never from the person behind a key, even when the job names them.
    expect(await fireOld({ tenantId: me.home, metadata: { actingUserId: 'apikey:k1', orgScopeSubject: me.userId } }), 'a key').toBeUndefined();
    expect(await fireOld({ tenantId: me.home, ownerSubject: { kind: 'project', id: uniq('project') }, metadata: mine }), 'a project').toBeUndefined();
  });

  it('a feature-configured job cannot be retargeted through the generic door', async () => {
    const { tenantId, writer } = await workspace();
    const r = await registerJob({ jobId: uniq('feat'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.feature', configurable: { credentialRef: 'platform:managed' } });
    expect(r.ok).toBe(true);
    const id = r.ok ? r.job.jobId : '';
    const refused = await writer.patch(`${S}/${id}`, { workflowId: 'wf.mine' });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe(FEATURE_MANAGED);
    expect((await getJob(id))?.workflowId).toBe('wf.feature');
    // Its schedule is still editable.
    expect((await writer.patch(`${S}/${id}`, { enabled: false })).status).toBe(200);
  });

  it('an erased job cannot be re-enabled', async () => {
    const { tenantId, writer } = await workspace();
    const r = await registerJob({ jobId: uniq('erased'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', metadata: { actingUserId: 'user:gone' } });
    const id = r.ok ? r.job.jobId : '';
    await eraseSubjectSchedules(tenantId, 'user:gone');
    expect((await getJob(id))?.enabled).toBe(false);
    const refused = await writer.patch(`${S}/${id}`, { enabled: true });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe(ERASED_JOB);
    expect((await getJob(id))?.enabled).toBe(false);
    // Nobody paused it, so someone else posting it again as theirs does start it.
    expect((await writer.post(S, { jobId: id, cronExpr: '0 9 * * *', workflowId: 'wf.a' })).status).toBe(201);
    expect((await getJob(id))?.enabled).toBe(true);
  });

  it('a user-owned job in a SHARED tenant is judged by the tenant arm — its Viewer-owner cannot retarget it', async () => {
    const { tenantId, viewer, viewerId } = await workspace();
    const r = await registerJob({ jobId: uniq('kickbot'), tenantId, cronExpr: ONE_SHOT_CRON, firstFireAtMs: Date.now() + 3_600_000, workflowId: 'wf.convene', ownerSubject: { kind: 'user', id: viewerId } });
    const id = r.ok ? r.job.jobId : '';
    expectForbidden(await viewer.patch(`${S}/${id}`, { workflowId: 'wf.anything' }));
    expect((await getJob(id))?.workflowId).toBe('wf.convene');
  });
});

describe('a replace keeps who the schedule belongs to', () => {
  it('posting over an agent\'s schedule keeps the agent, and its rules with it', async () => {
    const { tenantId, writer } = await workspace();
    const r = await registerJob({ jobId: uniq('agent'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', rosterId: 'ros-1', agentId: 'agent-1' });
    const id = r.ok ? r.job.jobId : '';
    expect((await writer.post(S, { jobId: id, cronExpr: '0 7 * * *', workflowId: 'wf.a' })).status).toBe(201);
    expect(await getJob(id)).toMatchObject({ cronExpr: '0 7 * * *', rosterId: 'ros-1', agentId: 'agent-1' });
    expect(idsOf(await writer.get(`${S}?rosterId=ros-1`))).toContain(id);
  });

  it('a job that names only an agent keeps it, also when a project owns the job', async () => {
    const { tenantId, writer } = await workspace();
    const r = await registerJob({ jobId: uniq('agent-only'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', agentId: 'agent-1' });
    const id = r.ok ? r.job.jobId : '';
    expect((await writer.post(S, { jobId: id, cronExpr: '0 7 * * *', workflowId: 'wf.a', agentId: '' })).status).toBe(201);
    expect(await getJob(id)).toMatchObject({ cronExpr: '0 7 * * *', agentId: 'agent-1' });
    const jobId = uniq('project-agent');
    const ownerSubject = { kind: 'project' as const, id: 'p-1' };
    await registerJob({ jobId, tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', ownerSubject, agentId: 'agent-1' });
    await registerJob({ jobId, tenantId, cronExpr: '0 7 * * *', workflowId: 'wf.a', ownerSubject });
    expect(await getJob(jobId)).toMatchObject({ cronExpr: '0 7 * * *', ownerSubject, agentId: 'agent-1' });
  });

  it('one agent\'s roster entry is never stored with another agent\'s id', async () => {
    const { tenantId, writer } = await workspace();
    const member = await createRosterEntry({ tenantId, persona: 'Door Tester', agentRef: { agentId: 'agent-1' } });
    const r = await registerJob({ jobId: uniq('bound'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', rosterId: member.rosterId, agentId: 'agent-1' });
    const id = r.ok ? r.job.jobId : '';
    // The roster entry it keeps, then the one the request names.
    const kept = await writer.post(S, { jobId: id, cronExpr: '0 7 * * *', workflowId: 'wf.a', agentId: 'agent-2' });
    const named = await writer.post(S, { jobId: id, cronExpr: '0 7 * * *', workflowId: 'wf.a', rosterId: member.rosterId, agentId: 'agent-2' });
    for (const [res, message] of [[kept, /belongs to another agent\. Drop `agentId`/], [named, /is not the agent `rosterId` names\. Drop `agentId`/]] as const) {
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.message).toMatch(message);
      expect(res.body.details?.field).toBe('agentId');
    }
    expect(await getJob(id)).toMatchObject({ cronExpr: '0 9 * * *', agentId: 'agent-1' });
    expect((await writer.post(S, { jobId: id, cronExpr: '0 7 * * *', workflowId: 'wf.a', agentId: 'agent-1' })).status).toBe(201);
  });

  it('the old and the new spelling of one agent id are the same agent', async () => {
    const { tenantId, writer } = await workspace();
    const [legacy, canonical] = ['feature.crm.agents.assistant', 'vendor.openwop-app.crm.agents.assistant'];
    const member = await createRosterEntry({ tenantId, persona: 'Door Speller', agentRef: { agentId: legacy } });
    const job = { cronExpr: '0 7 * * *', workflowId: 'wf.a', agentId: canonical };
    // The member the request names, then the one a replace keeps.
    const named = await writer.post(S, { ...job, rosterId: member.rosterId });
    expect(named.status, JSON.stringify(named.body)).toBe(201);
    const r = await registerJob({ jobId: uniq('spelling'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', rosterId: member.rosterId, agentId: legacy });
    const id = r.ok ? r.job.jobId : '';
    const kept = await writer.post(S, { ...job, jobId: id });
    expect(kept.status, JSON.stringify(kept.body)).toBe(201);
    expect((await getJob(id))?.rosterId).toBe(member.rosterId);
  });

  it('in a shared workspace a sign-in name is nobody\'s proof: only the account id is', async () => {
    const { tenantId } = await workspace();
    const subject = `oidc:${uniq('twin')}`;
    const me = client();
    const login = await me.post('/host/openwop-app/test/login', { subject, email: `${uniq('twin')}@acme.test` });
    const id = login.body.user?.userId ?? '';
    await createMember({ orgId: tenantId, tenantId, displayName: 'editor', subject: id, roles: ['editor'] });
    expect((await me.post(`/host/openwop-app/workspaces/${encodeURIComponent(tenantId)}/switch`)).status).toBe(200);
    const owned = async (ownerUserId: string) => {
      const r = await registerJob({ jobId: uniq('twin'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', ownerUserId });
      return (await me.post(S, { jobId: r.ok ? r.job.jobId : '', cronExpr: '0 7 * * *', workflowId: 'wf.a' })).status;
    };
    expect(await owned(subject), 'the same string may be somebody else here').toBe(403);
    expect(await owned(id)).toBe(201);
  });

  it('an erased helper does not free a schedule whose owner is still here; an erased owner does', async () => {
    const { tenantId, writer, writer2Id } = await workspace();
    const post = async (owner: string, actingUserId: string, erase: string) => {
      const r = await registerJob({ jobId: uniq('part'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', ownerUserId: owner, metadata: { actingUserId } });
      await eraseSubjectSchedules(tenantId, erase);
      return (await writer.post(S, { jobId: r.ok ? r.job.jobId : '', cronExpr: '0 7 * * *', workflowId: 'wf.b' })).status;
    };
    expect(await post(writer2Id, 'user:helper', 'user:helper')).toBe(403);
    expect(await post('user:owner-gone', 'user:owner-gone', 'user:owner-gone')).toBe(201);
  });

  /** Run `first` right after the next request reads `jobId`, so its own write lands
   *  between that request's check and its swap. The read is hooked, not the swap: the
   *  scheduler wraps `jobs.compareAndSwap` on the instance at load (ADR 0803's job-set
   *  token), so a prototype spy on the swap never sees the call. */
  const before = (jobId: string, first: () => Promise<unknown>) => {
    const real = DurableCollection.prototype.get;
    const spy = vi.spyOn(DurableCollection.prototype, 'get').mockImplementation(async function (this: DurableCollection<unknown>, id: string) {
      const row = await real.call(this, id);
      if (id === jobId && row !== null) { spy.mockRestore(); await first(); }
      return row;
    });
    return spy;
  };
  const leftJob = async (tenantId: string, owner: { ownerUserId?: string; rosterId?: string }) => {
    const r = await registerJob({ jobId: uniq('left'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', enabled: false, ...owner, metadata: { actingUserId: 'user:left', disabledReason: 'acting_member_removed' } });
    return r.ok ? r.job.jobId : '';
  };

  it('resuming a removed member\'s schedule may change its workflow in the same request', async () => {
    const { tenantId, writer, writerId } = await workspace();
    const id = await leftJob(tenantId, { ownerUserId: 'user:left' });
    expect((await writer.patch(`${S}/${id}`, { workflowId: 'wf.b' })).status, 'a retarget alone is not a take-over').toBe(403);
    expect((await writer.patch(`${S}/${id}`, { enabled: true, workflowId: 'wf.b' })).status).toBe(200);
    expect(await getJob(id)).toMatchObject({ enabled: true, workflowId: 'wf.b', ownerUserId: writerId, metadata: { actingUserId: writerId } });
  });

  it.each([
    ['a person\'s job', { ownerUserId: 'user:left' }],
    ['a roster job', { rosterId: 'ros-left' }],
  ])('two people take over %s at once: the first one keeps it, whichever names a workflow', async (_what, owner) => {
    const { tenantId, writer, writer2, writer2Id } = await workspace();
    for (const [first, second, runs] of [
      [{ enabled: true, workflowId: 'wf.b' }, { enabled: true }, 'wf.b'],
      [{ enabled: true }, { enabled: true, workflowId: 'wf.b' }, 'wf.a'],
    ] as const) {
      const id = await leftJob(tenantId, owner);
      const spy = before(id, async () => expect((await writer2.patch(`${S}/${id}`, first)).status).toBe(200));
      try {
        const late = await writer.patch(`${S}/${id}`, second);
        expect(late.status, JSON.stringify(late.body)).toBe(409);
      } finally { spy.mockRestore(); }
      expect(await getJob(id), 'one person\'s workflow runs as the other').toMatchObject({ workflowId: runs, metadata: { actingUserId: writer2Id } });
    }
  });

  it('a new workflow is refused when the schedule changed owner after the check', async () => {
    const { tenantId, writer, writer2Id, writerId } = await workspace();
    const row = { jobId: uniq('moved'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a' };
    await registerJob({ ...row, ownerUserId: writerId });
    const spy = before(row.jobId, () => registerJob({ ...row, ownerUserId: writer2Id }));
    try { expect((await writer.patch(`${S}/${row.jobId}`, { workflowId: 'wf.b' })).status).toBe(409); } finally { spy.mockRestore(); }
    expect(await getJob(row.jobId)).toMatchObject({ workflowId: 'wf.a', ownerUserId: writer2Id });
  });

  it('only the owner changes what a person\'s schedule runs; its time, pause and delete stay open to writers', async () => {
    const { tenantId, writer, writer2, writer2Id } = await workspace();
    const r = await registerJob({ jobId: uniq('own'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', ownerUserId: writer2Id });
    const id = r.ok ? r.job.jobId : '';
    const refused = await writer.patch(`${S}/${id}`, { workflowId: 'wf.b', cronExpr: '0 7 * * *' });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.message).toBe('This schedule belongs to someone else. Only they can change what it runs.');
    expect(await getJob(id)).toMatchObject({ workflowId: 'wf.a', cronExpr: '0 9 * * *' });
    expect((await writer.patch(`${S}/${id}`, { workflowId: 'wf.a', cronExpr: '0 7 * * *', enabled: false })).status).toBe(200);
    expect((await writer.patch(`${S}/${id}`, { enabled: true })).status).toBe(200);
    expect((await writer2.patch(`${S}/${id}`, { workflowId: 'wf.b' })).status).toBe(200);
    expect((await getJob(id))?.workflowId).toBe('wf.b');
    expect((await writer.del(`${S}/${id}`)).status).toBe(200);
  });

  it.each([
    ['ownerUserId', (id: string) => ({ ownerUserId: id })],
    ['ownerSubject', (id: string) => ({ ownerSubject: { kind: 'user' as const, id } })],
  ])('a person\'s schedule (%s) is replaced by that person only, and stays theirs', async (_field, ownedBy) => {
    const { tenantId, writer, writer2, writer2Id } = await workspace();
    const r = await registerJob({ jobId: uniq('person'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', ...ownedBy(writer2Id) });
    const id = r.ok ? r.job.jobId : '';
    const taken = await writer.post(S, { jobId: id, cronExpr: '0 7 * * *', workflowId: 'wf.b' });
    expect(taken.status).toBe(403);
    expect(taken.body.message).toBe('This schedule belongs to someone else. Create a new one instead.');
    expect((await getJob(id))?.workflowId).toBe('wf.a');
    expect((await writer2.post(S, { jobId: id, cronExpr: '0 7 * * *', workflowId: 'wf.a' })).status).toBe(201);
    expect(await getJob(id)).toMatchObject({ cronExpr: '0 7 * * *', ...ownedBy(writer2Id) });
  });
});

describe('ADR 0787 D4 — one identity', () => {
  it('a legacy oidc:-spelled personal job is still its owner\'s: listed and editable', async () => {
    const me = client();
    const subject = `oidc:legacy-${uniq('s')}`;
    await me.post('/host/openwop-app/test/login', { subject, email: `${uniq('me')}@acme.test` });
    // A personal job created now tells us the personal tenant.
    const mine = await me.post(S, { owner: 'me', cronExpr: '0 9 * * *', workflowId: 'wf.a' });
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    const personal = mine.body.tenantId;
    if (typeof personal !== 'string') throw new Error(`no tenantId in ${JSON.stringify(mine.body)}`);
    // The row a pre-ADR-0003 session wrote: owned by the PRINCIPAL spelling.
    const legacy = await registerJob({ jobId: uniq('legacy'), tenantId: personal, cronExpr: '0 8 * * *', workflowId: 'wf.old', ownerUserId: subject });
    const legacyId = legacy.ok ? legacy.job.jobId : '';
    const listed = idsOf(await me.get(`${S}?owner=me`));
    expect(listed).toContain(legacyId);
    expect(listed).toContain(idOf(mine));
    expect((await me.patch(`${S}/${legacyId}`, { enabled: false })).status).toBe(200);
    // Refuse-side: another person's principal in the same shape is NOT mine.
    const other = await registerJob({ jobId: uniq('other'), tenantId: personal, cronExpr: '0 8 * * *', workflowId: 'wf.old', ownerUserId: 'oidc:someone-else' });
    const otherId = other.ok ? other.job.jobId : '';
    expect(otherId).not.toBe('');
    expect(idsOf(await me.get(`${S}?owner=me`))).not.toContain(otherId);
  });

  it('a DSAR of user:X disables X\'s oidc:-spelled HOME-tenant job, and never the same string in another tenant', async () => {
    const home = `user:dsar-home-${uniq('h')}`;
    const elsewhere = `org:dsar-else-${uniq('e')}`;
    const principal = `oidc:dsar-${uniq('p')}`;
    const user = await upsertFromPrincipal({ tenantId: home, principalId: principal, source: 'oidc' });
    const mk = async (tenantId: string) => {
      const r = await registerJob({ jobId: uniq('dsar'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.loop', rosterId: 'assistant', metadata: { actingUserId: principal } });
      return r.ok ? r.job.jobId : '';
    };
    const homeJob = await mk(home);
    const otherJob = await mk(elsewhere);
    // Refuse-side FIRST: a DSAR run against ANOTHER tenant must not reach the
    // principal there — outside the home tenant it may be a different person.
    await eraseSubject(elsewhere, user.userId);
    expect((await getJob(otherJob))?.enabled, 'the principal alias must never apply outside its home tenant').toBe(true);
    await eraseSubject(home, user.userId);
    const erased = await getJob(homeJob);
    expect(erased?.enabled, 'the legacy-spelled loop must stop firing as the erased person').toBe(false);
    expect(erased?.metadata?.actingUserId, 'the erasure sentinel (ERASED), as a literal').toBe('[erased]');
    // Refuse-side: principals are not issuer-qualified — in another tenant this
    // string may be somebody else, and erasure must never reach them.
    const untouched = await getJob(otherJob);
    expect(untouched?.enabled).toBe(true);
    expect(untouched?.metadata?.actingUserId).toBe(principal);
  });
});

describe('ADR 0787 D5 — Run now fires what the schedule fires', () => {
  it('carries the job\'s actor and never moves nextFireAt — a pending one-shot is not spent by a click', async () => {
    const { writer, writerId } = await workspace();
    // A ONE-SHOT: the old `markJobFired` recomputed from now, which for a
    // recurring cadence usually lands on the same slot (so a recurring job hides
    // the defect) but for `'once'` DELETES `nextFireAt` — the click spent the
    // scheduled fire.
    const id = idOf(await writer.post(S, { cronExpr: 'once', firstFireAtMs: Date.now() + 3_600_000, workflowId: 'wf.unresolvable' }));
    const before = (await getJob(id))?.nextFireAt;
    const fired = await writer.post(`${S}/${id}/trigger`);
    expect(fired.status).toBe(200);
    // The catalog has no such workflow: the button says why instead of "no workflow".
    expect(fired.body.skipped).toBe('workflow-unresolved');
    const job = await getJob(id);
    expect(job?.nextFireAt, 'a manual fire must not eat the next scheduled slot').toBe(before);
    expect(job?.lastFiredTick).toBe(fired.body.lastFiredTick);
    expect(job?.metadata?.actingUserId).toBe(writerId);
  });
});

describe('ADR 0787 D6 — the door refuses a cadence that cannot fire (400, never 500 or a silent 201)', () => {
  it('POST: an unknown zone, an unparseable cron, a never-firing cron', async () => {
    const { writer } = await workspace();
    const tz = await writer.post(S, { cronExpr: '0 9 * * *', timezone: 'Mars/Olympus_Mons', workflowId: 'wf.a' });
    expect(tz.status).toBe(400);
    expect(tz.body.details?.field).toBe('timezone');
    const cron = await writer.post(S, { cronExpr: 'every tuesday', workflowId: 'wf.a' });
    expect(cron.status).toBe(400);
    expect(cron.body.details?.field).toBe('cronExpr');
    const never = await writer.post(S, { cronExpr: '0 0 30 2 *', workflowId: 'wf.a' });
    expect(never.status).toBe(400);
    expect(never.body.error).toBe('schedule_horizon_exceeded');
    expect(never.body.details?.maxFutureHorizon).toBe('P366D');
    // Positive control: a yearly cadence (dead under the old 30-day cap) is fine.
    expect((await writer.post(S, { cronExpr: '0 9 1 1 *', workflowId: 'wf.a' })).status).toBe(201);
  });

  it('PATCH: a bad zone is a 400, and the row is unchanged', async () => {
    const { writer } = await workspace();
    const id = idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a' }));
    const res = await writer.patch(`${S}/${id}`, { timezone: 'Nowhere/Land' });
    expect(res.status).toBe(400);
    expect((await getJob(id))?.timezone).toBeUndefined();
    const never = await writer.patch(`${S}/${id}`, { cronExpr: '0 0 31 2 *' });
    expect(never.status).toBe(400);
    expect(never.body.error).toBe('schedule_horizon_exceeded');
  });

  it('the horizon refusal names the horizon the host honours', async () => {
    // ADR 0812 P4 — this read `scheduling.maxFutureHorizon` from the v1 builder,
    // which is deleted; the v2 root has no `scheduling` record (ADR 0858 ledger).
    // The refusal is the surface that still states the horizon, so it is
    // asserted there, against a schedule that can never fire inside it.
    const { writer } = await workspace();
    const res = await writer.post(S, { cronExpr: '0 0 31 2 *', workflowId: 'wf.a' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('schedule_horizon_exceeded');
    expect(res.body.details?.maxFutureHorizon).toBe('P366D');
  });
});

describe('ADR 0787 grade-code fixes (SCTCD-2/3/5/8; SCTCD-10 was an adopter feature\'s readiness check)', () => {
  it('SCTCD-2: an explicit-id POST cannot REPLACE a feature-configured job by the other door', async () => {
    const { tenantId, writer } = await workspace();
    const r = await registerJob({ jobId: uniq('feat2'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.feature', configurable: { credentialRef: 'platform:managed' }, inputs: { k: 1 } });
    const id = r.ok ? r.job.jobId : '';
    const res = await writer.post(S, { jobId: id, cronExpr: '0 9 * * *', workflowId: 'wf.mine' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(FEATURE_MANAGED);
    const job = await getJob(id);
    expect(job?.workflowId).toBe('wf.feature');
    expect(job?.configurable).toEqual({ credentialRef: 'platform:managed' });
    // Positive control: an explicit-id upsert of a PLAIN job by a writer still works.
    const plain = idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a' }));
    expect((await writer.post(S, { jobId: plain, cronExpr: '0 10 * * *', workflowId: 'wf.a' })).status).toBe(201);
  });

  it('SCTCD-3: a "personal" tenant that is not personal-shaped (SAML) grants nothing by ownership', async () => {
    const { tenantId } = await workspace();
    // Membership first, then a login WITHOUT `sharedWorkspace`: the seam sets
    // personalTenant = the shared tenant — the exact shape a SAML session has
    // (one host-global tenant for every SAML user, USERS-19).
    const subject = `oidc:${uniq('saml')}`;
    const id = userIdFor(tenantId, subject);
    await createMember({ orgId: tenantId, tenantId, displayName: 'S', subject: id, roles: ['viewer'] });
    const saml = client();
    await saml.post('/host/openwop-app/test/login', { subject, tenantId, displayName: 'S' });
    const r = await registerJob({ jobId: uniq('mine'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', ownerUserId: id });
    const jobId = r.ok ? r.job.jobId : '';
    expect((await saml.get(S)).status).toBe(200);
    expectForbidden(await saml.patch(`${S}/${jobId}`, { enabled: false }));
    expectForbidden(await saml.del(`${S}/${jobId}`));
    expectForbidden(await saml.post(S, { owner: 'me', cronExpr: '0 9 * * *', workflowId: 'wf.a' }));
  });

  it('SCTCD-5 / D5: Run now spends the autonomous budget unless a human fires their OWN job with their OWN credentials', async () => {
    const { tenantId, writer, writerId, writer2 } = await workspace();
    const prev = process.env.OPENWOP_AUTONOMOUS_RUN_LIMIT;
    // One autonomous run per window (0 means unlimited).
    process.env.OPENWOP_AUTONOMOUS_RUN_LIMIT = '1';
    try {
      const own = idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.unresolvable' }));
      // The actor, own credentials: not the budget (the workflow simply does not resolve).
      expect((await writer.post(`${S}/${own}/trigger`)).body.skipped).toBe('workflow-unresolved');
      // The actor, again: still never the budget, however often.
      expect((await writer.post(`${S}/${own}/trigger`)).body.skipped).toBe('workflow-unresolved');
      // A colleague firing it spends the budget: the first passes, the second is refused.
      expect((await writer2.post(`${S}/${own}/trigger`)).body.skipped).toBe('workflow-unresolved');
      expect((await writer2.post(`${S}/${own}/trigger`)).body.skipped).toBe('budget');
      // The actor firing a job that carries a platform credential: the budget.
      const r = await registerJob({ jobId: uniq('cfg'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.unresolvable', configurable: { credentialRef: 'platform:managed' }, metadata: { actingUserId: writerId } });
      expect((await writer.post(`${S}/${r.ok ? r.job.jobId : ''}/trigger`)).body.skipped).toBe('budget');
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_AUTONOMOUS_RUN_LIMIT;
      else process.env.OPENWOP_AUTONOMOUS_RUN_LIMIT = prev;
    }
  });

  it('SCTCD-8: the legacy alias is the user\'s OWN principal, at home only, and never for a principal key', async () => {
    const home = `user:pin-${uniq('h')}`;
    const principal = `oidc:pin-${uniq('p')}`;
    const user = await upsertFromPrincipal({ tenantId: home, principalId: principal, source: 'oidc' });
    expect(await legacyPrincipalOf(home, user.userId)).toEqual({ principalId: principal });
    expect(await legacyPrincipalOf(`org:other-${uniq('o')}`, user.userId)).toBeNull();
    expect(await legacyPrincipalOf(home, principal), 'a principal key is never searched BY string').toBeNull();
  });

  it('refuse-side (ce): a principal claimed by TWO User rows in the tenant is not aliased; the rows are left alone', async () => {
    const home = `user:dup-${uniq('h')}`;
    const principal = `scim:dup-${uniq('p')}`;
    const erased = await upsertFromPrincipal({ tenantId: home, principalId: principal, source: 'oidc' });
    // A legacy randomUUID-era row (keyed by an unrelated id) claiming the SAME
    // principal — possibly another person. Written raw: no current API mints one.
    await new DurableCollection<User>('users:user', (u) => u.userId).put({ ...erased, userId: `user:legacy-${uniq('uuid')}`, displayName: 'Other' });
    expect(await legacyPrincipalOf(home, erased.userId)).toEqual({ ambiguous: true, principalId: principal });
    const r = await registerJob({ jobId: uniq('dup'), tenantId: home, cronExpr: '0 9 * * *', workflowId: 'wf.loop', rosterId: 'assistant', metadata: { actingUserId: principal } });
    const id = r.ok ? r.job.jobId : '';
    await eraseSubject(home, erased.userId);
    const job = await getJob(id);
    expect(job?.enabled, 'an ambiguous principal must not be erased as this user').toBe(true);
    expect(job?.metadata?.actingUserId).toBe(principal);
  });
});

/**
 * The note of 2026-12-26: a workflow runs with the limits of whoever last changed it.
 *
 * The probe step asks for what an admin holds and an editor's key does not
 * (`host:members:manage`), by the two roads a real step uses: the run's actor
 * (`assertOrgScope`) and the run's subject (`assertRunScopeOrg`, the floor under the
 * knowledge base and media). It records the answers; nothing is mocked between the
 * route, the scheduler and the step.
 */
describe('ADR 0787 note 2026-12-26 — a workflow runs with the limits of whoever last changed it', () => {
  interface Seen { runId: string; actor: string | undefined; asActor: boolean; asSubject: boolean; union: boolean }
  const seen: Seen[] = [];
  const NEED = 'host:members:manage' as const;
  const holds = async (p: Promise<unknown>): Promise<boolean> => p.then(() => true, () => false);

  beforeAll(() => {
    getNodeRegistry().register({
      typeId: 'test.asks-for-admin',
      version: '1.0.0',
      async execute(ctx) {
        const scope = { tenantId: ctx.tenantId, actingUserId: ctx.actingUserId, orgScopeSubject: ctx.orgScopeSubject };
        seen.push({
          runId: ctx.runId,
          actor: ctx.actingUserId,
          asActor: ctx.actingUserId !== undefined && await holds(assertOrgScope(ctx.tenantId, ctx.actingUserId, ctx.tenantId, NEED)),
          asSubject: await holds(assertRunScopeOrg(scope, ctx.tenantId, NEED)),
          union: ctx.actingUserId !== undefined && (await resolveTenantLevelScopes(ctx.tenantId, ctx.actingUserId)).scopes.includes(NEED),
        });
        return { status: 'success', outputs: {} };
      },
    });
  });

  const def = (workflowId: string, step: string): Record<string, unknown> => ({
    workflowId, metadata: { name: step }, edges: [], nodes: [{ nodeId: 'a', typeId: 'test.asks-for-admin', name: step }],
  });
  const W = '/host/openwop-app/workflows';

  function keyClient(token: string): Client {
    const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as DoorBody };
    };
    return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p) };
  }

  /** An admin's workflow with their schedule on it, and an editor's key. */
  async function scene() {
    const ws = await workspace();
    const workflowId = uniq('limits');
    expect((await ws.writer.post(W, def(workflowId, 'first'))).status).toBe(201);
    const jobId = idOf(await ws.writer.post(S, { cronExpr: '0 9 * * *', workflowId }));
    const { key, token } = await issueApiKey({ tenantId: ws.tenantId, name: 'k', createdBy: ws.writer2Id, scopes: ['workspace:read', 'workspace:write', 'runs:create', 'runs:read'] });
    return { ...ws, workflowId, jobId, keyId: key.keyId, subject: `apikey:${key.keyId}`, key: keyClient(token) };
  }

  /** The probe's answer for one run, once the run has ended. */
  async function answerOf(answered: string | undefined): Promise<Seen> {
    if (!answered) throw new Error('no run started');
    const runId = answered.slice(answered.lastIndexOf('/') + 1); // `/runs` answers `<tenant>/<id>`
    for (let i = 0; i < 400; i++) {
      const status = (await deps.storage.getRun(runId))?.status;
      if (status === 'completed' || status === 'failed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const hit = seen.find((x) => x.runId === runId);
    if (!hit) throw new Error(`run ${runId} never reached the step: ${JSON.stringify(await deps.storage.getRun(runId))}`);
    return hit;
  }
  const runNow = async (c: Client, jobId: string): Promise<Seen> => {
    const r = await c.post(`${S}/${jobId}/trigger`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return answerOf(r.body.runId);
  };
  /** Let the schedule's own time come, through the daemon's pass. */
  async function atItsTime(jobId: string): Promise<Seen> {
    const at = (await getJob(jobId))?.nextFireAt;
    if (at === undefined) throw new Error('the job is not armed');
    await processDueSchedules(deps, at + 1);
    return answerOf((await getJob(jobId))?.lastRunId);
  }
  const FULL = { asActor: true, asSubject: true, union: true };
  const LIMITED = { asActor: false, asSubject: false, union: false };

  it('a key changes the workflow: its limits hold for the owner\'s Run now, the key\'s Run now and the scheduled time', async () => {
    const { writer, writerId, jobId, workflowId, key, subject } = await scene();
    expect(await runNow(writer, jobId), 'before the change: the owner\'s own rights').toMatchObject({ ...FULL, actor: writerId });
    expect((await key.post(W, def(workflowId, 'second'))).status).toBe(201);
    expect(await runNow(writer, jobId)).toMatchObject({ ...LIMITED, actor: subject });
    expect(await runNow(key, jobId)).toMatchObject({ ...LIMITED, actor: subject });
    expect(await atItsTime(jobId)).toMatchObject({ ...LIMITED, actor: subject });
  });

  it('a person changes the workflow: the schedule runs as its owner, as before', async () => {
    const { writer2, writer, writerId, jobId, workflowId } = await scene();
    expect((await writer2.post(W, def(workflowId, 'second'))).status).toBe(201);
    expect(await runNow(writer, jobId)).toMatchObject({ ...FULL, actor: writerId });
    expect(await runNow(writer2, jobId)).toMatchObject({ ...FULL, actor: writerId });
    expect(await atItsTime(jobId)).toMatchObject({ ...FULL, actor: writerId });
  });

  it('Run now by a key carries that key\'s limits on a workflow only people wrote; the schedule itself does not', async () => {
    const { key, subject, writerId, jobId } = await scene();
    expect(await runNow(key, jobId)).toMatchObject({ ...LIMITED, actor: subject });
    expect(await atItsTime(jobId)).toMatchObject({ ...FULL, actor: writerId });
  });

  it('a host event: the workflow\'s last writer, or the key that made the binding, binds the run', async () => {
    const { tenantId, writer, writer2, key, subject, workflowId } = await scene();
    const lastRun = async (type: string): Promise<Seen> => {
      const before = seen.length;
      await emitHostEvent({ type, tenantId, payload: {} });
      for (let i = 0; i < 400 && seen.length === before; i++) await new Promise((r) => setTimeout(r, 10));
      expect(seen.length, 'the event started one run').toBe(before + 1);
      return seen[before]!;
    };
    const bind = async (c: Client, eventType: string): Promise<void> => {
      const r = await c.post('/host/openwop-app/host-events/bindings', { eventType, workflowId });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    };
    const byPerson = `host.limits.${uniq('person')}`;
    const byKey = `host.limits.${uniq('key')}`;
    await bind(writer, byPerson);
    await bind(key, byKey);
    // The binding's own author is an admin: the subject floor passes, and there is no actor.
    expect(await lastRun(byPerson)).toMatchObject({ actor: undefined, asSubject: true });
    expect(await lastRun(byKey), 'armed by a key').toMatchObject({ ...LIMITED, actor: subject });
    expect((await key.post(W, def(workflowId, 'second'))).status).toBe(201);
    expect(await lastRun(byPerson), 'changed by a key').toMatchObject({ ...LIMITED, actor: subject });
    expect((await writer2.post(W, def(workflowId, 'third'))).status).toBe(201);
    expect(await lastRun(byPerson), 'changed by a person since').toMatchObject({ actor: undefined, asSubject: true });
  });

  it('the limits only narrow: a starter with fewer rights than the key gains none', async () => {
    const { tenantId, writerId, viewerId, workflowId, writer } = await scene();
    const wide = await issueApiKey({ tenantId, name: 'wide', createdBy: writerId, scopes: ['*'] });
    expect((await keyClient(wide.token).post(W, def(workflowId, 'second'))).status).toBe(201);
    const jobId = idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId }));
    expect(await runNow(writer, jobId), 'control: the key holds it and so does the owner').toMatchObject(FULL);
    const r = await registerJob({ jobId: uniq('viewer'), tenantId, cronExpr: '0 9 * * *', workflowId, metadata: { actingUserId: viewerId } });
    if (!r.ok) throw new Error('job not registered');
    expect(await atItsTime(r.job.jobId)).toMatchObject(LIMITED);
  });

  it('nobody behind a limited run approves what it asks for: not its owner, not the key\'s issuer', async () => {
    const { writerId, writer2Id, viewerId, tenantId, jobId, workflowId, key, subject } = await scene();
    expect((await key.post(W, def(workflowId, 'second'))).status).toBe(201);
    const { runId, actor } = await atItsTime(jobId);
    expect(actor, 'it acts as the key').toBe(subject);
    const run = await deps.storage.getRun(runId);
    if (!run) throw new Error('no run');
    const asked = async (userId: string): Promise<boolean> => isAutonomyRequester({ tenantId, metadata: run.metadata }, [asDecider(userId)]);
    expect(await asked(writerId), 'the person it runs for').toBe(true);
    expect(await asked(writer2Id), 'who issued the key').toBe(true);
    expect(await asked(viewerId), 'control: somebody else').toBe(false);
  });

  // Sabotage: leave the keys out of `runCausesOf`, or the causes out of either gate.
  it('a run that a second key starts counts that key\'s issuer as asking for it too', async () => {
    const { tenantId, writer2Id, workflowId, key, subject, member } = await scene();
    expect((await key.post(W, def(workflowId, 'second'))).status).toBe(201);
    const starter = await member('admin');
    const other = await member('admin');
    const second = await issueApiKey({ tenantId, name: 'starter', createdBy: starter.id, scopes: ['workspace:read', 'workspace:write', 'runs:create', 'runs:read'] });
    const started = await keyClient(second.token).post('/runs', { workflowId });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(await answerOf(started.body.runId), 'it acts as the key that wrote the workflow').toMatchObject({ actor: subject });
    const metadata = (await deps.storage.getRun(started.body.runId!.split('/').pop()!))?.metadata;
    const asked = async (userId: string): Promise<boolean> => isAutonomyRequester({ tenantId, metadata }, [asDecider(userId)]);
    expect([await asked(writer2Id), await asked(starter.id), await asked(other.id)]).toEqual([true, true, false]);
    const row = await withRunLimits(metadata, () => createCompensationApproval({
      tenantId, runId: 'r', workflowId, compensationId: uniq('c'), compensationNodeTypeId: 'core.noop', proposal: 'Undo it',
    }));
    await expect(assertApprovalEligibility(tenantId, asDecider(starter.id), row)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(assertApprovalEligibility(tenantId, asDecider(other.id), row)).resolves.toBeUndefined();
  });

  it('a fork, and a run started by a run, keep the limits; a revoked key\'s workflow is refused everything', async () => {
    const { tenantId, writer, writerId, jobId, workflowId, key, keyId, subject } = await scene();
    expect((await key.post(W, def(workflowId, 'second'))).status).toBe(201);
    const { runId } = await runNow(writer, jobId);
    // The fork keeps what the run carried, also once a person has changed the workflow.
    expect((await writer.post(W, def(workflowId, 'third'))).status).toBe(201);
    for (const mode of ['replay', 'branch'] as const) {
      const forked = await writer.post(`/runs/${tenantId}~2F${runId}:fork`, { mode, fromSeq: 0 });
      expect(forked.status, JSON.stringify(forked.body)).toBe(201);
      expect(await answerOf(forked.body.runId), mode).toMatchObject({ ...LIMITED, actor: subject });
      expect(runLimitsOf((await deps.storage.getRun(forked.body.runId!.split('/').pop()!))?.metadata)).toEqual({ keys: [subject], people: [writerId] });
    }
    // …and when only the start was the key's: nothing but the run itself records that.
    const mine = uniq('mine');
    expect((await writer.post(W, def(mine, 'by a person'))).status).toBe(201);
    const started = await runNow(key, idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId: mine })));
    expect(started).toMatchObject({ ...LIMITED, actor: subject });
    const copy = await writer.post(`/runs/${tenantId}~2F${started.runId}:fork`, { mode: 'replay', fromSeq: 0 });
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    expect(await answerOf(copy.body.runId), 'the owner forks a run a key started').toMatchObject({ ...LIMITED, actor: subject });
    // A step of the limited run starts a workflow only people wrote.
    const parentId = uniq('parent');
    const childId = uniq('child');
    expect((await writer.post(W, def(childId, 'child'))).status).toBe(201);
    expect((await key.post(W, { workflowId: parentId, metadata: { name: 'p' }, edges: [], nodes: [{ nodeId: 'a', typeId: 'core.subWorkflow', config: { workflowId: childId } }] })).status).toBe(201);
    const before = seen.length;
    const parentRun = await startWorkflowRun(deps, { tenantId, workflowId: parentId, orgScopeSubject: writerId });
    expect(parentRun).toBeTruthy();
    for (let i = 0; i < 400 && seen.length === before; i++) await new Promise((r) => setTimeout(r, 10));
    expect(seen[before]).toMatchObject({ ...LIMITED, actor: subject });

    expect((await key.post(W, def(workflowId, 'fourth'))).status).toBe(201);
    await revokeApiKey(tenantId, keyId, { callerSubject: 'x', isAdmin: true });
    expect(await runNow(writer, jobId)).toMatchObject(LIMITED);
  });

  it('a save that changes nothing leaves the limits; a person\'s change lifts them; a caller cannot set them', async () => {
    const { writer, writer2, writerId, jobId, workflowId, key, subject } = await scene();
    expect((await key.post(W, def(workflowId, 'second'))).status).toBe(201);
    expect((await writer2.post(W, def(workflowId, 'second'))).status).toBe(201);
    expect(await runNow(writer, jobId), 'the same content, saved again').toMatchObject({ ...LIMITED, actor: subject });
    // A key cannot save its change as somebody else's, nor name its own limits on a run.
    const posing = { ...def(workflowId, 'third'), metadata: { name: 'third', lifecycle: { writtenByKey: 'apikey:dk:other' } } };
    expect((await key.post(W, posing)).status).toBe(201);
    expect(await runNow(writer, jobId)).toMatchObject({ ...LIMITED, actor: subject });
    const own = await key.post('/runs', { workflowId, metadata: { 'openwop-app.runLimits': { keys: ['apikey:dk:other'], people: [] } } });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(await answerOf(own.body.runId)).toMatchObject({ ...LIMITED, actor: subject });

    expect((await writer2.post(W, def(workflowId, 'fourth'))).status).toBe(201);
    expect(await runNow(writer, jobId)).toMatchObject({ ...FULL, actor: writerId });
  });

  it('a published version keeps its own writer: a key\'s draft does not limit it, a key\'s publish does', async () => {
    const { tenantId, writer, writerId, jobId, workflowId, key, subject } = await scene();
    await runNow(writer, jobId); // promote asks for one completed run
    expect((await writer.post(`${W}/${workflowId}/promote`)).status).toBe(200);
    expect((await key.post(W, def(workflowId, 'a draft'))).status).toBe(201);
    expect(await runNow(writer, jobId), 'the schedule still runs the published version').toMatchObject({ ...FULL, actor: writerId });
    const draft = await startWorkflowRun(deps, { tenantId, workflowId, launch: 'draft', metadata: {} });
    expect(await answerOf(draft ?? undefined)).toMatchObject({ ...LIMITED, actor: subject });
    expect((await key.post(`${W}/${workflowId}/promote`)).status).toBe(200);
    expect(await runNow(writer, jobId)).toMatchObject({ ...LIMITED, actor: subject });
    // …and still so once the head has moved on and the published version is read from history.
    expect((await writer.post(W, def(workflowId, 'another draft'))).status).toBe(201);
    expect(await runNow(writer, jobId)).toMatchObject({ ...LIMITED, actor: subject });
  });

  it('every road that writes a definition names the key: restore, publish, template copy, live room, AI author', async () => {
    const { tenantId, writer, workflowId, key, subject } = await scene();
    const writerKey = async (id: string): Promise<string | undefined> => {
      const head = (await readRegisteredWorkflowFresh(id)).def;
      if (!head) throw new Error(`${id} is not stored`);
      expect(definitionWriterKey((await getRegisteredWorkflowAsync(id))!), 'the cache agrees with storage').toBe(definitionWriterKey(head));
      return definitionWriterKey(head);
    };
    const save = async (c: Client, step: string): Promise<string> => {
      const r = await c.post(W, def(workflowId, step)) as unknown as { status: number; body: { revision: string } };
      expect(r.status).toBe(201);
      return r.body.revision;
    };
    const first = await save(writer, 'older');
    await save(writer, 'newer');
    expect(await writerKey(workflowId)).toBeUndefined();

    expect((await key.post(`${W}/${workflowId}/rollback`, { revisionHash: first })).status).toBe(200);
    expect(await writerKey(workflowId), 'restore').toBe(subject);
    expect(definitionWriterKey((await getRevision(workflowId, first))!.definition), 'the stored version agrees').toBe(subject);

    await save(writer, 'back to a person');
    const own = await key.post('/runs', { workflowId });
    await answerOf(own.body.runId); // a completed run, for promote
    expect((await key.post(`${W}/${workflowId}/promote`)).status).toBe(200);
    expect(await writerKey(workflowId), 'publish').toBe(subject);
    expect((await writer.post(`${W}/${workflowId}/archive`)).status).toBe(200);
    expect(await writerKey(workflowId), 'archiving is not a change of content').toBe(subject);

    const copy = await key.post(`${W}/from-chain`, { chainId: 'tutorial.connect-your-ai' }) as unknown as { status: number; body: { workflowId: string; subChainWorkflowIds?: string[] } };
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    expect(await writerKey(copy.body.workflowId), 'template copy').toBe(subject);
    expect(await writerKey(copy.body.subChainWorkflowIds![0]!), 'a shared child holds the template\'s own content').toBeUndefined();

    await save(writer, 'before the room');
    await recordRoomKey(tenantId, workflowId, subject);
    expect(await writerKey(workflowId), 'live room').toBe(subject);

    const authoredId = uniq('authored');
    const authored: WorkflowDefinition = { workflowId: authoredId, nodes: [{ nodeId: 'a', typeId: 'core.noop' }], edges: [] };
    await persistAuthoredWorkflow(authored, { tenantId, writer: writerOfScope({ actingUserId: subject }) });
    expect(await writerKey(authoredId), 'AI author, asked by a key').toBe(subject);
  });

  /** An admin's key without limits of its own wrote the workflow; a viewer is behind the run. */
  async function wideKeyScene(node: { typeId: string; config?: Record<string, unknown> }) {
    const base = await scene();
    const wide = await issueApiKey({ tenantId: base.tenantId, name: 'wide', createdBy: base.writerId, scopes: ['*'] });
    const workflowId = uniq('wide');
    const wideKey = keyClient(wide.token);
    expect((await wideKey.post(W, { workflowId, metadata: { name: 'w' }, edges: [], nodes: [{ nodeId: 'a', ...node }] })).status).toBe(201);
    return { ...base, workflowId, wideKey, wideSubject: `apikey:${wide.key.keyId}` };
  }

  it('a run a step starts keeps the people too, and they cannot approve what it asks for', async () => {
    getNodeRegistry().register({
      typeId: 'test.starts-a-run',
      version: '1.0.0',
      async execute(ctx) {
        await startWorkflowRun(deps, { tenantId: ctx.tenantId, workflowId: String(ctx.config?.workflowId), ...(ctx.actingUserId ? { metadata: { actingUserId: ctx.actingUserId } } : {}) });
        return { status: 'success', outputs: {} };
      },
    });
    const child = uniq('child');
    const { tenantId, workflowId, writer, writerId, viewerId, wideSubject } = await wideKeyScene({ typeId: 'test.starts-a-run', config: { workflowId: child } });
    expect((await writer.post(W, def(child, 'by a person'))).status).toBe(201);
    for (const [person, want] of [[writerId, FULL], [viewerId, LIMITED]] as const) {
      const before = seen.length;
      await startWorkflowRun(deps, { tenantId, workflowId, metadata: { actingUserId: person } });
      for (let i = 0; i < 400 && seen.length === before; i++) await new Promise((r) => setTimeout(r, 10));
      expect(seen[before], person === writerId ? 'control: key and person both hold it' : 'the viewer still narrows').toMatchObject({ ...want, actor: wideSubject });
      const run = await deps.storage.getRun(seen[before]!.runId);
      expect(runLimitsOf(run?.metadata)).toEqual({ keys: [wideSubject], people: [person] });
      expect(await isAutonomyRequester({ tenantId, metadata: run?.metadata ?? {} }, [asDecider(person)])).toBe(true);
    }
  });

  it('a schedule a step sets up fires with the same limits, and keeps them until somebody else answers for it', async () => {
    getNodeRegistry().register({
      typeId: 'test.sets-up-a-schedule',
      version: '1.0.0',
      async execute(ctx) {
        await registerJob({
          jobId: String(ctx.config?.jobId), tenantId: ctx.tenantId, cronExpr: '0 9 * * *', workflowId: String(ctx.config?.workflowId),
          ...(ctx.actingUserId ? { metadata: { actingUserId: ctx.actingUserId } } : {}),
        });
        return { status: 'success', outputs: {} };
      },
    });
    for (const role of ['admin', 'viewer'] as const) {
      const jobId = uniq('later');
      const later = uniq('later-flow');
      const { tenantId, workflowId, writer, writerId, viewerId, wideSubject } = await wideKeyScene({ typeId: 'test.sets-up-a-schedule', config: { jobId, workflowId: later } });
      expect((await writer.post(W, def(later, 'by a person'))).status).toBe(201);
      const person = role === 'admin' ? writerId : viewerId;
      const limits = { keys: [wideSubject], people: [person] };
      await startWorkflowRun(deps, { tenantId, workflowId, metadata: { actingUserId: person } });
      for (let i = 0; i < 400 && !(await getJob(jobId)); i++) await new Promise((r) => setTimeout(r, 10));
      const fired = await atItsTime(jobId);
      expect(fired, role === 'admin' ? 'control: key and person both hold it' : 'the viewer still narrows').toMatchObject({ ...(role === 'admin' ? FULL : LIMITED), actor: wideSubject });
      expect(runLimitsOf((await deps.storage.getRun(fired.runId))?.metadata)).toEqual(limits);
      if (role === 'admin') continue;

      // Its feature saves it again as the same actor; a person renames it.
      await registerJob({ jobId, tenantId, cronExpr: '0 10 * * *', workflowId: later, metadata: { actingUserId: wideSubject } });
      await updateJob(jobId, { mergeMetadata: { label: 'renamed' } });
      expect((await getJob(jobId))?.runLimits).toEqual(limits);
      // A new actor answers for it from here on.
      await updateJob(jobId, { workflowId: later, actingUserId: writerId });
      expect((await getJob(jobId))?.runLimits).toBeUndefined();
      expect(await atItsTime(jobId)).toMatchObject({ ...FULL, actor: writerId });
      // An erased person's schedule stops, and no longer names them.
      const erasedId = uniq('erased');
      await withRunLimits({ [RUN_LIMITS_METADATA_KEY]: limits }, () => registerJob({ jobId: erasedId, tenantId, cronExpr: '0 9 * * *', workflowId: later, metadata: { actingUserId: wideSubject } }));
      expect(JSON.stringify(await exportSubjectSchedules(tenantId, person))).toContain(erasedId);
      await eraseSubjectSchedules(tenantId, person);
      const erased = await getJob(erasedId);
      expect(erased?.enabled).toBe(false);
      expect(JSON.stringify(erased)).not.toContain(person);
      await expect(updateJob(erasedId, { enabled: true })).rejects.toThrow();
    }
  });

  it('work a limited run puts on a board starts with the same limits', async () => {
    const { tenantId, writer, writerId, viewerId, wideSubject } = await wideKeyScene({ typeId: 'core.noop' });
    const later = uniq('board-flow');
    expect((await writer.post(W, def(later, 'by a person'))).status).toBe(201);
    const board = await createBoard({ tenantId, name: 'Board' });
    for (const [person, want] of [[writerId, FULL], [viewerId, LIMITED]] as const) {
      const limits = { keys: [wideSubject], people: [person] };
      const source = uniq('plan');
      const { workItems } = await withRunLimits({ [RUN_LIMITS_METADATA_KEY]: limits }, () => applyBoardCommand({
        type: 'work-items.materialize', tenantId, boardId: board.id, requestedBy: wideSubject,
        scope: { kind: 'canvas.generic' }, source: { kind: 'feature.generic.plan', id: source, revision: '1' }, idempotencyKey: source,
        items: [{ key: 'a', title: 'A', columnId: 'todo', workflowId: later, execution: { mode: 'auto', maxAttempts: 1 } }],
      }));
      expect(await sweepKanbanWorkItemOutbox(deps, 'worker', Date.now() + 1_000)).toBe(1);
      const runId = (await getWorkItem(workItems[0]!.workItemId))?.execution.runId;
      expect(await answerOf(runId), person === writerId ? 'control: key and person both hold it' : 'the viewer still narrows').toMatchObject({ ...want, actor: wideSubject });
      expect(runLimitsOf((await deps.storage.getRun(runId!))?.metadata)).toEqual(limits);
    }
  });

  it('whoever is behind a limited run cannot approve what it asks for, on any review it can file', async () => {
    const { tenantId, writer, writerId, member } = await workspace();
    const issuer = await member('admin');
    const other = await member('admin');
    for (const id of ['cms-approval-gate', 'cms-site-releases', 'email', 'email-approval-gate', 'funnels']) {
      const d = getToggleDefault(id);
      if (!d) throw new Error(`no toggle ${id}`);
      await saveConfig({ ...d, status: 'on' }, 'test');
    }
    const { key } = await issueApiKey({ tenantId, name: 'wide', createdBy: issuer.id, scopes: ['*'] });
    const subject = `apikey:${key.keyId}`;
    const orgId = tenantId;
    const scope = { tenantId, actingUserId: subject, runId: uniq('run') };
    const page = async (): Promise<string> => (await createPage({ tenantId, orgId, title: uniq('Page'), createdBy: 'seed', sections: [{ type: 'hero', data: { heading: 'Hi' } }] })).pageId;
    await setEmailSender(tenantId, orgId, { senderAddress: 'news@acme.test', postalAddress: 'Acme Ltd, 1 Test Street, Testville, TS 00001' }, 'seed');
    const template = await createTemplate({ tenantId, orgId, name: 'N', subject: 'S', body: 'B', createdBy: 'seed' });

    const files: Record<string, () => Promise<unknown>> = {
      page: async () => buildCmsSurface(scope).submitPage!({ orgId, pageId: await page() }),
      release: async () => {
        const cms = buildCmsSurface(scope);
        const r = (await cms.createRelease!({ orgId, name: 'Spring' })) as { releaseId: string };
        await cms.addToRelease!({ orgId, releaseId: r.releaseId, pageId: await page() });
        return cms.submitRelease!({ orgId, releaseId: r.releaseId });
      },
      email: async () => {
        const c = await createCampaign({ tenantId, orgId, templateId: template.templateId, createdBy: 'seed' });
        return buildEmailSurface(scope).submitForReview!({ orgId, campaignId: c.campaignId });
      },
      funnel: async () => {
        const pageId = await page();
        await transitionPage(tenantId, orgId, pageId, 'publish', 'seed');
        const f = await createFunnel({ tenantId, orgId, createdBy: 'seed', name: uniq('Funnel'), steps: [{ kind: 'landing', pageId }] });
        return buildFunnelsSurface(scope).requestPublish!({ orgId, funnelId: f.funnelId });
      },
    };
    for (const [lane, file] of Object.entries(files)) {
      const before = new Set((await listApprovals(tenantId, 'pending')).map((a) => a.approvalId));
      await withRunLimits({ [RUN_LIMITS_METADATA_KEY]: { keys: [subject], people: [writerId] } }, file);
      const mine = (await listApprovals(tenantId, 'pending')).filter((a) => !before.has(a.approvalId));
      expect(mine, lane).toHaveLength(1);
      expect(mine[0]!.submitterCauses, lane).toContain(writerId);
      const claim = `/host/openwop-app/approvals/${mine[0]!.approvalId}/claim`;
      const seenHash = mine[0]!.emailSend ? { expectedContentHash: mine[0]!.emailSend.reviewHash } : {};
      for (const [who, c] of [['the person behind the run', writer], ['the key\'s issuer', issuer.c]] as const) {
        const r = await c.post(claim, seenHash);
        expect(r.status, `${lane}: ${who} ${JSON.stringify(r.body)}`).toBe(403);
        expect(JSON.stringify(r.body), `${lane}: ${who}`).toMatch(/separation-of-duties|self_approval/);
      }
      const ok = await other.c.post(claim, seenHash);
      expect(ok.status, `${lane}: somebody else ${JSON.stringify(ok.body)}`).toBeLessThan(300);
    }
  });

  it('every new request for approval names the people behind its run, and erasure and export follow', async () => {
    const src = readFileSync(fileURLToPath(new URL('../src/host/approvalService.ts', import.meta.url)), 'utf8');
    // A new row is a row a creator builds: each is stored through `asked`.
    const creators = src.split(/\n(?=export async function |async function |function )/).filter((f) => /: PendingApproval = \{\n\s+approvalId/.test(f));
    expect(creators.length).toBeGreaterThan(20);
    for (const f of creators) expect(f, f.split('\n')[0]).toContain('asked(approval)');
    expect(src).not.toMatch(/approvals\.(putIfAbsent\(|compareAndSwap\(null, )approval\b/);

    // A kind whose own erasure map does not know the field.
    const { tenantId, writerId, writer2Id } = await workspace();
    const { key } = await issueApiKey({ tenantId, name: 'k', createdBy: writer2Id, scopes: ['workspace:read'] });
    const subject = `apikey:${key.keyId}`;
    const row = await withRunLimits({ [RUN_LIMITS_METADATA_KEY]: { keys: [subject], people: [writerId] } }, () => createCompensationApproval({
      tenantId, runId: 'r', workflowId: 'w', compensationId: 'c', compensationNodeTypeId: 'core.noop', proposal: 'Undo it',
    }));
    await expect(assertApprovalEligibility(tenantId, asDecider(writerId), row), 'the person whose run had the effect').rejects.toMatchObject({ httpStatus: 403 });
    await expect(assertApprovalEligibility(tenantId, asDecider('user:somebody-else'), row)).resolves.toBeUndefined();
    expect(JSON.stringify(await exportApprovalSubject(tenantId, writerId))).toContain(row.approvalId);
    expect(await applyApprovalRedactorsForSubject(tenantId, writerId)).toBe(1);
    expect((await getApproval(row.approvalId))?.submitterCauses).toEqual(['[erased]', subject]);
    expect(JSON.stringify(await exportApprovalSubject(tenantId, writerId))).not.toContain(row.approvalId);
  });

  it('a conversation\'s turn has the run\'s limits, though a request carries it', async () => {
    const { tenantId, workflowId, writerId, viewerId, wideSubject } = await wideKeyScene({ typeId: 'core.conversationGate', config: { prompt: 'x' } });
    let answer: Promise<boolean> | undefined;
    registerExchangeObserver({
      id: 'test.adr0787',
      afterExchange: ({ run }) => { answer = resolveTenantLevelScopes(tenantId, String(run.metadata?.actingUserId)).then((r) => r.scopes.includes(NEED)); },
    });
    const turnOf = async (person: string): Promise<boolean> => {
      const runId = await startWorkflowRun(deps, { tenantId, workflowId, inputs: { provider: 'mock', model: 'mock-1' }, metadata: { actingUserId: person } });
      if (!runId) throw new Error('no run started');
      for (let i = 0; i < 400 && (await deps.storage.listOpenInterrupts(runId)).length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const [gate] = await deps.storage.listOpenInterrupts(runId);
      if (!gate) throw new Error('the gate never opened');
      expect((await deps.storage.getRun(runId))?.metadata?.actingUserId).toBe(wideSubject);
      answer = undefined;
      await handleConversationResolve(deps.storage, gate, { operation: 'exchange', turn: { content: 'hi' } }, async () => undefined, { callerPrincipal: person, callerUserId: person });
      if (!answer) throw new Error('the turn reached no observer');
      return answer;
    };
    expect(await turnOf(writerId), 'control: key and person both hold it').toBe(true);
    expect(await turnOf(viewerId), 'the viewer still narrows').toBe(false);
  });

  it('a live room\'s save keeps the key another instance recorded', async () => {
    const { tenantId, writer, workflowId, subject } = await scene();
    const roomId = workflowRoomId(workflowId);
    // A person's room, on this instance.
    const ws = Object.assign(new EventEmitter(), { send: () => undefined, close: () => undefined });
    await joinCollabRoom(ws as unknown as Parameters<typeof joinCollabRoom>[0], roomId, { tenantId, resource: 'workflow' });
    const peer = new Y.Doc();
    peer.getMap('doc').set('definition', JSON.stringify(def(workflowId, 'typed in the room')));
    const message = encoding.createEncoder();
    encoding.writeVarUint(message, 0);
    writeUpdate(message, Y.encodeStateAsUpdate(peer));
    // Another instance lets a key in: storage names it, this instance's cache does not.
    const row = `wfreg:${workflowId}`;
    const stored = await deps.storage.kvGet(row);
    if (!stored) throw new Error('the workflow is not stored under the expected row');
    await deps.storage.kvSet(row, JSON.stringify(withLifecycle(JSON.parse(stored) as WorkflowDefinition, { writtenByKey: subject })));
    expect(definitionWriterKey((await getRegisteredWorkflowAsync(workflowId))!), 'control: the cache is behind').toBeUndefined();
    ws.emit('message', Buffer.from(encoding.toUint8Array(message)));
    ws.emit('close'); // the last one out saves
    const head = async (): Promise<WorkflowDefinition> => JSON.parse((await deps.storage.kvGet(row))!) as WorkflowDefinition;
    for (let i = 0; i < 400 && (await head()).metadata?.name !== 'typed in the room'; i++) await new Promise((r) => setTimeout(r, 10));
    expect((await head()).metadata?.name, 'the room was saved').toBe('typed in the room');
    expect(definitionWriterKey(await head())).toBe(subject);
    expect((await writer.get(W)).status).toBe(200);
  });

  it('every call in src/ that writes a definition says who is writing', () => {
    const root = fileURLToPath(new URL('../src/', import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.includes('__tests__') && !f.endsWith('.test.ts'));
    const silent: string[] = [];
    let calls = 0;
    for (const f of files) {
      const text = readFileSync(join(root, f), 'utf8');
      for (const m of text.matchAll(/(?<!function )\b(registerWorkflow(?:Durable|IfUnchanged)?|persistAuthoredWorkflow|forkSharedWorkflow|instantiateOwnedChain)\(/g)) {
        const line = text.slice(text.lastIndexOf('\n', m.index) + 1, m.index);
        if (/^\s*(\*|\/\/)|`$/.test(line)) continue; // prose
        let depth = 1; let i = m.index + m[0].length;
        for (; i < text.length && depth > 0; i++) depth += text[i] === '(' ? 1 : text[i] === ')' ? -1 : 0;
        calls += 1;
        const args = text.slice(m.index + m[0].length, i - 1);
        if (!/'host'|'unchanged'|writer|\{ by/i.test(args)) silent.push(`${f}: ${m[1]}(${args.slice(0, 60)}…)`);
      }
    }
    expect(calls, 'the scan still finds the calls').toBeGreaterThan(25);
    expect(silent).toEqual([]);
  });

  it('outside a limited run nobody\'s rights move', async () => {
    const { tenantId, writerId, key, workflowId } = await scene();
    expect((await key.post(W, def(workflowId, 'second'))).status).toBe(201);
    expect((await resolveEffectiveAccess(tenantId, { subject: writerId, orgId: tenantId })).scopes).toContain(NEED);
  });
});
