/**
 * ADR 1170 P2 — twelve more subject exporters, each a read-only mirror of its
 * eraser: arena verdicts (by the rater, over real verified runs), Optimize first
 * exposures, BI metric definitions, the site-brand choice, promotions, workflow
 * revisions, user-agent revisions (with the content written), the operator-access
 * activation, the SCIM/SAML link deny, queued webinar registrations, the
 * workspace-directory opt-in and app-builder repo bindings.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writers, then calls the exporter for
 * A in the first tenant. Red when: A's rows are missing, B's rows or B's id
 * appear, the other tenant's row appears, or a field the exporter must leave out
 * (a sealed secret, a webhook id, a provider error, a hashed key, a definition)
 * is present.
 *
 *  1. arena: A's verdict over two verified runs; B's verdict and T2's absent.
 *  2. experiments: A's first exposure in this tenant's Optimize experiment; B's and T2's absent; no hashed key.
 *  3. bi, site brand, promotions: what A created or set; B's and T2's absent.
 *  4. workflow and user-agent revisions: A's (agent content included, no definition); B's and T2's absent.
 *  5. operator activation (revoker masked), link deny (bare and `saml:` key), pending pushes (no error text),
 *     directory share and repo binding (no secret, no webhook id).
 *  6. registry: the nine registered at module load or by their register call mirror their erasers
 *     (arena, experiments and promotions register in `registerRoutes`; the booted-app case 7 of
 *     adr1170-subject-export.test.ts holds those).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord, UserAgentRecord } from '../src/types.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { registeredSubjectExporterIds, subjectExportCoverage, type SubjectExportSections } from '../src/host/subjectExport.js';
import { recordTurnAttribution } from '../src/host/turnAttribution.js';
import { exportArenaRaterSubject, recordArenaMatch } from '../src/features/evals/arena.js';
import { registerExperimentSurface } from '../src/host/experiments/adapters.js';
import { getExperimentRow, mutateExperimentRow } from '../src/host/experiments/store.js';
import { exportExperimentFirstExposures, stickyAssign } from '../src/host/experiments/sticky.js';
import { createDraft, launch } from '../src/features/experiments/experimentsService.js';
import { metrics } from '../src/features/bi/metricStore.js';
import { exportSubjectBiMetrics, registerBiErasure } from '../src/features/bi/erasure.js';
import { createBrand } from '../src/features/brand/brandService.js';
import { exportSubjectSiteBrand, registerSiteBrandErasure, setSiteBrandId } from '../src/host/siteBrand.js';
import { createPromotion, exportPromotionSubject } from '../src/features/promotions/promotionsService.js';
import { exportSubjectWorkflowRevisions, recordRevision, registerWorkflowRevisionErasure } from '../src/host/workflowRevisions.js';
import { alignHead, exportSubjectUserAgentRevisions, registerUserAgentRevisionErasure } from '../src/host/userAgentRevisions.js';
import { operatorActivations } from '../src/host/operatorActivationLedger.js';
import { exportSubjectOperatorActivations, registerOperatorAccessErasure } from '../src/host/operatorAccess.js';
import { denyLinkedSubject, exportSubjectLinkDeny, registerSubjectLinkErasure } from '../src/host/auth/subjectLinkService.js';
import { enqueuePendingPush, exportSubjectPendingPushes, recordPushFailure, listPendingPushes } from '../src/features/webinars/pendingPush.js';
import { exportWorkspaceShare, putShare } from '../src/features/profiles/directory.js';
import { createSyncBinding, exportSyncBindingSubject, registerAppBuilderErasure } from '../src/features/app-builder/syncBinding.js';

let storage: Storage;
beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-b11-')) });
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  registerExperimentSurface({
    kind: 'b11.optimize',
    validateTarget: async () => undefined,
    launch: async (e) => (await mutateExperimentRow(e.tenantId, e.orgId, e.experimentId, (c) => ({ ...c, status: 'running', startedAt: '2026-10-01T00:00:00.000Z' })))!,
    stop: async (e) => e,
    observe: async () => ({ units: [], coverage: 'complete', sourceRetainedSince: null }),
  });
  registerBiErasure();
  registerSiteBrandErasure();
  registerWorkflowRevisionErasure();
  registerUserAgentRevisionErasure();
  registerOperatorAccessErasure();
  registerSubjectLinkErasure();
  registerAppBuilderErasure();
});

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b11'), T2: uniq('t-b11x'), A: uniq('user:alice'), B: uniq('user:bob') });
type Row = Record<string, unknown>;
const rows = (s: SubjectExportSections, section: string): Row[] => (s[section] ?? []) as Row[];
const AT = '2026-10-26T00:00:00.000Z';

/** One conversation run by `actor`, its one prompt answered by `model` (the
 *  evals-arena.test.ts shape: run row, opened/exchanged events, attribution). */
async function seedRun(tenantId: string, actor: string, model: string): Promise<string> {
  const runId = `run-${randomBytes(6).toString('hex')}`;
  const record: RunRecord = { runId, workflowId: 'openwop-app.conversation', tenantId, status: 'completed', inputs: {}, configurable: {}, metadata: { actingUserId: actor }, createdAt: AT, updatedAt: AT };
  await storage.insertRun(record);
  const conversationId = `${runId}:gate:0`;
  await storage.appendEvent({ eventId: `${runId}-o`, runId, type: 'conversation.opened', nodeId: 'gate', timestamp: AT, payload: { conversationId, initialTurn: { messageId: `${conversationId}:0:system`, role: 'system', from: 'host', content: 'hi', ts: 0, turnIndex: 0 } } });
  const u = { messageId: `${conversationId}:1:user`, role: 'user', from: 'user', content: 'Write a haiku.', ts: 1, turnIndex: 1 };
  const a = { messageId: `${conversationId}:2:agent`, role: 'agent', from: 'assistant', content: 'reply', ts: 2, turnIndex: 2 };
  await storage.appendEvent({ eventId: `${runId}-u`, runId, type: 'conversation.exchanged', nodeId: 'gate', timestamp: AT, payload: { conversationId, turnIndex: 1, turn: u } });
  await storage.appendEvent({ eventId: `${runId}-a`, runId, type: 'conversation.exchanged', nodeId: 'gate', timestamp: AT, payload: { conversationId, turnIndex: 2, turn: a } });
  await recordTurnAttribution({ tenantId, wireMessageId: a.messageId, runId, served: { provider: 'openai', model } });
  return runId;
}
const verdict = async (tenantId: string, rater: string, a: string, b: string): Promise<string> => {
  const [ra, rb] = [await seedRun(tenantId, rater, a), await seedRun(tenantId, rater, b)];
  return (await recordArenaMatch(storage, tenantId, { runIdA: ra, runIdB: rb, winner: 'A', raterSubject: rater, callerKeys: [rater], createdAt: AT })).match.matchId;
};

describe('ADR 1170 P2 — exporter batch 11', () => {
  it('1. arena: the verdicts the person cast, over verified runs, this tenant only', async () => {
    const { T, T2, A, B } = seed();
    const mine = await verdict(T, A, 'alpha', 'beta');
    const bobs = await verdict(T, B, 'gamma', 'delta');
    const other = await verdict(T2, A, 'alpha', 'beta');
    const s = await exportArenaRaterSubject(T, A);
    expect(rows(s, 'arenaVerdicts')).toEqual([expect.objectContaining({ matchId: mine, modelA: 'alpha', modelB: 'beta', providerA: 'openai', winner: 'A', raterSubject: A })]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}|${bobs}|${other}|gamma`));
    expect(await exportArenaRaterSubject(T, uniq('user:nobody'))).toEqual({});
  });

  it('2. experiments: the person\'s first exposure in each Optimize experiment, never the hashed key', async () => {
    const { T, T2, A, B } = seed();
    const arms = [{ key: 'a', ref: null, weight: 50 }, { key: 'b', ref: 'v2', weight: 50 }];
    const launched = async (tenantId: string) => {
      const d = await createDraft(tenantId, tenantId, 'u', { name: `Hero ${tenantId}`, surface: { kind: 'b11.optimize', ref: 'r' }, arms, mode: 'optimize', optimize: { rewardMetric: { kind: 'conversion', name: 'signup' }, floorPct: 10, epochMinutes: 60 } });
      await launch(tenantId, tenantId, d.experimentId, 'u');
      return (await getExperimentRow(tenantId, tenantId, d.experimentId))!;
    };
    const exp = await launched(T);
    const exp2 = await launched(T2);
    const mine = await stickyAssign(exp, A, '2026-10-01T03:00:00.000Z');
    await stickyAssign(exp, B, '2026-10-01T03:00:00.000Z');
    await stickyAssign(exp2, A, '2026-10-01T04:00:00.000Z');
    const s = await exportExperimentFirstExposures(T, A);
    expect(rows(s, 'experimentFirstExposures')).toEqual([{ experimentId: exp.experimentId, experimentName: exp.name, arm: mine!.arm.key, epoch: 0, at: '2026-10-01T03:00:00.000Z' }]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${exp2.experimentId}|${T}::`));
  });

  it('3. bi, site brand and promotions: what the person created or set, this tenant only', async () => {
    const { T, T2, A, B } = seed();
    const metric = (tenantId: string, who: string, id: string) => metrics.put({ metricId: id, tenantId, orgId: 'org-1', title: `Metric ${id}`, entityType: 'crm.contact', aggregate: 'count', createdBy: who, createdAt: AT, updatedAt: AT });
    await metric(T, A, 'm-alice');
    await metric(T, B, 'm-bob');
    await metric(T2, A, 'm-alice-t2');
    expect(rows(await exportSubjectBiMetrics(T, A), 'biMetricsCreated')).toEqual([expect.objectContaining({ metricId: 'm-alice', orgId: 'org-1', createdBy: A, aggregate: 'count' })]);

    for (const [t, org, who] of [[T, 'org-a', A], [T, 'org-b', B], [T2, 'org-a', A]] as const) {
      const brand = await createBrand(t, org, who, { name: `Brand ${org}`, identity: { colors: { accent: 'oklch(70% 0.2 140)' } } });
      await setSiteBrandId(t, org, brand.id, who);
    }
    const sb = await exportSubjectSiteBrand(T, A);
    expect(rows(sb, 'siteBrandChoices')).toEqual([expect.objectContaining({ orgId: 'org-a', updatedBy: A })]);
    expect(JSON.stringify(sb)).not.toMatch(new RegExp(`${B}|org-b`));

    for (const [t, who, name] of [[T, A, 'Alice sale'], [T, B, 'Bob sale'], [T2, A, 'Alice T2 sale']] as const) {
      await createPromotion({ tenantId: t, orgId: 'org-1', createdBy: who, name, type: 'tiered', reward: { kind: 'percentage', value: 10 }, minQuantity: 3 });
    }
    const p = await exportPromotionSubject(T, A);
    expect(rows(p, 'promotionsCreated')).toEqual([expect.objectContaining({ name: 'Alice sale', type: 'tiered', createdBy: A })]);
    expect(JSON.stringify(p)).not.toMatch(/Bob sale|T2 sale|minQuantity|reward/);
  });

  it('4. workflow and user-agent revisions: the person\'s, with the agent content they wrote', async () => {
    const { T, T2, A, B } = seed();
    const def = (id: string): WorkflowDefinition => ({ workflowId: id, nodes: [{ nodeId: 'n1', typeId: 'core.noop', config: { secretish: 'DEFINITION BODY' } }], edges: [] });
    const [wa, wb, wt2] = [uniq('wf.b11.a'), uniq('wf.b11.b'), uniq('wf.b11.t2')];
    expect(await recordRevision(T, def(wa), { createdBy: A })).not.toBeNull();
    expect(await recordRevision(T, def(wb), { createdBy: B })).not.toBeNull();
    expect(await recordRevision(T2, def(wt2), { createdBy: A })).not.toBeNull();
    const w = await exportSubjectWorkflowRevisions(T, A);
    expect(rows(w, 'workflowRevisionsCreated')).toEqual([expect.objectContaining({ workflowId: wa, nodeCount: 1, createdBy: A })]);
    expect(JSON.stringify(w)).not.toMatch(new RegExp(`${wb}|${wt2}|DEFINITION BODY`));

    const agent = (tenantId: string, agentId: string, prompt: string): UserAgentRecord => ({
      agentId, tenantId, persona: 'helper', modelClass: 'fast', systemPrompt: prompt, toolAllowlist: ['t1'],
      memoryShape: { scratchpad: true, conversation: true, longTerm: false }, createdAt: AT,
    });
    await alignHead(agent(T, 'ag-a', 'prompt by alice'), A);
    await alignHead(agent(T, 'ag-b', 'prompt by bob'), B);
    await alignHead(agent(T2, 'ag-a', 'prompt by alice in t2'), A);
    const u = await exportSubjectUserAgentRevisions(T, A);
    expect(rows(u, 'userAgentRevisionsAuthored')).toEqual([expect.objectContaining({ agentId: 'ag-a', revision: 0, authoredBy: A, content: expect.objectContaining({ systemPrompt: 'prompt by alice', toolAllowlist: ['t1'] }) })]);
    expect(JSON.stringify(u)).not.toMatch(/prompt by bob|in t2/);
  });

  it('5. operator activation, link deny, pending pushes, directory share and repo binding', async () => {
    const { T, T2, A, B } = seed();
    const act = (ws: string, who: string, revokedBy?: string) => operatorActivations.put({
      activationId: uniq('act'), workspaceId: ws, subject: who, eligibilityTenant: `home-${who}`, justification: `investigating for ${who}`,
      activatedAt: AT, expiresAt: '2026-10-26T08:00:00.000Z', ...(revokedBy ? { revokedAt: AT, revokedBy } : {}),
    });
    await act(T, A, B);
    await act(T, B);
    await act(T2, A);
    const o = await exportSubjectOperatorActivations(T, A);
    expect(rows(o, 'operatorActivation')).toEqual([expect.objectContaining({ subject: A, justification: `investigating for ${A}`, revokedBy: 'other-participant' })]);
    expect(JSON.stringify(o)).not.toContain(B);

    const extA = uniq('ext-a');
    await denyLinkedSubject(T, extA);
    await denyLinkedSubject(T, uniq('ext-b'));
    await denyLinkedSubject(T2, extA);
    expect(rows(await exportSubjectLinkDeny(T, extA), 'subjectLinkDeny')).toEqual([{ externalId: extA, deactivatedAt: expect.any(String) }]);
    expect(rows(await exportSubjectLinkDeny(T, `saml:${extA}`), 'subjectLinkDeny')).toHaveLength(1);
    expect(await exportSubjectLinkDeny(T, `scim:${extA}`)).toEqual({});

    const emailA = `${uniq('alice')}@b11.test`;
    await enqueuePendingPush({ tenantId: T, orgId: 'org-1', eventId: 'ev-1', providerEventId: 'zoom-1', email: emailA, name: 'Alice' });
    await enqueuePendingPush({ tenantId: T, orgId: 'org-1', eventId: 'ev-1', providerEventId: 'zoom-1', email: 'bob@b11.test', name: 'Bob' });
    await enqueuePendingPush({ tenantId: T2, orgId: 'org-1', eventId: 'ev-2', providerEventId: 'zoom-2', email: emailA });
    const queued = (await listPendingPushes(T, 'org-1')).find((r) => r.email === emailA)!;
    await recordPushFailure(queued, 'ZOOM REFUSED TEXT');
    const pp = await exportSubjectPendingPushes(T, emailA.toUpperCase());
    expect(rows(pp, 'webinarPendingRegistrations')).toEqual([expect.objectContaining({ eventId: 'ev-1', email: emailA, name: 'Alice', attempts: 1 })]);
    expect(JSON.stringify(pp)).not.toMatch(/bob@|ZOOM REFUSED|ev-2|pendingId/);

    for (const [ws, who] of [[T, A], [T, B], [T2, A]] as const) await putShare({ workspaceId: ws, userId: who, memberSubject: who, sharedAt: AT });
    expect(rows(await exportWorkspaceShare(T, A), 'workspaceDirectoryShare')).toEqual([{ workspaceId: T, userId: A, memberSubject: A, sharedAt: AT }]);

    const bound = await createSyncBinding(T, 'canvas-a', { owner: 'alice-gh', repo: 'site', branch: 'main', target: 'react-tailwind', boundBy: A });
    await createSyncBinding(T, 'canvas-b', { owner: 'bob-gh', repo: 'site', branch: 'main', target: 'react-tailwind', boundBy: B });
    await createSyncBinding(T2, 'canvas-a', { owner: 'alice-gh', repo: 'other', branch: 'main', target: 'react-tailwind', boundBy: A });
    const sbd = await exportSyncBindingSubject(T, A);
    expect(rows(sbd, 'appBuilderRepoBindings')).toEqual([{ canvasId: 'canvas-a', owner: 'alice-gh', repo: 'site', branch: 'main', target: 'react-tailwind', boundBy: A, boundAt: expect.any(String) }]);
    expect(JSON.stringify(sbd)).not.toMatch(new RegExp(`${bound.view.webhookId}|${bound.webhookSecret}|sealed|bob-gh|other`));
  });

  it('6. registry: the nine registered here mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of [
      'exportSubjectBiMetrics', 'exportSubjectSiteBrand', 'exportSubjectWorkflowRevisions', 'exportSubjectUserAgentRevisions',
      'exportSubjectOperatorActivations', 'exportSubjectLinkDeny', 'exportSubjectPendingPushes', 'exportWorkspaceShare', 'exportSyncBindingSubject',
    ]) expect(ids, id).toContain(id);
    const covered = new Set(subjectExportCoverage().covered);
    for (const e of [
      'eraseSubjectBiMetrics', 'eraseSubjectSiteBrand', 'eraseSubjectWorkflowRevisions', 'eraseSubjectUserAgentRevisions',
      'eraseSubjectOperatorActivations', 'eraseSubjectLinkDeny', 'eraseSubjectPendingPushes', 'eraseWorkspaceShare', 'eraseSyncBindingSubject',
    ]) expect(covered.has(e), e).toBe(true);
  });
});
