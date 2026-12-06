/**
 * Strategy (ADR 0079) — ROUTE harness. Boots the real app and drives the feature
 * over HTTP:
 *   - toggle gating (404 when `strategy` is off)
 *   - create (default org scope) / get / list
 *   - cross-org IDOR: a member of org A cannot read an org-B strategy (404, no leak)
 *   - user-scope privacy: only the creator reads a user-scoped strategy
 *   - workspace-scope broad read: any tenant member with workspace:read reads it
 *   - config authority: a co-tenant editor can rename but not change scope/archive;
 *     the creator can
 *   - links: link a readable project (200), an unreadable project (403);
 *     context projection omits an unreadable linked entity
 *   - archive vs hard-delete: shared ⇒ archived by default; an authorized
 *     `?hard=true` ⇒ 204 for shared and user-scoped drafts alike
 *
 * Sabotage (grade-tests w19, each witnessed red): opening `canSubjectReadStrategy`
 * (org read → true, user scope → true, workspace scope → false or → workspace:write),
 * dropping `requireConfigAuthority` from PATCH or DELETE, dropping the link-target
 * org check, `resolveProjectAccess` → always readable, ungating `GET /:id/context`,
 * removing the list route's toggle check, and changing the create defaults.
 */
interface Row { id: string }
interface LinkedProject { id: string }
interface LinkedPriority { cardId: string; listId: string; title?: string; rank?: number }
interface CtxEntry { id: string; linkedProjects: LinkedProject[]; linkedPriorities: LinkedPriority[] }
const ids = (rows: Row[]): string[] => rows.map((x) => x.id);

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlanningApp, makeClient, enableToggle, uniqEmail, type Client } from './planningHarness.js';
import type { Strategy, StrategyContextEntry } from '../src/features/strategy/types.js';
import type { User } from '../src/features/users/usersService.js';
import type { Organization } from '../src/host/accessControlService.js';
import type { Project } from '../src/features/projects/projectsService.js';
import type { PriorityList } from '../src/features/priority-matrix/types.js';
import type { RankedIdea } from '../src/features/priority-matrix/priorityMatrixService.js';
import type { HostErrorEnvelope } from '../src/types.js';

type StrategiesRes = { strategies: Strategy[] };
type ContextRes = { strategies: StrategyContextEntry[] };

let BASE = '';
let closeApp: () => Promise<void>;
let n = 0;

beforeAll(async () => {
  const h = await bootPlanningApp(); BASE = h.base; closeApp = h.close;
  await enableToggle('strategy', 'on');
});
afterAll(async () => { await closeApp(); });

const client = (): Client => makeClient(() => BASE);

async function signup(c: Client, opts: { tenantId?: string } = {}): Promise<{ userId: string }> {
  const r = await c.post<{ user: User }>('/host/openwop-app/test/login', { email: uniqEmail('strat'), ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
const enable = (status: 'on' | 'off'): Promise<void> => enableToggle('strategy', status);

const S = '/host/openwop-app/strategy';
const mkOrg = (c: Client, name: string) => c.post<Organization>('/host/openwop-app/orgs', { name });
const addMember = (owner: Client, orgId: string, subject: string, roles: string[]) =>
  owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject, roles });

/** A tenant with an owner + one org. */
async function ownerWithOrg(tenantId: string): Promise<{ owner: Client; userId: string; orgId: string }> {
  const owner = client();
  const u = await signup(owner, { tenantId });
  const org = await mkOrg(owner, 'Acme');
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  return { owner, userId: u.userId, orgId: org.body.orgId };
}
const freshTenant = (): string => `org:strat-${Date.now()}-${n++}`;

describe('strategy — toggle gating', () => {
  it('404s every route when the toggle is off, 200 once on', async () => {
    const { owner, orgId } = await ownerWithOrg(freshTenant());
    await enable('off');
    try {
      expect((await owner.get<StrategiesRes>(S)).status).toBe(404);
      expect((await owner.post<Strategy>(S, { orgId, title: 'X' })).status).toBe(404);
    } finally {
      await enable('on'); // the toggle is process-global — never leave it off for later cases
    }
    expect((await owner.get<StrategiesRes>(S)).status).toBe(200);
  });
});

describe('strategy — CRUD + defaults', () => {
  it('creates with org-scope/annual defaults, gets, and lists', async () => {
    const { owner, orgId } = await ownerWithOrg(freshTenant());
    const created = await owner.post<Strategy>(S, { orgId, title: 'North Star', summary: 'Win the market', objectives: [{ title: 'Grow ARR', keyResults: [{ title: 'ARR 10M', target: '10M' }] }] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.scope).toBe('org');
    expect(created.body.planningHorizon).toBe('annual');
    expect(created.body.status).toBe('draft');
    expect(created.body.objectives[0].keyResults[0].id).toBeTruthy();

    const got = await owner.get<Strategy>(`${S}/${created.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.title).toBe('North Star');

    const list = await owner.get<StrategiesRes>(S);
    expect(ids(list.body.strategies)).toContain(created.body.id);
  });

  it('rejects an unknown scope/horizon with validation_error', async () => {
    const { owner, orgId } = await ownerWithOrg(freshTenant());
    for (const [body, field] of [
      [{ orgId, title: 'Bad', scope: 'galaxy' }, 'scope'],
      [{ orgId, title: 'Bad', planningHorizon: 'fortnight' }, 'planningHorizon'],
      [{ orgId, title: '' }, 'title'],
    ] as const) {
      const r = await owner.post<HostErrorEnvelope>(S, body);
      expect(r.status, field).toBe(400);
      expect(r.body.error, field).toBe('validation_error');
      expect(r.body.details?.field, 'the 400 names the field it rejected').toBe(field);
    }
  });
});

describe('strategy — cross-org IDOR', () => {
  it('a member of org A cannot read an org-B strategy (404, not in index)', async () => {
    const tenantId = freshTenant();
    const owner = client(); await signup(owner, { tenantId });
    const member = client(); const memberUser = await signup(member, { tenantId });
    const orgA = (await mkOrg(owner, 'Alpha')).body.orgId;
    const orgB = (await mkOrg(owner, 'Bravo')).body.orgId;
    await addMember(owner, orgA, memberUser.userId, ['editor']);

    const sB = (await owner.post<Strategy>(S, { orgId: orgB, title: 'B-only', scope: 'org' })).body;
    expect((await member.get(`${S}/${sB.id}`)).status).toBe(404);
    expect(ids((await member.get<StrategiesRes>(S)).body.strategies)).not.toContain(sB.id);
    // The tenant owner (scope in every org) can.
    expect((await owner.get(`${S}/${sB.id}`)).status).toBe(200);
  });
});

describe('strategy — scope visibility', () => {
  it('user-scope is private to the creator; workspace-scope is readable tenant-wide', async () => {
    const tenantId = freshTenant();
    const owner = client(); await signup(owner, { tenantId });
    const member = client(); const memberUser = await signup(member, { tenantId });
    const orgA = (await mkOrg(owner, 'Alpha')).body.orgId;
    const orgB = (await mkOrg(owner, 'Bravo')).body.orgId;
    // member is an editor in org B only.
    await addMember(owner, orgB, memberUser.userId, ['editor']);

    // user-scoped draft owned in org A by the owner — member can't read it.
    const priv = (await owner.post<Strategy>(S, { orgId: orgA, title: 'Secret', scope: 'user' })).body;
    expect((await member.get(`${S}/${priv.id}`)).status).toBe(404);
    expect((await owner.get(`${S}/${priv.id}`)).status).toBe(200);

    // workspace-scoped in org A — the member (reader somewhere in the tenant) CAN read it.
    const wide = (await owner.post<Strategy>(S, { orgId: orgA, title: 'Company plan', scope: 'workspace' })).body;
    expect((await member.get(`${S}/${wide.id}`)).status).toBe(200);
  });
});

describe('strategy — config authority + archive/delete', () => {
  it('a co-tenant editor can rename but not change scope/archive; the creator can', async () => {
    const tenantId = freshTenant();
    const owner = client(); await signup(owner, { tenantId });
    const member = client(); const memberUser = await signup(member, { tenantId });
    const orgId = (await mkOrg(owner, 'Acme')).body.orgId;
    await addMember(owner, orgId, memberUser.userId, ['editor']);
    const s = (await owner.post<Strategy>(S, { orgId, title: 'Plan', scope: 'org' })).body;

    // editor (workspace:write) may rename + set the descriptive accountable exec
    expect((await member.patch<Strategy>(`${S}/${s.id}`, { title: 'Plan v2' })).body.title).toBe('Plan v2');
    expect((await member.patch<Strategy>(`${S}/${s.id}`, { accountableExecutive: 'CFO' })).body.accountableExecutive).toBe('CFO');
    // editor may NOT flip scope (config authority) or archive
    expect((await member.patch<Strategy>(`${S}/${s.id}`, { scope: 'workspace' })).status).toBe(403);
    expect((await member.del(`${S}/${s.id}`)).status).toBe(403);
    // …and the refused writes changed nothing (a handler that 403s AFTER writing must red)
    const after = (await owner.get<Strategy>(`${S}/${s.id}`)).body;
    expect(after.scope).toBe('org');
    expect(after.status).not.toBe('archived');
    // creator/owner can
    expect((await owner.patch<Strategy>(`${S}/${s.id}`, { scope: 'workspace' })).body.scope).toBe('workspace');
  });

  it('DELETE soft-archives a shared strategy by default; an authorized hard-delete removes it; user drafts hard-delete', async () => {
    const { owner, orgId } = await ownerWithOrg(freshTenant());
    const shared = (await owner.post<Strategy>(S, { orgId, title: 'Shared', scope: 'org' })).body;
    const archived = await owner.del<Strategy>(`${S}/${shared.id}`);
    expect(archived.status).toBe(200);
    expect(archived.body.status).toBe('archived');
    // archived rows drop out of the default index but remain fetchable
    expect(ids((await owner.get<StrategiesRes>(S)).body.strategies)).not.toContain(shared.id);
    expect(ids((await owner.get<StrategiesRes>(`${S}?includeArchived=true`)).body.strategies)).toContain(shared.id);
    // hard-delete IS permitted for a shared strategy by a config-authority caller
    // (creator / org admin); soft-archive is just the no-`hard` default.
    expect((await owner.del(`${S}/${shared.id}?hard=true`)).status).toBe(204);
    expect((await owner.get(`${S}/${shared.id}`)).status).toBe(404);

    const draft = (await owner.post<Strategy>(S, { orgId, title: 'Draft', scope: 'user' })).body;
    expect((await owner.del(`${S}/${draft.id}?hard=true`)).status).toBe(204);
    expect((await owner.get(`${S}/${draft.id}`)).status).toBe(404);
  });
});

describe('strategy — links + context projection', () => {
  it('links a readable project, refuses an unreadable one, and context omits unreadable targets', async () => {
    const tenantId = freshTenant();
    const owner = client(); await signup(owner, { tenantId });
    const member = client(); const memberUser = await signup(member, { tenantId });
    const orgA = (await mkOrg(owner, 'Alpha')).body.orgId;
    const orgB = (await mkOrg(owner, 'Bravo')).body.orgId;
    await addMember(owner, orgA, memberUser.userId, ['editor']);

    const projA = (await owner.post<Project>('/host/openwop-app/projects', { orgId: orgA, name: 'Apollo' })).body;
    const projB = (await owner.post<Project>('/host/openwop-app/projects', { orgId: orgB, name: 'Borealis' })).body;

    // member creates a workspace-scoped strategy in org A (their editable org).
    const s = (await member.post<Strategy>(S, { orgId: orgA, title: 'Roadmap', scope: 'workspace' })).body;
    // link the readable project A → 200
    const linked = await member.put<Strategy>(`${S}/${s.id}/links`, { links: [{ kind: 'project', projectId: projA.id }] });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(linked.body.links).toHaveLength(1);
    // linking project B (unreadable to the member) → 403
    expect((await member.put(`${S}/${s.id}/links`, { links: [{ kind: 'project', projectId: projB.id }] })).status).toBe(403);
    // the refused PUT left the links as they were
    expect(((await member.get<Strategy>(`${S}/${s.id}`)).body.links as Array<{ projectId?: string }>).map((l) => l.projectId)).toEqual([projA.id]);

    // context for project A includes the strategy + the linked project
    const ctx = await member.get<ContextRes>(`${S}/context?projectId=${projA.id}`);
    expect(ctx.status, JSON.stringify(ctx.body)).toBe(200);
    expect(ctx.body.strategies).toHaveLength(1);
    expect(ids((ctx.body.strategies as CtxEntry[])[0]!.linkedProjects)).toContain(projA.id);

    // owner cross-links project B onto the same strategy; the member's context omits it
    expect((await owner.put(`${S}/${s.id}/links`, { links: [{ kind: 'project', projectId: projA.id }, { kind: 'project', projectId: projB.id }] })).status).toBe(200);
    const ctx2 = await member.get<ContextRes>(`${S}/context?projectId=${projA.id}`);
    const linkedIds = ids((ctx2.body.strategies as CtxEntry[])[0]!.linkedProjects);
    expect(linkedIds).toContain(projA.id);
    expect(linkedIds).not.toContain(projB.id); // unreadable → silently omitted
  });

  it('a priority-idea link surfaces in GET /strategy/context?priorityListId (Phase 3 contract)', async () => {
    const { owner, orgId } = await ownerWithOrg(freshTenant());
    await enableToggle('priority-matrix');
    // a priority list + an idea (kanban card) in the same org
    const PM = '/host/openwop-app/priority-matrix';
    const list = (await owner.post<PriorityList>(`${PM}/lists`, { orgId, name: 'Bets', presetId: 'weighted' })).body;
    expect(list.id).toBeTruthy();
    await owner.post(`${PM}/lists/${encodeURIComponent(list.id)}/ideas`, { title: 'Expand to EU' });
    const ranked = (await owner.get<{ ideas: RankedIdea[] }>(`${PM}/lists/${encodeURIComponent(list.id)}/ideas`)).body.ideas;
    const cardId = ranked[0].card.id;

    const s = (await owner.post<Strategy>(S, { orgId, title: 'Growth', scope: 'org' })).body;
    expect((await owner.put(`${S}/${s.id}/links`, { links: [{ kind: 'priority-idea', listId: list.id, cardId }] })).status).toBe(200);

    // context by list → the strategy, with the idea under linkedPriorities
    const byList = await owner.get<ContextRes>(`${S}/context?priorityListId=${encodeURIComponent(list.id)}`);
    expect(byList.status, JSON.stringify(byList.body)).toBe(200);
    expect(ids(byList.body.strategies)).toContain(s.id);
    const entry = (byList.body.strategies as CtxEntry[]).find((x) => x.id === s.id)!;
    expect(entry.linkedPriorities.some((lp) => lp.cardId === cardId && lp.listId === list.id)).toBe(true);

    // context by idea → same strategy
    const byIdea = await owner.get<ContextRes>(`${S}/context?priorityListId=${encodeURIComponent(list.id)}&cardId=${encodeURIComponent(cardId)}`);
    expect(ids(byIdea.body.strategies)).toContain(s.id);
  });

  it('a private linked project (ADR 0054) is NOT leaked in context to a non-member org reader', async () => {
    const tenantId = freshTenant();
    const owner = client(); await signup(owner, { tenantId });
    const reader = client(); const readerUser = await signup(reader, { tenantId });
    const orgId = (await mkOrg(owner, 'Acme')).body.orgId;
    // reader is a read-only org member (workspace:read, NOT workspace:write —
    // write authority would grant project access regardless of visibility) and
    // NOT a project member, so a `private` project is unreadable to them.
    await addMember(owner, orgId, readerUser.userId, ['viewer']);

    // a PRIVATE project owned by the owner; a workspace-scoped strategy links it
    // (visibility is set via its own route — create defaults to 'org')
    const proj = (await owner.post<Project>('/host/openwop-app/projects', { orgId, name: 'Skunkworks' })).body;
    expect((await owner.patch(`/host/openwop-app/projects/${proj.id}/visibility`, { visibility: 'private' })).status).toBe(200);
    const s = (await owner.post<Strategy>(S, { orgId, title: 'Bet', scope: 'workspace' })).body;
    expect((await owner.put(`${S}/${s.id}/links`, { links: [{ kind: 'project', projectId: proj.id }] })).status).toBe(200);

    // the owner (project creator/writer) sees the project in context
    const ownerCtx = await owner.get<ContextRes>(`${S}/context?projectId=${proj.id}`);
    expect(ids((ownerCtx.body.strategies as CtxEntry[])[0]!.linkedProjects)).toContain(proj.id);

    // the reader can read the workspace-scoped strategy, but the private project
    // (member-scoped) MUST be omitted from its linkedProjects — no name/health leak
    const readerCtx = await reader.get<ContextRes>(`${S}/context?projectId=${proj.id}`);
    expect(readerCtx.status).toBe(200);
    const entry = (readerCtx.body.strategies as CtxEntry[]).find((x) => x.id === s.id);
    // POSITIVE CONTROL: the viewer (workspace:read) MUST see the workspace-scoped strategy —
    // without it the no-leak check below never runs (it used to sit inside `if (entry)`).
    expect(entry, 'the viewer must read the workspace-scoped strategy').toBeTruthy();
    expect(ids(entry!.linkedProjects)).not.toContain(proj.id);
  });
});

describe('strategy — GET /:id/context (strategy-gap A3)', () => {
  it('returns the resolved packet for ONE strategy — linked idea title/rank in one fetch', async () => {
    const { owner, orgId } = await ownerWithOrg(freshTenant());
    await enableToggle('priority-matrix');
    const PM = '/host/openwop-app/priority-matrix';
    const list = (await owner.post<PriorityList>(`${PM}/lists`, { orgId, name: 'Bets', presetId: 'weighted' })).body;
    await owner.post(`${PM}/lists/${encodeURIComponent(list.id)}/ideas`, { title: 'Expand to EU' });
    const ranked = (await owner.get<{ ideas: RankedIdea[] }>(`${PM}/lists/${encodeURIComponent(list.id)}/ideas`)).body.ideas;
    const cardId = ranked[0].card.id;

    const proj = (await owner.post<Project>('/host/openwop-app/projects', { orgId, name: 'Apollo' })).body;
    const s = (await owner.post<Strategy>(S, {
      orgId, title: 'Growth', scope: 'org',
      objectives: [{ title: 'Grow ARR', keyResults: [{ title: 'ARR 10M', target: '10M' }] }],
    })).body;
    expect((await owner.put(`${S}/${s.id}/links`, {
      links: [
        { kind: 'priority-idea', listId: list.id, cardId },
        { kind: 'project', projectId: proj.id },
      ],
    })).status).toBe(200);

    const ctx = await owner.get<{ strategy: StrategyContextEntry | null }>(`${S}/${s.id}/context`);
    expect(ctx.status, JSON.stringify(ctx.body)).toBe(200);
    expect(ctx.body.strategy!.id).toBe(s.id);
    expect(ctx.body.strategy!.objectives[0].keyResults[0].title).toBe('ARR 10M');
    const lp = (ctx.body.strategy as CtxEntry).linkedPriorities.find((x) => x.cardId === cardId);
    expect(lp?.title).toBe('Expand to EU');
    expect(lp?.rank).toBe(1); // resolved via listRankedIdeas — the score/rank the detail page renders
    expect(ids((ctx.body.strategy as CtxEntry).linkedProjects)).toContain(proj.id);
  });

  it('is read-gated with a uniform 404 (no existence leak) like GET /:id', async () => {
    const tenantId = freshTenant();
    const owner = client(); await signup(owner, { tenantId });
    const other = client(); await signup(other, { tenantId });
    const orgId = (await mkOrg(owner, 'Acme')).body.orgId;
    // a user-scoped private draft — only the creator reads it
    const s = (await owner.post<Strategy>(S, { orgId, title: 'Secret bet', scope: 'user' })).body;
    expect((await owner.get(`${S}/${s.id}/context`)).status).toBe(200);
    const denied = await other.get(`${S}/${s.id}/context`);
    expect(denied.status).toBe(404); // uniform not_found, indistinguishable from a dead id
    expect((await other.get(`${S}/does-not-exist/context`)).status).toBe(404);
  });
});
