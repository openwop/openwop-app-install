/**
 * ADR 0924 D5 — the client approver's page. It approves with the exact hash the
 * page was given, says when the change was updated (stale) or the link is dead,
 * and never offers a decision on a stale package.
 *
 * Runs through the real `portalClient`, so the exact request and the
 * 401/404/409/429 mapping are part of the claim.
 *
 * CORRECTED (ADR 0924 P2c): this used to pin `credentials: 'omit'` ("no
 * session"). A recipient-bound approval link now decides only for the browser
 * session that verified its one-time code (ADR 1141 D2), so the decision MUST
 * carry the session cookie: in cookie mode (production) it sends
 * `credentials: 'include'`, through the same `fetchOpts` as the shared viewer.
 * A 401 is "verify again". Sabotage: `credentials: 'omit'`, a wrong hash, an
 * empty diff, 404 mapped to `failed`, 401 not mapped to `verify`, or 423 told to
 * reload (a locked link does not unlock on reload) each red a case.
 *
 * CORRECTED (ADR 0924 P2b, Q2 decided 2026-11-19): the client's reject is now
 * "Request changes" and needs a comment, so the cases that pressed a bare
 * "Reject" press "Request changes" after writing one. New: an empty request is
 * refused on the page without a request, and an approve answered `pending` (a
 * two-party review the agency has not approved yet) says nothing is changed
 * yet, instead of reading as a rejection. Sabotage: send the request with no
 * comment, or render `pending` as the rejected state, each red a case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { t } from 'i18next';

import { PublicApprovalView } from '../PublicApprovalView.js';
import { config } from '../../../client/config.js';

const pkg = {
  kind: 'campaign_approval', state: 'in_review', clientName: 'Acme', approverName: 'Ann',
  request: 'Move the webinar to Thursday', changeSetHash: 'h-abc', maxComment: 2000,
  changes: [{ assetId: 'a1', label: 'Webinar page', fields: [{ field: 'heading', before: 'Tuesday, Nov 3', after: 'Thursday, Nov 5' }] }],
};

const fetchMock = vi.fn<typeof fetch>();
const answer = (status: number, body: unknown = {}): void => { fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })); };

const priorAuthMode = config.authMode;
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); (config as { authMode: string }).authMode = 'cookie'; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); (config as { authMode: string }).authMode = priorAuthMode; });

describe('PublicApprovalView', () => {
  it('shows the request and the change, and approves the hash it was shown, with the comment', async () => {
    answer(200, { status: 'approved' });
    render(<PublicApprovalView token="tok" resource={pkg} />);
    expect(screen.getByText('A change for Acme needs your approval')).toBeTruthy();
    expect(screen.getByText('Move the webinar to Thursday')).toBeTruthy();
    expect(screen.getByText('Webinar page')).toBeTruthy();
    expect(screen.getAllByRole('definition').map((d) => d.textContent)).toEqual(['Tuesday, Nov 3', 'Thursday, Nov 5']);
    fireEvent.change(screen.getByLabelText(/Comment/), { target: { value: ' Looks right ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve this change' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(`${config.baseUrl}/host/openwop-app/public-campaign-approval/tok/decision`, {
      method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve', expectedChangeSetHash: 'h-abc', comment: 'Looks right' }),
    });
    expect(await screen.findByText('Approved. Thank you.')).toBeTruthy();
  });

  it('a stale package says so and offers no decision', () => {
    render(<PublicApprovalView token="tok" resource={{ kind: 'campaign_approval', state: 'stale', clientName: 'Acme' }} />);
    expect(screen.getByText('This change was updated')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve this change' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request changes' })).toBeNull();
  });

  it('a link that died meanwhile says it no longer works', async () => {
    answer(404);
    render(<PublicApprovalView token="tok" resource={pkg} />);
    fireEvent.change(screen.getByLabelText(/Comment/), { target: { value: 'Use Friday instead' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    expect(await screen.findByText('This link no longer works')).toBeTruthy();
  });

  it('asking for changes needs a comment, and sends it with the request', async () => {
    answer(200, { status: 'rejected' });
    render(<PublicApprovalView token="tok" resource={pkg} />);
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    expect(screen.getByText('Say what you would like changed, then send it.')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Comment/), { target: { value: ' Use Friday instead ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({ action: 'reject', expectedChangeSetHash: 'h-abc', comment: 'Use Friday instead' });
    expect(await screen.findByText('Changes requested')).toBeTruthy();
  });

  it('an approve the agency still has to match says nothing has changed yet', async () => {
    answer(200, { status: 'pending' });
    render(<PublicApprovalView token="tok" resource={pkg} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve this change' }));
    expect(await screen.findByText('The agency also approves changes for Acme. Nothing is changed until they have.')).toBeTruthy();
    expect(screen.queryByText('Changes requested')).toBeNull();
  });

  it('a change updated before the decision says so and takes the buttons away', async () => {
    answer(409);
    render(<PublicApprovalView token="tok" resource={pkg} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve this change' }));
    expect(await screen.findByText('This change was updated')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve this change' })).toBeNull();
  });

  it('a rate-limited decision keeps the page and says to wait', async () => {
    answer(429);
    render(<PublicApprovalView token="tok" resource={pkg} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve this change' }));
    expect((await screen.findAllByText(t('campaign-ops:portalRateLimited'))).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Approve this change' })).toBeTruthy();
    expect(screen.getByText('Move the webinar to Thursday')).toBeTruthy();
  });
  it('a decision whose verification lapsed asks for a new code and keeps the page', async () => {
    answer(401, { error: 'share_verification_required' });
    render(<PublicApprovalView token="tok" resource={pkg} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve this change' }));
    expect(await screen.findByText(t('campaign-ops:portalVerifyExpired'))).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Approve this change' })).toBeTruthy();
  });
  it('a locked link says to ask for a new link, not to reload', async () => {
    answer(423, { error: 'share_verification_locked' });
    render(<PublicApprovalView token="tok" resource={pkg} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve this change' }));
    expect((await screen.findAllByText(t('campaign-ops:portalLocked'))).length).toBeGreaterThan(0);
    expect(screen.queryByText(t('campaign-ops:portalVerifyExpired'))).toBeNull();
  });
});
