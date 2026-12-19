/**
 * unique-kill: frontend/react/src/features/campaign-ops/ClientReportsSection.tsx — a client report withdrawn with no confirmation, or a report that was not emailed shown as emailed
 *
 * Campaign Studio ANL-14 (part) — a published report can be sent to the client's
 * contacts and withdrawn from the reports screen. The server routes are ADR 0957
 * P2; no screen called them.
 *
 * Sabotages (each run, each red): actions shown on any status reds 1 and 4; "not
 * emailed" shown as emailed reds 2; the server's refusal reason dropped for a
 * generic failure reds 3; withdraw with no confirmation reds 4 and 5; a refused
 * withdraw closing the dialog reds 5; the list not re-read after a withdraw reds 4.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '../../../i18n/index.js';

const h = vi.hoisted(() => ({
  listDefinitions: vi.fn(), listReports: vi.fn(), createDefinition: vi.fn(), computeReport: vi.fn(), sendReportForReview: vi.fn(),
  sendReportLinks: vi.fn(), withdrawReport: vi.fn(),
}));
vi.mock('../reportsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...h }));
const copy = vi.hoisted(() => ({ copyToClipboard: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../ui/copyToClipboard.js', () => copy);

import { ClientReportsSection } from '../ClientReportsSection.js';
import { CampaignOpsError } from '../campaignOpsClient.js';

const DEF = { definitionId: 'rdef_1', orgId: 'o1', title: 'Monthly results', version: 1, campaignIds: 'all', sections: [], period: { kind: 'month', timezone: 'UTC' }, updatedAt: '2026-10-20T00:00:00Z' };
const report = (status: string) => ({
  reportId: 'rpt_1', definitionId: 'rdef_1', definitionVersion: 1, title: 'Monthly results', periodStart: '2026-09-01', periodEnd: '2026-09-30',
  snapshot: { metrics: {}, tables: {} }, snapshotHash: 'a'.repeat(64), status, generatedAt: '2026-10-20T10:00:00.000Z',
});
const LINKS = [
  { collaboratorId: 'c1', displayName: 'Ana Ruiz', email: 'ana@client.test', url: 'https://app.test/r/one', emailed: true },
  { collaboratorId: 'c2', displayName: 'Ben Ode', email: 'ben@client.test', url: 'https://app.test/r/two', emailed: false },
];

async function openReport(status: string): Promise<void> {
  h.listDefinitions.mockResolvedValue([DEF]); h.listReports.mockResolvedValue([report(status)]);
  render(<ClientReportsSection orgId="o1" />);
  fireEvent.click(await screen.findByRole('button', { name: /^Computed / }));
}

beforeEach(() => { for (const f of Object.values(h)) f.mockReset(); copy.copyToClipboard.mockClear(); });
afterEach(cleanup);

describe('ANL-14 — send and withdraw a published report', () => {
  it('1. only a published report offers the actions', async () => {
    await openReport('draft');
    expect(screen.queryByTestId('report-actions')).toBeNull();
    cleanup();
    await openReport('withdrawn');
    expect(screen.queryByTestId('report-actions')).toBeNull();
    cleanup();
    await openReport('published');
    expect(within(screen.getByTestId('report-actions')).getByRole('button', { name: 'Send to client' })).toBeTruthy();
  });

  it('2. sending lists each contact, says who was not emailed, and copies that link', async () => {
    h.sendReportLinks.mockResolvedValue(LINKS);
    await openReport('published');
    fireEvent.click(screen.getByRole('button', { name: 'Send to client' }));
    await waitFor(() => expect(h.sendReportLinks).toHaveBeenCalledWith('o1', 'rpt_1'));
    const rows = await screen.findAllByTestId('report-link');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('Ana Ruiz (ana@client.test) · emailed');
    expect(rows[1]!.textContent).toContain('Ben Ode (ben@client.test) · not emailed: copy the link and send it yourself');
    expect(screen.getByText('2 contacts now have a link to this report.')).toBeTruthy();
    // The link itself is never printed on the page.
    expect(document.body.textContent).not.toContain('https://app.test/r/two');
    fireEvent.click(screen.getByRole('button', { name: 'Copy the link for Ben Ode' }));
    expect(copy.copyToClipboard).toHaveBeenCalledWith('https://app.test/r/two', 'Link copied');
    expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy();
  });

  it('3. a refusal says why; an unknown failure says nothing was created', async () => {
    h.sendReportLinks.mockRejectedValueOnce(new CampaignOpsError('x', 409, 'no_client_contact'));
    await openReport('published');
    fireEvent.click(screen.getByRole('button', { name: 'Send to client' }));
    expect(await screen.findByText('This client has no active contact. Add one first.')).toBeTruthy();
    expect(screen.queryByTestId('report-link')).toBeNull();
    h.sendReportLinks.mockRejectedValueOnce(new CampaignOpsError('boom', 500));
    fireEvent.click(screen.getByRole('button', { name: 'Send to client' }));
    expect(await screen.findByText('The report could not be sent. No links were created.')).toBeTruthy();
  });

  it('4. withdraw asks first, then withdraws and re-reads the list', async () => {
    h.withdrawReport.mockResolvedValue(report('withdrawn'));
    await openReport('published');
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    expect(h.withdrawReport).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Every client link to this report stops working at once.');
    h.listReports.mockResolvedValue([report('withdrawn')]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Withdraw' }));
    await waitFor(() => expect(h.withdrawReport).toHaveBeenCalledWith('o1', 'rpt_1'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('report-actions')).toBeNull());
    expect(h.listReports).toHaveBeenCalledTimes(2);
  });

  it('5. a refused withdraw keeps the dialog open and says who may do it', async () => {
    h.withdrawReport.mockRejectedValue(new CampaignOpsError('forbidden', 403));
    await openReport('published');
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Withdraw' }));
    expect(await within(dialog).findByText('You need permission to manage members to withdraw a report.')).toBeTruthy();
    expect(screen.getByTestId('report-actions')).toBeTruthy();
    expect(h.listReports).toHaveBeenCalledTimes(1);
  });
});
