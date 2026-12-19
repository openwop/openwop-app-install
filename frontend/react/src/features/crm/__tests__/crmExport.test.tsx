/**
 * unique-kill: frontend/react/src/features/crm/CrmExportButton.tsx — a non-CSV answer saved as an export file, a failed export still downloading, or the organisation left out of the address
 *
 * Campaign Studio CRM-12 — CSV export: the client call and the button.
 *
 * Sabotages (each run, each red): a non-CSV 200 saved as a file reds 3; the org
 * left out of an org export's address reds 1; a failed export still downloading
 * reds 5; the server's file name ignored reds 1 and 4.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CrmRequestError } from '../crmRequestError.js';

const toastSuccess = vi.fn(); const toastError = vi.fn();
vi.mock('../../../ui/toast.js', () => ({ toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) } }));

const csv = (body: string, headers: Record<string, string> = {}): Response =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', ...headers } });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); toastSuccess.mockClear(); toastError.mockClear(); });

describe('CRM-12 — exportCrmCsv', () => {
  it('1. an org export asks that org for that list, and keeps the server\'s file name', async () => {
    const fetchMock = vi.fn(async (_url: string) => csv('a,b\r\n1,2', { 'content-disposition': 'attachment; filename="crm-deals-2026-12-18.csv"' }));
    vi.stubGlobal('fetch', fetchMock);
    const { exportCrmCsv } = await import('../crmExportClient.js');
    const out = await exportCrmCsv('deals', 'org:1');
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/host\/openwop-app\/crm\/orgs\/org%3A1\/export\?entityType=deals$/);
    expect(out.filename).toBe('crm-deals-2026-12-18.csv');
    expect(await out.blob.text()).toBe('a,b\r\n1,2');
  });

  it('2. contacts are workspace-wide (no org in the address); an org list without an org is refused before any request', async () => {
    const fetchMock = vi.fn(async (_url: string) => csv('x'));
    vi.stubGlobal('fetch', fetchMock);
    const { exportCrmCsv } = await import('../crmExportClient.js');
    const out = await exportCrmCsv('contacts');
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/\/host\/openwop-app\/crm\/export\?entityType=contacts$/);
    expect(out.filename).toBe('crm-contacts.csv'); // no header: the plain fallback
    await expect(exportCrmCsv('companies')).rejects.toThrow(/an org is required/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('3. a 200 that is not CSV is an error, and a refusal carries its status', async () => {
    const { exportCrmCsv } = await import('../crmExportClient.js');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    await expect(exportCrmCsv('contacts')).rejects.toThrow(/not a CSV file/);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ message: 'no' }), { status: 403, headers: { 'content-type': 'application/json' } })));
    const err = await exportCrmCsv('tasks', 'org:1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CrmRequestError);
    expect((err as CrmRequestError).status).toBe(403);
  });
});

describe('CRM-12 — CrmExportButton', () => {
  const stubDownload = (): { clicked: Array<{ href: string; download: string }> } => {
    const clicked: Array<{ href: string; download: string }> = [];
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push({ href: this.href, download: this.download }); });
    return { clicked };
  };

  it('4. a click downloads the server\'s file under its name and says so', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => csv('a\r\n1', { 'content-disposition': 'attachment; filename="crm-companies-2026-12-18.csv"' })));
    const { clicked } = stubDownload();
    const { CrmExportButton } = await import('../CrmExportButton.js');
    render(<CrmExportButton entity="companies" orgId="org:1" />);
    fireEvent.click(screen.getByRole('button', { name: "Export this client's companies as a CSV file" }));
    await waitFor(() => expect(clicked.length).toBe(1));
    expect(clicked[0]!.download).toBe('crm-companies-2026-12-18.csv');
    expect(toastSuccess).toHaveBeenCalledWith('Downloaded crm-companies-2026-12-18.csv.');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('5. a failed export downloads nothing and says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    const { clicked } = stubDownload();
    const { CrmExportButton } = await import('../CrmExportButton.js');
    render(<CrmExportButton entity="contacts" />);
    fireEvent.click(screen.getByRole('button', { name: 'Export all contacts as a CSV file' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Could not export. Nothing was downloaded.'));
    expect(clicked).toEqual([]);
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
