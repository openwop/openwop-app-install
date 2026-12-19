/**
 * Campaign Studio ANL-16 — the Analytics page says how many automated visits were left
 * out of its figures. With none, or with an older backend that does not send the count,
 * it says nothing (an absent count is unknown, never "0 were left out").
 *
 * Sabotage (AnalyticsPage.tsx): rendering the line unconditionally reds the last two
 * cases; dropping it reds the first two.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AnalyticsSummary } from '../analyticsClient.js';
import type * as Client from '../analyticsClient.js';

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
const toggles: Record<string, boolean> = {};
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: (id: string) => makeFeatureAccess({ enabled: toggles[id] ?? true, loading: false }),
}));

const { AnalyticsPage } = await import('../AnalyticsPage.js');

const summary: AnalyticsSummary = { total: 5, sessions: 2, byType: { pageview: 5, event: 0, conversion: 0 }, topPaths: [], utmSources: [] };
const renderPage = () => render(<MemoryRouter><AnalyticsPage /></MemoryRouter>);

beforeEach(() => { vi.resetAllMocks(); getNavReport.mockResolvedValue({ weeks: [], rows: [] }); getEvents.mockResolvedValue([]); getTrend.mockResolvedValue([]); getSummary.mockResolvedValue({ summary }); });
afterEach(() => { cleanup(); for (const k of Object.keys(toggles)) delete toggles[k]; });

describe('ANL-16 — automated visits left out', () => {
  it('says how many, in the plural', async () => {
    getSummary.mockResolvedValue({ summary, excludedAutomated: 42 });
    renderPage();
    expect((await screen.findByTestId('automated-excluded')).textContent).toBe('42 automated visits (bots, crawlers and scripts) were left out of these figures.');
  });
  it('says one in the singular', async () => {
    getSummary.mockResolvedValue({ summary, excludedAutomated: 1 });
    renderPage();
    expect((await screen.findByTestId('automated-excluded')).textContent).toBe('1 automated visit (a bot, crawler or script) was left out of these figures.');
  });
  it('says nothing when none were left out', async () => {
    getSummary.mockResolvedValue({ summary, excludedAutomated: 0 });
    renderPage();
    expect((await screen.findAllByText('5')).length).toBeGreaterThan(0); // the figures have rendered
    expect(screen.queryByTestId('automated-excluded')).toBeNull();
  });
  it('says nothing when the backend does not send the count', async () => {
    getSummary.mockResolvedValue({ summary });
    renderPage();
    expect((await screen.findAllByText('5')).length).toBeGreaterThan(0); // the figures have rendered
    expect(screen.queryByTestId('automated-excluded')).toBeNull();
  });
});
