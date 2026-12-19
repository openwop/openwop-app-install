/**
 * Per-tenant pack visibility seam (ADR 0194 Phase 3 / ADR 0022 alt. 4).
 *
 * A tenant (workspace) can curate which INSTALLED packs are available to its
 * AUTHORING surfaces — the builder palette (`GET /node-catalog`), new workflow
 * registration, and the AI workflow-author's closed-world catalog. This is
 * availability curation, NOT runtime deactivation: existing definitions, runs,
 * replay, and `:fork` never consult it (pack presence stays decoupled from any
 * gate, the ARCHITECTURE.md replay invariant).
 *
 * The deny store is host code (`host/packEnablementStore.ts`, core-shrink S10,
 * ADR 1241): it is the default resolver, so a build without the marketplace
 * console still honours every saved deny row. `setDisabledPacksResolver` remains
 * as an override (tests use it). Enablement is curation, not a security gate
 * (feature toggles + RBAC remain the behavior authority).
 */

import { disabledPacks } from './packEnablementStore.js';

export type DisabledPacksResolver = (tenantId: string) => Promise<Set<string>>;

let resolver: DisabledPacksResolver = disabledPacks;

/** Replace the resolver (an override; the default is the host deny store). */
export function setDisabledPacksResolver(fn: DisabledPacksResolver): void {
  resolver = fn;
}

/** Pack names the tenant has disabled for authoring surfaces (empty on resolver
 *  failure — curation must never take down the catalog). */
export async function resolveDisabledPacks(tenantId: string): Promise<Set<string>> {
  try {
    return await resolver(tenantId);
  } catch {
    return new Set(); // fail-open to "nothing hidden" — availability, not authz
  }
}

/** Test-only: restore the default resolver (the host deny store). */
export function __resetDisabledPacksResolver(): void {
  resolver = disabledPacks;
}
