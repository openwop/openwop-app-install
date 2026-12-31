/**
 * ADR 0357 PERF-3 — the goal planner must never put a previous client's money or
 * results under the newly selected client. The real CampaignIntelPage runs; only
 * the client transport is stubbed (typed against its exported shapes).
 *
 * Two guard pairs hold this, by design:
 *  - a COMPLETED plan/error is hidden after a switch by BOTH the render scope
 *    (`planner.orgId === orgId`) and the `[orgId]` effect's `setPlanner(null)`;
 *    either alone suffices (each single-half probe is vacuous), so the probe
 *    breaks both at once.
 *  - a LATE response is dropped by `ownsRequest` = request sequence AND org. The
 *    effect bumps the sequence on every org change, so the org half is redundant
 *    on every reachable path (its single probe is vacuous); the probe breaks both.
 *
 * Red when (sabotage-witnessed, w93): the drafts are not reset on a switch; both
 * render scope and effect reset are dropped; `ownsRequest` always owns (or the
 * sequence half is dropped); a stale request's `finally` clears the busy state.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Anomaly, AttributionReport, BudgetPlanDto, CampaignForecast, BudgetRecommendation, OrgRef, PacingReport } from '../campaignIntelClient.js';

const planBudget = vi.fn();
const saveBudgetPlan = vi.fn();
const saveForecast = vi.fn();
const listPredictions = vi.fn();
vi.mock('../campaignIntelClient.js', async orig => ({
  ...await orig<Record<string, unknown>>(),
  listOrgs: vi.fn(async (): Promise<OrgRef[]> => [{ orgId: 'client-a', name: 'Client A' }, { orgId: 'client-b', name: 'Client B' }]),
  getBudget: vi.fn(async (orgId: string): Promise<BudgetRecommendation> => orgId === 'client-a'
    ? { note: 'Client A overview', totalSpend: 200, projectedRoasGain: 0, reallocations: [{ platform: 'google', currentSpend: 100, suggestedSpend: 140, changeAmount: 40, changePercent: 40, reason: 'Controlled metrics', roas: 5 }] }
    : { note: '', totalSpend: 0, projectedRoasGain: 0, reallocations: [] }),
  getForecast: vi.fn(async (): Promise<CampaignForecast[]> => []), getAnomalies: vi.fn(async (): Promise<Anomaly[]> => []),
  getAttribution: vi.fn(async (): Promise<AttributionReport> => ({ rows: [], email: [], unattributedConversions: 0, currency: 'USD', currencyMixed: false, computedAt: '2026-11-05T00:00:00Z' })),
  getPacing: vi.fn(async (): Promise<PacingReport> => ({ rows: [], unplanned: 0, computedAt: '2026-11-05T00:00:00Z' })),
  planBudget: (...args: unknown[]) => planBudget(...args),
  saveBudgetPlan: (...args: unknown[]) => saveBudgetPlan(...args),
  saveForecast: (...args: unknown[]) => saveForecast(...args),
  listPredictions: (...args: unknown[]) => listPredictions(...args),
}));
vi.mock('../MultiTouchSection.js', () => ({ MultiTouchSection: () => null }));
vi.mock('../CampaignRevenueSection.js', () => ({ CampaignRevenueSection: () => null }));
vi.mock('../ReconciliationSection.js', () => ({ ReconciliationSection: () => null }));
vi.mock('../CustomerCohortsSection.js', () => ({ CustomerCohortsSection: () => null }));
vi.mock('../AdMapSection.js', () => ({ AdMapSection: () => null }));
vi.mock('../ReallocationPlansPanel.js', () => ({ ReallocationPlansPanel: () => null }));
vi.mock('../SpendCapsPanel.js', () => ({ SpendCapsPanel: () => null }));
vi.mock('../AdvicePanel.js', () => ({ AdvicePanel: () => null }));
import { CampaignIntelPage } from '../CampaignIntelPage.js';

function deferred() {
  let resolve!: (value: { plan: BudgetPlanDto }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ plan: BudgetPlanDto }>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function plan(note: string): BudgetPlanDto {
  return { verdict: 'stretch', impliedCpaMinor: 1163, expectedConversions: 86, confidence: 'medium', note,
    platforms: [{ platform: 'google', allocationMinor: 100000, expectedConversions: 86, historicalCpaMinor: 1163 }],
    pacing: [{ week: 1, budgetMinor: 25000, expectedConversions: 22 }] };
}
async function view() {
  render(<MemoryRouter><CampaignIntelPage /></MemoryRouter>);
  await screen.findByRole('button', { name: 'Plan' });
}
function fillAndSubmit() {
  fireEvent.change(screen.getByLabelText('Total budget'), { target: { value: '1000' } });
  fireEvent.change(screen.getByLabelText('Target conversions'), { target: { value: '100' } });
  fireEvent.change(screen.getByLabelText('Days'), { target: { value: '28' } });
  const form = screen.getByLabelText('Total budget').closest('form');
  if (!form) throw new Error('Actual planner form must exist');
  fireEvent.submit(form);
}
async function selectClient(id: string) {
  fireEvent.change(screen.getByRole('combobox', { name: 'Organization' }), { target: { value: id } });
  await screen.findByLabelText('Total budget');
  await waitFor(() => expect(screen.getByText(id === 'client-a' ? 'Client A overview' : 'Not enough data yet')).toBeTruthy());
}
function submitDisabled(): boolean {
  const form = screen.getByLabelText('Total budget').closest('form');
  const button = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!button) throw new Error('Actual planner submit must exist');
  return button.disabled;
}
beforeEach(() => { planBudget.mockReset(); saveBudgetPlan.mockReset(); saveForecast.mockReset(); listPredictions.mockReset(); listPredictions.mockResolvedValue({ predictions: [] }); });
afterEach(cleanup);

it('clears completed result, pacing and client-specific form drafts on organization change', async () => {
  planBudget.mockResolvedValue({ plan: plan('Client A plan') });
  await view(); fillAndSubmit();
  await screen.findByText('Client A plan');
  expect(screen.getByRole('heading', { name: 'Weekly pacing' })).toBeTruthy();
  expect(planBudget).toHaveBeenCalledWith('client-a', { totalBudgetMinor: 100000, targetConversions: 100, horizonDays: 28 });
  await selectClient('client-b');
  expect(screen.queryByText('Client A plan')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Weekly pacing' })).toBeNull();
  expect((screen.getByLabelText('Total budget') as HTMLInputElement).value).toBe('');
  expect((screen.getByLabelText('Target conversions') as HTMLInputElement).value).toBe('');
  expect((screen.getByLabelText('Days') as HTMLInputElement).value).toBe('90');
});

it.each(['success', 'error'] as const)('ignores old client %s and finally while the new client plan is pending', async outcome => {
  const old = deferred(); const current = deferred();
  planBudget.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  await view(); fillAndSubmit(); await selectClient('client-b'); fillAndSubmit();
  await act(async () => { if (outcome === 'success') old.resolve({ plan: plan('Obsolete A plan') }); else old.reject(new Error('Obsolete A error')); });
  expect(screen.queryByText('Obsolete A plan')).toBeNull();
  expect(screen.queryByText('Obsolete A error')).toBeNull();
  expect(submitDisabled()).toBe(true);
  await act(async () => current.resolve({ plan: plan('Current B plan') }));
  expect(screen.getByText('Current B plan')).toBeTruthy();
  expect(submitDisabled()).toBe(false);
});

it('ignores an older same-client request without clearing the current busy state', async () => {
  const old = deferred(); const current = deferred();
  planBudget.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  await view(); fillAndSubmit(); fillAndSubmit();
  await act(async () => old.resolve({ plan: plan('Older same-client plan') }));
  expect(screen.queryByText('Older same-client plan')).toBeNull();
  expect(submitDisabled()).toBe(true);
  await act(async () => current.resolve({ plan: plan('Newest same-client plan') }));
  expect(screen.getByText('Newest same-client plan')).toBeTruthy();
});

it('does not revive the first client request after switching away and back', async () => {
  const old = deferred(); const current = deferred();
  planBudget.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  await view(); fillAndSubmit(); await selectClient('client-b'); await selectClient('client-a'); fillAndSubmit();
  await act(async () => current.resolve({ plan: plan('New A plan') }));
  await act(async () => old.reject(new Error('First A request error')));
  expect(screen.getByText('New A plan')).toBeTruthy();
  expect(screen.queryByText('First A request error')).toBeNull();
});

it('clears a completed client-specific error on scope change', async () => {
  planBudget.mockRejectedValue(new Error('Client A planner unavailable'));
  await view(); fillAndSubmit();
  await screen.findByText('Client A planner unavailable');
  await selectClient('client-b');
  expect(screen.queryByText('Client A planner unavailable')).toBeNull();
});

// Campaign Studio INT-04 — the plan shows a likely range and what its confidence
// rests on. Red when: the range line is dropped or shows the wrong ends; a plan
// with no range does not say so; the days line is dropped, shown for a plan from an
// older backend, or shown for a plan with no platforms.
it('INT-04: shows the likely range and the days of history behind the confidence', async () => {
  planBudget.mockResolvedValueOnce({ plan: { ...plan(''), expectedRange: { low: 50, high: 1200 }, confidenceDays: 20 } });
  await view();
  fillAndSubmit();
  expect((await screen.findByTestId('goal-range')).textContent).toBe('Likely between 50 and 1,200, going by each platform’s worst and best week on record.');
  expect(screen.getByTestId('goal-confidence-days').textContent).toBe('Confidence rests on about 20 days of history per platform, weighted by budget.');
  expect(screen.queryByTestId('goal-no-range')).toBeNull();

  // No range measured: said plainly, never a made-up one. One day reads as one day.
  planBudget.mockResolvedValueOnce({ plan: { ...plan(''), confidenceDays: 1 } });
  fillAndSubmit();
  expect((await screen.findByTestId('goal-no-range')).textContent).toBe('No range yet: a range needs at least two full weeks of history on a platform.');
  expect(screen.queryByTestId('goal-range')).toBeNull();
  expect(screen.getByTestId('goal-confidence-days').textContent).toBe('Confidence rests on about 1 day of history per platform, weighted by budget.');

  // A plan from an older backend carries neither field: no days line.
  planBudget.mockResolvedValueOnce({ plan: plan('') });
  fillAndSubmit();
  await waitFor(() => expect(screen.queryByTestId('goal-confidence-days')).toBeNull());
  expect(screen.getByTestId('goal-no-range')).toBeTruthy();

  // No history at all: neither line, the no-history note stands alone.
  planBudget.mockResolvedValueOnce({ plan: { ...plan(''), platforms: [], pacing: [], confidenceDays: 0, noteCode: 'no_history' } });
  fillAndSubmit();
  await waitFor(() => expect(screen.queryByTestId('goal-no-range')).toBeNull());
  expect(screen.queryByTestId('goal-confidence-days')).toBeNull();
  expect(screen.queryByTestId('goal-range')).toBeNull();
});


// ADR 1305 D1/D2 (INT-03) — limits per platform go to the planner; what they did,
// money left over and falling returns are said in words.
it('ADR 1305: sends the typed limits, says what they did, shows unallocated money and falling returns, and translates a refused limit', async () => {
  const two: BudgetPlanDto = { ...plan(''), platforms: [
    { platform: 'google', allocationMinor: 20000, expectedConversions: 10, historicalCpaMinor: 1000, limit: { maxMinor: 20000, atMin: false, atMax: true }, returns: 'measured', marginalCpaMinor: 2500, highestWeekMinor: 7000, beyondHistory: true },
    { platform: 'meta', allocationMinor: 5000, expectedConversions: 1, historicalCpaMinor: 5000, limit: { minMinor: 5000, atMin: true, atMax: false }, returns: 'not_measured', beyondHistory: false },
  ], unallocatedMinor: 75000 };
  planBudget.mockResolvedValueOnce({ plan: { ...plan(''), platforms: [two.platforms[0]!, two.platforms[1]!].map((p) => ({ platform: p.platform, allocationMinor: 50000, expectedConversions: 5, historicalCpaMinor: p.historicalCpaMinor })) } });
  await view();
  fillAndSubmit();
  const limits = await screen.findByTestId('goal-limits');
  fireEvent.change(screen.getByLabelText('google maximum'), { target: { value: '200' } });
  fireEvent.change(screen.getByLabelText('meta minimum'), { target: { value: '50' } });
  planBudget.mockResolvedValueOnce({ plan: two });
  expect(limits.querySelector('form')).toBeNull(); // inside the planner form, not a second form
  fireEvent.submit(limits.closest('form')!);
  await waitFor(() => expect(planBudget).toHaveBeenCalledTimes(2));
  expect(planBudget.mock.calls[1]![1]).toEqual({ totalBudgetMinor: 100000, targetConversions: 100, horizonDays: 28, limits: [{ platform: 'google', maxMinor: 20000 }, { platform: 'meta', minMinor: 5000 }] });
  const text = (await screen.findByText(/is not allocated/)).textContent ?? '';
  expect(text).toMatch(/^\$750(\.00)? is not allocated: every platform reached its maximum\.$/);
  const google = screen.getByText(/held at its maximum/).closest('li')!.textContent ?? '';
  expect(google).toMatch(/held at its maximum of \$200/);
  expect(google).toContain('More than 1.5× its highest week');
  expect(google).toMatch(/Above \$70(\.00)? a week, each extra conversion has cost about \$25/);
  const meta = screen.getByText(/raised to its minimum/).closest('li')!.textContent ?? '';
  expect(meta).toContain('Falling returns not measured');
  // A refused limit set is said in the page's words, naming the platform.
  planBudget.mockRejectedValueOnce(new (await import('../campaignIntelClient.js')).CampaignIntelError('x', 400, 'budget_limits_invalid', undefined, { reason: 'budget_limits_invalid', limitsReason: 'min_above_max', platform: 'meta' }));
  fireEvent.submit(screen.getByTestId('goal-limits').closest('form')!);
  expect(await screen.findByText('The minimum for meta is above its maximum.')).toBeTruthy();
});

// ADR 1305 D3/D4 (INT-03, INT-06) — keep a plan, then read how saved forecasts did.
it('ADR 1305 P2: saves the shown plan, refreshes the saved list, says how each forecast did, and translates a refused save', async () => {
  planBudget.mockResolvedValueOnce({ plan: plan('') });
  await view();
  fillAndSubmit();
  const form = await screen.findByTestId('save-plan');
  saveBudgetPlan.mockResolvedValueOnce({ prediction: {} });
  const forecastLine = (o: Record<string, unknown>) => o;
  listPredictions.mockResolvedValueOnce({
    accuracy: { finished: 3, inside: 2 },
    predictions: [
      { predictionId: 'p2', orgId: 'client-a', kind: 'forecast', inputs: { horizonDays: 3 }, currency: 'USD', assumptions: [{ code: 'recent_average' }, { code: 'no_seasonality' }],
        historyFrom: '2026-02-01', historyTo: '2026-02-14', windowStart: '2026-03-01', windowEnd: '2026-03-03', createdBy: 'u', createdAt: '2026-03-01T09:00:00Z',
        result: [
          { campaignName: 'Spring', platform: 'meta', creativeFatigue: { detected: false, firstHalfCtr: 0, secondHalfCtr: 0, dropPercent: 0 }, projection: { days: 3, projectedSpend: 30, projectedConversions: 3 }, range: { spend: { low: 20, high: 40 }, conversions: { low: 2, high: 4 } } },
          { campaignName: 'Summer', platform: 'meta', creativeFatigue: { detected: false, firstHalfCtr: 0, secondHalfCtr: 0, dropPercent: 0 }, projection: { days: 3, projectedSpend: 30, projectedConversions: 3 } },
        ],
        outcomes: [
          forecastLine({ campaignName: 'Spring', platform: 'meta', projectedConversions: 3, actual: { spend: 30, conversions: 6 }, inRange: false, pctDiff: 100 }),
          forecastLine({ campaignName: 'Summer', platform: 'meta', projectedConversions: 3, actual: null, reason: 'days_missing' }),
        ] },
    ],
  });
  fireEvent.click(within(form).getByRole('button', { name: 'Save plan' }));
  await waitFor(() => expect(saveBudgetPlan).toHaveBeenCalledTimes(1));
  expect(saveBudgetPlan.mock.calls[0]).toEqual(['client-a', { totalBudgetMinor: 100000, targetConversions: 100, horizonDays: 28 }, undefined]);
  expect(await screen.findByText('Plan saved.')).toBeTruthy();
  expect((await screen.findByTestId('saved-accuracy')).textContent).toBe('The last 3 scored forecasts: 2 were inside the range.');
  const lines = screen.getAllByTestId('saved-forecast-line').map((l) => l.textContent ?? '');
  expect(lines[0]).toContain('likely 2 to 4 conversions');
  expect(lines[0]).toContain('Actual: 6 conversions');
  expect(lines[0]).toContain('+100% against the forecast');
  expect(lines[0]).toContain('Outside the range');
  expect(lines[1]).toContain('Not scored: some days of the period have no data.');
  expect(lines[1]).not.toContain('Actual');
  expect(screen.getByText('Assumes: recent averages carry on; no seasonal change.')).toBeTruthy();
  // A refused save is said in the page's words.
  saveBudgetPlan.mockRejectedValueOnce(new (await import('../campaignIntelClient.js')).CampaignIntelError('x', 400, 'currency_mixed', undefined, { reason: 'currency_mixed' }));
  fireEvent.click(within(screen.getByTestId('save-plan')).getByRole('button', { name: 'Save plan' }));
  expect(await screen.findByText('This client spends in more than one currency, so it cannot be saved as one figure.')).toBeTruthy();
});

