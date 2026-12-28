/**
 * ADR 1031 P2 — the pure halves of the feature-declared ratchet seams
 * (`durableListSites`, `hostExtSeveralHandles`, `crossTenantUncoveredRoutes`).
 * The ratchets collect declarations with `collectFeatureRatchetDeclarations`
 * and pass them through these, so the merge, duplicate and stale rules are one
 * implementation, witnessed by test/adr1031-feature-ratchet-seams.test.ts.
 */
import type { BackendFeature, FeatureRatchetDeclarations } from '../../src/features/types.js';
import type { CollectedRatchetDeclarations } from './featureRatchetDeclarations.js';

type MapKey = 'durableListSites' | 'hostExtSeveralHandles' | 'crossTenantUncoveredRoutes';
type ValueOf<K extends MapKey> = NonNullable<FeatureRatchetDeclarations[K]>[string];

/** Only an adopter package may declare these. A first-party feature fixes its
 *  code or adds a reviewed row to the ratchet's own host table, which sits
 *  under that table's ceiling; a first-party declaration would escape it. */
export const ADOPTER_ONLY_ROOT = 'adopter/features/';

/**
 * Merge one declaration map across every feature. `scopeToFeature` prefixes each
 * key with the feature's src-relative directory (for file-keyed maps). A key
 * declared by two features throws: one owner per exception. A declaration from
 * outside `src/adopter/features/` throws: these maps are adopter-only.
 */
export function mergeFeatureDeclarations<K extends MapKey>(
  collected: readonly Pick<CollectedRatchetDeclarations, 'srcRel' | 'declarations'>[],
  key: K,
  scopeToFeature = false,
): Record<string, ValueOf<K>> {
  const out: Record<string, ValueOf<K>> = {};
  const owner: Record<string, string> = {};
  for (const d of collected) {
    const entries = Object.entries(d.declarations[key] ?? {});
    if (entries.length && !d.srcRel.startsWith(ADOPTER_ONLY_ROOT)) {
      throw new Error(`${key} is adopter-only (ADR 1031 addendum), but first-party ${d.srcRel} declares ${entries.length}: fix the code, or add a reviewed row to the ratchet's host table, under its ceiling`);
    }
    for (const [k, v] of entries) {
      const full = scopeToFeature ? `${d.srcRel}/${k}` : k;
      if (full in out) throw new Error(`${key}: '${full}' is declared by both ${owner[full]} and ${d.srcRel}`);
      out[full] = v as ValueOf<K>;
      owner[full] = d.srcRel;
    }
  }
  return out;
}

/** Declared keys that no longer match anything live (a ghost exception). */
export function staleDeclarations(declared: Readonly<Record<string, unknown>>, isLive: (key: string) => boolean): string[] {
  return Object.keys(declared).filter((k) => !isLive(k)).sort();
}

/** Declared entries whose reason is too short to say anything. */
export function reasonlessDeclarations(declared: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(declared)
    .filter(([, v]) => {
      const why = typeof v === 'string' ? v : Array.isArray(v) ? v[1] : '';
      return typeof why !== 'string' || why.trim().length <= 10;
    })
    .map(([k]) => k)
    .sort();
}

/**
 * Issue 6760 — declared keys the declaring package does not own, as `<package>: <key>`.
 * `owns` answers from what the package's code DOES (routes it registered, stores its
 * source builds), never from the key's spelling: a package's routes share no prefix, and a
 * package may build a second handle on a host store.
 */
export function unownedDeclarations(
  collected: readonly Pick<CollectedRatchetDeclarations, 'srcRel' | 'declarations'>[],
  key: 'hostExtSeveralHandles' | 'crossTenantUncoveredRoutes',
  owns: (srcRel: string, key: string) => boolean,
): string[] {
  return collected.flatMap((d) => Object.keys(d.declarations[key] ?? {}).filter((k) => !owns(d.srcRel, k)).map((k) => `${d.srcRel}: ${k}`)).sort();
}

/**
 * Record which routes each feature registers: wraps `registerRoutes` so the app's routes
 * are read before and after it. Call it BEFORE the app boots. `restore` puts the features
 * back. `dirs[i]` is the package directory of `features[i]`.
 */
export function recordRegisteredRoutes<A>(
  features: readonly Pick<BackendFeature, 'registerRoutes'>[],
  dirs: readonly string[],
  routesOf: (app: A) => readonly string[],
): { ownsRoute: (srcRel: string, route: string) => boolean; restore: () => void } {
  const owned = new Map<string, Set<string>>();
  const undo = features.map((f, i) => {
    const original = f.registerRoutes;
    f.registerRoutes = (deps) => {
      const app = deps.app as A;
      const before = new Set(routesOf(app));
      original.call(f, deps);
      owned.set(`${ADOPTER_ONLY_ROOT}${dirs[i]}`, new Set(routesOf(app).filter((r) => !before.has(r))));
    };
    return () => { f.registerRoutes = original; };
  });
  return { ownsRoute: (srcRel, route) => owned.get(srcRel)?.has(route) ?? false, restore: () => { for (const u of undo) u(); } };
}

/** Whether one of a package's source files builds a store and names `namespace` as a string
 *  (directly, or through a constant in that file). */
export function buildsNamespace(sources: readonly string[], namespace: string): boolean {
  return sources.some((s) => /\bnew DurableCollection\b/.test(s) && [`'${namespace}'`, `"${namespace}"`, `\`${namespace}\``].some((q) => s.includes(q)));
}
