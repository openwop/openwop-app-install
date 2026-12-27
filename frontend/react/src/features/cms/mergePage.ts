/**
 * One person's unsaved edits on top of a page somebody else saved meanwhile: field by
 * field, and section by section. Two people on different sections both keep their work.
 */
import { mergeEdits, type Merged } from '../../lib/mergeEdits.js';
import type { Page, Section } from './cmsClient.js';

export const EDITABLE_FIELDS = ['title', 'slug', 'sections', 'tags', 'kind', 'category', 'authorId', 'siteNav'] as const;
type Field = (typeof EDITABLE_FIELDS)[number];

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Null when both changed one section, both rearranged the page differently, or one
 *  removed a section the other changed: a person decides those. */
export function mergeSections(mine: Section[], base: Section[], current: Section[]): Section[] | null {
  const ids = (list: Section[]): string[] => list.map((s) => s.sectionId);
  const [m, b, c] = [mine, base, current].map((list) => new Map(list.map((s) => [s.sectionId, s]))) as [Map<string, Section>, Map<string, Section>, Map<string, Section>];
  const mineArranged = !same(ids(mine), ids(base));
  if (mineArranged && !same(ids(current), ids(base)) && !same(ids(mine), ids(current))) return null;
  const kept = mineArranged ? mine : current;
  for (const s of base) {
    const other = mineArranged ? c.get(s.sectionId) : m.get(s.sectionId);
    if (!kept.some((k) => k.sectionId === s.sectionId) && other && !same(other, s)) return null;
  }
  const out: Section[] = [];
  for (const { sectionId: id } of kept) {
    const [x, was, y] = [m.get(id), b.get(id), c.get(id)];
    if (x && y && !same(x, was) && !same(y, was) && !same(x, y)) return null;
    const next = !y || (x && !same(x, was)) ? x : y;
    if (next) out.push(next);
  }
  return out;
}

export function mergePage(mine: Page, base: Page | null, current: Page): Merged<Page, Field> {
  const merged = mergeEdits<Page, Field>(mine, base, current, EDITABLE_FIELDS);
  if (!base || !merged.both.includes('sections')) return merged;
  const sections = mergeSections(mine.sections, base.sections, current.sections);
  return sections ? { value: { ...merged.value, sections }, both: merged.both.filter((k) => k !== 'sections') } : merged;
}
