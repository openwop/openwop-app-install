/**
 * Forms feature service (host-extension, ADR 0017 + ADR 0330) — the app's
 * standalone capture primitive. Org-scoped form definitions + an append-only
 * submission log — append-only on the CAPTURE path (nothing a submit does ever
 * removes an earlier row); an authenticated operator may delete one row
 * (`deleteSubmission`) and retention may purge by age. Destination effects (e.g. CRM contact creation) are NOT
 * this module's concern: after a submission persists, registered submission
 * sinks (ADR 0330 §D1, `submissionSinks.ts`) run fail-soft — the integrator
 * feature registers its sink at boot, so forms imports no destination
 * feature. Backed by the durable host_ext_kv.
 */

import { createHash, randomUUID } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { registerRetentionPurger, purgeRowsByAge } from '../../host/retentionPurger.js';
import { getRetentionHold } from '../../host/retentionHold.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { onCrmRecordDeleted } from '../../host/crmRecordLifecycle.js';
import { fireFormDeleted } from '../../host/formLifecycle.js';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import { pendingSinkRetry, runSubmissionSinks, SINK_ATTEMPT_LEASE_MS, trackSinkRetry, type SinkRetryState, type SubmissionCapture } from './submissionSinks.js';
import { formSubmissionCreated } from './emit.js';
import { fieldVisibility, firstMatchingRule, sanitizeAnswerCondition, sanitizeWhen, PAGE_BREAK_TYPE, type FieldWhen } from '../../host/formFieldConditions.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { reattributeSubjectActors, exportRowsNamingSubject } from '../../host/subjectActorReattribution.js';

const log = createLogger('forms.capture');

export type FieldType = 'text' | 'email' | 'number' | 'textarea' | 'select' | 'checkbox' | 'tel' | 'date' | 'pageBreak';
/** `number` was added when ADR 0516 adopted the wire's portable field kinds
 *  (`chat-card-packs.md:81`, RFC 0071 Phase 2). It was a REAL gap, not a
 *  completeness exercise: the shipped RSVP starter declared `type:"number"`,
 *  which did not exist, and the loader silently coerced it to `text` — the
 *  workaround was to force a guest COUNT into a bounded select. */
export const FIELD_TYPES: readonly FieldType[] = ['text', 'email', 'number', 'textarea', 'select', 'checkbox', 'tel', 'date', 'pageBreak'];
/** ADR 0558 — `pageBreak` is the deliberate ADR 0516 catalog change of the
 *  multi-page floor. It is a MARKER row, not a question: its `label` names the
 *  step it opens, its optional `when` (the ADR 0808 grammar, one condition)
 *  says when that step is shown, and it never carries a submitted value. It
 *  counts toward `MAX_FIELDS` (user decision 2026-12-19). Not a wire type: a
 *  form-content pack cannot author one (`formContentPackLoader` speaks the wire
 *  vocabulary), so the agent and pack lanes are unchanged (P4, deferred). */
export function isPageBreak(f: Pick<FormField, 'type'>): boolean {
  return f.type === PAGE_BREAK_TYPE;
}

/** Campaign Studio FRM-01 — a phone number as a person types it: an optional leading
 *  `+`, then digits with spaces, dots, hyphens and brackets, holding 5 to 15 digits
 *  (15 is the E.164 maximum). It checks the SHAPE only: no country rules, and it does
 *  not say the number exists. The value is stored as typed. The React mirror is
 *  `render/fieldFormats.ts` `isPhoneShaped`; a test pins the two together. */
export function isPhoneShaped(v: string): boolean {
  const s = v.trim();
  if (!/^\+?[0-9 ().-]{1,32}$/.test(s)) return false;
  const digits = s.replace(/[^0-9]/g, '').length;
  return digits >= 5 && digits <= 15;
}

/** FRM-01 — a real calendar day written `YYYY-MM-DD` (what `<input type="date">`
 *  submits). `2026-02-30` is refused: `Date` would roll it into March. */
export function isCalendarDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  dt.setUTCFullYear(y); // years 1–99: Date.UTC reads them as 1901–1999
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** ADR 0951 D2 — what a field collects, for behavior capture. Closed vocabulary. */
export type FieldSensitivity = 'payment' | 'health' | 'credential';
export const FIELD_SENSITIVITIES: readonly FieldSensitivity[] = ['payment', 'health', 'credential'];

/** Issue 6237 (WCAG 1.3.5, Identify Input Purpose) — the HTML autofill detail
 *  tokens a public form field may carry, so a browser can fill name, organization
 *  or email. Closed vocabulary: the contact and address purposes a public form
 *  plausibly asks for. Payment (`cc-*`) and credential (`current-password`,
 *  `one-time-code`, …) tokens are deliberately absent: a public form that asks
 *  the browser to fill a card or a password is the phishing shape. */
export const FIELD_AUTOCOMPLETE_TOKENS = [
  'name', 'given-name', 'family-name', 'email', 'tel', 'organization', 'organization-title',
  'street-address', 'address-level2', 'address-level1', 'postal-code', 'country-name', 'url',
] as const;
export type FieldAutocomplete = typeof FIELD_AUTOCOMPLETE_TOKENS[number];

export interface FormField {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  options?: string[]; // `select` only
  /** UX_UPGRADE-forms F-G1 — optional help text shown under the control on the
   *  public fill surface (wired through `ui/Field`'s `help` → `aria-describedby`).
   *  "Microcopy where users hesitate" is 2026 form practice and every comparable
   *  builder authors it per field. Bounded like any other authored string. */
  description?: string;
  /** F9 (round 3) — `number`-only authored constraints, the `options`-is-select-
   *  only precedent. Enforced at submit (server) AND mirrored client-side so a
   *  visitor is never told to retry something the server will always reject.
   *  `step` counts from `min` when authored, else from 0. */
  min?: number;
  max?: number;
  step?: number;
  /** ADR 0808 — conditional visibility (`form-content-packs.md` §"Conditional
   *  visibility"): the workflow edge-condition grammar over `fields.<key>` of an
   *  earlier field. Hidden ⇒ not required, and its value is not kept. */
  when?: FieldWhen;
  /** ADR 0951 D2 — authored; absent means "ordinary". The public renderer stamps
   *  it on the control as `data-owx-sensitivity`, and session recording never
   *  records a page carrying one (`replayCapture.NEVER_RECORD_SELECTOR`). */
  sensitivity?: FieldSensitivity;
  /** Issue 6237 — the HTML autofill token passed through to the rendered control
   *  (`FIELD_AUTOCOMPLETE_TOKENS`). Not kept on a `checkbox`, where it means nothing. */
  autocomplete?: FieldAutocomplete;
}

export type FormStatus = 'draft' | 'published';

/** Campaign Studio FRM-03 — what a visitor sees after submitting, chosen by an
 *  answer. Endings are judged in authored order against the answers that were
 *  KEPT (a hidden question's answer is not); the first match wins, and with no
 *  match the form's `submitMessage` (or the default) is shown. `linkUrl` is a
 *  link the visitor may follow. `redirect` sends the visitor there by itself, and
 *  only to a LIVE custom domain of the form's own client (user decision
 *  2026-12-19): checked when the ending is saved AND again on every submit, so a
 *  domain that is later removed or fails its re-check falls back to the link. */
export interface FormEnding {
  when: FieldWhen;
  message: string;
  linkUrl?: string;
  redirect?: true;
}

/**
 * ADR 0246 (STRAT-PORTAL) — routes this form's submissions to a priority-matrix
 * intake list. This is the STRUCTURAL agent-write safety boundary: an anonymous
 * public submitter never picks the target list; an authenticated form owner
 * pre-authorizes exactly one list here (via `updateForm`). The bridge chain
 * reads `listId` from THIS binding, never from submission values. `listId` is
 * stored opaquely (forms stays priority-matrix-import-free); its org-ownership
 * is enforced at the write boundary by `submit-idea` (`expectedOrgId`). The
 * `*Field` keys map submission values onto the idea and MUST name real fields.
 */
export interface IntakeBinding {
  listId: string;
  titleField: string;
  requesterField?: string;
  notesField?: string;
}

export interface FormDef {
  formId: string;
  tenantId: string;
  orgId: string;
  title: string;
  status: FormStatus;
  fields: FormField[];
  createToContact: boolean;
  /** ADR 0850 D1 (user decision 2026-10-07) — file a service-desk ticket for each
   *  submission, in THIS form's own org. Off by default: a form opts in. Absent ⇒
   *  false (rows written before the flag existed file nothing). */
  createTicket?: boolean;
  /** FRM-11 — send the form's creator an in-app notification for each clean
   *  submission (`submissionAlert.ts`). Off by default; absent ⇒ false. */
  alertOnSubmission?: boolean;
  /** ADR 0338 §D1 — the key of a `checkbox` field that is an EXPLICIT email
   *  marketing opt-in; the email feature's consent sink acts only on `true`. */
  emailOptInField?: string;
  submitMessage?: string;
  /** FRM-03 — endings chosen by answer; absent ⇒ every visitor gets `submitMessage`. */
  endings?: FormEnding[];
  /** FRM-06 — also hold a public submission that carries no valid, fresh timing
   *  token (`submitTiming.ts`). Off by default: an absent token is what a cached
   *  page or an older open tab sends. Absent ⇒ false. */
  strictSpamCheck?: boolean;
  intakeBinding?: IntakeBinding;
  /** ADR 0516 §Provenance — set ONLY when the form was instantiated from a
   *  `form-content` pack template. Absent means hand-authored: the two are
   *  otherwise indistinguishable, since instantiation COPIES the fields.
   *
   *  Stamped server-side from the pack registry, never from the request body —
   *  no route reads it off the wire, so a caller cannot claim an origin it does
   *  not have. Records the origin at the moment of creation; it is NOT a live
   *  link, and the user is free to edit the form away from the template
   *  afterwards.
   *
   *  `templateVersion` is OPTIONAL because it was added after the stamp itself
   *  (#2941 vs #2924). This is a JSON blob store with no migration, so rows
   *  written in between keep their three-key shape FOREVER — a required field
   *  here would be the type lying about data that already exists. Its absence
   *  is real information: "stamped before we recorded the template revision". */
  originTemplate?: { templateId: string; packName: string; packVersion: string; templateVersion?: string };
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface Submission {
  submissionId: string;
  tenantId: string;
  orgId: string;
  formId: string;
  values: Record<string, string | number | boolean>;
  contactId?: string;
  /** ADR 0860 D7 — set only when the sink that supplied `contactId` CREATED that
   *  contact (never on the ADR 0627 D6 attach to an existing one). The form
   *  submit links a visitor session only under this flag. */
  contactCreated?: true;
  error?: string;
  /** `sessionKey` (ADR 0226, additive): the visitor's analytics session key,
   *  when the submitting page supplied one — the form-submit identity-link input.
   *  `context` (ADR 0332, additive): OPAQUE embed-surface provenance (e.g. a
   *  funnel page passes funnelId/stepId/visitor) — bounded, string-only, and
   *  assigned no meaning by forms itself (the meta.utm posture). */
  meta: { referrer?: string; utm?: Record<string, string>; sessionKey?: string; context?: Record<string, string> };
  /** ADR 0584 (FORM-UX-1) — this submission tripped an abuse control and is
   *  QUARANTINED, not lost: it is stored, excluded from the sinks and the host
   *  event, and shown to the operator behind a "flagged" chip so a
   *  false-positive lead can be recovered by a human. Absent on a clean row.
   *
   *  The old posture answered `200 {ok:true}` and persisted NOTHING, so a real
   *  person whose browser extension filled the decoy was told "Thanks — your
   *  submission was received" over a lead that existed nowhere. The only trace
   *  was a WARN line no operator surface reads. */
  flagged?: 'honeypot' | 'guard' | 'burst' | 'timing';
  /** ADR 0850 D2 — what the visitor was shown as the email opt-in, snapshotted at
   *  capture. The consent sink reads THIS, never the live form: an author who later
   *  re-designates the opt-in, or makes it required, must not change what an old
   *  tick meant. Absent when the form designated no opt-in, and on rows written
   *  before this ADR (which then record no consent on release). */
  optIn?: { field: string; label: string; required: boolean };
  /** ADR 0850 D3 — a human released this row from quarantine. */
  releasedAt?: string;
  /** The releasing user's id (`User.userId`, opaque). */
  releasedBy?: string;
  /** ADR 0850 D3 — stamped by the subject eraser; a marker, so "was this erased?"
   *  never depends on scanning values for the tombstone. */
  erasedAt?: string;
  /** ADR 0850 D4 — a removal CLAIM: set by the CAS that wins the right to delete
   *  this row, so a concurrent release fails its swap instead of moving occupancy
   *  the delete is about to credit back. A row carrying it reads as absent. */
  removing?: true;
  /** ADR 0330 correction 2026-12-15 — a destination has not taken this lead yet.
   *  `sinkRetry.ts` works it off; gone once it did or once it never will. */
  sinkRetry?: SinkRetryState;
  createdAt: string;
}

/** The erasure tombstone (`erasure.ts` `ERASED_VALUE`, which re-exports this —
 *  declared here so the service can recognise an erased row without importing
 *  the eraser that imports it). */
export const ERASED_SUBMISSION_VALUE = 'erased:subject';

/** Erased on request. A row erased before `erasedAt` existed is known by its values
 *  (FRM2CD-2). Nothing may be delivered from it. */
export function isErasedSubmission(s: Pick<Submission, 'values' | 'erasedAt'>): boolean {
  const values = Object.values(s.values ?? {});
  return Boolean(s.erasedAt) || (values.length > 0 && values.every((v) => v === ERASED_SUBMISSION_VALUE));
}

/** A fixed decoy field the public render asks the client to include (hidden). A
 *  non-empty value on submit ⇒ probably a bot ⇒ the submission is QUARANTINED
 *  (ADR 0584; this said "silently dropped", the posture 0584 retired —
 *  grade-code FRM2CD-7). */
export const HONEYPOT_FIELD = '_hp_ref';
const MAX_FIELDS = 50;
/** Per-field help text (F-G1) — a sentence of guidance, not a paragraph. */
const MAX_DESCRIPTION = 300;
export const MAX_FIELD_LEN = 5_000;
/** ADR 0516 Phase 2a — bounds on AUTHORED strings and option lists.
 *
 *  These sit here, on the shared create path, rather than in the form-content
 *  pack loader: the loader can only bound what a PACK ships, and a hand-typed
 *  10MB label is the same denial-of-service on the same public page. Bounding at
 *  the single choke point means pack input and typed input get identical
 *  treatment — which is the property that makes "instantiate through createForm"
 *  worth anything.
 *
 *  TRUNCATE, never throw — the `MAX_DESCRIPTION` precedent below. An existing
 *  form with an over-long label must keep saving; a hostile one must stop being
 *  unbounded. Throwing here would turn a cap into a migration. */
const MAX_LABEL = 1_000;
const MAX_TITLE = 200;
/** A country picker has ~195 entries and a currency picker ~180 — both ordinary
 *  form fields. The first draft of this cap was 100, which would have SILENTLY
 *  truncated a country select: a product regression wearing hardening's clothes.
 *  250 clears the real lists and still refuses the 100k-entry render bomb. */
const MAX_OPTIONS = 250;
const MAX_OPTION_LEN = 200;
/** The post-submit confirmation, rendered on the public page. Bounded like every
 *  other authored string — it was missed in the first pass. */
const MAX_SUBMIT_MESSAGE = 2_000;
const MAX_VALUES_CHARS = 20_000;
/** FRM-03 — endings are judged on every submit; ten covers a scored quiz. */
export const MAX_ENDINGS = 10;
const MAX_ENDING_URL = 2_000;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const forms = new DurableCollection<FormDef>('forms:def', (f) => f.formId, undefined, (f) => f.tenantId);
declareCollection('forms:def', { // ADR 1169 P2
  owner: 'forms', description: 'A form definition of an org: title, status, fields, endings, routing flags, opt-in field, intake binding, template origin and the creating user', tenantKey: 'indexed', pii: ['createdBy'], erasure: 'eraser', retention: { kind: 'permanent', reason: 'kept until a user deletes the form' }, references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'refuse' }, { field: 'intakeBinding.listId', target: 'priority-matrix:list', onDelete: 'keep' }],
});
const submissions = new DurableCollection<Submission>('forms:submission', (s) => s.submissionId, undefined, (s) => s.tenantId);
declareCollection('forms:submission', { // ADR 1169 P2
  owner: 'forms', description: 'One captured form submission: the visitor answers, visitor meta, the CRM contact it created or attached, quarantine flag, opt-in snapshot and the releasing user', tenantKey: 'indexed', pii: ['values', 'meta', 'releasedBy'], erasure: 'eraser', retention: { kind: 'permanent', reason: 'no fixed window in code; a tenant confidential-pii retention policy, when set, purges rows older than it' }, references: [{ field: 'formId', target: 'forms:def', onDelete: 'cascade' }, { field: 'contactId', target: 'crm:contact', onDelete: 'unlink' }, { field: 'orgId', target: 'access-orgs', onDelete: 'refuse' }],
});

// Grade-data FRMD-1 — submissions are captured third-party PII (a visitor's
// values carry name/email). Log-mask the value bag + retention-purge by age,
// the cdp/crm pattern. Purge ages on `createdAt`.
//
// CORRECTION (ADR 0584 / FORM-1). This block used to end: "DELIBERATELY NOT a
// `registerSubjectEraser` consumer — the crm precedent (contactsService.ts): a
// submission is a business record the tenant holds ABOUT someone else;
// retention (+ the CRM erasure path via the contact) is the honest lifecycle."
// Every leg of that sentence was false by the time it was read back:
//   (a) The CRM precedent it named was OVERTURNED as the CRM-2 defect —
//       `crm/erasure.ts` now registers an eraser AND a `SubjectKeyResolver`, so
//       the ADR 0381 seam delivers a resolved `contactId` to every registrant.
//   (b) The "CRM erasure path via the contact" never reached forms: erasing the
//       contact left the respondent's own name and email sitting in
//       `submission.values`, and `onCrmRecordDeleted` below strips only the
//       contactId POINTER — which makes the residual PII HARDER to find.
//   (c) The retention fallback is off on two independent default switches (the
//       sweep daemon needs `OPENWOP_RETENTION_SWEEP_ENABLED`, and the
//       `confidential-pii` window defaults to `null` = never purge).
// `features/forms/erasure.ts` now registers the eraser; the anonymize-don't-
// delete decision and the stores it deliberately does NOT touch are argued
// there, beside the registration, rather than asserted here.
declarePiiFields('forms.submission', ['values', 'meta']);
registerRetentionPurger({
  feature: 'forms',
  dryRun: 'rows-by-age',
  async purge(tenantId, classification, cutoffIso) {
    if (!tenantId || classification !== 'confidential-pii') return 0;
    const rows = await submissions.listForTenantIndexed(tenantId);
    // ADR 0584 §Correction — the counters are OCCUPANCY, so a purge must give
    // the budget back. Held by id because `purgeRowsByAge` hands the delete
    // callback an id, not the row, and the row is what says which bucket to
    // credit (`flaggedCount` vs `count`).
    //
    // ADR 0850 D4 — the bucket is credited from the row the removal CLAIMED, not
    // from this listing: a release between the listing and the delete moves the
    // row from `flaggedCount` to `count`, and crediting the stale bucket drifts both.
    return purgeRowsByAge('forms:submission', rows, tenantId, cutoffIso,
      (s) => ({ tenantId: s.tenantId, updatedAt: s.createdAt, id: s.submissionId }),
      async (id) => { await removeSubmission(id); });
  },
});

// FRMD-4 — a deleted CRM contact must not leave `submission.contactId`
// dangling: strip the pointer (the submission itself is forms-owned history
// and stays). Best-effort by seam contract.
onCrmRecordDeleted('forms-submission-contact-unlink', async ({ tenantId, entity, recordId }) => {
  if (entity !== 'contact') return;
  const rows = await submissions.listForTenantIndexed(tenantId);
  for (const s of rows) {
    if (s.contactId !== recordId) continue;
    // ADR 0850 D4 — a patch of the CURRENT row, never a put of the listed one: a
    // row erased or deleted after the listing must stay erased or deleted.
    await patchSubmission(s.submissionId, (cur) => {
      if (cur.contactId !== recordId) return null;
      const next = { ...cur };
      delete next.contactId;
      return next;
    }).catch((err) => log.warn('submission_contact_unlink_failed', { tenantId, error: err instanceof Error ? err.message : String(err) }));
  }
});

/**
 * ADR 0850 D4 — the ONE way to change a stored submission after capture.
 *
 * Reads the current row, applies `fn`, and swaps against what it read, with at
 * most five attempts. `fn` returning `null` means "nothing to change". A missing
 * (or removal-claimed) row writes NOTHING — this is the property the old
 * post-sink `put` lacked: it wrote the in-memory row back over an erasure or a
 * delete that landed while the sinks ran, restoring the erased values or
 * re-creating the deleted row. There is deliberately no `put` fallback: running
 * out of attempts THROWS, so the caller (the eraser above all) reports a failure
 * rather than a write that did not happen.
 */
export async function patchSubmission(id: string, fn: (cur: Submission) => Submission | null): Promise<Submission | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const cur = await submissions.get(id);
    if (!cur) return null;
    // grade-code FRM2CD-1 — a claimed row is FINISHED, never skipped: a delete
    // that threw after its claim would otherwise leave the row (and its PII)
    // invisible to every reader yet reported as handled by the eraser and the
    // purger. A delete that fails again throws, so the caller reports it.
    if (cur.removing) { await removeSubmission(id); return null; }
    const next = fn(cur);
    if (!next) return cur;
    if (await submissions.compareAndSwap(cur, next)) return next;
  }
  throw new OpenwopError('conflict', `Submission ${id} kept changing; the update was not applied.`, 409, { submissionId: id });
}

/**
 * ADR 0850 D4 — remove one submission and give its occupancy back, crediting the
 * bucket of the row this call CLAIMED. The claim (`removing: true`) is a CAS, so a
 * release racing the removal fails one of the two swaps and the counters cannot
 * drift (ADR 0584 FORM-BUDGET-1). `guard` lets a caller refuse a row it may not
 * remove (the tenant+org+form check). Returns the removed row, or null.
 */
async function removeSubmission(id: string, guard?: (cur: Submission) => boolean): Promise<Submission | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const cur = await submissions.get(id);
    if (!cur) return null;
    if (guard && !guard(cur)) return null;
    // grade-code FRM2CD-1 — a row already claimed (a removal whose delete threw)
    // is resumed: no second claim, straight to the delete.
    if (!cur.removing && !(await submissions.compareAndSwap(cur, { ...cur, removing: true }))) continue;
    // Credit occupancy only when THIS call deleted the row, so a resumed and an
    // original removal can never both credit it.
    if (await submissions.delete(id)) {
      await adjustCounts(cur.formId, cur.tenantId, { [cur.flagged ? 'flaggedCount' : 'count']: -1 });
    }
    return cur;
  }
  throw new OpenwopError('conflict', `Submission ${id} kept changing; it was not removed.`, 409, { submissionId: id });
}

/** GC-FRM-7/FORMS-1 (grade pass 2026-07-10, architect-adjudicated) — the
 *  per-form submission counter: a POINT-LOOKUP abuse ceiling for the public
 *  anonymous write path (counting rows per submit would be the O(rows) scan
 *  class FORMS-2 killed).
 *
 *  ADR 0584 (FORM-4 half): the word "CAS" used to sit here over a plain
 *  read-modify-write. It is a real `compareAndSwap` with a bounded retry now,
 *  so the ceiling this counter defends cannot be walked past by concurrency.
 *
 *  `flaggedCount` / `droppedCount` are the FORM-UX-1 operator signal: how many
 *  submissions were quarantined by an abuse control, and how many were refused
 *  outright once the quarantine budget was full. A form silently losing every
 *  lead to a false-positive honeypot used to look identical to a form nobody
 *  submits; these two numbers are the difference.
 *
 *  ADR 0584 §Correction (FORM-BUDGET-1) — `count` and `flaggedCount` are
 *  OCCUPANCY counts: how many rows this form currently holds in each bucket.
 *  They shipped as LIFETIME tallies that only ever incremented, and nothing in
 *  `src/` decremented them — so the quarantine budget below expired
 *  PERMANENTLY once a form had ever accrued 1 000 trips (routine over months on
 *  a public page, and forceable in ~17 minutes from one IP at the default
 *  read budget). Every later trip took the drop path, which means the recovery
 *  promise the `Submission.flagged` docblock makes ("a false-positive lead can
 *  be recovered by a human") was true only for the first 1 000 trips in a
 *  form's life, and no surface said so. Occupancy makes the promise durable:
 *  the budget is what is HELD RIGHT NOW, and every path that removes a row —
 *  the retention purger above, `deleteSubmission` below — gives it back.
 *
 *  `droppedCount` stays a lifetime tally ON PURPOSE: it counts submissions
 *  that have no row at all, so there is nothing whose removal could credit it.
 *  It is a history of refusals, not an occupancy. */
interface SubmissionCount { formId: string; tenantId: string; count: number; flaggedCount?: number; droppedCount?: number }
const submissionCounts = new DurableCollection<SubmissionCount>('forms:subcount', (c) => c.formId, undefined, (c) => c.tenantId);
declareCollection('forms:subcount', { // ADR 1169 P2
  owner: 'forms', description: 'The per-form occupancy counters of held and quarantined submissions plus the lifetime refused count, the public submit abuse ceiling', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row per form, deleted with the form' }, references: [{ field: 'formId', target: 'forms:def', onDelete: 'cascade' }],
});
/** Hard cap per form — an abuse ceiling, refused honestly (429), recorded in
 *  the ADR 0330 addendum. Legit volume near this scale needs export/retention
 *  tooling, not silent growth. */
export const MAX_SUBMISSIONS_PER_FORM = 50_000;
/** ADR 0584 — the QUARANTINE budget, deliberately separate from the 50k lead
 *  ceiling above. Flagged rows are stored so a false positive is recoverable,
 *  but they must never be able to consume the budget real leads need: a bot
 *  flood fills this 1 000 and stops, while genuine capture keeps its full
 *  50 000. Past the budget a submit is refused HONESTLY (429) rather than
 *  answered with a thank-you — the whole point of this change.
 *
 *  §Correction (FORM-BUDGET-1): this is an OCCUPANCY budget — see
 *  `SubmissionCount`. As a lifetime tally it made the recovery promise expire
 *  permanently, which is the opposite of what a quarantine is for. */
export const MAX_FLAGGED_PER_FORM = 1_000;

export interface SubmissionStats { count: number; flaggedCount: number; droppedCount: number }


/** The operator-visible abuse numbers for one form (FORM-UX-1). */
export async function submissionStatsOf(formId: string): Promise<SubmissionStats> {
  const row = await submissionCounts.get(formId);
  return { count: row?.count ?? 0, flaggedCount: row?.flaggedCount ?? 0, droppedCount: row?.droppedCount ?? 0 };
}

/**
 * ADR 0584 (FORM-4) — move one counter field ATOMICALLY. A blind
 * `put({count: current + 1})` loses every concurrent increment but one, and
 * the drift grows with contention — precisely the load the ceiling exists to
 * stop. `compareAndSwap` against the row we read; on a lost race re-read and
 * retry, bounded. Exhausting the retries is LOGGED rather than silently
 * dropped: an undercounted ceiling is a security fact, not a rounding error.
 *
 * §Correction (FORM-BUDGET-1) — `delta` may be NEGATIVE, because the two row
 * counters are occupancy. Clamped at 0: a counter that could go negative would
 * hand out budget that no row ever paid for, which is the same class of lie in
 * the other direction.
 */
type CountField = 'count' | 'flaggedCount' | 'droppedCount';
async function adjustCount(formId: string, tenantId: string, field: CountField, delta = 1): Promise<void> {
  await adjustCounts(formId, tenantId, { [field]: delta });
}

/** ADR 0850 D4 — move several counter fields in ONE swap, so a release's
 *  `flaggedCount -1, count +1` cannot land half-way. */
async function adjustCounts(formId: string, tenantId: string, deltas: Partial<Record<CountField, number>>): Promise<void> {
  const entries = Object.entries(deltas) as Array<[CountField, number]>;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await submissionCounts.get(formId);
    // A decrement against a counter row that does not exist is a no-op, not a
    // row creation: there is no occupancy to give back.
    if (!current && entries.every(([, d]) => d < 0)) return;
    const base: SubmissionCount = current ?? { formId, tenantId, count: 0 };
    const next: SubmissionCount = { ...base };
    for (const [field, delta] of entries) next[field] = Math.max(0, (base[field] ?? 0) + delta);
    if (await submissionCounts.compareAndSwap(current, next)) return;
  }
  log.warn('submission_counter_contended', { tenantId, formId, deltas });
}

/** Test-only — seed the counter so the cap path is testable without 50k rows. */
export async function __setSubmissionCountForTests(formId: string, tenantId: string, count: number, flaggedCount?: number): Promise<void> {
  const existing = await submissionCounts.get(formId);
  await submissionCounts.put({ ...(existing ?? {}), formId, tenantId, count, ...(flaggedCount !== undefined ? { flaggedCount } : {}) });
}

function sanitizeFields(input: unknown): FormField[] {
  if (!Array.isArray(input)) throw new OpenwopError('validation_error', '`fields` MUST be an array.', 400, { field: 'fields' });
  if (input.length > MAX_FIELDS) throw new OpenwopError('validation_error', `A form may have at most ${MAX_FIELDS} fields.`, 400, {});
  const seen = new Set<string>();
  const earlier: string[] = [];
  const breakKeys = new Set<string>();
  const out = input.map((raw, i) => {
    const f = (raw ?? {}) as Record<string, unknown>;
    const key = typeof f.key === 'string' ? f.key.trim() : '';
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(key)) throw new OpenwopError('validation_error', `fields[${i}].key MUST match [a-zA-Z0-9_]{1,64}.`, 400, {});
    if (key === HONEYPOT_FIELD) throw new OpenwopError('validation_error', `fields[${i}].key is reserved.`, 400, { field: key });
    if (seen.has(key)) throw new OpenwopError('validation_error', `Duplicate field key: ${key}.`, 400, { field: key });
    seen.add(key);
    const type = FIELD_TYPES.includes(f.type as FieldType) ? (f.type as FieldType) : 'text';
    // Trim + bound. Unbounded before ADR 0516 Phase 2a: a label is rendered on the
    // PUBLIC fill page, so its length is a resource question, not a taste one.
    const rawLabel = typeof f.label === 'string' ? f.label.trim() : '';
    const label = rawLabel ? rawLabel.slice(0, MAX_LABEL) : key;
    // ADR 0558 — a page break carries its step name and one optional condition,
    // nothing else: it is never required and never collects a value. Its
    // condition may name only an earlier DATA field (a break has no value).
    if (type === 'pageBreak') {
      const brk: FormField = { key, label, type, required: false };
      if (f.when !== undefined && f.when !== null) brk.when = sanitizeWhen(refuseBreakRef(f.when, i, key, breakKeys), i, key, new Set(earlier));
      breakKeys.add(key);
      return brk;
    }
    const field: FormField = { key, label, type, required: f.required === true };
    // Options are authored strings on a public page too — bound the COUNT and each
    // entry. A select with 100k options is a render-time denial of service that no
    // amount of field-count capping catches.
    if (type === 'select') {
      field.options = Array.isArray(f.options)
        ? f.options
            .filter((o): o is string => typeof o === 'string')
            .slice(0, MAX_OPTIONS)
            .map((o) => o.slice(0, MAX_OPTION_LEN))
        : [];
    }
    // F9 — number-only constraints; every other type DROPS them (the same
    // closed-world posture as `options`: an authored constraint on a text field
    // is an authoring error swallowed nowhere — it simply never persists).
    if (type === 'number') {
      const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
      const min = num(f.min);
      const max = num(f.max);
      const step = num(f.step);
      if (step !== undefined && step <= 0) throw new OpenwopError('validation_error', `fields[${i}].step MUST be > 0.`, 400, { field: key });
      if (min !== undefined && max !== undefined && min > max) throw new OpenwopError('validation_error', `fields[${i}].min MUST be ≤ max.`, 400, { field: key });
      if (min !== undefined) field.min = min;
      if (max !== undefined) field.max = max;
      if (step !== undefined) field.step = step;
    }
    // Trim FIRST so a whitespace-only description clears rather than persisting
    // an empty help slot the renderer would draw as a blank line.
    const description = typeof f.description === 'string' ? f.description.trim().slice(0, MAX_DESCRIPTION) : '';
    if (description) field.description = description;
    if (f.when !== undefined && f.when !== null) field.when = sanitizeWhen(refuseBreakRef(f.when, i, key, breakKeys), i, key, new Set(earlier));
    // ADR 0951 D2 — an unknown value is an authoring error, not silently dropped:
    // a mistyped "helth" would otherwise leave a health form recordable.
    if (f.sensitivity !== undefined && f.sensitivity !== null && f.sensitivity !== '') {
      if (!FIELD_SENSITIVITIES.includes(f.sensitivity as FieldSensitivity)) {
        throw new OpenwopError('validation_error', `fields[${i}].sensitivity MUST be one of: ${FIELD_SENSITIVITIES.join(', ')}.`, 400, { field: key });
      }
      field.sensitivity = f.sensitivity as FieldSensitivity;
    }
    // Issue 6237 — an unknown token is an authoring error (a typo would silently
    // lose autofill); on a checkbox the token is dropped, like `options` off a select.
    if (f.autocomplete !== undefined && f.autocomplete !== null && f.autocomplete !== '') {
      if (!(FIELD_AUTOCOMPLETE_TOKENS as readonly unknown[]).includes(f.autocomplete)) {
        throw new OpenwopError('validation_error', `fields[${i}].autocomplete MUST be one of: ${FIELD_AUTOCOMPLETE_TOKENS.join(', ')}.`, 400, { field: key });
      }
      if (type !== 'checkbox') field.autocomplete = f.autocomplete as FieldAutocomplete;
    }
    earlier.push(key);
    return field;
  });
  // ADR 0558 — every step holds at least one question. A break that ends the
  // list, or sits straight after another, would open an empty page: refused by
  // name rather than silently dropped (the builder names it as a blocker too).
  out.forEach((f, i) => {
    if (!isPageBreak(f)) return;
    const next = out[i + 1];
    if (!next || isPageBreak(next)) {
      throw new OpenwopError('validation_error', `fields[${i}] is a page break that opens an empty step: put at least one field after it, or remove it.`, 400, { field: f.key, reason: 'empty_step' });
    }
  });
  return out;
}

/** ADR 0558 — a condition on a page break collects no answer, so naming one is
 *  refused with its own reason instead of the generic "not an earlier field". */
function refuseBreakRef(when: unknown, i: number, key: string, breakKeys: ReadonlySet<string>): unknown {
  const left = when && typeof when === 'object' ? (when as { left?: unknown }).left : undefined;
  const m = typeof left === 'string' ? /^fields\.(.+)$/.exec(left) : null;
  if (m && breakKeys.has(m[1]!)) {
    throw new OpenwopError('validation_error', `fields[${i}].when names "${m[1]}", a page break, which collects no answer.`, 400, { field: key, reason: 'when_names_page_break' });
  }
  return when;
}

/** ADR 0246 — validate an intake binding against the form's own fields. `listId`
 *  is well-formedness-only (opaque to forms; org-ownership is a write-boundary
 *  check in `submit-idea`). `null` clears the binding. */
function sanitizeIntakeBinding(raw: unknown, fields: FormField[]): IntakeBinding | undefined {
  if (raw === null || raw === undefined) return undefined;
  const b = (raw ?? {}) as Record<string, unknown>;
  const listId = typeof b.listId === 'string' ? b.listId.trim() : '';
  if (!listId || listId.length > 200) throw new OpenwopError('validation_error', '`intakeBinding.listId` is required.', 400, { field: 'intakeBinding.listId' });
  // ADR 0558 — a page break collects no value, so it can never be mapped.
  const keys = new Set(fields.filter((f) => !isPageBreak(f)).map((f) => f.key));
  const field = (name: 'titleField' | 'requesterField' | 'notesField', required: boolean): string | undefined => {
    const v = typeof b[name] === 'string' ? (b[name] as string).trim() : '';
    if (!v) {
      if (required) throw new OpenwopError('validation_error', `\`intakeBinding.${name}\` is required.`, 400, { field: `intakeBinding.${name}` });
      return undefined;
    }
    if (!keys.has(v)) throw new OpenwopError('validation_error', `\`intakeBinding.${name}\` must name a form field.`, 400, { field: `intakeBinding.${name}`, value: v });
    return v;
  };
  const titleField = field('titleField', true) as string;
  const requesterField = field('requesterField', false);
  const notesField = field('notesField', false);
  return { listId, titleField, ...(requesterField ? { requesterField } : {}), ...(notesField ? { notesField } : {}) };
}

export async function listForms(tenantId: string, orgId: string): Promise<FormDef[]> {
  // Grade pass 2026-07-10 (FORMS-2): a tenant-slice scan via the GOV-1 index,
  // not a full cross-tenant `list()` — bounded by the caller's own forms.
  const all = await forms.listForTenantIndexed(tenantId);
  return all.filter((f) => f.orgId === orgId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Tenant+org-guarded read (the authed surface + ctx.features.forms use this). */
export async function getForm(tenantId: string, orgId: string, formId: string): Promise<FormDef | null> {
  const f = await forms.get(formId);
  return f && f.tenantId === tenantId && f.orgId === orgId ? f : null;
}

function sanitizeEmailOptInField(raw: unknown, fields: FormField[]): string | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') throw new OpenwopError('validation_error', '`emailOptInField` MUST be a string field key.', 400, { field: 'emailOptInField' });
  const f = fields.find((x) => x.key === raw);
  if (!f || f.type !== 'checkbox') throw new OpenwopError('validation_error', '`emailOptInField` MUST name an existing checkbox field.', 400, { field: 'emailOptInField' });
  return raw;
}

/** ADR 0850 D2 — is the designated email opt-in a REQUIRED checkbox? A required
 *  checkbox must be ticked to submit (R2 F4), so designating one makes consent a
 *  condition of the service — not freely given (GDPR Art. 7(4), Recital 43). */
function optInIsRequired(optInField: string | undefined, fields: FormField[]): boolean {
  return !!optInField && fields.some((f) => f.key === optInField && f.required);
}
const optInRequiredError = (key: string): OpenwopError => new OpenwopError(
  'validation_error',
  `The email opt-in checkbox \`${key}\` cannot be required: consent must be optional. Make the checkbox optional, or clear the opt-in.`,
  400, { field: 'emailOptInField', reason: 'opt_in_required' },
);

/** FRM-03 — an ending's link: https only, no embedded credentials. A public form
 *  must not hand a visitor a `javascript:` link or one that carries a login. */
function sanitizeEndingUrl(raw: unknown, i: number): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const refuse = (why: string): OpenwopError => new OpenwopError('validation_error', `endings[${i}].linkUrl ${why}`, 400, { field: `endings[${i}].linkUrl`, reason: 'ending_link_invalid' });
  if (typeof raw !== 'string' || raw.length > MAX_ENDING_URL) throw refuse(`MUST be a string of at most ${MAX_ENDING_URL} characters.`);
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw refuse('MUST be a full https:// address.'); }
  if (url.protocol !== 'https:') throw refuse('MUST be a full https:// address.');
  if (url.username || url.password) throw refuse('MUST NOT carry a user name or password.');
  return url.href;
}

/** Validate authored endings against `fields`. `null`, absent or `[]` ⇒ none. */
function sanitizeEndings(input: unknown, fields: FormField[]): FormEnding[] | undefined {
  if (input === undefined || input === null) return undefined;
  if (!Array.isArray(input)) throw new OpenwopError('validation_error', '`endings` MUST be an array.', 400, { field: 'endings' });
  if (input.length > MAX_ENDINGS) throw new OpenwopError('validation_error', `A form may have at most ${MAX_ENDINGS} endings.`, 400, { field: 'endings', reason: 'too_many_endings' });
  const keys = new Set(fields.map((f) => f.key));
  const out = input.map((raw, i): FormEnding => {
    const e = (raw ?? {}) as Record<string, unknown>;
    const when = sanitizeAnswerCondition(e.when, `endings[${i}].when`, keys);
    const message = typeof e.message === 'string' ? e.message.trim().slice(0, MAX_SUBMIT_MESSAGE) : '';
    if (!message) throw new OpenwopError('validation_error', `endings[${i}].message MUST be a non-empty string.`, 400, { field: `endings[${i}].message`, reason: 'ending_message_missing' });
    const linkUrl = sanitizeEndingUrl(e.linkUrl, i);
    if (e.redirect !== undefined && typeof e.redirect !== 'boolean') throw new OpenwopError('validation_error', `endings[${i}].redirect MUST be true or false.`, 400, { field: `endings[${i}].redirect` });
    if (e.redirect === true && !linkUrl) throw new OpenwopError('validation_error', `endings[${i}] sends visitors on by itself, so it needs a link.`, 400, { field: `endings[${i}].linkUrl`, reason: 'ending_redirect_no_link' });
    return { when, message, ...(linkUrl ? { linkUrl } : {}), ...(e.redirect === true ? { redirect: true as const } : {}) };
  });
  return out.length > 0 ? out : undefined;
}

/** FRM-03 — what to show after a submission whose kept answers are `values`.
 *  `redirect` is what the AUTHOR asked for; `redirectTarget` is whether it may
 *  happen now. */
export function endingFor(form: Pick<FormDef, 'endings' | 'submitMessage'>, values: Record<string, unknown>): { message?: string; linkUrl?: string; redirect?: true } {
  const match = form.endings ? firstMatchingRule(form.endings, values) : undefined;
  if (match) return { message: match.message, ...(match.linkUrl ? { linkUrl: match.linkUrl } : {}), ...(match.redirect ? { redirect: true as const } : {}) };
  return form.submitMessage ? { message: form.submitMessage } : {};
}

/** The custom-domain hostnames of one client that are serving right now. The
 *  ONE shared predicate (`isServingDomain`, ADR 0948 P6a): a domain whose removal
 *  is still releasing its edge certificate keeps `status: 'live'` but no longer
 *  serves, so it is not a redirect target. */
async function liveHostsOf(tenantId: string, orgId: string): Promise<Set<string>> {
  const { listDomains, isServingDomain } = await import('../../host/customDomains.js');
  return new Set((await listDomains(tenantId, orgId)).filter(isServingDomain).map((d) => d.hostname.toLowerCase()));
}

/** Campaign Studio FRM-03 (user decision 2026-12-19) — the address a visitor may be
 *  sent to by itself: the ending's link, only when it asked to redirect AND its
 *  host is a live custom domain of the form's own client RIGHT NOW. Otherwise null,
 *  and the visitor gets the link to click instead. */
export async function redirectTarget(form: Pick<FormDef, 'tenantId' | 'orgId'>, ending: { linkUrl?: string; redirect?: true }): Promise<string | null> {
  if (!ending.redirect || !ending.linkUrl) return null;
  // Runs AFTER the submission is stored: a failed domain read must not turn a
  // saved lead into a 500 (the visitor would post again, a duplicate lead). It
  // falls back to the link to click, the same as a domain that is not live.
  try {
    const host = new URL(ending.linkUrl).hostname.toLowerCase();
    return (await liveHostsOf(form.tenantId, form.orgId)).has(host) ? ending.linkUrl : null;
  } catch (err) {
    log.warn('form_redirect_target_unreadable', { tenantId: form.tenantId, orgId: form.orgId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Saving: every redirecting ending must point at a live domain of this client. */
async function requireOwnDomainRedirects(tenantId: string, orgId: string, endings: readonly FormEnding[] | undefined): Promise<void> {
  const redirecting = (endings ?? []).map((e, i) => ({ e, i })).filter(({ e }) => e.redirect && e.linkUrl);
  if (redirecting.length === 0) return;
  const live = await liveHostsOf(tenantId, orgId);
  for (const { e, i } of redirecting) {
    const host = new URL(e.linkUrl!).hostname.toLowerCase();
    if (!live.has(host)) {
      throw new OpenwopError('validation_error', `endings[${i}] can send visitors on by itself only to one of this client's own verified domains; ${host} is not one. Leave it as a link instead.`, 400, { field: `endings[${i}].redirect`, reason: 'ending_redirect_domain', hostname: host });
    }
  }
}

export async function createForm(input: {
  tenantId: string; orgId: string; title: string; fields: unknown;
  createToContact?: boolean; createTicket?: boolean; alertOnSubmission?: boolean; strictSpamCheck?: boolean; emailOptInField?: unknown; submitMessage?: string; endings?: unknown; intakeBinding?: unknown; createdBy: string;
  /** Server-supplied only — see `FormDef.originTemplate`. Routes that create a
   *  form from a request body MUST NOT forward a client-provided value here. */
  originTemplate?: { templateId: string; packName: string; packVersion: string; templateVersion?: string };
}): Promise<FormDef> {
  const now = new Date().toISOString();
  const fields = sanitizeFields(input.fields ?? []);
  const intakeBinding = sanitizeIntakeBinding(input.intakeBinding, fields);
  const emailOptInField = sanitizeEmailOptInField(input.emailOptInField, fields);
  if (optInIsRequired(emailOptInField, fields)) throw optInRequiredError(emailOptInField!);
  const endings = sanitizeEndings(input.endings, fields);
  await requireOwnDomainRedirects(input.tenantId, input.orgId, endings);
  const form: FormDef = {
    formId: `form:${randomUUID()}`,
    tenantId: input.tenantId,
    orgId: input.orgId,
    // Bounded like every other authored string (ADR 0516 Phase 2a) — the title
    // heads the PUBLIC fill page.
    title: input.title.trim().slice(0, MAX_TITLE),
    status: 'draft',
    fields,
    createToContact: input.createToContact === true,
    ...(input.createTicket === true ? { createTicket: true } : {}),
    ...(input.alertOnSubmission === true ? { alertOnSubmission: true } : {}),
    ...(input.strictSpamCheck === true ? { strictSpamCheck: true } : {}),
    ...(emailOptInField ? { emailOptInField } : {}),
    ...(input.submitMessage ? { submitMessage: input.submitMessage.slice(0, MAX_SUBMIT_MESSAGE) } : {}),
    ...(endings ? { endings } : {}),
    ...(intakeBinding ? { intakeBinding } : {}),
    ...(input.originTemplate ? { originTemplate: input.originTemplate } : {}),
    createdBy: input.createdBy,
    createdAt: now,
    updatedAt: now,
  };
  await forms.put(form);
  return form;
}

export async function updateForm(tenantId: string, orgId: string, formId: string, patch: {
  title?: string; fields?: unknown; createToContact?: boolean; createTicket?: boolean; alertOnSubmission?: boolean; strictSpamCheck?: boolean; emailOptInField?: unknown; submitMessage?: string; endings?: unknown; intakeBinding?: unknown;
}): Promise<FormDef | null> {
  const existing = await getForm(tenantId, orgId, formId);
  if (!existing) return null;
  const next: FormDef = { ...existing, updatedAt: new Date().toISOString() };
  // Same bound on the UPDATE path — a cap enforced only at create is a cap a
  // rename walks straight past.
  if (patch.title !== undefined) next.title = patch.title.trim().slice(0, MAX_TITLE);
  if (patch.fields !== undefined) next.fields = sanitizeFields(patch.fields);
  if (patch.createToContact !== undefined) next.createToContact = patch.createToContact === true;
  if (patch.createTicket !== undefined) {
    if (patch.createTicket === true) next.createTicket = true; else delete next.createTicket;
  }
  if (patch.alertOnSubmission !== undefined) {
    if (patch.alertOnSubmission === true) next.alertOnSubmission = true; else delete next.alertOnSubmission;
  }
  if (patch.strictSpamCheck !== undefined) {
    if (patch.strictSpamCheck === true) next.strictSpamCheck = true; else delete next.strictSpamCheck;
  }
  // ADR 0338 §D1 — validate against the NEXT fields; `null`/'' clears; a
  // fields-only patch that removes the designated checkbox clears it silently
  // (an opt-in designation is UX config, not a data mapping — unlike the
  // intake binding below, nothing downstream hard-fails on its absence).
  if (patch.emailOptInField !== undefined) {
    const opt = sanitizeEmailOptInField(patch.emailOptInField, next.fields);
    if (opt) next.emailOptInField = opt; else delete next.emailOptInField;
  } else if (patch.fields !== undefined && next.emailOptInField) {
    const still = next.fields.find((f) => f.key === next.emailOptInField && f.type === 'checkbox');
    if (!still) delete next.emailOptInField;
  }
  // ADR 0850 D2 — refuse a TRANSITION into a required opt-in (re-designating onto
  // a required checkbox, or making the designated one required). A save that
  // leaves an existing, pre-ADR conflict exactly as it was still passes: the
  // builder sends `emailOptInField` on every save, and blocking a title edit is
  // the FRM2-1 "opt-in bricks save" failure. The consent sink refuses to act on a
  // required opt-in either way, so a legacy conflict records nothing.
  if (optInIsRequired(next.emailOptInField, next.fields)
    && !(existing.emailOptInField === next.emailOptInField && optInIsRequired(existing.emailOptInField, existing.fields))) {
    throw optInRequiredError(next.emailOptInField!);
  }
  if (patch.submitMessage !== undefined) next.submitMessage = patch.submitMessage.slice(0, MAX_SUBMIT_MESSAGE);
  // FRM-03 — judged against the NEXT fields. `null` or `[]` clears. A fields-only
  // patch re-checks the stored endings, so an ending whose question was removed
  // is refused at save and never silently stops matching.
  if (patch.endings !== undefined || (patch.fields !== undefined && next.endings)) {
    const endings = sanitizeEndings(patch.endings !== undefined ? patch.endings : next.endings, next.fields);
    if (patch.endings !== undefined) await requireOwnDomainRedirects(tenantId, orgId, endings);
    if (endings) next.endings = endings; else delete next.endings;
  }
  // Validate the binding against the NEXT fields (a same-patch field rename must
  // not orphan a mapping). `null` clears it.
  if (patch.intakeBinding !== undefined) {
    const binding = sanitizeIntakeBinding(patch.intakeBinding, next.fields);
    if (binding) next.intakeBinding = binding; else delete next.intakeBinding;
  } else if (patch.fields !== undefined && next.intakeBinding) {
    // A fields-ONLY patch (no binding re-sent) that renames/removes a mapped
    // field must not silently keep an orphaned binding (grade-code BE#1) — the
    // bridge run would later hard-fail on the missing field. Re-validate the
    // existing binding against the new fields; a broken mapping 400s at patch
    // time (surfaced) instead of failing silently downstream. (sanitize throws
    // on a broken mapping; it only returns undefined for a null/absent input.)
    const revalidated = sanitizeIntakeBinding(next.intakeBinding, next.fields);
    if (revalidated) next.intakeBinding = revalidated;
  }
  await forms.put(next);
  return next;
}

export async function setFormStatus(tenantId: string, orgId: string, formId: string, status: FormStatus): Promise<FormDef | null> {
  const existing = await getForm(tenantId, orgId, formId);
  if (!existing) return null;
  const next: FormDef = { ...existing, status, updatedAt: new Date().toISOString() };
  await forms.put(next);
  return next;
}

export async function deleteForm(tenantId: string, orgId: string, formId: string): Promise<boolean> {
  const existing = await getForm(tenantId, orgId, formId);
  if (!existing) return false;
  // Grade-data FRMD-2 — cascade the form's submissions: without an owning
  // form they are unreachable orphaned PII (list/read routes resolve the form
  // first). Children BEFORE parent so a mid-way failure leaves reachability
  // intact (fail-closed ordering). The abuse counter row goes with them.
  const rows = await submissions.listForTenantIndexed(tenantId);
  for (const s of rows) {
    if (s.formId === formId && s.orgId === orgId) await submissions.delete(s.submissionId);
  }
  await submissionCounts.delete(formId).catch(() => undefined);
  const deleted = await forms.delete(formId);
  // AFTER the row is gone — let consumers prune their soft refs (e.g. webinars
  // unbinds a form→event binding). Best-effort, never throws (ADR 0404 WEB-2).
  if (deleted) await fireFormDeleted({ tenantId, orgId, formId });
  return deleted;
}

/** Public resolver: a PUBLISHED form by id, NO tenant guard — the public route
 *  derives tenant from the result and then gates on its toggle (uniform 404). */
export async function getPublishedForm(formId: string): Promise<FormDef | null> {
  const f = await forms.get(formId);
  return f && f.status === 'published' ? f : null;
}

export async function listSubmissions(tenantId: string, orgId: string, formId: string): Promise<Submission[]> {
  // Grade pass 2026-07-10 (FORMS-2): tenant-slice scan via the GOV-1 index —
  // the public submit path appends unboundedly, so a full `list()` here was a
  // cross-tenant scan that grew with EVERY tenant's lead volume.
  const all = await submissions.listForTenantIndexed(tenantId);
  return all
    .filter((s) => s.orgId === orgId && s.formId === formId && !s.removing)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const awaitsRetry = (s: Submission): boolean => s.sinkRetry?.nextAt !== undefined && !s.removing;
/** Every submission, in any workspace, whose retry has a date. A scan of the whole
 *  store: the text narrows in the database; the predicate decides. */
export async function listSubmissionsAwaitingRetry(): Promise<Submission[]> {
  return submissions.listContainingText('sinkRetry', awaitsRetry);
}
/** The same answer for leads the sweep already knows of: one point read each. */
export async function getSubmissionsAwaitingRetry(submissionIds: string[]): Promise<Submission[]> {
  const rows = await Promise.all(submissionIds.map((id) => submissions.get(id)));
  return rows.filter((s): s is Submission => s !== null && awaitsRetry(s));
}

/** FORMS-3 (grade pass 2026-07-10) — the paged inbox read: newest-first,
 *  cursor = the last row's `createdAt~submissionId` (the chat-messages
 *  pattern), so the admin inbox stays O(page) to RENDER as forms grow toward
 *  the 50k cap. The tenant-slice read is still O(tenant rows) server-side —
 *  acceptable at the cap; a created-at index is the next step if it isn't. */
export interface SubmissionPage { submissions: Submission[]; nextCursor: string | null; flaggedCount: number; droppedCount: number }
export async function listSubmissionsPage(tenantId: string, orgId: string, formId: string, opts: { limit: number; before?: string }): Promise<SubmissionPage> {
  const all = await listSubmissions(tenantId, orgId, formId); // newest-first
  let start = 0;
  if (opts.before) {
    const [at, id] = [opts.before.slice(0, opts.before.indexOf('~')), opts.before.slice(opts.before.indexOf('~') + 1)];
    const ix = all.findIndex((s) => s.createdAt === at && s.submissionId === id);
    if (ix >= 0) start = ix + 1;
  }
  const page = all.slice(start, start + opts.limit);
  const last = page[page.length - 1];
  const nextCursor = last && start + opts.limit < all.length ? `${last.createdAt}~${last.submissionId}` : null;
  // ADR 0584 (FORM-UX-1) — the abuse numbers ride the page the inbox already
  // reads. They come from the COUNTER row, not from the loaded page, so the
  // ratio an operator sees is the form's true one and not "whatever fitted in
  // the last 100 rows". `droppedCount` in particular has no row to count.
  const stats = await submissionStatsOf(formId);
  return { submissions: page, nextCursor, flaggedCount: stats.flaggedCount, droppedCount: stats.droppedCount };
}

/** Something was answered: not absent, null, blank or an unticked box. */
function hasAnswer(v: unknown): boolean {
  return !(v === undefined || v === null || v === false || (typeof v === 'string' && v.trim() === ''));
}

/** Validate raw submit values against the form's fields; returns the cleaned map. */
export function validateValues(form: FormDef, values: Record<string, unknown>): Record<string, string | number | boolean> {
  if (JSON.stringify(values).length > MAX_VALUES_CHARS) throw new OpenwopError('validation_error', 'Submission too large.', 413, {});
  const out: Record<string, string | number | boolean> = {};
  // ADR 0808 — a field the visitor could not see is neither required nor kept.
  const { visible, skipped } = fieldVisibility(form.fields, values);
  for (const f of form.fields) {
    // ADR 0558 — a value for a field in a step the answers SKIP is refused, not
    // dropped (user decision 2026-12-19): the client never shows that step, so
    // a value there is a stale draft or a hand-made post, and dropping it would
    // lose what the sender sent without saying so. The error names the step.
    const step = skipped.get(f.key);
    if (step !== undefined && hasAnswer(values[f.key])) {
      const stepLabel = form.fields.find((x) => x.key === step)?.label ?? step;
      throw new OpenwopError('validation_error', `Field \`${f.key}\` belongs to the step "${stepLabel}", which these answers skip; remove its value.`, 400, { field: f.key, reason: 'step_skipped', step });
    }
    if (!visible.has(f.key)) continue;
    const v = values[f.key];
    const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
    if (f.required && empty) throw new OpenwopError('validation_error', `Field \`${f.key}\` is required.`, 400, { field: f.key });
    if (empty) continue;
    if (f.type === 'checkbox') {
      const checked = v === true || v === 'true';
      // R2 F4 — a REQUIRED checkbox must be TRUE: check-then-uncheck used to
      // satisfy it and record `false`, which on the one control where required
      // means consent ("I agree to the terms") made the requirement void.
      if (f.required && !checked) throw new OpenwopError('validation_error', `Field \`${f.key}\` is required.`, 400, { field: f.key });
      out[f.key] = checked;
      continue;
    }
    if (typeof v !== 'string') throw new OpenwopError('validation_error', `Field \`${f.key}\` MUST be a string.`, 400, { field: f.key });
    if (v.length > MAX_FIELD_LEN) throw new OpenwopError('validation_error', `Field \`${f.key}\` is too long.`, 400, { field: f.key });
    if (f.type === 'email' && !EMAIL_RE.test(v)) throw new OpenwopError('validation_error', `Field \`${f.key}\` MUST be a valid email.`, 400, { field: f.key });
    if (f.type === 'select' && f.options && f.options.length > 0 && !f.options.includes(v)) throw new OpenwopError('validation_error', `Field \`${f.key}\` is not an allowed option.`, 400, { field: f.key });
    // FRM-01 — both stored as strings: a phone as typed (trimmed), a date as YYYY-MM-DD.
    if (f.type === 'tel') {
      if (!isPhoneShaped(v)) throw new OpenwopError('validation_error', `Field \`${f.key}\` MUST be a phone number.`, 400, { field: f.key });
      out[f.key] = v.trim();
      continue;
    }
    if (f.type === 'date' && !isCalendarDate(v)) throw new OpenwopError('validation_error', `Field \`${f.key}\` MUST be a date written YYYY-MM-DD.`, 400, { field: f.key });
    if (f.type === 'number') {
      // Stored as a NUMBER, not the submitted string — `Submission.values`
      // already admits it, and a downstream consumer summing a guest count
      // must not have to re-parse. Rejects NaN/Infinity rather than coercing.
      const num = Number(v);
      if (!Number.isFinite(num)) throw new OpenwopError('validation_error', `Field \`${f.key}\` MUST be a number.`, 400, { field: f.key });
      // F9 — authored constraints. The step check is epsilon-tolerant: 0.3/0.1
      // is 2.9999999999999996 in floats, and rejecting an exact-looking value
      // over binary representation would be the engine lying to the visitor.
      if (f.min !== undefined && num < f.min) throw new OpenwopError('validation_error', `Field \`${f.key}\` MUST be at least ${f.min}.`, 400, { field: f.key, min: f.min });
      if (f.max !== undefined && num > f.max) throw new OpenwopError('validation_error', `Field \`${f.key}\` MUST be at most ${f.max}.`, 400, { field: f.key, max: f.max });
      if (f.step !== undefined) {
        const base = f.min ?? 0;
        const ratio = (num - base) / f.step;
        if (Math.abs(Math.round(ratio) - ratio) > 1e-9) {
          throw new OpenwopError('validation_error', `Field \`${f.key}\` MUST be in steps of ${f.step}${f.min !== undefined ? ` from ${f.min}` : ''}.`, 400, { field: f.key, step: f.step });
        }
      }
      out[f.key] = num;
      continue;
    }
    out[f.key] = v;
  }
  return out;
}

/**
 * Record a submission (the capture path only ever appends), then run the registered submission sinks
 * (ADR 0330 §D1) — the lead is durably captured before any secondary effect,
 * so a destination hiccup degrades to a recorded `error` marker, never a lost
 * lead. A skipped destination (e.g. CRM toggled off) is NOT an error: the
 * sink simply returns no marker. `tenantId`/`orgId` come from the resolved
 * form, never the request.
 */
export async function recordSubmission(
  form: FormDef,
  values: Record<string, string | number | boolean>,
  meta: Submission['meta'],
  clientKey?: string,
  flagged?: Submission['flagged'],
  /** ADR 0860 D3 — transient request context for the sinks (never persisted). */
  capture?: SubmissionCapture,
): Promise<Submission> {
  // FRMB-IDEM — at-most-once capture (opt-in): a client-supplied key derives a
  // DETERMINISTIC submission id, so a network retry or double-click replays
  // the SAME row and short-circuits BEFORE the cap check, the counter bump,
  // and the sinks (no duplicate CRM contact). Keyless keeps always-append.
  const submissionId = clientKey
    ? `sub:ck:${createHash('sha256').update(`${form.formId}\n${clientKey}`).digest('hex').slice(0, 40)}`
    : `sub:${randomUUID()}`;
  if (clientKey) {
    const existing = await submissions.get(submissionId);
    if (existing && !existing.removing && existing.tenantId === form.tenantId) {
      log.info('submission_replayed', { tenantId: form.tenantId, formId: form.formId, submissionId });
      return existing;
    }
  }
  // GC-FRM-7 — the abuse ceiling: refuse honestly at cap (a capture primitive
  // must never silently drop leads; past 50k/form the surface is being abused
  // or needs retention tooling — either way, 429 is the honest answer).
  //
  // ADR 0584 — a FLAGGED row is metered against its own, much smaller
  // quarantine budget, so bot volume can never crowd out real capture.
  const stats = await submissionStatsOf(form.formId);
  if (flagged) {
    if (stats.flaggedCount >= MAX_FLAGGED_PER_FORM) {
      // The honest end of the quarantine: we will NOT store it, so we must not
      // claim we did. `droppedCount` keeps the operator's ratio truthful even
      // for the submissions no row exists for.
      await adjustCount(form.formId, form.tenantId, 'droppedCount');
      log.warn('submission_flagged_cap_refused', { tenantId: form.tenantId, formId: form.formId, reason: flagged, cap: MAX_FLAGGED_PER_FORM });
      throw new OpenwopError('rate_limited', 'This form has reached its submission capacity.', 429);
    }
  } else if (stats.count >= MAX_SUBMISSIONS_PER_FORM) {
    log.warn('submission_cap_refused', { tenantId: form.tenantId, formId: form.formId, cap: MAX_SUBMISSIONS_PER_FORM });
    throw new OpenwopError('rate_limited', 'This form has reached its submission capacity.', 429);
  }
  const pending = pendingSinkRetry(form);
  const submission: Submission = {
    submissionId,
    tenantId: form.tenantId,
    orgId: form.orgId,
    formId: form.formId,
    values,
    meta,
    ...(flagged ? { flagged } : {}),
    ...optInSnapshot(form),
    ...(!flagged && pending ? { sinkRetry: pending } : {}),
    createdAt: new Date().toISOString(),
  };
  // ADR 0584 (FORM-3) — the at-most-once guard is a CLAIM, not a read-then-write.
  // The old shape read `null` on both racing submits, fell through the cap and
  // the counter, and ran the sinks TWICE: a duplicate CRM contact, a duplicate
  // ticket, a second consent write — exactly the duplicates the key exists to
  // prevent, in the exact scenario it is for (a double-click on a slow link).
  //
  // The claim writes the REAL row (not a placeholder), so there is no window in
  // which a successful claim can be followed by a failed write and burn the key
  // — the compensation problem is removed by construction rather than handled.
  // A lost race resolves to the winner's row, which IS the replay answer.
  if (clientKey) {
    if (!(await submissions.compareAndSwap(null, submission))) {
      const winner = await submissions.get(submissionId);
      if (winner && winner.tenantId === form.tenantId) {
        log.info('submission_replayed', { tenantId: form.tenantId, formId: form.formId, submissionId, raced: true });
        return winner;
      }
      // The key is claimed by something we cannot read back. Never report
      // success over a row we did not see — a transient failure the client can
      // retry safely (the same key replays onto the winner).
      log.error('submission_claim_lost', { tenantId: form.tenantId, formId: form.formId, submissionId });
      throw new OpenwopError('internal_error', 'Could not record the submission. Please try again.', 500);
    }
  } else {
    await submissions.put(submission); // persist FIRST — capture before side-effects
  }
  await adjustCount(form.formId, form.tenantId, flagged ? 'flaggedCount' : 'count');
  log.info(flagged ? 'submission_quarantined' : 'submission_captured', { tenantId: form.tenantId, formId: form.formId, ...(flagged ? { reason: flagged } : {}) });
  // ADR 0584 — a QUARANTINED submission is stored and nothing more: no CRM
  // contact, no ticket, no consent write, no funnel-completion event, no host
  // event. The row exists so a human can rescue a false positive; it must not
  // move anything downstream until one does.
  //
  // §Correction (FORM-FUNNEL-1) — "no funnel-completion event" was FALSE when
  // this line was written, and returning here is only HALF of what makes it
  // true. This return skips the ADR 0332 sink, which is one of the two emitters
  // of `funnel.step_completed`. The other is the funnel viewer's own advance
  // (`GET …/funnels/:slug/next`), which fires on the renderer's `onSubmitted`
  // and knew nothing about the row — so a held submission still landed a
  // durable completion in the conversion rollup. The advance now passes the
  // submission id and consults `isSubmissionHeld` (see it, and the reason the
  // visitor still advances, in `features/funnels/routes.ts`). Both emitters are
  // required for the sentence above to hold; neither alone is sufficient.
  if (flagged) return submission;
  if (capture) capture.delivered = true;
  return deliver(form, submission, capture);
}

/** ADR 0850 D2 — the opt-in as the visitor sees it, for the capture snapshot. */
function optInSnapshot(form: FormDef): Pick<Submission, 'optIn'> {
  const f = form.emailOptInField ? form.fields.find((x) => x.key === form.emailOptInField && x.type === 'checkbox') : undefined;
  return f ? { optIn: { field: f.key, label: f.label, required: f.required } } : {};
}

/**
 * The post-persist half of a capture, shared by a clean submit and a release
 * (ADR 0850 D3), so a released lead reaches exactly what a clean one does: the
 * registered sinks, then the host event.
 *
 * ADR 0850 D4 — the sinks' markers are merged onto the CURRENT row through
 * `patchSubmission`. This used to `put` the in-memory row, which undid an erasure
 * or a delete that landed while the sinks ran. A marker write that cannot land is
 * logged and dropped: the capture is already durable, and fail-soft is the sink
 * seam's contract.
 */
async function deliver(form: FormDef, submission: Submission, capture?: SubmissionCapture): Promise<Submission> {
  if (await runSubmissionSinks(form, submission, capture)) {
    try {
      await patchSubmission(submission.submissionId, (cur) => {
        const next = { ...cur };
        if (submission.contactId && !cur.contactId) {
          next.contactId = submission.contactId;
          // ADR 0860 D7 — the flag travels with the contactId it describes.
          if (submission.contactCreated) next.contactCreated = true;
        }
        if (submission.error && !cur.error) next.error = submission.error;
        // An erased row is never delivered, so it has nothing left to retry.
        if (submission.sinkRetry && !isErasedSubmission(cur)) next.sinkRetry = submission.sinkRetry;
        else delete next.sinkRetry;
        return next.contactId === cur.contactId && next.contactCreated === cur.contactCreated && next.error === cur.error && next.sinkRetry === cur.sinkRetry ? null : next;
      });
    } catch (err) {
      // The row still carries its capture-time `sinkRetry`, due once that lease ends.
      trackSinkRetry(submission.submissionId, Date.now() + SINK_ATTEMPT_LEASE_MS);
      log.warn('submission_marker_write_failed', { tenantId: form.tenantId, formId: form.formId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  // ADR 0246 — announce the submission on the ADR 0208 host-event seam AFTER all
  // persistence. Ids-only + fire-and-forget: a bound bridge chain re-fetches the
  // values under authz and can file the submission as a priority-matrix idea.
  formSubmissionCreated({ tenantId: form.tenantId, orgId: form.orgId, formId: form.formId, submissionId: submission.submissionId });
  return submission;
}

/** ADR 0246 — one submission, tenant+org+form-guarded (the bridge chain reads
 *  values here under authz; the ids-only event carries none). */
export async function getSubmission(tenantId: string, orgId: string, formId: string, submissionId: string): Promise<Submission | null> {
  const s = await submissions.get(submissionId);
  return s && !s.removing && s.tenantId === tenantId && s.orgId === orgId && s.formId === formId ? s : null;
}

/**
 * ADR 0584 §Correction (FORM-FUNNEL-1) — is this submission QUARANTINED?
 *
 * The read an EMBEDDING surface needs to honour "a held submission moves
 * nothing downstream". It answers `false` for an unknown id on purpose: the
 * caller is a public path holding client-supplied input, and "I cannot see
 * this row" must degrade to today's behaviour, never to a refusal a bot could
 * provoke. Tenant-scoped — a cross-tenant id is a miss, so this is not a probe.
 *
 * Deliberately NOT exposed to the respondent: the submit response stays
 * BYTE-IDENTICAL for a clean and a held submission (ADR 0584 Decision 1's
 * anti-oracle property). Telling the client "you were flagged" would hand a
 * bot the decoy's name, which is the whole thing the honeypot buys.
 */
export async function isSubmissionHeld(tenantId: string, submissionId: string): Promise<boolean> {
  if (!tenantId || !submissionId) return false;
  const s = await submissions.get(submissionId);
  return !!s && !s.removing && s.tenantId === tenantId && !!s.flagged;
}

/**
 * ADR 0584 §Correction (FORM-BUDGET-1) — delete ONE submission, and give its
 * occupancy back.
 *
 * There was no per-submission delete path at all, which is what turned the
 * quarantine budget into a one-way ratchet: an operator looking at 1 000 held
 * rows had no way to clear them, and the only reset was `deleteForm`, which
 * destroys every real lead with them. So this is not a convenience route — it
 * is the half of the quarantine promise that was missing. `deleteForm`'s
 * cascade does NOT route through here on purpose: it drops the whole counter
 * row in one write rather than decrementing it N times.
 *
 * Tenant+org+form-guarded through `getSubmission`, so a cross-tenant id is a
 * miss rather than a probe.
 */
export async function deleteSubmission(tenantId: string, orgId: string, formId: string, submissionId: string): Promise<boolean> {
  // Issue 5960 — the Submissions list now offers Delete on every row, not only on
  // held (quarantined) ones, so a real lead is one click from gone. Under a tenant
  // legal hold that click would be spoliation: a clean row is refused (409
  // `legal_hold`). A held row is the abuse quarantine, and discarding it is how the
  // budget is given back (FORM-BUDGET-1), so it stays deletable.
  const legalHold = (await getRetentionHold(tenantId)) !== null;
  // ADR 0850 D4 — a removal CLAIM, crediting the bucket of the row it claimed.
  const removed = await removeSubmission(submissionId, (s) => s.tenantId === tenantId && s.orgId === orgId && s.formId === formId && (!legalHold || Boolean(s.flagged)));
  if (!removed) {
    if (legalHold && (await getSubmission(tenantId, orgId, formId, submissionId))) {
      throw new OpenwopError('conflict', 'This workspace is under a legal hold, so its form submissions cannot be deleted.', 409, { reason: 'legal_hold' });
    }
    return false;
  }
  log.info('submission_deleted', { tenantId, formId, ...(removed.flagged ? { reason: removed.flagged } : {}) });
  return true;
}

export type ReleaseResult = { released: true; submission: Submission } | { released: false; submission: Submission };

/**
 * ADR 0850 D3 — release ONE held submission: clear its flag and deliver it as a
 * clean capture would have been. ADR 0584 quarantined held rows "so a
 * false-positive lead can be recovered by a human", and until this there was no
 * path that recovered one — Discard was the only action.
 *
 * - A miss (wrong tenant/org/form, or gone) is `null` → a uniform 404.
 * - An ERASED row is refused (`submission_erased`): delivering tombstones would
 *   create a CRM contact named after the tombstone.
 * - A row that is not held is `released: false` — idempotent, never a second
 *   delivery.
 * - The row moves into the real-lead bucket, so the 50 000 ceiling applies.
 * - The flag is cleared by a CAS against the row read; a racing release or
 *   delete fails its swap rather than delivering twice or drifting a counter.
 *
 * Submit guards do NOT re-run: a guard judges a request, and this is the human
 * override of that judgement. Consent is still governed by the capture-time
 * `optIn` snapshot and the email sink's no-re-grant rule (ADR 0850 D2).
 */
export async function releaseSubmission(form: FormDef, submissionId: string, releasedBy: string): Promise<ReleaseResult | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const cur = await getSubmission(form.tenantId, form.orgId, form.formId, submissionId);
    if (!cur) return null;
    if (isErasedSubmission(cur)) throw new OpenwopError('conflict', 'This submission was erased on request and cannot be released.', 409, { reason: 'submission_erased', submissionId });
    if (!cur.flagged) return { released: false, submission: cur };
    const stats = await submissionStatsOf(form.formId);
    if (stats.count >= MAX_SUBMISSIONS_PER_FORM) {
      throw new OpenwopError('rate_limited', 'This form has reached its submission capacity.', 429, { reason: 'form_capacity' });
    }
    const pending = pendingSinkRetry(form);
    const next: Submission = { ...cur, releasedAt: new Date().toISOString(), releasedBy, ...(pending ? { sinkRetry: pending } : {}) };
    delete next.flagged;
    if (!(await submissions.compareAndSwap(cur, next))) continue;
    await adjustCounts(form.formId, form.tenantId, { flaggedCount: -1, count: 1 });
    log.info('submission_released', { tenantId: form.tenantId, formId: form.formId, reason: cur.flagged });
    return { released: true, submission: await deliver(form, next) };
  }
  throw new OpenwopError('conflict', 'The submission kept changing; it was not released.', 409, { reason: 'contended', submissionId });
}

/** Test-only: clear both stores. */
export async function __resetFormsStore(): Promise<void> {
  await forms.__clear();
  await submissions.__clear();
}

// ── CAT-11 (ADR 1169/1170) — form DEFINITION erasure and access export ──────
// A form definition is a public page's configuration and must keep working when
// its author leaves, so erasure RE-ATTRIBUTES `createdBy` to `ERASED_USER_REF`
// and keeps the form. FORM-1 left this undone for want of a surviving owner to
// re-attribute to; nothing reads `createdBy` for authority (edit rights are the
// org role), so the tombstone is the target. Submissions are erased by
// `eraseFormsSubject` (erasure.ts).
const FORM_DEF_ACTOR_FIELDS = ['createdBy'] as const;

export async function eraseFormDefinitionsSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const rows = (await forms.listForTenantIndexed(tenantId)).filter((f) => f.tenantId === tenantId);
  return { rowsTouched: await reattributeSubjectActors(forms, (f) => f.formId, rows, FORM_DEF_ACTOR_FIELDS, subjectKeyForms(subjectKey).forms, 'forms:def') };
}
registerSubjectEraser(eraseFormDefinitionsSubject);

/** ADR 1170 — the mirror of `eraseFormDefinitionsSubject`: the forms the person
 *  created (id, org, title, status, when). Read only. */
export async function exportFormDefinitionsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const rows = (await forms.listForTenantIndexed(tenantId)).filter((f) => f.tenantId === tenantId);
  const out = exportRowsNamingSubject(rows, FORM_DEF_ACTOR_FIELDS, subjectKeyForms(subjectKey).forms,
    (f) => ({ formId: f.formId, orgId: f.orgId, title: f.title, status: f.status, createdBy: f.createdBy, createdAt: f.createdAt, updatedAt: f.updatedAt }));
  return out.length ? { formDefinitions: out } : {};
}
registerSubjectExporter(exportFormDefinitionsSubject, { mirrors: ['eraseFormDefinitionsSubject'] });
