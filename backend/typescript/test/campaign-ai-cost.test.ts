/**
 * Campaign Studio AGT-02 — the campaign's AI cost so far, folded from its runs' host
 * cost stamps. Pure, so it runs without the app.
 *
 * Sabotage (aiCost.ts), run one at a time: counting a live run's stamp reds 2;
 * treating an unstamped finished run as $0 (priced) reds 3; returning 0 in place of
 * null with no stamps reds 1 and 3; not rounding reds 4.
 */
import { describe, expect, it } from 'vitest';
import { campaignAiCost, finishedRunCostUsd } from '../src/features/campaign-orchestration/aiCost.js';
import type { RunRecord } from '../src/types.js';

let n = 0;
const run = (status: string, metadata?: Record<string, unknown>): RunRecord => ({
  runId: `r${n++}`, tenantId: 't', workflowId: 'wf', status, createdAt: '2026-12-01T00:00:00.000Z',
  ...(metadata ? { metadata } : {}),
} as unknown as RunRecord);

describe('AGT-02 — campaign AI cost', () => {
  it('1. no runs, or no stamped runs: the sum is null, never zero', () => {
    expect(campaignAiCost([])).toEqual({ usd: null, pricedRuns: 0, unpricedRuns: 0, liveRuns: 0 });
    expect(campaignAiCost([run('running'), run('completed')])).toEqual({ usd: null, pricedRuns: 0, unpricedRuns: 1, liveRuns: 1 });
  });

  it('2. finished stamped runs are summed, whatever their outcome; a live run is counted, not summed', () => {
    const runs = [
      run('completed', { costUsd: 0.25 }),
      run('failed', { costUsd: 0.1 }),
      run('cancelled', { costUsd: 0.05 }),
      run('running', { costUsd: 9 }), // a stamp on a live run is not a final cost
      run('waiting-approval'),
    ];
    expect(campaignAiCost(runs)).toEqual({ usd: 0.4, pricedRuns: 3, unpricedRuns: 0, liveRuns: 2 });
    expect(finishedRunCostUsd(runs[0]!)).toBe(0.25);
    expect(finishedRunCostUsd(runs[3]!)).toBeNull();
  });

  it('3. a finished run with no usable stamp is unknown: counted apart, and a real zero is a price', () => {
    const runs = [
      run('completed', { costUsd: 0 }),
      run('completed'),
      run('completed', { costUsd: 'free' }),
      run('completed', { costUsd: -1 }),
      run('completed', { costUsd: Number.NaN }),
    ];
    expect(campaignAiCost(runs)).toEqual({ usd: 0, pricedRuns: 1, unpricedRuns: 4, liveRuns: 0 });
  });

  it('4. the sum is rounded to micro-dollars, so float noise does not show', () => {
    expect(campaignAiCost([run('completed', { costUsd: 0.1 }), run('completed', { costUsd: 0.2 })]).usd).toBe(0.3);
  });
});
