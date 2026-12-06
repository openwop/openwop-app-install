/**
 * ADR 1169/1170 CAT-11 — personal data no eraser reached (catalog batch 11).
 *
 * Each case seeds rows for the subject (alice) and for another person (bob) in
 * one tenant, and alice in a second tenant, on the module's own collection
 * name, then runs the real fan-out (`eraseSubject`) and the access export
 * (`exportSubject`) the way a DSAR does. Red when: a row naming alice under a
 * `user:`-tagged spelling survives (the exact-id erasers), an org row keeps
 * alice's id in an actor field, free text that mentions alice survives, bob's
 * row or the other tenant's row is touched, or the export misses alice's rows.
 *
 * Three groups:
 *  1. exact-id erasers that missed `user:<id>` spellings: erased with the RAW
 *     key `alice` over rows stored as `user:alice` (dashboard, comments,
 *     marketplace, proposals, tutorial and walkthrough progress, knowledge sync);
 *  2. org records with an actor field and no eraser: re-attributed to
 *     `ERASED_USER_REF`, row kept (advisory board, promotion policy, CAD mesh,
 *     firewall rules, discovery, funnels, SEO, reco placement, form definition,
 *     production vendor and plan); notification preferences deleted;
 *  3. free text that mentions the subject, erased by EMAIL key (intent-ledger
 *     goal, prompt body, project charter, priority intake, video snippet, CSM
 *     typed owner, handoff note, podcast briefing, vendor contact email);
 * plus the two host-global stores: the Copilot handshake age-out and the
 * break-glass IP sweep.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { eraseSubject, registerSubjectEraser } from '../src/host/subjectErasure.js';
import { exportSubject, registerSubjectExporter } from '../src/host/subjectExport.js';
import { ERASED, ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';
import { __listKvAgeOutForTest } from '../src/host/kvAgeOut.js';
import { getNote, putNote } from '../src/features/dashboard/dashboardService.js';
import { registerMarketplaceErasure } from '../src/features/marketplace/erasure.js';
import '../src/features/proposals/erasure.js';
import '../src/features/tutorials/progressStore.js';
import '../src/features/walkthroughs/progressStore.js';
import '../src/features/comments/commentsService.js';
import { eraseKnowledgeSyncSubject, exportKnowledgeSyncSubject } from '../src/features/knowledge-sync/knowledgeSyncService.js';
import '../src/features/advisory-board/service.js';
import '../src/features/agent-deployments/policy.js';
import '../src/features/cad/meshAssets.js';
import '../src/features/capability-firewall/ruleStore.js';
import '../src/features/discovery/discoveryService.js';
import '../src/features/funnels/funnelsService.js';
import '../src/features/publishing/publishingService.js';
import '../src/features/recommendations/recommendationsService.js';
import '../src/features/forms/formsService.js';
import '../src/features/production/productionService.js';
import '../src/features/notifications/preferencesRoutes.js';
import { eraseSubjectPromptEntries, exportSubjectPromptEntries } from '../src/features/prompts/promptLibraryService.js';
import '../src/features/csm/accountsService.js';
import '../src/features/podcasts/podcastsService.js';
import { registerIntentLedgerErasure } from '../src/features/intent-ledger/ledgerStore.js';
import { registerProjectsErasure } from '../src/features/projects/projectsService.js';
import { registerPriorityMatrixErasure } from '../src/features/priority-matrix/erasure.js';
import { registerApprovalHandoffErasure } from '../src/features/structured-handoffs/approvalHandoffs.js';
import { eraseCreativeVideoSubject, exportCreativeVideoSubject } from '../src/features/creative-video/erasure.js';
import { _listBreakGlassBurnsForTest, _putBreakGlassBurnForTest, sweepBreakGlassBurnIps } from '../src/routes/authBreakGlass.js';
import '../src/byok/copilotOAuth.js';

type Row = Record<string, unknown>;
const T = 'cat11-t';
const T2 = 'cat11-other';
const NOW = '2026-11-28T00:00:00.000Z';

/** A test handle on a module's namespace, with the module's id and tenant index. */
const handle = (ns: string, id: (r: Row) => string, tenantOf?: (r: Row) => string): DurableCollection<Row> =>
  new DurableCollection<Row>(ns, id, undefined, tenantOf);
const s = (r: Row, k: string): string => String(r[k]);
const byTenant = (r: Row): string => s(r, 'tenantId');

/** Every section an export returned, by name, across exporters. */
function sections(res: Awaited<ReturnType<typeof exportSubject>>): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const p of res.parts) for (const [k, v] of Object.entries(p.sections)) out[k] = [...(out[k] ?? []), ...v];
  return out;
}

beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-cat11-')) });
  initHostExtPersistence(await openStorage('memory://'));
  registerMarketplaceErasure();
  registerIntentLedgerErasure();
  registerProjectsErasure();
  registerPriorityMatrixErasure();
  registerApprovalHandoffErasure();
  registerSubjectEraser(eraseKnowledgeSyncSubject);
  registerSubjectExporter(exportKnowledgeSyncSubject, { mirrors: ['eraseKnowledgeSyncSubject'] });
  registerSubjectEraser(eraseSubjectPromptEntries);
  registerSubjectExporter(exportSubjectPromptEntries, { mirrors: ['eraseSubjectPromptEntries'] });
  registerSubjectEraser(eraseCreativeVideoSubject);
  registerSubjectExporter(exportCreativeVideoSubject, { mirrors: ['eraseCreativeVideoSubject'] });
});

describe('CAT-11 (1) — exact-id erasers reach the `user:<id>` spelling', () => {
  const comments = handle('comments:thread', (r) => s(r, 'commentId'), byTenant);
  const reviews = handle('marketplace:review', (r) => s(r, 'reviewId'), byTenant);
  const proposals = handle('proposals', (r) => `${s(r.owner as Row, 'tenant')}::${s(r, 'id')}`, (r) => s(r.owner as Row, 'tenant'));
  const tutorials = handle('tutorial-progress', (r) => s(r, 'key'), byTenant);
  const walks = handle('walkthrough-progress', (r) => s(r, 'key'), byTenant);
  const sources = handle('knowledge-sync:source', (r) => `${s(r, 'tenantId')}:${s(r, 'id')}`);

  it('erasing the raw key `alice` reaches rows stored as `user:alice`, and only those', async () => {
    for (const [t, who] of [[T, 'user:alice'], [T, 'user:bob'], [T2, 'user:alice']] as const) {
      const n = `${t}-${who}`;
      await putNote(t, who, `note of ${who}`);
      await comments.put({ commentId: `c-${n}`, tenantId: t, orgId: t, resourceType: 'doc', resourceId: 'd1', body: 'hi', authorId: who, createdAt: NOW, updatedAt: NOW });
      await reviews.put({ reviewId: `r-${n}`, tenantId: t, orgId: t, packName: 'p', rating: 5, body: 'great', authorId: who, createdAt: NOW, updatedAt: NOW });
      await proposals.put({ id: `p-${n}`, kind: 'workflow', state: 'accepted', owner: { tenant: t, principal: who }, revision: 1, createdAt: NOW });
      await tutorials.put({ key: `${t}:${who}:tut1`, tenantId: t, userId: who, tutorialId: 'tut1', completedStepIds: ['a'], updatedAt: NOW });
      await walks.put({ key: `${t}:${who}:wt1`, tenantId: t, userId: who, walkthroughId: 'wt1', status: 'done', updatedAt: NOW });
      await sources.put({ id: `ks-${n}`, tenantId: t, orgId: t, provider: 'gdrive', externalFolderId: 'f', collectionId: 'k', connectionId: 'conn-none', cadence: 'daily', status: 'active', createdBy: who, createdAt: NOW, updatedAt: NOW });
    }

    const exported = sections(await exportSubject(T, 'alice'));
    expect(exported.dashboardNote?.length, 'dashboard note exported').toBe(1);
    expect(exported.comments?.length, 'comment exported').toBe(1);
    expect(exported.marketplaceReviews?.length, 'review exported').toBe(1);
    expect(exported.reviewableProposals?.length, 'proposal exported').toBe(1);
    expect(exported.tutorialProgress?.length, 'tutorial progress exported').toBe(1);
    expect(exported.walkthroughProgress?.length, 'walkthrough progress exported').toBe(1);
    expect(exported.knowledgeSyncSources?.length, 'sync source exported').toBe(1);
    expect(JSON.stringify(exported)).not.toContain('user:bob');

    await eraseSubject(T, 'alice');

    expect(await getNote(T, 'user:alice'), 'dashboard note deleted').toBeNull();
    expect(await comments.get(`c-${T}-user:alice`), 'comment deleted').toBeNull();
    const review = (await reviews.get(`r-${T}-user:alice`))!;
    expect(review.authorId).toBe('erased:subject');
    expect(review.body).toBeUndefined();
    expect(((await proposals.get(`${T}::p-${T}-user:alice`))!.owner as Row).principal).toBe('erased:subject');
    expect(await tutorials.get(`${T}:user:alice:tut1`), 'tutorial progress deleted').toBeNull();
    expect(await walks.get(`${T}:user:alice:wt1`), 'walkthrough progress deleted').toBeNull();
    expect((await sources.get(`${T}:ks-${T}-user:alice`))!.createdBy).not.toBe('user:alice');

    // bob, and alice in the other tenant, are untouched
    for (const [t, who] of [[T, 'user:bob'], [T2, 'user:alice']] as const) {
      const n = `${t}-${who}`;
      expect(await getNote(t, who)).not.toBeNull();
      expect(await comments.get(`c-${n}`)).not.toBeNull();
      expect((await reviews.get(`r-${n}`))!.authorId).toBe(who);
      expect(((await proposals.get(`${t}::p-${n}`))!.owner as Row).principal).toBe(who);
      expect(await tutorials.get(`${t}:${who}:tut1`)).not.toBeNull();
      expect(await walks.get(`${t}:${who}:wt1`)).not.toBeNull();
      expect((await sources.get(`${t}:ks-${n}`))!.createdBy).toBe(who);
    }
  });
});

describe('CAT-11 (2) — org records re-attribute the actor; personal prefs are deleted', () => {
  const stores = {
    board: handle('advisory:board', (r) => `${s(r, 'tenantId')}:${s(r, 'boardId')}`),
    policy: handle('agent-deployment-policies', (r) => `${s(r, 'tenant')}::${s(r, 'agentId')}`, (r) => s(r, 'tenant')),
    mesh: handle('cad:mesh', (r) => s(r, 'meshId'), byTenant),
    rules: handle('capability-firewall:rules', (r) => s(r, 'tenantId')),
    collection: handle('discovery:collection', (r) => s(r, 'collectionId'), byTenant),
    merch: handle('discovery:merch-rule', (r) => s(r, 'ruleId'), byTenant),
    funnel: handle('funnels:funnel', (r) => s(r, 'funnelId'), byTenant),
    seo: handle('publishing:seo', (r) => `${s(r, 'tenantId')}:${s(r, 'orgId')}:${s(r, 'pageId')}`),
    placement: handle('reco:placement', (r) => s(r, 'placementId'), byTenant),
    form: handle('forms:def', (r) => s(r, 'formId'), byTenant),
    vendor: handle('production:vendor', (r) => s(r, 'vendorId'), byTenant),
    plan: handle('production:plan', (r) => s(r, 'planId'), byTenant),
    prefs: handle('notifications:prefs', (r) => `${s(r, 'tenantId')}:${s(r, 'userId')}`),
  };
  /** [store, id of the seeded row, actor field] for one (tenant, person). */
  const seed = async (t: string, who: string): Promise<[DurableCollection<Row>, string, string][]> => {
    const n = `${t}-${who}`;
    await stores.board.put({ tenantId: t, boardId: `b-${n}`, name: 'Board', handle: 'board', visibility: 'shared', personaKind: 'living', livingPersonaAck: true, livingPersonaAckBy: who, createdBy: who, createdAt: NOW, updatedAt: NOW });
    await stores.policy.put({ tenant: t, agentId: `a-${n}`, revision: 3, updatedBy: who, updatedAt: NOW });
    await stores.mesh.put({ meshId: `m-${n}`, tenantId: t, name: 'part', serveToken: 'tok', storageRef: 'ref', createdBy: who, createdAt: NOW });
    await stores.collection.put({ collectionId: `col-${n}`, tenantId: t, orgId: t, name: 'C', createdBy: who, createdAt: NOW, updatedAt: NOW });
    await stores.merch.put({ ruleId: `mr-${n}`, tenantId: t, orgId: t, name: 'R', createdBy: who, createdAt: NOW, updatedAt: NOW });
    await stores.funnel.put({ funnelId: `f-${n}`, tenantId: t, orgId: t, name: 'F', slug: 'f', status: 'draft', createdBy: who, createdAt: NOW, updatedAt: NOW });
    await stores.seo.put({ tenantId: t, orgId: t, pageId: `pg-${n}`, noindex: false, updatedBy: who, updatedAt: NOW });
    await stores.placement.put({ placementId: `pl-${n}`, tenantId: t, orgId: t, slot: 'home', createdBy: who, createdAt: NOW, updatedAt: NOW });
    await stores.form.put({ formId: `fm-${n}`, tenantId: t, orgId: t, title: 'Form', status: 'published', fields: [], createdBy: who, createdAt: NOW, updatedAt: NOW });
    await stores.vendor.put({ vendorId: `v-${n}`, tenantId: t, orgId: t, name: 'V', type: 'studio', createdBy: who, createdAt: NOW, updatedAt: NOW });
    await stores.plan.put({ planId: `pn-${n}`, tenantId: t, orgId: t, status: 'draft', updatedBy: who, updatedAt: NOW });
    return [
      [stores.board, `${t}:b-${n}`, 'createdBy'], [stores.board, `${t}:b-${n}`, 'livingPersonaAckBy'],
      [stores.policy, `${t}::a-${n}`, 'updatedBy'], [stores.mesh, `m-${n}`, 'createdBy'],
      [stores.collection, `col-${n}`, 'createdBy'], [stores.merch, `mr-${n}`, 'createdBy'],
      [stores.funnel, `f-${n}`, 'createdBy'], [stores.seo, `${t}:${t}:pg-${n}`, 'updatedBy'],
      [stores.placement, `pl-${n}`, 'createdBy'], [stores.form, `fm-${n}`, 'createdBy'],
      [stores.vendor, `v-${n}`, 'createdBy'], [stores.plan, `pn-${n}`, 'updatedBy'],
    ];
  };

  it('re-attributes alice on every org store, keeps the rows, and leaves bob and the other tenant alone', async () => {
    const alice = await seed(T, 'user:alice');
    const bob = await seed(T, 'user:bob');
    const elsewhere = await seed(T2, 'user:alice');
    // the firewall store holds ONE row per tenant
    await stores.rules.put({ tenantId: T, rules: [], updatedBy: 'user:alice', updatedAt: NOW });
    await stores.rules.put({ tenantId: T2, rules: [], updatedBy: 'user:alice', updatedAt: NOW });
    for (const [t, who] of [[T, 'user:alice'], [T, 'user:bob'], [T2, 'user:alice']] as const) {
      await stores.prefs.put({ tenantId: t, userId: who, globalMute: false, types: [], quietHours: { enabled: true, timezone: 'Europe/Paris' }, version: 1, updatedAt: NOW });
    }

    const exported = sections(await exportSubject(T, 'user:alice'));
    for (const k of ['advisoryBoards', 'agentDeploymentPolicies', 'cadMeshes', 'capabilityFirewallRules', 'discoveryCollections', 'discoveryMerchRules', 'funnels', 'pageSeo', 'recoPlacements', 'formDefinitions', 'productionVendors', 'productionPlans', 'notificationPreferences']) {
      expect(exported[k]?.length, `${k} exported`).toBe(1);
    }
    expect(JSON.stringify(exported)).not.toContain('user:bob');
    expect(JSON.stringify(exported.cadMeshes)).not.toContain('tok'); // a capability, not the person's data

    await eraseSubject(T, 'user:alice');

    for (const [store, id, field] of alice) {
      const row = await store.get(id);
      expect(row, `${id} kept`).not.toBeNull();
      expect(row![field], `${id}.${field}`).toBe(ERASED_USER_REF);
    }
    expect((await stores.rules.get(T))!.updatedBy).toBe(ERASED_USER_REF);
    expect((await stores.board.get(`${T}:b-${T}-user:alice`))!.livingPersonaAck, 'the acknowledgement itself is kept').toBe(true);
    expect((await stores.policy.get(`${T}::a-${T}-user:alice`))!.revision, 'not an edit: revision unchanged').toBe(3);
    expect(await stores.prefs.get(`${T}:user:alice`), 'notification prefs deleted').toBeNull();

    for (const [store, id, field] of [...bob, ...elsewhere]) {
      expect((await store.get(id))![field], `${id}.${field} untouched`).toMatch(/^user:(alice|bob)$/);
    }
    expect((await stores.rules.get(T2))!.updatedBy).toBe('user:alice');
    expect(await stores.prefs.get(`${T}:user:bob`)).not.toBeNull();
    expect(await stores.prefs.get(`${T2}:user:alice`)).not.toBeNull();
  });
});

describe('CAT-11 (3) — free text that mentions the subject is erased', () => {
  const EMAIL = 'alice@example.com';
  const ledgers = handle('intent-ledger:ledgers', (r) => `${s(r, 'tenantId')}:${s(r, 'conversationId')}`);
  const prompts = handle('prompts:entry', (r) => `${s(r, 'tenantId')}:${s(r, 'orgId')}:${s(r, 'entryId')}`, byTenant);
  const bodies = handle('prompts:entry-version', (r) => `${s(r, 'tenantId')}:${s(r, 'orgId')}:${s(r, 'entryId')}:${s(r, 'version')}`, byTenant);
  const projects = handle('projects:project', (r) => s(r, 'id'), byTenant);
  const lists = handle('priority-matrix:list', (r) => `${s(r, 'tenantId')}::${s(r, 'id')}`);
  const intakes = handle('priority:intake', (r) => `${s(r, 'listId')}::${s(r, 'cardId')}`);
  const videos = handle('creative-video:job', (r) => s(r, 'jobId'), byTenant);
  const accounts = handle('csm:account', (r) => s(r, 'accountId'), byTenant);
  const handoffs = handle('structured-handoffs:approval-handoffs', (r) => s(r, 'key'), byTenant);
  const episodes = handle('podcast-episode', (r) => `${s(r, 'tenantId')}:${s(r, 'id')}`);
  const vendors = handle('production:vendor', (r) => s(r, 'vendorId'), byTenant);
  const note = (intent: string): Row => ({ v: 1, intent, decisions: [], openQuestions: [], tried: [] });

  it('blanks text naming alice by email, keeps the rows, and leaves text naming bob alone', async () => {
    const seed = async (t: string, tag: string, text: string, email: string): Promise<void> => {
      await ledgers.put({ tenantId: t, conversationId: `cv-${tag}`, ledgerId: `l-${tag}`, goal: text, status: 'approved', revision: 1, allowedTools: [], forbiddenTools: [], approvalTools: [], successCriteria: [] });
      await prompts.put({ tenantId: t, orgId: t, entryId: `e-${tag}`, name: 'P', tags: [], bodyVersion: 'v1', visibility: 'org', createdBy: 'user:carol', updatedBy: 'user:carol', createdAt: NOW, updatedAt: NOW, revision: 1 });
      await bodies.put({ tenantId: t, orgId: t, entryId: `e-${tag}`, version: 'v1', kind: 'chat', text, createdAt: NOW });
      await projects.put({ id: `pj-${tag}`, tenantId: t, orgId: t, name: 'Proj', workflows: [], members: [], charter: { goal: text, objectives: [text, 'ship it'] }, createdAt: NOW, updatedAt: NOW });
      await lists.put({ id: `ls-${tag}`, tenantId: t, orgId: t, name: 'L', createdBy: 'user:carol', createdAt: NOW, updatedAt: NOW });
      await intakes.put({ listId: `ls-${tag}`, cardId: 'k1', requester: `Requester <${email}>`, notes: text, updatedBy: 'user:carol', updatedAt: NOW });
      await videos.put({ jobId: `vj-${tag}`, tenantId: t, orgId: t, kind: 'text-to-video', status: 'succeeded', requestHash: `h-${tag}`, createdBy: 'user:carol', promptSnippet: text, createdAt: NOW, updatedAt: NOW });
      await accounts.put({ accountId: `ac-${tag}`, tenantId: t, name: 'Acme', owner: `Owner (${email})`, createdAt: NOW, updatedAt: NOW });
      await handoffs.put({ key: `${t}:rv-${tag}`, tenantId: t, reviewId: `rv-${tag}`, to: 'user:dave', by: 'user:carol', at: NOW, note: note(text) });
      await episodes.put({ id: `ep-${tag}`, tenantId: t, orgId: t, notebookId: 'nb', episodeProfileId: 'pf', title: 'Ep', clips: [], briefing: text, createdAt: NOW, updatedAt: NOW });
      await vendors.put({ vendorId: `vd-${tag}`, tenantId: t, orgId: t, name: 'V', type: 'studio', contactEmail: email.toUpperCase(), notes: `contact ${email}`, createdBy: 'user:carol', createdAt: NOW, updatedAt: NOW });
    };
    await seed(T, 'alice', `interview ${EMAIL} about the launch`, EMAIL);
    await seed(T, 'bob', 'interview bob@example.com about the launch', 'bob@example.com');
    await seed(T2, 'alice2', `interview ${EMAIL} about the launch`, EMAIL);

    const exported = sections(await exportSubject(T, EMAIL));
    for (const k of ['intentLedgerGoalMentions', 'promptBodyMentions', 'projectCharterMentions', 'priorityIntakes', 'creativeVideoJobs', 'csmAccountsOwned', 'approvalHandoffNoteMentions', 'podcastTextMentions', 'productionVendors']) {
      expect(exported[k]?.length, `${k} exported`).toBe(1);
    }
    expect(JSON.stringify(exported)).not.toContain('bob@example.com');

    await eraseSubject(T, EMAIL);

    expect((await ledgers.get(`${T}:cv-alice`))!.goal).toBe(ERASED);
    expect((await bodies.get(`${T}:${T}:e-alice:v1`))!.text).toBe(ERASED);
    const charter = (await projects.get('pj-alice'))!.charter as Row;
    expect(charter.goal).toBe(ERASED);
    expect(charter.objectives).toEqual([ERASED, 'ship it']);
    const intake = (await intakes.get('ls-alice::k1'))!;
    expect(intake.requester).toBeUndefined();
    expect(intake.notes).toBe(ERASED);
    expect((await videos.get('vj-alice'))!.promptSnippet).toBe(ERASED);
    expect((await accounts.get('ac-alice'))!.owner).toBe('[erased]');
    expect(((await handoffs.get(`${T}:rv-alice`))!.note as Row).intent).toBe(ERASED);
    expect((await episodes.get(`${T}:ep-alice`))!.briefing).toBe(ERASED);
    const vendor = (await vendors.get('vd-alice'))!;
    expect(vendor.contactEmail, 'case-folded match').toBeUndefined();
    expect(vendor.notes).toBe(ERASED);
    expect(vendor.name, 'the vendor is kept').toBe('V');

    for (const tag of ['bob', 'alice2']) {
      const t = tag === 'bob' ? T : T2;
      expect((await ledgers.get(`${t}:cv-${tag}`))!.goal).not.toBe(ERASED);
      expect((await bodies.get(`${t}:${t}:e-${tag}:v1`))!.text).not.toBe(ERASED);
      expect(((await projects.get(`pj-${tag}`))!.charter as Row).goal).not.toBe(ERASED);
      expect((await intakes.get(`ls-${tag}::k1`))!.notes).not.toBe(ERASED);
      expect((await videos.get(`vj-${tag}`))!.promptSnippet).not.toBe(ERASED);
      expect((await accounts.get(`ac-${tag}`))!.owner).not.toBe('[erased]');
      expect(((await handoffs.get(`${t}:rv-${tag}`))!.note as Row).intent).not.toBe(ERASED);
      expect((await episodes.get(`${t}:ep-${tag}`))!.briefing).not.toBe(ERASED);
      expect((await vendors.get(`vd-${tag}`))!.contactEmail).toBeDefined();
    }
  });

  it('a vendor note naming a longer address that contains alice\'s is kept (token boundary)', async () => {
    await vendors.put({ vendorId: 'vd-jim', tenantId: T, orgId: T, name: 'J', type: 'studio', contactEmail: EMAIL, notes: `backup contact jim${EMAIL}`, createdBy: 'user:carol', createdAt: NOW, updatedAt: NOW });
    await eraseSubject(T, EMAIL);
    const v = (await vendors.get('vd-jim'))!;
    expect(v.contactEmail, 'her own address is removed').toBeUndefined();
    expect(v.notes, 'jimalice@example.com is someone else').toBe(`backup contact jim${EMAIL}`);
  });
});

describe('CAT-11 — host-global stores', () => {
  it('an abandoned Copilot OAuth handshake ages out after one day', () => {
    const reg = __listKvAgeOutForTest().find((r) => r.id === 'byok:copilot-oauth-pending');
    expect(reg, 'registered on the age-out lane').toBeDefined();
    expect(reg!.prefix).toBe('hostext:byok:copilot-oauth-pending:');
    expect(reg!.ttlDays).toBe(1);
    expect(reg!.timestampField).toBe('createdAt');
  });

  it('a break-glass burn marker keeps the token burned and drops the client IP after 90 days', async () => {
    const now = Date.parse('2026-11-28T00:00:00.000Z');
    await _putBreakGlassBurnForTest({ hashKey: 'old', usedAt: new Date(now - 91 * 86_400_000).toISOString(), ip: '203.0.113.7' });
    await _putBreakGlassBurnForTest({ hashKey: 'recent', usedAt: new Date(now - 5 * 86_400_000).toISOString(), ip: '198.51.100.2' });
    const out = await sweepBreakGlassBurnIps(now);
    expect(out).toEqual({ deleted: 1, failed: 0 });
    const burns = new Map((await _listBreakGlassBurnsForTest()).map((b) => [b.hashKey, b]));
    expect(burns.get('old'), 'the marker stays: deleting it would re-arm the token').toBeDefined();
    expect(burns.get('old')!.ip).toBeUndefined();
    expect(burns.get('old')!.ipDroppedAt).toBeDefined();
    expect(burns.get('recent')!.ip, 'inside the incident window').toBe('198.51.100.2');
    expect(await sweepBreakGlassBurnIps(now), 'idempotent').toEqual({ deleted: 0, failed: 0 });
  });
});
