/**
 * ADR 1244 — a section's title heading. An <h2>, except inside the one section the
 * page names as its title (`PageTitleContext`), where it is the page's <h1>. The
 * class carries the look, so the size does not change with the level.
 */
import { createContext, useContext, type ReactNode } from 'react';
import type { FieldMark } from './fieldMarks.js';

export const PageTitleContext = createContext(false);

export function SectionTitle({ id, className, mark, children }: { id?: string | undefined; className: string; mark?: FieldMark; children: ReactNode }): JSX.Element {
  const Tag = useContext(PageTitleContext) ? 'h1' : 'h2';
  return <Tag id={id} className={className} {...mark}>{children}</Tag>;
}
