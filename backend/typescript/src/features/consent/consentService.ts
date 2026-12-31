/**
 * Consent & Compliance service (host-extension, ADR 0020) — the GOVERN leg. A
 * tenant-scoped, region-aware consent store + the ONE centralized enforcement
 * helper (`isAllowed`) that Analytics (0018) + Email (0019) call — a single consent
 * rule, never per-feature copies (the Sharing-registry lesson). Permissive
 * when the `consent` toggle is off (honest opt-in).
 *
 * R2 CN-SP-2 — `regulatedRegions` WAS declarative only: no enforcement path
 * read it (subjects carry no region data to match against).
 *
 * > CORRECTED 2026-10-07 (ADR 0860 D2): ONE path now reads it — the public
 * > VISITOR analytics default. A caller that passes `opts.visitor` (the beacon,
 * > the page read, funnels, the form link gate) gets a region-aware fallback for
 * > the `analytics` category only: a regulated or unknown region opts in, anywhere
 * > else falls to `defaultMode ?? 'opt-out'`. The floor (`REGULATED_REGION_FLOOR`)
 * > always applies; `regulatedRegions` adds to it. Every other category and every
 * > caller without `opts.visitor` is unchanged.
 */

import { declarePiiFields } from '../../host/dataClassification.js';
import { createHash, randomUUID } from 'node:crypto';
import { hashSubjectKey } from '../../host/subjectKeyHash.js';
import { OpenwopError } from '../../types.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { resolveToggle } from '../../host/featureToggles/service.js';
import { currentErasureRequest, eraseSubject, refuseErasureUnderHold, registerSubjectEraser, type SubjectErasureResult, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { onCrmRecordMerged } from '../../host/crmRecordLifecycle.js';
import { recordGovernanceDecision } from '../../host/governanceDecisionLog.js';
import { getRetentionHold, RetentionHoldError, type HeldChargeOutcome } from '../../host/retentionHold.js';
import { appendAudit, AUDIT_KIND_CONSENT_CHANGE } from '../../host/auditChainService.js';
import { createLogger } from '../../observability/logger.js';
import { assertPurposesAtCapture } from '../cdp/purposeVocabService.js';
import { regionIsRegulated, type VisitorRegion } from './visitorRegion.js';
import { isTopicOptedOut } from './topicOptOuts.js';
import { getClientChannelGrant, setClientChannelGrant, setOwnYes, type ClientConsentChannel, type OwnYes } from './clientChannelConsent.js';

const log = createLogger('feature.consent');

/**
 * ADR 0951 D4 — a WITHDRAWAL hook: what a feature must undo when a subject stops
 * permitting a category. Session recording is the first (and so far only)
 * consumer: withdrawing `analytics.replay` deletes the recordings already made,
 * not only future capture. Consent owns the write and the trigger; the feature
 * that owns the data registers the action, so consent never imports it.
 *
 * Fires after a SUCCESSFUL write when the stored value is no longer `true` and
 * either the prior record said `true` or the caller explicitly sent `false` (an
 * explicit refusal re-runs the hook, which also retries a hook that failed
 * before). Awaited; a failure is logged and never fails the consent write — the
 * recorded refusal is what stops capture, and the hook is idempotent.
 */
export type ConsentWithdrawalHook = (tenantId: string, subjectKey: string) => Promise<unknown>;
const withdrawalHooks = new Map<ConsentCategory, Map<string, ConsentWithdrawalHook>>();
/** Register (by name — a repeated boot overwrites its own slot). */
export function registerConsentWithdrawalHook(category: ConsentCategory, name: string, fn: ConsentWithdrawalHook): void {
  const slot = withdrawalHooks.get(category) ?? new Map<string, ConsentWithdrawalHook>();
  slot.set(name, fn);
  withdrawalHooks.set(category, slot);
}

/**
 * ADR 0951 D1 — categories only the VISITOR may grant. Session recording is consent
 * to be recorded, given by the person in the browser; an operator, a workflow node, a
 * form sink or a CRM merge may record a refusal but never a grant. A GRANT is a
 * transition to `true` from anything else, and it must arrive on the public consent
 * lane (`source` `public:<orgId>`, set server-side by that route). A write that
 * merely carries an already-stored `true` forward (an unrelated category edit) is not a
 * grant.
 */
/** One stored category's value, by the category id (the record's keys ARE the ids). */
function categoryValue(c: ConsentCategories, category: ConsentCategory): boolean | undefined {
  const byId: Partial<Record<ConsentCategory, boolean>> = c;
  return byId[category];
}

function assertVisitorOnlyGrants(cur: ConsentRecord | null, sent: unknown, source: string): void {
  if (source.startsWith('public:')) return;
  const c = (sent ?? {}) as Record<string, unknown>;
  for (const category of OPTIONAL_STRICT_CATEGORIES) { // today every strict optional category is visitor-granted only
    const before = cur ? categoryValue(cur.categories, category) : undefined;
    if (c[category] === true && before !== true) {
      throw new OpenwopError(
        'validation_error',
        `\`${category}\` can only be granted by the visitor, through the public consent lane. Record a refusal (\`false\`) here, or omit it.`,
        400,
        { field: `categories.${category}` },
      );
    }
  }
}

async function afterConsentWrite(prev: ConsentRecord | null, rec: ConsentRecord, sent: Record<string, unknown>): Promise<void> {
  for (const [category, hooks] of withdrawalHooks) {
    const now = categoryValue(rec.categories, category);
    if (now === true) continue;
    const before = prev ? categoryValue(prev.categories, category) : undefined;
    if (before !== true && sent[category] !== false) continue;
    for (const [name, fn] of hooks) {
      try { await fn(rec.tenantId, rec.subjectKey); }
      catch (err) {
        log.error('consent_withdrawal_hook_failed', {
          tenantId: rec.tenantId, category, hook: name,
          subjectHash: hashSubjectKey(rec.tenantId, rec.subjectKey), // never the raw key
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

/**
 * ADR 0951 D1 — OPTIONAL visitor choices a site offers beyond the base banner
 * question. A feature registers whether a tenant currently offers the category
 * (session recording: replay toggle ON and storage configured); the public
 * posture read lists the offered ones so the banner can ask. Consent stays the
 * owner of the question; the data owner answers "is it on here".
 */
/** `orgId` is the site's organization when the caller knows it (the public
 *  posture lane, the org settings view). A provider that needs it must offer
 *  nothing without it. */
export type VisitorChoiceProvider = (tenantId: string, orgId?: string) => Promise<boolean>;
const visitorChoiceProviders = new Map<ConsentCategory, VisitorChoiceProvider>();
export function registerVisitorChoiceProvider(category: ConsentCategory, fn: VisitorChoiceProvider): void {
  visitorChoiceProviders.set(category, fn);
}
/** The optional categories this tenant's visitors are asked about. Fail-closed:
 *  a provider that throws is treated as not offering (the recorder never loads). */
export async function offeredVisitorChoices(tenantId: string, orgId?: string): Promise<ConsentCategory[]> {
  const out: ConsentCategory[] = [];
  for (const [category, fn] of visitorChoiceProviders) {
    if (await fn(tenantId, orgId).catch(() => false)) out.push(category);
  }
  return out;
}

/** Per-channel marketing specifics (ADR 0227) — OPTIONAL keys layered over the
 *  `marketing` umbrella. Old records simply lack them (see `isAllowed`). */
export type MarketingChannel = 'email' | 'sms' | 'push' | 'whatsapp';
export const MARKETING_CHANNELS: readonly MarketingChannel[] = ['email', 'sms', 'push', 'whatsapp'];
export type MarketingChannelCategory = `marketing.${MarketingChannel}`;

/** ADR 0951 D1 — OPTIONAL categories that are not marketing channels. Each is a
 *  strict explicit opt-in (see `STRICT_EXPLICIT_OPT_IN`): absent means "never
 *  granted", so no umbrella, policy default or toggle-off escape can permit it.
 *  `normCategories` / `partialCategories` derive from this list, so a category
 *  added here is stored and accepted without touching either. */
// ADR 1289 D1 — `advertising`: a published page's ad tag (Google first). Strict like
// replay, and NOT a `marketing.*` channel, so a yes never implies marketing email.
export type OptionalStrictCategory = 'analytics.replay' | 'advertising';
export const OPTIONAL_STRICT_CATEGORIES: readonly OptionalStrictCategory[] = ['analytics.replay', 'advertising'];

export type ConsentCategory = 'necessary' | 'analytics' | 'marketing' | MarketingChannelCategory | OptionalStrictCategory;
export const CONSENT_CATEGORIES: readonly ConsentCategory[] = [
  'necessary', 'analytics', 'marketing', 'marketing.email', 'marketing.sms', 'marketing.push', 'marketing.whatsapp',
  ...OPTIONAL_STRICT_CATEGORIES,
];

function isMarketingChannelCategory(category: ConsentCategory): category is MarketingChannelCategory {
  return category === 'marketing.email' || category === 'marketing.sms' || category === 'marketing.push' || category === 'marketing.whatsapp';
}

/**
 * ADR 0394 — categories Meta's Business Solution Terms require EXPLICIT per-number
 * opt-in for: the umbrella `marketing:true` grant, the tenant's `opt-out` default
 * mode, and the consent-toggle-off permissive escape must NEVER permit them. The
 * single `isAllowed` evaluator honors this set (no second evaluator).
 */
// ADR 0955 D3 (J3) — `marketing.sms` joins WhatsApp: TCPA's prior-express-written-consent
// rule, so an umbrella `marketing: true` or an opt-out policy default never permits a
// marketing text. (Campaign Studio decision 6 is still open with David; built strict.)
export const STRICT_EXPLICIT_OPT_IN: ReadonlySet<ConsentCategory> = new Set<ConsentCategory>(['marketing.whatsapp', 'marketing.sms', ...OPTIONAL_STRICT_CATEGORIES]);

/** Stored shape stays BACKWARD-COMPATIBLE (ADR 0227): the three base keys are
 *  always present; the per-channel specifics are optional — a record written
 *  before ADR 0227 has none, and the `marketing` umbrella governs it. */
export interface ConsentCategories {
  necessary: true;
  analytics: boolean;
  marketing: boolean;
  'marketing.email'?: boolean;
  'marketing.sms'?: boolean;
  'marketing.push'?: boolean;
  /** ADR 0394 — WhatsApp requires an EXPLICIT true (never umbrella-derived). */
  'marketing.whatsapp'?: boolean;
  /** ADR 0951 D1 — session recording. Strict: only a recorded `true` permits. */
  'analytics.replay'?: boolean;
  /** ADR 1289 D1 — ad tags on a published page. Strict: only a recorded `true` permits. */
  advertising?: boolean;
}

/** GDPR Art. 6 lawful bases (ADR 0268 / CDP-F) — additive; recorded for audit, not
 *  yet an enforcement input (consent categories remain the gate). */
export type LegalBasis = 'consent' | 'contract' | 'legal-obligation' | 'vital-interest' | 'public-task' | 'legitimate-interest';

export interface ConsentRecord {
  tenantId: string;
  subjectKey: string;   // opaque, non-PII (an anon cookie id or User.userId)
  region?: string;
  categories: ConsentCategories;
  source: string;
  ts: string;
  /** ADR 0268 — the lawful basis asserted for this consent (additive). */
  legalBasis?: LegalBasis;
  /** ADR 0302 — the OPAQUE permitted-purpose codes captured with this consent
   *  (additive; old records lack it). Stored verbatim — never re-validated on read,
   *  so a retro-stored label survives a later vocabulary/strict change unchanged. */
  purposes?: readonly string[];
  /** Was `categories.marketing` sent, by this write or an earlier one? `false`: it is the
   *  default `normCategories` fills in. Absent: a row written before this field, or one a
   *  contact merge narrowed from such a row (read it through `marketingAnswered`). */
  marketingAnswered?: boolean;
  /** ADR 0849 D3 — the record's own consent log (Art. 7(1) proof): each entry is a
   *  state WRITTEN, newest first, so `history[0]` mirrors the row. Absent on rows
   *  written before ADR 0849 (the UI says "current state only", never a fabricated
   *  trail). Bounded (`HISTORY_MAX`, origin pinned) and erased with the row. */
  history?: ConsentChange[];
  /** ADR 0849 (grade-code CN2CD-4) — how many entries the bound dropped from between
   *  the pinned origin and the rest, so the UI shows the gap instead of diffing across it. */
  historyDropped?: number;
  /** ADR 0951 P2: visitor-minted generations for strict optional grants. A
   * withdrawal removes the generation; a fresh grant never revives the old one.
   * Legacy boolean grants have none until the visitor affirms them again. */
  strictGrantGenerations?: Partial<Record<OptionalStrictCategory, string>>;
  /** Revision of each explicit strict-purpose decision, including refusals.
   * Preserved after withdrawal so an older in-flight grant cannot win an ABA
   * race (false → true → false) merely because the boolean matches again. */
  strictConsentRevisions?: Partial<Record<OptionalStrictCategory, string>>;
}

/** ADR 0849 D3 — one written consent state. */
export interface ConsentChange {
  ts: string;
  source: string;
  categories: ConsentCategories;
  region?: string;
  legalBasis?: LegalBasis;
  purposes?: readonly string[];
  /** As on the record: `false` when `categories.marketing` is only the default. */
  marketingAnswered?: boolean;
  /** grade-code CN2CD-2 — the state a pre-ADR-0849 row carried when its history began:
   *  real evidence (its own `ts` + `source`), but NOT the first-ever consent. */
  legacy?: true;
  strictGrantGenerations?: Partial<Record<OptionalStrictCategory, string>>;
  strictConsentRevisions?: Partial<Record<OptionalStrictCategory, string>>;
}

/** ADR 0849 D3 — the history bound. Far above any real person's number of consent
 *  changes; small enough that a public `visitor:` row cannot grow without limit. */
export const HISTORY_MAX = 25;

function changeOf(rec: ConsentRecord): ConsentChange {
  return {
    ts: rec.ts, source: rec.source, categories: rec.categories,
    ...(typeof rec.marketingAnswered === 'boolean' ? { marketingAnswered: rec.marketingAnswered } : {}),
    ...(rec.region ? { region: rec.region } : {}),
    ...(rec.legalBasis ? { legalBasis: rec.legalBasis } : {}),
    ...(rec.purposes !== undefined ? { purposes: [...rec.purposes] } : {}),
    ...(rec.strictGrantGenerations ? { strictGrantGenerations: { ...rec.strictGrantGenerations } } : {}),
    ...(rec.strictConsentRevisions ? { strictConsentRevisions: { ...rec.strictConsentRevisions } } : {}),
  };
}

/** Same consent state, including the identity of strict-purpose decisions. */
function sameState(a: ConsentChange, b: ConsentChange): boolean {
  const cats = (c: ConsentCategories): string => JSON.stringify(Object.entries(c).sort(([x], [y]) => x.localeCompare(y)));
  return cats(a.categories) === cats(b.categories)
    && a.marketingAnswered === b.marketingAnswered // a default that someone now sends is an answer
    && (a.region ?? '') === (b.region ?? '')
    && (a.legalBasis ?? '') === (b.legalBasis ?? '')
    && JSON.stringify(a.purposes ?? null) === JSON.stringify(b.purposes ?? null)
    && OPTIONAL_STRICT_CATEGORIES.every((category) => a.strictGrantGenerations?.[category] === b.strictGrantGenerations?.[category]
      && a.strictConsentRevisions?.[category] === b.strictConsentRevisions?.[category]);
}

/** The consent owner mints these ids, never the recorder or a caller-supplied
 * field. Existing grants survive unrelated edits; only an explicit visitor
 * affirmation may create a missing generation. */
function withGrantGenerations(cur: ConsentRecord | null, rec: ConsentRecord, sent: unknown): ConsentRecord {
  const requested = (sent ?? {}) as Record<string, unknown>;
  const generations: Partial<Record<OptionalStrictCategory, string>> = {};
  const revisions: Partial<Record<OptionalStrictCategory, string>> = { ...cur?.strictConsentRevisions };
  for (const category of OPTIONAL_STRICT_CATEGORIES) {
    if (typeof requested[category] === 'boolean' || categoryValue(cur?.categories ?? rec.categories, category) !== categoryValue(rec.categories, category)) {
      revisions[category] = randomUUID();
    }
    if (categoryValue(rec.categories, category) !== true) continue;
    const prior = cur && categoryValue(cur.categories, category) === true ? cur.strictGrantGenerations?.[category] : undefined;
    if (prior) generations[category] = prior;
    else if (rec.source.startsWith('public:') && requested[category] === true) generations[category] = randomUUID();
  }
  return { ...rec,
    ...(Object.keys(generations).length ? { strictGrantGenerations: generations } : {}),
    ...(Object.keys(revisions).length ? { strictConsentRevisions: revisions } : {}),
  };
}

const consentWriteContended = (): OpenwopError => new OpenwopError(
  'conflict', 'Consent changed concurrently. Retry the choice against its current state.', 409, { reason: 'consent_write_contended' },
);

/** A fresh HTTP choice may grant again; a retry of an older in-flight choice
 * may not overtake a subsequent decision. Unrelated category edits may retry. */
function assertAffirmationStillCurrent(first: ConsentRecord | null, current: ConsentRecord | null, sent: unknown): void {
  const requested = (sent ?? {}) as Record<string, unknown>;
  for (const category of OPTIONAL_STRICT_CATEGORIES) {
    if (requested[category] !== true) continue;
    if (first?.strictConsentRevisions?.[category] !== current?.strictConsentRevisions?.[category]
      || first?.categories[category] !== current?.categories[category]
      || first?.strictGrantGenerations?.[category] !== current?.strictGrantGenerations?.[category]) throw consentWriteContended();
  }
}

/**
 * ADR 0849 D3 — the row `rec` with its history carried over from `cur` and this write
 * appended. A write that repeats the newest state appends nothing (architect H1: a
 * scanner prefetching a one-click unsubscribe 25 times must not evict the opt-in). At
 * the bound the OLDEST entry is pinned and the second-oldest dropped, so the first
 * recorded receipt survives any number of later changes. Exported for the ratchet.
 */
export function withHistory(cur: ConsentRecord | null, rec: ConsentRecord): ConsentRecord {
  // grade-code CN2CD-2 — a pre-ADR-0849 row's own state is real evidence (its `ts` and
  // `source`): it SEEDS the log, marked legacy, rather than being overwritten unrecorded.
  const prior: ConsentChange[] = cur?.history ?? (cur ? [{ ...changeOf(cur), legacy: true }] : []);
  let dropped = cur?.historyDropped ?? 0;
  const keep = (history: ConsentChange[]): ConsentRecord => ({ ...rec, history, ...(dropped > 0 ? { historyDropped: dropped } : {}) });
  const entry = changeOf(rec);
  if (prior.length > 0 && sameState(prior[0]!, entry)) return keep(prior);
  let history = [entry, ...prior];
  if (history.length > HISTORY_MAX) {
    history = [...history.slice(0, HISTORY_MAX - 1), history[history.length - 1]!];
    dropped += 1;
  }
  return keep(history);
}

/** ADR 0849 (architect B3) — a write may not carry an unbounded payload: the public
 *  capture is unauthenticated, and each history entry copies `purposes` + `region`. */
const MAX_PURPOSES = 32;
const MAX_PURPOSE_LENGTH = 64;
const MAX_REGION_LENGTH = 64;
function assertWriteBounds(input: { region?: string; purposes?: readonly string[] }): void {
  if (input.region !== undefined && input.region.length > MAX_REGION_LENGTH) {
    throw new OpenwopError('validation_error', `Field \`region\` must be at most ${MAX_REGION_LENGTH} characters.`, 400, { field: 'region' });
  }
  if (input.purposes !== undefined) {
    if (input.purposes.length > MAX_PURPOSES) {
      throw new OpenwopError('validation_error', `Field \`purposes\` may hold at most ${MAX_PURPOSES} codes.`, 400, { field: 'purposes' });
    }
    if (input.purposes.some((p) => p.length > MAX_PURPOSE_LENGTH)) {
      throw new OpenwopError('validation_error', `Each \`purposes\` code must be at most ${MAX_PURPOSE_LENGTH} characters.`, 400, { field: 'purposes' });
    }
  }
}

/** A business PURPOSE (ADR 0268 / CDP-F) — the "permitted downstream use" a
 *  segment/sync/API artifact declares. Each maps to the ONE consent category it
 *  requires, so `isPermittedForPurpose` reuses the single `isAllowed` chokepoint
 *  (never a second evaluator). */
export type Purpose = 'transactional' | 'analytics' | 'personalization' | 'marketing-email' | 'marketing-sms' | 'marketing-push' | 'marketing-whatsapp' | 'advertising';
const PURPOSES: readonly Purpose[] = ['transactional', 'analytics', 'personalization', 'marketing-email', 'marketing-sms', 'marketing-push', 'marketing-whatsapp', 'advertising'];
const PURPOSE_TO_CATEGORY: Record<Purpose, ConsentCategory> = {
  transactional: 'necessary',
  analytics: 'analytics',
  personalization: 'marketing',
  'marketing-email': 'marketing.email',
  'marketing-sms': 'marketing.sms',
  'marketing-push': 'marketing.push',
  'marketing-whatsapp': 'marketing.whatsapp', // ADR 0394 — strict explicit opt-in (see STRICT_EXPLICIT_OPT_IN)
  advertising: 'marketing', // ad-audience targeting rides the broad marketing grant (ADR 0227, audienceService)
};
export function isPurpose(v: string): v is Purpose {
  return (PURPOSES as readonly string[]).includes(v);
}

export type DefaultMode = 'opt-in' | 'opt-out';
export interface ConsentPolicy { tenantId: string; regulatedRegions: string[]; defaultMode: DefaultMode }

const records = new DurableCollection<ConsentRecord>('consent:record', (r) => `${r.tenantId}:${r.subjectKey}`);
declareCollection('consent:record', { // ADR 1169 P2
  owner: 'consent', description: 'The consent state of one subject: categories, region, source, lawful basis, purposes, strict-grant generations and a bounded change history', tenantKey: 'id-prefix', pii: ['subjectKey'], erasure: 'eraser', eraser: 'consentSubjectEraser', retention: { kind: 'permanent', reason: 'kept as proof of consent until it changes or the subject is erased' },
});
const policies = new DurableCollection<ConsentPolicy>('consent:policy', (p) => p.tenantId);
declareCollection('consent:policy', { // ADR 1169 P2
  owner: 'consent', description: 'The consent policy of a tenant: regulated regions and the default mode', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row per tenant, kept until changed' },
});

/**
 * CONS-1 — the ERASURE TOMBSTONE, and why it is a hash rather than a record.
 *
 * `deleteSubject` deletes the subject's `consent:record`. `isAllowed` with no
 * record falls through to `policy.defaultMode === 'opt-out'`, so on an opt-out
 * tenant a GDPR erasure used to flip `analytics` / `marketing` / `marketing.sms`
 * / `marketing.push` from DENY to ALLOW — the deletion was a GRANT. (Email
 * survived only incidentally, because CRM deliberately retains `crm:suppression`
 * — `features/crm/erasure.ts:196-206`; WhatsApp only because
 * `STRICT_EXPLICIT_OPT_IN` short-circuits.) The erased subject cannot re-opt-out,
 * so the failure is unrecoverable.
 *
 * OPTIONS WEIGHED, and why this one:
 *
 *  (a) Deny-by-default — drop the `opt-out` fallback entirely. Rejected: it
 *      changes the verdict for every subject who never consented, which is a
 *      different (and legitimate) operator posture, not a bug.
 *  (b) Write a terminal all-false `consent:record` instead of deleting.
 *      Rejected: the row is keyed `${tenantId}:${subjectKey}`, so the subject's
 *      raw identifier — since ADR 0394 possibly a raw E.164 phone number —
 *      SURVIVES the erasure inside the store the erasure is supposed to clear.
 *      A tombstone that re-identifies the subject defeats the erasure.
 *  (c) THIS — a separate, deliberately PII-free tombstone keyed by the
 *      TENANT-SALTED SHA-256 of the subject key (`tombstoneId`). The hash is
 *      derivable from `(tenantId, subjectKey)` at check time, so `isAllowed` can
 *      answer "this subject was erased ⇒ deny" without the store ever holding
 *      the key. Same pseudonymisation primitive the governance rows already use
 *      (`hashSubjectKey`), so the two agree.
 *
 * Lawful basis for keeping anything at all: Art. 17(3) / Recital 65 — an
 * operator may retain the minimum needed to keep honouring the erasure/objection
 * itself. `crm:suppression` is the same argument, already accepted in this repo;
 * this row keeps strictly LESS than that one does.
 *
 * RESIDUAL, stated rather than implied: a SHA-256 over a low-entropy identifier
 * (an E.164 number) is dictionary-reversible by someone who already holds the
 * store, because the salt is the tenantId and is not secret. It is a
 * re-identification cost, not a re-identification barrier. A keyed HMAC would
 * close that, but the only host secret available (`readSessionSecret`) is
 * rotatable and ephemeral in dev, so a rotation would silently drop every
 * tombstone and fail OPEN — the exact direction this fix exists to prevent.
 *
 * Over-restriction is deliberate: erasing a subject who never recorded anything
 * still tombstones them, because an erasure request IS an objection to
 * processing. It is per-subject, so a subject who never asked for anything is
 * untouched — that is the second arm the tests assert.
 */
interface ConsentErasureTombstone {
  tenantId: string;
  /** Tenant-salted SHA-256 of the erased subject key — NEVER the key itself. */
  subjectHash: string;
  erasedAt: string;
  /** ADR 0657 D7 — the DSAR group(s) this tombstone belongs to: `tombstoneId(tenantId,
   *  requestedKey)` of every erasure request that wrote it (hash→hash, no PII). Readmit
   *  reverses a whole group — the requested key's forms AND every ADR 0381-resolved key,
   *  which the resolvers can no longer recover once the ident rows are gone. */
  dsarHashes?: string[];
}
const tombstones = new DurableCollection<ConsentErasureTombstone>(
  'consent:erasure-tombstone',
  (t) => `${t.tenantId}:${t.subjectHash}`,
  undefined,
  (t) => t.tenantId,
);
// Census wave G — `subjectHash`/`dsarHashes` are tenant-salted hashes of the erased key:
// pseudonymous, so declared. This row IS the erasure barrier the consent eraser writes
// and keeps (GDPR Art. 17(3)), so it is never deleted by an erasure.
declarePiiFields('consent:erasure-tombstone', ['subjectHash', 'dsarHashes'], { maskGloballyByFieldName: false });
declareCollection('consent:erasure-tombstone', { // ADR 1169 P2
  owner: 'consent', description: 'The marker that a subject was erased, keyed by a tenant-salted hash of the subject key (never the key), with the hashes of the erasure requests that wrote it', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'kept so the erasure keeps being honoured; removed only by an attested readmit' },
});

function normCategories(input: unknown): ConsentCategories {
  const c = (input ?? {}) as Record<string, unknown>;
  const out: ConsentCategories = { necessary: true, analytics: c.analytics === true, marketing: c.marketing === true };
  // Per-channel specifics (ADR 0227): stored ONLY when the caller sent an
  // explicit boolean — an absent specific means "the umbrella governs", and
  // that absence is meaningful, so it is never defaulted in.
  for (const ch of MARKETING_CHANNELS) {
    const key = `marketing.${ch}` as const;
    const v = c[key];
    if (typeof v === 'boolean') out[key] = v;
  }
  // ADR 0951 D1 — strict optional categories: stored only when explicitly sent.
  for (const key of OPTIONAL_STRICT_CATEGORIES) {
    const v = c[key];
    if (typeof v === 'boolean') out[key] = v;
  }
  return out;
}

/**
 * Replace a visitor's consent categories, with bounded CAS and grant-authority
 * rechecks. ADR 0951 P2 corrected the former blind latest-wins write.
 *
 * ADR 0302 — when the caller supplies OPAQUE permitted-purpose codes, they run
 * through the CAPTURE hook (`assertPurposesAtCapture`), which fails closed (400)
 * ONLY when the tenant opted into strict-purpose mode and a code is unknown. In the
 * default (non-strict) mode capture is fail-open: unknown codes are accepted and
 * stored verbatim. The stored codes are never re-validated on read/egress, so the
 * RFC 0128 opaque-string contract is untouched.
 */
/** CONS-18 — a bound on the subject key. It was passed through `requireString`
 *  only: no length cap and no emptiness check, so any writer could mint an
 *  unbounded row key in a collection with no age-out. Generous enough for every
 *  real shape (a UUID, a `crm:`-prefixed contactId, an email, an E.164 number)
 *  and small enough that a key cannot become a payload. Deliberately NOT a
 *  charset restriction: `:` is the store's own separator but is also legitimate
 *  inside real keys (`crm:`, `user:`, `visitor:`), and tenant ids carry `ws:` /
 *  `anon:` prefixes — a naive ban would break live data. */
const MAX_SUBJECT_KEY_LENGTH = 256;
function assertSubjectKey(subjectKey: string): void {
  if (!subjectKey || !subjectKey.trim()) {
    throw new OpenwopError('validation_error', 'Field `subjectKey` must be a non-empty string.', 400, { field: 'subjectKey' });
  }
  if (subjectKey.length > MAX_SUBJECT_KEY_LENGTH) {
    throw new OpenwopError('validation_error', `Field \`subjectKey\` must be at most ${MAX_SUBJECT_KEY_LENGTH} characters.`, 400, { field: 'subjectKey' });
  }
}

export async function recordConsent(input: { tenantId: string; subjectKey: string; categories: unknown; region?: string; source: string; legalBasis?: LegalBasis; purposes?: readonly string[] }): Promise<ConsentRecord> {
  assertSubjectKey(input.subjectKey);
  assertWriteBounds(input);
  if (input.purposes !== undefined) await assertPurposesAtCapture(input.tenantId, input.purposes);
  await assertNotErased(input.tenantId, input.subjectKey); // D10
  // ADR 0951 P2 correction: replacement semantics do not permit a blind put.
  // Recheck grant authority on every CAS retry: a stale carried `true` cannot
  // overwrite a refusal that another connection recorded after our read.
  let previous: ConsentRecord | null = null;
  let first: ConsentRecord | null = null;
  let rec: ConsentRecord | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    const cur = await records.get(`${input.tenantId}:${input.subjectKey}`);
    assertVisitorOnlyGrants(cur, input.categories, input.source);
    if (attempt === 0) first = cur;
    else assertAffirmationStillCurrent(first, cur, input.categories);
    if (cur === null && attempt > 0) await assertNotErased(input.tenantId, input.subjectKey);
    const base: ConsentRecord = {
      tenantId: input.tenantId,
      subjectKey: input.subjectKey,
      categories: normCategories(input.categories),
      marketingAnswered: typeof partialCategories(input.categories).marketing === 'boolean',
      source: input.source,
      ts: new Date().toISOString(),
      ...(input.region ? { region: input.region } : {}),
      ...(input.legalBasis ? { legalBasis: input.legalBasis } : {}),
      ...(input.purposes !== undefined ? { purposes: [...input.purposes] } : {}),
    };
    const candidate = withHistory(cur, withGrantGenerations(cur, base, input.categories));
    if (await records.compareAndSwap(cur, candidate)) { previous = cur; rec = candidate; break; }
  }
  if (!rec) throw consentWriteContended();
  // D10 post-write re-check: a DSAR that tombstoned between the barrier and the put
  // deletes the record AFTER writing the tombstone, so if we see the tombstone now the
  // DSAR's delete may already have run — remove what we just wrote and refuse.
  if (await isErasureTombstoned(rec.tenantId, rec.subjectKey)) {
    await records.delete(`${rec.tenantId}:${rec.subjectKey}`);
    await assertNotErased(rec.tenantId, rec.subjectKey);
  }
  // CONS-1's "symmetric half" (clear the tombstone on an affirmative write) is RETIRED
  // (ADR 0657 D7/D10): re-admission is an attested operator act — `readmitSubject` is the
  // only clearer. A write never clears, and never lands while the tombstone stands.
  // ADR 0301 / CDP-F — append the consent change to the tamper-evident hash-chain
  // (best-effort: an audit-chain failure must never break recording consent).
  try {
    await appendAudit(rec.tenantId, AUDIT_KIND_CONSENT_CHANGE, {
      // ADR 0657 D11 (CONS-26) — the chain is DSAR-exempt, un-redactable and exportable:
      // never the raw key (an E.164 since ADR 0394); the hash keeps cross-row correlation.
      subjectHash: hashSubjectKey(rec.tenantId, rec.subjectKey),
      categories: rec.categories,
      source: rec.source,
      ...(rec.region ? { region: rec.region } : {}),
      ...(rec.legalBasis ? { legalBasis: rec.legalBasis } : {}),
    });
  } catch (err) {
    log.warn('audit_chain_append_failed', { tenantId: rec.tenantId, kind: AUDIT_KIND_CONSENT_CHANGE, error: String(err) });
  }
  await afterConsentWrite(previous, rec, (input.categories ?? {}) as Record<string, unknown>); // ADR 0951 D4
  return rec;
}

/**
 * Purpose-based permitted-use check (ADR 0268 / CDP-F) — the single seam an
 * egress path calls to ask "may I use this subject's data for PURPOSE?". Resolves
 * the purpose to its required consent category and defers to the ONE `isAllowed`
 * chokepoint. Fails closed on an unknown purpose. NOT a second evaluator — a thin
 * purpose→category adapter over existing consent enforcement.
 */
export async function isPermittedForPurpose(tenantId: string, subjectKey: string, purpose: string, opts?: { quietDenial?: true }): Promise<boolean> {
  if (!isPurpose(purpose)) return false; // fail closed on an unknown purpose
  return isAllowed(tenantId, subjectKey, PURPOSE_TO_CATEGORY[purpose], opts);
}

export async function getConsent(tenantId: string, subjectKey: string): Promise<ConsentRecord | null> {
  return records.get(`${tenantId}:${subjectKey}`);
}

/** ADR 0951 P2: a private recording must stay bound to a CURRENT explicit
 * generation. A boolean from a legacy row is not one. Read the generation on
 * both sides of the existing erasure checks: a withdrawal/re-grant cannot hide
 * in that interval because generations are never reused. This is a consent
 * snapshot, not a transaction with a consuming store. Consumers must recheck
 * at finalization AND every read; a persisted "ready" bit is not authority.
 * Storage errors propagate, never becoming permission. */
export async function getStrictGrantGeneration(
  tenantId: string, subjectKey: string, category: OptionalStrictCategory, linkedSubjectKey?: string,
): Promise<string | null> {
  if (!tenantId || !subjectKey) return null;
  const first = await getConsent(tenantId, subjectKey);
  const generation = first?.categories[category] === true ? first.strictGrantGenerations?.[category] : undefined;
  if (!generation) return null;
  if (await isErasureTombstoned(tenantId, subjectKey)) return null;
  if (linkedSubjectKey && linkedSubjectKey !== subjectKey && await isErasureTombstoned(tenantId, linkedSubjectKey)) return null;
  const current = await getConsent(tenantId, subjectKey);
  return current?.categories[category] === true && current.strictGrantGenerations?.[category] === generation
    ? generation : null;
}

/**
 * The subset of `categories` a caller EXPLICITLY spoke to.
 *
 * CONS-3 — this is the difference between a partial update and a wholesale
 * overwrite, and the reason a form EMAIL opt-in used to grant SMS and PUSH:
 * `recordConsent` normalises an absent specific away, `isAllowed` then falls
 * back to the `marketing` umbrella when a specific is absent, so a dropped
 * `marketing.sms: false` silently became ALLOW. An absent key must stay absent
 * all the way into `mergeConsentCategories`, where the STORED value governs.
 */
export function partialCategories(input: unknown): Partial<ConsentCategories> {
  const c = (input ?? {}) as Record<string, unknown>;
  const out: Partial<ConsentCategories> = {};
  if (typeof c.analytics === 'boolean') out.analytics = c.analytics;
  if (typeof c.marketing === 'boolean') out.marketing = c.marketing;
  for (const ch of MARKETING_CHANNELS) {
    const key = `marketing.${ch}` as const;
    const v = c[key];
    if (typeof v === 'boolean') out[key] = v;
  }
  for (const key of OPTIONAL_STRICT_CATEGORIES) {
    const v = c[key];
    if (typeof v === 'boolean') out[key] = v;
  }
  return out;
}

/**
 * Review F4 — the category shape a FULL marketing opt-out must write.
 *
 * This exists because moving the unsubscribe lanes off the wholesale
 * `recordConsent` onto `mergeConsentCategories` introduces a trap that the
 * wholesale write did not have. `isAllowed` resolves a channel as
 * `typeof specific === 'boolean' ? specific : umbrella`, so a merged
 * `{ marketing: false }` leaves a STORED `marketing.email: true` standing and
 * still answers ALLOW — a one-click unsubscribe that does not unsubscribe.
 * Replace-semantics hid that by dropping every specific; merge-semantics must
 * say it out loud.
 *
 * DERIVED from `MARKETING_CHANNELS`, never hand-listed: the whole reason CONS-3
 * existed is that an omitted channel reads as a grant, so a channel added later
 * must be covered automatically rather than by remembering this call site.
 */
export function fullMarketingOptOut(): Partial<ConsentCategories> {
  const out: Partial<ConsentCategories> = { marketing: false };
  for (const ch of MARKETING_CHANNELS) out[`marketing.${ch}`] = false;
  return out;
}

/** Sources that only ever write a channel's own value, never `marketing`. */
const CHANNEL_ONLY_SOURCE = /^(form-optin|sms:keyword|whatsapp:keyword):/;
/** Sources whose `marketing: false` is a full opt-out the person submitted. */
const FULL_OPT_OUT_SOURCE = /^(email-unsubscribe|preference-center):/;
/** Sources that turn `marketing` off without anyone answering it: a contact merge. */
const MERGE_SOURCE = /^crm-merge:/;

/**
 * Was the stored `marketing` value sent by someone? `normCategories` stores `false` when it
 * was not, so the value alone cannot tell a refusal from a default. A row says so itself
 * (`marketingAnswered`). For a row written before that field, its history decides where it can;
 * `undefined` means it cannot, and the caller must take neither reading (ADR 0905).
 *
 * The history is evidence because every product write since it began is a merge (CONS-3), and a
 * merge turns `marketing` off only when `false` was sent, except a contact merge.
 */
export function marketingAnswered(rec: ConsentRecord): boolean | undefined {
  if (typeof rec.marketingAnswered === 'boolean') return rec.marketingAnswered;
  if (rec.categories.marketing) return true; // the default is never `true`
  const states: readonly ConsentChange[] = rec.history?.length ? rec.history : [{ ...changeOf(rec), legacy: true }];
  const lastOn = states.findIndex((h) => h.categories.marketing);
  const off = lastOn < 0 ? states : states.slice(0, lastOn); // newest first
  if (off.some((h) => FULL_OPT_OUT_SOURCE.test(h.source))) return true;
  // The bound drops entries just above the pinned origin, so nothing can be read across that gap.
  const gapInside = (rec.historyDropped ?? 0) > 0 && (lastOn < 0 || lastOn === states.length - 1);
  if (gapInside) return undefined;
  const turnedOff = off[off.length - 1];
  if (lastOn >= 0) return turnedOff && !MERGE_SOURCE.test(turnedOff.source) ? true : undefined;
  return off.every((h) => !h.legacy && CHANNEL_ONLY_SOURCE.test(h.source)) ? false : undefined;
}

/**
 * Did the person refuse this channel? Its own answer decides; without one, a `marketing: false`
 * that was sent. `'unsettled'`: an old row whose `false` may be a default. It still denies the
 * channel on its own record, but nothing new is written from it.
 */
export function marketingRefusal(rec: ConsentRecord, channel: MarketingChannel): 'refused' | 'not-refused' | 'unsettled' {
  const own = rec.categories[`marketing.${channel}`];
  if (typeof own === 'boolean') return own ? 'not-refused' : 'refused';
  if (rec.categories.marketing) return 'not-refused';
  const answered = marketingAnswered(rec);
  return answered === undefined ? 'unsettled' : answered ? 'refused' : 'not-refused';
}

/**
 * GRADE-DATA 2026-07-17 (ADR 0394 keyword ladder) — CAS-merge a PARTIAL
 * category update into the subject's record so a STOP/START keyword can never
 * be silently overwritten by a racing consent write. ADR 0951 P2 also moved
 * replacement writes onto CAS and removed the retries-exhausted blind put.
 * Stays inside the ONE consent owner — callers never touch the store.
 *
 * CONS-3 — this is now the DEFAULT write path, not the WhatsApp special case.
 * `region` / `legalBasis` / `purposes` are additive: a caller that supplies one
 * updates it, a caller that does not keeps whatever the record already carried
 * (previously only the stored value survived, which made this unusable for the
 * public capture lane and is why that lane kept using the wholesale write).
 */
/** CAS attempts for a merge that revokes anything (backed off after the first five). */
export const MERGE_REVOKE_ATTEMPTS = 25;
interface ConsentMergeInput {
  tenantId: string;
  subjectKey: string;
  categories: Partial<ConsentCategories>;
  source: string;
  region?: string;
  legalBasis?: LegalBasis;
  purposes?: readonly string[];
}
export async function mergeConsentCategories(input: ConsentMergeInput): Promise<ConsentRecord> {
  return mergeConsent(input, (cur) => ({
    categories: input.categories,
    marketingAnswered: typeof input.categories.marketing === 'boolean' ? true : cur ? marketingAnswered(cur) : false,
  }));
}

/** The merge itself. `write` says what to store over the row as read, and runs again on every
 *  lost swap, so what it takes from that row is never stale. */
async function mergeConsent(
  input: ConsentMergeInput,
  write: (cur: ConsentRecord | null) => { categories: Partial<ConsentCategories>; marketingAnswered: boolean | undefined },
): Promise<ConsentRecord> {
  assertSubjectKey(input.subjectKey); // CONS-18 — the merge lane is a write path too
  assertWriteBounds(input); // ADR 0849 B3
  if (input.purposes !== undefined) await assertPurposesAtCapture(input.tenantId, input.purposes); // fail-closed only in strict mode
  await assertNotErased(input.tenantId, input.subjectKey); // D10 — the barrier, at entry
  let first: ConsentRecord | null = null;
  // A write that REVOKES anything must not be lost to contention: a STOP keyword
  // or an unsubscribe has no client retrying it, and a banner choice ("analytics
  // yes, recording no") carries its refusal beside a grant (ADR 0951 P2 review
  // #7: it used to get the grant budget, so the refusal was lost). Any write
  // that contains a `false` gets the longer, backed-off CAS budget. A grant in
  // it is still re-checked on every retry (`assertAffirmationStillCurrent`).
  // It never falls back to a blind put, which could carry a stale strict grant
  // over a newer refusal (ADR 0951 P2).
  const revokes = Object.values(input.categories).some((v) => v === false);
  const attempts = revokes ? MERGE_REVOKE_ATTEMPTS : 5;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt >= 5) await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 20 * (attempt - 4))));
    const cur = await records.get(`${input.tenantId}:${input.subjectKey}`);
    assertVisitorOnlyGrants(cur ?? null, input.categories, input.source); // ADR 0951 D1
    if (attempt === 0) first = cur;
    else assertAffirmationStillCurrent(first, cur, input.categories);
    // D10 — a null read on a retry is exactly the DSAR interleaving (CONS-25): re-check
    // the barrier before a swap that would RE-INSERT the record after its erasure.
    if (cur === null && attempt > 0) await assertNotErased(input.tenantId, input.subjectKey);
    const region = input.region ?? cur?.region;
    const legalBasis = input.legalBasis ?? cur?.legalBasis;
    const purposes = input.purposes ?? cur?.purposes;
    const { categories: sent, marketingAnswered: answered } = write(cur ?? null);
    // ADR 0849 D3 — the history rides the same CAS: a change and its receipt land together.
    const rec = withHistory(cur ?? null, withGrantGenerations(cur, {
      tenantId: input.tenantId,
      subjectKey: input.subjectKey,
      categories: normCategories({ ...(cur?.categories ?? {}), ...sent }),
      ...(answered === undefined ? {} : { marketingAnswered: answered }),
      source: input.source,
      ts: new Date().toISOString(),
      ...(region ? { region } : {}),
      ...(legalBasis ? { legalBasis } : {}),
      ...(purposes !== undefined ? { purposes: [...purposes] } : {}),
    }, input.categories));
    if (await records.compareAndSwap(cur ?? null, rec)) {
      if (await isErasureTombstoned(rec.tenantId, rec.subjectKey)) { // D10 post-swap re-check
        await records.delete(`${rec.tenantId}:${rec.subjectKey}`);
        await assertNotErased(rec.tenantId, rec.subjectKey);
      }
      try {
        await appendAudit(rec.tenantId, AUDIT_KIND_CONSENT_CHANGE, {
          subjectHash: hashSubjectKey(rec.tenantId, rec.subjectKey), categories: rec.categories, source: rec.source, // D11 — never the raw key
        });
      } catch { /* best-effort — audit-chain failure never breaks recording */ }
      await afterConsentWrite(cur ?? null, rec, input.categories as Record<string, unknown>); // ADR 0951 D4
      return rec;
    }
  }
  // ADR 0951 P2: never silently overwrite a concurrent consent decision after
  // the bounded retry budget. A conflict is explicit and safe to retry.
  throw consentWriteContended();
}

/**
 * CRM-5 — a CRM contact merge must never lose an opt-out.
 *
 * `consent:record` is keyed `${tenantId}:${subjectKey}` and CRM passes the
 * contactId as the subject key. A merge tombstones the source contact and
 * ABSORBS its email onto the survivor's identifier set, so after the merge the
 * survivor is reachable at an address whose owner may have opted out — while the
 * opt-out record still sits under the tombstoned contactId, which no enforcement
 * path ever consults again. That is a recorded revocation silently becoming a
 * send.
 *
 * The rule is MOST-RESTRICTIVE-WINS, per category, not latest-wins. A merge is a
 * bookkeeping operation performed by an operator; it is not evidence that anyone
 * changed their mind, so it must never UPGRADE a permission. Concretely: `false`
 * on either side ⇒ `false` on the survivor; a category only stays `true` when both
 * sides say `true` (or the survivor says `true` and the source never spoke to it).
 * A `marketing: false` that was sent speaks to every channel the source has no value for. One
 * that is only the stored default speaks to none and is not carried (`marketingAnswered`). On an
 * old row that cannot say which, it is carried as the umbrella only: it keeps denying the
 * channels the survivor never answered, and changes no channel the survivor did answer.
 *
 * `necessary` is exempt — it is `true` by definition (`isAllowed` short-circuits
 * on it), so folding it would be meaningless.
 *
 * The source row is deliberately LEFT IN PLACE. Deleting it was the first draft,
 * on the reasoning that a consent record under a tombstoned id is unreachable —
 * but a contact merge is REVERSIBLE (`unmergeContacts` restores the source as a
 * live contact), so deleting the source's record would have destroyed a
 * revocation that an unmerge then had no way to bring back. Fixing a lost opt-out
 * by losing a different opt-out is the shape this whole finding is about.
 *
 * The residual, stated rather than hidden: after an unmerge the survivor keeps the
 * restriction it absorbed even though it has shed the source's identifier. That is
 * over-restrictive, which is the safe direction for consent and is recoverable by
 * the subject re-opting in through a consent-bearing flow.
 *
 * Idempotent: re-running recomputes the same intersection, and nothing is deleted.
 */
export async function foldConsentOnMerge(tenantId: string, sourceKey: string, survivorKey: string): Promise<boolean> {
  if (!tenantId || !sourceKey || !survivorKey || sourceKey === survivorKey) return false;
  const source = await records.get(`${tenantId}:${sourceKey}`);
  if (!source) return false;

  const answered = marketingAnswered(source);
  const restrictive: Partial<ConsentCategories> = {};
  for (const category of CONSENT_CATEGORIES) {
    if (category === 'necessary') continue;
    if (category === 'marketing' && answered === false) continue;
    const sourceSays = source.categories[category];
    if (sourceSays === false) restrictive[category] = false;
  }
  // CORRECTED: this used to say an absent per-channel specific is never folded in as
  // `false`. An absent specific means "the umbrella governs", so when the source's umbrella
  // is `false` the source DID refuse that channel, and the survivor's own
  // `marketing.email: true` out-ranks a folded umbrella (`isAllowedBase` reads the specific
  // first). So the refusal is written per channel, when it is one (`marketingRefusal`).
  for (const ch of MARKETING_CHANNELS) if (marketingRefusal(source, ch) === 'refused') restrictive[`marketing.${ch}`] = false;
  if (Object.keys(restrictive).length === 0) return false;
  // Review F8 — a merge is an OPERATOR's bookkeeping act, not the subject
  // changing their mind, so it must not clear their erasure tombstone. It can
  // never GRANT (it only ever writes `false`), but the tombstone is the marker
  // `isAllowed`'s no-record branch denies on — erasing it means a later state
  // with no record falls back to the permissive policy default. Same reasoning
  // as MOST-RESTRICTIVE-WINS above: a bookkeeping operation may narrow a
  // permission, never widen one.
  try {
    await mergeConsent({
      tenantId, subjectKey: survivorKey, categories: restrictive,
      source: `crm-merge:${sourceKey}`,
    }, (cur) => {
      const categories = { ...restrictive };
      // Taking the survivor's umbrella yes away must not take a channel both of them said yes
      // to: that yes is written out. It grants nothing, the survivor's umbrella allowed it
      // already (never a strict channel, which no umbrella allows).
      if (restrictive.marketing === false && cur?.categories.marketing) {
        for (const ch of MARKETING_CHANNELS) {
          const key = `marketing.${ch}` as const;
          if (!STRICT_EXPLICIT_OPT_IN.has(key) && cur.categories[key] === undefined && source.categories[key] === true) categories[key] = true;
        }
      }
      const own = cur ? marketingAnswered(cur) : false;
      if (restrictive.marketing !== false) return { categories, marketingAnswered: own };
      // An unsettled `false` stays unsettled, unless the survivor said no itself.
      const survivorNo = own === true && cur?.categories.marketing === false;
      return { categories, marketingAnswered: answered === true || survivorNo ? true : undefined };
    });
  } catch (err) {
    // ADR 0657 D10 — the survivor is ERASED: the barrier refuses the write, the tombstone
    // stands (it already denies everything), and the merge is not an error.
    if ((err as { code?: string }).code === 'subject_erased') return false;
    throw err;
  }
  return true;
}

// Registered at module load, keyed, so a repeated boot overwrites the same slot.
onCrmRecordMerged('consent-crm-merge', async ({ tenantId, entity, sourceId, survivorId }) => {
  if (entity !== 'contact') return; // only contacts are consent subjects
  await foldConsentOnMerge(tenantId, sourceId, survivorId);
});

/**
 * CONS-9 — a BOUNDED per-tenant read.
 *
 * This was `records.list()` — a full-collection scan across EVERY tenant —
 * followed by an in-memory filter, on a compliance surface whose collection
 * grows with every visitor. The id shape is `${tenantId}:${subjectKey}`, so a
 * storage-level prefix scan is available and needs no secondary index and no
 * migration. The `r.tenantId === tenantId` filter is KEPT as a belt-and-braces
 * check: a tenant id is caller-influenced in places (`ws:`/`anon:` prefixes
 * contain `:`), so `ws:acme` must never be able to read `ws:acme-corp`'s rows
 * by prefix.
 */
export async function listConsent(tenantId: string): Promise<ConsentRecord[]> {
  if (!tenantId) return []; // fail-closed — never an ambiguous-tenant scan
  const rows = await records.listByPrefix(`${tenantId}:`);
  // ADR 0849 D3 — the ledger is a list, not a proof: history rides the subject lookup only.
  return rows
    .filter((r) => r.tenantId === tenantId)
    .map(({ history: _history, historyDropped: _dropped, ...row }) => row)
    .sort((a, b) => b.ts.localeCompare(a.ts));
}

export async function getPolicy(tenantId: string): Promise<ConsentPolicy | null> {
  return policies.get(tenantId);
}

export async function setPolicy(tenantId: string, input: { regulatedRegions?: string[]; defaultMode?: DefaultMode }): Promise<ConsentPolicy> {
  const existing = await policies.get(tenantId);
  const policy: ConsentPolicy = {
    tenantId,
    regulatedRegions: input.regulatedRegions ?? existing?.regulatedRegions ?? [],
    defaultMode: input.defaultMode ?? existing?.defaultMode ?? 'opt-in',
  };
  await policies.put(policy);
  return policy;
}

/**
 * Data-subject (GDPR) erasure over a subjectKey — deletes the consent record AND
 * fans out to every registered feature eraser (Analytics events, …) via the
 * subject-erasure seam, so the "delete" reaches ALL of the subject's data, not
 * just consent. Idempotent: erasing a subject with no consent record still purges
 * downstream data. Returns whether a consent record existed.
 *
 * CONS-G1 (docs/steward/UX_UPGRADE-consent.md) — and the OUTCOME of the fan-out. `eraseSubject`
 * has always returned `{ total, failed, keysResolved }` (its docblock describes the
 * shape in terms of "the caller's `failed > 0` reaction"), and this caller used to
 * discard it, so a partially-failed GDPR erasure was indistinguishable from a clean
 * one all the way up to a green toast. `failed > 0` means the subject's data is
 * still present in that many feature stores; the operator has to be able to see
 * that, because under Art. 5(2) they must be able to demonstrate the erasure.
 */
/** Pseudonymous subject reference for audit rows — TENANT-SALTED exactly
 *  like the subjectKeyHash pattern below (review F3: an unsalted hash split
 *  the subject's audit trail from its consent-change rows AND made identical
 *  keys linkable across tenants in the host-global stream). Never the raw key.
 *  Core-shrink S9: the implementation lives in `host/subjectKeyHash.ts` (core
 *  callers need it without consent); re-exported here for every existing importer. */
export { hashSubjectKey };

/** CONS-1 — the tombstone's row id component. FULL digest, not `hashSubjectKey`'s
 *  16-char audit-field truncation: this one is a lookup key, and a truncation
 *  collision would deny an unrelated subject (over-erasure of a permission is
 *  the one direction that is not obviously safe). */
export function tombstoneId(tenantId: string, subjectKey: string): string {
  return createHash('sha256').update(`${tenantId}:${subjectKey}`).digest('hex');
}

/** ADR 0655 D1 — the key FORMS a tombstone is written and read under. A DSAR names
 *  the subject as the operator typed it (`Erased@X.test`); every egress path folds
 *  addresses (trim + lowercase, the `crm/suppressionService` `normalizeEmail` rule —
 *  duplicated here rather than imported: crm depends on consent, not the reverse).
 *  Writing BOTH forms keeps the hash-only store (no key retained) while letting a
 *  folded lookup hit. Non-email subjects have one form. */
/** The forms a subject key is tombstoned (and looked up) under: the key itself, an email
 *  folded to lower-case, and — ADR 0657 D9 — a phone-shaped key folded to bare E.164
 *  (`+` + digits) so `+1 (555) 000-1111` and `+15550001111` are ONE tombstone. Write and
 *  read use the same function, so a fold added here binds both. */
export function tombstoneKeyForms(subjectKey: string): string[] {
  const forms = [subjectKey];
  if (subjectKey.includes('@')) {
    const folded = subjectKey.trim().toLowerCase();
    if (folded !== subjectKey) forms.push(folded);
  } else if (/^\+?[\d\s().-]{6,}$/.test(subjectKey.trim())) {
    const digits = subjectKey.replace(/\D/g, '');
    const folded = `+${digits}`;
    if (digits.length >= 6 && folded !== subjectKey) forms.push(folded);
  }
  return forms;
}

/** CONS-1 — record that this subject was erased, WITHOUT retaining their key. Get-then-put:
 *  an existing row keeps its original `erasedAt` (the durable prior-erasure evidence D6's
 *  repeat detection reads) and accumulates `dsarHashes`. */
export async function writeErasureTombstone(tenantId: string, subjectKey: string, dsarHash?: string): Promise<void> {
  const erasedAt = new Date().toISOString();
  for (const k of tombstoneKeyForms(subjectKey)) {
    const subjectHash = tombstoneId(tenantId, k);
    const existing = await tombstones.get(`${tenantId}:${subjectHash}`);
    const dsarHashes = new Set(existing?.dsarHashes ?? []);
    if (dsarHash) dsarHashes.add(dsarHash);
    await tombstones.put({
      tenantId, subjectHash, erasedAt: existing?.erasedAt ?? erasedAt,
      ...(dsarHashes.size ? { dsarHashes: [...dsarHashes] } : {}),
    });
  }
}

/** ADR 0657 D1 — the consent eraser's record delete (the fan-out reaches keys
 *  `deleteSubject` never saw). Returns whether a row existed. */
export async function deleteConsentRecordForErasure(tenantId: string, subjectKey: string): Promise<boolean> {
  return records.delete(`${tenantId}:${subjectKey}`);
}

/**
 * ADR 1170 P2 — the access-export mirror of `consentSubjectEraser`: the consent
 * record keyed EXACTLY by this subject key (the row the eraser deletes) and, when
 * one exists, the erasure tombstone the eraser writes for it, shown only as its
 * date (the tombstone holds hashes, never the key). The strict-grant generation
 * and revision ids are internal concurrency bookkeeping, not the person's
 * choices, so they are left out. Read only.
 */
export async function exportConsentSubject(tenantId: string, subjectKey: string): Promise<{ consentRecords?: unknown[]; consentErasure?: Array<{ erasedAt: string }> }> {
  if (!tenantId || !subjectKey) return {};
  const row = await records.get(`${tenantId}:${subjectKey}`);
  const rec = row && row.tenantId === tenantId
    ? (({ strictGrantGenerations: _g, strictConsentRevisions: _r, ...rest }) => rest)(row)
    : null;
  const tomb = await getErasureTombstone(tenantId, subjectKey);
  return {
    ...(rec ? { consentRecords: [rec] } : {}),
    ...(tomb ? { consentErasure: [{ erasedAt: tomb.erasedAt }] } : {}),
  };
}

/**
 * ADR 0657 D1 (CNWF-1 / CNWF-2) — the consent feature's OWN `SubjectEraser`: on every
 * key the DSAR fan-out visits, write the tombstone (carrying the current DSAR's group
 * id, so `readmitSubject` can reverse the whole group) and delete the consent record.
 * `rowsTouched` counts records deleted only (a tombstone write is not a row found).
 * Idempotent, never recurses into `eraseSubject`, reads no consent verdict. The full
 * rationale is in `erasure.ts`, which re-exports it.
 *
 * Defined and REGISTERED here, with the store (core-shrink W2d1): this module is
 * compiled into every build that can write a consent record or a tombstone (analytics'
 * consent gate imports it, and forms imports that gate), including a distribution that
 * leaves the consent FEATURE out. Registered only from `feature.ts`, the eraser was
 * absent there while its module was bundled, so every DSAR reported it `missing` and
 * failed. Erasure is a floor, so it follows the store, not the feature.
 */
export async function consentSubjectEraser(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  const req = currentErasureRequest();
  const dsarHash = tombstoneId(tenantId, req?.requestedKey ?? subjectKey);
  await writeErasureTombstone(tenantId, subjectKey, dsarHash);
  const deleted = await deleteConsentRecordForErasure(tenantId, subjectKey);
  return { rowsTouched: deleted ? 1 : 0 };
}

/** ADR 0849 D3 — the erasure status a subject lookup reports (any key form). */
export async function getErasureStatus(tenantId: string, subjectKey: string): Promise<{ erasedAt: string } | null> {
  if (!subjectKey) return null;
  return getErasureTombstone(tenantId, subjectKey);
}

/** The prior tombstone for a key (any form), or null. */
async function getErasureTombstone(tenantId: string, subjectKey: string): Promise<{ erasedAt: string } | null> {
  for (const k of tombstoneKeyForms(subjectKey)) {
    const row = await tombstones.get(`${tenantId}:${tombstoneId(tenantId, k)}`);
    if (row) return { erasedAt: row.erasedAt };
  }
  return null;
}

/**
 * ADR 0657 D7 — the ONE tombstone clearer. Reverses exactly what one DSAR wrote: every
 * tombstone in the tenant slice whose `subjectHash` is one of the key's forms OR whose
 * `dsarHashes` contains the key's group id — the resolved keys and any resolver
 * over-reach included. Clears tombstones ONLY: no consent is granted; the subject's next
 * affirmative opt-in re-grants. Audited on the tenant chain (the attestation in plaintext —
 * it IS the evidence) and as a governance decision (hashed subject, attestation hash).
 */
const READMIT_ATTESTATION_MIN_LENGTH = 20;
export async function readmitSubject(
  tenantId: string,
  subjectKey: string,
  attestation: string,
): Promise<{ readmitted: boolean; tombstonesCleared: number }> {
  assertSubjectKey(subjectKey);
  if (typeof attestation !== 'string' || attestation.trim().length < READMIT_ATTESTATION_MIN_LENGTH) {
    throw new OpenwopError('validation_error', `Field \`attestation\` must be at least ${READMIT_ATTESTATION_MIN_LENGTH} characters — the operator's statement that the subject asked to return.`, 400, { field: 'attestation' });
  }
  const ids = new Set(tombstoneKeyForms(subjectKey).map((k) => tombstoneId(tenantId, k)));
  let tombstonesCleared = 0;
  for (const row of await tombstones.listForTenantIndexed(tenantId)) {
    if (ids.has(row.subjectHash) || (row.dsarHashes ?? []).some((h) => ids.has(h))) {
      if (await tombstones.delete(`${row.tenantId}:${row.subjectHash}`)) tombstonesCleared += 1;
    }
  }
  const subjectHash = hashSubjectKey(tenantId, subjectKey);
  const attestationHash = createHash('sha256').update(attestation.trim()).digest('hex');
  try {
    await appendAudit(tenantId, 'consent.readmit', { subjectHash, tombstonesCleared, attestation: attestation.trim() });
  } catch (err) {
    log.warn('audit_chain_append_failed', { tenantId, kind: 'consent.readmit', error: String(err) });
  }
  await recordGovernanceDecision({
    tenantId, kind: 'retention', outcome: 'allow', subject: hashSubjectKey(tenantId, subjectKey),
    reason: 'readmit', detail: { tombstonesCleared, attestationHash },
  });
  log.info('consent_subject_readmitted', { tenantId, subjectKeyHash: subjectHash, tombstonesCleared });
  return { readmitted: tombstonesCleared > 0, tombstonesCleared };
}

/** ADR 0657 D10 — the tombstone is the write barrier: no consent write lands on an erased
 *  subject until an administrator re-admits them (the CONS-25 race: a public write that
 *  lost its CAS to a DSAR used to retry from a null read and RE-INSERT the record). */
export async function assertNotErased(tenantId: string, subjectKey: string): Promise<void> {
  if (await isErasureTombstoned(tenantId, subjectKey)) {
    throw new OpenwopError(
      'subject_erased',
      'This subject was erased at their request; consent cannot be written until an administrator re-admits them.',
      409, { subjectKeyHash: hashSubjectKey(tenantId, subjectKey) },
    );
  }
}

/** CONS-1 — has this subject been erased? ADR 0657 D2: consulted by `isAllowed` FIRST
 *  (before the toggle and before any record) and by every writer as the D10 barrier. */
export async function isErasureTombstoned(tenantId: string, subjectKey: string): Promise<boolean> {
  for (const k of tombstoneKeyForms(subjectKey)) {
    if ((await tombstones.get(`${tenantId}:${tombstoneId(tenantId, k)}`)) !== null) return true;
  }
  return false;
}

/** ADR 1328 D7 — stop a person's charges under a legal hold, and nothing else. Whatever the
 *  hold does meanwhile, this can never erase: it calls no eraser and writes no tombstone.
 *  With no hold it refuses and changes nothing; the caller then asks for the erasure itself. */
export async function stopSubjectCharges(tenantId: string, subjectKey: string, by: { actor: string }): Promise<HeldChargeOutcome> {
  const hold = await getRetentionHold(tenantId);
  if (!hold) {
    throw new OpenwopError('conflict', 'This workspace is not under legal hold, so nothing was done: no subscription was cancelled and nothing was deleted. To delete this person\'s data, send the erasure request.', 409, { reason: 'no_legal_hold' });
  }
  const charges = (await refuseErasureUnderHold(tenantId, subjectKey, hold, by)).charges ?? 'none';
  await recordGovernanceDecision({
    tenantId, kind: 'retention', outcome: 'allow', subject: hashSubjectKey(tenantId, subjectKey), principalId: by.actor,
    reason: 'charge_stop_under_legal_hold', detail: { holdReason: hold.reason, holdSince: hold.createdAt, charges },
  });
  return charges;
}

// HIGH-2 fold-in — the declared type used to NARROW `erasure` to five fields
// while the runtime object (the full `eraseSubject` result) rode the wire whole,
// so `foundNothing` reached the SPA untyped and unconsumed and the receipt
// rendered green over a zero-row fan-out. Declare what is actually returned.
export async function deleteSubject(
  tenantId: string,
  subjectKey: string,
  by: { actor: string } = { actor: 'unknown' },
): Promise<{ consentRecord: boolean; erasure: SubjectErasureResult }> {
  // CONS-4 / WF-CONS-1 — the LEGAL HOLD gate, asserted BEFORE anything mutates.
  // `eraseSubject` re-asserts it (the host seam defends itself for its other
  // caller), but doing it here first is what keeps a refused erasure from
  // leaving a tombstone behind for a subject who was not erased. The refusal is
  // recorded as a governance decision: an attempted erasure under hold is
  // exactly the kind of event Art. 5(2) accountability wants evidence of, and
  // this path used to write `outcome:'allow'` for a held tenant.
  const hold = await getRetentionHold(tenantId);
  if (hold) {
    // ADR 1328 D7 — nothing is erased, but the person stops being charged.
    const refusal = await refuseErasureUnderHold(tenantId, subjectKey, hold, by);
    await recordGovernanceDecision({
      tenantId,
      kind: 'retention',
      outcome: 'deny',
      subject: hashSubjectKey(tenantId, subjectKey),
      reason: 'erasure_refused_legal_hold',
      detail: { holdReason: hold.reason, holdSince: hold.createdAt, charges: refusal.charges },
    });
    throw refusal;
  }
  // CONS-1 — the tombstone is written BEFORE the record is destroyed, and its
  // failure ABORTS the erasure. Deliberately fail-closed in this direction: a
  // failed-and-reported erasure is retryable, whereas destroying the refusal and
  // then failing to record it is the unrecoverable state this fix exists to
  // prevent. (An erasure that never ran is not silently reported as done — the
  // throw reaches the route.)
  // ADR 0657 D6 — repeat detection reads the PRIOR tombstone (its `erasedAt` is the durable
  // evidence); the first receipt is never flipped by a repeat.
  const prior = await getErasureTombstone(tenantId, subjectKey);
  await writeErasureTombstone(tenantId, subjectKey, tombstoneId(tenantId, subjectKey)); // D7 — this DSAR's group id
  const consentRecord = await records.delete(`${tenantId}:${subjectKey}`);
  let erasure: SubjectErasureResult;
  try {
    erasure = await eraseSubject(tenantId, subjectKey, by);
  } catch (err) {
    if (err instanceof RetentionHoldError) {
      // CONS-29 — a hold placed mid-request: the tombstone and the record delete have
      // ALREADY happened; the one lane that mutates under a hold must leave evidence.
      await recordGovernanceDecision({
        tenantId, kind: 'retention', outcome: 'deny', subject: hashSubjectKey(tenantId, subjectKey),
        reason: 'erasure_refused_legal_hold_mid_request',
        detail: { holdReason: err.reason, holdSince: err.createdAt, charges: err.charges, mutated: { tombstone: true, consentRecord } },
      });
    }
    throw err;
  }
  // D10 belt — a write that slipped past the barrier before the tombstone landed.
  await records.delete(`${tenantId}:${subjectKey}`);
  const reason = erasure.failed > 0
    ? 'erasure_partial'
    : erasure.foundNothing
      ? (prior ? 'erasure_repeat_no_data_found' : 'erasure_no_data_found')
      : 'erasure_complete';
  await recordGovernanceDecision({
    tenantId,
    kind: 'retention',
    outcome: erasure.failed === 0 ? 'allow' : 'deny',
    subject: hashSubjectKey(tenantId, subjectKey),
    reason,
    detail: {
      // `erasureScope` — an `erasure_complete` here means complete WITHIN THIS
      // TENANT. The fan-out deliberately does not cross the tenant axis (see the
      // WF-TWIN-3 correction in `host/subjectErasure.ts:174-181` — widening it is
      // a caller-supplied-key destructive escalation), so a subject whose personal
      // data lives in their HOME workspace is untouched by an erasure run from a
      // shared one. Recorded so the durable decision says what it actually claims.
      erasureScope: 'this-tenant-only',
      total: erasure.total, failed: erasure.failed, keysResolved: erasure.keysResolved,
      resolverFailures: erasure.resolverFailures, failedFeatures: erasure.failedFeatures,
      rowsTouched: erasure.rowsTouched, reportingErasers: erasure.reportingErasers,
      // ADR 0586 D6 correction — erasers this BUILD does not contain (no module of
      // their feature is bundled, ADR 0366). Not failures; recorded so the audit
      // trail says what was skipped. Always empty on the default build.
      excludedErasers: erasure.excluded,
      consentRecord,
      ...(prior ? { repeat: true, priorErasedAt: prior.erasedAt } : {}),
    },
  });
  return { consentRecord, erasure };
}

/**
 * The ONE enforcement helper Analytics (0018) + Email (0019) call. `necessary` is
 * always allowed. When the `consent` toggle is OFF for the tenant → permissive (no
 * regime configured). Otherwise: latest record → policy default → FAIL-CLOSED
 * (deny) when the default mode is opt-in / unset.
 *
 * Per-channel asks (`marketing.<channel>`, ADR 0227) resolve on the record as:
 * the specific key when the record carries one (it governs) → else the
 * `marketing` umbrella → else (no record) the existing policy-default path.
 * Old records have no specifics, so the umbrella keeps governing them —
 * stored records are untouched by the vocabulary extension.
 */
/** ADR 0860 D2 — the request context of a PUBLIC VISITOR decision. `region: null`
 *  is "unknown", which is treated as regulated. */
export interface VisitorDecisionContext { region: VisitorRegion | null }

/** ADR 0860 D2 — the regime a visitor with no record falls to. The floor out-ranks
 *  the tenant's `defaultMode` (an explicit `opt-out` included) in a regulated or
 *  unknown region; elsewhere the tenant's choice stands, and no policy ⇒ opt-out. */
export function visitorDefaultRegime(policy: ConsentPolicy | null, region: VisitorRegion | null): { mode: DefaultMode; basis: string } {
  if (regionIsRegulated(region, policy?.regulatedRegions ?? [])) {
    return { mode: 'opt-in', basis: region ? 'visitor-default:regulated' : 'visitor-default:unknown' };
  }
  const mode = policy?.defaultMode ?? 'opt-out';
  return { mode, basis: `visitor-default:${mode}` };
}

/**
 * ADR 0905 D7 — `opts.topic` NARROWS a marketing decision by the subject's topic
 * opt-out (`topicOptOuts.ts`). Applied AFTER the decision below, on every path —
 * including the consent-toggle-off permissive return — and only ever turns an allow into
 * a deny: a topic can never widen consent.
 */
export async function isAllowed(tenantId: string, subjectKey: string, category: ConsentCategory, opts?: { visitor?: VisitorDecisionContext; topic?: { orgId: string; topicId: string }; client?: { orgId: string }; quietDenial?: true }): Promise<boolean> {
  const base = opts?.client && category === 'marketing.sms'
    ? await isAllowedForClient(tenantId, subjectKey, 'sms', opts.client.orgId)
    : await isAllowedBase(tenantId, subjectKey, category, opts);
  if (!base || !opts?.topic || category === 'necessary') return base;
  if (await isTopicOptedOut(tenantId, opts.topic.orgId, subjectKey, opts.topic.topicId)) {
    log.info('consent_denied', { tenantId, subjectKeyHash: hashSubjectKey(tenantId, subjectKey).slice(0, 16), category, basis: 'topic-opt-out' });
    return false;
  }
  return true;
}

/**
 * ADR 0955 Q7 — a client's marketing channel decision. Order: the erasure tombstone, a
 * workspace-level `false` (STOPALL or an explicit no), then the client's own grant. A
 * workspace-level `true` names no brand and NEVER permits a client on its own.
 */
async function isAllowedForClient(tenantId: string, subjectKey: string, channel: ClientConsentChannel, orgId: string): Promise<boolean> {
  if (!subjectKey || !orgId) return false;
  if (await isErasureTombstoned(tenantId, subjectKey)) return false;
  const rec = await getConsent(tenantId, subjectKey);
  if (rec?.categories[`marketing.${channel}`] === false) return false;
  const grant = await getClientChannelGrant(tenantId, orgId, subjectKey, channel);
  const allowed = grant?.granted === true;
  if (!allowed) log.info('consent_denied', { tenantId, subjectKeyHash: hashSubjectKey(tenantId, subjectKey).slice(0, 16), category: `marketing.${channel}`, basis: grant ? 'client-withdrawn' : 'client-no-grant' });
  return allowed;
}

/** ADR 0955 Q7 — record (or withdraw) a client's channel grant; refuses an erased subject. */
export async function recordClientChannelConsent(input: { tenantId: string; orgId: string; subjectKey: string; channel: ClientConsentChannel; granted: boolean; source: string }): Promise<void> {
  assertSubjectKey(input.subjectKey);
  await setClientChannelGrant(input, assertNotErased);
}

/** ADR 0905 — record the person's own yes to one sender at one address, as they say it (a fresh
 *  preference link, a form's opt-in box, a START). Refuses an erased address. */
export async function recordOwnYes(input: OwnYes): Promise<void> {
  await setOwnYes(input, assertNotErased);
}

/** `quietDenial` (ADR 1024, `CDP2WF-30`): the CALLER records denials itself, rolled up per
 *  window — for a hot ingest path where one durable audit row per refused event would let
 *  one busy SDK fill the shared, unpurged `audit_log`. The log line is still written. */
async function isAllowedBase(tenantId: string, subjectKey: string, category: ConsentCategory, opts?: { visitor?: VisitorDecisionContext; quietDenial?: true }): Promise<boolean> {
  if (category === 'necessary') return true;
  // ADR 0394 — strict explicit-opt-in categories (WhatsApp): ONLY a recorded
  // explicit `true` for the specific channel permits. No umbrella fallback, no
  // opt-out-default permission, no toggle-off permissive escape — Meta requires
  // explicit per-number opt-in regardless of the tenant's regional posture.
  const strict = STRICT_EXPLICIT_OPT_IN.has(category);
  let allowed: boolean;
  let basis: string;
  // ADR 0657 D2 — precedence: necessary → strict → TOMBSTONE (deny) → toggle-off (permit)
  // → record → policy default. A tombstone is a refusal that erasure wrote, not a feature
  // a tenant buys, so it out-ranks the toggle; and a record never out-ranks a tombstone
  // (a write cannot land on an erased subject — D10 — but a row that pre-dates the barrier
  // must not be the one thing that un-erases). An EMPTY key is never tombstoned (the
  // analytics beacon's `''`) and skips the point read. (The ADR 0394 strict-channel and
  // ADR 0227 umbrella notes that used to sit inline here are unchanged in substance —
  // only the tombstone moved to the front.)
  if (subjectKey && (await isErasureTombstoned(tenantId, subjectKey))) {
    allowed = false;
    basis = 'erased';
  } else {
    // ADR 0819 §1 opt-out — OFF here LOOSENS a restriction, so a paywalled read would fail OPEN on a lapsed plan.
    const assignment = await resolveToggle('consent', { tenantId });
    if (!strict && (!assignment || !assignment.enabled)) return true; // toggle off ⇒ permissive (honest opt-in)
    const rec = await getConsent(tenantId, subjectKey);
    const policy = rec || strict ? null : await getPolicy(tenantId);
    basis = rec ? 'record' : (policy?.defaultMode ?? 'unset');
    if (strict) {
      allowed = rec?.categories[category as MarketingChannelCategory | OptionalStrictCategory] === true;
    } else if (rec) {
      if (isMarketingChannelCategory(category)) {
        const specific = rec.categories[category];
        allowed = typeof specific === 'boolean' ? specific : rec.categories.marketing === true;
      } else {
        allowed = rec.categories[category] === true;
      }
    } else if (category === 'analytics' && opts?.visitor) {
      // ADR 0860 D2 — the ONLY reader of the visitor context: the no-record
      // fallback, analytics only. Tombstone, toggle and record precedence above
      // are untouched.
      const d = visitorDefaultRegime(policy, opts.visitor.region);
      allowed = d.mode === 'opt-out';
      basis = d.basis;
    } else {
      allowed = policy?.defaultMode === 'opt-out';
    }
  }
  if (!allowed) {
    // A compliance-relevant denial under an active regime — log it so the
    // gate's decisions are auditable (FEAT-2). GRADE-DATA 2026-07-17: since
    // ADR 0394 a subjectKey can be a raw E.164 phone number, so the log line
    // carries a stable HASH, never the key itself (the audit chain keeps the
    // real key under its own access control).
    log.info('consent_denied', {
      tenantId,
      subjectKeyHash: createHash('sha256').update(`${tenantId}:${subjectKey}`).digest('hex').slice(0, 16),
      category,
      basis,
    });
    // ADR 0268 / CDP-F — also route the denial into the unified decision log
    // (fire-and-forget; the helper is best-effort and never breaks the gate).
    //
    // WF-CONS-14 — this line used to pass `subject: subjectKey` RAW, three lines
    // below the sibling log call that hashes the same value under a comment
    // explaining exactly why. The PII-hashing fix landed on the log line and was
    // never carried to the DURABLE write — which is the higher-frequency path
    // (every denial, versus once per DSAR) and the one that cannot be cleaned
    // up: `recordGovernanceDecision` writes into the global `audit_log` table,
    // which has no tenant column, no eraser, no purger and is excluded from
    // ADR 0284 tenant teardown by `deleteAllTenantData`'s own docblock. A
    // subject could be fully erased and still have their phone number in every
    // denial row the gate ever wrote. `GovernanceDecision.subject` declares
    // itself "opaque subject id (non-PII)"; this now honours it.
    //
    // The population that flows in here is not hypothetical: bare E.164 numbers
    // (whatsappService -> isPermittedForPurpose), CRM contactIds (email,
    // journeys, audiences), and unauthenticated caller-supplied session/visitor
    // keys (the analytics beacon, public form submits, pixels/conversions).
    if (!opts?.quietDenial) {
      void recordGovernanceDecision({
        tenantId, kind: 'consent', outcome: 'deny', subject: hashSubjectKey(tenantId, subjectKey),
        reason: `category:${category}`, detail: { basis },
      });
    }
  }
  return allowed;
}

/** Test-only: clear all three stores (records, policies, erasure tombstones). */
export async function __resetConsentStore(): Promise<void> {
  await records.__clear();
  await policies.__clear();
  await tombstones.__clear();
}

// Core-shrink W2d1 — the consent eraser and its access-export mirror (ADR 1170 P2)
// register when the store loads, toggle- and feature-independent (see
// `consentSubjectEraser`). Idempotent: `erasure.ts` and `subjectData.ts` re-register.
registerSubjectEraser(consentSubjectEraser);
registerSubjectExporter(exportConsentSubject, { mirrors: ['consentSubjectEraser'] });

/** ADR 1227 P5 (PRV-7) — the workspace's consent records and policy, for the
 *  business export. Records are keyed `<tenantId>:<subjectKey>`, so a prefix read
 *  also matches a longer tenant id that shares the prefix: each row's tenant is
 *  re-checked. Erasure tombstones are left out: they record that a subject was
 *  erased, not workspace data. */
export async function exportConsentRecordsData(tenantId: string): Promise<FeatureDataSections> {
  const policy = await policies.get(tenantId);
  return {
    records: (await records.listByPrefix(`${tenantId}:`)).filter((r) => r.tenantId === tenantId),
    policy: policy && policy.tenantId === tenantId ? [policy] : [],
  };
}
