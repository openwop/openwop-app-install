/**
 * ADR 1197 P3 — a client tool reads the text of a file the collaborator attached.
 *
 *  - a tool sees the current turn (the words and the files, never the bytes);
 *  - `readAttachmentText` refuses a file that is not this grant's, and (P4) any file
 *    once the grant is revoked or expired, whatever the caller's scope says;
 *  - a scan with no credential that may read it is `ocr_unavailable`, and NO
 *    managed call is made (ADR 1018 D8);
 *  - a scan read on the firm's credential is OCR'd once: the second read is the
 *    cache; the firm's daily page cap refuses the next scan (`ocr_page_cap`);
 *  - a file's text reaches the model only inside the tool loop's untrusted fence;
 *  - clearing the conversation deletes the cached text with the file.
 *
 * Sabotage-witnessed (2026-12-02, one at a time, each red on its own test only):
 * dropping the grant check in `readAttachmentText` reds "another
 * grant's file"; making `resolveOutsiderMediaAi` fall back to managed reds "no
 * credential"; skipping the cache read reds "the cache pays once"; no page cap reds
 * "ocr_page_cap"; leaving `turn` off the scope reds "a tool sees the turn"; (P4) dropping
 * the grant re-check reds "a revoked or expired grant's file". The fence is
 * the shared tool loop's (every tool result), witnessed here end to end.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const managed = vi.hoisted(() => ({ underlying: null as string | null, calls: 0 }));
vi.mock('../src/providers/managedProvider.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/providers/managedProvider.js')>();
  return {
    ...real,
    managedUnderlyingProvider: (ref: string) => managed.underlying ?? real.managedUnderlyingProvider(ref),
    dispatchManagedChat: async (...args: Parameters<typeof real.dispatchManagedChat>) => {
      if (managed.underlying === null) return real.dispatchManagedChat(...args);
      managed.calls += 1;
      return { completion: `OCR page ${managed.calls}: pour the slab` } as Awaited<ReturnType<typeof real.dispatchManagedChat>>;
    },
  };
});

import { createApp } from '../src/index.js';
import type { AiToolCallRequest, AiToolCallResult } from '../src/executor/types.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getUser } from '../src/features/users/usersService.js';
import { __boundIndexHasForTests, eraseExternalCollaboratorSubject, revokeGrant, type CollaboratorGrant } from '../src/host/externalCollaborators.js';
import { __resetCollabTurnCapsForTests, __setCollabTurnModelForTests } from '../src/host/collaboratorTurn.js';
import { __resetCollaboratorTurnMemoryForTests } from '../src/host/collaboratorTurnMemory.js';
import { __hasAttachmentTextForTests, __resetCollabAttachmentsForTests, readAttachmentText } from '../src/host/collabAttachments.js';
import { registerClientProjectTool, type ClientToolScope } from '../src/host/clientProjectTools.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../src/features/projects/clientPortal.js';
import { OpenwopError } from '../src/types.js';

let BASE: string;
let server: http.Server;
const READ_TOOL = 'openwop:client.project.p3-read-file';
const PLAIN_TOOL = 'openwop:client.project.p3-plain';
const seenScopes: ClientToolScope[] = [];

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
  registerClientProjectTool({
    id: READ_TOOL, kind: 'project', featureId: 'test-adopter', effect: 'read', action: 'view',
    description: 'Reads an attached file.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    async run(scope, input) { seenScopes.push(scope); const t = await readAttachmentText(scope, String(input.id)); return { schedule: t.text }; },
  });
  registerClientProjectTool({
    id: PLAIN_TOOL, kind: 'project', featureId: 'test-adopter', effect: 'read', action: 'view',
    description: 'Reads no file.', inputSchema: { type: 'object', properties: {} },
    async run(scope) { seenScopes.push(scope); return { status: 'on track' }; },
  });
}, 120_000);
beforeEach(() => { process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL = 'true'; });
afterEach(async () => {
  delete process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL;
  delete process.env.OPENWOP_COLLAB_OCR_PAGES_PER_DAY;
  delete process.env.OPENWOP_SUPERADMIN_TENANTS;
  managed.underlying = null;
  managed.calls = 0;
  seenScopes.length = 0;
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
  return { post: <T>(p: string, b?: unknown) => call<T>('POST', p, b), del: <T>(p: string) => call<T>('DELETE', p) };
}
type Client = ReturnType<typeof client>;
const C = (orgId: string): string => `/host/openwop-app/orgs/${encodeURIComponent(orgId)}/collaborators`;
const TURN = (g: string): string => `/host/openwop-app/collab/grants/${g}/turn`;
const TURNS = (g: string): string => `/host/openwop-app/collab/grants/${g}/turns`;
const ATT = (g: string): string => `/host/openwop-app/collab/grants/${g}/attachments`;

let n = 0;
async function firm() {
  const tenantId = `ws:t-1197p3-${n++}`;
  const admin = client();
  expect((await admin.post('/host/openwop-app/test/login', { email: `owner-1197p3-${n}@studio.test`, tenantId })).status).toBe(201);
  const org = await admin.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Riverside renovation' });
  const p = await admin.post<{ id: string }>('/host/openwop-app/projects', { orgId: org.body.orgId, name: 'Kitchen and bath' });
  return { tenantId, orgId: org.body.orgId, projectId: p.body.id, admin };
}
async function collaborator(f: { tenantId: string; orgId: string; projectId: string; admin: Client }, displayName: string) {
  const person = client();
  const v = await person.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `p3-${n++}@outside.test` });
  const email = (await getUser(v.body.user.userId))?.email ?? '';
  const inv = await f.admin.post<{ collaborator: { collaboratorId: string }; invite: { token: string } }>(C(f.orgId), { kind: 'client-stakeholder', email, displayName });
  expect((await person.post('/host/openwop-app/collab/invites/accept', { token: inv.body.invite.token })).status).toBe(200);
  const g = await f.admin.post<{ grant: CollaboratorGrant }>(`${C(f.orgId)}/${inv.body.collaborator.collaboratorId}/grants`, { resource: { kind: 'project', id: f.projectId }, actions: ['view'], expiresInDays: 30 });
  expect(g.status, g.raw).toBe(201);
  const grant = g.body.grant;
  const scope: ClientToolScope = { tenantId: f.tenantId, orgId: f.orgId, resourceKind: 'project', resourceId: f.projectId, grantId: grant.grantId, collaboratorId: inv.body.collaborator.collaboratorId };
  return { person, grantId: grant.grantId, scope, email, userId: v.body.user.userId, collaboratorId: inv.body.collaborator.collaboratorId };
}

const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64');
const csv = (): Buffer => Buffer.from('day,task\nMonday,Install the cabinets\n');
const png = (fill: number): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, fill)]);
const upload = async (c: { person: Client; grantId: string }, name: string, contentType: string, bytes: Buffer): Promise<string> => {
  const r = await c.person.post<{ attachment: { attachmentId: string } }>(ATT(c.grantId), { name, contentType, contentBase64: b64(bytes) });
  expect(r.status, r.raw).toBe(201);
  return r.body.attachment.attachmentId;
};
const reasonOf = async (p: Promise<unknown>): Promise<unknown> => {
  try { await p; return 'resolved'; } catch (err) { return err instanceof OpenwopError ? err.details?.reason ?? err.code : String(err); }
};
function scripted(steps: Array<AiToolCallResult['toolCalls']>, seen: AiToolCallRequest[]) {
  let round = 0;
  return async (r: AiToolCallRequest): Promise<AiToolCallResult> => {
    seen.push(r);
    const step = steps[round++];
    return step ? { content: '', toolCalls: step } : { content: 'All done.', toolCalls: [] };
  };
}

describe('ADR 1197 P3 — a client tool and the turn\'s files', () => {
  it('a tool sees the turn: the words and the files, never the bytes', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const id = await upload(c, 'schedule.csv', 'text/csv', csv());
    __setCollabTurnModelForTests(scripted([[{ id: 'c1', name: PLAIN_TOOL, input: {} }]], []));
    const r = await c.person.post(TURN(c.grantId), { message: 'Here is the schedule', attachmentIds: [id] });
    expect(r.status, r.raw).toBe(200);
    expect(seenScopes[0]!.turn).toEqual({ text: 'Here is the schedule', attachments: [{ attachmentId: id, name: 'schedule.csv', mime: 'text/csv', bytes: csv().length }] });
  });

  it('a file\'s text reaches the model only inside the tool loop\'s untrusted fence', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const id = await upload(c, 'schedule.csv', 'text/csv', csv());
    const seen: AiToolCallRequest[] = [];
    __setCollabTurnModelForTests(scripted([[{ id: 'c1', name: READ_TOOL, input: { id } }]], seen));
    expect((await c.person.post(TURN(c.grantId), { message: 'See the file', attachmentIds: [id] })).status).toBe(200);
    const read = String(seen[1]!.messages[seen[1]!.messages.length - 1]!.content);
    const open = read.indexOf('BEGIN UNTRUSTED CONTENT');
    const at = read.indexOf('Install the cabinets');
    const close = read.lastIndexOf('END UNTRUSTED CONTENT');
    expect(open).toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(open);
    expect(close).toBeGreaterThan(at);
  });

  it('refuses another grant\'s file with the same 404', async () => {
    const f = await firm();
    const oak = await collaborator(f, 'Oak Builders');
    const garcia = await collaborator(f, 'The Garcias');
    const id = await upload(oak, 'schedule.csv', 'text/csv', csv());
    expect(await reasonOf(readAttachmentText(garcia.scope, id))).toBe('attachment_gone');
    expect(await reasonOf(readAttachmentText({ ...oak.scope, tenantId: 'ws:another-firm' }, id))).toBe('attachment_gone');
    expect((await readAttachmentText(oak.scope, id)).text).toContain('Install the cabinets');
  });

  it('a revoked or expired grant\'s file is gone, though the turn scope still names it (P4)', async () => {
    const f = await firm();
    const oak = await collaborator(f, 'Oak Builders');
    const id = await upload(oak, 'schedule.csv', 'text/csv', csv());
    expect((await readAttachmentText(oak.scope, id)).text).toContain('Install the cabinets');
    expect(await reasonOf(readAttachmentText(oak.scope, id, new Date(Date.now() + 365 * 86_400_000)))).toBe('attachment_gone');
    await revokeGrant(f.tenantId, f.orgId, oak.grantId, 'test');
    expect(await reasonOf(readAttachmentText(oak.scope, id))).toBe('attachment_gone');
  });
});

describe('ADR 1197 P3 — scans and the outsider credential (D4)', () => {
  it('a scan with no credential that may read it is ocr_unavailable, with no managed call', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    managed.underlying = 'google'; // the managed provider COULD read it; the firm may not spend it
    const id = await upload(c, 'page.png', 'image/png', png(1));
    expect(await reasonOf(readAttachmentText(c.scope, id))).toBe('ocr_unavailable');
    expect(managed.calls).toBe(0);
    expect(await __hasAttachmentTextForTests(c.grantId, id)).toBe(false);
  });

  it('a listed operator tenant\'s scan is OCR\'d once: the second read is the cache', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    process.env.OPENWOP_SUPERADMIN_TENANTS = f.tenantId;
    managed.underlying = 'google';
    const id = await upload(c, 'page.png', 'image/png', png(2));
    expect((await readAttachmentText(c.scope, id)).text).toBe('OCR page 1: pour the slab');
    expect((await readAttachmentText(c.scope, id)).text).toBe('OCR page 1: pour the slab');
    expect(managed.calls).toBe(1);
  });

  it('the firm\'s daily page cap refuses the next scan (ocr_page_cap)', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    process.env.OPENWOP_SUPERADMIN_TENANTS = f.tenantId;
    process.env.OPENWOP_COLLAB_OCR_PAGES_PER_DAY = '1';
    managed.underlying = 'google';
    const first = await upload(c, 'one.png', 'image/png', png(3));
    const second = await upload(c, 'two.png', 'image/png', png(4));
    await readAttachmentText(c.scope, first);
    expect(await reasonOf(readAttachmentText(c.scope, second))).toBe('ocr_page_cap');
    expect(managed.calls).toBe(1);
  });
});

describe('ADR 1197 P3 — the cached text goes with the file (D7)', () => {
  it('clearing the conversation deletes the cached text', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const id = await upload(c, 'schedule.csv', 'text/csv', csv());
    await readAttachmentText(c.scope, id);
    expect(await __hasAttachmentTextForTests(c.grantId, id)).toBe(true);
    expect((await c.person.del(TURNS(c.grantId))).status).toBe(204);
    expect(await __hasAttachmentTextForTests(c.grantId, id)).toBe(false);
  });

  // ADR 1237 P5 (Proofline probe triage) — `collab:attachment-text` and `extcollab:bound`
  // hold no subject key an eraser selects on. Both are reached through the collaborator
  // record: its eraser runs the attachment erase hook (file, bytes, text) and drops the
  // bound-user index row. This proves the DSAR path, not only the user's own clear.
  it('the collaborator\'s erasure deletes the cached text and their bound-user index row', async () => {
    const f = await firm();
    const c = await collaborator(f, 'Oak Builders');
    const id = await upload(c, 'schedule.csv', 'text/csv', csv());
    await readAttachmentText(c.scope, id);
    expect(await __hasAttachmentTextForTests(c.grantId, id), 'non-vacuity: text cached').toBe(true);
    expect(await __boundIndexHasForTests(c.userId, c.collaboratorId), 'non-vacuity: bound index row').toBe(true);

    await eraseExternalCollaboratorSubject(f.tenantId, `email:${c.email}`);

    expect(await __hasAttachmentTextForTests(c.grantId, id), 'collab:attachment-text outlived the erasure').toBe(false);
    expect(await __boundIndexHasForTests(c.userId, c.collaboratorId), 'extcollab:bound outlived the erasure').toBe(false);
  });
});
