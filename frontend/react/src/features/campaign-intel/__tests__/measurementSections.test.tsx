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
import type { AdMapReport, ReconciliationReport } from '../campaignIntelClient.js';

const getReconciliation = vi.fn();
const getAdMap = vi.fn();
const getOverview = vi.fn();
vi.mock('../../dashboard/useDashboardOrg.js', () => ({ useDashboardOrg: () => ({ orgId: 'o1', loading: false, error: false }) }));
vi.mock('../campaignIntelClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return { ...actual, getReconciliation: (...a: unknown[]) => getReconciliation(...a), getAdMap: (...a: unknown[]) => getAdMap(...a), getOverview: (...a: unknown[]) => getOverview(...a) };
});

import { ReconciliationSection } from '../ReconciliationSection.js';
import { AdMapSection } from '../AdMapSection.js';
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

beforeEach(() => { getReconciliation.mockReset(); getAdMap.mockReset(); getOverview.mockReset(); });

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
