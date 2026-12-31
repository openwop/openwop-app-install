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

/** The chat cases below: what the model "calls" next, and the messages it was sent. */
const model = vi.hoisted(() => ({ call: undefined as Record<string, unknown> | undefined, seen: [] as string[] }));
vi.mock('../src/providers/managedProvider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/managedProvider.js')>();
  return {
    ...actual,
    dispatchManagedToolsRound: vi.fn(async (req: { messages: unknown }) => {
      model.seen.push(JSON.stringify(req.messages));
      const input = model.call;
      model.call = undefined;
      return input ? { text: '', toolUses: [{ id: 'c1', name: 'openwop:test.adr0787-look', input }] } : { text: 'Done.', toolUses: [] };
    }),
  };
});

import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { applyBoardCommand, createBoard, createCard, getCard, getWorkItem } from '../src/host/kanbanService.js';
import { sweepKanbanWorkItemOutbox } from '../src/host/kanbanWorkItemDaemon.js';
import { listSubscriptions } from '../src/host/triggerBridgeService.js';
import { ACTING_MEMBER_REMOVED, registerJob, getJob, updateJob, eraseSubjectSchedules, exportSubjectSchedules, ONE_SHOT_CRON, type ScheduledJob } from '../src/host/schedulingService.js';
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
import { withLifecycle } from '../src/host/workflowLifecycle.js';
import { EventEmitter } from 'node:events';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { writeUpdate } from 'y-protocols/sync';
import { persistAuthoredWorkflow } from '../src/features/workflow-author/workflowAuthorService.js';
import { currentRunLimits, RUN_LIMITS_METADATA_KEY, runLimitsOf, withRunLimits } from '../src/host/runLimits.js';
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
import type { HostAdapterSuite } from '../src/host/index.js';
import type { Storage } from '../src/storage/storage.js';
import { createUser, resolveCanonicalUserForTenant, upsertFromPrincipal, userIdFor, legacyPrincipalOf, type User } from '../src/features/users/usersService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { createCanvasForTenant, getCanvasForCaller } from '../src/host/canvasSurface.js';
import { createProject, setProjectVisibility } from '../src/features/projects/projectsService.js';
import { startWorkflowRun, type StartRunDeps } from '../src/host/runStarter.js';
import { executeRun } from '../src/executor/executor.js';
import { getEventLog } from '../src/executor/eventLog.js';
import { currentEffectContext } from '../src/host/runEffectContext.js';
import type { RunRecord } from '../src/types.js';
import { dispatchSubWorkflow } from '../src/executor/subWorkflowDispatcher.js';
import { inheritedRunMetadata } from '../src/host/inheritedRunMetadata.js';
import { inRunStartedByOther, markClosedByOther, NOT_OWNER_HINT, STARTED_BY_OTHER_KEY, startedByOtherStamp, withTurnStarter } from '../src/host/runOwnerActor.js';
import { handleConversationResolve, type ConversationHostDeps } from '../src/host/conversationExchange.js';
import { ensureConversationMeta, userRef } from '../src/host/conversationStore.js';
import { registerFeatureAgentTool } from '../src/host/agentToolProvider.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { __clearAgentIdentityCache } from '../src/host/agentIdentity.js';
import { upsertAgentProfile } from '../src/host/agentProfileService.js';
import { claimApproval } from '../src/host/approvalDecision.js';
import { mintDeciderIdentity } from '../src/host/approvalIdentity.js';
import { bareRunId } from './support/bareRunId.js';

let BASE: string;
let server: http.Server;
let deps: StartRunDeps & { hostSuite: HostAdapterSuite };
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
  results?: Array<{ redriveRunId?: string }>;
  rosterId?: string;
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
/** A protocol path names a run with its tenant; storage and the host lane use the bare id. */
const onRun = (tenantId: string, runId: string, action: string): string => `/runs/${encodeURIComponent(`${tenantId}/${runId}`)}${action}`;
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

  it('a job saved before sign-up acts as the account it was moved to, once the move is on record', async () => {
    const me = await personAtHome();
    const other = await personAtHome();
    const sid = uniq('sid');
    const visitor = `session:${sid}`;
    const r = await registerJob({ jobId: uniq('visitor'), tenantId: me.home, cronExpr: '0 9 * * *', workflowId: OLD, metadata: { actingUserId: visitor, personalTenant: `anon:${sid}` } });
    if (!r.ok) throw new Error(r.error.message);
    const fire = async () => {
      const job = await getJob(r.job.jobId);
      if (!job) throw new Error('the job is gone');
      const outcome = await fireJob(deps, job, { trigger: 'schedule', applyBudget: false });
      if (!('runId' in outcome)) throw new Error(`no run: ${JSON.stringify(outcome)}`);
      const { actingUserId, personalTenant } = (await deps.storage.getRun(outcome.runId))?.metadata ?? {};
      return { actingUserId, personalTenant };
    };
    const recordMove = (from: string, to: string) => deps.storage.appendAudit({ timestamp: new Date().toISOString(), action: 'tenant.migrate', resource: to, outcome: 'success', payload: { from, to } });

    // Another visitor's move into this workspace, and this visitor's move elsewhere, prove nothing.
    await recordMove(`anon:${uniq('sid')}`, me.home);
    await recordMove(`anon:${sid}`, other.home);
    expect(await fire()).toEqual({ actingUserId: visitor, personalTenant: `anon:${sid}` });
    expect((await resolveTenantLevelScopes(me.home, visitor)).scopes, 'the old id itself is nobody').toEqual([]);

    await recordMove(`anon:${sid}`, me.home);
    expect(await fire()).toEqual({ actingUserId: me.userId, personalTenant: me.home });
    expect((await getJob(r.job.jobId))?.metadata, 'stored, so every later reader sees the account').toMatchObject({ actingUserId: me.userId, personalTenant: me.home });
    expect((await resolveTenantLevelScopes(me.home, me.userId)).scopes).toContain('workspace:write');
    expect((await resolveTenantLevelScopes(me.home, visitor)).scopes, 'still nobody').toEqual([]);
  });

  it('a cleared own-workspace stamp stays cleared when the job\'s old id becomes the account', async () => {
    const me = await personAtHome();
    const sid = uniq('sid');
    await deps.storage.appendAudit({ timestamp: new Date().toISOString(), action: 'tenant.migrate', resource: me.home, outcome: 'success', payload: { from: `anon:${sid}`, to: me.home } });
    const fire = async (cleared: boolean) => {
      const r = await registerJob({ jobId: uniq('project'), tenantId: me.home, cronExpr: '0 9 * * *', workflowId: 'wf.first', ownerSubject: { kind: 'project', id: uniq('project') }, metadata: { actingUserId: `session:${sid}`, personalTenant: `anon:${sid}` } });
      if (!r.ok) throw new Error(r.error.message);
      // The project door: another person picks the workflow, and the stamp goes.
      const job = cleared ? await updateJob(r.job.jobId, { workflowId: OLD }) : r.job;
      if (!job) throw new Error('the job is gone');
      const outcome = await fireJob(deps, cleared ? job : { ...job, workflowId: OLD }, { trigger: 'schedule', applyBudget: false });
      if (!('runId' in outcome)) throw new Error(`no run: ${JSON.stringify(outcome)}`);
      const run = (await deps.storage.getRun(outcome.runId))?.metadata;
      return { actingUserId: run?.actingUserId, run: run?.personalTenant, stored: (await getJob(r.job.jobId))?.metadata?.personalTenant };
    };
    expect(await fire(false), 'CONTROL: a stamp that is still there is replaced').toEqual({ actingUserId: me.userId, run: me.home, stored: me.home });
    expect(await fire(true)).toEqual({ actingUserId: me.userId, run: undefined, stored: undefined });
  });

  it('the mark for somebody else\'s choice outlives the rename to the account, and the account\'s own "Run now" is its own', async () => {
    const me = await personAtHome();
    const sid = uniq('sid');
    await deps.storage.appendAudit({ timestamp: new Date().toISOString(), action: 'tenant.migrate', resource: me.home, outcome: 'success', payload: { from: `anon:${sid}`, to: me.home } });
    const saved = async (workflowId: string): Promise<ScheduledJob> => {
      const r = await registerJob({ jobId: uniq('project'), tenantId: me.home, cronExpr: '0 9 * * *', workflowId, ownerSubject: { kind: 'project', id: uniq('project') }, metadata: { actingUserId: `session:${sid}`, personalTenant: `anon:${sid}` } });
      if (!r.ok) throw new Error(r.error.message);
      return r.job;
    };
    const fire = async (job: ScheduledJob, by: { trigger: 'schedule' } | { trigger: 'manual'; startedBy: readonly string[] }) => {
      const outcome = await fireJob(deps, job, { ...by, applyBudget: false });
      if (!('runId' in outcome)) throw new Error(`no run: ${JSON.stringify(outcome)}`);
      return [(await deps.storage.getRun(outcome.runId))?.metadata, (await getJob(job.jobId))?.metadata];
    };

    // Somebody else picked the workflow, so the job is marked before it is renamed.
    const chosen = await updateJob((await saved('wf.first')).jobId, { workflowId: OLD });
    if (!chosen) throw new Error('the job is gone');
    for (const metadata of await fire(chosen, { trigger: 'schedule' })) {
      expect(metadata).toMatchObject({ actingUserId: me.userId, [STARTED_BY_OTHER_KEY]: true });
      expect(metadata).not.toHaveProperty('personalTenant');
    }

    // The starter is compared with the account, not with the id the job was saved under.
    const [run] = await fire(await saved(OLD), { trigger: 'manual', startedBy: [me.userId] });
    expect(run).toMatchObject({ actingUserId: me.userId, personalTenant: me.home });
    expect(run).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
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

describe('ADR 0787 D5 (2026-12-23) — "Run now" reaches what is private to the actor only when the actor pressed it', () => {
  /** What one probe run could open, by run id. */
  const seen = new Map<string, { mine: string; org: string; team: string; child?: string; jobId?: string }>();
  const NODE = `test.private-probe-${Date.now()}`;

  async function fixture() {
    const ws = await workspace();
    const { tenantId, writer, writerId } = ws;
    const mine = await createCanvasForTenant(tenantId, { canvasTypeId: 'doc', initialState: { a: 1 }, ownerSubject: { kind: 'user', id: writerId } });
    const org = await createCanvasForTenant(tenantId, { canvasTypeId: 'doc', initialState: { a: 1 } });
    const project = await createProject(tenantId, tenantId, { name: uniq('team') }, writerId);
    await setProjectVisibility(tenantId, project.id, 'private', writerId);
    const team = await createCanvasForTenant(tenantId, { canvasTypeId: 'doc', initialState: { a: 1 }, ownerSubject: { kind: 'project', id: project.id } });
    const probe = uniq('wf.probe');
    const spawner = uniq('wf.spawner');
    const parent = uniq('wf.parent');
    getNodeRegistry().register({
      typeId: NODE,
      version: '1.0.0',
      async execute(ctx) {
        const open = async (id: string): Promise<string> => {
          try { await ctx.canvas!.read(id); return 'read'; } catch (err) {
            const e = err as { code?: string; details?: { reason?: string } };
            return e.details?.reason ?? e.code ?? String(err);
          }
        };
        const result: { mine: string; org: string; team: string; child?: string; jobId?: string } = { mine: await open(mine.canvasId), org: await open(org.canvasId), team: await open(team.canvasId) };
        if (ctx.nodeId === 'spawn') {
          // What an agent tool does: start work, and schedule work, as the run's actor.
          const child = await startWorkflowRun(deps, { tenantId, workflowId: probe, metadata: { actingUserId: ctx.actingUserId } });
          const job = await registerJob({ jobId: uniq('followup'), tenantId, cronExpr: '0 9 * * *', workflowId: probe, metadata: { actingUserId: ctx.actingUserId } });
          if (child) result.child = child;
          if (job.ok) result.jobId = job.job.jobId;
        }
        seen.set(ctx.runId, result);
        return { status: 'success', outputs: { output: null } };
      },
    });
    for (const [workflowId, nodeId] of [[probe, 'look'], [spawner, 'spawn']] as const) {
      const made = await writer.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId, typeId: NODE }], edges: [] });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
    }
    const nested = await writer.post('/host/openwop-app/workflows', { workflowId: parent, nodes: [{ nodeId: 'child', typeId: 'core.subWorkflow', config: { workflowId: probe } }], edges: [] });
    expect(nested.status, JSON.stringify(nested.body)).toBe(201);
    const jobFor = async (workflowId: string): Promise<string> => idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId }));
    const press = async (who: Client, jobId: string): Promise<string> => {
      const fired = await who.post(`${S}/${jobId}/trigger`);
      expect(typeof fired.body.runId, JSON.stringify(fired.body)).toBe('string');
      return bareRunId(fired.body.runId!);
    };
    const scheduled = async (jobId: string): Promise<string> => {
      const out = await fireJob(deps, (await getJob(jobId))!, { trigger: 'schedule', applyBudget: false });
      if (!('runId' in out)) throw new Error(`skipped: ${out.skipped}`);
      return bareRunId(out.runId);
    };
    return { ...ws, probe, spawner, parent, jobFor, press, scheduled, canvases: { mine: mine.canvasId, org: org.canvasId, team: team.canvasId } };
  }

  /** The finished run's view of the two canvases. */
  async function saw(runId: string) {
    await vi.waitFor(async () => expect((await deps.storage.getRun(runId))?.status).toBe('completed'), { timeout: 20_000 });
    const r = seen.get(runId);
    if (!r) throw new Error(`run ${runId} never reached the probe`);
    return r;
  }
  const OWNER_RUN = { mine: 'read', org: 'read', team: 'read' };
  const COLLEAGUE_RUN = { mine: 'canvas_not_found', org: 'read', team: 'read' };
  /** A run its owner only caused, with nobody else behind it: they are told why. */
  const CAUSED_RUN = { ...COLLEAGUE_RUN, mine: 'private_canvas_needs_its_owner' };

  it('the owner\'s press and the schedule itself open it; a colleague\'s press opens only what is shared', async () => {
    const { writer, writer2, writerId, probe, jobFor, press, scheduled } = await fixture();
    const jobId = await jobFor(probe);
    expect(await saw(await press(writer, jobId))).toEqual(OWNER_RUN);
    expect(await saw(await scheduled(jobId))).toEqual(OWNER_RUN);
    const colleague = await press(writer2, jobId);
    expect(await saw(colleague)).toEqual(COLLEAGUE_RUN);
    // Nothing else about the colleague's run changed: it still acts as the job's person.
    expect((await deps.storage.getRun(colleague))?.metadata.actingUserId).toBe(writerId);
  });

  it('a fork, a redrive, a run it starts and a schedule it makes stay "not the owner"', async () => {
    const { tenantId, writer, writer2, probe, spawner, jobFor, press, scheduled } = await fixture();
    const jobId = await jobFor(probe);
    const fork = async (who: Client, runId: string): Promise<string> => {
      const f = await who.post(onRun(tenantId, runId, ':fork'), { mode: 'branch', fromSeq: 0 });
      expect(f.status, JSON.stringify(f.body)).toBe(201);
      return bareRunId(f.body.runId!);
    };
    const own = await press(writer, jobId);
    const colleague = await press(writer2, jobId);
    await saw(own);
    await saw(colleague);
    expect(await saw(await fork(writer, own))).toEqual(OWNER_RUN);
    expect(await saw(await fork(writer, colleague))).toEqual(COLLEAGUE_RUN);
    await deps.storage.updateRun(colleague, { status: 'failed' });
    const redriven = await writer.post('/host/openwop-app/runs/redrive', { runIds: [colleague] });
    const redriveId = redriven.body.results?.[0]?.redriveRunId;
    expect(redriveId, JSON.stringify(redriven.body)).toBeTruthy();
    expect(await saw(bareRunId(redriveId!))).toEqual(COLLEAGUE_RUN);
    // The key a sub-workflow child and an `inheritFromRunId` start copy.
    expect(inheritedRunMetadata({ [STARTED_BY_OTHER_KEY]: true })[STARTED_BY_OTHER_KEY]).toBe(true);

    const spawnJob = await jobFor(spawner);
    for (const [who, expected] of [[writer, OWNER_RUN], [writer2, COLLEAGUE_RUN]] as const) {
      const parent = await saw(await press(who, spawnJob));
      expect(parent).toMatchObject(expected);
      expect(await saw(bareRunId(parent.child!))).toEqual(expected);
      expect(await saw(await scheduled(parent.jobId!))).toEqual(expected);
    }
  });

  it('a step that starts after the mark is written obeys it, though its execution loaded the run before', async () => {
    const { writer, writer2, canvases, jobFor, press } = await fixture();
    const [typeId, workflowId] = [uniq('test.overlap'), uniq('wf.overlap')];
    /** What each execution's second step could open, older execution first. */
    let looks: Array<{ execution: 'older' | 'newer'; mine: boolean }> = [];
    let holding = (): void => {};
    let release = (): void => {};
    let olderLooked = (): void => {};
    let held = Promise.resolve();
    let released = Promise.resolve();
    let looked = Promise.resolve();
    let holds = 0;
    const arm = (): void => {
      looks = [];
      holds = 0;
      held = new Promise((r) => { holding = r; });
      released = new Promise((r) => { release = r; });
      looked = new Promise((r) => { olderLooked = r; });
    };
    let newerLooks = false;
    getNodeRegistry().register({
      typeId,
      version: '1.0.0',
      async execute(ctx) {
        if (ctx.nodeId === 'hold') {
          holds += 1;
          if (holds === 1) { holding(); await released; }
          return { status: 'success', outputs: { output: null } };
        }
        const mine = await ctx.canvas!.read(canvases.mine).then(() => true, () => false);
        // The newer execution, when there is one, reaches this step first. It stays in it
        // until the older one has looked, so the two really overlap.
        const newer = newerLooks;
        newerLooks = false;
        looks.push({ execution: newer ? 'newer' : 'older', mine });
        if (newer) { release(); await looked; } else olderLooked();
        return { status: 'success', outputs: { output: null } };
      },
    });
    const definition = { workflowId, nodes: [{ nodeId: 'hold', typeId }, { nodeId: 'look', typeId }], edges: [{ edgeId: 'e1', sourceNodeId: 'hold', targetNodeId: 'look' }] };
    const made = await writer.post('/host/openwop-app/workflows', definition);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const jobId = await jobFor(workflowId);
    const { storage } = deps;
    /** Press "Run now" and stop its execution inside the first step. */
    const older = async (who: Client): Promise<string> => {
      arm();
      const runId = await press(who, jobId);
      await held;
      return runId;
    };
    const done = async (runId: string): Promise<void> => {
      release();
      await vi.waitFor(async () => expect((await storage.getRun(runId))?.status).toBe('completed'), { timeout: 20_000 });
    };

    // Two executions of one run: the newer proceeds without the claim, as a resume does
    // once its wait for the older one is over.
    for (const marked of [false, true]) {
      const runId = await older(writer);
      if (marked) await markClosedByOther(storage, (await storage.getRun(runId))!);
      newerLooks = true;
      await executeRun(storage, (await storage.getRun(runId))!, definition, { executionPreclaimed: true });
      await done(runId);
      expect(looks, marked ? 'marked in between' : 'control: no mark').toEqual([{ execution: 'newer', mine: !marked }, { execution: 'older', mine: !marked }]);
    }

    // A mark the execution was loaded with stays, whatever the row says later.
    const colleague = await older(writer2);
    await storage.mergeRunMetadata(colleague, { [STARTED_BY_OTHER_KEY]: null });
    await done(colleague);
    expect(looks, 'the mark was held from the start').toEqual([{ execution: 'older', mine: false }]);
  });

  /** Fail the reads of the mark that `fails` picks (by run and by count, from 1), and
   *  record the run each read asked about. */
  function markReads(fails: (runId: string, nth: number) => boolean) {
    const asked: string[] = [];
    const { storage } = deps;
    const real = storage.isRunMetadataFlagSet.bind(storage);
    const spy = vi.spyOn(storage, 'isRunMetadataFlagSet').mockImplementation(async (runId, key) => {
      asked.push(runId);
      if (fails(runId, asked.length)) throw new Error('storage blip');
      return real(runId, key);
    });
    return { asked, restore: () => spy.mockRestore() };
  }
  async function ended(runId: string, status: 'completed' | 'failed') {
    await vi.waitFor(async () => expect((await deps.storage.getRun(runId))?.status).toBe(status), { timeout: 20_000 });
    return (await deps.storage.getRun(runId))!;
  }
  const eventsOf = async (runId: string, nodeId: string): Promise<string[]> =>
    (await deps.storage.listEvents(runId)).filter((e) => e.nodeId === nodeId && /^node\.(started|completed|failed)$/.test(e.type)).map((e) => e.type);

  it('a step that cannot read the mark does not start: nothing is stored, and the step can be retried', async () => {
    const { tenantId, writer, probe, canvases, jobFor, scheduled } = await fixture();
    const typeId = uniq('test.unread');
    const board = await createBoard({ tenantId, name: 'ADR 0787', triggerWorkflowId: probe });
    const card = async (): Promise<string> => (await createCard({ boardId: board.id, columnId: 'doing', title: uniq('card') })).id;
    let cardId = '';
    let jobMade = '';
    /** What each body that ran could open. */
    let bodies: string[] = [];
    getNodeRegistry().register({
      typeId,
      version: '1.0.0',
      async execute(ctx) {
        bodies.push(await ctx.canvas!.read(canvases.mine).then(() => 'read', (err: Error) => err.message));
        const metadata = { actingUserId: ctx.actingUserId };
        await registerJob({ jobId: jobMade, tenantId, cronExpr: '0 9 * * *', workflowId: probe, metadata });
        await ctx.kanban!.moveTask(cardId, 'todo');
        return { status: 'success', outputs: { output: null } };
      },
    });
    const jobs: Record<'once' | 'retried', string> = { once: '', retried: '' };
    for (const [name, config] of [['once', {}], ['retried', { retry: { maxAttempts: 2 } }]] as const) {
      const workflowId = uniq(`wf.unread-${name}`);
      const made = await writer.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'try', typeId, config }], edges: [] });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      jobs[name] = await jobFor(workflowId);
    }
    /** Runs the board started. */
    const boardRuns = () => deps.storage.listRuns({ tenantId, workflowId: probe });
    const started = async (): Promise<number> => (await boardRuns()).length;
    const boardState = async (): Promise<string[]> => (await listSubscriptions(tenantId)).filter((x) => x.label === `Kanban board ${board.id}`).map((x) => x.state);
    const fire = async (job: string, failures: number, status: 'completed' | 'failed') => {
      bodies = [];
      cardId = await card();
      jobMade = uniq('made-in-step');
      const reads = markReads((_runId, nth) => nth <= failures);
      try {
        const run = await ended(await scheduled(job), status);
        // The run the board started asks too: let it end before the next count begins.
        await vi.waitFor(async () => { for (const r of await boardRuns()) expect(['completed', 'failed']).toContain(r.status); }, { timeout: 20_000 });
        return run;
      } finally { reads.restore(); }
    };

    // No failure, one, then two: the owner's own scheduled run, and no mark is stored.
    for (const [i, failures] of [0, 1, 2].entries()) {
      const run = await fire(jobs.once, failures, 'completed');
      expect(bodies, `${failures} failed`).toEqual(['read']);
      expect(run.metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
      expect((await getJob(jobMade))?.metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
      expect(await started()).toBe(i + 1);
    }
    expect(await boardState()).toEqual(['active']);

    // Three: the body never ran.
    const refused = await fire(jobs.once, 3, 'failed');
    expect(bodies).toEqual([]);
    expect(refused.error).toMatchObject({ code: 'service_unavailable', message: expect.stringContaining('this step did not start') });
    expect(refused.metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
    expect(await eventsOf(refused.runId, 'try')).toEqual(['node.started', 'node.failed']);
    expect(await getJob(jobMade), 'no schedule was stored').toBeNull();
    expect((await getCard(cardId))?.columnId, 'the card did not move').toBe('doing');
    expect(await started(), 'the board started nothing').toBe(3);
    expect(await boardState(), 'the board still listens').toEqual(['active']);

    // A step with a retry policy tries again, and its body runs once.
    const again = await fire(jobs.retried, 3, 'completed');
    expect(bodies).toEqual(['read']);
    expect(await eventsOf(again.runId, 'try')).toEqual(['node.started', 'node.failed', 'node.started', 'node.completed']);
    expect(await started()).toBe(4);
  });

  it('a recovered step that cannot read the mark is not tried again: only its first attempt is protected', async () => {
    const { tenantId, writerId } = await fixture();
    const typeId = uniq('test.recovered');
    /** Each body that ran, and whether it had the cut-off attempt's records to go by. */
    let bodies: boolean[] = [];
    getNodeRegistry().register({
      typeId,
      version: '1.0.0',
      async execute() { bodies.push(currentEffectContext()?.recovery?.active === true); return { status: 'success', outputs: { output: null } }; },
    });
    const definition = { workflowId: uniq('wf.recovered'), nodes: [{ nodeId: 'try', typeId, config: { retry: { maxAttempts: 2 } } }], edges: [] };
    /** A run cut off inside its step, executed again with the first `failures` reads failing. */
    const again = async (recovering: boolean, failures: number, status: 'completed' | 'failed') => {
      bodies = [];
      const now = new Date().toISOString();
      const run: RunRecord = { runId: uniq('run-cut-off'), workflowId: definition.workflowId, tenantId, status: 'running', inputs: {}, metadata: { actingUserId: writerId }, configurable: {}, createdAt: now, updatedAt: now };
      await deps.storage.insertRun(run);
      await getEventLog().append({ runId: run.runId, nodeId: 'try', type: 'node.started', payload: { nodeId: 'try', typeId } });
      const reads = markReads((runId, nth) => runId === run.runId && nth <= failures);
      try { await executeRun(deps.storage, run, definition, { executionPreclaimed: true, ...(recovering ? { reclaimRecovery: true } : {}) }); } finally { reads.restore(); }
      return ended(run.runId, status);
    };

    const stopped = await again(true, 3, 'failed');
    expect(bodies, 'neither attempt ran').toEqual([]);
    expect(await eventsOf(stopped.runId, 'try')).toEqual(['node.started', 'node.started', 'node.failed']);
    expect(stopped.error).toMatchObject({ code: 'service_unavailable', message: expect.stringContaining('may already have changed something') });
    expect(stopped.error?.message).not.toContain('changed nothing');
    const failed = (await deps.storage.listEvents(stopped.runId)).find((e) => e.type === 'node.failed');
    expect(failed?.payload).toMatchObject({ error: { retryable: false } });

    // Controls: a recovered step whose mark is read in time continues, and the same step
    // when it is not a recovery keeps its retry.
    await again(true, 2, 'completed');
    expect(bodies).toEqual([true]);
    const retried = await again(false, 3, 'completed');
    expect(bodies).toEqual([false]);
    expect(await eventsOf(retried.runId, 'try')).toEqual(['node.started', 'node.started', 'node.failed', 'node.started', 'node.completed']);
  });

  it('a parallel step and a nested workflow that fail this way are reported as failed', async () => {
    const { writer, parent, jobFor, scheduled } = await fixture();
    const [typeId, workflowId] = [uniq('test.branch'), uniq('wf.branches')];
    const ran: string[] = [];
    getNodeRegistry().register({ typeId, version: '1.0.0', async execute(ctx) { ran.push(ctx.nodeId); return { status: 'success', outputs: { output: null } }; } });
    const made = await writer.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'a', typeId }, { nodeId: 'b', typeId }], edges: [] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    // The first read answers, for whichever branch asked first; the other branch's three fail.
    const branches = markReads((_runId, nth) => nth > 1);
    try {
      const run = await ended(await scheduled(await jobFor(workflowId)), 'failed');
      expect(run.error?.code).toBe('service_unavailable');
      expect(ran).toHaveLength(1);
      const other = ran[0] === 'a' ? 'b' : 'a';
      expect(await eventsOf(run.runId, ran[0]!)).toEqual(['node.started', 'node.completed']);
      expect(await eventsOf(run.runId, other)).toEqual(['node.started', 'node.failed']);
    } finally { branches.restore(); }

    // The parent's own step reads first and answers; every read of the child fails.
    let parentRun = '';
    const nested = markReads((runId) => { parentRun ||= runId; return runId !== parentRun; });
    try {
      const run = await ended(await scheduled(await jobFor(parent)), 'failed');
      expect(run.runId).toBe(parentRun);
      expect(run.error?.code).toBe('subworkflow_child_failed');
      const [child] = await deps.storage.listRunsByParent(run.runId);
      expect(child).toMatchObject({ status: 'failed', error: { code: 'service_unavailable' } });
      expect(seen.has(child!.runId), 'the child\'s step never ran').toBe(false);
    } finally { nested.restore(); }
  });

  it('a step whose body will not run does not read the mark; one whose body runs does', async () => {
    const { tenantId, writer, jobFor, scheduled } = await fixture();
    const [effect, refused, plain] = [uniq('test.effect'), uniq('test.refused'), uniq('test.plain')];
    const ran: string[] = [];
    const execute = (typeId: string) => async () => { ran.push(typeId); return { status: 'success' as const, outputs: { output: null } }; };
    getNodeRegistry().register({ typeId: effect, version: '1.0.0', sideEffecting: true, execute: execute(effect) });
    getNodeRegistry().register({ typeId: plain, version: '1.0.0', execute: execute(plain) });
    getNodeRegistry().register({ typeId: refused, version: '1.0.0', executionRefusal: { code: 'pack_revoked', message: 'refused' }, execute: execute(refused) });
    const runOf = async (typeId: string, status: 'completed' | 'failed') => {
      const workflowId = uniq('wf.one-step');
      const made = await writer.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'only', typeId }], edges: [] });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return ended(await scheduled(await jobFor(workflowId)), status);
    };
    const reads = markReads(() => false);
    const replay = async (runId: string): Promise<string> => {
      const f = await writer.post(onRun(tenantId, runId, ':fork'), { mode: 'replay', fromSeq: 0 });
      expect(f.status, JSON.stringify(f.body)).toBe(201);
      const forked = bareRunId(f.body.runId!);
      await ended(forked, 'completed');
      return forked;
    };
    try {
      const live = await runOf(effect, 'completed');
      const control = await runOf(plain, 'completed');
      const never = await runOf(refused, 'failed');
      expect(never.error?.code).toBe('pack_revoked');
      const served = await replay(live.runId);
      const rerun = await replay(control.runId);
      expect(ran).toEqual([effect, plain, plain]);
      expect(reads.asked, 'one read for each body that ran').toEqual([live.runId, control.runId, rerun]);
      expect(reads.asked).not.toContain(served);
    } finally { reads.restore(); }
  });

  it('a nested workflow (a real child run) opens the project and the organization canvas, not the one private to its cause', async () => {
    const { writer, writer2, writerId, parent, jobFor, press } = await fixture();
    const jobId = await jobFor(parent);
    for (const who of [writer, writer2]) {
      const parentRun = await press(who, jobId);
      await vi.waitFor(async () => expect((await deps.storage.getRun(parentRun))?.status).toBe('completed'), { timeout: 20_000 });
      const [child, ...more] = await deps.storage.listRunsByParent(parentRun);
      expect(more).toEqual([]);
      // The child has no actor: its parent's person is only the cause.
      expect(child?.metadata).toMatchObject({ orgScopeSubject: writerId });
      expect(child?.metadata).not.toHaveProperty('actingUserId');
      expect(child?.metadata?.[STARTED_BY_OTHER_KEY]).toBe(who === writer2 ? true : undefined);
      expect(await saw(child!.runId)).toEqual(who === writer2 ? COLLEAGUE_RUN : CAUSED_RUN);
    }
  });

  it('a nested workflow dispatched while a colleague\'s value reaches its parent takes the parent\'s mark as it is by then', async () => {
    const { tenantId, writer, parent, probe, jobFor, press } = await fixture();
    const parentRun = await press(writer, await jobFor(parent));
    await vi.waitFor(async () => expect((await deps.storage.getRun(parentRun))?.status).toBe('completed'), { timeout: 20_000 });
    // Dispatched here, outside a node: only the parent's own row can carry the mark. It is
    // written after the dispatcher first read the parent, as a gate closed meanwhile does.
    const catalog = deps.hostSuite.workflowCatalog;
    const resolve = catalog.getWorkflow.bind(catalog);
    const late = vi.spyOn(catalog, 'getWorkflow').mockImplementation(async (id) => {
      if (id === probe) await deps.storage.mergeRunMetadata(parentRun, { [STARTED_BY_OTHER_KEY]: true });
      return resolve(id);
    });
    try {
      const { childRunId } = await dispatchSubWorkflow({ parentRunId: parentRun, parentTenantId: tenantId, childWorkflowId: probe, parentNodeId: 'child' });
      expect((await deps.storage.getRun(childRunId))?.metadata?.[STARTED_BY_OTHER_KEY]).toBe(true);
      expect(await saw(childRunId)).toEqual(COLLEAGUE_RUN);
    } finally {
      late.mockRestore();
    }
  });

  it('a colleague\'s fork of such a run is that colleague\'s own: it acts as them and keeps no mark', async () => {
    const { tenantId, writer2, writer2Id, probe, jobFor, press } = await fixture();
    const colleague = await press(writer2, await jobFor(probe));
    await saw(colleague);
    const f = await writer2.post(onRun(tenantId, colleague, ':fork'), { mode: 'branch', fromSeq: 0 });
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    const forked = bareRunId(f.body.runId!);
    expect(await saw(forked)).toEqual({ mine: 'canvas_not_found', org: 'read', team: 'canvas_not_found' });
    const metadata = (await deps.storage.getRun(forked))?.metadata;
    expect(metadata?.actingUserId).toBe(writer2Id);
    expect(metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
  });

  it('a colleague\'s redrive of such a run is that colleague\'s own too', async () => {
    const { tenantId, writer2, writer2Id, probe, jobFor, press } = await fixture();
    const colleague = await press(writer2, await jobFor(probe));
    await saw(colleague);
    expect((await deps.storage.getRun(colleague))?.metadata?.[STARTED_BY_OTHER_KEY], 'the source carries the mark').toBe(true);
    await deps.storage.updateRun(colleague, { status: 'failed' });
    const redriven = await writer2.post('/host/openwop-app/runs/redrive', { runIds: [colleague] });
    const redriveId = redriven.body.results?.[0]?.redriveRunId;
    expect(redriveId, JSON.stringify(redriven.body)).toBeTruthy();
    const runId = bareRunId(redriveId!);
    expect(await saw(runId)).toEqual({ mine: 'canvas_not_found', org: 'read', team: 'canvas_not_found' });
    const run = await deps.storage.getRun(runId);
    expect(run).toMatchObject({ tenantId, metadata: { actingUserId: writer2Id } });
    expect(run?.metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
  });

  it('a new workflow chosen by nobody named still runs as the schedule\'s person, but not as their own', async () => {
    const { tenantId, writerId, probe, scheduled } = await fixture();
    const make = async (metadata: Record<string, unknown>): Promise<string> => {
      const r = await registerJob({ jobId: uniq('unnamed'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.before', metadata });
      if (!r.ok) throw new Error(r.error.message);
      return r.job.jobId;
    };
    const id = await make({ actingUserId: writerId, label: 'kept' });
    // Controls: the same workflow, or another field, is nobody's new choice.
    await updateJob(id, { workflowId: 'wf.before', cronExpr: '0 10 * * *' });
    expect((await getJob(id))?.metadata).toEqual({ actingUserId: writerId, label: 'kept' });
    await updateJob(id, { workflowId: probe });
    expect((await getJob(id))?.metadata).toEqual({ actingUserId: writerId, label: 'kept', [STARTED_BY_OTHER_KEY]: true });
    expect(await saw(await scheduled(id))).toEqual(COLLEAGUE_RUN);
    // Their own choice, named, makes it theirs again.
    await updateJob(id, { workflowId: 'wf.before', actingUserId: writerId });
    await updateJob(id, { workflowId: probe, actingUserId: writerId });
    expect(await saw(await scheduled(id))).toEqual(OWNER_RUN);
  });

  it('on the project door, whoever picks the new workflow becomes the schedule\'s person; a feature\'s job is refused', async () => {
    const { tenantId, writer, writerId, writer2, writer2Id, probe, scheduled } = await fixture();
    const project = await createProject(tenantId, tenantId, { name: uniq('shared') }, writerId);
    const make = async (extra: Partial<Parameters<typeof registerJob>[0]> = {}): Promise<string> => {
      const r = await registerJob({ jobId: uniq('project'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.before', ownerSubject: { kind: 'project', id: project.id }, metadata: { actingUserId: writerId }, ...extra });
      if (!r.ok) throw new Error(r.error.message);
      return r.job.jobId;
    };
    const door = (id: string): string => `/host/openwop-app/projects/${project.id}/schedules/${id}`;

    const id = await make();
    // A change of time picks no workflow, so the person stays.
    expect((await writer2.patch(door(id), { cronExpr: '0 10 * * *', workflowId: 'wf.before' })).status).toBe(200);
    expect((await getJob(id))?.metadata).toEqual({ actingUserId: writerId });
    const theirs = await writer2.patch(door(id), { workflowId: probe });
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(200);
    expect((await getJob(id))?.metadata).toEqual({ actingUserId: writer2Id });
    expect(await saw(await scheduled(id))).toEqual({ mine: 'canvas_not_found', org: 'read', team: 'canvas_not_found' });

    const own = await make();
    expect((await writer.patch(door(own), { workflowId: probe })).status).toBe(200);
    expect(await saw(await scheduled(own))).toEqual(OWNER_RUN);

    const configured = await make({ inputs: { k: 1 } });
    const refused = await writer2.patch(door(configured), { workflowId: probe });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe(FEATURE_MANAGED);
    expect(await getJob(configured)).toMatchObject({ workflowId: 'wf.before', inputs: { k: 1 }, metadata: { actingUserId: writerId } });
  });

  describe('a conversation turn: the agent is the owner only for a message the run\'s own person posted', () => {
    const LOOK = 'openwop:test.adr0787-look';
    const AGENT = 'test.adr0787.turn-agent';
    interface Turn { mine: boolean; org: boolean; team: boolean; child: string; jobId: string }
    const turns: Turn[] = [];

    beforeAll(() => {
      registerFeatureAgentTool({
        contentTrust: 'trusted', contentOrigin: 'workspace', effect: 'read',
        def: { name: LOOK, description: 'ADR 0787 turn probe', inputSchema: { type: 'object' } },
        run: async (input, scope) => {
          const opens = async (id: unknown): Promise<boolean> => (await getCanvasForCaller(scope.tenantId, String(id), { subject: scope.actingUserId })) !== null;
          const metadata = { actingUserId: scope.actingUserId };
          const child = await startWorkflowRun(deps, { tenantId: scope.tenantId, workflowId: String(input.probe), metadata });
          const job = await registerJob({ jobId: uniq('from-turn'), tenantId: scope.tenantId, cronExpr: '0 9 * * *', workflowId: String(input.probe), metadata });
          if (!child || !job.ok) throw new Error('fixture: the turn could not start its run or schedule');
          const turn = { mine: await opens(input.mine), org: await opens(input.org), team: await opens(input.team), child: bareRunId(child), jobId: job.job.jobId };
          turns.push(turn);
          return turn.mine
            ? { content: 'opened' }
            : { content: JSON.stringify({ error: 'not_found', message: 'That canvas was not found in this workspace.' }), isError: true, hostMessage: true };
        },
      });
      getAgentRegistry().register({ agentId: AGENT, persona: 'Turn Agent', modelClass: 'chat', systemPrompt: 'sp', packName: 'test.adr0787', packVersion: '0.0.1', toolAllowlist: [LOOK] });
      __clearAgentIdentityCache();
    });

    async function chatFixture() {
      const f = await fixture();
      const { tenantId } = f;
      const chat = uniq('wf.chat');
      const made = await f.writer.post('/host/openwop-app/workflows', { workflowId: chat, nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }], edges: [] });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      /** `who` posts one message; the reply is generated in the background after the ack. */
      const say = async (who: Client, runId: string): Promise<Turn & { told: boolean }> => {
        await vi.waitFor(async () => expect((await deps.storage.getRun(runId))?.status).toMatch(/^waiting/), { timeout: 20_000 });
        const exchanged = async (): Promise<number> => (await deps.storage.listEvents(runId, { fromSeq: -1, limit: 1000 })).filter((e) => e.type === 'conversation.exchanged').length;
        const before = await exchanged();
        turns.length = 0;
        model.seen.length = 0;
        model.call = { ...f.canvases, probe: f.probe };
        const r = await who.post(onRun(tenantId, runId, '/interrupts/gate'), { resumeValue: { operation: 'exchange', turn: { content: 'open it', to: AGENT } } });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        await vi.waitFor(async () => expect(await exchanged()).toBe(before + 2), { timeout: 20_000 });
        expect(turns).toHaveLength(1);
        return { ...turns[0]!, told: model.seen.at(-1)!.includes(NOT_OWNER_HINT) };
      };
      return { ...f, chat, say };
    }
    const OWN_TURN = { mine: true, org: true, team: true, told: false };
    const OTHER_TURN = { mine: false, org: true, team: true, told: true };

    it('a colleague\'s "Run now" plus one message, theirs or the owner\'s, does not open it; the agent is told why', async () => {
      const { writer, writer2, writerId, chat, jobFor, press, say } = await chatFixture();
      const jobId = await jobFor(chat);
      const colleague = await press(writer2, jobId);
      expect(await say(writer2, colleague)).toMatchObject(OTHER_TURN);
      expect(await say(writer, colleague)).toMatchObject(OTHER_TURN);
      // The agent still acts as the job's person: only what is private to them is closed.
      expect((await deps.storage.getRun(colleague))?.metadata.actingUserId).toBe(writerId);
      expect(await say(writer, await press(writer, jobId))).toMatchObject(OWN_TURN);
    });

    it('a colleague\'s message into the gate of a run the schedule fired does not; the owner\'s own does', async () => {
      const { writer, writer2, chat, jobFor, scheduled, say } = await chatFixture();
      const runId = await scheduled(await jobFor(chat));
      expect(await say(writer2, runId)).toMatchObject(OTHER_TURN);
      expect(await say(writer, runId)).toMatchObject(OWN_TURN);
    });

    it('a shared chat is judged per message, and a run or schedule made in a turn keeps that turn\'s answer', async () => {
      const { tenantId, writer, writerId, writer2, writer2Id, chat, scheduled, say } = await chatFixture();
      const session = uniq('shared');
      await ensureConversationMeta(tenantId, session, { type: 'agent', ownerUserId: writerId, participants: [userRef(writer2Id)] });
      const started = await writer.post('/runs', { workflowId: chat, inputs: {}, tenantId, metadata: { chatSessionId: session } });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      const runId = bareRunId(started.body.runId!);
      for (const [who, turn, later] of [[writer, OWN_TURN, OWNER_RUN], [writer2, OTHER_TURN, COLLEAGUE_RUN], [writer, OWN_TURN, OWNER_RUN]] as const) {
        const made = await say(who, runId);
        expect(made).toMatchObject(turn);
        expect(await saw(made.child)).toEqual(later);
        expect(await saw(await scheduled(made.jobId))).toEqual(later);
      }
    });

    it('a colleague who closes the gate picks what the next step reads, so the run is not the owner\'s from there', async () => {
      const { tenantId, writer, writer2, canvases, jobFor, scheduled } = await fixture();
      const gated = uniq('wf.gated');
      const made = await writer.post('/host/openwop-app/workflows', {
        workflowId: gated,
        nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }, { nodeId: 'look', typeId: NODE }],
        edges: [{ edgeId: 'e1', sourceNodeId: 'gate', targetNodeId: 'look' }],
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const jobId = await jobFor(gated);
      const outcome = { canvasId: canvases.mine };
      const close = (who: Client) => (runId: string) => who.post(onRun(tenantId, runId, '/interrupts/gate'), { resumeValue: { operation: 'close', outcome } });
      // The gate's own link names nobody, so it is never the owner.
      const byLink = async (runId: string) => client().post(`/interrupts/${(await deps.storage.getInterruptByNode(runId, 'gate'))!.token}`, { resumeValue: outcome });
      for (const [closeIt, expected, mark] of [[close(writer), OWNER_RUN, undefined], [close(writer2), COLLEAGUE_RUN, true], [byLink, COLLEAGUE_RUN, true]] as const) {
        const runId = await scheduled(jobId);
        await vi.waitFor(async () => expect((await deps.storage.getRun(runId))?.status).toMatch(/^waiting/), { timeout: 20_000 });
        const closed = await closeIt(runId);
        expect(closed.status, JSON.stringify(closed.body)).toBe(200);
        expect(await saw(runId)).toEqual(expected);
        expect((await deps.storage.getRun(runId))?.metadata?.[STARTED_BY_OTHER_KEY]).toBe(mark);
      }
    });

    it('a close that is refused marks no run and records no close', async () => {
      const { tenantId, writer, writer2, writerId, jobFor, scheduled } = await fixture();
      const [gated, outer] = [uniq('wf.refused-gate'), uniq('wf.refused-outer')];
      for (const [workflowId, node] of [[gated, { nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }], [outer, { nodeId: 'child', typeId: 'core.subWorkflow', config: { workflowId: gated } }]] as const) {
        const made = await writer.post('/host/openwop-app/workflows', { workflowId, nodes: [node], edges: [] });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
      }
      const waiting = async (runId: string): Promise<string> => {
        await vi.waitFor(async () => expect((await deps.storage.getRun(runId))?.status).toMatch(/^waiting/), { timeout: 20_000 });
        return runId;
      };
      const untouched = async (runId: string, nodeId: string): Promise<void> => {
        expect((await deps.storage.getRun(runId))?.metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
        expect((await deps.storage.listEvents(runId)).filter((e) => e.type === 'conversation.closed')).toEqual([]);
        expect(await deps.storage.getInterruptByNode(runId, nodeId), 'still open').toBeTruthy();
      };
      const close = (runId: string, nodeId: string) => writer2.post(onRun(tenantId, runId, `/interrupts/${nodeId}`), { resumeValue: { operation: 'close' } });

      // The parent's copy of a nested run's gate is not a place to answer.
      const parentRun = await waiting(await scheduled(await jobFor(outer)));
      expect((await deps.storage.getInterruptByNode(parentRun, 'child'))?.kind).toBe('conversation');
      const copy = await close(parentRun, 'child');
      expect(copy.status, JSON.stringify(copy.body)).toBe(409);
      expect(copy.body.message).toMatch(/^This step is waiting on a sub-workflow's own gate/);
      await untouched(parentRun, 'child');

      // A conversation this colleague may not see.
      const hidden = await waiting(await scheduled(await jobFor(gated)));
      const { conversationId } = (await deps.storage.getInterruptByNode(hidden, 'gate'))!.data as { conversationId: string };
      await ensureConversationMeta(tenantId, conversationId, { type: 'agent', ownerUserId: writerId });
      const refused = await close(hidden, 'gate');
      expect(refused.status, JSON.stringify(refused.body)).toBe(404);
      await untouched(hidden, 'gate');
    });

    it('a colleague who closes a dispatched child\'s gate hands their value to the parent, so the parent is not the owner\'s either', async () => {
      const { tenantId, writer, writer2, writerId, canvases, jobFor, scheduled } = await fixture();
      const save = async (workflowId: string, nodes: unknown[], edges: unknown[] = []): Promise<void> => {
        const made = await writer.post('/host/openwop-app/workflows', { workflowId, nodes, edges });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
      };
      const [plain, gated, parent] = [uniq('wf.plain'), uniq('wf.child-gate'), uniq('wf.fan-out')];
      await save(plain, [{ nodeId: 'n', typeId: 'core.noop' }]);
      await save(gated, [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }]);
      await save(parent, [
        { nodeId: 'sup', typeId: 'core.orchestrator.supervisor', config: { mockDispatchPlan: [{ kind: 'next-worker', nextWorkerIds: [plain, gated] }, { kind: 'terminate', reason: 'done' }] } },
        { nodeId: 'dispatch', typeId: 'core.dispatch', config: { fanOutPolicy: 'parallel', joinPolicy: { mode: 'wait-all', onChildFailure: 'collect' } } },
        { nodeId: 'look', typeId: NODE },
      ], [
        { edgeId: 'e1', sourceNodeId: 'sup', targetNodeId: 'dispatch' },
        { edgeId: 'e2', sourceNodeId: 'dispatch', sourcePort: 'dispatched', targetNodeId: 'look' },
      ]);
      const jobId = await jobFor(parent);
      const outcome = { canvasId: canvases.mine };
      const close = (who: Client) => (runId: string) => who.post(onRun(tenantId, runId, '/interrupts/gate'), { resumeValue: { operation: 'close', outcome } });
      const byLink = async (runId: string) => client().post(`/interrupts/${(await deps.storage.getInterruptByNode(runId, 'gate'))!.token}`, { resumeValue: outcome });
      for (const [closeIt, expected, mark] of [[close(writer), OWNER_RUN, undefined], [close(writer2), COLLEAGUE_RUN, true], [byLink, COLLEAGUE_RUN, true]] as const) {
        const parentRun = await scheduled(jobId);
        await vi.waitFor(async () => expect((await deps.storage.getRun(parentRun))?.status).toMatch(/^waiting/), { timeout: 20_000 });
        const child = (await deps.storage.listRunsByParent(parentRun)).find((r) => r.workflowId === gated);
        if (!child) throw new Error('fixture: the gated child was dispatched');
        expect(child.metadata).toMatchObject({ orgScopeSubject: writerId });
        expect(child.metadata).not.toHaveProperty('actingUserId');
        const closed = await closeIt(child.runId);
        expect(closed.status, JSON.stringify(closed.body)).toBe(200);
        expect(await saw(parentRun)).toEqual(expected);
        for (const id of [child.runId, parentRun]) expect((await deps.storage.getRun(id))?.metadata?.[STARTED_BY_OTHER_KEY]).toBe(mark);
        // The child names its person only as its cause. Their fork acts as them, so it must
        // keep the mark; a colleague's fork is the colleague's own.
        for (const [who, kept] of [[writer, mark], [writer2, undefined]] as const) {
          const forked = await who.post(onRun(tenantId, child.runId, ':fork'), { mode: 'branch', fromSeq: 0 });
          expect(forked.status, JSON.stringify(forked.body)).toBe(201);
          expect((await deps.storage.getRun(bareRunId(forked.body.runId!)))?.metadata?.[STARTED_BY_OTHER_KEY]).toBe(kept);
        }
      }
    });

    it('the mark goes up to every run that waits, and not to a fork\'s source, another tenant\'s run, or round a loop', async () => {
      type Row = { runId: string; tenantId: string; metadata: Record<string, unknown>; parentRunId?: string; forkMode?: 'branch' };
      const marked = async (rows: Row[]): Promise<string[]> => {
        const writes: string[] = [];
        const byId = new Map(rows.map((r) => [r.runId, r]));
        await markClosedByOther({
          getRun: async (id) => { const r = byId.get(id); return r ? { ...r, workflowId: 'wf', status: 'running', inputs: {}, configurable: {}, createdAt: '', updatedAt: '' } : null; },
          mergeRunMetadata: async (id, patch) => { expect(patch).toEqual({ [STARTED_BY_OTHER_KEY]: true }); writes.push(id); return true; },
        }, rows[0]!);
        return writes;
      };
      const child: Row = { runId: 'c', tenantId: 't', metadata: { orgScopeSubject: 'u' }, parentRunId: 'p' };
      const parent: Row = { runId: 'p', tenantId: 't', metadata: { orgScopeSubject: 'u' }, parentRunId: 'g' };
      const top: Row = { runId: 'g', tenantId: 't', metadata: { actingUserId: 'u' } };
      expect(await marked([child, parent, top])).toEqual(['c', 'p', 'g']);
      expect(await marked([child, { ...parent, metadata: {} }, top]), 'a run for nobody is passed over, not a stop').toEqual(['c', 'g']);
      expect(await marked([child, { ...parent, forkMode: 'branch' }, top])).toEqual(['c', 'p']);
      expect(await marked([child, { ...parent, tenantId: 'other' }, top])).toEqual(['c']);
      expect(await marked([child, { ...parent, parentRunId: 'c' }])).toEqual(['c', 'p']);
    });

    it('a channel turn names the owner as its caller, but an outside sender is not the owner', async () => {
      const { writerId, writer2Id, chat, jobFor, scheduled } = await chatFixture();
      const runId = await scheduled(await jobFor(chat));
      await vi.waitFor(async () => expect((await deps.storage.getRun(runId))?.status).toMatch(/^waiting/), { timeout: 20_000 });
      const interrupt = await deps.storage.getInterruptByNode(runId, 'gate');
      if (!interrupt) throw new Error('fixture: the gate is open');
      // `close` calls back inside the turn, so the answer the turn gives is readable here.
      const inTurn = async (host: ConversationHostDeps): Promise<boolean | undefined> => {
        let answer: boolean | undefined;
        await handleConversationResolve(deps.storage, interrupt, { operation: 'close' }, async () => { answer = inRunStartedByOther(); }, host);
        return answer;
      };
      expect(await inTurn({ callerPrincipal: writerId })).toBe(false);
      expect(await inTurn({ callerPrincipal: writerId, toolScope: { mode: 'narrow' } })).toBe(true);
      expect(await inTurn({ callerPrincipal: writer2Id })).toBe(true);
      expect(await inTurn({})).toBe(true);
    });
  });

  it('a schedule somebody takes over is theirs: the mark goes with its old person, unless such a run or turn made the change', async () => {
    const { tenantId, writer2, writer2Id, writerId } = await workspace();
    const marked = async (extra: Record<string, unknown> = {}, enabled = true): Promise<string> => {
      const r = await registerJob({ jobId: uniq('marked'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', enabled, metadata: { actingUserId: writerId, [STARTED_BY_OTHER_KEY]: true, ...extra } });
      if (!r.ok) throw new Error('fixture: registerJob refused');
      return r.job.jobId;
    };
    const retargeted = await marked();
    expect((await writer2.patch(`${S}/${retargeted}`, { workflowId: 'wf.b' })).status).toBe(200);
    // Re-armed after its person was removed from the workspace.
    const rearmed = await marked({ disabledReason: ACTING_MEMBER_REMOVED }, false);
    await updateJob(rearmed, { enabled: true, actingUserId: writer2Id });
    for (const id of [retargeted, rearmed]) {
      const metadata = (await getJob(id))?.metadata;
      expect(metadata?.actingUserId).toBe(writer2Id);
      expect(metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
    }
    // Control: a change that names no person leaves the mark.
    const kept = await marked();
    await updateJob(kept, { cronExpr: '0 10 * * *' });
    expect((await getJob(kept))?.metadata?.[STARTED_BY_OTHER_KEY]).toBe(true);
    await withTurnStarter(true, () => updateJob(retargeted, { actingUserId: writerId }));
    expect((await getJob(retargeted))?.metadata).toMatchObject({ actingUserId: writerId, [STARTED_BY_OTHER_KEY]: true });
  });

  it('a held slot refused to a Viewer starts nothing on either door, and the owner\'s own approval is still theirs', async () => {
    const { tenantId, writer, writerId, viewer } = await workspace();
    const workflowId = uniq('wf.refused');
    expect((await writer.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'n', typeId: 'core.noop' }], edges: [] })).status).toBe(201);
    const { rosterId } = (await writer.post('/host/openwop-app/roster', { persona: uniq('refused'), agentRef: { agentId: 'core.openwop.agents.brief-writer' } })).body;
    if (!rosterId) throw new Error('fixture: no roster entry');
    await upsertAgentProfile(tenantId, rosterId, { roleKey: 'held', autonomy: { specLevel: 'recommend' }, hitl: [workflowId] });
    const runs = async (): Promise<number> => (await deps.storage.listRuns({ tenantId, workflowId })).length;
    for (const door of [(id: string) => `/host/openwop-app/approvals/${encodeURIComponent(id)}/claim`, (id: string) => `/host/openwop-app/reviews/${encodeURIComponent(`approval:${id}`)}/actions/approve`]) {
      const r = await registerJob({ jobId: uniq('refused'), tenantId, cronExpr: '0 9 * * *', rosterId, workflowId, metadata: { actingUserId: writerId } });
      if (!r.ok) throw new Error('fixture: registerJob refused');
      expect(await fireJob(deps, r.job, { trigger: 'schedule', applyBudget: false })).toEqual({ skipped: 'awaiting-approval' });
      const held = (await listApprovals(tenantId, 'pending')).find((a) => a.scheduleJobId === r.job.jobId);
      const before = await runs();
      const refused = await viewer.post(door(held!.approvalId), {});
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.message).toBe('Missing required scope: approvals:respond');
      expect(await runs()).toBe(before);
      expect((await getJob(r.job.jobId))?.metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
      const approved = await writer.post(door(held!.approvalId), {});
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect((await deps.storage.getRun(bareRunId(approved.body.runId!)))?.metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
    }
  });

  it('the owner of a marked schedule with stored inputs cannot point it at another workflow', async () => {
    const { tenantId, writer, writerId } = await workspace();
    const r = await registerJob({ jobId: uniq('marked-inputs'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', inputs: { k: 1 }, metadata: { actingUserId: writerId, [STARTED_BY_OTHER_KEY]: true } });
    if (!r.ok) throw new Error('fixture: registerJob refused');
    const refused = await writer.patch(`${S}/${r.job.jobId}`, { workflowId: 'wf.b' });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe(FEATURE_MANAGED);
    const job = await getJob(r.job.jobId);
    expect(job).toMatchObject({ workflowId: 'wf.a', inputs: { k: 1 } });
    expect(job?.metadata).toMatchObject({ actingUserId: writerId, [STARTED_BY_OTHER_KEY]: true });
  });

  it('in the store, the same person naming themselves again keeps the mark while inputs are stored; otherwise it goes', async () => {
    const markAfter = async (inputs: Record<string, unknown> | undefined, actor: string): Promise<unknown> => {
      const r = await registerJob({ jobId: uniq('keeps'), tenantId: uniq('t'), cronExpr: '0 9 * * *', workflowId: 'wf.a', ...(inputs ? { inputs } : {}), metadata: { actingUserId: 'user:one', [STARTED_BY_OTHER_KEY]: true } });
      if (!r.ok) throw new Error('fixture: registerJob refused');
      const job = await updateJob(r.job.jobId, { workflowId: 'wf.b', actingUserId: actor });
      expect(job).toMatchObject({ workflowId: 'wf.b', metadata: { actingUserId: actor } });
      return job?.metadata?.[STARTED_BY_OTHER_KEY];
    };
    expect(await markAfter({ k: 1 }, 'user:one'), 'same person, stored inputs').toBe(true);
    expect(await markAfter(undefined, 'user:one'), 'same person, no inputs').toBeUndefined();
    expect(await markAfter({ k: 1 }, 'user:two'), 'a new person').toBeUndefined();
  });

  it('approving your own held slot counts as yours under the older spelling a schedule can carry, on both doors', async () => {
    const me = client();
    const subject = `oidc:held-${uniq('s')}`;
    await me.post('/host/openwop-app/test/login', { subject, email: `${uniq('held')}@acme.test` });
    const workflowId = uniq('wf.held');
    expect((await me.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }], edges: [] })).status).toBe(201);
    const roster = await me.post('/host/openwop-app/roster', { persona: uniq('held'), agentRef: { agentId: 'core.openwop.agents.brief-writer' } });
    expect(roster.status, JSON.stringify(roster.body)).toBe(201);
    const { tenantId, rosterId } = roster.body;
    if (!tenantId || !rosterId) throw new Error(`no roster entry in ${JSON.stringify(roster.body)}`);
    await upsertAgentProfile(tenantId, rosterId, { roleKey: 'held', autonomy: { specLevel: 'recommend' }, hitl: [workflowId] });
    const doors = [(id: string) => `/host/openwop-app/approvals/${encodeURIComponent(id)}/claim`, (id: string) => `/host/openwop-app/reviews/${encodeURIComponent(`approval:${id}`)}/actions/approve`];
    for (const door of doors) {
      for (const [actor, mark] of [[subject, undefined], ['oidc:someone-else', true]] as const) {
        const r = await registerJob({ jobId: uniq('held'), tenantId, cronExpr: '0 9 * * *', rosterId, workflowId, metadata: { actingUserId: actor } });
        if (!r.ok) throw new Error('fixture: registerJob refused');
        expect(await fireJob(deps, r.job, { trigger: 'schedule', applyBudget: false })).toEqual({ skipped: 'awaiting-approval' });
        const held = (await listApprovals(tenantId, 'pending')).find((a) => a.scheduleJobId === r.job.jobId);
        const approved = await me.post(door(held!.approvalId), {});
        expect(approved.status, JSON.stringify(approved.body)).toBe(200);
        const metadata = (await deps.storage.getRun(bareRunId(approved.body.runId!)))?.metadata;
        expect(metadata?.actingUserId).toBe(actor);
        expect(metadata?.[STARTED_BY_OTHER_KEY], `${door('x')} as ${actor}`).toBe(mark);
      }
    }
  });

  it('a message into your own gate counts as yours under the older spelling a schedule can carry', async () => {
    const me = client();
    const subject = `oidc:turn-${uniq('s')}`;
    await me.post('/host/openwop-app/test/login', { subject, email: `${uniq('turn')}@acme.test` });
    const workflowId = uniq('wf.turn');
    expect((await me.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }], edges: [] })).status).toBe(201);
    const { tenantId } = (await me.post(S, { owner: 'me', cronExpr: '0 9 * * *', workflowId })).body;
    if (!tenantId) throw new Error('fixture: the personal schedule names its tenant');
    for (const [actor, mark] of [[subject, undefined], ['oidc:someone-else', true]] as const) {
      const r = await registerJob({ jobId: uniq('turn'), tenantId, cronExpr: '0 9 * * *', workflowId, metadata: { actingUserId: actor } });
      if (!r.ok) throw new Error('fixture: registerJob refused');
      const out = await fireJob(deps, r.job, { trigger: 'schedule', applyBudget: false });
      if (!('runId' in out)) throw new Error(`skipped: ${out.skipped}`);
      const runId = bareRunId(out.runId);
      await vi.waitFor(async () => expect((await deps.storage.getRun(runId))?.status).toMatch(/^waiting/), { timeout: 20_000 });
      // Closing is the turn whose answer the run records.
      const closed = await me.post(onRun(tenantId, runId, '/interrupts/gate'), { resumeValue: { operation: 'close' } });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect((await deps.storage.getRun(runId))?.metadata?.[STARTED_BY_OTHER_KEY], actor).toBe(mark);
    }
  });

  it('in a shared workspace an older spelling may be another person\'s, so it is not the owner on any door; the current one is', async () => {
    const me = client();
    const subject = `oidc:shared-${uniq('s')}`;
    const myId = (await me.post('/host/openwop-app/test/login', { subject, email: `${uniq('shared')}@acme.test` })).body.user?.userId;
    if (!myId) throw new Error('fixture: the login names its user');
    const { tenantId } = await workspace();
    await createMember({ orgId: tenantId, tenantId, displayName: 'me', subject: myId, roles: ['admin'] });
    expect((await me.post(`/host/openwop-app/workspaces/${encodeURIComponent(tenantId)}/switch`)).status).toBe(200);
    const workflowId = uniq('wf.shared');
    expect((await me.post('/host/openwop-app/workflows', { workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }], edges: [] })).status).toBe(201);
    const roster = await me.post('/host/openwop-app/roster', { persona: uniq('shared'), agentRef: { agentId: 'core.openwop.agents.brief-writer' } });
    const { rosterId } = roster.body;
    if (!rosterId) throw new Error(`no roster entry in ${JSON.stringify(roster.body)}`);
    await upsertAgentProfile(tenantId, rosterId, { roleKey: 'held', autonomy: { specLevel: 'recommend' }, hitl: [workflowId] });
    const jobAs = async (actor: string, extra: { rosterId?: string } = {}): Promise<ScheduledJob> => {
      const r = await registerJob({ jobId: uniq('shared'), tenantId, cronExpr: '0 9 * * *', workflowId, ...extra, metadata: { actingUserId: actor } });
      if (!r.ok) throw new Error('fixture: registerJob refused');
      return r.job;
    };
    const markOf = async (runId: string): Promise<unknown> => (await deps.storage.getRun(bareRunId(runId)))?.metadata?.[STARTED_BY_OTHER_KEY];
    for (const [actor, mark] of [[myId, undefined], [subject, true]] as const) {
      const pressed = await me.post(`${S}/${(await jobAs(actor)).jobId}/trigger`);
      expect(await markOf(pressed.body.runId!), `Run now as ${actor}`).toBe(mark);
      const fired = await fireJob(deps, await jobAs(actor), { trigger: 'schedule', applyBudget: false });
      if (!('runId' in fired)) throw new Error(`skipped: ${fired.skipped}`);
      const gated = bareRunId(fired.runId);
      await vi.waitFor(async () => expect((await deps.storage.getRun(gated))?.status).toMatch(/^waiting/), { timeout: 20_000 });
      const closed = await me.post(onRun(tenantId, gated, '/interrupts/gate'), { resumeValue: { operation: 'close' } });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      expect(await markOf(gated), `closed as ${actor}`).toBe(mark);
      for (const door of [(id: string) => `/host/openwop-app/approvals/${encodeURIComponent(id)}/claim`, (id: string) => `/host/openwop-app/reviews/${encodeURIComponent(`approval:${id}`)}/actions/approve`]) {
        const job = await jobAs(actor, { rosterId });
        expect(await fireJob(deps, job, { trigger: 'schedule', applyBudget: false })).toEqual({ skipped: 'awaiting-approval' });
        const held = (await listApprovals(tenantId, 'pending')).find((a) => a.scheduleJobId === job.jobId);
        const approved = await me.post(door(held!.approvalId), {});
        expect(approved.status, JSON.stringify(approved.body)).toBe(200);
        expect(await markOf(approved.body.runId!), `${door('x')} as ${actor}`).toBe(mark);
      }
      // A caller that names no spellings: the ids that may only refuse (ADR 1355) do not make the approver the owner.
      const job = await jobAs(actor, { rosterId });
      expect(await fireJob(deps, job, { trigger: 'schedule', applyBudget: false })).toEqual({ skipped: 'awaiting-approval' });
      const held = (await listApprovals(tenantId, 'pending')).find((a) => a.scheduleJobId === job.jobId);
      const decider = mintDeciderIdentity({ ref: myId, grantIds: [myId], alsoKnownAs: [subject] });
      expect(decider.refuseIds).toContain(actor);
      const claimed = await claimApproval(deps, { tenantId, decider }, held!.approvalId);
      expect(await markOf(claimed.runId!), `approved without spellings as ${actor}`).toBe(mark);
    }
  });

  it('a client can neither set nor clear the mark on a schedule', async () => {
    const { tenantId, writer, writerId } = await workspace();
    const made = idOf(await writer.post(S, { cronExpr: '0 9 * * *', workflowId: 'wf.a', metadata: { label: 'x', [STARTED_BY_OTHER_KEY]: true } }));
    expect((await getJob(made))?.metadata).toMatchObject({ label: 'x' });
    expect((await getJob(made))?.metadata).not.toHaveProperty([STARTED_BY_OTHER_KEY]);
    const r = await registerJob({ jobId: uniq('marked'), tenantId, cronExpr: '0 9 * * *', workflowId: 'wf.a', metadata: { actingUserId: writerId, [STARTED_BY_OTHER_KEY]: true } });
    const marked = r.ok ? r.job.jobId : '';
    expect((await writer.patch(`${S}/${marked}`, { metadata: { label: 'y', [STARTED_BY_OTHER_KEY]: false } })).status).toBe(200);
    expect((await getJob(marked))?.metadata).toMatchObject({ label: 'y', [STARTED_BY_OTHER_KEY]: true });
  });

  it('matches the starter by every spelling of one person; an unknown starter or actor is not the owner', () => {
    expect(startedByOtherStamp('oidc:a', ['user:1', 'oidc:a'])).toEqual({});
    for (const [actor, starter] of [['oidc:a', ['user:1']], ['oidc:a', undefined], [undefined, ['user:1']]] as const) {
      expect(startedByOtherStamp(actor, starter)).toEqual({ [STARTED_BY_OTHER_KEY]: true });
    }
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

  it('a run can have a key\'s limits and the "not the owner\'s own" mark at once: each step, child, fork and turn obeys both', async () => {
    interface Look { runId: string; actor: string | undefined; marked: boolean; limited: boolean; mine: boolean; started?: string }
    let mineId = '';
    const looks: Look[] = [];
    const [typeId, both, leaf] = [uniq('test.both-rules'), uniq('both'), uniq('leaf')];
    getNodeRegistry().register({
      typeId,
      version: '1.0.0',
      async execute(ctx) {
        const look: Look = { runId: ctx.runId, actor: ctx.actingUserId, marked: inRunStartedByOther(), limited: currentRunLimits() !== undefined, mine: await ctx.canvas!.read(mineId).then(() => true, () => false) };
        if (ctx.nodeId === 'start') {
          const started = await startWorkflowRun(deps, { tenantId: ctx.tenantId, workflowId: leaf, ...(ctx.actingUserId ? { metadata: { actingUserId: ctx.actingUserId } } : {}) });
          if (started) look.started = bareRunId(started);
        }
        looks.push(look);
        return { status: 'success', outputs: { output: null } };
      },
    });
    const { tenantId, writer, writerId, writer2, writer2Id, wideKey, wideSubject } = await wideKeyScene({ typeId });
    mineId = (await createCanvasForTenant(tenantId, { canvasTypeId: 'doc', initialState: { a: 1 }, ownerSubject: { kind: 'user', id: writerId } })).canvasId;
    expect((await writer.post(W, { workflowId: leaf, nodes: [{ nodeId: 'leaf', typeId }], edges: [] })).status).toBe(201);
    const made = await wideKey.post(W, {
      workflowId: both,
      nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: { prompt: 'x' } }, { nodeId: 'start', typeId }, { nodeId: 'nested', typeId: 'core.subWorkflow', config: { workflowId: leaf } }],
      edges: [{ edgeId: 'e1', sourceNodeId: 'gate', targetNodeId: 'start' }, { edgeId: 'e2', sourceNodeId: 'start', targetNodeId: 'nested' }],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const atGate = async (): Promise<string> => {
      const runId = await startWorkflowRun(deps, { tenantId, workflowId: both, inputs: { provider: 'mock', model: 'mock-1' }, metadata: { actingUserId: writerId } });
      if (!runId) throw new Error('no run started');
      await vi.waitFor(async () => expect((await deps.storage.getRun(bareRunId(runId)))?.status).toMatch(/^waiting/), { timeout: 20_000 });
      return bareRunId(runId);
    };
    const stored = async (runId: string) => {
      const metadata = (await deps.storage.getRun(runId))?.metadata;
      return { actor: metadata?.actingUserId, keys: runLimitsOf(metadata)?.keys, marked: metadata?.[STARTED_BY_OTHER_KEY] === true };
    };

    // The run acts as the key. Its person closing their own gate still adds no mark.
    for (const [closer, marked] of [[writer, false], [writer2, true]] as const) {
      const runId = await atGate();
      looks.length = 0;
      const closed = await closer.post(onRun(tenantId, runId, '/interrupts/gate'), { resumeValue: { operation: 'close', outcome: 'go' } });
      expect(closed.status, JSON.stringify(closed.body)).toBe(200);
      await vi.waitFor(async () => expect((await deps.storage.getRun(runId))?.status).toBe('completed'), { timeout: 20_000 });
      const started = looks.find((l) => l.runId === runId)?.started;
      if (!started) throw new Error('the step started no run');
      await vi.waitFor(() => expect(looks.map((l) => l.runId)).toContain(started), { timeout: 20_000 });
      // The step, the run it started, and the nested workflow. The key is nobody's private
      // reader, so the person's own canvas stays closed with and without the mark.
      expect(looks).toHaveLength(3);
      for (const l of looks) expect(l, marked ? 'a colleague closed the gate' : 'its person closed the gate').toMatchObject({ actor: wideSubject, limited: true, marked, mine: false });
      for (const l of looks) expect(await stored(l.runId)).toEqual({ actor: wideSubject, keys: [wideSubject], marked });
      if (!marked) continue;
      // A fork keeps the limits whoever makes it; only somebody else's fork drops the mark.
      for (const [who, keeps] of [[writer, true], [writer2, false]] as const) {
        const fork = await who.post(onRun(tenantId, runId, ':fork'), { mode: 'branch', fromSeq: 0 });
        expect(fork.status, JSON.stringify(fork.body)).toBe(201);
        expect(await stored(bareRunId(fork.body.runId!))).toEqual({ actor: wideSubject, keys: [wideSubject], marked: keeps });
      }
    }

    // One turn: the person's own message is theirs, a colleague's is not; the limits hold in both.
    let turn: { marked: boolean; limited: boolean } | undefined;
    registerExchangeObserver({ id: 'test.adr0787-both', afterExchange: () => { turn = { marked: inRunStartedByOther(), limited: currentRunLimits() !== undefined }; } });
    const runId = await atGate();
    const [gate] = await deps.storage.listOpenInterrupts(runId);
    if (!gate) throw new Error('the gate never opened');
    for (const [person, marked] of [[writerId, false], [writer2Id, true]] as const) {
      turn = undefined;
      await handleConversationResolve(deps.storage, gate, { operation: 'exchange', turn: { content: 'hi' } }, async () => undefined, { callerPrincipal: person, callerUserId: person, callerSpellings: [person] });
      expect(turn).toEqual({ marked, limited: true });
    }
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

  it('in a personal workspace the owner narrows nothing and a member narrows to their own role: started, child and forked runs', async () => {
    interface Asked { runId: string; actor: string | undefined; readA: boolean; writeA: boolean; readB: boolean; union: boolean }
    const asked: Asked[] = [];
    getNodeRegistry().register({
      typeId: 'test.asks-in-two-clients',
      version: '1.0.0',
      async execute(ctx) {
        const may = async (org: unknown, scope: 'workspace:read' | 'workspace:write') => ctx.actingUserId !== undefined && await holds(assertOrgScope(ctx.tenantId, ctx.actingUserId, String(org), scope));
        asked.push({
          runId: ctx.runId,
          actor: ctx.actingUserId,
          readA: await may(ctx.config?.a, 'workspace:read'),
          writeA: await may(ctx.config?.a, 'workspace:write'),
          readB: await may(ctx.config?.b, 'workspace:read'),
          union: ctx.actingUserId !== undefined && (await resolveTenantLevelScopes(ctx.tenantId, ctx.actingUserId)).scopes.includes('workspace:write'),
        });
        return { status: 'success', outputs: {} };
      },
    });
    /** The answer of the one run `start` leads to. */
    const answer = async (start: () => Promise<unknown>): Promise<Asked> => {
      const before = asked.length;
      const started = await start();
      for (let i = 0; i < 400 && asked.length === before; i++) await new Promise((r) => setTimeout(r, 10));
      expect(asked.length, `one run asked: ${JSON.stringify(started)}`).toBe(before + 1);
      return asked[before]!;
    };
    const OWNER = { readA: true, writeA: true, readB: true, union: true };
    const MEMBER = { readA: true, writeA: false, readB: false, union: false };

    // Someone's own workspace, with no member row for them, and a viewer of its first client.
    const home = `user:${uniq('home')}`;
    const principalId = `oidc:${uniq('person')}`;
    const { userId: owner } = await resolveCanonicalUserForTenant({ homeTenant: home, principalId, source: 'oidc' });
    const a = (await createOrg({ tenantId: home, createdBy: owner, name: 'A' })).orgId;
    const b = (await createOrg({ tenantId: home, createdBy: owner, name: 'B' })).orgId;
    const guestPrincipal = `oidc:${uniq('guest')}`;
    const guest = userIdFor(home, guestPrincipal);
    for (const orgId of [home, a]) await createMember({ orgId, tenantId: home, displayName: 'Guest', subject: guest, roles: ['viewer'] });

    // The owner's key writes the workflow, and one that starts it.
    const own = await issueApiKey({ tenantId: home, name: 'own', createdBy: owner, scopes: ['*'] });
    const subject = `apikey:${own.key.keyId}`;
    const [byKey, parent, byPerson] = [uniq('asks'), uniq('parent'), uniq('person-asks')];
    const asks = (workflowId: string) => ({ workflowId, metadata: { name: 'asks' }, edges: [], nodes: [{ nodeId: 'a', typeId: 'test.asks-in-two-clients', config: { a, b } }] });
    const save = async (c: Client, body: unknown): Promise<void> => {
      const r = await c.post(W, body);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    };
    await save(keyClient(own.token), asks(byKey));
    await save(keyClient(own.token), { workflowId: parent, metadata: { name: 'p' }, edges: [], nodes: [{ nodeId: 'a', typeId: 'core.subWorkflow', config: { workflowId: byKey } }] });
    const start = (workflowId: string, person: string, startedBy?: string) => () =>
      startWorkflowRun(deps, { tenantId: home, workflowId, metadata: { actingUserId: person }, ...(startedBy ? { startedBy } : {}) });

    for (const [person, want] of [[owner, OWNER], [guest, MEMBER]] as const) {
      expect(await answer(start(byKey, person)), `started for ${person}`).toMatchObject({ ...want, actor: subject });
      expect(await answer(start(parent, person)), `child of a run for ${person}`).toMatchObject({ ...want, actor: subject });
    }
    expect(await answer(start(byKey, 'user:nobody-here')), 'someone with no role there').toMatchObject({ readA: false, writeA: false, readB: false, union: false });

    // The owner signs in first: the test login makes the first arrival the workspace's founder.
    const me = client();
    expect((await me.post('/host/openwop-app/test/login', { subject: principalId, tenantId: home })).body.user?.userId).toBe(owner);
    const them = client();
    expect((await them.post('/host/openwop-app/test/login', { subject: guestPrincipal, tenantId: home, sharedWorkspace: true })).body.user?.userId).toBe(guest);
    const { runId } = await answer(start(byKey, guest));
    const fork = (c: Client) => async () => {
      const r = await c.post(`/runs/${home}~2F${runId}:fork`, { mode: 'replay', fromSeq: 0 });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body;
    };
    expect(await answer(fork(them)), 'the member forks it').toMatchObject({ ...MEMBER, actor: subject });
    expect(await answer(fork(me)), 'the owner forks it: their own rights count, not the member\'s').toMatchObject({ ...OWNER, actor: subject });

    // The other way round: a member's key starts what the owner wrote.
    const theirs = await issueApiKey({ tenantId: home, name: 'theirs', createdBy: guest, scopes: ['*'] });
    await save(me, asks(byPerson));
    expect(await answer(start(byPerson, owner, `apikey:${theirs.key.keyId}`)), 'the member\'s key, for the owner').toMatchObject({ ...MEMBER, actor: `apikey:${theirs.key.keyId}` });
  });

  it('outside a limited run nobody\'s rights move', async () => {
    const { tenantId, writerId, key, workflowId } = await scene();
    expect((await key.post(W, def(workflowId, 'second'))).status).toBe(201);
    expect((await resolveEffectiveAccess(tenantId, { subject: writerId, orgId: tenantId })).scopes).toContain(NEED);
  });
});
