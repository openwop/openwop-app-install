/**
 * CRM feature routes (host-extension, best-effort — ADR 0001 §4).
 *
 * Surface under /v1/host/openwop-app/crm:
 *   GET    /contacts            list the caller's contacts
 *   POST   /contacts            create a contact
 *   GET    /contacts/:id        one contact
 *   PATCH  /contacts/:id        update
 *   DELETE /contacts/:id        remove
 *   POST   /contacts/:id/triage start a triage run for the contact
 *
 * TOGGLE-GATED (backend authority — ADR §3.4): every route resolves the
 * caller's `crm` assignment server-side; when the feature is off (or beta and
 * the caller isn't in the cohort) the surface 404s, so a disabled feature is
 * indistinguishable from a non-existent one. The client cannot bypass this.
 *
 * REPLAY-SAFE VARIANT STAMP (ADR §3.4/§3.5 — corrected from the annotation
 * surface): triage stamps the resolved variant + bindings into
 * `run.metadata.featureVariant` at creation. run.metadata is copied by
 * `POST /v1/runs/{runId}:fork` (the fork spreads the source run), so the stamp
 * is read VERBATIM on replay/fork — never recomputed. (Annotations live in a
 * side table that fork does NOT copy, so they would be the wrong home.)
 */

import { listOrgs } from '../../host/accessControlService.js';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { startWorkflowRun } from '../../host/runStarter.js';
import { runClientReader } from '../../host/runClientAccess.js';
import { resolveLaunchWorkflow } from '../../host/resolveLaunchDefinition.js';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { createLogger } from '../../observability/logger.js';
import { getEventLog } from '../../executor/eventLog.js';
import { resolveOne, resolveToggle } from '../../host/featureToggles/service.js';
import type { ResolvedAssignment, ToggleSubject } from '../../host/featureToggles/types.js';
import { authorizeOrgScope, launchSubjectOf, requireString, requireTenantScope } from '../featureRoute.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { assertOrgScope, resolveEffectiveAccess, type Scope } from '../../host/accessControlService.js';
import { checkEntitlement } from '../../host/entitlementSeam.js';
import { computeLeadScore } from './leadScoreService.js';
import { CRM_TRIAGE_WORKFLOW_ID, triageVariantFor } from './triageDispatch.js';
import { crmMutated } from './emit.js';
import {
  contactVersion,
  assertContactRoom,
  contactPlanUse,
  createContact,
  deleteContact,
  getContact,
  listContacts,
  parseStage,
  setContactTriage,
  restoreContactTriage,
  updateContact,
  addContactIdentifier,
  removeContactIdentifier,
  assignContacts,
  type Contact,
} from './contactsService.js';
import { findDuplicateContacts, mergeContacts, unmergeContacts } from './crmMergeService.js';
import { matchCandidates } from './matchCandidatesService.js';
import { getMergeEvent, listMergeEvents, type MergeEvent } from './crmMergeEventsService.js';
import { dismissableBy, formSuggestionsFor, NO_FORM_CONTACT, patchFor } from './formContactMap.js';
import type { FieldDef } from './entities/fieldDefs.js';
import { dismissContactSuggestion } from '../forms/formsService.js';
import { canSeeContact, claimContactForClient, contactRefCheck, contactViewerForRequest, requireVisibleContact, requireWritableContact, visibleContacts, type ContactViewer } from './contactVisibility.js';
import { createContactMergeApproval } from '../../host/approvalService.js';
import { readContactTouches } from '../../host/contactTouches.js';
import { sessionsForContact } from '../analytics/identityLinkService.js';
import { convertContact } from './convertService.js';
import { toCsv, customFieldColumns } from './csvExport.js';
import {
  createContactFieldDef,
  deleteContactFieldDef,
  listContactFieldDefs,
  resolveContactCustomFields,
  type FieldType,
} from './crmEntitiesService.js';
import {
  listSegments,
  getSegment,
  createSegment,
  updateSegment,
  deleteSegment,
  resolveSegmentMembers,
  segmentEstimate,
  segmentInsights,
  segmentOverlap,
} from './segmentsService.js';
import { recordGovernanceDecision } from '../../host/governanceDecisionLog.js';
import { hashSubjectKey } from '../../host/subjectKeyHash.js';
import { listSuppressions, addSuppression, normalizeChannelAddress, normalizeEmail, releaseSuppression, suppressionSummary, SUPPRESSION_REASONS, type SuppressionReason } from './suppressionService.js';

const log = createLogger('features.crm');

/** The CRM toggle id — matches the feature id + the `feature.crm.*` packs. */
const TOGGLE_ID = 'crm';

function subjectOf(req: Request): ToggleSubject {
  const subject: ToggleSubject = { tenantId: req.tenantId ?? 'default' };
  if (req.principal?.principalId) subject.userId = req.principal.principalId;
  return subject;
}

/** Resolve the caller's CRM assignment; 404 when the feature isn't enabled for
 *  them (backend authority — a disabled feature has no surface). */
async function requireEnabled(req: Request): Promise<ResolvedAssignment> {
  // ADR 0819 §1 opt-out — this route applies the plan itself (`checkEntitlement`) to keep its distinct 403.
  const assignment = await resolveToggle(TOGGLE_ID, subjectOf(req));
  if (!assignment || !assignment.enabled) {
    throw new OpenwopError('not_found', 'CRM is not enabled for this tenant.', 404, { feature: TOGGLE_ID });
  }
  // ADR 0419 — CRM is a sellable-bundle feature; gate on the plan/bundle entitlement
  // at this shared choke (every tenant-scoped CRM route funnels through it). No-op
  // until an operator narrows PLAN_FEATURES with billing on. PUBLIC booking/sign
  // routes never reach here (they don't call requireEnabled — the ADR 0176 shopper
  // exemption). See convert below for the one handler that bypasses this.
  // ADR 0627 D3 (CRM-6): this is the READ gate only — every tenant-lane MUTATOR
  // additionally calls `requireTenantScope(req, 'workspace:write')` (the default
  // membership role is `viewer`, whose scopes are read-only).
  await checkEntitlement(req, TOGGLE_ID);
  return assignment;
}

function tenantOf(req: Request): string {
  return req.tenantId ?? 'default';
}

/** The caller's principal id — mirrors `routes/hostEvents.ts`'s `principalOf`. */
const principalOf = (req: Request): string => req.principal?.principalId ?? 'anonymous';

/**
 * CFP-1 — the req-less org-scope predicate shared by the sales-ops chat tools
 * (agentTools.ts) and the org-scoped routes. Mirrors the RBAC core of
 * `requireOrgScope` (featureRoute.ts): a subject holds `scope` in `orgId` iff
 * `resolveEffectiveAccess` (the SAME primitive the routes resolve through)
 * grants it. Fail-closed — an absent subject or a cross-tenant/foreign org
 * resolves to zero scopes (no membership under this tenant) ⇒ `false`. So the
 * agent tool and the HTTP route can never drift on who may read/write an org
 * (the campaign-intel `orgScopeGranted` precedent).
 */
export async function orgScopeGranted(tenantId: string, subject: string | undefined, orgId: string, scope: Scope): Promise<boolean> {
  const access = await resolveEffectiveAccess(tenantId, { subject, orgId });
  return access.scopes.includes(scope);
}

// ── ADR 1256 D2 — contacts per client: the route side of `contactVisibility.ts`. ──

/** A contact the caller may change: not theirs to see ⇒ 404, read-only ⇒ 403. */
async function writableContact(req: Request, contactId: string): Promise<Contact> {
  const c = await getContact(contactId);
  return requireWritableContact(await contactViewerForRequest(req), c && c.tenantId === tenantOf(req) ? c : null, contactId);
}

/** The caller's visibility as a segment filter; undefined when they see everything. */
async function visibleFilter(req: Request): Promise<((c: Contact) => boolean) | undefined> {
  const viewer = await contactViewerForRequest(req);
  return viewer.all ? undefined : (c) => canSeeContact(viewer, c);
}

/** D3 — a merge never joins two clients' contacts. One exception (P3): a workspace
 *  admin may merge a NOT-ASSIGNED contact into a client's contact. That is an
 *  assignment, which only an admin makes (D5), and then a merge inside one client; it
 *  is how an admin settles the pair a client's capture leaves beside an older
 *  not-assigned contact at the same address. The other way round would take a client's
 *  record out of its client, so it stays refused. */
async function requireMergeable(req: Request, survivor: Contact, source: Contact): Promise<void> {
  if ((survivor.orgId ?? null) === (source.orgId ?? null)) return;
  if (!source.orgId && survivor.orgId && (await contactViewerForRequest(req)).admin) return;
  throw new OpenwopError('conflict', 'These contacts belong to different clients and cannot be merged.', 409, { reason: 'contacts_in_different_clients' });
}

/** D4 — the client a new contact belongs to: write on the client named in the body,
 *  or, with none named, write on the workspace itself (a not-assigned contact is the
 *  workspace's own; a client's people must name their client). */
async function createOrgFor(req: Request): Promise<string | undefined> {
  const raw = (req.body as { orgId?: unknown } | undefined)?.orgId;
  const viewer = await contactViewerForRequest(req);
  if (raw === undefined || raw === null || raw === '') {
    if (viewer.rootWrite) return undefined;
    throw new OpenwopError('forbidden_scope', 'Choose the client this contact belongs to.', 403, { reason: 'client_required' });
  }
  const orgId = requireString(raw, 'orgId');
  if (viewer.all) return orgId; // createContact checks it is a client of this workspace
  if (!viewer.writable.has(orgId)) throw new OpenwopError('not_found', 'Client not found.', 404, { orgId });
  return orgId;
}

/** Match candidates, kept only when the caller can see both contacts of a pair. */
async function visibleCandidates(viewer: ContactViewer, found: Awaited<ReturnType<typeof matchCandidates>>): Promise<Awaited<ReturnType<typeof matchCandidates>>> {
  const seen = new Map<string, boolean>();
  const sees = async (id: string): Promise<boolean> => {
    if (!seen.has(id)) { const c = await getContact(id); seen.set(id, !!c && canSeeContact(viewer, c)); }
    return seen.get(id)!;
  };
  const candidates = [];
  for (const m of found.candidates) if ((await sees(m.a.contactId)) && (await sees(m.b.contactId))) candidates.push(m);
  return { ...found, candidates };
}

/** Merge events, kept only when the caller can see the surviving contact. */
async function visibleMergeEvents(viewer: ContactViewer, tenantId: string, events: MergeEvent[]): Promise<MergeEvent[]> {
  const out: MergeEvent[] = [];
  for (const ev of events) {
    const survivor = await getContact(ev.survivorId);
    if (survivor && survivor.tenantId === tenantId && canSeeContact(viewer, survivor)) out.push(ev);
  }
  return out;
}

/** An unmerge changes the survivor: the caller must be able to change it. A missing
 *  event falls through to the service's own 404. */
async function requireMergeEventWritable(req: Request, mergeEventId: string): Promise<void> {
  const ev = await getMergeEvent(tenantOf(req), mergeEventId);
  if (ev) await writableContact(req, ev.survivorId);
}

// requireString/parseStage: CRMGAP-11 — shared with orgRoutes.ts/surface.ts,
// imported above (`../featureRoute.js` / `./contactsService.js`) rather than
// duplicated here.

function patchString(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new OpenwopError('validation_error', `Field \`${field}\` MUST be a string, null, or omitted.`, 400, { field });
  }
  return value;
}

/** ADR 1275 — the most touches one contact read lists (the first is always kept). */
const CONTACT_TOUCHES_MAX = 200;

export function registerCrmRoutes(deps: RouteDeps): void {
  const { app, storage, hostSuite } = deps;

  // ── Suppression list (ADR 0217 / C3) — the tenant-wide do-not-contact
  //    overlay every marketing egress subtracts. Tenant-level like contacts. ──
  app.get('/host/openwop-app/crm/suppressions', async (req, res, next) => {
    try {
      await requireEnabled(req);
      res.json({ suppressions: await listSuppressions(tenantOf(req)) });
    } catch (err) { next(err); }
  });
  // ADR 0251 — suppression-cause analytics (a projection over the SAME rows, no
  //   parallel read model; counts + timestamps only, no addresses).
  app.get('/host/openwop-app/crm/suppressions/summary', async (req, res, next) => {
    try {
      await requireEnabled(req);
      res.json({ summary: await suppressionSummary(tenantOf(req)) });
    } catch (err) { next(err); }
  });
  app.post('/host/openwop-app/crm/suppressions', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const body = (req.body ?? {}) as Record<string, unknown>;
      const email = requireString(body.email, 'email');
      const reason = (typeof body.reason === 'string' ? body.reason : 'manual') as SuppressionReason;
      const actor = req.userId ?? req.principal?.principalId ?? 'unknown';
      const entry = await addSuppression(tenantOf(req), email, reason, actor, typeof body.note === 'string' ? body.note : undefined);
      res.status(201).json({ suppression: entry });
    } catch (err) { next(err); }
  });
  app.delete('/host/openwop-app/crm/suppressions/:email', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      // ADR 0655 D10 (EM-UX-23) — an OPERATOR may lift a bounce/complaint/unsubscribe
      // row with an explicit `?force=true` (the service refuses otherwise): the D3
      // preference page now REFUSES a suppressed recipient's re-grant and tells them
      // to ask the sender, so the sender needs a door. Attested + logged.
      const force = req.query.force === 'true';
      // ADR 0955 D2 — which row: `channel` (email when absent) and the client whose sender it
      // stops (absent: the workspace-wide row). The row key carries the tenant, so an org of
      // another workspace names no row.
      const { channel = 'email', senderOrgId } = req.query;
      if (channel !== 'email' && channel !== 'sms') throw new OpenwopError('validation_error', 'channel must be one of email | sms.', 400, { field: 'channel' });
      if (senderOrgId !== undefined && (typeof senderOrgId !== 'string' || !senderOrgId)) throw new OpenwopError('validation_error', 'senderOrgId must be an organization id.', 400, { field: 'senderOrgId' });
      // The reason the operator was shown: required with `force`, and a 409 when the row has changed.
      const shown = req.query.reason === undefined ? undefined : SUPPRESSION_REASONS.find((r) => r === req.query.reason);
      if (req.query.reason !== undefined && !shown) throw new OpenwopError('validation_error', `reason must be one of ${SUPPRESSION_REASONS.join(' | ')}.`, 400, { field: 'reason' });
      const { removed, suppression } = await releaseSuppression(tenantOf(req), req.params.email, { force, channel, ...(shown ? { shown } : {}), ...(senderOrgId ? { senderOrgId } : {}) });
      if (removed && force) {
        const actor = req.userId ?? req.principal?.principalId ?? 'unknown';
        log.info('suppression released by operator (forced)', { tenantId: tenantOf(req), actor });
        // The attestation outlives the log: who released whose refusal (the address as a hash).
        await recordGovernanceDecision({
          tenantId: tenantOf(req), kind: 'consent', outcome: 'allow', reason: 'suppression_released_by_attestation',
          subject: hashSubjectKey(tenantOf(req), channel === 'sms' ? normalizeChannelAddress('sms', req.params.email) : normalizeEmail(req.params.email)), principalId: actor,
        });
      }
      // `suppression` — the person's own opt-out, still standing after the hold was lifted.
      res.json({ removed, ...(suppression ? { suppression } : {}) });
    } catch (err) { next(err); }
  });

  app.get('/host/openwop-app/crm/contacts', async (req, res, next) => {
    try {
      await requireEnabled(req);
      // ADR 1256 D2 — only the contacts of clients the caller can read (all, for an admin).
      res.json({ contacts: visibleContacts(await contactViewerForRequest(req), await listContacts(tenantOf(req))) });
    } catch (err) {
      next(err);
    }
  });

  // ADR 0297 D3 — explainable lead score, computed on read (no stored score).
  app.get('/host/openwop-app/crm/contacts/:contactId/score', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const tenantId = tenantOf(req);
      const found = await getContact(req.params.contactId);
      const contact = requireVisibleContact(await contactViewerForRequest(req), found && found.tenantId === tenantId ? found : null, req.params.contactId);
      const orgId = typeof req.query.orgId === 'string' && req.query.orgId ? req.query.orgId : undefined;
      // ADR 0837 D6 — the order count reads THAT org's orders, so the caller must
      // be able to read the org (a non-member answered with a member's view).
      // Same predicate as every org-scoped door; a refusal is a uniform 404.
      if (orgId && req.principal?.tenants?.includes('*') !== true) { // CRM2CD-9 — the wildcard operator, as requireTenantScope honours it
        try {
          await assertOrgScope(tenantId, (await resolveCallerUser(req)).userId, orgId, 'workspace:read');
        } catch (err) {
          if (err instanceof OpenwopError && (err.code === 'forbidden_scope' || err.code === 'not_found')) {
            throw new OpenwopError('not_found', 'Contact not found.', 404, {});
          }
          throw err;
        }
      }
      res.json(await computeLeadScore(tenantId, contact.contactId, orgId));
    } catch (err) { next(err); }
  });

  // ADR 1275 (Campaign Studio CRM-03) — the contact's first, last and every
  // campaign touch: the marketing visits (UTMs, an ad click, an email click) of the
  // sessions deterministically linked to the contact (a form submit, an email click;
  // ADR 0226/0857). Read at request time from the analytics events, like the touch
  // paths (ADR 0956: no derived store to erase). A touch is shown only from an org
  // the caller may see the contact through: an assigned contact's own client, or,
  // for a not-assigned one, the orgs the caller can read. So a client's people never
  // see another client's campaigns through a shared visitor.
  app.get('/host/openwop-app/crm/contacts/:contactId/touches', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const tenantId = tenantOf(req);
      const viewer = await contactViewerForRequest(req);
      const found = await getContact(req.params.contactId);
      const contact = requireVisibleContact(viewer, found && found.tenantId === tenantId ? found : null, req.params.contactId);
      const orgAllowed = (orgId: string): boolean => (contact.orgId
        ? orgId === contact.orgId
        : viewer.all || (orgId === tenantId ? viewer.rootRead : viewer.readable.has(orgId)));
      const sessions = new Set(await sessionsForContact(tenantId, contact.contactId, { fresh: true }));
      const touches = await readContactTouches(tenantId, sessions, orgAllowed);
      if (touches === null) { res.json({ status: 'unavailable' }); return; }
      res.json({
        status: 'ok',
        first: touches[0] ?? null,
        last: touches[touches.length - 1] ?? null,
        // Newest last; the first touch above is kept whatever the cap drops.
        touches: touches.slice(-CONTACT_TOUCHES_MAX),
        total: touches.length,
        linkedSessions: sessions.size,
      });
    } catch (err) { next(err); }
  });

  // ADR 1323 D5 (Campaign Studio FRM-05) — "This person sent new details". An anonymous
  // form post never writes an existing contact (ADR 0627 D6: anyone can type someone
  // else's address), so the details its submissions carry are listed here, derived on
  // read from the submissions, their forms' maps and the current record, and a person
  // with write on the contact accepts them through `updateContact`. Only submissions
  // from a client the reader may see through this contact are used (the touches rule),
  // so one client's people never read another client's form answers.
  const contactFieldCheck = async (tenantId: string): Promise<{ defs: Map<string, FieldDef>; check: (key: string, value: string | number | boolean) => Promise<boolean> }> => {
    const defList = await listContactFieldDefs(tenantId);
    return {
      defs: new Map(defList.map((d) => [d.key, d])),
      check: async (key, value) => {
        try { await resolveContactCustomFields(tenantId, { [key]: value }, false, NO_FORM_CONTACT, { defs: defList }); return true; } catch { return false; }
      },
    };
  };

  // ADR 1106 D4: these two routes are crm's only calls into the forms package. A build
  // without forms never registers its toggle, so it resolves off and neither route runs
  // forms code: the read lists nothing and an accept is not found. resolveOne also applies
  // forms' plan check (ADR 0819), so a plan without forms cannot reach it through CRM.
  const formsOn = async (req: Request): Promise<boolean> => (await resolveOne('forms', subjectOf(req)))?.enabled === true;

  app.get('/host/openwop-app/crm/contacts/:contactId/form-suggestions', async (req, res, next) => {
    try {
      await requireEnabled(req);
      if (!(await formsOn(req))) { res.json({ suggestions: [] }); return; }
      const tenantId = tenantOf(req);
      const viewer = await contactViewerForRequest(req);
      const found = await getContact(req.params.contactId);
      const contact = requireVisibleContact(viewer, found && found.tenantId === tenantId ? found : null, req.params.contactId);
      const { defs, check } = await contactFieldCheck(tenantId);
      res.json({ suggestions: await formSuggestionsFor(contact, viewer, defs, check) });
    } catch (err) { next(err); }
  });

  app.post('/host/openwop-app/crm/contacts/:contactId/form-suggestions', async (req, res, next) => {
    try {
      await requireEnabled(req);
      if (!(await formsOn(req))) throw new OpenwopError('not_found', 'Forms is off for this workspace.', 404);
      await requireTenantScope(req, 'workspace:write');
      const tenantId = tenantOf(req);
      const contact = await writableContact(req, req.params.contactId);
      const viewer = await contactViewerForRequest(req);
      const body = (req.body ?? {}) as { submissionId?: unknown; values?: unknown; dismiss?: unknown; contactVersion?: unknown };
      const submissionId = typeof body.submissionId === 'string' ? body.submissionId : '';
      if (!submissionId) throw new OpenwopError('validation_error', '`submissionId` is required.', 400, { field: 'submissionId' });
      const { defs, check } = await contactFieldCheck(tenantId);
      const suggestion = (await formSuggestionsFor(contact, viewer, defs, check)).find((s) => s.submissionId === submissionId);
      if (body.dismiss === true) {
        // Only a submission this reader can see through the contact. One with nothing
        // new left is still dismissable, so a stale page can clear it.
        if (!suggestion && !(await dismissableBy(viewer, contact, tenantId, submissionId))) {
          throw new OpenwopError('not_found', 'Submission not found.', 404, { submissionId });
        }
        await dismissContactSuggestion(tenantId, contact.contactId, submissionId);
        res.json({ dismissed: true });
        return;
      }
      if (!suggestion) throw new OpenwopError('conflict', 'This submission has no new details for this contact.', 409, { reason: 'suggestion_stale', submissionId });
      // The version the page compared against: a contact edited since (to any value,
      // including another custom field) is refused, never overwritten.
      if (typeof body.contactVersion !== 'string' || !body.contactVersion) {
        throw new OpenwopError('validation_error', '`contactVersion` (from the suggestion) is required to accept.', 400, { field: 'contactVersion' });
      }
      const stale = (): OpenwopError => new OpenwopError('conflict', 'These details changed since the page was loaded.', 409, { reason: 'suggestion_stale', submissionId });
      if (body.contactVersion !== contactVersion(contact)) throw stale();
      let chosen = suggestion.values;
      if (body.values !== undefined) {
        if (!Array.isArray(body.values) || body.values.length === 0 || !body.values.every((v) => typeof v === 'string')) {
          throw new OpenwopError('validation_error', '`values` must list the contact fields to accept.', 400, { field: 'values' });
        }
        const wanted = new Set(body.values as string[]);
        chosen = suggestion.values.filter((v) => wanted.has(v.to));
        // A value the page showed that is no longer new (someone edited the contact).
        if (chosen.length !== wanted.size) throw stale();
      }
      let updated;
      try {
        updated = await updateContact(contact.contactId, patchFor(contact, chosen), { actor: principalOf(req) }, { ifVersion: body.contactVersion });
      } catch (err) {
        if (err instanceof OpenwopError && (err.details as { reason?: unknown } | undefined)?.reason === 'contact_changed') throw stale();
        throw err;
      }
      res.json({ contact: updated });
    } catch (err) { next(err); }
  });

  app.post('/host/openwop-app/crm/contacts', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      // ADR 1256 D4 — the client it belongs to: write on that client, or (none) an admin.
      const orgId = await createOrgFor(req);
      const body = (req.body ?? {}) as { name?: unknown; email?: unknown; company?: unknown; stage?: unknown; owner?: unknown; customFields?: unknown; title?: unknown; address?: unknown; leadSource?: unknown; phone?: unknown };
      const customFields = await resolveContactCustomFields(tenantOf(req), body.customFields, true, contactRefCheck(() => contactViewerForRequest(req), tenantOf(req), orgId ?? tenantOf(req)));
      await assertContactRoom(tenantOf(req)); // ADR-1346 D1
      const contact = await createContact({
        tenantId: tenantOf(req),
        ...(orgId ? { orgId } : {}),
        name: requireString(body.name, 'name'),
        stage: parseStage(body.stage),
        ...(typeof body.email === 'string' ? { email: body.email } : {}),
        ...(typeof body.company === 'string' ? { company: body.company } : {}),
        ...(typeof body.owner === 'string' && body.owner ? { owner: body.owner } : {}),
        // CRM-2 — the service validates fail-closed + upserts phone as an identifier.
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.address !== undefined ? { address: body.address } : {}),
        ...(body.leadSource !== undefined ? { leadSource: body.leadSource } : {}),
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(customFields ? { customFields } : {}),
        actor: principalOf(req), // ADR 0627 D2 — `contact.created` fires inside the service
      });
      res.status(201).json(contact);
    } catch (err) {
      next(err);
    }
  });

  // ADR 1256 D4/D5 — what the contacts screen may offer this caller: bulk assign
  // (`canAssign`, admins; the assign route re-checks) and the clients a new contact
  // may name (`writableClients`; absent = every client). Before `/contacts/:id`.
  app.get('/host/openwop-app/crm/contacts/access', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const viewer = await contactViewerForRequest(req);
      // The clients this caller can read, by name, for the Client column and the
      // pickers (never the workspace root, which is not a client).
      const tenantId = tenantOf(req);
      const clients = (await listOrgs(tenantId))
        .filter((o) => o.orgId !== tenantId && (viewer.all || viewer.readable.has(o.orgId)))
        .map((o) => ({ orgId: o.orgId, name: o.name }));
      // ADR-1346 D1 — over the plan (visitors' answers are still kept). The count is of the
      // whole workspace, so only someone who sees every contact is told.
      const use = viewer.all ? await contactPlanUse(tenantId) : null;
      const overPlan = use && use.count > use.limit ? { overPlan: use } : {};
      res.json({ canAssign: viewer.admin, canAddUnassigned: viewer.rootWrite, clients, ...(viewer.all ? {} : { writableClients: [...viewer.writable] }), ...overPlan });
    } catch (err) {
      next(err);
    }
  });

  // ADR 1256 D5 — assign contacts to a client, or move them: a workspace admin only.
  // Registered before `/crm/contacts/:id` so `assign` is never read as an id.
  app.post('/host/openwop-app/crm/contacts/assign', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write');
      if (!(await contactViewerForRequest(req)).admin) {
        throw new OpenwopError('forbidden_scope', 'Only a workspace admin can assign contacts to a client.', 403, { requiredScope: 'host:members:manage' });
      }
      const body = (req.body ?? {}) as { contactIds?: unknown; orgId?: unknown };
      if (!Array.isArray(body.contactIds) || !body.contactIds.every((x): x is string => typeof x === 'string' && x.length > 0)) {
        throw new OpenwopError('validation_error', 'contactIds must be a list of contact ids.', 400, { field: 'contactIds' });
      }
      const results = await assignContacts(tenantOf(req), body.contactIds, requireString(body.orgId, 'orgId'), principalOf(req));
      res.json({ results });
    } catch (err) {
      next(err);
    }
  });

  app.get('/host/openwop-app/crm/contacts/:id', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const contact = await getContact(req.params.id);
      res.json(requireVisibleContact(await contactViewerForRequest(req), contact && contact.tenantId === tenantOf(req) ? contact : null, req.params.id));
    } catch (err) {
      next(err);
    }
  });

  app.patch('/host/openwop-app/crm/contacts/:id', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const current = await writableContact(req, req.params.id);
      const body = (req.body ?? {}) as { name?: unknown; email?: unknown; company?: unknown; stage?: unknown; owner?: unknown; customFields?: unknown; title?: unknown; address?: unknown; leadSource?: unknown; phone?: unknown };
      const customFields = await resolveContactCustomFields(tenantOf(req), 'customFields' in body ? body.customFields : undefined, false, contactRefCheck(() => contactViewerForRequest(req), tenantOf(req), current.orgId ?? tenantOf(req)), { current: current.customFields });
      const updated = await updateContact(req.params.id, {
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        email: patchString(body.email, 'email'),
        company: patchString(body.company, 'company'),
        stage: parseStage(body.stage),
        owner: patchString(body.owner, 'owner'),
        // CRM-2 — pass through when the key is present (the service validates + null-clears).
        ...('title' in body ? { title: body.title } : {}),
        ...('address' in body ? { address: body.address } : {}),
        ...('leadSource' in body ? { leadSource: body.leadSource } : {}),
        ...('phone' in body ? { phone: body.phone } : {}),
        ...(customFields !== undefined ? { customFields } : {}),
      }, { actor: principalOf(req) }); // ADR 0627 D2 — `contact.updated` (+ `changed`) fires inside the service
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/crm/contacts/:id', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      await writableContact(req, req.params.id);
      await deleteContact(req.params.id, { actor: principalOf(req) });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // Contact identifiers (ADR 0263 / CDP-A) — non-email external ids the customer
  // resolves by. crm owns the contact mutation; the `cdp` package only READS the
  // resulting index. Tenant-guarded via the service (returns null → 404).
  app.post('/host/openwop-app/crm/contacts/:id/identifiers', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      await writableContact(req, req.params.id);
      const body = (req.body ?? {}) as { type?: unknown; value?: unknown; source?: unknown };
      const updated = await addContactIdentifier(req.params.id, tenantOf(req), {
        type: requireString(body.type, 'type'),
        value: requireString(body.value, 'value'),
        ...(typeof body.source === 'string' && body.source ? { source: body.source } : {}),
      }, { actor: principalOf(req) });
      if (!updated) throw new OpenwopError('not_found', 'Contact not found.', 404, { contactId: req.params.id });
      res.status(201).json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/crm/contacts/:id/identifiers', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      await writableContact(req, req.params.id);
      const type = requireString(req.query.type, 'type');
      const value = requireString(req.query.value, 'value');
      const updated = await removeContactIdentifier(req.params.id, tenantOf(req), type, value, { actor: principalOf(req) });
      if (!updated) throw new OpenwopError('not_found', 'Contact not found.', 404, { contactId: req.params.id });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // Duplicate review (ADR 0209 §1) — exact-key groups only; read scope (requireEnabled).
  app.get('/host/openwop-app/crm/duplicates', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const entityType = typeof req.query.entityType === 'string' ? req.query.entityType : undefined;
      if (entityType !== 'contact') {
        throw new OpenwopError('validation_error', 'entityType must be `contact`.', 400, { field: 'entityType' });
      }
      // ADR 1256 D2/D3 — a group is shown only when the caller can see every contact in it.
      const viewer = await contactViewerForRequest(req);
      const dup = await findDuplicateContacts(tenantOf(req));
      res.json({ ...dup, groups: dup.groups.filter((g) => g.contacts.every((c) => canSeeContact(viewer, c))) });
    } catch (err) {
      next(err);
    }
  });

  // Probabilistic match candidates (ADR 0264 / CDP-B) — read-only steward review
  // surface. PROPOSES only (scored likely-dupes beyond exact email); never merges.
  app.get('/host/openwop-app/crm/match-candidates', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const viewer = await contactViewerForRequest(req);
      const found = await matchCandidates(tenantOf(req));
      res.json(viewer.all ? found : await visibleCandidates(viewer, found));
    } catch (err) {
      next(err);
    }
  });

  // Merge-event audit (ADR 0264 / CDP-B) — what each contact merge did.
  app.get('/host/openwop-app/crm/merge-events', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const viewer = await contactViewerForRequest(req);
      const events = await listMergeEvents(tenantOf(req));
      res.json({ events: viewer.all ? events : await visibleMergeEvents(viewer, tenantOf(req), events) });
    } catch (err) {
      next(err);
    }
  });

  // Propose a merge for steward review (ADR 0264 / CDP-B) — queues a contact-merge
  // approval instead of merging directly; a steward decides via the ApprovalsInbox.
  app.post('/host/openwop-app/crm/contacts/:id/merge-proposal', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const sourceContactId = requireString((req.body as { sourceContactId?: unknown })?.sourceContactId, 'sourceContactId');
      const survivorId = req.params.id;
      const survivor = await writableContact(req, survivorId);
      const source = await writableContact(req, sourceContactId);
      await requireMergeable(req, survivor, source);
      const approval = await createContactMergeApproval({
        tenantId: tenantOf(req), survivorContactId: survivorId, sourceContactId,
        proposal: `Merge ${source.name} → ${survivor.name}`,
      });
      res.status(201).json(approval);
    } catch (err) {
      next(err);
    }
  });

  // Reverse a merge (ADR 0264 / CDP-B) — restore the source contact + its refs.
  app.post('/host/openwop-app/crm/merge-events/:id/unmerge', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      await requireMergeEventWritable(req, req.params.id);
      const result = await unmergeContacts(tenantOf(req), req.params.id, { actor: principalOf(req) });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/crm/contacts/:id/merge', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const body = (req.body ?? {}) as { sourceContactId?: unknown };
      const sourceContactId = requireString(body.sourceContactId, 'sourceContactId');
      // ADR 1256 D3 — both must be the caller's to change, and of one client.
      await requireMergeable(req, await writableContact(req, req.params.id), await writableContact(req, sourceContactId));
      const merged = await mergeContacts(tenantOf(req), req.params.id, sourceContactId, principalOf(req)); // ADR 0627 D2 — `contact.merged` fires inside the service
      res.json(merged);
    } catch (err) {
      next(err);
    }
  });

  // Lead conversion (ADR 0209 §3) — org write scope, gated the SAME way
  // orgRoutes gates its :orgId routes (`authorizeOrgScope`); the target org is
  // body-supplied here (this surface has no :orgId path segment), so it's
  // staged into `req.params.orgId` before reusing the shared gate — one
  // definition of the cross-tenant/RBAC guard, never a second copy.
  app.post('/host/openwop-app/crm/contacts/:id/convert', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { orgId?: unknown; companyName?: unknown; pipelineId?: unknown; dealTitle?: unknown };
      const orgId = requireString(body.orgId, 'orgId');
      (req.params as Record<string, string>).orgId = orgId;
      const ctx = await authorizeOrgScope(req, { toggleId: TOGGLE_ID, label: 'CRM' }, 'workspace:write');
      await checkEntitlement(req, TOGGLE_ID); // ADR 0419 — bypasses requireEnabled (inline authz)
      // ADR 1256 D2 — the contact must be the caller's to change. Another client's
      // contact never converts here; a not-assigned one converts and is assigned to
      // this client in the same step. ONE guard, shared with the `ctx.features.crm`
      // surface's convert (`claimContactForClient`).
      await claimContactForClient({ tenantId: ctx.tenantId, orgId: ctx.orgId, contactId: req.params.id, viewer: await contactViewerForRequest(req), actor: ctx.user.userId });
      const result = await convertContact({
        tenantId: ctx.tenantId,
        orgId: ctx.orgId,
        contactId: req.params.id,
        actor: ctx.user.userId,
        ...(typeof body.companyName === 'string' && body.companyName ? { companyName: body.companyName } : {}),
        ...(typeof body.pipelineId === 'string' && body.pipelineId ? { pipelineId: body.pipelineId } : {}),
        ...(typeof body.dealTitle === 'string' && body.dealTitle ? { dealTitle: body.dealTitle } : {}),
      }); // ADR 0627 D2 — `converted` + the minted company/deal `created` fire inside convertService
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // CSV export (ADR 0210 §5) — tenant-scoped contacts rolodex.
  app.get('/host/openwop-app/crm/export', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const entityType = typeof req.query.entityType === 'string' ? req.query.entityType : undefined;
      if (entityType !== 'contacts') {
        throw new OpenwopError('validation_error', 'entityType must be `contacts`.', 400, { field: 'entityType' });
      }
      // ADR 1256 D2 — only the contacts the caller can see, with the client each belongs to.
      const rows = visibleContacts(await contactViewerForRequest(req), await listContacts(tenantOf(req)));
      const columns = ['contactId', 'name', 'email', 'company', 'stage', 'owner', 'createdAt', 'updatedAt', 'orgId', ...customFieldColumns(rows)];
      const csv = toCsv(columns, rows);
      crmMutated({ entity: 'contact', verb: 'exported', tenantId: tenantOf(req), actor: principalOf(req), entityId: 'contacts' });
      const date = new Date().toISOString().slice(0, 10);
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="crm-contacts-${date}.csv"`);
      res.status(200).send(csv);
    } catch (err) {
      next(err);
    }
  });

  // Read a triage run's provenance stamp (variant + bindings + crm block).
  // DELIBERATELY NOT toggle-gated (ADR 0001 §3.4/§3.5): a historical run's
  // provenance is readable regardless of the feature's CURRENT state — this is
  // exactly the decoupling that keeps replay/fork honest, and
  // `test/feature-replay-fork.test.ts` is its witness (toggle OFF ⇒ the stamp
  // still reads; a fork still resolves the recorded variant). ADR 0627 D3's
  // first cut swapped this for `requireEnabled` and turned that witness red;
  // the D3 sentence is RETRACTED in the ADR's correction note. Entitlement
  // (ADR 0419) still applies — a plan that never bought CRM has no stamps to
  // read. Tenant-scoped + CRM-stamped; a viewer holds `runs:read`, so no write
  // scope. The stamp lives in host-internal run.metadata, NOT on the normative
  // RunSnapshot wire.
  app.get('/host/openwop-app/crm/runs/:runId', async (req, res, next) => {
    try {
      await checkEntitlement(req, TOGGLE_ID); // ADR 0419 — entitlement only; the toggle half is deliberately absent (see above)
      const run = await storage.getRun(req.params.runId);
      const metadata = (run?.metadata ?? {}) as { featureVariant?: { feature?: string }; crm?: unknown };
      // Tenant-scoped AND CRM-specific: only a CRM-stamped run resolves here, so
      // this endpoint can't be used to read arbitrary runs' metadata. And only to a
      // caller who may open the run itself (its client, its private project).
      if (!run || run.tenantId !== tenantOf(req) || metadata.featureVariant?.feature !== TOGGLE_ID || !(await (await runClientReader(req, run.tenantId))(run))) {
        throw new OpenwopError('not_found', 'CRM run not found.', 404, { runId: req.params.runId });
      }
      res.json({
        runId: run.runId,
        status: run.status,
        featureVariant: metadata.featureVariant,
        crm: metadata.crm ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  // Start a triage run for a contact, stamping the resolved variant + bindings
  // into run.metadata (replay-safe). ADR 0837 D7 — the default workflow is the
  // `crm-ops.triage` chain (read → score by the bound variant → record on the
  // contact); it used to be the demo `openwop-app.uppercase`, which never read
  // the contact, and the binding was stamped and never consumed (`CRM2WF-1`).
  // The binding reaches the chain as the run INPUT `variant`; replay and `:fork`
  // re-seed from `run.inputs` and never recompute the assignment.
  app.post('/host/openwop-app/crm/contacts/:id/triage', async (req, res, next) => {
    try {
      const assignment = await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6) — triage spawns a run
      const tenantId = tenantOf(req);
      const contact = await getContact(req.params.id);
      if (!contact || contact.tenantId !== tenantId || contact.mergedInto) {
        throw new OpenwopError('not_found', 'Contact not found.', 404, { contactId: req.params.id });
      }
      const body = (req.body ?? {}) as { workflowId?: unknown };
      // ADR 0837 CRM2CD-1 (re-cut, R1) — WHICH workflow triage runs is an
      // OPERATOR choice (the env override, or the wildcard operator's body field
      // the conformance/demo harness uses), never a member's. A member-chosen
      // workflow run with no person behind it met no org or tenant floor; stamping
      // the clicker as causing member instead broke Triage for operators, anon
      // sessions and unbound OIDC subjects (the starter carries no personalTenant).
      const requested = typeof body.workflowId === 'string' && body.workflowId.length > 0 ? body.workflowId : undefined;
      if (requested !== undefined && req.principal?.tenants?.includes('*') !== true) {
        throw new OpenwopError('validation_error', 'Which workflow triage runs is set by the operator; omit `workflowId`.', 400, { field: 'workflowId' });
      }
      const workflowId = requested ?? process.env.OPENWOP_CRM_TRIAGE_WORKFLOW_ID ?? CRM_TRIAGE_WORKFLOW_ID;
      // ADR 0837 D7 / A9 — the binding → run input, through the CLOSED candidate
      // set (a binding outside it is a 422, never a silent `basic`).
      const { variant, bindingSource } = triageVariantFor(assignment.bindings);

      // Resolve the triage workflow up front — refuse with 422 rather than
      // leaving a dangling pending run that can never execute.
      // ADR 0474 P1b (review F3) — triage launches are production: published-when-present.
      // ADR 0820 §7 / G6 — the funnel's owning-feature gate (typed 403) needs the caller.
      const wf = await resolveLaunchWorkflow(hostSuite.workflowCatalog, tenantId, workflowId, { subject: launchSubjectOf(req) });
      if (!wf) {
        throw new OpenwopError('workflow_not_found', `Triage workflow not found: ${workflowId}`, 422, { workflowId });
      }

      const runId = randomUUID();
      const now = new Date().toISOString();
      // THE STAMP — readable verbatim on replay/fork (ADR §3.4/§3.5).
      const featureVariant: Record<string, unknown> = { feature: TOGGLE_ID, variant: assignment.variant, bindingSource };
      if (assignment.bindings) featureVariant.bindings = assignment.bindings;
      // B3a: the denormalized last-triage stamp, written BEFORE the run starts —
      // the chain's record step writes only for the run this stamp names (A7), so
      // it must already name this run when that step executes.
      await setContactTriage(contact.contactId, tenantId, { variant, runId, at: now });
      // ADR 0837 D7 / A1 — through the ONE starter: it seeds the variable bag the
      // chain's deferred inputs read, applies the budget cap and the plan's run
      // limit, and dispatches durably. The run is host-trusted (no person): the
      // route has just asked the caller for tenant `workspace:write`, and the
      // workflow is the operator's choice (above), whose default touches only the
      // contact it names.
      const previous = contact.lastTriage;
      let started: string | null;
      try {
        started = await startWorkflowRun({ storage, hostSuite }, {
          tenantId,
          workflowId,
          runId,
          inputs: workflowId === CRM_TRIAGE_WORKFLOW_ID
            ? { contactId: contact.contactId, variant }
            // An operator-configured triage workflow keeps the input it always got.
            : { contact: { contactId: contact.contactId, stage: contact.stage, company: contact.company ?? null }, variant },
          metadata: { crm: { contactId: contact.contactId, stage: contact.stage }, featureVariant },
        });
      } catch (err) {
        // CRM2CD-2 — a refused start (budget cap, plan limit, a failed insert)
        // must not leave the contact naming a run that never existed, nor erase
        // the last real result: put the previous stamp back.
        await restoreContactTriage(contact.contactId, tenantId, runId, previous);
        throw err;
      }
      if (!started) {
        await restoreContactTriage(contact.contactId, tenantId, runId, previous);
        throw new OpenwopError('workflow_not_found', `Triage workflow not found: ${workflowId}`, 422, { workflowId });
      }
      await getEventLog().append({
        runId,
        type: 'openwop-app.crm.contact-triaged',
        payload: { contactId: contact.contactId, variant: assignment.variant },
      });

      res.status(202).json({
        runId,
        variant: assignment.variant,
        triageVariant: variant,
        bindings: assignment.bindings ?? null,
        workflowId,
      });
    } catch (err) {
      next(err);
    }
  });

  // ── Contact custom-field defs (ADR 0213 §2) — TENANT-scoped, no :orgId
  // segment (mirrors orgRoutes.ts's org `/fields` but keyed by tenant only —
  // see `FieldDef.orgId`'s doc comment for the `CONTACT_FIELD_DEF_ORG` sentinel). ──
  app.get('/host/openwop-app/crm/fields', async (req, res, next) => {
    try {
      await requireEnabled(req);
      res.json({ fields: await listContactFieldDefs(tenantOf(req)) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/crm/fields', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const body = (req.body ?? {}) as Record<string, unknown>;
      const def = await createContactFieldDef({
        tenantId: tenantOf(req),
        key: requireString(body.key, 'key'),
        label: requireString(body.label, 'label'),
        type: requireString(body.type, 'type') as FieldType,
        required: body.required === true,
        options: body.options,
        refEntityType: body.refEntityType,
        actor: principalOf(req),
      });
      res.status(201).json(def);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/crm/fields/:defId', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const ok = await deleteContactFieldDef(tenantOf(req), req.params.defId, { actor: principalOf(req) });
      if (!ok) throw new OpenwopError('not_found', 'Field not found.', 404, { defId: req.params.defId });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ── Saved segments (ADR 0211 §2) — TENANT-scoped, contacts-only v1;
  // evaluated at READ (`resolveSegmentMembers`), never materialized. ──
  app.get('/host/openwop-app/crm/segments', async (req, res, next) => {
    try {
      await requireEnabled(req);
      res.json({ segments: await listSegments(tenantOf(req)) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/host/openwop-app/crm/segments', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const body = (req.body ?? {}) as { name?: unknown; filters?: unknown; watchEntries?: unknown };
      const segment = await createSegment({
        tenantId: tenantOf(req),
        name: requireString(body.name, 'name'),
        filters: body.filters ?? [],
        createdBy: principalOf(req),
        ...(typeof body.watchEntries === 'boolean' ? { watchEntries: body.watchEntries } : {}),
        actor: principalOf(req),
      });
      res.status(201).json(segment);
    } catch (err) {
      next(err);
    }
  });

  app.get('/host/openwop-app/crm/segments/:segmentId', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const segment = await getSegment(tenantOf(req), req.params.segmentId);
      if (!segment) throw new OpenwopError('not_found', 'Segment not found.', 404, { segmentId: req.params.segmentId });
      res.json(segment);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/host/openwop-app/crm/segments/:segmentId', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const body = (req.body ?? {}) as { name?: unknown; filters?: unknown; watchEntries?: unknown };
      const patch: { name?: string; filters?: unknown; watchEntries?: boolean } = {};
      if (typeof body.name === 'string') patch.name = body.name;
      if (body.filters !== undefined) patch.filters = body.filters;
      if (typeof body.watchEntries === 'boolean') patch.watchEntries = body.watchEntries;
      const updated = await updateSegment(tenantOf(req), req.params.segmentId, patch, { actor: principalOf(req) });
      if (!updated) throw new OpenwopError('not_found', 'Segment not found.', 404, { segmentId: req.params.segmentId });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/host/openwop-app/crm/segments/:segmentId', async (req, res, next) => {
    try {
      await requireEnabled(req);
      await requireTenantScope(req, 'workspace:write'); // ADR 0627 D3 (CRM-6)
      const ok = await deleteSegment(tenantOf(req), req.params.segmentId, { actor: principalOf(req) });
      if (!ok) throw new OpenwopError('not_found', 'Segment not found.', 404, { segmentId: req.params.segmentId });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // Read-only: a segment's LIVE membership (evaluated against the current
  // rolodex on every call — never a stale materialized snapshot).
  app.get('/host/openwop-app/crm/segments/:segmentId/members', async (req, res, next) => {
    try {
      await requireEnabled(req);
      res.json({ members: await resolveSegmentMembers(tenantOf(req), req.params.segmentId, await visibleFilter(req)) });
    } catch (err) {
      next(err);
    }
  });

  // Audience insights (ADR 0265 / CDP-C) — read-time projections, no materialization.
  app.get('/host/openwop-app/crm/segments/:segmentId/estimate', async (req, res, next) => {
    try { await requireEnabled(req); res.json(await segmentEstimate(tenantOf(req), req.params.segmentId, await visibleFilter(req))); } catch (err) { next(err); }
  });

  app.get('/host/openwop-app/crm/segments/:segmentId/insights', async (req, res, next) => {
    try { await requireEnabled(req); res.json(await segmentInsights(tenantOf(req), req.params.segmentId, await visibleFilter(req))); } catch (err) { next(err); }
  });

  app.get('/host/openwop-app/crm/segments-overlap', async (req, res, next) => {
    try {
      await requireEnabled(req);
      const a = requireString(req.query.a, 'a');
      const b = requireString(req.query.b, 'b');
      res.json(await segmentOverlap(tenantOf(req), a, b, await visibleFilter(req)));
    } catch (err) { next(err); }
  });
}
