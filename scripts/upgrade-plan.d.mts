/** Types for scripts/upgrade-plan.mjs (consumed by backend tests). */
export interface ReleaseEntry {
  version: string;
  date: string;
  requiredStop: boolean;
  requiredStopReason: string | null;
  rollingSafe: boolean;
  rollingUnsafeReason: string | null;
  schemaVersion: { sqlite: number; postgres: number };
  appMigrationVersion: number;
  breakingConfig: string[];
  notes: string;
  /** ADR 1164 — ids of data conversions this release starts. */
  backfills?: string[];
  /** ADR 1164 — things only the operator can do for this release. */
  operatorActions?: string[];
  /** ADR 1164 — conversions that must be done before this release boots. */
  requiresBackfills?: string[];
  /** ADR 1201 D8 — why this release changed HOW migrations run; joins the fixture set. */
  migrationRunnerChange?: string | null;
}

/** ADR 1235 E2 — a conversion whose code a contract release deleted. */
export interface RetiredBackfill {
  id: string;
  /** The release that stopped registering it. */
  retiredIn: string;
  /** The required stop it finishes on (`finishOnFor(releases, retiredIn, id)`). */
  finishOn: string;
}

export interface ReleaseManifest {
  latest: string;
  releases: ReleaseEntry[];
  retiredBackfills?: RetiredBackfill[];
  [k: string]: unknown;
}

export function retiredBackfillProblems(manifest: unknown): string[];

export interface UpgradeStep {
  from: string;
  to: string;
  requiredStop: boolean;
  requiredStopReason: string | null;
  stopOldBinary: boolean;
  stopOldBinaryBecause: string[];
  backupFirst: true;
  schema: { sqlite: [number, number]; postgres: [number, number]; app: [number, number] };
  operatorActions: string[];
  backfills: string[];
  /** ADR 1215 D4 — conversions a release in this hop requires done, and the stop they finish on. */
  requires: { id: string; requiredBy: string; finishOn: string | null }[];
  releaseNotes: string[];
}

export interface UpgradePlan {
  from: string;
  to: string;
  steps: UpgradeStep[];
}

export class PlanError extends Error {}
export function compareVersions(a: string, b: string): number;
export const UPGRADING_NOTES_FROM: string;
export function upgradingNotesProblems(manifest: unknown, changelog: string, opts?: { from?: string }): string[];
export function validateReleases(manifest: unknown): string[];
export function planUpgrade(manifest: ReleaseManifest, from: string, to?: string): UpgradePlan;
export function formatPlan(plan: UpgradePlan): string;
export function readManifest(path?: string): ReleaseManifest;
export interface FixtureRelease {
  version: string;
  reasons: string[];
}
export function fixtureSet(manifest: ReleaseManifest): FixtureRelease[];

/** ADR 1215 D9 — SQLite's ladder ends this many steps above Postgres's. */
export const LADDER_OFFSET: number;
/** ADR 1215 D9 — the ladder rule applies to releases newer than this one. */
export const LADDER_RULE_AFTER: string;
export function ladderProblem(sqlite: unknown, postgres: unknown): string | null;
export function finishOnFor(releasesOldestFirst: ReleaseEntry[], requiredBy: string, id: string): string | null;

/** ADR 1215 D3 — the unreleased release's manifest fields (`releases.next.json`). */
export interface NextReleaseFragment {
  _comment?: string;
  after: string;
  backfills?: string[];
  operatorActions?: string[];
  requiresBackfills?: string[];
  migrationRunnerChange?: string | null;
  [k: string]: unknown;
}
export function readNextFragment(path?: string): NextReleaseFragment;
export function previewNextRelease(manifest: ReleaseManifest, fragment: NextReleaseFragment): ReleaseManifest;
/** ADR 1215 D3 — what the cut entry is missing from the fragment written before it. */
export function fragmentMergeProblems(manifest: ReleaseManifest, before: unknown): string[];
export function validateNextFragment(manifest: ReleaseManifest, fragment: unknown): string[];
