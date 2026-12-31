/**
 * ADR 0881 — comments round 2: the upgrades (the security probes are in
 * `comments-round2-security.test.ts`). Through the real HTTP door unless a case says
 * otherwise:
 *
 *  D2  every owning feature a target declares is a REAL toggle (cms/kb are always-on,
 *      so they declare `null` — a typo here would 404 a whole type on every lane).
 *  D4  a reply notifies everyone already in the thread, one notification per person.
 *  D5  mentions: member-only (400 otherwise, nothing written); a member who cannot
 *      open the target is not stored, not told, and named back to the author.
 *  D6  resolvedBy / resolvedAt / editedAt; a re-resolve is a no-op.
 *  D7  the thread read carries `viewer`.
 *  D8  host events for an org-visible target, none for a restricted one.
 *  D9  model-facing prose names every resource type (generated or pinned).
 *  D10 erasure strips a subject from other rows' mentions.
 *  ADR-1307 D1 — campaigns, their channels, email templates and funnels take comments
 *      through their owner's org check and toggle, and pins on the current version only.
 *  D11 a feature's registered type: its rule decides who reads and who is told, its toggle
 *      gates it, and the chat tools name it. Red when `resolveCommentTarget` stops asking
 *      the owner's toggle, or a registered type may take a name outside its feature.
 *
 * TST-CFD-1. Red when: the member check on mentions is dropped; a mention is
 * notified without resolving the target for that person; a reply stops notifying
 * the thread; a re-resolve re-stamps; an edit re-notifies existing mentions; a
 * restricted target emits host events; an archived channel accepts a comment or an
 * edit; erasure leaves the subject in mentions or resolvedBy; editedAt or
 * resolvedBy stops being stamped; `email.template` resolves another client's template; a
 * channel pin is accepted on a run that is not the campaign's current draft.
 */

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => [] as Array<{ type: string; tenantId: string; payload: Record<string, unknown> }>);
vi.mock('../src/host/hostEventDispatcher.js', async (orig) => ({
  ...(await orig<typeof import('../src/host/hostEventDispatcher.js')>()),
  emitHostEvent: async (e: { type: string; tenantId: string; payload: Record<string, unknown> }) => { events.push(e); },
}));

import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getNotificationEmitter } from '../src/notifications/emitter.js';
import type { NotificationRecord } from '../src/types.js';
import { RESOURCE_TYPES, commentableTypes, __targetFeatureIds, registerCanvasComments, registerCommentTarget, __resetCommentTargets, deleteSubjectComments, getComment, type Comment } from '../src/features/comments/commentsService.js';
import { exportCommentsData } from '../src/features/comments/dataExport.js';
import { createCanvasForTenant, deleteCanvasForTenant } from '../src/host/canvasSurface.js';
import { registerCommentsAgentTools, COMMENTS_LIST_TOOL_ID, COMMENTS_POST_TOOL_ID } from '../src/features/comments/agentTools.js';
import { builtinAgentTool } from '../src/host/agentToolProvider.js';
import { createTemplate, updateTemplate } from '../src/features/email/emailService.js';
import { createFunnel } from '../src/features/funnels/funnelsService.js';
import { __putCampaignRow } from '../src/features/campaign-orchestration/campaignService.js';
import { registerCampaignCommentTargets } from '../src/features/campaign-orchestration/commentTargets.js';
import { registerEmailCommentTarget } from '../src/features/email/commentTarget.js';
import { registerFunnelCommentTarget } from '../src/features/funnels/commentTarget.js';
import { stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { createAsset } from '../src/features/media/mediaService.js';
import { addProjectMember, createProject, setProjectVisibility } from '../src/features/projects/projectsService.js';
import { invalidatePrivateProjects } from '../src/host/runProjectAccess.js';
import type { ConversationMeta } from '../src/host/conversationStore.js';

const ARCHIVED = 'This channel is archived, so its threads are read-only.';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'comments']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T }
interface ErrBody { error: string; message: string; details?: Record<string, unknown> }
type Posted = Comment & { unnotifiedMentions: string[] };
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]; }
    // Each call site names the shape it reads (`post<Posted>`, `get<ErrBody>`, …):
    // the JSON is ASSIGNED to that type, not cast through `unknown`.
    const out = (await res.json().catch(() => undefined)) as T; // a 204's empty body lands as undefined
    return { status: res.status, body: out };
  };
  return {
    get: <T>(p: string) => call<T>('GET', p),
    post: <T>(p: string, b?: unknown) => call<T>('POST', p, b),
    patch: <T>(p: string, b?: unknown) => call<T>('PATCH', p, b),
    del: (p: string) => call<undefined>('DELETE', p),
  };
}

let n = 0;
/** An owner + org + page, and `k` editors seated in the org, all in one tenant. */
async function workspace(k: number) {
  const owner = client();
  const tenantId = `t-cmt881-${n++}`;
  const ol = await owner.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `o-${n}@acme.test`, tenantId });
  const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  const page = await owner.post<{ pageId: string }>(`/host/openwop-app/cms/orgs/${org.body.orgId}/pages`, { title: 'Roadmap' });
  expect(page.status).toBe(201);
  const editors: Array<{ c: ReturnType<typeof client>; userId: string }> = [];
  for (let i = 0; i < k; i++) {
    const c = client();
    const l = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `e${i}-${n++}@acme.test`, tenantId });
    const seat = await owner.post(`/host/openwop-app/test/orgs/${org.body.orgId}/members`, { displayName: `Ed ${i}`, subject: l.body.user.userId, roles: ['editor'] });
    expect(seat.status).toBe(201);
    editors.push({ c, userId: l.body.user.userId });
  }
  return { owner, ownerUserId: ol.body.user.userId, tenantId, orgId: org.body.orgId, pageId: page.body.pageId, editors, base: `/host/openwop-app/comments/orgs/${org.body.orgId}/comments` };
}

async function capture<T>(tenantId: string, fn: () => Promise<T>): Promise<{ out: T; got: NotificationRecord[] }> {
  const got: NotificationRecord[] = [];
  const unsub = getNotificationEmitter().subscribe((r) => { if (r.tenantId === tenantId) got.push(r); });
  try { return { out: await fn(), got }; } finally { unsub(); }
}

describe('D2 — owning-feature declarations are real toggles', () => {
  it('every non-null featureId is a registered toggle; cms and kb (always-on) declare null', () => {
    const ids = __targetFeatureIds();
    expect(ids.cms_page).toBeNull();
    expect(ids.kb_collection).toBeNull();
    expect(ids.chat_message).toBeNull();
    for (const [type, id] of Object.entries(ids)) {
      if (id !== null) expect(getToggleDefault(id), `${type} → ${id} is not a toggle`).toBeTruthy();
    }
  });
});

describe('D4 — a reply notifies the whole thread', () => {
  it('root author and an earlier replier both hear a later reply; the replier is not told twice', async () => {
    const { owner, ownerUserId, tenantId, pageId, editors: [a, b], base } = await workspace(2);
    const root = await a!.c.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'root' });
    await b!.c.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, parentId: root.body.commentId, body: 'first reply' });
    const { got } = await capture(tenantId, () => owner.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, parentId: root.body.commentId, body: 'owner reply' }));
    const to = got.map((g) => `${g.recipientUserId}:${g.type}`).sort();
    expect(to).toEqual([`${a!.userId}:comment.reply`, `${b!.userId}:comment.reply`].sort());
    expect(got.some((g) => g.recipientUserId === ownerUserId)).toBe(false); // never the actor
  });
});

describe('D5 — mentions', () => {
  it('a non-member id is refused with 400 and nothing is written', async () => {
    const { owner, pageId, base } = await workspace(0);
    const r = await owner.post<ErrBody>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'hi', mentions: ['user:not-a-member'] });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('validation_error');
    expect(r.body.details?.field).toBe('mentions');
    const thread = await owner.get<{ comments: Comment[] }>(`${base}?resourceType=cms_page&resourceId=${pageId}`);
    expect(thread.body.comments).toEqual([]);
  });

  it('a mentioned member is told once (mention outranks reply) and stored on the row', async () => {
    const { owner, tenantId, pageId, editors: [a], base } = await workspace(1);
    const root = await a!.c.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'q' });
    const { out, got } = await capture(tenantId, () => owner.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, parentId: root.body.commentId, body: 'see this', mentions: [a!.userId] }));
    expect(out.status).toBe(201);
    expect(out.body.mentions).toEqual([a!.userId]);
    expect(out.body.unnotifiedMentions).toEqual([]);
    expect(got.map((g) => `${g.recipientUserId}:${g.type}`)).toEqual([`${a!.userId}:comment.mention`]);
  });

  it('a member who cannot open the target is not stored, not told, and named back to the author', async () => {
    const { owner, tenantId, editors: [a], base } = await workspace(1);
    const s = await owner.post<{ sessionId: string }>('/host/openwop-app/chat/sessions', { title: 'private' });
    const { out, got } = await capture(tenantId, () => owner.post<Posted>(base, { resourceType: 'chat_message', resourceId: `${s.body.sessionId}#m1`, body: 'psst', mentions: [a!.userId] }));
    expect(out.status, JSON.stringify(out.body)).toBe(201);
    expect(out.body.mentions).toBeUndefined();
    expect(out.body.unnotifiedMentions).toEqual([a!.userId]);
    expect(got).toEqual([]);
  });
});

describe('D6/D7 — resolution + edit metadata, viewer capabilities', () => {
  it('resolve stamps who/when and tells the author; reopen clears; a re-resolve is a no-op', async () => {
    const { owner, ownerUserId, tenantId, pageId, editors: [a], base } = await workspace(1);
    const c = await a!.c.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'fix the typo' });
    const { out, got } = await capture(tenantId, () => owner.patch<Comment>(`${base}/${c.body.commentId}`, { status: 'resolved' }));
    expect(out.body.resolvedBy).toBe(ownerUserId);
    expect(typeof out.body.resolvedAt).toBe('string');
    expect(got.map((g) => `${g.recipientUserId}:${g.type}`)).toEqual([`${a!.userId}:comment.resolved`]);
    const again = await capture(tenantId, () => owner.patch<Comment>(`${base}/${c.body.commentId}`, { status: 'resolved' }));
    expect(again.out.body.resolvedAt).toBe(out.body.resolvedAt);
    expect(again.got).toEqual([]);
    const reopened = await owner.patch<Comment>(`${base}/${c.body.commentId}`, { status: 'open' });
    expect(reopened.body.resolvedBy).toBeUndefined();
    expect(reopened.body.resolvedAt).toBeUndefined();
  });

  it('a body edit stamps editedAt; the thread read carries viewer capabilities', async () => {
    const { owner, ownerUserId, pageId, editors: [a], base } = await workspace(1);
    const c = await a!.c.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'v1' });
    expect(c.body.editedAt).toBeUndefined();
    const e = await a!.c.patch<Comment>(`${base}/${c.body.commentId}`, { body: 'v2' });
    expect(typeof e.body.editedAt).toBe('string');
    const asOwner = await owner.get<{ viewer: { userId: string; canWrite: boolean; canModerate: boolean } }>(`${base}?resourceType=cms_page&resourceId=${pageId}`);
    expect(asOwner.body.viewer).toEqual({ userId: ownerUserId, canWrite: true, canModerate: true });
    const asEditor = await a!.c.get<{ viewer: { canWrite: boolean; canModerate: boolean } }>(`${base}?resourceType=cms_page&resourceId=${pageId}`);
    expect(asEditor.body.viewer.canWrite).toBe(true);
    expect(asEditor.body.viewer.canModerate).toBe(false);
  });
});

describe('D8 — host events', () => {
  it('created + resolved for an org-visible target; nothing for a private conversation', async () => {
    const { owner, tenantId, pageId, base } = await workspace(0);
    events.length = 0;
    const c = await owner.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'x' });
    await owner.patch(`${base}/${c.body.commentId}`, { status: 'resolved' });
    const mine = events.filter((e) => e.tenantId === tenantId);
    expect(mine.map((e) => e.type)).toEqual(['host.comments.comment.created', 'host.comments.comment.resolved']);
    expect(mine[0]!.payload).toEqual({ orgId: c.body.orgId, resourceType: 'cms_page', resourceId: pageId, commentId: c.body.commentId });

    events.length = 0;
    const s = await owner.post<{ sessionId: string }>('/host/openwop-app/chat/sessions', { title: 'private' });
    const p = await owner.post<Posted>(base, { resourceType: 'chat_message', resourceId: `${s.body.sessionId}#m1`, body: 'x' });
    expect(p.status).toBe(201);
    await owner.patch(`${base}/${p.body.commentId}`, { status: 'resolved' });
    expect(events.filter((e) => e.tenantId === tenantId)).toEqual([]);
  });
});

describe('ADR 1211 D5.1 — comments on a private project\'s file', () => {
  it('only someone who can open the file reads, writes or is told; no host event; an org admin still deletes', async () => {
    const { owner, ownerUserId, tenantId, orgId, editors: [inside, outside], base } = await workspace(2);
    const { id: project } = await createProject(tenantId, orgId, { name: 'Private launch' }, ownerUserId);
    await addProjectMember(tenantId, project, `user:${inside!.userId}`, 'observer');
    await setProjectVisibility(tenantId, project, 'private');
    invalidatePrivateProjects(tenantId);
    const { assetId: resourceId } = await createAsset({ tenantId, orgId, name: 'Teaser.png', contentType: 'image/png', sizeBytes: 10, storageRef: 'mem://x', serveToken: 'tok', uploadedBy: inside!.userId, ownerSubject: { kind: 'project', id: project } });
    const target = { resourceType: 'media_asset', resourceId };
    events.length = 0;
    const { out: made, got } = await capture(tenantId, () => inside!.c.post<Posted>(base, { ...target, body: 'Crop it.', mentions: [outside!.userId] }));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.unnotifiedMentions).toEqual([outside!.userId]);
    expect(got.filter((g) => g.recipientUserId === outside!.userId)).toEqual([]);
    expect(events.filter((e) => e.tenantId === tenantId)).toEqual([]);

    const path = `${base}?resourceType=media_asset&resourceId=${resourceId}`;
    expect((await inside!.c.get<{ comments: Comment[] }>(path)).body.comments.map((c) => c.body)).toEqual(['Crop it.']);
    // One answer for a file they cannot open and one that does not exist.
    const { status, body: { error, message } } = await outside!.c.get<ErrBody>(`${base}?resourceType=media_asset&resourceId=masset:none`);
    expect(await outside!.c.get<ErrBody>(path)).toMatchObject({ status, body: { error, message } });
    expect(status).toBe(404);
    expect((await outside!.c.post<ErrBody>(base, { ...target, body: 'x' })).status).toBe(404);
    expect((await owner.del(`${base}/${made.body.commentId}`)).status).toBe(204);
  });
});

describe('D9 — model-facing prose names every resource type', () => {
  it('both tool descriptions and the reviewer prompt enumerate RESOURCE_TYPES', () => {
    registerCommentsAgentTools();
    const tools = [builtinAgentTool(COMMENTS_LIST_TOOL_ID), builtinAgentTool(COMMENTS_POST_TOOL_ID)].filter((t) => t !== undefined);
    expect(tools).toHaveLength(2);
    const prompt = readFileSync(join(__dirname, '../../../packs/vendor.openwop-app.comments.agents/prompts/comments-reviewer.md'), 'utf8');
    for (const type of RESOURCE_TYPES) {
      expect(prompt, `prompt omits ${type}`).toContain(type);
      for (const t of tools) expect(t.def.description, `${t.def.name} omits ${type}`).toContain(type);
    }
    // The workflow node's description lists them too; `media_asset` was missing from it.
    const pack = JSON.parse(readFileSync(join(__dirname, '../../../packs/feature.comments.nodes/pack.json'), 'utf8')) as { nodes: Array<{ typeId: string; description: string }> };
    const post = pack.nodes.find((x) => x.typeId === 'feature.comments.nodes.post');
    for (const type of RESOURCE_TYPES) expect(post?.description, `the post node omits ${type}`).toContain(type);
  });
});

describe('D11 — a feature registers its own commentable type', () => {
  afterEach(() => __resetCommentTargets());

  it('its own rule decides who reads and who is told; its toggle gates the type', async () => {
    const { owner, ownerUserId, tenantId, orgId, editors: [a, b], base } = await workspace(2);
    const may = new Set([ownerUserId, a!.userId]);
    registerCommentTarget('crm.decision', {
      featureId: 'crm',
      validate: async (t, o, id, caller) => (t === tenantId && o === orgId && id === 'd1' && may.has(caller.subject ?? '')
        ? { title: 'Oak floor', ownerId: ownerUserId, restricted: true, path: '/crm?decision=d1' } : null),
    });
    const crm = getToggleDefault('crm')!;
    const thread = { resourceType: 'crm.decision', resourceId: 'd1' };
    const read = `${base}?resourceType=crm.decision&resourceId=d1`;
    await saveConfig({ ...crm, status: 'off' }, 'test');
    expect((await a!.c.post<ErrBody>(base, { ...thread, body: 'x' })).status, 'owning feature off').toBe(404);
    await saveConfig({ ...crm, status: 'on' }, 'test');

    const before = events.length;
    const { out, got } = await capture(tenantId, () => a!.c.post<Posted>(base, { ...thread, body: 'Is this the final one?', mentions: [b!.userId] }));
    expect(out.status).toBe(201);
    expect(out.body.unnotifiedMentions, 'someone the record refuses is not told').toEqual([b!.userId]);
    expect(got.map((g) => [g.recipientUserId, g.actionUrl])).toEqual([[ownerUserId, '/crm?decision=d1']]);
    expect(events.length, 'a restricted record emits no host event').toBe(before);
    expect((await owner.get<{ comments: Comment[] }>(read)).body.comments.map((c) => c.body)).toEqual(['Is this the final one?']);
    expect((await b!.c.get<ErrBody>(read)).status).toBe(404);
    expect((await a!.c.post<ErrBody>(base, { ...thread, resourceId: 'd2', body: 'x' })).status).toBe(404);

    registerCommentsAgentTools();
    expect(JSON.stringify(builtinAgentTool(COMMENTS_POST_TOOL_ID)!.def.inputSchema)).toContain('crm.decision');
    __resetCommentTargets();
    expect((await owner.get<ErrBody>(read)).status, 'an uninstalled type is not a type').toBe(400);
    expect(await getComment(tenantId, orgId, out.body.commentId, { subject: ownerUserId, audience: 'member' })).toBeNull();
  });

  it('D12 — any canvas type takes comments pinned to an element or a point; only its readers see them', async () => {
    const { owner, ownerUserId, tenantId, orgId, editors: [a], base } = await workspace(1);
    await saveConfig({ ...getToggleDefault('crm')!, status: 'on' }, 'test');
    registerCanvasComments({
      resourceType: 'crm.board', featureId: 'crm', canvasTypeId: 'canvas.board',
      elementIds: (st) => (st.items as Array<{ id: string }>).map((i) => i.id), path: (c) => `/boards/${c.canvasId}`,
    });
    const state = { title: 'Living room', items: [{ id: 'sofa' }] };
    const board = (await createCanvasForTenant(tenantId, { canvasTypeId: 'canvas.board', orgId, initialState: state })).canvasId!;
    const mine = (await createCanvasForTenant(tenantId, { canvasTypeId: 'canvas.board', orgId, initialState: state, ownerSubject: { kind: 'user', id: ownerUserId } })).canvasId!;
    const post = (c: typeof owner, resourceId: string, target?: unknown, subjectVersion = '1') =>
      c.post<Posted & ErrBody>(base, { resourceType: 'crm.board', resourceId, body: 'Too dark', ...(target ? { anchor: { subjectVersion, target } } : {}) });

    expect((await post(a!.c, board, { kind: 'element', sectionId: 'sofa' })).status).toBe(201);
    expect((await post(owner, board, { kind: 'point', x: 0.25, y: 0.5 })).status).toBe(201);
    expect((await post(owner, board)).status, 'the whole canvas').toBe(201);
    expect((await post(owner, board, { kind: 'element', sectionId: 'lamp' })).status, 'not on the canvas').toBe(400);
    expect((await post(owner, board, { kind: 'region', x: 0, y: 0, w: 1, h: 1 })).status).toBe(400);
    expect((await post(owner, board, { kind: 'point', x: 0, y: 0 }, '2')).status, 'a version it never had').toBe(400);

    const read = (id: string): string => `${base}?resourceType=crm.board&resourceId=${id}`;
    const seen = await a!.c.get<{ comments: Comment[] }>(read(board));
    expect(seen.body.comments.map((c) => c.anchor?.target.kind).sort()).toEqual(['element', 'point', undefined]);
    expect((await post(owner, mine)).status).toBe(201);
    expect((await a!.c.get<ErrBody>(read(mine))).status, 'someone else\'s private canvas').toBe(404);
    expect((await post(a!.c, mine)).status).toBe(404);
    const other = (await createCanvasForTenant(tenantId, { canvasTypeId: 'canvas.drawing', orgId, initialState: state })).canvasId!;
    expect((await post(owner, other)).status, 'a canvas of another type').toBe(404);

    const rows = async (): Promise<number> => ((await exportCommentsData(tenantId)).comments as unknown[]).length;
    const before = await rows();
    expect(await deleteCanvasForTenant(tenantId, board)).toBe(true);
    await vi.waitFor(async () => expect(await rows()).toBe(before - 3));
  });

  it('refuses a name outside its feature, and a feature with no toggle', () => {
    const validate = async (): Promise<null> => null;
    expect(() => registerCommentTarget('cms.page', { featureId: 'crm', validate })).toThrow(/must be named 'crm\./);
    expect(() => registerCommentTarget('crm.', { featureId: 'crm', validate })).toThrow(/must be named/);
    expect(() => registerCommentTarget('no-such-feature.x', { featureId: 'no-such-feature', validate })).toThrow(/not a registered feature toggle/);
  });
});

describe('D10 — erasure reaches mentions', () => {
  it('erasing a mentioned person strips them from someone else’s comment, which stays', async () => {
    const { owner, tenantId, orgId, pageId, editors: [a], base } = await workspace(1);
    const c = await owner.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'ping', mentions: [a!.userId] });
    expect(c.body.mentions).toEqual([a!.userId]);
    await deleteSubjectComments(tenantId, a!.userId);
    const after = await getComment(tenantId, orgId, c.body.commentId, { preAuthorized: true, audience: 'member' });
    expect(after?.body).toBe('ping');
    expect(after?.mentions).toBeUndefined();
  });
});

describe('CM2CD-6 — the witnesses /grade-code found missing', () => {
  it('an edit that adds a mention notifies only the newly mentioned person', async () => {
    const { owner, tenantId, pageId, editors: [a, b], base } = await workspace(2);
    const c = await owner.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'v1', mentions: [a!.userId] });
    const { out, got } = await capture(tenantId, () => owner.patch<Posted>(`${base}/${c.body.commentId}`, { body: 'v2', mentions: [a!.userId, b!.userId] }));
    expect(out.status).toBe(200);
    expect(out.body.mentions).toEqual([a!.userId, b!.userId]);
    expect(got.map((g) => `${g.recipientUserId}:${g.type}`)).toEqual([`${b!.userId}:comment.mention`]);
  });

  it('erasing the person who resolved a comment clears resolvedBy; the comment stays', async () => {
    const { owner, tenantId, orgId, pageId, editors: [a], base } = await workspace(1);
    const c = await owner.post<Posted>(base, { resourceType: 'cms_page', resourceId: pageId, body: 'keep me' });
    await a!.c.patch(`${base}/${c.body.commentId}`, { status: 'resolved' });
    await deleteSubjectComments(tenantId, a!.userId);
    const after = await getComment(tenantId, orgId, c.body.commentId, { preAuthorized: true, audience: 'member' });
    expect(after?.body).toBe('keep me');
    expect(after?.status).toBe('resolved');
    expect(after?.resolvedBy).toBeUndefined();
  });

  it('an archived channel’s message threads refuse new comments AND edits (409), and stay readable', async () => {
    const { owner, base } = await workspace(0);
    const ch = await owner.post<{ channel: ConversationMeta }>('/host/openwop-app/channels', { name: `arch-${n++}`, visibility: 'public' });
    expect(ch.status, JSON.stringify(ch.body)).toBe(201);
    const id = ch.body.channel.conversationId;
    const resourceId = `${id}#m1`;
    const c = await owner.post<Posted>(base, { resourceType: 'chat_message', resourceId, body: 'before' });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect((await owner.post(`/host/openwop-app/channels/${id}/archive`)).status).toBe(204);
    const add = await owner.post<ErrBody>(base, { resourceType: 'chat_message', resourceId, body: 'after' });
    expect(add.status).toBe(409);
    expect(add.body).toMatchObject({ error: 'conflict', message: ARCHIVED });
    const edit = await owner.patch<ErrBody>(`${base}/${c.body.commentId}`, { body: 'edited after' });
    expect(edit.status).toBe(409);
    expect(edit.body).toMatchObject({ error: 'conflict', message: ARCHIVED });
    const read = await owner.get<{ comments: Comment[] }>(`${base}?resourceType=chat_message&resourceId=${encodeURIComponent(resourceId)}`);
    expect(read.body.comments.map((x) => x.body)).toEqual(['before']);
  });
});

describe('ADR-1307 D1 — comments on a campaign, its channels, an email template and a funnel', () => {
  const FEATURES = ['email', 'funnels', 'campaign-orchestration'];
  const setAll = async (status: 'on' | 'off'): Promise<void> => {
    for (const id of FEATURES) {
      const d = getToggleDefault(id);
      if (!d) throw new Error(`no toggle ${id}`);
      await saveConfig({ ...d, status }, 'test');
    }
  };
  beforeAll(async () => {
    await setAll('on');
    // As the three features do at boot; the D11 cases above clear every registered type.
    registerEmailCommentTarget();
    registerFunnelCommentTarget();
    registerCampaignCommentTargets();
  });

  it('the Comments page and the reviewer prompt name exactly the types the features register', () => {
    const registered = commentableTypes().slice(RESOURCE_TYPES.length);
    expect(registered).toHaveLength(4);
    const client = readFileSync(join(__dirname, '../../../frontend/react/src/features/comments/commentsClient.ts'), 'utf8');
    const list = /export const FEATURE_RESOURCE_TYPES: readonly FeatureResourceType\[\] = \[([^\]]*)\]/.exec(client);
    expect(list, 'FEATURE_RESOURCE_TYPES not found in commentsClient.ts').toBeTruthy();
    expect([...list![1]!.matchAll(/'([a-z._-]+)'/g)].map((x) => x[1]!).sort()).toEqual([...registered].sort());
    const prompt = readFileSync(join(__dirname, '../../../packs/vendor.openwop-app.comments.agents/prompts/comments-reviewer.md'), 'utf8');
    for (const type of registered) expect(prompt, `prompt omits ${type}`).toContain(type);
  });

  /** A run of `c`'s email channel whose draft step completed with one draft. */
  async function draftRun(c: MarketingCampaign): Promise<string> {
    const at = new Date().toISOString();
    const runId = `r-1307-${n++}`;
    await insertRunWithStartContext(hostExtStorage(), {
      runId, workflowId: 'campaign-studio.channel.email-sequence', tenantId: c.tenantId, status: 'running', inputs: {},
      metadata: { campaignOrchestration: stampCampaignRun(c, { role: 'stage' }) }, configurable: {}, createdAt: at, updatedAt: at,
    }, { admission: { plan: 'exempt:test-fixture' } });
    await hostExtStorage().appendEvent({ eventId: `e-${runId}`, runId, type: 'node.completed', nodeId: 'generate', payload: { outputs: { draft: { emails: [{ subject: 'Hi' }] } } }, timestamp: at });
    return runId;
  }

  /** One owner with two clients (orgs), and one of each item in the first. */
  async function twoClients() {
    const w = await workspace(0);
    const other = await w.owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Other client' });
    expect(other.status).toBe(201);
    const at = new Date().toISOString();
    const campaign: MarketingCampaign = {
      id: `cmp-1307-${n++}`, tenantId: w.tenantId, orgId: w.orgId, briefId: `brief-1307-${n}`, name: 'Spring', objective: 'x',
      personaIds: [], channels: ['email_sequence'], status: 'draft', version: 1, createdBy: w.ownerUserId, createdAt: at, updatedAt: at,
    };
    const runId = await draftRun(campaign);
    await __putCampaignRow({ ...campaign, channelState: { email_sequence: { runId, state: 'awaiting-review', at } } });
    const template = await createTemplate({ tenantId: w.tenantId, orgId: w.orgId, name: 'Welcome', subject: 'Hi', body: 'Hello', createdBy: w.ownerUserId });
    const funnel = await createFunnel({ tenantId: w.tenantId, orgId: w.orgId, createdBy: w.ownerUserId, name: 'Launch', steps: [{ kind: 'landing', pageId: w.pageId }] });
    const targets: Array<[string, string]> = [
      ['campaign-orchestration.campaign', campaign.id], ['campaign-orchestration.channel', `${campaign.id}#email_sequence`], ['email.template', template.templateId], ['funnels.funnel', funnel.funnelId],
    ];
    return { ...w, campaign, runId, template, targets, otherBase: `/host/openwop-app/comments/orgs/${other.body.orgId}/comments` };
  }

  it('each takes a thread in its own client, and is a 404 from another client and with its feature off', async () => {
    const { owner, base, otherBase, targets, campaign } = await twoClients();
    const read = (b: string, t: string, id: string) => owner.get<{ comments: Comment[] }>(`${b}?${new URLSearchParams({ resourceType: t, resourceId: id }).toString()}`);
    for (const [resourceType, resourceId] of targets) {
      const made = await owner.post<Posted>(base, { resourceType, resourceId, body: 'Shorten this' });
      expect({ resourceType, status: made.status }).toEqual({ resourceType, status: 201 });
      expect((await read(base, resourceType, resourceId)).body.comments).toHaveLength(1);
      // The same person, a member of both clients: the item is not the other client's.
      expect({ resourceType, status: (await read(otherBase, resourceType, resourceId)).status }).toEqual({ resourceType, status: 404 });
      expect({ resourceType, status: (await owner.post<ErrBody>(otherBase, { resourceType, resourceId, body: 'x' })).status }).toEqual({ resourceType, status: 404 });
    }
    // A channel the campaign never had, and an id with no channel.
    for (const id of [`${campaign.id}#social_posts`, campaign.id, `${campaign.id}#email_sequence#x`]) {
      expect({ id, status: (await read(base, 'campaign-orchestration.channel', id)).status }).toEqual({ id, status: 404 });
    }
    await setAll('off');
    try {
      for (const [t, id] of targets) expect({ t, status: (await read(base, t, id)).status }).toEqual({ t, status: 404 });
    } finally { await setAll('on'); }
  });

  it('a template pin names the subject or body of the current version', async () => {
    const { owner, base, template, tenantId, orgId } = await twoClients();
    const pin = (subjectVersion: string, target: Record<string, unknown>) =>
      owner.post<Posted & ErrBody>(base, { resourceType: 'email.template', resourceId: template.templateId, body: 'pin', anchor: { subjectVersion, target } });
    expect((await pin('1', { kind: 'element', sectionId: 'subject' })).status).toBe(201);
    expect((await pin('1', { kind: 'element', sectionId: 'footer' })).body.details?.reason).toBe('unknown_section');
    expect((await pin('1', { kind: 'point', x: 0.5, y: 0.5 })).body.details?.reason).toBe('kind_not_allowed');
    await updateTemplate(tenantId, orgId, template.templateId, { body: 'Hello again' });
    expect((await pin('1', { kind: 'element', sectionId: 'body' })).body.details?.reason).toBe('stale_subject_version');
    expect((await pin('2', { kind: 'element', sectionId: 'body' })).status).toBe(201);
  });

  it('a channel pin names a field of the current draft; a redraft leaves the old pin on the earlier one', async () => {
    const { owner, base, campaign, runId } = await twoClients();
    const resourceId = `${campaign.id}#email_sequence`;
    const pin = (subjectVersion: string, sectionId = 'emails') =>
      owner.post<Posted & ErrBody>(base, { resourceType: 'campaign-orchestration.channel', resourceId, body: 'pin', anchor: { subjectVersion, target: { kind: 'element', sectionId } } });
    const first = await pin(runId);
    expect(first.status).toBe(201);
    expect((await pin(runId, 'constructor')).body.details?.reason).toBe('unknown_section');
    const next = await draftRun(campaign);
    const at = new Date().toISOString();
    await __putCampaignRow({ ...campaign, channelState: { email_sequence: { runId: next, state: 'drafting', at } } });
    expect((await pin(runId)).body.details?.reason).toBe('stale_subject_version');
    expect((await pin(next)).status).toBe(201);
    const thread = await owner.get<{ comments: Comment[] }>(`${base}?${new URLSearchParams({ resourceType: 'campaign-orchestration.channel', resourceId }).toString()}`);
    expect(thread.body.comments.find((c) => c.commentId === first.body.commentId)?.anchor?.subjectVersion).toBe(runId);
    // No draft yet: a comment is fine, a pin has nothing to point at.
    await __putCampaignRow(campaign);
    expect((await pin(next)).body.details?.reason).toBe('no_draft');
  });
});
