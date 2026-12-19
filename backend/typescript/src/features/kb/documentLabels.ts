/**
 * Folder and grouped tags for knowledge documents (ADR 1250): the limits, the parsers for
 * what a caller sends, and the one predicate a filter means.
 *
 * Input is REFUSED when it breaks a limit, never cut to fit: a label that was silently
 * shortened or dropped is one the user cannot find again. The cleaning itself (trim, secret
 * scrub, lowercase, dedupe) is the app's shared `cleanTagList`, as media, CRM and CMS use it.
 *
 * Absent means "none" everywhere, so a row written before ADR 1250 needs no migration.
 */
import { cleanString, cleanTagList, refuseIfScrubbed } from '../../host/boundedStrings.js';
import { OpenwopError } from '../../types.js';

export const DOCUMENT_TAG_GROUPS = ['product', 'industry', 'persona', 'type', 'campaign'] as const;
export type DocumentTagGroup = (typeof DOCUMENT_TAG_GROUPS)[number];
export type DocumentTags = Partial<Record<DocumentTagGroup, string[]>>;

export interface DocumentLabels {
  /** One name, in the case it was typed; compared without case. Absent ⇒ no folder. */
  folder?: string;
  /** Lowercase tags per group; an empty group is not stored. Absent ⇒ no tags. */
  tags?: DocumentTags;
}

export const LABEL_LIMITS = {
  folderChars: 80,
  tagChars: 40,
  tagsPerGroup: 20,
  /** The most documents one bulk change may name. */
  bulkDocuments: 200,
} as const;

/** A bound on what is even looked at, before dedupe decides the real count. */
const MAX_RAW_TAGS = 200;

const invalid = (message: string, details: Record<string, unknown>): OpenwopError =>
  new OpenwopError('validation_error', message, 400, details);

const squash = (s: string): string => s.trim().replace(/\s+/g, ' ');

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `''` when the caller sent only blank space. */
function cleanFolder(raw: unknown): string {
  if (typeof raw !== 'string') throw invalid('`folder` must be a string.', { field: 'folder' });
  const name = squash(raw);
  if (name.length > LABEL_LIMITS.folderChars) {
    throw invalid(`A folder name is at most ${LABEL_LIMITS.folderChars} characters.`, { field: 'folder', max: LABEL_LIMITS.folderChars });
  }
  refuseIfScrubbed(name, 'folder');
  return cleanString(name, LABEL_LIMITS.folderChars);
}

function cleanGroup(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw) || !raw.every((t): t is string => typeof t === 'string')) {
    throw invalid(`\`${field}\` must be a list of strings.`, { field });
  }
  if (raw.length > MAX_RAW_TAGS) throw invalid(`\`${field}\` has too many tags.`, { field, max: LABEL_LIMITS.tagsPerGroup });
  const squashed = raw.map(squash);
  for (const tag of squashed) {
    if (tag.length > LABEL_LIMITS.tagChars) {
      throw invalid(`A tag is at most ${LABEL_LIMITS.tagChars} characters.`, { field, max: LABEL_LIMITS.tagChars });
    }
    refuseIfScrubbed(tag, field);
  }
  const tags = cleanTagList(squashed, { maxTags: squashed.length, maxLen: LABEL_LIMITS.tagChars });
  if (tags.length > LABEL_LIMITS.tagsPerGroup) {
    throw invalid(`At most ${LABEL_LIMITS.tagsPerGroup} tags per group.`, { field, max: LABEL_LIMITS.tagsPerGroup });
  }
  return tags;
}

/** Every group the caller SENT, cleaned; a group sent empty stays an empty list, because on an
 *  edit that means "clear this group" and is not the same as not sending it. */
function parseTags(raw: unknown, field: string): DocumentTags {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw invalid(`\`${field}\` must be an object of tag groups.`, { field });
  const unknownGroup = Object.keys(raw).find((k) => !DOCUMENT_TAG_GROUPS.some((g) => g === k));
  if (unknownGroup !== undefined) {
    throw invalid(`\`${field}\` has an unknown group. Use: ${DOCUMENT_TAG_GROUPS.join(', ')}.`, { field, groups: [...DOCUMENT_TAG_GROUPS] });
  }
  const out: DocumentTags = {};
  for (const group of DOCUMENT_TAG_GROUPS) {
    if (raw[group] !== undefined) out[group] = cleanGroup(raw[group], `${field}.${group}`);
  }
  return out;
}

/** The stored shape: groups in a fixed order, empty groups dropped, `undefined` when none. */
function storedTags(tags: DocumentTags): DocumentTags | undefined {
  const out: DocumentTags = {};
  for (const group of DOCUMENT_TAG_GROUPS) {
    const list = tags[group];
    if (list && list.length > 0) out[group] = list;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function labels(folder: string | undefined, tags: DocumentTags): DocumentLabels {
  const stored = storedTags(tags);
  return { ...(folder ? { folder } : {}), ...(stored ? { tags: stored } : {}) };
}

/** Just the label fields of a row, for carrying them onto its replacement. */
export function labelsOf(doc: DocumentLabels): DocumentLabels {
  return labels(doc.folder, doc.tags ?? {});
}

/** Labels given when a document is created. Nothing sent, `null` or blank ⇒ none. */
export function parseNewLabels(raw: { folder?: unknown; tags?: unknown }): DocumentLabels {
  const folder = raw.folder === undefined || raw.folder === null ? '' : cleanFolder(raw.folder);
  return labels(folder, parseTags(raw.tags, 'tags'));
}

// ─── edits ───────────────────────────────────────────────────────────────

export interface LabelEdit {
  /** `undefined` keeps the folder; `null` clears it. */
  folder?: string | null;
  /** Each group present REPLACES that group (empty clears it). */
  setTags?: DocumentTags;
  addTags?: DocumentTags;
  removeTags?: DocumentTags;
}

function parseFolderEdit(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  return raw === null ? null : cleanFolder(raw) || null;
}

/** The body of a one-document edit: `{ folder?, tags? }`, at least one of them. */
export function parseLabelEdit(raw: { folder?: unknown; tags?: unknown }): LabelEdit {
  const folder = parseFolderEdit(raw.folder);
  const setTags = parseTags(raw.tags, 'tags');
  if (folder === undefined && Object.keys(setTags).length === 0) {
    throw invalid('Send `folder`, `tags`, or both.', { fields: ['folder', 'tags'] });
  }
  return { ...(folder !== undefined ? { folder } : {}), setTags };
}

/** The body of a bulk edit: `{ documentIds, folder?, addTags?, removeTags? }`. */
export function parseBulkLabelEdit(raw: { documentIds?: unknown; folder?: unknown; addTags?: unknown; removeTags?: unknown }): { documentIds: string[]; edit: LabelEdit } {
  const ids = raw.documentIds;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id): id is string => typeof id === 'string' && id.length > 0)) {
    throw invalid('`documentIds` must be a non-empty list of document ids.', { field: 'documentIds' });
  }
  const documentIds = [...new Set(ids)];
  if (documentIds.length > LABEL_LIMITS.bulkDocuments) {
    throw invalid(`At most ${LABEL_LIMITS.bulkDocuments} documents per change.`, { field: 'documentIds', max: LABEL_LIMITS.bulkDocuments });
  }
  const folder = parseFolderEdit(raw.folder);
  const addTags = storedTags(parseTags(raw.addTags, 'addTags'));
  const removeTags = storedTags(parseTags(raw.removeTags, 'removeTags'));
  if (folder === undefined && !addTags && !removeTags) {
    throw invalid('Send `folder`, `addTags` or `removeTags`.', { fields: ['folder', 'addTags', 'removeTags'] });
  }
  return { documentIds, edit: { ...(folder !== undefined ? { folder } : {}), ...(addTags ? { addTags } : {}), ...(removeTags ? { removeTags } : {}) } };
}

/** The labels of `current` after `edit`. Throws when an add would pass the per-group limit,
 *  which only the fresh row can decide. */
export function applyLabelEdit(current: DocumentLabels, edit: LabelEdit): DocumentLabels {
  const folder = edit.folder === undefined ? current.folder : edit.folder ?? undefined;
  const tags: DocumentTags = {};
  for (const group of DOCUMENT_TAG_GROUPS) {
    const base = edit.setTags?.[group] ?? current.tags?.[group] ?? [];
    const removed = new Set(edit.removeTags?.[group] ?? []);
    const next = [...new Set([...base.filter((t) => !removed.has(t)), ...(edit.addTags?.[group] ?? [])])];
    if (next.length > LABEL_LIMITS.tagsPerGroup) {
      throw invalid(`At most ${LABEL_LIMITS.tagsPerGroup} tags per group.`, { field: `tags.${group}`, max: LABEL_LIMITS.tagsPerGroup, reason: 'tag_limit' });
    }
    tags[group] = next;
  }
  return labels(folder, tags);
}

// ─── filter ──────────────────────────────────────────────────────────────

/** A parsed filter: every dimension present must match, and inside one group any listed tag
 *  is enough. Only `parseDocumentFilter` builds one, so it is never empty. */
export interface DocumentFilter { folder?: string; tags?: DocumentTags }

/**
 * The filter in `{ folder?, tags? }`, or `undefined` when none was sent.
 *
 * A filter that WAS sent but holds nothing usable (a blank folder, an empty group) is
 * refused. Reading it as "no filter" would answer from every document, for a caller who
 * asked for fewer.
 */
export function parseDocumentFilter(raw: { folder?: unknown; tags?: unknown }): DocumentFilter | undefined {
  let folder: string | undefined;
  if (raw.folder !== undefined && raw.folder !== null) {
    folder = cleanFolder(raw.folder);
    if (!folder) throw invalid('The `folder` filter is blank. Leave it out to search every folder.', { field: 'folder' });
  }
  const tags = parseTags(raw.tags, 'tags');
  for (const group of DOCUMENT_TAG_GROUPS) {
    if (tags[group]?.length === 0) throw invalid(`The \`tags.${group}\` filter is empty. Leave it out to search every tag.`, { field: `tags.${group}` });
  }
  const stored = storedTags(tags);
  if (folder === undefined && !stored) return undefined;
  return { ...(folder !== undefined ? { folder } : {}), ...(stored ? { tags: stored } : {}) };
}

/** The filter in a list request's query string: `?folder=…&product=a&product=b&type=c`. */
export function parseFilterQuery(query: Record<string, unknown>): DocumentFilter | undefined {
  const tags: Record<string, unknown> = {};
  for (const group of DOCUMENT_TAG_GROUPS) {
    const v = query[group];
    if (v !== undefined) tags[group] = typeof v === 'string' ? [v] : v;
  }
  return parseDocumentFilter({ folder: query.folder, tags });
}

/** The one meaning of a filter, for the list and for retrieval. */
export function matchesDocumentFilter(doc: DocumentLabels, filter: DocumentFilter): boolean {
  if (filter.folder !== undefined && doc.folder?.toLowerCase() !== filter.folder.toLowerCase()) return false;
  return DOCUMENT_TAG_GROUPS.every((group) => {
    const wanted = filter.tags?.[group];
    return !wanted || wanted.some((t) => doc.tags?.[group]?.includes(t) === true);
  });
}
