/**
 * unique-kill: frontend/react/src/features/campaign-orchestration/ChannelGenerate.tsx — a channel started without asking first, a server refusal reported as started, or Generate offered on a channel that has run
 *
 * ADR 1246 D3/D4 (P5) — the Create workspace: a card per channel drawn from
 * the server's channel states, Generate for a channel that has not started,
 * "Watch the run" for a running one, how many drafts wait in Review, the
 * core-message banner, and the Creative Director deep link.
 *
 * The board and the button are real; the network is stubbed at `fetch`, so the
 * client's request and its reading of the server's refusals are under test too.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../../../i18n/index.js';
import { CreateBoard } from '../CampaignStepPanels.js';
import type { CampaignProgress } from '../progressClient.js';
import type { WorkspaceBrief } from '../campaignStudioClient.js';
import { toast } from '../../../ui/toast.js';

const fetchMock = vi.fn<typeof fetch>();
const onRetried = vi.fn();
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function progress(waiting = 2, createState = 'needs-you'): CampaignProgress {
  return {
    steps: [
      { step: 'create', state: createState, channels: [
        { channel: 'landing_page', state: 'approved', runId: 'run-lp', at: '2026-12-01T10:00:00Z' },
        { channel: 'ad_variants', state: 'awaiting-review', runId: 'run-ads', at: '2026-12-01T10:00:00Z' },
        { channel: 'creative_briefs', state: 'drafting', runId: 'run-cb', at: '2026-12-01T10:00:00Z' },
        { channel: 'social_posts', state: 'not-started' },
      ] },
      { step: 'review', state: waiting > 0 ? 'needs-you' : 'not-started', waiting },
    ],
    detail: { channelRuns: { status: 'ok', value: { ended: [] } } },
  } as unknown as CampaignProgress;
}
const BRIEF: WorkspaceBrief = { id: 'b1', name: 'Spring', status: 'confirmed', messaging: { primaryValueProp: 'Old value prop' }, kernel: { headline: 'Refill, do not rebuy.', supportingStatement: '', proofPoints: [], primaryCta: '', secondaryCta: '', tone: '', channelTones: {}, sourceDocIds: [], generatedAt: '2026-12-01T00:00:00Z' } };
const board = (p: CampaignProgress, extra: { brief?: WorkspaceBrief | null | 'failed'; withCampaign?: boolean } = {}): void => {
  render(<MemoryRouter><CreateBoard progress={p} reviewPath="/review" briefPath="/brief-step"
    {...(extra.withCampaign === false ? {} : { campaignId: 'camp 1', onRetried })}
    {...(extra.brief !== undefined ? { brief: extra.brief } : {})} /></MemoryRouter>);
};
const card = (name: string): HTMLElement => screen.getAllByTestId('channel-card').find((c) => within(c).queryByRole('heading', { name })) as HTMLElement;

beforeEach(() => { fetchMock.mockReset(); onRetried.mockReset(); vi.stubGlobal('fetch', fetchMock); vi.spyOn(toast, 'success').mockImplementation(() => undefined as never); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('ADR 1246 P5 — the Create workspace', () => {
  it('a card per channel with the server\'s state; the drafted count; Generate only where nothing has started', () => {
    board(progress());
    expect(screen.getAllByTestId('channel-card')).toHaveLength(4);
    expect(screen.getByText('2 of 4 channels are drafted. Everything this campaign makes is on this page.')).toBeTruthy();
    expect(within(card('Landing page')).getByText('Approved')).toBeTruthy();
    expect(within(card('Ad variants')).getByText('Awaiting review')).toBeTruthy();
    expect(within(card('Creative briefs')).getByText('Drafting')).toBeTruthy();
    expect(within(card('Social posts')).getByText('Not started')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Generate / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Generate Social posts']);
    expect(card('Social posts').className).toContain('channel-card--empty');
  });

  it('a running channel links to its run as "Watch the run"; a waiting draft links to Review', () => {
    board(progress());
    expect(within(card('Creative briefs')).getByRole('link', { name: 'Watch the run' }).getAttribute('href')).toBe('/runs/run-cb');
    expect(within(card('Landing page')).getByRole('link', { name: 'Open the run' }).getAttribute('href')).toBe('/runs/run-lp');
    expect(within(card('Ad variants')).getByRole('link', { name: 'Review it' }).getAttribute('href')).toBe('/review');
    expect(within(card('Landing page')).queryByRole('link', { name: 'Review it' })).toBeNull();
  });

  it('says how many drafts wait in Review and links there; nothing to send, and no line when none wait', () => {
    board(progress(2));
    expect(screen.getByRole('link', { name: '2 waiting in Review' }).getAttribute('href')).toBe('/review');
    expect(screen.queryByText(/Send \d+ to Review/)).toBeNull();
    cleanup();
    board(progress(0));
    expect(screen.queryByRole('link', { name: /waiting in Review/ })).toBeNull();
  });

  it('the core message comes from the brief\'s message kernel, with "Change in Brief"; a failed read and a missing message say so', () => {
    board(progress(), { brief: BRIEF });
    const banner = screen.getByTestId('core-message');
    expect(within(banner).getByText('Core message, from the brief')).toBeTruthy();
    expect(within(banner).getByText('Refill, do not rebuy.')).toBeTruthy();
    expect(within(banner).getByRole('link', { name: 'Change in Brief' }).getAttribute('href')).toBe('/brief-step');
    cleanup();
    board(progress(), { brief: { id: 'b1', name: 'Spring', status: 'draft', messaging: { primaryValueProp: 'Less to throw away.' } } });
    expect(within(screen.getByTestId('core-message')).getByText('Less to throw away.')).toBeTruthy();
    cleanup();
    board(progress(), { brief: null });
    expect(within(screen.getByTestId('core-message')).getByText('The brief has no core message yet.')).toBeTruthy();
    cleanup();
    board(progress(), { brief: 'failed' });
    expect(within(screen.getByTestId('core-message')).getByText("Could not read the brief's core message.")).toBeTruthy();
    cleanup();
    board(progress());
    expect(screen.queryByTestId('core-message')).toBeNull();
  });

  it('"Ask the Creative Director" opens the one chat scoped to that agent', () => {
    board(progress());
    expect(screen.getByRole('link', { name: 'Ask the Creative Director' }).getAttribute('href'))
      .toBe('/?agent=vendor.openwop-app.campaign-studio.agents.creative-director');
  });

  it('Generate asks first, then POSTs the start route for that channel and tells the page', async () => {
    fetchMock.mockResolvedValue(answer(201, { runId: 'run-new', campaignId: 'camp 1', channel: 'social_posts' }));
    board(progress());
    fireEvent.click(screen.getByRole('button', { name: 'Generate Social posts' }));
    expect(fetchMock).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/This starts a run that drafts this channel from the brief, using this workspace’s AI key/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/host\/openwop-app\/campaign-orchestration\/campaigns\/camp%201\/channels\/social_posts\/start$/);
    expect(init?.method).toBe('POST');
    expect(toast.success).toHaveBeenCalledWith('Social posts is being drafted.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a refusal keeps the dialog open with the words for the server\'s reason; never reported as started', async () => {
    const cases: Array<[number, unknown, string, boolean]> = [
      [409, { message: 'x', details: { reason: 'already_started', state: 'drafting' } }, 'This channel has started already. Its card now shows where it is. Nothing else was started.', true],
      [409, { message: 'x', details: { reason: 'outcomes_unknown' } }, 'This campaign’s drafts were made before drafts were recorded, so it is not known whether this channel has run. Nothing was started.', false],
      [422, { message: 'x', details: { reason: 'campaign_closed' } }, 'This campaign is closed, so its channels cannot be drafted.', false],
      [422, { message: 'x', details: { reason: 'brief_missing' } }, 'This campaign has no brief to draft the channel from.', false],
      [422, { message: 'x', details: { reason: 'channel_not_in_campaign' } }, 'This campaign does not use that channel. Nothing was started.', false],
      [403, { message: 'x', details: { requiredScope: 'runs:create' } }, 'You cannot start runs for this client. Ask an admin for a role that can edit and start runs. Nothing was started.', false],
      [201, { campaignId: 'camp 1' }, 'The run could not be started. Nothing was changed. Try again.', false],
    ];
    for (const [status, body, words, rereads] of cases) {
      cleanup(); fetchMock.mockReset(); onRetried.mockReset(); vi.mocked(toast.success).mockClear();
      fetchMock.mockResolvedValue(answer(status, body));
      board(progress());
      fireEvent.click(screen.getByRole('button', { name: 'Generate Social posts' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start the run' }));
      expect(await within(screen.getByRole('dialog')).findByText(words), `${status} ${JSON.stringify(body)}`).toBeTruthy();
      expect(toast.success).not.toHaveBeenCalled();
      // Only "started meanwhile" re-reads the board (its state is stale).
      expect(onRetried).toHaveBeenCalledTimes(rereads ? 1 : 0);
    }
  });

  it('no Generate where the server cannot say what ran, or without a campaign to start it in', () => {
    board(progress(2, 'unknown'));
    expect(screen.queryByRole('button', { name: /^Generate / })).toBeNull();
    cleanup();
    board(progress(), { withCampaign: false });
    expect(screen.queryByRole('button', { name: /^Generate / })).toBeNull();
  });
});
