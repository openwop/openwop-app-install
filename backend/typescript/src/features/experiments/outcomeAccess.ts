/**
 * ADR 0949 D14 — who may read a stored outcome. It is a result, so the routes and a
 * workflow run (`surface.ts`) both ask this one rule, the one the results route uses:
 * a page test's figures come from Analytics. Without it the outcome is left out, and
 * the row says so (`outcomeHidden`) instead of looking like a test with no result.
 */
import type { Experiment } from '../../host/experiments/types.js';
import { featureAccessRefusal, type LaunchSubject } from '../../host/workflowFeatureGate.js';

export type ReadableExperiment = Experiment & { outcomeHidden?: true };

const gated = (e: Experiment): boolean => !!e.outcome && e.surface.kind === 'cms.page';

export async function readableOutcomes(tenantId: string, subject: LaunchSubject, rows: Experiment[]): Promise<ReadableExperiment[]> {
  if (!rows.some(gated) || !(await featureAccessRefusal('analytics', tenantId, subject))) return rows;
  return rows.map((e) => {
    if (!gated(e)) return e;
    const { outcome: _outcome, ...rest } = e;
    return { ...rest, outcomeHidden: true as const };
  });
}

export async function readableOutcome(tenantId: string, subject: LaunchSubject, row: Experiment): Promise<ReadableExperiment> {
  return (await readableOutcomes(tenantId, subject, [row]))[0] ?? row;
}
