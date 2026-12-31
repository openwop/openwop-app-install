/**
 * ADR 1188 P2 / REF-2b — EDGE COVERAGE, part 2 of the evidence bar (correction
 * 2026-12-03, user direction).
 *
 * WHY THIS EXISTS. Compare mode on a running install only sees the deletes
 * people happen to make. This test makes the delete on purpose: for each of the
 * ten collections the eight bespoke seams delete, it creates a real target, one
 * real row on EVERY inbound reference that is not `keep` (through the source
 * store's own create path), a decoy row in another tenant holding the same id,
 * runs the REAL bespoke delete, and then asks the engine (`compareDelete`, the
 * same call the seam's background compare makes) what is left. A reference the
 * bespoke path forgets reads `missed` here, in CI, before any tenant has a row
 * on it.
 *
 * What a verdict per edge means:
 *   clean            the bespoke path left nothing, and the orphan scan could
 *                    resolve the id before the delete (`verified`)
 *   unverified       nothing left, but the scan could not resolve the id through
 *                    the target's declared key, so the engine cannot say clean
 *   missed           the bespoke path left a row pointing at the deleted id
 *   not-seeded       the real row does not hold the id in the DECLARED field
 *                    (the declaration and the store disagree)
 *   refused          (`refuse` edges) the bespoke delete refused while the row existed
 *   deleted-through  (`refuse` edges) the bespoke delete went through
 *
 * `EXPECTED` pins what each seam shows TODAY, including what is wrong; every
 * verdict that is not `clean` / `refused` carries its reason in `NOT_CLEAN`. A
 * seam is edge-covered only when every edge is `clean` or `refused` and the
 * compare is complete; `REF2B_EDGE_COVERED` (src) must equal that list, so
 * `ref2bReadiness` on a running install carries this test's result for its build.
 *
 * Red when: a declared inbound reference of a seam collection has no fixture
 * (the ratchet: a new reference cannot ship unexercised); a fixture stops
 * producing a row the engine can see; a bespoke delete starts leaving a row it
 * removed before; an edge improves without its pin being updated;
 * `REF2B_EDGE_COVERED` claims a seam this test does not show covered; the engine
 * counts another tenant's row; a missed row is not an orphan to the scan (the
 * census premise).
 *
 * Seeding: through each source store's exported create / put function, with two
 * exceptions written as raw rows because nothing typed is exported for them
 * (each marked where it is written; and the `refuse` references to
 * `access-orgs`, whose guard counts raw rows by `orgId`).
 *
 * Decoys: each edge's fixture is ALSO run for a second tenant with the SAME
 * target id, through the same store API, before the real tenant's rows are
 * written, so the decoy is a well-formed row with its id and index marker. After
 * the delete each decoy is `survived`, `deleted` (the bespoke path removed
 * another tenant's row) or `none` (the store could not hold one: its create path
 * checks the target exists in the caller's tenant, or its key has no tenant in
 * it). `DECOYS` pins which, and `NO_DECOY_SEED` lists the stores where a second
 * tenant's write would land on the first tenant's row. A raw decoy is never
 * written: the first indexed read of a store backfills a marker for every row
 * and throws on a row with no id (MEASURED on this test's first run: `NOT NULL
 * constraint failed: host_ext_kv.v` in `ensureTenantIndex`; the seams swallowed
 * it and seven handlers silently did nothing).
 *
 * ADR 1235 A2 (EVB-3) — what the engine would NOT do. Two more checks per seam:
 *  - `keep` edges: one row on every `keep` reference, written raw and generic
 *    (with an id and its index marker, like the `refuse` rows), recorded after
 *    the delete as `kept`, `changed-by-bespoke` or `deleted-by-bespoke`. The
 *    engine never touches a `keep` row, so anything but `kept` is a behaviour
 *    change. Raw rows hold only the declared field: a bespoke path that finds
 *    such rows by some other key does not see them, which the next check covers.
 *  - the whole-store effect diff: every `hostext:` row in the store, before and
 *    after the delete. A row deleted, changed or ADDED must be the target, or a
 *    row on a non-`keep` edge the engine's plan names (the rows `pointing`
 *    found), or a decoy already pinned in `DECOYS`, or this tenant's row in a
 *    `DERIVED` namespace (counters, index markers; a host-wide change token may
 *    change but never go away). Anything else is `outside`, named by its
 *    namespace (never its id), pinned in `OUTSIDE_PLAN` with its reason. It
 *    does not read the catalog, so within the feature store (`hostext:` rows)
 *    it sees what the catalog forgot. It does not see other kv prefixes, or a
 *    table that exists only on Postgres.
 *  A seam with a non-`kept` keep edge, an `outside` row, or a deleted decoy must
 *  be in `REF2B_BEHAVIOUR_CHANGE`, and no other seam may.
 *  The SQL half (architect review): every user table of the app's SQLite
 *  database, found by introspection, is snapshotted too, each row attributed to
 *  a tenant (its tenant_id, its parent run or session, or what it names). A
 *  change to this tenant's rows outside the target's own SQL row (TARGET_SQL)
 *  is `sql:<table>`; any change to the decoy tenant's rows is `sql-decoy:<table>`.
 *  New `audit_log` rows are bookkeeping. A canary run per tenant proves the
 *  snapshot sees and attributes both (sabotage: hiding chat_messages from the
 *  snapshot reds chat:conversation).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import { __sqliteHandleOf } from '../src/storage/sqlite/index.js';
import { buildDataCatalog } from '../src/host/dataCatalog.js';
import {
  ORPHAN_SCAN_REPORT_KEY, compactOrphanReport, mergeCleanAt, mergeVerified, referenceTrustKey, scanOrphans, tenantOfRow, valuesAt, referenceApplies, referenceIdsOf,
} from '../src/host/orphanScan.js';
import {
  buildReverseIndex, compareDelete, ref2bReadiness, REF2B_BEHAVIOUR_CHANGE, REF2B_EDGE_COVERED, REF2B_SEAM_COLLECTIONS, type InboundReference,
} from '../src/host/deleteEngine.js';
import { createOrg, deleteOrg, getOrg } from '../src/host/accessControlService.js';
import { saveDesignPolicy } from '../src/host/designPolicy.js';
import { saveSiteLookDraft } from '../src/host/siteBrand.js';
import { bumpSiteContent } from '../src/host/siteState.js';
import { components, componentVersions } from '../src/features/cms/componentStore.js';
import { proposals } from '../src/features/cms/proposalStore.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { AI_CRAWLERS, flushAiCrawlerHits, noteAiCrawlerHit } from '../src/host/traffic/aiCrawlers.js';
import { keepSimulatedVisit } from '../src/features/cms/simulatedVisitStore.js';
import { frozenItems, releases, releaseTimers } from '../src/features/cms/releaseStore.js';
import { configureKmsClient, createLocalAesKmsClient } from '../src/byok/kmsEncryption.js';
import { createContact, deleteContact, getContactKeyClaim } from '../src/features/crm/contactsService.js';
import { createActivity } from '../src/features/crm/entities/activities.js';
import { createTask, makeLinkValidators } from '../src/features/crm/entities/tasks.js';
import { createForm, recordSubmission, patchSubmission } from '../src/features/forms/formsService.js';
import { createCompany, deleteCompany } from '../src/features/crm/entities/companies.js';
import { createAccount } from '../src/features/csm/accountsService.js';
import { createDeal, deleteDeal } from '../src/features/crm/entities/deals.js';
import { jobDigests } from '../src/features/job-search/domain/digest.js';
import { putDraft } from '../src/features/job-search/lifecycle/drafts.js';
import { scheduleFollowUp } from '../src/features/job-search/lifecycle/followUps.js';
import { createProduct, deleteProduct } from '../src/features/commerce/commerceService.js';
import { createCollection, createMerchRule } from '../src/features/discovery/discoveryService.js';
import { createPromotion } from '../src/features/promotions/promotionsService.js';
import { createSecretConnection, revokeConnection } from '../src/features/connections/connectionsService.js';
import {
  approveSender, markChannelConversation, putChannelSettings, putThread, recordPendingSender, threadKeyOf,
} from '../src/features/channel-ingress/stores.js';
import { __setInboundSessionForTest } from '../src/features/connections/inboundWebhooks.js';
import { pairConnection } from '../src/features/connections/messagingOutbound.js';
import { setSmsSender } from '../src/features/crm/smsSenders.js';
import { recordInboundMessage } from '../src/features/whatsapp/whatsappService.js';
import { createRosterEntry } from '../src/host/rosterService.js';
import { deleteRosterMemberCascade } from '../src/host/rosterCascade.js';
import { createBoard } from '../src/features/advisory-board/service.js';
import { createProject, getProject, updateProject } from '../src/features/projects/projectsService.js';
import { createBoard as createKanbanBoard, createCard } from '../src/host/kanbanService.js';
import { upsertAgentProfile } from '../src/host/agentProfileService.js';
import { upsertAgentToolAllowlistOverride } from '../src/host/agentToolAllowlistService.js';
import { setAgentPinned } from '../src/features/profiles/profilesService.js';
import { registerJob } from '../src/host/schedulingService.js';
import { ensureConversationMeta } from '../src/host/conversationStore.js';
import { deleteConversationCompletely } from '../src/host/conversationCascade.js';
import { claimExchange } from '../src/host/conversationExchangeIdem.js';
import { setMessageFeedback } from '../src/host/messageFeedbackStore.js';
import { addReaction } from '../src/host/messageReactionsStore.js';
import { setReadMarker } from '../src/host/conversationReadState.js';
import { recordToolSummary } from '../src/host/chatToolSummaries.js';
import { createComment } from '../src/features/comments/commentsService.js';
import { recordToolApprovalRequested } from '../src/host/conversationTools/approvalLedger.js';
import { saveLedger, newLedgerId } from '../src/host/intentLedger/store.js';
import { registerWorkflowDurable } from '../src/host/workflowsRegistry.js';
import { recordOwnership } from '../src/host/workflowOwnership.js';
import { deleteTenantWorkflow } from '../src/host/tenantWorkflowDelete.js';
import { putWorkflowBudget, recordWorkflowSpend } from '../src/host/workflowBudgets.js';
import { putDebugPin } from '../src/host/workflowDebugPins.js';
import { putEvalSet, putEvalResult, newEvalResultRow } from '../src/host/workflowEvalSets.js';
import { recordRevision } from '../src/host/workflowRevisions.js';
import { __putCampaignRow, deleteCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { savePolicy, openVetoWindow } from '../src/host/autonomyPolicy/index.js';
import { persistRecords } from '../src/features/campaign-connectors/performanceService.js';
import { createCap } from '../src/features/campaign-intel/spendCaps.js';
import { createVariantSet } from '../src/features/campaign-orchestration/variants/variantSetService.js';
import { createTeam, createMember, createGroup, createCustomRole, deactivateMember } from '../src/host/accessControlService.js';
import { createInvitation } from '../src/features/orgs/invitationsService.js';
import type { WorkflowDefinition } from '../src/executor/types.js';

interface Ctx {
  storage: Storage;
  tenant: string;
  /** A real org of `tenant`. */
  org: string;
  /** The target's id (the id the seam reports to `afterEntityDeleted`). */
  id: string;
}

interface Seam {
  /** Create the real target; returns its id. */
  create: (c: Omit<Ctx, 'id'>) => Promise<string>;
  /** The REAL bespoke delete path. */
  delete: (c: Ctx) => Promise<void>;
  /** One real row per inbound `cascade` / `unlink` reference, keyed `source.field`.
   *  Several keys may share one seed (`sameRowAs`). */
  edges: Record<string, ((c: Ctx) => Promise<void>) | { sameRowAs: string }>;
}

const put = (s: Storage, ns: string, key: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${key}`, JSON.stringify(row));
const must = (ok: unknown, what: string): void => { if (!ok) throw new Error(`fixture did not write: ${what}`); };
const iso = (): string => new Date().toISOString();

const USER = 'user:ref2b';
/** A tenant-indexed collection's marker, for the few rows written raw. */
const mark = (s: Storage, ns: string, tenant: string, id: string): Promise<void> => s.kvSet(`hostextidx:${ns}:${tenant}:${id}`, id);

const campaigns = new Map<string, MarketingCampaign>();
const campaignOf = (c: Ctx): MarketingCampaign => {
  const hit = campaigns.get(c.id);
  if (!hit) throw new Error('campaign fixture missing');
  return hit;
};
const workflowDef = (workflowId: string): WorkflowDefinition => ({ workflowId, nodes: [{ nodeId: 'n1', typeId: 'core.flow.noop@1.0.0' }], edges: [] });

const siteRow = (c: Ctx) => ({ tenantId: c.tenant, orgId: c.id, createdBy: USER, updatedBy: USER, createdAt: iso(), updatedAt: iso() });

/** Issue 7217 — a project and a card that link the CRM record being deleted. The project
 *  links a second record too: a list with other entries must still be scanned and unlinked. */
const crmLinkEdges = (kind: 'contact' | 'company' | 'deal'): Seam['edges'] => ({
  'projects:project.related.id': async (c) => {
    const p = await createProject(c.tenant, c.org, { name: `Ref ${kind} project` }, USER);
    const other = { kind: kind === 'company' ? 'contact' : 'company', id: 'ref2b-other' };
    await updateProject(c.tenant, p.id, { related: [other, { kind, id: c.id }] }, { canLink: async () => true });
    must((await getProject(c.tenant, p.id))?.related?.length === 2, 'project links');
  },
  'kanban:card.crmRef.id': async (c) => {
    const board = await createKanbanBoard({ tenantId: c.tenant, name: `Ref ${kind} board` });
    await createCard({ boardId: board.id, columnId: board.columns[0]!.id, title: 'Ref card', crmRef: { kind, id: c.id } });
  },
});

const SEAMS: Record<string, Seam> = {
  'crm:contact': {
    create: async (c) => (await createContact({ tenantId: c.tenant, name: 'Ref Contact', email: `ref2b-${c.tenant}@example.com`, contactId: `crm:ref2b-${c.tenant}` })).contactId,
    delete: async (c) => { must(await deleteContact(c.id), 'deleteContact'); },
    edges: {
      ...crmLinkEdges('contact'),
      // Raw: the only writer takes a whole Order (`captureSavedPmFromPaidIntent`).
      'commerce:saved-pm.contactId': async (c) => {
        const id = `${c.tenant}:${c.org}:order:ord-ref2b`;
        await mark(c.storage, 'commerce:saved-pm', c.tenant, id);
        await put(c.storage, 'commerce:saved-pm', id, { id, tenantId: c.tenant, orgId: c.org, contactId: c.id, sourceOrderId: 'ord-ref2b', stripeCustomerId: 'cus_ref2b', paymentMethodId: 'pm_ref2b', consentAt: iso() });
      },
      'crm:activity.contactId': async (c) => { await createActivity({ tenantId: c.tenant, orgId: c.org, kind: 'note', body: 'n', contactId: c.id, createdBy: USER, validators: makeLinkValidators(c.tenant, c.org) }); },
      // Written by `createContact` itself (its identifier index, ADR 0263). ADR 1222 D9.
      'cdp:contact-ident.contactId': async (c) => {
        must((await c.storage.kvList('hostext:cdp:contact-ident:')).some((r) => r.value.includes(`"${c.id}"`) && r.value.includes(c.tenant)), 'contact identifier index');
      },
      // Written by `createContact` itself (the primary-email claim).
      'crm:contactkeyclaim.contactId': async (c) => { must(await getContactKeyClaim(c.tenant, `ref2b-${c.tenant}@example.com`), 'contact key claim'); },
      'crm:task.contactId': async (c) => { await createTask({ tenantId: c.tenant, orgId: c.org, title: 't', contactId: c.id, createdBy: USER, validators: makeLinkValidators(c.tenant, c.org) }); },
      'forms:submission.contactId': async (c) => {
        const form = await createForm({ tenantId: c.tenant, orgId: c.org, title: 'f', fields: [], createdBy: USER });
        const sub = await recordSubmission(form, {}, {});
        must(await patchSubmission(sub.submissionId, (cur) => ({ ...cur, contactId: c.id })), 'forms submission');
      },
    },
  },
  'crm:company': {
    create: async (c) => (await createCompany({ tenantId: c.tenant, orgId: c.org, name: 'Ref Co', createdBy: USER, companyId: `cmp:ref2b-${c.tenant}` })).companyId,
    delete: async (c) => { must(await deleteCompany(c.tenant, c.org, c.id), 'deleteCompany'); },
    edges: {
      ...crmLinkEdges('company'),
      'csm:account.crmRef.companyId': async (c) => { await createAccount({ tenantId: c.tenant, name: 'Acct', crmRef: { orgId: c.org, companyId: c.id } }); },
      // ADR 1222 D9 — the `tasks-crm-unlink` / `activities-crm-unlink` company halves.
      'crm:activity.companyId': async (c) => { await createActivity({ tenantId: c.tenant, orgId: c.org, kind: 'note', body: 'n', companyId: c.id, createdBy: USER, validators: makeLinkValidators(c.tenant, c.org) }); },
      'crm:task.companyId': async (c) => { await createTask({ tenantId: c.tenant, orgId: c.org, title: 't', companyId: c.id, createdBy: USER, validators: makeLinkValidators(c.tenant, c.org) }); },
    },
  },
  'crm:deal': {
    create: async (c) => (await createDeal({ tenantId: c.tenant, orgId: c.org, title: 'Ref Deal', createdBy: USER, validateCompany: async () => true, validateContact: async () => true, dealId: `deal:ref2b-${c.tenant}` })).dealId,
    delete: async (c) => { must(await deleteDeal(c.tenant, c.org, c.id), 'deleteDeal'); },
    edges: {
      ...crmLinkEdges('deal'),
      'job-search:digest.dealId': async (c) => {
        await jobDigests.put({
          dealId: c.id, tenantId: c.tenant, version: 1, title: 'T', companyName: 'C', location: null, remote: null, skills: [], requirements: [], responsibilities: [],
          descriptionExcerpt: '', employmentType: 'unknown', sponsorship: 'silent', citizenshipRequirementQuote: null, clearanceRequirementQuote: null, sponsorshipQuote: null,
          salaryMin: null, salaryMax: null, currency: null, sourceUrl: null, capturedAt: iso(),
        });
      },
      'job-search:draft.dealId': async (c) => { await putDraft({ tenantId: c.tenant, dealId: c.id, kind: 'prep-sheet', subjectId: USER, body: 'b', now: Date.now() }); },
      'job-search:followup.dealId': async (c) => { await scheduleFollowUp({ tenantId: c.tenant, dealId: c.id, subjectId: USER, stage: 'applied', now: Date.now(), isReplay: false }); },
    },
  },
  'commerce:product': {
    create: async (c) => (await createProduct({ tenantId: c.tenant, orgId: c.org, createdBy: USER, type: 'physical', name: 'Ref Product', price: 10 })).productId,
    delete: async (c) => { must(await deleteProduct(c.tenant, c.org, c.id), 'deleteProduct'); },
    edges: {
      'discovery:collection.productIds': async (c) => { await createCollection({ tenantId: c.tenant, orgId: c.org, createdBy: USER, name: 'ref2b', type: 'manual', productIds: [c.id] }); },
      'discovery:merch-rule.actions.productId': async (c) => { await createMerchRule({ tenantId: c.tenant, orgId: c.org, createdBy: USER, name: 'r', scope: 'all', actions: [{ kind: 'pin', productId: c.id, position: 0 }] }); },
      'promotions:promo.scope.productIds': async (c) => { await createPromotion({ tenantId: c.tenant, orgId: c.org, createdBy: USER, name: 'p', type: 'product_discount', reward: { kind: 'percentage', value: 10 }, scope: { productIds: [c.id] } }); },
    },
  },
  roster: {
    create: async (c) => (await createRosterEntry({ tenantId: c.tenant, persona: 'Ref Target', agentRef: { agentId: 'core.fixture.agent' } })).rosterId,
    delete: async (c) => { await deleteRosterMemberCascade(c.tenant, c.storage, c.id); },
    edges: {
      'advisory:board.advisors': async (c) => { await createBoard(c.tenant, c.org, USER, { name: 'Ref board', advisors: [c.id], moderatorRosterId: c.id }); },
      'advisory:board.moderatorRosterId': { sameRowAs: 'advisory:board.advisors' },
      'agent-profile.profileId': async (c) => { await upsertAgentProfile(c.tenant, c.id, { roleKey: 'fixture', autonomy: { specLevel: 'recommend' } }); },
      'agent-toolallowlist-override.agentId': async (c) => { await upsertAgentToolAllowlistOverride(c.tenant, c.id, { toolAllowlist: [], updatedBy: USER }); },
      'profiles:profile.pinnedAgentIds': async (c) => { await setAgentPinned(c.tenant, `user-ref2b-${c.tenant}`, c.id, true, 'sidebar'); },
      'profiles:profile.pinnedChatAgentIds': async (c) => { await setAgentPinned(c.tenant, `user-ref2b-${c.tenant}`, c.id, true, 'chat'); },
      'scheduler:job.rosterId': async (c) => { must((await registerJob({ jobId: `${c.tenant}:ref2b-job`, tenantId: c.tenant, cronExpr: '0 9 * * *', rosterId: c.id, enabled: false })).ok, 'scheduler job'); },
    },
  },
  'connections:connection': {
    create: async (c) => (await createSecretConnection({ tenantId: c.tenant, provider: 'twilio', kind: 'basic', secret: 'AC:tok', scope: 'workspace' })).connectionId,
    delete: async (c) => { must(await revokeConnection(c.tenant, c.id), 'revokeConnection'); },
    edges: {
      // The lane key is `conn:<connectionId>` (the reference declares `valuePrefix: 'conn:'`).
      'channel-ingress:settings.laneKey': async (c) => { await putChannelSettings({ laneKey: `conn:${c.id}`, tenantId: c.tenant, updatedAt: iso() }); },
      'channel-ingress:sender.laneKey': async (c) => { await approveSender({ tenantId: c.tenant, laneKey: `conn:${c.id}`, senderId: 'sender-a', ownerUserId: USER }); },
      'channel-ingress:pending.laneKey': async (c) => { await recordPendingSender({ tenantId: c.tenant, laneKey: `conn:${c.id}`, senderId: 'sender-b', chatId: 'chat-1' }); },
      'connections:inbound-session.connectionId': async (c) => { await __setInboundSessionForTest(c.id, 'run-ref2b'); },
      'connections:pairing.connectionId': async (c) => { await pairConnection(c.id, 'telegram', 'chat-1'); },
      'crm:sms-sender.connectionId': async (c) => { await setSmsSender({ tenantId: c.tenant, number: '+15005550006', connectionId: c.id, boundBy: USER }); },
      'whatsapp:conversation.connectionId': async (c) => { await recordInboundMessage(c.tenant, c.id, '+15005550007', new Date()); },
    },
  },
  'chat:conversation': {
    create: async (c) => {
      const id = `conv-${c.tenant}`;
      const ts = iso();
      await c.storage.createChatSession({ sessionId: id, tenantId: c.tenant, title: 't', createdAt: ts, updatedAt: ts, messageCount: 0, titleSource: 'given' });
      // The catalog's target row (`hostext:chat:conversation:<tenant>:<id>`) is this sidecar.
      await ensureConversationMeta(c.tenant, id, { type: 'agent', ownerUserId: `user-ref2b-${c.tenant}` });
      return id;
    },
    delete: async (c) => { must(await deleteConversationCompletely(c.storage, c.tenant, c.id), 'deleteConversationCompletely'); },
    edges: {
      'channel-ingress:conversation.conversationId': async (c) => {
        await markChannelConversation(c.tenant, c.id, threadKeyOf('relay:ref2b', `chat-${c.tenant}`, `user-ref2b-${c.tenant}`, 'self'));
      },
      'channel-ingress:thread.conversationId': async (c) => {
        const ts = iso();
        await putThread({
          threadKey: threadKeyOf('relay:ref2b', `chat-${c.tenant}`, `user-ref2b-${c.tenant}`, 'self'), tenantId: c.tenant, lane: { kind: 'relay', relayId: 'ref2b', channel: 'fixture' },
          chatId: `chat-${c.tenant}`, conversationId: c.id, ownerUserId: `user-ref2b-${c.tenant}`, createdAt: ts, updatedAt: ts,
        });
      },
      'chat:exchange-idem.conversationId': async (c) => { await claimExchange(c.tenant, c.id, 'xk-1', Date.now()); },
      'chat:message-feedback.conversationId': async (c) => { await setMessageFeedback({ tenantId: c.tenant, conversationId: c.id, messageId: 'm1', subjectRef: 'user:u1', rating: 'up' }); },
      'chat:message-reactions.conversationId': async (c) => { await addReaction({ tenantId: c.tenant, conversationId: c.id, messageId: 'm1', subjectRef: 'user:u1', emoji: '👍' }); },
      'chat:read-state.conversationId': async (c) => { await setReadMarker(c.tenant, c.id, 'user:u1', iso(), 1); },
      // One call writes the summary row and its per-conversation index row.
      'chat:tool-summary.conversationId': async (c) => {
        must(await recordToolSummary({ tenantId: c.tenant, conversationRunId: `run-${c.tenant}`, callId: 'c1', turnMessageId: 'tm1', toolName: 'openwop:x', summary: 'did a thing', conversationId: c.id }), 'tool summary');
      },
      'chat:tool-summary-conv.conversationId': { sameRowAs: 'chat:tool-summary.conversationId' },
      // A comment on a message of the conversation. Its `resourceId` is
      // `<conversationId>#<messageId>`; ADR 1222 D7 declares it (`resourceType`, `idBefore: '#'`).
      'comments:thread.resourceId': async (c) => {
        const messageId = `msg-${c.id}`;
        await c.storage.appendChatMessage({ messageId, sessionId: c.id, role: 'user', content: JSON.stringify({ role: 'user', content: 'hi' }), meta: null, authorSubject: null, createdAt: iso() });
        const u = `user-ref2b-${c.tenant}`;
        await createComment({ tenantId: c.tenant, orgId: c.org, resourceType: 'chat_message', resourceId: `${c.id}#${messageId}`, body: 'note', authorId: u, caller: { subject: u, preAuthorized: true } });
      },
      'conversation-tools:approval.conversationId': async (c) => { await recordToolApprovalRequested(c.tenant, c.id, 'openwop:fixture.tool'); },
      'intent-ledger:ledgers.conversationId': async (c) => {
        await saveLedger({
          ledgerId: newLedgerId(), tenantId: c.tenant, conversationId: c.id, goal: 'fixture goal', allowed: [], forbidden: [], requireApproval: [], successCriteria: [],
          status: 'draft', proposedBy: 'user', createdAt: iso(),
        });
      },
    },
  },
  'access-orgs': {
    // Its own org: any other fixture's row carrying an orgId would make `deleteOrg` refuse.
    create: async (c) => (await createOrg({ tenantId: c.tenant, createdBy: USER, name: 'REF-2b target org' })).orgId,
    delete: async (c) => { must((await deleteOrg(c.id)).org, 'deleteOrg'); },
    edges: {
      'access-custom-roles.orgId': async (c) => { await createCustomRole({ orgId: c.id, tenantId: c.tenant, name: 'R', scopes: [] }); },
      'access-deactivated-members.orgId': async (c) => {
        const m = await createMember({ orgId: c.id, tenantId: c.tenant, displayName: 'D' });
        must(await deactivateMember(m.memberId), 'deactivateMember');
      },
      'access-groups.orgId': async (c) => { await createGroup({ orgId: c.id, tenantId: c.tenant, name: 'G' }); },
      'access-members.orgId': async (c) => { await createMember({ orgId: c.id, tenantId: c.tenant, displayName: 'M' }); },
      'access-teams.orgId': async (c) => { await createTeam({ orgId: c.id, tenantId: c.tenant, name: 'T' }); },
      'orgs:invite.orgId': async (c) => { await createInvitation({ tenantId: c.tenant, orgId: c.id, email: 'ref2b@example.com', role: 'viewer' }); },
      'cms:component.orgId': async (c) => { await components.put({ componentId: `cmp-${c.tenant}`, ...siteRow(c), name: 'C', version: 1, revision: 1, design: { sections: [], fields: [], looks: [] } as never }); },
      'cms:componentversion.orgId': async (c) => { await componentVersions.put({ versionId: `cmp-${c.tenant}@1`, componentId: `cmp-${c.tenant}`, tenantId: c.tenant, orgId: c.id, version: 1, design: {} as never, publishedBy: USER, publishedAt: iso() }); },
      'cms:designpolicy.orgId': async (c) => { await saveDesignPolicy(c.tenant, c.id, { designersOnly: true, lockStructure: false }, USER); },
      'cms:release.orgId': async (c) => { await releases.put({ releaseId: `rel-${c.tenant}`, ...siteRow(c), name: 'R', version: 1, state: 'live', items: [] }); },
      'cms:releaseitem.orgId': async (c) => { await frozenItems.put({ itemId: `rel-${c.tenant}/p`, releaseId: `rel-${c.tenant}`, tenantId: c.tenant, orgId: c.id, kind: 'page', pageId: 'p', baseVersion: 1, content: { title: 'P', sections: [] }, by: USER, at: iso() }); },
      'cms:releasetimer.orgId': async (c) => { await releaseTimers.put({ releaseId: `rel-${c.tenant}`, tenantId: c.tenant, orgId: c.id, at: iso() }); },
      'cms:simulated-visit.orgId': async (c) => { await keepSimulatedVisit({ visitId: `sim-${c.tenant}`, tenantId: c.tenant, orgId: c.id, pageId: 'p', version: 1, task: 'T', tries: [] }); },
      'traffic:ai-crawler-daily.orgId': async (c) => {
        await saveConfig({ ...getToggleDefault('analytics')!, status: 'on' }, 'test');
        noteAiCrawlerHit({ tenantId: c.tenant, orgId: c.id, crawler: AI_CRAWLERS[0]!, path: '/', ip: '10.0.0.1' });
        await flushAiCrawlerHits({ load: false });
        if ((await getOrg(c.id))?.tenantId === c.tenant) return;
        // Raw for the decoy only: the writer refuses an organisation of another tenant.
        const id = `${c.tenant}::${c.id}::2026-01-01`;
        await mark(c.storage, 'traffic:ai-crawler-daily', c.tenant, id);
        await put(c.storage, 'traffic:ai-crawler-daily', id, { id, tenantId: c.tenant, orgId: c.id, day: '2026-01-01', counts: [{ crawler: AI_CRAWLERS[0]!.id, path: '/', hits: 1, confirmed: 0 }], updatedAt: iso() });
      },
      'cms:proposal.orgId': async (c) => { await proposals.put({ proposalId: `prop-${c.tenant}`, tenantId: c.tenant, orgId: c.id, pageId: 'p', userId: USER, summary: 'S', items: [], createdAt: iso(), expiresAt: iso() }); },
      'site:state.orgId': async (c) => { await bumpSiteContent(c.tenant, c.id, 'page'); },
      'site:brand.orgId': async (c) => {
        // A draft, not a published look: publishing moves `site:state`, whose key is the org id alone.
        await saveSiteLookDraft(c.tenant, c.id, { brandId: null, style: { sectionRule: 'line' }, baseVersion: 0 }, USER);
      },
    },
  },
  wfreg: {
    create: async (c) => {
      const id = `wf-ref2b-${c.tenant}`;
      await registerWorkflowDurable(workflowDef(id));
      await recordOwnership(c.tenant, id, { nodeCount: 1 });
      return id;
    },
    delete: async (c) => {
      const r = await deleteTenantWorkflow(c.storage, c.tenant, c.id);
      must(r.deleted, `deleteTenantWorkflow (${JSON.stringify(r)})`);
    },
    edges: {
      'workflow:budget.workflowId': async (c) => { await putWorkflowBudget(c.tenant, c.id, { dailyUsd: 10, hardCap: false }); },
      'workflow:debug-pin.workflowId': async (c) => { await putDebugPin({ tenantId: c.tenant, workflowId: c.id, nodeId: 'n1', output: { ok: true } }); },
      // Raw: the only writer scores a real terminal run (`scoreOnlineEvalsOnTerminal`).
      'workflow:eval-online.workflowId': async (c) => {
        const id = `${c.tenant}:${encodeURIComponent(c.id)}:es1:2026-01-01`;
        await mark(c.storage, 'workflow:eval-online', c.tenant, id);
        await put(c.storage, 'workflow:eval-online', id, { key: id, tenantId: c.tenant, workflowId: c.id, evalSetId: 'es1', day: '2026-01-01', evaluated: 1, passed: 1, failed: 0, judged: 0, judgeSkipped: 0, sampledOut: 0, failures: [], updatedAt: iso() });
      },
      'workflow:eval-result.workflowId': async (c) => { await putEvalResult(newEvalResultRow({ tenantId: c.tenant, workflowId: c.id, evalSetId: 'es1', resultId: 'r1', revisionHash: 'h', caseIds: [] })); },
      'workflow:eval-set.workflowId': async (c) => {
        const ts = iso();
        await putEvalSet({ key: `${c.tenant}:${encodeURIComponent(c.id)}:es1`, tenantId: c.tenant, workflowId: c.id, evalSetId: 'es1', name: 'fixture', requiredForPromote: false, cases: [], createdAt: ts, updatedAt: ts });
      },
      // Written by `recordOwnership` when the target is created.
      'workflow:ownership.workflowId': async (c) => { must(await c.storage.kvGet(`hostext:workflow:ownership:${c.tenant}:${c.id}`), 'workflow ownership'); },
      'workflow:revision.workflowId': async (c) => { must(await recordRevision(c.tenant, workflowDef(c.id)), 'workflow revision'); },
      'workflow:spend-day.workflowId': async (c) => { await recordWorkflowSpend(c.tenant, c.id, 0.01); },
    },
  },
  'campaign-orchestration:campaign': {
    create: async (c) => {
      const ts = iso();
      const campaign: MarketingCampaign = {
        id: `cmp-ref2b-${c.tenant}`, tenantId: c.tenant, orgId: c.org, briefId: `brief-ref2b-${c.tenant}`, name: 'Fixture', objective: 'x',
        personaIds: [], channels: [], status: 'draft', version: 1, createdBy: USER, createdAt: ts, updatedAt: ts,
      };
      await __putCampaignRow(campaign);
      campaigns.set(campaign.id, campaign);
      return campaign.id;
    },
    delete: async (c) => { must(await deleteCampaign(c.tenant, c.id, USER), 'deleteCampaign'); },
    edges: {
      'autonomy:binding.campaignId': async (c) => { await savePolicy({ tenantId: c.tenant, orgId: c.org, campaignId: c.id, input: { kind: 'preset', preset: 'guarded@1' }, actor: USER, expected: null }); },
      'autonomy:veto.campaignId': async (c) => {
        await openVetoWindow({ tenantId: c.tenant, orgId: c.org, campaignId: c.id, runId: 'run-ref2b', gateKey: 'g1', actionClass: 'ads.launch', ruleId: 'r1', notify: { channels: ['inbox'], digest: 'immediate' }, windowMs: 3_600_000 });
      },
      'campaign-connectors:perf.campaignId': async (c) => {
        await persistRecords(c.tenant, c.org, [{ platform: 'google', campaignName: 'ref2b', adSet: 'a', date: '2026-01-01', spend: 1, impressions: 1, clicks: 1, conversions: null, revenue: null, ctr: 0, cpc: 0, cvr: 0, cpa: 0, roas: 0 }], 'csv', c.id);
      },
      // ADR-1307 D1 — a comment on the campaign itself, and one on a channel of it, which
      // stores `<campaignId>#<channel>`. Raw: `createComment` needs the campaign toggle,
      // which this suite leaves off.
      'comments:thread.resourceId': async (c) => {
        for (const [resourceType, resourceId] of [['campaign-orchestration.campaign', c.id], ['campaign-orchestration.channel', `${c.id}#email`]] as const) {
          const id = `cmt:ref2b-${resourceType}-${c.tenant}`;
          await mark(c.storage, 'comments:thread', c.tenant, id);
          await put(c.storage, 'comments:thread', id, { commentId: id, tenantId: c.tenant, orgId: c.org, resourceType, resourceId, body: 'note', authorId: USER, status: 'open', createdAt: iso(), updatedAt: iso() });
        }
      },
      // Raw: the memo's writer is private to the pacing check.
      'campaign-intel:pacing.campaignId': async (c) => { await put(c.storage, 'campaign-intel:pacing', `${c.tenant}::${c.id}`, { key: `${c.tenant}::${c.id}`, tenantId: c.tenant, campaignId: c.id, band: 'warning', at: iso() }); },
      // Raw: the writer computes a plan from imported history first (`saveBudgetPlan`).
      'campaign-intel:prediction.campaignId': async (c) => {
        const key = `${c.tenant}::${c.org}::p-${c.id}`;
        await put(c.storage, 'campaign-intel:prediction', key, { key, predictionId: `p-${c.id}`, tenantId: c.tenant, orgId: c.org, campaignId: c.id, kind: 'forecast', inputs: { horizonDays: 7 }, result: [], assumptions: [], currency: null, historyFrom: '2026-01-01', historyTo: '2026-01-31', windowStart: '2026-02-01', windowEnd: '2026-02-07', createdBy: USER, createdAt: iso() });
      },
      'campaign-intel:spend-cap.scope.campaignId': async (c) => { await createCap(c.tenant, c.org, { scope: { kind: 'campaign', campaignId: c.id }, limitMinor: 1000, currency: 'USD' }, USER); },
      // Raw: versions are written only by the finalize path (`snapshotCampaign`).
      'campaign-orchestration:campaignversion.campaignId': async (c) => {
        const vid = `${c.tenant}::${c.id}::v1`;
        await put(c.storage, 'campaign-orchestration:campaignversion', vid, { versionId: vid, tenantId: c.tenant, orgId: c.org, campaignId: c.id, version: 1, snapshot: { name: 'Fixture', objective: 'x', personaIds: [], channels: [], status: 'draft' }, actor: USER, at: iso(), seq: 1 });
      },
      // Raw: the writer creates a real project first (`ensureCampaignProject`).
      'campaign-orchestration:project-link.campaignId': async (c) => {
        const id = `${c.tenant}::${c.id}`;
        await mark(c.storage, 'campaign-orchestration:project-link', c.tenant, id);
        await put(c.storage, 'campaign-orchestration:project-link', id, { tenantId: c.tenant, campaignId: c.id, projectId: 'proj-missing', createdAt: iso() });
      },
      // Raw: the writer takes a whole RunRecord (`indexCampaignRun`).
      'campaign-orchestration:run-index.campaignId': async (c) => {
        const startedAt = '2026-01-01T00:00:00.000Z';
        const id = `${c.tenant}::${c.id}::${startedAt}::run-ref2b`;
        await mark(c.storage, 'campaign-orchestration:run-index', c.tenant, id);
        await put(c.storage, 'campaign-orchestration:run-index', id, { tenantId: c.tenant, campaignId: c.id, orgId: c.org, runId: 'run-ref2b', workflowId: 'wf-ref2b', startedAt });
      },
      'campaign-orchestration:variantset.campaignId': async (c) => { await createVariantSet(campaignOf(c), { concepts: [], members: [] }, USER, { setId: 'vs_ref2b' }); },
      // Raw: `setPlanLink` needs a real campaign canvas. Both rows: the handler
      // finds a link only through the by-campaign index.
      'campaign-studio:plan-link.campaignId': async (c) => {
        const lid = `${c.tenant}::cv-ref2b`;
        const rid = `${c.tenant}::${c.id}::cv-ref2b`;
        await mark(c.storage, 'campaign-studio:plan-by-campaign', c.tenant, rid);
        await put(c.storage, 'campaign-studio:plan-by-campaign', rid, { tenantId: c.tenant, campaignId: c.id, canvasId: 'cv-ref2b' });
        await mark(c.storage, 'campaign-studio:plan-link', c.tenant, lid);
        await put(c.storage, 'campaign-studio:plan-link', lid, { tenantId: c.tenant, campaignId: c.id, canvasId: 'cv-ref2b', orgId: c.org, linkedAt: iso(), writeId: 'w1' });
      },
    },
  },
};

// ── the harness ───────────────────────────────────────────────────────────────

let storage: Storage;
let catalog: ReturnType<typeof buildDataCatalog>['entries'];
let reverse: Map<string, InboundReference[]>;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));
  const s = __hostExtStorage();
  if (!s) throw new Error('host-ext storage is not initialised');
  storage = s;
  catalog = buildDataCatalog().entries;
  reverse = buildReverseIndex(catalog);
  // ADR 1235 A2 — boot seeds the host site's pages in the background. Wait until
  // the feature store stops changing, so the whole-store diff sees the deletes,
  // not boot. MEASURED: without this, host:site's cms.page counter moved during
  // the first seam's delete.
  let last = '';
  let settled = false;
  for (let i = 0; i < 120 && !settled; i += 1) {
    const now = JSON.stringify((await storage.kvList('hostext:')).map((r) => [r.key, r.value]));
    settled = now === last;
    last = now;
    if (!settled) await new Promise((r) => setTimeout(r, 250));
  }
  // A store still changing after 30 s would make every diff below a guess.
  if (!settled) throw new Error('the feature store did not settle after boot (30 s); the whole-store diff cannot run');
}, 180_000);

afterAll(() => { /* createApp starts no listener and no daemon; nothing to stop */ });

const edgeKey = (r: InboundReference): string => `${r.source}.${r.field}`;
const required = (collection: string): InboundReference[] => (reverse.get(collection) ?? []).filter((r) => r.onDelete !== 'keep');
const declOf = (ns: string) => catalog.find((e) => e.namespace === ns)?.declaration;

/** Rows of `ref.source` in `tenant` that hold `id` in the DECLARED field, the way
 *  the engine matches them (`valuesAt`, the declared `valuePrefix`; ADR 1222 D7:
 *  the row's discriminator and the id before `idBefore`). */
async function pointing(ref: InboundReference, tenant: string, id: string): Promise<string[]> {
  const stored = `${ref.valuePrefix ?? ''}${id}`;
  const prefix = `hostext:${ref.source}:`;
  const children = catalog.map((e) => e.namespace).filter((n) => n.startsWith(`${ref.source}:`)).map((n) => `hostext:${n}:`);
  const out: string[] = [];
  for (const { key, value } of await storage.kvList(prefix)) {
    if (children.some((c) => key.startsWith(c))) continue;
    let row: unknown;
    try { row = JSON.parse(value); } catch { continue; }
    if (ref.when || ref.idBefore !== undefined) {
      if (!referenceApplies(ref, row) || !referenceIdsOf(ref, row).values.includes(id)) continue;
    } else if (!valuesAt(row, ref.field).values.includes(stored)) continue;
    const rowTenant = tenantOfRow(row);
    if (rowTenant !== undefined ? rowTenant === tenant : key.slice(prefix.length).startsWith(`${tenant}:`) || declOf(ref.source)?.tenantKey === 'host-global') out.push(key);
  }
  return out;
}

/** Run the orphan scan over the live catalog and store its report the way the
 *  nightly pass does (`verified` and the census map merged in). */
async function storeScan(): Promise<Awaited<ReturnType<typeof scanOrphans>>> {
  const report = await scanOrphans(storage, { entries: catalog, budgetMs: 120_000, maxReads: 1_000_000 });
  await storage.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify(compactOrphanReport({ ...report, verified: mergeVerified(null, report), cleanAt: mergeCleanAt(null, report) })));
  return report;
}

type Verdict = 'clean' | 'unverified' | 'missed' | 'not-seeded' | 'refused' | 'deleted-through' | string;
type DecoyVerdict = 'survived' | 'deleted' | 'none';
type KeepVerdict = 'kept' | 'changed-by-bespoke' | 'deleted-by-bespoke' | 'blocks-delete';
interface Observed {
  target: string; complete: boolean; edges: Record<string, Verdict>; decoys: Record<string, DecoyVerdict>;
  /** ADR 1235 A2 — each `keep` edge's row after the delete. */
  keep: Record<string, KeepVerdict>;
  /** ADR 1235 A2 — namespaces of rows the delete removed or changed outside the engine's plan. */
  outside: string[];
}

/** ADR 1235 A2 — set `path` (dot-separated) on `row` to `value`, building objects. */
function setPath(row: Record<string, unknown>, path: string, value: string): void {
  const parts = path.split('.');
  let node: Record<string, unknown> = row;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    const child: Record<string, unknown> = typeof next === 'object' && next !== null && !Array.isArray(next) ? { ...next } : {};
    node[part] = child;
    node = child;
  }
  node[parts[parts.length - 1] ?? path] = value;
}

/** ADR 1235 A2 — one raw row on a `keep` edge (with an id and its index marker); its key. */
async function seedKeep(ref: InboundReference, c: Ctx, n: number): Promise<string> {
  const decl = declOf(ref.source);
  const rowId = decl?.tenantKey === 'id-prefix' ? `${c.tenant}${decl.rowKey?.separator ?? ':'}ref2b-keep-${n}` : `ref2b-keep-${c.tenant}-${n}`;
  const row: Record<string, unknown> = { id: rowId, tenantId: c.tenant, orgId: c.org };
  setPath(row, ref.field, `${ref.valuePrefix ?? ''}${c.id}`);
  await put(c.storage, ref.source, rowId, row);
  if (decl?.tenantKey !== 'id-prefix' && decl?.tenantKey !== 'host-global') await mark(c.storage, ref.source, c.tenant, rowId);
  return `hostext:${ref.source}:${rowId}`;
}

/** The namespace a `hostext:` key belongs to: the longest catalog namespace that prefixes it. */
const namespaceOf = (key: string): string => {
  let best = key.slice('hostext:'.length).split(':')[0] ?? key;
  for (const e of catalog) if (key.startsWith(`hostext:${e.namespace}:`) && e.namespace.length > best.length) best = e.namespace;
  return best;
};

/** Every `hostext:` row in the store (A2's whole-store snapshot). */
async function snapshot(): Promise<Map<string, string>> {
  return new Map((await storage.kvList('hostext:')).map((r) => [r.key, r.value]));
}

/**
 * ADR 1235 A2 (architect review) — the SQL half of the effect diff. Every user
 * table of the test app's SQLite database, found by introspection (so the
 * oracle does not lean on the catalog), each row keyed by its primary key (or
 * rowid) and attributed to a tenant: its `tenant_id`, else its parent run's
 * or chat session's, else `host`. `host_ext_kv` is the kv snapshot's.
 */
interface SqlRow { table: string; value: string; tenant: string }
const SQL_SKIP = /^(sqlite_|host_ext_kv$)|_fts|migration/i;
function sqlSnapshot(): Map<string, SqlRow> {
  const db = __sqliteHandleOf(storage);
  if (!db) throw new Error('no SQLite handle behind the test app storage: the SQL effect diff cannot run');
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name).filter((t) => !SQL_SKIP.test(t));
  const rowsOf = (t: string): Array<Record<string, unknown>> => {
    const pk = (db.prepare(`SELECT name, pk FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk`).all(t) as Array<{ name: string }>).map((c) => c.name);
    const rows = (pk.length > 0 ? db.prepare(`SELECT * FROM "${t}"`).all() : db.prepare(`SELECT rowid AS __rowid__, * FROM "${t}"`).all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ __key__: JSON.stringify(pk.length > 0 ? pk.map((c) => r[c]) : [r.__rowid__]), ...r }));
  };
  const all = new Map(tables.map((t) => [t, rowsOf(t)]));
  const runTenant = new Map((all.get('runs') ?? []).map((r) => [String(r.run_id), String(r.tenant_id ?? '')]));
  const sessionTenant = new Map((all.get('chat_sessions') ?? []).map((r) => [String(r.session_id ?? r.id), String(r.tenant_id ?? '')]));
  const out = new Map<string, SqlRow>();
  for (const [table, rows] of all) {
    for (const r of rows) {
      const tenant = typeof r.tenant_id === 'string' && r.tenant_id ? r.tenant_id
        : r.run_id !== undefined && runTenant.get(String(r.run_id)) ? String(runTenant.get(String(r.run_id)))
          : r.session_id !== undefined && sessionTenant.get(String(r.session_id)) ? String(sessionTenant.get(String(r.session_id)))
            : 'host';
      const { __key__: key, __rowid__: _rid, ...cols } = r;
      void _rid;
      out.set(`${table}|${String(key)}`, { table, tenant, value: JSON.stringify(Object.keys(cols).sort().map((k) => [k, cols[k]])) });
    }
  }
  return out;
}

/** Edges whose store keys a row with no tenant in the key, so a second tenant's
 *  write for the same target id would land on (or collide with) the first
 *  tenant's row. No decoy is attempted for these. */
const NO_DECOY_SEED: Record<string, string> = {
  'cms:designpolicy.orgId': 'the row key is the org id: one row per organisation',
  'site:state.orgId': 'the row key is the org id: one row per organisation',
  'channel-ingress:settings.laneKey': 'the row key is the lane key (`conn:<connectionId>`): one row per connection, whatever the tenant',
  'channel-ingress:sender.laneKey': 'the row key is `<laneKey>\\0<senderId>`: no tenant in it',
  'channel-ingress:pending.laneKey': 'the row key is `<laneKey>\\0<senderId>`: no tenant in it',
  'connections:inbound-session.connectionId': 'the row key is the connection id: one row per connection',
  'connections:pairing.connectionId': 'the row key is the connection id: one row per connection',
  'workflow:revision.workflowId': 'the row key is `<workflowId>:<revisionHash>`: the same definition in a second tenant is the same row',
  'comments:thread.resourceId': 'a comment needs a message of the conversation, and message ids are a global primary key',
};

let tenantSeq = 0;
async function newTenant(slug: string): Promise<Omit<Ctx, 'id'>> {
  tenantSeq += 1;
  const tenant = `ref2b-${slug}-${tenantSeq}`;
  const org = await createOrg({ tenantId: tenant, createdBy: 'user-fixture', name: `REF-2b ${slug} ${tenantSeq}` });
  return { storage, tenant, org: org.orgId };
}

/** Seed every cascade/unlink edge, delete through the real path, compare. */
async function exercise(collection: string, seam: Seam): Promise<Observed> {
  const base = await newTenant(collection.replace(/[^a-z]/g, ''));
  const ctx: Ctx = { ...base, id: await seam.create(base) };
  const refs = required(collection).filter((r) => r.onDelete !== 'refuse');
  // The decoy tenant first (same target id, same store API), so where a store's
  // key has a tenant in it the real tenant's row is a second row, never an
  // overwrite. A create path that refuses (the target is not in the decoy
  // tenant) leaves no decoy, which `DECOYS` records as `none`.
  const decoyCtx: Ctx = { ...(await newTenant('decoy')), id: ctx.id };
  for (const [key, seed] of Object.entries(seam.edges)) {
    if (typeof seed !== 'function' || key in NO_DECOY_SEED) continue;
    try { await seed(decoyCtx); } catch { /* no decoy possible through this store's own path */ }
  }
  for (const [key, seed] of Object.entries(seam.edges)) {
    if (typeof seed === 'function') await seed(ctx);
    else if (!(seed.sameRowAs in seam.edges)) throw new Error(`${key}: sameRowAs names no fixture`);
  }
  // ADR 1235 A2 — one raw row on every `keep` edge.
  const keepRows = new Map<string, string>();
  let keepSeq = 0;
  const keep: Record<string, KeepVerdict> = {};
  for (const ref of (reverse.get(collection) ?? []).filter((r) => r.onDelete === 'keep')) {
    keepSeq += 1;
    keepRows.set(edgeKey(ref), await seedKeep(ref, ctx, keepSeq));
  }
  const seeded = new Map<string, boolean>();
  const decoyRows = new Map<string, Array<{ key: string; value: string | null }>>();
  /** Rows on a non-`keep` edge the engine's plan names: the delete may remove or change these. */
  const planned = new Set<string>();
  for (const ref of refs) {
    const own = await pointing(ref, ctx.tenant, ctx.id);
    for (const k of own) planned.add(k);
    seeded.set(edgeKey(ref), own.length > 0);
    // A host-global store's row belongs to no tenant: it is the real row, not a decoy.
    const keys = (await pointing(ref, decoyCtx.tenant, ctx.id)).filter((k) => !own.includes(k));
    decoyRows.set(edgeKey(ref), await Promise.all(keys.map(async (key) => ({ key, value: await storage.kvGet(key) }))));
  }
  // ADR 1222 D9 — a `refuse` edge is not seeded for this tenant (the delete would
  // stop; `exerciseRefuse` covers it), but the engine still reads it, and reads
  // `unverified` until the scan has resolved a real stored id on it. One row in a
  // separate tenant that names a LIVE target gives the scan that, as a nightly pass
  // over a real install would. `access-orgs` refuse sources have no rows, which the
  // scan already verifies as `no-rows`.
  if (collection !== 'access-orgs') {
    for (const ref of required(collection).filter((r) => r.onDelete === 'refuse')) {
      const w = await newTenant('refusewitness');
      await seedKeep(ref, { ...w, id: await seam.create(w) }, 1);
    }
  }
  await storeScan();
  // ADR 1235 A2 — a canary run per tenant: unrelated to the target, it must come
  // through the delete unchanged, and it proves the SQL snapshot sees and
  // attributes both tenants (the diff is never two empty sets).
  const canaries: string[] = [];
  for (const t of [ctx.tenant, decoyCtx.tenant]) {
    const runId = `ref2b-canary-${t}`;
    const at = iso();
    await storage.insertRun({ runId, workflowId: 'ref2b.canary', tenantId: t, status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: at, updatedAt: at, completedAt: at });
    canaries.push(runId);
  }
  const before = await snapshot();
  const sqlBefore = sqlSnapshot();
  for (const [t, runId] of [[ctx.tenant, canaries[0]], [decoyCtx.tenant, canaries[1]]] as const) {
    const hit = [...sqlBefore.entries()].find(([k, r]) => r.table === 'runs' && k.includes(String(runId)));
    expect({ canary: runId, tenant: hit?.[1].tenant }).toEqual({ canary: runId, tenant: t });
  }
  await seam.delete(ctx);
  // The workflow registry runs its delete hooks in the background and exports
  // nothing to await them (`deleteRegisteredWorkflow` voids the promise), so
  // poll the engine's own verdict: up to 30 s for that seam, because this runs
  // on a loaded gate machine, and a settled delete leaves the loop at once.
  // The other seams await their cascade; they keep the short bound, which a
  // seam with a pinned `missed` edge spends in full every run.
  const settleTries = collection === 'wfreg' ? 600 : 60;
  let result = await compareDelete(storage, collection, ctx.tenant, ctx.id, { entries: catalog });
  for (let i = 0; i < settleTries && (result.target === 'live' || result.totals.diffs > 0); i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    result = await compareDelete(storage, collection, ctx.tenant, ctx.id, { entries: catalog });
  }
  const edges: Record<string, Verdict> = {};
  const decoys: Record<string, DecoyVerdict> = {};
  for (const ref of refs) {
    const k = edgeKey(ref);
    const r = result.references.find((x) => x.source === ref.source && x.field === ref.field);
    edges[k] = seeded.get(k) ? (r?.status ?? 'no-result') : 'not-seeded';
    // Another tenant's row holding the same id: byte-identical after the delete, or not.
    const rows = decoyRows.get(k) ?? [];
    const after = await Promise.all(rows.map((x) => storage.kvGet(x.key)));
    decoys[k] = rows.length === 0 ? 'none' : rows.every((x, i) => after[i] === x.value) ? 'survived' : 'deleted';
  }
  // ADR 1235 A2 — the whole-store effect diff. The target is any row of the
  // collection (or of a child namespace) whose key holds the target id.
  const afterRows = await snapshot();
  const decoyKeys = new Set([...decoyRows.values()].flat().map((x) => x.key));
  const keepKeys = new Map([...keepRows.entries()].map(([edge, key]) => [key, edge]));
  for (const [edge, key] of keepRows) {
    const was = before.get(key);
    const now = afterRows.get(key);
    keep[edge] = now === undefined ? 'deleted-by-bespoke' : now === was ? 'kept' : 'changed-by-bespoke';
  }
  const outside = new Set<string>();
  /** The row is this seam's business: its key or value names this tenant or the target. */
  const names = (key: string, value: string | undefined): boolean => [key, value ?? ''].some((x) => x.includes(ctx.tenant) || x.includes(ctx.id));
  const allowed = (key: string, value: string | undefined, gone: boolean): boolean => {
    const ns = namespaceOf(key);
    const isTarget = (ns === collection || TARGET_STORE[collection] === ns) && key.includes(ctx.id);
    // Host tokens and lazily-registered kernel types may change or appear, never go away.
    const derived = ns in DERIVED && ((HOST_TOKENS.has(ns) || ns === 'entity:type') ? !gone && (HOST_TOKENS.has(ns) || names(key, value)) : names(key, value));
    return isTarget || derived || planned.has(key) || decoyKeys.has(key) || keepKeys.has(key);
  };
  for (const [key, value] of before) {
    const now = afterRows.get(key);
    if (now === value || allowed(key, value, now === undefined)) continue;
    outside.add(namespaceOf(key));
  }
  // Rows the delete WROTE for this tenant or target (a tombstone, an audit row)
  // are a change too. A row naming neither is other work in the same app (boot
  // seeding, another seam's background hooks), not this delete.
  for (const [key, value] of afterRows) {
    if (before.has(key) || !names(key, value) || allowed(key, value, false)) continue;
    outside.add(namespaceOf(key));
  }
  // ADR 1235 A2 — the SQL half: a changed, removed or added row of this tenant is
  // outside the plan unless it is the target's own SQL row (TARGET_SQL); any
  // change to the decoy tenant's rows is a finding of its own. Other tenants'
  // and host rows change with unrelated work (boot, other seams' background
  // hooks) and are not this delete's unless they name the target.
  const sqlAfter = sqlSnapshot();
  const sqlTarget = TARGET_SQL[collection];
  const sqlNote = (key: string, row: SqlRow, added: boolean): void => {
    // A table with no tenant column (byok_secrets keys its ref by tenant) is
    // attributed by what its row names.
    const tenant = row.tenant !== 'host' ? row.tenant : row.value.includes(ctx.tenant) ? ctx.tenant : row.value.includes(decoyCtx.tenant) ? decoyCtx.tenant : 'host';
    if (added && row.table in SQL_ADDED_DERIVED && tenant !== decoyCtx.tenant) return; // a decoy's new audit row is still a finding
    if (tenant === ctx.tenant) {
      if (sqlTarget && row.table === sqlTarget && key.includes(ctx.id)) return;
      outside.add(`sql:${row.table}`);
    } else if (tenant === decoyCtx.tenant) {
      outside.add(`sql-decoy:${row.table}`);
    } else if (row.value.includes(ctx.id)) {
      outside.add(`sql-other:${row.table}`);
    }
  };
  for (const [key, row] of sqlBefore) if (sqlAfter.get(key)?.value !== row.value) sqlNote(key, row, false);
  for (const [key, row] of sqlAfter) if (!sqlBefore.has(key)) sqlNote(key, row, true);
  for (const runId of canaries) expect({ canary: runId, after: [...sqlAfter.keys()].some((k) => k.startsWith('runs|') && k.includes(runId)) }).toEqual({ canary: runId, after: true });
  return { target: result.target, complete: result.complete, edges, decoys, keep, outside: [...outside].sort() };
}

/** `refuse` edges: the bespoke delete must refuse while one row exists on the edge. */
async function exerciseRefuse(collection: string): Promise<Record<string, Verdict>> {
  const out: Record<string, Verdict> = {};
  for (const ref of required(collection).filter((r) => r.onDelete === 'refuse')) {
    const pin = `${collection} <- ${edgeKey(ref)}`;
    if (collection !== 'access-orgs') {
      // The seam's own bespoke delete, over one row on the edge: it must throw the pinned refusal.
      const seam = SEAMS[collection];
      const refusal = REFUSALS[pin];
      if (!seam || !refusal) throw new Error(`${pin}: no seam or no pinned refusal`);
      const base = await newTenant('refuse');
      const ctx: Ctx = { ...base, id: await seam.create(base) };
      await seedKeep(ref, ctx, 1);
      try {
        await seam.delete(ctx);
        out[edgeKey(ref)] = 'deleted-through';
      } catch (err) {
        out[edgeKey(ref)] = refusal.test(String(err)) ? 'refused' : `threw: ${String(err)}`;
      }
      continue;
    }
    const base = await newTenant('refuse');
    const decl = declOf(ref.source);
    const rowId = decl?.tenantKey === 'id-prefix' ? `${base.tenant}${decl.rowKey?.separator ?? ':'}ref2b-refuse` : `ref2b-refuse-${base.tenant}`;
    await put(storage, ref.source, rowId, { tenantId: base.tenant, orgId: base.org });
    const r = await deleteOrg(base.org);
    out[edgeKey(ref)] = r.org ? 'deleted-through' : r.blocked ? 'refused' : 'no-result';
    await storage.kvDelete(`hostext:${ref.source}:${rowId}`);
    if (!r.org) await deleteOrg(base.org);
  }
  return out;
}

// ── what each seam shows today ────────────────────────────────────────────────

const REFUSE_SOURCES = [
  'advisory:board', 'bi:metric', 'comments:thread', 'commissions:commission-plan', 'commissions:commission-statement', 'computer-use:session',
  'creative-video:job', 'creative-video:likeness-consent', 'discovery:collection', 'discovery:merch-rule', 'forms:def', 'forms:submission',
  'funnels:funnel', 'funnels:offer-decision', 'funnels:stat', 'knowledge-sync:source', 'marketplace:review',
];

const all = (keys: readonly string[], v: Verdict): Record<string, Verdict> => Object.fromEntries(keys.map((k) => [k, v]));

const EXPECTED: Record<string, Omit<Observed, 'decoys' | 'keep' | 'outside'>> = {
  'crm:contact': { target: 'gone', complete: true, edges: all(Object.keys(SEAMS['crm:contact']!.edges), 'clean') },
  // ADR 1222 D8 — the kernel resolver lets the scan verify these references, so the three kernel-backed seams compare complete.
  'crm:company': { target: 'gone', complete: true, edges: all(Object.keys(SEAMS['crm:company']!.edges), 'clean') },
  'crm:deal': { target: 'gone', complete: true, edges: all(Object.keys(SEAMS['crm:deal']!.edges), 'clean') },
  'commerce:product': { target: 'gone', complete: true, edges: all(Object.keys(SEAMS['commerce:product']!.edges), 'clean') },
  roster: { target: 'gone', complete: true, edges: all(Object.keys(SEAMS.roster!.edges), 'clean') },
  'connections:connection': { target: 'gone', complete: true, edges: all(Object.keys(SEAMS['connections:connection']!.edges), 'clean') },
  // ADR 1222 D7 (REF-9) — the comment reference is discriminated, so a conversation delete compares complete.
  'chat:conversation': { target: 'gone', complete: true, edges: all(Object.keys(SEAMS['chat:conversation']!.edges), 'clean') },
  'access-orgs': {
    target: 'gone', complete: true,
    edges: { ...all(Object.keys(SEAMS['access-orgs']!.edges), 'clean'), ...all(REFUSE_SOURCES.map((s) => `${s}.orgId`), 'refused') },
  },
  wfreg: { target: 'gone', complete: true, edges: { ...all(Object.keys(SEAMS.wfreg!.edges), 'clean'), 'scheduler:job.workflowId': 'refused' } },
  'campaign-orchestration:campaign': {
    target: 'gone', complete: true,
    edges: { ...all(Object.keys(SEAMS['campaign-orchestration:campaign']!.edges), 'clean'), 'campaign-studio:plan-link.campaignId': 'missed' },
  },
};

/**
 * What happened to the second tenant's row on each cascade/unlink edge. Every
 * edge not listed is `none`: no decoy could be written through the store's own
 * path. `deleted` is the bespoke path removing ANOTHER tenant's row; each one
 * carries its reason in `DECOY_DELETED`.
 */
const survived = (keys: readonly string[]): Record<string, DecoyVerdict> => Object.fromEntries(keys.map((k) => [k, 'survived']));
const DECOYS: Record<string, Record<string, DecoyVerdict>> = {
  'crm:contact': survived(['commerce:saved-pm.contactId', 'forms:submission.contactId', 'kanban:card.crmRef.id', 'projects:project.related.id']),
  'crm:company': survived(['kanban:card.crmRef.id', 'projects:project.related.id']),
  'crm:deal': survived(['job-search:digest.dealId', 'job-search:draft.dealId', 'job-search:followup.dealId', 'kanban:card.crmRef.id', 'projects:project.related.id']),
  'commerce:product': survived(['discovery:collection.productIds', 'discovery:merch-rule.actions.productId', 'promotions:promo.scope.productIds']),
  roster: survived(['agent-profile.profileId', 'agent-toolallowlist-override.agentId', 'profiles:profile.pinnedAgentIds', 'profiles:profile.pinnedChatAgentIds', 'scheduler:job.rosterId']),
  'connections:connection': survived(['whatsapp:conversation.connectionId']),
  'chat:conversation': survived([
    'channel-ingress:conversation.conversationId', 'channel-ingress:thread.conversationId', 'chat:exchange-idem.conversationId', 'chat:message-feedback.conversationId',
    'chat:message-reactions.conversationId', 'chat:read-state.conversationId', 'chat:tool-summary-conv.conversationId', 'chat:tool-summary.conversationId',
    'conversation-tools:approval.conversationId', 'intent-ledger:ledgers.conversationId',
  ]),
  'access-orgs': { 'access-custom-roles.orgId': 'deleted', 'access-groups.orgId': 'deleted', 'access-members.orgId': 'deleted', 'access-teams.orgId': 'deleted', ...survived(['access-deactivated-members.orgId', 'cms:component.orgId', 'cms:componentversion.orgId', 'cms:proposal.orgId', 'cms:release.orgId', 'cms:releaseitem.orgId', 'cms:releasetimer.orgId', 'cms:simulated-visit.orgId', 'site:brand.orgId', 'traffic:ai-crawler-daily.orgId']) },
  wfreg: survived(['workflow:budget.workflowId', 'workflow:debug-pin.workflowId', 'workflow:eval-online.workflowId', 'workflow:eval-result.workflowId', 'workflow:eval-set.workflowId', 'workflow:spend-day.workflowId']),
  'campaign-orchestration:campaign': survived([
    'autonomy:binding.campaignId', 'autonomy:veto.campaignId', 'campaign-connectors:perf.campaignId', 'campaign-intel:pacing.campaignId', 'campaign-intel:prediction.campaignId',
    'campaign-orchestration:campaignversion.campaignId', 'campaign-orchestration:project-link.campaignId', 'campaign-orchestration:run-index.campaignId',
    'campaign-studio:plan-link.campaignId',
  ]),
};
/** `deleteOrg` finds the org's teams, members, groups and custom roles with
 *  `listForOrg(orgId)`, which matches the JSON `orgId` in ANY tenant, and the
 *  create functions do not check that the row's tenant is the org's. So a row
 *  another tenant wrote naming this org id is deleted with it. An org id belongs
 *  to one tenant, so such a row is already an anomaly; the catalog engine, which
 *  scopes to the deleted row's tenant, would leave it. */
const ORG_WIDE = 'deleteOrg lists by orgId across tenants (`listForOrg`), and nothing stops a row in another tenant naming this org';
const DECOY_DELETED: Record<string, string> = {
  'access-orgs <- access-custom-roles.orgId': ORG_WIDE,
  'access-orgs <- access-groups.orgId': ORG_WIDE,
  'access-orgs <- access-members.orgId': ORG_WIDE,
  'access-orgs <- access-teams.orgId': ORG_WIDE,
};

/**
 * ADR 1235 A2 — `keep` rows the bespoke path did not leave as they were. Every
 * keep edge not listed is `kept`. Each entry carries its reason in
 * `KEEP_CHANGED`, keyed `<collection> <- <edge>`.
 */
const KEEP_NOT_KEPT: Record<string, Record<string, KeepVerdict>> = {};
const KEEP_CHANGED: Record<string, string> = {};
/** `refuse` edges of a seam other than `access-orgs` (which `deleteOrg` reports as
 *  `blocked`): the refusal its bespoke delete throws while one row names the target.
 *  ADR 1222 D9 moved `scheduler:job.workflowId` here from a `keep` edge that blocked. */
const REFUSALS: Record<string, RegExp> = {
  'wfreg <- scheduler:job.workflowId': /workflow_scheduled/,
};

/**
 * Namespaces a delete may change that are not user data: counters, system
 * index markers and host-wide change tokens, each with why. A row here is
 * never `outside`. Kept short on purpose: every entry hides a namespace from
 * the whole-store oracle.
 */
const DERIVED: Record<string, string> = {
  'entity:count': 'the entity kernel\'s per-type row counter, decremented by the delete',
  'entity:sysidx': 'the entity kernel\'s index markers of the deleted row',
  'entity:sysidx-count': 'the entity kernel\'s per-type count and weight sum',
  'entity:sysidx-manifest': 'the list of index markers the deleted row had',
  'roster-version': 'the host-wide roster-changed token the heartbeat daemon reads',
  'scheduler:job-generation': 'the host-wide token that moves whenever the scheduled-job set changes',
  'orgs:invite-hashidx': 'a declared second-hop cascade: orgs:invite-hashidx.inviteId -> orgs:invite (cascade), whose rows cascade from access-orgs (this tenant\'s rows only)',
  'entity:type': 'a kernel entity type the delete\'s own reads register in the tenant on first use (crm.deal)',
};
/** Host-wide change tokens: no tenant in the key, so they may CHANGE, never go away. */
const HOST_TOKENS = new Set(['roster-version', 'scheduler:job-generation']);
/** ADR 1235 A2 — the SQL table that holds a seam's own target row, where it has one. */
const TARGET_SQL: Record<string, string> = { 'chat:conversation': 'chat_sessions' };
/** ADR 1235 A2 — SQL tables whose NEW rows a delete may write as bookkeeping
 *  (changing or removing an existing row there is still a finding). */
const SQL_ADDED_DERIVED: Record<string, string> = {
  audit_log: 'an append-only audit row recording the delete action itself',
};

/** Where a kernel-backed seam keeps its live row (`REF2B_CENSUS_BLIND`): that row is the target. */
const TARGET_STORE: Record<string, string> = {
  'crm:company': 'entity:record', 'crm:deal': 'entity:record', 'commerce:product': 'entity:record',
};

/**
 * ADR 1235 A2 — namespaces whose rows the bespoke delete removed or changed
 * OUTSIDE the engine's plan (not the target, not a planned edge row, not a
 * pinned decoy or keep row), per seam, each with its reason.
 */
const OUTSIDE_PLAN: Record<string, Record<string, string>> = {
  'crm:contact': {
    'consent:erasure-tombstone': 'deleteContact writes an erasure tombstone for the contact\'s identifiers; the engine only deletes and would write none',
    'crm:lead-profile-of': 'deleteContact closes the contact\'s lead-profile binding (closed: true); the engine would not',
  },
  'connections:connection': {
    'sql:byok_secrets': 'revokeConnection deletes the connection\'s stored secret (byok_secrets, SQL); the catalog engine has no SQL step and would leave the credential behind',
  },
  'campaign-orchestration:campaign': {
    'campaign-orchestration:brief-index': 'deleteCampaign writes a brief-id reservation row (briefIndex.putIfAbsent), which no reference declares; the engine only deletes and would write none',
  },
  'chat:conversation': {
    'sql:chat_messages': 'deleteChatSession removes the conversation\'s messages in SQL; the catalog engine has no SQL step and would leave them',
  },
};

/** Why each verdict that is not `clean` / `refused` is what it is. A seam with an
 *  entry here is not edge-covered, so it is not in `REF2B_EDGE_COVERED`. */
const NOT_CLEAN: Record<string, string> = {
  'campaign-orchestration:campaign <- campaign-studio:plan-link.campaignId': 'declared `unlink`, but the bespoke path stamps `clearedAt` and leaves `campaignId` on the row',
};

const covered = (o: Pick<Observed, 'target' | 'complete' | 'edges'>): boolean => o.target === 'gone' && o.complete && Object.values(o.edges).every((v) => v === 'clean' || v === 'refused');

describe('ADR 1188 P2 / REF-2b — edge coverage of the eight bespoke delete seams', () => {
  it('ratchet: every inbound reference of a seam collection that is not `keep` has a fixture', () => {
    expect(Object.keys(SEAMS).sort()).toEqual([...REF2B_SEAM_COLLECTIONS].sort());
    for (const collection of REF2B_SEAM_COLLECTIONS) {
      const declared = required(collection);
      const cascade = declared.filter((r) => r.onDelete !== 'refuse').map(edgeKey).sort();
      // `refuse` edges are exercised generically (`exerciseRefuse`): no fixture to forget.
      expect({ collection, edges: Object.keys(SEAMS[collection]!.edges).sort() }).toEqual({ collection, edges: cascade });
      expect({ collection, pinned: Object.keys(EXPECTED[collection]!.edges).sort() }).toEqual({ collection, pinned: declared.map(edgeKey).sort() });
    }
  });

  const observed: Record<string, Observed> = {};
  for (const collection of REF2B_SEAM_COLLECTIONS) {
    it(`${collection}: the real bespoke delete, over a real row on every inbound reference`, async () => {
      const o = await exercise(collection, SEAMS[collection]!);
      Object.assign(o.edges, await exerciseRefuse(collection));
      observed[collection] = o;
      const { decoys, keep, outside, ...verdicts } = o;
      expect({ collection, ...verdicts }).toEqual({ collection, ...EXPECTED[collection]! });
      // ADR 1235 A2 — every keep edge has its row, and each ended as pinned.
      const keepDeclared = (reverse.get(collection) ?? []).filter((r) => r.onDelete === 'keep').map(edgeKey).sort();
      expect({ collection, keepEdges: Object.keys(keep).sort() }).toEqual({ collection, keepEdges: keepDeclared });
      expect({ collection, notKept: Object.fromEntries(Object.entries(keep).filter(([, v]) => v !== 'kept')) }).toEqual({ collection, notKept: KEEP_NOT_KEPT[collection] ?? {} });
      // ADR 1235 A2 — the whole-store diff: nothing changed outside the plan but what is pinned.
      expect({ collection, outside }).toEqual({ collection, outside: Object.keys(OUTSIDE_PLAN[collection] ?? {}).sort() });
      // Decoys: exactly the pinned edges had one, and each ended as pinned.
      expect({ collection, decoys: Object.fromEntries(Object.entries(decoys).filter(([, v]) => v !== 'none')) }).toEqual({ collection, decoys: DECOYS[collection]! });
    }, 120_000);
  }

  it('ADR 1235 A2: only tests reach the SQLite handle (nothing under src/ outside storage/ names __sqliteHandleOf)', () => {
    const SRC = join(__dirname, '..', 'src');
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { if (name !== 'storage') walk(p); continue; }
        if (name.endsWith('.ts') && readFileSync(p, 'utf8').includes('__sqliteHandleOf')) found.push(p.slice(SRC.length + 1));
      }
    };
    walk(SRC);
    expect(found).toEqual([]);
  });

  it('every verdict that is not clean or refused carries its reason, and REF2B_EDGE_COVERED is exactly the seams this test shows covered', () => {
    const notClean = Object.entries(EXPECTED).flatMap(([collection, e]) => [
      ...Object.entries(e.edges).filter(([, v]) => v !== 'clean' && v !== 'refused').map(([k]) => `${collection} <- ${k}`),
      ...(e.complete && e.target === 'gone' ? [] : [`${collection} (compare not complete)`]),
    ]).sort();
    expect(Object.keys(NOT_CLEAN).sort()).toEqual(notClean);
    // Every decoy the bespoke path deleted carries its reason; a seam that deletes
    // another tenant's row without one is not edge-covered.
    const deleted = Object.entries(DECOYS).flatMap(([collection, d]) => Object.entries(d).filter(([, v]) => v === 'deleted').map(([k]) => `${collection} <- ${k}`)).sort();
    expect(Object.keys(DECOY_DELETED).sort()).toEqual(deleted);
    // A seam whose bespoke delete removes another tenant's row would behave
    // differently under the tenant-scoped engine: it must carry the caveat in
    // code (`behaviour-change`, never ready), and no other seam may.
    // ADR 1235 A2 — and so must a seam that changes a `keep` row or anything
    // outside the engine's plan. Each not-kept row carries its reason.
    const notKept = Object.entries(KEEP_NOT_KEPT).flatMap(([collection, d]) => Object.keys(d).map((k) => `${collection} <- ${k}`)).sort();
    expect(Object.keys(KEEP_CHANGED).sort()).toEqual(notKept);
    for (const [collection, reasons] of Object.entries(OUTSIDE_PLAN)) for (const [ns, why] of Object.entries(reasons)) expect({ collection, ns, why: why.length > 0 }).toEqual({ collection, ns, why: true });
    const changesBehaviour = new Set([
      ...Object.keys(DECOY_DELETED).map((k) => k.split(' <- ')[0] ?? k),
      ...Object.entries(KEEP_NOT_KEPT).filter(([, d]) => Object.keys(d).length > 0).map(([c]) => c),
      ...Object.entries(OUTSIDE_PLAN).filter(([, d]) => Object.keys(d).length > 0).map(([c]) => c),
    ]);
    expect(Object.keys(REF2B_BEHAVIOUR_CHANGE).sort()).toEqual([...changesBehaviour].sort());
    for (const k of Object.keys(NO_DECOY_SEED)) expect(Object.values(SEAMS).some((seam) => k in seam.edges)).toBe(true);
    expect([...REF2B_EDGE_COVERED].sort()).toEqual(Object.entries(EXPECTED).filter(([, e]) => covered(e)).map(([c]) => c).sort());
    // And the pins are what ran (each seam's own test asserts equality; this
    // guards a seam whose test was skipped).
    expect(Object.keys(observed).sort()).toEqual([...REF2B_SEAM_COLLECTIONS].sort());
  });

  it('control: a row a delete misses is `missed` to the engine AND an orphan to the scan, on every crm:contact edge', async () => {
    const base = await newTenant('control');
    const seam = SEAMS['crm:contact']!;
    const ctx: Ctx = { ...base, id: await seam.create(base) };
    for (const seed of Object.values(seam.edges)) if (typeof seed === 'function') await seed(ctx);
    const refs = required('crm:contact');
    await storeScan();
    // A "delete" that removes the contact row and nothing else.
    expect(await storage.kvDelete(`hostext:crm:contact:${ctx.id}`)).toBe(true);
    const result = await compareDelete(storage, 'crm:contact', ctx.tenant, ctx.id, { entries: catalog });
    expect(result.target).toBe('gone');
    expect(Object.fromEntries(result.references.filter((r) => r.onDelete !== 'keep').map((r) => [`${r.source}.${r.field}`, r.status])))
      .toEqual(Object.fromEntries(refs.map((r) => [edgeKey(r), 'missed'])));
    // The census premise: each missed row is an orphan to the next scan, so the
    // collection is not ready and the readiness names every reference.
    const after = await storeScan();
    for (const ref of refs) {
      const hit = after.references.find((r) => r.source === ref.source && r.field === ref.field && r.target === 'crm:contact');
      expect({ edge: edgeKey(ref), orphans: (hit?.orphans ?? 0) > 0 }).toEqual({ edge: edgeKey(ref), orphans: true });
    }
    const stored = compactOrphanReport({ ...after, verified: mergeVerified(null, after), cleanAt: mergeCleanAt(null, after) });
    // The raw pass carries no `cleanAt`; the STORED form does. No missed edge has
    // a clean read on record, and some other reference does (so the map is real).
    expect(Object.keys(stored.cleanAt ?? {}).length).toBeGreaterThan(0);
    for (const ref of refs) expect(Object.keys(stored.cleanAt ?? {})).not.toContain(referenceTrustKey(ref.source, ref.field, ref.target, ref.valuePrefix));
    const ready = ref2bReadiness(catalog, stored, null, Date.now(), true, ['crm:contact']).collections[0]!;
    expect(ready.ready).toBe(false);
    expect(ready.reasons.find((x) => x.code === 'census-orphans')?.references.sort()).toEqual(refs.map(edgeKey).sort());
  }, 120_000);
});
