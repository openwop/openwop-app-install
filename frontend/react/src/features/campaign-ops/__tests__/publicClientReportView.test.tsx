/**
 * ADR 0957 D5 (P2) — the client's link-only report page renders the frozen
 * snapshot through the SAME figures table as the agency review view.
 *
 *   - title, client and period come from the server's projection;
 *   - a null figure reads "Not available", never 0;
 *   - a LEGACY snapshot frozen before the reporting counts existed (the
 *     2026-11-08 correction: "older reports without it continue to render")
 *     renders its figures and invents no count row, no "Not available" for a
 *     count it never had, and leaks no internal metric key.
 *
 * Red witnesses (NOT RUN at authoring, 2026-11-19; the parent session runs them):
 *  - render `m.value ?? 0` in `MetricValue` (reportFigures.tsx) → the null case reds;
 *  - synthesize a row for every METRIC_NAMES entry → the legacy case reds;
 *  - render the snapshot keys raw instead of `metricLabel` → the key-leak assertion reds.
 */
import { formatDateTime } from '../../../i18n/format.js';
import { describe, it, expect, afterEach } from 'vitest';
import i18next from 'i18next';
import { render, cleanup, screen, within } from '@testing-library/react';
import { PublicClientReportView } from '../PublicClientReportView.js';

afterEach(cleanup);

const lineage = { source: 'campaign-connectors.kpiSummary', computedAt: '2026-10-01T10:00:00.000Z', rows: 2, notes: ['all-data-to-computedAt'] };
/** Frozen before `reportedRevenueRecordCount` / `reportedConversionRecordCount`. */
const LEGACY = {
  kind: 'client_report', title: 'September results', clientName: 'Harbor Client', recipientName: 'Ann',
  periodStart: '2026-09-01', periodEnd: '2026-09-30', publishedAt: '2026-10-02T09:00:00.000Z', snapshotHash: 'b'.repeat(64),
  snapshot: {
    metrics: {
      'kpi.spend': { value: 200.5, unit: 'currency', currency: 'USD', previous: null, lineage },
      'kpi.cpa': { value: null, unit: 'currency', previous: null, lineage },
    },
    tables: {},
  },
};
const label = (key: string) => String(i18next.t(`campaign-ops:${key}`));

describe('PublicClientReportView', () => {
  it('shows the report\'s own title, client and period, and a null figure as "Not available"', () => {
    render(<PublicClientReportView resource={LEGACY} />);
    expect(screen.getByRole('heading', { level: 1, name: 'September results' })).toBeTruthy();
    expect(screen.getByText(/Harbor Client/)).toBeTruthy();
    const table = screen.getByRole('table', { name: 'Figures in September results' });
    expect(table.textContent).toContain('$200.50');
    const cpa = within(table).getByRole('rowheader', { name: `${label('reportsSource_kpi')}: ${label('reportsMetric_cpa')}` }).closest('tr');
    if (!cpa) throw new Error('cpa row missing');
    expect(cpa.textContent).toContain(label('reportsNotAvailable'));
    expect(table.textContent).not.toMatch(/\$0\.00/);
  });

  it('a legacy snapshot without reporting counts renders without inventing count rows', () => {
    render(<PublicClientReportView resource={LEGACY} />);
    const table = screen.getByRole('table', { name: 'Figures in September results' });
    for (const name of ['reportedRevenueRecordCount', 'reportedConversionRecordCount']) {
      expect(within(table).queryByRole('rowheader', { name: `${label('reportsSource_kpi')}: ${label(`reportsMetric_${name}`)}` })).toBeNull();
      expect(table.textContent).not.toContain(name);
    }
    expect(within(table).getAllByRole('row')).toHaveLength(3); // header + the two frozen figures
    expect(table.textContent).not.toContain('kpi.spend');
  });

  it('a projection with no figures says so rather than rendering an empty table', () => {
    render(<PublicClientReportView resource={{ ...LEGACY, snapshot: { metrics: {}, tables: {} } }} />);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText(label('reportsPublicEmpty'))).toBeTruthy();
  });
});


/** C1 boundary proposal — prospective actual-component witnesses, UNRUN.
 * No component/table/i18n mocks: malformed input must reach the real view.
 * The original-production-view-only counterfactual keeps this file, the shared
 * table and the new catalogs fixed; see the external SENSITIVITY-PLAN.md.
 */
const boundaryMetric = (metric: unknown): Record<string, unknown> => ({
  ...LEGACY, snapshot: { metrics: { 'kpi.spend': metric } },
});
const boundarySpend = LEGACY.snapshot.metrics['kpi.spend'];
const malformedReports: Array<{ name: string; resource: Record<string, unknown> }> = [
  { name: 'an object title', resource: { ...LEGACY, title: { privateValue: 'private-bad-value' } } },
  { name: 'an object client name', resource: { ...LEGACY, clientName: { privateValue: 'private-bad-value' } } },
  { name: 'an array snapshot', resource: { ...LEGACY, snapshot: [] } },
  { name: 'an empty array metric map', resource: { ...LEGACY, snapshot: { metrics: [] } } },
  { name: 'a figure missing lineage', resource: boundaryMetric({ value: 200.5, unit: 'currency', currency: 'USD' }) },
  { name: 'a malformed figure beside valid figures', resource: { ...LEGACY, snapshot: { metrics: { ...LEGACY.snapshot.metrics, 'kpi.bad': { value: 1, unit: 'count' } } } } },
  { name: 'a string figure value', resource: boundaryMetric({ ...boundarySpend, value: 'private-bad-value' }) },
  { name: 'an unknown figure unit', resource: boundaryMetric({ ...boundarySpend, unit: 'private-bad-value' }) },
  { name: 'an object currency', resource: boundaryMetric({ ...boundarySpend, currency: { privateValue: 'private-bad-value' } }) },
  { name: 'an object lineage source', resource: boundaryMetric({ ...boundarySpend, lineage: { ...lineage, source: { privateValue: 'private-bad-value' } } }) },
  { name: 'an array computed time', resource: boundaryMetric({ ...boundarySpend, lineage: { ...lineage, computedAt: [] } }) },
  { name: 'an object row count', resource: boundaryMetric({ ...boundarySpend, lineage: { ...lineage, rows: { privateValue: 'private-bad-value' } } }) },
  { name: 'string source notes', resource: boundaryMetric({ ...boundarySpend, lineage: { ...lineage, notes: 'private-bad-value' } }) },
];

describe('PublicClientReportView render boundary', () => {
  it.each(malformedReports)('refuses $name without claiming an empty or partial report', ({ resource }) => {
    render(<PublicClientReportView resource={resource} />);
    expect(screen.getByText(label('reportsPublicInvalidTitle'))).toBeTruthy();
    expect(screen.getByText(label('reportsPublicInvalidBody'))).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText(label('reportsPublicEmpty'))).toBeNull();
    expect(screen.queryByRole('heading', { name: 'September results' })).toBeNull();
    expect(document.body.textContent).not.toContain('private-bad-value');
  });

  it.each([
    { name: 'missing fields', resource: {} },
    { name: 'a null snapshot', resource: { snapshot: null } },
    { name: 'a missing metric map', resource: { snapshot: {} } },
    { name: 'a null metric map', resource: { snapshot: { metrics: null } } },
    { name: 'an empty metric map', resource: { snapshot: { metrics: {} } } },
  ])('keeps $name as the existing empty report', ({ resource }) => {
    render(<PublicClientReportView resource={resource} />);
    expect(screen.getByText(label('reportsPublicEmpty'))).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText(label('reportsPublicInvalidTitle'))).toBeNull();
  });

  it('keeps zero distinct from null, optional comparison metadata and the frozen source disclosures', () => {
    render(<PublicClientReportView resource={{
      ...LEGACY,
      snapshot: { metrics: {
        'kpi.spend': { value: 0, unit: 'currency', currency: 'USD', lineage },
        'kpi.cpa': { value: null, unit: 'currency', currency: null, lineage: { ...lineage, notes: null } },
        'future.futureFigure': { value: 3, unit: 'count', lineage: { source: 'future.source', computedAt: lineage.computedAt, notes: ['future-source-note'] } },
      } },
    }} />);
    const table = screen.getByRole('table', { name: 'Figures in September results' });
    const spend = within(table).getByRole('rowheader', { name: `${label('reportsSource_kpi')}: ${label('reportsMetric_spend')}` }).closest('tr');
    const cpa = within(table).getByRole('rowheader', { name: `${label('reportsSource_kpi')}: ${label('reportsMetric_cpa')}` }).closest('tr');
    if (!spend || !cpa) throw new Error('frozen rows missing');
    expect(spend.textContent).toContain('$0.00');
    expect(spend.textContent).not.toContain(label('reportsNotAvailable'));
    expect(cpa.textContent).toContain(label('reportsNotAvailable'));
    expect(cpa.textContent).not.toContain('$0.00');
    expect(within(table).getByText(String(i18next.t('campaign-ops:reportsNoteWindow', { when: formatDateTime(lineage.computedAt) })))).toBeTruthy();
    expect(within(table).getAllByText('2 rows')).toHaveLength(2);
    expect(within(table).getByRole('rowheader', { name: 'future: futureFigure' })).toBeTruthy();
    expect(within(table).getByText('future.source')).toBeTruthy();
    expect(within(table).getByText('future-source-note')).toBeTruthy();
    expect(within(table).getAllByRole('row')).toHaveLength(4);
  });

  it('accepts nullish headers and ignores unrendered recipient/hash/table/previous fields', () => {
    render(<PublicClientReportView resource={{
      ...LEGACY, title: null, clientName: null, periodStart: null, periodEnd: null, publishedAt: null,
      recipientName: { privateValue: 'private-unused-value' }, snapshotHash: ['private-unused-value'],
      snapshot: { tables: ['private-unused-value'], metrics: {
        'kpi.spend': { ...boundarySpend, previous: { privateValue: 'private-unused-value' } },
      } },
    }} />);
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.queryByText(label('reportsPublicInvalidTitle'))).toBeNull();
    expect(document.body.textContent).toContain('$200.50');
    expect(document.body.textContent).not.toContain('private-unused-value');
  });

  it('replaces an old valid table with the failed-display state and can render a later valid report', () => {
    const view = render(<PublicClientReportView resource={LEGACY} />);
    expect(screen.getByRole('table', { name: 'Figures in September results' })).toBeTruthy();
    view.rerender(<PublicClientReportView resource={{ ...LEGACY, snapshot: { metrics: [] } }} />);
    expect(screen.getByText(label('reportsPublicInvalidTitle'))).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'September results' })).toBeNull();
    view.rerender(<PublicClientReportView resource={LEGACY} />);
    expect(screen.queryByText(label('reportsPublicInvalidTitle'))).toBeNull();
    expect(screen.getByRole('table', { name: 'Figures in September results' })).toBeTruthy();
  });
});
