/**
 * Campaign Studio AGT-02 (part) — what a campaign's AI work has cost so far.
 *
 * Every terminal run carries the host's own cost stamp (`run.metadata.costUsd`, ADR
 * 0476 §1; a caller cannot write it). This folds the stamps of a campaign's runs into
 * one figure for the campaign page. Pure: no clock, no I/O.
 *
 * Three counts ride beside the sum, because a bare total would lie by omission:
 *   - `pricedRuns`   finished runs with a stamp — the runs the sum covers;
 *   - `unpricedRuns` finished runs with NO usable stamp (older runs, or a fork the
 *                    fleet stats exclude). Their cost is unknown, never zero;
 *   - `liveRuns`     runs still going. A run is stamped when it ends, so their cost
 *                    is not in the sum yet.
 * `usd` is null when no run has a stamp: "nothing recorded" is not "$0".
 */
import { isTerminalRunStatus } from '@openwop/openwop';
import { costUsdOf } from '../../host/workflowFleetStats.js';
import type { RunRecord } from '../../types.js';

export interface CampaignAiCost {
  /** Sum of the stamps of the finished, stamped runs; null when there are none. */
  usd: number | null;
  pricedRuns: number;
  unpricedRuns: number;
  liveRuns: number;
}

/** One run's finished cost: its stamp, or null when live or unstamped. */
export function finishedRunCostUsd(run: RunRecord): number | null {
  return isTerminalRunStatus(run.status) ? costUsdOf(run) : null;
}

export function campaignAiCost(runs: readonly RunRecord[]): CampaignAiCost {
  let total = 0;
  let pricedRuns = 0;
  let unpricedRuns = 0;
  let liveRuns = 0;
  for (const run of runs) {
    if (!isTerminalRunStatus(run.status)) { liveRuns += 1; continue; }
    const usd = costUsdOf(run);
    if (usd === null) { unpricedRuns += 1; continue; }
    total += usd;
    pricedRuns += 1;
  }
  return { usd: pricedRuns > 0 ? Number(total.toFixed(6)) : null, pricedRuns, unpricedRuns, liveRuns };
}
