/**
 * Feature-bundle catalog reader (ADR 0366 + ADR 0419) — the ONE host-level
 * reader of `distributions/bundles.json`, so both the marketplace catalog
 * projection (`features/marketplace/bundleCatalog.ts`) AND the billing
 * entitlement resolver (`features/billing/billingService.ts`) resolve a
 * bundle → its feature ids WITHOUT importing each other (the ADR 0001 boundary
 * — billing must not depend on the marketplace feature).
 *
 * Pure fs + path; no feature import. Raw parse only — the marketplace module
 * layers toggle-registry enrichment on top; billing needs only the id lists.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { locateRepoRootFromSchemas } from './_repoPath.js';

/** `group` (ADR 0820 §7 UI) — the store goal-group this bundle is shown under;
 *  one of the catalog's `groups`. Optional; validated by `gen-distribution --check`. */
export interface RawBundle { label?: string; group?: string; features: string[] }
export interface RawBundleCatalog {
  core: string[];
  /** ADR 0820 §7 UI — the ordered store goal-group ids (empty when undeclared). */
  groups: string[];
  /** The SELLABLE bundles only. A `"sellable": false` entry is not here. */
  bundles: Record<string, RawBundle>;
  /** ADR 1241 U7 — the `"sellable": false` groupings: build scope only. A
   *  distribution manifest selects one like a bundle (gen-distribution reads the
   *  file itself), but billing, the paywall and the store never see it, so its
   *  features stay ungated exactly as they were while they were core. */
  groupings: Record<string, RawBundle>;
}

interface BundlesFile {
  core?: unknown;
  groups?: unknown;
  bundles?: Record<string, { label?: unknown; group?: unknown; sellable?: unknown; features?: unknown }>;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

/** `<repo>/distributions/bundles.json` — resolved the same way the packs dir is
 *  (sibling of the located schemas dir; `/app/distributions` in the image, the
 *  repo root in dev). */
function bundlesJsonPath(): string {
  return join(locateRepoRootFromSchemas(__dirname), 'distributions', 'bundles.json');
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string') : [];
}

// `bundles.json` is an immutable build artifact — parse it ONCE per process.
// This read is on the entitlement hot path (resolveEntitlements → bundleFeatureIds),
// so a per-call readFileSync+JSON.parse would be wasteful. `undefined` = not yet
// read; `null` = read and absent/malformed.
let cached: RawBundleCatalog | null | undefined;

function loadBundleCatalog(): RawBundleCatalog | null {
  const path = bundlesJsonPath();
  if (!existsSync(path)) return null;
  let parsed: BundlesFile;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as BundlesFile;
  } catch {
    return null;
  }
  const bundles: Record<string, RawBundle> = {};
  const groupings: Record<string, RawBundle> = {};
  for (const [id, def] of Object.entries(parsed.bundles ?? {})) {
    const entry: RawBundle = {
      ...(typeof def.label === 'string' ? { label: def.label } : {}),
      ...(typeof def.group === 'string' ? { group: def.group } : {}),
      features: stringArray(def.features),
    };
    // ADR 1241 U7: only the literal `false` makes a grouping non-sellable
    // (gen-distribution --check refuses any other value), so a typo can never
    // quietly un-paywall a priced bundle.
    if (def.sellable === false) groupings[id] = entry;
    else bundles[id] = entry;
  }
  return { core: stringArray(parsed.core), groups: stringArray(parsed.groups), bundles, groupings };
}

/** Parse `distributions/bundles.json` (memoized per process), or `null` when the
 *  deployment ships none (or it is malformed). Both consumers treat `null` as
 *  "no bundles". */
export function readBundleCatalog(): RawBundleCatalog | null {
  if (cached === undefined) cached = loadBundleCatalog();
  return cached;
}

// The set of every bundled feature id — the "sellable" universe (ADR 0419). A
// feature gates on entitlement iff it belongs to a bundle; core/standalone
// features never do (so the central gate can't over-gate core). Memoized off the
// immutable catalog; on the entitlement hot path.
let bundledSet: Set<string> | undefined;

/** Whether a feature belongs to a sellable bundle (⇒ it is entitlement-gated on
 *  authenticated routes). False for core/standalone features and when no catalog. */
export function isSellableBundleFeature(featureId: string): boolean {
  if (bundledSet === undefined) {
    const cat = readBundleCatalog();
    bundledSet = new Set(cat ? Object.values(cat.bundles).flatMap((b) => b.features) : []);
  }
  return bundledSet.has(featureId);
}

/** The bundle that sells `featureId`, or `undefined` for a core/standalone feature
 *  (strategy §8 funnel attribution). Well-defined: `gen-distribution --check`
 *  refuses an id listed in two places, so a feature has at most one bundle. */
export function bundleOfFeature(featureId: string): string | undefined {
  const cat = readBundleCatalog();
  if (!cat) return undefined;
  for (const [id, b] of Object.entries(cat.bundles)) if (b.features.includes(featureId)) return id;
  return undefined;
}

/** The feature ids in a bundle (empty when the bundle is unknown / no catalog). */
export function bundleFeatureIds(bundleId: string): string[] {
  return readBundleCatalog()?.bundles[bundleId]?.features ?? [];
}

/** Every declared bundle id (empty when no catalog). */
export function knownBundleIds(): string[] {
  const cat = readBundleCatalog();
  return cat ? Object.keys(cat.bundles) : [];
}
