/**
 * UX_UPGRADE-analytics ROUND 2 — XAN-0/1/2 (frontend).
 *
 *  - AN-SP-1: a failed summary read shows a NAMED failure + retry — never the
 *    permanent skeleton (and never "no analytics yet").
 *  - AN-SP-2: zero events in a WINDOW is "quiet window" + a switch to all
 *    time — never the false "beacon not installed" claim.
 *  - AN-SP-3: a stale response from the previous org/window never lands.
 *  - AN-R2-1: the trend chart renders for windowed views with data.
 *
 * Sabotage witnesses (grade-tests wave 8): forcing the summary-failure branch
 * off, dropping the `days !== undefined` quiet-window branch, forcing
 * `historyKnown` false, removing the summary read's `fresh()` guard, rendering
 * no TrendChart, or faking a flat-line series on a failed trend read each turn
 * a case here red; so does mounting the Pocket with another agent or scope.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// ADR 0768 D5 — stub the Pocket so the page test reads WHICH agent and WHAT scope it mounts.
vi.mock('../../../chat/ChatPocket.js', () => ({
  ChatPocket: ({ agentId, contextLabel }: { agentId: string; contextLabel?: unknown }) => (
    <div data-testid="pocket" data-agent={agentId}>{contextLabel as string}</div>
  ),
}));
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n from '../../../i18n/index.js';
import type { AnalyticsSummary } from '../analyticsClient.js';
import type * as Client from '../analyticsClient.js';

const getSummary = vi.fn<typeof Client.getSummary>();
const getEvents = vi.fn<typeof Client.getEvents>();
const getTrend = vi.fn<typeof Client.getTrend>();
const getNavReport = vi.fn<typeof Client.getNavReport>();
const getPageSpeed = vi.fn<typeof Client.getPageSpeed>();
let orgList = [{ orgId: 'org:1', name: 'Acme' }];

import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../analyticsClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSummary: (...a: Parameters<typeof Client.getSummary>) => getSummary(...a),
  getEvents: (...a: Parameters<typeof Client.getEvents>) => getEvents(...a),
  getTrend: (...a: Parameters<typeof Client.getTrend>) => getTrend(...a),
  getNavReport: () => getNavReport(),
  getPageSpeed: (...a: Parameters<typeof Client.getPageSpeed>) => getPageSpeed(...a),
  // ADR 0951 — the behavior-capture section reads its own status; inert here.
  getHeatPages: async () => [],
  getHeatmap: async () => { throw new Error('not read in this suite'); },
  getBehaviorSettings: async () => ({ heatmaps: { enabled: false }, replay: { enabled: false, storageConfigured: false, consentEnabled: false, available: false, retentionDays: 30 } }),
  listOrgs: async () => orgList,
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
}));

const { AnalyticsPage } = await import('../AnalyticsPage.js');

const summary = (total: number): AnalyticsSummary => ({
  total, sessions: 2, byType: { pageview: total, event: 0, conversion: 0 },
  topPaths: [], utmSources: [], vitals: [],
});

const renderPage = (search = '') => render(<MemoryRouter initialEntries={[`/analytics${search}`]}><AnalyticsPage /></MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  getNavReport.mockResolvedValue({ weeks: [], rows: [] });
  getEvents.mockResolvedValue([]);
  getTrend.mockResolvedValue([]);
  // A default summary for every case: the Pocket case sets none, and under
  // clearAllMocks it used to borrow the previous case's — alone it threw.
  getSummary.mockResolvedValue({ summary: summary(5) });
});
afterEach(cleanup);

// ADR 0951 P5 — a shared heat map link names its client. Red when the link's client is not
// opened, or one this person cannot open is replaced by another without a word.
describe('a link that names a client', () => {
  const clear = () => screen.queryByRole('button', { name: String(i18n.t('common:deepLinkMissingClear')) });
  beforeEach(() => { orgList = [{ orgId: 'org:1', name: 'Acme' }, { orgId: 'org:2', name: 'Beta' }]; });
  afterEach(() => { orgList = [{ orgId: 'org:1', name: 'Acme' }]; });

  it('opens that client', async () => {
    renderPage('?org=org:2');
    const picker = await screen.findByRole('combobox', { name: String(i18n.t('analytics:orgPickerLabel')) });
    expect((picker as HTMLSelectElement).value).toBe('org:2');
    expect(clear()).toBeNull();
  });

  it('says so when that client is not one this person can open', async () => {
    renderPage('?org=org:9');
    const picker = await screen.findByRole('combobox', { name: String(i18n.t('analytics:orgPickerLabel')) });
    expect((picker as HTMLSelectElement).value).toBe('org:1');
    fireEvent.click(clear()!);
    expect(clear()).toBeNull();
  });
});

describe('AN-SP-1 — failed summary read', () => {
  it('shows the named failure with retry, not the skeleton or "no analytics yet"', async () => {
    getSummary.mockRejectedValue(new Error('boom'));
    renderPage();
    await screen.findByText(/didn.t load/i);
    expect(screen.getByRole('button', { name: /retry/i })).toBeTruthy();
    expect(screen.queryByText(/no analytics yet/i)).toBeNull();
  });
});

describe('AN-SP-2 / ANL-UX-2 — the empty state is decided from a WIRE SIGNAL', () => {
  // The round-2 fix over-corrected: it replaced one unfalsifiable claim ("the
  // beacon isn't installed") with its exact opposite ("The beacon is connected
  // — this window is just quiet"), asserted from `summary.total === 0` and
  // nothing else. `firstEventAt` is the signal that actually discriminates,
  // and these three cases are the three states `total === 0` collapsed into one.
  it('a quiet 30-day window on a tenant that HAS reported says so and offers all time', async () => {
    getSummary.mockResolvedValue({ summary: summary(0), firstEventAt: '2026-01-05T10:00:00.000Z' });
    renderPage();
    await screen.findByText(/no events in the last 30 days/i);
    expect(screen.queryByText(/no analytics yet/i)).toBeNull();
    // The all-time switch is the offered action.
    expect(screen.getByRole('button', { name: /show all time/i })).toBeTruthy();
  });

  it('a tenant that has NEVER reported gets the not-installed copy, even on a WINDOW', async () => {
    // Pre-fix this said "The beacon is connected — this window is just quiet"
    // to someone who had never pasted the snippet.
    // ANL-UX-2 R2 — `lifetime` is what makes the absence of `firstEventAt` a
    // STATEMENT rather than a gap; without it the page must not claim either
    // way (pinned in summaryFailureScope.test.tsx).
    getSummary.mockResolvedValue({ summary: summary(0), lifetime: {} });
    renderPage();
    await screen.findByText(/no analytics yet/i);
    expect(screen.queryByText(/no events in the last 30 days/i)).toBeNull();
  });

  it('all-time zero with a REPORTING beacon is the web-vitals-only state, not "no analytics yet"', async () => {
    // `total` excludes web-vital telemetry, so a vitals-only site read as
    // never-installed on the all-time view. Now it says what is true.
    getSummary.mockResolvedValue({ summary: summary(0), firstEventAt: '2026-01-05T10:00:00.000Z' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /show all time/i }));
    await screen.findByText(/only performance telemetry so far/i);
    expect(screen.queryByText(/no analytics yet/i)).toBeNull();
  });
});

// Sabotage: show a failed read as no pages; rate a page with too few visits; keep the last device's rows.
describe('ADR 1370 D4 — speed by page', () => {
  const report = (path: string): Awaited<ReturnType<typeof Client.getPageSpeed>> => ({
    device: 'mobile', minVisits: 50, limits: { LCP: 2500, INP: 200, CLS: 0.1 }, morePages: 3,
    pages: [{ path, views: 60, measured: 60, verdict: 'poor', metrics: { LCP: { count: 60, p75: 1210, rating: 'good' }, INP: { count: 12 }, CLS: { count: 60, p75: 0.3, rating: 'poor' } } }],
  });
  it('shows a rated value per page against its limit, and how many visits are missing', async () => {
    getPageSpeed.mockImplementation(async (_org, device) => report(device === 'mobile' ? '/p/about' : '/p/desk'));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Show page speed' }));
    const table = await screen.findByRole('table', { name: /speed by page/i });
    expect(getPageSpeed).toHaveBeenLastCalledWith('org:1', 'mobile', 30);
    for (const words of ['/p/about', 'Slow', 'Main content shown', '1.2 s · ', 'Response to a tap or click', '12 of 50 visits needed']) expect(table.textContent).toContain(words);
    expect(screen.getByText('Main content shown (limit 2.5 s) · Response to a tap or click (limit 200 ms) · Layout movement (limit 0.1)')).toBeTruthy();
    expect(table.textContent).toMatch(/0\.3 · /);
    expect(screen.getByText(/Pages not shown: 3/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Device'), { target: { value: 'desktop' } });
    expect(await screen.findByText('/p/desk')).toBeTruthy();
    expect(screen.queryByText('/p/about')).toBeNull();
  });
  // Which address is which page is the server's answer (`analytics-route.test.ts`). Sabotage: say the cause of another measure → red.
  it('a slow page can be opened in the editor, with what usually causes it, and stands without a link when the server names no page', async () => {
    const r = report('/es/p/about');
    r.pages.push({ ...report('/p/fine').pages[0]!, verdict: 'good', metrics: { LCP: { count: 60, p75: 1210, rating: 'good' }, INP: { count: 60, p75: 50, rating: 'good' }, CLS: { count: 60, p75: 0, rating: 'good' } } });
    for (const linked of [true, false]) {
      getPageSpeed.mockResolvedValue({ ...r, pages: r.pages.map((p) => (linked && p.verdict === 'poor' ? { ...p, pageId: 'pg:1' } : p)) });
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Show page speed' }));
      const table = await screen.findByRole('table', { name: /speed by page/i });
      if (linked) expect((await screen.findAllByRole('link', { name: 'Open the page in the editor' })).map((a) => a.getAttribute('href'))).toEqual(['/cms/p/org%3A1/pg%3A1']);
      else expect(screen.queryByRole('link', { name: 'Open the page in the editor' })).toBeNull();
      expect(table.textContent).toMatch(/Moves while loading: usually pictures, banners or fonts/);
      expect(table.textContent).not.toMatch(/Slow to show|Slow to answer/);
      cleanup();
    }
  });
  // ADR 1377 item 7. Sabotage: show "visits needed" for a part no browser there can measure → red.
  it('gives a result from what was measured, names what could not be, and says whose visits these are', async () => {
    const r = report('/p/iphones');
    r.pages[0] = { path: '/p/iphones', views: 60, measured: 60, verdict: 'good', metrics: { LCP: { count: 60, p75: 1210, rating: 'good' }, INP: { count: 4, unmeasured: true }, CLS: { count: 9, unmeasured: true } } };
    getPageSpeed.mockResolvedValue(r);
    renderPage();
    expect(screen.queryByText('Not counting: Layout movement')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Show page speed' }));
    const table = await screen.findByRole('table', { name: /speed by page/i });
    for (const words of ['Good', 'Not counting: Layout movement', '9 of 60 could', '4 of 60 visits']) expect(table.textContent).toContain(words);
    expect(table.textContent).not.toMatch(/visits needed|Not enough/);
    expect(screen.getByText(/only visitors who allowed measurement, as their browsers reported/)).toBeTruthy();
  });
  // Sabotage: show a part that is surely poor without how few visits it took → red.
  it('says when a part is surely poor before there are fifty visits', async () => {
    const r = report('/p/jumps');
    r.pages[0] = { path: '/p/jumps', views: 100, measured: 100, verdict: 'poor', metrics: { LCP: { count: 100, p75: 1210, rating: 'good' }, INP: { count: 49 }, CLS: { count: 49, p75: 0.6, rating: 'poor', early: true } } };
    getPageSpeed.mockResolvedValue(r);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Show page speed' }));
    const table = await screen.findByRole('table', { name: /speed by page/i });
    for (const words of ['Slow', '0.6 · ', 'Already sure after 49 visits', '49 of 50 visits needed']) expect(table.textContent).toContain(words);
  });
  it('a failed read is said, and can be tried again', async () => {
    getPageSpeed.mockRejectedValueOnce(new Error('down')).mockResolvedValue(report('/p/back'));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Show page speed' }));
    expect((await screen.findAllByText(/Page speed did not load/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/No visits on this kind of device/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('/p/back')).toBeTruthy();
  });
});

describe('AN-SP-3 — stale responses never land', () => {
  it('the previous window\'s late summary does not overwrite the new one', async () => {
    let resolveFirst!: (v: Awaited<ReturnType<typeof Client.getSummary>>) => void;
    getSummary
      .mockImplementationOnce(() => new Promise<Awaited<ReturnType<typeof Client.getSummary>>>((r) => { resolveFirst = r; }))
      .mockResolvedValue({ summary: summary(7) });
    renderPage();
    // Switch the window while the first read hangs.
    const select = await screen.findByLabelText(/period|window/i);
    fireEvent.change(select, { target: { value: '7' } });
    await screen.findAllByText('7'); // the NEW window's summary landed
    await act(async () => {
      resolveFirst({ summary: summary(999) }); // stale lands last
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    });
    expect(screen.queryByText('999')).toBeNull();
    expect(screen.getAllByText('7').length).toBeGreaterThan(0);
  });
});

describe('AN-R2-1 — the trend chart', () => {
  it('renders for a windowed view with data; hidden when the read fails', async () => {
    getSummary.mockResolvedValue({ summary: summary(5) });
    getTrend.mockResolvedValue([
      { day: '2026-08-03', pageviews: 1, events: 0, conversions: 0, uniques: 0 },
      { day: '2026-08-04', pageviews: 4, events: 0, conversions: 0, uniques: 0 },
    ]);
    renderPage();
    await screen.findByText(/per utc day over the last 30 days/i);
    expect(document.querySelector('.an-trend')).toBeTruthy();

    cleanup();
    getTrend.mockRejectedValue(new Error('boom'));
    renderPage();
    // Review F2 — assert absence only AFTER the page has finished rendering
    // its figures; the earlier immediate queryByText passed on the first tick
    // (while everything was still loading) and proved nothing.
    await screen.findAllByText(/pageviews/i);
    // ANL-UX-18 — the declared failed state is the signal the rejection landed.
    await screen.findByText(/daily trend couldn.t be loaded/i);
    expect(screen.queryByText(/per utc day/i)).toBeNull();
    expect(document.querySelector('.an-trend')).toBeNull();
  });
});

describe('ADR 0768 D5 — the feature assistant Pocket', () => {
  it('mounts this feature\'s agent with an honest scope (orgs the caller can read)', async () => {
    renderPage();
    const pocket = await screen.findByTestId('pocket');
    expect(pocket.getAttribute('data-agent')).toBe('vendor.openwop-app.analytics.agents.insights');
    expect(pocket.textContent).toBe('analytics for organizations you can read');
  });
});
