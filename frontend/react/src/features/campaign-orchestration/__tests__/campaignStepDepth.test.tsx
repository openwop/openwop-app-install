/**
 * ADR 1154 P5 — step depth on the guided campaign page.
 *
 *   - Review lists THIS campaign's waiting decisions (the review queue filtered
 *     by campaign), decides through the shared review store, then reads the list
 *     and the campaign's steps again. A failed read is a failure with a retry;
 *     an empty list says nothing is waiting.
 *   - Create shows one row per channel with the state the server recorded; a run
 *     that ended before approval says so in place of the stale state; an
 *     `unknown` step says unknown.
 *   - Launch shows the server's checklist when the autopilot section (which
 *     draws the same checklist) is not on the page, and not beside it.
 *   - Brief links each missing item to its section of the brief page.
 *   - Measure passes the campaign to the reallocation plans panel.
 *   - ADR 1305 D8: Plan passes the campaign to its saved budget plan panel, only
 *     while campaign-intel is on.
 *   - With the guided flow off, none of these panels is drawn.
 *   - ADR 1154 P6: Review lists the campaign's client requests that wait on the
 *     agency (from the progress read), each opening the request in Operations;
 *     a source that failed says so; with campaign-ops off nothing is drawn.
 *     Measure links to Performance (import, live sync) and Intelligence for the
 *     campaign's client, each only while its feature is on.
 *
 * Sabotage: listing reviews without the campaign id reds the first Review case;
 * deciding through the client and not the store, or skipping either reload, reds
 * it too; drawing a failed read as empty reds the failure case; ignoring
 * `channelRuns` reds the ended case; drawing the checklist with autopilot on
 * reds the Launch case; dropping the section from the brief link reds Brief.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('../CampaignLedgerSection.js', () => ({ CampaignLedgerSection: () => <div>ledger-section</div> }));
vi.mock('../autonomy/AutonomyPolicyPanel.js', () => ({ default: () => <div>policy-section</div> }));
vi.mock('../autonomy/VetoWindowsSection.js', () => ({ default: () => null }));
vi.mock('../CommandSection.js', () => ({ CommandSection: () => <div>command-section</div> }));
vi.mock('../../campaign-autopilot/AutopilotSection.js', () => ({ AutopilotSection: () => <div>autopilot-section</div> }));
vi.mock('../../campaign-autopilot/GoLiveSection.js', () => ({ GoLiveSection: () => <div>go-live-section</div> }));
vi.mock('../../campaign-intel/ReallocationPlansPanel.js', () => ({
  ReallocationPlansPanel: (p: { orgId: string; campaignId?: string }) => <div>plans:{p.orgId}:{p.campaignId}</div>,
}));
vi.mock('../../campaign-intel/SavedPredictionsPanel.js', () => ({
  CampaignBudgetPlanPanel: (p: { orgId: string; campaignId: string }) => <div>budget-plan:{p.orgId}:{p.campaignId}</div>,
}));
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { CampaignLinks, MarketingCampaign } from '../campaignStudioClient.js';
import type { CampaignProgress, StepProgress } from '../progressClient.js';

const h = vi.hoisted(() => ({ getCampaignProgress: vi.fn(), listReviews: vi.fn(), decide: vi.fn(), visible: new Set<string>() }));
vi.mock('../campaignStudioClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCampaignOwner: vi.fn(async () => ({ owner: null, canAssign: false })),
  getCampaign: vi.fn(async () => CAMPAIGN),
  getCampaignLinks: vi.fn(async () => LINKS),
  // ADR 1246 P5 — the Create step's core-message banner reads the workspace.
  getCampaignWorkspace: vi.fn(async () => ({ campaign: CAMPAIGN, brief: { id: 'b1', name: 'B', status: 'confirmed', messaging: { primaryValueProp: 'Refill, do not rebuy.' } }, productionPlan: null })),
  listOrgs: vi.fn(async () => [{ orgId: 'org-a', name: 'Acme' }]),
  listDispatches: vi.fn(async () => []),
}));
// GEN-04 — the page also reads the brief's personas for the retry dialog; none here.
vi.mock('../progressClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignProgress: h.getCampaignProgress, listCampaignLabelOptions: async () => ({ personas: [], stages: [], tones: [] }) }));
// ADR 1246 P1b — the results panel has its own test (campaignResultsPanel.test.tsx).
vi.mock('../CampaignResultsPanel.js', () => ({ CampaignResultsPanel: (p: { campaign: { id: string }; intelVisible: boolean }) => <div>results:{p.campaign.id}:{String(p.intelVisible)}</div> }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useFeatureVisible: () => (id?: string) => !id || h.visible.has(id),
}));
vi.mock('../../../chat/reviews/reviewClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listReviews: h.listReviews }));
vi.mock('../../../chat/reviews/reviewStatusStore.js', () => ({ useReviewStatusStore: { getState: () => ({ decide: h.decide }) } }));
vi.mock('../../../chat/reviews/ReviewCard.js', () => ({
  ReviewCard: (p: { review: { reviewId: string; summary?: string }; onDecide: (action: string, body: object) => Promise<void> }) => (
    <div>
      <span>{p.review.summary}</span>
      {/* The real card awaits onDecide inside a try/catch and shows the error. */}
      <button type="button" onClick={() => { p.onDecide('approve', { note: 'ok' }).catch(() => undefined); }}>approve {p.review.reviewId}</button>
    </div>
  ),
}));

import { CampaignDetailPage } from '../CampaignDetailPage.js';
import { MeasureLinks } from '../MeasureLinks.js';

const CAMPAIGN: MarketingCampaign = {
  id: 'cmp_a', tenantId: 't1', orgId: 'org-a', briefId: 'b1', name: 'Spring push', status: 'draft',
  channels: ['email_sequence', 'social_posts'], objective: 'Grow trials', personaIds: [], createdBy: 'u1',
  createdAt: '2026-10-01T08:00:00.000Z', updatedAt: '2026-10-02T08:00:00.000Z',
};
const OK = { status: 'ok' as const, items: [] };
const LINKS: CampaignLinks = { products: OK, project: OK, assets: OK, runs: OK, emailSends: OK, adDispatches: OK, plans: OK, opsAssets: OK, assetTotal: 0 };

const NAMES = ['brief', 'plan', 'create', 'review', 'launch', 'measure'] as const;
const progress = (steps: Partial<Record<(typeof NAMES)[number], Partial<StepProgress>>> = {}, detail: Partial<CampaignProgress['detail']> = {}): CampaignProgress => ({
  campaignId: 'cmp_a', status: 'draft', current: 'create', next: 'draft-channels',
  steps: NAMES.map((step) => ({ step, state: 'not-started', ...steps[step] })),
  detail: {
    preflight: { status: 'unknown' }, plans: { status: 'unavailable' },
    reviewWindows: { status: 'ok', value: { count: 0 } }, runs: { status: 'ok', value: { count: 0 } },
    ...detail,
  },
});

function open(step: string): void {
  render(
    <MemoryRouter initialEntries={[`/campaign-studio/campaigns/cmp_a/${step}`]}>
      <Routes><Route path="/campaign-studio/campaigns/:campaignId/:step" element={<CampaignDetailPage />} /></Routes>
    </MemoryRouter>,
  );
}
const guided = (): void => { h.visible.add('campaigns'); };
const hrefOf = (name: string | RegExp): string | null => screen.getByRole('link', { name }).getAttribute('href');

beforeEach(() => {
  h.getCampaignProgress.mockReset(); h.listReviews.mockReset(); h.decide.mockReset();
  h.getCampaignProgress.mockResolvedValue(progress());
  h.listReviews.mockResolvedValue([]);
  h.decide.mockResolvedValue({ ok: true });
  h.visible.clear();
  h.visible.add('team-intent-ledger'); // core-shrink W2c — the ledger section follows its own toggle (default ON)
});
afterEach(cleanup);

describe('ADR 1154 P5 — Review', () => {
  it('lists this campaign\'s waiting decisions, decides through the shared store, then reads the list and the steps again', async () => {
    guided();
    h.listReviews.mockResolvedValueOnce([{ reviewId: 'interrupt:i1', summary: 'Review the email sequence.' }]);
    open('review');
    expect(await screen.findByText('Review the email sequence.')).toBeTruthy();
    expect(h.listReviews).toHaveBeenCalledWith('pending', { campaignId: 'cmp_a' });
    expect(hrefOf('Open the inbox')).toBe('/inbox');
    const readsBefore = h.getCampaignProgress.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'approve interrupt:i1' }));
    expect(await screen.findByText('Nothing is waiting for a decision on this campaign.')).toBeTruthy();
    expect(h.decide).toHaveBeenCalledWith('interrupt:i1', 'approve', { note: 'ok' });
    expect(h.listReviews).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(h.getCampaignProgress.mock.calls.length).toBe(readsBefore + 1));
  });

  // ADR-1307 D1 — a comment thread can be started from here, on the campaign or one channel.
  it('links to the campaign\'s and each channel\'s comments, only while Comments is on', async () => {
    guided(); h.visible.add('comments');
    open('review');
    const paramsOf = async (name: string): Promise<Record<string, string>> => {
      const href = (await screen.findByRole('link', { name })).getAttribute('href') ?? '';
      expect(href.startsWith('/comments?')).toBe(true);
      return Object.fromEntries(new URLSearchParams(href.slice('/comments?'.length)));
    };
    expect(await paramsOf('Comments on the whole campaign')).toEqual({ orgId: 'org-a', resourceType: 'campaign-orchestration.campaign', resourceId: 'cmp_a' });
    expect(await paramsOf('Comments on Email sequence')).toEqual({ orgId: 'org-a', resourceType: 'campaign-orchestration.channel', resourceId: 'cmp_a#email_sequence' });
    cleanup(); h.visible.delete('comments');
    open('review');
    await screen.findByText('Nothing is waiting for a decision on this campaign.');
    expect(screen.queryByTestId('review-threads')).toBeNull();
  });

  it('a decision that fails still reloads the list', async () => {
    guided();
    h.listReviews.mockResolvedValue([{ reviewId: 'interrupt:i1', summary: 'Review the email sequence.' }]);
    h.decide.mockRejectedValueOnce(new Error('conflict'));
    open('review');
    fireEvent.click(await screen.findByRole('button', { name: 'approve interrupt:i1' }));
    await waitFor(() => expect(h.listReviews).toHaveBeenCalledTimes(2));
  });

  it('a failed read is a failure with a retry, never an empty list', async () => {
    guided();
    h.listReviews.mockRejectedValueOnce(new Error('unavailable'));
    open('review');
    expect(await screen.findByText('Could not read what is waiting for this campaign.')).toBeTruthy();
    expect(screen.queryByText('Nothing is waiting for a decision on this campaign.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Nothing is waiting for a decision on this campaign.')).toBeTruthy();
  });
});

describe('ADR 1154 P6 — client requests on Review, and Measure\'s links out', () => {
  const item = (over: Record<string, unknown> = {}) => ({
    orgId: 'org-a', clientName: 'Acme', requestId: 'creq:1', campaignId: 'cmp_a', reason: 'needs_facts' as const,
    text: 'Move the webinar to Thursday', updatedAt: '2026-12-19T08:00:00.000Z', ...over,
  });

  it('lists each waiting client request and opens it in Operations', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue({ ...progress(), attention: { clientRequests: { status: 'ok', items: [item(), item({ requestId: 'creq:2', reason: 'ready_to_send', text: 'Swap the hero' })] } } });
    open('review');
    const sectionEl = (await screen.findByRole('heading', { name: 'Client requests' })).closest('section') as HTMLElement;
    expect(sectionEl.textContent).toContain('Answer a question');
    expect(sectionEl.textContent).toContain('Send for review');
    expect(hrefOf('Open in Operations: Move the webinar to Thursday')).toBe('/campaign-ops?org=org-a&request=creq%3A1');
    expect(hrefOf('Open in Operations: Swap the hero')).toBe('/campaign-ops?org=org-a&request=creq%3A2');
  });

  it('a source that failed says so; campaign-ops off or nothing waiting draws nothing', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue({ ...progress(), attention: { clientRequests: { status: 'failed', error: 'read_failed' } } });
    open('review');
    expect(await screen.findByText('Client requests could not be read. They are still in Operations.')).toBeTruthy();
    cleanup();
    h.getCampaignProgress.mockResolvedValue({ ...progress(), attention: { clientRequests: { status: 'unavailable', reason: 'feature_off' } } });
    open('review');
    await screen.findByText('Nothing is waiting for a decision on this campaign.');
    expect(screen.queryByRole('heading', { name: 'Client requests' })).toBeNull();
  });

  it('Measure links to Performance and Intelligence for the client, each only while its feature is on', () => {
    h.visible.add('campaign-connectors'); h.visible.add('campaign-intel');
    render(<MemoryRouter><MeasureLinks orgId="org-a" /></MemoryRouter>);
    expect(hrefOf('Import results')).toBe('/campaign-performance?org=org-a&open=import');
    expect(hrefOf('Connect a platform')).toBe('/campaign-performance?org=org-a&open=sync');
    expect(hrefOf('Budget across all campaigns')).toBe('/campaign-intelligence?org=org-a');
    cleanup();
    h.visible.delete('campaign-connectors');
    render(<MemoryRouter><MeasureLinks orgId="org-a" /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'Import results' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Budget across all campaigns' })).toBeTruthy();
    cleanup();
    h.visible.delete('campaign-intel');
    render(<MemoryRouter><MeasureLinks orgId="org-a" /></MemoryRouter>);
    expect(screen.queryByTestId('measure-links')).toBeNull();
  });
});

describe('ADR 1154 P5 — Create', () => {
  const channels = [
    { channel: 'email_sequence', state: 'awaiting-review', runId: 'r-1', at: '2026-11-27T10:00:00.000Z' },
    { channel: 'social_posts', state: 'not-started' },
  ];

  it('shows each channel with the state the server recorded, and sends a waiting draft to Review', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({ create: { state: 'needs-you', channels } }, { channelRuns: { status: 'ok', value: { ended: [] } } }));
    open('create');
    expect(await screen.findByRole('heading', { name: 'Channel drafts' })).toBeTruthy();
    // ADR 1246 P5 — one card per channel (was one list row).
    const rows = screen.getAllByTestId('channel-card').map((li) => li.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('Email sequence');
    expect(rows[0]).toContain('Awaiting review');
    expect(rows[1]).toContain('Social posts');
    expect(rows[1]).toContain('Not started');
    expect(hrefOf('Review it')).toBe('/campaign-studio/campaigns/cmp_a/review');
    expect(hrefOf('Open the run')).toBe('/runs/r-1');
    // ADR 1246 P5 — the page reads the brief for the banner, and Change in Brief leads to the Brief step.
    expect(await screen.findByText('Refill, do not rebuy.')).toBeTruthy();
    expect(hrefOf('Change in Brief')).toBe('/campaign-studio/campaigns/cmp_a/brief');
  });

  it('a run that ended before approval says so, in place of the stale state', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({ create: { state: 'in-progress', channels } }, { channelRuns: { status: 'ok', value: { ended: [{ channel: 'email_sequence', how: 'rejected' }] } } }));
    open('create');
    expect(await screen.findByText('Rejected')).toBeTruthy();
    expect(screen.queryByText('Awaiting review')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Review it' })).toBeNull();
    cleanup();
    h.getCampaignProgress.mockResolvedValue(progress({ create: { state: 'in-progress', channels } }, { channelRuns: { status: 'ok', value: { ended: [{ channel: 'email_sequence', how: 'stopped' }] } } }));
    open('create');
    expect(await screen.findByText('Stopped before approval')).toBeTruthy();
  });

  it('says unknown when the server does: for the step, and for the ended-run check', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({ create: { state: 'unknown', channels: [{ channel: 'email_sequence', state: 'not-started' }] } }, { channelRuns: { status: 'unknown' } }));
    open('create');
    expect(await screen.findByText(/made before drafts were recorded/)).toBeTruthy();
    expect(screen.getByText("Could not check whether a channel's run has ended.")).toBeTruthy();
  });

  it('a server that predates the ended-run check still draws the board', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({ create: { state: 'needs-you', channels } }));
    open('create');
    expect(await screen.findByText('Awaiting review')).toBeTruthy();
  });
});

describe('ADR 1154 P5 — Launch, Brief and Measure', () => {
  const preflight = { status: 'ok' as const, value: { campaignId: 'cmp_a', ready: false, items: [
    { id: 'brief', status: 'ok' as const, blocking: true },
    { id: 'brief-complete', status: 'missing' as const, blocking: true, missing: ['messaging.primaryValueProp'] },
    { id: 'goal', status: 'warn' as const, blocking: false },
  ] } };

  it('Launch is ONE checklist (failing first) and Go Live; Autopilot is not on the guided Launch step (ADR 1246 D5)', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({}, { preflight }));
    open('launch');
    expect(await screen.findByRole('heading', { name: 'Launch checklist' })).toBeTruthy();
    const list = screen.getAllByRole('list', { name: 'Launch checklist' })[0]!;
    const items = list.textContent;
    expect(items).toContain('Brief linked to this campaign');
    expect(items).toContain('MissingBrief is complete · required before launch— value proposition');
    expect(items).toContain('RecommendedCampaign goal set');
    // Failing first: the blocking miss, then the advice, then what is in place.
    const order = [...list.querySelectorAll('li')].map((li) => li.getAttribute('data-testid'));
    expect(order).toEqual(['preflight-row-brief-complete', 'preflight-row-goal', 'preflight-row-brief']);
    expect(screen.getByText('Something required before launch is still missing.')).toBeTruthy();
    cleanup();
    h.visible.add('campaign-autopilot');
    open('launch');
    expect(await screen.findByText('go-live-section')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Launch checklist' })).toBeTruthy();
    expect(screen.queryByText('autopilot-section'), 'one launch button: Autopilot leaves the guided Launch step').toBeNull();
  });

  it('Launch rows name their step, link what is not in place to its fix, and show the advisory checks (ADR 1246 D5)', async () => {
    guided();
    const withChecks = { status: 'ok' as const, value: { ...preflight.value, items: [
      { id: 'brief', status: 'ok' as const, blocking: true, source: 'brief' as const },
      { id: 'goal', status: 'warn' as const, blocking: false, source: 'plan' as const },
    ], checks: [
      { id: 'spend-cap', status: 'warn' as const, blocking: false as const, missing: ['no_spend_cap'], source: 'launch' as const, fixPath: '/campaign-intelligence' },
      { id: 'pixel', status: 'warn' as const, blocking: false as const, missing: ['error:meta'], source: 'launch' as const, fixPath: '/campaign-performance' },
    ] } };
    h.getCampaignProgress.mockResolvedValue(progress({}, { preflight: withChecks }));
    open('launch');
    const goal = await screen.findByTestId('preflight-row-goal');
    expect(goal.textContent).toContain('from');
    expect(goal.querySelector('a')!.getAttribute('href')).toBe('/campaign-studio/campaigns/cmp_a/plan');
    const cap = screen.getByTestId('preflight-row-spend-cap');
    expect(cap.textContent).toContain('A spend cap protects this campaign');
    expect(cap.textContent).toContain('no spend cap');
    expect(cap.querySelector('a')!.getAttribute('href')).toBe('/campaign-intelligence');
    expect(screen.getByTestId('preflight-row-pixel').textContent).toContain('is reporting errors');
    expect(screen.getByTestId('preflight-row-brief').querySelector('a'), 'nothing to fix on a row that is in place').toBeNull();
  });

  it('Launch names the channel-features row and each channel it is missing, never its ids (prod walk, 2026-12-25)', async () => {
    guided();
    const channels = { status: 'ok' as const, value: { ...preflight.value, items: [
      { id: 'channel-features', status: 'missing' as const, blocking: true, missing: ['social_posts:cms'], source: 'create' as const },
    ] } };
    h.getCampaignProgress.mockResolvedValue(progress({}, { preflight: channels }));
    open('launch');
    const row = await screen.findByTestId('preflight-row-channel-features');
    expect(row.textContent).toContain("Each channel's features are turned on");
    expect(row.textContent).toContain('Social posts needs the cms feature turned on');
    expect(row.textContent).not.toContain('channel-features');
    expect(row.textContent).not.toContain('social_posts');
  });

  it('Launch: a checklist the server could not read is a failure, never an empty checklist', async () => {
    guided();
    open('launch');
    expect(await screen.findByText('Could not read the launch checklist.')).toBeTruthy();
  });

  it('Brief links each missing item to its section of the brief page', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({ brief: { state: 'in-progress', missing: ['productName', 'messaging.primaryValueProp', 'brand', 'message'] } }));
    open('brief');
    expect(await screen.findByText('The brief still needs:')).toBeTruthy();
    expect(hrefOf('Open the brief')).toBe('/campaign-brief?brief=b1');
    expect(hrefOf('product')).toBe('/campaign-brief?brief=b1#product');
    expect(hrefOf('value proposition')).toBe('/campaign-brief?brief=b1#messaging');
    // No single section owns these, so they open the brief itself.
    expect(hrefOf('brand')).toBe('/campaign-brief?brief=b1');
    expect(hrefOf('core message')).toBe('/campaign-brief?brief=b1');
  });

  it('Brief lists a thing once when the brief check and the setup check both name it (local walk, 2026-12-05)', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({ brief: { state: 'in-progress', missing: ['personaIds', 'channels', 'brand', 'persona'] } }));
    open('brief');
    expect(await screen.findByText('The brief still needs:')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'persona' })).toHaveLength(1);
    expect(hrefOf('persona')).toBe('/campaign-brief?brief=b1#audience');
  });

  it('Brief lists optional setup apart from what it needs, and never twice (live walk, 2026-12-28)', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({ brief: { state: 'in-progress', missing: ['personaIds', 'message'], recommended: ['persona', 'brand', 'kb'] } }));
    open('brief');
    const needs = (await screen.findByText('The brief still needs:')).nextElementSibling!;
    const optional = screen.getByText('Optional, but it improves the drafts:').nextElementSibling!;
    expect([...needs.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['persona', 'core message']);
    expect([...optional.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['brand', 'knowledge collection']);
  });

  // ADR 1154 correction (2026-12-04) — MEASURED in production: the Brief step
  // said "Confirm it to move on" with no control, and "Approve the message" led
  // to a Brief step with nothing to approve.
  it('Brief, ready to confirm: links to the Confirm control on the brief page', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue({ ...progress({ brief: { state: 'in-progress' } }), current: 'brief', next: 'confirm-brief' });
    open('brief');
    expect(await screen.findByText('The brief has what it needs. Confirm it to move on.')).toBeTruthy();
    const hrefs = screen.getAllByRole('link', { name: 'Confirm the brief' }).map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/campaign-brief?brief=b1#confirm');
  });

  it('Brief, a message waiting for approval: the review cards are on the Brief step', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue({ ...progress({ brief: { state: 'needs-you' }, review: { state: 'needs-you', waiting: 1 } }), current: 'brief', next: 'approve-message' });
    h.listReviews.mockResolvedValue([{ reviewId: 'interrupt:k1', summary: 'Review the messaging kernel.' }]);
    open('brief');
    expect(await screen.findByText('Review the messaging kernel.')).toBeTruthy();
    expect(h.listReviews).toHaveBeenCalledWith('pending', { campaignId: 'cmp_a' });
    fireEvent.click(screen.getByRole('button', { name: 'approve interrupt:k1' }));
    await waitFor(() => expect(h.decide).toHaveBeenCalledWith('interrupt:k1', 'approve', { note: 'ok' }));
  });

  it('Brief, nothing waiting: no review cards are drawn there', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue({ ...progress({ brief: { state: 'in-progress' } }), current: 'brief', next: 'confirm-brief' });
    open('brief');
    await screen.findByText('The brief has what it needs. Confirm it to move on.');
    expect(h.listReviews).not.toHaveBeenCalled();
  });

  it('Measure passes the campaign to the reallocation plans panel, only with campaign-intel on', async () => {
    guided();
    open('measure');
    expect(await screen.findByText('ledger-section')).toBeTruthy();
    expect(screen.queryByText(/^plans:/)).toBeNull();
    // ADR 1246 P1b — the results panel shows with intel off too (the base layer).
    expect(screen.getByText('results:cmp_a:false')).toBeTruthy();
    cleanup();
    h.visible.add('campaign-intel');
    open('measure');
    expect(await screen.findByText('plans:org-a:cmp_a')).toBeTruthy();
    expect(screen.getByText('results:cmp_a:true')).toBeTruthy();
  });

  it('ADR 1305 D8: Plan passes the campaign to its saved budget plan panel, only with campaign-intel on', async () => {
    guided();
    open('plan');
    expect(await screen.findByRole('heading', { name: 'Campaign goal' })).toBeTruthy();
    // Let a lazy panel that WOULD mount resolve first, so its absence means something.
    await act(async () => { await import('../../campaign-intel/SavedPredictionsPanel.js'); await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryByText(/^budget-plan:/)).toBeNull();
    cleanup();
    h.visible.add('campaign-intel');
    open('plan');
    expect(await screen.findByText('budget-plan:org-a:cmp_a')).toBeTruthy();
  });

  it('with the `campaigns` menu layout off the page is still guided: the Review step reads its reviews and draws only its own panels (ADR 1154 D9 correction)', async () => {
    h.visible.add('campaign-intel');
    open('review');
    expect(await screen.findByRole('link', { name: 'Spring push' })).toBeTruthy(); // the breadcrumb: a step page is titled by its step
    await waitFor(() => expect(h.listReviews).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Channel drafts' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Launch checklist' })).toBeNull();
    expect(screen.queryByText(/^plans:/)).toBeNull();
  });
});

describe('ADR 1154 bug 6 — Plan', () => {
  it('"Set the goal" lands on the goal panel the Plan step draws', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue({ ...progress({ brief: { state: 'done' }, plan: { state: 'in-progress' } }), current: 'plan', next: 'set-goal' });
    open('plan');
    expect(await screen.findByRole('heading', { name: 'Campaign goal' })).toBeTruthy();
    await waitFor(() => expect(hrefOf('Set the goal')).toBe('/campaign-studio/campaigns/cmp_a/plan#goal'));
  });
});
