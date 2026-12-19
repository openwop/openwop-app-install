/**
 * ADR 1254 §3.4 — is this workflow a journey? Derived, never stored: a
 * definition is a journey iff one of its nodes is the journey enrollment guard
 * (`feature.campaign-journeys.nodes.enroll`). No sub-toggle, no metadata flag —
 * remove the enroll node and the builder is the plain builder again.
 *
 * Pure and tiny, so the builder may import it statically; everything else in
 * `builder/journey/` is loaded on demand (`JourneySlots.tsx`).
 */
export const JOURNEY_ENROLL_TYPE_ID = 'feature.campaign-journeys.nodes.enroll';

/** A node's versionless type: the builder's `kind` for a pack node IS its typeId
 *  (`schema/deserialize.ts` strips an `@x.y.z` pin); strip one here too. */
export function baseTypeId(kind: string): string {
  return kind.replace(/@[0-9]+\.[0-9]+\.[0-9]+$/, '');
}

export function isJourneyDefinition(nodes: ReadonlyArray<{ kind: string }>): boolean {
  return nodes.some((n) => baseTypeId(n.kind) === JOURNEY_ENROLL_TYPE_ID);
}
