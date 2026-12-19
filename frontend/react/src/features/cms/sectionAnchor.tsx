/**
 * ADR 0951 P1 — puts a public section's stored id on its root element as
 * `data-owx-section`, where the heat-map capture reads it.
 *
 * `SectionAnchor` stamps a root `<section>` it is handed directly, so a new section
 * type or layout needs nothing. A section drawn by its own component with its own
 * hooks (a filterable grid, a calculator) is opaque from here: its root spreads
 * `useSectionAnchor()`. `__tests__/sectionAnchor.test.tsx` renders every section
 * type and fails on one whose root has no id.
 */
import { cloneElement, createContext, useContext } from 'react';
import { sectionAnchorId } from '../../lib/sectionAnchorId.js';

type AnchorAttrs = { 'data-owx-section'?: string };
const attrsFor = (anchor: string | null): AnchorAttrs => (anchor ? { 'data-owx-section': anchor } : {});

const SectionAnchorContext = createContext<string | null>(null);

/** The attribute for the root of a section drawn by its own component. */
export function useSectionAnchor(): AnchorAttrs {
  return attrsFor(useContext(SectionAnchorContext));
}

export function SectionAnchor({ sectionId, root }: { sectionId: string; root: JSX.Element }): JSX.Element {
  const anchor = sectionAnchorId(sectionId);
  if (typeof root.type === 'string') return cloneElement(root, attrsFor(anchor));
  return <SectionAnchorContext.Provider value={anchor}>{root}</SectionAnchorContext.Provider>;
}
