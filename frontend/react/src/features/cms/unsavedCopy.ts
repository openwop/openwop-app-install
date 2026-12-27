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
 */
import type { Page } from './cmsClient.js';
import type { PageSeo } from '../publishing/publishingClient.js';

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

const KEY = (orgId: string, pageId: string): string => `cms-unsaved:${orgId}:${pageId}`;

function store(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

/** Keep the copy. False when it was not kept (too large, storage full or unavailable);
 *  a copy that cannot be kept removes any older one, so a stale copy is never offered
 *  in place of newer work. */
export function keepUnsavedCopy(orgId: string, pageId: string, copy: Omit<UnsavedCopy, 'at'>, now: number): boolean {
  const s = store();
  if (!s || !orgId || !pageId) return false;
  try {
    const raw = JSON.stringify({ ...copy, at: now });
    if (raw.length > UNSAVED_COPY_MAX_CHARS) { s.removeItem(KEY(orgId, pageId)); return false; }
    s.setItem(KEY(orgId, pageId), raw);
    return true;
  } catch {
    try { s.removeItem(KEY(orgId, pageId)); } catch { /* nothing stored */ }
    return false;
  }
}

/** The kept copy, or null when there is none, it is malformed, or it is too old.
 *  A malformed or expired entry is removed. */
export function readUnsavedCopy(orgId: string, pageId: string, now: number): UnsavedCopy | null {
  const s = store();
  if (!s || !orgId || !pageId) return null;
  let raw: string | null = null;
  try { raw = s.getItem(KEY(orgId, pageId)); } catch { return null; }
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<UnsavedCopy> | null;
    const c = v?.content;
    if (
      v && c && typeof c === 'object'
      && typeof v.baseVersion === 'number' && Number.isInteger(v.baseVersion)
      && typeof v.at === 'number' && Number.isFinite(v.at) && v.at <= now && now - v.at <= UNSAVED_COPY_MAX_AGE_MS
      && typeof c.title === 'string' && typeof c.slug === 'string' && Array.isArray(c.sections)
      && (v.seo === null || (typeof v.seo === 'object' && v.seo !== undefined))
    ) {
      return { baseVersion: v.baseVersion, at: v.at, content: c, seo: v.seo ?? null, ...(v.seoBase && typeof v.seoBase === 'object' ? { seoBase: v.seoBase } : {}) };
    }
  } catch { /* malformed: removed below */ }
  dropUnsavedCopy(orgId, pageId);
  return null;
}

export function dropUnsavedCopy(orgId: string, pageId: string): void {
  try { store()?.removeItem(KEY(orgId, pageId)); } catch { /* nothing stored */ }
}
