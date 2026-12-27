/**
 * What the two previews share: where a page's sections stand, and the app's search key. The app's own drawing names a section
 * with `data-section-id`, the visitor's document being edited with `data-cms-section`, and
 * the plain visitor's document with its anchor, `data-owx-section`.
 */
import { sectionAnchorId } from '../../lib/sectionAnchorId.js';

const NAMED = '[data-section-id], [data-cms-section], [data-owx-section]';

const isSection = (el: HTMLElement, id: string): boolean =>
  el.dataset.sectionId === id || el.dataset.cmsSection === id || (el.dataset.owxSection !== undefined && el.dataset.owxSection === sectionAnchorId(id));

/** The outermost element of a section, or null when the preview does not show it. */
export const sectionInFrame = (doc: Document, id: string): HTMLElement | null =>
  Array.from(doc.querySelectorAll<HTMLElement>(NAMED)).find((el) => isSection(el, id)) ?? null;

/** Which of `ids` the element belongs to. */
export function sectionIdAt(at: Element | null, ids: readonly string[]): string | undefined {
  for (let el = at?.closest<HTMLElement>(NAMED); el; el = el.parentElement?.closest<HTMLElement>(NAMED)) {
    const id = ids.find((x) => isSection(el!, x));
    if (id !== undefined) return id;
  }
  return undefined;
}

function openSearch(e: KeyboardEvent): void {
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;
  e.preventDefault();
  window.dispatchEvent(new Event('openwop:cmdk'));
}

/** The app's search opens from inside a preview frame too. Caught on the way in: a text
 *  being edited keeps its other keys to itself. */
export const relaySearchKey = (doc: Document): void => { doc.addEventListener('keydown', openSearch, true); };
