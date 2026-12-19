/**
 * ADR 1031 — feature contributions to the demo / example-data program.
 *
 * The host's demo lists (`EXAMPLE_DATA_SEEDERS`, `DEMO_FEATURE_TOGGLE_IDS`,
 * `ACKNOWLEDGED_UNSEEDED`) are hand-kept arrays in host modules. A feature that
 * lives outside this repo (an adopter's `src/adopter/features/<id>/`) cannot
 * edit them, so it DECLARES its part on `BackendFeature.demo` and the registry
 * records it here — the same "feature declares, boot consumes" shape as
 * `registerFeatureDependencies`.
 *
 * A registry module rather than a read of `BACKEND_FEATURES`: the seeding
 * modules would otherwise import the whole feature graph, and the feature graph
 * already imports them.
 *
 * ADR 1241 S4 (user decision Q17) — first-party features now contribute their
 * own seeders here too: every seeder that touched a non-core feature moved out of
 * `host/exampleDataSeeders.ts` into its owning feature. The host keeps the SEED
 * ORDER (`EXAMPLE_DATA_SEED_ORDER`, ids only), so the default distribution seeds
 * in exactly the order it did, and an excluded feature's seeder leaves with it.
 */
import type { ExampleDataSeeder } from './exampleDataSeeders.js';
import type { FeatureDemoContribution } from '../features/types.js';

const byFeature = new Map<string, FeatureDemoContribution>();
let recorded = false;

/** Record one feature's contribution. Re-registering a feature replaces it (hot reload). */
export function registerFeatureDemo(featureId: string, demo: FeatureDemoContribution): void {
  byFeature.set(featureId, demo);
}

/**
 * ADR 1241 S4 — called once by the registry (`features/index.ts`) with the composed
 * list when it loads, so the seeders are known to any caller that loaded the
 * registry, booted app or not. `registerBackendFeatures` still calls
 * `registerFeatureDemo` per feature; that replaces each entry with the same value.
 * Undefined entries are import-cycle holes (composeFeatures.ts) and contribute nothing.
 */
export function recordFeatureDemoContributions(features: ReadonlyArray<{ id: string; demo?: FeatureDemoContribution } | undefined>): void {
  for (const f of features) if (f?.demo) registerFeatureDemo(f.id, f.demo);
  recorded = true;
}

/** Has the registry recorded the composed features' contributions yet? */
export const featureDemoContributionsRecorded = (): boolean => recorded;

/** Feature-contributed seeders, in registration (registry) order. */
export function featureDemoSeeders(): ExampleDataSeeder[] {
  return [...byFeature.values()].flatMap((d) => [...(d.seeders ?? [])]);
}

/** The feature that contributed each seeder id (tests and the slim-distribution check). */
export function featureDemoSeederOwners(): Array<{ seederId: string; featureId: string }> {
  return [...byFeature].flatMap(([featureId, d]) => (d.seeders ?? []).map((s) => ({ seederId: s.id, featureId })));
}

/** ADR 1241 S4 — the `seedEverything` hooks, in registration (registry) order. */
export function featureSeedEverythingHooks(): Array<NonNullable<FeatureDemoContribution['seedEverything']>> {
  return [...byFeature.values()].flatMap((d) => (d.seedEverything ? [d.seedEverything] : []));
}

/** Feature-contributed demo toggles, deduplicated, in registration order. */
export function featureDemoToggleIds(): string[] {
  return [...new Set([...byFeature.values()].flatMap((d) => [...(d.enableToggles ?? [])]))];
}

/**
 * Compose the host seeders with the feature-contributed ones. A seeder whose id
 * collides with another seeder throws: the example-data route selects steps by
 * id, so a duplicate would make one of them unreachable.
 *
 * ADR 1241 S4 — `order` (the host's `EXAMPLE_DATA_SEED_ORDER`) sets the seed order
 * of every seeder it names, host or feature. A HOST seeder it does not name is an
 * error (its position would be undefined). A FEATURE seeder it does not name (an
 * adopter's, ADR 1031) runs after every named one, in registration order, which
 * is what ADR 1031 promised. With no `order`, the ADR 1031 rule applies unchanged:
 * the host seeders in their own order, then the contributed ones.
 */
export function composeExampleDataSeeders(host: readonly ExampleDataSeeder[], order?: readonly string[]): ExampleDataSeeder[] {
  const contributed = featureDemoSeeders();
  const seen = new Set(host.map((s) => s.id));
  for (const s of contributed) {
    if (seen.has(s.id)) throw new Error(`duplicate example-data seeder id '${s.id}' (ADR 1031) — a feature's demo.seeders must not reuse a host or another feature's seeder id`);
    seen.add(s.id);
  }
  if (!order) return [...host, ...contributed];
  const rank = new Map(order.map((id, i) => [id, i]));
  for (const s of host) {
    if (!rank.has(s.id)) throw new Error(`host example-data seeder '${s.id}' is missing from EXAMPLE_DATA_SEED_ORDER (ADR 1241 S4)`);
  }
  const at = (s: ExampleDataSeeder): number => rank.get(s.id) ?? Number.MAX_SAFE_INTEGER;
  const listed = [...host, ...contributed].filter((s) => rank.has(s.id)).sort((a, b) => at(a) - at(b));
  return [...listed, ...contributed.filter((s) => !rank.has(s.id))];
}

/** Test seam. */
export function clearFeatureDemoContributions(): void {
  byFeature.clear();
}
