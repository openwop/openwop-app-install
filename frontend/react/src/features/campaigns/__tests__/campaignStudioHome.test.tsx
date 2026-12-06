/**
 * ADR 1154 D9 (P4) — the Campaign Studio home.
 *
 *   - the hub page shows the six tabs with the guided flow off, and the home
 *     only when BOTH `campaigns.guided` and `campaign-orchestration` are on;
 *   - "Needs you" lists only campaigns with a decision waiting, links each to
 *     its Review step, and links to the one inbox;
 *   - each campaign shows its six steps with the server's states, and "Next"
 *     links to the server's current step;
 *   - a brief with no campaign links to that brief;
 *   - a section the server could not read is said so, never drawn as empty;
 *   - a failed read is a failure with a retry.
 *
 * Sabotage: rendering the home on `campaigns.guided` alone reds the toggle
 * case; listing every campaign under "Needs you" reds that case; showing
 * "Nothing is waiting on you" when `sections.waiting` is `unknown` reds the
 * unknown case; drawing an empty home on a rejected read reds the failure case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CampaignHome, HomeCampaign, StepState } from '../../campaign-orchestration/progressClient.js';

const h = vi.hoisted(() => ({ getCampaignHome: vi.fn(), visible: new Set<string>() }));
vi.mock('../../campaign-orchestration/progressClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignHome: h.getCampaignHome }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useFeatureVisible: () => (id?: string) => !id || h.visible.has(id),
}));
vi.mock('../../../client/useEffectiveAccess.js', () => ({ useEffectiveAccess: () => ({}), isAdminCaller: () => false }));
vi.mock('../../../chrome/features.js', () => ({ FEATURES: [] }));
vi.mock('../../../chrome/hubProjection.js', () => ({
  tabIdOf: (r: { path: string }) => r.path.slice(1),
  visibleHubRoutes: () => [{ path: '/campaign-brief', element: <div>briefs-pane</div> }, { path: '/campaigns', element: <div>campaigns-pane</div> }],
}));

import { CampaignStudioHome } from '../CampaignStudioHome.js';
import { CampaignStudioHubPage } from '../CampaignStudioHubPage.js';

const NAMES = ['brief', 'plan', 'create', 'review', 'launch', 'measure'] as const;
const campaign = (id: string, name: string, states: StepState[], over: Partial<HomeCampaign> = {}): HomeCampaign => ({
  id, orgId: 'org-a', name, status: 'draft', updatedAt: '2026-11-20T08:00:00.000Z',
  current: 'plan', next: 'set-goal', waiting: 0,
  steps: NAMES.map((step, i) => ({ step, state: states[i] ?? 'not-started' })),
  ...over,
});
const HOME: CampaignHome = {
  campaigns: [
    campaign('cmp_a', 'Spring push', ['done', 'in-progress']),
    campaign('cmp_b', 'Autumn sale', ['done', 'done', 'needs-you', 'needs-you'], { current: 'create', next: 'review-waiting', waiting: 2 }),
  ],
  briefsWithoutCampaign: [{ briefId: 'b9', orgId: 'org-a', name: 'Winter idea', status: 'draft', updatedAt: '2026-11-19T08:00:00.000Z' }],
  sections: { briefs: 'ok', waiting: 'ok' },
};

const showHome = (): void => {
  render(<MemoryRouter><CampaignStudioHome library={[{ to: '/brand', label: 'Brand' }]} /></MemoryRouter>);
};
const section = async (name: string): Promise<HTMLElement> => {
  const heading = await screen.findByRole('heading', { name });
  return heading.closest('section, nav') as HTMLElement;
};

beforeEach(() => {
  h.getCampaignHome.mockReset();
  h.getCampaignHome.mockResolvedValue(HOME);
  h.visible.clear();
});
afterEach(cleanup);

describe('ADR 1154 D9 — which page /campaign-studio is', () => {
  const showHub = (): void => { render(<MemoryRouter><CampaignStudioHubPage /></MemoryRouter>); };

  it('guided off: the tabs, and no home read', async () => {
    h.visible.add('campaign-orchestration');
    showHub();
    expect(await screen.findByRole('tablist')).toBeTruthy();
    expect(h.getCampaignHome).not.toHaveBeenCalled();
  });

  it('the guided toggle alone is not enough: the home read needs campaign-orchestration', async () => {
    h.visible.add('campaigns.guided');
    showHub();
    expect(await screen.findByRole('tablist')).toBeTruthy();
    expect(h.getCampaignHome).not.toHaveBeenCalled();
  });

  it('both on: the home, no tablist, and the hub routes become Library links', async () => {
    h.visible.add('campaigns.guided'); h.visible.add('campaign-orchestration');
    showHub();
    const library = await section('Library');
    expect(screen.queryByRole('tablist')).toBeNull();
    const hrefs = within(library).getAllByRole('link').map((a) => a.getAttribute('href'));
    // Personas are a tab of the brief page, so they are a Library link of their own.
    expect(hrefs).toEqual(['/campaign-brief', '/campaigns', '/campaign-brief?tab=personas', '/brand', '/team', '/connections']);
  });
});

describe('ADR 1154 D9 — the home', () => {
  it('Needs you lists only campaigns with a decision waiting, linked to Review, with the inbox link', async () => {
    showHome();
    const needs = await section('Needs you');
    expect(within(needs).queryByRole('link', { name: 'Spring push' })).toBeNull();
    expect(within(needs).getByRole('link', { name: 'Autumn sale' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_b/review');
    expect(within(needs).getByText('Waiting for a decision: 2')).toBeTruthy();
    expect(within(needs).getByRole('link', { name: 'Open the inbox' }).getAttribute('href')).toBe('/inbox');
  });

  it('each campaign shows its six steps with the server states, and Next links to the current step', async () => {
    showHome();
    const rail = await screen.findByRole('navigation', { name: 'Steps of Spring push' });
    expect(within(rail).getAllByRole('link').map((a) => a.textContent)).toEqual(
      ['1BriefDone', '2PlanIn progress', '3CreateNot started', '4ReviewNot started', '5LaunchNot started', '6MeasureNot started'],
    );
    const campaigns = await section('Campaigns');
    expect(within(campaigns).getByRole('link', { name: 'Set the goal' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a/plan');
    expect(within(campaigns).getByRole('link', { name: 'Decide what is waiting' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_b/review');
  });

  it('a brief with no campaign links to that brief', async () => {
    showHome();
    expect((await screen.findByRole('link', { name: 'Winter idea' })).getAttribute('href')).toBe('/campaign-brief?brief=b9');
  });

  it('nothing waiting is said only when the server could say', async () => {
    h.getCampaignHome.mockResolvedValue({ ...HOME, campaigns: [HOME.campaigns[0]] });
    showHome();
    expect(await screen.findByText('Nothing is waiting on you.')).toBeTruthy();
    cleanup();
    h.getCampaignHome.mockResolvedValue({ ...HOME, campaigns: [{ ...HOME.campaigns[0], waiting: null }], sections: { briefs: 'unknown', waiting: 'unknown' } });
    showHome();
    expect(await screen.findByText('Could not check what is waiting on you.')).toBeTruthy();
    expect(screen.queryByText('Nothing is waiting on you.')).toBeNull();
    expect(screen.getByText('Could not load briefs.')).toBeTruthy();
    expect(screen.queryByText('Briefs with no campaign yet')).toBeNull();
  });

  it('a failed read is a failure with a retry, never an empty home', async () => {
    h.getCampaignHome.mockRejectedValueOnce(new Error('boom'));
    showHome();
    expect(await screen.findByText('Could not load Campaign Studio')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Campaigns' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Campaigns' })).toBeTruthy();
    expect(h.getCampaignHome).toHaveBeenCalledTimes(2);
  });
});
