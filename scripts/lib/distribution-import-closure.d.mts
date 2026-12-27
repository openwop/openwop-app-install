/** Types for scripts/lib/distribution-import-closure.mjs (ADR 1106 D4; consumed by backend tests). */

export interface ImportEdge {
  /** Repo-relative importer path (forward slashes). */
  file: string;
  line: number;
  /** The import specifier as written. */
  spec: string;
  /** The feature id whose package the specifier resolves into. */
  target: string;
  /** The importer's own feature id, or null for code outside a feature package. */
  from: string | null;
  /** The importer lives under `src/adopter/` (ADR 1031). */
  adopter: boolean;
  /** An `import('…')` rather than a static import. */
  dynamic: boolean;
}

/** One (file, feature) edge, with every line that makes it. */
export interface ClosurePair {
  file: string;
  feature: string;
  lines: number[];
}

export interface AllowlistSite {
  file: string;
  feature: string;
  guarded: boolean;
  guard?: string;
  test?: string;
}

export interface ImportClosureAllowlist {
  ceilingHistory: Array<{ date: string; count: number; why: string }>;
  auditCore: Record<string, string>;
  /** Keyed `${file}\u0000${feature}`. */
  sites: Map<string, AllowlistSite>;
}

export function registryDirToId(registrySource: string): Map<string, string>;
export function scanImportEdges(opts: { root: string; srcDir: string; registryFile: string; featureImportersOnly?: boolean; alsoRegistries?: string[] }): ImportEdge[];
export function scanTree(root: string): ImportEdge[];
export function declaredDependency(dependsOn: Record<string, string[]>): (from: string | null, target: string) => boolean;
export function closureEdges(edges: ImportEdge[], excluded: Set<string>, declared?: (from: string | null, target: string) => boolean): ClosurePair[];
export function loadImportClosureAllowlist(path: string, root?: string): ImportClosureAllowlist;
export function checkImportClosure(opts: {
  edges: ImportEdge[];
  excluded: Set<string>;
  declared: (from: string | null, target: string) => boolean;
  allowlist: ImportClosureAllowlist;
}): { violations: ClosurePair[]; guarded: ClosurePair[]; backlog: ClosurePair[] };
export function checkImportClosureInventory(opts: {
  edges: ImportEdge[];
  universe: Set<string>;
  declared: (from: string | null, target: string) => boolean;
  allowlist: ImportClosureAllowlist;
}): { unlisted: ClosurePair[]; stale: AllowlistSite[]; count: number; ceiling: number | undefined; errors: string[] };
/** Text-level superset test: may `src` hold a relative specifier `keeps` accepts (or an escaped one)? Gates the AST parse only. */
/** Every relative specifier `moduleEdges(src)` can return, or null when only the parse can say. */
export function relativeSpecifierCandidates(src: string): string[] | null;
export function mayHaveCrossFeatureEdge(src: string, keeps: (spec: string) => boolean): boolean;
export function moduleEdges(src: string, fileName: string): Array<{ spec: string; pos: number; line: number; dynamic: boolean }>;
export function ceilingHistoryPrefixErrors(
  committed: { ceilingHistory?: Array<{ date: string; count: number; why: string }> } | undefined,
  current: Array<{ date: string; count: number; why: string }>,
): string[];
export function formatViolations(name: string, violations: ClosurePair[]): string;
