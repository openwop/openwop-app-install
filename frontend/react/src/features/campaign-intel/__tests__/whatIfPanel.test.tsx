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
 * ADR 1305 P3: a split's range, the limits it crosses and spend past history are
 * shown, and the advice panel (AdvicePanel.tsx) shows each rule's advice, evidence
 * and where to act.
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
    expect(screen.getByText(/use the plan's own model/)).toBeTruthy();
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

  // ADR 1305 D1 — the real client keeps the server's refusal details, so the
  // page can say which limit failed in its own words.
  it('a refused limit set keeps its reason and platform through the real client', async () => {
    const { planBudget, CampaignIntelError } = await import('../campaignIntelClient.js');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'validation_error', message: 'nope', details: { reason: 'budget_limits_invalid', limitsReason: 'min_above_max', platform: 'meta' } }), { status: 400, headers: { 'content-type': 'application/json' } }));
    const err = await planBudget('org-1', { ...goal, limits: [{ platform: 'meta', minMinor: 2, maxMinor: 1 }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CampaignIntelError);
    expect((err as InstanceType<typeof CampaignIntelError>).details).toMatchObject({ limitsReason: 'min_above_max', platform: 'meta' });
    expect(body(0).limits).toEqual([{ platform: 'meta', minMinor: 2, maxMinor: 1 }]);
  });

  // ADR 1305 P3 — the split is worked out on the plan's model: its range beside the
  // plan's, and a limit crossed or spend past history said on the row.
  it('6. a split shows its range, the limit it crosses and spend past history; an older answer shows neither', async () => {
    const ranged: BudgetPlanDto = { ...plan, expectedRange: { low: 250, high: 340 } };
    fetchMock.mockResolvedValueOnce(ok({ plan: ranged, scenario: {
      expectedConversions: 310, delta: 10, range: { low: 260, high: 355 },
      limits: [{ platform: 'google', bound: 'max', limitMinor: 700000, allocationMinor: 760000 }], beyondHistory: ['google'],
    } }));
    mount(ranged);
    setShift('40', 'meta', 'google'); add();
    const row = await screen.findByTestId('what-if-row');
    expect(within(row).getByTestId('what-if-range').textContent).toBe('likely 260–355');
    expect(within(row).getByTestId('what-if-limit').textContent).toBe("Over google's maximum of $7000 ($7600)");
    expect(within(row).getByTestId('what-if-beyond').textContent).toBe('More than ever spent in a week on google, so less certain.');
    expect(screen.getByTestId('what-if-plan').textContent).toContain('likely 250–340');
    cleanup();
    fetchMock.mockResolvedValueOnce(answer(310, 10));
    mount();
    setShift('40', 'meta', 'google'); add();
    const old = await screen.findByTestId('what-if-row');
    expect([within(old).queryByTestId('what-if-range'), within(old).queryByTestId('what-if-limit'), within(old).queryByTestId('what-if-beyond')]).toEqual([null, null, null]);
  });

  // ADR 1305 D5 — the advice panel: the rule's advice, its evidence, and where to act.
  it('7. advice shows each advised campaign with its evidence and where to act; the rest are counted', async () => {
    const { AdvicePanel, adviceHref } = await import('../AdvicePanel.js');
    const { MemoryRouter } = await import('react-router-dom');
    const ev = (metric: string, value: number, compareTo: number | null) => ({ metric, value, compareTo, from: '2026-03-01', to: '2026-03-14', source: 'platform_records' });
    const vol = [ev('days', 14, 14), ev('impressions', 1400, 1000)];
    fetchMock.mockResolvedValueOnce(ok({ benchmark: { kind: 'target', cpaMinor: 1000 }, items: [
      { platform: 'google', campaignName: 'Spring', campaignId: 'c-1', advice: 'reduce', reasonCode: 'cpa_above_benchmark', opens: 'reallocation', evidence: [ev('cpa_minor', 1300, 1000), ev('conversions', 14, null), ...vol], confidence: 'low', historyDays: 14 },
      { platform: 'meta', campaignName: 'Loose', advice: 'pause', reasonCode: 'spend_without_conversions', opens: 'staged_pause', evidence: [ev('spend_minor', 3000, 3000), ev('conversions', 0, null), ...vol], confidence: 'low', historyDays: 14 },
      { platform: 'google', campaignName: 'Capped', campaignId: 'c-2', advice: null, reasonCode: 'scale_blocked_by_cap', evidence: [ev('cpa_minor', 800, 1000), ev('spend_cap', 1, null), ...vol], confidence: 'low', historyDays: 14 },
      { platform: 'google', campaignName: 'New', advice: null, reasonCode: 'not_enough_data', evidence: [ev('days', 3, 14)], confidence: 'low', historyDays: 3 },
      { platform: 'google', campaignName: 'Steady', advice: null, reasonCode: 'no_rule_met', evidence: vol, confidence: 'low', historyDays: 14 },
    ] }));
    render(<MemoryRouter><AdvicePanel orgId="org-1" money={money} /></MemoryRouter>);
    const rows = await screen.findAllByTestId('advice-row');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/campaign-intel/advice?orgId=org-1');
    expect(rows.map((r) => within(r).getByRole('rowheader').textContent)).toEqual(['Spring Google Ads', 'Loose Meta Ads', 'Capped Google Ads']);
    expect(rows[0]!.textContent).toContain('Reduce Costs at least 30% more per conversion than the benchmark.');
    expect(within(rows[0]!).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Cost per conversion $13 against $10', '14 conversions']);
    expect(within(rows[0]!).getByRole('link', { name: 'Propose a budget change' }).getAttribute('href')).toBe('/campaign-intelligence?org=org-1&campaign=c-1&stage=reallocate');
    // Advice on a campaign the client has not linked cannot be acted on from here.
    expect([within(rows[1]!).queryByRole('link'), rows[1]!.textContent?.includes('Link this to a campaign to act on it')]).toEqual([null, true]);
    expect([within(rows[2]!).queryByRole('link'), rows[2]!.textContent?.includes('A spend cap is near its limit')]).toEqual([null, true]);
    expect(screen.getByTestId('advice-benchmark').textContent).toBe('Cost per conversion is compared with your target of $10.');
    expect(screen.getByTestId('advice-thin').textContent).toBe('1 campaign has under 14 days or 1,000 impressions, so gets no advice yet.');
    expect(screen.getByText('1 campaign meets no rule.')).toBeTruthy();
    const item = { platform: 'g', campaignName: 'x', campaignId: 'c 1', advice: 'refresh' as const, reasonCode: 'creative_fatigue' as const, evidence: [], confidence: 'low' as const, historyDays: 14 };
    expect([adviceHref('o', { ...item, opens: 'staged_pause' }), adviceHref('o', { ...item, opens: 'create_step' }), adviceHref('o', { ...item, opens: 'audience' }), adviceHref('o', item)])
      .toEqual(['/campaign-intelligence?org=o&campaign=c%201&stage=pause', '/campaign-studio/campaigns/c%201/create', '/campaign-studio/campaigns/c%201/brief', null]);
    cleanup();
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    render(<MemoryRouter><AdvicePanel orgId="org-1" money={money} /></MemoryRouter>);
    expect(await screen.findByText('The advice could not be loaded. Nothing was changed.')).toBeTruthy();
  });

  it('the amount moved is rounded the way the server rounds it', () => {
    expect(movedMinor(plan, 'google', 33)).toBe(198000);
    expect(movedMinor({ ...plan, platforms: [{ ...plan.platforms[0]!, allocationMinor: 101 }, plan.platforms[1]!] }, 'google', 50)).toBe(51);
    expect(movedMinor(plan, 'tiktok', 50)).toBe(0);
  });

  // ADR 1305 D8 — the campaign page's Plan step shows that campaign's current saved
  // plan, read through the real client.
  it('the campaign plan panel asks for that campaign\'s saved plans and shows the current one', async () => {
    const { CampaignBudgetPlanPanel } = await import('../SavedPredictionsPanel.js');
    const { MemoryRouter } = await import('react-router-dom');
    const saved = (id: string, total: number) => ({
      predictionId: id, orgId: 'org-1', campaignId: 'camp-1', kind: 'budget-plan', currency: null, assumptions: [],
      inputs: { totalBudgetMinor: total, targetConversions: 10, horizonDays: 28 },
      result: { ...plan, platforms: [{ platform: 'google', allocationMinor: total, expectedConversions: 5, historicalCpaMinor: 100 }] },
      historyFrom: '2026-01-01', historyTo: '2026-01-31', windowStart: '2026-02-01', windowEnd: '2026-02-28', createdBy: 'u', createdAt: '2026-02-01T00:00:00Z',
    });
    fetchMock.mockResolvedValueOnce(ok({ currentPlanId: 'p-new', predictions: [saved('p-new', 300000), saved('p-old', 100000)] }));
    render(<MemoryRouter><CampaignBudgetPlanPanel orgId="org-1" campaignId="camp-1" /></MemoryRouter>);
    const panel = await screen.findByTestId('campaign-budget-plan');
    await waitFor(() => expect(within(panel).getByText('google: 3,000')).toBeTruthy());
    expect(within(panel).queryByText('google: 1,000')).toBeNull();
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('/predictions?orgId=org-1&campaignId=camp-1&kind=budget-plan');
    cleanup();
    fetchMock.mockResolvedValueOnce(ok({ predictions: [] }));
    render(<MemoryRouter><CampaignBudgetPlanPanel orgId="org-1" campaignId="camp-1" /></MemoryRouter>);
    expect(await screen.findByText('No budget plan has been saved for this campaign yet.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Plan a budget in Campaign Intelligence' }).getAttribute('href')).toBe('/campaign-intelligence?org=org-1');
  });
});
