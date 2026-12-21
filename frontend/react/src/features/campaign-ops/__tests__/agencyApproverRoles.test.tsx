/**
 * unique-kill: frontend/react/src/features/campaign-ops/AgencyApproverRoles.tsx — a role that cannot vote being tickable, or a refused save shown as saved
 *
 * Campaign Studio GOV-01 — the page control that names the custom roles voting
 * for the agency on one client.
 *
 * Sabotages (each run, each red): roles read on mount reds all five; an
 * unqualified role tickable reds 2; only one permission required reds 2; the
 * review-closing warning dropped reds 3; a failure reported as saved reds 5; a
 * gone role not removable reds 4; named roles not pre-ticked reds 4; the page not
 * told reds 3. Not tested: the panel mounting this control only in both-party mode.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import '../../../i18n/index.js';
import type * as Access from '../../../client/accessClient.js';
import type * as Ops from '../campaignOpsClient.js';
import type { ClientAccount } from '../campaignOpsClient.js';

const listOrgRoles = vi.hoisted(() => vi.fn<typeof Access.listOrgRoles>());
const updateClient = vi.hoisted(() => vi.fn<typeof Ops.updateClient>());
vi.mock('../../../client/accessClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listOrgRoles }));
vi.mock('../campaignOpsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), updateClient }));

const { AgencyApproverRoles, canVoteForAgency } = await import('../AgencyApproverRoles.js');
const { CampaignOpsError } = await import('../campaignOpsClient.js');

const AT = '2026-12-01T00:00:00Z';
const role = (roleId: string, name: string, scopes: string[]): Access.CustomRole => ({ roleId, orgId: 'org-1', tenantId: 't', name, scopes, createdAt: AT, updatedAt: AT });
const APPROVER = role('r-approver', 'Approver', ['workspace:read', 'workspace:write', 'approvals:respond']);
// ADR 1258: answering approvals is enough to vote; a role that can only read cannot.
const READER = role('r-reader', 'Read only', ['workspace:read']);
const ANSWERER = role('r-answer', 'Read and answer', ['workspace:read', 'approvals:respond']);
const client = (over: Partial<ClientAccount> = {}): ClientAccount => ({ tenantId: 't', orgId: 'org-1', displayName: 'Acme', status: 'active', mode: 'live', approvalPolicy: 'client_and_agency', createdAt: AT, updatedAt: AT, ...over });
const onClientChanged = vi.fn();

beforeEach(() => { listOrgRoles.mockReset(); updateClient.mockReset(); onClientChanged.mockReset(); listOrgRoles.mockResolvedValue({ roles: [], customRoles: [APPROVER, READER] }); });
afterEach(cleanup);
const openList = async (): Promise<void> => { fireEvent.click(screen.getByRole('button', { name: 'Name other roles' })); await screen.findByLabelText('Approver'); };

describe('GOV-01 — name the roles that vote for the agency', () => {
  it('1. nothing is read until the control is opened; with no role named it says only the built-in roles vote', async () => {
    render(<AgencyApproverRoles client={client()} onClientChanged={onClientChanged} />);
    expect(listOrgRoles).not.toHaveBeenCalled();
    expect(screen.getByText('Owners, admins and editors of this client vote for the agency. No other role is named.')).toBeTruthy();
    await openList();
    expect(listOrgRoles).toHaveBeenCalledWith('org-1');
  });

  it('2. a role that cannot answer approvals and edit cannot be ticked, and says why', async () => {
    render(<AgencyApproverRoles client={client()} onClientChanged={onClientChanged} />);
    await openList();
    expect((screen.getByLabelText('Approver') as HTMLInputElement).disabled).toBe(false);
    const reader = screen.getByLabelText(/^Read only/) as HTMLInputElement;
    expect(reader.disabled).toBe(true);
    expect(screen.getByText(/Cannot vote: this role must be able to respond to approvals\./)).toBeTruthy();
    expect(canVoteForAgency(APPROVER)).toBe(true);
    expect(canVoteForAgency(READER)).toBe(false);
    expect(canVoteForAgency(ANSWERER), 'ADR 1258: no edit right needed').toBe(true);
    expect(canVoteForAgency(role('x', 'x', ['workspace:write']))).toBe(false);
  });

  it('3. saving warns first that open reviews close, sends the ticked roles, and tells the page', async () => {
    updateClient.mockResolvedValue(client({ agencyApproverRoles: ['r-approver'] }));
    render(<AgencyApproverRoles client={client()} onClientChanged={onClientChanged} />);
    await openList();
    expect(screen.getByText('Saving closes this client’s open reviews. Each change has to be sent for review again.')).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Save roles' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Approver'));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(updateClient).toHaveBeenCalledWith('org-1', { agencyApproverRoles: ['r-approver'] }));
    await waitFor(() => expect(onClientChanged).toHaveBeenCalledWith(expect.objectContaining({ agencyApproverRoles: ['r-approver'] })));
    expect(await screen.findByText('The roles are saved. Open reviews of this client were closed.')).toBeTruthy();
  });

  it('4. named roles come pre-ticked; unticking all sends an empty list; a named role that is gone can be removed', async () => {
    updateClient.mockResolvedValue(client());
    render(<AgencyApproverRoles client={client({ agencyApproverRoles: ['r-approver', 'r-deleted'] })} onClientChanged={onClientChanged} />);
    expect(screen.getByText('Owners, admins and editors vote for the agency, and 2 roles you named.')).toBeTruthy();
    await openList();
    expect((screen.getByLabelText('Approver') as HTMLInputElement).checked).toBe(true);
    const gone = screen.getByLabelText('A role that no longer exists') as HTMLInputElement;
    expect(gone.checked).toBe(true);
    fireEvent.click(gone);
    fireEvent.click(screen.getByLabelText('Approver'));
    fireEvent.click(screen.getByRole('button', { name: 'Save roles' }));
    await waitFor(() => expect(updateClient).toHaveBeenCalledWith('org-1', { agencyApproverRoles: [] }));
  });

  it('5. a refused save shows the server’s reason and reports nothing as saved; a failed read can be retried', async () => {
    updateClient.mockRejectedValueOnce(new CampaignOpsError('That role cannot vote for the agency.', 400));
    render(<AgencyApproverRoles client={client()} onClientChanged={onClientChanged} />);
    await openList();
    fireEvent.click(screen.getByLabelText('Approver'));
    fireEvent.click(screen.getByRole('button', { name: 'Save roles' }));
    expect(await screen.findByText('That role cannot vote for the agency.')).toBeTruthy();
    expect(onClientChanged).not.toHaveBeenCalled();
    expect(screen.queryByText(/The roles are saved/)).toBeNull();
    cleanup();
    listOrgRoles.mockRejectedValueOnce(new Error('down'));
    render(<AgencyApproverRoles client={client()} onClientChanged={onClientChanged} />);
    fireEvent.click(screen.getByRole('button', { name: 'Name other roles' }));
    expect(await screen.findByText('The roles could not be loaded. Nothing was changed.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Approver')).toBeTruthy();
  });
});
