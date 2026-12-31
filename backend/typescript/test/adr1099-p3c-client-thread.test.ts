/**
 * ADR 1099 D7 (P3c) — a project's client threads.
 *
 *  - a collaborator's message is held for review and joins THEIR thread only when a
 *    member approves it; rejected, it never joins;
 *  - a member's reply joins at once, and the collaborator reads it as "the firm";
 *  - one thread per collaborator: a builder on the same project reads none of the
 *    client's thread;
 *  - a member replies only to a collaborator holding a LIVE grant on that project;
 *  - the collaborator's erasure deletes their thread; a member's DSAR anonymizes
 *    their replies.
 *
 * Sabotage notes: dropping the `collaboratorId` filter in `listClientThread` reds
 * "a builder reads none"; appending in `run` instead of `apply` reds "held for
 * review"; dropping `hasProjectGrant` reds "only to a collaborator with a grant".
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import type { AiToolCallRequest, AiToolCallResult } from '../src/executor/types.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getUser } from '../src/features/users/usersService.js';
import { createMember } from '../src/host/accessControlService.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { eraseExternalCollaboratorSubject, type CollaboratorGrant } from '../src/host/externalCollaborators.js';
import { __resetCollabTurnCapsForTests, __setCollabTurnModelForTests } from '../src/host/collaboratorTurn.js';
import { listApprovals, recordCollabAboutChoice, type PendingApproval } from '../src/host/approvalService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../src/features/projects/clientPortal.js';
import { withCollabAbout } from '../src/host/reviewProjection.js';
import { registerMessageAboutKind, type AboutReader } from '../src/host/messageAbout.js';
import { CLIENT_MESSAGE_TOOL, eraseClientThreadSubject } from '../src/features/projects/clientThread.js';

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
afterEach(async () => { __setCollabTurnModelForTests(undefined); await __resetCollabTurnCapsForTests(); });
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
  return { get: <T>(p: string) => call<T>('GET', p), post: <T>(p: string, b?: unknown) => call<T>('POST', p, b), patch: <T>(p: string, b?: unknown) => call<T>('PATCH', p, b), del: <T>(p: string) => call<T>('DELETE', p) };
}
type Client = ReturnType<typeof client>;
const C = (orgId: string): string => `/host/openwop-app/orgs/${encodeURIComponent(orgId)}/collaborators`;
const THREADS = (projectId: string): string => `/host/openwop-app/projects/${projectId}/client-threads`;
const DECIDE = (approvalId: string, verb: 'claim' | 'reject'): string => `/host/openwop-app/approvals/${encodeURIComponent(approvalId)}/${verb}`;

interface Thread { collaboratorId: string; label: string; entries: Array<{ text: string; author: { kind: string } }> }

let n = 0;
async function firm() {
  const tenantId = `ws:t-1099p3c-${n++}`;
  const admin = client();
  const login = await admin.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `owner-p3c-${n}@studio.test`, tenantId });
  expect(login.status).toBe(201);
  const org = await admin.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Riverside renovation' });
  const p = await admin.post<{ id: string }>('/host/openwop-app/projects', { orgId: org.body.orgId, name: 'Kitchen and bath' });
  return { tenantId, orgId: org.body.orgId, projectId: p.body.id, admin, adminUserId: login.body.user.userId };
}
async function collaborator(f: { orgId: string; projectId: string; admin: Client }, displayName: string, kind = 'client-stakeholder') {
  const person = client();
  const v = await person.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `p3c-${n++}@outside.test` });
  const email = (await getUser(v.body.user.userId))?.email ?? '';
  const inv = await f.admin.post<{ collaborator: { collaboratorId: string }; invite: { token: string } }>(C(f.orgId), { kind, email, displayName });
  expect(inv.status, inv.raw).toBe(201);
  expect((await person.post('/host/openwop-app/collab/invites/accept', { token: inv.body.invite.token })).status).toBe(200);
  const collaboratorId = inv.body.collaborator.collaboratorId;
  const g = await f.admin.post<{ grant: CollaboratorGrant }>(`${C(f.orgId)}/${collaboratorId}/grants`, { resource: { kind: 'project', id: f.projectId }, actions: ['view', 'comment'], expiresInDays: 30 });
  expect(g.status, g.raw).toBe(201);
  return { person, email, collaboratorId, grantId: g.body.grant.grantId };
}
/** The model sends one message, then answers. */
function sending(message: string) {
  let round = 0;
  return async (_r: AiToolCallRequest): Promise<AiToolCallResult> =>
    round++ === 0 ? { content: '', toolCalls: [{ id: 'c1', name: CLIENT_MESSAGE_TOOL, input: { message } }] } : { content: 'Sent to the firm.', toolCalls: [] };
}
async function send(c: { person: Client; grantId: string }, message: string, about?: { kind: string; id: string }): Promise<Res<{ reply: string; aboutSent?: boolean }>> {
  __setCollabTurnModelForTests(sending(message));
  const r = await c.person.post<{ reply: string; aboutSent?: boolean }>(`/host/openwop-app/collab/grants/${c.grantId}/turn`, { message: 'Please pass this on.', ...(about ? { about } : {}) });
  expect(r.status, r.raw).toBe(200);
  return r;
}
const pendingMessage = async (tenantId: string, text: string) =>
  (await listApprovals(tenantId, 'pending')).find((a) => a.kind === 'collab-proposal' && a.collabProposal?.toolId === CLIENT_MESSAGE_TOOL && a.collabProposal.summary === text);
const myMessages = async (c: { person: Client; grantId: string }) =>
  (await c.person.get<{ messages: Array<{ from: string; text: string }> }>(`/host/openwop-app/collab/grants/${c.grantId}/messages`)).body.messages;

describe('ADR 1099 P3c — a project\'s client threads', () => {
  it('a message is held for review and joins the collaborator\'s thread only when approved', async () => {
    const f = await firm();
    const garcia = await collaborator(f, 'The Garcias');
    await send(garcia, 'Can we move the walkthrough to Friday?');
    expect(await myMessages(garcia)).toEqual([]);
    expect((await f.admin.get<{ threads: Thread[] }>(THREADS(f.projectId))).body.threads).toEqual([]);
    const held = await pendingMessage(f.tenantId, 'Can we move the walkthrough to Friday?');
    expect(held).toBeDefined();
    expect((await f.admin.post(DECIDE(held!.approvalId, 'claim'))).status).toBe(200);
    expect(await myMessages(garcia)).toEqual([expect.objectContaining({ from: 'you', text: 'Can we move the walkthrough to Friday?' })]);
    const threads = (await f.admin.get<{ threads: Thread[] }>(THREADS(f.projectId))).body.threads;
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ collaboratorId: garcia.collaboratorId, label: 'The Garcias' });

    // Rejected: never joins.
    await send(garcia, 'Never mind, ignore that.');
    const other = await pendingMessage(f.tenantId, 'Never mind, ignore that.');
    expect((await f.admin.post(DECIDE(other!.approvalId, 'reject'))).status).toBe(200);
    expect((await myMessages(garcia)).map((m) => m.text)).toEqual(['Can we move the walkthrough to Friday?']);
  });

  it('a member\'s reply joins at once and reads as the firm; a builder reads none of the client\'s thread', async () => {
    const f = await firm();
    const garcia = await collaborator(f, 'The Garcias');
    const builder = await collaborator(f, 'Oak Builders', 'vendor');
    const r = await f.admin.post(`${THREADS(f.projectId)}/${garcia.collaboratorId}`, { text: 'Friday works. See you at 10.' });
    expect(r.status, r.raw).toBe(201);
    expect(await myMessages(garcia)).toEqual([expect.objectContaining({ from: 'firm', text: 'Friday works. See you at 10.' })]);
    expect(await myMessages(builder)).toEqual([]);
    expect(JSON.stringify(await myMessages(garcia))).not.toContain(f.adminUserId);
  });

  it('a member replies only to a collaborator holding a grant on that project', async () => {
    const f = await firm();
    const p2 = await f.admin.post<{ id: string }>('/host/openwop-app/projects', { orgId: f.orgId, name: 'Garage' });
    const garcia = await collaborator(f, 'The Garcias'); // granted the first project only
    expect((await f.admin.post(`${THREADS(p2.body.id)}/${garcia.collaboratorId}`, { text: 'Hello' })).status).toBe(404);
    expect((await f.admin.post(`${THREADS(f.projectId)}/ccb_00000000-0000-0000-0000-000000000000`, { text: 'Hello' })).status).toBe(404);
    expect((await f.admin.post(`${THREADS(f.projectId)}/${garcia.collaboratorId}`, { text: '' })).status).toBe(400);
    // A revoked grant takes no reply either: the person can no longer read it.
    expect((await f.admin.del(`${C(f.orgId)}/${garcia.collaboratorId}/grants/${garcia.grantId}`)).status).toBe(200);
    expect((await f.admin.post(`${THREADS(f.projectId)}/${garcia.collaboratorId}`, { text: 'Still there?' })).status).toBe(404);
  });

  it('the collaborator\'s erasure deletes their thread; a member\'s DSAR anonymizes their replies', async () => {
    const f = await firm();
    const garcia = await collaborator(f, 'The Garcias');
    const builder = await collaborator(f, 'Oak Builders', 'vendor');
    await f.admin.post(`${THREADS(f.projectId)}/${garcia.collaboratorId}`, { text: 'For the Garcias' });
    await f.admin.post(`${THREADS(f.projectId)}/${builder.collaboratorId}`, { text: 'For the builder' });
    await eraseExternalCollaboratorSubject(f.tenantId, `email:${garcia.email}`);
    const after = (await f.admin.get<{ threads: Thread[] }>(THREADS(f.projectId))).body.threads;
    expect(after.map((t) => t.collaboratorId)).toEqual([builder.collaboratorId]);
    await eraseClientThreadSubject(f.tenantId, f.adminUserId);
    const anon = (await f.admin.get<{ threads: Thread[] }>(THREADS(f.projectId))).body.threads[0]!.entries[0]!;
    expect(anon.text).toBe('[erased]');
    expect(JSON.stringify(anon)).not.toContain(f.adminUserId);
  });

  it('a message keeps the item it is about, named on each read for whoever reads (D13)', async () => {
    const f = await firm();
    const garcia = await collaborator(f, 'The Garcias');
    const builder = await collaborator(f, 'Oak Builders', 'vendor');
    const hidden = new Set<string>(); // collaborators the item is hidden from
    const readers: AboutReader[] = [];
    registerMessageAboutKind({
      kind: 'acme.invoice', featureId: 'acme', resourceKind: 'project',
      resolve: async (reader, id) => {
        readers.push(reader);
        if (id === 'inv-throws') throw new Error('store down');
        const project = reader.as === 'member' ? reader.resourceId : reader.scope.resourceId;
        if (id !== 'inv-1' && id !== 'inv-2') return null;
        if (project !== f.projectId || (reader.as === 'collaborator' && hidden.has(reader.scope.collaboratorId))) return null;
        return reader.as === 'member' ? { label: `Invoice ${id}`, href: `/studio/${id}` } : { label: `Invoice ${id}`, href: '//evil.test/x' };
      },
    });
    const held = async (text: string) => (await listApprovals(f.tenantId, 'pending')).filter((a) => a.collabProposal?.summary === text);
    const card = async (approvalId: string) =>
      (await f.admin.get<{ review?: { collabProposal?: { about?: unknown } }; collabProposal?: { about?: unknown } }>(`/host/openwop-app/reviews/${encodeURIComponent(`approval:${approvalId}`)}`));

    // Held with ids only, and the same words about another item are another message.
    expect((await send(garcia, 'Is this right?', { kind: 'acme.invoice', id: 'inv-1' })).body.aboutSent).toBe(true);
    expect((await send(garcia, 'Is this right?', { kind: 'acme.invoice', id: 'inv-2' })).body.aboutSent).toBe(true);
    const rows = await held('Is this right?');
    expect(rows.map((a) => a.collabProposal?.about?.id).sort()).toEqual(['inv-1', 'inv-2']);
    expect(JSON.stringify(rows)).not.toContain('Invoice inv');
    const first = rows.find((a) => a.collabProposal?.about?.id === 'inv-1')!;
    const review = await card(first.approvalId);
    expect(review.status, review.raw).toBe(200);
    expect(review.raw).toContain('"about":{"kind":"acme.invoice","id":"inv-1","label":"Invoice inv-1","href":"/studio/inv-1"}');

    // A resource kind nobody answers access for is a no: the item's owner is not asked.
    let asked = 0;
    registerMessageAboutKind({ kind: 'acme.unanswered', featureId: 'acme', resourceKind: 'acme-place', resolve: async () => { asked += 1; return { label: 'Secret' }; } });
    const place = { ...first, collabProposal: { ...first.collabProposal!, resource: { kind: 'acme-place', id: 'p' }, about: { kind: 'acme.unanswered', id: 'x' } } } as typeof first;
    const reader = { subjectRef: f.adminUserId, memberUserId: async () => f.adminUserId } as unknown as Parameters<typeof withCollabAbout>[2];
    const plain = { collabProposal: {} } as Parameters<typeof withCollabAbout>[0];
    expect(await withCollabAbout(plain, place, reader)).toBe(plain);
    expect(asked).toBe(0);

    // The inbox asks about an item once, however many messages are about it.
    await send(garcia, 'And when is it due?', { kind: 'acme.invoice', id: 'inv-1' });
    readers.length = 0;
    const inbox = await f.admin.get('/host/openwop-app/reviews');
    expect(inbox.raw.match(/"label":"Invoice inv-1"/g)).toHaveLength(2);
    expect(inbox.raw.match(/"label":"Invoice inv-2"/g)).toHaveLength(1);
    expect(readers).toHaveLength(2);

    // Approved: each side reads its own answer. A link off this app is not passed on.
    expect((await f.admin.post(DECIDE(first.approvalId, 'claim'))).status).toBe(200);
    expect(await myMessages(garcia)).toEqual([expect.objectContaining({ text: 'Is this right?', about: { kind: 'acme.invoice', id: 'inv-1', label: 'Invoice inv-1' } })]);
    const entry = async () => (await f.admin.get<{ threads: Array<{ entries: Array<{ about?: unknown }> }> }>(THREADS(f.projectId))).body.threads[0]!.entries[0]!;
    expect((await entry()).about).toEqual({ kind: 'acme.invoice', id: 'inv-1', label: 'Invoice inv-1', href: '/studio/inv-1' });
    expect(readers.filter((r) => r.as === 'member').every((r) => r.as === 'member' && r.userId === f.adminUserId)).toBe(true);

    // An API key reads the thread, and the item, as the person who issued it.
    const { token } = await issueApiKey({ tenantId: f.tenantId, name: 'p3c', createdBy: f.adminUserId, scopes: ['*'] });
    const keyed = async (path: string) => { const r = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${token}` } }); return { status: r.status, raw: await r.text() }; };
    const second = rows.find((a) => a.collabProposal?.about?.id === 'inv-2')!;
    for (const [path, id] of [[THREADS(f.projectId), 'inv-1'], [`/host/openwop-app/reviews/${encodeURIComponent(`approval:${second.approvalId}`)}`, 'inv-2']] as const) {
      readers.length = 0;
      const r = await keyed(path);
      expect(r.status, r.raw).toBe(200);
      expect(r.raw).toContain(`"label":"Invoice ${id}"`);
      expect(readers.map((x) => x.as === 'member' && x.userId)).toEqual([f.adminUserId]);
    }

    // An org editor outside a private project may decide its messages, and is not told
    // what the item is; the item's owner is never asked.
    const editor = client();
    const signedIn = await editor.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `editor-p3c-${n++}@studio.test`, tenantId: f.tenantId });
    await createMember({ tenantId: f.tenantId, orgId: f.orgId, subject: signedIn.body.user.userId, displayName: 'Editor', roles: ['editor'] });
    const asEditor = async () => { const r = await editor.get(`/host/openwop-app/reviews/${encodeURIComponent(`approval:${second.approvalId}`)}`); expect(r.status, r.raw).toBe(200); return r.raw; };
    expect(await asEditor()).toContain('Invoice inv-2');
    expect((await f.admin.patch(`/host/openwop-app/projects/${f.projectId}/visibility`, { visibility: 'private' })).status).toBe(200);
    readers.length = 0;
    expect(await asEditor()).not.toContain('Invoice inv-2');
    expect(readers).toEqual([]);

    // No longer theirs to see: gone from their read, still there for the firm; and a
    // message approved after that joins without its link.
    hidden.add(garcia.collaboratorId);
    expect((await myMessages(garcia))[0]).not.toHaveProperty('about');
    expect((await entry()).about).toBeDefined();
    expect((await f.admin.post(DECIDE(second.approvalId, 'claim'))).status).toBe(200);
    hidden.clear();
    expect((await myMessages(garcia)).filter((m) => 'about' in m)).toHaveLength(1);

    // An item this person cannot see, an unknown kind and a fault are dropped, and the
    // message still goes. A malformed link is refused.
    hidden.add(builder.collaboratorId);
    for (const [i, about] of [{ kind: 'acme.invoice', id: 'inv-1' }, { kind: 'acme.other', id: 'inv-1' }, { kind: 'acme.invoice', id: 'inv-throws' }].entries()) {
      expect((await send(builder, `Dropped ${i}`, about)).body).not.toHaveProperty('aboutSent');
      expect((await held(`Dropped ${i}`))[0]?.collabProposal).not.toHaveProperty('about');
    }
    const bad = await garcia.person.post(`/host/openwop-app/collab/grants/${garcia.grantId}/turn`, { message: 'Hi', about: { kind: 'acme.invoice', id: 'anna@example.com' } });
    expect(bad.status).toBe(400);
  });

  it('the switch off: every thread route is a 404', async () => {
    const f = await firm();
    const garcia = await collaborator(f, 'The Garcias');
    const portal = getToggleDefault(PROJECTS_CLIENT_PORTAL_TOGGLE);
    if (portal) await saveConfig({ ...portal, status: 'off' }, 'test');
    try {
      expect((await f.admin.get(THREADS(f.projectId))).status).toBe(404);
      expect((await f.admin.post(`${THREADS(f.projectId)}/${garcia.collaboratorId}`, { text: 'Hi' })).status).toBe(404);
      expect((await garcia.person.get(`/host/openwop-app/collab/grants/${garcia.grantId}/messages`)).status).toBe(404);
    } finally {
      if (portal) await saveConfig({ ...portal, status: 'on' }, 'test');
    }
  });

  it('a member may change what a message is about while approving, to an item both sides may see (D13)', async () => {
    const f = await firm();
    const garcia = await collaborator(f, 'The Garcias');
    const seen: Array<{ query?: string; limit: number; author: string }> = [];
    const items = [{ id: 'due-1', label: 'Shower tile' }, { id: 'due-2', label: 'Oak floor' }, { id: 'firm-only', label: 'Margin' }, { id: 'client-only', label: 'Their note' }];
    registerMessageAboutKind({
      kind: 'acme.due', featureId: 'acme', resourceKind: 'project',
      resolve: async (reader, id) => (id === (reader.as === 'collaborator' ? 'firm-only' : 'client-only') ? null : items.find((x) => x.id === id) ?? null),
      list: async (_reader, { query, limit, sharedWith }) => {
        seen.push({ ...(query ? { query } : {}), limit, author: sharedWith.collaboratorId });
        return items.filter((x) => x.id !== 'firm-only' && (!query || x.label.toLowerCase().includes(query.toLowerCase())));
      },
    });
    registerMessageAboutKind({ kind: 'acme.unlisted', featureId: 'acme', resourceKind: 'project', resolve: async () => ({ label: 'Unlisted' }) });
    const REVIEW = (a: { approvalId: string }, rest = ''): string => `/host/openwop-app/reviews/${encodeURIComponent(`approval:${a.approvalId}`)}${rest}`;
    const waiting = async (text: string, id?: string) => { await send(garcia, text, id ? { kind: 'acme.due', id } : undefined); return (await pendingMessage(f.tenantId, text))!; };
    const approve = (a: { approvalId: string }, about?: unknown) => f.admin.post<{ details?: { reason?: string } }>(REVIEW(a, '/actions/approve'), about === undefined ? {} : { about });
    const aboutOf = async (text: string) => (await myMessages(garcia)).find((m) => m.text === text) as { about?: { id: string } } | undefined;

    // Offered on the card, searched by name, for this member and this message's author.
    const first = await waiting('Which one did you mean?');
    expect((await f.admin.get(REVIEW(first))).raw).toContain('"aboutChoosable":true');
    const found = await f.admin.get<{ options: unknown[]; more: boolean }>(REVIEW(first, '/about-options?q=tile'));
    expect(found.body).toEqual({ options: [{ kind: 'acme.due', id: 'due-1', label: 'Shower tile' }], more: false });
    expect(seen).toEqual([{ query: 'tile', limit: 50, author: garcia.collaboratorId }]);

    // Refused, and still waiting: an item the client cannot see, one nobody can, a kind with no list, a bad shape.
    for (const [about, status, reason] of [[{ kind: 'acme.due', id: 'firm-only' }, 422, 'about_not_shared'], [{ kind: 'acme.due', id: 'gone' }, 422, 'about_not_found'], [{ kind: 'acme.unlisted', id: 'x' }, 422, 'about_not_supported'], ['due-1', 400, undefined]] as const) {
      const r = await approve(first, about);
      expect(r.status, r.raw).toBe(status);
      expect(r.body.details?.reason).toBe(reason);
    }
    expect((await pendingMessage(f.tenantId, 'Which one did you mean?'))?.status).toBe('pending');

    // Added, changed, removed and left alone. The client's own link stays on the approval.
    expect((await approve(first, { kind: 'acme.due', id: 'due-1' })).status).toBe(200);
    expect((await aboutOf('Which one did you mean?'))?.about).toMatchObject({ id: 'due-1', label: 'Shower tile' });
    const changed = await waiting('Is it in stock?', 'due-1');
    expect((await approve(changed, { kind: 'acme.due', id: 'due-2' })).status).toBe(200);
    expect((await aboutOf('Is it in stock?'))?.about).toMatchObject({ id: 'due-2' });
    const row = (await listApprovals(f.tenantId, 'approved')).find((a) => a.approvalId === changed.approvalId);
    expect(row?.collabProposal).toMatchObject({ about: { id: 'due-1' }, aboutChosen: { id: 'due-2' } });
    const removed = await waiting('Never mind the tile.', 'due-1');
    expect((await approve(removed, null)).status).toBe(200);
    expect(await aboutOf('Never mind the tile.')).not.toHaveProperty('about');
    const kept = await waiting('And the grout?', 'due-1');
    expect((await approve(kept)).status).toBe(200);
    expect((await aboutOf('And the grout?'))?.about).toMatchObject({ id: 'due-1' });

    // A write that lands between the read and the swap (an erasure, say) is kept: the choice
    // is applied again over it. Red with one attempt, or a swap that ignores what it read.
    const swap = DurableCollection.prototype.compareAndSwap;
    let raced = false;
    const spy = vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockImplementation(async function (this: DurableCollection<PendingApproval>, expected: unknown, next: unknown) {
      if (!raced) {
        raced = true;
        expect(await swap.call(this, expected, { ...(expected as PendingApproval), proposal: '[erased meanwhile]' })).toBe(true);
      }
      return swap.call(this, expected, next);
    });
    try { await recordCollabAboutChoice(f.tenantId, kept.approvalId, null); } finally { spy.mockRestore(); }
    const after = (await listApprovals(f.tenantId, 'approved')).find((a) => a.approvalId === kept.approvalId);
    expect(after).toMatchObject({ proposal: '[erased meanwhile]', collabProposal: { about: { id: 'due-1' }, aboutChosen: null } });

    // A link the member can't be shown is said to be there, never named, and can be removed.
    const unseen = await waiting('About my note', 'client-only');
    const card = await f.admin.get(REVIEW(unseen));
    expect(card.raw).toContain('"aboutHidden":true');
    expect(card.raw).not.toContain('Their note');
    expect((await f.admin.get(REVIEW(await waiting('No link here')))).raw).not.toContain('aboutHidden');
    expect((await approve(unseen, null)).status).toBe(200);
    expect(await aboutOf('About my note')).not.toHaveProperty('about');

    // A choice sent with a rejection is ignored.
    const declined = await waiting('Not this one', 'due-1');
    expect((await f.admin.post(REVIEW(declined, '/actions/reject'), { about: { kind: 'acme.due', id: 'due-2' } })).status).toBe(200);
    expect((await listApprovals(f.tenantId, 'rejected')).find((a) => a.approvalId === declined.approvalId)?.collabProposal).not.toHaveProperty('aboutChosen');

    // An org editor outside a private project is offered nothing and can choose nothing.
    const last = await waiting('One more thing');
    const editor = client();
    const signedIn = await editor.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `editor-p3c-${n++}@studio.test`, tenantId: f.tenantId });
    await createMember({ tenantId: f.tenantId, orgId: f.orgId, subject: signedIn.body.user.userId, displayName: 'Editor', roles: ['editor'] });
    expect((await f.admin.patch(`/host/openwop-app/projects/${f.projectId}/visibility`, { visibility: 'private' })).status).toBe(200);
    seen.length = 0;
    expect((await editor.get<{ options: unknown[] }>(REVIEW(last, '/about-options'))).body.options).toEqual([]);
    expect(seen).toEqual([]);
    const outside = await editor.post<{ details?: { reason?: string } }>(REVIEW(last, '/actions/approve'), { about: { kind: 'acme.due', id: 'due-1' } });
    expect([outside.status, outside.body.details?.reason]).toEqual([422, 'about_not_found']);
  });
});
