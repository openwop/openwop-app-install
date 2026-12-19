/**
 * Core-shrink Wave 2 (ADR 1241 P5) — the portability kind-provider seam.
 *
 * The RFC 0098 export/import (`features/portability`) carries a few kinds whose
 * owning service lives in an OPTIONAL feature. Portability used to import that
 * feature's service statically (`prompt-template` → `features/prompts`), which kept
 * the feature in every build. Now the owning feature registers a provider for its
 * kind here, from its own `registerRoutes`, and portability asks this seam:
 *
 *  - no provider (the feature is not in this build) → the kind exports nothing and
 *    each imported item is `skipped` with a reason, never `failed` (per-item
 *    isolation is unchanged: the rest of the bundle still imports);
 *  - a provider → it answers exactly as the in-file handler did.
 *
 * The seam lives in host, not in portability, so neither feature imports the other:
 * a build may keep either one without the other.
 *
 * The item shape is structural (it mirrors `features/portability/types.ts`
 * `ExportItem`), so host never imports a feature type.
 */

/** One bundle item, as portability hands it to a provider. */
export interface PortableItem {
  kind: string;
  ref: string;
  dependsOn?: string[];
  payload: Record<string, unknown>;
}

/** What portability lends a provider: the atomic per-item dedup claim
 *  (`portability:import-claims`, owned and erased by portability). */
export interface PortabilityKindContext {
  claimImport(tenantId: string, kind: string, dedupKey: string, ownerUserId?: string): Promise<boolean>;
}

export interface PortabilityKindProvider {
  /** Export this kind's items for a tenant. `caller` is the acting subject (or null
   *  for a system export); a provider MUST drop rows `caller` may not read. */
  exportItems(tenantId: string, caller: string | null): Promise<PortableItem[]>;
  /** Materialize one item into this tenant. */
  importItem(tenantId: string, actor: string, item: PortableItem, ctx: PortabilityKindContext): Promise<{ status: 'imported' | 'skipped'; message?: string }>;
}

const providers = new Map<string, PortabilityKindProvider>();

/** Register the provider for one kind. A later registration replaces the earlier one,
 *  so a repeated `createApp` (tests, hot reload) is idempotent. */
export function registerPortabilityKindProvider(kind: string, provider: PortabilityKindProvider): void {
  providers.set(kind, provider);
}

/** The registered provider, or `undefined` when the owning feature is not in this build. */
export function portabilityKindProvider(kind: string): PortabilityKindProvider | undefined {
  return providers.get(kind);
}

/** Test seam: drop one kind's provider and return a restore function. */
export function __unregisterPortabilityKindProviderForTests(kind: string): () => void {
  const prev = providers.get(kind);
  providers.delete(kind);
  return () => { if (prev) providers.set(kind, prev); };
}
