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
import { render, screen, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AnalyticsSummary } from '../analyticsClient.js';
import type * as Client from '../analyticsClient.js';
import { formatNumber } from '../../../i18n/format.js';

const getSummary = vi.fn<typeof Client.getSummary>();
const getEvents = vi.fn<typeof Client.getEvents>();
const getTrend = vi.fn<typeof Client.getTrend>();
const getNavReport = vi.fn<typeof Client.getNavReport>();

import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../analyticsClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSummary: (...a: Parameters<typeof Client.getSummary>) => getSummary(...a),
  getEvents: (...a: Parameters<typeof Client.getEvents>) => getEvents(...a),
  getTrend: (...a: Parameters<typeof Client.getTrend>) => getTrend(...a),
  getNavReport: () => getNavReport(),
  // ADR 0951 — the behavior-capture section reads its own status; inert here.
  getHeatPages: async () => [],
  getHeatmap: async () => { throw new Error('not read in this suite'); },
  getBehaviorSettings: async () => ({ heatmaps: { enabled: false }, replay: { enabled: false, storageConfigured: false, consentEnabled: false, available: false, retentionDays: 30 } }),
  listOrgs: async () => [{ orgId: 'org:1', name: 'Acme' }],
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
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
