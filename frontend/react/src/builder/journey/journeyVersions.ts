/**
 * ADR 1254 P1 — the in-flight-by-version reading of a population read: which
 * version is live, how many contacts are still on older ones, and the line a
 * journey shows before a publish. Pure and tiny (the builder imports it
 * statically for the publish line; the strip that renders it is lazy).
 */
import type { WorkflowPopulation } from '../../workflows/fleetInsightsClient.js';

export interface VersionCount { revision: string; version: number; total: number; live: boolean }

/** Published versions with contacts in flight, newest version first. Draft test
 *  runs (a never-published revision) are not a version and are left out. */
export function versionCounts(p: WorkflowPopulation): VersionCount[] {
  return p.byRevision
    .filter((r): r is typeof r & { revision: string; version: number } => typeof r.revision === 'string' && typeof r.version === 'number' && r.total > 0)
    .map((r) => ({ revision: r.revision, version: r.version, total: r.total, live: r.published }))
    .sort((a, b) => b.version - a.version);
}

/** Contacts on a published version other than the live one. */
export function olderVersionTotal(p: WorkflowPopulation): number {
  return versionCounts(p).filter((v) => !v.live).reduce((n, v) => n + v.total, 0);
}

/** Before publishing `head`: the contacts that stay where they are, and the one
 *  version they are on when there is exactly one. Null when nobody is in flight. */
export function stayOnPublish(p: WorkflowPopulation, head: string | undefined): { count: number; version?: number } | null {
  const staying = versionCounts(p).filter((v) => v.revision !== head);
  const count = staying.reduce((n, v) => n + v.total, 0);
  if (count === 0) return null;
  return staying.length === 1 ? { count, version: staying[0]!.version } : { count };
}

/** revision → contacts in flight on it (for the History drawer's rows). */
export function inFlightByRevision(p: WorkflowPopulation): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of p.byRevision) if (r.revision && r.total > 0) out[r.revision] = r.total;
  return out;
}
