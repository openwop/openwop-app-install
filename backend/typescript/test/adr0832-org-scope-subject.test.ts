/**
 * ADR 0832 D3 — `orgScopeSubject`, the member who CAUSED a run that acts for
 * nobody. It must NARROW (bound which orgs the run's surfaces reach) and must
 * never GRANT. This file pins both halves:
 *
 *  - stamped: reserved against callers, stamped from `startWorkflowRun`'s
 *    explicit parameter, inherited by a sub-workflow child from its parent's
 *    person, recorded on a materialized kanban WorkItem from the run scope;
 *  - never a grant: the toggle resolver does not see it (a closed-beta listing
 *    is a grant), and a static scan holds every reader of the field to a known
 *    list, so a new reader is a review, not an accident. The reader list is
 *    checked BOTH ways: a listed file that no longer reads the field is a stale
 *    entry and fails (it would otherwise admit an unreviewed reader later).
 *
 * Tracker TST-BOS-2. Sabotage-witnessed (w62): red when the field stops being
 * reserved, runStarter stops stamping it, a child stops inheriting the parent's
 * person or receives it as the actor, a WorkItem takes `requestedBy` from node
 * args, the toggle resolver sees the causing member, an unlisted file reads the
 * field, or a source-shape lane stamps the wrong person.
 */
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { startWorkflowRun, type StartRunDeps } from '../src/host/runStarter.js';
import { dispatchSubWorkflow, setSubWorkflowDispatcher } from '../src/executor/subWorkflowDispatcher.js';
import { createKanbanSurface } from '../src/host/kanbanSurface.js';
import { createBoard, getWorkItem } from '../src/host/kanbanService.js';
import { createMember } from '../src/host/accessControlService.js';
import { registerFeatureSurface, buildFeatureSurfaces } from '../src/host/featureSurfaces.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { createHostAdapterSuite, type HostAdapterSuite } from '../src/host/index.js';
import { declaredPathList } from './helpers/featureRatchetTables.js';

const TENANT = 'adr0832-subject';
let storage: Storage;

const definitionOf = (id: string): WorkflowDefinition => ({ workflowId: id, nodes: [], edges: [], variables: [] });
let hostSuite: HostAdapterSuite;

beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-adr0832-')) });
  hostSuite = {
    ...createHostAdapterSuite({ storage }),
    workflowCatalog: { getWorkflow: async (id: string) => ({ workflowId: id, definition: definitionOf(id) }) },
    providerPolicyResolver: { resolveForRun: async () => [] },
  };
  setSubWorkflowDispatcher({ storage, hostSuite, executeRun: async () => ({}) });
});
afterAll(async () => { __resetHostExtPersistence(); await storage.close(); });

const meta = async (runId: string | null): Promise<Record<string, unknown>> =>
  ((await storage.getRun(runId!))?.metadata ?? {}) as Record<string, unknown>;

describe('stamping', () => {
  it('startWorkflowRun stamps the explicit parameter and strips a caller-supplied value', async () => {
    const deps: StartRunDeps = { storage, hostSuite };
    const forged = await startWorkflowRun(deps, { tenantId: TENANT, workflowId: 'wf.a', metadata: { orgScopeSubject: 'user:forged' } });
    expect((await meta(forged)).orgScopeSubject).toBeUndefined();
    const stamped = await startWorkflowRun(deps, { tenantId: TENANT, workflowId: 'wf.a', metadata: { orgScopeSubject: 'user:forged' }, orgScopeSubject: 'user:poster' });
    expect((await meta(stamped)).orgScopeSubject).toBe('user:poster');
    expect((await meta(stamped)).actingUserId, 'the causing member is not the actor').toBeUndefined();
  });

  it('who started the run is stamped only by the host, and only beside a person (ADR 1211 D5.1)', async () => {
    const deps: StartRunDeps = { storage, hostSuite };
    const start = async (input: { orgScopeSubject?: string; orgScopeSubjectStartedRun?: true }): Promise<unknown> =>
      (await meta(await startWorkflowRun(deps, { tenantId: TENANT, workflowId: 'wf.a', metadata: { orgScopeSubjectStartedRun: true }, ...input }))).orgScopeSubjectStartedRun;
    expect(await start({ orgScopeSubject: 'user:poster' }), 'forged').toBeUndefined();
    expect(await start({ orgScopeSubjectStartedRun: true })).toBeUndefined();
    expect(await start({ orgScopeSubject: 'user:clicker', orgScopeSubjectStartedRun: true })).toBe(true);
  });

  const parent = async (runId: string, metadata: Record<string, unknown>): Promise<void> => {
    const now = new Date().toISOString();
    const run: RunRecord = { runId, workflowId: 'wf.parent', tenantId: TENANT, status: 'running', inputs: {}, metadata, configurable: {}, createdAt: now, updatedAt: now };
    await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
  };

  it('a sub-workflow child carries its parent person as orgScopeSubject, never as actor', async () => {
    await parent('p-actor', { actingUserId: 'user:parent' });
    const r = await dispatchSubWorkflow({ parentRunId: 'p-actor', parentTenantId: TENANT, childWorkflowId: 'wf.child', parentNodeId: 'n', waitForCompletion: false, childMetadata: { orgScopeSubject: 'user:handoff-forge' } });
    const child = await meta(r.childRunId);
    expect(child.orgScopeSubject).toBe('user:parent');
    expect(child.actingUserId).toBeUndefined();
  });

  it('…and a grandchild inherits the same person through an actorless parent', async () => {
    await parent('p-subject', { orgScopeSubject: 'user:poster' });
    const r = await dispatchSubWorkflow({ parentRunId: 'p-subject', parentTenantId: TENANT, childWorkflowId: 'wf.child', parentNodeId: 'n', waitForCompletion: false });
    expect((await meta(r.childRunId)).orgScopeSubject).toBe('user:poster');
  });

  it('a child counts its person as the starter only when its parent could open their files (ADR 1211 D5.1)', async () => {
    const child = async (id: string, metadata: Record<string, unknown>): Promise<unknown> => {
      await parent(id, metadata);
      const r = await dispatchSubWorkflow({ parentRunId: id, parentTenantId: TENANT, childWorkflowId: 'wf.child', parentNodeId: 'n', waitForCompletion: false, childMetadata: { orgScopeSubjectStartedRun: true } });
      return (await meta(r.childRunId)).orgScopeSubjectStartedRun;
    };
    expect(await child('p-started-actor', { actingUserId: 'user:parent' })).toBe(true);
    expect(await child('p-started-cause', { orgScopeSubject: 'user:clicker', orgScopeSubjectStartedRun: true })).toBe(true);
    expect(await child('p-armed', { orgScopeSubject: 'user:armed-it' })).toBeUndefined();
    expect(await child('p-nobody', { orgScopeSubjectStartedRun: true })).toBeUndefined();
  });

  it('a system parent (no person) yields a system child', async () => {
    await parent('p-system', {});
    const r = await dispatchSubWorkflow({ parentRunId: 'p-system', parentTenantId: TENANT, childWorkflowId: 'wf.child', parentNodeId: 'n', waitForCompletion: false });
    expect((await meta(r.childRunId)).orgScopeSubject).toBeUndefined();
  });

  it('a materialized WorkItem records the run person from the scope, not from node args', async () => {
    const board = await createBoard({ tenantId: TENANT, name: 'B' });
    const col = board.columns[0]!.id;
    // Writing a board takes `workspace:write` (ADR 0774 D5), so the requester is an Editor.
    await createMember({ tenantId: TENANT, orgId: TENANT, subject: 'user:requester', displayName: 'Requester', roles: ['editor'] });
    const kanban = createKanbanSurface({ tenantId: TENANT, runId: 'r', actingUserId: 'user:requester' });
    const out = await kanban.materializeWorkItems({
      boardId: board.id, scope: { kind: 'canvas.example', externalRef: 'c1' }, source: { kind: 'example.plan', id: 'p1', revision: '1' },
      items: [{ key: 'k1', title: 'T', columnId: col }], idempotencyKey: 'idem-1', requestedBy: 'user:forged',
    });
    expect((await getWorkItem(out.workItems[0]!.workItemId))?.requestedBy).toBe('user:requester');
    expect(JSON.stringify(out), 'the person id is not echoed into run outputs').not.toContain('user:requester');
  });

  it('a system run cannot name a requester through node args', async () => {
    const board = await createBoard({ tenantId: TENANT, name: 'B2' });
    const kanban = createKanbanSurface({ tenantId: TENANT, runId: 'r' });
    const out = await kanban.materializeWorkItems({
      boardId: board.id, scope: { kind: 'canvas.example', externalRef: 'c2' }, source: { kind: 'example.plan', id: 'p2', revision: '1' },
      items: [{ key: 'k1', title: 'T', columnId: board.columns[0]!.id }], idempotencyKey: 'idem-2', requestedBy: 'user:forged',
    });
    expect((await getWorkItem(out.workItems[0]!.workItemId))?.requestedBy).toBeUndefined();
  });

  it('a handoff record cannot name the child subject when the parent has no person', async () => {
    await parent('p-system-2', {});
    const r = await dispatchSubWorkflow({ parentRunId: 'p-system-2', parentTenantId: TENANT, childWorkflowId: 'wf.child', parentNodeId: 'n', waitForCompletion: false, childMetadata: { orgScopeSubject: 'user:handoff-forge' } });
    expect((await meta(r.childRunId)).orgScopeSubject).toBeUndefined();
  });
});

describe('never a grant', () => {
  it('the toggle resolver does not see it: a closed-beta listing is not served to the causing member', async () => {
    const id = 'adr0832-beta-probe';
    registerToggleDefault({ id, status: 'off', bucketUnit: 'tenant', salt: id });
    await saveConfig({ id, status: 'beta', bucketUnit: 'tenant', salt: id, betaCohort: ['user:beta-person'] }, 'test');
    registerFeatureSurface(id, () => ({ ping: async () => ({ ok: true }) }));
    const asActor = buildFeatureSurfaces({ tenantId: TENANT, actingUserId: 'user:beta-person' })[id]!;
    await expect(asActor.ping!({})).resolves.toEqual({ ok: true });
    const asCause = buildFeatureSurfaces({ tenantId: TENANT, orgScopeSubject: 'user:beta-person' })[id]!;
    await expect(asCause.ping!({})).rejects.toMatchObject({ code: 'host_capability_disabled' });
  });

  it('every reader of orgScopeSubject (or runOrgScopeSubject) is on the reviewed list', () => {
    // A new reader must be a narrowing floor. Adding a file here is a review of
    // that claim; a reader that GRANTS on the value is the defect ADR 0832 D3 rules out.
    const READERS = new Set([
      'features/campaign-autopilot/scheduledLaunch.ts', // ADR 1246 P2: the member who scheduled a launch is read back to SHOW who did, and at fire time to RE-CHECK (assertRunOrgScope, cause) that they can still launch; never a grant
      'host/adsAdapter.ts', // ADR 1022: NARROWS only: with no actor, the causing member must hold the client write a person needs to spend on its ad account, and is recorded as a submitterCause, which only REFUSES a self-approval
      'host/accessControlService.ts', // runOrgScopeSubject — the floors' subject
      'host/workflowClientAccess.ts', // ADR 1132 D5: NARROWS only — a run lane's causing member is read as a `cause` (membership only) to filter another client's definitions; never a grant
      'host/featureSurfaces.ts', // the seam floor (via runOrgScopeSubject) and its resolveOne note
      'host/inMemorySurfaces.ts', // BundleScope field
      // ADR 1256 D2: NARROWS a sub-workflow to the person its own parent run acts for. That run's
      // `personalTenant` is read back only for the same person, in the same tenant; the cause grants nothing.
      // A person who started the run by hand from a board card is its person (NARROWS: such a run saw every contact).
      'host/actingRun.ts',
      'host/agentToolProvider.ts', // forwarded into the tool BundleScope
      'host/conversationToolLoop.ts', // read off the run row, forwarded
      'host/knowledgeSurface.ts', // forwarded as SubjectCaller.orgScopeSubject
      'host/subjectAccess.ts', // SubjectCaller field (documented: never read by filterReadable)
      'host/runDispatch.ts', // reserved key
      'features/goals/goalsService.ts', // ADR 0908 D2 (GL2CD-2): stamped: the minting person of a KEY-armed continuation (host-written job metadata, reserved from clients); narrows the fired run
      'features/goals/access.ts', // doc of the causedBy narrowing subject above
      'features/goals/surface.ts', // ADR 0908 D6 — the acting principal for the owner check, and the job's causing person when a run without an actor arms (narrows); create stamps ownership from the actor alone
      'host/runStarter.ts', // stamped from the explicit parameter
      'routes/runs.ts', // ADR 1211 D5.1: a fork DROPS `orgScopeSubjectStartedRun` (that person did not start the fork)
      // ADR 1211 D5.1 — the one reader that is NOT narrowing-only, reviewed: `runFileReader` answers the
      // person only when the host stamped `orgScopeSubjectStartedRun` (they pressed Run or approved it).
      // It lets that run read image files they can open themselves; what it makes stays in the project.
      'features/creative-briefs/surface.ts',
      'features/accessibility/surface.ts', // ADR 1211 D5.1: `runFileReader` for the image an alt text describes
      'host/hostEventDispatcher.ts', // stamped: trigger author
      'host/workflowComposeTool.ts', // stamped: approver
      'host/kanbanService.ts', // WorkItem.requestedBy doc
      'host/kanbanSurface.ts', // via runOrgScopeSubject
      'host/kanbanWorkItemDelivery.ts', // stamped: Run clicker or requestedBy
      // `runPersonHasWorkflowScope`: the board and canvas floors ask whether the run's person holds the
      // scope. A child run's person is also read as the owner of a personal workspace when its own
      // parent run was stamped so, for the same person; the stamp's grant, never the cause's.
      'host/workflowWriteAuthority.ts',
      'host/canvasSurface.ts', // stamped: invoking run's person
      'executor/executor.ts', // threaded into the bundle scope
      'executor/subWorkflowDispatcher.ts', // stamped: parent person
      'host/runOwnerActor.ts', // ADR 0787 D5: NARROWS only — asks whether the run's person closed its gate themselves; anybody else marks the run "not the owner's"; never a grant
      'features/channels/channelAgentDispatch.ts', // stamped: poster
      'features/kb/surface.ts', // forwarded as SubjectCaller.orgScopeSubject (org filter only)
      'features/agent-knowledge/surface.ts', // ADR 0979 D3: NARROWS only — an ACTORLESS run's retrieve forwards it as SubjectCaller.orgScopeSubject, read only by tenantRetrieve's org filter (without it the run is tenant-trusted); never a subject, so a project-bound corpus stays refused (kb-subject-gate-doors "ADR 0979 D3" causing-member leg)
      'features/kb/kbService.ts', // tenantRetrieve's org filter
      'features/media/surface.ts', // its own floor, via assertRunScopeOrg
      'features/bi/surface.ts', // ADR 0846 D3: its own floor, via assertRunScopeOrg (runMetric)
      'features/campaign-intel/surface.ts', // ADR 0956 D5: NARROWS only — utmLint floors the run's person on the named client org via assertRunScopeOrg
      'features/documents/surface.ts', // ADR 0838 D3: NARROWS only — the person must pass canReadDocument; absent ⇒ unchanged. ADR 1211 D5.1: `runFileReader` for an export's images
      'features/crm/surface.ts', // ADR 0838 D3: NARROWS only — e-sign document target read-gated for the person; absent ⇒ unchanged
      'features/cms/surface.ts', // ADR 0859 D3/D4: NARROWS only — a causing member is recorded as a submitterCause, which only REFUSES a self-approval; never notified
      'features/email/surface.ts', // ADR 0905 recovery: cause only refuses self-approval; no actor or notification grant
      'features/email/agentTools.ts', // same narrowing-only submission attribution
      'features/funnels/surface.ts', // ADR 0948 P1b: NARROWS only — a causing member is recorded as a funnel-publish submitterCause, which only REFUSES a self-approval; never notified
      'features/brand/surface.ts', // ADR 0891 D1: NARROWS only — the org-less listBrands keeps only the orgs the person may read (runOrgScopeFilter, cause lane by membership); absent ⇒ tenant-trusted, unchanged
      'features/campaign-brief/surface.ts', // NARROWS only — a row named by id must sit in an org the person may read (runOrgScopeFilter on the row's org, cause lane by membership); the org-less lists keep only those orgs; absent ⇒ tenant-trusted, unchanged

      'features/campaign-orchestration/surface.ts', // NARROWS only — getCampaign/attachAssets/finalizeFromBrief scope the ROW's org for the person (runOrgScopeFilter, cause lane by membership); the org-less listCampaigns keeps only those orgs; absent ⇒ tenant-trusted, unchanged. ADR 1211 D5.1: `runFileReader` for the names of linked files
      'features/service-desk/surface.ts', // ADR 0878 D1: NARROWS only — getTicket/notifyTicketTeam floor the ticket's own org via assertRunScopeOrg
      'features/assistant/surface.ts', // ADR 0878 D6: NARROWS only — an org's pending action is listed only to a person who may decide it; the personal-owner exit is the ACTOR's only
      'features/notebooks/surface.ts', // ADR 1103 D2: NARROWS only — an ACTORLESS run's causing member must itself be able to read the notebook (on top of org-visibility), and a cause never writes (writes need an actor)
      'features/creative-video/surface.ts', // ADR 1051 D1/D5: NARROWS only — a paid video needs SOME person behind the run (a run with neither actor nor cause is refused), and the causing member is recorded as the job's requester (`createdBy`, so DSAR reaches it); the likeness-consent record is read for the ACTOR only, never the cause (CV83CD-3). ADR 1211 D5.1: `runFileReader` for the still a video animates
      'features/computer-use/feature.ts', // ADR 0894 D2: NARROWS only — decide/status floor the SESSION's own org via assertRunScopeOrg (404 when refused); decide additionally requires actingUserId === the opener, so a cause never decides
      // ADR 0921 D3 / ADR 0924 D2: NARROWS only — bindRunToClient checks the run's person
      // (actingUserId ?? orgScopeSubject) on the EXACT client org via assertRunOrgScope
      // ({cause}); absent ⇒ refused (no tenant trust). The recorded cause only REFUSES a
      // self-approval (separation of duties), the cms precedent.
      'features/campaign-ops/surface.ts',
      // ADR 0961 P0: NARROWS only — the autopilot surface binds the run's person
      // (actingUserId ?? orgScopeSubject) to read/write on the TAGGED campaign's org via
      // assertRunOrgScope ({cause}); absent ⇒ refused (no tenant trust). A stage run is
      // stamped with that same causing member (startWorkflowRun's explicit parameter).
      'features/campaign-autopilot/stageRun.ts',
      // ADR 0955 D1: NARROWS only — bindJourneyOrg floors a journey verb's client org for the
      // run's person via assertRunScopeOrg (cause lane by membership); absent ⇒ the chain's
      // org, the documented residual risk ADR 0954 D3 closes. Never a grant.
      'features/campaign-journeys/surface.ts',
      'features/campaign-ops/runLauncher.ts', // stamped: the requester (change request) or the approver (execution), via startWorkflowRun's explicit parameter
      'features/entities/namespaceAccess.ts', // ADR 0847 D1: NARROWS only — the run's person must hold the tenant tier + the project namespace; absent ⇒ root tenant-trusted, project refused
      'features/entities/surface.ts', // ADR 1367 D3: a picture on a record; membership only — their org's files, never a private project's (that asks `runFileReader`)
      // ADR 0879 D7 — the run-lane conversation WRITE gate. Reviewed claim: it NARROWS. A
      // channel append with no person is REFUSED; with the stamped person it is allowed only
      // if THAT person may post there now (role + access + posting policy) — the person's
      // own authority is the ceiling, and nothing else (credentials, tools, recall) reads it.
      'host/runConversationWrite.ts', // the gate's subject (actingUserId ?? orgScopeSubject); refuses, never widens
      'host/agentRunnerNode.ts', // forwarded from ctx into the gate
      'host/chatSurface.ts', // forwarded from the BundleScope into the gate
      'executor/types.ts', // NodeContext field doc (the executor threads the reserved key)
      'host/hostCapabilityGates.ts', // EXECUTOR_CTX_POLICY declares it run-context (G14)
      'host/approvalDecision.ts', // stamped: approver (the ADR 0832 D3 role runStarter documents)
      'host/autonomyPolicy/selfApproval.ts', // ADR 0942: NARROWS only — the cause refuses self-approval; never grants authority
      'host/autonomyPolicy/enforce.ts', // ADR 0942: carries the frozen requester's cause into self-approval refusal; never grants actor/credential authority
      'features/scheduled-agent-chats/scheduledChatService.ts', // stamped: the schedule's creator (host-written job metadata) + its backfill
      // ADR 0957 D2 — stamped: the person who set a client report's schedule
      // (host-written job metadata under a reserved job-id prefix). It only
      // NARROWS: the fired run's surface calls go through bindRunToClient, which
      // checks THAT person's scope on the exact client org; absent ⇒ refused.
      'features/campaign-ops/reports/schedule.ts',
      // ADR 0508 correction, rule 6: RENAMES, never grants. It replaces one stored visitor id with the
      // account that visitor became, only on the fold's own record for the same workspace; what that
      // person may do is still decided by the readers above, at fire time.
      'host/movedVisitor.ts',
      // ADR 0787 (note of 2026-12-26): NARROWS only — a run whose workflow a key last changed
      // records its causing member among the people whose scopes narrow the key's own.
      'host/runLimits.ts',
      // ADR 0787 (same note): NARROWS only — a definition a run writes is marked with the
      // run's key, when a key is behind it; the mark can only add that key's limits.
      'host/workflowWriter.ts',
      'host/scheduleDaemon.ts', // forwarded from host-written job metadata onto the run
      'routes/scheduler.ts', // RESERVED job-metadata key — stripped from client metadata
      'host/schedulingService.ts', // DSAR: an erased creator's stamp is scrubbed. ADR 0908 D2: a goal's job also STOPS with this person; it never grants
      // ADR 0944 D2: NARROWS only — the client memory binding checks the run's person
      // (actor, else the causing member as a cause) on the stamped client org via
      // assertRunScopeOrg; a refusal is the empty sentinel scope, never another scope.
      'host/runClientOrg.ts',
      'bootstrap/nodes.ts', // forwarded from ctx into resolveRunMemoryClient (the chat.turn node)
      'features/crm/leadIntel/runAdmission.ts', // ADR 0954 P3: shared explicit requester stamp and frozen cause match, only narrowing; extracted from routes
      'features/crm/leadIntel/runReservation.ts', // ADR 0954 P2: cause hash must match the existing frozen primary reservation; verifier only refuses, never grants
      'features/experiments/promotionService.ts', // ADR 0950: stamps the authenticated requester as cause; never grants actor/tool authority
      'features/experiments/surface.ts', // ADR 0950: narrows every method to the run's person's org; cause is attribution, not a grant
      'features/knowledge-sync/surface.ts', // ADR 1101 D3 (`surface.ts:68`): REFUSES only — a run that carries a causing member is not the scheduler, so `runOnce` returns a typed `forbidden` failure; its presence never lets a run do or see more
      // ADR 0944 D2: NARROWS only — a deep @mention run from a client-bound conversation is
      // caused by the speaker, so the run lane re-checks THAT person on the stamped client.
      'host/conversationExchange.ts',
      'routes/interrupts.ts', // forwards the speaker into startWorkflowRun's explicit parameter
      'features/campaign-ops/clientContext.ts', // ADR 0944 D5: reads the stamped cause to re-check the run's client (narrows)
    ]);
    // ADR 1031 P2 — plus each feature package's rows (`ratchetTables.json`, `adr0832.orgScopeSubjectReaders`).
    for (const f of declaredPathList('adr0832.orgScopeSubjectReaders')) READERS.add(f);
    const src = join(import.meta.dirname, '../src');
    const found: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && /orgScopeSubject|assertRunScopeOrg|runFileReader/i.test(readFileSync(p, 'utf8'))) found.push(p.slice(src.length + 1));
      }
    };
    walk(src);
    expect(found.length, 'the scan must see the known readers').toBeGreaterThanOrEqual(READERS.size);
    expect(found.filter((f) => !READERS.has(f))).toEqual([]);
    // Two-sided: a listed file that no longer reads the field is a stale entry.
    expect([...READERS].filter((f) => !found.includes(f))).toEqual([]);
  });

  it('the lanes that cannot be driven here stamp the right person (source shape)', () => {
    const read = (f: string): string => readFileSync(join(import.meta.dirname, '../src', f), 'utf8');
    expect(read('host/hostEventDispatcher.ts')).toMatch(/orgScopeSubject: binding\.createdBy/);
    // ADR 1211 D5.1 — whoever set up a trigger or a schedule did not start its runs.
    for (const f of ['host/hostEventDispatcher.ts', 'host/scheduleDaemon.ts']) expect(read(f), f).not.toMatch(/orgScopeSubjectStartedRun/);
    expect(read('host/workflowComposeTool.ts')).toMatch(/orgScopeSubject: opts\.decidedByUserId/);
    expect(read('executor/executor.ts')).toMatch(/orgScopeSubject: bundleOrgScopeSubject/);
    expect(read('host/conversationToolLoop.ts')).toMatch(/\{ orgScopeSubject \}/);
    expect(read('routes/kanban.ts')).toMatch(/deliverReservedWorkItem\(deps, reservation, Date\.now\(\), callerSubject\(req\), startedByOwner\)/);
  });
});
