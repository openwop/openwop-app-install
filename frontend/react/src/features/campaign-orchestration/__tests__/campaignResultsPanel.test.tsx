/**
 * ADR 1246 P1b — the Measure step's results panel.
 *
 *   - Base layer: the four figures and the by-channel table from the one read;
 *     unreported revenue reads "Not reported", never 0.
 *   - Intel off: its sections are named as off, never drawn as empty; no
 *     "Ask the Analyst" without intel.
 *   - A failed section is named; the rest still shows.
 *   - No records: the empty state, not four zeros.
 *   - A failed read is a failure with a retry.
 *   - Sync now syncs each live platform, then reads again.
 *   - No goal: "Goal not set yet".
 *   - ADR 1246 P7: the suggested experiment opens the Experiments create form
 *     prefilled with the step; an experiment already set up is shown instead; an
 *     unavailable section draws nothing and a failed one is named. "Start a
 *     follow-up campaign" opens the new campaign's Brief step; a refusal says why.
 *
 * Sabotage: drawing an `unavailable` section as zeros reds the intel-off case;
 * dropping the reload after Sync now reds the sync case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { MarketingCampaign } from '../campaignStudioClient.js';
import type { CampaignResults, PerformanceSection } from '../resultsClient.js';

const h = vi.hoisted(() => ({ getCampaignResults: vi.fn(), syncNow: vi.fn(), startFollowUp: vi.fn() }));
vi.mock('../resultsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignResults: h.getCampaignResults, syncPlatformNow: h.syncNow }));
vi.mock('../campaignStudioClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), startFollowUp: h.startFollowUp }));

import { CampaignResultsPanel } from '../CampaignResultsPanel.js';
import { FollowUpCard } from '../CampaignNextMoves.js';
import { FollowUpError } from '../campaignStudioClient.js';

const CAMPAIGN: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'active',
  channels: ['paid_social'], objective: 'Sell', personaIds: [], createdBy: 'u1',
  createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-02T08:00:00.000Z',
  budget: { totalMinor: 100_000, currency: 'USD' },
  goal: { outcome: { metric: 'purchases', target: 50 }, version: 1 },
};

const PERF: PerformanceSection = {
  totals: { spend: 180, impressions: 2400, clicks: 100, conversions: 7, revenue: 500, ctr: 0.04, cpc: 1.8, cvr: 0.07, cpa: 21.43, roas: 3.33, reportedRevenueRecordCount: 2, reportedConversionRecordCount: 2 },
  byPlatform: [
    { platform: 'meta', spend: 150, impressions: 1500, clicks: 70, conversions: 7, revenue: 500, roas: 3.33, reportedRevenueRecordCount: 2, reportedConversionRecordCount: 2 },
    { platform: 'tiktok', spend: 30, impressions: 900, clicks: 30, conversions: 0, revenue: 0, roas: 0, reportedRevenueRecordCount: 0, reportedConversionRecordCount: 0 },
  ],
  recordCount: 3, dateRange: { start: '2026-12-01', end: '2026-12-02' }, currency: 'USD', currencyKnown: true, currencyMixed: false,
  unreported: { conversions: 1, revenue: 1 },
};
const TRACKING = {
  status: 'ok' as const,
  data: {
    scope: 'org' as const,
    conversions: { queued: 0, sent: 4, expired: 0, capped: false, platforms: [{ platform: 'meta', configured: true, live: true, delivered: 4, pending: 0 }] },
    sync: [{ platform: 'meta', lastSyncAt: '2026-12-02T10:00:00.000Z', lastSuccessAt: '2026-12-02T10:00:00.000Z' }],
  },
};
const OFF = { status: 'unavailable' as const, reason: 'feature_off' as const };

const base = (over: Partial<CampaignResults['sections']> = {}): CampaignResults => ({
  campaignId: 'cmp_a',
  sections: { performance: { status: 'ok', data: PERF }, tracking: TRACKING, pacing: OFF, anomalies: OFF, reallocations: OFF, funnel: OFF, ...over },
});

const draw = (campaign: MarketingCampaign = CAMPAIGN, intelVisible = false): void => {
  render(<MemoryRouter><CampaignResultsPanel campaign={campaign} intelVisible={intelVisible} /></MemoryRouter>);
};

beforeEach(() => { h.getCampaignResults.mockReset(); h.syncNow.mockReset(); h.startFollowUp.mockReset(); });
afterEach(() => cleanup());

describe('ADR 1246 P1b — CampaignResultsPanel', () => {
  it('draws the figures and the channel table; unreported revenue is "Not reported", never 0', async () => {
    h.getCampaignResults.mockResolvedValue(base());
    draw();
    expect(await screen.findByText('$180')).toBeTruthy();
    expect(screen.getByText('Orders')).toBeTruthy();
    expect(screen.getByText('goal 50')).toBeTruthy();
    expect(screen.getByText('of $1,000.00 budget')).toBeTruthy();
    const tiktokRow = screen.getAllByRole('row').find((r) => r.textContent?.includes('TikTok'))!;
    expect(tiktokRow.textContent).toContain('Not reported');
    expect(tiktokRow.textContent).not.toContain('0×');
    expect(screen.getByTestId('results-tracking').textContent).toContain('Tracking live on 1 of 1 platforms');
  });

  it('with intel off, says so and draws no intel numbers; no Ask the Analyst', async () => {
    h.getCampaignResults.mockResolvedValue(base());
    draw();
    expect(await screen.findByText(/Turn on Campaign Intelligence/)).toBeTruthy();
    expect(screen.queryByText('Unusual changes')).toBeNull();
    expect(screen.queryByRole('button', { name: /Ask the Analyst/ })).toBeNull();
  });

  it('with intel on, shows pacing in the spend figure and offers Ask the Analyst', async () => {
    h.getCampaignResults.mockResolvedValue(base({
      pacing: { status: 'ok', data: { row: { campaignId: 'cmp_a', budget: 200, currency: 'USD', spend: 180, spentPct: 90, band: 'warning', projectedMonthlySpend: null }, computedAt: '2026-12-02T10:00:00.000Z' } },
      anomalies: { status: 'ok', data: { anomalies: [] } },
    }));
    draw(CAMPAIGN, true);
    expect(await screen.findByText('90% of $200 · close to budget')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Ask the Analyst/ })).toBeTruthy();
    expect(screen.queryByText(/Turn on Campaign Intelligence/)).toBeNull();
  });

  it('names a failed section and still shows the rest', async () => {
    h.getCampaignResults.mockResolvedValue(base({ tracking: { status: 'failed', error: 'timeout' } }));
    draw();
    expect(await screen.findByText('Some results could not be loaded: tracking.')).toBeTruthy();
    expect(screen.getByText('$180')).toBeTruthy();
  });

  it('with no records, shows the empty state rather than zeros', async () => {
    h.getCampaignResults.mockResolvedValue(base({ performance: { status: 'ok', data: { ...PERF, recordCount: 0, byPlatform: [] } } }));
    draw();
    expect(await screen.findByText(/No results yet/)).toBeTruthy();
    expect(screen.queryByText('Spent')).toBeNull();
  });

  it('a failed read is a failure with a retry', async () => {
    h.getCampaignResults.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(base());
    draw();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('$180')).toBeTruthy();
    expect(h.getCampaignResults).toHaveBeenCalledTimes(2);
  });

  it('Sync now syncs each live platform, then reads again', async () => {
    h.getCampaignResults.mockResolvedValue(base());
    h.syncNow.mockResolvedValue(undefined);
    draw();
    fireEvent.click(await screen.findByRole('button', { name: 'Sync now' }));
    await waitFor(() => expect(h.getCampaignResults).toHaveBeenCalledTimes(2));
    expect(h.syncNow).toHaveBeenCalledWith('org-a', 'meta');
  });

  it('with no goal, says the goal is not set', async () => {
    h.getCampaignResults.mockResolvedValue(base());
    const { goal: _goal, ...noGoal } = CAMPAIGN;
    draw(noGoal);
    expect(await screen.findByText('Goal not set yet')).toBeTruthy();
  });
});

function Where(): JSX.Element {
  const loc = useLocation();
  return <p data-testid="where">{`${loc.pathname}${loc.search}`}</p>;
}
const drawRouted = (el: JSX.Element): void => {
  render(<MemoryRouter initialEntries={['/c']}><Routes><Route path="/c" element={el} /><Route path="*" element={<Where />} /></Routes></MemoryRouter>);
};
const TARGET = { funnelId: 'f1', funnelName: 'Spring funnel', stepId: 'land', stepName: null, stepKind: 'landing', ref: 'f1:land' };

describe('ADR 1246 P7 — the suggested experiment', () => {
  it('suggests the funnel\'s first page and opens the Experiments form prefilled with it', async () => {
    h.getCampaignResults.mockResolvedValue(base({ experiment: { status: 'ok', data: { state: 'suggest', target: TARGET } } }));
    drawRouted(<CampaignResultsPanel campaign={CAMPAIGN} intelVisible={false} />);
    expect(await screen.findByText('Test your landing page')).toBeTruthy();
    expect(screen.getByTestId('campaign-experiment').textContent).toContain('the landing page in Spring funnel');
    fireEvent.click(screen.getByRole('button', { name: 'Set up the experiment' }));
    expect(screen.getByTestId('where').textContent).toBe('/experiments?org=org-a&kind=funnel.step&target=f1%3Aland');
  });

  it('shows an experiment already set up instead of a second suggestion', async () => {
    h.getCampaignResults.mockResolvedValue(base({ experiment: { status: 'ok', data: { state: 'active', target: TARGET, experiment: { experimentId: 'exp:1', name: 'Second headline', status: 'running' } } } }));
    drawRouted(<CampaignResultsPanel campaign={CAMPAIGN} intelVisible={false} />);
    expect(await screen.findByText('An experiment is set up')).toBeTruthy();
    expect(screen.getByText('Second headline · Running')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Set up the experiment' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open the experiment' }));
    expect(screen.getByTestId('where').textContent).toBe('/experiments/exp%3A1?org=org-a');
  });

  it('says why there is nothing to test; draws nothing when unavailable; names a failed section', async () => {
    h.getCampaignResults.mockResolvedValue(base({ experiment: { status: 'ok', data: { state: 'none', reason: 'not_published' } } }));
    draw();
    expect(await screen.findByText(/funnel is not published yet/)).toBeTruthy();
    cleanup();
    h.getCampaignResults.mockResolvedValue(base({ experiment: OFF }));
    draw();
    expect(await screen.findByText('$180')).toBeTruthy();
    expect(screen.queryByTestId('campaign-experiment')).toBeNull();
    cleanup();
    h.getCampaignResults.mockResolvedValue(base({ experiment: { status: 'failed', error: 'read_failed' } }));
    draw();
    expect(await screen.findByText('Some results could not be loaded: suggested experiment.')).toBeTruthy();
    expect(screen.queryByTestId('campaign-experiment')).toBeNull();
  });
});

describe('ADR 1246 P7 — the follow-up campaign', () => {
  it('starts a follow-up named after this campaign and opens its Brief step', async () => {
    h.startFollowUp.mockResolvedValue({ campaignId: 'cmp_b', briefId: 'b2', parentCampaignId: 'cmp_a' });
    drawRouted(<FollowUpCard campaign={CAMPAIGN} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start a follow-up campaign' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/campaign-studio/campaigns/cmp_b/brief'));
    expect(h.startFollowUp).toHaveBeenCalledWith('cmp_a', 'Spring push (follow-up)');
  });

  it('a full plan is not called missing write access: it says the limit and links to the plan (ADR-1346)', async () => {
    const details = { reason: 'plan_limit_reached', limitKey: 'activeCampaigns', limit: 2, count: 2 };
    h.startFollowUp.mockRejectedValueOnce(new FollowUpError('no', 403, 'plan_limit_reached', details));
    drawRouted(<FollowUpCard campaign={CAMPAIGN} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start a follow-up campaign' }));
    expect((await screen.findByRole('link', { name: 'See your plan' })).getAttribute('href')).toBe('/billing');
    expect(screen.getByText('Active campaign limit reached: this workspace uses 2 of the 2 in your plan. Complete or archive a campaign, or change your plan.')).toBeTruthy();
  });

  it('a refusal says why and stays on the step', async () => {
    h.startFollowUp.mockRejectedValueOnce(new FollowUpError('no', 403, 'forbidden_scope')).mockRejectedValueOnce(new FollowUpError('gone', 422, 'brief_missing'));
    drawRouted(<FollowUpCard campaign={CAMPAIGN} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start a follow-up campaign' }));
    expect(await screen.findByText("You can't start campaigns for this client.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start a follow-up campaign' }));
    expect(await screen.findByText(/brief no longer exists/)).toBeTruthy();
    expect(screen.queryByTestId('where')).toBeNull();
  });
});
