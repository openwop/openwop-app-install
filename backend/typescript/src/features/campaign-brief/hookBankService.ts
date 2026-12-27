/**
 * Hook-bank service (ADR 0403 Phase 2) — the ORG-scoped, brief-independent
 * library of hook lines. Hooks are emitted as `candidate` when angles are
 * persisted (a PROJECTION of the angle's own hookVariants — the angle stays
 * the durable truth) and promoted `candidate → tested → retired` by a HUMAN
 * through the promote route ONLY. Promotion is deliberately NOT a surface op:
 * a model able to promote its own hooks would self-certify content that the
 * `assembleContext` projection then feeds back into channel generation as
 * attested (architect ruling (e)).
 *
 * Idempotency: hook ids are DETERMINISTIC — sha256(tenant, org, normalized
 * text) — so a retried/replayed emission heals instead of duplicating, and a
 * re-emission never demotes an already-tested hook back to candidate.
 *
 * Store: `campaign-brief:hook`, `tenant::org::id` keyed (org-scoped: the bank
 * survives brief deletion by design — tested hooks outlive campaigns).
 *
 * @see docs/adr/0403-market-intel-pipeline.md
 */

import { createHash } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { labelsShape, type ChannelLabels } from './channelLabels.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { cleanContent, cleanString, optionalCleanString } from '../../host/boundedStrings.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { findCredentialShape } from '../../host/redactSecrets.js';
import { findNearDuplicates } from '../../host/contentRules/similarity.js';
import { stripSourceMarkers } from '../../host/contentRules/sourceMarkers.js';
import type { HookVariant } from './angleService.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';

export const HOOK_STATUSES = ['candidate', 'tested', 'rejected', 'retired'] as const;
export type HookStatus = (typeof HOOK_STATUSES)[number];

/** ADR-1347 D1 — why a person rejected a line. Closed. */
export const REJECT_REASONS = ['off_brand', 'unsupported_claim', 'sounds_generic', 'wrong_audience', 'too_similar', 'legal_risk', 'other'] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

/** The enforced promotion lattice — anything else is a typed 422. `rejected` is entered
 *  and left only through `recordHookVerdict` (ADR-1347 D1), never by a promotion. */
const HOOK_TRANSITIONS: Readonly<Record<HookStatus, readonly HookStatus[]>> = {
  candidate: ['tested', 'retired'],
  tested: ['retired'],
  rejected: [],
  retired: [],
};

export interface Hook {
  id: string;
  tenantId: string;
  orgId: string;
  text: string;
  format: string;
  /** The angle whose variant first emitted this hook (advisory back-pointer). */
  angleId?: string;
  /** ADR 1270 — the brief whose copy bank first emitted this line (advisory
   *  back-pointer; a copy-bank line has no angle). */
  briefId?: string;
  status: HookStatus;
  /** ADR-1347 — the rejected item held a credential-shaped token: `text` is
   *  `TEXT_WITHHELD`, and only `id` (a hash of the real text) says which item it was. */
  textWithheld?: true;
  /** Advisory pointer at a campaign-intel performance artifact — an opaque
   *  bounded string, never validated cross-feature (architect ruling). */
  metricRef?: string;
  /** ADR-1347 D1 — set while the line is `rejected`. */
  verdict?: { reasonCode: RejectReason; note?: string; decidedAt: string };
  /** Who rejected it. Beside `verdict`, not inside it, so subject erasure (which
   *  re-attributes top-level fields) reaches it. */
  decidedBy?: string;
  /** Never cleared: a draft written before this moment cannot publish the line, even
   *  after someone reconsiders it. */
  lastRejectedAt?: string;
  /** ADR 1347 D4 — what the draft this line came from was written for (a persona, a
   *  buyer stage, a pain, a tone). Set when a reviewed draft line is written to the bank. */
  labels?: ChannelLabels;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// MI-4 (grade pass): a quote-derived hook line can carry a real person's
// name — declare it to the ADR 0381 classification seam like the VOC quote.
declarePiiFields('campaign-brief.hook', ['text']);
// ADR-1347 — a reviewer's note is free text too. Not masked by name everywhere: `note` is a common field.
declarePiiFields('campaign-brief.hook', ['note'], { maskGloballyByFieldName: false });

// The constructor below spells its key inline: the teardown-reachability gate reads
// the constructor's key text for `.tenantId`. Keep the two formulas the same.
const hookKey = (h: Hook): string => `${h.tenantId}::${h.orgId}::${h.id}`;
const hooks = new DurableCollection<Hook>('campaign-brief:hook', (h) => `${h.tenantId}::${h.orgId}::${h.id}`);
declareCollection('campaign-brief:hook', { // ADR 1169 P2
  owner: 'campaign-brief', description: 'An org hook bank entry: hook text, format, optional source angle or brief, status, metric ref, a reviewer\'s rejection with its reason and note, the persona, stage, pain and tone its draft was written for, and the creating and rejecting users', tenantKey: 'id-prefix', pii: ['createdBy', 'decidedBy'], erasure: 'eraser', eraser: 'eraseCampaignBriefSubject', retention: { kind: 'permanent', reason: 'never deleted; a hook is retired by status and survives the deletion of its brief and angle' }, references: [{ field: 'angleId', target: 'campaign-brief:ad-angle', onDelete: 'keep' }, { field: 'briefId', target: 'campaign-brief:brief', onDelete: 'keep' }],
});

/** Census wave F — subject erasure keeps the hook and tombstones its author and its rejecter. */
export async function tombstoneHookActors(tenantId: string, forms: ReadonlySet<string>): Promise<number> {
  return tombstoneSubjectFields(hooks, hookKey, tenantId, forms, ['createdBy', 'decidedBy'], { list: 'key-prefix' });
}

const TEXT_MAX = 300;
const FORMAT_MAX = 60;
const METRIC_REF_MAX = 200;
const LIST_DEFAULT_LIMIT = 200;

export const HOOK_LIMITS = { textMax: TEXT_MAX, formatMax: FORMAT_MAX, metricRefMax: METRIC_REF_MAX } as const;

const normText = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Deterministic id: same org + same (normalized) line = the SAME bank entry,
 *  whichever angle re-emits it. */
export function deterministicHookId(tenantId: string, orgId: string, text: string): string {
  return `hk-${createHash('sha256').update(`${tenantId}::${orgId}::${normText(text)}`, 'utf8').digest('hex').slice(0, 32)}`;
}

export interface HookEmissionResult {
  /** Hooks newly added to the bank by this emission. */
  emitted: Hook[];
  /** Hook ids that already existed (kept verbatim — never demoted). */
  skippedExisting: string[];
  /** ADR-1347 D3 — lines a person rejected for this client, or near one: not added. */
  skippedRejected: string[];
  /** Per-variant emission errors (isolated — one bad row never aborts the rest). */
  errors: Array<{ text: string; message: string }>;
}

/** Emit an angle's hook variants into the org bank as `candidate` hooks.
 *  Idempotent + non-destructive: an existing id is left untouched. */
export async function emitCandidateHooks(
  tenantId: string,
  orgId: string,
  angleId: string,
  variants: readonly HookVariant[],
  createdBy: string,
): Promise<HookEmissionResult> {
  return emitCandidates(tenantId, orgId, { angleId }, variants, createdBy);
}

/** ADR 1270 — the three copy-bank formats, and the longest line each may be.
 *  A line over its limit is refused, never cut: a cut headline is a different line. */
export const COPY_BANK_FORMATS = ['headline', 'subhead', 'cta'] as const;
export type CopyBankFormat = (typeof COPY_BANK_FORMATS)[number];
export const COPY_BANK_MAX_CHARS: Readonly<Record<CopyBankFormat, number>> = { headline: 90, subhead: 160, cta: 40 };
/** The most lines one copy-bank write may carry (50 per format, three formats). */
export const COPY_BANK_MAX_LINES = 150;

export interface CopyBankLineInput { text: unknown; format: unknown }

export interface CopyBankEmissionResult extends HookEmissionResult {
  /** The lines that were already in the bank, with the format this write asked for. */
  alreadyInBank: Array<{ id: string; text: string; format: string }>;
  /** Lines refused before the bank (unknown format, too long, credential-shaped). */
  refused: Array<{ index: number; format: string; reason: 'format' | 'too_long' | 'empty' | 'refused' | 'rejected' }>;
}

/** ADR 1270 D3 — a brief's copy-bank lines into the org bank as `candidate` hooks.
 *  Closed-world: the format is one of COPY_BANK_FORMATS and the text fits that
 *  format's limit, or the line is refused by index. Same idempotency as an angle's
 *  hooks: a line already in the bank (any format, any status) is reported, never
 *  re-added or demoted. */
export async function emitCopyBankLines(
  tenantId: string,
  orgId: string,
  briefId: string,
  lines: readonly CopyBankLineInput[],
  createdBy: string,
): Promise<CopyBankEmissionResult> {
  if (lines.length > COPY_BANK_MAX_LINES) {
    throw new OpenwopError('validation_error', `A copy-bank write carries at most ${COPY_BANK_MAX_LINES} lines.`, 422, { field: 'lines' });
  }
  const refused: CopyBankEmissionResult['refused'] = [];
  const accepted: HookVariant[] = [];
  const indexOf = new Map<HookVariant, number>();
  lines.forEach((l, index) => {
    const format = typeof l?.format === 'string' ? l.format : '';
    if (!(COPY_BANK_FORMATS as readonly string[]).includes(format)) { refused.push({ index, format: format.slice(0, FORMAT_MAX), reason: 'format' }); return; }
    const text = typeof l.text === 'string' ? l.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) { refused.push({ index, format, reason: 'empty' }); return; }
    if (text.length > COPY_BANK_MAX_CHARS[format as CopyBankFormat]) { refused.push({ index, format, reason: 'too_long' }); return; }
    const line: HookVariant = { text, format };
    indexOf.set(line, index);
    accepted.push(line);
  });
  const alreadyInBank: CopyBankEmissionResult['alreadyInBank'] = [];
  const out = await emitCandidates(tenantId, orgId, { briefId }, accepted, createdBy, {
    onExisting: (id, v) => alreadyInBank.push({ id, text: v.text, format: v.format }),
    onRejected: (v) => refused.push({ index: indexOf.get(v) ?? -1, format: v.format, reason: 'rejected' }),
  });
  return { ...out, alreadyInBank, refused };
}

async function emitCandidates(
  tenantId: string,
  orgId: string,
  origin: { angleId: string } | { briefId: string },
  variants: readonly HookVariant[],
  createdBy: string,
  on: { onExisting?: (id: string, variant: HookVariant) => void; onRejected?: (variant: HookVariant) => void } = {},
): Promise<HookEmissionResult> {
  const out: HookEmissionResult = { emitted: [], skippedExisting: [], skippedRejected: [], errors: [] };
  const now = new Date().toISOString();
  const rejected = variants.length > 0 ? (await listAllHooks(tenantId, orgId)).filter((h) => h.status === 'rejected') : [];
  for (const v of variants) {
    let text: string;
    try {
      text = cleanContent(v.text, TEXT_MAX, 'text');
    } catch (err) {
      // A credential-shaped hook is refused per variant (never rewritten), and the
      // rest of the batch still lands. The message never echoes the token.
      out.errors.push({ text: '(refused)', message: err instanceof Error ? err.message : 'refused' });
      continue;
    }
    if (!text) continue;
    const id = deterministicHookId(tenantId, orgId, text);
    try {
      if (rejected.some((h) => h.id === id || (!h.textWithheld && findNearDuplicates([text, h.text]).length > 0))) { out.skippedRejected.push(text); on.onRejected?.(v); continue; }
      const existing = await hooks.get(`${tenantId}::${orgId}::${id}`);
      if (existing) { out.skippedExisting.push(id); on.onExisting?.(id, v); continue; }
      const hook: Hook = {
        id, tenantId, orgId, text,
        format: cleanString(v.format, FORMAT_MAX) || 'unspecified',
        ...origin, status: 'candidate', createdBy, createdAt: now, updatedAt: now,
      };
      // Insert only: a verdict recorded since the read above must not be overwritten.
      if (!(await hooks.putIfAbsent(hook))) { out.skippedExisting.push(id); on.onExisting?.(id, v); continue; }
      out.emitted.push(hook);
    } catch (err) {
      out.errors.push({ text: text.slice(0, 80), message: err instanceof Error ? err.message : 'emission failed' });
    }
  }
  return out;
}

export async function listHooks(tenantId: string, orgId: string, filter?: { status?: HookStatus; limit?: number }): Promise<Hook[]> {
  const all = await hooks.listByPrefix(`${tenantId}::${orgId}::`);
  const limit = filter?.limit && filter.limit > 0 ? Math.min(filter.limit, LIST_DEFAULT_LIMIT) : LIST_DEFAULT_LIMIT;
  return all
    .filter((h) => h.tenantId === tenantId && (!filter?.status || h.status === filter.status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
}

/** ADR 0820 §7 — every hook of one org, UNCAPPED (the read-only data export;
 *  `listHooks` caps at ${LIST_DEFAULT_LIMIT} for the UI and would truncate it). */
export async function listAllHooks(tenantId: string, orgId: string): Promise<Hook[]> {
  return (await hooks.listByPrefix(`${tenantId}::${orgId}::`))
    .filter((h) => h.tenantId === tenantId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getHook(tenantId: string, orgId: string, hookId: string): Promise<Hook | null> {
  const h = await hooks.get(`${tenantId}::${orgId}::${hookId}`);
  return h && h.tenantId === tenantId ? h : null;
}

/** The HUMAN promotion write (route-only). Enforces the transition lattice;
 *  `metricRef` is optional, advisory, bounded. */
export async function promoteHook(
  tenantId: string,
  orgId: string,
  hookId: string,
  nextStatus: string,
  metricRef?: unknown,
): Promise<Hook | null> {
  const hook = await getHook(tenantId, orgId, hookId);
  if (!hook) return null;
  if (!(HOOK_STATUSES as readonly string[]).includes(nextStatus)) {
    throw new OpenwopError('validation_error', `status must be one of: ${HOOK_STATUSES.join(', ')}.`, 422, { field: 'status' });
  }
  const next = nextStatus as HookStatus;
  if (!HOOK_TRANSITIONS[hook.status].includes(next)) {
    throw new OpenwopError('validation_error', `Illegal hook transition ${hook.status} → ${next}.`, 422, { from: hook.status, to: next });
  }
  if (next === 'tested' && hook.textWithheld) {
    throw new OpenwopError('validation_error', 'The text of this line was not kept, so it cannot be marked tested.', 422, { reason: 'text_withheld' });
  }
  const updated: Hook = {
    ...hook,
    status: next,
    ...(optionalCleanString(metricRef, METRIC_REF_MAX) ? { metricRef: optionalCleanString(metricRef, METRIC_REF_MAX) } : {}),
    updatedAt: new Date().toISOString(),
  };
  if (!(await hooks.compareAndSwap(hook, updated))) {
    throw new OpenwopError('conflict', 'This line changed while you were deciding. Read it again.', 409, { reason: 'hook_changed' });
  }
  return updated;
}

// ── ADR-1347 D1 — a person's verdict on a line ──────────────────────────────

/** The longest item one verdict may cover (an email body is the longest). The id is
 *  taken from the whole text; the row keeps the first TEXT_MAX characters. */
export const VERDICT_TEXT_MAX = 20_000;
export const VERDICT_NOTE_MAX = 200;
export const VERDICT_BATCH_MAX = 100;
/** Stored in place of text or a note that looks like it holds a credential. */
export const TEXT_WITHHELD = '(text not kept: it looks like it contains a password or key)';
export const NOTE_WITHHELD = '(note not kept: it looks like it contains a password or key)';

export interface HookVerdictInput { text?: unknown; format?: unknown; verdict?: unknown; reasonCode?: unknown; note?: unknown; labels?: unknown }
export type HookVerdictFailure = 'invalid' | 'too_long' | 'not_found' | 'not_rejected' | 'not_allowed' | 'conflict';
export type HookVerdictResult = { ok: true; id: string; status: HookStatus } | { ok: false; reason: HookVerdictFailure };

/** The bank id a piece of draft copy has. Source markers are for the review, so the same
 *  line with other markers is the same line. */
export const draftTextHookId = (tenantId: string, orgId: string, text: string): string => deterministicHookId(tenantId, orgId, stripSourceMarkers(text));

/** Reject a line with a reason, or reconsider a rejected one. Route-only, like
 *  `promoteHook`: the caller has a person. Rejecting a rejected line replaces its reason.
 *  A credential-shaped item is the last one whose "no" may be lost: the verdict is recorded
 *  under the text's hash, and the text itself is neither stored nor echoed. */
export async function recordHookVerdict(tenantId: string, orgId: string, input: HookVerdictInput, decidedBy: string): Promise<HookVerdictResult> {
  const reject = input.verdict === 'reject';
  const reasonCode = REJECT_REASONS.find((r) => r === input.reasonCode);
  if (typeof input.text !== 'string' || !input.text.trim() || (!reject && input.verdict !== 'reconsider') || (reject && !reasonCode)) return { ok: false, reason: 'invalid' };
  if (input.text.length > VERDICT_TEXT_MAX || (typeof input.note === 'string' && input.note.length > VERDICT_NOTE_MAX)) return { ok: false, reason: 'too_long' };
  // ADR 1347 D4 — the labels of the draft the line came from: their form only, so a row
  // never holds an unknown stage or unbounded text. A bad shape refuses the item.
  const labels = labelsShape(input.labels);
  if (labels === null) return { ok: false, reason: 'invalid' };
  const text = stripSourceMarkers(input.text).trim();
  const withheld = findCredentialShape(text) !== null;
  const note = typeof input.note === 'string' && findCredentialShape(input.note) !== null ? NOTE_WITHHELD : optionalCleanString(input.note, VERDICT_NOTE_MAX);
  if (!text) return { ok: false, reason: 'invalid' };
  const id = deterministicHookId(tenantId, orgId, text);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await getHook(tenantId, orgId, id);
    const now = new Date().toISOString();
    let next: Hook;
    if (reject && reasonCode) {
      if (current && current.status !== 'candidate' && current.status !== 'rejected') return { ok: false, reason: 'not_allowed' };
      next = {
        ...(current ?? { id, tenantId, orgId, ...(withheld ? { text: TEXT_WITHHELD, textWithheld: true as const } : { text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text }), format: cleanString(input.format, FORMAT_MAX) || 'unspecified', createdBy: decidedBy, createdAt: now }),
        status: 'rejected', verdict: { reasonCode, ...(note ? { note } : {}), decidedAt: now }, decidedBy, lastRejectedAt: now, updatedAt: now,
        ...(Object.keys(labels).length > 0 ? { labels } : {}),
      };
    } else {
      if (!current) return { ok: false, reason: 'not_found' };
      if (current.status !== 'rejected') return { ok: false, reason: 'not_rejected' };
      const { verdict: _verdict, decidedBy: _decidedBy, ...kept } = current;
      next = { ...kept, status: 'candidate', updatedAt: now };
    }
    if (await hooks.compareAndSwap(current, next)) return { ok: true, id, status: next.status };
  }
  return { ok: false, reason: 'conflict' };
}

/** Test-only. */
export async function __resetHookStore(): Promise<void> {
  await hooks.__clear();
}

/** ADR 1170 P2 — the rows `eraseCampaignBriefSubject` re-attributes, for the access export. */
export async function listHooksAuthoredBy(tenantId: string, forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await hooks.listByPrefix(`${tenantId}::`)).filter((r) => forms.has(r.createdBy) || (r.decidedBy !== undefined && forms.has(r.decidedBy)));
}
