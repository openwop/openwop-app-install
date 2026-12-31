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
 *
 * ADR 1347 D9 — the board's "Search articles" section reads nothing until it is
 * opened (so the Generate cases see no extra request). "Write a search article"
 * asks first and POSTs the person's topic; a finished brief with no draft offers
 * "Write the draft", which POSTs that brief's draft route; a full campaign offers
 * no new article. Sabotages, each red: the list read on mount; the article started
 * without asking; the topic not sent; "Write the draft" offered on a running brief.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../../../i18n/index.js';
import { CreateBoard } from '../CampaignStepPanels.js';
import type { CampaignLabelOptions, CampaignProgress } from '../progressClient.js';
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
const board = (p: CampaignProgress, extra: { brief?: WorkspaceBrief | null | 'failed'; withCampaign?: boolean; labelOptions?: CampaignLabelOptions | 'failed' } = {}): void => {
  render(<MemoryRouter><CreateBoard progress={p} reviewPath="/review" briefPath="/brief-step"
    {...(extra.withCampaign === false ? {} : { campaignId: 'camp 1', onRetried })}
    {...(extra.labelOptions ? { labelOptions: extra.labelOptions } : {})}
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

  // CMP-06 (ADR 1274 D3) — a draft made from a kernel the brief no longer holds says so,
  // on that card only.
  it('a channel the server marks out of date carries the chip and why; the others do not', () => {
    const p = progress();
    const create = p.steps.find((x) => x.step === 'create')!;
    create.channels = create.channels!.map((c) => (c.channel === 'landing_page' ? { ...c, outOfDate: true as const } : c));
    board(p);
    expect(within(card('Landing page')).getByText('Out of date')).toBeTruthy();
    expect(within(card('Landing page')).getByText(/drafted from an earlier core message/i)).toBeTruthy();
    expect(screen.getAllByTestId('channel-out-of-date')).toHaveLength(1);
  });

  // ADR 1274 D3 correction 2026-12-28 — the server says which approved drafts it will
  // draft again; being out of date alone (an unapproved message, a live campaign) is not enough.
  it('an approved, out-of-date draft can be run again only where the server says so, and the dialog says what happens to the old one', async () => {
    const p = progress();
    const create = p.steps.find((x) => x.step === 'create')!;
    create.channels = create.channels!.map((c) => (c.channel === 'landing_page' ? { ...c, outOfDate: true as const } : c));
    board(p);
    expect(screen.queryByRole('button', { name: /^Run .* again$/ })).toBeNull();
    cleanup();
    p.detail.channelRuns = { status: 'ok', value: { ended: [], redraftable: ['landing_page'] } };
    fetchMock.mockResolvedValue(answer(201, { runId: 'run-new', campaignId: 'camp 1', channel: 'landing_page', replaced: { runId: 'run-lp', how: 'out-of-date' } }));
    board(p);
    expect(screen.getAllByRole('button', { name: /^Run .* again$/ })).toHaveLength(1);
    // Still an approved draft, not an ended run.
    expect(within(card('Landing page')).getByText('Approved')).toBeTruthy();
    fireEvent.click(within(card('Landing page')).getByRole('button', { name: 'Run Landing page again' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Anything the first approval created, .* stays/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/channels\/landing_page\/retry$/);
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
    expect(JSON.parse(String(init?.body))).toEqual({});
    expect(toast.success).toHaveBeenCalledWith('Social posts is being drafted.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('ADR 1347 D4: Generate offers the same persona, stage, pain and tone choices, and sends only those chosen', async () => {
    fetchMock.mockImplementation(async () => answer(201, { runId: 'run-new', campaignId: 'camp 1', channel: 'social_posts' }));
    const labelOptions: CampaignLabelOptions = { personas: [{ id: 'per:ops', name: 'Ops', role: 'COO', pains: ['slow picking'] }], stages: ['unaware', 'problem_aware'], tones: ['urgent'] };
    board(progress(), { labelOptions });
    fireEvent.click(screen.getByRole('button', { name: 'Generate Social posts' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Write for/), { target: { value: 'per:ops' } });
    fireEvent.change(within(dialog).getByLabelText(/^Buyer stage/), { target: { value: 'problem_aware' } });
    fireEvent.change(within(dialog).getByLabelText(/^Tone/), { target: { value: 'urgent' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ personaId: 'per:ops', buyerStage: 'problem_aware', tone: 'urgent' });
    cleanup();
    // A failed read is said, and Generate still offers to start.
    board(progress(), { labelOptions: 'failed' });
    fireEvent.click(screen.getByRole('button', { name: 'Generate Social posts' }));
    expect(within(screen.getByRole('dialog')).getByText(/could not be loaded/)).toBeTruthy();
    expect(within(screen.getByRole('dialog')).queryByLabelText(/^Write for/)).toBeNull();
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

describe('ADR 1347 D9 — search articles on the Create step', () => {
  const ROWS = { max: 10, articles: [
    { briefRunId: 'brief-done', startedAt: '2026-12-01T10:00:00Z', briefStatus: 'completed' },
    { briefRunId: 'brief-run', startedAt: '2026-12-01T09:00:00Z', briefStatus: 'running' },
    { briefRunId: 'brief-drafted', startedAt: '2026-12-01T08:00:00Z', briefStatus: 'completed', draftRunId: 'draft-1', draftStatus: 'running' },
  ] };
  const route = (posted: unknown): void => {
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'POST' ? answer(201, posted) : answer(200, ROWS)));
  };
  const postsTo = (re: RegExp) => fetchMock.mock.calls.filter(([u, i]) => i?.method === 'POST' && re.test(String(u)));

  const openSection = (): void => { fireEvent.click(screen.getByRole('button', { name: 'Show' })); };

  it('nothing is read until the section is opened', async () => {
    route({});
    board(progress());
    expect(screen.queryByRole('button', { name: 'Write a search article' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    openSection();
    await screen.findAllByTestId('search-article');
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual([expect.stringMatching(/campaigns\/camp%201\/search-articles$/)]);
  });

  it('"Write a search article" asks first, then POSTs the person\'s topic', async () => {
    route({ briefRunId: 'brief-new', topic: 'Refill tips' });
    board(progress());
    openSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Write a search article' }));
    expect(postsTo(/search-articles$/)).toHaveLength(0);
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Topic/), { target: { value: 'Refill tips' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(postsTo(/campaigns\/camp%201\/search-articles$/)).toHaveLength(1));
    expect(JSON.parse(String(postsTo(/search-articles$/)[0]![1]!.body))).toEqual({ topic: 'Refill tips' });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Researching "Refill tips".'));
  });

  it('"Write the draft" only for a finished brief with no draft, and it POSTs that brief\'s draft route', async () => {
    route({ briefRunId: 'brief-done', draftRunId: 'draft-2' });
    board(progress());
    openSection();
    const rows = await screen.findAllByTestId('search-article');
    expect(rows).toHaveLength(3);
    expect(screen.getAllByRole('button', { name: 'Write the draft' })).toHaveLength(1);
    expect(within(rows[0]!).getByRole('button', { name: 'Write the draft' })).toBeTruthy();
    expect(within(rows[2]!).getByRole('link', { name: 'Draft' }).getAttribute('href')).toBe('/runs/draft-1');
    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Write the draft' }));
    await waitFor(() => expect(postsTo(/search-articles\/brief-done\/draft$/)).toHaveLength(1));
  });

  it('a full campaign offers no new article and says why', async () => {
    fetchMock.mockImplementation(async () => answer(200, { ...ROWS, max: 3 }));
    board(progress());
    openSection();
    await screen.findAllByTestId('search-article');
    expect((screen.getByRole('button', { name: 'Write a search article' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('This campaign has as many search articles as it can hold.')).toBeTruthy();
  });
});
