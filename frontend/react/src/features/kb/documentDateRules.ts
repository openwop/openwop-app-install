/**
 * Campaign Studio KNO-10 — a review date and an expiry date on a knowledge document.
 *
 * The server owns the rule (`features/kb/documentLifecycle.ts`): both are calendar days
 * (`YYYY-MM-DD`, UTC), each the last good day, and a document past its expiry day is left
 * out of search and answers. `datesStatus` repeats that arithmetic so the page can say
 * which documents that is without another request.
 */
export interface DocumentDates { reviewBy?: string; expiresAt?: string }
export interface DatesDraft { reviewBy: string; expiresAt: string }
export interface DatesChange { reviewBy?: string | null; expiresAt?: string | null }

const DAY_MS = 24 * 60 * 60 * 1000;
export const SOON_DAYS = 30;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The first instant after the named day (UTC), or NaN when it is not a real day. */
function endOfDayMs(date: string): number {
  const m = DATE_RE.exec(date);
  if (!m) return NaN;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = Date.UTC(y, mo - 1, d);
  const back = new Date(at);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return NaN;
  if (y < 2000 || y > 2100) return NaN;
  return at + DAY_MS;
}

export const dateIsValid = (date: string): boolean => date === '' || Number.isFinite(endOfDayMs(date));

export interface DatesStatus { expiry: 'expired' | 'soon' | null; review: 'overdue' | 'soon' | null }

export function datesStatus(doc: DocumentDates, nowMs: number): DatesStatus {
  const state = (date: string | undefined): 'past' | 'soon' | null => {
    if (!date) return null;
    const end = endOfDayMs(date);
    if (!Number.isFinite(end)) return null;
    if (nowMs >= end) return 'past';
    const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
    return (end - DAY_MS - today) / DAY_MS <= SOON_DAYS ? 'soon' : null;
  };
  const e = state(doc.expiresAt);
  const r = state(doc.reviewBy);
  return { expiry: e === 'past' ? 'expired' : e, review: r === 'past' ? 'overdue' : r };
}

export const draftDates = (doc: DocumentDates): DatesDraft => ({ reviewBy: doc.reviewBy ?? '', expiresAt: doc.expiresAt ?? '' });
export const datesDraftHasProblem = (draft: DatesDraft): boolean => !dateIsValid(draft.reviewBy) || !dateIsValid(draft.expiresAt);

/** Only the dates that differ from the stored ones; a cleared field is sent as `null`.
 *  `null` when nothing changed. */
export function datesChangeFrom(stored: DocumentDates, draft: DatesDraft): DatesChange | null {
  const change: DatesChange = {
    ...(draft.reviewBy !== (stored.reviewBy ?? '') ? { reviewBy: draft.reviewBy || null } : {}),
    ...(draft.expiresAt !== (stored.expiresAt ?? '') ? { expiresAt: draft.expiresAt || null } : {}),
  };
  return Object.keys(change).length > 0 ? change : null;
}

export type AttentionKind = 'expired' | 'expiring' | 'reviewOverdue' | 'reviewSoon';
export const ATTENTION_KINDS: readonly AttentionKind[] = ['expired', 'expiring', 'reviewOverdue', 'reviewSoon'];

/** The documents each warning names, in the order given. A document can be in two lists
 *  (its expiry and its review are separate facts), never twice in one. */
export function attentionLists<T extends DocumentDates>(docs: readonly T[], nowMs: number): Record<AttentionKind, T[]> {
  const out: Record<AttentionKind, T[]> = { expired: [], expiring: [], reviewOverdue: [], reviewSoon: [] };
  for (const d of docs) {
    const s = datesStatus(d, nowMs);
    if (s.expiry === 'expired') out.expired.push(d);
    else if (s.expiry === 'soon') out.expiring.push(d);
    // An expired document is not also nagged for review: it is already out of use.
    if (s.expiry !== 'expired') {
      if (s.review === 'overdue') out.reviewOverdue.push(d);
      else if (s.review === 'soon') out.reviewSoon.push(d);
    }
  }
  return out;
}
