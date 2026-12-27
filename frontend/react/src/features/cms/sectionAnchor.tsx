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
import { deviceAttrs } from './sectionDevices.js';

/** The section's id, plus (PAG-04, ADR 1287) its settings per kind of screen as
 *  `data-owp-*` attributes, which the shared device CSS applies. */
type AnchorAttrs = { 'data-owx-section'?: string } & Record<string, string>;
const attrsFor = (anchor: string | null, devices: Record<string, string>): AnchorAttrs => ({ ...(anchor ? { 'data-owx-section': anchor } : {}), ...devices });

const SectionAnchorContext = createContext<AnchorAttrs>({});

/** The attributes for the root of a section drawn by its own component. */
export function useSectionAnchor(): AnchorAttrs {
  return useContext(SectionAnchorContext);
}

export function SectionAnchor({ sectionId, root, responsive }: { sectionId: string; root: JSX.Element; responsive?: unknown }): JSX.Element {
  const attrs = attrsFor(sectionAnchorId(sectionId), deviceAttrs(responsive));
  if (typeof root.type === 'string') return cloneElement(root, attrs);
  return <SectionAnchorContext.Provider value={attrs}>{root}</SectionAnchorContext.Provider>;
}
