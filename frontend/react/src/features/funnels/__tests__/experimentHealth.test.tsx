/**
 * ADR 0949 P0 — the funnel step A/B result says when its verdict cannot be
 * trusted: an SRM warning when the split is broken, and the standing
 * fixed-horizon note. The harness mirrors stepRename.test.tsx.
 *
 * Sabotage (run 2026-10-20): dropping the SRM Notice reds the first case;
 * dropping the stop-early line reds both. ADR 0949 P1b adds the coverage
 * notice (retention deleted events from the test's life); dropping it reds the
 * third case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type * as FC from '../funnelsClient.js';
import type { ExperimentResults, Funnel, FunnelStats, StepExperiment } from '../funnelsClient.js';
import type * as CC from '../../cms/cmsClient.js';
import type { Page } from '../../cms/cmsClient.js';
import { linesUpWithNewSplit } from '../stepSplitGroups.js';

const access = vi.hoisted(() => ({ useFeatureAccess: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: access.useFeatureAccess }));

const api = vi.hoisted(() => ({
  listOrgs: vi.fn<typeof FC.listOrgs>(),
  getFunnel: vi.fn<typeof FC.getFunnel>(),
  getFunnelStats: vi.fn<typeof FC.getFunnelStats>(async (): Promise<FunnelStats> => ({ funnelId: 'f1', steps: [], days: [], eventWindow: 30, rebuiltAt: null })),
  deleteFunnel: vi.fn<typeof FC.deleteFunnel>(),
  updateFunnel: vi.fn<typeof FC.updateFunnel>(),
  getExperimentResults: vi.fn<typeof FC.getExperimentResults>(),
  setStepExperiment: vi.fn<typeof FC.setStepExperiment>(),
}));
// ADR 1023 — the page asks the effective-access answer before offering writes;
// these cases are about an editor, so the caller may write.
vi.mock('../../../client/accessClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, getEffectiveAccess: vi.fn(async () => ({ roles: ['member'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' as const })) };
});
vi.mock('../funnelsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
const cms = vi.hoisted(() => ({ listPages: vi.fn<typeof CC.listPages>() }));
vi.mock('../../cms/cmsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...cms };
});
// ADR 0948 P6a — the page reads the org's custom domains for the primary-domain
// picker; none here (the section then stays hidden).
vi.mock('../../custom-domains/domainsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, listDomains: vi.fn(async () => []) };
});

const { FunnelDetailPage } = await import('../FunnelDetailPage.js');

const FUNNEL: Funnel = {
  funnelId: 'f1', orgId: 'o1', name: 'Summer launch', slug: 'summer-launch',
  status: 'draft',
  steps: [
    { stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Warm welcome', experiment: { experimentId: 'x1', status: 'running', createdAt: '2026-01-01T00:00:00.000Z', variants: [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: 'p1', weight: 50 }] } },
    { stepId: 's2', kind: 'thankyou', pageId: 'p1' },
  ],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const LANDING: Page = {
  pageId: 'p1', title: 'Landing', slug: 'landing', status: 'published', sections: [],
  version: 1, updatedAt: '2026-01-01T00:00:00.000Z',
};

const view = (): void => {
  render(
    <MemoryRouter initialEntries={['/funnels/f1?tab=results']}>
      <Routes><Route path="/funnels/:funnelId" element={<FunnelDetailPage />} /></Routes>
    </MemoryRouter>,
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }]);
  api.getFunnel.mockResolvedValue(FUNNEL);
  api.updateFunnel.mockResolvedValue(FUNNEL);
  cms.listPages.mockResolvedValue([LANDING]);
});
afterEach(cleanup);

const RESULT = (over: Partial<ExperimentResults>): ExperimentResults => ({
  experimentId: 'x1', status: 'running', baselineKey: 'control', minSessionsPerVariant: 30,
  variants: [
    { key: 'control', pageId: null, weight: 50, sessions: 300, conversions: 30, conversionRate: 0.1, zScore: null, significant: null, insufficientSample: false },
    { key: 'b', pageId: 'p1', weight: 50, sessions: 100, conversions: 40, conversionRate: 0.4, zScore: 6, significant: null, insufficientSample: false },
  ],
  health: { srm: { chiSquare: 100, pValue: 1e-23, mismatch: true, alpha: 0.001 }, stopEarly: 'fixed_horizon_do_not_stop_early' },
  ...over,
});

async function pickStep(): Promise<void> {
  view();
  const select = await screen.findByLabelText(/^Step$/);
  fireEvent.change(select, { target: { value: 's1' } });
  await waitFor(() => expect(api.getExperimentResults).toHaveBeenCalled());
}

describe('ADR 0949 P0 — funnel step result honesty', () => {
  it('a broken split shows the SRM warning and the stop-early note', async () => {
    api.getExperimentResults.mockResolvedValue(RESULT({ significanceWithheld: 'srm' }));
    await pickStep();
    expect(await screen.findByText(/does not match the weights you set/)).toBeTruthy();
    expect(screen.getByText(/assumes you read it once, at the end/)).toBeTruthy();
  });
  it('a healthy split shows only the stop-early note', async () => {
    api.getExperimentResults.mockResolvedValue(RESULT({ health: { srm: { chiSquare: 0, pValue: 1, mismatch: false, alpha: 0.001 }, stopEarly: 'fixed_horizon_do_not_stop_early' } }));
    await pickStep();
    expect(await screen.findByText(/assumes you read it once, at the end/)).toBeTruthy();
    expect(screen.queryByText(/does not match the weights you set/)).toBeNull();
    expect(screen.queryByText(/data retention policy/)).toBeNull();
  });
  it('a result whose events were partly purged shows the coverage warning, not the SRM one', async () => {
    api.getExperimentResults.mockResolvedValue(RESULT({
      health: { srm: { chiSquare: 0, pValue: 1, mismatch: false, alpha: 0.001 }, stopEarly: 'fixed_horizon_do_not_stop_early' },
      significanceWithheld: 'coverage', coverage: { status: 'partial', retainedSince: '2026-09-01T00:00:00.000Z', rebuiltAt: '2026-10-20T00:00:00.000Z' },
    }));
    await pickStep();
    expect(await screen.findByText(/data retention policy/)).toBeTruthy();
    expect(screen.queryByText(/does not match the weights you set/)).toBeNull();
  });

  // EXP-07 — a running split shows no verdict; a stopped one shows it.
  // Sabotage (run, red): the verdict shown while running; "when stopped" shown after stopping.
  const DECIDED = (status: 'running' | 'stopped'): ExperimentResults => RESULT({
    status,
    health: { srm: { chiSquare: 0, pValue: 1, mismatch: false, alpha: 0.001 }, stopEarly: 'fixed_horizon_do_not_stop_early' },
    variants: [
      { key: 'control', pageId: null, weight: 50, sessions: 200, conversions: 20, conversionRate: 0.1, zScore: null, significant: null, insufficientSample: false },
      { key: 'b', pageId: 'p1', weight: 50, sessions: 200, conversions: 80, conversionRate: 0.4, zScore: 6.9, significant: true, insufficientSample: false },
    ],
  });
  it('a running split shows no verdict, only that it comes when the test is stopped', async () => {
    api.getExperimentResults.mockResolvedValue(DECIDED('running'));
    await pickStep();
    expect(await screen.findByText('Shown when the test is stopped')).toBeTruthy();
    expect(screen.queryByText('Significant (95%)')).toBeNull();
    expect(screen.queryByText('Not significant')).toBeNull();
  });
  it('a stopped split shows its verdict', async () => {
    api.getExperimentResults.mockResolvedValue(DECIDED('stopped'));
    await pickStep();
    expect(await screen.findByText('Significant (95%)')).toBeTruthy();
    expect(screen.queryByText('Shown when the test is stopped')).toBeNull();
  });
});

/**
 * Campaign Studio EXP-04 — a step split can keep each visitor in the same group as
 * another step's split. The harness mirrors experimentHealth.test.tsx.
 *
 * Red when: a stopped split, a split with other keys, order or weights, or the step
 * itself is offered; the choice is not sent, or is sent when "separately" is chosen,
 * or survives a change of step; the page hides what sharing does to the result, or
 * which step a running split shares with.
 */
describe('EXP-04 — a step split can share another step\'s visitor groups (editor)', () => {
  const split = (over: Partial<StepExperiment> = {}): StepExperiment => ({
    experimentId: 'x', status: 'running', createdAt: '2026-01-01T00:00:00.000Z',
    variants: [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: 'p2', weight: 50 }], ...over,
  });
  const funnelOf = (steps: Funnel['steps']): Funnel => ({
    funnelId: 'f1', orgId: 'o1', name: 'Summer launch', slug: 'summer-launch', status: 'draft', steps,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const page = (pageId: string, title: string): Page => ({ pageId, title, slug: pageId, status: 'published', sections: [], version: 1, updatedAt: '2026-01-01T00:00:00.000Z' });

  const view = (): void => {
    render(
      <MemoryRouter initialEntries={['/funnels/f1?tab=results']}>
        <Routes><Route path="/funnels/:funnelId" element={<FunnelDetailPage />} /></Routes>
      </MemoryRouter>,
    );
  };
  const pick = async (stepId: string): Promise<void> => { fireEvent.change(await screen.findByLabelText(/^Step$/), { target: { value: stepId } }); };
  const sameSelect = (): HTMLSelectElement | null => screen.queryByLabelText('Keep each visitor in the same group as');
  const optionsOf = (el: HTMLSelectElement): string[] => within(el).getAllByRole('option').map((o) => o.textContent ?? '');

  beforeEach(() => {
    vi.clearAllMocks();
    access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
    api.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }]);
    cms.listPages.mockResolvedValue([page('p1', 'Landing'), page('p2', 'Challenger')]);
    api.getExperimentResults.mockRejectedValue(new Error('no results in this test'));
  });
  afterEach(cleanup);

  describe('which splits can share their visitor groups', () => {
    it.each([
      ['a running control/b split at 50/50', split(), true],
      ['no split', undefined, false],
      ['a stopped split', split({ status: 'stopped' }), false],
      ['other weights', split({ variants: [{ key: 'control', pageId: null, weight: 60 }, { key: 'b', pageId: 'p2', weight: 40 }] }), false],
      ['the arms in the other order', split({ variants: [{ key: 'b', pageId: 'p2', weight: 50 }, { key: 'control', pageId: null, weight: 50 }] }), false],
      ['another key', split({ variants: [{ key: 'control', pageId: null, weight: 50 }, { key: 'c', pageId: 'p2', weight: 50 }] }), false],
      ['three arms', split({ variants: [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: 'p2', weight: 50 }, { key: 'c', pageId: 'p2', weight: 0 }] }), false],
    ])('%s', (_name, exp, expected) => { expect(linesUpWithNewSplit(exp)).toBe(expected); });
  });

  describe('the request that starts a split', () => {
    afterEach(() => { vi.unstubAllGlobals(); });
    it('carries the step to share groups with, and leaves the field out when there is none', async () => {
      const real = await vi.importActual<typeof FC>('../funnelsClient.js');
      const bodies: unknown[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ funnel: funnelOf([]) }), { status: 201, headers: { 'content-type': 'application/json' } });
      }));
      const AB = [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: 'p2', weight: 50 }];
      await real.setStepExperiment('o1', 'f1', 's2', AB, 's1');
      await real.setStepExperiment('o1', 'f1', 's2', AB);
      expect(bodies).toEqual([{ variants: AB, sameVisitorsAs: 's1' }, { variants: AB }]);
    });
  });

  describe('starting a split on a funnel step', () => {
    const STEPS: Funnel['steps'] = [
      { stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Welcome', experiment: split() },
      { stepId: 's2', kind: 'landing', pageId: 'p1', name: 'Details' },
      { stepId: 's3', kind: 'landing', pageId: 'p1', name: 'Old test', experiment: split({ status: 'stopped' }) },
      { stepId: 's4', kind: 'thankyou', pageId: 'p1', name: 'Thanks' },
    ];

    it('offers only the steps whose running split lines up, and sends the chosen one', async () => {
      api.getFunnel.mockResolvedValue(funnelOf(STEPS));
      api.setStepExperiment.mockResolvedValue(funnelOf(STEPS));
      view();
      await pick('s2');
      const same = await screen.findByLabelText<HTMLSelectElement>('Keep each visitor in the same group as');
      expect(optionsOf(same)).toEqual(['No, group visitors separately', '1. Welcome']);
      expect(screen.queryByTestId('same-visitors-hint')).toBeNull();
      fireEvent.change(same, { target: { value: 's1' } });
      expect(screen.getByTestId('same-visitors-hint').textContent).toBe("A visitor who gets the challenger at step 1. Welcome gets the challenger here too. Each step's result then measures both changes together, not this step alone.");
      fireEvent.change(screen.getByLabelText('Challenger page'), { target: { value: 'p2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Start 50/50 split' }));
      await waitFor(() => expect(api.setStepExperiment).toHaveBeenCalledTimes(1));
      expect(api.setStepExperiment.mock.calls[0]).toEqual(['o1', 'f1', 's2', [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: 'p2', weight: 50 }], 's1']);
    });

    it('sends no sharing when "separately" is left chosen, and forgets the choice when the step changes', async () => {
      api.getFunnel.mockResolvedValue(funnelOf(STEPS));
      api.setStepExperiment.mockResolvedValue(funnelOf(STEPS));
      view();
      await pick('s2');
      fireEvent.change(await screen.findByLabelText('Keep each visitor in the same group as'), { target: { value: 's1' } });
      await pick('s4');
      await waitFor(() => expect(sameSelect()!.value).toBe(''));
      expect(screen.queryByTestId('same-visitors-hint')).toBeNull();
      fireEvent.change(screen.getByLabelText('Challenger page'), { target: { value: 'p2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Start 50/50 split' }));
      await waitFor(() => expect(api.setStepExperiment).toHaveBeenCalledTimes(1));
      expect(api.setStepExperiment.mock.calls[0]).toEqual(['o1', 'f1', 's4', [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: 'p2', weight: 50 }], undefined]);
    });

    it('shows no such choice when no other step has a split to share with', async () => {
      api.getFunnel.mockResolvedValue(funnelOf([{ stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Welcome' }, { stepId: 's2', kind: 'landing', pageId: 'p1', name: 'Details', experiment: split({ status: 'stopped' }) }]));
      view();
      await pick('s1');
      await screen.findByLabelText('Challenger page');
      expect(sameSelect()).toBeNull();
    });

    it('a running split that shares groups says with which step, or that the step is gone', async () => {
      api.getFunnel.mockResolvedValue(funnelOf([
        STEPS[0]!,
        { stepId: 's2', kind: 'landing', pageId: 'p1', name: 'Details', experiment: split({ experimentId: 'y', sameVisitorsAsStepId: 's1' }) },
        { stepId: 's3', kind: 'landing', pageId: 'p1', name: 'Orphan', experiment: split({ experimentId: 'z', sameVisitorsAsStepId: 'removed' }) },
      ]));
      view();
      await pick('s2');
      expect((await screen.findByTestId('same-visitors-note')).textContent).toBe('Shares its visitor groups with step 1. Welcome: a visitor is in the same group at both. This result measures both changes together.');
      await pick('s3');
      await waitFor(() => expect(screen.getByTestId('same-visitors-note').textContent).toContain('with step a step no longer in this funnel:'));
      await pick('s1');
      await waitFor(() => expect(screen.queryByTestId('same-visitors-note')).toBeNull());
    });
  });
});
