/**
 * Campaign Studio KNO-10 — a review date and an expiry date on a knowledge document.
 *
 * Both are CALENDAR DATES (`YYYY-MM-DD`), read in UTC, and both name the last good day:
 * a document that expires on the 31st is used through the 31st and skipped from the 1st.
 *
 *  - `expiresAt` has teeth: retrieval leaves an expired document out (`kbService.ts`
 *    `searchDetailed`), so nothing generated from the collection quotes it. The document
 *    and its index are kept; clearing or moving the date brings it back at once.
 *  - `reviewBy` only warns. A document past its review date is still used.
 *
 * Input is REFUSED when it is not a real date, never coerced: `2027-02-30` is an error,
 * not March 2nd. Absent means "none", so a row written before this needs no migration.
 */
import { OpenwopError } from '../../types.js';

export interface DocumentLifecycle {
  /** Look at this document again by the end of this day. Absent ⇒ no review date. */
  reviewBy?: string;
  /** The last day this document may be used. Absent ⇒ it does not expire. */
  expiresAt?: string;
}

/** An edit: an absent key leaves the date alone, `null` clears it. */
export interface LifecycleEdit {
  reviewBy?: string | null;
  expiresAt?: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A date this near is "soon" on the warning list. */
export const LIFECYCLE_SOON_DAYS = 30;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

const invalid = (field: string, message: string): OpenwopError =>
  new OpenwopError('validation_error', message, 400, { field, reason: 'date_invalid' });

/** The first instant AFTER the named day (UTC), or NaN when it is not a real date. */
function endOfDayMs(date: string): number {
  const m = DATE_RE.exec(date);
  if (!m) return NaN;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = Date.UTC(y, mo - 1, d);
  const back = new Date(at);
  // A day that does not exist rolls over in `Date.UTC`; refuse it instead.
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return NaN;
  if (y < MIN_YEAR || y > MAX_YEAR) return NaN;
  return at + DAY_MS;
}

function parseDate(raw: unknown, field: string): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !Number.isFinite(endOfDayMs(raw))) {
    throw invalid(field, `\`${field}\` must be a date written YYYY-MM-DD, between ${MIN_YEAR} and ${MAX_YEAR}.`);
  }
  return raw;
}

export function parseLifecycleEdit(raw: { reviewBy?: unknown; expiresAt?: unknown }): LifecycleEdit {
  const reviewBy = parseDate(raw.reviewBy, 'reviewBy');
  const expiresAt = parseDate(raw.expiresAt, 'expiresAt');
  return { ...(reviewBy !== undefined ? { reviewBy } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) };
}

export const lifecycleEditIsEmpty = (edit: LifecycleEdit): boolean => edit.reviewBy === undefined && edit.expiresAt === undefined;

/** Only the two dates, absent when unset (so two rows compare by what they mean). */
export function lifecycleOf(doc: DocumentLifecycle): DocumentLifecycle {
  return { ...(doc.reviewBy ? { reviewBy: doc.reviewBy } : {}), ...(doc.expiresAt ? { expiresAt: doc.expiresAt } : {}) };
}

export function applyLifecycleEdit(current: DocumentLifecycle, edit: LifecycleEdit): DocumentLifecycle {
  const reviewBy = edit.reviewBy === undefined ? current.reviewBy : edit.reviewBy;
  const expiresAt = edit.expiresAt === undefined ? current.expiresAt : edit.expiresAt;
  return { ...(reviewBy ? { reviewBy } : {}), ...(expiresAt ? { expiresAt } : {}) };
}

/** Past its last good day. A stored value that is not a date never expires a document. */
export function isExpired(doc: DocumentLifecycle, nowMs: number): boolean {
  if (!doc.expiresAt) return false;
  const end = endOfDayMs(doc.expiresAt);
  return Number.isFinite(end) && nowMs >= end;
}

export interface LifecycleStatus {
  expiry: 'expired' | 'soon' | null;
  review: 'overdue' | 'soon' | null;
}

/** What the warning list says about one document. */
export function lifecycleStatus(doc: DocumentLifecycle, nowMs: number): LifecycleStatus {
  const state = (date: string | undefined): 'past' | 'soon' | null => {
    if (!date) return null;
    const end = endOfDayMs(date);
    if (!Number.isFinite(end)) return null;
    if (nowMs >= end) return 'past';
    // Whole calendar days from today to the named day: 30 days out is still "soon".
    const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
    return (end - DAY_MS - today) / DAY_MS <= LIFECYCLE_SOON_DAYS ? 'soon' : null;
  };
  const e = state(doc.expiresAt);
  const r = state(doc.reviewBy);
  return { expiry: e === 'past' ? 'expired' : e, review: r === 'past' ? 'overdue' : r };
}
