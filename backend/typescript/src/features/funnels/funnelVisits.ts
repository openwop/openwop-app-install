/**
 * ADR 1326 D2 (Campaign Studio FUN-03, the visit half) — a kept visit.
 *
 * With analytics consent, the server keeps one row per funnel and visitor: the
 * step they reached, the link tags they arrived with, and the form submissions
 * they made on each step. A later visit to the entry link is offered "continue
 * where you stopped", and the advance from there keeps the tags (so a tag rule
 * still picks the same branch) and the submission (so a server-decided step such
 * as an application can still be decided, ADR 0948 D12). Without consent nothing
 * is stored and nothing is read.
 *
 * - Keyed by the consent subject the visit was allowed under (the consent
 *   token's subject, else the visitor key), so a withdrawal, which arrives with
 *   that subject, deletes the visitor's rows with one prefix read.
 * - The row holds ids, never answers, and no org id (the funnel id names the
 *   org), so it never holds an org deletion back.
 * - Deleted on: consent withdrawal (the hook below), a refusal seen on any
 *   public read (`forgetVisit`), finishing the funnel, "start again", subject
 *   erasure (`eraseFunnelVisitSubject`), funnel delete, and after 30 days
 *   (the declared 30-day retention class, which the class sweep deletes by once
 *   ADR 1221 P4 turns it on; until then an expired row is refused and deleted
 *   when it is read). The row holds only ids, so a plain delete strands nothing
 *   (`declarePlainClassExpiry`).
 * - Upsell and downsell steps are never a place: their offer is tied to a paid
 *   order in that tab, as the browser-side place (#7038) already rules.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePlainClassExpiry } from '../../host/retentionClassSweep.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { registerConsentWithdrawalHook } from '../consent/consentService.js';
import { createLogger } from '../../observability/logger.js';
import type { Funnel, FunnelStep, FunnelStepKind } from './funnelsService.js';

const log = createLogger('funnels.visit');

export const VISIT_DAYS = 30;
const DAY_MS = 86_400_000;
/** Step kinds never kept as a place. */
export const NOT_A_PLACE: readonly FunnelStepKind[] = ['upsell', 'downsell'];
const MAX_TAGS = 6;
const MAX_SUBMISSIONS = 50;

export interface FunnelVisit {
  /** `${tenantId}:${subject}:${funnelId}`. */
  key: string;
  tenantId: string;
  funnelId: string;
  /** The consent subject the visit was allowed under. */
  subject: string;
  /** The visitor key the browser sent (the same as `subject` without a token). */
  visitorKey: string;
  stepId: string;
  /** Step id → the form submission id made on it. */
  submissions: Record<string, string>;
  /** The link tags of the visit, without the `utm_` prefix. */
  utm: Record<string, string>;
  updatedAt: string;
  expiresAt: string;
}

declareCollection('funnels:visit', {
  owner: 'funnels',
  description: 'A consented visitor\'s place in one funnel: the step reached, the link tags and the form submission ids per step, kept 30 days to offer "continue where you stopped"',
  tenantKey: 'id-prefix',
  rowKey: { kind: 'tenant-id', separator: ':' },
  pii: ['subject', 'visitorKey', 'submissions'],
  erasure: 'eraser',
  eraser: 'eraseFunnelVisitSubject',
  retention: { kind: 'operational', days: VISIT_DAYS },
  references: [{ field: 'funnelId', target: 'funnels:funnel', onDelete: 'cascade' }],
  schema: {
    type: 'object',
    required: ['key', 'tenantId', 'funnelId', 'subject', 'visitorKey', 'stepId', 'submissions', 'utm', 'updatedAt', 'expiresAt'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      funnelId: { type: 'string', minLength: 1 },
      subject: { type: 'string', minLength: 1 },
      visitorKey: { type: 'string', minLength: 1 },
      stepId: { type: 'string', minLength: 1 },
      submissions: { type: 'object', additionalProperties: { type: 'string', minLength: 1, maxLength: 128 }, maxProperties: MAX_SUBMISSIONS },
      utm: { type: 'object', additionalProperties: { type: 'string', maxLength: 200 }, maxProperties: MAX_TAGS },
      updatedAt: { type: 'string', minLength: 1 },
      expiresAt: { type: 'string', minLength: 1 },
    },
  },
});

const visits = new DurableCollection<FunnelVisit>('funnels:visit', (v) => v.key);
declarePlainClassExpiry('funnels:visit');

/** Who a public request is, for this store: present only when analytics consent
 *  allowed the visit. */
export interface VisitIdentity { subject: string; visitorKey: string }

const visitKey = (tenantId: string, subject: string, funnelId: string): string => `${tenantId}:${subject}:${funnelId}`;

/** The visitor's live row for this funnel, or null (none, expired, or another
 *  tenant's). An expired row is deleted on the way. */
export async function readVisit(tenantId: string, funnelId: string, who: VisitIdentity, now = Date.now()): Promise<FunnelVisit | null> {
  const key = visitKey(tenantId, who.subject, funnelId);
  const row = await visits.get(key).catch(() => null);
  if (!row || row.tenantId !== tenantId || row.funnelId !== funnelId || row.visitorKey !== who.visitorKey) return null;
  if (Date.parse(row.expiresAt) <= now) {
    await visits.delete(key).catch(() => false);
    return null;
  }
  return row;
}

/** Where to offer "continue": the stored step's index, when it still exists past
 *  the entry and may be a place. A step that is gone starts the visitor over. */
export function resumeTarget(funnel: Pick<Funnel, 'steps'>, visit: FunnelVisit | null): { stepIx: number; stepId: string } | null {
  if (!visit) return null;
  const ix = funnel.steps.findIndex((s) => s.stepId === visit.stepId);
  if (ix <= 0) return null;
  if (NOT_A_PLACE.includes(funnel.steps[ix]!.kind)) return null;
  return { stepIx: ix, stepId: visit.stepId };
}

/** Record the visitor's place (and, when given, a submission and this visit's
 *  tags). A step that may not be a place keeps the previous place; tags are
 *  replaced only by a visit that carries some. Best-effort: a store error never
 *  breaks serving. */
export async function keepVisit(
  tenantId: string,
  funnel: { funnelId: Funnel['funnelId']; steps: ReadonlyArray<Pick<FunnelStep, 'stepId' | 'kind'>> },
  who: VisitIdentity,
  change: { stepId?: string; submission?: { stepId: string; submissionId: string }; utm?: Record<string, string> },
  now = Date.now(),
): Promise<void> {
  try {
    const prior = await readVisit(tenantId, funnel.funnelId, who, now);
    const step = change.stepId ? funnel.steps.find((s) => s.stepId === change.stepId) : undefined;
    const stepId = step && !NOT_A_PLACE.includes(step.kind) ? step.stepId : prior?.stepId;
    if (!stepId) return; // nothing to keep yet
    const submissions = { ...(prior?.submissions ?? {}) };
    if (change.submission && funnel.steps.some((s) => s.stepId === change.submission!.stepId)) {
      submissions[change.submission.stepId] = change.submission.submissionId.slice(0, 128);
    }
    if (Object.keys(submissions).length > MAX_SUBMISSIONS) return; // a funnel has fewer steps than this
    const tags = change.utm && Object.keys(change.utm).length > 0 ? change.utm : prior?.utm ?? {};
    const utm = Object.fromEntries(Object.entries(tags).slice(0, MAX_TAGS).map(([k, v]) => [k, v.slice(0, 200)]));
    await visits.put({
      key: visitKey(tenantId, who.subject, funnel.funnelId),
      tenantId, funnelId: funnel.funnelId, subject: who.subject, visitorKey: who.visitorKey,
      stepId, submissions, utm,
      updatedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + VISIT_DAYS * DAY_MS).toISOString(),
    });
  } catch (err) {
    log.warn('funnel_visit_write_failed', { funnelId: funnel.funnelId, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Delete one visitor's row for one funnel (finish, start again, or a refusal). */
export async function forgetVisit(tenantId: string, funnelId: string, subject: string): Promise<void> {
  if (!subject) return;
  await visits.delete(visitKey(tenantId, subject, funnelId)).catch(() => false);
}

/** Consent withdrawal: every funnel row kept under this consent subject. */
export async function forgetVisitsOfSubject(tenantId: string, subject: string): Promise<number> {
  if (!tenantId || !subject) return 0;
  let n = 0;
  for (const row of await visits.listByPrefix(`${tenantId}:${subject}:`)) {
    // The prefix of one subject can begin another (`a` and `a:b`): match exactly.
    if (row.tenantId === tenantId && row.subject === subject && await visits.delete(row.key)) n += 1;
  }
  return n;
}

/** Subject erasure (DSAR): rows whose consent subject OR visitor key is one of the
 *  subject's keys. The erasure fan-out calls this once per resolved key; a
 *  tenant read is acceptable for a request this rare. */
const visitsOfSubject = async (tenantId: string, subjectKey: string): Promise<FunnelVisit[]> =>
  (await visits.listByPrefix(`${tenantId}:`)).filter((row) => row.tenantId === tenantId && (row.subject === subjectKey || row.visitorKey === subjectKey));

export async function eraseFunnelVisitSubject(tenantId: string, subjectKey: string): Promise<{ rowsTouched: number }> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  let rowsTouched = 0;
  for (const row of await visitsOfSubject(tenantId, subjectKey)) {
    if (await visits.delete(row.key)) rowsTouched += 1;
  }
  return { rowsTouched };
}

/** Subject export (DSAR): the same rows the eraser removes, as kept. */
export async function exportFunnelVisitSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const rows = (await visitsOfSubject(tenantId, subjectKey)).map((r) => ({
    funnelId: r.funnelId, stepId: r.stepId, submissions: r.submissions, utm: r.utm, updatedAt: r.updatedAt, expiresAt: r.expiresAt,
  }));
  return rows.length ? { funnelVisits: rows } : {};
}

/** Funnel delete: its rows go with it. */
export async function deleteFunnelVisits(tenantId: string, funnelId: string): Promise<number> {
  let n = 0;
  for (const row of await visits.listByPrefix(`${tenantId}:`)) {
    if (row.tenantId === tenantId && row.funnelId === funnelId && await visits.delete(row.key)) n += 1;
  }
  return n;
}

// A refusal of analytics deletes the places kept under that consent subject; a
// subject erasure reaches them through either key.
registerConsentWithdrawalHook('analytics', 'forgetFunnelVisits', forgetVisitsOfSubject);
registerSubjectEraser(eraseFunnelVisitSubject);
registerSubjectExporter(exportFunnelVisitSubject, { mirrors: ['eraseFunnelVisitSubject'] });
