/**
 * unique-kill: frontend/react/src/features/campaign-intel/WhatIfPanel.tsx — a budget split sent as a percent, an answer for another plan accepted, or the worst split marked best
 *
 * Campaign Studio INT-05 (part) — compare several budget splits beside a goal plan.
 * The real client runs against a stubbed fetch, so the request is checked.
 *
 * Sabotages (each run, each red): the share sent as a percent reds 1; a missing
 * result read as "no change" reds 4; an answer for a different plan accepted
 * reds 4; a bad share sent on reds 3; the same platform sent on reds 3; the limit
 * dropped reds 5; the worst split marked best reds 2; the model's limit note
 * dropped reds 2; a failure adding a row reds 4.
 * Not tested: the page mounting the panel under a plan, and its reset on a new plan.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '../../../i18n/index.js';
import type { BudgetPlanDto } from '../campaignIntelClient.js';

const fetchMock = vi.fn<typeof fetch>();
const { WhatIfPanel, movedMinor, MAX_SCENARIOS } = await import('../WhatIfPanel.js');

const plan: BudgetPlanDto = {
  verdict: 'feasible', impliedCpaMinor: 5000, expectedConversions: 300, confidence: 'medium',
  platforms: [
    { platform: 'google', allocationMinor: 600000, expectedConversions: 200, historicalCpaMinor: 3000 },
    { platform: 'meta', allocationMinor: 400000, expectedConversions: 100, historicalCpaMinor: 4000 },
  ],
  pacing: [],
};
const goal = { totalBudgetMinor: 1000000, targetConversions: 200, horizonDays: 90 };
const money = (minor: number): string => `$${minor / 100}`;
const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const answer = (expectedConversions: number, delta: number, p: BudgetPlanDto = plan): Response => ok({ plan: p, scenario: { expectedConversions, delta } });
const body = (i: number): Record<string, unknown> => JSON.parse(String(fetchMock.mock.calls[i]![1]!.body)) as Record<string, unknown>;
const add = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Add to comparison' })); };
const setShift = (percent: string, from: string, to: string): void => {
  fireEvent.change(screen.getByLabelText('Share to move (%)'), { target: { value: percent } });
  fireEvent.change(screen.getByLabelText('From'), { target: { value: from } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: to } });
};
const mount = (p: BudgetPlanDto = plan): void => { render(<WhatIfPanel orgId="org-1" plan={p} goal={goal} money={money} />); };

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('INT-05 — compare budget splits', () => {
  it('1. nothing is asked until a split is added; the request carries the goal and the share as a fraction', async () => {
    fetchMock.mockResolvedValue(answer(310, 10));
    mount();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('what-if-row')).toBeNull();
    setShift('25', 'meta', 'google');
    add();
    const row = await screen.findByTestId('what-if-row');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/plan-budget');
    expect(body(0)).toEqual({ orgId: 'org-1', ...goal, scenario: { from: 'meta', to: 'google', pct: 0.25 } });
    expect(row.textContent).toContain('Move 25% of meta to google ($1000)');
    expect(row.textContent).toContain('about 310');
    expect(row.textContent).toContain('10 more');
    expect(screen.getByTestId('what-if-plan').textContent).toContain('about 300');
  });

  it('2. several splits sit side by side; the one with the most conversions is marked, a worse one says fewer', async () => {
    fetchMock.mockResolvedValueOnce(answer(310, 10)).mockResolvedValueOnce(answer(325, 25)).mockResolvedValueOnce(answer(290, -10));
    mount();
    setShift('10', 'meta', 'google'); add();
    await waitFor(() => expect(screen.getAllByTestId('what-if-row')).toHaveLength(1));
    setShift('30', 'meta', 'google'); add();
    await waitFor(() => expect(screen.getAllByTestId('what-if-row')).toHaveLength(2));
    setShift('20', 'google', 'meta'); add();
    await waitFor(() => expect(screen.getAllByTestId('what-if-row')).toHaveLength(3));
    const rows = screen.getAllByTestId('what-if-row');
    expect(rows[0]!.textContent).not.toContain('Most conversions');
    expect(rows[1]!.textContent).toContain('Most conversions');
    expect(rows[2]!.textContent).toContain('10 fewer');
    expect(rows[2]!.textContent).not.toContain('Most conversions');
    expect(screen.getByText(/assume each platform keeps its past cost per conversion/)).toBeTruthy();
    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Remove the split moving 30% of meta to google' }));
    expect(screen.getAllByTestId('what-if-row')).toHaveLength(2);
    expect(screen.getAllByTestId('what-if-row')[0]!.textContent).toContain('Most conversions');
  });

  it('3. a bad share, the same platform twice, or a repeat is refused on the page and never sent', async () => {
    fetchMock.mockResolvedValue(answer(310, 10));
    mount();
    for (const bad of ['0', '101', '']) {
      setShift(bad, 'google', 'meta'); add();
      expect(screen.getByText('Enter a share between 1 and 100.')).toBeTruthy();
    }
    setShift('20', 'google', 'google'); add();
    expect(screen.getByText('Choose two different platforms.')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    setShift('20', 'google', 'meta'); add();
    await screen.findByTestId('what-if-row');
    add();
    expect(screen.getByText('That split is already in the comparison.')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('4. an answer with no result, an answer for a different plan, and a failure each say so and add no row', async () => {
    mount();
    fetchMock.mockResolvedValueOnce(ok({ plan }));
    add();
    expect(await screen.findByText('That split could not be worked out for this plan.')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(answer(400, 20, { ...plan, expectedConversions: 380 }));
    add();
    expect(await screen.findByText('The results behind this plan have changed. Run the plan again, then compare.')).toBeTruthy();
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    add();
    expect(await screen.findByText('The split could not be compared. Nothing was changed.')).toBeTruthy();
    expect(screen.queryByTestId('what-if-row')).toBeNull();
  });

  it('5. the comparison stops at the limit, and a plan with one platform offers no comparison', async () => {
    fetchMock.mockImplementation(async () => answer(305, 5));
    mount();
    for (let i = 1; i <= MAX_SCENARIOS; i += 1) {
      setShift(String(i * 10), 'google', 'meta'); add();
      await waitFor(() => expect(screen.getAllByTestId('what-if-row')).toHaveLength(i));
    }
    expect((screen.getByRole('button', { name: 'Add to comparison' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(`You can compare up to ${MAX_SCENARIOS} splits. Remove one to add another.`)).toBeTruthy();
    cleanup();
    mount({ ...plan, platforms: [plan.platforms[0]!] });
    expect(screen.queryByTestId('what-if')).toBeNull();
  });

  it('the amount moved is rounded the way the server rounds it', () => {
    expect(movedMinor(plan, 'google', 33)).toBe(198000);
    expect(movedMinor({ ...plan, platforms: [{ ...plan.platforms[0]!, allocationMinor: 101 }, plan.platforms[1]!] }, 'google', 50)).toBe(51);
    expect(movedMinor(plan, 'tiktok', 50)).toBe(0);
  });
});
