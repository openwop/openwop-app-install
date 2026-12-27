/**
 * VOC evidence service (ADR 0403 Phase 1) — the quote-level evidence store the
 * market-intel pipeline is built on. Every evidence item MUST carry a
 * resolvable `sourceRef` (documentId + locator + contentHash) — an extracted
 * quote with no source is a typed validation finding, never a bare string
 * (the grounding invariant; the ADR 0356 proposals-with-citations pattern one
 * layer deeper).
 *
 * Store: `campaign-brief:voc-evidence`, tenant+brief keyed (the Persona
 * precedent — CTI-1 isolation; a foreign-tenant id reads null → uniform 404 at
 * the route). Quotes can contain customer PII (a review naming a person), so
 * the entity is declared to the ADR 0381 data-classification seam.
 *
 * ADR-1306 D1: the same row also holds what was found about a competitor or the
 * market. Such a row carries a `subject`; a row without one is a customer quote.
 * `listVocEvidence` returns customer quotes unless the caller asks for more.
 *
 * @see docs/adr/0403-market-intel-pipeline.md
 */

import { createHash } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { cleanContent, cleanString, optionalCleanContent, optionalCleanString } from '../../host/boundedStrings.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';

export const VOC_SENTIMENTS = ['pain', 'desire', 'objection', 'praise'] as const;
export type VocSentiment = (typeof VOC_SENTIMENTS)[number];

export const VOC_SOURCE_KINDS = ['kb', 'notebook', 'web', 'manual'] as const;
export type VocSourceKind = (typeof VOC_SOURCE_KINDS)[number];

/** ADR-1306 D1 — what a finding is about. Absent on a row = the customer's own words. */
export type VocSubject = { kind: 'competitor'; name: string } | { kind: 'market' };

export const VOC_TOPICS = ['price', 'offer', 'claim', 'positioning', 'channel', 'audience', 'trend'] as const;
export type VocTopic = (typeof VOC_TOPICS)[number];

/** Which rows a reader asks for. A reader that does not say gets `customer`. */
export const VOC_SUBJECT_FILTERS = ['customer', 'competitor', 'market', 'all'] as const;
export type VocSubjectFilter = (typeof VOC_SUBJECT_FILTERS)[number];

/** A caller-supplied subject filter: absent means `customer`; an unknown value is
 *  refused rather than answered with a different set of rows. */
export function parseVocSubjectFilter(raw: unknown): VocSubjectFilter {
  if (raw === undefined || raw === null || raw === '') return 'customer';
  const hit = VOC_SUBJECT_FILTERS.find((f) => f === raw);
  if (!hit) throw new OpenwopError('validation_error', `subject must be one of: ${VOC_SUBJECT_FILTERS.join(', ')}.`, 400, { field: 'subject' });
  return hit;
}

/** The citation back to real source material — the non-negotiable. */
export interface VocSourceRef {
  /** The KB/notebook document id (or the page's `https` address for `web`). */
  documentId: string;
  sourceKind: VocSourceKind;
  /** Where in the source (chunk index, line range, timestamp…) — free-form but required. */
  locator: string;
  /** sha256 of the resolved source text at extraction time — the replay-stable
   *  snapshot identity (a re-run against changed source is VISIBLE, never silent). */
  contentHash: string;
}

export interface VocEvidence {
  id: string;
  tenantId: string;
  orgId: string;
  briefId: string;
  /** The verbatim quote, ORIGINAL language (a translated "quote" is no longer
   *  a citation — ADR 0403 OQ-2). */
  quote: string;
  sourceRef: VocSourceRef;
  /** Free-text theme v1 (OQ-3 defers a closed vocabulary until a rollup consumer exists). */
  theme: string;
  /** Always present on a customer quote; optional on a competitor or market finding. */
  sentiment?: VocSentiment;
  /** Optional pointer at the persona this evidence appears to support. */
  personaHint?: string;
  /** Absent = a customer quote (ADR-1306 D1). */
  subject?: VocSubject;
  topic?: VocTopic;
  /** One line in our own words. */
  summary?: string;
  /** When the source was read. Required on a `web` row. */
  observedAt?: string;
  /** When the finding should be read again; `VOC_FINDING_FRESH_DAYS` after `observedAt` by default. */
  expiresAt?: string;
  /** The page's own date, when the page states one. */
  publishedAt?: string;
  createdBy: string;
  createdAt: string;
}

/** The part of a row its source supplies; the host adds ids, author and time. */
export type VocEvidenceItem = Omit<VocEvidence, 'id' | 'tenantId' | 'orgId' | 'briefId' | 'createdBy' | 'createdAt'>;

// PII posture (ADR 0403 matrix row 8): a VOC quote can name a real person.
declarePiiFields('campaign-brief.voc-evidence', ['quote']);
// Declared for this entity only: `summary` is too common a key to mask in every log line.
declarePiiFields('campaign-brief.voc-evidence', ['summary'], { maskGloballyByFieldName: false });

// The constructor below spells its key inline: the teardown-reachability gate reads
// the constructor's key text for `.tenantId`. Keep the two formulas the same.
const evidenceKey = (e: VocEvidence): string => `${e.tenantId}::${e.briefId}::${e.id}`;
const evidence = new DurableCollection<VocEvidence>('campaign-brief:voc-evidence', (e) => `${e.tenantId}::${e.briefId}::${e.id}`);
declareCollection('campaign-brief:voc-evidence', { // ADR 1169 P2
  owner: 'campaign-brief', description: 'A voice of customer quote, or a competitor or market finding, saved for a brief with its source document locator, theme, sentiment, persona hint, summary, read and expiry dates and the creating user', tenantKey: 'id-prefix', pii: ['createdBy', 'quote', 'personaHint', 'summary'], erasure: 'tenant-only', retention: { kind: 'permanent', reason: 'kept until a user deletes the evidence or its brief' }, references: [{ field: 'briefId', target: 'campaign-brief:brief', onDelete: 'cascade' }],
});

/** Census wave F — subject erasure keeps the evidence and tombstones who saved it.
 *  A third party's words in `quote` are not this subject's id and stay (stated limit). */
export async function tombstoneVocActors(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  return tombstoneSubjectFields(evidence, evidenceKey, tenantId, forms, ['createdBy'], { list: 'key-prefix' });
}

const QUOTE_MAX = 2000;
const THEME_MAX = 200;
const LOCATOR_MAX = 300;
const DOC_ID_MAX = 500;
const HASH_MAX = 128;
const PERSONA_HINT_MAX = 120;
const MAX_PER_EXTRACTION = 100;
const SUMMARY_MAX = 300;
/** The brief's own cap on a competitor name (`parseCompetitors`). */
const COMPETITOR_NAME_MAX = 80;
/** How long a finding is treated as current when its owner sets no date. */
export const VOC_FINDING_FRESH_DAYS = 90;
const DAY_MS = 86_400_000;
/** Clock difference tolerated before a read date counts as being in the future. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** The bounds the artifact-type pack schema must mirror — the parity test pins
 *  `packs/feature.campaign-brief.artifact-types` to THIS SSoT (a drifted schema
 *  would lie to the model about what persists). */
export const VOC_LIMITS = {
  quoteMax: QUOTE_MAX, themeMax: THEME_MAX, locatorMax: LOCATOR_MAX,
  documentIdMax: DOC_ID_MAX, contentHashMax: HASH_MAX, personaHintMax: PERSONA_HINT_MAX,
  maxPerExtraction: MAX_PER_EXTRACTION, summaryMax: SUMMARY_MAX, competitorNameMax: COMPETITOR_NAME_MAX,
} as const;

const SENTIMENT_SET = new Set<string>(VOC_SENTIMENTS);
const SOURCE_KIND_SET = new Set<string>(VOC_SOURCE_KINDS);

export interface VocEvidenceInput {
  quote?: unknown;
  sourceRef?: unknown;
  theme?: unknown;
  sentiment?: unknown;
  personaHint?: unknown;
  subject?: unknown;
  topic?: unknown;
  summary?: unknown;
  observedAt?: unknown;
  expiresAt?: unknown;
  publishedAt?: unknown;
}

export interface VocValidationFinding {
  index: number;
  field: string;
  message: string;
}

/** Set by a writer that saves findings a person chose. Without it a candidate with a
 *  `subject` is refused, so no extraction run can file a competitor's claim. */
export interface VocFindingContext {
  /** The brief's own competitor names; a finding must be about one of them. */
  competitors: readonly string[];
}

/** An ISO date or date-time as a full ISO string; null when it is not one. */
function isoInstant(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(v)) return null;
  const day = new Date(v.slice(0, 10));
  const at = new Date(v);
  // `2026-02-31` parses to 3 March in V8: a date the source never stated.
  if (Number.isNaN(day.getTime()) || Number.isNaN(at.getTime()) || day.toISOString().slice(0, 10) !== v.slice(0, 10)) return null;
  return at.toISOString();
}

/** A page address safe to store and link: `https`, no user name or password in it. */
function isPageAddress(v: string): boolean {
  if (!URL.canParse(v)) return false;
  const u = new URL(v);
  return u.protocol === 'https:' && !u.username && !u.password;
}

/** The rules a stored row must meet whoever writes it. `validateVocCandidate` reports
 *  them as a finding; `persistVocEvidence` refuses with a 400. */
function rowProblem(item: VocEvidenceItem): { field: string; message: string } | null {
  if (item.sourceRef.sourceKind === 'web') {
    if (!isPageAddress(item.sourceRef.documentId)) return { field: 'sourceRef', message: 'A web source needs the https address of the page.' };
    if (!item.observedAt) return { field: 'observedAt', message: 'A web source needs the date the page was read.' };
  }
  if (!item.subject && !item.sentiment) return { field: 'sentiment', message: `sentiment must be one of: ${VOC_SENTIMENTS.join(', ')}.` };
  return null;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; field: string; message: string };

function parseSubject(raw: unknown, ctx: VocFindingContext | undefined): Parsed<VocSubject | undefined> {
  const bad = (message: string): Parsed<VocSubject | undefined> => ({ ok: false, field: 'subject', message });
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  // Refused, never stripped: a stripped subject would file a competitor's claim as a
  // customer's words.
  if (!ctx) return bad('A competitor or market finding is saved by a person, not by an extraction.');
  if (typeof raw !== 'object' || Array.isArray(raw)) return bad('subject must be { kind: "competitor", name } or { kind: "market" }.');
  const s = raw as Record<string, unknown>;
  if (s.kind === 'market') return { ok: true, value: { kind: 'market' } };
  if (s.kind !== 'competitor') return bad('subject.kind must be competitor or market.');
  const asked = typeof s.name === 'string' ? s.name.trim().toLowerCase() : '';
  const name = asked ? ctx.competitors.find((c) => c.trim().toLowerCase() === asked) : undefined;
  if (!name) return bad('subject.name must be a competitor listed on the brief.');
  return { ok: true, value: { kind: 'competitor', name } };
}

/** The ADR-1306 fields of one candidate. A value that is present but wrong is reported. */
function parseFindingFields(raw: VocEvidenceInput, ctx: VocFindingContext | undefined): Parsed<Pick<VocEvidence, 'subject' | 'topic' | 'summary' | 'observedAt' | 'expiresAt' | 'publishedAt'>> {
  const subject = parseSubject(raw.subject, ctx);
  if (!subject.ok) return subject;
  const topic = VOC_TOPICS.find((x) => x === raw.topic);
  if (raw.topic !== undefined && raw.topic !== null && !topic) return { ok: false, field: 'topic', message: `topic must be one of: ${VOC_TOPICS.join(', ')}.` };
  const summary = optionalCleanContent(raw.summary, SUMMARY_MAX, 'summary');
  const dates: Partial<Record<'observedAt' | 'expiresAt' | 'publishedAt', string>> = {};
  for (const field of ['observedAt', 'expiresAt', 'publishedAt'] as const) {
    if (raw[field] === undefined || raw[field] === null) continue;
    const at = isoInstant(raw[field]);
    if (!at) return { ok: false, field, message: `${field} must be an ISO date.` };
    if (field !== 'expiresAt' && Date.parse(at) > Date.now() + CLOCK_SKEW_MS) return { ok: false, field, message: `${field} cannot be in the future.` };
    dates[field] = at;
  }
  if (dates.expiresAt && dates.observedAt && dates.expiresAt <= dates.observedAt) return { ok: false, field: 'expiresAt', message: 'expiresAt must be after observedAt.' };
  return { ok: true, value: { ...(subject.value ? { subject: subject.value } : {}), ...(topic ? { topic } : {}), ...(summary ? { summary } : {}), ...dates } };
}

/**
 * Closed-world validation of ONE candidate item. Returns the normalized item or
 * a finding — the caller decides drop-with-finding vs typed failure (the node
 * drops + flags; an all-dropped extraction is a typed failure upstream).
 */
export function validateVocCandidate(raw: VocEvidenceInput, index: number, findingCtx?: VocFindingContext):
  | { ok: true; item: VocEvidenceItem }
  | { ok: false; finding: VocValidationFinding } {
  const quote = cleanContent(raw.quote, QUOTE_MAX, 'quote');
  if (!quote) return { ok: false, finding: { index, field: 'quote', message: 'Evidence must carry a non-empty verbatim quote.' } };
  const ref = raw.sourceRef;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    return { ok: false, finding: { index, field: 'sourceRef', message: 'Evidence without a resolvable sourceRef is not evidence (grounding invariant).' } };
  }
  const r = ref as Record<string, unknown>;
  // A page address is content: the label scrub would rewrite a long slug, and a cut
  // address is a wrong citation. Too long is refused, not shortened.
  const documentId = r.sourceKind === 'web'
    ? (String(r.documentId ?? '').trim().length > DOC_ID_MAX ? '' : cleanContent(r.documentId, DOC_ID_MAX, 'sourceRef.documentId'))
    : cleanString(r.documentId, DOC_ID_MAX);
  const locator = cleanString(r.locator, LOCATOR_MAX);
  // NOT cleanString: the secret-shape scrub eats any ≥40-char opaque blob —
  // which every sha256 digest is. A hash is structural, not free text; hold it
  // to a strict hex shape instead (closed-world, and un-scrubbable).
  const rawHash = typeof r.contentHash === 'string' ? r.contentHash.trim().toLowerCase() : '';
  const contentHash = /^[a-f0-9]{16,128}$/.test(rawHash) ? rawHash : '';
  const sourceKind = typeof r.sourceKind === 'string' && SOURCE_KIND_SET.has(r.sourceKind) ? (r.sourceKind as VocSourceKind) : null;
  if (!documentId || !locator || !contentHash || !sourceKind) {
    return { ok: false, finding: { index, field: 'sourceRef', message: 'sourceRef requires documentId, sourceKind (kb|notebook|web|manual), locator, and a hex contentHash.' } };
  }
  const sentiment = typeof raw.sentiment === 'string' && SENTIMENT_SET.has(raw.sentiment) ? (raw.sentiment as VocSentiment) : null;
  const extra = parseFindingFields(raw, findingCtx);
  if (!extra.ok) return { ok: false, finding: { index, field: extra.field, message: extra.message } };
  // Optional on a finding, but a value that is present must still be a real one.
  if (!sentiment && (!extra.value.subject || (raw.sentiment !== undefined && raw.sentiment !== null))) return { ok: false, finding: { index, field: 'sentiment', message: `sentiment must be one of: ${VOC_SENTIMENTS.join(', ')}.` } };
  const theme = cleanString(raw.theme, THEME_MAX);
  if (!theme) return { ok: false, finding: { index, field: 'theme', message: 'A short theme label is required.' } };
  const personaHint = optionalCleanString(raw.personaHint, PERSONA_HINT_MAX);
  const item: VocEvidenceItem = { quote, sourceRef: { documentId, sourceKind, locator, contentHash }, theme, ...(sentiment ? { sentiment } : {}), ...(personaHint ? { personaHint } : {}), ...extra.value };
  const problem = rowProblem(item);
  return problem ? { ok: false, finding: { index, ...problem } } : { ok: true, item };
}

/** DATA-1 (grade-data, generator class 2): the SAME verbatim quote from the
 *  SAME source snapshot is the same fact — a deterministic id makes a re-run
 *  of extract-voc idempotent instead of a duplicate generator. A finding's subject is
 *  part of its identity: one sentence naming two competitors is two findings, and
 *  neither may resolve to a customer quote. A customer quote's id is unchanged. */
export function deterministicEvidenceId(tenantId: string, briefId: string, contentHash: string, quote: string, subject?: VocSubject): string {
  const normQuote = quote.replace(/\s+/g, ' ').trim().toLowerCase();
  const about = !subject ? '' : subject.kind === 'competitor' ? `::competitor:${subject.name.trim().toLowerCase()}` : '::market';
  return `ev-${createHash('sha256').update(`${tenantId}::${briefId}::${contentHash}::${normQuote}${about}`, 'utf8').digest('hex').slice(0, 32)}`;
}

/** Persist a batch of VALIDATED evidence for a brief (the node's narrow write).
 *  Idempotent: an already-stored quote (same source snapshot) returns the
 *  EXISTING row untouched — re-running an extraction never duplicates facts. */
export async function persistVocEvidence(
  tenantId: string,
  orgId: string,
  briefId: string,
  createdBy: string,
  items: ReadonlyArray<VocEvidenceItem>,
): Promise<VocEvidence[]> {
  if (items.length === 0) {
    throw new OpenwopError('validation_error', 'No valid evidence to persist (every candidate failed the grounding invariant).', 422);
  }
  if (items.length > MAX_PER_EXTRACTION) {
    throw new OpenwopError('validation_error', `An extraction persists at most ${MAX_PER_EXTRACTION} evidence items.`, 413, { max: MAX_PER_EXTRACTION });
  }
  for (const item of items) { // before the first write, so a refused batch saves nothing
    const problem = rowProblem(item);
    if (problem) throw new OpenwopError('validation_error', problem.message, 400, { field: problem.field });
  }
  const now = new Date().toISOString();
  const out: VocEvidence[] = [];
  for (const item of items) {
    const id = deterministicEvidenceId(tenantId, briefId, item.sourceRef.contentHash, item.quote, item.subject);
    const existing = await evidence.get(`${tenantId}::${briefId}::${id}`);
    if (existing) { out.push(existing); continue; }
    const expiresAt = item.expiresAt ?? (item.observedAt ? new Date(Date.parse(item.observedAt) + VOC_FINDING_FRESH_DAYS * DAY_MS).toISOString() : undefined);
    const row: VocEvidence = { id, tenantId, orgId, briefId, ...item, ...(expiresAt ? { expiresAt } : {}), createdBy, createdAt: now };
    await evidence.put(row);
    out.push(row);
  }
  return out;
}

/** Customer quotes unless `subject` asks for more (ADR-1306 D1). The default lives here,
 *  not in each caller, so no reader can take a competitor's claim for a customer's words. */
export async function listVocEvidence(tenantId: string, briefId: string, filter?: { sentiment?: VocSentiment; theme?: string; subject?: VocSubjectFilter }): Promise<VocEvidence[]> {
  const all = await evidence.listByPrefix(`${tenantId}::${briefId}::`);
  const subject = filter?.subject ?? 'customer';
  return all
    .filter((e) => e.tenantId === tenantId
      && (subject === 'all' || (e.subject?.kind ?? 'customer') === subject)
      && (!filter?.sentiment || e.sentiment === filter.sentiment)
      && (!filter?.theme || e.theme.toLowerCase().includes(filter.theme.toLowerCase())))
    // DEBT-2 (grade pass): same-batch rows share createdAt — tiebreak on id so
    // listing order is stable across calls.
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

export async function getVocEvidence(tenantId: string, briefId: string, evidenceId: string): Promise<VocEvidence | null> {
  const e = await evidence.get(`${tenantId}::${briefId}::${evidenceId}`);
  return e && e.tenantId === tenantId ? e : null;
}

/** Curation: an operator prunes a bad quote (uniform 404 on a foreign row). */
export async function deleteVocEvidence(tenantId: string, briefId: string, evidenceId: string): Promise<boolean> {
  const e = await getVocEvidence(tenantId, briefId, evidenceId);
  if (!e) return false;
  await evidence.delete(`${tenantId}::${briefId}::${evidenceId}`);
  return true;
}

/** Cascade owner: a deleted brief takes its evidence with it (wired by briefService.deleteBrief). */
export async function deleteVocForBrief(tenantId: string, briefId: string): Promise<number> {
  const all = await evidence.listByPrefix(`${tenantId}::${briefId}::`);
  for (const e of all) await evidence.delete(`${e.tenantId}::${e.briefId}::${e.id}`);
  return all.length;
}

/** Test-only. */
export async function __resetVocStore(): Promise<void> {
  await evidence.__clear();
}

/** ADR 1170 P2 — the rows `eraseCampaignBriefSubject` re-attributes, for the access export. */
export async function listEvidenceAuthoredBy(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await evidence.listByPrefix(`${tenantId}::`)).filter((r) => forms.has(r.createdBy));
}
