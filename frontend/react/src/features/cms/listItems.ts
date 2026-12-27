/** ADR 1364 D4, D5 — add, move and remove an item of a section's list. The form and the
 *  page share these, so an item made in either is the same. */
import type { SectionField } from './cmsSectionFields.js';

type Item = Record<string, unknown>;

/** A new item, with a name of its own when others refer to items of this list by name. */
export function newItem(shape: Readonly<Record<string, SectionField>>, items: readonly unknown[]): Item {
  const idKey = ['id', 'key'].find((k) => shape[k]?.kind === 'ref');
  if (!idKey) return {};
  const taken = new Set(items.map((x) => (x as Item | null)?.[idKey]));
  let n = items.length + 1;
  while (taken.has(`item-${n}`)) n += 1;
  return { [idKey]: `item-${n}` };
}

/** `items` with the one at `i` moved by one place, or null at the end of the list. */
export function movedItem(items: readonly unknown[], i: number, by: -1 | 1): unknown[] | null {
  if (i + by < 0 || i + by >= items.length) return null;
  const next = [...items];
  [next[i], next[i + by]] = [next[i + by], next[i]];
  return next;
}

/** The list item a field belongs to: the innermost one its address passes through. */
export function itemOf(path: string): { list: string; index: number } | null {
  const m = /^(.*)\/(\d+)\/[^/]+$/.exec(path) ?? /^(.*)\/(\d+)\//.exec(path);
  return m ? { list: m[1]!, index: Number(m[2]) } : null;
}
