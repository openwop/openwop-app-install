/**
 * Campaign Studio PAG-01 — the editor's unsaved changes, kept in this browser.
 *
 * A draft page saves itself. A live page, or one under review, does not: saving it
 * changes the live site or makes its approval stale, so it waits for Save. Until
 * then the changes existed only in the open tab, and a closed tab, a crash or a
 * signed-out session lost them.
 *
 * The copy holds the editable content and the version it was edited on. It never
 * leaves the browser and never touches the page: reopening the page OFFERS it, and
 * nothing is saved until the person presses Save. It is removed when the changes
 * are saved or deliberately discarded, and forgotten after `UNSAVED_COPY_MAX_AGE_MS`.
 *
 * It belongs to one person (ADR 1171): the key and the value name them, and nobody else who
 * signs in on this browser is offered it. A sign-out keeps it, since no server copy exists.
 */
import type { Page } from './cmsClient.js';
import type { PageSeo } from '../publishing/publishingClient.js';
import { listPrefixed, prefixedSpec, readRaw, removeRaw, STORAGE_PREFIXES, writeRaw, type StorageKeySpec } from '../../platform/storage.js';
import type { StorageSubjectState } from '../../platform/useStorageSubject.js';

export const UNSAVED_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A copy larger than this is not kept: browser storage is small and shared. */
export const UNSAVED_COPY_MAX_CHARS = 400_000;

export type UnsavedContent = Pick<Page, 'title' | 'slug' | 'sections' | 'tags' | 'kind' | 'category' | 'authorId' | 'siteNav'>;

export interface UnsavedCopy {
  /** The page version the changes were made on. */
  baseVersion: number;
  /** When the copy was last written (epoch ms). */
  at: number;
  content: UnsavedContent;
  /** The search and social record, only when IT had unsaved changes. */
  seo: PageSeo | null;
  /** The record those search and social changes were made on. Absent in copies kept before it was recorded. */
  seoBase?: PageSeo | null;
}

const PREFIX = STORAGE_PREFIXES.cmsUnsaved;
const keyOf = (who: string, orgId: string, pageId: string): StorageKeySpec =>
  prefixedSpec(PREFIX, [who, orgId, pageId].map(encodeURIComponent).join(':'));

/** Whose copies this browser may show: the signed-in person, `anonymous` when nobody is
 *  signed in, null while that is not known (then nothing is read or kept). A session with no
 *  user is not enough for `anonymous`: a returning person whose session lapsed is there too
 *  until it is bound again, and only the auth layer's own answer tells the two apart. */
export function copyOwner(session: { user: { userId: string } | null; resolved: boolean }, auth: StorageSubjectState): string | null {
  if (!session.resolved) return null;
  return session.user?.userId ?? (auth.status === 'anonymous' ? 'anonymous' : null);
}

/** Keep the copy. False when it was not kept (nobody known, too large, storage full or
 *  unavailable); a copy that cannot be kept removes any older one, so a stale copy is
 *  never offered in place of newer work. */
export function keepUnsavedCopy(who: string | null, orgId: string, pageId: string, copy: Omit<UnsavedCopy, 'at'>, now: number): boolean {
  if (!who || !orgId || !pageId) return false;
  const key = keyOf(who, orgId, pageId);
  const raw = JSON.stringify({ ...copy, at: now, who });
  if (raw.length <= UNSAVED_COPY_MAX_CHARS && writeRaw(key, raw)) return true;
  removeRaw(key);
  return false;
}

type Stored = Partial<UnsavedCopy> & { who?: unknown };
function parse(raw: string | null): Stored | null {
  try {
    const v = JSON.parse(raw ?? 'null') as Stored | null;
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}
const inTime = (v: Stored | null, now: number): boolean =>
  typeof v?.at === 'number' && Number.isFinite(v.at) && v.at <= now && now - v.at <= UNSAVED_COPY_MAX_AGE_MS;

/** Remove every copy, anybody's, that is past its time or does not say whose it is (kept
 *  before copies were stamped: it cannot be offered to anyone). */
export function forgetOldCopies(now: number): void {
  for (const id of listPrefixed(PREFIX)) {
    const v = parse(readRaw(prefixedSpec(PREFIX, id)));
    if (typeof v?.who !== 'string' || !inTime(v, now)) removeRaw(prefixedSpec(PREFIX, id));
  }
}

/** This person's kept copy, or null when there is none, it is malformed, too old or
 *  somebody else's. Such an entry is removed. */
export function readUnsavedCopy(who: string | null, orgId: string, pageId: string, now: number): UnsavedCopy | null {
  if (!who || !orgId || !pageId) return null;
  const raw = readRaw(keyOf(who, orgId, pageId));
  if (raw === null) return null;
  const v = parse(raw);
  const c = v?.content;
  if (
    v && c && typeof c === 'object' && v.who === who
    && typeof v.baseVersion === 'number' && Number.isInteger(v.baseVersion)
    && typeof v.at === 'number' && inTime(v, now)
    && typeof c.title === 'string' && typeof c.slug === 'string' && Array.isArray(c.sections)
    && (v.seo === null || (typeof v.seo === 'object' && v.seo !== undefined))
  ) {
    return { baseVersion: v.baseVersion, at: v.at, content: c, seo: v.seo ?? null, ...(v.seoBase && typeof v.seoBase === 'object' ? { seoBase: v.seoBase } : {}) };
  }
  dropUnsavedCopy(who, orgId, pageId);
  return null;
}

export function dropUnsavedCopy(who: string | null, orgId: string, pageId: string): void {
  if (who) removeRaw(keyOf(who, orgId, pageId));
}
