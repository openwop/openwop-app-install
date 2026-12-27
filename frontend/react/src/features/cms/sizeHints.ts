/**
 * ADR 1364 D6 — what goes wrong at one screen size, by section. Read from the drawn
 * frame, so it sees what a visitor would. Hints for the author; they block nothing.
 */
import { sectionInFrame } from './frameSections.js';

export type SizeProblem = 'wide' | 'clipped' | 'target';
export interface SizeHint { sectionId: string; problem: SizeProblem }

/** WCAG 2.2 target size (minimum). */
const TARGET_PX = 24;
/** The editor's own controls, and strips whose text moves through a window on purpose. */
const LEAVE = '.fp-marquee, .cms-cv-chrome, .cms-cv-itembar, .cms-cv-insert, .cms-cv-editor';
const ACTS = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"]:not([data-cms-field])';

const HOLDS = /auto|scroll|hidden|clip/;

const cuts = (overflow: string): boolean => overflow === 'hidden' || overflow === 'clip';
const hasOwnText = (el: Element): boolean => Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '');

export function sizeHints(doc: Document, sectionIds: readonly string[]): SizeHint[] {
  const view = doc.defaultView;
  const width = doc.documentElement.clientWidth;
  if (!view || width === 0) return [];
  const found: SizeHint[] = [];
  sectionIds.forEach((sectionId) => {
    const section = sectionInFrame(doc, sectionId);
    if (!section) return;
    const problems = new Set<SizeProblem>();
    section.querySelectorAll<HTMLElement>('*').forEach((el) => {
      if (problems.size === 3 || el.closest(LEAVE)) return;
      const box = el.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) return; // not drawn, or for screen readers only
      const style = view.getComputedStyle(el);
      if (style.visibility === 'hidden') return;
      const words = hasOwnText(el);
      // Text can run on past its own box, as one long word does.
      const right = words && style.overflowX === 'visible' ? Math.max(box.right, box.left + el.scrollWidth) : box.right;
      if (right > width + 1 || box.left < -1) {
        let held = '';
        for (let up = el.parentElement; up && up !== section.parentElement && !held; up = up.parentElement) held = HOLDS.exec(view.getComputedStyle(up).overflowX)?.[0] ?? '';
        if (!held) problems.add('wide');
        else if (words && cuts(held)) problems.add('clipped');
      }
      if (words && ((cuts(style.overflowX) && el.scrollWidth > el.clientWidth + 1) || (cuts(style.overflowY) && el.scrollHeight > el.clientHeight + 1))) problems.add('clipped');
      // A link in a sentence is as tall as its line; the rule leaves it out.
      if (el.matches(ACTS) && style.display !== 'inline' && (box.width < TARGET_PX || box.height < TARGET_PX)) problems.add('target');
    });
    for (const problem of problems) found.push({ sectionId, problem });
  });
  return found;
}
