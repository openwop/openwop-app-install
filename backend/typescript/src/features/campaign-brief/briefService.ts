/**
 * Campaign Brief service (ADR 0156 Phase 2). Owns the `CampaignBrief` entity —
 * CRUD on `DurableCollection`, tenant + org keyed (CTI-1). A brief references a
 * brand / personas / KB collection by id; cross-org reference integrity is the
 * route layer's job (it loads each in the caller's org). `validate` computes the
 * enabled channel set that drives the orchestration fan-out (ADR 0158).
 *
 * @see docs/adr/0156-campaign-studio-personas-brief.md
 */

import { randomUUID } from 'node:crypto';
import { DurableCollection, hostExtStorage } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { cleanContent, cleanString, optionalCleanString } from '../../host/boundedStrings.js';
import { createLogger } from '../../observability/logger.js';
import { emitHostEvent } from '../../host/hostEventDispatcher.js';
import { deleteVocForBrief } from './vocService.js';
import { deleteAnglesForBrief } from './angleService.js';
import { deleteTargetingForBrief } from './targetingService.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';
import { sanitizeOffer } from './offer.js';
import {
  BUYER_STAGES, CAMPAIGN_CHANNELS, EMPTY_MESSAGING, defaultChannels,
  type BuyerStage, type BriefBudget, type BriefChannel, type BriefMessaging, type BriefUtm, type BriefValidationResult, type BriefVersion, type CampaignBrief, type BriefDraftFields,
  type CampaignChannel, type MessagingKernel,
} from './types.js';

const log = createLogger('campaign-brief');

// The constructor below spells its key inline: the teardown-reachability gate reads
// the constructor's key text for `.tenantId`. Keep the two formulas the same.
const briefKey = (b: CampaignBrief): string => `${b.tenantId}::${b.id}`;
const briefVersionKey = (v: BriefVersion): string => v.versionId;
const briefs = new DurableCollection<CampaignBrief>('campaign-brief:brief', (b) => `${b.tenantId}::${b.id}`);
declareCollection('campaign-brief:briefversion', { // ADR 1169 P2
  owner: 'campaign-brief', description: 'An immutable revision snapshot of a campaign brief with the acting user and time', tenantKey: 'id-prefix', pii: ['actor'], erasure: 'eraser', eraser: 'eraseCampaignBriefSubject', retention: { kind: 'permanent', reason: 'the newest 50 revisions per brief are kept; older ones and every revision of a deleted brief are deleted' }, references: [{ field: 'briefId', target: 'campaign-brief:brief', onDelete: 'cascade' }],
});
declareCollection('campaign-brief:brief', { // ADR 1169 P2
  owner: 'campaign-brief', description: 'A campaign brief of an org: name, objective, brand, persona ids, knowledge collection, competitors, product, channels, messaging, budget, UTM schema, status, kernel and the creating user', tenantKey: 'id-prefix', rowKey: { kind: 'tenant-id', separator: '::' }, pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseCampaignBriefSubject', retention: { kind: 'permanent', reason: 'kept until a user deletes the brief, which also deletes its revisions, evidence, angles and targeting packs' },
});
const briefVersions = new DurableCollection<BriefVersion>('campaign-brief:briefversion', (v) => v.versionId);

/** Census wave F — subject erasure keeps briefs and their version snapshots and
 *  tombstones the author (`createdBy`) and the snapshot's `actor`. Not an edit:
 *  no `version` bump and no new snapshot. */
export async function tombstoneBriefActors(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  return (await tombstoneSubjectFields(briefs, briefKey, tenantId, forms, ['createdBy'], { list: 'key-prefix' }))
    + (await tombstoneSubjectFields(briefVersions, briefVersionKey, tenantId, forms, ['actor'], { list: 'key-prefix' }));
}

/** Cap snapshots per brief (the CMS `MAX_VERSIONS` precedent). */
const MAX_BRIEF_VERSIONS = 50;

// ── Lifecycle bookkeeping (campaign gap plan §5B B1/B2; the ADR 0204 C1/C5
//    `recordCmsAction` precedent) ─────────────────────────────────────────────

/** Brief action → the `host.campaign.brief.*` lifecycle event it emits (vendor
 *  pattern per RFC 0086 §E — schema-legal, no RFC). Fans out through
 *  `emitHostEvent` (host/hostEventDispatcher, ADR 0208): signed webhooks + the
 *  event→workflow trigger bindings, so a campaign event can start a chain. */
const BRIEF_EVENT_FOR_ACTION: Record<string, string> = {
  created: 'host.campaign.brief.created',
  validated: 'host.campaign.brief.validated',
  confirmed: 'host.campaign.brief.confirmed',
  deleted: 'host.campaign.brief.deleted',
};

/**
 * Record a brief action: an audit row (`payload.tenantId` is REQUIRED — the
 * tenant-scoped governance read withholds rows without it, fail-closed) and,
 * when the action maps to a lifecycle event, a webhook fan-out through the ONE
 * delivery pipeline. Best-effort — bookkeeping never fails the write it
 * describes. Ids/status only — no brief content, kernel copy, or PII.
 */
function recordBriefAction(action: string, brief: CampaignBrief, actor: string, extra?: Record<string, unknown>): void {
  const at = new Date().toISOString();
  const base = { tenantId: brief.tenantId, orgId: brief.orgId, briefId: brief.id, status: brief.status, version: brief.version ?? 1, actor, at, ...extra };
  try {
    void hostExtStorage()
      .appendAudit({ timestamp: at, principalId: actor, action: `campaign.brief.${action}`, resource: brief.id, outcome: 'success', payload: base })
      .catch((err) => log.warn('brief audit append failed', { action, briefId: brief.id, error: err instanceof Error ? err.message : String(err) }));
  } catch { /* storage unwired (unit tests) */ }
  const eventType = BRIEF_EVENT_FOR_ACTION[action];
  if (eventType) {
    void emitHostEvent({ type: eventType, tenantId: brief.tenantId, payload: { ...base, name: brief.name } });
  }
}

/** ADR 1272 D3 — the audit row for a seeds apply: counts only, no content. */
export function recordBriefSeedsApplied(brief: CampaignBrief, actor: string, extra: { runId: string; personas: number; productSummary: boolean; competitors: number }): void {
  recordBriefAction('seeds-applied', brief, actor, { seeds: extra });
}

/** Snapshot a brief's current content as an immutable revision (dedup by
 *  `version` — a no-op when that revision is already captured). */
async function snapshotBrief(brief: CampaignBrief, actor: string): Promise<void> {
  try {
    const existing = await listBriefVersions(brief.tenantId, brief.id);
    const version = brief.version ?? 1;
    if (existing.some((v) => v.version === version)) return;
    const seq = existing.length === 0 ? 1 : Math.max(...existing.map((v) => v.seq)) + 1;
    await briefVersions.put({
      versionId: `${brief.tenantId}::${brief.id}::v${version}`,
      tenantId: brief.tenantId,
      orgId: brief.orgId,
      briefId: brief.id,
      version,
      snapshot: {
        name: brief.name, objective: brief.objective, brandId: brief.brandId, personaIds: [...brief.personaIds],
        kbCollectionId: brief.kbCollectionId, groundingPolicy: brief.groundingPolicy,
        ...(brief.competitors ? { competitors: [...brief.competitors] } : {}),
        productName: brief.productName, productDescription: brief.productDescription,
        industryVertical: brief.industryVertical, ...(brief.buyerStage ? { buyerStage: brief.buyerStage } : {}), channels: brief.channels.map((c) => ({ ...c, config: { ...c.config } })),
        messaging: { ...brief.messaging, proofPoints: [...brief.messaging.proofPoints] },
        ...(brief.budget ? { budget: { ...brief.budget, ...(brief.budget.perChannel ? { perChannel: { ...brief.budget.perChannel } } : {}) } } : {}),
        ...(brief.utm ? { utm: { ...brief.utm } } : {}),
        status: brief.status, kernel: brief.kernel,
      },
      actor,
      at: new Date().toISOString(),
      seq,
    });
    // Cap: drop the oldest beyond the limit.
    if (existing.length + 1 > MAX_BRIEF_VERSIONS) {
      const oldest = [...existing].sort((a, b) => a.seq - b.seq).slice(0, existing.length + 1 - MAX_BRIEF_VERSIONS);
      for (const v of oldest) await briefVersions.delete(v.versionId);
    }
  } catch (err) {
    log.warn('brief snapshot failed', { briefId: brief.id, error: err instanceof Error ? err.message : String(err) });
  }
}

/** List a brief's revision snapshots, newest-first. */
export async function listBriefVersions(tenantId: string, briefId: string): Promise<BriefVersion[]> {
  const all = await briefVersions.listByPrefix(`${tenantId}::${briefId}::`);
  return all.filter((v) => v.tenantId === tenantId && v.briefId === briefId).sort((a, b) => b.seq - a.seq);
}

const NAME_MAX = 160;
const TEXT_MAX = 2000;
const ITEM_MAX = 400;
const LIST_MAX = 50;

export interface BriefInput {
  name?: unknown;
  objective?: unknown;
  brandId?: unknown;
  personaIds?: unknown;
  kbCollectionId?: unknown;
  groundingPolicy?: unknown;
  competitors?: unknown;
  productName?: unknown;
  productDescription?: unknown;
  industryVertical?: unknown;
  /** CMP-02 — a buying stage; null or '' clears it. */
  buyerStage?: unknown;
  channels?: unknown;
  messaging?: unknown;
  budget?: unknown;
  utm?: unknown;
  /** CMP-05 (ADR 1273) — the offer; null clears it. */
  offer?: unknown;
  status?: unknown;
  /** ADR 1246 D7 — `null` clears the autosaved draft in the same write (the
   *  editor's explicit Save). Any other value is ignored here. */
  draft?: unknown;
}

/** Sanitize a spend plan (C8): finite ≥0 integers (minor units), known channels only. */
function sanitizeBudget(raw: unknown): BriefBudget | undefined {
  if (raw === null) return undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const minor = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  const out: BriefBudget = {};
  const total = minor(r.totalMinor);
  if (total !== undefined) out.totalMinor = total;
  // R2 CB-SP-3 — currency is display-only but downstream money renders key off
  // it, so only an ISO-4217-shaped code is stored (the old any-8-chars accepted
  // "DOLLARS" from agent/workflow writes; a malformed code is dropped, not the
  // budget).
  const currency = cleanString(r.currency, 8).toUpperCase();
  if (/^[A-Z]{3}$/.test(currency)) out.currency = currency;
  if (r.perChannel && typeof r.perChannel === 'object') {
    const per: BriefBudget['perChannel'] = {};
    for (const [k, v] of Object.entries(r.perChannel as Record<string, unknown>)) {
      const m = minor(v);
      if (m !== undefined && CHANNEL_SET.has(k)) per[k as CampaignChannel] = m;
    }
    if (Object.keys(per).length > 0) out.perChannel = per;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const UTM_MAX = 120;
/** Sanitize the UTM schema (C8): bounded values, url-safe-ish (no spaces kept as-is —
 *  callers URL-encode at stamp time). */
function sanitizeUtm(raw: unknown): BriefUtm | undefined {
  if (raw === null) return undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const out: BriefUtm = {};
  for (const k of ['source', 'medium', 'campaign', 'term', 'content'] as const) {
    // Kept whole or refused, never rewritten: this value goes on the outbound links and is the
    // attribution join key. `cleanString` turned a 40+ character name into a redaction marker.
    const field = `utm.${k}`;
    const v = cleanContent(r[k], UTM_MAX + 1, field);
    if (v.length > UTM_MAX) throw new OpenwopError('validation_error', `\`${field}\` can be at most ${UTM_MAX} characters.`, 400, { field, reason: 'too_long', max: UTM_MAX });
    if (v) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const idList = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.slice(0, LIST_MAX).map((v) => cleanString(v, NAME_MAX)).filter((v) => v.length > 0) : [];
const strList = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.slice(0, LIST_MAX).map((v) => cleanString(v, ITEM_MAX)).filter((v) => v.length > 0) : [];

const CHANNEL_SET = new Set<string>(CAMPAIGN_CHANNELS);

function sanitizeChannels(raw: unknown): BriefChannel[] {
  const base = defaultChannels();
  if (!Array.isArray(raw)) return base;
  const byType = new Map(base.map((c) => [c.type, c]));
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const type = cleanString(r.type, 40);
    if (!CHANNEL_SET.has(type)) continue;
    byType.set(type as CampaignChannel, {
      type: type as CampaignChannel,
      enabled: r.enabled === true,
      config: r.config && typeof r.config === 'object' ? (r.config as Record<string, unknown>) : {},
    });
  }
  return CAMPAIGN_CHANNELS.map((t) => byType.get(t)!);
}

/** CC-BRIEF-2: messaging prose is the author's own guidance, so it is capped at
 *  TEXT_MAX and an over-long value is a typed refusal naming the field. It used to
 *  be cut silently: `toneOverride` and `ctaStrategy` at NAME_MAX (160), which lost
 *  the end of a tone guardrail without notice. `toneOverride` also moves from the
 *  scrubbing label lane to the content lane, so a long run in it is never rewritten. */
function messagingProse(raw: unknown, field: 'primaryValueProp' | 'toneOverride' | 'ctaStrategy'): string {
  const v = String(raw ?? '').trim();
  if (v.length > TEXT_MAX) {
    throw new OpenwopError('validation_error', `messaging.${field} is ${v.length} characters; the limit is ${TEXT_MAX}.`, 400,
      { field: `messaging.${field}`, reason: 'too_long', max: TEXT_MAX, length: v.length });
  }
  return cleanContent(v, TEXT_MAX, field);
}

function sanitizeMessaging(raw: unknown): BriefMessaging {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_MESSAGING };
  const m = raw as Record<string, unknown>;
  return {
    primaryValueProp: messagingProse(m.primaryValueProp, 'primaryValueProp'),
    toneOverride: messagingProse(m.toneOverride, 'toneOverride'),
    proofPoints: strList(m.proofPoints),
    ctaStrategy: messagingProse(m.ctaStrategy, 'ctaStrategy'),
  };
}

const tenantKey = (tenantId: string, id: string): string => `${tenantId}::${id}`;

export async function listBriefs(tenantId: string, orgId?: string): Promise<CampaignBrief[]> {
  const all = await briefs.listByPrefix(`${tenantId}::`);
  return all.filter((b) => !orgId || b.orgId === orgId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** ADR 1020 (CB-KERNEL-1) — the kernel write is CLOSED-WORLD: a kernel reaches
 *  the brief only with non-empty headline, supporting statement, primary CTA and
 *  tone, at least one proof point, and bounded strings. Anything else is a typed
 *  422 and the stored brief is untouched (it used to persist `args.kernel as
 *  MessagingKernel` with no check). Returns the kernel rebuilt from known fields. */
export function cleanKernel(raw: unknown): MessagingKernel {
  const k = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const list = (v: unknown, max: number): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, max)) : []);
  const kernel: MessagingKernel = {
    headline: text(k.headline, KERNEL_TEXT_MAX),
    supportingStatement: text(k.supportingStatement, KERNEL_TEXT_MAX),
    proofPoints: list(k.proofPoints, KERNEL_TEXT_MAX).slice(0, 20),
    primaryCta: text(k.primaryCta, KERNEL_TEXT_MAX),
    secondaryCta: text(k.secondaryCta, KERNEL_TEXT_MAX),
    tone: text(k.tone, KERNEL_TEXT_MAX),
    channelTones: k.channelTones && typeof k.channelTones === 'object' && !Array.isArray(k.channelTones)
      ? Object.fromEntries(Object.entries(k.channelTones as Record<string, unknown>).filter(([, v]) => typeof v === 'string').map(([c, v]) => [c, (v as string).slice(0, KERNEL_TEXT_MAX)]))
      : {},
    sourceDocIds: list(k.sourceDocIds, NAME_MAX).slice(0, 50),
    generatedAt: typeof k.generatedAt === 'string' && k.generatedAt ? k.generatedAt : new Date().toISOString(),
  };
  // CMP-06 (ADR 1274) — objections, each a pair with both halves; an empty pair is dropped.
  if (Array.isArray(k.objections)) {
    const pairs = k.objections
      .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object' && !Array.isArray(o))
      .map((o) => ({ objection: text(o.objection, KERNEL_OBJECTION_MAX), response: text(o.response, KERNEL_TEXT_MAX) }))
      .filter((o) => o.objection && o.response)
      .slice(0, KERNEL_OBJECTIONS_MAX);
    if (pairs.length > 0) kernel.objections = pairs;
  }
  if (typeof k.editedBy === 'string' && k.editedBy.trim()) kernel.editedBy = k.editedBy.trim().slice(0, NAME_MAX);
  const missing = (['headline', 'supportingStatement', 'primaryCta', 'tone'] as const).filter((f) => !kernel[f]);
  if (missing.length > 0 || kernel.proofPoints.length === 0) {
    const all = [...missing, ...(kernel.proofPoints.length === 0 ? ['proofPoints' as const] : [])];
    throw new OpenwopError('validation_error', `A core message needs a headline, a supporting statement, a primary call to action, a tone and at least one proof point. Missing: ${all.map((f) => KERNEL_FIELD_LABEL[f]).join(', ')}.`, 422, { reason: 'kernel_invalid', missing: all });
  }
  return kernel;
}
const KERNEL_TEXT_MAX = 2000;
const KERNEL_OBJECTION_MAX = 300;
export const KERNEL_OBJECTIONS_MAX = 6;
const KERNEL_FIELD_LABEL = { headline: 'headline', supportingStatement: 'supporting statement', primaryCta: 'primary call to action', tone: 'tone', proofPoints: 'proof points' } as const;

/** ADR 1020 D8 — record that a generated kernel is waiting for approval in `runId`
 *  (bookkeeping only; the kernel is not written). A compare-and-swap; a lost race
 *  re-reads. Returns false when the brief is gone. */
export async function markKernelReview(tenantId: string, briefId: string, runId: string): Promise<boolean> {
  for (let attempt = 0; attempt < BRIEF_CAS_ATTEMPTS; attempt++) {
    const existing = await getBrief(tenantId, briefId);
    if (!existing) return false;
    if (existing.kernelReview?.runId === runId) return true;
    const next: CampaignBrief = { ...existing, kernelReview: { runId, requestedAt: new Date().toISOString() } };
    if (await briefs.compareAndSwap(existing, next)) return true;
  }
  return false;
}

/** ADR 1020 D8 — the one test for "a generated core message is waiting for
 *  approval": the brief's `kernelReview` marker AND its run still at the gate
 *  (`waiting-approval`, same tenant). The marker is bookkeeping. Nothing clears
 *  it when the run is rejected, fails or is cancelled (only an approval, through
 *  `setKernel`, or the next generation does), so a reader that trusts the marker
 *  alone reports a decision nothing waits on. CORRECTED (prod acceptance walk,
 *  2026-12-27): campaign progress did exactly that, and the Brief step stayed
 *  "Needs you" after the message was rejected. A run that cannot be read is no
 *  claim, as the brief GET route has always treated it. */
export async function pendingKernelRunOf(brief: CampaignBrief, runs: Pick<ReturnType<typeof hostExtStorage>, 'getRun'> = hostExtStorage()): Promise<string | undefined> {
  const runId = brief.kernelReview?.runId;
  if (!runId) return undefined;
  const run = await runs.getRun(runId).catch(() => null);
  return run && run.tenantId === brief.tenantId && run.status === 'waiting-approval' ? run.runId : undefined;
}

/** The brief as a progress reader should see it: `kernelReview` kept only while
 *  `pendingKernelRunOf` says its run still waits. Never written back. */
export async function withLiveKernelReview(brief: CampaignBrief, runs?: Pick<ReturnType<typeof hostExtStorage>, 'getRun'>): Promise<CampaignBrief> {
  if (!brief.kernelReview) return brief;
  if (await pendingKernelRunOf(brief, runs)) return brief;
  const { kernelReview: _dead, ...rest } = brief;
  return rest;
}

/** ADR 1020 D11 — bounded re-reads on a lost compare-and-swap before a typed 409. */
const BRIEF_CAS_ATTEMPTS = 5;

export async function getBrief(tenantId: string, briefId: string): Promise<CampaignBrief | null> {
  const b = await briefs.get(tenantKey(tenantId, briefId));
  return b && b.tenantId === tenantId ? b : null;
}

export async function createBrief(tenantId: string, orgId: string, createdBy: string, input: BriefInput): Promise<CampaignBrief> {
  const name = cleanString(input.name, NAME_MAX);
  if (!name) throw new OpenwopError('validation_error', 'A brief name is required.', 400, { field: 'name' });
  const offer = sanitizeOffer(input.offer);
  const now = new Date().toISOString();
  const brief: CampaignBrief = {
    id: randomUUID(),
    tenantId,
    orgId,
    name,
    objective: cleanString(input.objective, TEXT_MAX),
    brandId: optionalCleanString(input.brandId, NAME_MAX),
    personaIds: idList(input.personaIds),
    kbCollectionId: optionalCleanString(input.kbCollectionId, NAME_MAX),
    ...(parseGroundingPolicy(input.groundingPolicy) ? { groundingPolicy: parseGroundingPolicy(input.groundingPolicy)! } : {}),
    ...(parseCompetitors(input.competitors) ? { competitors: parseCompetitors(input.competitors)! } : {}),
    productName: cleanString(input.productName, NAME_MAX),
    productDescription: cleanString(input.productDescription, TEXT_MAX),
    industryVertical: cleanString(input.industryVertical, NAME_MAX),
    ...(parseBriefBuyerStage(input.buyerStage) ? { buyerStage: parseBriefBuyerStage(input.buyerStage)! } : {}),
    channels: sanitizeChannels(input.channels),
    messaging: sanitizeMessaging(input.messaging),
    ...(sanitizeBudget(input.budget) ? { budget: sanitizeBudget(input.budget) } : {}),
    ...(sanitizeUtm(input.utm) ? { utm: sanitizeUtm(input.utm) } : {}),
    ...(offer ? { offer } : {}),
    status: 'draft',
    kernelStale: false,
    version: 1,
    createdBy,
    createdAt: now,
    updatedAt: now,
  };
  await briefs.put(brief);
  recordBriefAction('created', brief, createdBy);
  return brief;
}

/** Patch a brief. Any content change to a brief that already has a kernel marks
 *  it stale (the kernel must be regenerated). */
/** Order-insensitive JSON for the protected-field diff (BRIEF-1): object keys are
 *  sorted recursively so a re-send with reordered keys (the request/`sanitize*`
 *  insertion order in `budget.perChannel`, the open `channel.config` records, and
 *  `messaging`) does NOT spuriously demote a confirmed brief. Arrays keep their
 *  order — a real reorder still counts as a change. Never misses a real change. */
function canonicalJson(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      return Object.keys(o).sort().reduce<Record<string, unknown>>((acc, k) => { acc[k] = norm(o[k]); return acc; }, {});
    }
    return x;
  };
  return JSON.stringify(norm(v));
}

/** The brief fields whose post-approval edit forces a new approval cycle
 *  (campaign gap plan §5B B4 — "protected-field re-approval"). */
/** ADR 0351 P2 — parse/validate the grounding policy; invalid values → 400
 *  (never silently coerced: a mistyped 'strict' must not run best-effort). */
function parseGroundingPolicy(v: unknown): 'off' | 'best-effort' | 'strict' | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === 'off' || v === 'best-effort' || v === 'strict') return v;
  throw new OpenwopError('validation_error', '`groundingPolicy` MUST be one of off | best-effort | strict.', 400, { field: 'groundingPolicy' });
}

/** ADR 0355 P5 — ≤10 bounded competitor names; junk dropped. */
function parseCompetitors(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 80)).slice(0, 10);
  return out.length > 0 ? out : undefined;
}

// Generation consumes the evidence policy and competitors as well as the copy
// inputs: changing either must invalidate kernels generated from the old context.
/** CMP-02 — a brief's buying stage: one of the closed set, else none. The route
 *  refuses an unknown value before this runs; here an unknown value reads as none. */
export function parseBriefBuyerStage(raw: unknown): BuyerStage | undefined {
  return typeof raw === 'string' && (BUYER_STAGES as readonly string[]).includes(raw) ? (raw as BuyerStage) : undefined;
}

const PROTECTED_CONTENT_FIELDS = ['name', 'objective', 'brandId', 'personaIds', 'kbCollectionId', 'groundingPolicy', 'competitors', 'productName', 'productDescription', 'industryVertical', 'buyerStage', 'channels', 'messaging', 'budget', 'offer'] as const;

type BriefConfirmedHandler = (brief: CampaignBrief, actor: string) => Promise<void>;
const briefConfirmedHandlers = new Map<string, BriefConfirmedHandler>();

/**
 * ADR 1154 D3 — called each time a brief is saved as confirmed. A registration,
 * because campaign-orchestration imports this feature and not the reverse. The
 * caller waits for it and sees its failure: confirming again repeats it safely.
 */
export function onBriefConfirmed(name: string, handler: BriefConfirmedHandler): void {
  briefConfirmedHandlers.set(name, handler);
}

export async function updateBrief(
  tenantId: string, briefId: string, input: BriefInput, actor = 'system',
  opts: { expectedVersion?: number } = {},
): Promise<CampaignBrief | null> {
  // ADR 1020 D11 (CS70WF-15) — a compare-and-swap, re-read on a lost race. The
  // plain get-then-put this replaces could drop a concurrent kernel promotion
  // (or be dropped by it) without either writer knowing.
  for (let attempt = 0; attempt < BRIEF_CAS_ATTEMPTS; attempt++) {
    const existing = await getBrief(tenantId, briefId);
    if (!existing) return null;
    // ADR 1272 D3 (review of #7232) — a caller that built its input from a brief it
    // read earlier names that version: checked on every re-read, so an edit that
    // lands between the caller's read and this write is refused, never overwritten.
    if (opts.expectedVersion !== undefined && (existing.version ?? 1) !== opts.expectedVersion) {
      throw new OpenwopError('conflict', 'The brief changed after these proposals were shown. Reload and apply again.', 409, { reason: 'brief_changed', briefId });
    }
    const out = await tryUpdateBrief(existing, input, actor);
    if (!out) continue;
    if (out.status === 'confirmed') for (const handler of briefConfirmedHandlers.values()) await handler(out, actor);
    return out;
  }
  throw new OpenwopError('conflict', 'The brief was changed by someone else at the same time. Try again.', 409, { reason: 'brief_write_conflict', briefId });
}

/** The brief's content after applying `input`: each present field cleaned by
 *  its own sanitizer, each absent one kept. One function for the update and the
 *  autosaved draft (ADR 1246 D7), so a draft holds exactly what Save would write. */
function applyBriefContent(existing: CampaignBrief, input: BriefInput): Required<Pick<CampaignBrief, 'name' | 'objective' | 'personaIds' | 'productName' | 'productDescription' | 'industryVertical' | 'channels' | 'messaging'>> & Partial<Pick<CampaignBrief, 'offer' | 'brandId' | 'kbCollectionId' | 'groundingPolicy' | 'competitors' | 'buyerStage' | 'budget' | 'utm'>> {
  return {
    name: input.name !== undefined ? cleanString(input.name, NAME_MAX) || existing.name : existing.name,
    objective: input.objective !== undefined ? cleanString(input.objective, TEXT_MAX) : existing.objective,
    brandId: input.brandId !== undefined ? optionalCleanString(input.brandId, NAME_MAX) : existing.brandId,
    personaIds: input.personaIds !== undefined ? idList(input.personaIds) : existing.personaIds,
    kbCollectionId: input.kbCollectionId !== undefined ? optionalCleanString(input.kbCollectionId, NAME_MAX) : existing.kbCollectionId,
    groundingPolicy: input.groundingPolicy !== undefined ? parseGroundingPolicy(input.groundingPolicy) : existing.groundingPolicy,
    competitors: input.competitors !== undefined ? parseCompetitors(input.competitors) : existing.competitors,
    productName: input.productName !== undefined ? cleanString(input.productName, NAME_MAX) : existing.productName,
    productDescription: input.productDescription !== undefined ? cleanString(input.productDescription, TEXT_MAX) : existing.productDescription,
    industryVertical: input.industryVertical !== undefined ? cleanString(input.industryVertical, NAME_MAX) : existing.industryVertical,
    buyerStage: input.buyerStage !== undefined ? parseBriefBuyerStage(input.buyerStage) : existing.buyerStage,
    channels: input.channels !== undefined ? sanitizeChannels(input.channels) : existing.channels,
    messaging: input.messaging !== undefined ? sanitizeMessaging(input.messaging) : existing.messaging,
    budget: input.budget !== undefined ? sanitizeBudget(input.budget) : existing.budget,
    utm: input.utm !== undefined ? sanitizeUtm(input.utm) : existing.utm,
    offer: input.offer !== undefined ? sanitizeOffer(input.offer) : existing.offer,
  };
}

/** One CAS attempt of `updateBrief`; `null` when another writer won the race. */
async function tryUpdateBrief(existing: CampaignBrief, input: BriefInput, actor: string): Promise<CampaignBrief | null> {
  const next: CampaignBrief = {
    ...existing,
    ...applyBriefContent(existing, input),
    status: input.status === 'confirmed' || input.status === 'validated' || input.status === 'draft' ? input.status : existing.status,
    updatedAt: new Date().toISOString(),
  };
  // ADR 1246 D7 — the editor's explicit Save clears its autosaved draft in the
  // same write, so a saved draft never lingers as a second copy.
  if (input.draft === null) delete next.draft;
  const contentChanged = PROTECTED_CONTENT_FIELDS.some(
    (f) => canonicalJson(existing[f] ?? null) !== canonicalJson(next[f] ?? null),
  );
  // Any content edit invalidates an existing kernel.
  if (existing.kernel && contentChanged) next.kernelStale = true;
  // Protected-field re-approval (B4): a content edit to a validated/confirmed
  // brief demotes it to draft — revalidation + a fresh kernel approval are then
  // structurally required by the orchestration gates. The demotion wins over a
  // status supplied in the same patch.
  let demoted = false;
  if (contentChanged && existing.status !== 'draft') {
    next.status = 'draft';
    demoted = true;
  }
  if (contentChanged) next.version = (existing.version ?? 1) + 1;
  if (!(await briefs.compareAndSwap(existing, next))) return null;
  // Pin the pre-edit revision AFTER the swap: a lost race retries, and must not
  // leave a snapshot of a revision that never got edited. If the snapshot itself
  // fails (it swallows its errors) the edit stands without its pinned revision —
  // the lesser loss, and the same posture the snapshot had before.
  if (contentChanged) await snapshotBrief(existing, actor);
  // Audit/event bookkeeping. A status RAISE to validated/confirmed fires
  // independently of the content branch (grade-code AUDIT-11): a draft set to
  // confirmed in the SAME patch as a content edit used to fall through to
  // 'updated' only — the confirmation audit row and `host.campaign.brief.confirmed`
  // event (and any workflow bound to it) silently vanished.
  const statusRaised = !demoted && next.status !== existing.status && (next.status === 'validated' || next.status === 'confirmed');
  if (demoted) {
    recordBriefAction('reapproval-required', next, actor, { editedFrom: existing.status });
  } else if (contentChanged) {
    recordBriefAction('updated', next, actor);
  }
  if (statusRaised) {
    recordBriefAction(next.status, next, actor);
    if (next.status === 'confirmed') await snapshotBrief(next, actor); // pin the approved revision
  }
  return next;
}

/** The content fields an autosaved draft carries (the brief's editable content). */
const DRAFT_FIELDS = [...PROTECTED_CONTENT_FIELDS, 'utm'] as const;

/**
 * ADR 1246 D7 — autosave writes a draft revision only. The draft sits beside the
 * brief: the brief's content, status, version, kernel, kernelStale and updatedAt
 * are copied from the stored row unchanged, so autosave can never demote a
 * confirmed brief, mark its approved core message stale, or pin a revision.
 * Applying the draft is the explicit `updateBrief` (with `draft: null`).
 */
export async function saveBriefDraft(tenantId: string, briefId: string, input: BriefInput): Promise<CampaignBrief | null> {
  for (let attempt = 0; attempt < BRIEF_CAS_ATTEMPTS; attempt++) {
    const existing = await getBrief(tenantId, briefId);
    if (!existing) return null;
    const content = applyBriefContent(existing, input);
    const fields: BriefDraftFields = {};
    // Every content field is held, a cleared one as null: laying the draft over
    // the brief must clear what the editor cleared, not keep the old value.
    for (const f of DRAFT_FIELDS) (fields as Record<string, unknown>)[f] = content[f] === undefined ? null : content[f];
    const next: CampaignBrief = { ...existing, draft: { fields, baseVersion: existing.version ?? 1, savedAt: new Date().toISOString() } };
    if (await briefs.compareAndSwap(existing, next)) return next;
  }
  throw new OpenwopError('conflict', 'The brief was changed by someone else at the same time. Try again.', 409, { reason: 'brief_write_conflict', briefId });
}

/** ADR 1246 D7 — drop the autosaved draft; the brief itself is untouched. */
export async function discardBriefDraft(tenantId: string, briefId: string): Promise<CampaignBrief | null> {
  for (let attempt = 0; attempt < BRIEF_CAS_ATTEMPTS; attempt++) {
    const existing = await getBrief(tenantId, briefId);
    if (!existing) return null;
    if (!existing.draft) return existing;
    const next: CampaignBrief = { ...existing };
    delete next.draft;
    if (await briefs.compareAndSwap(existing, next)) return next;
  }
  throw new OpenwopError('conflict', 'The brief was changed by someone else at the same time. Try again.', 409, { reason: 'brief_write_conflict', briefId });
}

/** Duplicate a brief as a fresh DRAFT (C8 "use as template"): copies the
 *  content fields, drops the kernel + status + version history. */
export async function duplicateBrief(tenantId: string, briefId: string, actor: string, name?: string): Promise<CampaignBrief | null> {
  const src = await getBrief(tenantId, briefId);
  if (!src) return null;
  const now = new Date().toISOString();
  const copy: CampaignBrief = {
    ...src,
    id: randomUUID(),
    name: cleanString(name, NAME_MAX) || `${src.name} (copy)`,
    status: 'draft',
    kernelStale: false,
    version: 1,
    createdBy: actor,
    createdAt: now,
    updatedAt: now,
  };
  delete copy.kernel;
  delete copy.kernelReview; // the source's pending kernel run is not the copy's
  delete copy.draft; // ADR 1246 D7 — an unsaved working copy is not template content
  await briefs.put(copy);
  recordBriefAction('created', copy, actor, { duplicatedFrom: src.id });
  return copy;
}

/**
 * ADR 1246 D8 / P7 — the brief of a follow-up campaign: a fresh DRAFT copy of
 * the parent's brief at a caller-chosen id. Unlike a template duplicate it keeps
 * the parent's approved core message (`kernel`): "the brief, audience and
 * winning message carry over". It is still a draft, so confirming it stays the
 * person's explicit act, as for any brief.
 *
 * Idempotent by id: a brief already at `id` is returned as `created: false`
 * (the caller decides whether that is the same follow-up). Written with
 * `putIfAbsent`, so two concurrent calls make one brief. Null when the parent
 * brief does not exist.
 */
export async function followUpBrief(
  tenantId: string, parentBriefId: string, actor: string, opts: { id: string; name?: string },
): Promise<{ brief: CampaignBrief; created: boolean } | null> {
  const existing = await getBrief(tenantId, opts.id);
  if (existing) return { brief: existing, created: false };
  const src = await getBrief(tenantId, parentBriefId);
  if (!src) return null;
  const now = new Date().toISOString();
  const copy: CampaignBrief = {
    ...src,
    id: opts.id,
    name: cleanString(opts.name, NAME_MAX) || `${src.name} (follow-up)`,
    status: 'draft',
    // ADR 1020 D8: the kernel carries over only as fresh as it was. A parent
    // edited (or whose cited doc changed) after approval keeps a stale kernel,
    // and the copy must not read it as approved for that content.
    kernelStale: src.kernelStale === true,
    version: 1,
    createdBy: actor,
    createdAt: now,
    updatedAt: now,
  };
  delete copy.kernelReview; // the parent's pending kernel run is not the copy's
  delete copy.draft; // ADR 1246 D7 — an unsaved working copy is not carried
  if (!(await briefs.putIfAbsent(copy))) {
    const winner = await getBrief(tenantId, opts.id);
    if (!winner) throw new OpenwopError('conflict', 'The follow-up brief changed while it was made. Try again.', 409, { reason: 'brief_write_conflict', briefId: opts.id });
    return { brief: winner, created: false };
  }
  recordBriefAction('created', copy, actor, { duplicatedFrom: src.id, followUp: true });
  return { brief: copy, created: true };
}

export async function deleteBrief(tenantId: string, briefId: string, actor = 'system'): Promise<boolean> {
  const existing = await getBrief(tenantId, briefId);
  if (!existing) return false;
  const deleted = await briefs.delete(tenantKey(tenantId, briefId));
  if (deleted) {
    recordBriefAction('deleted', existing, actor);
    // Revisions of a deleted brief are dead weight — drop them.
    for (const v of await listBriefVersions(tenantId, briefId)) await briefVersions.delete(v.versionId);
    // ADR 0403 — the brief's market-intel artifacts cascade with it (evidence
    // + angles are brief-scoped; the ORG-scoped hook bank deliberately survives).
    await deleteVocForBrief(tenantId, briefId);
    await deleteAnglesForBrief(tenantId, briefId);
    await deleteTargetingForBrief(tenantId, briefId);
  }
  return deleted;
}

/** Persist a generated kernel (called from the Phase-3 surface). Clears stale.
 *  R2 CB-SP-9 — persisting a kernel used to FORCE-promote `status:'validated'`
 *  unconditionally, so a brief failing its own validation (no persona, no value
 *  prop, zero channels) was promoted purely by model output — while the tool,
 *  pack, and prompt all advertise that generation never auto-approves. The
 *  promotion is now gated on the brief actually validating; an invalid brief
 *  keeps its status (the kernel still saves — it is reviewable content, and the
 *  approval gate + finalize remain the human acts). */
export async function setKernel(
  tenantId: string,
  briefId: string,
  kernel: MessagingKernel,
  actor = 'system',
  opts: { expectedVersion?: number; expectedPriorKernelAt?: string | null } = {},
): Promise<CampaignBrief | null> {
  // ADR 1020 D11 (CS70WF-15) — a compare-and-swap, and, from the workflow lane,
  // a precondition on the brief revision the kernel was generated FROM. An edit
  // made while the model was writing used to be stamped `kernelStale:false` on a
  // kernel built from the pre-edit content. A row written before versioning
  // reads as version 1, exactly as `updateBrief` counts it.
  for (let attempt = 0; attempt < BRIEF_CAS_ATTEMPTS; attempt++) {
    const existing = await getBrief(tenantId, briefId);
    if (!existing) return null;
    if (opts.expectedVersion !== undefined && (existing.version ?? 1) !== opts.expectedVersion) {
      throw new OpenwopError('conflict', 'The brief changed after this core message was generated (it was edited, or another core message was approved), so this one no longer matches it. Generate the core message again.', 409, { reason: 'brief_changed', briefId, expectedVersion: opts.expectedVersion, version: existing.version ?? 1 });
    }
    // ADR 1020 (grade-code M3) — and on the kernel it would REPLACE: two kernels
    // generated from the same revision cannot both be approved; the second one
    // refuses instead of silently replacing the first. Keyed on the stored
    // kernel's `generatedAt` (null = none), not the content revision, so the
    // brief's version history keeps meaning "a content edit".
    if (opts.expectedPriorKernelAt !== undefined && (existing.kernel?.generatedAt ?? null) !== opts.expectedPriorKernelAt) {
      throw new OpenwopError('conflict', 'The brief changed after this core message was generated (it was edited, or another core message was approved), so this one no longer matches it. Generate the core message again.', 409, { reason: 'brief_changed', briefId });
    }
    const validates = validateBrief(existing).valid;
    const next: CampaignBrief = { ...existing, kernel: cleanKernel(kernel), kernelStale: false, ...(validates ? { status: 'validated' as const } : {}), updatedAt: new Date().toISOString() };
    delete next.kernelReview;
    if (!(await briefs.compareAndSwap(existing, next))) continue;
    recordBriefAction(validates ? 'validated' : 'kernel_saved', next, actor, { kernelGeneratedAt: kernel.generatedAt });
    return next;
  }
  throw new OpenwopError('conflict', 'The brief was changed by someone else at the same time. Try again.', 409, { reason: 'brief_write_conflict', briefId });
}

/** Validate brief completeness + compute the enabled channel set. Pure. */
export function validateBrief(brief: CampaignBrief): BriefValidationResult {
  const issues: BriefValidationResult['issues'] = [];
  if (!brief.name.trim()) issues.push({ field: 'name', message: 'A campaign name is required.' });
  if (!brief.productName.trim()) issues.push({ field: 'productName', message: 'A product is required.' });
  if (brief.personaIds.length === 0) issues.push({ field: 'personaIds', message: 'At least one persona is required.' });
  if (!brief.messaging.primaryValueProp.trim()) issues.push({ field: 'messaging.primaryValueProp', message: 'A primary value proposition is required.' });
  const enabledChannels: CampaignChannel[] = brief.channels.filter((c) => c.enabled).map((c) => c.type);
  if (enabledChannels.length === 0) issues.push({ field: 'channels', message: 'Enable at least one channel.' });
  // CMP-02 — claims and their sources. A knowledge collection is the only approved
  // source a brief has. Strict mode promises that every claim is checked against
  // one, so strict with none bound cannot be kept and stops the brief here (the
  // generators would refuse later with `grounding_insufficient`). In the other
  // modes the brief's own claims going unchecked is said, not stopped.
  const warnings: BriefValidationResult['issues'] = [];
  const hasSource = typeof brief.kbCollectionId === 'string' && brief.kbCollectionId.trim() !== '';
  if (!hasSource) {
    const claims = brief.messaging.proofPoints.filter((p) => p.trim() !== '').length;
    if (brief.groundingPolicy === 'strict') {
      issues.push({ field: 'kbCollectionId', message: 'Strict evidence mode needs a knowledge collection: without one no claim can be checked against a source.' });
    } else {
      if (claims > 0) warnings.push({ field: 'messaging.proofPoints', message: `${claims === 1 ? '1 proof point has' : `${claims} proof points have`} no knowledge collection to be checked against, so generated copy can repeat ${claims === 1 ? 'it' : 'them'} unverified.` });
      else if (brief.messaging.primaryValueProp.trim()) warnings.push({ field: 'kbCollectionId', message: 'No knowledge collection is chosen, so the value proposition and any generated claim have no approved source.' });
    }
  }
  return { valid: issues.length === 0, issues, enabledChannels, ...(warnings.length > 0 ? { warnings } : {}) };
}

/** Test-only: drop every brief. */
export async function __clearBriefs(): Promise<void> {
  await briefs.__clear();
}

/**
 * ADR 0351 Phase 3 — a KB source document changed: flag every brief in the
 * tenant whose GENERATED kernel cites it (`kernel.sourceDocIds`), so the UI's
 * existing kernelStale affordance ("regenerate") surfaces the drift. Returns
 * the affected briefs (the caller emits notifications — service stays
 * notification-free). Idempotent: already-stale briefs are skipped.
 */
export async function markKernelsStaleForDoc(tenantId: string, documentId: string): Promise<CampaignBrief[]> {
  const affected: CampaignBrief[] = [];
  // Tenant-scoped prefix scan (KB-CODE-7) — brief keys are `${tenantId}::${id}`,
  // so this reads ONE tenant's rows, not the whole table. The tenant filter
  // stays as a defensive invariant.
  const all = (await briefs.listByPrefix(`${tenantId}::`)).filter((b) => b.tenantId === tenantId);
  for (const b of all) {
    if (!b.kernel || b.kernelStale) continue;
    if (!Array.isArray(b.kernel.sourceDocIds) || !b.kernel.sourceDocIds.includes(documentId)) continue;
    const next: CampaignBrief = { ...b, kernelStale: true, updatedAt: new Date().toISOString() };
    await briefs.put(next);
    affected.push(next);
  }
  return affected;
}

/** ADR 1170 P2 — the rows `eraseCampaignBriefSubject` re-attributes, for the access export. */
export async function listBriefsAuthoredBy(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await briefs.listByPrefix(`${tenantId}::`)).filter((r) => forms.has(r.createdBy));
}

/** ADR 1170 P2 — the rows `eraseCampaignBriefSubject` re-attributes, for the access export. */
export async function listBriefVersionsAuthoredBy(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await briefVersions.list()).filter((r) => r.tenantId === tenantId).filter((r) => forms.has(r.actor));
}
