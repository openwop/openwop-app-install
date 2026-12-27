/**
 * ADR 1170 P2 — three more subject exporters, each a read-only mirror of its
 * eraser: campaign-ops actors (twelve stores), campaign variant sets and
 * campaigns, and campaign-connector conversions plus settings editors.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, on each store's own collection name (the batch-12 shape for a
 * store a heavy writer guards), then calls the exporter for A in the first
 * tenant. Red when: A's rows are missing, B's rows or B's id appear (other than
 * masked as `other-participant`), the other tenant's row appears, or a field the
 * exporter must leave out (link grants, a binding's credential ref, idempotency
 * keys, report snapshots, conversion hashes, click ids, delivery errors) is present.
 *
 *  1. campaign ops: every one of the twelve helper stores, others masked.
 *  2. campaign variant sets: set versions, campaigns and campaign version actors.
 *  3. campaign conversions: settings editors, and conversion rows by visitor and email.
 *  4. registry: each registered exporter mirrors its eraser.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { registeredSubjectExporterIds, subjectExportCoverage } from '../src/host/subjectExport.js';
import { eraseCampaignOpsSubject, exportCampaignOpsSubject, registerCampaignOpsErasure } from '../src/features/campaign-ops/erasure.js';
import { exportCampaignVariantSetSubject, registerVariantSetErasure } from '../src/features/campaign-orchestration/variants/erasure.js';
import { exportCampaignConversions, registerCampaignConnectorsErasure } from '../src/features/campaign-connectors/erasure.js';
import { hashEmail } from '../src/features/campaign-connectors/pixelService.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';

type Row = Record<string, unknown>;
const coll = (name: string, key: (r: Row) => string, tenanted = true): DurableCollection<Row> =>
  new DurableCollection<Row>(name, key, undefined, tenanted ? (r) => String(r.tenantId) : undefined);

beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-b13b-')) });
  initHostExtPersistence(await openStorage('memory://'));
  registerCampaignOpsErasure();
  registerVariantSetErasure();
  registerCampaignConnectorsErasure();
});

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b13b'), T2: uniq('t-b13bx'), A: uniq('user:alice'), B: uniq('user:bob') });
const AT = '2026-11-01T00:00:00.000Z';
const flat = (s: Record<string, readonly unknown[]>): string => JSON.stringify(s);

describe('ADR 1170 P2 — exporter batch 13b', () => {
  it('1. campaign ops: all thirteen helper stores, only A, others masked, one tenant', async () => {
    const { T, T2, A, B } = seed();
    const k2 = (r: Row): string => `${r.tenantId}::${r.orgId}`;
    const k3 = (id: string) => (r: Row): string => `${r.tenantId}::${r.orgId}::${r[id]}`;
    const put = async (c: DurableCollection<Row>, rows: Row[]): Promise<void> => { for (const r of rows) await c.put(r); };
    const each = (fn: (t: string, who: string, tag: string) => Row): Row[] => [fn(T, A, 'a'), fn(T, B, 'b'), fn(T2, A, 'x')];

    await put(coll('campaign-ops:client', k2), each((t, who, tag) => ({ tenantId: t, orgId: `org-${tag}`, displayName: `Client ${tag}`, status: 'active', mode: 'live', approvalPolicy: 'agency', createdAt: AT, createdBy: who, updatedAt: AT })));
    await put(coll('campaign-ops:asset', k3('assetId')), each((t, who, tag) => ({ tenantId: t, orgId: 'org-a', assetId: `as-${tag}`, destination: 'cms', locator: { pageId: 'secret-locator' }, label: `Asset ${tag}`, editableFields: [], createdAt: AT, createdBy: who, updatedAt: AT })));
    await put(coll('campaign-ops:approval-link', (r) => `${r.tenantId}::${r.orgId}::${r.changeSetId}::${r.approverId}`), each((t, who, tag) => ({ tenantId: t, orgId: 'org-a', changeSetId: `cs-${tag}`, approverId: `appr-${tag}`, grantId: `grant-${tag}`, sentBy: who, sentAt: AT })));
    await put(coll('campaign-ops:client-decision', (r) => `${r.tenantId}::${r.approvalId}`), each((t, who, tag) => ({ tenantId: t, orgId: 'org-a', approvalId: `ap-${tag}`, approverId: `appr-${tag}`, writesAs: who, at: AT })));
    await put(coll('campaign-ops:agent-binding', k3('bindingId')), each((t, who, tag) => ({ tenantId: t, orgId: 'org-a', bindingId: `bd-${tag}`, pinnedAgentId: 'p', agentId: 'ag', model: { provider: 'x', model: 'y', credentialRef: 'byok:secret-ref' }, updatedAt: AT, updatedBy: who })));
    await put(coll('campaign-ops:report-def', k3('definitionId')), each((t, who, tag) => ({ tenantId: t, orgId: 'org-a', definitionId: `def-${tag}`, title: `Def ${tag}`, campaignIds: 'all', sections: [], period: { kind: 'month', timezone: 'UTC' }, brand: {}, narrative: false, audience: [], version: 1, createdBy: who, createdAt: AT, updatedAt: AT })));
    await put(coll('campaign-ops:report', k3('reportId')), [
      { tenantId: T, orgId: 'org-a', reportId: 'rep-a', definitionId: 'd', definitionVersion: 1, title: 'Rep a', periodStart: AT, periodEnd: AT, snapshot: { secretSnapshot: 1 }, snapshotHash: 'h', status: 'published', generatedBy: A, generatedAt: AT, publishedBy: B, publishedAt: AT },
      { tenantId: T, orgId: 'org-a', reportId: 'rep-b', definitionId: 'd', definitionVersion: 1, title: 'Rep b', periodStart: AT, periodEnd: AT, snapshot: {}, snapshotHash: 'h', status: 'published', generatedBy: B, generatedAt: AT, publishedBy: A, publishedAt: AT },
      { tenantId: T2, orgId: 'org-a', reportId: 'rep-x', definitionId: 'd', definitionVersion: 1, title: 'Rep x', periodStart: AT, periodEnd: AT, snapshot: {}, snapshotHash: 'h', status: 'draft', generatedBy: A, generatedAt: AT },
    ]);
    await put(coll('campaign-ops:report-link', (r) => `${r.tenantId}::${r.orgId}::${r.reportId}::${r.collaboratorId}`), each((t, who, tag) => ({ tenantId: t, orgId: 'org-a', reportId: `rep-${tag}`, collaboratorId: `col-${tag}`, grantId: `grant-${tag}`, createdBy: who, sentAt: AT })));
    await put(coll('campaign-ops:client-note-proposal', k3('proposalId')), each((t, who, tag) => ({ proposalId: `np-${tag}`, tenantId: t, orgId: 'org-a', content: 'agent text', proposedBy: { runId: 'r', nodeId: 'n' }, status: 'approved', createdAt: AT, decidedBy: who, decidedAt: AT })));
    await put(coll('campaign-ops:client-context-sources', k2), each((t, who, tag) => ({ tenantId: t, orgId: `org-${tag}`, collectionIds: [`kb-${tag}`], updatedAt: AT, updatedBy: who })));
    await put(coll('campaign-ops:request', k3('requestId')), [
      { tenantId: T, orgId: 'org-a', requestId: 'rq-a', version: 1, text: 't', assetIds: [], answers: [{ questionId: 'q1', value: 'B says', answeredBy: B, answeredAt: AT }], status: 'proposed', runIds: [], duplicateOverride: { reason: 'A reason', by: A, at: AT }, createdBy: A, createdAt: AT, updatedAt: AT },
      { tenantId: T, orgId: 'org-a', requestId: 'rq-b', version: 1, text: 't', assetIds: [], answers: [{ questionId: 'q2', value: 'A says', answeredBy: A, answeredAt: AT }], status: 'proposed', runIds: [], createdBy: B, createdAt: AT, updatedAt: AT },
      { tenantId: T, orgId: 'org-a', requestId: 'rq-none', version: 1, text: 't', assetIds: [], answers: [], status: 'proposed', runIds: [], createdBy: B, createdAt: AT, updatedAt: AT },
      { tenantId: T2, orgId: 'org-a', requestId: 'rq-x', version: 1, text: 't', assetIds: [], answers: [], status: 'proposed', runIds: [], createdBy: A, createdAt: AT, updatedAt: AT },
    ]);
    await put(coll('campaign-ops:changeset', k3('changeSetId')), each((t, who, tag) => ({ tenantId: t, orgId: 'org-a', changeSetId: `cs-${tag}`, requestId: 'rq', requestVersion: 1, entries: [], hash: 'h', status: 'proposed', idempotencyKey: `idem-secret-${tag}`, createdBy: who, createdAt: AT, updatedAt: AT })));
    await put(coll('campaign-ops:job', k3('jobId')), [
      { tenantId: T, orgId: 'org-a', jobId: 'job-a', changeSetId: 'cs', approvedChangeSetHash: 'h', approvalId: 'ap', actingUserId: A, status: 'finished', steps: [{ assetId: 's1', resolution: { action: 'skip', by: B, at: AT } }], createdAt: AT, updatedAt: AT },
      { tenantId: T, orgId: 'org-a', jobId: 'job-b', changeSetId: 'cs', approvedChangeSetHash: 'h', approvalId: 'ap', actingUserId: B, status: 'finished', steps: [{ assetId: 's2', resolution: { action: 'retry', by: A, at: AT, note: 'A note' } }, { assetId: 's3' }], createdAt: AT, updatedAt: AT },
      { tenantId: T2, orgId: 'org-a', jobId: 'job-x', changeSetId: 'cs', approvedChangeSetHash: 'h', approvalId: 'ap', actingUserId: A, status: 'finished', steps: [], createdAt: AT, updatedAt: AT },
    ]);

    // Data A+ (#7407 review) — the agency member who reviewed an intake.
    const intakeRows = coll('campaign-ops:intake', (r) => String(r.key));
    await put(intakeRows, each((t, who, tag) => ({ key: `${t}::org-a::in-${tag}`, intakeId: `in-${tag}`, tenantId: t, orgId: 'org-a', campaignId: 'c', grantId: `grant-${tag}`, collaboratorId: `col-${tag}`, files: [{ fileId: 'f', name: 'secret-file.png' }], rights: { credit: 'secret-credit' }, note: 'secret-note', status: 'accepted', submittedAt: AT, reviewedBy: who, reviewedAt: AT, updatedAt: AT })));
    const s = await exportCampaignOpsSubject(T, A);
    expect(s.campaignClientsCreated).toEqual([{ orgId: 'org-a', displayName: 'Client a', createdAt: AT }]);
    expect(s.campaignAssetsCreated).toEqual([{ orgId: 'org-a', assetId: 'as-a', label: 'Asset a', destination: 'cms', createdAt: AT }]);
    expect(s.campaignApprovalLinksSent).toEqual([{ orgId: 'org-a', changeSetId: 'cs-a', approverId: 'other-participant', sentAt: AT }]);
    expect(s.campaignClientDecisionsWrittenAs).toEqual([{ orgId: 'org-a', approvalId: 'ap-a', approverId: 'other-participant', at: AT }]);
    expect(s.campaignAgentBindingsEdited).toEqual([{ orgId: 'org-a', bindingId: 'bd-a', pinnedAgentId: 'p', agentId: 'ag', updatedAt: AT }]);
    expect(s.campaignReportDefinitionsCreated).toEqual([{ orgId: 'org-a', definitionId: 'def-a', title: 'Def a', createdAt: AT }]);
    expect(s.campaignReportsActedOn).toEqual(expect.arrayContaining([
      { orgId: 'org-a', reportId: 'rep-a', title: 'Rep a', roles: ['generated'], generatedAt: AT },
      { orgId: 'org-a', reportId: 'rep-b', title: 'Rep b', roles: ['published'], generatedAt: AT },
    ]));
    expect(s.campaignReportsActedOn).toHaveLength(2);
    expect(s.campaignReportLinksSent).toEqual([{ orgId: 'org-a', reportId: 'rep-a', collaboratorId: 'other-participant', sentAt: AT }]);
    expect(s.campaignNoteProposalsDecided).toEqual([{ orgId: 'org-a', proposalId: 'np-a', status: 'approved', decidedAt: AT }]);
    expect(s.campaignContextSourcesEdited).toEqual([{ orgId: 'org-a', collectionIds: ['kb-a'], updatedAt: AT }]);
    expect(s.campaignChangeRequests).toEqual(expect.arrayContaining([
      { orgId: 'org-a', requestId: 'rq-a', created: true, createdAt: AT, answers: [], duplicateOverride: { reason: 'A reason', at: AT } },
      { orgId: 'org-a', requestId: 'rq-b', created: false, createdAt: AT, answers: [{ questionId: 'q2', value: 'A says', answeredAt: AT }] },
    ]));
    expect(s.campaignChangeRequests).toHaveLength(2);
    expect(s.campaignChangeSetsCreated).toEqual([{ orgId: 'org-a', changeSetId: 'cs-a', requestId: 'rq', status: 'proposed', createdAt: AT }]);
    expect(s.campaignJobs).toEqual(expect.arrayContaining([
      { orgId: 'org-a', jobId: 'job-a', changeSetId: 'cs', actedAs: true, createdAt: AT, resolutions: [] },
      { orgId: 'org-a', jobId: 'job-b', changeSetId: 'cs', actedAs: false, createdAt: AT, resolutions: [{ assetId: 's2', action: 'retry', at: AT, note: 'A note' }] },
    ]));
    expect(s.campaignJobs).toHaveLength(2);
    expect(s.campaignIntakesReviewed).toEqual([{ intakeId: 'in-a', orgId: 'org-a', status: 'accepted', reviewedAt: AT }]);
    const text = flat(s);
    for (const bad of [B, 'B says', 'org-x', 'as-x', 'cs-x', 'ap-x', 'bd-x', 'def-x', 'rep-x', 'np-x', 'kb-x', 'rq-x', 'job-x', 'grant-', 'byok:secret-ref', 'idem-secret', 'secretSnapshot', 'secret-locator', 'agent text', 'appr-', 'col-']) expect(text, bad).not.toContain(bad);
    expect(await exportCampaignOpsSubject(T, 'user:nobody')).toEqual({});
    for (const bad of ['secret-file', 'secret-credit', 'secret-note']) expect(text, bad).not.toContain(bad);

    // Erasure: A's review is tombstoned; B's review and A's in the other tenant stay.
    await eraseCampaignOpsSubject(T, A);
    expect((await intakeRows.get(`${T}::org-a::in-a`))?.reviewedBy).toBe(ERASED_USER_REF);
    expect((await intakeRows.get(`${T}::org-a::in-b`))?.reviewedBy).toBe(B);
    expect((await intakeRows.get(`${T2}::org-a::in-x`))?.reviewedBy).toBe(A);
    expect((await exportCampaignOpsSubject(T, A)).campaignIntakesReviewed ?? []).toEqual([]);

    // A write lost to a concurrent change (twice: the retry loses too) fails the
    // erasure instead of reporting success with the id left on the row.
    await intakeRows.put({ key: `${T}::org-a::in-race`, intakeId: 'in-race', tenantId: T, orgId: 'org-a', campaignId: 'c', grantId: 'g', collaboratorId: 'col', files: [], rights: {}, status: 'rejected', submittedAt: AT, reviewedBy: A, reviewedAt: AT, updatedAt: AT });
    const proto = Object.getPrototypeOf(intakeRows) as { compareAndSwap: (...a: unknown[]) => Promise<boolean> };
    const real = proto.compareAndSwap;
    const spy = vi.spyOn(proto, 'compareAndSwap').mockImplementation(async function (this: { name?: string }, ...args: unknown[]) {
      const next = args[1] as Row | undefined;
      if (next && next.intakeId === 'in-race') return false;
      return real.apply(this, args);
    });
    try {
      await expect(eraseCampaignOpsSubject(T, A)).rejects.toThrow(/eraseIntakeReviewers|changed during erasure/);
    } finally { spy.mockRestore(); }
    expect((await intakeRows.get(`${T}::org-a::in-race`))?.reviewedBy).toBe(A);
  });

  it('2. campaign variant sets: set versions, campaigns and campaign version actors', async () => {
    const { T, T2, A, B } = seed();
    const sets = coll('campaign-orchestration:variantset', (r) => `${r.tenantId}::${r.campaignId}::${r.setId}::v${String(r.version).padStart(6, '0')}`);
    const camps = coll('campaign-orchestration:campaign', (r) => `${r.tenantId}::${r.id}`, false);
    const versions = coll('campaign-orchestration:campaignversion', (r) => String(r.versionId), false);
    for (const [t, who, tag] of [[T, A, 'a'], [T, B, 'b'], [T2, A, 'x']] as const) {
      await sets.put({ tenantId: t, campaignId: `c-${tag}`, setId: `set-${tag}`, version: 1, hash: 'h', status: 'draft', concepts: [{ secretConcept: 1 }], members: [], createdAt: AT, createdBy: who });
      await camps.put({ id: `c-${tag}`, tenantId: t, orgId: 'org', briefId: 'b', name: `Camp ${tag}`, objective: 'o', personaIds: [], channels: [], createdAt: AT, createdBy: who, updatedAt: AT });
      await versions.put({ versionId: `v-${tag}-${t}`, tenantId: t, orgId: 'org', campaignId: `c-${tag}`, version: 2, snapshot: { name: 'secretSnapshotName' }, actor: who, at: AT, seq: 1 });
    }
    await camps.put({ id: 'c-retired', tenantId: T, orgId: 'org', retired: true, createdBy: A, updatedAt: AT });
    const s = await exportCampaignVariantSetSubject(T, A);
    expect(s).toEqual({
      campaignVariantSetVersionsCreated: [{ campaignId: 'c-a', setId: 'set-a', version: 1, status: 'draft', createdAt: AT }],
      campaignsCreated: [{ campaignId: 'c-a', orgId: 'org', name: 'Camp a', createdAt: AT }],
      campaignVersionsActedOn: [{ campaignId: 'c-a', version: 2, at: AT }],
    });
    const text = flat(s);
    for (const bad of [B, 'secretConcept', 'secretSnapshotName', 'c-x', 'set-x', 'c-b', 'c-retired']) expect(text, bad).not.toContain(bad);
  });

  it('3. campaign conversions: settings editors, and conversion rows matched by visitor or email hash', async () => {
    const { T, T2, A, B } = seed();
    const email = `${uniq('alice')}@acme.test`;
    const settings = coll('campaign-connectors:connector-settings', (r) => String(r.key));
    const conv = coll('campaign-connectors:conversion', (r) => String(r.id));
    for (const [t, who, tag] of [[T, A, 'a'], [T, B, 'b'], [T2, A, 'x']] as const) {
      await settings.put({ key: `${t}::org::meta-${tag}`, tenantId: t, orgId: 'org', platform: 'meta', syncScope: 'account', adAccountIds: [`act_${tag}`], updatedAt: AT, updatedBy: who });
    }
    const ev = (t: string, id: string, extra: Row): Row => ({ id: `${t}:org:${id}`, tenantId: t, orgId: 'org', eventId: id, eventName: 'Purchase', at: AT, status: 'sent', sentTo: ['meta'], fbc: 'fb.1.123.secretclick', gclid: 'secretgclid', ip: '203.0.113.7', userAgent: 'UA/1', lastErrors: { meta: { error: 'secret provider error', at: AT } }, ...extra });
    await conv.put(ev(T, 'e-email', { emailHash: hashEmail(email), value: 10, currency: 'USD' }));
    await conv.put(ev(T, 'e-visitor', { visitor: A }));
    await conv.put(ev(T, 'e-bob', { visitor: B, emailHash: hashEmail('bob@acme.test') }));
    await conv.put(ev(T2, 'e-other', { visitor: A }));

    const byMember = await exportCampaignConversions(T, A);
    expect(byMember.connectorSettingsEdited).toEqual([{ orgId: 'org', platform: 'meta', syncScope: 'account', adAccountIds: ['act_a'], updatedAt: AT }]);
    expect(byMember.conversionEvents).toEqual([{ orgId: 'org', eventId: 'e-visitor', eventName: 'Purchase', at: AT, status: 'sent', visitor: A, ip: '203.0.113.7', userAgent: 'UA/1', sentTo: ['meta'] }]);
    const byEmail = await exportCampaignConversions(T, email);
    expect(byEmail).toEqual({ conversionEvents: [{ orgId: 'org', eventId: 'e-email', eventName: 'Purchase', at: AT, status: 'sent', value: 10, currency: 'USD', ip: '203.0.113.7', userAgent: 'UA/1', sentTo: ['meta'] }] });
    const text = flat(byMember) + flat(byEmail);
    for (const bad of [B, 'e-bob', 'e-other', 'act_b', 'act_x', 'secretclick', 'secretgclid', 'secret provider error', hashEmail(email)]) expect(text, bad).not.toContain(bad);
  });

  it('4. registry: each exporter mirrors its eraser', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of ['exportCampaignOpsSubject', 'exportCampaignVariantSetSubject', 'exportCampaignConversions']) expect(ids).toContain(id);
    const cov = subjectExportCoverage();
    for (const id of ['eraseCampaignOpsSubject', 'eraseCampaignVariantSetSubject', 'eraseCampaignConversions']) expect(cov.covered).toContain(id);
  });
});
