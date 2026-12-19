/**
 * ADR 0476 — fleet insights + pre-run cost estimate client. A separate module
 * (not workflowsClient) for the same reason as the debug client: the chat
 * entry chunk imports workflowsClient, and these are dashboard/builder reads.
 */

import { authedHeaders, config, fetchOpts } from '../client/config.js';

export interface WorkflowStatsRow {
  workflowId: string;
  runs: number;
  completed: number;
  failed: number;
  cancelled: number;
  active: number;
  successRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  costUsdTotal: number;
  costUsdMedian: number | null;
  costDaily: Array<{ day: string; usd: number }>;
  /** ADR 1235 D2 — older forks left out of the cost figures (absent from an older backend). */
  excludedV1Forks?: number;
  topFailures: Array<{ nodeId: string; label?: string; count: number }>;
  nodeFailures: Array<{ nodeId: string; count: number }>;
  lastRunAt: string | null;
}

export interface FleetStats {
  rowsConsidered: number;
  truncated: boolean;
  sinceOldest: string | null;
  workflows: WorkflowStatsRow[];
}

/** The caller's tenant fleet stats — ONE bounded aggregation; the window is
 *  disclosed so callers label it honestly. Throws on non-OK. */
export async function fetchFleetStats(): Promise<FleetStats> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/workflows/stats`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`stats_${res.status}`);
  return (await res.json()) as FleetStats;
}

/** ADR 1254 P1 — the "here now" read: a workflow's in-flight runs per revision
 *  and node. `version` is the publish order (absent = never published, e.g. draft
 *  test runs); `truncated` = the server's group cap was hit. */
export interface WorkflowPopulation {
  workflowId: string;
  asOf: string;
  truncated: boolean;
  byRevision: Array<{
    revision: string | null;
    version?: number;
    published: boolean;
    total: number;
    byNode: Record<string, { waiting: number; running: number }>;
  }>;
}

/** The caller-readable in-flight counts of one owned workflow. Throws on non-OK. */
export async function fetchWorkflowPopulation(workflowId: string): Promise<WorkflowPopulation> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/workflows/${encodeURIComponent(workflowId)}/population`,
    fetchOpts({ headers: authedHeaders() }),
  );
  if (!res.ok) throw new Error(`population_${res.status}`);
  return (await res.json()) as WorkflowPopulation;
}

/** ADR 1254 P1 — the per-node "here now" counts (waiting + running) of ONE
 *  revision, keyed by builder node id. */
export function populationHeat(p: WorkflowPopulation, revision: string | null): Record<string, number> {
  const row = p.byRevision.find((r) => r.revision === revision);
  const heat: Record<string, number> = {};
  for (const [nodeId, c] of Object.entries(row?.byNode ?? {})) {
    const n = c.waiting + c.running;
    if (n > 0) heat[nodeId] = n;
  }
  return heat;
}

/** ADR 1254 P1 — which revision the canvas shows: the builder's head when the
 *  read knows it, else the published one. */
export function populationHeadRevision(p: WorkflowPopulation, head: string | undefined): string | null {
  if (head && p.byRevision.some((r) => r.revision === head)) return head;
  return p.byRevision.find((r) => r.published)?.revision ?? head ?? null;
}

export interface WorkflowCostEstimate {
  historical?: { medianUsd: number; p95Usd: number; samples: number };
  static?: {
    floorUsd: number;
    aiNodes: number;
    assumptions: { tokensPerNode: { input: number; output: number }; model: string; ratePer1k: { input: number; output: number } };
  };
}

/** Pre-run estimate for an owned workflow. Null on any failure — the
 *  estimate is contextual, never blocking. */
export async function fetchWorkflowEstimate(workflowId: string): Promise<WorkflowCostEstimate | null> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/workflows/${encodeURIComponent(workflowId)}/estimate`,
    fetchOpts({ headers: authedHeaders() }),
  );
  if (!res.ok) return null;
  return (await res.json()) as WorkflowCostEstimate;
}
