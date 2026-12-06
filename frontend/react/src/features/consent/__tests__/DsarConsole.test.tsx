/**
 * ADR 1170 / 1178 — the DSAR console: the admin Export Data door and the
 * data-subject request log on the consent page.
 *
 *  - Export Data calls the export door for the TYPED key, and a partial export
 *    says it is incomplete instead of reading as saved.
 *  - The request log lists open requests with their due date and an urgency chip
 *    (overdue is not shown as plain "open"), and a closed one shows only its
 *    subject reference, never a key.
 *  - Logging a request opens from the header's Log a Request button into a
 *    CreateDialog (issue 5921), sends the kind, the key and the received date,
 *    then re-reads the log; a failure that is not a refusal stays in the dialog.
 *  - A member (`canManage:false`) gets no log and the log is never read.
 *  - An export re-reads the log, since answering completes a request.
 *  - A partly answered request counts as needing action (DSAR-5).
 *  - A failed RE-read keeps the rows and says so above them (DSAR-4).
 *  - A refused log is shown on its field, not only in a toast (DSAR-6), and the
 *    date hint is tied to the date input (DSAR-2).
 *  - A partly answered request shows its key, its due date and its urgency, and
 *    answering it again drops the count (DSAR-7).
 *  - Focus never drops to <body>: after a log it is back on Log a Request, a Retry stays
 *    mounted while it re-reads, and Export keeps focus while busy (DSAR-8, EXP-1).
 *  - A refusal the page cannot place is said in the viewer's language (DSAR-9).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, within } from '@testing-library/react';
import type { DsarRequestRow } from '../consentClient.js';
import { ConsentApiError } from '../consentClient.js';

let access: { canManage: boolean } = { canManage: true };
const exportSubjectData = vi.fn();
const deleteSubject = vi.fn();
const listDsarRequests = vi.fn();
const logDsarRequest = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock('../consentClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
  getPolicy: vi.fn(async () => ({ policy: { tenantId: 't', regulatedRegions: ['EU'], defaultMode: 'opt-in' }, legalHold: null })),
  getAccess: vi.fn(async () => access),
  listRecords: vi.fn(async () => []),
  getSubject: vi.fn(),
  deleteSubject: (...a: unknown[]) => deleteSubject(...a),
  exportSubjectData: (...a: unknown[]) => exportSubjectData(...a),
  listDsarRequests: (...a: unknown[]) => listDsarRequests(...a),
  logDsarRequest: (...a: unknown[]) => logDsarRequest(...a),
}));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: (...a: unknown[]) => toastSuccess(...a), error: (...a: unknown[]) => toastError(...a), info: vi.fn() } }));
vi.mock('../../../ui/confirm.js', () => ({ confirm: vi.fn(async () => true) }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => ({ enabled: true, locked: false, loading: false, status: 'on' as const, isBeta: false, variant: null, entitled: true, resolutionFailed: false }),
}));

import { ConsentPage } from '../ConsentPage.js';

const open: DsarRequestRow = {
  id: 'r1', kind: 'access', channel: 'email', subjectHash: 'aaaa1111', subjectKey: 'alice@example.com',
  receivedAt: '2026-10-20T00:00:00.000Z', dueAt: '2026-11-19T00:00:00.000Z', status: 'open', urgency: 'overdue',
};
const closed: DsarRequestRow = {
  id: 'r2', kind: 'erasure', channel: 'admin', subjectHash: 'bbbb2222',
  receivedAt: '2026-11-01T00:00:00.000Z', dueAt: '2026-12-01T00:00:00.000Z', status: 'completed', completedAt: '2026-11-02T00:00:00.000Z', urgency: 'closed',
};

beforeEach(() => {
  access = { canManage: true };
  exportSubjectData.mockReset();
  deleteSubject.mockReset();
  listDsarRequests.mockReset();
  listDsarRequests.mockImplementation(async () => [open, closed]);
  logDsarRequest.mockReset();
  logDsarRequest.mockImplementation(async () => ({ ...open, id: 'r3' }));
  toastSuccess.mockReset();
  toastError.mockReset();
});
afterEach(cleanup);

async function settle(): Promise<void> {
  render(<ConsentPage />);
  await act(async () => {});
  await act(async () => {});
}

/** The subject-key input of the GDPR card (its first text field). */
function keyField(card: HTMLElement): HTMLElement {
  const el = within(card).getAllByRole('textbox')[0];
  if (!el) throw new Error('the GDPR card has no key field');
  return el;
}

function logPanel(): HTMLElement {
  return screen.getByRole('region', { name: /data-subject requests/i });
}

function logOpener(): HTMLElement {
  return within(logPanel()).getByRole('button', { name: /log a request/i });
}

/** Opens the Log a Request dialog from the panel header (issue 5921), focusing the
 *  button first the way a click does in a browser, and returns the dialog. */
async function openLog(): Promise<HTMLElement> {
  const opener = logOpener();
  opener.focus();
  await act(async () => { fireEvent.click(opener); });
  return screen.getByRole('dialog', { name: /log a data-subject request/i });
}

describe('DSAR console', () => {
  it('lists requests with due dates and urgency, and a closed one shows only its reference', async () => {
    await settle();
    const panel = logPanel();
    expect(within(panel).getByText('1 request needs action')).toBeTruthy();
    expect(within(panel).getByText('Overdue')).toBeTruthy();
    expect(within(panel).getByText('Answered')).toBeTruthy();
    expect(within(panel).getByText('Subject: alice@example.com')).toBeTruthy();
    expect(within(panel).getByText(/Subject reference: bbbb2222/)).toBeTruthy();
    expect(within(panel).getByText(/due /)).toBeTruthy();
    expect(listDsarRequests).toHaveBeenCalledWith('org-1');
  });

  it('logs a request with its kind, key and received date, then re-reads the log', async () => {
    await settle();
    // Not a form above the list: the fields live in the dialog (issue 5921).
    expect(within(logPanel()).queryByLabelText('Subject key')).toBeNull();
    const dialog = await openLog();
    fireEvent.change(within(dialog).getByLabelText('Request'), { target: { value: 'erasure' } });
    fireEvent.change(within(dialog).getByLabelText('Subject key'), { target: { value: ' bob@example.com ' } });
    fireEvent.change(within(dialog).getByLabelText('Received on'), { target: { value: '2026-11-20' } });
    const before = listDsarRequests.mock.calls.length;
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /log request/i })); });
    expect(logDsarRequest).toHaveBeenCalledTimes(1);
    const [orgId, input] = logDsarRequest.mock.calls[0] as [string, { kind: string; subjectKey: string; receivedAt?: string }];
    expect(orgId).toBe('org-1');
    expect(input.kind).toBe('erasure');
    expect(input.subjectKey).toBe('bob@example.com');
    expect(input.receivedAt && new Date(input.receivedAt).getDate()).toBe(20);
    expect(listDsarRequests.mock.calls.length).toBeGreaterThan(before);
    expect(toastSuccess).toHaveBeenCalledWith('Logged the request for bob@example.com.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a log that fails for another reason stays open with the message in the dialog', async () => {
    logDsarRequest.mockImplementation(async () => { throw new Error('503'); });
    await settle();
    const dialog = await openLog();
    fireEvent.change(within(dialog).getByLabelText('Subject key'), { target: { value: 'bob@example.com' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /log request/i })); });
    expect(dialog.isConnected).toBe(true);
    expect(within(dialog).getByText('Could not log the request.')).toBeTruthy();
    expect((within(dialog).getByLabelText('Subject key') as HTMLInputElement).value).toBe('bob@example.com');
  });

  it('exports the typed key; a partial export says it is incomplete, and the log is re-read', async () => {
    exportSubjectData.mockImplementation(async () => ({ complete: false, rowCount: 3, failed: 2 }));
    await settle();
    const card = screen.getByRole('heading', { name: /data subject \(gdpr\)/i }).closest('.surface-card') as HTMLElement;
    fireEvent.change(keyField(card), { target: { value: 'alice@example.com' } });
    const before = listDsarRequests.mock.calls.length;
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: /export data/i })); });
    expect(exportSubjectData).toHaveBeenCalledWith('org-1', 'alice@example.com');
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(String(toastError.mock.calls[0]?.[0])).toMatch(/incomplete: 2 stores/);
    expect(listDsarRequests.mock.calls.length).toBeGreaterThan(before);
  });

  it('a partly answered request still needs action (DSAR-5); a self-serve partial export does not (review of #6455)', async () => {
    const partial: DsarRequestRow = { ...closed, id: 'r4', status: 'partial', outcome: { failed: 1 }, urgency: 'ok' };
    const selfPartial: DsarRequestRow = { ...closed, id: 'r6', channel: 'self', status: 'partial', outcome: { failed: 1 }, urgency: 'closed' };
    listDsarRequests.mockImplementation(async () => [open, closed, partial, selfPartial]);
    await settle();
    expect(within(logPanel()).getByText('2 requests need action')).toBeTruthy();
  });

  it('a failed re-read keeps the rows and says the list is the last one read (DSAR-4)', async () => {
    exportSubjectData.mockImplementation(async () => ({ complete: true, rowCount: 3, failed: 0 }));
    await settle();
    listDsarRequests.mockImplementation(async () => { throw new Error('503'); });
    const card = screen.getByRole('heading', { name: /data subject \(gdpr\)/i }).closest('.surface-card') as HTMLElement;
    fireEvent.change(keyField(card), { target: { value: 'alice@example.com' } });
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: /export data/i })); });
    await act(async () => {});
    const panel = logPanel();
    expect(within(panel).getByText(/Could not refresh the request log/)).toBeTruthy();
    expect(within(panel).getByText('Subject: alice@example.com')).toBeTruthy();
    expect(within(panel).queryByText('Could not load the request log.')).toBeNull();
  });

  it('a refused log is shown on the field it belongs to (DSAR-6), and the date hint describes the date (DSAR-2)', async () => {
    logDsarRequest.mockImplementation(async () => { throw new ConsentApiError(400, 'validation_error', 'too long', { field: 'subjectKey' }); });
    await settle();
    const dialog = await openLog();
    const date = within(dialog).getByLabelText('Received on');
    const hint = document.getElementById(date.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toMatch(/Leave the date empty if it arrived today/);
    const key = within(dialog).getByLabelText('Subject key');
    fireEvent.change(key, { target: { value: 'x'.repeat(300) } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /log request/i })); });
    // The dialog stays open, and the refusal is said once, on its field.
    expect(dialog.isConnected).toBe(true);
    expect(key.getAttribute('aria-invalid')).toBe('true');
    const err = document.getElementById(key.getAttribute('aria-describedby') ?? '');
    expect(err?.textContent).toBe('This key was refused. A key is at most 256 characters.');
    expect(within(dialog).getAllByText('This key was refused. A key is at most 256 characters.')).toHaveLength(1);
    expect(document.activeElement).toBe(key);
    expect(toastError).not.toHaveBeenCalled();
    // Editing the field clears the error.
    fireEvent.change(key, { target: { value: 'bob@example.com' } });
    expect(key.getAttribute('aria-invalid')).toBeNull();
  });

  it('a future date refused by the server is shown on the date field (DSAR-6)', async () => {
    logDsarRequest.mockImplementation(async () => { throw new ConsentApiError(400, 'validation_error', 'receivedAt cannot be in the future.', {}); });
    await settle();
    const dialog = await openLog();
    fireEvent.change(within(dialog).getByLabelText('Subject key'), { target: { value: 'bob@example.com' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /log request/i })); });
    const date = within(dialog).getByLabelText('Received on');
    expect(date.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(date);
    expect(within(dialog).getByText('The date cannot be in the future.')).toBeTruthy();
  });

  it('a partly answered request shows its key and due date, puts the deadline first, and answering it again drops the count (DSAR-7)', async () => {
    const partial: DsarRequestRow = {
      id: 'r5', kind: 'erasure', channel: 'email', subjectHash: 'cccc3333', subjectKey: 'carol@example.com',
      receivedAt: '2026-11-01T00:00:00.000Z', dueAt: '2026-12-01T00:00:00.000Z', status: 'partial', completedAt: '2026-11-05T00:00:00.000Z',
      outcome: { failed: 1 }, urgency: 'due-soon',
    };
    listDsarRequests.mockImplementation(async () => [partial, closed]);
    exportSubjectData.mockImplementation(async () => ({ complete: true, rowCount: 3, failed: 0 }));
    await settle();
    let panel = logPanel();
    expect(within(panel).getByText('1 request needs action')).toBeTruthy();
    expect(within(panel).getByText('Due soon')).toBeTruthy();
    expect(within(panel).getByText('Subject: carol@example.com')).toBeTruthy();
    expect(within(panel).getByText(/due /)).toBeTruthy();
    expect(within(panel).getByText('1 store did not answer. Answer it again.')).toBeTruthy();
    // Answered again in full: the backend completes the same row.
    const { subjectKey: _key, ...answered } = partial;
    listDsarRequests.mockImplementation(async () => [{ ...answered, status: 'completed', urgency: 'closed' }, closed]);
    const card = screen.getByRole('heading', { name: /data subject \(gdpr\)/i }).closest('.surface-card') as HTMLElement;
    fireEvent.change(keyField(card), { target: { value: 'carol@example.com' } });
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: /export data/i })); });
    await act(async () => {});
    panel = logPanel();
    expect(within(panel).getByText('0 requests need action')).toBeTruthy();
  });

  it('after a successful log, focus returns to Log a Request, never to <body> (DSAR-8)', async () => {
    await settle();
    const dialog = await openLog();
    fireEvent.change(within(dialog).getByLabelText('Subject key'), { target: { value: 'dan@example.com' } });
    const button = within(dialog).getByRole('button', { name: /log request/i });
    button.focus();
    await act(async () => { fireEvent.click(button); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(logOpener());
  });

  it('Retry stays mounted and aria-disabled while it re-reads, then focus moves to the heading (DSAR-8)', async () => {
    listDsarRequests.mockImplementation(async () => { throw new Error('503'); });
    await settle();
    let release: (rows: DsarRequestRow[]) => void = () => {};
    listDsarRequests.mockImplementation(() => new Promise<DsarRequestRow[]>((res) => { release = res; }));
    const retry = within(logPanel()).getByRole('button', { name: /retry/i });
    retry.focus();
    await act(async () => { fireEvent.click(retry); });
    // Still there, busy, and still focused.
    expect(retry.isConnected).toBe(true);
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(retry);
    await act(async () => { release([open]); });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: /data-subject requests/i }));
  });

  it('a second failed Retry is announced again: the failed state remounts (DSAR-8)', async () => {
    listDsarRequests.mockImplementation(async () => { throw new Error('503'); });
    await settle();
    const first = within(logPanel()).getByRole('button', { name: /retry/i });
    await act(async () => { fireEvent.click(first); });
    await act(async () => {});
    const second = within(logPanel()).getByRole('button', { name: /retry/i });
    // A new element: the InlineState remounted, so its announcer fires again.
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
  });

  it('a failed Retry never moves focus on a later, unrelated reload (DSAR-8)', async () => {
    listDsarRequests.mockImplementation(async () => { throw new Error('503'); });
    await settle();
    const panel = logPanel();
    await act(async () => { fireEvent.click(within(panel).getByRole('button', { name: /retry/i })); });
    await act(async () => {});
    // The next read succeeds, started by a log, not by Retry.
    listDsarRequests.mockImplementation(async () => [open]);
    const dialog = await openLog();
    fireEvent.change(within(dialog).getByLabelText('Subject key'), { target: { value: 'bob@example.com' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /log request/i })); });
    await act(async () => {});
    expect(document.activeElement).not.toBe(screen.getByRole('heading', { name: /data-subject requests/i }));
    expect(document.activeElement).toBe(logOpener());
  });

  it('a clean erasure moves focus to the key field, never to <body> (EXP-1)', async () => {
    deleteSubject.mockImplementation(async () => ({ ok: true, consentRecord: true, erasure: { total: 4, failed: 0, keysResolved: 2 } }));
    await settle();
    const card = screen.getByRole('heading', { name: /data subject \(gdpr\)/i }).closest('.surface-card') as HTMLElement;
    const field = keyField(card);
    fireEvent.change(field, { target: { value: 'alice@example.com' } });
    const erase = within(card).getByRole('button', { name: /erase/i });
    erase.focus();
    await act(async () => { fireEvent.click(erase); });
    await act(async () => {});
    expect(deleteSubject).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(field);
  });

  it('a refusal the page cannot place is said in the viewer\'s language, not the server\'s (DSAR-9)', async () => {
    logDsarRequest.mockImplementation(async () => { throw new ConsentApiError(400, 'validation_error', 'Send { kind: "access" | "erasure", subjectKey }.', {}); });
    await settle();
    const dialog = await openLog();
    fireEvent.change(within(dialog).getByLabelText('Subject key'), { target: { value: 'bob@example.com' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /log request/i })); });
    expect(within(dialog).getByText(/The request was refused. Check Request, the subject key and Received on/)).toBeTruthy();
    expect(within(dialog).queryByText(/Send \{ kind/)).toBeNull();
  });

  it('Export keeps focus while busy: aria-disabled, never natively disabled (EXP-1)', async () => {
    let finish: () => void = () => {};
    exportSubjectData.mockImplementation(() => new Promise((res) => { finish = () => res({ complete: true, rowCount: 1, failed: 0 }); }));
    await settle();
    const card = screen.getByRole('heading', { name: /data subject \(gdpr\)/i }).closest('.surface-card') as HTMLElement;
    fireEvent.change(keyField(card), { target: { value: 'alice@example.com' } });
    const btn = within(card).getByRole('button', { name: /export data/i }) as HTMLButtonElement;
    btn.focus();
    await act(async () => { fireEvent.click(btn); });
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.getAttribute('aria-busy')).toBe('true');
    // A second click while busy does nothing.
    await act(async () => { fireEvent.click(btn); });
    expect(exportSubjectData).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(btn);
    await act(async () => { finish(); });
    expect(btn.getAttribute('aria-busy')).toBeNull();
  });

  it('a member gets no request log, and it is never read', async () => {
    access = { canManage: false };
    await settle();
    expect(screen.queryByRole('region', { name: /data-subject requests/i })).toBeNull();
    expect(listDsarRequests).not.toHaveBeenCalled();
  });
});
