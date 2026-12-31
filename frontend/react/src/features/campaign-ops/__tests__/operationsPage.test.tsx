/**
 * ADR 0926 P0 — the Operations inbox.
 *
 *   - a preview client carries the "nothing is written" banner; a live one does not;
 *   - the mode switch shows only for an agency admin;
 *   - a duplicate submit offers "send anyway" and re-sends with the reason;
 *   - a change set in review approves with the change set's hash in the body, and
 *     a 403 / 409 shows the server's own words;
 *   - the change is shown before → after, with step reasons in plain words;
 *   - a failed clients read is said, never shown as "no clients";
 *   - ADR 0924 D5: under client approval the in-review card sends links instead of
 *     approving; the approvers panel shows only while the portal is on;
 *   - ADR 0962 D7: the outside-agents level is staged behind Apply, saves once, is
 *     dropped on a client switch, and is never shown to a non-admin;
 *   - ADR 0943 P4: the Team view is not loaded until its tab is opened;
 *   - ADR 0926 (identity refresh, 5e4ed736c): a workspace change clears the old
 *     workspace's data at once, and no late answer for the old workspace (its
 *     clients, its org lists, a pending submit's "Sent.") paints the new one, even
 *     when the org ids match. A not-enabled answer recovers on the auth signal and
 *     on Try again.
 *
 * Sabotage-witnessed (wave 55/56 probes, each red here): the mode switch shown
 * to non-admins; the banner shown for a live client; a failed read rendered as
 * no clients; the duplicate flag or the override reason dropped; the change
 * set's id approved instead of its hash; the server's words replaced by our
 * fallback on a 403 or on a 409; unknown step reasons not mapped; splitChange's
 * prefix scan disabled, or its suffix scan allowed to overlap the prefix.
 * Wave 111 adds: each Outside-agents change saving at once, Apply's value, the
 * ClientBar remount key, the admin check on the agents control; the default view,
 * and an eagerly mounted Team panel; the portal flag; the client-policy switch to
 * Send to client; the auth listener's reload and its `setClients(null)`; the
 * load's identity-generation check; clientStatus's generation check; Try again.
 * A late old-workspace clients answer is held by TWO checks (the effect's
 * `cancelled` flag and the identity generation); the probes break both at once.
 *
 * ADR 1278 (PLT-01) — the client Setup section: the five areas in order with the next
 * step marked; findings in words (an unknown code still says "needs attention");
 * Fix opens the owning page with this client as the shell org; Check now replaces
 * the list with the live answer and says why when it cannot run (30 s spacing, no
 * edit access, a failure); a failed read is said with a retry; a feature that is
 * off says so and is not counted; it is mounted on the page for the chosen client.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render as rtlRender, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';

// The page keeps its view in `?view=` (ADR 0943 P4), so it renders inside a router.
const render = (ui: ReactElement) => rtlRender(<MemoryRouter>{ui}</MemoryRouter>);

type Client = typeof import('../campaignOpsClient.js');
const h = vi.hoisted(() => ({
  listClients: vi.fn<Client['listClients']>(), updateClient: vi.fn<Client['updateClient']>(),
  listAssets: vi.fn<Client['listAssets']>(), listRequests: vi.fn<Client['listRequests']>(),
  submitRequest: vi.fn<Client['submitRequest']>(), answerQuestions: vi.fn<Client['answerQuestions']>(),
  reviseRequest: vi.fn<Client['reviseRequest']>(), listChangeSets: vi.fn<Client['listChangeSets']>(),
  getChangeSetDiff: vi.fn<Client['getChangeSetDiff']>(), requestApproval: vi.fn<Client['requestApproval']>(),
  listJobs: vi.fn<Client['listJobs']>(), approveChangeSet: vi.fn<Client['approveChangeSet']>(),
  rejectChangeSet: vi.fn<Client['rejectChangeSet']>(),
  getTeam: vi.fn<Client['getTeam']>(),
  listApprovers: vi.fn<Client['listApprovers']>(), addApprover: vi.fn<Client['addApprover']>(),
  removeApprover: vi.fn<Client['removeApprover']>(), sendApprovalLinks: vi.fn<Client['sendApprovalLinks']>(),
  getClientSetup: vi.fn<Client['getClientSetup']>(), checkClientSetup: vi.fn<Client['checkClientSetup']>(),
}));
const shell = vi.hoisted(() => ({ setShellOrgId: vi.fn() }));
vi.mock('../../../ui/shellOrg.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...shell }));
vi.mock('../campaignOpsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...h }));
vi.mock('../ClientReportsSection.js', () => ({ ClientReportsSection: () => null })); // own tests: clientReportsSection.test.tsx
vi.mock('../ClientIntakeSection.js', () => ({ ClientIntakeSection: () => null })); // own tests: clientIntakeSection.test.tsx
vi.mock('../ClientCollabAuditSection.js', () => ({ ClientCollabAuditSection: () => null })); // own tests: clientCollabAuditSection.test.tsx
vi.mock('../ClientCollaboratorsPanel.js', () => ({ ClientCollaboratorsPanel: () => null })); // own tests: clientCollaboratorsPanel.test.tsx
// ADR 0944 — the Client memory panel has its own test (clientMemoryPanel.test.tsx).
vi.mock('../ClientMemoryPanel.js', () => ({ ClientMemoryPanel: () => null }));

import { OperationsPage, stepReasonKey } from '../OperationsPage.js';
import { fireAuthChanged } from '../../../client/config.js';
import { splitChange } from '../ChangeDiff.js';
import { reviewDueIso, reviewDueProblem } from '../ReviewDue.js';
import { CampaignOpsError, type ChangeRequest, type ChangeSet, type ClientAccount, type ClientSetup } from '../campaignOpsClient.js';
import { ClientSetupSection } from '../ClientSetupSection.js';
import { Routes, Route, useLocation } from 'react-router-dom';

const SETUP_NONE: ClientSetup = {
  orgId: 'o1', done: 1, total: 5, next: 'domain', checkedAt: '2026-12-21T10:00:00.000Z', live: false,
  items: [
    { area: 'domain', status: 'missing', codes: ['no_domain'], fixPath: '/domains' },
    { area: 'brand', status: 'warn', codes: ['no_voice'], facts: { brand: 'Acme' }, fixPath: '/brand' },
    { area: 'tracking', status: 'ok', facts: { lastPageviewAt: '2026-12-20T09:00:00.000Z' }, fixPath: '/analytics' },
    { area: 'sender', status: 'warn', codes: ['no_postal_address', 'brand_new_code'], facts: { sender: 'hello@acme.example' }, fixPath: '/email' },
    { area: 'integrations', status: 'missing', codes: ['no_active_connection', 'attention:meta-ads'], facts: { connections: 1, active: 0, probeSkipped: 1 }, fixPath: '/connections' },
  ],
};

const client = (mode: 'preview' | 'live'): ClientAccount => ({ tenantId: 't', orgId: 'o1', displayName: 'Acme', status: 'active', mode, approvalPolicy: 'agency', createdAt: '', updatedAt: '' });
const cs: ChangeSet = { changeSetId: 'cs1', requestId: 'r1', requestVersion: 1, entries: [], hash: 'h-123', status: 'in_review', createdAt: '' };
const request = (status: ChangeRequest['status']): ChangeRequest => ({
  requestId: 'r1', orgId: 'o1', version: 1, text: 'New headline', assetIds: ['a1'], answers: [], status,
  createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
});

beforeEach(() => {
  for (const f of Object.values(h)) f.mockReset();
  h.listClients.mockResolvedValue({ clients: [client('preview')], agencyAdmin: false });
  h.listAssets.mockResolvedValue([{ assetId: 'a1', orgId: 'o1', destination: 'openwop.cms.page', locator: { pageId: 'p' }, label: 'Home page', editableFields: [] }]);
  h.listRequests.mockResolvedValue([]);
  h.listChangeSets.mockResolvedValue([]);
  h.listJobs.mockResolvedValue([]);
  h.getClientSetup.mockResolvedValue(SETUP_NONE);
  shell.setShellOrgId.mockReset();
  h.listApprovers.mockResolvedValue({ approvers: [], portalEnabled: false });
});
afterEach(cleanup);

describe('OperationsPage', () => {
  it('shows the preview banner for a preview client and hides the mode switch from non-admins', async () => {
    render(<OperationsPage />);
    expect(await screen.findByText('Preview: nothing is written.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Switch to live' })).toBeNull();
  });

  it('a live client has no banner; an admin sees the switch', async () => {
    h.listClients.mockResolvedValue({ clients: [client('live')], agencyAdmin: true });
    render(<OperationsPage />);
    expect(await screen.findByRole('button', { name: 'Switch back to preview' })).toBeTruthy();
    expect(screen.queryByText('Preview: nothing is written.')).toBeNull();
  });

  it('ADR 0962 D7: an admin picks what outside agents may do; nothing saves until Apply, and Apply saves once', async () => {
    h.listClients.mockResolvedValue({ clients: [client('live')], agencyAdmin: true });
    h.updateClient.mockResolvedValue({ ...client('live'), externalAgents: 'read' });
    render(<OperationsPage />);
    const select = await screen.findByLabelText('Outside AI agents');
    expect((select as HTMLSelectElement).value).toBe('off');
    // Arrowing through the options changes the value; it must not save.
    fireEvent.change(select, { target: { value: 'request' } });
    fireEvent.change(select, { target: { value: 'read' } });
    expect(h.updateClient).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(h.updateClient).toHaveBeenCalledTimes(1));
    expect(h.updateClient).toHaveBeenCalledWith('o1', { externalAgents: 'read' });
  });

  it('a staged outside-agent permission never follows a switch to another client', async () => {
    h.listClients.mockResolvedValue({ clients: [client('live'), { ...client('live'), orgId: 'o2', displayName: 'Beta', externalAgents: 'read' }], agencyAdmin: true });
    render(<OperationsPage />);
    fireEvent.change(await screen.findByLabelText('Outside AI agents'), { target: { value: 'request' } });
    expect(screen.getByRole('button', { name: 'Apply' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Client'), { target: { value: 'o2' } });
    await waitFor(() => expect((screen.getByLabelText('Outside AI agents') as HTMLSelectElement).value).toBe('read'));
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
    expect(h.updateClient).not.toHaveBeenCalled();
  });

  it('a non-admin does not see the outside-agents control', async () => {
    render(<OperationsPage />);
    await screen.findByText('Home page');
    expect(screen.queryByLabelText('Outside AI agents')).toBeNull();
  });

  it('the Team tab loads the client team on demand (ADR 0943 P4)', async () => {
    h.getTeam.mockResolvedValue({ canEdit: false, evals: { available: true }, members: [] });
    render(<OperationsPage />);
    // Settle the Requests view first (an empty check right after render ran
    // before the page had loaded anything, so it could not fail). Then load the
    // Team chunk and drain, so a Team panel mounted early would have asked.
    await screen.findByLabelText('Home page');
    await act(async () => { await import('../TeamPanel.js'); await new Promise((r) => setTimeout(r, 0)); });
    expect(h.getTeam).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'Team' }));
    expect(await screen.findByText('Campaign team for Acme')).toBeTruthy();
    expect(h.getTeam).toHaveBeenCalledWith('o1');
  });

  it('a failed clients read is said, not shown as no clients', async () => {
    h.listClients.mockRejectedValue(new CampaignOpsError('boom', 500));
    render(<OperationsPage />);
    expect(await screen.findByText("Couldn't load your clients")).toBeTruthy();
    expect(screen.queryByText('No clients yet')).toBeNull();
  });

  it('a duplicate submit offers send anyway, which re-sends with the reason', async () => {
    h.submitRequest.mockResolvedValueOnce({ request: request('duplicate'), duplicate: true }).mockResolvedValueOnce({ request: request('interpreting'), duplicate: false });
    render(<OperationsPage />);
    await screen.findByLabelText('Home page');
    fireEvent.change(screen.getByLabelText('Describe the change'), { target: { value: 'New headline' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await screen.findAllByText('This looks like a request you already made');
    // The first submit carried no override.
    expect(h.submitRequest.mock.calls[0]).toEqual(['o1', { text: 'New headline', assetIds: ['a1'] }]);
    fireEvent.change(screen.getByLabelText('Why send it again?'), { target: { value: 'client asked twice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    await waitFor(() => expect(h.submitRequest).toHaveBeenLastCalledWith('o1', { text: 'New headline', assetIds: ['a1'], overrideDuplicate: { reason: 'client asked twice' } }));
    expect(h.submitRequest).toHaveBeenCalledTimes(2);
  });

  it('approves a change in review with its hash and shows the diff; a 403 shows the server words', async () => {
    // The server's words DIFFER from our fallbacks (forbiddenSelfApproval /
    // conflictReload), so showing a fallback instead is red.
    const FORBIDDEN = 'Approver must be someone other than the requester (server).';
    const CONFLICT = 'The page changed since this was prepared (server).';
    h.listChangeSets.mockResolvedValue([cs]);
    h.getChangeSetDiff.mockResolvedValue({ changeSet: cs, diff: [{ assetId: 'a1', label: 'Home page', fields: [{ field: 'hero.title', before: 'Spring sale', after: 'Summer sale' }] }] });
    h.requestApproval.mockResolvedValue({ changeSet: cs, approvalId: 'ap1' });
    h.approveChangeSet.mockRejectedValueOnce(new CampaignOpsError(FORBIDDEN, 403, 'separation-of-duties'))
      .mockRejectedValueOnce(new CampaignOpsError(CONFLICT, 409));
    render(<OperationsPage />);
    const review = await screen.findByRole('region', { name: /Waiting for review/ });
    await within(review).findByText('Field: hero.title');
    expect(review.querySelector('del')?.textContent).toBe('pring'); // the removed span
    expect(review.querySelector('ins')?.textContent).toBe('ummer'); // the added span
    fireEvent.click(within(review).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(h.approveChangeSet).toHaveBeenCalledWith('ap1', 'h-123'));
    await within(review).findAllByText(FORBIDDEN);
    expect(within(review).queryByText('You asked for this change, so someone else has to approve it.')).toBeNull();
    // The 409 half: the server's words, not the generic reload copy.
    const reviewAgain = await screen.findByRole('region', { name: /Waiting for review/ });
    await waitFor(() => expect((within(reviewAgain).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(reviewAgain).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(h.approveChangeSet).toHaveBeenCalledTimes(2));
    await within(reviewAgain).findAllByText(CONFLICT);
    expect(within(reviewAgain).queryByText('This change moved on since you opened it. The list has been refreshed.')).toBeNull();
  });

  describe('GOV-05: a due time on one review', () => {
    const proposed: ChangeSet = { ...cs, status: 'proposed' };
    const pad = (n: number): string => String(n).padStart(2, '0');
    /** A `datetime-local` value (local wall time, no zone) this many ms from now. */
    const localIn = (ms: number): string => { const d = new Date(Date.now() + ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
    const HOUR = 3_600_000;
    const sendButton = async () => screen.findByRole('button', { name: 'Send for review' });

    it('sends the chosen time as an instant; with no time, sends none', async () => {
      h.listChangeSets.mockResolvedValue([proposed]);
      h.getChangeSetDiff.mockResolvedValue({ changeSet: proposed, diff: [] });
      h.requestApproval.mockResolvedValue({ changeSet: proposed, approvalId: 'ap1' });
      render(<OperationsPage />);
      fireEvent.click(await sendButton());
      await waitFor(() => expect(h.requestApproval).toHaveBeenLastCalledWith('o1', 'cs1', {}));
      const local = localIn(26 * HOUR);
      await waitFor(async () => expect(((await sendButton()) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.change(screen.getByLabelText('Review due (optional)'), { target: { value: local } });
      fireEvent.click(await sendButton());
      await waitFor(() => expect(h.requestApproval).toHaveBeenLastCalledWith('o1', 'cs1', { dueAt: new Date(local).toISOString() }));
      expect(h.requestApproval).toHaveBeenCalledTimes(2);
    });

    it('a time under an hour away, or past 13 days, is refused in words and nothing is sent', async () => {
      h.listChangeSets.mockResolvedValue([proposed]);
      h.getChangeSetDiff.mockResolvedValue({ changeSet: proposed, diff: [] });
      render(<OperationsPage />);
      const field = await screen.findByLabelText('Review due (optional)');
      fireEvent.change(field, { target: { value: localIn(20 * 60_000) } });
      fireEvent.click(await sendButton());
      expect(await screen.findByText('Choose a time at least one hour from now.')).toBeTruthy();
      fireEvent.change(field, { target: { value: localIn(14 * 24 * HOUR) } });
      // Editing the value clears the old refusal before the next press.
      expect(screen.queryByText('Choose a time at least one hour from now.')).toBeNull();
      fireEvent.click(await sendButton());
      expect(await screen.findByText('Choose a time within 13 days. A review closes after 14.')).toBeTruthy();
      expect(h.requestApproval).not.toHaveBeenCalled();
    });

    it('a change in review shows its due time, marked overdue only once it has passed', async () => {
      const soon = new Date(Date.now() + 5 * HOUR).toISOString();
      h.listChangeSets.mockResolvedValue([{ ...cs, reviewDueAt: soon }]);
      h.getChangeSetDiff.mockResolvedValue({ changeSet: cs, diff: [] });
      const first = render(<OperationsPage />);
      const line = await screen.findByTestId('review-due');
      expect(line.textContent).toMatch(/^Review due /);
      expect(within(line).queryByText('Overdue')).toBeNull();
      // No due field on a change already in review: the time is fixed as review opens.
      expect(screen.queryByLabelText('Review due (optional)')).toBeNull();
      first.unmount();
      h.listChangeSets.mockResolvedValue([{ ...cs, reviewDueAt: new Date(Date.now() - HOUR).toISOString() }]);
      render(<OperationsPage />);
      expect(within(await screen.findByTestId('review-due')).getByText('Overdue')).toBeTruthy();
    });

    it('a change in review with no due time shows no due line', async () => {
      h.listChangeSets.mockResolvedValue([cs]);
      h.getChangeSetDiff.mockResolvedValue({ changeSet: cs, diff: [] });
      render(<OperationsPage />);
      await screen.findByRole('region', { name: /Waiting for review/ });
      expect(screen.queryByTestId('review-due')).toBeNull();
    });

    it('reviewDueProblem holds the server’s bounds; reviewDueIso reads local time', () => {
      const now = Date.parse('2026-12-18T12:00:00.000Z');
      const at = (ms: number): string => { const d = new Date(now + ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
      expect(reviewDueProblem('', now)).toBeNull();
      expect(reviewDueProblem('not a date', now)).toBe('invalid');
      expect(reviewDueProblem(at(59 * 60_000), now)).toBe('tooSoon');
      expect(reviewDueProblem(at(HOUR), now)).toBeNull();
      expect(reviewDueProblem(at(13 * 24 * HOUR), now)).toBeNull();
      expect(reviewDueProblem(at(13 * 24 * HOUR + 60_000), now)).toBe('tooLate');
      expect(reviewDueIso(at(HOUR))).toBe(new Date(now + HOUR).toISOString());
      expect(reviewDueIso('  ')).toBeNull();
    });
  });

  it('a job needing attention lists each page with its reason in plain words', async () => {
    h.listJobs.mockResolvedValue([{ jobId: 'j1', changeSetId: 'cs1', approvalId: 'ap1', status: 'needs_attention', steps: [{ assetId: 'a1', label: 'Home page', state: 'conflicted', reason: 'newer_human_edit', attempts: 1 }] }]);
    render(<OperationsPage />);
    const col = await screen.findByRole('region', { name: /Needs attention/ });
    expect(await within(col).findByText('Someone edited this after it was prepared')).toBeTruthy();
  });
});

describe('helpers', () => {
  it('splitChange isolates the changed span', () => {
    expect(splitChange('Spring sale now', 'Summer sale now')).toEqual({ prefix: 'S', removed: 'pring', added: 'ummer', suffix: ' sale now' });
    expect(splitChange('', 'New')).toEqual({ prefix: '', removed: '', added: 'New', suffix: '' });
    // Overlap: the prefix scan claims both 'a's (start=2), so the suffix scan
    // may claim nothing (end < max - start = 0). Worked by hand, not computed.
    expect(splitChange('aa', 'aaa')).toEqual({ prefix: 'aa', removed: '', added: 'a', suffix: '' });
    // start=3 ('abc'), max=3 → end bound 0: the tail 'abc' is removed, not shared.
    expect(splitChange('abcabc', 'abc')).toEqual({ prefix: 'abc', removed: 'abc', added: '', suffix: '' });
  });
  it('stepReasonKey maps unknown reasons to a plain fallback', () => {
    expect(stepReasonKey('preview_only')).toBe('reason_preview_only');
    expect(['too_long', 'too_many'].map(stepReasonKey)).toEqual(['reason_too_long', 'reason_too_many']);
    expect(stepReasonKey('creative_blocked')).toBe('reason_creative_blocked'); // ADR 0945 D5
    expect(stepReasonKey('weird_code')).toBe('reason_other');
    expect(stepReasonKey(undefined)).toBeNull();
  });

  describe('ADR 0924 D5 — client approval', () => {
    it('hides the approvers panel while the portal is off', async () => {
      h.listClients.mockResolvedValue({ clients: [client('live')], agencyAdmin: true });
      render(<OperationsPage />);
      await screen.findByRole('button', { name: 'Switch back to preview' });
      await waitFor(() => expect(h.listApprovers).toHaveBeenCalledWith('o1'));
      // The off state renders nothing, so settle the approvers read itself first.
      await act(async () => { await h.listApprovers.mock.results[0]?.value; });
      expect(screen.queryByText('Client approvers')).toBeNull();
    });

    it('an admin adds an approver when the portal is on', async () => {
      h.listClients.mockResolvedValue({ clients: [client('live')], agencyAdmin: true });
      h.listApprovers.mockResolvedValue({ approvers: [], portalEnabled: true });
      h.addApprover.mockResolvedValue({ approverId: 'ap', orgId: 'o1', email: 'ann@client.test', displayName: 'Ann', status: 'active', createdAt: '' });
      render(<OperationsPage />);
      expect(await screen.findByText('Client approvers')).toBeTruthy();
      fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Ann' } });
      fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'ann@client.test' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add approver' }));
      await waitFor(() => expect(h.addApprover).toHaveBeenCalledWith('o1', { displayName: 'Ann', email: 'ann@client.test' }));
    });

    it('under client approval an in-review change is sent to the client, never approved by the agency', async () => {
      h.listClients.mockResolvedValue({ clients: [{ ...client('live'), approvalPolicy: 'client' }], agencyAdmin: false });
      h.listChangeSets.mockResolvedValue([cs]);
      h.getChangeSetDiff.mockResolvedValue({ changeSet: cs, diff: [] });
      h.sendApprovalLinks.mockResolvedValue([{ approverId: 'ap', displayName: 'Ann', email: 'ann@client.test', url: 'https://app.test/shared/abc' }]);
      render(<OperationsPage />);
      const review = await screen.findByRole('region', { name: /Waiting for review/ });
      const sendBtn = await within(review).findByRole('button', { name: 'Send to client' });
      expect(within(review).queryByRole('button', { name: 'Approve' })).toBeNull();
      fireEvent.click(sendBtn);
      await waitFor(() => expect(h.sendApprovalLinks).toHaveBeenCalledWith('o1', 'cs1'));
      expect(((await within(review).findByLabelText('Link for Ann')) as HTMLInputElement).value).toBe('https://app.test/shared/abc');
      expect(h.approveChangeSet).not.toHaveBeenCalled();
    });
  });
});

// Identity refresh regressions: actual inbox, controlled client/org transport timing.
describe('Operations identity refresh', () => {
  it('recovers a first hydrated-scope refusal after the authenticated workspace signal', async () => {
    h.listClients.mockRejectedValueOnce(new CampaignOpsError('Campaign operations is not enabled for this tenant.', 404)).mockResolvedValueOnce({ clients: [], agencyAdmin: false });
    render(<OperationsPage />);
    await screen.findByText('Operations is not enabled');
    act(() => fireAuthChanged());
    expect(await screen.findByText('No clients yet')).toBeTruthy();
    expect(screen.queryByText('Operations is not enabled')).toBeNull();
  });

  it.each(['success', 'refusal'] as const)('ignores a late previous-workspace client %s after the current workspace succeeds', async (kind) => {
    let finish: (() => void) | undefined;
    h.listClients.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = () => kind === 'success' ? resolve({ clients: [client('live')], agencyAdmin: true }) : reject(new CampaignOpsError('Campaign operations is not enabled for this tenant.', 404)); }))
      .mockResolvedValueOnce({ clients: [], agencyAdmin: false });
    render(<OperationsPage />);
    await waitFor(() => expect(h.listClients).toHaveBeenCalledTimes(1));
    act(() => fireAuthChanged());
    await screen.findByText('No clients yet');
    if (!finish) throw new Error('Old workspace client read did not start');
    await act(async () => finish?.());
    expect(screen.getByText('No clients yet')).toBeTruthy();
    expect(screen.queryByText('Operations is not enabled')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Switch back to preview' })).toBeNull();
  });

  it('clears visible previous-workspace client data while the next workspace is loading', async () => {
    h.listClients.mockResolvedValueOnce({ clients: [client('preview')], agencyAdmin: false }).mockImplementationOnce(() => new Promise(() => {}));
    render(<OperationsPage />);
    await screen.findByText('Home page');
    act(() => fireAuthChanged());
    expect(screen.queryByText('Home page')).toBeNull();
    expect(screen.queryByLabelText('Client')).toBeNull();
    expect(screen.queryByText('Preview: nothing is written.')).toBeNull();
  });

  it('does not repopulate current data with a late old-workspace org read even when org IDs match', async () => {
    let finish: ((rows: ChangeRequest[]) => void) | undefined;
    h.listRequests.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce([]);
    h.listClients.mockResolvedValueOnce({ clients: [client('preview')], agencyAdmin: false }).mockResolvedValueOnce({ clients: [{ ...client('preview'), tenantId: 'next', displayName: 'New workspace client' }], agencyAdmin: false });
    render(<OperationsPage />);
    await waitFor(() => expect(h.listRequests).toHaveBeenCalledTimes(1));
    act(() => fireAuthChanged());
    await screen.findByRole('option', { name: 'New workspace client' });
    await waitFor(() => expect(h.listRequests).toHaveBeenCalledTimes(2));
    if (!finish) throw new Error('Old workspace org read did not start');
    await act(async () => finish?.([{ ...request('failed'), text: 'PRIVATE OLD WORKSPACE REQUEST' }]));
    expect(screen.queryByText('PRIVATE OLD WORKSPACE REQUEST')).toBeNull();
    expect(screen.getByRole('option', { name: 'New workspace client' })).toBeTruthy();
  });
});

describe('Operations explicit recovery and stale action status', () => {
  it('Try again re-reads a transient not-enabled answer and shows the real client list', async () => {
    h.listClients.mockRejectedValueOnce(new CampaignOpsError('Campaign operations is not enabled for this tenant.', 404)).mockResolvedValueOnce({ clients: [], agencyAdmin: false });
    render(<OperationsPage />);
    await screen.findByText('Operations is not enabled');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No clients yet')).toBeTruthy();
    expect(h.listClients).toHaveBeenCalledTimes(2);
  });
  it('ignores an old child action completion status after identity changes even with the same org ID', async () => {
    let finish: ((result: Awaited<ReturnType<Client['submitRequest']>>) => void) | undefined;
    h.submitRequest.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    h.listClients.mockResolvedValueOnce({ clients: [client('preview')], agencyAdmin: false }).mockResolvedValueOnce({ clients: [{ ...client('preview'), tenantId: 'next', displayName: 'New workspace client' }], agencyAdmin: false });
    render(<OperationsPage />);
    await screen.findByLabelText('Home page');
    fireEvent.change(screen.getByLabelText('Describe the change'), { target: { value: 'Private previous workspace change' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(h.submitRequest).toHaveBeenCalledTimes(1));
    act(() => fireAuthChanged());
    await screen.findByRole('option', { name: 'New workspace client' });
    if (!finish) throw new Error('Old action did not start');
    await act(async () => finish?.({ request: request('interpreting'), duplicate: false }));
    expect(screen.queryByText('Sent.')).toBeNull();
    expect(screen.queryByText('Private previous workspace change')).toBeNull();
    expect(screen.getByRole('option', { name: 'New workspace client' })).toBeTruthy();
  });
});

describe('ADR 1278 (PLT-01) — the client Setup section', () => {
  function Where(): JSX.Element { return <p>at {useLocation().pathname}</p>; }
  const show = (): void => {
    rtlRender(
      <MemoryRouter initialEntries={['/campaign-ops']}>
        <Routes>
          <Route path="/campaign-ops" element={<ClientSetupSection orgId="o1" />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
  };
  const row = (area: string): HTMLElement => document.querySelector(`[data-area="${area}"]`) as HTMLElement;

  it('lists the five areas in order, marks the next step, and says each finding in words', async () => {
    show();
    await screen.findByText('1 of 5 done');
    const areas = [...document.querySelectorAll('[data-area]')].map((e) => e.getAttribute('data-area'));
    expect(areas).toEqual(['domain', 'brand', 'tracking', 'sender', 'integrations']);
    expect(row('domain').getAttribute('aria-current')).toBe('step');
    expect(within(row('domain')).getByText('Next step')).toBeTruthy();
    expect(row('brand').getAttribute('aria-current')).toBeNull();
    expect(within(row('domain')).getByText('No custom domain has been added.')).toBeTruthy();
    expect(within(row('brand')).getByText('Brand: Acme')).toBeTruthy();
    expect(within(row('sender')).getByText('No postal address: marketing email will be refused.')).toBeTruthy();
    // A code this screen does not know yet is still said, never dropped.
    expect(within(row('sender')).getByText('Needs attention.')).toBeTruthy();
    expect(within(row('integrations')).getByText('meta-ads needs attention.')).toBeTruthy();
    expect(within(row('integrations')).getByText(/not re-tested/)).toBeTruthy();
    // A done area offers no Fix.
    expect(within(row('tracking')).queryByRole('button', { name: /^Fix/ })).toBeNull();
    expect(screen.getByText(/Shows what was last recorded/)).toBeTruthy();
  });

  it('Fix opens the owning page with this client as the shell org', async () => {
    show();
    await screen.findByText('1 of 5 done');
    fireEvent.click(screen.getByRole('button', { name: 'Fix Email sender' }));
    expect(await screen.findByText('at /email')).toBeTruthy();
    expect(shell.setShellOrgId).toHaveBeenCalledWith('o1');
  });

  it('Check now shows the live answer; when it cannot run it says why', async () => {
    h.checkClientSetup.mockResolvedValueOnce({ ...SETUP_NONE, live: true, done: 5, next: null, items: SETUP_NONE.items.map((i) => ({ area: i.area, status: 'ok' as const })) });
    show();
    await screen.findByText('1 of 5 done');
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Everything is set up for this client.')).toBeTruthy();
    expect(screen.getByText('5 of 5 done')).toBeTruthy();
    expect(screen.getByText(/^Checked live/)).toBeTruthy();
    expect(h.checkClientSetup).toHaveBeenCalledWith('o1');

    for (const [err, words] of [
      [new CampaignOpsError('wait', 429), 'This client was checked a moment ago. Try again in 30 seconds.'],
      [new CampaignOpsError('no', 403), 'You can see this setup, but checking it live needs edit access to this client.'],
      [new CampaignOpsError('boom', 500), 'The check did not finish. Try again.'],
    ] as const) {
      h.checkClientSetup.mockRejectedValueOnce(err);
      fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
      expect(await screen.findByText(words)).toBeTruthy();
    }
    expect(screen.getByText('5 of 5 done'), 'a failed check keeps the last answer').toBeTruthy();
  });

  it('a failed read is said with a retry, never shown as not set up', async () => {
    h.getClientSetup.mockRejectedValueOnce(new CampaignOpsError('boom', 500));
    show();
    expect(await screen.findByText('Could not read this client’s setup.')).toBeTruthy();
    expect(document.querySelector('[data-area]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('1 of 5 done')).toBeTruthy();
  });

  it('an area that is off says so and offers no fix; Campaign Ops off hides the section', async () => {
    h.getClientSetup.mockResolvedValueOnce({ ...SETUP_NONE, total: 4, items: SETUP_NONE.items.map((i) => (i.area === 'domain' ? { area: 'domain', status: 'off' } : i)), next: 'brand' });
    show();
    await screen.findByText('1 of 4 done');
    expect(within(row('domain')).getByText('This feature is off for this workspace, so it is not counted.')).toBeTruthy();
    expect(within(row('domain')).queryByRole('button', { name: /^Fix/ })).toBeNull();
    expect(row('brand').getAttribute('aria-current')).toBe('step');
    cleanup();
    h.getClientSetup.mockRejectedValueOnce(new CampaignOpsError('Campaign Ops is not enabled for this tenant.', 404));
    show();
    await waitFor(() => expect(h.getClientSetup).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('client-setup')).toBeNull());
  });

  it('is mounted on the page for the chosen client', async () => {
    render(<OperationsPage />);
    expect(await screen.findByTestId('client-setup')).toBeTruthy();
    expect(h.getClientSetup).toHaveBeenCalledWith('o1');
  });
});
