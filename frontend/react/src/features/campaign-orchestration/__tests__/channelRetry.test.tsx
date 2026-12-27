/**
 * unique-kill: frontend/react/src/features/campaign-orchestration/ChannelRetry.tsx — a retry sent without asking first, or a server refusal reported as a started run
 *
 * Campaign Studio AGT-03 — "Run again" on a channel whose run ended.
 *
 * The board and the button are real; the network is stubbed at `fetch`, so the
 * client's request and its reading of the server's refusals are under test too.
 *
 * Sabotages (each run, each red): the button on every channel reds 1; no
 * confirmation reds 2 to 5; a refusal reported as started reds 4 and 5; the page
 * not told reds 3 and 5; the wrong channel sent reds 3; the server's reason
 * ignored reds 4; an answer with no run accepted reds 4; one wording for both
 * kinds of end reds 2; a GET in place of the POST reds 3.
 * GEN-06 breaks (each run): the choice not sent reds 6; the choice kept when the
 * dialog is reopened reds 6; an option missing reds 6. A preselected difference
 * did NOT red: opening the dialog resets the choice, so that break has no effect.
 * GEN-04 breaks (each run, each red, case 7 unless said): the persona not sent; a
 * persona kept when the dialog is reopened; the choice shown with no personas; a
 * failed read not said; an id the list does not hold sent; the server's "not in
 * the brief" refusal given the general line; an answer with no list read as none.
 * ADR 1347 P2 (cases 9 and 10): breaks listed in the PR.
 * Not tested: the page re-reading progress after `onRetried` (the page's own test).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../../../i18n/index.js';
import { CreateBoard } from '../CampaignStepPanels.js';
import { listCampaignLabelOptions, type CampaignLabelOptions, type CampaignPersonaOption, type CampaignProgress } from '../progressClient.js';
import { toast } from '../../../ui/toast.js';

const fetchMock = vi.fn<typeof fetch>();
const onRetried = vi.fn();
const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function progress(ended: Array<{ channel: string; how: 'rejected' | 'stopped' }>): CampaignProgress {
  return {
    steps: [{ step: 'create', state: 'needs-you', channels: [
      { channel: 'email_sequence', state: 'awaiting-review', runId: 'run-old', at: '2026-12-01T10:00:00Z' },
      { channel: 'social_posts', state: 'awaiting-review', runId: 'run-social', at: '2026-12-01T10:00:00Z' },
    ] }],
    detail: { channelRuns: { status: 'ok', value: { ended } } },
  } as unknown as CampaignProgress;
}
/** The label options the page read: personas only (GEN-04 cases) or the full set (ADR 1347 D4). */
const opts = (personas: Array<Omit<CampaignPersonaOption, 'pains'> & { pains?: string[] }>, stages: string[] = [], tones: string[] = []): CampaignLabelOptions =>
  ({ personas: personas.map((x) => ({ pains: [], ...x })), stages, tones });
const board = (p: CampaignProgress, withCampaign = true, personas?: CampaignPersonaOption[] | Array<Omit<CampaignPersonaOption, 'pains'>> | CampaignLabelOptions | 'failed'): void => {
  const labelOptions = personas === undefined || personas === 'failed' ? personas : Array.isArray(personas) ? opts(personas) : personas;
  render(<MemoryRouter><CreateBoard progress={p} reviewPath="/review" {...(withCampaign ? { campaignId: 'camp 1', orgId: 'org-a', onRetried } : {})} {...(labelOptions ? { labelOptions } : {})} /></MemoryRouter>);
};

beforeEach(() => { fetchMock.mockReset(); onRetried.mockReset(); vi.stubGlobal('fetch', fetchMock); vi.spyOn(toast, 'success').mockImplementation(() => undefined as never); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const REJECTED = [{ channel: 'email_sequence', how: 'rejected' as const }];

describe('AGT-03 — run one ended channel again', () => {
  it('1. the button is on an ended channel only, and not at all without a campaign to act on', () => {
    board(progress(REJECTED));
    expect(screen.getAllByRole('button', { name: /again$/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Run Email sequence again' })).toBeTruthy();
    cleanup();
    board(progress([]));
    expect(screen.queryByRole('button', { name: /again$/ })).toBeNull();
    cleanup();
    board(progress(REJECTED), false);
    expect(screen.queryByRole('button', { name: /again$/ })).toBeNull();
  });

  it('2. it asks first, saying what a retry does, and cancelling sends nothing', () => {
    board(progress(REJECTED));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/The draft was rejected\. This starts a new run that drafts this channel again from the brief, using this workspace’s AI key\. The new draft waits for review as before/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    cleanup();
    board(progress([{ channel: 'email_sequence', how: 'stopped' }]));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    expect(within(screen.getByRole('dialog')).getByText(/The run stopped before its draft was approved\./)).toBeTruthy();
  });

  it('3. confirming posts to the one retry route for that channel, says it started, and has the page read progress again', async () => {
    fetchMock.mockResolvedValue(answer(201, { runId: 'run-new', campaignId: 'camp 1', channel: 'email_sequence', replaced: { runId: 'run-old', how: 'rejected' } }));
    board(progress(REJECTED));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/host\/openwop-app\/campaign-orchestration\/campaigns\/camp%201\/channels\/email_sequence\/retry$/);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({});
    expect(toast.success).toHaveBeenCalledWith('A new run of Email sequence has started.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('4. each refusal is said in words, nothing is reported as started, and the dialog stays open', async () => {
    const cases: Array<[number, unknown, RegExp]> = [
      [409, { message: 'x', details: { reason: 'not_retryable' } }, /no ended run to retry any more/],
      [409, { message: 'x', details: { reason: 'retry_in_progress' } }, /Someone is retrying this channel already\. No second run was started\./],
      [422, { message: 'x', details: { reason: 'campaign_closed' } }, /This campaign is closed/],
      [403, { message: 'Missing required scope: runs:create', details: { requiredScope: 'runs:create' } }, /You cannot start runs for this client\..*Nothing was started\./],
      [403, { message: 'not enabled' }, /You cannot start runs for this client\./],
      [502, { message: 'x', details: { reason: 'dispatch_failed' } }, /The run could not be started\. Nothing was changed\./],
      [201, { campaignId: 'camp 1' }, /The run could not be started\. Nothing was changed\./],
    ];
    for (const [status, body, words] of cases) {
      fetchMock.mockReset(); fetchMock.mockResolvedValue(answer(status, body));
      board(progress(REJECTED));
      fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start the run' }));
      expect(await within(screen.getByRole('dialog')).findByText(words), `${status} ${JSON.stringify(body)}`).toBeTruthy();
      expect(onRetried).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('6. GEN-06: the dialog offers the six named differences; none is sent by default, the chosen one is sent, and it resets when reopened', async () => {
    fetchMock.mockResolvedValue(answer(201, { runId: 'run-new', campaignId: 'camp 1', channel: 'email_sequence', replaced: { runId: 'run-old', how: 'rejected' } }));
    board(progress(REJECTED));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    const select = within(screen.getByRole('dialog')).getByLabelText(/How should the new draft differ\?/) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['', 'simplify', 'shorten', 'more-technical', 'add-urgency', 'add-proof', 'change-angle']);
    expect([...select.options].every((o) => o.text.length > 0 && !o.text.startsWith('retryRefine'))).toBe(true);
    expect(select.value).toBe('');
    fireEvent.change(select, { target: { value: 'add-proof' } });
    // Close and reopen: the choice does not carry into the next ask.
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    const again = within(screen.getByRole('dialog')).getByLabelText(/How should the new draft differ\?/) as HTMLSelectElement;
    expect(again.value).toBe('');
    fireEvent.change(again, { target: { value: 'simplify' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ refineOp: 'simplify' });
  });

  it('7. GEN-04: with personas, the dialog offers each by name and role; none is sent by default, the chosen one is sent, and it resets when reopened', async () => {
    const STARTED = { runId: 'run-new', campaignId: 'camp 1', channel: 'email_sequence', replaced: { runId: 'run-old', how: 'rejected' } };
    const PERSONAS = [{ id: 'per:cfo', name: 'Finance Lead', role: 'CFO' }, { id: 'per:ops', name: 'Ops Director', role: '' }];
    // No personas, or none given: no choice at all.
    board(progress(REJECTED));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    expect(within(screen.getByRole('dialog')).queryByLabelText(/^Write for/)).toBeNull();
    cleanup();
    board(progress(REJECTED), true, []);
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    expect(within(screen.getByRole('dialog')).queryByLabelText(/^Write for/)).toBeNull();
    expect(within(screen.getByRole('dialog')).queryByText(/could not be loaded/)).toBeNull();
    cleanup();
    // The read failed: said, and the retry still works for everyone.
    board(progress(REJECTED), true, 'failed');
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    expect(within(screen.getByRole('dialog')).getByText('The brief’s personas could not be loaded, so the new draft will be written for all of them.')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).queryByLabelText(/^Write for/)).toBeNull();
    cleanup();

    // A fresh answer per request: a Response body can be read only once.
    fetchMock.mockImplementation(async () => answer(201, STARTED));
    board(progress(REJECTED), true, PERSONAS);
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    const select = within(screen.getByRole('dialog')).getByLabelText(/^Write for/) as HTMLSelectElement;
    expect([...select.options].map((o) => [o.value, o.text])).toEqual([['', 'Everyone in the brief'], ['per:cfo', 'Finance Lead (CFO)'], ['per:ops', 'Ops Director']]);
    fireEvent.change(select, { target: { value: 'per:cfo' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    const again = within(screen.getByRole('dialog')).getByLabelText(/^Write for/) as HTMLSelectElement;
    expect(again.value).toBe('');
    // Default: nothing about a persona is sent.
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({});
    cleanup();
    board(progress(REJECTED), true, PERSONAS);
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText(/^Write for/), { target: { value: 'per:ops' } });
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText(/How should the new draft differ\?/), { target: { value: 'shorten' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({ refineOp: 'shorten', personaId: 'per:ops' });
    cleanup();
    // The persona left the brief meanwhile: the server's refusal is said in its own words.
    fetchMock.mockReset(); fetchMock.mockResolvedValue(answer(422, { message: 'x', details: { reason: 'persona_not_in_brief' } }));
    board(progress(REJECTED), true, PERSONAS);
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText(/^Write for/), { target: { value: 'per:cfo' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start the run' }));
    expect(await within(screen.getByRole('dialog')).findByText(/That persona is no longer in this campaign’s brief\. Nothing was started\./)).toBeTruthy();
  });

  it('8. GEN-04: the options read keeps well-formed rows, and an answer with no persona list is a failure, not "none"', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, { personas: [{ id: 'per:a', name: 'A', role: 'R', pains: ['cost', 7, ''] }, { id: '', name: 'no id' }, { id: 'per:b', name: 'B' }, null], stages: ['unaware', 3], tones: 'urgent' }));
    expect(await listCampaignLabelOptions('camp 1')).toEqual({
      personas: [{ id: 'per:a', name: 'A', role: 'R', pains: ['cost'] }, { id: 'per:b', name: 'B', role: '', pains: [] }],
      stages: ['unaware'], tones: [],
    });
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/campaign-orchestration\/campaigns\/camp%201\/personas$/);
    fetchMock.mockResolvedValueOnce(answer(200, {}));
    await expect(listCampaignLabelOptions('camp 1')).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(answer(404, {}));
    await expect(listCampaignLabelOptions('camp 1')).rejects.toThrow();
  });

  it('9. ADR 1347 D4: stage, pain and tone come from the server\'s lists; a pain follows the chosen persona; only chosen ones are sent', async () => {
    const STARTED = { runId: 'run-new', campaignId: 'camp 1', channel: 'email_sequence', replaced: { runId: 'run-old', how: 'rejected' } };
    fetchMock.mockImplementation(async () => answer(201, STARTED));
    const OPTIONS = opts([{ id: 'per:cfo', name: 'Finance Lead', role: 'CFO', pains: ['cost'] }, { id: 'per:ops', name: 'Ops', role: '', pains: ['slow picking', 'cost'] }],
      ['unaware', 'problem_aware'], ['friendly', 'urgent']);
    // Personas with no stages or tones: no stage or tone choice.
    board(progress(REJECTED), true, opts([{ id: 'per:cfo', name: 'Finance Lead', role: 'CFO' }]));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    for (const l of [/^Buyer stage/, /^Pain point/, /^Tone/]) expect(within(screen.getByRole('dialog')).queryByLabelText(l)).toBeNull();
    cleanup();

    board(progress(REJECTED), true, OPTIONS);
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    const dlg = (): HTMLElement => screen.getByRole('dialog');
    const sel = (l: RegExp): HTMLSelectElement => within(dlg()).getByLabelText(l) as HTMLSelectElement;
    expect([...sel(/^Buyer stage/).options].map((o) => [o.value, o.text])).toEqual([['', 'As the brief says'], ['unaware', 'Not yet aware of the problem'], ['problem_aware', 'Aware of the problem']]);
    expect([...sel(/^Tone/).options].map((o) => o.value)).toEqual(['', 'friendly', 'urgent']);
    // No persona: every persona's pains, once each.
    expect([...sel(/^Pain point/).options].map((o) => o.value)).toEqual(['', 'cost', 'slow picking']);
    fireEvent.change(sel(/^Pain point/), { target: { value: 'slow picking' } });
    // Choosing a persona whose pains do not include it clears it.
    fireEvent.change(sel(/^Write for/), { target: { value: 'per:cfo' } });
    expect([...sel(/^Pain point/).options].map((o) => o.value)).toEqual(['', 'cost']);
    expect(sel(/^Pain point/).value).toBe('');
    // And it stays cleared: switching back does not bring the old pain back unseen.
    fireEvent.change(sel(/^Write for/), { target: { value: 'per:ops' } });
    expect(sel(/^Pain point/).value).toBe('');
    fireEvent.change(sel(/^Write for/), { target: { value: 'per:cfo' } });
    // Nothing chosen past the persona: only the persona is sent.
    fireEvent.click(within(dlg()).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ personaId: 'per:cfo' });
    cleanup();

    board(progress(REJECTED), true, OPTIONS);
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    fireEvent.change(sel(/^Write for/), { target: { value: 'per:ops' } });
    fireEvent.change(sel(/^Buyer stage/), { target: { value: 'problem_aware' } });
    fireEvent.change(sel(/^Pain point/), { target: { value: 'slow picking' } });
    fireEvent.change(sel(/^Tone/), { target: { value: 'urgent' } });
    fireEvent.click(within(dlg()).getByRole('button', { name: 'Cancel' }));
    // Reopened: every choice is back to the brief's.
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    expect([sel(/^Write for/).value, sel(/^Buyer stage/).value, sel(/^Pain point/).value, sel(/^Tone/).value]).toEqual(['', '', '', '']);
    fireEvent.change(sel(/^Write for/), { target: { value: 'per:ops' } });
    fireEvent.change(sel(/^Buyer stage/), { target: { value: 'problem_aware' } });
    fireEvent.change(sel(/^Pain point/), { target: { value: 'slow picking' } });
    fireEvent.change(sel(/^Tone/), { target: { value: 'urgent' } });
    fireEvent.click(within(dlg()).getByRole('button', { name: 'Start the run' }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({ personaId: 'per:ops', buyerStage: 'problem_aware', pain: 'slow picking', tone: 'urgent' });
    cleanup();

    // A label the brief no longer offers: said in words, nothing started.
    fetchMock.mockReset(); fetchMock.mockResolvedValue(answer(422, { message: 'x', details: { reason: 'tone_unknown' } }));
    board(progress(REJECTED), true, OPTIONS);
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    fireEvent.change(sel(/^Tone/), { target: { value: 'friendly' } });
    fireEvent.click(within(dlg()).getByRole('button', { name: 'Start the run' }));
    expect(await within(dlg()).findByText(/That choice is no longer one the brief offers\. Nothing was started\./)).toBeTruthy();
    expect(onRetried).toHaveBeenCalledTimes(2);
  });

  it('10. ADR 1347 D10: an ended run\'s items offer "More like this", which sends the item\'s path only; a rejection carries the draft\'s labels', async () => {
    const LABELS = { personaId: 'per:ops', tone: 'urgent' };
    const CHECKS = { checks: { status: 'ok', channel: 'email_sequence', runId: 'run-old', contentMissing: false, checks: [], labels: LABELS,
      items: [{ path: 'emails[0]', text: 'First email' }, { path: 'emails[1]', text: 'Second email' }, { path: 'emails[2]', text: 'Gone email', leftOut: { reasonCode: 'off_brand' } }] } };
    const STARTED = { runId: 'run-new', campaignId: 'camp 1', channel: 'email_sequence', replaced: { runId: 'run-old', how: 'rejected' } };
    const posts: Array<[string, unknown]> = [];
    fetchMock.mockImplementation(async (url, init) => {
      const u = String(url);
      if (init?.method === 'POST') posts.push([u, JSON.parse(String(init.body))]);
      if (u.endsWith('/checks')) return answer(200, CHECKS);
      if (u.endsWith('/retry')) return answer(201, STARTED);
      if (u.endsWith('/hooks/verdicts')) return answer(200, { results: [{ ok: true, status: 'rejected' }] });
      return answer(404, {});
    });
    board(progress(REJECTED));
    // The run that is still waiting (social posts) offers no "More like this".
    fireEvent.click(screen.getByRole('button', { name: 'Checks for Social posts' }));
    await screen.findAllByTestId('item-review');
    expect(screen.queryByRole('button', { name: /^Write a new draft like: / })).toBeNull();
    cleanup(); posts.length = 0;

    board(progress(REJECTED));
    fireEvent.click(screen.getByRole('button', { name: 'Checks for Email sequence' }));
    await screen.findByTestId('item-review');
    // Each item not rejected offers it; the rejected one does not.
    expect(screen.getAllByRole('button', { name: /^Write a new draft like: / })).toHaveLength(2);
    expect(within(screen.getByTestId('item-emails[2]')).queryByRole('button', { name: /More like this|^Write a new draft like: / })).toBeNull();
    fireEvent.click(within(screen.getByTestId('item-emails[1]')).getByRole('button', { name: /^Write a new draft like: / }));
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(posts).toEqual([[expect.stringMatching(/\/campaigns\/camp%201\/channels\/email_sequence\/retry$/), { refineOp: 'more-like-this', itemPath: 'emails[1]' }]]);
    expect(toast.success).toHaveBeenCalledWith('A new run of Email sequence has started.');

    // A rejection sends the draft's labels with the verdict.
    posts.length = 0;
    fireEvent.click(within(screen.getByTestId('item-emails[0]')).getByRole('checkbox'));
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: 'too_similar' } });
    fireEvent.click(screen.getByRole('button', { name: /^Reject 1/ }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]![1]).toEqual({ items: [{ text: 'First email', format: 'email_sequence', verdict: 'reject', reasonCode: 'too_similar', labels: LABELS }] });

    // A refusal is said in words and nothing is reported as started.
    fetchMock.mockImplementation(async (url) => (String(url).endsWith('/retry') ? answer(422, { message: 'x', details: { reason: 'item_rejected' } }) : answer(200, CHECKS)));
    fireEvent.click(within(screen.getByTestId('item-emails[1]')).getByRole('button', { name: /^Write a new draft like: / }));
    expect(await screen.findByText('That item was rejected, so it is not one to write more of. Nothing was started.')).toBeTruthy();
    expect(onRetried).toHaveBeenCalledTimes(1);
  });

  it('5. a network failure is a failure in words, and a second try can succeed', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    fetchMock.mockResolvedValueOnce(answer(201, { runId: 'run-new', campaignId: 'camp 1', channel: 'email_sequence', replaced: { runId: 'run-old', how: 'rejected' } }));
    board(progress(REJECTED));
    fireEvent.click(screen.getByRole('button', { name: 'Run Email sequence again' }));
    const start = (): void => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Start the run' })); };
    start();
    expect(await within(screen.getByRole('dialog')).findByText(/The run could not be started\. Nothing was changed\. Try again\./)).toBeTruthy();
    start();
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
