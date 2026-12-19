/**
 * ADR 1170 P2 — ten more subject exporters (kb, cms, team ledger, media,
 * whatsapp, assistant, org invitations, connections, goals, job-search
 * follow-ups), each a read-only mirror of its eraser.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writers, then exports A in the first
 * tenant. Red when: A's rows are missing, B's rows or B's id appear, the other
 * tenant's row appears, or a field the exporter must leave out is present.
 *
 *  1. kb: A's profile document with text, A's authored doc header only, A's
 *     collection; B's document absent.
 *  2. cms: A's page attribution (no sections), A's locale grant with the admin
 *     masked; B's page absent.
 *  3. team ledger: A's ledger, A's proposed delta with B as decider masked.
 *  4. media: A's asset metadata and lineage prompt, no storageRef/serveToken;
 *     A's collection.
 *  5. whatsapp: the window row for A's number; B's number absent.
 *  6. assistant: A's stakeholder profile, commitment, decision, meeting (B not
 *     named) and an action addressed to A without its draft or B's address.
 *  7. org invitations: received (inviter masked, no token hash) and sent
 *     (recipient masked).
 *  8. connections: A's user connection metadata, no secret.
 *  9. goals: A's goal; B's absent.
 * 10. follow-ups: A's follow-up; B's absent.
 * 11. registry: all ten are registered and mirror their erasers.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportSubject, registeredSubjectExporterIds, subjectExportCoverage, type SubjectExportPart } from '../src/host/subjectExport.js';
import { createOrg } from '../src/host/accessControlService.js';
import { createCollection as createKbCollection, ingestDocument } from '../src/features/kb/kbService.js';
import { createPage, putLocaleGrant } from '../src/features/cms/cmsService.js';
import { updateContentLanguageSettings } from '../src/host/contentLocales.js';
import { createProject } from '../src/features/projects/projectsService.js';
import { createLedger, proposeDelta, rejectDelta } from '../src/features/team-intent-ledger/ledgerStore.js';
import { createAsset, createCollection as createMediaCollection } from '../src/features/media/mediaService.js';
import { recordInboundMessage } from '../src/features/whatsapp/whatsappService.js';
import { enqueuePendingAction } from '../src/host/actionQueue/store.js';
import { logDecision, recordMeeting, upsertCommitmentBySource, upsertStakeholder } from '../src/features/assistant/assistantService.js';
import { createInvitation } from '../src/features/orgs/invitationsService.js';
import { createSecretConnection } from '../src/features/connections/connectionsService.js';
import { createGoal } from '../src/features/goals/goalsService.js';
import { scheduleFollowUp } from '../src/features/job-search/lifecycle/followUps.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
async function part(tenantId: string, key: string, exporter: string): Promise<SubjectExportPart> {
  const r = await exportSubject(tenantId, key);
  const p = r.parts.find((x) => x.exporter === exporter);
  expect(p, `${exporter} registered`).toBeDefined();
  expect(p!.ok, p!.error).toBe(true);
  return p!;
}
type Row = Record<string, unknown>;
const rows = (p: SubjectExportPart, section: string): Row[] => (p.sections[section] ?? []) as Row[];
const org = async (tenantId: string): Promise<string> => (await createOrg({ tenantId, createdBy: 'u-seed', name: 'Acme', ownerSubject: 'u-seed' })).orgId;

describe('ADR 1170 P2 — exporters batch 5', () => {
  it('1. kb: A\'s own document with text, A\'s authored doc as a header, A\'s collection; never B\'s', async () => {
    const T = uniq('t-kbx'); const T2 = uniq('t-kbx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const colA = await createKbCollection(T, 'o-1', A, { name: 'Alice col' });
    await ingestDocument(T, 'o-1', A, colA.collectionId, { title: 'Alice profile', text: 'alice dossier text' }, { documentId: `profile:${A}` });
    await ingestDocument(T, 'o-1', A, colA.collectionId, { title: 'Policy', text: 'org policy body text' });
    const colB = await createKbCollection(T, 'o-1', B, { name: 'Bob col' });
    await ingestDocument(T, 'o-1', B, colB.collectionId, { title: 'Bob notes', text: 'bob private text' });
    const colX = await createKbCollection(T2, 'o-2', A, { name: 'Alice other tenant' });
    await ingestDocument(T2, 'o-2', A, colX.collectionId, { title: 'elsewhere', text: 'other tenant text' }, { documentId: `profile:${A}` });
    const p = await part(T, A, 'exportSubjectKb');
    expect(rows(p, 'kbSubjectDocuments')).toEqual([expect.objectContaining({ documentId: `profile:${A}`, title: 'Alice profile', text: 'alice dossier text' })]);
    expect(rows(p, 'kbDocumentsAuthored')).toEqual([expect.objectContaining({ title: 'Policy', createdBy: A })]);
    expect(rows(p, 'kbCollections').map((c) => c.name)).toEqual(['Alice col']);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('org policy body text');
    expect(s).not.toContain(B);
    expect(s).not.toContain('bob private text');
    expect(s).not.toContain('other tenant');
    expect(s).not.toContain('enrichment');
  });

  it('2. cms: A\'s page attribution without content, A\'s grant with the admin masked', async () => {
    const T = uniq('t-cmsx'); const T2 = uniq('t-cmsx2');
    const A = uniq('u-alice'); const B = uniq('u-bob'); const ADMIN = uniq('u-admin');
    const O = await org(T); const O2 = await org(T2);
    await updateContentLanguageSettings(T, O, { supportedLocales: ['fr'] }, ADMIN);
    await createPage({ tenantId: T, orgId: O, title: 'Alice page', createdBy: A, authorId: A, sections: [{ type: 'richText', data: { text: 'alice page body' } }] });
    await createPage({ tenantId: T, orgId: O, title: 'Bob page', createdBy: B });
    await putLocaleGrant(T, O, A, ['fr'], ADMIN);
    await createPage({ tenantId: T2, orgId: O2, title: 'Alice other tenant', createdBy: A });
    const p = await part(T, A, 'exportCmsSubject');
    expect(rows(p, 'cmsPagesAttributed')).toEqual([expect.objectContaining({ title: 'Alice page', createdBy: A, authorId: A })]);
    expect(rows(p, 'cmsLocaleGrants')).toEqual([expect.objectContaining({ subject: A, locales: ['fr'], updatedBy: 'other-participant' })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('alice page body');
    expect(s).not.toContain('Bob page');
    expect(s).not.toContain(ADMIN);
    expect(s).not.toContain('Alice other tenant');
  });

  it('3. team ledger: A\'s ledger and proposal; B as decider masked; B\'s proposal text absent', async () => {
    const T = uniq('t-tlx'); const T2 = uniq('t-tlx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const proj = await createProject(T, 'o-1', { name: 'Ledger project' }, A);
    const ledger = await createLedger(proj, A);
    const mine = await proposeDelta({ ledger, patch: { openQuestions: ['alice question'] }, why: 'alice reason', author: { kind: 'user', id: A } });
    await rejectDelta(T, mine.deltaId, B);
    await proposeDelta({ ledger, patch: { openQuestions: ['bob question'] }, why: 'bob reason', author: { kind: 'user', id: B } });
    const proj2 = await createProject(T2, 'o-2', { name: 'Elsewhere' }, A);
    const l2 = await createLedger(proj2, A);
    await proposeDelta({ ledger: l2, patch: {}, why: 'alice other tenant', author: { kind: 'user', id: A } });
    const p = await part(T, A, 'exportTeamLedgerSubject');
    expect(rows(p, 'teamLedgersOwned')).toEqual([expect.objectContaining({ ledgerId: ledger.ledgerId, ownerSubject: A })]);
    const proposal = rows(p, 'teamLedgerDeltas').find((d) => d.deltaId === mine.deltaId);
    expect(proposal).toMatchObject({ why: 'alice reason', status: 'rejected', decidedBy: 'other-participant' });
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('bob reason');
    expect(s).not.toContain('bob question');
    expect(s).not.toContain('alice other tenant');
    expect(s).not.toContain('resultState');
  });

  it('4. media: metadata of A\'s assets and their prompt, never bytes refs or serve tokens', async () => {
    const T = uniq('t-mdx'); const T2 = uniq('t-mdx2');
    const A = uniq('u-alice'); const B = uniq('u-bob');
    const O = await org(T); const O2 = await org(T2);
    const mk = (tenantId: string, orgId: string, by: string, name: string, prompt: string) => createAsset({
      tenantId, orgId, name, contentType: 'image/png', sizeBytes: 10, storageRef: `ref-${name}`, serveToken: `tok-${name}`,
      uploadedBy: by, lineage: { generatedBy: 'ai', prompt },
    });
    await mk(T, O, A, 'alice.png', 'alice prompt');
    await mk(T, O, B, 'bob.png', 'bob prompt');
    await mk(T2, O2, A, 'elsewhere.png', 'other tenant prompt');
    await createMediaCollection(T, O, 'Alice shots', A);
    const p = await part(T, A, 'exportMediaSubject');
    expect(rows(p, 'mediaAssets')).toEqual([expect.objectContaining({ name: 'alice.png', uploadedBy: A, lineage: expect.objectContaining({ prompt: 'alice prompt' }) })]);
    expect(rows(p, 'mediaCollections').map((c) => c.name)).toEqual(['Alice shots']);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('ref-alice');
    expect(s).not.toContain('tok-alice');
    expect(s).not.toContain('storageRef');
    expect(s).not.toContain(B);
    expect(s).not.toContain('other tenant');
  });

  it('5. whatsapp: the window row for A\'s number, never B\'s or another tenant\'s, and no connection id', async () => {
    const T = uniq('t-wax'); const T2 = uniq('t-wax2');
    const A = '+15550001111'; const B = '+15550002222';
    const at = new Date();
    await recordInboundMessage(T, 'conn-wa-secret-id', A, at);
    await recordInboundMessage(T, 'conn-wa-secret-id', B, at);
    await recordInboundMessage(T2, 'conn-wa-2', A, new Date(at.getTime() - 60_000));
    const p = await part(T, A, 'exportWhatsAppSubject');
    expect(rows(p, 'whatsappConversations')).toEqual([{ recipient: A, lastInboundAt: at.toISOString() }]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('conn-wa');
    // A non-phone key matches nothing here.
    expect((await part(T, 'user:alice', 'exportWhatsAppSubject')).rowCount).toBe(0);
  });

  it('6. assistant: A\'s profile, commitment, decision, meeting and action; B and the draft absent', async () => {
    const T = uniq('t-asx'); const T2 = uniq('t-asx2');
    const A = `${uniq('alice')}@acme.test`; const B = `${uniq('bob')}@acme.test`;
    const src = (h: string) => ({ kind: 'manual' as const, externalId: `ext-${h}`, contentHash: h, capturedAt: new Date().toISOString() });
    await upsertStakeholder(T, { person: { kind: 'email', address: A }, importance: 70, notes: 'alice notes' });
    await upsertStakeholder(T, { person: { kind: 'email', address: B }, importance: 20, notes: 'bob notes' });
    await upsertCommitmentBySource(T, { owner: { kind: 'email', address: A }, description: 'alice sends the deck', source: src('c1') });
    await upsertCommitmentBySource(T, { owner: { kind: 'email', address: B }, description: 'bob sends numbers', source: src('c2') });
    await logDecision(T, { statement: 'alice decided X', decidedBy: { kind: 'email', address: A }, source: src('d1') });
    await recordMeeting(T, { calendarEventId: 'cal-secret-1', title: 'Weekly', startAt: new Date().toISOString(), attendees: [{ kind: 'email', address: A }, { kind: 'email', address: B }] });
    await enqueuePendingAction(T, { kind: 'email.send', payload: { to: [A, B] }, draft: 'the draft body' });
    await upsertStakeholder(T2, { person: { kind: 'email', address: A }, notes: 'other tenant notes' });
    const p = await part(T, A, 'exportAssistantSubject');
    expect(rows(p, 'assistantStakeholder')).toEqual([expect.objectContaining({ notes: 'alice notes', importance: 70 })]);
    expect(rows(p, 'assistantCommitments')).toEqual([expect.objectContaining({ description: 'alice sends the deck' })]);
    expect(rows(p, 'assistantDecisions')).toEqual([expect.objectContaining({ statement: 'alice decided X' })]);
    expect(rows(p, 'assistantMeetings')).toEqual([expect.objectContaining({ title: 'Weekly', otherAttendees: 1 })]);
    // Core-shrink S10 (ADR 1241): the pending-action queue and its exporter are host code now.
    const q = await part(T, A, 'exportActionQueueSubject');
    expect(rows(q, 'assistantActions')).toEqual([expect.objectContaining({ kind: 'email.send', roles: ['recipient'] })]);
    expect(rows(p, 'assistantActions')).toEqual([]);
    const s = JSON.stringify([p.sections, q.sections]);
    expect(s).not.toContain(B);
    expect(s).not.toContain('bob notes');
    expect(s).not.toContain('the draft body');
    expect(s).not.toContain('cal-secret-1');
    expect(s).not.toContain('ext-');
    expect(s).not.toContain('other tenant');
  });

  it('7. org invitations: received with the inviter masked, sent with the recipient masked, no token hash', async () => {
    const T = uniq('t-oix'); const T2 = uniq('t-oix2');
    const O = await org(T); const O2 = await org(T2);
    const aEmail = `${uniq('alice')}@acme.test`; const bEmail = `${uniq('bob')}@acme.test`;
    const A = uniq('user:alice'); const B = uniq('user:bob');
    await createInvitation({ tenantId: T, orgId: O, email: aEmail, role: 'viewer', createdBy: B, createdByName: 'Bob Name' });
    await createInvitation({ tenantId: T, orgId: O, email: bEmail, role: 'editor', createdBy: A, createdByName: 'Alice Name' });
    await createInvitation({ tenantId: T2, orgId: O2, email: aEmail, role: 'admin', createdBy: B });
    const received = await part(T, aEmail, 'exportOrgInvitationsSubject');
    expect(rows(received, 'orgInvitationsReceived')).toEqual([expect.objectContaining({ email: aEmail, role: 'viewer', createdBy: 'other-participant' })]);
    const rs = JSON.stringify(received.sections);
    expect(rs).not.toContain(B);
    expect(rs).not.toContain('Bob Name');
    expect(rs).not.toContain('tokenHash');
    expect(rs).not.toContain('admin');
    const sent = await part(T, A, 'exportOrgInvitationsSubject');
    expect(rows(sent, 'orgInvitationsSent')).toEqual([expect.objectContaining({ email: 'other-participant', role: 'editor', createdBy: A, createdByName: 'Alice Name' })]);
    expect(JSON.stringify(sent.sections)).not.toContain(bEmail);
  });

  it('8. connections: A\'s user connection metadata, never the secret, B\'s, or an org connection', async () => {
    const T = uniq('t-cnx'); const T2 = uniq('t-cnx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    await createSecretConnection({ tenantId: T, provider: 'meta-ads', kind: 'bearer', secret: 'ALICE_SECRET_TOKEN', scope: 'user', userId: A, displayName: 'Alice ads' });
    await createSecretConnection({ tenantId: T, provider: 'meta-ads', kind: 'bearer', secret: 'BOB_SECRET_TOKEN', scope: 'user', userId: B, displayName: 'Bob ads' });
    await createSecretConnection({ tenantId: T, provider: 'tiktok-ads', kind: 'bearer', secret: 'ORG_SECRET_TOKEN', scope: 'org', orgId: 'o-1', displayName: 'Org ads' });
    await createSecretConnection({ tenantId: T2, provider: 'meta-ads', kind: 'bearer', secret: 'X', scope: 'user', userId: A, displayName: 'Alice other tenant' });
    const p = await part(T, A, 'exportSubjectConnections');
    expect(rows(p, 'connections')).toEqual([expect.objectContaining({ provider: 'meta-ads', kind: 'bearer', displayName: 'Alice ads', userId: A })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('SECRET_TOKEN');
    expect(s).not.toContain('generation');
    expect(s).not.toContain(B);
    expect(s).not.toContain('Org ads');
    expect(s).not.toContain('other tenant');
  });

  it('9. goals: A\'s goal in this tenant only', async () => {
    const T = uniq('t-glx'); const T2 = uniq('t-glx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const mk = (tenant: string, principal: string, objective: string) => createGoal({
      objective, completion: { check: 'verifier', verifierRef: 'b5:v' }, continuation: { mode: 'manual' }, bounds: { maxLoopIterations: 3 }, owner: { tenant, principal },
    });
    await mk(T, A, 'alice goal');
    await mk(T, B, 'bob goal');
    await mk(T2, A, 'alice other tenant');
    const p = await part(T, A, 'exportGoalsForSubject');
    expect(rows(p, 'goals')).toEqual([expect.objectContaining({ objective: 'alice goal', owner: { tenant: T, principal: A } })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('bob goal');
    expect(s).not.toContain('other tenant');
    expect(s).not.toContain('"host"');
  });

  it('10. follow-ups: A\'s follow-up in this tenant only', async () => {
    const T = uniq('t-fux'); const T2 = uniq('t-fux2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const now = Date.now();
    await scheduleFollowUp({ tenantId: T, dealId: 'deal-alice', subjectId: A, stage: 'applied', now, isReplay: false });
    await scheduleFollowUp({ tenantId: T, dealId: 'deal-bob', subjectId: B, stage: 'applied', now, isReplay: false });
    await scheduleFollowUp({ tenantId: T2, dealId: 'deal-elsewhere', subjectId: A, stage: 'applied', now, isReplay: false });
    const p = await part(T, A, 'exportSubjectFollowUps');
    expect(rows(p, 'jobSearchFollowUps')).toEqual([expect.objectContaining({ dealId: 'deal-alice', stage: 'applied', subjectId: A })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('deal-elsewhere');
  });

  it('11. all ten are registered and mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of ['exportSubjectKb', 'exportCmsSubject', 'exportTeamLedgerSubject', 'exportMediaSubject', 'exportWhatsAppSubject', 'exportAssistantSubject', 'exportOrgInvitationsSubject', 'exportSubjectConnections', 'exportGoalsForSubject', 'exportSubjectFollowUps']) expect(ids, id).toContain(id);
    expect(subjectExportCoverage().covered).toEqual(expect.arrayContaining(['eraseKbSubject', 'eraseCmsSubject', 'eraseTeamLedgerSubject', 'eraseMediaSubject', 'eraseWhatsAppSubject', 'eraseAssistantSubject', 'eraseOrgInvitationsSubject', 'eraseSubjectConnections', 'eraseGoalsForSubject', 'eraseSubjectFollowUps']));
  });
});
