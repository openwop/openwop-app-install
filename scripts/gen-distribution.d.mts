/** Types for scripts/gen-distribution.mjs (consumed by backend tests). */
import type { ClosurePair, AllowlistSite } from './lib/distribution-import-closure.mjs';

/** ADR 1241 Q5 — a feature this distribution shipped in a deployed build and now
 *  excludes, whose subject eraser(s)/exporter(s) keep shipping eraser-only. */
export interface RetainedFeature {
  id: string;
  dir: string;
  /** `src/features/<dir>/subjectData.ts` (package-relative). */
  entry: string | null;
  /** Package-relative files under the feature dir that register an eraser/exporter. */
  registering: string[];
}

/** ADR 1241 Q18 (core-shrink G5) — the adopter's core delta, or null when absent. */
export function loadCoreDelta(path?: string): { add: Record<string, string> } | null;

/** ADR 1241 Q18 — is `core` the released upstream core? Fails closed in a fork. */
export function checkForkCore(opts: {
  root: string;
  core: string[];
  stamp: { core: string[]; coreSha256?: string; commit?: string; version?: string | null } | undefined;
}): { fork: boolean; evidence: string[]; errors: string[]; note: string };

/** ADR 1241 Q18 — pure check of the adopter's core delta. */
export function checkCoreSync(opts: {
  core: string[];
  delta: { add: Record<string, string> } | null;
  registered: Set<string>;
  bundled: Map<string, string>;
  dependsOn?: Record<string, string[]>;
}): string[];

/** ADR 1241 Q18 — `checkCoreSync` over this tree's files (paths overridable for tests). */
export function checkCoreSyncList(opts?: { coreDeltaPath?: string; upstreamCorePath?: string }): {
  errors: string[];
  deltaSize: number;
  coreSize: number;
  note: string;
};

/** ADR 1241 G4 fork overlay — the steward-only ids a fork's `default` excludes
 *  (`distributions/adopter/default-exclude.json`), or null when absent. Throws on a
 *  malformed file or a non-steward-only id. */
export function loadForkDefaultExcludes(path?: string, catalog?: unknown): { exclude: Record<string, string> } | null;

/** #7146 review — throws when `name` is a proofOnly manifest and the tree is a fork (build paths only). */
export function refuseForkProofBuild(name: string, root?: string): void;

/** The committed distribution manifests (`distributions/*.json` minus data files and `__test*`). */
export function committedManifestNames(root?: string): string[];

/** `importClosureAllowlist`, `coreDeltaPath` and `forkDefaultExcludePath` are test seams. */
export function generate(name: string, opts?: { write?: boolean; recording?: boolean; backend?: boolean; importClosureAllowlist?: string; coreDeltaPath?: string; forkDefaultExcludePath?: string }): {
  name: string;
  generated: boolean;
  reason?: string;
  excludedBackend?: string[];
  excludedFrontend?: string[];
  /** The generated registry sources (only when `generated`). */
  backendSource?: string;
  frontendSource?: string;
  /** Core-shrink S8 — the filtered `features/dashboardTiles.registry.ts`. */
  frontendTilesSource?: string;
  /** ADR 1106 D4 — listed guarded sites this build still ships. */
  importClosureGuarded?: ClosurePair[];
  /** ADR 1106 D4 — listed unguarded (backlog) sites this build still ships. */
  importClosureBacklog?: ClosurePair[];
  /** ADR 1241 Q5 — whether the distribution has a shipped-feature ledger. */
  ledger: boolean;
  /** ADR 1241 Q5 — backend feature ids this build composes. */
  composedBackend: string[];
  /** ADR 1241 Q5 — eraser-only retentions. */
  retained: RetainedFeature[];
};

/** ADR 1106 D4 / P3 — today's tree against the import-closure allowlist, exactly. */
export function checkImportClosureList(opts?: { allowlistPath?: string }): {
  unlisted: ClosurePair[];
  stale: AllowlistSite[];
  count: number;
  ceiling: number | undefined;
  errors: string[];
  /** Whether the ceiling records were compared with the base branch, and which. */
  ceilingBase: string;
};

/** ADR 1241 Q5 — the distribution the backend image builds, from Dockerfile text
 *  ('default' when it sets none; null when it cannot be read = treat as slimmed). */
export function backendDistributionFromDockerfile(text: string | null): string | null;
export function backendBuildDistribution(root?: string): string | null;

/** ADR 1241 Q5 — union the set the backend image builds (+ `add`) into the ledger. */
export function recordShipped(name: string, opts?: { now?: Date; commit?: string | null; add?: string[]; backendDistribution?: string | null }): { path: string; added: string[]; backend: string };

/** ADR 1241 Q5 — the deploy-time check; `problems` empty = deployable. */
export function deployCheck(name: string, opts?: { backendDistribution?: string | null }): { problems: string[]; backend: string };

/** ADR 1241 Q5 — committed ledgers: readable, owned by a manifest, append-only vs `baseRef`. */
export function checkShippedLedgers(baseRef?: string): { errors: string[]; notes: string[] };

/** ADR 0630 P3 / ADR 1241 G4 — the steward-only mark (`bundles.json` `stewardOnly`). */
export type StewardOnlyMarks = Record<string, { why: string; inCore?: string }>;

/** ADR 0630 P3 / ADR 1241 G4 — pure catalog check of the steward-only marks. */
export function checkStewardOnly(opts: {
  stewardOnly?: StewardOnlyMarks;
  core: string[];
  bundles?: Record<string, { features?: string[]; sellable?: boolean }>;
  registered: Set<string>;
  /** The exact inCore backlog (scripts/steward-only-incore.ledger.json `ids`). */
  inCoreBacklog?: string[];
}): string[];

/** ADR 0630 P3 / ADR 1241 G4 — steward-only ids manifest `name` would ship
 *  (empty for upstream's own `default`; a fork's `default` is covered). */
export function stewardOnlyShipped(opts: { name: string; excluded: Set<string>; stewardOnly?: StewardOnlyMarks; core: string[]; fork?: boolean }): string[];

/** ADR 0630 P3 / ADR 1241 G4 — the exact, shrink-only inCore backlog. */
export function loadStewardInCoreLedger(path?: string): { ids: string[]; errors: string[] };

/** ADR 1241 D6 / D1.4 (core-shrink G1b + G2) — today's tree against the core
 *  reachability ledger, exactly. `ledgerPath` overrides the ledger (a test seam). */
export function checkCoreReachabilityList(opts?: { ledgerPath?: string }): {
  errors: string[];
  summary: { total: number; host: number; coreFeature: number; transitive: number; hostSites: number; hostByLayer: Record<string, number> };
  closureCount: number;
  unreachableCount: number;
  ceilingBase: string;
};

/** A `distributions/bundles.json`-shaped catalog (P4: core + bundles; ADR 0820
 *  §7 UI: the ordered store `groups` + each bundle's optional `group`). `unknown`
 *  where the checker must reject a malformed value rather than the type system. */
export interface BundleCatalog {
  core?: string[];
  groups?: unknown;
  /** `sellable` (ADR 1241 U7): absent = sellable; only `false` is valid otherwise. */
  bundles?: Record<string, { label?: string; group?: unknown; sellable?: unknown; features?: string[] }>;
  /** ADR 0630 P3 / ADR 1241 G4. */
  stewardOnly?: StewardOnlyMarks;
}

/** A feature.ts source's build-closure edges: `dependsOn` plus `buildRequires`
 *  (ADR 1241 P5 W2d1, build scope only), deduplicated, in that order. */
export function featureBuildDeps(src: string): string[];

/** Validate the bundle catalog's P4 invariants; returns the error list
 *  (empty = valid). Pass an override to test synthetic catalogs.
 *  `frontendStandalone` replaces the reviewed frontend-only standalone table
 *  (id → reason), so a test can witness the frontend-only always-on branch.
 *  `stewardLedgerPath` replaces the steward-only in-core ledger path. */
export function checkBundleCatalog(catalogOverride?: BundleCatalog, opts?: { frontendStandalone?: Record<string, string>; stewardLedgerPath?: string }): string[];

/** The text the always-on rule reads for a registry module: the module whole, or,
 *  when it only re-exports `name`, the target's own `export const` declaration. */
export function featureDefinitionSource(source: string, name: string): string;

/** ADR 0820 §1 alt (b) — toggle id → the backend feature directory that registers it. */
export function toggleCatalog(): Map<string, string>;

/** ADR 0820 §4 — sub-toggle id (a toggle id that is not a feature id) → its parent feature. */
export function subToggleParents(registered?: Set<string>): Map<string, string>;

/** ADR 1031 — feature ids an adopter registers under `src/adopter/features/<id>/` (empty upstream). */
export function adopterFeatureIds(): Set<string>;

/** ADR 1031 — closure violations from adopter features (always included) whose deps `excluded` drops. */
export function adopterClosureViolations(excluded: Set<string>, edges?: Record<string, string[]>): string[];
