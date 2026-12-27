/**
 * ADR 1222 D8 — the registry of reference-target resolvers. A module of its
 * own with no imports, so a feature can register at import time without an
 * import cycle through the orphan scan.
 */
/**
 * ADR 1222 D8 — a target whose live rows are not in its own namespace (the
 * kernel-backed `crm:company`, `crm:deal`, `commerce:product` keep a read-dark
 * legacy store; the rows are `entity:record`). The owning code registers how to
 * resolve an id in a tenant; host code imports no feature (ADR 1176).
 * `holdsRows` feeds the suspect guard; absent, the target never reads suspect.
 */
export interface ReferenceTargetResolver {
  resolve(id: string, tenantId: string): Promise<{ exists: boolean; tenantId?: string }>;
  holdsRows?(): Promise<boolean>;
}
export const TARGET_RESOLVERS = new Map<string, ReferenceTargetResolver>();

export function registerReferenceTargetResolver(namespace: string, resolver: ReferenceTargetResolver): void {
  const prior = TARGET_RESOLVERS.get(namespace);
  if (prior && prior !== resolver) throw new Error(`reference target resolver: "${namespace}" is registered twice`);
  TARGET_RESOLVERS.set(namespace, resolver);
}

/** Test-only. */
export function __unregisterReferenceTargetResolver(namespace: string): ReferenceTargetResolver | undefined {
  const r = TARGET_RESOLVERS.get(namespace);
  TARGET_RESOLVERS.delete(namespace);
  return r;
}
