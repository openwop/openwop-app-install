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
 *   - With the guided flow off, none of these panels is drawn.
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
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { CampaignLinks, MarketingCampaign } from '../campaignStudioClient.js';
import type { CampaignProgress, StepProgress } from '../progressClient.js';

const h = vi.hoisted(() => ({ getCampaignProgress: vi.fn(), listReviews: vi.fn(), decide: vi.fn(), visible: new Set<string>() }));
vi.mock('../campaignStudioClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCampaign: vi.fn(async () => CAMPAIGN),
  getCampaignLinks: vi.fn(async () => LINKS),
  listOrgs: vi.fn(async () => [{ orgId: 'org-a', name: 'Acme' }]),
  listDispatches: vi.fn(async () => []),
}));
vi.mock('../progressClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getCampaignProgress: h.getCampaignProgress }));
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
const guided = (): void => { h.visible.add('campaigns'); h.visible.add('campaigns.guided'); };
const hrefOf = (name: string | RegExp): string | null => screen.getByRole('link', { name }).getAttribute('href');

beforeEach(() => {
  h.getCampaignProgress.mockReset(); h.listReviews.mockReset(); h.decide.mockReset();
  h.getCampaignProgress.mockResolvedValue(progress());
  h.listReviews.mockResolvedValue([]);
  h.decide.mockResolvedValue({ ok: true });
  h.visible.clear();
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
    const rows = screen.getAllByRole('listitem').filter((li) => li.className.includes('list-row')).map((li) => li.textContent);
    expect(rows[0]).toContain('Email sequence');
    expect(rows[0]).toContain('Awaiting review');
    expect(rows[1]).toContain('Social posts');
    expect(rows[1]).toContain('Not started');
    expect(hrefOf('Review it')).toBe('/campaign-studio/campaigns/cmp_a/review');
    expect(hrefOf('Open the run')).toBe('/runs/r-1');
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

  it('Launch shows the server checklist when the autopilot section is not on the page, and not beside it', async () => {
    guided();
    h.getCampaignProgress.mockResolvedValue(progress({}, { preflight }));
    open('launch');
    expect(await screen.findByRole('heading', { name: 'Launch checklist' })).toBeTruthy();
    const items = screen.getAllByRole('list', { name: 'Launch checklist' })[0]!.textContent;
    expect(items).toContain('ReadyBrief linked to this campaign');
    expect(items).toContain('MissingBrief is complete · required before launch— value proposition');
    expect(items).toContain('RecommendedCampaign goal set');
    expect(screen.getByText('Something required before launch is still missing.')).toBeTruthy();
    cleanup();
    h.visible.add('campaign-autopilot');
    open('launch');
    expect(await screen.findByText('autopilot-section')).toBeTruthy();
    // ADR 1154 D8 — Go live sits on the Launch step with the autopilot section.
    expect(await screen.findByText('go-live-section')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Launch checklist' })).toBeNull();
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
    cleanup();
    h.visible.add('campaign-intel');
    open('measure');
    expect(await screen.findByText('plans:org-a:cmp_a')).toBeTruthy();
  });

  it('with the guided flow off, none of the step panels is drawn and no review is read', async () => {
    h.visible.add('campaigns'); h.visible.add('campaign-intel');
    open('review');
    expect(await screen.findByRole('heading', { name: 'Spring push' })).toBeTruthy();
    expect(await screen.findByText('policy-section')).toBeTruthy();
    expect(h.listReviews).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Channel drafts' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Launch checklist' })).toBeNull();
    expect(screen.queryByText(/^plans:/)).toBeNull();
    expect(screen.getByRole('heading', { name: 'Channels' })).toBeTruthy();
  });
});
