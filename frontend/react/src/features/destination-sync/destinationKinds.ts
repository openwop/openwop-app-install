/**
 * The destination kinds this UI knows how to name (ADR 0266 / CDP-D).
 *
 * THIS IS A FIXED LIST, NOT A CATALOG. The backend has no destination catalog:
 * `destinationKind` is a free string on each sync, and the only kinds the code treats
 * specially are `openwop-host` (ADR 0289) and `warehouse` (ADR 0292). The rest come from
 * the service's doc comment. The page labels this list as fixed, and a sync whose kind
 * is not on it still displays, under its raw kind with an "unlisted kind" chip, never
 * hidden or coerced. A real catalog would be a backend change with its own ADR.
 */
export const KNOWN_DESTINATION_KINDS = ['webhook', 'crm', 'esp', 'warehouse', 'openwop-host'] as const;
export type KnownDestinationKind = (typeof KNOWN_DESTINATION_KINDS)[number];

export function isKnownDestinationKind(kind: string): kind is KnownDestinationKind {
  return (KNOWN_DESTINATION_KINDS as readonly string[]).includes(kind);
}
