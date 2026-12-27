/**
 * ADR 1364 D1 — which field an element shows, for editing on the page. Only the
 * editor's canvas turns the marks on; a published page never carries them.
 */
import { createContext, createElement, Fragment, useContext, type ReactNode } from 'react';

export const FieldMarksContext = createContext(false);
export type FieldMark = { 'data-cms-field'?: string } | undefined;

/** `f('columns/2/title')` — the mark to spread on the element that shows that field
 *  (ADR 1361 D4's address), or nothing outside the canvas. */
export function useFieldMarks(): (path: string) => FieldMark {
  return useContext(FieldMarksContext) ? mark : none;
}
const mark = (path: string): FieldMark => ({ 'data-cms-field': path });
const none = (): FieldMark => undefined;

/** Words that share an element with others: an element of their own on the canvas, and
 *  bare text everywhere else, so published markup does not change. */
export function MarkedWords({ path, children }: { path: string; children: ReactNode }): JSX.Element {
  const mark = useFieldMarks()(path);
  return mark && children ? createElement('span', mark, children) : createElement(Fragment, null, children);
}

/** The place of `item` in the stored list. Renderers leave out unfinished items, so the
 *  place on the page is not the place in the data. */
export const placeIn = (list: unknown, item: unknown): number => (Array.isArray(list) ? list.indexOf(item) : -1);
