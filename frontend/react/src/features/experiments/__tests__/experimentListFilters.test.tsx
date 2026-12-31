/**
 * unique-kill: frontend/react/src/features/experiments/ExperimentsPage.tsx — the experiment list search matching any word, Finished including running tests, or the count showing the total
 *
 * Campaign Studio EXP-20 (part) — the experiment list can be searched and filtered
 * by where a test ended.
 *
 * Sabotages (each run, each red): search matching the name only reds 1 and the
 * rule case; any-word (OR) matching reds the rule case; "Finished" including
 * running tests reds 2 and the rule case; the count showing the total reds 1 and
 * 3; a filter that matches nothing rendering an empty table reds 3; the create
 * form shown before New test, or counts left off the options, red 4. Resetting the
 * filter on a workspace switch is not tested here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../../../i18n/index.js';
import type * as EC from '../experimentsClient.js';

const access = vi.hoisted(() => ({ useFeatureAccess: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: access.useFeatureAccess }));
const api = vi.hoisted(() => ({ listExperiments: vi.fn<typeof EC.listExperiments>(), getServeDefaults: vi.fn(async () => ({ on: false })), getSplitWatch: vi.fn(async () => ({ mode: 'stop' as const })) }));
vi.mock('../experimentsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...api }));
vi.mock('../../cms/cmsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listOrgs: vi.fn(async () => [{ orgId: 'o1', name: 'Acme' }]), listPages: vi.fn(async () => []), listVersions: vi.fn(async () => []) }));
vi.mock('../../funnels/funnelsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listFunnels: vi.fn(async () => []) }));

const { ExperimentsPage, filterExperiments } = await import('../ExperimentsPage.js');

const exp = (id: string, name: string, hypothesis: string, status: EC.ExperimentStatus): EC.Experiment => ({
  experimentId: id, orgId: 'o1', name, hypothesis, surface: { kind: 'cms.page', ref: 'p1' },
  arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: 'v2', weight: 50 }],
  mode: 'decide', status, epochs: [], createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
});
const ROWS = [
  exp('e1', 'Hero headline', 'A shorter headline lifts sign-ups', 'running'),
  exp('e2', 'Pricing table', 'Annual first lifts revenue', 'concluded'),
  exp('e3', 'Checkout button', 'Green button lifts sign-ups', 'promoted'),
  exp('e4', 'Footer links', '', 'stopped'),
  exp('e5', 'Old idea', 'Never ran', 'abandoned'),
];
const names = (): string[] => screen.queryAllByRole('link').map((a) => a.textContent ?? '').filter((n) => ROWS.some((r) => r.name === n));

beforeEach(() => {
  vi.clearAllMocks();
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.listExperiments.mockResolvedValue(ROWS);
});
afterEach(cleanup);

describe('EXP-20 — experiment list search and filter', () => {
  it('1. search reads the name and the hypothesis, and the count says how many are shown', async () => {
    render(<MemoryRouter><ExperimentsPage /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Hero headline' });
    expect(screen.getByTestId('experiments-count').textContent).toBe('Showing 5 of 5');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search experiments' }), { target: { value: 'sign-ups' } });
    await waitFor(() => expect(names()).toEqual(['Hero headline', 'Checkout button']));
    expect(screen.getByTestId('experiments-count').textContent).toBe('Showing 2 of 5');
  });

  it('2. the status filter narrows to how a test ended, and combines with search', async () => {
    render(<MemoryRouter><ExperimentsPage /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Hero headline' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Show' }), { target: { value: 'finished' } });
    await waitFor(() => expect(names()).toEqual(['Pricing table', 'Footer links']));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search experiments' }), { target: { value: 'pricing' } });
    await waitFor(() => expect(names()).toEqual(['Pricing table']));
  });

  it('3. nothing matching says so and offers one button back to the full list', async () => {
    render(<MemoryRouter><ExperimentsPage /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Hero headline' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search experiments' }), { target: { value: 'zebra' } });
    expect(await screen.findByText('No experiments match')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByTestId('experiments-count').textContent).toBe('Showing 0 of 5');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search and filter' }));
    await waitFor(() => expect(names()).toHaveLength(5));
  });

  it('4. the list comes first: each status shows its count, and the create form opens from New test (ADR 1267)', async () => {
    render(<MemoryRouter><ExperimentsPage /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Hero headline' });
    expect(screen.getByRole('option', { name: 'Running (1)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Finished (2)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'All (5)' })).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'New experiment' })).toBeNull();
    const open = screen.getByRole('button', { name: 'New test' });
    expect(open.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(open);
    expect(open.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('form', { name: 'New experiment' })).toBeTruthy();
  });

  // EXP-20 / ADR 0949 D14 — losses and unclear results are found as easily as wins.
  it('5. the result filter finds a lost test, says how it lost, and counts every row somewhere', async () => {
    const out = (kind: NonNullable<EC.Experiment['outcome']>['kind'], over: Partial<NonNullable<EC.Experiment['outcome']>> = {}): Pick<EC.Experiment, 'outcome'> =>
      ({ outcome: { kind, arm: 'b', planIntact: true, at: '2026-10-20T00:00:00.000Z', final: true, ...over } });
    api.listExperiments.mockResolvedValue([
      ROWS[0]!,
      { ...ROWS[1]!, ...out('lost', { delta: -0.021, final: false }) },
      { ...ROWS[2]!, status: 'rolled_back', ...out('won', { delta: 0.034 }) },
      { ...ROWS[3]!, ...out('lost', { metric: 'refunded', planIntact: false }) },
      { ...ROWS[4]!, outcomeHidden: true },
    ]);
    render(<MemoryRouter><ExperimentsPage /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Hero headline' });
    for (const name of ['Any result (5)', 'Won (1)', 'Lost (2)', 'No clear difference (0)', 'Invalid (0)', 'Not enough data (0)', 'No result recorded (2)']) expect(screen.getByRole('option', { name }), name).toBeTruthy();
    expect(screen.getByText('Needs Analytics')).toBeTruthy();
    expect(screen.getByText('Won the test, then rolled back')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Result' }), { target: { value: 'lost' } });
    await waitFor(() => expect(names()).toEqual(['Pricing table', 'Footer links']));
    expect(screen.getByText('b: -2.1 points against the original')).toBeTruthy();
    expect(screen.getByText('Late conversions can still change this')).toBeTruthy();
    expect(screen.getByText('Limit broken: refunded')).toBeTruthy();
    expect(screen.getByText('The plan was changed after it was locked')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search experiments' }), { target: { value: 'zebra' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Clear search and filter' }));
    await waitFor(() => expect(names()).toHaveLength(5));
  });

  it('6. search also reads the change that was tested', () => {
    const rows = [{ ...ROWS[0]!, rationale: { evidence: 'Heatmap', change: 'Move the testimonials up', audience: 'New visitors' } }, ROWS[1]!];
    expect(filterExperiments(rows, 'testimonials', 'all').map((e) => e.experimentId)).toEqual(['e1']);
  });

  it('the rule: every word must match; groups map to statuses', () => {
    const ids = (q: string, g: Parameters<typeof filterExperiments>[2]): string[] => filterExperiments(ROWS, q, g).map((e) => e.experimentId);
    expect(ids('', 'all')).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(ids('LIFTS sign-ups', 'all')).toEqual(['e1', 'e3']);
    expect(ids('button lifts', 'all')).toEqual(['e3']);
    expect(ids('headline revenue', 'all')).toEqual([]);
    expect(ids('never', 'all')).toEqual(['e5']);
    expect(ids('', 'running')).toEqual(['e1']);
    expect(ids('', 'finished')).toEqual(['e2', 'e4']);
    expect(ids('', 'promoted')).toEqual(['e3']);
    expect(ids('', 'abandoned')).toEqual(['e5']);
    expect(ids('', 'not_started')).toEqual([]);
  });
});
