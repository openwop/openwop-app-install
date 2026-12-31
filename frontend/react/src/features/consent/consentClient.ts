/**
 * Consent API client (ADR 0020). Authed org-scoped policy + records +
 * data-subject (GDPR) lookup/delete under /host/openwop-app/consent/orgs/:orgId.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { followStoredExportLink } from '../../auth/downloadMyData.js';

export interface Org { orgId: string; name: string }
export type DefaultMode = 'opt-in' | 'opt-out';
export interface ConsentPolicy { tenantId: string; regulatedRegions: string[]; defaultMode: DefaultMode }
export interface ConsentRecord {
  subjectKey: string;
  region?: string;
  /** R2 CN-SP-4 — the FULL wire shape: per-channel specifics (whatsapp is
   *  strict explicit-opt-in per ADR 0394) + provenance, previously dropped by
   *  this type so the UI could render a whatsapp-true record as "necessary
   *  only". */
  categories: {
    necessary: boolean; analytics: boolean; marketing: boolean;
    'marketing.email'?: boolean; 'marketing.sms'?: boolean; 'marketing.push'?: boolean; 'marketing.whatsapp'?: boolean;
    /** ADR 0951 D1 — session recording; strict explicit opt-in. */
    'analytics.replay'?: boolean;
  };
  source?: string;
  legalBasis?: string;
  purposes?: string[];
  ts: string;
  /** ADR 0849 D3 — the record's own consent log, newest first (`history[0]` is the
   *  current state). ABSENT on rows written before ADR 0849: the UI then says
   *  "current state only" and never invents a trail. Present on lookups only. */
  history?: ConsentChange[];
  /** How many entries the server's bound dropped between the pinned origin and the rest. */
  historyDropped?: number;
}

/** ADR 0849 D3 — one written consent state. */
export interface ConsentChange {
  ts: string;
  source: string;
  categories: ConsentRecord['categories'];
  region?: string;
  legalBasis?: string;
  purposes?: string[];
  /** The state a pre-ADR-0849 row carried when its log began — not the first-ever consent. */
  legacy?: true;
}

const root = `${config.baseUrl}/host/openwop-app`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

/**
 * A refusal the UI can BRANCH ON without reading English.
 *
 * Review F10 — `ConsentPage.doErase` decided whether a failure was a legal hold
 * with `/legal hold/i.test(msg)`, an English substring test in a 4-locale app.
 * It was worse than locale-fragile: `deleteSubject` never parsed the response
 * body at all, so the message was always the literal
 * `` `deleteSubject returned ${res.status}` `` and the pattern could NEVER
 * match — in ANY locale, including English. The hold branch was unreachable and
 * the operator saw a raw status string instead of the cause and its exit.
 *
 * The server already sends what is needed (`{ error, message, details }` from
 * `OpenwopError.toEnvelope()`); the client was throwing it away. `code` is the
 * stable machine identifier (`legal_hold`), `message` stays for display.
 */
export class ConsentApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details: Record<string, unknown>) {
    super(message);
    this.name = 'ConsentApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Parse an error envelope into a `ConsentApiError`. Never throws on a
 *  non-JSON/HTML body (a proxy 502 is still a refusal the UI must render). */
async function asError(res: Response, ctx: string): Promise<ConsentApiError> {
  let code = '';
  let message = '';
  let details: Record<string, unknown> = {};
  try {
    const body = (await res.json()) as { error?: string; message?: string; details?: Record<string, unknown> };
    code = body?.error ?? '';
    message = body?.message ?? '';
    details = body?.details ?? {};
  } catch { /* non-JSON body — fall through to the status-only form */ }
  return new ConsentApiError(res.status, code, message || `${ctx} returned ${res.status}`, details);
}

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) throw await asError(res, ctx);
  return (await res.json()) as T;
}

export async function listOrgs(): Promise<Org[]> {
  const res = await fetch(`${root}/orgs`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ orgs: Org[] }>(res, 'listOrgs')).orgs;
}

const base = (orgId: string): string => `${root}/consent/orgs/${encodeURIComponent(orgId)}`;

/** CONS-4 / CONS-UX-2 — an active tenant LEGAL HOLD, read-only. Placing and
 *  lifting a hold stays on the superadmin ops surface; the compliance console
 *  needs only to know that erasure is currently forbidden, so it can say so
 *  BEFORE the operator commits to an irreversible action. */
export interface LegalHold { reason: string; since: string }

/** ADR 1328 D7 — what the server says became of the person's subscription charges when a
 *  hold refused their erasure, as the message key that says it. */
const HELD_CHARGE_KEYS = {
  unclear: 'heldChargesUnclear', failed: 'heldChargesFailed', 'ask-operator': 'heldChargesAskOperator',
  retrying: 'heldChargesRetrying', stopped: 'heldChargesStopped', none: 'heldChargesNone',
} as const;
/** `null` when the server did not say: nothing is then claimed about a charge. */
export function heldChargeKey(details: Record<string, unknown>): (typeof HELD_CHARGE_KEYS)[keyof typeof HELD_CHARGE_KEYS] | null {
  const v = details.charges;
  return typeof v === 'string' && Object.hasOwn(HELD_CHARGE_KEYS, v) ? HELD_CHARGE_KEYS[v as keyof typeof HELD_CHARGE_KEYS] : null;
}

/** PLT-10 — whether the server is told a visitor's country. `null`: an older
 *  server that does not say. */
export type RegionLookup = 'on' | 'off' | null;

export async function getPolicy(orgId: string): Promise<{ policy: ConsentPolicy; legalHold: LegalHold | null; regionLookup?: RegionLookup }> {
  const res = await fetch(`${base(orgId)}/policy`, fetchOpts({ headers: authedHeaders() }));
  const body = await asJson<{ policy: ConsentPolicy; legalHold?: LegalHold; regionLookup?: unknown }>(res, 'getPolicy');
  return { policy: body.policy, legalHold: body.legalHold ?? null, regionLookup: body.regionLookup === 'on' || body.regionLookup === 'off' ? body.regionLookup : null };
}

export async function setPolicy(orgId: string, input: { regulatedRegions: string[]; defaultMode: DefaultMode }): Promise<ConsentPolicy> {
  const res = await fetch(`${base(orgId)}/policy`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return (await asJson<{ policy: ConsentPolicy }>(res, 'setPolicy')).policy;
}

/** ADR 0849 D1 / architect B1 — what the console may offer this caller. Served on the
 *  un-toggle-gated data-subject lane, so it answers while the consent toggle is OFF. */
export async function getAccess(orgId: string): Promise<{ canManage: boolean }> {
  const res = await fetch(`${base(orgId)}/access`, fetchOpts({ headers: authedHeaders() }));
  return asJson<{ canManage: boolean }>(res, 'getAccess');
}

export async function listRecords(orgId: string): Promise<ConsentRecord[]> {
  const res = await fetch(`${base(orgId)}/records`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ records: ConsentRecord[] }>(res, 'listRecords')).records;
}

/** ADR 0849 D3 — a lookup reports ERASURE: `record: null` alone read the same as
 *  "never recorded". Erased wins (the server returns `record: null` when erased). */
export interface SubjectLookup { record: ConsentRecord | null; erased: boolean; erasedAt?: string }

export async function getSubject(orgId: string, subjectKey: string): Promise<SubjectLookup> {
  const res = await fetch(`${base(orgId)}/subjects/${encodeURIComponent(subjectKey)}`, fetchOpts({ headers: authedHeaders() }));
  const body = await asJson<{ record: ConsentRecord | null; erased?: boolean; erasedAt?: string }>(res, 'getSubject');
  return { record: body.record, erased: body.erased === true, ...(body.erasedAt ? { erasedAt: body.erasedAt } : {}) };
}

/**
 * The outcome of a data-subject erasure (CONS-G1). `failed` counts DISTINCT
 * feature erasers that threw — the subject's data is STILL PRESENT in that many
 * stores, so a `failed > 0` result is a partial erasure, not a success.
 * `keysResolved` is how many linked identity keys the subject expanded to
 * (ADR 0381) — one person can span a session key and a contact id.
 */
export interface SubjectErasureResult {
  ok: boolean;
  consentRecord: boolean;
  erasure: {
    total: number; failed: number; keysResolved: number; resolverFailures?: number; failedFeatures?: string[];
    /** `true` when erasers reported and TOTAL rows touched was zero: either the
     *  subject genuinely had no data HERE, or the request named a subject whose
     *  data lives in another workspace (erasure is tenant-scoped by design — the
     *  WF-TWIN-3 correction). The wire has always carried this; the UI must not
     *  render it as the green "erased" receipt. */
    foundNothing?: boolean;
    /** Rows deleted/scrubbed, summed over erasers that report (opt-in). */
    rowsTouched?: number;
    /** ADR 0657 D9 (CONS-UX-27) — erasers the host EXPECTED for this subject's
     *  data but that never registered on this install. Not a failure (nothing
     *  threw) and not a success (nothing ran): a third class the receipt must
     *  name on its own line, never folded into `failedFeatures`. */
    missing?: string[];
    /** PLT-12 — one line per store. Absent from a host older than this field. */
    stores?: Array<{ store: string; outcome: 'erased' | 'nothing-found' | 'ran' | 'failed' | 'timed-out' | 'never-registered' | 'not-in-build'; rowsTouched?: number; keptOutside?: 'stripe'; needsOperator?: 'stripe' }>;
  };
}

export async function deleteSubject(orgId: string, subjectKey: string): Promise<SubjectErasureResult> {
  const res = await fetch(`${base(orgId)}/subjects/${encodeURIComponent(subjectKey)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  // Review F10 — this discarded the body, so the 409's `error: 'legal_hold'`
  // never reached the caller and the page's hold branch was dead code.
  if (!res.ok) throw await asError(res, 'deleteSubject');
  return (await res.json()) as SubjectErasureResult;
}

/** ADR 1328 D7 — stop a person's charges while a legal hold blocks their erasure. This can
 *  never erase: with no hold the server refuses it (`no_legal_hold`). Returns the answer's
 *  fields for `heldChargeKey`. */
export async function stopSubjectCharges(orgId: string, subjectKey: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${base(orgId)}/subjects/${encodeURIComponent(subjectKey)}/stop-charges`, fetchOpts({ method: 'POST', headers: authedHeaders() }));
  return asJson<Record<string, unknown>>(res, 'stopSubjectCharges');
}

/**
 * ADR 0657 D7 — the audited door back for an ERASED subject.
 *
 * `POST …/subjects/:subjectKey/readmit { attestation }` clears the erasure
 * TOMBSTONE only. It grants NO consent: the subject's next affirmative opt-in
 * (a form, the public capture, a preference link) is what re-grants. The
 * attestation (≥ 20 chars) is the operator's statement that the person asked
 * to return; the server hashes it into a `governance_decision` row.
 *
 * `{ readmitted: false, reason: 'not_erased' }` is a 200, not an error: the
 * key carried no tombstone, so there was nothing to clear. The page renders it
 * as information, never as a failure.
 */
export type ReadmitResult =
  | { readmitted: true; subjectKey: string }
  | { readmitted: false; reason: 'not_erased' };

export const READMIT_ATTESTATION_MIN_CHARS = 20;

export async function readmitSubject(orgId: string, subjectKey: string, attestation: string): Promise<ReadmitResult> {
  const res = await fetch(
    `${base(orgId)}/subjects/${encodeURIComponent(subjectKey)}/readmit`,
    fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ attestation }) }),
  );
  if (!res.ok) throw await asError(res, 'readmitSubject');
  return (await res.json()) as ReadmitResult;
}

/**
 * ADR 1170 — the admin export door: everything the subject exporters hold about
 * this key in this workspace, saved as one JSON file. Answering it completes an
 * open access request in the ADR 1178 log. `complete` is false when one or more
 * stores failed to answer: the file is still saved, but it is not the whole
 * record and the page must say so.
 */
export interface SubjectExportOutcome { complete: boolean; rowCount: number; failed: number }

export async function exportSubjectData(orgId: string, subjectKey: string): Promise<SubjectExportOutcome> {
  const res = await fetch(`${base(orgId)}/subjects/${encodeURIComponent(subjectKey)}/export`, fetchOpts({ headers: authedHeaders({ accept: 'application/json' }) }));
  if (!res.ok) throw await asError(res, 'exportSubjectData');
  const blob = await res.blob();
  let outcome: SubjectExportOutcome = { complete: false, rowCount: 0, failed: 0 };
  let link: string | null = null;
  try {
    const body = JSON.parse(await blob.text()) as { ok?: unknown; rowCount?: unknown; failed?: unknown; delivery?: unknown; download?: unknown };
    outcome = { complete: body.ok === true, rowCount: typeof body.rowCount === 'number' ? body.rowCount : 0, failed: typeof body.failed === 'number' ? body.failed : 0 };
    if (body.delivery === 'link' && typeof body.download === 'string') link = body.download;
  } catch { /* saved as sent; reported as not complete */ }
  // ADR 1170 P3b — the operator stores admin exports behind a link: open this
  // door's own signed URL (and only this door's: the path is checked first).
  if (link !== null) {
    const own = `/host/openwop-app/consent/orgs/${encodeURIComponent(orgId)}/subjects/${encodeURIComponent(subjectKey)}/export?link=`;
    if (!link.startsWith(own)) throw new Error('exportSubjectData: unexpected download link');
    const r = await followStoredExportLink(link);
    if (!r.ok) throw new Error(`exportSubjectData: stored export link failed (${r.status})`);
    return outcome;
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'subject-export.json';
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // Deferred: a revoke in the same task as the click cancels the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return outcome;
}

/** ADR 1178 — one data-subject request in the workspace's log. `subjectKey` is
 *  present only while the request is open; a closed one keeps only its hash. */
export interface DsarRequestRow {
  id: string;
  kind: 'access' | 'erasure';
  channel: 'self' | 'admin' | 'email';
  subjectHash: string;
  subjectKey?: string;
  receivedAt: string;
  dueAt: string;
  status: 'open' | 'completed' | 'partial';
  completedAt?: string;
  outcome?: { rows?: number; failed?: number };
  urgency: 'ok' | 'due-soon' | 'overdue' | 'closed';
}

export async function listDsarRequests(orgId: string): Promise<DsarRequestRow[]> {
  const res = await fetch(`${base(orgId)}/dsar-requests`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ requests: DsarRequestRow[] }>(res, 'listDsarRequests')).requests;
}

/** Log a request that arrived outside the app (email, post). `receivedAt` is an
 *  ISO date; the 30-day due date counts from it. */
export async function logDsarRequest(orgId: string, input: { kind: 'access' | 'erasure'; subjectKey: string; receivedAt?: string }): Promise<Omit<DsarRequestRow, 'urgency'>> {
  const res = await fetch(`${base(orgId)}/dsar-requests`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return (await asJson<{ request: Omit<DsarRequestRow, 'urgency'> }>(res, 'logDsarRequest')).request;
}
