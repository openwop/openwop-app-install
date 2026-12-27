/** Types for scripts/lib/core-reachability.mjs (ADR 1241 D6 / D1.4; consumed by backend tests). */

export type ReachKind = 'host' | 'core-feature' | 'transitive';

export interface ReachLayerSpec {
  layer: string;
  /** Repo-relative source root. */
  srcDir: string;
  /** Repo-relative feature registry (never entered by the walk). */
  registry: string;
  /** Repo-relative boot entry modules. */
  entries: string[];
}

export interface CoreReachabilityLayer {
  layer: string;
  /** Feature ids the boot walk (R_entry, registry excluded) touches. */
  entryFeatures: Set<string>;
  /** Feature ids a core-only build (R_core) touches. */
  coreFeatures: Set<string>;
  /** Non-core feature id → how R_core first reaches it. */
  via: Map<string, ReachKind>;
  /** Non-core feature id → repo-relative host modules that import it directly. */
  hostSites: Map<string, string[]>;
}

export interface CoreReachabilityAnalysis {
  layers: CoreReachabilityLayer[];
}

export interface CeilingRecord {
  date: string;
  count: number;
  why: string;
}

export interface CoreReachabilityLedger {
  coreClosure: { ceilingHistory: CeilingRecord[]; features: Record<string, { via: Record<string, ReachKind>; why: string }> };
  unreachableCore: { ceilingHistory: CeilingRecord[]; features: Record<string, { why: string; disposition: "stays" | "moves" }> };
}

export const LAYERS: ReachLayerSpec[];
export function resolveSpecifier(fromFile: string, spec: string): string | null;
export function moduleGraph(srcDir: string): Map<string, Set<string>>;
export function reach(graph: Map<string, Set<string>>, entries: string[], stop?: (file: string) => boolean): { seen: Set<string>; parent: Map<string, string> };
/** The files a walk from `entries` reaches, without building the graph. */
export function reachedFiles(srcDir: string, entries: string[], stop?: (file: string) => boolean): Set<string>;
/** `entryReachableIds(analyzeCoreReachability(…))` without the full analysis. */
export function bootReachableIds(opts: { root: string; layers?: ReachLayerSpec[] }): Set<string>;
export function featureOwner(featuresDir: string, dirToId: Map<string, string>): (abs: string) => string | null;
export function registryEntryModules(registryFile: string): Array<{ id: string; file: string }>;
export function analyzeCoreReachability(opts: { root: string; core: string[]; layers?: ReachLayerSpec[] }): CoreReachabilityAnalysis;
export function loadCoreReachabilityLedger(path: string): CoreReachabilityLedger;
export function checkCoreReachability(opts: { analysis: CoreReachabilityAnalysis; core: string[]; ledger: CoreReachabilityLedger }): {
  errors: string[];
  closure: Map<string, Record<string, ReachKind>>;
  unreachable: string[];
};
export function summarize(analysis: CoreReachabilityAnalysis): { total: number; host: number; coreFeature: number; transitive: number; hostSites: number; hostByLayer: Record<string, number> };
export function entryReachableIds(analysis: CoreReachabilityAnalysis): Set<string>;
