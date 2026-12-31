/**
 * unique-kill: frontend/react/src/features/analytics/AnalyticsPage.tsx — the answer-engine card drawn when the server does not report the channel, or its empty state shown as a zero row
 *
 * Campaign Studio ANL-15 — the AI answer engine channel on the analytics page.
 *
 * Sabotages (each run, each red): the card drawn for a server that does not report
 * the channel reds 3; the empty state shown as a zero row (or not at all) reds 2;
 * rows not rendered reds 1.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, within, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AnalyticsSummary } from '../analyticsClient.js';
import type * as Client from '../analyticsClient.js';
import { formatNumber } from '../../../i18n/format.js';

const getSummary = vi.fn<typeof Client.getSummary>();
const getEvents = vi.fn<typeof Client.getEvents>();
const getTrend = vi.fn<typeof Client.getTrend>();
const getNavReport = vi.fn<typeof Client.getNavReport>();
const getPageBreakdown = vi.fn<typeof Client.getPageBreakdown>();
const getAiVisits = vi.fn<typeof Client.getAiVisits>();

import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../analyticsClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSummary: (...a: Parameters<typeof Client.getSummary>) => getSummary(...a),
  getEvents: (...a: Parameters<typeof Client.getEvents>) => getEvents(...a),
  getTrend: (...a: Parameters<typeof Client.getTrend>) => getTrend(...a),
  getNavReport: () => getNavReport(),
  getPageBreakdown: (...a: Parameters<typeof Client.getPageBreakdown>) => getPageBreakdown(...a),
  getAiVisits: (...a: Parameters<typeof Client.getAiVisits>) => getAiVisits(...a),
  // ADR 0951 — the behavior-capture section reads its own status; inert here.
  getHeatPages: async () => [],
  getHeatmap: async () => { throw new Error('not read in this suite'); },
  getBehaviorSettings: async () => ({ heatmaps: { enabled: false }, replay: { enabled: false, storageConfigured: false, consentEnabled: false, available: false, retentionDays: 30 } }),
  listOrgs: async () => [{ orgId: 'org:1', name: 'Acme' }],
}));
let consent: Parameters<typeof makeFeatureAccess>[0] = {};
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: (id: string) => makeFeatureAccess(id === 'consent' ? consent : { enabled: true, loading: false }),
}));

const { AnalyticsPage } = await import('../AnalyticsPage.js');

const summary = (extra?: Partial<AnalyticsSummary>): AnalyticsSummary => ({
  total: 5, sessions: 2, byType: { pageview: 5, event: 0, conversion: 0 },
  topPaths: [], utmSources: [], ...extra,
});

const renderPage = () => render(<MemoryRouter><AnalyticsPage /></MemoryRouter>);

beforeEach(() => { vi.resetAllMocks(); getNavReport.mockResolvedValue({ weeks: [], rows: [] }); getEvents.mockResolvedValue([]); getTrend.mockResolvedValue([]); });
afterEach(cleanup);

describe('ANL-15 — AI answer engines', () => {
  it('1. lists each engine with its page views, most first', async () => {
    getSummary.mockResolvedValue({ summary: summary({ answerEngines: [{ engine: 'chatgpt', name: 'ChatGPT', count: 1234 }, { engine: 'perplexity', name: 'Perplexity', count: 7 }] }) });
    renderPage();
    const card = await screen.findByTestId('answer-engines');
    expect(within(card).getByText('AI answer engines')).toBeTruthy();
    const rows = within(card).getAllByRole('row').slice(1).map((r) => r.textContent ?? '');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('ChatGPT');
    expect(rows[0]).toContain(formatNumber(1234));
    expect(rows[1]).toContain('Perplexity');
  });

  it('2. none in the period is said in words, not left blank', async () => {
    getSummary.mockResolvedValue({ summary: summary({ answerEngines: [] }) });
    renderPage();
    const card = await screen.findByTestId('answer-engines');
    expect(within(card).getByText('No visits from AI answer engines in this period.')).toBeTruthy();
  });

  it('3. a server that does not report the channel gets no card (unknown is not none)', async () => {
    getSummary.mockResolvedValue({ summary: summary() });
    renderPage();
    await screen.findAllByText(/events/i);
    expect(screen.queryByTestId('answer-engines')).toBeNull();
    expect(screen.queryByText('No visits from AI answer engines in this period.')).toBeNull();
  });
});

// Sabotage: call a claimed crawler confirmed; add the two totals; show a failed read as none.
describe('ADR 1377 item 19 — AI tools and your pages', () => {
  const REPORT: Client.AiVisitsReport = {
    people: [{ path: '/p/about', source: 'ChatGPT', visits: 4 }], morePeople: 0, peopleTotal: 4,
    crawlers: [
      { path: '/p/about', crawler: 'GPTBot', operator: 'OpenAI', purpose: 'training', hits: 9, confirmed: 9 },
      { path: '/', crawler: 'ClaudeBot', operator: 'Anthropic', purpose: 'training', hits: 5, confirmed: 2 },
      { path: null, crawler: 'Bytespider', operator: 'ByteDance', purpose: 'training', hits: 3, confirmed: 0 },
    ], moreCrawlers: 2, crawlerTotal: 17, crawlerConfirmed: 11,
  };
  const open = async (): Promise<void> => {
    getSummary.mockResolvedValue({ summary: summary() });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Show AI visits' }));
  };
  // Sabotage: say "People" for page views again → red.
  it('lists people and crawlers apart, and says who is only claimed', async () => {
    getAiVisits.mockResolvedValue(REPORT);
    await open();
    expect(await screen.findByRole('heading', { name: 'Page views from AI tools: 4' })).toBeTruthy(); // what is counted, not people
    expect(screen.getByRole('table', { name: 'Page views from AI tools by page' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Pages read by AI crawlers: 17' })).toBeTruthy();
    expect(getAiVisits).toHaveBeenCalledWith('org:1', 30);
    const rows = within(screen.getByRole('table', { name: 'AI crawler reads by page' })).getAllByRole('row').slice(1).map((r) => r.textContent ?? '');
    expect(rows[0]).toMatch(/\/p\/about.*GPTBot · OpenAI.*To train AI models.*9.*Confirmed$/);
    expect(rows[1]).toMatch(/2 of 5 confirmed$/);
    expect(rows[2]).toMatch(/Other pages.*Bytespider.*Only claimed$/);
    expect(screen.getByText(/Rows not shown: 2/)).toBeTruthy();
  });
  it('a failed read is said and is not shown as none', async () => {
    getAiVisits.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ ...REPORT, people: [], peopleTotal: 0 });
    await open();
    expect((await screen.findAllByText(/AI visits did not load/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/No AI crawler read one of your pages/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/No visit in this period said it came from an AI tool/)).toBeTruthy();
  });
  // Sabotage: always show the plain empty text; claim it while the switch could not be read.
  it('with Consent off, says why no visit is measured, and only when that is known', async () => {
    getAiVisits.mockResolvedValue({ ...REPORT, people: [], peopleTotal: 0 });
    consent = { enabled: false };
    try {
      await open();
      expect(await screen.findByText(/Visits are not being measured: Consent is turned off/)).toBeTruthy();
      cleanup();
      consent = { enabled: false, resolutionFailed: true };
      await open();
      expect(await screen.findByText(/No visit in this period said it came from an AI tool/)).toBeTruthy();
      expect(screen.queryByText(/Consent is turned off/)).toBeNull();
    } finally { consent = {}; }
  });
});

// ADR 1276 (Campaign Studio ANL-03) — each top page opens its views broken down by
// source, device, location, new or returning visitor and variant, read on open for
// that page and the page's window, with every state said.
describe('a top page\'s breakdown (ANL-03)', () => {
  const dim = (rows: Array<{ value: string; views: number; visitors: number; experimentId?: string }>, otherViews = 0) => ({ rows, otherViews });
  const BREAKDOWN: Client.PageBreakdown = {
    path: '/spring', views: 12, visitors: 7, viewsWithoutVisitor: 2,
    source: dim([{ value: 'google / cpc', views: 7, visitors: 4 }, { value: '(direct)', views: 5, visitors: 3 }]),
    device: dim([{ value: 'mobile', views: 8, visitors: 5 }, { value: 'unknown', views: 4, visitors: 2 }]),
    location: dim([{ value: 'DE', views: 3, visitors: 2 }, { value: 'unknown', views: 9, visitors: 5 }]),
    variant: dim([{ value: 'b', views: 6, visitors: 4, experimentId: 'exp-1' }, { value: 'none', views: 6, visitors: 3 }]),
    visitorType: dim([{ value: 'new', views: 9, visitors: 5 }, { value: 'returning', views: 3, visitors: 2 }], 4),
  };
  const open = async (): Promise<HTMLElement> => {
    getSummary.mockResolvedValue({ summary: summary({ topPaths: [{ path: '/spring', count: 12 }, { path: '/other', count: 3 }] }) });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Breakdown of /spring' }));
    return screen.findByRole('dialog');
  };
  const rowsOf = (dialog: HTMLElement, d: string): string[] =>
    within(within(dialog).getByTestId(`breakdown-${d}`)).getAllByRole('row').slice(1).map((r) => r.textContent ?? '');

  it('reads that page for the page\'s window and shows each dimension in words', async () => {
    getPageBreakdown.mockResolvedValue(BREAKDOWN);
    const dialog = await open();
    expect(getPageBreakdown).toHaveBeenCalledWith('org:1', '/spring', 30);
    expect((await within(dialog).findByTestId('breakdown-totals')).textContent).toMatch(/12 views by 7 visitors\..*2 views came from visitors who could not be told apart/);
    expect(rowsOf(dialog, 'source')).toEqual([`google / cpc${formatNumber(7)}${formatNumber(4)}`, `Direct (no source)${formatNumber(5)}${formatNumber(3)}`]);
    expect(rowsOf(dialog, 'device')[0]).toMatch(/^Phone/);
    expect(rowsOf(dialog, 'device')[1]).toMatch(/^Unknown/);
    expect(rowsOf(dialog, 'location')[0]).toMatch(/^Germany/);
    expect(rowsOf(dialog, 'variant')).toEqual([expect.stringMatching(/^b · test exp-1/), expect.stringMatching(/^No test/)]);
    expect(rowsOf(dialog, 'visitorType').map((r) => r.replace(/\d/g, ''))).toEqual(['New', 'Returning']);
    expect(within(within(dialog).getByTestId('breakdown-visitorType')).getByText('4 more views in smaller groups.')).toBeTruthy();
  });

  it('says so when the page had no views in the window, or the read failed', async () => {
    getPageBreakdown.mockResolvedValueOnce({ ...BREAKDOWN, views: 0, visitors: 0, viewsWithoutVisitor: 0 });
    let dialog = await open();
    expect(await within(dialog).findByText('No views of this page in this period.')).toBeTruthy();
    expect(within(dialog).queryByTestId('breakdown-source')).toBeNull();
    cleanup();
    getPageBreakdown.mockRejectedValueOnce(new Error('down'));
    dialog = await open();
    expect(await within(dialog).findByText('Couldn’t load the breakdown. Try again.')).toBeTruthy();
  });
});
