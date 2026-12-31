/**
 * ADR 0949 P2b — the experiment page speaks Decide, not "significant":
 *   1. a draft shows the live sample size, offers no Launch, and tells an outage from
 *      bad input in both directions;
 *   2. a locked draft shows the locked sample size and launches only after a
 *      confirm;
 *   3. an SRM halt shows the halt warning and the verdict, and no page ever
 *      renders the word "significant";
 *   4. a legacy test is read-only here.
 *
 * Sabotage (w76 probes): ignoring the launch confirm reds 2; showing `sampleInvalid`
 * for every failure, or `sampleFailed` for every failure, reds 1; offering Launch on an
 * unlocked draft reds 1; dropping the SRM Notice reds 3.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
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
  feasibilityEstimate: vi.fn<typeof EC.feasibilityEstimate>(),
  measuredTraffic: vi.fn<typeof EC.measuredTraffic>(),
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
const { ExperimentsRequestError } = await import('../experimentsClient.js');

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
/** The live sample size is debounced 300 ms: step past it instead of waiting for it. */
const passDebounce = (): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(300); });

beforeEach(() => {
  vi.clearAllMocks();
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.powerCalc.mockResolvedValue(7438);
  api.getGates.mockRejectedValue(new Error('not stubbed in this case'));
  api.measuredTraffic.mockResolvedValue({ available: false, reason: 'unsupported' });
});
afterEach(cleanup);

describe('ADR 0949 P2b — experiment page', () => {
  it('a draft shows the live sample size; an outage is not reported as bad input', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      api.getExperiment.mockResolvedValue(EXP({ planDraft: PLAN }));
      view();
      const minDays = await screen.findByLabelText(/Minimum days/);
      await passDebounce();
      expect(await screen.findByText(t('experiments:sampleNeeded', { n: '7,438' }))).toBeTruthy();
      expect(api.powerCalc).toHaveBeenCalledWith('o1', { baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8, fdrQ: 0.05, arms: 2 });
      expect(screen.queryByRole('button', { name: t('experiments:launch') })).toBeNull(); // nothing is locked yet

      api.powerCalc.mockRejectedValue(new ExperimentsRequestError('down', 503));
      fireEvent.change(minDays, { target: { value: '8' } });
      await passDebounce();
      expect(await screen.findByText(t('experiments:sampleFailed'))).toBeTruthy();
      expect(screen.queryByText(t('experiments:sampleInvalid'))).toBeNull();

      api.powerCalc.mockRejectedValue(new ExperimentsRequestError('bad', 400));
      fireEvent.change(minDays, { target: { value: '9' } });
      await passDebounce();
      expect(await screen.findByText(t('experiments:sampleInvalid'))).toBeTruthy();
      expect(screen.queryByText(t('experiments:sampleFailed'))).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // ADR 0949 P7 — the screen has no guardrail editor and used to send `guardrails: []`,
  // which erased limits set through the API. Sabotage: send [] on save, then on lock.
  it('saving and locking a plan keep the guardrails it already has, and show them as text', async () => {
    const guardrails = [
      { metric: { kind: 'rate', name: 'refund' }, direction: 'up_is_bad' as const, niMargin: 0.02 },
      { metric: { kind: 'rate', name: 'opportunity' }, direction: 'down_is_bad' as const, niMargin: 0.015 },
    ];
    api.getExperiment.mockResolvedValue(EXP({ rationale: { evidence: 'e', change: 'c', audience: 'a' }, planDraft: { ...PLAN, guardrails } }));
    confirmMock.confirm.mockResolvedValue(true);
    view();
    const box = await screen.findByTestId('plan-guardrails');
    expect(Array.from(box.querySelectorAll('li > span')).map((el) => el.textContent)).toEqual(['refund must not rise by 2 percentage points or more', 'opportunity must not fall by 1.5 percentage points or more']);
    expect(box.querySelector('input')).toBeNull(); // no adding, no editing
    fireEvent.change(screen.getByLabelText(/Minimum days/), { target: { value: '8' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('experiments:savePlan') })); });
    expect(api.updateExperiment).toHaveBeenCalledWith('o1', 'exp:1', { plan: { ...PLAN, minDays: 8, guardrails } });
    const lock = screen.getByRole('button', { name: t('experiments:lockPlan') });
    await waitFor(() => expect(lock).toHaveProperty('disabled', false));
    fireEvent.click(lock);
    await waitFor(() => expect(api.lockPlan).toHaveBeenCalledWith('o1', 'exp:1', { ...PLAN, guardrails }));
  });

  // Sabotage: skip the confirm; drop the `unsupported_metric` branch (the refusal is a toast
  // that names nothing on screen); send the stored guardrails instead of the kept ones.
  it('a refused lock names the limit that blocks it; removing it, once confirmed, lets the plan lock', async () => {
    const refund = { metric: { kind: 'rate', name: 'refund' }, direction: 'up_is_bad' as const, niMargin: 0.02 };
    const slow = { metric: { kind: 'rate', name: 'slow_page' }, direction: 'up_is_bad' as const, niMargin: 0.05 };
    api.getExperiment.mockResolvedValue(EXP({ rationale: { evidence: 'e', change: 'c', audience: 'a' }, planDraft: { ...PLAN, guardrails: [refund, slow] } }));
    api.lockPlan.mockRejectedValueOnce(new ExperimentsRequestError('no', 400, 'unsupported_metric', ['refund']));
    confirmMock.confirm.mockResolvedValue(true);
    view();
    const box = await screen.findByTestId('plan-guardrails');
    const lock = screen.getByRole('button', { name: t('experiments:lockPlan') });
    await waitFor(() => expect(lock).toHaveProperty('disabled', false));
    fireEvent.click(lock);
    await waitFor(() => expect(box.textContent).toContain('can’t count refund. Remove that limit'));
    expect(box.textContent).not.toContain('count slow_page');

    const remove = (): HTMLElement => screen.getByRole('button', { name: 'Remove this limit: refund' });
    confirmMock.confirm.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(remove()); });
    expect(remove(), 'a declined confirm removes nothing').toBeTruthy();
    await act(async () => { fireEvent.click(remove()); });
    expect(screen.queryByRole('button', { name: 'Remove this limit: refund' })).toBeNull();
    expect(box.textContent).not.toContain('can’t count');
    expect(box.textContent).toContain(t('experiments:guardrailsRemovedPending'));
    expect(api.updateExperiment, 'nothing is stored until a save or a lock').not.toHaveBeenCalled();

    fireEvent.click(lock);
    await waitFor(() => expect(api.lockPlan).toHaveBeenLastCalledWith('o1', 'exp:1', { ...PLAN, guardrails: [slow] }));
  });

  it('a locked plan shows its limits with no way to remove them', async () => {
    const guardrails = [{ metric: { kind: 'rate', name: 'refund' }, direction: 'up_is_bad' as const, niMargin: 0.02 }];
    api.getExperiment.mockResolvedValue(EXP({ plan: { ...PLAN, guardrails, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } }));
    view();
    const box = await screen.findByTestId('plan-guardrails');
    expect(box.textContent).toContain('refund must not rise');
    expect(box.querySelector('button')).toBeNull();
  });

  it('a plan without guardrails shows no such list', async () => {
    api.getExperiment.mockResolvedValue(EXP({ planDraft: PLAN }));
    view();
    await screen.findByLabelText(/Minimum days/);
    expect(screen.queryByTestId('plan-guardrails')).toBeNull();
  });

  it('a locked draft launches only after a confirm', async () => {
    api.getExperiment.mockResolvedValue(EXP({ plan: { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } }));
    api.transition.mockResolvedValue(EXP({ status: 'running' }));
    confirmMock.confirm.mockResolvedValueOnce(false);
    view();
    expect(await screen.findByText(t('experiments:sampleLocked', { n: '7,438' }))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('experiments:launch') }));
    await waitFor(() => expect(confirmMock.confirm).toHaveBeenCalledTimes(1));
    expect(api.transition).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: t('experiments:launch') }));
    await waitFor(() => expect(api.transition).toHaveBeenCalledWith('o1', 'exp:1', 'launch'));
  });

  // Campaign Studio EXP-09 — a test the split watch stopped says so, with when and
  // the counts it saw. Sabotage (each run, each red): the notice not rendered; the
  // counts taken from the plan weights; the notice shown on a test a person stopped.
  it('EXP-09: a test stopped by the split watch says when and on what counts', async () => {
    api.getExperiment.mockResolvedValue(EXP({
      status: 'stopped', startedAt: '2026-10-02T00:00:00.000Z', stoppedAt: '2026-10-05T09:00:00.000Z',
      plan: { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' },
      autoStop: { reason: 'sample_ratio_mismatch', at: '2026-10-05T09:00:00.000Z', chiSquare: 100, pValue: 0.0000001, units: { control: 300, b: 100 } },
    }));
    api.getResults.mockResolvedValue(RESULTS());
    view();
    const note = await screen.findByTestId('experiment-auto-stop');
    expect(note.textContent).toMatch(/stopped automatically/);
    expect(note.textContent).toContain('control: 300 visitors, planned 50%');
    expect(note.textContent).toContain('b: 100 visitors, planned 50%');
    expect(note.textContent).toMatch(/2026|Oct/);
  });

  it('EXP-09: a broken split the client chose to be told about says so while the test runs, and not once it is stopped', async () => {
    const notice = { reason: 'sample_ratio_mismatch' as const, at: '2026-10-05T09:00:00.000Z', chiSquare: 100, pValue: 0.0000001, units: { control: 300, b: 100 } };
    const plan = { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' };
    api.getExperiment.mockResolvedValue(EXP({ status: 'running', startedAt: '2026-10-02T00:00:00.000Z', plan, splitNotice: notice }));
    api.getResults.mockResolvedValue(RESULTS());
    view();
    const note = await screen.findByTestId('experiment-split-notice');
    expect(note.textContent).toMatch(/still running because this client chose to be told only/);
    expect(note.textContent).toContain('control: 300 visitors, planned 50%');
    expect(screen.queryByTestId('experiment-auto-stop')).toBeNull();
    cleanup();
    api.getExperiment.mockResolvedValue(EXP({ status: 'stopped', startedAt: '2026-10-02T00:00:00.000Z', stoppedAt: '2026-10-06T00:00:00.000Z', plan, splitNotice: notice }));
    view();
    await screen.findByText(t('experiments:verdict_srm_halt'));
    expect(screen.queryByTestId('experiment-split-notice')).toBeNull();
  });

  // ADR 1377. Sabotage: leave the notice out; link to the live page.
  it('a rollback that waits for a draft says that visitors still see the version that lost, and leads to the draft', async () => {
    const plan = { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' };
    api.getExperiment.mockResolvedValue(EXP({ status: 'rolled_back', startedAt: '2026-10-02T00:00:00.000Z', plan, promotion: { rollbackHeld: { at: '2026-10-05T09:00:00.000Z', pageId: 'draft:1' } } }));
    api.getResults.mockResolvedValue(RESULTS());
    view();
    const note = await screen.findByTestId('experiment-rollback-held');
    expect(note.textContent).toMatch(/visitors still see the version that lost/);
    expect(within(note).getByRole('link', { name: 'Open the draft' }).getAttribute('href')).toMatch(/^\/cms\/p\/[^/]+\/draft%3A1$/);
    expect(screen.queryByRole('button', { name: 'Dismiss this note' })).toBeNull(); // the losing version is still live
    cleanup();
    api.getExperiment.mockResolvedValue(EXP({ status: 'rolled_back', startedAt: '2026-10-02T00:00:00.000Z', plan, promotion: { rollbackHeld: { at: '2026-10-05T09:00:00.000Z', pageId: 'page:1', changed: true } } }));
    view();
    const changed = await screen.findByTestId('experiment-rollback-held');
    expect(changed.textContent).toMatch(/content has been changed since/);
    expect(within(changed).getByRole('link', { name: 'Open the page' }).getAttribute('href')).toMatch(/\/page%3A1$/);
    api.transition.mockResolvedValue(EXP({ status: 'rolled_back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss this note' }));
    await waitFor(() => expect(api.transition).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'dismiss-rollback-note'));
    cleanup();
    api.getExperiment.mockResolvedValue(EXP({ status: 'rolled_back', startedAt: '2026-10-02T00:00:00.000Z', plan, promotion: {} }));
    view();
    await screen.findByText(t('experiments:status_rolled_back'));
    expect(screen.queryByTestId('experiment-rollback-held')).toBeNull();
  });

  it('EXP-09: a test a person stopped shows no such notice', async () => {
    api.getExperiment.mockResolvedValue(EXP({ status: 'stopped', startedAt: '2026-10-02T00:00:00.000Z', stoppedAt: '2026-10-05T09:00:00.000Z', plan: { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } }));
    api.getResults.mockResolvedValue(RESULTS());
    view();
    await screen.findByText(t('experiments:verdict_srm_halt'));
    expect(screen.queryByTestId('experiment-auto-stop')).toBeNull();
  });

  it('an SRM halt shows the warning and the verdict, never "significant"', async () => {
    api.getExperiment.mockResolvedValue(EXP({ status: 'running', startedAt: '2026-10-02T00:00:00.000Z', plan: { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } }));
    api.getResults.mockResolvedValue(RESULTS());
    view();
    expect(await screen.findByText(t('experiments:srmHaltNotice'))).toBeTruthy();
    expect(screen.getByText(t('experiments:verdict_srm_halt'))).toBeTruthy();
    expect(document.body.textContent ?? '').not.toMatch(/significan/i);
  });

  // Campaign Studio EXP-06. Sabotages (each run, each red): the warning shown for an
  // intact plan; the warning never shown.
  it('EXP-06: a plan changed after its lock is flagged; an intact one, or an older backend, is not', async () => {
    api.getExperiment.mockResolvedValue(EXP({ status: 'running', startedAt: '2026-10-02T00:00:00.000Z', plan: { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } }));
    api.getResults.mockResolvedValue(RESULTS({ planIntegrity: 'changed' }));
    view();
    expect((await screen.findByTestId('plan-changed')).textContent).toContain(t('experiments:planChangedNotice'));
    cleanup();
    for (const planIntegrity of ['intact', undefined] as const) {
      api.getResults.mockResolvedValue(RESULTS(planIntegrity ? { planIntegrity } : {}));
      view();
      expect(await screen.findByText(t('experiments:verdict_srm_halt'))).toBeTruthy();
      expect(screen.queryByTestId('plan-changed')).toBeNull();
      cleanup();
    }
  });

  it('ux-review: arms name their content, running reads as an accent chip, results refresh', async () => {
    api.getExperiment.mockResolvedValue(EXP({ status: 'running', startedAt: '2026-10-02T00:00:00.000Z', plan: { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } }));
    api.getResults.mockResolvedValue(RESULTS({ verdict: { kind: 'running' }, srm: null }));
    view();
    expect(await screen.findByText('Version 3: Short hero')).toBeTruthy();
    // DESIGN.md §5.3 names the tone per status; the class is the claim here.
    expect(screen.getByText(t('experiments:status_running')).className).toContain('chip--accent');
    fireEvent.click(screen.getByRole('button', { name: t('experiments:refreshResults') }));
    await waitFor(() => expect(api.getResults).toHaveBeenCalledTimes(2));
  });

  it('a legacy test is read-only here', async () => {
    api.getExperiment.mockResolvedValue(EXP({ legacy: true, status: 'running', startedAt: '2026-10-02T00:00:00.000Z' }));
    view();
    expect(await screen.findByText(t('experiments:legacyNotice'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('experiments:stop') })).toBeNull();
    expect(screen.queryByRole('form', { name: t('experiments:planTitle') })).toBeNull();
    expect(api.getResults).not.toHaveBeenCalled();
  });

  it('ADR 0949 P4b — an Optimize experiment shows estimates, never a verdict, launches without a plan, and rebalances on demand', async () => {
    const optimize = { rewardMetric: { kind: 'conversion' as const, name: 'signup' }, floorPct: 5, epochMinutes: 1440 };
    api.getExperiment.mockResolvedValue(EXP({ mode: 'optimize', optimize, status: 'running', startedAt: '2026-10-02T00:00:00.000Z' }));
    api.getResults.mockResolvedValue({
      experimentId: 'exp:1', status: 'running', mode: 'optimize', epoch: 2, weights: { control: 20, b: 80 },
      arms: [{ key: 'control', units: 400, conversions: 20, rate: 0.05, probabilityBest: 0.01, expectedLoss: 0.08 }, { key: 'b', units: 400, conversions: 60, rate: 0.15, probabilityBest: 0.99, expectedLoss: 0.0001 }],
      floorPct: 5, stickinessCapped: false, coverage: { status: 'complete', retainedSince: null }, computedAt: '2026-10-03T00:00:00.000Z',
    });
    api.reallocate.mockResolvedValue({ outcome: 'too_soon', epoch: 2 });
    view();
    expect(await screen.findByText(t('experiments:colProbabilityBest'))).toBeTruthy();
    expect(screen.getByText(/never declares a winner/)).toBeTruthy();
    expect(document.body.textContent ?? '').not.toMatch(/Verdict|significan|wins\./i);
    expect(screen.queryByRole('form', { name: t('experiments:planTitle') })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Rebalance now' }));
    await waitFor(() => expect(api.reallocate).toHaveBeenCalledWith('o1', 'exp:1'));
  });

  it('ADR 0949 P4b — an Optimize draft with settings can launch without a plan', async () => {
    api.getExperiment.mockResolvedValue(EXP({ mode: 'optimize', optimize: { rewardMetric: { kind: 'conversion', name: 'c' }, floorPct: 5, epochMinutes: 60 } }));
    view();
    expect(await screen.findByRole('button', { name: t('experiments:launch') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('experiments:lockPlan') })).toBeNull();
  });

  it('ADR 0950 P0 — a running Decide experiment shows its promotion checks', async () => {
    api.getExperiment.mockResolvedValue(EXP({ status: 'running', startedAt: '2026-10-02T00:00:00.000Z', plan: { ...PLAN, minSamplePerArm: 7438, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } }));
    api.getResults.mockResolvedValue(RESULTS({ verdict: { kind: 'running' }, srm: null }));
    api.getGates.mockResolvedValue({ experimentId: 'exp:1', winner: null, allPass: false, snapshot: { planHash: 'h', cellsHash: 'c', computedAt: '2026-10-03T00:00:00.000Z' },
      gates: [{ id: 'G1', status: 'pass', value: {} }, { id: 'G2', status: 'fail', reason: 'below_sample', value: { smallestArm: 100, minSamplePerArm: 7438 } }] });
    view();
    expect(await screen.findByText(t('experiments:gatesTitle'))).toBeTruthy();
    const list = within(screen.getByRole('list', { name: t('experiments:gatesTitle') }));
    const gateRow = (id: 'G1' | 'G2') => {
      const row = list.getByText(t(`experiments:gate_${id}`)).closest<HTMLElement>('li');
      if (!row) throw new Error('no gate row');
      return within(row);
    };
    expect(gateRow('G1').getByText(t('experiments:gateStatus_pass'))).toBeTruthy();
    expect(gateRow('G2').getByText(t('experiments:gateStatus_fail'))).toBeTruthy();
    expect(gateRow('G2').getByText(t('experiments:gateReason_below_sample', { smallest: '100', min: '7,438' }))).toBeTruthy();
  });
});

// Campaign Studio EXP-15 — with a daily visitor figure, the plan says how long it would
// take and what to do about it. The figure is a planning aid and never blocks the lock.
// Sabotage (ExperimentDetailPage), run together: dropping the `> 0` check reds the first
// case; rendering `feasibility_run` for every advice reds two of the three advice cases.
// The outage case has no sabotage run against it.
describe('EXP-15 — how long the plan would take', () => {
  const est = (over: Partial<EC.Feasibility>): EC.Feasibility => ({ needed: 14876, dailyUnits: 400, days: 38, verdict: 'slow', advice: 'simplify', ...over });
  const open = async (): Promise<HTMLInputElement> => {
    // A complete saved rationale (EXP-01, #6915), so only the estimate could block the lock.
    api.getExperiment.mockResolvedValue(EXP({ planDraft: PLAN, rationale: { evidence: 'Most visitors leave before the form.', change: 'A shorter hero.', audience: 'New visitors.' } }));
    view();
    const input = await screen.findByLabelText(new RegExp(`^${t('experiments:fieldDailyVisitors')}`));
    await passDebounce();
    return input as HTMLInputElement;
  };
  const type = async (input: HTMLInputElement, value: string): Promise<void> => {
    fireEvent.change(input, { target: { value } });
    await passDebounce();
  };

  it('nothing is asked or shown until a figure above 0 is typed; then it is asked with the plan and the figure', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      api.feasibilityEstimate.mockResolvedValue(est({}));
      const input = await open();
      expect(api.feasibilityEstimate).not.toHaveBeenCalled();
      expect(screen.queryByTestId('feasibility')).toBeNull();
      for (const bad of ['0', '-5', 'lots', '']) await type(input, bad);
      expect(api.feasibilityEstimate).not.toHaveBeenCalled();
      await type(input, '400');
      expect(api.feasibilityEstimate).toHaveBeenCalledTimes(1);
      expect(api.feasibilityEstimate).toHaveBeenCalledWith('o1', { baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8, fdrQ: 0.05, arms: 2, dailyUnits: 400 });
      expect((await screen.findByTestId('feasibility')).getAttribute('data-verdict')).toBe('slow');
      // Clearing the figure clears the estimate.
      await type(input, '');
      expect(screen.queryByTestId('feasibility')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it.each([
    [est({ days: 7, verdict: 'feasible', advice: 'run' }), 'That is a workable length for a test.'],
    [est({ days: 38, verdict: 'slow', advice: 'simplify' }), 'Consider fewer variants, a larger expected lift, or a busier page.'],
    [est({ days: 400, verdict: 'not_feasible', advice: 'research' }), 'Customer interviews or a survey would tell you more, sooner.'],
  ])('says the days, the need and the advice (%#)', async (f, advice) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      api.feasibilityEstimate.mockResolvedValue(f);
      await type(await open(), '400');
      const text = (await screen.findByTestId('feasibility')).textContent ?? '';
      expect(text).toBe(`At 400 visitors a day, this plan needs 14,876 visitors and would take about ${f.days} days. ${text.slice(text.indexOf('days. ') + 6)}`);
      expect(text.endsWith(advice)).toBe(true);
      // The lock is never disabled by the estimate.
      expect((screen.getByRole('button', { name: t('experiments:lockPlan') }) as HTMLButtonElement).disabled).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('an outage says the estimate could not be worked out; an older host with no estimate shows nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      api.feasibilityEstimate.mockRejectedValue(new ExperimentsRequestError('down', 503));
      const input = await open();
      await type(input, '400');
      expect(await screen.findByTestId('feasibility-failed')).toBeTruthy();
      expect(screen.queryByTestId('feasibility')).toBeNull();
      api.feasibilityEstimate.mockResolvedValue(null);
      await type(input, '500');
      expect(screen.queryByTestId('feasibility')).toBeNull();
      expect(screen.queryByTestId('feasibility-failed')).toBeNull();
    } finally { vi.useRealTimers(); }
  });
});

// Campaign Studio EXP-05 — the page's measured traffic is offered as the daily figure.
// Sabotage (each reds a case here): fill the field without being asked; print the total
// as the daily rate; ask for a locked plan; show a failed read or an unsupported target
// as "no visitors"; leave the button enabled once the figure is in the field.
describe('EXP-05 — the measured traffic of the page', () => {
  const WHY = { evidence: 'Most visitors leave before the form.', change: 'A shorter hero.', audience: 'New visitors.' };
  const draft = async (): Promise<HTMLInputElement> => {
    api.getExperiment.mockResolvedValue(EXP({ planDraft: PLAN, rationale: WHY }));
    view();
    return (await screen.findByLabelText(new RegExp(`^${t('experiments:fieldDailyVisitors')}`))) as HTMLInputElement;
  };

  it('says the measured rate and what it is from, fills the field only when asked, and the estimate follows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      api.measuredTraffic.mockResolvedValue({ available: true, units: 1234, days: 14, dailyUnits: 88.1, since: '2026-06-01T00:00:00.000Z', until: '2026-06-15T00:00:00.000Z' });
      api.feasibilityEstimate.mockResolvedValue({ needed: 14876, dailyUnits: 88.1, days: 169, verdict: 'slow', advice: 'simplify' });
      const input = await draft();
      const box = within(await screen.findByTestId('measured-traffic'));
      expect(api.measuredTraffic).toHaveBeenCalledWith('o1', 'exp:1');
      expect(box.getByText(t('experiments:measuredTraffic', { count: 14, daily: '88.1', units: '1,234' }))).toBeTruthy();
      expect(box.getByText(t('experiments:measuredTrafficNote'))).toBeTruthy();
      expect(screen.queryByTestId('measured-traffic-none')).toBeNull();
      // Offered, not applied.
      await passDebounce();
      expect(input.value).toBe('');
      expect(api.feasibilityEstimate).not.toHaveBeenCalled();
      const use = box.getByRole('button', { name: t('experiments:useMeasuredTraffic') }) as HTMLButtonElement;
      fireEvent.click(use);
      await passDebounce();
      expect(input.value).toBe('88.1');
      expect(api.feasibilityEstimate).toHaveBeenCalledWith('o1', expect.objectContaining({ dailyUnits: 88.1 }));
      expect(await screen.findByTestId('feasibility')).toBeTruthy();
      expect(use.disabled).toBe(true); // nothing more to apply
      fireEvent.change(input, { target: { value: '500' } });
      expect(use.disabled).toBe(false); // a typed figure can be put back
    } finally { vi.useRealTimers(); }
  });

  it('one day of history reads in the singular', async () => {
    api.measuredTraffic.mockResolvedValue({ available: true, units: 9, days: 1, dailyUnits: 9, since: '2026-06-14T00:00:00.000Z', until: '2026-06-15T00:00:00.000Z' });
    await draft();
    expect(within(await screen.findByTestId('measured-traffic')).getByText('Measured on this page: about 9 new visitors a day (9 over the last day).')).toBeTruthy();
  });

  it('no measured visitors says so, and offers no figure', async () => {
    api.measuredTraffic.mockResolvedValue({ available: false, reason: 'no_visitors' });
    await draft();
    expect((await screen.findByTestId('measured-traffic-none')).textContent).toBe(t('experiments:measuredTrafficNone'));
    expect(screen.queryByTestId('measured-traffic')).toBeNull();
    expect(screen.queryByRole('button', { name: t('experiments:useMeasuredTraffic') })).toBeNull();
  });

  it.each([
    ['a target with no traffic of its own', () => api.measuredTraffic.mockResolvedValue({ available: false, reason: 'unsupported' })],
    ['a failed read (an older host, or no Analytics)', () => api.measuredTraffic.mockRejectedValue(new ExperimentsRequestError('nope', 403))],
  ])('%s shows nothing, and the typed figure still works', async (_name, arrange) => {
    arrange();
    const input = await draft();
    await waitFor(() => expect(api.measuredTraffic).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('measured-traffic')).toBeNull();
    expect(screen.queryByTestId('measured-traffic-none')).toBeNull();
    fireEvent.change(input, { target: { value: '400' } });
    expect(input.value).toBe('400');
  });

  it('a locked plan is not read for: the figure is only an aid while planning', async () => {
    api.measuredTraffic.mockResolvedValue({ available: true, units: 100, days: 10, dailyUnits: 10, since: '', until: '' });
    api.getExperiment.mockResolvedValue(EXP({ plan: { ...PLAN, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h', minSamplePerArm: 7438 }, rationale: WHY }));
    view();
    expect(await screen.findByText(t('experiments:sampleLocked', { n: '7,438' }))).toBeTruthy();
    expect(api.measuredTraffic).not.toHaveBeenCalled();
    expect(screen.queryByTestId('measured-traffic')).toBeNull();
  });
});

// Campaign Studio EXP-01 — the hypothesis, evidence, change and audience are asked for
// above the plan, and the Lock button waits for the SAVED ones.
// Sabotage (ExperimentDetailPage.tsx / HypothesisForm.tsx), run one at a time: dropping
// `hypothesisMissing.length > 0` from the Lock button reds the first case; sending the
// untrimmed form reds the third. Both were run.
describe('EXP-01 — the hypothesis before the plan locks', () => {
  const WHY = { evidence: 'Most visitors leave before the form.', change: 'A shorter hero.', audience: 'New visitors.' };
  const open = async (exp: Experiment): Promise<void> => {
    access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
    api.getExperiment.mockResolvedValue(exp);
    api.powerCalc.mockResolvedValue(3839);
    api.getGates.mockRejectedValue(new Error('not read here'));
    api.updateExperiment.mockResolvedValue(exp);
    render(<MemoryRouter initialEntries={['/experiments/exp:1?org=o1']}><Routes><Route path="/experiments/:experimentId" element={<ExperimentDetailPage />} /></Routes></MemoryRouter>);
    await screen.findByRole('form', { name: 'Hypothesis' });
  };
  const lockButton = (): HTMLButtonElement => screen.getByRole('button', { name: t('experiments:lockPlan') });

  it('a draft with no evidence, change or audience cannot be locked, and says what is missing', async () => {
    await open(EXP());
    // The sample size has arrived, so the only thing holding Lock back is the hypothesis.
    await waitFor(() => expect(screen.getByText(/visitors per variant/i)).toBeTruthy());
    expect(lockButton().disabled).toBe(true);
    expect(screen.getByTestId('lock-needs-hypothesis').textContent).toBe('Before locking, write and save: Evidence, Change, Audience.');
  });

  it('a draft with all four written can be locked', async () => {
    await open(EXP({ rationale: WHY }));
    await waitFor(() => expect(lockButton().disabled).toBe(false));
    expect(screen.queryByTestId('lock-needs-hypothesis')).toBeNull();
  });

  it('Save sends the trimmed hypothesis and the whole rationale, leaving a blank expected effect out', async () => {
    await open(EXP());
    const form = screen.getByRole('form', { name: 'Hypothesis' });
    const save = within(form).getByRole('button', { name: 'Save hypothesis' }) as HTMLButtonElement;
    expect(save.disabled, 'nothing to save yet').toBe(true);
    fireEvent.change(within(form).getByLabelText(/^Evidence/), { target: { value: '  Most visitors leave.  ' } });
    fireEvent.change(within(form).getByLabelText(/^Change/), { target: { value: 'A shorter hero.' } });
    fireEvent.change(within(form).getByLabelText(/^Audience/), { target: { value: 'New visitors.' } });
    expect(save.disabled).toBe(false);
    await act(async () => { fireEvent.click(save); });
    expect(api.updateExperiment).toHaveBeenCalledWith('o1', 'exp:1', { hypothesis: 'Shorter wins', rationale: { evidence: 'Most visitors leave.', change: 'A shorter hero.', audience: 'New visitors.' } });
  });

  it('a locked plan shows the hypothesis as text, with no fields', async () => {
    access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
    api.getExperiment.mockResolvedValue(EXP({ rationale: { ...WHY, expectedEffect: 'About two points more signups.' }, plan: { ...PLAN, minSamplePerArm: 3839, lockedAt: '2026-10-02T00:00:00.000Z', planHash: 'h' } }));
    api.getGates.mockRejectedValue(new Error('not read here'));
    render(<MemoryRouter initialEntries={['/experiments/exp:1?org=o1']}><Routes><Route path="/experiments/:experimentId" element={<ExperimentDetailPage />} /></Routes></MemoryRouter>);
    const box = await screen.findByTestId('hypothesis-locked');
    expect(within(box).getByText('Most visitors leave before the form.')).toBeTruthy();
    expect(within(box).getByText('About two points more signups.')).toBeTruthy();
    expect(within(box).queryByRole('textbox')).toBeNull();
  });
});
