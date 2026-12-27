/**
 * Campaign Studio MED-05 (part) — the media library's filters beyond search and
 * collection: by tag, by kind of file, and filters a person saved to use again.
 *
 * The tag filter is the list read's own `tag` parameter. Kind is decided from the
 * asset's content type on the rows already read. Saved filters are kept in THIS
 * browser, per organization (the screen says so): they are a personal shortcut, not
 * shared data, so nothing is stored on the server.
 */
import type { MediaAsset } from './mediaClient.js';
import { STORAGE_PREFIXES, prefixedSpec, readRaw, writeRaw } from '../../platform/storage.js';

export const MEDIA_KINDS = ['all', 'image', 'video', 'audio', 'document'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export interface LibraryFilter { collection: string; q: string; tag: string; kind: MediaKind }
export interface SavedFilter extends LibraryFilter { name: string }

export const MAX_SAVED_FILTERS = 12;
export const MAX_FILTER_NAME = 40;

/** What kind of file an asset is. Anything that is not a picture, video or sound is a document. */
export function kindOf(asset: Pick<MediaAsset, 'contentType'>): Exclude<MediaKind, 'all'> {
  const type = asset.contentType.toLowerCase();
  return type.startsWith('image/') ? 'image' : type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : 'document';
}

export function ofKind<T extends Pick<MediaAsset, 'contentType'>>(assets: ReadonlyArray<T>, kind: MediaKind): T[] {
  return kind === 'all' ? [...assets] : assets.filter((a) => kindOf(a) === kind);
}

/** Every tag seen so far for this organization, most used first, then by name. `seen`
 *  carries earlier reads, so choosing a tag does not shrink the list to that one tag. */
export function mergeTagCounts(seen: ReadonlyMap<string, number>, assets: ReadonlyArray<Pick<MediaAsset, 'tags'>>): Map<string, number> {
  const now = new Map<string, number>();
  for (const a of assets) for (const tag of a.tags ?? []) now.set(tag, (now.get(tag) ?? 0) + 1);
  const next = new Map(seen);
  // A later, narrower read must not lower a count an earlier, wider read established.
  for (const [tag, n] of now) next.set(tag, Math.max(n, next.get(tag) ?? 0));
  return next;
}
export function tagChoices(counts: ReadonlyMap<string, number>, chosen: string): string[] {
  const tags = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag]) => tag);
  return chosen && !counts.has(chosen) ? [chosen, ...tags] : tags;
}

export const isFiltering = (f: Pick<LibraryFilter, 'q' | 'tag' | 'kind'>): boolean => Boolean(f.q.trim()) || Boolean(f.tag) || f.kind !== 'all';

/** Declared in the storage registry (ADR 1171); read and written only through its wrappers. */
const storageSpec = (orgId: string) => prefixedSpec(STORAGE_PREFIXES.mediaSavedFilters, orgId);

function readOne(raw: unknown): SavedFilter | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, MAX_FILTER_NAME) : '';
  const kind = MEDIA_KINDS.find((k) => k === r.kind);
  if (!name || !kind || typeof r.collection !== 'string' || typeof r.q !== 'string' || typeof r.tag !== 'string') return null;
  return { name, kind, collection: r.collection.slice(0, 200), q: r.q.slice(0, 200), tag: r.tag.slice(0, 200) };
}

/** The saved filters for an organization. Anything unreadable or malformed is dropped,
 *  never thrown: a broken entry in the browser must not break the library. */
export function readSavedFilters(orgId: string): SavedFilter[] {
  try {
    const parsed: unknown = JSON.parse(readRaw(storageSpec(orgId)) ?? '[]');
    const out: SavedFilter[] = [];
    // A stored value that is not a list has nothing to read (and one that cannot be walked is caught below).
    for (const raw of Array.isArray(parsed) ? parsed : []) {
      const one = readOne(raw);
      if (one && !out.some((x) => x.name === one.name)) out.push(one);
    }
    return out.slice(0, MAX_SAVED_FILTERS);
  } catch { return []; }
}

/** False when the browser refused to keep it (private mode, storage full). */
export function writeSavedFilters(orgId: string, list: ReadonlyArray<SavedFilter>): boolean {
  try { return writeRaw(storageSpec(orgId), JSON.stringify(list)); } catch { return false; }
}

/** Add a filter under a name. The same name replaces its filter in place; a new name
 *  goes first. Refused with a reason when it has no name, filters nothing, or the list is full. */
export function withSavedFilter(list: ReadonlyArray<SavedFilter>, nameRaw: string, filter: LibraryFilter, all: string):
  { ok: true; list: SavedFilter[] } | { ok: false; reason: 'name_missing' | 'nothing_to_save' | 'full' } {
  const name = nameRaw.trim().slice(0, MAX_FILTER_NAME);
  if (!name) return { ok: false, reason: 'name_missing' };
  if (!isFiltering(filter) && filter.collection === all) return { ok: false, reason: 'nothing_to_save' };
  const entry: SavedFilter = { name, collection: filter.collection, q: filter.q.trim(), tag: filter.tag, kind: filter.kind };
  if (list.some((x) => x.name === name)) return { ok: true, list: list.map((x) => (x.name === name ? entry : x)) };
  if (list.length >= MAX_SAVED_FILTERS) return { ok: false, reason: 'full' };
  return { ok: true, list: [entry, ...list] };
}
