/**
 * ADR 1197 P2 — files an outside collaborator attaches in the client chat.
 *
 *  - each limit is refused with a typed 4xx before anything is stored: the type
 *    (proven by the bytes: a PDF or a Word file labelled `.xlsx` is refused), the
 *    size, the files per turn, the files per grant per day, the scanner;
 *  - another grant, or a firm member, cannot use or delete a grant's file;
 *  - the turn names the files inside the collaborator's fence;
 *  - the collaborator's erasure, their org's teardown, and clearing the
 *    conversation each delete the files and their bytes.
 *
 * Sabotage notes: dropping the OOXML part check in `attachmentContentType` reds
 * "a Word file labelled as Excel"; dropping the grant check in `attachmentsForTurn`
 * reds "another grant cannot use it"; dropping `registerCollabAttachments` reds the
 * erasure and teardown tests.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { AiToolCallRequest, AiToolCallResult } from '../src/executor/types.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getUser } from '../src/features/users/usersService.js';
import { eraseExternalCollaboratorSubject, purgeCollaboratorsForOrg, type CollaboratorGrant } from '../src/host/externalCollaborators.js';
import { __resetCollabTurnCapsForTests, __setCollabTurnModelForTests } from '../src/host/collaboratorTurn.js';
import { __resetCollaboratorTurnMemoryForTests } from '../src/host/collaboratorTurnMemory.js';
import { __readAttachmentForTests, __resetCollabAttachmentsForTests } from '../src/host/collabAttachments.js';
import { registerUploadScanner } from '../src/host/uploadScan.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../src/features/projects/clientPortal.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const users = getToggleDefault('users');
  if (users) await saveConfig({ ...users, status: 'on' }, 'test');
  const portal = getToggleDefault(PROJECTS_CLIENT_PORTAL_TOGGLE);
  if (portal) await saveConfig({ ...portal, status: 'on' }, 'test');
}, 120_000);
// Most tests run with the dev waiver; the scanner tests set their own state.
beforeEach(() => { process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL = 'true'; });
afterEach(async () => {
  delete process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL;
  delete process.env.OPENWOP_COLLAB_ATTACHMENTS_PER_GRANT_DAY;
  registerUploadScanner(null);
  __setCollabTurnModelForTests(undefined);
  await __resetCollabTurnCapsForTests();
  await __resetCollaboratorTurnMemoryForTests();
  await __resetCollabAttachmentsForTests();
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T; raw: string }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1] ?? cookie; }
    const raw = res.status === 204 ? '' : await res.text();
    let parsed: unknown;
    try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
    return { status: res.status, body: parsed as T, raw };
  };
  return { get: <T>(p: string) => call<T>('GET', p), post: <T>(p: string, b?: unknown) => call<T>('POST', p, b), del: <T>(p: string) => call<T>('DELETE', p) };
}
type Client = ReturnType<typeof client>;
const C = (orgId: string): string => `/host/openwop-app/orgs/${encodeURIComponent(orgId)}/collaborators`;
const TURN = (g: string): string => `/host/openwop-app/collab/grants/${g}/turn`;
const TURNS = (g: string): string => `/host/openwop-app/collab/grants/${g}/turns`;
const ATT = (g: string): string => `/host/openwop-app/collab/grants/${g}/attachments`;

let n = 0;
async function firm() {
  const tenantId = `ws:t-1197p2-${n++}`;
  const admin = client();
  expect((await admin.post('/host/openwop-app/test/login', { email: `owner-1197-${n}@studio.test`, tenantId })).status).toBe(201);
  const org = await admin.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Riverside renovation' });
  const p = await admin.post<{ id: string }>('/host/openwop-app/projects', { orgId: org.body.orgId, name: 'Kitchen and bath' });
  return { tenantId, orgId: org.body.orgId, projectId: p.body.id, admin };
}
async function collaborator(f: { orgId: string; projectId: string; admin: Client }, displayName: string) {
  const person = client();
  const v = await person.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `att-${n++}@outside.test` });
  const email = (await getUser(v.body.user.userId))?.email ?? '';
  const inv = await f.admin.post<{ collaborator: { collaboratorId: string }; invite: { token: string } }>(C(f.orgId), { kind: 'client-stakeholder', email, displayName });
  expect((await person.post('/host/openwop-app/collab/invites/accept', { token: inv.body.invite.token })).status).toBe(200);
  const g = await f.admin.post<{ grant: CollaboratorGrant }>(`${C(f.orgId)}/${inv.body.collaborator.collaboratorId}/grants`, { resource: { kind: 'project', id: f.projectId }, actions: ['view'], expiresInDays: 30 });
  expect(g.status, g.raw).toBe(201);
  return { person, email, grantId: g.body.grant.grantId };
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64');
const pdf = (tag = ''): Buffer => Buffer.from(`%PDF-1.4\n% schedule ${tag}\n%%EOF\n`);
const png = (): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
async function ooxml(part: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file(part, '<x/>');
  return zip.generateAsync({ type: 'nodebuffer' });
}
interface View { attachmentId: string; name: string; mime: string; bytes: number }
const upload = (c: { person: Client; grantId: string }, name: string, contentType: string, bytes: Buffer) =>
  c.person.post<{ attachment: View; error?: { details?: Record<string, unknown> } }>(ATT(c.grantId), { name, contentType, contentBase64: b64(bytes) });
const reasonOf = (r: Res<unknown>): unknown => (r.body as { details?: { reason?: unknown } } | undefined)?.details?.reason ?? r.raw;

describe('ADR 1197 P2 — what a collaborator may attach', () => {
  it('stores a PDF, Word, Excel, CSV and image file, each proven by its bytes; the same file twice is stored once', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const first = await upload(c, 'schedule.pdf', 'application/pdf', pdf());
    expect(first.status, first.raw).toBe(201);
    expect(first.body.attachment).toMatchObject({ name: 'schedule.pdf', mime: 'application/pdf' });
    expect((await upload(c, 'notes.docx', DOCX, await ooxml('word/document.xml'))).status).toBe(201);
    expect((await upload(c, 'costs.xlsx', XLSX, await ooxml('xl/workbook.xml'))).status).toBe(201);
    expect((await upload(c, 'costs.csv', 'text/csv', Buffer.from('item,cost\ntile,400\n'))).status).toBe(201);
    // A PNG labelled JPEG is stored as what it is.
    const scan = await upload(c, 'page.jpg', 'image/jpeg', png());
    expect(scan.status).toBe(201);
    expect(scan.body.attachment.mime).toBe('image/png');
    const again = await upload(c, 'schedule-copy.pdf', 'application/pdf', pdf());
    expect(again.status).toBe(200);
    expect(again.body.attachment.attachmentId).toBe(first.body.attachment.attachmentId);
  });

  it('refuses a file that is not what it says (415), before storing it', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const refused: Array<[string, string, Buffer]> = [
      ['schedule.xlsx', XLSX, pdf()], // a PDF labelled as Excel
      ['notes.xlsx', XLSX, await ooxml('word/document.xml')], // a Word file labelled as Excel
      ['data.csv', 'text/csv', Buffer.from([0x61, 0x00, 0x62])], // binary labelled CSV
      ['logo.png', 'image/png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
      ['page.html', 'text/html', Buffer.from('<p>hi</p>')],
    ];
    for (const [name, type, bytes] of refused) {
      const r = await upload(c, name, type, bytes);
      expect(r.status, `${name} as ${type}`).toBe(415);
      expect(reasonOf(r)).toBe('attachment_type');
    }
    // Nothing was spent: a cap of one still takes a real file.
    process.env.OPENWOP_COLLAB_ATTACHMENTS_PER_GRANT_DAY = '1';
    expect((await upload(c, 'schedule.pdf', 'application/pdf', pdf())).status).toBe(201);
  });

  it('refuses a file over 10 MB (413)', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const big = Buffer.concat([pdf(), Buffer.alloc(10 * 1024 * 1024)]);
    const r = await upload(c, 'huge.pdf', 'application/pdf', big);
    expect(r.status, r.raw.slice(0, 200)).toBe(413);
    expect(reasonOf(r)).toBe('attachment_too_large');
  });

  it('refuses the file over the grant\'s daily allowance (429); a refused file spends none', async () => {
    process.env.OPENWOP_COLLAB_ATTACHMENTS_PER_GRANT_DAY = '2';
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    expect((await upload(c, 'a.pdf', 'application/pdf', pdf('a'))).status).toBe(201);
    expect((await upload(c, 'bad.pdf', 'application/pdf', Buffer.from('not a pdf'))).status).toBe(415);
    expect((await upload(c, 'b.pdf', 'application/pdf', pdf('b'))).status).toBe(201);
    const third = await upload(c, 'c.pdf', 'application/pdf', pdf('c'));
    expect(third.status).toBe(429);
    expect(reasonOf(third)).toBe('attachments_per_grant_day');
  });

  it('refuses every upload while no scanner is set up (503), and an infected file (422) without spending', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    delete process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL;
    const none = await upload(c, 'a.pdf', 'application/pdf', pdf('a'));
    expect(none.status).toBe(503);
    expect(reasonOf(none)).toBe('scanner_required');
    process.env.OPENWOP_COLLAB_ATTACHMENTS_PER_GRANT_DAY = '1';
    registerUploadScanner({ scan: async ({ bytes }) => (bytes.includes(Buffer.from('EICAR')) ? 'infected' : 'clean') });
    const bad = await upload(c, 'bad.pdf', 'application/pdf', pdf('EICAR'));
    expect(bad.status).toBe(422);
    expect(reasonOf(bad)).toBe('scan_infected');
    expect((await upload(c, 'ok.pdf', 'application/pdf', pdf('ok'))).status).toBe(201);
  });
});

describe('ADR 1197 P2 — the files on a turn', () => {
  const answering = (seen: AiToolCallRequest[]) => async (r: AiToolCallRequest): Promise<AiToolCallResult> => { seen.push(r); return { content: 'Got it.', toolCalls: [] }; };

  it('a turn names its files inside the collaborator\'s fence, and may carry files alone', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const a = await upload(c, 'schedule.pdf', 'application/pdf', pdf());
    const seen: AiToolCallRequest[] = [];
    __setCollabTurnModelForTests(answering(seen));
    const r = await c.person.post(TURN(c.grantId), { attachmentIds: [a.body.attachment.attachmentId] });
    expect(r.status, r.raw).toBe(200);
    const sent = String(seen[0]!.messages[seen[0]!.messages.length - 1]!.content);
    expect(sent).toMatch(/BEGIN UNTRUSTED CONTENT[\s\S]*Attached files: schedule\.pdf \(application\/pdf[\s\S]*END UNTRUSTED CONTENT/);
    // An empty turn with no files is still refused.
    expect((await c.person.post(TURN(c.grantId), { message: '' })).status).toBe(400);
  });

  it('refuses more than 3 files on one turn (400)', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const ids: string[] = [];
    for (const t of ['a', 'b', 'c', 'd']) ids.push((await upload(c, `${t}.pdf`, 'application/pdf', pdf(t))).body.attachment.attachmentId);
    __setCollabTurnModelForTests(answering([]));
    const r = await c.person.post(TURN(c.grantId), { message: 'Here', attachmentIds: ids });
    expect(r.status).toBe(400);
    expect(reasonOf(r)).toBe('attachments_per_turn');
  });

  it('another grant cannot use or delete it, and a firm member cannot attach through the grant', async () => {
    const f = await firm();
    const oak = await collaborator(f, 'Oak Builders');
    const garcia = await collaborator(f, 'The Garcias');
    const a = (await upload(oak, 'schedule.pdf', 'application/pdf', pdf())).body.attachment;
    __setCollabTurnModelForTests(answering([]));
    expect((await garcia.person.post(TURN(garcia.grantId), { message: 'Hi', attachmentIds: [a.attachmentId] })).status).toBe(404);
    expect((await garcia.person.del(`${ATT(oak.grantId)}/${a.attachmentId}`)).status).toBe(404);
    expect((await garcia.person.del(`${ATT(garcia.grantId)}/${a.attachmentId}`)).status).toBe(404);
    expect((await f.admin.post(ATT(oak.grantId), { name: 'x.pdf', contentType: 'application/pdf', contentBase64: b64(pdf()) })).status).toBe(404);
    expect((await __readAttachmentForTests(oak.grantId, a.attachmentId)).hasBytes).toBe(true);
    expect((await oak.person.del(`${ATT(oak.grantId)}/${a.attachmentId}`)).status).toBe(204);
    expect(await __readAttachmentForTests(oak.grantId, a.attachmentId)).toEqual({ row: null, hasBytes: false });
  });
});

describe('ADR 1197 P2 — erasure and retention (D7)', () => {
  async function held() {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const a = (await upload(c, 'schedule.pdf', 'application/pdf', pdf())).body.attachment;
    // Non-vacuous: the file and its bytes exist first.
    expect((await __readAttachmentForTests(c.grantId, a.attachmentId)).hasBytes).toBe(true);
    return { f, c, a };
  }
  const gone = { row: null, hasBytes: false };

  it('the collaborator\'s erasure deletes their files and bytes', async () => {
    const { f, c, a } = await held();
    await eraseExternalCollaboratorSubject(f.tenantId, `email:${c.email}`);
    expect(await __readAttachmentForTests(c.grantId, a.attachmentId)).toEqual(gone);
  });

  it('an org teardown deletes them', async () => {
    const { f, c, a } = await held();
    await purgeCollaboratorsForOrg(f.tenantId, f.orgId);
    expect(await __readAttachmentForTests(c.grantId, a.attachmentId)).toEqual(gone);
  });

  it('clearing the conversation deletes them', async () => {
    const { c, a } = await held();
    expect((await c.person.del(TURNS(c.grantId))).status).toBe(204);
    expect(await __readAttachmentForTests(c.grantId, a.attachmentId)).toEqual(gone);
  });
});
