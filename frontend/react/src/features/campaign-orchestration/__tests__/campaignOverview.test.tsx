/**
 * ADR 1246 D6 — the campaign overview reads, never stores.
 *
 *   - Next step: the server's step (Review while a decision waits), its reason in
 *     words, the failing launch checks, and "Continue in <step>";
 *   - a step whose reason the server did not send shows its state;
 *   - Still ahead: only steps after the next one that are not done, each with
 *     its reason;
 *   - Decided so far: only what is recorded, from the workspace read; a failed
 *     read is a failure with a retry, never "nothing decided";
 *   - every reason code has words in every locale.
 *
 * Sabotage: linking Next to `current` while a decision waits reds the first
 * case; listing done steps reds "still ahead"; drawing "Nothing is decided yet"
 * on a failed read reds the failure case; a missing `reason_*` key reds the
 * locale case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CampaignWorkspace, MarketingCampaign } from '../campaignStudioClient.js';
import { REASON_CODES, type CampaignProgress, type StepProgress } from '../progressClient.js';

const h = vi.hoisted(() => ({ getCampaignWorkspace: vi.fn() }));
vi.mock('../campaignStudioClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignWorkspace: h.getCampaignWorkspace }));

import { DecidedSoFar, NextStepCard, StillAhead } from '../CampaignOverview.js';
import { messages as en } from '../i18n/en.js';
import { messages as es } from '../i18n/es.js';
import { messages as fr } from '../i18n/fr.js';
import { messages as ptBR } from '../i18n/pt-BR.js';

const CAMPAIGN: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'draft',
  channels: ['email_sequence', 'landing_page'], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-02T08:00:00.000Z',
};

const progress = (steps: StepProgress[], over: Partial<CampaignProgress> = {}): CampaignProgress => ({
  campaignId: 'cmp_a', status: 'draft', current: 'plan', next: 'set-goal', steps,
  detail: { preflight: { status: 'unknown' }, plans: { status: 'unavailable' }, reviewWindows: { status: 'ok', value: { count: 0 } }, runs: { status: 'ok', value: { count: 0 } } },
  ...over,
});
const PATH: StepProgress[] = [
  { step: 'brief', state: 'done' },
  { step: 'plan', state: 'in-progress', reason: 'plan_plan_missing' },
  { step: 'create', state: 'not-started', reason: 'create_not_started' },
  { step: 'review', state: 'not-started', reason: 'review_drafts_pending' },
  { step: 'launch', state: 'not-started', reason: 'launch_earlier_steps' },
  { step: 'measure', state: 'not-started', reason: 'measure_not_live' },
];

const view = (ui: JSX.Element): void => { render(<MemoryRouter>{ui}</MemoryRouter>); };

beforeEach(() => { h.getCampaignWorkspace.mockReset(); });
afterEach(cleanup);

describe('NextStepCard', () => {
  it('names the current step, why, and continues there', () => {
    view(<NextStepCard campaignId="cmp_a" progress={progress(PATH, { next: 'make-plan' })} />);
    const card = screen.getByTestId('overview-next');
    expect(within(card).getByRole('heading').textContent).toBe('Next: Plan');
    expect(card.textContent).toContain('The goal is set; the production plan is not made yet.');
    expect(within(card).getByRole('link', { name: 'Continue in Plan' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a/plan');
  });

  it('a waiting decision leads to Review, wherever the campaign stands', () => {
    const steps = PATH.map((s) => (s.step === 'review' ? { step: 'review' as const, state: 'needs-you' as const, reason: 'review_waiting' as const, waiting: 2 } : s));
    view(<NextStepCard campaignId="cmp_a" progress={progress(steps, { next: 'review-waiting' })} />);
    expect(screen.getByRole('link', { name: 'Continue in Review' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a/review');
    expect(screen.getByText('Decisions are waiting on a person.')).toBeTruthy();
  });

  it('on Launch it counts the blocking checks that still fail', () => {
    const steps = PATH.map((s) => (s.step === 'launch' ? { step: 'launch' as const, state: 'not-started' as const, reason: 'launch_ready' as const } : { step: s.step, state: 'done' as const }));
    const p = progress(steps, { current: 'launch', next: 'launch' });
    p.detail.preflight = { status: 'ok', value: { campaignId: 'cmp_a', ready: false, items: [
      { id: 'kernel', status: 'ok', blocking: true }, { id: 'goal', status: 'missing', blocking: true }, { id: 'brand', status: 'warn', blocking: false },
    ] } };
    view(<NextStepCard campaignId="cmp_a" progress={p} />);
    expect(screen.getByText('Everything before launch is done.')).toBeTruthy();
    expect(screen.getByText('1 launch check still fails.')).toBeTruthy();
  });

  it('a step without a reason (an older server) shows its state', () => {
    view(<NextStepCard campaignId="cmp_a" progress={progress(PATH.map((s) => ({ step: s.step, state: s.state })))} />);
    expect(screen.getByTestId('overview-next').textContent).toContain('In progress');
  });

  it('the goal step links to the goal panel', () => {
    const steps = PATH.map((s) => (s.step === 'plan' ? { ...s, reason: 'plan_goal_missing' as const } : s));
    view(<NextStepCard campaignId="cmp_a" progress={progress(steps, { next: 'set-goal' })} />);
    expect(screen.getByRole('link', { name: 'Continue in Plan' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a/plan#goal');
  });
});

describe('StillAhead', () => {
  it('lists the steps after the next one that are not done, with their reasons', () => {
    const steps = PATH.map((s) => (s.step === 'review' ? { step: 'review' as const, state: 'done' as const } : s));
    view(<StillAhead campaignId="cmp_a" progress={progress(steps, { current: 'plan', next: 'make-plan' })} />);
    const list = screen.getByRole('region', { name: 'Still ahead' });
    expect(within(list).getAllByRole('link').map((a) => a.textContent)).toEqual(['Create', 'Launch', 'Measure']);
    expect(list.textContent).toContain('No channel has been drafted yet.');
    expect(list.textContent).not.toContain('Brief');
  });

  it('nothing ahead: no section', () => {
    const steps = PATH.map((s) => (s.step === 'measure' ? s : { step: s.step, state: 'done' as const }));
    view(<StillAhead campaignId="cmp_a" progress={progress(steps, { current: 'measure', next: 'view-results' })} />);
    expect(screen.queryByRole('region', { name: 'Still ahead' })).toBeNull();
  });
});

describe('DecidedSoFar', () => {
  it('lists only what is recorded', async () => {
    const ws: CampaignWorkspace = {
      campaign: { ...CAMPAIGN, goal: { outcome: { metric: 'purchases', target: 500 }, version: 1 }, budget: { totalMinor: 250000, currency: 'USD' } },
      brief: { id: 'b1', name: 'Spring', status: 'confirmed', productName: 'Widget', personaIds: ['p1', 'p2'], messaging: { primaryValueProp: 'Faster refills' },
        kernel: { headline: 'Refill in a day', supportingStatement: '', proofPoints: [], primaryCta: '', secondaryCta: '', tone: '', channelTones: {}, sourceDocIds: [], generatedAt: '' } },
      productionPlan: null,
    };
    h.getCampaignWorkspace.mockResolvedValue(ws);
    view(<DecidedSoFar campaign={CAMPAIGN} />);
    const region = screen.getByRole('region', { name: 'Decided so far' });
    await waitFor(() => expect(region.textContent).toContain('Refill in a day'));
    const terms = within(region).getAllByRole('term').map((d) => d.textContent);
    expect(terms).toEqual(['Product', 'Value proposition', 'Core message', 'Audience', 'Channels', 'Goal', 'Budget']);
    expect(region.textContent).toContain('2 personas');
    expect(region.textContent).toContain('500 purchases');
    expect(region.textContent).toContain('Email sequence, Landing page');
    expect(h.getCampaignWorkspace).toHaveBeenCalledWith('cmp_a');
    // Each "Change" is named for its row and opens the step that settles it.
    const change = (name: string): string | null => within(region).getByRole('link', { name: `Change ${name}` }).getAttribute('href');
    expect(change('Goal')).toBe('/campaign-studio/campaigns/cmp_a/plan#goal');
    expect(change('Audience')).toBe('/campaign-studio/campaigns/cmp_a/brief');
    expect(change('Budget')).toBe('/campaign-studio/campaigns/cmp_a/brief');
  });

  it('a stale brief message falls back to the campaign\'s own', async () => {
    h.getCampaignWorkspace.mockResolvedValue({
      campaign: { ...CAMPAIGN, channels: [], kernel: { headline: 'Campaign kernel', supportingStatement: '', proofPoints: [], primaryCta: '', secondaryCta: '', tone: '', channelTones: {}, sourceDocIds: [], generatedAt: '' } },
      brief: { id: 'b1', name: 'Spring', status: 'draft', kernelStale: true,
        kernel: { headline: 'Stale kernel', supportingStatement: '', proofPoints: [], primaryCta: '', secondaryCta: '', tone: '', channelTones: {}, sourceDocIds: [], generatedAt: '' } },
      productionPlan: { name: 'Q2 production' },
    } satisfies CampaignWorkspace);
    view(<DecidedSoFar campaign={CAMPAIGN} />);
    expect(await screen.findByText('Campaign kernel')).toBeTruthy();
    expect(screen.queryByText('Stale kernel')).toBeNull();
    expect(screen.getByText('Q2 production')).toBeTruthy();
  });

  it('nothing recorded says so', async () => {
    h.getCampaignWorkspace.mockResolvedValue({ campaign: { ...CAMPAIGN, channels: [] }, brief: null, productionPlan: null });
    view(<DecidedSoFar campaign={CAMPAIGN} />);
    expect(await screen.findByText('Nothing is decided yet.')).toBeTruthy();
  });

  it('a failed read is a failure with a retry, never "nothing decided"', async () => {
    h.getCampaignWorkspace.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ campaign: { ...CAMPAIGN, channels: [] }, brief: null, productionPlan: null });
    view(<DecidedSoFar campaign={CAMPAIGN} />);
    expect(await screen.findByText(/Couldn't load what this campaign has decided/)).toBeTruthy();
    expect(screen.queryByText('Nothing is decided yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Nothing is decided yet.')).toBeTruthy();
  });
});

describe('reason words', () => {
  it('every reason code has words in every locale', () => {
    const camel = (c: string): string => c.replace(/_([a-z])/g, (_, x: string) => x.toUpperCase());
    for (const [loc, table] of Object.entries({ en, es, fr, 'pt-BR': ptBR })) {
      for (const code of REASON_CODES) expect((table as Record<string, string>)[`reason_${camel(code)}`], `${loc} ${code}`).toBeTruthy();
    }
  });
});
