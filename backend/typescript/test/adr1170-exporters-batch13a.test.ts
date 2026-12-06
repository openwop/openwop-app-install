/**
 * ADR 1170 P2 — batch 13 (part a): read-only exporters for approval handoffs,
 * conversation tool approvals, entity attribution, config snapshots, feature-toggle
 * cohorts, the insights suite, intent-ledger decisions, the Team Portfolio KB
 * document, session recordings, analytics identity links, agent twin links, apply
 * grants, workflow eval sets and results, agent eval suites, captured tool calls and
 * the ambient work graph; plus the export-exemption declarations.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, on the module's own collection name (the batch 12 shape), then
 * calls the exporter for A in the first tenant. Red when: A's rows are missing, B's
 * rows or B's id appear (other than masked as `other-participant`), the other
 * tenant's row appears, or a field the exporter must leave out (a sealed input or
 * digest, record values, config domains, other cohort members, a handing note sent
 * to A, run content, legacy owner-less suggestions) is present.
 */
import { mkdtempSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import {
  declareSubjectExportExempt, registerSubjectExporter, subjectExportCoverage, __resetSubjectExporters, type SubjectExportSections,
} from '../src/host/subjectExport.js';
import { registerSubjectEraser } from '../src/host/subjectErasure.js';
import { exportApprovalHandoffSubject } from '../src/features/structured-handoffs/approvalHandoffs.js';
import { exportConversationToolApprovalsSubject } from '../src/features/conversation-tools/approvalLedger.js';
import { exportEntitiesSubject } from '../src/features/entities/erasure.js';
import { exportEnvironmentsSubject } from '../src/features/environments/erasure.js';
import { exportFeatureToggleSubject } from '../src/host/featureToggles/erasure.js';
import { exportInsightsSuiteSubject } from '../src/features/insights-suite/insightsSuiteService.js';
import { exportIntentLedgerSubject } from '../src/features/intent-ledger/ledgerStore.js';
import { exportProfileKnowledgeSubject } from '../src/features/profiles/profilesKnowledgeService.js';
import { exportSubjectReplays } from '../src/features/analytics/replayStore.js';
import { exportIdentityLinksSubject } from '../src/features/analytics/identityLinkService.js';
import { exportSubjectAgentTwinLinks } from '../src/host/agentProfileService.js';
import { applyGrants, exportSubjectApplyGrants, submissionClaims, type ApplyGrant } from '../src/host/applyGrant.js';
import { exportSubjectEvalRows } from '../src/host/workflowEvalSets.js';
import { exportSubjectEvalSuites } from '../src/host/evals/suiteStore.js';
import { exportSubjectToolBoundary } from '../src/host/evals/toolBoundary.js';
import { exportAmbientWorkGraphSubject } from '../src/features/ambient-work-graph/erasure.js';
import { setSuppression } from '../src/features/ambient-work-graph/pauseStore.js';
import { opaquePrincipal } from '../src/host/runOwner.js';
import { createCollection, upsertDocument } from '../src/features/kb/kbService.js';
import { configureManagedProvider, exportSubjectManagedUsage } from '../src/providers/managedProvider.js';
import { managedUsageBucket } from '../src/providers/managedUsageScope.js';
import type { Storage } from '../src/storage/storage.js';

let storage: Storage;
beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'openwop-b13a-'));
  initInMemorySurfaces({ dataDir });
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  configureManagedProvider({ storage, dataDir });
});

// `_`-joined, never `-`: the negative assertions below (`notB`) match short
// tokens such as `c-2` and `e-3`, and a `-`-joined base-36 id contains one by
// chance (a gate went red on `t-b13-mx5yapks-yh3aj` matching `h3`).
const uniq = (p: string): string => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b13'), T2: uniq('t-b13x'), A: uniq('user:alice'), B: uniq('user:bob') });
type Row = Record<string, unknown>;
const rows = (s: SubjectExportSections, section: string): Row[] => (s[section] ?? []) as Row[];
const AT = '2026-11-01T00:00:00.000Z';
const notB = (s: SubjectExportSections, B: string, extra = ''): void => {
  expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}${extra ? `|${extra}` : ''}`));
};

describe('ADR 1170 P2 — exporter batch 13a', () => {
  it('1. approval handoffs: what A handed off (with A\'s note), what was handed to A (without the sender\'s note)', async () => {
    const { T, T2, A, B } = seed();
    type H = { key: string; tenantId: string; reviewId: string; to: string; by: string; at: string; note: { v: 1; intent: string; producedBy: string } };
    const c = new DurableCollection<H>('structured-handoffs:approval-handoffs', (h) => h.key, undefined, (h) => h.tenantId);
    const h = (tenantId: string, reviewId: string, by: string, to: string, intent: string): H => ({ key: `${tenantId}:${reviewId}`, tenantId, reviewId, to, by, at: AT, note: { v: 1, intent, producedBy: 'human' } });
    await c.put(h(T, 'r-1', A, B, 'ALICE NOTE'));
    await c.put(h(T, 'r-2', B, A, 'BOB NOTE'));
    await c.put(h(T, 'r-3', B, uniq('user:carol'), 'UNRELATED'));
    await c.put(h(T2, 'r-4', A, B, 'T2 NOTE'));
    const s = await exportApprovalHandoffSubject(T, A);
    expect(rows(s, 'approvalHandoffsMade')).toEqual([expect.objectContaining({ reviewId: 'r-1', to: 'other-participant', note: expect.objectContaining({ intent: 'ALICE NOTE' }) })]);
    expect(rows(s, 'approvalHandoffsReceived')).toEqual([{ reviewId: 'r-2', at: AT, to: A, by: 'other-participant' }]);
    notB(s, B, 'BOB NOTE|UNRELATED|T2 NOTE');
  });

  it('2. tool approvals: the decisions A made, never the sealed input or its digest', async () => {
    const { T, T2, A, B } = seed();
    type R = { tenantId: string; conversationId: string; toolName: string; status: string; requestedAt: string; resolvedAt?: string; resolvedBy?: string; sealedInput?: string; inputDigest?: string; grain?: string };
    const c = new DurableCollection<R>('conversation-tools:approval', (r) => `${r.tenantId}:${r.conversationId}:${r.toolName}`);
    await c.put({ tenantId: T, conversationId: 'c-1', toolName: 'send', status: 'approved', requestedAt: AT, resolvedAt: AT, resolvedBy: A, sealedInput: 'SEALED-ENVELOPE', inputDigest: 'DIGEST-HMAC', grain: 'call' });
    await c.put({ tenantId: T, conversationId: 'c-1', toolName: 'other', status: 'approved', requestedAt: AT, resolvedAt: AT, resolvedBy: B });
    await c.put({ tenantId: T2, conversationId: 'c-2', toolName: 'send', status: 'approved', requestedAt: AT, resolvedAt: AT, resolvedBy: A });
    const s = await exportConversationToolApprovalsSubject(T, A);
    expect(rows(s, 'toolApprovalsDecided')).toEqual([{ conversationId: 'c-1', toolName: 'send', status: 'approved', requestedAt: AT, resolvedAt: AT, resolvedBy: A, grain: 'call' }]);
    notB(s, B, 'SEALED|DIGEST|c-2');
  });

  it('3. entities: types A created and records A created or updated, never the values', async () => {
    const { T, T2, A, B } = seed();
    type Ty = { typeId: string; tenantId: string; projectId: string; name: string; displayName: string; fields: unknown[]; status: string; createdBy: string; createdAt: string; updatedAt: string };
    type Re = { recordKey: string; entityId: string; tenantId: string; projectId: string; typeId: string; values: Record<string, string>; createdBy: string; createdAt: string; updatedBy: string; updatedAt: string };
    const types = new DurableCollection<Ty>('entity:type', (t) => t.typeId, undefined, (t) => t.tenantId);
    const recs = new DurableCollection<Re>('entity:record', (e) => e.recordKey, undefined, (e) => e.tenantId);
    const ty = (tenantId: string, name: string, by: string): Ty => ({ typeId: `${tenantId}::${name}`, tenantId, projectId: '', name, displayName: name.toUpperCase(), fields: [], status: 'draft', createdBy: by, createdAt: AT, updatedAt: AT });
    await types.put(ty(T, 'alicetype', A));
    await types.put(ty(T, 'bobtype', B));
    await types.put(ty(T2, 'altype2', A));
    const re = (t: Ty, id: string, c: string, u: string): Re => ({ recordKey: `${t.typeId}|${id}`, entityId: id, tenantId: t.tenantId, projectId: '', typeId: t.typeId, values: { secretValue: 'RECORD VALUE' }, createdBy: c, createdAt: AT, updatedBy: u, updatedAt: AT });
    await recs.put(re(ty(T, 'bobtype', B), 'e-1', B, A));
    await recs.put(re(ty(T, 'bobtype', B), 'e-2', B, B));
    await recs.put(re(ty(T2, 'altype2', A), 'e-3', A, A));
    const s = await exportEntitiesSubject(T, A);
    expect(rows(s, 'entityTypesCreated')).toEqual([expect.objectContaining({ name: 'alicetype', createdBy: A })]);
    expect(rows(s, 'entityRecordsAttributed')).toEqual([expect.objectContaining({ entityId: 'e-1', createdBy: 'other-participant', updatedBy: A })]);
    notB(s, B, 'RECORD VALUE|e-2|e-3|altype2');
  });

  it('4. environments: the snapshots A captured, by id and domain name only', async () => {
    const { T, T2, A, B } = seed();
    type S = { snapshotId: string; tenantId: string; hash: string; domains: Record<string, unknown>; sourceEnv: string | null; createdBy: string; createdAt: string };
    const c = new DurableCollection<S>('env:snapshot', (x) => x.snapshotId, undefined, (x) => x.tenantId);
    await c.put({ snapshotId: `${T}:H1`, tenantId: T, hash: 'H1', domains: { flags: { value: 'CONFIG BODY' } }, sourceEnv: 'dev', createdBy: A, createdAt: AT });
    await c.put({ snapshotId: `${T}:H2`, tenantId: T, hash: 'H2', domains: {}, sourceEnv: null, createdBy: B, createdAt: AT });
    await c.put({ snapshotId: `${T2}:H3`, tenantId: T2, hash: 'H3', domains: {}, sourceEnv: null, createdBy: A, createdAt: AT });
    const s = await exportEnvironmentsSubject(T, A);
    expect(rows(s, 'configSnapshotsCreated')).toEqual([{ snapshotId: `${T}:H1`, hash: 'H1', sourceEnv: 'dev', domains: ['flags'], createdBy: A, createdAt: AT }]);
    notB(s, B, 'CONFIG BODY|H2|H3');
  });

  it('5. feature toggles: the cohorts that admit A and the rows A saved, never the other cohort members', async () => {
    const { T, A, B } = seed();
    type C = { id: string; status: string; betaCohort?: string[]; updatedBy?: string; updatedAt?: string };
    const c = new DurableCollection<C>('feature-toggle', (x) => x.id);
    const f1 = uniq('feat.cohort'); const f2 = uniq('feat.saved'); const f3 = uniq('feat.bob');
    await c.put({ id: f1, status: 'beta', betaCohort: [A, B, 'tenant-x'], updatedBy: B, updatedAt: AT });
    await c.put({ id: f2, status: 'on', updatedBy: A, updatedAt: AT });
    await c.put({ id: f3, status: 'beta', betaCohort: [B], updatedBy: B, updatedAt: AT });
    const s = await exportFeatureToggleSubject(T, A);
    const mine = rows(s, 'featureToggles').filter((r) => [f1, f2, f3].includes(String(r.featureId)));
    expect(mine).toEqual([
      { featureId: f1, status: 'beta', inBetaCohort: true, lastUpdatedByThem: false },
      { featureId: f2, status: 'on', inBetaCohort: false, lastUpdatedByThem: true, updatedAt: AT },
    ].sort((a, b) => a.featureId.localeCompare(b.featureId)));
    notB(s, B, `tenant-x|${f3}`);
  });

  it('6. insights suite: the settings that run as A, and nothing when the suite runs as someone else', async () => {
    const { T, T2, A, B } = seed();
    type C = { tenantId: string; principalUserId: string; businessUnit?: string; scheduleCron?: string; updatedAt: string };
    const c = new DurableCollection<C>('insights:config', (x) => x.tenantId);
    await c.put({ tenantId: T, principalUserId: A, businessUnit: 'emea', scheduleCron: '0 9 * * 1', updatedAt: AT });
    await c.put({ tenantId: T2, principalUserId: B, updatedAt: AT });
    const s = await exportInsightsSuiteSubject(T, A);
    expect(rows(s, 'insightsSuite')).toEqual([expect.objectContaining({ principalUserId: A, businessUnit: 'emea', scheduleCron: '0 9 * * 1' })]);
    expect(await exportInsightsSuiteSubject(T, B)).toEqual({});
    expect(await exportInsightsSuiteSubject(T2, A)).toEqual({});
  });

  it('7. intent ledger: the missions A approved or rejected, without the goal', async () => {
    const { T, T2, A, B } = seed();
    type L = { ledgerId: string; tenantId: string; conversationId: string; goal: string; allowed: string[]; forbidden: string[]; requireApproval: string[]; successCriteria: string[]; status: string; proposedBy: string; approvedBy?: string; approvedAt?: string; rejectedBy?: string; rejectedAt?: string; revision?: number };
    const c = new DurableCollection<L>('intent-ledger:ledgers', (l) => `${l.tenantId}:${l.conversationId}`);
    const l = (tenantId: string, conv: string, extra: Partial<L>): L => ({ ledgerId: `l-${conv}`, tenantId, conversationId: conv, goal: 'SHARED GOAL TEXT', allowed: [], forbidden: [], requireApproval: [], successCriteria: [], status: 'approved', proposedBy: 'extractor', ...extra });
    await c.put(l(T, 'conv-a', { approvedBy: A, approvedAt: AT, revision: 2 }));
    await c.put(l(T, 'conv-r', { status: 'rejected', rejectedBy: A, rejectedAt: AT }));
    await c.put(l(T, 'conv-b', { approvedBy: B, approvedAt: AT }));
    await c.put(l(T2, 'conv-t2', { approvedBy: A, approvedAt: AT }));
    const s = await exportIntentLedgerSubject(T, A);
    expect(rows(s, 'intentLedgerDecisions')).toEqual([
      { ledgerId: 'l-conv-a', conversationId: 'conv-a', status: 'approved', revision: 2, approvedBy: A, approvedAt: AT },
      { ledgerId: 'l-conv-r', conversationId: 'conv-r', status: 'rejected', rejectedBy: A, rejectedAt: AT },
    ]);
    notB(s, B, 'SHARED GOAL|conv-b|conv-t2');
  });

  it('8. session recordings: A\'s recordings by pointer, without the chunks or privacy state', async () => {
    const { T, T2, A, B } = seed();
    type P = { tenantId: string; subjectHash: string; orgId: string; sessionId: string; at: string };
    type S = { tenantId: string; orgId: string; sessionId: string; subjectKey: string; sessionKey?: string; pageIds: string[]; startedAt: string; updatedAt: string; durationMs: number; bytes: number; chunkCount: number; flags: Record<string, boolean>; privacy?: Record<string, unknown> };
    const hash = (t: string, k: string): string => createHash('sha256').update(`${t}\u0000${k}`).digest('hex').slice(0, 32);
    const pointers = new DurableCollection<P>('analytics:replay-subject', (p) => `${p.tenantId}:${p.subjectHash}:${p.orgId}:${p.sessionId}`, undefined, (p) => p.tenantId);
    const sessions = new DurableCollection<S>('analytics:replay', (r) => `${r.tenantId}:${r.orgId}:${r.sessionId}`, undefined, (r) => r.tenantId);
    const va = uniq('visitor:a'); const vb = uniq('visitor:b');
    const rec = (tenantId: string, sid: string, subjectKey: string): S => ({ tenantId, orgId: 'org-1', sessionId: sid, subjectKey, pageIds: ['/home'], startedAt: AT, updatedAt: AT, durationMs: 1000, bytes: 10, chunkCount: 1, flags: { rage: true }, privacy: { state: 'active', committed: true, pending: [], consentGeneration: 'GEN-SECRET' } });
    for (const [t, sid, k] of [[T, 's-a', va], [T, 's-b', vb], [T2, 's-t2', va]] as const) {
      await sessions.put(rec(t, sid, k));
      await pointers.put({ tenantId: t, subjectHash: hash(t, k), orgId: 'org-1', sessionId: sid, at: AT });
    }
    const s = await exportSubjectReplays(T, va);
    expect(rows(s, 'sessionRecordings')).toEqual([{ orgId: 'org-1', sessionId: 's-a', subjectKey: va, pageIds: ['/home'], startedAt: AT, updatedAt: AT, durationMs: 1000, bytes: 10, chunkCount: 1, flags: { rage: true } }]);
    notB(s, vb, 's-t2|GEN-SECRET|privacy');
    void A; void B;
  });

  it('9. identity links: the sessions tied to A\'s contact, either side of the link', async () => {
    const { T, T2 } = seed();
    type L = { key: string; tenantId: string; sessionKey: string; contactId: string; source: string; at: string };
    const c = new DurableCollection<L>('analytics:identity-link', (l) => l.key);
    const contact = uniq('crm:alice'); const other = uniq('crm:bob');
    await c.put({ key: `${T}::s1`, tenantId: T, sessionKey: 's1', contactId: contact, source: 'form', at: AT });
    await c.put({ key: `${T}::s2`, tenantId: T, sessionKey: 's2', contactId: other, source: 'form', at: AT });
    await c.put({ key: `${T2}::s3`, tenantId: T2, sessionKey: 's3', contactId: contact, source: 'form', at: AT });
    const s = await exportIdentityLinksSubject(T, contact);
    expect(rows(s, 'analyticsIdentityLinks')).toEqual([{ sessionKey: 's1', contactId: contact, source: 'form', at: AT }]);
    expect(rows(await exportIdentityLinksSubject(T, 's1'), 'analyticsIdentityLinks')).toHaveLength(1);
    notB(s, other, '"s3"');
  });

  it('10. agent twin links: A\'s twin and the links A set, the other side masked', async () => {
    const { T, T2, A, B } = seed();
    type P = { profileId: string; tenantId: string; roleKey: string; twin?: { userId: string; linkedBy: string; linkedAt: string } };
    const c = new DurableCollection<P>('agent-profile', (p) => `${p.tenantId}:${p.profileId}`);
    await c.put({ profileId: 'ag-a', tenantId: T, roleKey: 'finance', twin: { userId: A, linkedBy: B, linkedAt: AT } });
    await c.put({ profileId: 'ag-b', tenantId: T, roleKey: 'sales', twin: { userId: B, linkedBy: A, linkedAt: AT } });
    await c.put({ profileId: 'ag-c', tenantId: T, roleKey: 'ops', twin: { userId: B, linkedBy: B, linkedAt: AT } });
    await c.put({ profileId: 'ag-t2', tenantId: T2, roleKey: 'ops', twin: { userId: A, linkedBy: A, linkedAt: AT } });
    const s = await exportSubjectAgentTwinLinks(T, A);
    expect(rows(s, 'agentTwinLinks')).toEqual([
      { profileId: 'ag-a', roleKey: 'finance', twinOf: A, linkedBy: 'other-participant', linkedAt: AT },
      { profileId: 'ag-b', roleKey: 'sales', twinOf: 'other-participant', linkedBy: A, linkedAt: AT },
    ]);
    notB(s, B, 'ag-c|ag-t2');
  });

  it('11. apply grants: grants over A and grants A gave (no applicant campaign), and A\'s claims', async () => {
    const { T, T2, A, B } = seed();
    const g = (tenantId: string, grantId: string, subjectId: string, grantedBy: string, campaignId: string): ApplyGrant => ({
      grantId, tenantId, orgId: 'org-1', subjectId, grantedBy, campaignId, maxSubmits: 5, submitsUsed: 0, maxPrepared: 5, preparedUsed: 0,
      ratePerHour: 2, tiers: ['A'], origins: ['https://jobs.test'], resumePolicy: 'default', expiresAt: AT, createdAt: AT,
    });
    await applyGrants.put(g(T, 'g-1', A, A, 'camp-alice'));
    await applyGrants.put(g(T, 'g-2', B, A, 'camp-bob-secret'));
    await applyGrants.put(g(T, 'g-3', B, B, 'camp-bob-own'));
    await applyGrants.put(g(T2, 'g-4', A, A, 'camp-t2'));
    await submissionClaims.put({ claimKey: `${T}:${A}:lst-1`, tenantId: T, subjectId: A, listingId: 'lst-1', grantId: 'g-1', claimedAt: AT });
    await submissionClaims.put({ claimKey: `${T}:${B}:lst-2`, tenantId: T, subjectId: B, listingId: 'lst-2', grantId: 'g-3', claimedAt: AT });
    const s = await exportSubjectApplyGrants(T, A);
    expect(rows(s, 'applyGrants')).toEqual([
      expect.objectContaining({ grantId: 'g-1', subjectId: A, grantedBy: A, campaignId: 'camp-alice' }),
      expect.not.objectContaining({ campaignId: expect.anything() }),
    ]);
    expect(rows(s, 'applyGrants')[1]).toMatchObject({ grantId: 'g-2', subjectId: 'other-participant', grantedBy: A });
    expect(rows(s, 'applicationClaims')).toEqual([{ listingId: 'lst-1', grantId: 'g-1', subjectId: A, claimedAt: AT }]);
    notB(s, B, 'camp-bob|g-3|g-4|camp-t2|lst-2');
  });

  it('12. eval sets, eval suites and captured tool calls: attribution and mention counts, never run content', async () => {
    const { T, T2, A, B } = seed();
    type ES = { key: string; tenantId: string; workflowId: string; evalSetId: string; name: string; requiredForPromote: boolean; cases: unknown[]; createdAt: string; updatedAt: string; createdBy?: string };
    const sets = new DurableCollection<ES>('workflow:eval-set', (r) => r.key, undefined, (r) => r.tenantId);
    const es = (tenantId: string, id: string, createdBy: string, cases: unknown[]): ES => ({ key: `${tenantId}:wf:${id}`, tenantId, workflowId: 'wf', evalSetId: id, name: `set ${id}`, requiredForPromote: false, cases, createdAt: AT, updatedAt: AT, createdBy });
    await sets.put(es(T, 'set-a', A, []));
    await sets.put(es(T, 'set-m', B, [{ inputs: { note: `ask ${A} about FIXTURE TEXT` } }]));
    await sets.put(es(T, 'set-b', B, [{ inputs: { note: 'nothing' } }]));
    await sets.put(es(T2, 'set-t2', A, []));
    type SU = { key: string; tenantId: string; suite: { suiteId: string; version: string; modes: string[]; tasks: { taskId: string; input: unknown; expected: { kind: string } }[] }; createdAt: string; updatedAt: string; createdBy?: string };
    const suites = new DurableCollection<SU>('agent:eval-suite', (r) => r.key, undefined, (r) => r.tenantId);
    await suites.put({ key: `${T}:su-1@1`, tenantId: T, suite: { suiteId: 'su-1', version: '1', modes: ['golden'], tasks: [{ taskId: 'tk-1', input: `mail ${A} TASK BODY`, expected: { kind: 'golden' } }, { taskId: 'tk-2', input: 'x', expected: { kind: 'golden' } }] }, createdAt: AT, updatedAt: AT, createdBy: B });
    await suites.put({ key: `${T}:su-2@1`, tenantId: T, suite: { suiteId: 'su-2', version: '1', modes: ['golden'], tasks: [] }, createdAt: AT, updatedAt: AT, createdBy: B });
    type TB = { key: string; tenantId: string; runId: string; agentId: string; wrapId: string; seq: number; tool: string; input: unknown; result: string; isError: boolean; updatedAt: string };
    const tb = new DurableCollection<TB>('agent:tool-boundary', (r) => r.key);
    await tb.put({ key: `${T}:run-1:w:0001`, tenantId: T, runId: 'run-1', agentId: 'ag', wrapId: 'w', seq: 1, tool: 'crm.lookup', input: { who: A }, result: 'RUN CONTENT', isError: false, updatedAt: AT });
    await tb.put({ key: `${T}:run-2:w:0001`, tenantId: T, runId: 'run-2', agentId: 'ag', wrapId: 'w', seq: 1, tool: 'crm.lookup', input: { who: B }, result: 'x', isError: false, updatedAt: AT });
    await tb.put({ key: `${T2}:run-3:w:0001`, tenantId: T2, runId: 'run-3', agentId: 'ag', wrapId: 'w', seq: 1, tool: 'crm.lookup', input: { who: A }, result: 'x', isError: false, updatedAt: AT });

    const e = await exportSubjectEvalRows(T, A);
    expect(rows(e, 'workflowEvalSets')).toEqual([
      expect.objectContaining({ evalSetId: 'set-a', createdByThem: true, caseStringsMentioningThem: 0 }),
      expect.objectContaining({ evalSetId: 'set-m', createdByThem: false, caseStringsMentioningThem: 1 }),
    ]);
    notB(e, B, 'FIXTURE TEXT|set-b|set-t2');
    const su = await exportSubjectEvalSuites(T, A);
    expect(rows(su, 'agentEvalSuites')).toEqual([{ suiteId: 'su-1', version: '1', createdByThem: false, tasksMentioningThem: ['tk-1'], createdAt: AT }]);
    notB(su, B, 'TASK BODY|su-2');
    const t = await exportSubjectToolBoundary(T, A);
    expect(rows(t, 'capturedToolCallsMentioningThem')).toEqual([{ kind: 'captured', runId: 'run-1', agentId: 'ag', tool: 'crm.lookup', seq: 1, updatedAt: AT }]);
    notB(t, B, 'RUN CONTENT|run-2|run-3');
  });

  it('13. ambient work graph: A\'s own suggestions and pause, never legacy owner-less rows', async () => {
    const { T, T2, A, B } = seed();
    type W = { suggestionId: string; tenantId: string; ownerPrincipal?: string; signature: string; toolSequence: string[]; count: number; exampleRunIds: string[]; sampleGoal?: string; status: string; firstSeenAt: string; lastSeenAt: string };
    const c = new DurableCollection<W>('ambient-work-graph:suggestions', (x) => x.suggestionId, undefined, (x) => x.tenantId);
    const w = (tenantId: string, id: string, owner: string | undefined, goal: string): W => ({ suggestionId: id, tenantId, ...(owner ? { ownerPrincipal: opaquePrincipal(owner) } : {}), signature: id, toolSequence: ['a', 'b'], count: 3, exampleRunIds: ['run-x'], sampleGoal: goal, status: 'new', firstSeenAt: AT, lastSeenAt: AT });
    await c.put(w(T, uniq('sg-a'), A, 'ALICE GOAL'));
    await c.put(w(T, uniq('sg-b'), B, 'BOB GOAL'));
    await c.put(w(T, uniq('sg-legacy'), undefined, 'LEGACY GOAL'));
    await c.put(w(T2, uniq('sg-t2'), A, 'T2 GOAL'));
    await setSuppression(T, opaquePrincipal(A), 'paused');
    const s = await exportAmbientWorkGraphSubject(T, A);
    expect(rows(s, 'workGraphSuggestions')).toEqual([expect.objectContaining({ sampleGoal: 'ALICE GOAL' })]);
    expect(rows(s, 'workGraphPause')).toEqual([{ reason: 'paused', updatedAt: expect.any(String) }]);
    notB(s, opaquePrincipal(B), 'BOB GOAL|LEGACY GOAL|T2 GOAL');
  });

  it('14. Team Portfolio KB: the one document indexed from A\'s profile, not B\'s', async () => {
    const { T, T2, A, B } = seed();
    for (const t of [T, T2]) await createCollection(t, '_team', 'system', { name: 'Team Portfolio KB' }, { collectionId: `mgd-team-${t}` });
    await upsertDocument(T, '_team', `mgd-team-${T}`, `profile:${A}`, A, { title: 'Alice', text: 'Skills: ALICE SKILLS' });
    await upsertDocument(T, '_team', `mgd-team-${T}`, `profile:${B}`, B, { title: 'Bob', text: 'Skills: BOB SKILLS' });
    await upsertDocument(T2, '_team', `mgd-team-${T2}`, `profile:${A}`, A, { title: 'Alice T2', text: 'T2 SKILLS' });
    const s = await exportProfileKnowledgeSubject(T, A);
    expect(rows(s, 'teamPortfolioKbDocument')).toEqual([expect.objectContaining({ documentId: `profile:${A}`, title: 'Alice', text: 'Skills: ALICE SKILLS' })]);
    notB(s, B, 'BOB SKILLS|T2 SKILLS');
    expect(await exportProfileKnowledgeSubject(T, uniq('user:nobody'))).toEqual({});
  });

  it('16. managed usage: A\'s own per-subject bucket in a shared workspace, never the bucket key or another\'s', async () => {
    const T = uniq('ws:b13'); const T2 = uniq('ws:b13x');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    await storage.incrementManagedUsage(managedUsageBucket(T, A), 'anthropic', '2026-11-01', 100, 50);
    await storage.incrementManagedUsage(managedUsageBucket(T, A), 'openai', '2026-11-02', 7, 3);
    await storage.incrementMediaUsage(managedUsageBucket(T, A), '2026-11-01', 400, 2048);
    await storage.incrementManagedUsage(managedUsageBucket(T, B), 'anthropic', '2026-11-01', 999, 999);
    await storage.incrementManagedUsage(managedUsageBucket(T2, A), 'anthropic', '2026-11-01', 555, 555);
    await storage.incrementManagedUsage(T, 'anthropic', '2026-11-01', 777, 777); // the tenant's own row
    const s = await exportSubjectManagedUsage(T, A);
    expect(rows(s, 'managedTokenUsage')).toEqual([
      { providerId: 'anthropic', dateUtc: '2026-11-01', inputTokens: 100, outputTokens: 50 },
      { providerId: 'openai', dateUtc: '2026-11-02', inputTokens: 7, outputTokens: 3 },
    ]);
    expect(rows(s, 'managedMediaUsage')).toEqual([{ dateUtc: '2026-11-01', ttsChars: 400, sttBytes: 2048 }]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`999|555|777|${managedUsageBucket(T, A)}`));
    // A single-principal tenant's row is the operator's accounting: nothing to export.
    expect(await exportSubjectManagedUsage(A, A)).toEqual({});
  });

  it('15. exemptions: a reason is required, an exempt eraser leaves the uncovered list, and an unknown id is named', () => {
    __resetSubjectExporters();
    expect(() => declareSubjectExportExempt('eraseX', '  ')).toThrow(/non-empty reason/);
    expect(() => declareSubjectExportExempt('', 'why')).toThrow(/eraser id/);
    const id = uniq('eraseB13Exempt');
    const fn = { [id]: async (): Promise<void> => {} }[id]!;
    registerSubjectEraser(fn);
    expect(subjectExportCoverage().uncovered).toContain(id);
    declareSubjectExportExempt(id, 'not keyed by the subject');
    declareSubjectExportExempt('eraseThatDoesNotExist', 'typo');
    const cov = subjectExportCoverage();
    expect(cov.uncovered).not.toContain(id);
    expect(cov.exempt).toContainEqual({ eraser: id, reason: 'not keyed by the subject' });
    expect(cov.unknownExemptions).toEqual(['eraseThatDoesNotExist']);
    // A mirroring exporter wins over an exemption: the eraser reads as covered.
    registerSubjectExporter(async function exportB13Fake() { return {}; }, { mirrors: [id] });
    expect(subjectExportCoverage().covered).toContain(id);
    expect(subjectExportCoverage().exempt.map((e) => e.eraser)).not.toContain(id);
    __resetSubjectExporters();
  });
});
