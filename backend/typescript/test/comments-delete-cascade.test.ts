/**
 * CMNT-2 — deleting a commentable resource must take its comment threads with it.
 *
 * Three of the six types had NO cascade: `cms_page` (`cmsService.deletePage`,
 * which already cascaded versions, redirects, experiments, share links and media
 * usage), `kb_collection` (`kbService.deleteCollection`, which already cascaded
 * docs, vectors, revisions and share links) and `priority_idea`
 * (`priorityMatrixService.deleteList` / `deleteIdea`, whose own R2 review closed
 * exactly this class for intake/evidence/score rows and stopped short of
 * comments).
 *
 * WHY IT MATTERS BEYOND TIDINESS. A comment `body` is DECLARED PII
 * (`declarePiiFields('comments.comment', ['body'])`) and `listThread` never
 * re-derives visibility from the parent — it filters the comment ROW only — so an
 * orphaned thread stays API-readable to anyone with `workspace:read` on the org
 * who knows the id, for up to the retention window. And once the parent row is
 * gone nothing resolves the thread's tenant from the product side, which is the
 * same argument the priority-matrix R2 review used for its own rows.
 *
 * Every case carries BOTH arms: the deleted resource's thread is gone AND a
 * SIBLING resource's thread survives. A one-armed cascade test cannot tell a
 * correct cascade from one that deletes the whole tenant's comments.
 *
 * CORRECTION (/grade-tests wave 10). The "WHY IT MATTERS" paragraph above predates
 * ADR 0659 D1: `listThread` now RESOLVES the target first and answers `null` when it
 * is gone. That made every "the thread is gone" assertion here BLIND — it returns
 * `null` because the PARENT was deleted, whether or not one comment row was pruned.
 * MEASURED: disabling the cms / kb / list / idea cascade left this file green while
 * the PII rows survived. Each case therefore ENDS with a raw-row count through
 * `deleteSubjectComments` (it reads `rowsForTenant`, no resolver): every fixture
 * comment is authored by `u2`, so the count is exactly the rows the cascade left.
 * (Destructive, so it is the last assertion of each case.)
 *
 * HONEST CEILING — `deleteIdea` prunes from TWO sites (directly, and again through
 * the kanban card-delete hook), so removing either one alone stays green here; only
 * removing both reds the ONE-idea case. That is a double guard, not a gap.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createPage, deletePage, __resetCms } from '../src/features/cms/cmsService.js';
import { createCollection, deleteCollection } from '../src/features/kb/kbService.js';
import { createList, submitIdea, deleteIdea, deleteList } from '../src/features/priority-matrix/priorityMatrixService.js';
import { createTemplate, deleteTemplate } from '../src/features/email/emailService.js';
import { createFunnel, deleteFunnel } from '../src/features/funnels/funnelsService.js';
import { __putCampaignRow, deleteCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { createComment, listThread, deleteSubjectComments, __resetCommentsStore } from '../src/features/comments/commentsService.js';
import { PREAUTHORIZED_CALLER } from '../src/host/subjectAccess.js';
/** Issue 6109 — a comments read as an org member (internal threads included). */
const MEMBER_READ = { ...PREAUTHORIZED_CALLER, audience: 'member' as const };

/** ADR 0659 D1 — `listThread` now answers `null` when the target is absent OR invisible.
 *  Every fixture here creates a real resource and is not testing that gate, so a null is
 *  a genuine failure rather than an expected branch. */
async function listThreadOrFail(...args: Parameters<typeof listThread>): Promise<NonNullable<Awaited<ReturnType<typeof listThread>>>> {
  const rows = await listThread(...args);
  if (rows === null) throw new Error('listThread resolved no target — the fixture did not create it');
  return rows;
}

let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  // ADR 0892: these planning surfaces are opt-in; the fixtures below need them on.
  for (const id of ['priority-matrix', 'strategy', 'email', 'funnels', 'campaign-orchestration']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
beforeEach(async () => { await __resetCommentsStore(); await __resetCms(); });

const ORG = 'o1';

describe('CMNT-2 — cms_page', () => {
  it('deleting a page removes its thread and leaves a sibling page’s thread intact', async () => {
    const T = 'cmt-casc-cms';
    const doomed = await createPage({ tenantId: T, orgId: ORG, title: 'Doomed', createdBy: 'u1' });
    const keeper = await createPage({ tenantId: T, orgId: ORG, title: 'Keeper', createdBy: 'u1' });
    for (const p of [doomed, keeper]) {
      await createComment({ tenantId: T, orgId: ORG, resourceType: 'cms_page', resourceId: p.pageId, body: 'a note naming a person', authorId: 'u2' , caller: { subject: 'u2' }});
    }
    expect((await listThreadOrFail(T, ORG, 'cms_page', doomed.pageId, MEMBER_READ)).length).toBe(1);

    expect(await deletePage(T, ORG, doomed.pageId)).toBe(true);

    expect(await listThread(T, ORG, 'cms_page', doomed.pageId, MEMBER_READ), 'ADR 0659 D1 — the target is gone, so the thread does not resolve at all (stronger than an empty list)').toBeNull();
    expect((await listThreadOrFail(T, ORG, 'cms_page', keeper.pageId, MEMBER_READ)).length).toBe(1);
    expect(await deleteSubjectComments(T, 'u2'), 'raw comment rows left — listThread cannot see an orphan (its resolver nulls a gone target)').toBe(1);
  });
});

describe('CMNT-2 — kb_collection', () => {
  it('deleting a collection removes its thread and leaves a sibling collection’s thread intact', async () => {
    const T = 'cmt-casc-kb';
    const doomed = await createCollection(T, ORG, 'u1', { name: 'Doomed' });
    const keeper = await createCollection(T, ORG, 'u1', { name: 'Keeper' });
    for (const c of [doomed, keeper]) {
      await createComment({ tenantId: T, orgId: ORG, resourceType: 'kb_collection', resourceId: c.collectionId, body: 'a note naming a person', authorId: 'u2' , caller: { subject: 'u2' }});
    }
    expect((await listThreadOrFail(T, ORG, 'kb_collection', doomed.collectionId, MEMBER_READ)).length).toBe(1);

    await deleteCollection(T, ORG, doomed.collectionId);

    expect(await listThread(T, ORG, 'kb_collection', doomed.collectionId, MEMBER_READ), 'ADR 0659 D1 — the target is gone, so the thread does not resolve at all (stronger than an empty list)').toBeNull();
    expect((await listThreadOrFail(T, ORG, 'kb_collection', keeper.collectionId, MEMBER_READ)).length).toBe(1);
    expect(await deleteSubjectComments(T, 'u2'), 'raw comment rows left — listThread cannot see an orphan (its resolver nulls a gone target)').toBe(1);
  });
});

describe('CMNT-2 — priority_idea', () => {
  it('deleting ONE idea removes only that idea’s thread', async () => {
    const T = 'cmt-casc-idea';
    const list = await createList(T, ORG, 'u1', { name: 'Roadmap' });
    const doomed = await submitIdea(T, list.id, 'u1', { title: 'Doomed' });
    const keeper = await submitIdea(T, list.id, 'u1', { title: 'Keeper' });
    for (const cardId of [doomed.id, keeper.id]) {
      await createComment({ tenantId: T, orgId: ORG, resourceType: 'priority_idea', resourceId: `${list.id}#${cardId}`, body: 'a note naming a person', authorId: 'u2' , caller: { subject: 'u2' }});
    }

    expect(await deleteIdea(T, list.id, doomed.id, 'u1')).toBe(true);

    expect(await listThread(T, ORG, 'priority_idea', `${list.id}#${doomed.id}`, MEMBER_READ), 'ADR 0659 D1 — the target is gone, so the thread does not resolve at all (stronger than an empty list)').toBeNull();
    expect((await listThreadOrFail(T, ORG, 'priority_idea', `${list.id}#${keeper.id}`, MEMBER_READ)).length).toBe(1);
    expect(await deleteSubjectComments(T, 'u2'), 'raw comment rows left — listThread cannot see an orphan (its resolver nulls a gone target)').toBe(1);
  });

  it('deleting the LIST removes every idea’s thread — the cardIds die with the board', async () => {
    const T = 'cmt-casc-list';
    const doomedList = await createList(T, ORG, 'u1', { name: 'Doomed' });
    const otherList = await createList(T, ORG, 'u1', { name: 'Other' });
    const a = await submitIdea(T, doomedList.id, 'u1', { title: 'A' });
    const b = await submitIdea(T, doomedList.id, 'u1', { title: 'B' });
    const c = await submitIdea(T, otherList.id, 'u1', { title: 'C' });
    for (const [lid, cid] of [[doomedList.id, a.id], [doomedList.id, b.id], [otherList.id, c.id]] as const) {
      await createComment({ tenantId: T, orgId: ORG, resourceType: 'priority_idea', resourceId: `${lid}#${cid}`, body: 'a note naming a person', authorId: 'u2' , caller: { subject: 'u2' }});
    }

    expect(await deleteList(T, doomedList.id, 'u1')).toBe(true);

    expect(await listThread(T, ORG, 'priority_idea', `${doomedList.id}#${a.id}`, MEMBER_READ), 'ADR 0659 D1 — the target is gone, so the thread does not resolve at all (stronger than an empty list)').toBeNull();
    expect(await listThread(T, ORG, 'priority_idea', `${doomedList.id}#${b.id}`, MEMBER_READ), 'ADR 0659 D1 — the target is gone, so the thread does not resolve at all (stronger than an empty list)').toBeNull();
    // The `#`-boundary match must not sweep a sibling LIST.
    expect((await listThreadOrFail(T, ORG, 'priority_idea', `${otherList.id}#${c.id}`, MEMBER_READ)).length).toBe(1);
    expect(await deleteSubjectComments(T, 'u2'), 'raw comment rows left — listThread cannot see an orphan (its resolver nulls a gone target)').toBe(1);
  });
});

describe('ADR-1307 D1 — an email template, a funnel, a campaign and its channels', () => {
  const note = (T: string, resourceType: string, resourceId: string) =>
    createComment({ tenantId: T, orgId: ORG, resourceType, resourceId, body: 'a note naming a person', authorId: 'u2', caller: { subject: 'u2' } });

  it('deleting a template removes its threads and leaves a sibling’s', async () => {
    const T = 'cmt-casc-tpl';
    const make = (name: string) => createTemplate({ tenantId: T, orgId: ORG, name, subject: 'Hi', body: 'Hello', createdBy: 'u1' });
    const [doomed, keeper] = [await make('Doomed'), await make('Keeper')];
    for (const x of [doomed, keeper]) await note(T, 'email.template', x.templateId);
    expect(await deleteTemplate(T, ORG, doomed.templateId)).toBe(true);
    expect((await listThreadOrFail(T, ORG, 'email.template', keeper.templateId, MEMBER_READ)).length).toBe(1);
    expect(await deleteSubjectComments(T, 'u2'), 'raw comment rows left').toBe(1);
  });

  it('deleting a funnel removes its threads and leaves a sibling’s', async () => {
    const T = 'cmt-casc-fun';
    const page = await createPage({ tenantId: T, orgId: ORG, title: 'Step', createdBy: 'u1' });
    const make = (name: string) => createFunnel({ tenantId: T, orgId: ORG, createdBy: 'u1', name, steps: [{ kind: 'landing', pageId: page.pageId }] });
    const [doomed, keeper] = [await make('Doomed'), await make('Keeper')];
    for (const x of [doomed, keeper]) await note(T, 'funnels.funnel', x.funnelId);
    expect(await deleteFunnel(T, ORG, doomed.funnelId)).toBe(true);
    expect((await listThreadOrFail(T, ORG, 'funnels.funnel', keeper.funnelId, MEMBER_READ)).length).toBe(1);
    expect(await deleteSubjectComments(T, 'u2'), 'raw comment rows left').toBe(1);
  });

  it('deleting a campaign removes its own thread and each channel’s, and leaves a sibling’s', async () => {
    const T = 'cmt-casc-cmp';
    const at = new Date().toISOString();
    for (const id of ['cmp-doomed', 'cmp-doomed-2']) {
      await __putCampaignRow({ id, tenantId: T, orgId: ORG, briefId: `b-${id}`, name: id, objective: 'x', personaIds: [], channels: ['email_sequence'], status: 'draft', version: 1, createdBy: 'u1', createdAt: at, updatedAt: at });
      await note(T, 'campaign-orchestration.campaign', id);
      await note(T, 'campaign-orchestration.channel', `${id}#email_sequence`);
    }
    expect(await deleteCampaign(T, 'cmp-doomed')).toBe(true);
    expect((await listThreadOrFail(T, ORG, 'campaign-orchestration.channel', 'cmp-doomed-2#email_sequence', MEMBER_READ)).length).toBe(1);
    expect(await deleteSubjectComments(T, 'u2'), 'raw comment rows left').toBe(2);
  });
});
