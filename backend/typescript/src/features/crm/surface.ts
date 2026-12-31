/**
 * CRM workflow surface (ADR 0014 Phase 4) — `ctx.features.crm`, the SECOND
 * reference feature surface, proving the FeatureModule pattern generalizes beyond
 * KB. A THIN adapter over `crmEntitiesService` / `contactsService` / `convertService`
 * (the source of truth shared with the REST face). Tenant comes from the run
 * scope — NEVER from node args (CTI-1); `orgId` is node-supplied for org-scoped
 * entities and the SERVICE enforces the tenant+org key — a cross-tenant id is not
 * found. Reads back `role:action` pack nodes (recorded → replay-served); the
 * 13 write verbs back `role:"side-effect"` nodes (ADR 0627 D1) — the
 * classification, not the id, is what keeps a `mode:'replay'` fork from
 * re-executing them.
 *
 * NOTE: only CTI-1-safe org-scoped reads are exposed. `contactsService.getContact`
 * (by id, no tenant guard) is deliberately NOT surfaced directly — every mutation
 * below that touches an existing contact re-verifies `tenantId` + `!mergedInto`
 * itself (mirrors the tenant guard `routes.ts` applies before every contact PATCH).
 *
 * MUTATIONS (ADR 0208 §2): every write below calls the SAME service function the
 * HTTP routes call, then `crmMutated` with actor `run:<runId>` — so caps, link
 * validation, custom-field validation, status derivation, host events, and audit
 * apply identically whether a human or an agent/workflow made the change.
 * Idempotency: every creation verb accepts an optional deterministic id (ADR
 * 0162 pattern); the pack node layer supplies `<prefix>:${runId}:${nodeId}` when
 * the caller omits one. That id is a PER-RUN dedupe key (a retried node in the
 * same run converges), NOT a cross-run fork guard — a fork has its own runId.
 * The fork guard is the pack's `role:"side-effect"` classification (ADR 0627 D1).
 */

import { callerLinkValidators, canLinkContact, canSeeContact, claimContactForClient, contactViewerForRun, requireWritableContact } from './contactVisibility.js';
import type { BundleScope } from '../../host/inMemorySurfaces.js';
import type { HostEventOrigin } from '../../host/hostEventDispatcher.js';
import { surfaceStr as str, surfaceOptStr as optStr, type FeatureSurface, type FeatureSurfaceOrgPolicy } from '../../host/featureSurfaces.js';
import { filterVisibleCrmRecords } from '../../host/crmRecordVisibility.js';
import { assertLinkedRowVisible, filterByLinkedVisibility } from './linkedVisibility.js';
import { OpenwopError } from '../../types.js';
import type { ReplayAdmissionInput, ReplayAdmissionVerdict } from '../../host/featureContributions.js';
import { requireString as requireStr } from '../featureRoute.js';
import {
  listCompanies,
  getCompany,
  listDeals,
  getDeal,
  listTasks,
  getTask,
  createCompany as crmCreateCompany,
  createDeal as crmCreateDeal,
  updateDeal as crmUpdateDeal,
  createTask as crmCreateTask,
  updateTask as crmUpdateTask,
  createActivity as crmCreateActivity,
  makeLinkValidators,
} from './crmEntitiesService.js';
import {
  assertContactRoom,
  isSampleContactId,
  createContact as ctCreateContact,
  getContact as ctGetContact,
  updateContact as ctUpdateContact,
  findContactByEmail as ctFindContactByEmail,
  subjectErasureState,
  parseStage,
  recordContactTriageResult,
  type Contact,
} from './contactsService.js';
import { resolveContactIdsByIdentifier } from './contactIdentityService.js';
import { isWorkspaceMember } from '../../host/accessControlService.js';
import { convertContact as svcConvertContact } from './convertService.js';
import { gradeLeadForRun, modelAt } from './leadIntel/grading.js';
import { readLeadEvidence } from './leadIntel/evidence.js';
import { getChainBackedWorkflow } from '../../host/chainBackedWorkflows.js';
import { definitionHashOf } from '../../host/definitionHash.js';
import { wrapForLLMPrompt } from '../../host/promptInjectionGuard.js';
import { recordAssessment as svcRecordAssessment, validateAssessment } from './leadIntel/assessment.js';
import { routeLead as svcRouteLead } from './leadIntel/routing.js';
import { checkFirstTouch as svcCheckFirstTouch, clockContinues, fireSlaRung } from './leadIntel/speedToLead.js';
import { LEAD_INTEL_RUN_STAMP, LEAD_INTEL_TOGGLE, QUALIFY_LEAD_WORKFLOW_ID, ROUTE_LEAD_WORKFLOW_ID } from './leadIntel/constants.js';
import { freezeQualificationRead, getQualificationRead, getLeadBindingId, getPendingGrade, getLeadGrade, getLeadRoutingDecision, getPendingLeadRoute } from './leadIntel/leadStore.js';
import { assertLeadDispatchMatches } from './leadIntel/runReservation.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { tenantToggleSubject } from '../../host/operatorPlanExemption.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { createBookingLink as svcCreateBookingLink, type BookingLinkStatus } from './entities/bookingLinks.js';
import { assertBookingOwnerEligible } from './bookingService.js';
import { listBookings as svcListBookings, type BookingStatus } from './entities/bookings.js';
import { requestSignature as svcRequestSignature, getSignatureStatus as svcGetSignatureStatus } from './signService.js';
import { resolveSegmentMembers, segmentVocabulary, validateSegmentDraft, createSegment } from './segmentsService.js';
import { suppressionSummary as svcSuppressionSummary } from './suppressionService.js';
import {
  getGmailSync as gsGetGmailSync,
  advanceGmailSyncCursor as gsAdvanceGmailSyncCursor,
  appendGmailActivity as gsAppendGmailActivity,
  markGmailSyncStatus as gsMarkGmailSyncStatus,
  recordGmailSyncScan as gsRecordGmailSyncScan,
  GMAIL_SYNC_UNSETTLED_MAX,
  type GmailSyncUnsettled,
} from './gmailSyncService.js';

/** Internal metadata stripped from surface outputs — a workflow node's output is
 *  recorded in the durable event log, so it carries the entity's display fields,
 *  not the host's identity/attribution columns (the KB surface already returns
 *  projected shapes). */
const INTERNAL = new Set(['tenantId', 'orgId', 'createdBy', 'updatedBy']);
function project(o: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (!INTERNAL.has(k)) out[k] = v;
  return out;
}
const projectOne = (o: object | null): Record<string, unknown> | null => (o ? project(o) : null);

/**
 * ADR 0837 D2 — what the seam's floors ask of each `ctx.features.crm` method.
 * A CLOSED-WORLD partition: every method `buildCrmSurface` returns is in exactly
 * one of the four sets below, pinned by `adr0837-crm-surface-floors.test.ts`.
 * A new method that is in none of them reddens that test, so a writer can never
 * ship at the read-tier default again (the `CRM2WF-2` / `CMS2WF-2` generator).
 *
 * - READS: the membership floor (`workspace:read` when an `orgId` is named).
 * - ORG writers: `workspace:write` in the named org — what the org routes ask.
 * - TENANT writers: no `orgId`; `workspace:write` in the tenant — what the
 *   contact/segment routes ask (`requireTenantScope`).
 * - LANE-INTERNAL: the Gmail-sync helpers. Their authority is the owner-bound
 *   sync row (`getGmailSyncForRun` refuses another user's sync), and raising them
 *   to write tier would turn a demoted member's sync into silent message loss
 *   inside the node's per-message catch (architect A5, filed as `CRM2-D1`).
 */
export const CRM_SURFACE_READS = [
  'checkFirstTouch', 'listCompanies', 'getCompany', 'listDeals', 'getDeal', 'listTasks', 'segmentVocabulary', 'validateSegment',
  'listSegmentMembers', 'suppressionSummary', 'listBookings', 'getSignatureStatus', 'findContactByEmail', 'getContact',
  'qualificationEvidence',
] as const;
export const CRM_SURFACE_ORG_WRITERS = [
  'convertContact', 'createCompany', 'createDeal', 'moveDealStage', 'createTask', 'completeTask', 'logActivity',
  'createBookingLink', 'requestSignature', 'gradeLead', 'routeLead', 'slaRung', 'recordAssessment', 'leadEvidence',
] as const;
export const CRM_SURFACE_TENANT_WRITERS = [
  'createContact', 'updateContactStage', 'updateContactOwner', 'persistSegment', 'recordContactTriage',
] as const;
export const CRM_SURFACE_LANE_INTERNAL = [
  'getGmailSyncForRun', 'markGmailSyncRunStatus', 'recordGmailSyncScan', 'advanceGmailSyncCursor', 'logGmailActivity',
] as const;

/** The policy `feature.ts` registers the surface with (ADR 0832 floor + ADR 0837 D2). */
export const CRM_SURFACE_POLICY: FeatureSurfaceOrgPolicy = {
  methodScopes: Object.fromEntries(CRM_SURFACE_ORG_WRITERS.map((m) => [m, 'workspace:write' as const])),
  tenantMethodScopes: Object.fromEntries(CRM_SURFACE_TENANT_WRITERS.map((m) => [m, 'workspace:write' as const])),
};

/**
 * CC-AUTH-6 (ADR 1108) — the `crm` AND `crm.lead-intelligence` gate every
 * lead-intelligence surface op shares, resolved with the RUN's tenant-only toggle
 * subject: the operator plan exemption applies only while its stamp still holds
 * (`operatorPlanExempt` re-checks the allowlist and the person), never for an
 * actorless child or a customer. A plan refusal is worded as one, not "disabled".
 */
async function assertLeadIntelEnabled(scope: BundleScope, disabledMessage: string): Promise<void> {
  const subject = tenantToggleSubject(scope);
  const [parent, sub] = await Promise.all([resolveOne('crm', subject), resolveOne(LEAD_INTEL_TOGGLE, subject)]);
  if (parent?.enabled && sub?.enabled) return;
  if (parent?.blockedBy === 'plan' || sub?.blockedBy === 'plan') {
    throw new OpenwopError('forbidden', "Lead intelligence is not included in this workspace's plan.", 403, { reason: 'not_entitled', feature: parent?.blockedBy === 'plan' ? 'crm' : LEAD_INTEL_TOGGLE });
  }
  throw new OpenwopError('forbidden', disabledMessage, 403, { reason: 'feature_disabled', feature: LEAD_INTEL_TOGGLE });
}

/**
 * ADR 0954 — the gates every lead-intelligence surface op shares: the
 * `crm.lead-intelligence` sub-toggle AND `crm` (ADR 0941 D5), a run, and the
 * run's host-written lead stamp naming THIS client and lead (`wrong_client`
 * otherwise). Returns the run id.
 */
async function assertLeadRun(scope: BundleScope, runId: string | undefined, orgId: string, contactId: string, routingEpoch: number): Promise<string> {
  const tenantId = scope.tenantId;
  await assertLeadIntelEnabled(scope, 'Lead intelligence is not enabled for this workspace.');
  if (!runId) throw new OpenwopError('validation_error', 'Lead operations run inside a run.', 400, {});
  const run = await hostExtStorage().getRun(runId);
  const stamp = (run?.tenantId === tenantId ? (run.metadata as Record<string, unknown> | undefined)?.[LEAD_INTEL_RUN_STAMP] : undefined) as { orgId?: unknown; contactId?: unknown; bindingId?: unknown; routingEpoch?: unknown } | undefined;
  if (!run || run.workflowId !== ROUTE_LEAD_WORKFLOW_ID || !stamp || stamp.orgId !== orgId || stamp.contactId !== contactId
    || stamp.routingEpoch !== routingEpoch || stamp.bindingId !== await getLeadBindingId(tenantId, orgId, contactId)) {
    throw new OpenwopError('forbidden_scope', 'This run was not started for this lead.', 403, { reason: 'wrong_client' });
  }
  // Historical decisions confer read/replay only. A new assignment needs the
  // current reserved run AND that run's own frozen-model grade.
  if (!(await getLeadRoutingDecision(tenantId, orgId, contactId, routingEpoch))) {
    const pending = await getPendingLeadRoute(tenantId, orgId, contactId);
    if (!pending || pending.runId !== runId || pending.pin.routingEpoch !== routingEpoch) {
      throw new OpenwopError('forbidden_scope', 'This run no longer owns routing for this lead.', 403, { reason: 'routing_superseded' });
    }
    assertLeadDispatchMatches(run, tenantId, orgId, contactId, pending.pin);
    const grade = await getLeadGrade(tenantId, orgId, contactId);
    if (grade?.runId !== runId || grade.modelId !== pending.pin.modelId || grade.modelVersion !== pending.pin.modelVersion || grade.modelHash !== pending.pin.modelHash) {
      throw new OpenwopError('conflict', 'This routing run has no current matching grade.', 409, { reason: 'routing_grade_superseded' });
    }
  }
  return runId;
}

/** Qualification uses the same primary reservation as grade dispatch, including
 * its exact definition, immutable model, live binding and initiating principal. */
async function qualificationFrame(scope: BundleScope, runId: string | undefined, orgId: string, contactId: string, args: Record<string, unknown>) {
  const tenantId = scope.tenantId;
  await assertLeadIntelEnabled(scope, 'Lead intelligence is disabled.');
  if (!runId) throw new OpenwopError('validation_error', 'Qualification runs inside an admitted run.', 400, {});
  const run = await hostExtStorage().getRun(runId);
  const replay = run?.forkMode === 'replay' && typeof run.parentRunId === 'string';
  let authorityRun = run;
  let read: Awaited<ReturnType<typeof getQualificationRead>> = null;
  if (replay) {
    authorityRun = await hostExtStorage().getRun(run.parentRunId!);
    const seen = new Set([runId]);
    for (let depth = 0; depth < 64 && authorityRun; depth++) {
      if (seen.has(authorityRun.runId) || authorityRun.tenantId !== tenantId || authorityRun.workflowId !== QUALIFY_LEAD_WORKFLOW_ID) break;
      seen.add(authorityRun.runId);
      read = await getQualificationRead(tenantId, orgId, contactId, authorityRun.runId);
      if (read) break;
      if (authorityRun.forkMode !== 'replay' || !authorityRun.parentRunId) break;
      authorityRun = await hostExtStorage().getRun(authorityRun.parentRunId);
    }
    if (!read) throw new OpenwopError('conflict', 'Recorded qualification evidence is unavailable.', 409, { reason: 'replay_source_missing' });
  }
  const authorityRunId = authorityRun?.runId ?? runId;
  const pending = replay && read ? { runId: authorityRunId, pin: read.pin } : await getPendingGrade(tenantId, orgId, contactId);
  const definition = getChainBackedWorkflow(QUALIFY_LEAD_WORKFLOW_ID);
  if (!run || !authorityRun || !pending || pending.runId !== authorityRunId || !pending.pin.qualification || !definition
    || run.workflowId !== QUALIFY_LEAD_WORKFLOW_ID || definitionHashOf(definition) !== pending.pin.definitionHash) {
    throw new OpenwopError('forbidden_scope', 'This run has no current qualification reservation.', 403, { reason: 'wrong_client' });
  }
  assertLeadDispatchMatches(authorityRun, tenantId, orgId, contactId, pending.pin);
  if ((args.modelId !== undefined && args.modelId !== pending.pin.modelId) || (args.modelVersion !== undefined && args.modelVersion !== pending.pin.modelVersion)) {
    throw new OpenwopError('forbidden_scope', 'The model differs from the admitted run.', 403, { reason: 'model_pin_mismatch' });
  }
  const model = await modelAt(tenantId, orgId, pending.pin.modelId, pending.pin.modelVersion);
  if (model.contentHash !== pending.pin.modelHash) throw new OpenwopError('forbidden_scope', 'The frozen scoring model changed.', 403, { reason: 'model_pin_mismatch' });
  return { runId, authorityRunId, replay, replaySourceRunId: run?.parentRunId, pin: pending.pin, content: model.content, definition };
}

/** The qualification nodes whose replay is admitted by `qualificationFrame`. */
export const QUALIFICATION_REPLAY_ADMITTED_NODES = ['feature.crm.nodes.assess-lead', 'feature.crm.nodes.grade-lead'] as const;

/**
 * ADR 1151 correction (2026-12-02) / ADR 0954 D4 — the pre-serve replay admission
 * for the qualification nodes. ADR 1151 serves a `role:"side-effect"` node's
 * recorded terminal on a replay fork, so the node's own replay arm (which used to
 * refuse an erased lead through `qualificationFrame`) no longer runs. The executor
 * asks THIS before serving: it is the SAME `qualificationFrame` admission (toggle,
 * reservation, erased-source walk, model pin), not a copy. `grade-lead` also runs in
 * the plain grading chain, where it is admitted exactly as before.
 */
export async function qualificationReplayAdmission(input: ReplayAdmissionInput): Promise<ReplayAdmissionVerdict> {
  const { run, scope, typeId } = input;
  if (typeId === 'feature.crm.nodes.grade-lead' && run.workflowId !== QUALIFY_LEAD_WORKFLOW_ID) return { admitted: true };
  const stamp = (run.tenantId === scope.tenantId ? (run.metadata as Record<string, unknown> | undefined)?.[LEAD_INTEL_RUN_STAMP] : undefined) as { orgId?: unknown; contactId?: unknown } | undefined;
  if (typeof stamp?.orgId !== 'string' || typeof stamp.contactId !== 'string') {
    return { admitted: false, code: 'forbidden_scope', message: 'This run was not started for a lead.' };
  }
  try {
    await qualificationFrame(scope, run.runId, stamp.orgId, stamp.contactId, {});
    return { admitted: true };
  } catch (err) {
    if (err instanceof OpenwopError) return { admitted: false, code: err.code, message: err.message };
    throw err;
  }
}

/** Bind erasable text to the safe completed-read event in this admitted history. */
async function recordedQualificationRead(tenantId: string, orgId: string, contactId: string, frame: Awaited<ReturnType<typeof qualificationFrame>>) {
  const read = await getQualificationRead(tenantId, orgId, contactId, frame.authorityRunId);
  const nodes = frame.definition.nodes.filter((node) => node.typeId.split('@')[0] === 'feature.crm.nodes.lead-evidence');
  if (!read || nodes.length !== 1) throw new OpenwopError('conflict', 'The recorded evidence is unavailable.', 409, { reason: 'evidence_read_missing' });
  const events = await hostExtStorage().listEvents(frame.replay ? frame.replaySourceRunId! : frame.runId, { fromSeq: 0, limit: 2000 });
  const event = events.find((ev) => ev.type === 'node.completed' && ev.nodeId === nodes[0]!.nodeId);
  const outputs = event?.payload as { outputs?: { evidence?: Array<{ ref?: unknown; fingerprint?: unknown }> } } | undefined;
  const recorded = outputs?.outputs?.evidence;
  if (!Array.isArray(recorded) || recorded.length !== read.evidence.length
    || recorded.some((item) => !read.evidence.some((e) => item.ref === e.ref && item.fingerprint === e.fingerprint))) {
    throw new OpenwopError('conflict', 'No matching completed evidence read exists in this admitted run history.', 409, { reason: 'evidence_read_missing' });
  }
  return { read, events };
}

export function buildCrmSurface(scope: BundleScope): FeatureSurface {
  const tenantId = scope.tenantId;
  // ADR 0272 P4 — the run owner's durable principal is the visibility viewer for
  // run-context CRM reads (re-stamped on :fork, so filtered reads are replay-safe
  // w.r.t. the viewer). Absent for system runs ⇒ unfiltered (no human ⇒ no
  // territory scoping). Closes the surface read-leak the P4 review flagged.
  const viewer = scope.actingUserId;
  // The acting principal for every mutation this surface performs — a run,
  // never a human — so audit + host events attribute agent/workflow writes
  // distinctly from HTTP-route writes (ADR 0208 §2/§3).
  const actor = `run:${scope.runId ?? 'unknown'}`;
  // ADR 0627 D2 / ADR 0617 D1a — every lifecycle event a surface verb causes is
  // emitted INSIDE the entity service with this `{ actor, origin }`: the audit
  // row keeps the run actor, and the dispatcher's self-trigger guard skips a
  // binding on the emitting run's own workflow / chain lineage (a chain that
  // creates a contact must not start a second run of itself via
  // `host.crm.contact.created`).
  const origin: HostEventOrigin = {
    ...(scope.runId ? { runId: scope.runId } : {}),
    ...(scope.workflowId ? { workflowId: scope.workflowId } : {}),
    ...(scope.chainId ? { chainId: scope.chainId } : {}),
  };
  const emit = { actor, origin } as const;

  /** Tenant-guarded contact fetch for a WRITE (mirrors `routes.ts`'s
   *  `writableContact` before every contact PATCH — `getContact` itself carries no
   *  tenant check). Refuses a tombstoned (merged-away) contact — "guard tombstoned
   *  contacts". ADR 1256 D2 (#7117 post-merge review): a run acting for a person
   *  writes only the contacts that person may change — another client's contact is
   *  the same 404 a missing one is, a read-only one 403. A sub-workflow follows
   *  the run that started it; a run nobody is behind resolves as `SEES_ALL`. */
  async function loadOwnedContact(contactId: string) {
    const c = await ctGetContact(contactId);
    const owned = c && c.tenantId === tenantId && !c.mergedInto ? c : null;
    return requireWritableContact(await contactViewerForRun(scope), owned, contactId);
  }

  /** Link validators bound to this scope's tenant(+org) (CRMGAP-11); a contact must be
   *  one the run's person can see, and not another client's (ADR 1256 D2). */
  const linkViewer = () => contactViewerForRun(scope);
  const linkValidators = (orgId: string) => callerLinkValidators(linkViewer, tenantId, orgId);

  /** ADR 0272 Wave 2 — a linked deal/company (on a new activity/task) must be
   *  visible to the run owner, else a uniform 404 (closes the existence oracle +
   *  the write to an unseen record's timeline). No-op for system runs (no viewer). */
  const assertLinkVisible = async (orgId: string, links: { dealId?: string; companyId?: string }): Promise<void> => {
    if (viewer === undefined) return;
    if (links.dealId) {
      const d = await getDeal(tenantId, orgId, links.dealId);
      const vis = d ? await filterVisibleCrmRecords({ tenantId, orgId, target: 'deal', callerSubject: viewer, rows: [d], idOf: (x) => x.dealId }) : [];
      if (!d || vis.length === 0) throw new OpenwopError('not_found', 'Deal not found.', 404, { dealId: links.dealId });
    }
    if (links.companyId) {
      const c = await getCompany(tenantId, orgId, links.companyId);
      const vis = c ? await filterVisibleCrmRecords({ tenantId, orgId, target: 'company', callerSubject: viewer, rows: [c], idOf: (x) => x.companyId }) : [];
      if (!c || vis.length === 0) throw new OpenwopError('not_found', 'Company not found.', 404, { companyId: links.companyId });
    }
  };

  return {
    // ── Reads (unchanged) ──────────────────────────────────────────────────
    listCompanies: async (args) => {
      const companies = await listCompanies(tenantId, str(args.orgId), optStr(args.q), viewer);
      return { companies: companies.map(project) };
    },
    getCompany: async (args) => {
      const company = await getCompany(tenantId, str(args.orgId), str(args.companyId));
      if (company && viewer !== undefined) {
        const vis = await filterVisibleCrmRecords({ tenantId, orgId: str(args.orgId), target: 'company', callerSubject: viewer, rows: [company], idOf: (c) => c.companyId });
        if (vis.length === 0) return { company: projectOne(null) };
      }
      return { company: projectOne(company) };
    },
    listDeals: async (args) => {
      const filter: { pipelineId?: string; stageId?: string; companyId?: string; q?: string } = {};
      if (optStr(args.pipelineId)) filter.pipelineId = str(args.pipelineId);
      if (optStr(args.stageId)) filter.stageId = str(args.stageId);
      if (optStr(args.companyId)) filter.companyId = str(args.companyId);
      if (optStr(args.q)) filter.q = str(args.q);
      const deals = await listDeals(tenantId, str(args.orgId), filter, viewer);
      return { deals: deals.map(project) };
    },
    getDeal: async (args) => {
      const deal = await getDeal(tenantId, str(args.orgId), str(args.dealId));
      // single-get honors visibility too (returns not-found when out of scope)
      if (deal && viewer !== undefined) {
        const vis = await filterVisibleCrmRecords({ tenantId, orgId: str(args.orgId), target: 'deal', callerSubject: viewer, rows: [deal], idOf: (d) => d.dealId });
        if (vis.length === 0) return { deal: projectOne(null) };
      }
      return { deal: projectOne(deal) };
    },
    listTasks: async (args) => {
      const filter: { status?: string; dealId?: string } = {};
      if (optStr(args.status)) filter.status = str(args.status);
      if (optStr(args.dealId)) filter.dealId = str(args.dealId);
      // ADR 0837 D5 — tasks on deals/companies the run's person cannot see are not
      // listed (this method also backs the chat tool `crm.list-tasks`).
      const tasks = await filterByLinkedVisibility(tenantId, str(args.orgId), viewer, await listTasks(tenantId, str(args.orgId), filter));
      return { tasks: tasks.map(project) };
    },

    /** ADR 0211 §2 — a saved segment's LIVE membership, evaluated against the
     *  tenant rolodex on every call (never materialized). Tenant-guarded
     *  (`resolveSegmentMembers` 404s a foreign/missing segmentId). */
    // ADR 0265 / CDP-C — the segment-author copilot's closed-world grounding: the
    // legal vocabulary + a non-throwing validate for its draft→validate loop.
    segmentVocabulary: async () => ({ ...segmentVocabulary() }),
    validateSegment: async (args) => ({ ...validateSegmentDraft(args.filters) }),
    listSegmentMembers: async (args) => {
      // ADR 1256 D2 — the acting person's visible contacts only (no person: all).
      const v = await contactViewerForRun(scope);
      const members = await resolveSegmentMembers(tenantId, requireStr(args.segmentId, 'segmentId'), v.all ? undefined : (c) => canSeeContact(v, c));
      return { members: members.map(project) };
    },
    // ADR 0265 / CDP-C — the segment-author copilot's PERSIST leg (the draft→
    // validate→persist trio, mirroring workflow-author). Closed-world gate: the
    // draft is re-validated server-side and a NON-valid draft is refused WITHOUT
    // a write (fail-closed, structured errors — never persist a bad segment).
    // A saved segment is a filter; it is inert until wired to activation
    // (journeys/reverse-ETL, separately consent-gated per the CDP Gate-0 order).
    persistSegment: async (args) => {
      const check = validateSegmentDraft(args.filters);
      if (!check.valid) return { success: false, errors: check.errors };
      const segment = await createSegment({
        tenantId,
        name: requireStr(args.name, 'name'),
        filters: check.filters,
        createdBy: actor,
        ...(optStr(args.segmentId) ? { segmentId: optStr(args.segmentId)! } : {}),
        ...emit,
      });
      return { success: true, segment: { segmentId: segment.segmentId, name: segment.name, filters: segment.filters } };
    },

    /** ADR 0251 — suppression-cause analytics (counts by reason + source, no
     *  addresses). A pure read projection; chat-drivable via the CRM node. */
    suppressionSummary: async () => ({ summary: await svcSuppressionSummary(tenantId) }),

    // ── Mutations (ADR 0208 §2) ─────────────────────────────────────────────

    /** Idempotent by `contactId` (ADR 0162) — a re-run/fork supplying the same
     *  explicit id returns the existing row unchanged rather than duplicating. The row
     *  must be one this run created, or one its person can see (ADR 1256 D2). */
    createContact: async (args) => {
      // ADR 0837 D4 / A11 — a run with no ACTOR (a webhook- or event-triggered
      // chain, even one a member armed) is an UNATTENDED lane like the public
      // ones, so it does not rebuild an erased subject's profile. Only a run
      // acting for a member is that member re-adding the person deliberately
      // (ADR 0464); a causing member is never a grant (ADR 0832 D3).
      const email = optStr(args.email);
      if (email && !scope.actingUserId) {
        const erasure = await subjectErasureState(tenantId, email);
        if (erasure === 'unreadable') throw new OpenwopError('internal_error', 'The erasure register could not be read, so the contact was not created. Retry the run.', 503, {});
        // CRM2CD-8 — a refusal that does not say WHY (an actorless run's output is
        // not an erasure oracle); operators see the reason in the erasure log.
        if (erasure === 'erased') throw new OpenwopError('conflict', 'An unattended run cannot create this contact.', 409, { reason: 'unattended_create_refused' });
      }
      // ADR-1346 D1 — a NEW contact needs room in the plan; a step repeated at the same id gets its row back.
      const contactId = optStr(args.contactId);
      if (!contactId || !(await ctGetContact(contactId))) {
        if (contactId && isSampleContactId(contactId)) throw new OpenwopError('validation_error', 'This contact id is reserved for sample data.', 400, { field: 'contactId' });
        await assertContactRoom(tenantId);
      }
      const contact = await ctCreateContact({
        tenantId,
        name: requireStr(args.name, 'name'),
        ...(optStr(args.email) ? { email: optStr(args.email) } : {}),
        ...(optStr(args.company) ? { company: optStr(args.company) } : {}),
        ...(parseStage(args.stage, { required: false }) ? { stage: parseStage(args.stage, { required: false }) } : {}),
        ...(optStr(args.owner) ? { owner: optStr(args.owner) } : {}),
        // CRM-2 — first-class attributes; the service validates fail-closed + upserts phone.
        ...(optStr(args.title) ? { title: optStr(args.title) } : {}),
        ...(optStr(args.address) ? { address: optStr(args.address) } : {}),
        ...(optStr(args.leadSource) ? { leadSource: optStr(args.leadSource) } : {}),
        ...(optStr(args.phone) ? { phone: optStr(args.phone) } : {}),
        ...(contactId ? { contactId } : {}),
        ...(scope.runId ? { createdByRun: scope.runId } : {}),
        // This step makes a contact with no client; once someone gives it one, that client's rule decides.
        mayReturnExisting: async (c) => (scope.runId !== undefined && c.createdByRun === scope.runId && !c.orgId) || canSeeContact(await contactViewerForRun(scope), c),
        ...emit,
      });
      return { success: true, contact: project(contact) };
    },

    /** ADR 0837 D7 — one contact, tenant-guarded; a merged-away contact is
     *  `null` (the `crm-ops.triage` read). ADR 1256 D2 — and `null` when the acting
     *  person cannot see it (its client is not theirs, or it is not assigned and they
     *  are not a workspace admin); a run with no acting person sees every contact. */
    getContact: async (args) => {
      const c = await ctGetContact(requireStr(args.contactId, 'contactId'));
      const ok = c && c.tenantId === tenantId && !c.mergedInto && canSeeContact(await contactViewerForRun(scope), c);
      return { contact: ok ? project(c) : null };
    },

    /** ADR 0837 D7 — record a triage result for THIS run (`superseded` when the
     *  contact's stamp names another run). Tenant write tier via the seam. */
    recordContactTriage: async (args) => {
      const contactId = requireStr(args.contactId, 'contactId');
      const score = typeof args.score === 'number' && Number.isFinite(args.score) ? Math.max(0, Math.min(100, args.score)) : undefined;
      const priority = args.priority === 'low' || args.priority === 'normal' || args.priority === 'high' ? args.priority : undefined;
      if (score === undefined || priority === undefined) {
        throw new OpenwopError('validation_error', 'A triage result needs a numeric `score` and a `priority` of low, normal or high.', 400, { field: score === undefined ? 'score' : 'priority' });
      }
      if (!scope.runId) throw new OpenwopError('validation_error', 'recordContactTriage runs inside a run.', 400, {});
      const variant = args.variant === 'basic' || args.variant === 'enriched' ? args.variant : null;
      const outcome = await recordContactTriageResult(tenantId, contactId, scope.runId, { variant, score, priority });
      return { success: true, recorded: outcome === 'recorded', outcome };
    },

    /** ADR 0954 D2 — grade one lead for THIS run. Org write tier via the seam
     *  (`args.orgId`); the `crm.lead-intelligence` sub-toggle is AND-ed with `crm`
     *  here, and the run's host-written lead stamp must name the same client and
     *  contact (a run started for client A cannot grade client B's lead). Writes
     *  only when this run is the one the dispatch stamped (`superseded` otherwise). */
    gradeLead: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const contactId = requireStr(args.contactId, 'contactId');
      await assertLeadIntelEnabled(scope, 'Lead intelligence is not enabled for this workspace.');
      if (!scope.runId) throw new OpenwopError('validation_error', 'gradeLead runs inside a run.', 400, {});
      const run = await hostExtStorage().getRun(scope.runId);
      const stamp = (run?.tenantId === tenantId ? (run.metadata as Record<string, unknown> | undefined)?.[LEAD_INTEL_RUN_STAMP] : undefined) as { orgId?: unknown; contactId?: unknown; bindingId?: unknown; modelId?: unknown; modelVersion?: unknown; modelHash?: unknown; definitionHash?: unknown } | undefined;
      if (!stamp || stamp.orgId !== orgId || stamp.contactId !== contactId) {
        throw new OpenwopError('forbidden_scope', 'This run was not started to grade this lead.', 403, { reason: 'wrong_client' });
      }
      if (typeof stamp.bindingId !== 'string' || !stamp.bindingId || typeof stamp.modelId !== 'string' || !stamp.modelId || typeof stamp.modelVersion !== 'number'
        || !Number.isInteger(stamp.modelVersion) || stamp.modelVersion < 0 || typeof stamp.modelHash !== 'string'
        || !/^[a-f0-9]{64}$/.test(stamp.modelHash) || typeof stamp.definitionHash !== 'string' || !/^[a-f0-9]{64}$/.test(stamp.definitionHash)
        || (args.modelId !== undefined && args.modelId !== stamp.modelId)
        || (args.modelVersion !== undefined && args.modelVersion !== stamp.modelVersion)) {
        throw new OpenwopError('forbidden_scope', 'This run has no matching frozen scoring model.', 403, { reason: 'model_pin_mismatch' });
      }
      const { outcome, grade } = await gradeLeadForRun({
        tenantId, orgId, contactId, runId: scope.runId,
        pinned: { bindingId: stamp.bindingId, modelId: stamp.modelId, version: stamp.modelVersion, contentHash: stamp.modelHash },
      });
      return { success: true, outcome, recorded: outcome === 'recorded', band: grade.band, score: grade.score, modelId: grade.modelId, modelVersion: grade.modelVersion, truncated: grade.truncated };
    },

    /** Freeze evidence on the existing erasable primary; persist only hashes in
     * the node event. This is an org writer, not an unrecorded read cache. */
    leadEvidence: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId'); const contactId = requireStr(args.contactId, 'contactId');
      const frame = await qualificationFrame(scope, scope.runId, orgId, contactId, { modelId: args.modelId, modelVersion: args.modelVersion });
      if (frame.replay) throw new OpenwopError('conflict', 'The replay engine must serve the completed evidence outcome.', 409, { reason: 'replay_source_missing' });
      const evidence = await readLeadEvidence(tenantId, orgId, contactId);
      if (!evidence) throw new OpenwopError('not_found', 'Lead not found.', 404, {});
      const frozen = await freezeQualificationRead(tenantId, orgId, contactId, frame.runId, frame.pin, evidence);
      if (!frozen) throw new OpenwopError('conflict', 'Qualification was superseded or erased.', 409, {});
      return { success: true, modelId: frame.pin.modelId, modelVersion: frame.pin.modelVersion, criteria: frame.content.criteria,
        evidence: frozen.evidence.map(({ kind, ref, fingerprint }) => ({ kind, ref, fingerprint })), refs: frozen.evidence.map((e) => e.ref) };
    },

    /** Raw text is transient model input, owned and erased on the grade primary.
     * A strict replay reads the exact source snapshot; branch forks cannot write. */
    qualificationEvidence: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId'); const contactId = requireStr(args.contactId, 'contactId');
      const frame = await qualificationFrame(scope, scope.runId, orgId, contactId, { modelId: args.modelId, modelVersion: args.modelVersion });
      const { read } = await recordedQualificationRead(tenantId, orgId, contactId, frame);
      return { criteria: frame.content.criteria, evidenceBlock: wrapForLLMPrompt({ contentTrust: 'untrusted', source: 'crm.lead-evidence', eventType: 'lead.evidence',
        payload: read.evidence.map((e) => `[${e.ref}] (${e.kind}) ${e.label}: ${e.text}`).join('\n') || '(no evidence)' }) };
    },

    recordAssessment: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId'); const contactId = requireStr(args.contactId, 'contactId');
      const frame = await qualificationFrame(scope, scope.runId, orgId, contactId, { modelId: args.modelId, modelVersion: args.modelVersion });
      const { read, events } = await recordedQualificationRead(tenantId, orgId, contactId, frame);
      const fresh = frame.replay ? new Map(read.evidence.map((e) => [e.ref, e.fingerprint]))
        : new Map((await readLeadEvidence(tenantId, orgId, contactId) ?? []).map((e) => [e.ref, e.fingerprint]));
      const readRefs = new Set(read.evidence.map((e) => e.ref));
      const live = new Set(read.evidence.filter((e) => fresh.get(e.ref) === e.fingerprint).map((e) => e.ref));
      const checked = validateAssessment(frame.content.criteria, args.assessment, readRefs, live);
      if (!checked.ok) return { success: true, ok: false, errors: checked.errors };
      if (frame.replay) {
        const node = frame.definition.nodes.find((n) => n.typeId.split('@')[0] === 'feature.crm.nodes.assess-lead');
        const event = events.find((ev) => ev.type === 'node.completed' && ev.nodeId === node?.nodeId);
        const result = (event?.payload as { outputs?: { outcome?: unknown; answers?: unknown; adjustment?: unknown } } | undefined)?.outputs;
        if (!result || !['recorded', 'replayed', 'superseded'].includes(String(result.outcome)) || typeof result.answers !== 'number'
          || !['none', 'pending'].includes(String(result.adjustment))) throw new OpenwopError('conflict', 'The source assessment outcome is unavailable.', 409, { reason: 'replay_source_missing' });
        return { success: true, ok: true, outcome: result.outcome, answers: result.answers, adjustment: result.adjustment };
      }
      const { outcome, assessment } = await svcRecordAssessment({ tenantId, orgId, contactId, runId: frame.runId, modelId: frame.pin.modelId,
        modelVersion: frame.pin.modelVersion, modelHash: frame.pin.modelHash, ...checked.value }, frame.pin);
      return { success: true, ok: true, outcome, answers: assessment?.answers.length ?? 0, adjustment: assessment?.adjustment ?? 'none' };
    },

    /** ADR 0954 D5 — route one lead for THIS run. Same gates as `gradeLead` (the
     *  sub-toggle AND `crm`, the run's lead stamp naming this client and lead,
     *  `workspace:write` on the client through the seam). Ledgered on
     *  (contactId, routingEpoch), so a re-execution returns the recorded choice. */
    routeLead: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const contactId = requireStr(args.contactId, 'contactId');
      const routingEpoch = typeof args.routingEpoch === 'number' && Number.isInteger(args.routingEpoch) && args.routingEpoch > 0 ? args.routingEpoch : 0;
      if (!routingEpoch) throw new OpenwopError('validation_error', '`routingEpoch` must be a positive integer.', 400, { field: 'routingEpoch' });
      const runId = await assertLeadRun(scope, scope.runId, orgId, contactId, routingEpoch);
      // Exclusions come only from the host's frozen source-child stamp, never
      // from node args or caller metadata. The primary compares the same hash.
      const stamp = (await hostExtStorage().getRun(runId))?.metadata?.[LEAD_INTEL_RUN_STAMP] as Record<string, unknown> | undefined;
      const rawHashes = stamp?.excludeOwnerHashes;
      if (rawHashes !== undefined && (!Array.isArray(rawHashes) || rawHashes.length > 20 || rawHashes.some((h) => typeof h !== 'string' || !/^[a-f0-9]{64}$/.test(h)))) throw new OpenwopError('forbidden_scope', 'The routing exclusions are invalid.', 403, { reason: 'routing_exclusion_mismatch' });
      const excludeOwnerHashes = rawHashes as string[] | undefined;
      const { decision, replayed } = await svcRouteLead({ tenantId, orgId, contactId, routingEpoch, runId, excludeOwnerHashes, origin });
      return {
        success: true, replayed, chosen: decision.chosen, unassigned: decision.chosen === null, ruleId: decision.ruleId, strategy: decision.strategy, policyVersion: decision.policyVersion, skipped: decision.skipped.length,
        // ADR 0954 D6 — the first-touch clock's inputs, frozen in this node's recorded output.
        sla: decision.sla ?? null,
      };
    },

    /** ADR 0954 D6 — has the routed owner touched the lead since assignment
     *  in this routing round (an owner activity, or a booking)? A READ. */
    checkFirstTouch: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const contactId = requireStr(args.contactId, 'contactId');
      const routingEpoch = typeof args.routingEpoch === 'number' && Number.isInteger(args.routingEpoch) ? args.routingEpoch : 0;
      await assertLeadRun(scope, scope.runId, orgId, contactId, routingEpoch);
      const out = await svcCheckFirstTouch(tenantId, orgId, contactId, routingEpoch);
      return { success: true, touched: out.touched, ...(out.firstTouchAt ? { firstTouchAt: out.firstTouchAt } : {}) };
    },

    /** ADR 0954 D6 — fire one speed-to-lead rung (1 remind, 2 escalate or
     *  re-route, 3 report), once per (routing round, rung). */
    slaRung: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const contactId = requireStr(args.contactId, 'contactId');
      const routingEpoch = typeof args.routingEpoch === 'number' && Number.isInteger(args.routingEpoch) ? args.routingEpoch : 0;
      const runId = await assertLeadRun(scope, scope.runId, orgId, contactId, routingEpoch);
      const rung = args.rung === 1 || args.rung === 2 || args.rung === 3 ? args.rung : null;
      if (!rung) throw new OpenwopError('validation_error', '`rung` is 1, 2 or 3.', 400, { field: 'rung' });
      const out = await fireSlaRung({ tenantId, orgId, contactId, routingEpoch, rung, runId, ...(scope.orgScopeSubject ? { causedBy: scope.orgScopeSubject } : {}) });
      return { success: true, rung, outcome: out.outcome, fired: out.fired, continueClock: clockContinues(out.outcome), sla: (await getLeadRoutingDecision(tenantId, orgId, contactId, routingEpoch))?.sla ?? null };
    },

    /** Tombstone-guarded (mergedInto refused, mirrors `routes.ts`). */
    updateContactStage: async (args) => {
      const contactId = requireStr(args.contactId, 'contactId');
      const stage = parseStage(args.stage, { required: true });
      await loadOwnedContact(contactId);
      const updated = await ctUpdateContact(contactId, { stage }, emit);
      return { success: true, contact: projectOne(updated) };
    },

    /** Tombstone-guarded. */
    updateContactOwner: async (args) => {
      const contactId = requireStr(args.contactId, 'contactId');
      const owner = requireStr(args.owner, 'owner');
      await loadOwnedContact(contactId);
      const updated = await ctUpdateContact(contactId, { owner }, emit);
      return { success: true, contact: projectOne(updated) };
    },

    /** ADR 0209 §3 lead conversion — `convertService.convertContact` already
     *  guards the tombstone + is idempotent-by-outcome (a re-convert finds the
     *  existing open deal rather than creating a duplicate). */
    convertContact: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const contactId = requireStr(args.contactId, 'contactId');
      // ADR 1256 D2 (#7117 post-merge review) — the SAME guard the HTTP convert
      // runs: the acting person must be able to change the contact, another
      // client's contact is refused, and a not-assigned one is assigned to `orgId`.
      await claimContactForClient({ tenantId, orgId, contactId, viewer: await contactViewerForRun(scope), actor });
      const result = await svcConvertContact({
        tenantId,
        orgId,
        contactId,
        actor,
        ...(optStr(args.companyName) ? { companyName: optStr(args.companyName) } : {}),
        ...(optStr(args.pipelineId) ? { pipelineId: optStr(args.pipelineId) } : {}),
        ...(optStr(args.dealTitle) ? { dealTitle: optStr(args.dealTitle) } : {}),
        origin,
      });
      // Wave 2 MEDIUM 1 — a convert that MATCHED a pre-existing company/deal must
      // not project that record's content back to a viewer who cannot see it
      // (get-or-create-by-name would otherwise be a cross-territory read oracle).
      // Newly-CREATED records are always returned (the caller just made them).
      const companyVisible = viewer === undefined || result.created.company
        || (await filterVisibleCrmRecords({ tenantId, orgId, target: 'company', callerSubject: viewer, rows: [result.company], idOf: (c) => c.companyId })).length > 0;
      const dealVisible = viewer === undefined || result.created.deal
        || (await filterVisibleCrmRecords({ tenantId, orgId, target: 'deal', callerSubject: viewer, rows: [result.deal], idOf: (d) => d.dealId })).length > 0;
      return {
        success: true,
        contact: project(result.contact),
        company: companyVisible ? project(result.company) : null,
        deal: dealVisible ? project(result.deal) : null,
        created: result.created,
      };
    },

    /** Idempotent by `companyId` (ADR 0162). */
    createCompany: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const company = await crmCreateCompany({
        tenantId,
        orgId,
        name: requireStr(args.name, 'name'),
        ...(optStr(args.domain) ? { domain: optStr(args.domain) } : {}),
        // CRM-2 — the service validates fail-closed; forward numeric firmographics as-is.
        ...(typeof args.size === 'number' ? { size: args.size } : {}),
        ...(typeof args.revenue === 'number' ? { revenue: args.revenue } : {}),
        createdBy: actor,
        ...(optStr(args.companyId) ? { companyId: optStr(args.companyId) } : {}),
        ...emit,
      });
      return { success: true, company: project(company) };
    },

    /** Idempotent by `dealId` (ADR 0162). Link validators enforce the same
     *  org/tenant scoping the org routes rely on. */
    createDeal: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const deal = await crmCreateDeal({
        tenantId,
        orgId,
        title: requireStr(args.title, 'title'),
        ...(typeof args.amount === 'number' && Number.isFinite(args.amount) ? { amount: args.amount } : {}),
        ...(optStr(args.companyId) ? { companyId: optStr(args.companyId) } : {}),
        ...(optStr(args.contactId) ? { contactId: optStr(args.contactId) } : {}),
        ...(optStr(args.pipelineId) ? { pipelineId: optStr(args.pipelineId) } : {}),
        ...(optStr(args.stageId) ? { stageId: optStr(args.stageId) } : {}),
        ...(optStr(args.closeDate) ? { closeDate: optStr(args.closeDate) } : {}),
        createdBy: actor,
        ...linkValidators(orgId),
        ...(optStr(args.dealId) ? { dealId: optStr(args.dealId) } : {}),
        ...emit,
      });
      return { success: true, deal: project(deal) };
    },

    /** `crmEntitiesService.updateDeal` already tenant+org-guards (returns null
     *  on a miss) — same guard the routes rely on. ADR 0627 D2: `stage-changed`
     *  and `won`/`lost` are decided INSIDE `updateDeal` on the landed row (a
     *  move to the same stage, or onto a stage the deal already won on, is not
     *  a transition — this verb used to re-emit both unconditionally). */
    moveDealStage: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const dealId = requireStr(args.dealId, 'dealId');
      const stageId = requireStr(args.stageId, 'stageId');
      // Wave 2 — territory-scoped WRITE: a run may only move a deal its owner can see.
      if (viewer !== undefined) {
        const deal = await getDeal(tenantId, orgId, dealId);
        const vis = deal ? await filterVisibleCrmRecords({ tenantId, orgId, target: 'deal', callerSubject: viewer, rows: [deal], idOf: (d) => d.dealId }) : [];
        if (!deal || vis.length === 0) throw new OpenwopError('not_found', 'Deal not found.', 404, { dealId });
      }
      const updated = await crmUpdateDeal(tenantId, orgId, dealId, { stageId }, linkValidators(orgId), actor, { origin });
      if (!updated) throw new OpenwopError('not_found', 'Deal not found.', 404, { dealId });
      return { success: true, deal: project(updated) };
    },

    /** Idempotent by `taskId` (ADR 0162). */
    createTask: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      // ADR 0882 D4 (CSMWF-7) — a task can name the company it is about (visible
      // to the run's person, existing in this org) and a member assignee. The
      // member check is THIS lane's: the org route and the demo seed still write
      // free-text assignees (recorded residue, not claimed closed).
      const companyId = optStr(args.companyId);
      const assignee = optStr(args.assignee);
      if (assignee && !(await isWorkspaceMember(assignee, tenantId))) {
        throw new OpenwopError('validation_error', 'That person cannot be assigned: they are not a member of this workspace.', 422, { field: 'assignee', reason: 'invalid_assignee' });
      }
      await assertLinkVisible(orgId, { ...(optStr(args.dealId) ? { dealId: optStr(args.dealId) } : {}), ...(companyId ? { companyId } : {}) });
      const task = await crmCreateTask({
        tenantId,
        orgId,
        title: requireStr(args.title, 'title'),
        ...(optStr(args.dueDate) ? { dueDate: optStr(args.dueDate) } : {}),
        ...(optStr(args.dealId) ? { dealId: optStr(args.dealId) } : {}),
        ...(companyId ? { companyId } : {}),
        ...(assignee ? { assignee } : {}),
        createdBy: actor,
        validators: linkValidators(orgId),
        ...(optStr(args.taskId) ? { taskId: optStr(args.taskId) } : {}),
        ...emit,
      });
      // ADR 0837 D5 / A6 — an explicit `taskId` naming an EXISTING task returns that
      // row; it must not hand back a task linked to a record the person cannot see.
      await assertLinkedRowVisible(tenantId, orgId, viewer, task, { message: 'Task not found.', details: { taskId: task.taskId } });
      return { success: true, task: project(task) };
    },

    /** `crmEntitiesService.updateTask` tenant+org-guards via `getTask` — same
     *  guard the routes rely on. */
    completeTask: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const taskId = requireStr(args.taskId, 'taskId');
      // ADR 0837 D5 / A6 — the same 404 as a missing task when it hangs off a record
      // the run's person cannot see (it returned the full row).
      const current = await getTask(tenantId, orgId, taskId);
      if (current) await assertLinkedRowVisible(tenantId, orgId, viewer, current, { message: 'Task not found.', details: { taskId } });
      const updated = await crmUpdateTask(tenantId, orgId, taskId, { status: 'done' }, emit); // `completed` iff the status flipped — inside the service
      if (!updated) throw new OpenwopError('not_found', 'Task not found.', 404, { taskId });
      return { success: true, task: project(updated) };
    },

    /** Append-only — idempotent by `activityId` (ADR 0162). */
    logActivity: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const kind = requireStr(args.kind, 'kind');
      await assertLinkVisible(orgId, { ...(optStr(args.dealId) ? { dealId: optStr(args.dealId) } : {}), ...(optStr(args.companyId) ? { companyId: optStr(args.companyId) } : {}) });
      const activity = await crmCreateActivity({
        tenantId,
        orgId,
        // crmCreateActivity validates `kind` against ACTIVITY_KINDS itself.
        kind: kind as Parameters<typeof crmCreateActivity>[0]['kind'],
        body: requireStr(args.body, 'body'),
        ...(optStr(args.dealId) ? { dealId: optStr(args.dealId) } : {}),
        ...(optStr(args.contactId) ? { contactId: optStr(args.contactId) } : {}),
        ...(optStr(args.companyId) ? { companyId: optStr(args.companyId) } : {}),
        createdBy: actor,
        validators: linkValidators(orgId),
        ...(optStr(args.activityId) ? { activityId: optStr(args.activityId) } : {}),
        ...emit,
      });
      return { success: true, activity: project(activity) };
    },

    // ── Booking links (ADR 0402 §a) ─────────────────────────────────────────

    /** Idempotent by `bookingLinkId` (ADR 0162) — a re-run/fork supplying the
     *  same deterministic id returns the existing link unchanged. The public
     *  slot-claim path is NOT node-driven (a visitor action), so no claim verb. */
    createBookingLink: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      // ADR 0837 D6 / A12 — an EXPLICIT owner other than the run's person must be
      // an org member; the default (`viewer ?? actor`) is not re-checked.
      const explicitOwner = optStr(args.ownerUserId);
      if (explicitOwner !== undefined) await assertBookingOwnerEligible(tenantId, orgId, explicitOwner, viewer);
      const link = await svcCreateBookingLink({
        tenantId,
        orgId,
        ownerUserId: explicitOwner ?? (viewer ?? actor),
        title: requireStr(args.title, 'title'),
        ...(optStr(args.description) ? { description: optStr(args.description) } : {}),
        ...(optStr(args.status) ? { status: optStr(args.status) as BookingLinkStatus } : {}),
        timezone: requireStr(args.timezone, 'timezone'),
        weeklyHours: args.weeklyHours,
        durations: args.durations,
        ...(typeof args.bufferBeforeMin === 'number' ? { bufferBeforeMin: args.bufferBeforeMin } : {}),
        ...(typeof args.bufferAfterMin === 'number' ? { bufferAfterMin: args.bufferAfterMin } : {}),
        ...(typeof args.minNoticeMin === 'number' ? { minNoticeMin: args.minNoticeMin } : {}),
        ...(typeof args.maxAdvanceDays === 'number' ? { maxAdvanceDays: args.maxAdvanceDays } : {}),
        ...(optStr(args.videoLink) ? { videoLink: optStr(args.videoLink) } : {}),
        ...(optStr(args.location) ? { location: optStr(args.location) } : {}),
        createdBy: actor,
        ...(optStr(args.slug) ? { slug: optStr(args.slug) } : {}),
        ...(optStr(args.bookingLinkId) ? { bookingLinkId: optStr(args.bookingLinkId) } : {}),
        ...emit,
      });
      return { success: true, bookingLink: project(link) };
    },

    /** Org-scoped read of a link's bookings (or all bookings in the org). */
    listBookings: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const filter: { bookingLinkId?: string; status?: BookingStatus } = {};
      if (optStr(args.bookingLinkId)) filter.bookingLinkId = optStr(args.bookingLinkId);
      if (optStr(args.status) === 'confirmed' || optStr(args.status) === 'cancelled') filter.status = optStr(args.status) as BookingStatus;
      const bookings = await svcListBookings(tenantId, orgId, filter);
      return { bookings: bookings.map(project) };
    },

    // ── E-signature (ADR 0402 §b) ───────────────────────────────────────────

    /** Request signatures on a commerce quote / document. Idempotent by
     *  `signRequestId` (ADR 0162) — a fork/re-run returns the existing request
     *  without re-minting signer tokens or re-emailing. The signing base URL
     *  comes from the configured public origin (no request in a run context). */
    requestSignature: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const target = (args.target ?? {}) as { kind?: unknown; id?: unknown };
      const signersIn = Array.isArray(args.signers) ? args.signers : [];
      const signers = signersIn.map((s) => {
        const o = (s ?? {}) as Record<string, unknown>;
        return {
          email: requireStr(o.email, 'signers[].email'),
          ...(optStr(o.name) ? { name: optStr(o.name) } : {}),
          ...(typeof o.order === 'number' ? { order: o.order } : {}),
        };
      });
      const req = await svcRequestSignature({
        tenantId,
        orgId,
        target: { kind: requireStr(target.kind, 'target.kind'), id: requireStr(target.id, 'target.id') },
        signers,
        createdBy: actor,
        // ADR 0838 D3 — a document target is read-gated for the run's person.
        ...((scope.actingUserId ?? scope.orgScopeSubject) ? { reader: (scope.actingUserId ?? scope.orgScopeSubject)! } : {}),
        origin, // ADR 0617 D1a (review S3) — the run's `created` must not re-trigger its own binding
        baseUrl: process.env.OPENWOP_PUBLIC_BASE_URL?.trim().replace(/\/+$/, '') ?? '',
        ...(optStr(args.signRequestId) ? { signRequestId: optStr(args.signRequestId) } : {}),
      });
      // The sign SERVICE owns the lifecycle emits (created/signed/completed/…),
      // since most fire from public signer actions — so no double-emit here.
      const status = await svcGetSignatureStatus(tenantId, orgId, req.signRequestId);
      return { success: true, signRequest: status };
    },

    /** Status of a sign request (signers + audit + certificate URL). */
    getSignatureStatus: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const status = await svcGetSignatureStatus(tenantId, orgId, requireStr(args.signRequestId, 'signRequestId'));
      return { signRequest: status };
    },

    // ── Gmail inbox sync (ADR 0252 §5) ──────────────────────────────────────

    /** The gmail-sync node's read of its opt-in row — tenant-guarded (a
     *  foreign/missing syncId resolves `sync: null`, never a throw, so the
     *  node can fail gracefully rather than crash the run). */
    getGmailSyncForRun: async (args) => {
      const syncId = requireStr(args.syncId, 'syncId');
      const sync = await gsGetGmailSync(tenantId, syncId);
      // `status` / `pausedReason` ride out so the node can REFUSE a paused or
      // needs-reconsent sync itself (ADR 0627 D5(c)) — the scheduler fires the
      // workflow directly, bypassing `syncGmailNow`'s guard.
      return {
        sync: sync
          ? {
              orgId: sync.orgId,
              connectionId: sync.connectionId,
              cursor: sync.cursor ?? null,
              status: sync.status,
              pausedReason: sync.pausedReason ?? null,
              scan: sync.scan ?? null,
              unsettled: sync.unsettled ?? {},
            }
          : null,
      };
    },

    /** ADR 0627 D5(c) — the run's SELF-STOP: `paused` (reason `capped`, the
     *  only run-lane reason) or `needs-reconsent` (the pinned connection was
     *  refused at the broker). Disables the scheduler job in the same step.
     *  Closed-world on both fields; a foreign/missing syncId is a 404. */
    markGmailSyncRunStatus: async (args) => {
      const syncId = requireStr(args.syncId, 'syncId');
      const status = requireStr(args.status, 'status');
      if (status !== 'paused' && status !== 'needs-reconsent') {
        throw new OpenwopError('validation_error', 'status must be `paused` or `needs-reconsent`.', 400, { field: 'status' });
      }
      const pausedReason = optStr(args.pausedReason);
      if (status === 'paused' && pausedReason !== 'capped') {
        throw new OpenwopError('validation_error', 'a run-lane pause must carry pausedReason `capped`.', 400, { field: 'pausedReason' });
      }
      const updated = await gsMarkGmailSyncStatus(tenantId, syncId, status, status === 'paused' ? 'capped' : undefined);
      if (!updated) throw new OpenwopError('not_found', 'Gmail sync not found.', 404, { syncId });
      return { success: true, status: updated.status };
    },

    /** ADR 0627 D5 (review SHOULD-1/-3) — persist the pass's scan state:
     *  `scan` (a window `{ before, newest }` of ISO dates, or null to close it),
     *  `unsettled` (messageId → { passes ≥ 1, at? ISO }, ≤ GMAIL_SYNC_UNSETTLED_MAX
     *  ids) and `released` (ids the node stopped holding for — each is logged at
     *  warn by the service). Closed-world on every field. */
    recordGmailSyncScan: async (args) => {
      const syncId = requireStr(args.syncId, 'syncId');
      const isIso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
      let scan: { before: string; newest: string } | null | undefined;
      if (args.scan === null) scan = null;
      else if (args.scan !== undefined) {
        const w = args.scan as { before?: unknown; newest?: unknown };
        if (typeof w !== 'object' || !isIso(w.before) || !isIso(w.newest)) {
          throw new OpenwopError('validation_error', 'scan must be null or { before: ISO, newest: ISO }.', 400, { field: 'scan' });
        }
        scan = { before: w.before, newest: w.newest };
      }
      let unsettled: Record<string, GmailSyncUnsettled> | undefined;
      if (args.unsettled !== undefined) {
        const raw = args.unsettled as Record<string, { passes?: unknown; at?: unknown }>;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new OpenwopError('validation_error', 'unsettled must be an object keyed by messageId.', 400, { field: 'unsettled' });
        const ids = Object.keys(raw);
        if (ids.length > GMAIL_SYNC_UNSETTLED_MAX) throw new OpenwopError('validation_error', `unsettled holds at most ${GMAIL_SYNC_UNSETTLED_MAX} messages.`, 400, { field: 'unsettled', max: GMAIL_SYNC_UNSETTLED_MAX });
        unsettled = {};
        for (const id of ids) {
          const e = raw[id] ?? {};
          if (!id || typeof e !== 'object' || !Number.isInteger(e.passes) || (e.passes as number) < 1 || (e.at !== undefined && !isIso(e.at))) {
            throw new OpenwopError('validation_error', 'each unsettled entry is { passes: integer ≥ 1, at?: ISO }.', 400, { field: 'unsettled', messageId: id });
          }
          unsettled[id] = { passes: e.passes as number, ...(isIso(e.at) ? { at: e.at } : {}) };
        }
      }
      const released = Array.isArray(args.released) ? args.released.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
      const updated = await gsRecordGmailSyncScan(tenantId, syncId, { ...(scan !== undefined ? { scan } : {}), ...(unsettled !== undefined ? { unsettled } : {}), released });
      if (!updated) throw new OpenwopError('not_found', 'Gmail sync not found.', 404, { syncId });
      return { success: true };
    },

    /** Advance a sync's time cursor after a pass. */
    advanceGmailSyncCursor: async (args) => {
      const syncId = requireStr(args.syncId, 'syncId');
      const cursor = requireStr(args.cursor, 'cursor');
      const updated = await gsAdvanceGmailSyncCursor(tenantId, syncId, cursor);
      if (!updated) throw new OpenwopError('not_found', 'Gmail sync not found.', 404, { syncId });
      return { success: true };
    },

    /** Tenant-wide email → contact match (ADR 0252 §2 — never creates).
     *  ADR 1256 P3 — an address can be one contact per client, and this caller (the
     *  Gmail sync, a workspace member's mailbox) names no client. It matches the
     *  workspace's own (not-assigned) contact when there is one, else the contact of
     *  the ONE client that holds the address. Held by several clients only, it
     *  matches none: logging the mail on one of them would show that client's people
     *  mail that may be about another client. */
    findContactByEmail: async (args) => {
      const email = requireStr(args.email, 'email');
      // ADR 1256 D2 (#7117 post-merge review) — a run acting for a person matches
      // only a contact that person can see; an unseen match is no match.
      const visible = async (c: Contact | null): Promise<{ contactId: string | null }> => {
        if (!c) return { contactId: null };
        if (!canSeeContact(await contactViewerForRun(scope), c)) return { contactId: null };
        return { contactId: c.contactId };
      };
      const own = await ctFindContactByEmail(tenantId, email, {});
      if (own) return visible(own);
      const clients = new Set<string>();
      for (const id of await resolveContactIdsByIdentifier(tenantId, 'email', email)) {
        const holder = await ctGetContact(id);
        if (holder?.tenantId === tenantId && holder.orgId) clients.add(holder.orgId);
      }
      if (clients.size !== 1) return { contactId: null };
      return visible(await ctFindContactByEmail(tenantId, email, { orgId: [...clients][0]! }));
    },

    /** Append a metadata-only Gmail email activity (ADR 0252 §1) — idempotent
     *  by deterministic id, never throws on a bridge failure, and returns the
     *  TYPED outcome (`logged | duplicate | capped | failed`, ADR 0627 D5(b)) the
     *  node keys its cursor + self-pause on (see `gmailSyncService.appendGmailActivity`). */
    logGmailActivity: async (args) => {
      const orgId = requireStr(args.orgId, 'orgId');
      const contactId = requireStr(args.contactId, 'contactId');
      const messageId = requireStr(args.messageId, 'messageId');
      const threadId = requireStr(args.threadId, 'threadId');
      const direction = requireStr(args.direction, 'direction');
      if (direction !== 'in' && direction !== 'out') {
        throw new OpenwopError('validation_error', 'direction must be `in` or `out`.', 400, { field: 'direction' });
      }
      const at = requireStr(args.at, 'at');
      // Real link validators (contact must exist) + the cap enforced inside
      // appendGmailActivity — the surfaced verb is no more privileged than the
      // routed logActivity path (ADR 0252 §6 hardening; code-review MEDIUM-4).
      // `origin` (ADR 0617 D1a) — the run's own binding on `activity.logged` is skipped.
      // A synced mailbox names no client (see `findContactByEmail` above), so the contact
      // need only be one this run can see; its client is not compared with the sync's org.
      const validators = { ...makeLinkValidators(tenantId, orgId), validateContact: (id: string) => canLinkContact(linkViewer, tenantId, tenantId, id) };
      const outcome = await gsAppendGmailActivity(tenantId, orgId, { contactId, messageId, threadId, direction, at }, actor, validators, { origin });
      return { success: outcome === 'logged' || outcome === 'duplicate', outcome };
    },
  };
}
