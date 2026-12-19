/**
 * Folder and grouped tags on knowledge documents (ADR 1250), the browser half: the shapes
 * the API speaks, how typed text becomes tags, and what a filter means for the loaded list.
 *
 * The server owns the rules. The limits are repeated here only so a person sees the problem
 * while typing; `__tests__/documentLabels.test.ts` pins them to the server's own numbers.
 */
export const TAG_GROUPS = ['product', 'industry', 'persona', 'type', 'campaign'] as const;
export type TagGroup = (typeof TAG_GROUPS)[number];
export type DocumentTags = Partial<Record<TagGroup, string[]>>;
export interface DocumentLabels { folder?: string; tags?: DocumentTags }
/** A filter sent to search. Every part present must match; in one group any tag is enough. */
export type DocumentFilter = DocumentLabels;

export const LABEL_LIMITS = { folderChars: 80, tagChars: 40, tagsPerGroup: 20, bulkDocuments: 200 } as const;

const squash = (s: string): string => s.trim().replace(/\s+/g, ' ');

/** The tags in what someone typed. A comma separates them; case does not distinguish them. */
export function parseTyped(text: string): string[] {
  return [...new Set(text.split(',').map((t) => squash(t).toLowerCase()).filter(Boolean))];
}

/** What the editor holds: the tags already added, and text typed but not yet added. */
export interface LabelDraft {
  folder: string;
  tags: Record<TagGroup, string[]>;
  typed: Record<TagGroup, string>;
}

const perGroup = <T,>(value: (g: TagGroup) => T): Record<TagGroup, T> => ({
  product: value('product'), industry: value('industry'), persona: value('persona'), type: value('type'), campaign: value('campaign'),
});

export const draftOf = (labels: DocumentLabels = {}): LabelDraft => ({
  folder: labels.folder ?? '',
  tags: perGroup((g) => labels.tags?.[g] ?? []),
  typed: perGroup(() => ''),
});

/** A group's tags with the typed text included, so saving never drops a half-entered tag. */
export const groupTags = (draft: LabelDraft, group: TagGroup): string[] => (
  [...new Set([...draft.tags[group], ...parseTyped(draft.typed[group])])]
);

export type GroupProblem = 'tagTooLong' | 'tooManyTags';
export function groupProblem(draft: LabelDraft, group: TagGroup): GroupProblem | null {
  if (parseTyped(draft.typed[group]).some((t) => t.length > LABEL_LIMITS.tagChars)) return 'tagTooLong';
  return groupTags(draft, group).length > LABEL_LIMITS.tagsPerGroup ? 'tooManyTags' : null;
}
export const folderTooLong = (draft: LabelDraft): boolean => squash(draft.folder).length > LABEL_LIMITS.folderChars;
export const draftHasProblem = (draft: LabelDraft): boolean => folderTooLong(draft) || TAG_GROUPS.some((g) => groupProblem(draft, g) !== null);

/** The labels a draft stands for: `undefined` when it holds none. */
export function labelsFrom(draft: LabelDraft): DocumentLabels | undefined {
  const folder = squash(draft.folder);
  const tags: DocumentTags = {};
  for (const g of TAG_GROUPS) { const list = groupTags(draft, g); if (list.length > 0) tags[g] = list; }
  if (!folder && Object.keys(tags).length === 0) return undefined;
  return { ...(folder ? { folder } : {}), ...(Object.keys(tags).length > 0 ? { tags } : {}) };
}

/** KNO-10 — the two dates ride the same edit (`documentDateRules.ts`); `null` clears one. */
export interface LabelChange { folder?: string | null; tags?: DocumentTags; reviewBy?: string | null; expiresAt?: string | null }

const sameTags = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((t) => b.includes(t));

/** Only what differs from the stored labels. A group nobody touched is not sent, so saving
 *  one group cannot undo a colleague's edit to another. `null` when nothing changed. */
export function changeFrom(stored: DocumentLabels, draft: LabelDraft): LabelChange | null {
  const folder = squash(draft.folder);
  const tags: DocumentTags = {};
  for (const g of TAG_GROUPS) { const next = groupTags(draft, g); if (!sameTags(next, stored.tags?.[g] ?? [])) tags[g] = next; }
  const change: LabelChange = {
    ...(folder !== (stored.folder ?? '') ? { folder: folder || null } : {}),
    ...(Object.keys(tags).length > 0 ? { tags } : {}),
  };
  return Object.keys(change).length > 0 ? change : null;
}

/** The folders and tags in use in a list of documents. Folders that differ only in case are
 *  one folder to the server, so they are one option here, in the first spelling seen. */
export interface LabelOptions { folders: string[]; tags: Record<TagGroup, string[]> }
export function optionsIn(docs: readonly DocumentLabels[]): LabelOptions {
  const folders = new Map<string, string>();
  for (const d of docs) if (d.folder && !folders.has(d.folder.toLowerCase())) folders.set(d.folder.toLowerCase(), d.folder);
  return {
    folders: [...folders.values()].sort((a, b) => a.localeCompare(b)),
    tags: perGroup((g) => [...new Set(docs.flatMap((d) => d.tags?.[g] ?? []))].sort((a, b) => a.localeCompare(b))),
  };
}

/** What the filter bar holds: one value per facet, `''` for "any". */
export interface FacetChoice { folder: string; tags: Record<TagGroup, string> }
export const NO_FACETS: FacetChoice = { folder: '', tags: perGroup(() => '') };

export function filterFrom(choice: FacetChoice): DocumentFilter | undefined {
  const tags: DocumentTags = {};
  for (const g of TAG_GROUPS) { const tag = choice.tags[g]; if (tag) tags[g] = [tag]; }
  if (!choice.folder && Object.keys(tags).length === 0) return undefined;
  return { ...(choice.folder ? { folder: choice.folder } : {}), ...(Object.keys(tags).length > 0 ? { tags } : {}) };
}

/** The same meaning as the server's filter, for the list that is already loaded. */
export function matchesFilter(doc: DocumentLabels, filter: DocumentFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.folder !== undefined && doc.folder?.toLowerCase() !== filter.folder.toLowerCase()) return false;
  return TAG_GROUPS.every((g) => {
    const wanted = filter.tags?.[g];
    return !wanted || wanted.some((t) => doc.tags?.[g]?.includes(t) === true);
  });
}
