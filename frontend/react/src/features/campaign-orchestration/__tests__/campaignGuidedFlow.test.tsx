/**
 * ADR 1154 D9 (P3) — the guided flow on the campaign page.
 *
 *   - the page is ALWAYS guided (ADR 1154 D9 correction, 2026-12-22): the
 *     `campaigns` toggle is the menu layout only, and decides just where the
 *     breadcrumb leads (the Studio home, or the campaigns list); the retired
 *     `campaigns.guided` is read by nothing;
 *   - Autopilot (an alternative path, not a step) is on the overview;
 *   - on, the rail shows the six steps with the server's states, and "Next"
 *     links to the server's current step;
 *   - a waiting decision sends "Next" to Review wherever the campaign stands;
 *   - a step URL shows that step's sections only, and marks it current;
 *   - a failed progress read is a failure with a retry, never a rail of guesses.
 *
 * Sabotage: gating the rail on `campaigns` (the old fork) reds the always-guided
 * case; showing
 * every section on a step URL reds the step case; drawing the rail from the
 * campaign row on a failed read reds the failure case; linking "Next" to
 * `current` when a decision waits reds the waiting case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('../CampaignLedgerSection.js', () => ({ CampaignLedgerSection: () => <div>ledger-section</div> }));
vi.mock('../autonomy/AutonomyPolicyPanel.js', () => ({ default: () => <div>policy-section</div> }));
vi.mock('../autonomy/VetoWindowsSection.js', () => ({ default: () => null }));
vi.mock('../CommandSection.js', () => ({ CommandSection: () => <div>command-section</div> }));
vi.mock('../../campaign-autopilot/AutopilotSection.js', () => ({ AutopilotSection: () => <div>autopilot-section</div> }));
vi.mock('../../campaign-autopilot/GoLiveSection.js', () => ({
  GoLiveSection: ({ onStarted }: { onStarted: () => void }) => <button type="button" onClick={onStarted}>start-launch</button>,
}));
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { CampaignLinks, MarketingCampaign } from '../campaignStudioClient.js';
import type { CampaignProgress, StepState } from '../progressClient.js';

const h = vi.hoisted(() => ({ getCampaignProgress: vi.fn(), getCampaign: vi.fn(), visible: new Set<string>() }));
vi.mock('../campaignStudioClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCampaignOwner: vi.fn(async () => ({ owner: null, canAssign: false })),
  getCampaign: h.getCampaign,
  getCampaignLinks: vi.fn(async () => LINKS),
  listOrgs: vi.fn(async () => [{ orgId: 'org-a', name: 'Acme' }]),
  listDispatches: vi.fn(async () => []),
  getCampaignWorkspace: vi.fn(async () => ({ campaign: CAMPAIGN, brief: null, productionPlan: null })),
}));
// GEN-04 — the page also reads the brief's personas for the retry dialog; none here.
vi.mock('../progressClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignProgress: h.getCampaignProgress, listCampaignLabelOptions: async () => ({ personas: [], stages: [], tones: [] }) }));
// ADR 1246 P1b — the Measure step's results panel reads its own route; not under test here.
// The Review step reads its pending reviews; none here (campaignStepDepth covers them).
vi.mock('../../../chat/reviews/reviewClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listReviews: async () => [] }));
vi.mock('../CampaignResultsPanel.js', () => ({ CampaignResultsPanel: () => <div>results-panel</div> }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useFeatureVisible: () => (id?: string) => !id || h.visible.has(id),
}));

// ADR 1246 P6 — the Brief step's editor (its own suite covers it); here, only whether it mounts.
vi.mock('../../campaign-brief/BriefStepEditor.js', () => ({ BriefStepEditor: ({ briefId }: { briefId: string }) => <div>brief-step-editor {briefId}</div> }));

import { CampaignDetailPage } from '../CampaignDetailPage.js';
// The Review step's lazy sections, loaded with this file: the first test to open that step
// otherwise waits for their whole import graph (over 5 s on a loaded machine).
import '../CampaignReviewsSection.js';
import '../ClientRequestsSection.js';

const CAMPAIGN: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'draft',
  channels: [], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-02T08:00:00.000Z',
};
const OK = { status: 'ok' as const, items: [] };
const LINKS: CampaignLinks = { products: OK, project: OK, assets: OK, runs: OK, emailSends: OK, adDispatches: OK, plans: OK, opsAssets: OK, assetTotal: 0 };

const progress = (states: [StepState, StepState, StepState, StepState, StepState, StepState], over: Partial<CampaignProgress> = {}): CampaignProgress => {
  const names = ['brief', 'plan', 'create', 'review', 'launch', 'measure'] as const;
  return {
    campaignId: 'cmp_a', status: 'draft', current: 'plan', next: 'set-goal',
    steps: names.map((step, i) => ({ step, state: states[i] as StepState })),
    detail: { preflight: { status: 'unknown' }, plans: { status: 'unavailable' }, reviewWindows: { status: 'ok', value: { count: 0 } }, runs: { status: 'ok', value: { count: 0 } } },
    ...over,
  };
};

function open(path = '/campaign-studio/campaigns/cmp_a'): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/campaign-studio/campaigns/:campaignId" element={<CampaignDetailPage />} />
        <Route path="/campaign-studio/campaigns/:campaignId/:step" element={<CampaignDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}
const stepLinks = (): Array<string | null> => screen.getAllByRole('link').filter((a) => a.closest('.step-rail')).map((a) => a.textContent);

beforeEach(() => {
  h.getCampaign.mockReset();
  h.getCampaign.mockImplementation(async () => CAMPAIGN);
  h.getCampaignProgress.mockReset();
  h.getCampaignProgress.mockResolvedValue(progress(['done', 'in-progress', 'not-started', 'not-started', 'not-started', 'not-started']));
  h.visible.clear();
  h.visible.add('team-intent-ledger'); // core-shrink W2c — the ledger section follows its own toggle (default ON)
});
afterEach(cleanup);

describe('ADR 1154 D9 — the guided flow on the campaign page', () => {
  it('the `campaigns` menu layout off: the page is still guided, the step URL shows its step only', async () => {
    open('/campaign-studio/campaigns/cmp_a/review');
    expect(await screen.findByRole('navigation', { name: 'Campaign steps' })).toBeTruthy();
    expect(h.getCampaignProgress).toHaveBeenCalledWith('cmp_a');
    expect(await screen.findByText('policy-section')).toBeTruthy();
    expect(screen.queryByText('command-section')).toBeNull(); // the Create step's
    // The overview's facts and its recent activity are not on the Review step.
    expect(screen.queryByText('Grow trials')).toBeNull();
    expect(screen.queryByText('ledger-section')).toBeNull();
  });

  it('the Brief step edits the brief in the shared editor while campaign-brief is on (ADR 1246 P6)', async () => {
    h.visible.add('campaigns'); h.visible.add('campaign-brief');
    open('/campaign-studio/campaigns/cmp_a/brief');
    expect(await screen.findByText('brief-step-editor b1')).toBeTruthy();
  });

  it('campaign-brief off (or left out of the build): the Brief step mounts no editor (ADR 1246 P6)', async () => {
    h.visible.add('campaigns');
    open('/campaign-studio/campaigns/cmp_a/brief');
    expect(await screen.findByRole('navigation', { name: 'Campaign steps' })).toBeTruthy();
    expect(screen.queryByText(/brief-step-editor/)).toBeNull();
  });

  it('the team ledger off (or left out of the build): no ledger section (core-shrink W2c)', async () => {
    h.visible.delete('team-intent-ledger');
    open();
    expect(await screen.findByRole('heading', { name: 'Spring push' })).toBeTruthy();
    expect(screen.getByText('Grow trials')).toBeTruthy();
    expect(screen.queryByText('ledger-section')).toBeNull();
  });

  it('always guided: the rail and the progress read with `campaigns` off and on (ADR 1154 D9 correction)', async () => {
    open();
    expect(await screen.findByRole('navigation', { name: 'Campaign steps' })).toBeTruthy();
    expect(h.getCampaignProgress).toHaveBeenCalledWith('cmp_a');
    cleanup();
    h.getCampaignProgress.mockClear();
    h.visible.add('campaigns');
    open();
    expect(await screen.findByRole('navigation', { name: 'Campaign steps' })).toBeTruthy();
    expect(h.getCampaignProgress).toHaveBeenCalledWith('cmp_a');
  });

  it('Autopilot, an alternative path, is on the overview and not on the Launch step (ADR 1154 D9 correction)', async () => {
    h.visible.add('campaign-autopilot');
    open();
    expect(await screen.findByText('autopilot-section')).toBeTruthy();
    cleanup();
    open('/campaign-studio/campaigns/cmp_a/launch');
    expect(await screen.findByRole('button', { name: 'start-launch' })).toBeTruthy();
    expect(screen.queryByText('autopilot-section')).toBeNull();
    cleanup();
    h.visible.delete('campaign-autopilot');
    open();
    expect(await screen.findByRole('heading', { name: 'Spring push' })).toBeTruthy();
    expect(screen.queryByText('autopilot-section')).toBeNull();
  });

  it('on: the rail shows the six steps with the server states, and Next links to the current step', async () => {
    h.visible.add('campaigns');
    open();
    expect(await screen.findByRole('navigation', { name: 'Campaign steps' })).toBeTruthy();
    expect(stepLinks()).toEqual(['1BriefDone', '2PlanIn progress', '3CreateNot started', '4ReviewNot started', '5LaunchNot started', '6MeasureNot started']);
    expect(h.getCampaignProgress).toHaveBeenCalledWith('cmp_a');
    expect(screen.getByRole('link', { name: 'Set the goal' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a/plan#goal'); // bug 6: lands on the goal panel
    // The overview: the campaign's facts, recent activity (ADR 1246 D6), and no step's sections.
    expect(screen.getByText('Grow trials')).toBeTruthy();
    expect(screen.getByText('ledger-section')).toBeTruthy();
    expect(screen.queryByText('command-section')).toBeNull();
  });

  // ADR 1246 D7 (P4); ADR 1154 D9 correction. Sabotage: leaving the old back
  // button, or pointing the breadcrumb at /campaigns while `campaigns` is on,
  // reds this case.
  it('the way back is a breadcrumb: to the Studio home with `campaigns` on, to the campaigns list with it off', async () => {
    h.visible.add('campaigns');
    open();
    const crumb = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumb).getByRole('link', { name: 'Campaign Studio' }).getAttribute('href')).toBe('/campaign-studio');
    expect(crumb.textContent).toContain('Spring push');
    expect(screen.queryByRole('button', { name: 'Campaigns' })).toBeNull();
    cleanup();
    h.visible.delete('campaigns'); // the menu layout off: each campaign page is its own menu entry
    open();
    const listCrumb = await screen.findByRole('navigation', { name: 'Breadcrumb' });
    expect(within(listCrumb).getByRole('link', { name: 'Campaigns' }).getAttribute('href')).toBe('/campaigns');
    expect(screen.queryByRole('button', { name: 'Campaigns' })).toBeNull();
  });

  it('a waiting decision sends Next to Review, wherever the campaign stands', async () => {
    h.visible.add('campaigns');
    const p = progress(['done', 'in-progress', 'not-started', 'needs-you', 'not-started', 'not-started'], { current: 'plan', next: 'review-waiting' });
    p.steps[3] = { step: 'review', state: 'needs-you', waiting: 2 };
    h.getCampaignProgress.mockResolvedValue(p);
    open();
    expect((await screen.findByRole('link', { name: 'Decide what is waiting' })).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a/review');
    expect(screen.getByText(/Waiting for a decision: 2/)).toBeTruthy();
  });

  it('a step URL shows that step only, and marks it current', async () => {
    h.visible.add('campaigns');
    open('/campaign-studio/campaigns/cmp_a/measure');
    expect(await screen.findByText('ledger-section')).toBeTruthy();
    expect(screen.queryByText('Grow trials')).toBeNull();
    expect(screen.queryByText('command-section')).toBeNull();
    expect(screen.queryByText('policy-section')).toBeNull();
    const current = screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'step');
    expect(current.map((a) => a.getAttribute('href'))).toEqual(['/campaign-studio/campaigns/cmp_a/measure']);
    expect(screen.getByRole('link', { name: 'Overview' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a');
  });

  // ADR 1246 P9. Sabotage: titling a step page with the campaign, dropping a
  // neighbour link, or hiding the bar when progress cannot be read reds this case.
  it('a step page is titled by its step, and its closing bar leads back, to the overview and on', async () => {
    h.visible.add('campaigns');
    open('/campaign-studio/campaigns/cmp_a/plan');
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Plan');
    const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumb).getByRole('link', { name: 'Spring push' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a');
    const ways = (): Array<string> => within(screen.getByRole('group', { name: 'Page actions' })).getAllByRole('link').map((a) => `${a.textContent} ${a.getAttribute('href')?.split('/cmp_a')[1]}`);
    await waitFor(() => expect(ways()).toEqual(['Set the goal /plan#goal', 'Back to Brief /brief', 'Overview ', 'Go to Create /create']));
    cleanup();
    h.getCampaignProgress.mockRejectedValue(new Error('unavailable'));
    open('/campaign-studio/campaigns/cmp_a/brief');
    expect(await screen.findByText('Could not read where this campaign stands.')).toBeTruthy();
    expect(ways()).toEqual(['Overview ', 'Go to Plan /plan']);
  });

  it('launch: creative briefs open their own page when that feature is on, and carry no link when it is off', async () => {
    const before = CAMPAIGN.channels;
    CAMPAIGN.channels = ['creative_briefs', 'social_posts'];
    try {
      h.visible.add('creative-briefs');
      open('/campaign-studio/campaigns/cmp_a/launch');
      expect((await screen.findByRole('link', { name: 'Open Creative Briefs' })).getAttribute('href')).toBe('/creative-briefs');
      expect(screen.getAllByRole('link', { name: 'Open Documents' }).map((a) => a.getAttribute('href'))).toEqual(['/documents']);
      cleanup();
      h.visible.clear();
      open('/campaign-studio/campaigns/cmp_a/launch');
      expect((await screen.findByRole('link', { name: 'Open Documents' })).getAttribute('href')).toBe('/documents');
      expect(screen.queryByRole('link', { name: 'Open Creative Briefs' })).toBeNull();
      // The channel row is still there; it just has nowhere to send the user.
      expect(screen.getAllByText('Creative briefs').length).toBeGreaterThan(0);
    } finally {
      CAMPAIGN.channels = before;
    }
  });

  it('the header follows the server status: a launch that set the campaign active never leaves "Draft" showing (local walk, 2026-12-05)', async () => {
    h.visible.add('campaigns');
    // The row read first says draft; the progress read (after a launch run) says
    // active. The page re-reads the row instead of keeping the stale header.
    h.getCampaign.mockImplementationOnce(async () => CAMPAIGN).mockImplementation(async () => ({ ...CAMPAIGN, status: 'active' }));
    h.getCampaignProgress.mockResolvedValue(progress(['done', 'done', 'done', 'done', 'done', 'in-progress'], { status: 'active', current: 'measure', next: 'view-results' }));
    open('/campaign-studio/campaigns/cmp_a/launch');
    await waitFor(() => expect(h.getCampaign).toHaveBeenCalledTimes(2));
    // The status menu (and the chip beside it) now hold the server's status.
    await waitFor(() => expect((screen.getByLabelText('Status') as HTMLSelectElement).value).toBe('active'));
  });

  it('an active campaign shows "Live" in the header and the status menu, and the stored value stays active (ADR 1246 D8 / P8)', async () => {
    h.visible.add('campaigns');
    h.getCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'active' });
    h.getCampaignProgress.mockResolvedValue(progress(['done', 'done', 'done', 'done', 'done', 'in-progress'], { status: 'active', current: 'measure', next: 'view-results' }));
    open('/campaign-studio/campaigns/cmp_a/measure');
    const menu = await screen.findByLabelText('Status') as HTMLSelectElement;
    await waitFor(() => expect(menu.value).toBe('active'));
    expect(menu.selectedOptions[0]?.textContent).toBe('Live');
    expect(within(menu).queryByRole('option', { name: 'Active' })).toBeNull();
    // The chip beside the menu says Live too.
    expect(screen.getAllByText('Live').some((el) => el.classList.contains('chip'))).toBe(true);
  });

  it('after a launch starts, the rail and the status catch up when the run finishes, with no reload (prod walk, 2026-12-10)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      h.visible.add('campaigns'); h.visible.add('campaign-autopilot');
      const before = progress(['done', 'in-progress', 'done', 'done', 'not-started', 'not-started']);
      const after = progress(['done', 'in-progress', 'done', 'done', 'done', 'in-progress'], { status: 'active' });
      h.getCampaignProgress.mockResolvedValue(before);
      h.getCampaign.mockImplementationOnce(async () => CAMPAIGN).mockImplementation(async () => ({ ...CAMPAIGN, status: 'active' }));
      open('/campaign-studio/campaigns/cmp_a/launch');
      fireEvent.click(await screen.findByRole('button', { name: 'start-launch' }));
      // The run is still going at the click: the first re-reads see Launch not started.
      await vi.advanceTimersByTimeAsync(3000);
      h.getCampaignProgress.mockResolvedValue(after);
      await vi.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(stepLinks()).toContain('5LaunchDone'));
      await waitFor(() => expect((screen.getByLabelText('Status') as HTMLSelectElement).value).toBe('active'));
      // Settled: the re-reads stop.
      const reads = h.getCampaignProgress.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.getCampaignProgress.mock.calls.length).toBe(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a launch that never settles stops re-reading after two minutes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      h.visible.add('campaigns'); h.visible.add('campaign-autopilot');
      open('/campaign-studio/campaigns/cmp_a/launch');
      fireEvent.click(await screen.findByRole('button', { name: 'start-launch' }));
      await vi.advanceTimersByTimeAsync(3000 * 45);
      // One read on open, one on the click, then 40 polls.
      expect(h.getCampaignProgress).toHaveBeenCalledTimes(42);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a progress status equal to the row is not re-read', async () => {
    h.visible.add('campaigns');
    open();
    await screen.findByRole('navigation', { name: 'Campaign steps' });
    expect(h.getCampaign).toHaveBeenCalledTimes(1);
  });

  it('a failed progress read is a failure with a retry, never a rail', async () => {
    h.visible.add('campaigns');
    h.getCampaignProgress.mockRejectedValueOnce(new Error('unavailable'));
    open();
    expect(await screen.findByText('Could not read where this campaign stands.')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Campaign steps' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('navigation', { name: 'Campaign steps' })).toBeTruthy();
  });
});
