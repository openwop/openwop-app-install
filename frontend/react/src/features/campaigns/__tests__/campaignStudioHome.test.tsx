/**
 * ADR 1154 D9 (P4) — the Campaign Studio home.
 *
 *   - ADR 1154 P6 step 3: the six tabs are retired. `/campaign-studio` is the
 *     home whenever `campaign-orchestration` is on (`campaigns.guided` decides
 *     nothing); with it off the page says why and lists every campaign page
 *     that is on; an old `?tab=` link opens that tab's own page;
 *   - "Needs you" lists only campaigns with a decision waiting, links each to
 *     its Review step, and links to the one inbox;
 *   - each campaign shows its six steps with the server's states, and "Next"
 *     links to the server's current step;
 *   - a brief with no campaign opens its campaign's Brief step (ADR 1154 D3,
 *     created when opened), and "Start a brief" creates the brief and its
 *     campaign together and opens that Brief step;
 *   - a section the server could not read is said so, never drawn as empty;
 *   - a failed read is a failure with a retry.
 *
 * ADR 1246 D7 (P4) — the home as designed:
 *   - "New campaign" is the header's primary action, beside "Ask the Strategist"
 *     (the one chat, scoped to the strategist);
 *   - a "Needs you" item names its step, opens that step, and only a waiting
 *     decision opens Review; the heading counts the items;
 *   - the list filters All / In progress / Live / Archived with the server's
 *     counts; a filter re-reads only the list;
 *   - a row says "<Step>, step N of 6", "Goal not set yet" and when it was updated;
 *   - the Library is five described cards, never the old hub pages.
 *
 * ADR 1154 P6 (user decision 2026-12-19) — the orphaned pages get a way in:
 *   - Operations, Performance and Intelligence each get a Library card while
 *     their hub route is visible;
 *   - "Needs you" lists the client requests that wait on the agency, each
 *     opening the request in Operations, counted in the heading; a source that
 *     failed says so and never reads as "Nothing is waiting on you".
 *
 * Sabotage: rendering the home without `campaign-orchestration` reds the
 * orchestration-off case; dropping the old-tab redirect, or the rest of its
 * query, reds the old-link case; listing every campaign under "Needs you" reds that case; showing
 * "Nothing is waiting on you" when `sections.waiting` is `unknown` reds the
 * unknown case; drawing an empty home on a rejected read reds the failure case;
 * linking a brief row or "Start a brief" back to the briefs page (the walk's
 * finding, 2026-12-05) reds both D3 cases.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { CampaignHome, HomeCampaign, StepState } from '../../campaign-orchestration/progressClient.js';

const HUB_ROUTES = [{ path: '/campaign-brief', element: <div>briefs-pane</div> }, { path: '/campaigns', element: <div>campaigns-pane</div> }];
const h = vi.hoisted(() => ({
  getCampaignHome: vi.fn(), visible: new Set<string>(), hubRoutes: null as null | Array<{ path: string; element: JSX.Element }>,
  campaignForBrief: vi.fn(), createCampaignWithBrief: vi.fn(), listOrgs: vi.fn(),
}));
vi.mock('../../campaign-orchestration/campaignStudioClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  campaignForBrief: h.campaignForBrief, createCampaignWithBrief: h.createCampaignWithBrief, listOrgs: h.listOrgs,
}));
vi.mock('../../campaign-orchestration/progressClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignHome: h.getCampaignHome }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useFeatureVisible: () => (id?: string) => !id || h.visible.has(id),
}));
vi.mock('../../../client/useEffectiveAccess.js', () => ({ useEffectiveAccess: () => ({}), isAdminCaller: () => false }));
vi.mock('../../../chrome/features.js', () => ({ FEATURES: [] }));
vi.mock('../../../chrome/hubProjection.js', () => ({
  tabIdOf: (r: { path: string }) => r.path.slice(1),
  visibleHubRoutes: () => h.hubRoutes ?? HUB_ROUTES,
}));

import { CampaignStudioHome } from '../CampaignStudioHome.js';
import { formatRelativeTime } from '../../../i18n/format.js';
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
function Where(): JSX.Element { return <div data-testid="where">{useLocation().pathname}</div>; }
function WhereWithQuery(): JSX.Element { const l = useLocation(); return <div data-testid="where">{l.pathname + l.search}</div>; }
/** The home at `/`, and a stand-in for wherever it navigates. */
const showHomeRouted = (): void => {
  render(<MemoryRouter><Routes>
    <Route path="/" element={<CampaignStudioHome library={[]} />} />
    <Route path="*" element={<Where />} />
  </Routes></MemoryRouter>);
};
const section = async (name: string | RegExp): Promise<HTMLElement> => {
  const heading = await screen.findByRole('heading', { name });
  return heading.closest('section, nav') as HTMLElement;
};

beforeEach(() => {
  h.getCampaignHome.mockReset();
  h.getCampaignHome.mockResolvedValue(HOME);
  h.visible.clear();
  h.hubRoutes = null;
  h.campaignForBrief.mockReset(); h.createCampaignWithBrief.mockReset();
  h.listOrgs.mockReset(); h.listOrgs.mockResolvedValue([{ orgId: 'org-a', name: 'Client A' }]);
});
afterEach(cleanup);

describe('ADR 1154 D9 — which page /campaign-studio is', () => {
  const showHub = (): void => { render(<MemoryRouter><CampaignStudioHubPage /></MemoryRouter>); };

  it('campaign-orchestration on: the home, whatever the retired guided toggle says, and never a tablist', async () => {
    h.visible.add('campaign-orchestration');
    showHub();
    expect(await section('Library')).toBeTruthy();
    expect(h.getCampaignHome).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('campaign-orchestration off: no home read and no tablist; it says why and lists every campaign page that is on, first', async () => {
    h.visible.add('campaigns.guided');
    showHub();
    expect(await screen.findByText('No campaign list here yet')).toBeTruthy();
    expect(h.getCampaignHome).not.toHaveBeenCalled();
    expect(screen.queryByRole('tablist')).toBeNull();
    const hrefs = within(await section('Library')).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/campaign-brief', '/campaigns', '/brand', '/campaign-brief?tab=personas', '/team', '/connections']);
  });

  it('an old ?tab= link opens that page with the rest of its query; an unknown tab stays on the home', async () => {
    h.visible.add('campaign-orchestration');
    const at = (url: string): void => {
      render(<MemoryRouter initialEntries={[url]}><Routes>
        <Route path="/campaign-studio" element={<CampaignStudioHubPage />} />
        <Route path="*" element={<WhereWithQuery />} />
      </Routes></MemoryRouter>);
    };
    at('/campaign-studio?tab=campaign-brief&section=personas&brief=b1');
    expect((await screen.findByTestId('where')).textContent).toBe('/campaign-brief?brief=b1&tab=personas');
    cleanup();
    at('/campaign-studio?tab=campaign-intelligence');
    expect(await section('Library')).toBeTruthy();
    expect(screen.queryByTestId('where')).toBeNull();
  });

  it('ADR 0954 D10: a lead notice sent earlier opens that lead in that client’s queue', async () => {
    render(<MemoryRouter initialEntries={['/campaign-studio?client=org-a&lead=contact%3A1']}><Routes>
      <Route path="/campaign-studio" element={<CampaignStudioHubPage />} />
      <Route path="*" element={<WhereWithQuery />} />
    </Routes></MemoryRouter>);
    expect((await screen.findByTestId('where')).textContent).toBe('/crm?tab=leads&client=org-a&lead=contact%3A1');
  });

  it('the home: no tablist, and the Library is described cards, never the old hub pages', async () => {
    h.visible.add('campaign-orchestration');
    showHub();
    const library = await section('Library');
    expect(screen.queryByRole('tablist')).toBeNull();
    const hrefs = within(library).getAllByRole('link').map((a) => a.getAttribute('href'));
    // Personas are a tab of the brief page; Playbooks shows only while its hub
    // route is visible (it is not in this hub). /campaign-brief and /campaigns
    // themselves are hub pages and are not repeated.
    expect(hrefs).toEqual(['/brand', '/campaign-brief?tab=personas', '/team', '/connections']);
    expect(within(library).getByRole('link', { name: /Brand/ }).textContent).toContain('Voice, visuals and guardrails');
  });

  it('Clients, Performance and Intelligence each get a Library card while their hub route is visible', async () => {
    h.visible.add('campaign-orchestration');
    h.hubRoutes = [...HUB_ROUTES, ...['/campaign-ops', '/campaign-performance', '/campaign-intelligence'].map((path) => ({ path, element: <div /> }))];
    showHub();
    const library = await section('Library');
    const hrefs = within(library).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(hrefs.slice(-3)).toEqual(['/campaign-ops', '/campaign-performance', '/campaign-intelligence']);
    expect(within(library).getByRole('link', { name: /^Clients/ }).textContent).toContain('memory per client');
    expect(within(library).getByRole('link', { name: /^Team directory/ }).textContent).toContain('profile and skills');
    expect(within(library).getByRole('link', { name: /^Connections/ }).textContent).toContain('email and other apps');
    expect(within(library).getByRole('link', { name: /Import and sync results/ })).toBeTruthy();
    expect(within(library).getByRole('link', { name: /Cross-campaign intelligence/ })).toBeTruthy();
  });
});

describe('ADR 1154 D9 — the home', () => {
  it('Needs you lists only campaigns with something waiting, opens Review for a decision, with the inbox link', async () => {
    showHome();
    const needs = await section(/^Needs you/);
    expect(within(needs).getByTestId('needs-count').textContent).toBe('1');
    expect(within(needs).queryByText('Spring push')).toBeNull();
    const item = within(needs).getByTestId('needs-item');
    expect(within(item).getByText('Review')).toBeTruthy();
    expect(within(item).getByRole('link', { name: 'Open Review: Autumn sale' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_b/review');
    expect(within(item).getByText('Waiting for a decision: 2')).toBeTruthy();
    expect(within(needs).getByRole('link', { name: 'Open the inbox' }).getAttribute('href')).toBe('/inbox');
  });

  it('Needs you lists the client requests waiting on the agency, each opening it in Operations, in the count', async () => {
    h.getCampaignHome.mockResolvedValue({ ...HOME, attention: { clientRequests: { status: 'ok', items: [
      { orgId: 'org-a', clientName: 'Acme', requestId: 'creq:1', reason: 'needs_facts', text: 'Move the webinar', updatedAt: '2026-12-19T08:00:00.000Z' },
    ] } } });
    showHome();
    const needs = await section(/^Needs you/);
    expect(within(needs).getByTestId('needs-count').textContent).toBe('2');
    const row = within(needs).getByTestId('needs-client-request');
    expect(within(row).getByText('Answer a question')).toBeTruthy();
    expect(within(row).getByText('Acme')).toBeTruthy();
    expect(within(row).getByRole('link', { name: 'Open request: Move the webinar' }).getAttribute('href')).toBe('/campaign-ops?org=org-a&request=creq%3A1');
  });

  it('client requests that could not be read are said so, never "Nothing is waiting on you"', async () => {
    h.getCampaignHome.mockResolvedValue({ ...HOME, campaigns: [], attention: { clientRequests: { status: 'failed', error: 'timeout' } } });
    showHome();
    expect(await screen.findByText('Client requests could not be read.')).toBeTruthy();
    expect(screen.queryByText('Nothing is waiting on you.')).toBeNull();
  });

  it('a step that needs a person, with no decision waiting, opens that step, not Review', async () => {
    h.getCampaignHome.mockResolvedValue({ ...HOME, campaigns: [campaign('cmp_c', 'Brief gap', ['needs-you'], { current: 'brief', next: 'complete-brief' })] });
    showHome();
    const item = await screen.findByTestId('needs-item');
    expect(within(item).getByText('Brief')).toBeTruthy();
    expect(within(item).getByText('Finish the brief')).toBeTruthy();
    expect(within(item).getByRole('link', { name: 'Open Brief: Brief gap' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_c/brief');
  });

  it('a Needs-you item says why, in the workspace\'s words for the server\'s reason; an older server\'s step says its state', async () => {
    const withReason = campaign('cmp_c', 'Brief gap', ['needs-you'], { current: 'brief', next: 'complete-brief' });
    withReason.steps[0] = { step: 'brief', state: 'needs-you', reason: 'brief_incomplete' };
    h.getCampaignHome.mockResolvedValue({ ...HOME, campaigns: [withReason, campaign('cmp_d', 'Old server', ['needs-you'], { current: 'brief', next: 'complete-brief' })] });
    showHome();
    const items = await screen.findAllByTestId('needs-item');
    expect(within(items[0] as HTMLElement).getByText('Brief gap. The brief is missing required details.')).toBeTruthy();
    expect(within(items[1] as HTMLElement).getByText('Old server. Needs you')).toBeTruthy();
  });

  it('the step bar draws each step from the server\'s state, never from its position', async () => {
    // The brief went back to needs-you while the campaign stands at Review:
    // position-only marking would draw Brief as done.
    h.getCampaignHome.mockResolvedValue({ ...HOME, campaigns: [campaign('cmp_e', 'Back to brief', ['needs-you', 'done', 'done', 'in-progress'], { current: 'review', next: 'complete-brief' })] });
    showHome();
    const bar = await screen.findByRole('img', { name: 'Review, step 4 of 6' });
    const marks = [...bar.querySelectorAll('.step-bar__seg')].map((el) => `${el.getAttribute('data-step')}:${el.classList.contains('step-bar__seg--done') ? 'done' : el.classList.contains('step-bar__seg--now') ? 'now' : '-'}`);
    expect(marks).toEqual(['brief:-', 'plan:done', 'create:done', 'review:now', 'launch:-', 'measure:-']);
  });

  it('each row says where it is, its goal, when it was updated, and Next links to the current step', async () => {
    h.getCampaignHome.mockResolvedValue({ ...HOME, campaigns: [{ ...HOME.campaigns[0]!, objective: 'Grow trials', goalSet: false }, { ...HOME.campaigns[1]!, objective: 'Clear stock', goalSet: true }] });
    showHome();
    expect((await screen.findByRole('img', { name: 'Plan, step 2 of 6' }))).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Create, step 3 of 6' })).toBeTruthy();
    // Every segment: done / now / not started, for both rows.
    const segs = (name: string): string[] => [...screen.getByRole('img', { name }).querySelectorAll('.step-bar__seg')]
      .map((el) => (el.classList.contains('step-bar__seg--done') ? 'done' : el.classList.contains('step-bar__seg--now') ? 'now' : '-'));
    expect(segs('Plan, step 2 of 6')).toEqual(['done', 'now', '-', '-', '-', '-']);
    expect(segs('Create, step 3 of 6')).toEqual(['done', 'done', 'now', '-', '-', '-']);
    const springRow = screen.getByRole('link', { name: 'Spring push' }).closest('li') as HTMLElement;
    expect(springRow.textContent).toContain('Goal not set yet');
    expect(springRow.textContent).not.toContain('Grow trials');
    const autumnRow = screen.getByRole('link', { name: 'Autumn sale' }).closest('li') as HTMLElement;
    expect(autumnRow.textContent).toContain('Clear stock');
    expect(within(autumnRow).getByTestId('campaign-updated').textContent).toBe(`Updated ${formatRelativeTime(HOME.campaigns[1]!.updatedAt)}`);
    // Rows can share a next step, so its link is described by its own campaign's name.
    const next = within(autumnRow).getByRole('link', { name: 'Decide what is waiting' });
    expect(document.getElementById(next.getAttribute('aria-describedby') ?? '')?.textContent).toBe('Autumn sale');
    const campaigns = await section('Campaigns');
    expect(within(campaigns).getByRole('link', { name: 'Set the goal' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a/plan');
    expect(within(campaigns).getByRole('link', { name: 'Decide what is waiting' }).getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_b/review');
  });

  it('a brief with no campaign opens its campaign at the Brief step, created when opened (D3)', async () => {
    h.campaignForBrief.mockResolvedValue({ id: 'cmp-9' });
    showHomeRouted();
    expect(screen.queryByRole('link', { name: 'Winter idea' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Winter idea' }));
    expect((await screen.findByTestId('where')).textContent).toBe('/campaign-studio/campaigns/cmp-9/brief');
    expect(h.campaignForBrief).toHaveBeenCalledWith('b9');
  });

  it('a brief whose campaign cannot be opened says so and stays on the home', async () => {
    h.campaignForBrief.mockRejectedValue(new Error('boom'));
    showHomeRouted();
    fireEvent.click(await screen.findByRole('button', { name: 'Winter idea' }));
    // The exact copy (the Notice may also speak it through its live region, hence All).
    const shown = await screen.findAllByText("This brief's campaign could not be opened. Try again.");
    expect(shown[0]?.textContent).toBe("This brief's campaign could not be opened. Try again.");
    expect(screen.queryByTestId('where')).toBeNull();
  });

  it('"New campaign" creates the brief and its campaign together and opens its Brief step (D3)', async () => {
    h.createCampaignWithBrief.mockResolvedValue({ id: 'cmp-new' });
    showHomeRouted();
    expect(screen.queryByRole('link', { name: 'New campaign' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'New campaign' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('option', { name: 'Client A' });
    fireEvent.change(within(dialog).getByLabelText(/Campaign name/), { target: { value: '  Spring launch  ' } });
    fireEvent.change(within(dialog).getByLabelText(/Product/), { target: { value: 'Trail shoe' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create campaign' }));
    expect((await screen.findByTestId('where')).textContent).toBe('/campaign-studio/campaigns/cmp-new/brief');
    expect(h.createCampaignWithBrief).toHaveBeenCalledWith({ orgId: 'org-a', name: 'Spring launch', productName: 'Trail shoe' });
  });

  // ADR-1346: both ways the home makes a campaign, at the plan limit.
  it('a full plan is said on the home and in the New campaign dialog, with the way to the plan', async () => {
    const full = Object.assign(new Error('SERVER ENGLISH'), { details: { reason: 'plan_limit_reached', limitKey: 'activeCampaigns', limit: 2, count: 2 } });
    h.campaignForBrief.mockRejectedValue(full); h.createCampaignWithBrief.mockRejectedValue(full);
    showHomeRouted();
    fireEvent.click(await screen.findByRole('button', { name: 'Winter idea' }));
    expect((await screen.findByRole('link', { name: 'See your plan' })).getAttribute('href')).toBe('/billing');
    fireEvent.click(screen.getByRole('button', { name: 'New campaign' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('option', { name: 'Client A' });
    fireEvent.change(within(dialog).getByLabelText(/Campaign name/), { target: { value: 'Third' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create campaign' }));
    expect((await within(dialog).findByRole('link', { name: 'See your plan' })).getAttribute('href')).toBe('/billing');
    expect(within(dialog).getByText('Active campaign limit reached: this workspace uses 2 of the 2 in your plan. Complete or archive a campaign, or change your plan.')).toBeTruthy();
    expect(screen.queryByText('SERVER ENGLISH')).toBeNull();
  });

  // ADR 1246 P9. Sabotage: opening the dialog with an empty name (dropping what was
  // typed in the start card), or creating straight from the card, reds this case.
  it('the start card carries the typed name into the dialog and creates nothing by itself', async () => {
    showHomeRouted();
    const start = await section('Start a campaign');
    fireEvent.change(within(start).getByLabelText('Campaign name'), { target: { value: 'Filter kit reorder' } });
    fireEvent.click(within(start).getByRole('button', { name: 'New campaign' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('option', { name: 'Client A' });
    expect((within(dialog).getByLabelText(/Campaign name/) as HTMLInputElement).value).toBe('Filter kit reorder');
    expect(h.createCampaignWithBrief).not.toHaveBeenCalled();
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

  it('"Ask the Strategist" opens the one chat scoped to the strategist', async () => {
    showHome();
    expect((await screen.findByRole('link', { name: 'Ask the Strategist' })).getAttribute('href'))
      .toBe('/?agent=vendor.openwop-app.campaign-orchestration.agents.campaign-strategist');
  });

  it('filters re-read only the list, with the server counts; Needs you stays', async () => {
    const counts = { all: 2, 'in-progress': 1, live: 1, archived: 3 };
    h.getCampaignHome.mockImplementation(async (opts?: { view?: string }) => (opts?.view === 'archived'
      ? { ...HOME, view: 'archived', counts, campaigns: [campaign('cmp_z', 'Old promo', ['done', 'done', 'done', 'done', 'done', 'done'], { status: 'archived', current: 'measure', next: 'view-results' })], briefsWithoutCampaign: [] }
      : { ...HOME, view: 'all', counts }));
    showHome();
    const filters = await screen.findByRole('group', { name: 'Show campaigns' });
    expect(within(filters).getAllByRole('button').map((b) => b.textContent)).toEqual(['All 2', 'In progress 1', 'Live 1', 'Archived 3']);
    fireEvent.click(within(filters).getByRole('button', { name: /Archived/ }));
    expect(await screen.findByRole('link', { name: 'Old promo' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Spring push' })).toBeNull();
    expect(within(filters).getByRole('button', { name: /Archived/ }).getAttribute('aria-pressed')).toBe('true');
    expect(h.getCampaignHome).toHaveBeenLastCalledWith({ view: 'archived' });
    // Needs you is the unfiltered read's, and briefs belong to All / In progress only.
    expect(screen.getByTestId('needs-item').textContent).toContain('Autumn sale');
    expect(screen.queryByText('Briefs with no campaign yet')).toBeNull();
  });

  it('a filter whose read fails says so with a retry, never "No campaigns here."', async () => {
    h.getCampaignHome.mockImplementation(async (opts?: { view?: string }) => {
      if (opts?.view === 'live') throw new Error('boom');
      return HOME;
    });
    showHome();
    fireEvent.click(await screen.findByRole('button', { name: /^Live/ }));
    expect(await screen.findByText('Could not load these campaigns.')).toBeTruthy();
    expect(screen.queryByText('No campaigns here.')).toBeNull();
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
