/**
 * Campaign Studio EXP-08 — reading a Decide result:
 *  1. the original winning is called a loss, never "variant control wins", and every
 *     variant row is marked Lost;
 *  2. a variant winning keeps the winner wording; its row is Winner, the original is
 *     Lost, and a third arm the verdict says nothing about is not marked;
 *  3. relative lift is the difference as a share of the original's rate, signed; it is
 *     a dash for the original and when the original has no conversions;
 *  4. with no winner there is no Result column and no row is marked.
 *
 *  5. (pure) a guardrail breach names an arm too, and that arm is never marked Winner.
 *  6. a variant's win states both rates and the likely range under the verdict; a loss
 *     states no such figures; a finished test shows its result before its arms and
 *     plan, a running one after them.
 *
 * Sabotage-witnessed (resultReading.ts): `isLoss` always false reds 1; dividing by the
 * arm's own rate reds 1 and 2; marking rows under any verdict reds 5 (not 4: the page
 * also hides the column, so 4 alone does not catch it).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { t } from 'i18next';
import type * as EC from '../experimentsClient.js';
import type { DecideResults, Experiment } from '../experimentsClient.js';

const access = vi.hoisted(() => ({ useFeatureAccess: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: access.useFeatureAccess }));

const confirmMock = vi.hoisted(() => ({ confirm: vi.fn(async () => true) }));
vi.mock('../../../ui/confirm.js', () => confirmMock);

const api = vi.hoisted(() => ({
  getExperiment: vi.fn<typeof EC.getExperiment>(),
  getResults: vi.fn<typeof EC.getResults>(),
  powerCalc: vi.fn<typeof EC.powerCalc>(),
  transition: vi.fn<typeof EC.transition>(),
  lockPlan: vi.fn<typeof EC.lockPlan>(),
  updateExperiment: vi.fn<typeof EC.updateExperiment>(),
  deleteExperiment: vi.fn<typeof EC.deleteExperiment>(),
  reallocate: vi.fn<typeof EC.reallocate>(),
  getGates: vi.fn<typeof EC.getGates>(),
}));
vi.mock('../experimentsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});

const cms = vi.hoisted(() => ({ listVersions: vi.fn(async () => [{ versionId: 'v2', version: 3, snapshot: { title: 'Short hero', slug: 's', sections: [] }, publishedAt: '', publishedBy: '' }]), listPages: vi.fn(async () => []) }));
vi.mock('../../cms/cmsClient.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), ...cms }));

const { ExperimentDetailPage } = await import('../ExperimentDetailPage.js');
const { armOutcome, isLoss, relativeLift, winnerFigures } = await import('../resultReading.js');

const PLAN = { primaryMetric: { kind: 'conversion' as const, name: 'signup' }, guardrails: [] as [], baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8, fdrQ: 0.05, minDays: 7, maxDays: 30 };
const EXP = (over: Partial<Experiment> = {}): Experiment => ({
  experimentId: 'exp:1', orgId: 'o1', name: 'Hero test', hypothesis: 'Shorter wins',
  surface: { kind: 'cms.page', ref: 'p1' },
  arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: 'v2', weight: 50 }],
  mode: 'decide', status: 'draft', epochs: [], createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
  ...over,
});
const RESULTS = (over: Partial<DecideResults> = {}): DecideResults => ({
  experimentId: 'exp:1', status: 'running', mode: 'decide', planHash: 'h',
  verdict: { kind: 'srm_halt' },
  arms: [{ key: 'control', units: 300, conversions: 30, rate: 0.1 }, { key: 'b', units: 100, conversions: 10, rate: 0.1, delta: 0, confidenceSequence: [-0.05, 0.05], pValue: 1, qValue: 1 }],
  srm: { chiSquare: 100, pValue: 1e-23, mismatch: true, alpha: 0.001 },
  gates: { minDays: 7, daysElapsed: 2, minSamplePerArm: 7438, smallestArm: 100, met: false },
  coverage: { status: 'complete', retainedSince: null },
  computedAt: '2026-10-03T00:00:00.000Z',
  ...over,
});

const view = (): void => {
  render(
    <MemoryRouter initialEntries={['/experiments/exp%3A1?org=o1']}>
      <Routes><Route path="/experiments/:experimentId" element={<ExperimentDetailPage />} /></Routes>
    </MemoryRouter>,
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.powerCalc.mockResolvedValue(7438);
  api.getGates.mockRejectedValue(new Error('not stubbed in this case'));
});
afterEach(cleanup);


const RUNNING = (): Experiment => EXP({ status: 'running', startedAt: '2026-10-02T00:00:00.000Z', plan: { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } });
const rows = async (): Promise<string[][]> => {
  const table = (await screen.findByText(t('experiments:captionResults'))).closest('table')!;
  return within(table).getAllByRole('row').map((r) => within(r).getAllByRole(r.querySelector('th') ? 'columnheader' : 'cell').map((c) => c.textContent ?? ''));
};

describe('EXP-08 — reading a Decide result', () => {
  it('the original winning is a loss, and every variant row is marked Lost', async () => {
    api.getExperiment.mockResolvedValue(RUNNING());
    api.getResults.mockResolvedValue(RESULTS({
      verdict: { kind: 'winner', arm: 'control' }, srm: null,
      arms: [{ key: 'control', units: 8000, conversions: 800, rate: 0.1 }, { key: 'b', units: 8000, conversions: 640, rate: 0.08, delta: -0.02, confidenceSequence: [-0.03, -0.01], pValue: 0.001, qValue: 0.001 }],
    }));
    view();
    const table = await rows();
    expect(screen.getByText(t('experiments:verdict_loss', { arm: 'control' }))).toBeTruthy();
    expect(document.body.textContent ?? '').not.toContain(t('experiments:verdict_winner', { arm: 'control' }));
    expect(table[0]!.at(-1)).toBe(t('experiments:colOutcome'));
    expect(table[1]!.at(-1)).toBe(t('experiments:outcomeWinner'));
    expect(table[2]!.at(-1)).toBe(t('experiments:outcomeLost'));
    expect(table[2]![5]).toBe('-20%'); // −2 points on a 10% rate
  });

  it('a variant winning: Winner on its row, Lost on the original, nothing on an arm the verdict is silent about', async () => {
    api.getExperiment.mockResolvedValue(RUNNING());
    api.getResults.mockResolvedValue(RESULTS({
      verdict: { kind: 'winner', arm: 'b' }, srm: null,
      arms: [
        { key: 'control', units: 8000, conversions: 800, rate: 0.1 },
        { key: 'b', units: 8000, conversions: 1000, rate: 0.125, delta: 0.025, confidenceSequence: [0.01, 0.04], pValue: 0.001, qValue: 0.002 },
        { key: 'c', units: 8000, conversions: 816, rate: 0.102, delta: 0.002, confidenceSequence: [-0.01, 0.012], pValue: 0.9, qValue: 0.9 },
      ],
    }));
    view();
    const table = await rows();
    expect(screen.getByText(t('experiments:verdict_winner', { arm: 'b' }))).toBeTruthy();
    expect(table.slice(1).map((r) => r.at(-1))).toEqual([t('experiments:outcomeLost'), t('experiments:outcomeWinner'), '—']);
    expect(table.slice(1).map((r) => r[5])).toEqual(['—', '+25%', '+2%']);
    expect(screen.getByText(t('experiments:relativeHelp'))).toBeTruthy();
    expect(screen.getByTestId('verdict-figures').textContent).toBe(t('experiments:verdictFiguresRange', { rate: '12.5%', control: '10%', lo: '+1', hi: '+4' }));
  });

  it('a finished test leads with its result; a running one keeps it after the arms and plan', async () => {
    const won = RESULTS({ verdict: { kind: 'winner', arm: 'b' }, srm: null, arms: [
      { key: 'control', units: 8000, conversions: 800, rate: 0.1 },
      { key: 'b', units: 8000, conversions: 1000, rate: 0.125, delta: 0.025, confidenceSequence: [0.01, 0.04], pValue: 0.001, qValue: 0.002 },
    ] });
    const order = async (): Promise<boolean> => {
      const results = await screen.findByRole('heading', { name: t('experiments:resultsTitle') });
      const arms = screen.getByRole('heading', { name: t('experiments:armsTitle') });
      return !!(results.compareDocumentPosition(arms) & Node.DOCUMENT_POSITION_FOLLOWING);
    };
    api.getExperiment.mockResolvedValue({ ...RUNNING(), status: 'stopped' });
    api.getResults.mockResolvedValue({ ...won, status: 'stopped' });
    view();
    expect(await order(), 'stopped: result first').toBe(true);
    cleanup();
    api.getExperiment.mockResolvedValue(RUNNING());
    api.getResults.mockResolvedValue(won);
    view();
    expect(await order(), 'running: result last').toBe(false);
  });

  it('relative lift is a dash when the original has no conversions', async () => {
    api.getExperiment.mockResolvedValue(RUNNING());
    api.getResults.mockResolvedValue(RESULTS({
      verdict: { kind: 'running' }, srm: null,
      arms: [{ key: 'control', units: 50, conversions: 0, rate: 0 }, { key: 'b', units: 50, conversions: 5, rate: 0.1, delta: 0.1, confidenceSequence: [-0.2, 0.4], pValue: 0.5, qValue: 0.5 }],
    }));
    view();
    const table = await rows();
    expect(table.slice(1).map((r) => r[5])).toEqual(['—', '—']);
  });

  it('with no winner there is no Result column and no row is marked', async () => {
    api.getExperiment.mockResolvedValue(RUNNING());
    api.getResults.mockResolvedValue(RESULTS({ verdict: { kind: 'no_difference' }, srm: null }));
    view();
    const table = await rows();
    expect(table[0]).toHaveLength(7);
    expect(table[0]).not.toContain(t('experiments:colOutcome'));
    expect(screen.queryByText(t('experiments:outcomeWinner'))).toBeNull();
    expect(screen.queryByText(t('experiments:outcomeLost'))).toBeNull();
  });

  it('(pure) a loss and a no-call give no winner figures; a win without a range gives the rates only', () => {
    const arms = [{ key: 'control', units: 10, conversions: 2, rate: 0.2 }, { key: 'b', units: 10, conversions: 1, rate: 0.1, delta: -0.1 }];
    expect(winnerFigures({ verdict: { kind: 'winner', arm: 'control' }, arms })).toBeNull();
    expect(winnerFigures({ verdict: { kind: 'no_difference' }, arms })).toBeNull();
    expect(winnerFigures({ verdict: { kind: 'winner', arm: 'b' }, arms })).toEqual({ arm: 'b', rate: 0.1, controlRate: 0.2 });
  });

  it('(pure) a guardrail breach names an arm too, and that arm is never marked Winner', () => {
    const arms = [{ key: 'control', units: 10, conversions: 1, rate: 0.1 }, { key: 'b', units: 10, conversions: 2, rate: 0.2, delta: 0.1 }];
    const breach = { verdict: { kind: 'guardrail_breach' as const, metric: 'refunds', arm: 'b' }, arms };
    expect([armOutcome(breach, 0), armOutcome(breach, 1)]).toEqual([null, null]);
    expect(isLoss(breach)).toBe(false);
    expect(isLoss({ verdict: { kind: 'guardrail_breach' as const, metric: 'refunds', arm: 'control' }, arms })).toBe(false);
    // A winner the table does not list marks nothing, and an index past the end is null.
    const stray = { verdict: { kind: 'winner' as const, arm: 'zz' }, arms };
    expect([armOutcome(stray, 0), armOutcome(stray, 1), armOutcome(stray, 9)]).toEqual([null, null, null]);
    expect(relativeLift({ delta: 0.1 }, undefined)).toBeNull();
    expect(relativeLift({}, arms[0])).toBeNull();
    expect(relativeLift({ delta: -0.05 }, arms[0])).toBeCloseTo(-0.5, 10);
  });
});
