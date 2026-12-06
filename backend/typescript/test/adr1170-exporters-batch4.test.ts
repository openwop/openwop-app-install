/**
 * ADR 1170 P2 — ten more subject exporters (kanban, projects, chat posts,
 * tickets, schedules, approvals, documents, canvas, strategy, priority matrix),
 * each a read-only mirror of its eraser.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writers, then exports A in the first
 * tenant. Red when: A's rows are missing, B's rows or B's id appear, the other
 * tenant's row appears, or a field the exporter must leave out is present.
 *
 *  1. kanban: A's board and card; B as assignee on A's card is masked.
 *  2. projects: the project A created; B's project absent.
 *  3. chat posts: A's message body; B's message absent; no meta.
 *  4. tickets: as requester, A's inbound + the reply sent to them, no internal
 *     note, staff masked; as staff, only A's own message on B's ticket.
 *  5. schedules: A's job; B's job absent.
 *  6. approvals: submitted (no proposal text), decided (A's note), approver ref.
 *  7. documents: A's document, the version A wrote, A's template; no tokens.
 *  8. canvas: A's canvas with state, A's captured version without the snapshot.
 *  9. strategy: A's strategy with B's initiative ownership left out.
 * 10. priority matrix: A's list with only A's voter weight, A's peer.
 * 11. registry: all ten are registered and mirror their erasers.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportSubject, registeredSubjectExporterIds, subjectExportCoverage, type SubjectExportPart } from '../src/host/subjectExport.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { createBoard, createCard } from '../src/host/kanbanService.js';
import { createProject } from '../src/features/projects/projectsService.js';
import { createTicket, appendMessage } from '../src/features/service-desk/tickets.js';
import { registerJob } from '../src/host/schedulingService.js';
import { createApproval, createCompensationApproval, insertApproval } from '../src/host/approvalService.js';
import { createDocument, addVersion, createTemplate } from '../src/features/documents/documentsService.js';
import { createCanvasForTenant, snapshotCanvas } from '../src/host/canvasSurface.js';
import { createStrategy } from '../src/features/strategy/strategyService.js';
import { createList, updateList } from '../src/features/priority-matrix/priorityMatrixService.js';
import { addPeer } from '../src/features/priority-matrix/federationService.js';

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

describe('ADR 1170 P2 — exporters batch 4', () => {
  it('1. kanban: A gets the board they own and the card they created; B is masked', async () => {
    const T = uniq('t-kx'); const T2 = uniq('t-kx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const boardA = await createBoard({ tenantId: T, name: 'Alice board', ownerUserId: A });
    const boardB = await createBoard({ tenantId: T, name: 'Bob board', ownerUserId: B });
    await createCard({ boardId: boardA.id, columnId: boardA.columns[0]!.id, title: 'Alice task', createdBy: A, assigneeId: B });
    await createCard({ boardId: boardB.id, columnId: boardB.columns[0]!.id, title: 'Bob task', createdBy: B });
    const other = await createBoard({ tenantId: T2, name: 'Alice elsewhere', ownerUserId: A });
    await createCard({ boardId: other.id, columnId: other.columns[0]!.id, title: 'Alice other tenant', createdBy: A });
    const p = await part(T, A, 'exportSubjectKanban');
    expect(rows(p, 'kanbanBoardsOwned').map((b) => b.name)).toEqual(['Alice board']);
    expect(rows(p, 'kanbanCards')).toHaveLength(1);
    expect(rows(p, 'kanbanCards')[0]).toMatchObject({ title: 'Alice task', createdBy: A, assigneeId: 'other-participant', tenantId: T });
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('Bob task');
    expect(s).not.toContain('Alice other tenant');
  });

  it('2. projects: A gets the project they created, never B\'s', async () => {
    const T = uniq('t-prx'); const T2 = uniq('t-prx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    await createProject(T, 'o-1', { name: 'Alice project' }, A);
    await createProject(T, 'o-1', { name: 'Bob project' }, B);
    await createProject(T2, 'o-2', { name: 'Alice other tenant' }, A);
    const p = await part(T, A, 'exportSubjectProjects');
    expect(rows(p, 'projects')).toHaveLength(1);
    expect(rows(p, 'projects')[0]).toMatchObject({ name: 'Alice project', createdBy: A });
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('Alice other tenant');
  });

  it('3. chat posts: A gets their own messages, never B\'s or another tenant\'s, and no meta', async () => {
    const T = uniq('t-cpx'); const T2 = uniq('t-cpx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const storage = hostExtStorage();
    const now = new Date().toISOString();
    const sid = uniq('chan'); const sid2 = uniq('chan');
    await storage.createChatSession({ sessionId: sid, tenantId: T, title: 'Channel', createdAt: now, updatedAt: now, messageCount: 0 });
    await storage.createChatSession({ sessionId: sid2, tenantId: T2, title: 'Other', createdAt: now, updatedAt: now, messageCount: 0 });
    const post = (sessionId: string, messageId: string, author: string, text: string) => storage.appendChatMessage({
      messageId, sessionId, role: 'user', content: JSON.stringify({ text }), meta: JSON.stringify({ provider: 'x' }), authorSubject: author, createdAt: new Date().toISOString(),
    } as Parameters<typeof storage.appendChatMessage>[0]);
    await post(sid, uniq('m'), A, 'hello from alice');
    await post(sid, uniq('m'), B, 'hello from bob');
    await post(sid2, uniq('m'), A, 'alice in another tenant');
    const p = await part(T, A, 'exportSubjectChatPosts');
    expect(rows(p, 'chatPosts')).toHaveLength(1);
    expect(rows(p, 'chatPosts')[0]).toMatchObject({ sessionId: sid, authorSubject: A, content: { text: 'hello from alice' } });
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('hello from bob');
    expect(s).not.toContain('another tenant');
    expect(s).not.toContain('provider');
  });

  it('4. tickets: requester and staff legs, internal notes and the other people left out', async () => {
    const T = uniq('t-tkx'); const T2 = uniq('t-tkx2');
    const staffA = uniq('user:alice'); const staffB = uniq('user:bob');
    const { ticket: forAlice } = await createTicket({
      tenantId: T, orgId: 'o-1', subject: 'Alice needs help', channel: 'manual', requester: { email: 'alice@acme.test' }, createdBy: staffB,
      firstMessage: { messageId: uniq('m'), body: 'alice inbound words', author: 'visitor', direction: 'inbound' },
    });
    await appendMessage(T, forAlice.ticketId, { messageId: uniq('m'), body: 'reply to alice', author: staffB, direction: 'outbound' });
    await appendMessage(T, forAlice.ticketId, { messageId: uniq('m'), body: 'internal staff note', author: staffB, direction: 'internal' });
    const { ticket: forBob } = await createTicket({
      tenantId: T, orgId: 'o-1', subject: 'Bob needs help', channel: 'manual', requester: { email: 'bob@acme.test' }, createdBy: staffB,
      firstMessage: { messageId: uniq('m'), body: 'bob inbound words', author: 'visitor', direction: 'inbound' },
    });
    await appendMessage(T, forBob.ticketId, { messageId: uniq('m'), body: 'alice staff reply', author: staffA, direction: 'outbound' });
    await createTicket({ tenantId: T2, orgId: 'o-2', subject: 'Other tenant', channel: 'manual', requester: { email: 'alice@acme.test' }, createdBy: staffB });

    const req = await part(T, 'alice@acme.test', 'exportSubjectTickets');
    expect(rows(req, 'ticketsAsRequester')).toHaveLength(1);
    const t = rows(req, 'ticketsAsRequester')[0]!;
    expect(t).toMatchObject({ ticketId: forAlice.ticketId, requester: { email: 'alice@acme.test' }, createdBy: 'other-participant' });
    expect((t.messages as Row[]).map((m) => m.body)).toEqual(['alice inbound words', 'reply to alice']);
    expect((t.messages as Row[])[1]!.author).toBe('other-participant');
    const rs = JSON.stringify(req.sections);
    expect(rs).not.toContain('internal staff note');
    expect(rs).not.toContain(staffB);
    expect(rs).not.toContain('bob');
    expect(rs).not.toContain('Other tenant');

    const staff = await part(T, staffA, 'exportSubjectTickets');
    expect(rows(staff, 'ticketsAsStaff')).toHaveLength(1);
    expect(rows(staff, 'ticketsAsStaff')[0]).toMatchObject({ ticketId: forBob.ticketId });
    expect((rows(staff, 'ticketsAsStaff')[0]!.messages as Row[]).map((m) => m.body)).toEqual(['alice staff reply']);
    const ss = JSON.stringify(staff.sections);
    expect(ss).not.toContain('bob@acme.test');
    expect(ss).not.toContain('bob inbound words');
    expect(ss).not.toContain('Bob needs help');
  });

  it('5. schedules: A gets the job they own, never B\'s', async () => {
    const T = uniq('t-sx'); const T2 = uniq('t-sx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    await registerJob({ jobId: uniq('job-a'), tenantId: T, cronExpr: '0 9 * * 1', ownerUserId: A, enabled: false, workflowId: 'wf-alice' });
    await registerJob({ jobId: uniq('job-b'), tenantId: T, cronExpr: '0 9 * * 1', ownerUserId: B, enabled: false, workflowId: 'wf-bob' });
    await registerJob({ jobId: uniq('job-a2'), tenantId: T2, cronExpr: '0 9 * * 1', ownerUserId: A, enabled: false, workflowId: 'wf-alice-other' });
    const p = await part(T, A, 'exportSubjectSchedules');
    expect(rows(p, 'scheduledJobs')).toHaveLength(1);
    expect(rows(p, 'scheduledJobs')[0]).toMatchObject({ ownerUserId: A, workflowId: 'wf-alice', tenantId: T });
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('wf-alice-other');
  });

  it('6. approvals: submitted, decided and approver legs, with the proposal text left out', async () => {
    const T = uniq('t-ax'); const T2 = uniq('t-ax2');
    const A = uniq('alice'); const B = uniq('bob');
    const sub = await createCompensationApproval({ tenantId: T, runId: 'r-1', workflowId: 'wf', compensationId: 'c-1', compensationNodeTypeId: 'n', requestedBy: A, proposal: 'undo the charge for the customer' });
    await createCompensationApproval({ tenantId: T, runId: 'r-2', workflowId: 'wf', compensationId: 'c-2', compensationNodeTypeId: 'n', requestedBy: B, proposal: 'bob proposal' });
    const gate = await createApproval({ tenantId: T, rosterId: 'r', persona: 'P', workflowId: 'wf', proposal: 'gate proposal', policy: { requiredApprovals: 1, approverRefs: [A, B] } });
    const decided = await createApproval({ tenantId: T, rosterId: 'r', persona: 'P', workflowId: 'wf', proposal: 'decided proposal' });
    await insertApproval({ ...decided, status: 'approved', decidedBy: A, note: 'alice says yes', resolvedAt: new Date().toISOString() });
    await createCompensationApproval({ tenantId: T2, runId: 'r-3', workflowId: 'wf', compensationId: 'c-3', compensationNodeTypeId: 'n', requestedBy: A, proposal: 'other tenant' });
    const p = await part(T, A, 'exportApprovalSubject');
    expect(rows(p, 'approvalsSubmitted')).toEqual([expect.objectContaining({ approvalId: sub.approvalId, fields: { 'compensationAction.requestedBy': A } })]);
    expect(rows(p, 'approvalsDecided')).toEqual([expect.objectContaining({ approvalId: decided.approvalId, decidedBy: A, note: 'alice says yes' })]);
    expect(rows(p, 'approvalsAsApprover').map((r) => r.approvalId)).toEqual([gate.approvalId]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('undo the charge');
    expect(s).not.toContain('gate proposal');
    expect(s).not.toContain('decided proposal');
    expect(s).not.toContain('other tenant');
  });

  it('7. documents: A\'s document, version and template, with B masked and no render tokens', async () => {
    const T = uniq('t-dx'); const T2 = uniq('t-dx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const doc = await createDocument({ tenantId: T, orgId: 'o-1', title: 'Alice memo', kind: 'memo', provenance: { producedBy: { kind: 'user', id: A } }, createdBy: A });
    await addVersion(T, 'o-1', doc.documentId, { content: 'alice wrote this', producedBy: { kind: 'user', id: A }, renderedMediaToken: 'render-capability-xyz' });
    await addVersion(T, 'o-1', doc.documentId, { content: 'bob edit', producedBy: { kind: 'user', id: B } });
    await createDocument({ tenantId: T, orgId: 'o-1', title: 'Bob memo', kind: 'memo', provenance: { producedBy: { kind: 'user', id: B } }, createdBy: B });
    await createTemplate({ tenantId: T, orgId: 'o-1', name: 'Alice template', kind: 'memo', promptBody: 'Write a memo', createdBy: A });
    await createDocument({ tenantId: T2, orgId: 'o-2', title: 'Alice other tenant', kind: 'memo', provenance: { producedBy: { kind: 'user', id: A } }, createdBy: A });
    const p = await part(T, A, 'exportDocumentSubject');
    expect(rows(p, 'documents')).toHaveLength(1);
    expect(rows(p, 'documents')[0]).toMatchObject({ title: 'Alice memo', createdBy: A, producedBy: { kind: 'user', id: A } });
    expect(rows(p, 'documentVersions').map((v) => v.content)).toEqual(['alice wrote this']);
    expect(rows(p, 'documentTemplates').map((t) => t.name)).toEqual(['Alice template']);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('bob edit');
    expect(s).not.toContain('render-capability-xyz');
    expect(s).not.toContain('Alice other tenant');
  });

  it('8. canvas: A\'s owned canvas with state and the version they captured, without the snapshot', async () => {
    const T = uniq('t-cvx'); const T2 = uniq('t-cvx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const mine = await createCanvasForTenant(T, { canvasTypeId: 'drawing', name: 'Alice canvas', ownerSubject: { kind: 'user', id: A }, initialState: { shapes: ['alice-shape'] } });
    const theirs = await createCanvasForTenant(T, { canvasTypeId: 'drawing', name: 'Bob canvas', ownerSubject: { kind: 'user', id: B }, initialState: { shapes: ['bob-shape'] } });
    await snapshotCanvas({ tenantId: T, canvasId: theirs.canvasId, state: { shapes: ['bob-shape', 'snapshot-bytes'] }, version: 2 }, A, { force: true });
    await snapshotCanvas({ tenantId: T, canvasId: mine.canvasId, state: { shapes: ['bob-captured'] }, version: 2 }, B, { force: true });
    await createCanvasForTenant(T2, { canvasTypeId: 'drawing', name: 'Alice other tenant', ownerSubject: { kind: 'user', id: A } });
    const p = await part(T, A, 'exportSubjectCanvas');
    expect(rows(p, 'canvasesOwned')).toHaveLength(1);
    expect(rows(p, 'canvasesOwned')[0]).toMatchObject({ name: 'Alice canvas', state: { shapes: ['alice-shape'] } });
    expect(rows(p, 'canvasVersionsCaptured')).toEqual([expect.objectContaining({ canvasId: theirs.canvasId, capturedBy: A, version: 2 })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('snapshot-bytes');
    expect(s).not.toContain('Bob canvas');
    expect(s).not.toContain('Alice other tenant');
  });

  it('9. strategy: A\'s strategy and initiative, without B\'s', async () => {
    const T = uniq('t-stx'); const T2 = uniq('t-stx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    await createStrategy(T, 'o-1', A, { title: 'Alice strategy', initiatives: [{ id: 'i-a', title: 'Alice initiative', ownerUserId: A }, { id: 'i-b', title: 'Bob initiative', ownerUserId: B }] });
    await createStrategy(T, 'o-1', B, { title: 'Bob strategy' });
    await createStrategy(T2, 'o-2', A, { title: 'Alice other tenant' });
    const p = await part(T, A, 'exportSubjectStrategy');
    expect(rows(p, 'strategies')).toHaveLength(1);
    expect(rows(p, 'strategies')[0]).toMatchObject({ title: 'Alice strategy', createdBy: A });
    expect((rows(p, 'strategies')[0]!.initiativesOwned as Row[]).map((i) => i.title)).toEqual(['Alice initiative']);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('Bob strategy');
    expect(s).not.toContain('Bob initiative');
    expect(s).not.toContain('Alice other tenant');
  });

  it('10. priority matrix: A\'s list with only their own voter weight, and their peer', async () => {
    const T = uniq('t-pmx'); const T2 = uniq('t-pmx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const list = await createList(T, 'o-1', A, { name: 'Alice list', votingMode: 'multi-voter' });
    await updateList(T, list.id, { voterWeights: { [A]: 3, [B]: 5 } }, A);
    await createList(T, 'o-1', B, { name: 'Bob list' });
    await addPeer(T, A, { label: 'Alice peer', baseUrl: 'https://peer-a.example.test' });
    await addPeer(T, B, { label: 'Bob peer', baseUrl: 'https://peer-b.example.test' });
    await createList(T2, 'o-2', A, { name: 'Alice other tenant' });
    const p = await part(T, A, 'exportSubjectPriorityMatrix');
    expect(rows(p, 'priorityLists')).toEqual([expect.objectContaining({ name: 'Alice list', createdBy: A, voterWeights: { [A]: 3 } })]);
    expect(rows(p, 'priorityPeers').map((x) => x.label)).toEqual(['Alice peer']);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('Bob list');
    expect(s).not.toContain('Bob peer');
    expect(s).not.toContain('Alice other tenant');
  });

  it('11. all ten are registered and mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of ['exportSubjectKanban', 'exportSubjectProjects', 'exportSubjectChatPosts', 'exportSubjectTickets', 'exportSubjectSchedules', 'exportApprovalSubject', 'exportDocumentSubject', 'exportSubjectCanvas', 'exportSubjectStrategy', 'exportSubjectPriorityMatrix']) expect(ids, id).toContain(id);
    expect(subjectExportCoverage().covered).toEqual(expect.arrayContaining(['eraseSubjectKanban', 'eraseSubjectProjects', 'eraseSubjectChatPosts', 'eraseSubjectTickets', 'eraseSubjectSchedules', 'eraseApprovals', 'eraseDocumentSubject', 'eraseSubjectCanvas', 'eraseSubjectStrategy', 'eraseSubjectPriorityMatrix']));
  });
});
