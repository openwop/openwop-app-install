/**
 * CRM feature client (host-extension, non-normative). Wraps
 * /host/openwop-app/crm/*. The surface 404s when the CRM toggle is off — the
 * page gates on useFeatureAccess('crm') so it never calls a disabled surface.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { CrmRequestError } from './crmRequestError.js';
import type { PlanLimit } from '../../client/planLimit.js';

export type ContactStage = 'lead' | 'qualified' | 'customer' | 'churned';
export const CONTACT_STAGES: readonly ContactStage[] = ['lead', 'qualified', 'customer', 'churned'];

export interface Contact {
  contactId: string;
  tenantId: string;
  /** ADR 1256 — the client this contact belongs to; absent = not assigned (admins only). */
  orgId?: string;
  name: string;
  email?: string;
  company?: string;
  stage: ContactStage;
  /** Opaque owning-subject id (ADR 0008 amendment). */
  owner?: string;
  /** CRM-2 (ADR 0383) — first-class attributes. `phone` is READ-ONLY (derived from the phone
   *  identifier); write it via the `phone` input on create/update, which upserts the identifier. */
  title?: string;
  address?: string;
  leadSource?: string;
  phone?: string;
  /** Denormalized last-triage stamp (B3a) — the run is the provenance SSoT. */
  lastTriage?: {
    variant: string | null; runId: string; at: string;
    /** ADR 0837 D7 — set once THAT run scored the contact. */
    score?: number; priority?: 'low' | 'normal' | 'high'; recordedAt?: string;
  };
  /** Tenant-scoped custom fields (ADR 0213 §2). Defined on `/crm/fields`
   *  (`ContactFieldsPage`) and set from the contact form + the per-contact
   *  "Edit fields" modal; segments can filter on `customFields.<key>`.
   *  (CRM-UX-7: for a long time this comment said "not yet editable from this
   *  page's contact form" — so an AI agent could write a field a human could
   *  neither define nor edit, and the CDP console rendered values read-only.) */
  customFields?: Record<string, string | number | boolean>;
  createdAt: string;
  updatedAt: string;
}

export interface TriageResult {
  runId: string;
  variant: string | null;
  bindings: unknown;
  workflowId: string;
}

/** Saved segments (ADR 0211 §2, contacts-only v1) — evaluated at read, never
 *  materialized. v1 UI only ever authors a single `stage eq <value>` filter
 *  (see `CrmPage.tsx`'s "Save as segment" mini-form) but a segment created
 *  elsewhere (API/agent) may carry a richer filter set. */
export type SegmentOp = 'eq' | 'contains' | 'exists';
export interface SegmentFilter {
  field: string;
  op: SegmentOp;
  value?: string;
}
export interface Segment {
  segmentId: string;
  name: string;
  filters: SegmentFilter[];
  createdAt: string;
  updatedAt: string;
}

const base = `${config.baseUrl}/host/openwop-app/crm`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as { error?: string; message?: string; details?: Record<string, unknown> };
      detail = body?.message ?? '';
      details = body?.details;
    } catch {
      /* non-JSON */
    }
    // CRM-UX-14 — carry the status so the UI can say WHAT KIND of failure in
    // the user's language instead of handing over the wire string.
    throw new CrmRequestError(detail || `${ctx} returned ${res.status}`, res.status, details);
  }
  return (await res.json()) as T;
}

// ── CRM-06 — duplicate review. The routes are ADR 0209 §1 and ADR 0264; they are
// tenant-scoped like contacts, and merge and unmerge need `workspace:write`.
/** Contacts that share one email (compared without case). */
export interface ContactDuplicateGroup { key: string; contacts: Contact[] }
/** One recorded merge. `unmergedAt` set means it has been undone. */
export interface ContactMergeEvent { mergeEventId: string; survivorId: string; sourceId: string; filledFields: Record<string, string>; mergedAt: string; unmergedAt?: string }

export async function listDuplicateContacts(): Promise<ContactDuplicateGroup[]> {
  const res = await fetch(`${base}/duplicates?entityType=contact`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ groups: ContactDuplicateGroup[] }>(res, 'listDuplicateContacts')).groups;
}
/** Merge `sourceContactId` INTO `survivorId`. The source is removed; its deals, tasks and activity move. */
export async function mergeContact(survivorId: string, sourceContactId: string): Promise<Contact> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(survivorId)}/merge`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ sourceContactId }) }));
  return asJson<Contact>(res, 'mergeContact');
}
export async function listContactMergeEvents(): Promise<ContactMergeEvent[]> {
  const res = await fetch(`${base}/merge-events`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ events: ContactMergeEvent[] }>(res, 'listContactMergeEvents')).events;
}
/** Undo one merge: the removed contact comes back with what it had. */
export async function unmergeContact(mergeEventId: string): Promise<void> {
  const res = await fetch(`${base}/merge-events/${encodeURIComponent(mergeEventId)}/unmerge`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: '{}' }));
  await asJson<unknown>(res, 'unmergeContact');
}

export async function listContacts(): Promise<Contact[]> {
  const res = await fetch(`${base}/contacts`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ contacts: Contact[] }>(res, 'listContacts')).contacts;
}

/** ADR 1256 D4/D5 — what the contacts screen may offer: bulk assign, and the
 *  clients a new contact may name (null = every client). */
export interface ContactAccess {
  canAssign: boolean;
  /** May add a contact that belongs to no client (a member of the workspace itself). */
  canAddUnassigned: boolean;
  /** The clients the caller can read, by name. */
  clients: Array<{ orgId: string; name: string }>;
  /** The clients a new contact may name; null = every client in `clients`. */
  writableClients: string[] | null;
  /** ADR-1346: set while the workspace has more contacts than its plan. */
  overPlan?: PlanLimit;
}
export async function getContactAccess(): Promise<ContactAccess> {
  const res = await fetch(`${base}/contacts/access`, fetchOpts({ headers: authedHeaders() }));
  const body = await asJson<{ canAssign?: boolean; canAddUnassigned?: boolean; clients?: Array<{ orgId: string; name: string }>; writableClients?: string[]; overPlan?: PlanLimit }>(res, 'getContactAccess');
  return { canAssign: body.canAssign === true, canAddUnassigned: body.canAddUnassigned === true, clients: body.clients ?? [], writableClients: body.writableClients ?? null, ...(body.overPlan ? { overPlan: body.overPlan } : {}) };
}

/** `conflict` (ADR 1256 P3): the client already has a contact at this address, named in
 *  `existingContactId`; nothing changed. `refusal_not_kept`: it was not moved, because its no to
 *  the client it would leave did not fit on a full suppression list. */
export interface AssignResult { contactId: string; outcome: 'assigned' | 'moved' | 'unchanged' | 'not_found' | 'conflict' | 'refusal_not_kept'; from?: string; existingContactId?: string }

/** ADR 1256 D5 — assign (or move) contacts to a client. Workspace admins only. */
export async function assignContacts(contactIds: readonly string[], orgId: string): Promise<AssignResult[]> {
  const res = await fetch(`${base}/contacts/assign`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ contactIds, orgId }) }));
  return (await asJson<{ results: AssignResult[] }>(res, 'assignContacts')).results;
}

export async function createContact(input: { orgId?: string; name: string; email?: string; company?: string; stage?: ContactStage; title?: string; address?: string; leadSource?: string; phone?: string; customFields?: CustomFieldValues }): Promise<Contact> {
  const res = await fetch(`${base}/contacts`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return asJson<Contact>(res, 'createContact');
}

/** PATCH one contact. The backend has accepted this all along (routes.ts
 *  `PATCH /crm/contacts/:id` — CC-SP-1: the console just never called it);
 *  `email: null` clears. `customFields` REPLACES the whole map (the server
 *  re-validates every value against the tenant's defs), so always send the
 *  complete set, never a partial patch of it. */
export async function updateContactFields(contactId: string, patch: { email?: string | null; customFields?: CustomFieldValues }): Promise<Contact> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(contactId)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) }));
  return asJson<Contact>(res, 'updateContactFields');
}

// ── Contact custom-field DEFINITIONS (ADR 0213 §2) — CRM-UX-7 ───────────────
// `GET/POST /crm/fields` + `DELETE /crm/fields/:defId` shipped with ZERO
// frontend consumers. `ContactFieldsPage.tsx` is the missing one. These defs are
// TENANT-scoped (no orgId) — deliberately, so a contact field can never be
// mistaken for an org's field list.

export type ContactFieldType = 'string' | 'number' | 'boolean' | 'date' | 'enum' | 'reference';
/** Mirrors the server's `FIELD_TYPES` (`entities/fieldDefs.ts`). The seam has
 *  grown a `media` kind for the entities engine; CRM's vocabulary deliberately
 *  stays these six and the server rejects the rest. */
export const CONTACT_FIELD_TYPES: readonly ContactFieldType[] = ['string', 'number', 'boolean', 'date', 'enum', 'reference'];
export type RefEntityType = 'company' | 'deal' | 'contact';
export const REF_ENTITY_TYPES: readonly RefEntityType[] = ['company', 'deal', 'contact'];
/** Server caps (`entities/shared.ts` MAX + `buildFieldSpec`). */
export const CONTACT_FIELD_MAX = { keys: 50, label: 120, options: 24 } as const;

export type CustomFieldValues = Record<string, string | number | boolean>;

export interface ContactFieldDef {
  defId: string;
  key: string;
  label: string;
  type: ContactFieldType;
  required: boolean;
  /** `enum` only — the value MUST be one of these. */
  options?: string[];
  /** `reference` only — the id must exist as this entity type in the tenant. */
  refEntityType?: RefEntityType;
  createdAt: string;
}

export async function listContactFields(): Promise<ContactFieldDef[]> {
  const res = await fetch(`${base}/fields`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ fields: ContactFieldDef[] }>(res, 'listContactFields')).fields;
}

export async function createContactField(input: {
  key: string;
  label: string;
  type: ContactFieldType;
  required?: boolean;
  options?: string[];
  refEntityType?: RefEntityType;
}): Promise<ContactFieldDef> {
  const res = await fetch(`${base}/fields`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return asJson<ContactFieldDef>(res, 'createContactField');
}

export async function deleteContactField(defId: string): Promise<void> {
  const res = await fetch(`${base}/fields/${encodeURIComponent(defId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok && res.status !== 204) throw new CrmRequestError(`deleteContactField returned ${res.status}`, res.status);
}

export async function deleteContact(contactId: string): Promise<void> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(contactId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok && res.status !== 204) {
    let details: Record<string, unknown> | undefined;
    try {
      details = ((await res.json()) as { details?: Record<string, unknown> } | null)?.details;
    } catch {
      /* non-JSON */
    }
    throw new CrmRequestError(`deleteContact returned ${res.status}`, res.status, details);
  }
}

/** ADR 0837 CRM2UX-3 — a CRM-stamped run's status (the triage follow-up poll). */
export async function getCrmRunStatus(runId: string): Promise<{ runId: string; status: string }> {
  const res = await fetch(`${base}/runs/${encodeURIComponent(runId)}`, fetchOpts({ headers: authedHeaders() }));
  return asJson<{ runId: string; status: string }>(res, 'getCrmRunStatus');
}

export async function triageContact(contactId: string): Promise<TriageResult> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(contactId)}/triage`, fetchOpts({
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({}),
  }));
  return asJson<TriageResult>(res, 'triageContact');
}

/** Explainable lead score (ADR 0297 D3) — computed on read; every part returned
 *  so the number carries its own derivation. Fetched ON DEMAND per contact (the
 *  compute walks the funnel-event stream), never fanned out across the list. */
export interface LeadScore {
  contactId: string;
  score: number;
  parts: { linkedSessions: number; funnelViews: number; funnelCompletions: number; paidOrders: number };
  weights: { view: number; completion: number; paidOrder: number };
}

/** ADR 1275 (CRM-03) — one campaign touch of a contact: a marketing visit (UTMs, an
 *  ad click, an email click) of a session linked to the contact. */
export interface ContactTouch {
  at: string; orgId: string; channel: string;
  campaignId: string | null; campaignName: string | null;
  utmCampaign?: string; source?: string; medium?: string; content?: string;
  adRef?: string; clickIdKind?: string; path?: string;
}
/** `unavailable`: this build cannot read touches (never "no touches"). */
export type ContactTouches =
  | { status: 'ok'; first: ContactTouch | null; last: ContactTouch | null; touches: ContactTouch[]; total: number; linkedSessions: number }
  | { status: 'unavailable' };

/** Fetched ON DEMAND for one contact (like the lead score), never across the list. */
export async function getContactTouches(contactId: string): Promise<ContactTouches> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(contactId)}/touches`, fetchOpts({ headers: authedHeaders() }));
  return asJson<ContactTouches>(res, 'getContactTouches');
}

/** ADR 1323 D5 (FRM-05) — details a contact's own form submissions carry that its record
 *  does not hold. `to` is `name`, `email`, `phone`, `company` or `custom:<key>`. */
export interface FormSuggestionValue { to: string; label: string; value: string | number | boolean; current?: string | number | boolean }
export interface FormSuggestion { submissionId: string; formId: string; formTitle: string; submittedAt: string; contactVersion: string; values: FormSuggestionValue[] }

/** Read ON DEMAND for one contact, never across the list. */
export async function getFormSuggestions(contactId: string): Promise<FormSuggestion[]> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(contactId)}/form-suggestions`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ suggestions: FormSuggestion[] }>(res, 'getFormSuggestions')).suggestions;
}

/** Accept some (`values`) or all of one submission's new details. `contactVersion`
 *  is the suggestion's own: a 409 means the contact changed since the list was read. */
export async function acceptFormSuggestion(contactId: string, submissionId: string, contactVersion: string, values?: string[]): Promise<Contact> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(contactId)}/form-suggestions`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ submissionId, contactVersion, ...(values ? { values } : {}) }) }));
  return (await asJson<{ contact: Contact }>(res, 'acceptFormSuggestion')).contact;
}

export async function dismissFormSuggestion(contactId: string, submissionId: string): Promise<void> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(contactId)}/form-suggestions`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ submissionId, dismiss: true }) }));
  await asJson<{ dismissed: true }>(res, 'dismissFormSuggestion');
}

export async function getContactLeadScore(contactId: string): Promise<LeadScore> {
  const res = await fetch(`${base}/contacts/${encodeURIComponent(contactId)}/score`, fetchOpts({ headers: authedHeaders() }));
  return asJson<LeadScore>(res, 'getContactLeadScore');
}

export async function listSegments(): Promise<Segment[]> {
  const res = await fetch(`${base}/segments`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ segments: Segment[] }>(res, 'listSegments')).segments;
}

export async function createSegment(input: { name: string; filters: SegmentFilter[] }): Promise<Segment> {
  const res = await fetch(`${base}/segments`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return asJson<Segment>(res, 'createSegment');
}

export async function deleteSegment(segmentId: string): Promise<void> {
  const res = await fetch(`${base}/segments/${encodeURIComponent(segmentId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok && res.status !== 204) throw new CrmRequestError(`deleteSegment returned ${res.status}`, res.status);
}

export async function listSegmentMembers(segmentId: string): Promise<Contact[]> {
  const res = await fetch(`${base}/segments/${encodeURIComponent(segmentId)}/members`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ members: Contact[] }>(res, 'listSegmentMembers')).members;
}
