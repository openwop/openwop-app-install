/**
 * ADR 0956 D6 — the reconciliation and AdMap sections: the sustained-inflation
 * flag and the overlap line are shown, landing pages and funnel steps resolve,
 * the ledger cap is said, and a failed read is shown in plain words.
 *
 * Off means the section renders NOTHING: the error Notice is a div, so "no
 * section" would pass with the off branch removed. Assert the empty container.
 * Sabotage: drop either FeatureDisabledError exclusion → the off case reds.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import i18n from '../../../i18n/index.js';
import type { AdMapReport, CampaignDealRow, CampaignRevenueReport, DealCredit, ReconciliationReport } from '../campaignIntelClient.js';

const getReconciliation = vi.fn();
const getAdMap = vi.fn();
const getCampaignRevenue = vi.fn();
const getOverview = vi.fn();
vi.mock('../../dashboard/useDashboardOrg.js', () => ({ useDashboardOrg: () => ({ orgId: 'o1', loading: false, error: false }) }));
vi.mock('../campaignIntelClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return { ...actual, getReconciliation: (...a: unknown[]) => getReconciliation(...a), getAdMap: (...a: unknown[]) => getAdMap(...a), getCampaignRevenue: (...a: unknown[]) => getCampaignRevenue(...a), getOverview: (...a: unknown[]) => getOverview(...a) };
});

import { ReconciliationSection } from '../ReconciliationSection.js';
import { AdMapSection } from '../AdMapSection.js';
import { CampaignRevenueSection } from '../CampaignRevenueSection.js';
import CampaignKpisTile from '../tiles/CampaignKpisTile.js';
import { formatDate, formatNumber } from '../../../i18n/format.js';
import { FeatureDisabledError } from '../campaignIntelClient.js';

/** A macrotask: every promise settled. While off, nothing renders, so no signal exists. */
const settled = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

const recon: ReconciliationReport = {
  model: 'linear',
  rows: [{
    campaignId: 'c1', campaignName: 'Spring', platform: 'meta', currency: 'USD', spend: 100,
    reportedConversions: 7, reportedRevenue: 700, reportedRoas: 7, measuredConversions: 2, measuredRevenue: 200, measuredValueOther: [], measuredRoas: 2,
    inflation: { ratio: 3.5, measuredZero: false, flagged: true, daysAbove: 7 },
  }],
  overlap: [{ campaignId: 'c1', campaignName: 'Spring', platformClaims: 3, measured: 1, overlap: 2 }],
  threshold: 1.5, sustainDays: 7, calibration: null, calibrationReason: 'no_valid_lift_test',
  lineage: { spendRows: 1, latestSpendDate: '2026-10-19', creditedPaths: 1, asOf: '2026-10-20' }, computedAt: '2026-10-20T00:00:00Z',
};
const admap: AdMapReport = {
  model: 'last_click', unplacedLegacyRows: 0, ledgerCapped: true, computedAt: '2026-10-20T00:00:00Z',
  rows: [{
    platform: 'meta', platformAdId: 'ad1', platformCampaignId: 'pc1', adRef: 'ref-1', campaignId: 'c1', campaignName: 'Spring',
    landingUrl: 'https://ex.com/p/spring', landing: { kind: 'cms_page', pageId: 'p1', slug: 'spring', title: 'Spring offer', funnelSteps: [{ funnelId: 'f1', funnelName: 'Launch', stepId: 's1' }] },
    variantKey: 'arm-b', landingSessions: 4, conversions: 1.5, messageMatch: { status: 'owed', reason: 'adr_0933_content_rules_pending' }, dispatchedAt: '2026-10-19T00:00:00Z',
  }],
};

beforeEach(() => { getReconciliation.mockReset(); getAdMap.mockReset(); getCampaignRevenue.mockReset(); getOverview.mockReset(); });

describe('ReconciliationSection', () => {
  it('shows the sustained-inflation flag and the overlap line', async () => {
    getReconciliation.mockResolvedValue(recon);
    render(<ReconciliationSection orgId="o1" />);
    expect(await screen.findByRole('heading', { name: 'Platform claims vs measured' })).toBeTruthy();
    expect(screen.getByText(/3\.5× for 7 days/)).toBeTruthy();
    expect(screen.getByText(/platforms claim 3 conversions, the site measured 1 \(2 claimed more than once/)).toBeTruthy();
    // ANL-17 — what the figures cover and how fresh they are.
    const fresh = screen.getByText(/from 1 spend records/);
    expect(fresh.textContent).toContain(i18n.t('campaign-intel:dataThrough', { date: formatDate('2026-10-19') }));
    expect(fresh.textContent).toMatch(/Computed|computed/);
  });
  it('hides while the feature is off; a failed read is shown', async () => {
    getReconciliation.mockRejectedValueOnce(new FeatureDisabledError('not enabled'));
    const { container, unmount } = render(<ReconciliationSection orgId="o1" />);
    await settled();
    expect(getReconciliation).toHaveBeenCalledTimes(1);
    expect(container.innerHTML).toBe('');
    unmount();
    getReconciliation.mockRejectedValueOnce(new Error('boom'));
    render(<ReconciliationSection orgId="o2" />);
    expect(await screen.findByText('Could not load the platform-claims comparison.')).toBeTruthy();
  });
});

describe('CampaignRevenueSection (ADR 1296)', () => {
  const none: DealCredit = { deals: 0, amounts: [], withoutAmount: 0 };
  const row = (o: Partial<CampaignDealRow>): CampaignDealRow => ({ campaignId: null, name: null, won: none, open: none, lost: { ...none, reasons: [] }, ...o });
  const report = (deals: CampaignRevenueReport['deals']): CampaignRevenueReport => ({ model: 'first_touch', lookbackDays: 30, computedAt: '2026-12-22T00:00:00Z', deals });
  const coverage = { deals: 6, credited: 4, noContact: 1, noTouch: 1, fromOrders: 2 };

  it('names the model, keeps currencies apart, and reads a missing amount as Not reported', async () => {
    getCampaignRevenue.mockResolvedValue(report({ status: 'ok', coverage, unmapped: row({ open: { deals: 1, amounts: [], withoutAmount: 1 } }), rows: [
      row({ campaignId: 'c1', name: 'Spring', won: { deals: 3, amounts: [{ currency: 'EUR', minor: 5000 }, { currency: 'JPY', minor: 700 }], withoutAmount: 1 }, lost: { deals: 2, amounts: [], withoutAmount: 2, reasons: [{ reason: 'price', deals: 1 }, { reason: null, deals: 1 }] } }),
      row({ campaignId: 'c2', name: 'Quiet' }),
    ] }));
    render(<CampaignRevenueSection orgId="o1" />);
    const spring = (await screen.findByText('Spring')).closest('tr')!;
    expect(spring.textContent).toContain('€50.00 · ¥700');
    expect(spring.textContent).toContain(i18n.t('campaign-intel:revenueWithoutAmount', { value: '1' }));
    expect(spring.textContent).toContain('Price 1 · Not recorded 1');
    const unmapped = screen.getByText(i18n.t('campaign-intel:modelUnmapped')).closest('tr')!;
    expect(unmapped.textContent).toContain(i18n.t('campaign-intel:notReported'));
    expect(screen.queryByText('Quiet')).toBeNull(); // no deals: nothing to show
    expect(screen.getByText(/Model: First touch/).textContent).toContain('Only deals you are allowed to see are counted.');
    expect(screen.getByText(/Credited deals: 4 of 6/)).toBeTruthy();
  });

  it('says CRM is off, says nothing is credited yet, and shows a failed read', async () => {
    getCampaignRevenue.mockResolvedValue(report({ status: 'unavailable', reason: 'feature_off' }));
    const { rerender } = render(<CampaignRevenueSection orgId="o1" />);
    expect(await screen.findByText(i18n.t('campaign-intel:revenueCrmOff'))).toBeTruthy();
    getCampaignRevenue.mockResolvedValue(report({ status: 'unavailable', reason: 'no_viewer' }));
    rerender(<CampaignRevenueSection orgId="o4" />);
    expect(await screen.findByText(i18n.t('campaign-intel:revenueNoViewer'))).toBeTruthy();
    getCampaignRevenue.mockResolvedValue(report({ status: 'ok', coverage, rows: [], unmapped: row({}) }));
    rerender(<CampaignRevenueSection orgId="o2" />);
    expect(await screen.findByText(i18n.t('campaign-intel:revenueEmpty'))).toBeTruthy();
    getCampaignRevenue.mockRejectedValue(new Error('raw server text'));
    rerender(<CampaignRevenueSection orgId="o3" />);
    expect((await screen.findAllByText(i18n.t('campaign-intel:revenueLoadFailed'))).length).toBeGreaterThan(0);
    expect(screen.queryByText('raw server text')).toBeNull();
  });
});

describe('AdMapSection', () => {
  it('shows unavailable tracking measurements explicitly instead of formatting null as zero', async () => {
    getAdMap.mockResolvedValue({ ...admap, rows: admap.rows.map((row) => ({ ...row, landingSessions: null, conversions: null })) });
    render(<AdMapSection orgId="o1" />);
    expect(await screen.findAllByText('Not available')).toHaveLength(2);
    expect(screen.getByText(/reference is missing or shared/)).toBeTruthy();
  });
  it('resolves the landing page and funnel step, shows the variant, and says the ledger is capped', async () => {
    getAdMap.mockResolvedValue(admap);
    render(<AdMapSection orgId="o1" />);
    expect(await screen.findByText('Spring offer')).toBeTruthy();
    expect(screen.getByText('Funnel: Launch')).toBeTruthy();
    expect(screen.getByText('arm-b')).toBeTruthy();
    expect(screen.getByText(/most recent 500 ad dispatches/)).toBeTruthy();
  });
  it('stays hidden while off; a failed read is said', async () => {
    getAdMap.mockRejectedValueOnce(new FeatureDisabledError('not enabled'));
    const { container, unmount } = render(<AdMapSection orgId="o1" />);
    await settled();
    expect(getAdMap).toHaveBeenCalledTimes(1);
    expect(container.innerHTML).toBe('');
    unmount();
    getAdMap.mockRejectedValueOnce(new Error('boom'));
    render(<AdMapSection orgId="o2" />);
    expect(await screen.findByText('Could not load the AdMap.')).toBeTruthy();
  });
});

// ANL-17 — the Campaign KPIs tile never shows 0 conversions that nobody reported.
describe('CampaignKpisTile', () => {
  const funnel = (rows: Array<{ conversions: number; conversionsReported?: boolean }>) => ({
    funnel: rows.map((r, i) => ({ platform: `p${i}`, impressions: 100, clicks: 10, ...r })), performers: { top: [], bottom: [] },
  });
  const conversionsValue = (): string => screen.getByText('Conversions').parentElement?.querySelector('dd')?.textContent ?? '';
  it('says Not reported when no platform reports conversions; a reported 0 stays 0', async () => {
    getOverview.mockResolvedValue(funnel([{ conversions: 0, conversionsReported: false }, { conversions: 0, conversionsReported: false }]));
    const first = render(<CampaignKpisTile compact={false} />);
    expect(await screen.findByText('Not reported')).toBeTruthy();
    first.unmount();
    getOverview.mockResolvedValue(funnel([{ conversions: 0, conversionsReported: true }, { conversions: 0, conversionsReported: false }]));
    const second = render(<CampaignKpisTile compact={false} />);
    await screen.findByText('Conversions');
    await settled();
    expect(conversionsValue()).toBe(formatNumber(0));
    second.unmount();
    // An older server sends no flag: the figure shows as before.
    getOverview.mockResolvedValue(funnel([{ conversions: 4 }]));
    render(<CampaignKpisTile compact={false} />);
    await screen.findByText('Conversions');
    await settled();
    expect(conversionsValue()).toBe(formatNumber(4));
  });
});
