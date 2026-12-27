/**
 * Forms API client (ADR 0017). Authed org-scoped builder under
 * /host/openwop-app/forms/orgs/:orgId; surfaces the PUBLIC /public-forms/:formId URL
 * and a form's captured submissions.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import type { DisplayRule } from '../site/displayRules.js';

export interface Org { orgId: string; name: string }
export type FieldType = 'text' | 'email' | 'number' | 'textarea' | 'select' | 'checkbox' | 'tel' | 'date' | 'pageBreak' | 'multiselect' | 'hidden';
/** ADR 0558 — `pageBreak` is a step MARKER, not a question (mirrors the service). */
export const FIELD_TYPES: readonly FieldType[] = ['text', 'email', 'number', 'textarea', 'select', 'multiselect', 'checkbox', 'tel', 'date', 'hidden', 'pageBreak'];
/** ADR 1323 D1 — the kinds whose answers are chosen from authored options. */
export const hasOptions = (t: FieldType): boolean => t === 'select' || t === 'multiselect';
export const isPageBreak = (f: { type: string }): boolean => f.type === 'pageBreak';
/** Issue 6237 — mirrors `formsService.FIELD_AUTOCOMPLETE_TOKENS` (no payment or credential tokens). */
export const FIELD_AUTOCOMPLETE_TOKENS = [
  'name', 'given-name', 'family-name', 'email', 'tel', 'organization', 'organization-title',
  'street-address', 'address-level2', 'address-level1', 'postal-code', 'country-name', 'url',
] as const;
export type FieldAutocomplete = typeof FIELD_AUTOCOMPLETE_TOKENS[number];
export interface FormField { key: string; label: string; type: FieldType; required: boolean; options?: string[]; /** ADR 1323 D1 — a select drawn as radio buttons. */ display?: 'radio' | undefined; /** ADR 1323 D1 — a hidden field's source. */ hidden?: { param?: string | undefined; value?: string | undefined } | undefined; /** ADR 1323 D1 — the author's text for a failed check. */ errorMessage?: string | undefined; /** ADR 1323 D2 — consent words under a checkbox; the server sets `version` and `textHash`. */ consent?: { text: string; version?: number | undefined; textHash?: string | undefined } | undefined; /** UX_UPGRADE-forms F-G1 — optional per-field help text. */ description?: string; /** F9 — number-only authored constraints. */ min?: number; max?: number; step?: number; /** ADR 0808 — conditional visibility (edge-condition grammar over an earlier field). */ when?: { type: 'equals' | 'notEquals' | 'contains' | 'truthy' | 'falsy'; left: string; right?: unknown }; /** ADR 0951 D2 — a page carrying one is never session-recorded. */ sensitivity?: 'payment' | 'health' | 'credential' | undefined; /** Issue 6237 — HTML autofill token (server-validated closed list). */ autocomplete?: FieldAutocomplete | undefined }
export type FormStatus = 'draft' | 'published';
/** FRM-03 — what a visitor sees after submitting, chosen by an answer; first match wins. */
/** `redirect`: send the visitor to `linkUrl` by itself. The server allows it only
 *  for a live custom domain of the form's own client, and checks again at submit. */
export interface FormEnding { when: NonNullable<FormField['when']>; message: string; linkUrl?: string; redirect?: boolean }

/** FRM-10 (ADR-1324) — where this form also opens over a page (mirrors `formDisplays.ts`). */
export interface FormDisplay extends DisplayRule { enabled: boolean; pages: { all: true } | { pageIds: string[] } }
export interface DisplayPageRef { pageId: string; title: string }

/** ADR 0246 — routes this form's submissions to a priority-matrix intake list. */
export interface IntakeBinding { listId: string; titleField: string; requesterField?: string; notesField?: string }

export interface FormDef {
  formId: string;
  orgId: string;
  title: string;
  status: FormStatus;
  fields: FormField[];
  createToContact: boolean;
  /** ADR 0850 D1 — file a service-desk ticket per submission, in this form's own org (default off). */
  createTicket?: boolean;
  /** FRM-11 — notify the form's creator in the app for each clean response. */
  alertOnSubmission?: boolean;
  /** FRM-06 — also hold a submission that arrives with no valid timing token (default off). */
  strictSpamCheck?: boolean;
  emailOptInField?: string;
  submitMessage?: string;
  /** FRM-03 — endings chosen by answer; absent means every visitor gets `submitMessage`. */
  endings?: FormEnding[];
  /** FRM-10 — absent means it opens over no page. */
  displays?: FormDisplay[];
  intakeBinding?: IntakeBinding;
  /** ADR 1323 D5 (FRM-05) — which answer fills what on a NEW contact. Absent: the
   *  first email question and the questions keyed `name` and `company`. */
  contactMap?: ContactMapRow[];
  /** ADR 0330 addition A1 (FRM-11) — members told about a new response (absent: the
   *  creator), and whether they also get an email. */
  alertUserIds?: string[];
  alertEmail?: true;
  /** Who made the form: the person told about a response when no one is chosen. */
  createdBy?: string;
  /** ADR 0516 §Provenance — server-stamped at from-template instantiation
   *  (registry-sourced, forgery-refused). Absent on hand-authored forms.
   *  DOCTPL-19: declared here so the detail surface can render the origin. */
  originTemplate?: { templateId: string; packName: string; packVersion: string; templateVersion?: string };
  createdAt: string;
  updatedAt: string;
}

export interface Submission {
  submissionId: string;
  formId: string;
  values: Record<string, string | number | boolean | string[]>;
  /** ADR 1323 D2 — each consent box the visitor was shown: which words, and the answer. */
  consents?: Array<{ field: string; text?: string; version: number; given: boolean; at: string }>;
  /** ADR 1323 D5 — what the map named but the new contact could not take (a deleted
   *  contact field, or a phone that is not a phone number). Names only. */
  contactMapDropped?: string[];
  contactId?: string;
  error?: string;
  /** The lead has not reached CRM. `nextAt` is the next automatic attempt; without it
   *  the attempts are over (ADR 0330 correction 2026-12-15). */
  sinkRetry?: { attempts: number; nextAt?: string };
  /** Erased on request: nothing can be delivered from it. */
  erasedAt?: string;
  createdAt: string;
  /** R2 FRM2-8 — the attribution the server has always stored and the client
   *  type used to STRIP: where the lead came from. */
  meta?: { referrer?: string; utm?: Record<string, string>; context?: Record<string, string> };
  /** ADR 0584 (FORM-UX-1) — this submission tripped an abuse control and is
   *  QUARANTINED: stored so a false positive is recoverable, but no CRM contact,
   *  ticket, consent write or funnel-completion EVENT ran off it.
   *
   *  §Correction (FORM-FUNNEL-1): the last clause read "funnel completion" and
   *  was half true — the ADR 0332 submission sink never runs for a held row,
   *  but the funnel viewer's own advance emitted `funnel.step_completed`
   *  anyway, because it did not know which submission it was advancing off.
   *  It now passes the id and the server withholds the event. The VISITOR
   *  still advances, deliberately (a false positive must not be walled into a
   *  step they cannot leave), so what is suppressed is the analytics event —
   *  which is the half that inflates conversion. */
  flagged?: 'honeypot' | 'guard' | 'burst' | 'timing';
  /** ADR 0850 D3 — an operator released this row from quarantine. */
  releasedAt?: string;
}

const root = `${config.baseUrl}/host/openwop-app`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

/**
 * FORM-UX-5 (ADR 0584) — a TYPED failure, the `CsmRequestError` shape.
 *
 * Every function here used to throw a bare `Error`, so both Forms pages' idiom
 * — `e instanceof Error ? e.message : t('…')` — ALWAYS took the first arm. A
 * network rejection is a `TypeError`, which is also an `Error`, so there was no
 * input that could reach the second. Seven localized failure strings ×
 * four locales — **28 translations** — were dead by construction, and every
 * failure a French or pt-BR operator saw was raw English: either the backend's
 * `OpenwopError` prose ("Form not found.", "fields[0].key is reserved.") or the
 * browser's own "Failed to fetch". Carrying the status lets the page pick a
 * localized sentence and demote the server's words to a detail line.
 */
export class FormsRequestError extends Error {
  readonly status: number;
  /** The server's own `message`, when it sent one. Never the primary copy. */
  readonly detail: string | undefined;
  /** ADR 0850 — the server's `details.reason`, when it sent one: the SAME status
   *  can mean different things (a 409 erased vs contended; a 429 the form's lead
   *  ceiling vs the global write limiter — grade-code FRM2CD-5). */
  readonly reason: string | undefined;
  constructor(op: string, status: number, detail?: string, reason?: string) {
    super(detail || `${op} returned ${status}`);
    this.name = 'FormsRequestError';
    this.status = status;
    this.detail = detail || undefined;
    this.reason = reason || undefined;
  }
}

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    let reason = '';
    try {
      const body = (await res.json()) as { message?: string; details?: { reason?: unknown } };
      detail = body?.message ?? '';
      reason = typeof body?.details?.reason === 'string' ? body.details.reason : '';
    } catch { /* non-JSON */ }
    throw new FormsRequestError(ctx, res.status, detail, reason);
  }
  return (await res.json()) as T;
}

export async function listOrgs(): Promise<Org[]> {
  const res = await fetch(`${root}/orgs`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ orgs: Org[] }>(res, 'listOrgs')).orgs;
}

const base = (orgId: string): string => `${root}/forms/orgs/${encodeURIComponent(orgId)}/forms`;

export async function listForms(orgId: string): Promise<FormDef[]> {
  const res = await fetch(base(orgId), fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ forms: FormDef[] }>(res, 'listForms')).forms;
}

/** ONE form by id — what `/forms/:formId` loads (ADR 0519). The detail page is
 *  reachable by URL alone (a bookmark, a shared link, a reload), so it must not
 *  depend on the collection page's list having been fetched first. A 404 here IS
 *  the "no such form in this workspace" answer the page renders. */
export async function getForm(orgId: string, formId: string): Promise<FormDef> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}`, fetchOpts({ headers: authedHeaders() }));
  return asJson<FormDef>(res, 'getForm');
}

/** ADR 0330 addition A1 — whether each person the SAVED form tells has email
 *  notifications on (form editors only). */
export async function getAlertEmailStatus(orgId: string, formId: string): Promise<Array<{ userId: string; emailOn: boolean }>> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}/alert-email`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ people: Array<{ userId: string; emailOn: boolean }> }>(res, 'getAlertEmailStatus')).people;
}

export async function createForm(orgId: string, input: { title: string; fields: FormField[]; createToContact: boolean; submitMessage?: string }): Promise<FormDef> {
  const res = await fetch(base(orgId), fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return asJson<FormDef>(res, 'createForm');
}

/** ADR 0516 — the installed form templates (pack-sourced, read-only). */
export interface FormTemplate {
  templateId: string;
  label: string;
  description?: string;
  category?: string;
  title: string;
  fields: FormField[];
  /** DOCTPL-19 — the pack this catalog entry ships in (server-supplied from the
   *  registry). The gallery's source-attribution chip — the cheap half of the
   *  ADR 0516 §Provenance phishing mitigation. */
  packName?: string;
  packVersion?: string;
}

export async function listFormTemplates(orgId: string): Promise<FormTemplate[]> {
  const res = await fetch(`${root}/forms/orgs/${encodeURIComponent(orgId)}/form-templates`, fetchOpts({ headers: authedHeaders() }));
  const body = await asJson<{ templates: FormTemplate[] }>(res, 'listFormTemplates');
  return body.templates ?? [];
}

/** Instantiate a template. The SERVER creates through `createForm`, so pack fields
 *  are sanitized there — this never posts field definitions itself. */
export async function createFormFromTemplate(orgId: string, templateId: string, title?: string): Promise<FormDef> {
  const res = await fetch(`${base(orgId)}/from-template`, fetchOpts({
    method: 'POST', headers: jsonHeaders(),
    body: JSON.stringify({ templateId, ...(title ? { title } : {}) }),
  }));
  return asJson<FormDef>(res, 'createFormFromTemplate');
}

/** ADR 1323 D5 — `name`, `email`, `phone`, `company`, or `custom:<contact field key>`. */
export interface ContactMapRow { field: string; to: string }
/** A contact custom field the map can fill, from the CRM's own fields route (read only
 *  while CRM is on; the forms feature does not import CRM code). */
export interface ContactFieldOption { key: string; label: string; type: string }
export async function listContactFieldOptions(): Promise<ContactFieldOption[]> {
  const res = await fetch(`${root}/crm/fields`, fetchOpts({ headers: authedHeaders() }));
  return ((await asJson<{ fields: ContactFieldOption[] }>(res, 'listContactFieldOptions')).fields ?? []).map(({ key, label, type }) => ({ key, label, type }));
}

export async function updateForm(orgId: string, formId: string, patch: { title?: string; fields?: FormField[]; createToContact?: boolean; createTicket?: boolean; alertOnSubmission?: boolean; strictSpamCheck?: boolean; emailOptInField?: string | null; submitMessage?: string; endings?: FormEnding[] | null; displays?: FormDisplay[] | null; intakeBinding?: IntakeBinding | null; contactMap?: ContactMapRow[] | null; alertUserIds?: string[] | null; alertEmail?: boolean }): Promise<FormDef> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) }));
  return asJson<FormDef>(res, 'updateForm');
}

/** This org's pages, for the display page picker. FE composition over the pages route,
 *  as with the intake lists below. */
export async function listDisplayPages(orgId: string): Promise<DisplayPageRef[]> {
  const res = await fetch(`${root}/cms/orgs/${encodeURIComponent(orgId)}/pages`, fetchOpts({ headers: authedHeaders() }));
  const { pages } = await asJson<{ pages: DisplayPageRef[] }>(res, 'listDisplayPages');
  return pages.map((p) => ({ pageId: p.pageId, title: p.title }));
}

/** The org's priority-matrix intake lists, for the intake-binding picker (ADR
 *  0246). FE-composition — the backend features stay import-independent. */
export async function listIntakeLists(orgId: string): Promise<Array<{ id: string; name: string }>> {
  const res = await fetch(`${root}/priority-matrix/lists`, fetchOpts({ headers: authedHeaders() }));
  // A refused/unavailable lookup is not an empty organization. Let the
  // existing page-local failure state explain it while form editing stays
  // available; only a successful lists response may claim there are no lists.
  if (!res.ok) throw new FormsRequestError('listIntakeLists', res.status);
  const { lists } = (await res.json()) as { lists: Array<{ id: string; name: string; orgId: string }> };
  return lists.filter((l) => l.orgId === orgId).map((l) => ({ id: l.id, name: l.name }));
}

export async function setFormStatus(orgId: string, formId: string, status: FormStatus): Promise<FormDef> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}/status`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ status }) }));
  return asJson<FormDef>(res, 'setFormStatus');
}

export async function deleteForm(orgId: string, formId: string): Promise<void> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) throw new FormsRequestError('deleteForm', res.status);
}

export async function listSubmissions(orgId: string, formId: string): Promise<Submission[]> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}/submissions`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ submissions: Submission[] }>(res, 'listSubmissions')).submissions;
}

/** ADR 0584 §Correction (FORM-BUDGET-1) — delete ONE submission.
 *
 *  The operator lever for an occupancy-metered quarantine budget: a form that
 *  has filled its 1 000 held rows had NO way to give any of them back short of
 *  deleting the form (which cascades every real lead), and retention is off on
 *  two independent default switches. 404 is a uniform miss (wrong form, wrong
 *  org, wrong row) — it does not distinguish, by design. */
export async function deleteSubmission(orgId: string, formId: string, submissionId: string): Promise<void> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}/submissions/${encodeURIComponent(submissionId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  // Issue 5960 — read the body, so a 409 `legal_hold` arrives with its reason.
  if (!res.ok) await asJson<never>(res, 'deleteSubmission');
}

/** ADR 0850 D3 — release ONE held submission: clear its flag and deliver it as a
 *  clean capture would have been (CRM, tickets, consent per the capture-time
 *  snapshot, the host event). `released:false` means it was not held — the call
 *  is idempotent. 409 = erased on request; 429 = the form's lead ceiling. */
export async function releaseSubmission(orgId: string, formId: string, submissionId: string): Promise<{ released: boolean; submission: Submission }> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}/submissions/${encodeURIComponent(submissionId)}/release`, fetchOpts({ method: 'POST', headers: authedHeaders() }));
  return asJson(res, 'releaseSubmission');
}

/** Try a failed CRM delivery again (`workspace:write`). `delivered: false` ⇒ it failed
 *  again, or CRM delivery is off; the returned row says where it stands. */
export async function retrySubmissionContact(orgId: string, formId: string, submissionId: string): Promise<{ delivered: boolean; submission: Submission }> {
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}/submissions/${encodeURIComponent(submissionId)}/retry-contact`, fetchOpts({ method: 'POST', headers: authedHeaders() }));
  return asJson(res, 'retrySubmissionContact');
}

/** FRMB-PAGE — paged variant (the channels idiom): newest-first `limit` page +
 *  a `nextCursor` to walk older (`null` at end of history). */
export interface SubmissionPage {
  submissions: Submission[];
  nextCursor: string | null;
  /** ADR 0584 (FORM-UX-1) — the operator-visible abuse numbers, from the SERVER's
   *  counter row rather than the loaded page, so the ratio is the form's true one
   *  and not "whatever fitted in the last 100 rows". `dropped` has no rows to
   *  count at all: those submissions were refused once the quarantine budget was
   *  full. Without these, a form losing every lead to a false-positive honeypot
   *  looks identical to a form nobody submits. */
  flaggedCount: number;
  droppedCount: number;
}
export async function listSubmissionsPage(orgId: string, formId: string, limit: number, before?: string): Promise<SubmissionPage> {
  const q = `limit=${encodeURIComponent(limit)}${before ? `&before=${encodeURIComponent(before)}` : ''}`;
  const res = await fetch(`${base(orgId)}/${encodeURIComponent(formId)}/submissions?${q}`, fetchOpts({ headers: authedHeaders() }));
  const r = await asJson<{ submissions: Submission[]; nextCursor?: string | null; flaggedCount?: number; droppedCount?: number }>(res, 'listSubmissionsPage');
  return { submissions: r.submissions ?? [], nextCursor: r.nextCursor ?? null, flaggedCount: r.flaggedCount ?? 0, droppedCount: r.droppedCount ?? 0 };
}

/** The public, unauthenticated form URL (render + submit live under it). */
export const publicFormUrl = (formId: string): string => `${root}/public-forms/${encodeURIComponent(formId)}`;

/** ADR 0331 §D3 — the hosted SPA fill page (share this); the JSON API URL above
 *  remains the embed contract. */
export const hostedFormUrl = (formId: string): string => `${window.location.origin}/f/${encodeURIComponent(formId)}`;

/** ADR 1322 D1 (BEH-06) — one field's figures in form analysis. Shares are 0–1 of starts. */
export interface FormFieldBehavior { key: string; label: string; reachedShare: number; typicalSlot: number | null; returns: number; deletes: number; errors: number; leftShare: number }
/** Where a form loses people: counts and timing, never content. `shortfall` > 0 means
 *  too few starts, and `fields` is empty. `submitted` is the browser's count,
 *  `serverSubmitted` the stored sends; the two are never divided. */
export interface FormBehavior {
  formId: string; days: number; device: 'all' | 'mobile' | 'tablet' | 'desktop';
  views: number; started: number; submitted: number; serverSubmitted: number;
  shortfall: number; fields: FormFieldBehavior[]; timeEdgesS: number[];
}
export async function getFormBehavior(orgId: string, formId: string, q: { days: 7 | 30 | 90; device: FormBehavior['device'] }): Promise<FormBehavior> {
  const params = new URLSearchParams({ days: String(q.days), device: q.device });
  const res = await fetch(`${root}/analytics/orgs/${encodeURIComponent(orgId)}/forms/${encodeURIComponent(formId)}/behavior?${params.toString()}`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`getFormBehavior returned ${res.status}`);
  return (await res.json()) as FormBehavior;
}
