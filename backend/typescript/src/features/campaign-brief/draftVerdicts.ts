/**
 * ADR-1347 D2, D3 — what a person's verdicts mean for a draft and for the next prompt.
 *
 * The ONE place that says what an "item" of a channel draft is (an ad variant, an
 * email, a post, a page section, a creative brief). The review panel lists these
 * items and every publishing step leaves out the rejected ones through the same
 * function, so a person can never reject something the publisher does not recognise.
 *
 * An item is left out when its whole text is rejected, or when it contains a rejected
 * line (a headline rejected in the hook bank). It is also left out when a rejection is
 * later than the draft, even if someone reconsidered it since: reconsidering a line
 * lets a NEW draft use it, never one already approved.
 */
import { fenceUntrustedBlock } from '../../host/untrustedContent.js';
import { NOTE_WITHHELD, draftTextHookId, listAllHooks, type Hook, type RejectReason } from './hookBankService.js';
import type { CampaignChannel } from './types.js';

export type LeftOutReason = RejectReason | 'rejected_after_draft';
export interface ItemVerdict {
  reasonCode: LeftOutReason;
  note?: string;
  /** Set when a line inside the item is what was rejected, not the item itself. */
  line?: string;
}
export interface DraftItem { path: string; text: string; leftOut?: ItemVerdict }
export interface LeftOutResult { draft: unknown; leftOut: Array<{ path: string; reasonCode: LeftOutReason }>; kept: number }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const texts = (...v: unknown[]): string[] => v.flat().filter((t): t is string => typeof t === 'string' && t.trim().length > 0);

interface RawItem { path: string; text: string; lines: string[] }
/** `lines` are the parts a bank line can match; `text` is the item a person reads. */
function item(path: string, all: string[], lines: string[]): RawItem { return { path, text: all.join('\n'), lines }; }

function rawItems(channel: CampaignChannel, draft: Obj): RawItem[] {
  switch (channel) {
    case 'ad_variants':
      return list(draft.platformSets).flatMap((set, si) => list(isObj(set) ? set.variants : []).map((v, vi) => {
        const parts = isObj(v) ? texts(v.headline, v.description, v.cta) : [];
        return item(`platformSets[${si}].variants[${vi}]`, parts, parts);
      }));
    case 'email_sequence':
      return list(draft.emails).map((e, i) => {
        const o = isObj(e) ? e : {};
        const lines = texts(list(o.subjectLines), o.previewText, o.ctaText);
        return item(`emails[${i}]`, texts(list(o.subjectLines), o.previewText, o.body, o.ctaText), lines);
      });
    case 'social_posts':
      return list(draft.posts).map((p, i) => item(`posts[${i}]`, texts(isObj(p) ? p.content : ''), []));
    case 'landing_page':
      return list(draft.sections).map((s, i) => {
        const o = isObj(s) ? s : {};
        const inner = list(o.items).flatMap((it) => (isObj(it) ? texts(it.title, it.text) : []));
        return item(`sections[${i}]`, texts(o.heading, o.body, inner, o.ctaText), texts(o.heading, o.body, inner, o.ctaText));
      });
    case 'sms':
      // ADR 1347 D9: each text is an item, and the whole text is the line a bank row matches.
      return list(draft.messages).map((m, i) => {
        const body = texts(isObj(m) ? m.body : '');
        return item(`messages[${i}]`, body, body);
      });
    case 'creative_briefs':
      return list(draft.briefs).map((b, i) => {
        const o = isObj(b) ? b : {};
        return item(`briefs[${i}]`, texts(o.sceneDescription, o.composition, o.messagingContext), texts(o.messagingContext));
      });
    default: {
      const never: never = channel;
      throw new Error(`no draft items for channel ${String(never)}`);
    }
  }
}

/** Every line of these clients that was ever rejected, by bank id. */
async function rejectedById(tenantId: string, orgIds: readonly string[]): Promise<{ orgIds: readonly string[]; tenantId: string; rows: Map<string, Hook> }> {
  const rows = new Map<string, Hook>();
  for (const orgId of orgIds) for (const h of await listAllHooks(tenantId, orgId)) if (h.lastRejectedAt) rows.set(h.id, h);
  return { tenantId, orgIds, rows };
}

function verdictOn(text: string, bank: Awaited<ReturnType<typeof rejectedById>>, draftedAt: number): ItemVerdict | null {
  for (const orgId of bank.orgIds) {
    const h = bank.rows.get(draftTextHookId(bank.tenantId, orgId, text));
    if (!h?.lastRejectedAt) continue;
    if (h.status === 'rejected') return { reasonCode: h.verdict?.reasonCode ?? 'other', ...(h.verdict?.note ? { note: h.verdict.note } : {}) };
    // A draft with no readable date cannot be shown to be newer than the rejection.
    if (!(Date.parse(h.lastRejectedAt) < draftedAt)) return { reasonCode: 'rejected_after_draft' };
  }
  return null;
}

function verdictOnItem(it: RawItem, bank: Awaited<ReturnType<typeof rejectedById>>, draftedAt: number): ItemVerdict | null {
  const whole = it.text ? verdictOn(it.text, bank, draftedAt) : null;
  if (whole) return whole;
  for (const line of it.lines) {
    const v = verdictOn(line, bank, draftedAt);
    if (v) return { ...v, line };
  }
  return null;
}

const draftedAtOf = (draft: Obj): number => (typeof draft.generatedAt === 'string' ? Date.parse(draft.generatedAt) : NaN);

/** The draft's items with the verdict each one has now (the review panel's read). */
export async function reviewDraftItems(tenantId: string, orgId: string, channel: CampaignChannel, draft: unknown): Promise<DraftItem[]> {
  if (!isObj(draft)) return [];
  const bank = await rejectedById(tenantId, [orgId]);
  return rawItems(channel, draft).filter((it) => it.text).map((it) => {
    const leftOut = verdictOnItem(it, bank, draftedAtOf(draft));
    return { path: it.path, text: it.text, ...(leftOut ? { leftOut } : {}) };
  });
}

/** ADR 1347 D10 — the draft cut down to ONE of its items (by the path `reviewDraftItems`
 *  gives it), in the draft's own shape, for "more like this". Null when the path names no
 *  item of this draft: the caller refuses, it never falls back to the whole draft. */
export function draftWithOnlyItem(channel: CampaignChannel, draft: unknown, path: string): Obj | null {
  if (!isObj(draft) || !rawItems(channel, draft).some((it) => it.path === path && it.text)) return null;
  const ad = /^platformSets\[(\d+)\]\.variants\[(\d+)\]$/.exec(path);
  if (ad) {
    const set = list(draft.platformSets)[Number(ad[1])];
    if (!isObj(set)) return null;
    return { channel, platformSets: [{ ...set, variants: [list(set.variants)[Number(ad[2])]] }] };
  }
  const one = /^([a-z]+)\[(\d+)\]$/.exec(path);
  if (!one) return null;
  return { channel, [one[1]!]: [list(draft[one[1]!])[Number(one[2])]] };
}

/** The draft without its rejected items. Nothing rejected: the SAME object comes back,
 *  so a publishing step's content key does not change. */
export async function leaveOutRejected(tenantId: string, orgIds: readonly string[], channel: CampaignChannel, draft: unknown): Promise<LeftOutResult> {
  if (!isObj(draft)) return { draft, leftOut: [], kept: 0 };
  const bank = await rejectedById(tenantId, orgIds);
  const at = draftedAtOf(draft);
  const items = rawItems(channel, draft);
  const leftOut: LeftOutResult['leftOut'] = [];
  const gone = new Set<string>();
  for (const it of items) {
    const v = verdictOnItem(it, bank, at);
    if (v) { gone.add(it.path); leftOut.push({ path: it.path, reasonCode: v.reasonCode }); }
  }
  const kept = items.length - gone.size;
  const next: Obj = { ...draft };
  if (channel === 'landing_page') {
    // Published with the page, but not items of their own.
    for (const field of ['title', 'metaDescription'] as const) {
      const value = draft[field];
      const v = typeof value === 'string' && value.trim() ? verdictOn(value, bank, at) : null;
      if (v) { delete next[field]; leftOut.push({ path: field, reasonCode: v.reasonCode }); }
    }
  }
  if (leftOut.length === 0) return { draft, leftOut, kept };
  if (channel === 'ad_variants') {
    next.platformSets = list(draft.platformSets).flatMap((set, si) => {
      if (!isObj(set)) return [set];
      const before = list(set.variants);
      const variants = before.filter((_v, vi) => !gone.has(`platformSets[${si}].variants[${vi}]`));
      return before.length > 0 && variants.length === 0 ? [] : [{ ...set, variants }];
    });
  } else {
    const key = ({ email_sequence: 'emails', social_posts: 'posts', landing_page: 'sections', creative_briefs: 'briefs', sms: 'messages' } as const)[channel];
    next[key] = list(draft[key]).filter((_x, i) => !gone.has(`${key}[${i}]`));
  }
  return { draft: next, leftOut, kept };
}

// ── D3 — the reasons, for the next prompt ───────────────────────────────────

const REASON_WORDS: Record<RejectReason, string> = {
  off_brand: 'off brand', unsupported_claim: 'claim with no support', sounds_generic: 'sounds generic', wrong_audience: 'wrong audience',
  too_similar: 'too similar to another line', legal_risk: 'legal risk', other: 'other reason',
};
const PROMPT_LINES_MAX = 20;
const PROMPT_LINE_CHARS = 200;
/** The copy-bank step cuts the brief context at 16,000 characters. The block is bounded and
 *  follows the campaign facts, which are capped on save, so its closing fence is never cut off. */
const PROMPT_BLOCK_CHARS = 5_000;
const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The client's newest rejected lines and why, as one section of the brief context, or ''.
 *  Lines and notes are text people and models wrote: fenced as data. The caller hands it to
 *  `assembleBriefContextText`, which alone knows where a section may stand: placed by a
 *  search of the finished text, it could land inside another section's fence and close it. */
export function rejectedLinesSection(bank: readonly Hook[]): string {
  const lines: string[] = [];
  let used = 0;
  const newest = bank.filter((h) => h.status === 'rejected' && !h.textWithheld).sort((a, b) => (b.lastRejectedAt ?? '').localeCompare(a.lastRejectedAt ?? '')).slice(0, PROMPT_LINES_MAX);
  for (const h of newest) {
    const line = `- "${flat(h.text).slice(0, PROMPT_LINE_CHARS)}" Reason: ${REASON_WORDS[h.verdict?.reasonCode ?? 'other']}.${h.verdict?.note && h.verdict.note !== NOTE_WITHHELD ? ` Note: ${flat(h.verdict.note)}` : ''}`;
    if (used + line.length > PROMPT_BLOCK_CHARS) break;
    used += line.length;
    lines.push(line);
  }
  if (lines.length === 0) return '';
  return `## Lines this client rejected, and why\nDo not reuse or reword any of these lines, and do not repeat what each was rejected for.\n${fenceUntrustedBlock(lines.join('\n'), "the client's rejected lines")}`;
}
