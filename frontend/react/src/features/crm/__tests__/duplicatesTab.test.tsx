/**
 * unique-kill: frontend/react/src/features/crm/DuplicatesTab.tsx — duplicate contacts merged with no confirmation, the wrong contact kept, or a failed merge that says nothing
 *
 * Campaign Studio CRM-06 — duplicate contact review: find, choose which to keep,
 * merge with a confirmation, and undo.
 *
 * Sabotages (each run, each red): a read on mount reds 1; merging with no
 * confirmation reds 2; the newest contact (not the chosen one) kept reds 2 and 3;
 * continuing after a failed merge reds 4; a failed merge that says nothing reds
 * 4; Undo calling with the contact id reds 5; a failed read shown as "no
 * duplicates" reds 6.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '../../../i18n/index.js';
import type * as Client from '../crmClient.js';

const api = vi.hoisted(() => ({
  listDuplicateContacts: vi.fn<typeof Client.listDuplicateContacts>(), mergeContact: vi.fn<typeof Client.mergeContact>(),
  listContactMergeEvents: vi.fn<typeof Client.listContactMergeEvents>(), unmergeContact: vi.fn<typeof Client.unmergeContact>(),
}));
vi.mock('../crmClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...api }));

const { DuplicatesTab, defaultSurvivor } = await import('../DuplicatesTab.js');
const { CrmRequestError } = await import('../crmRequestError.js');

const contact = (id: string, name: string, createdAt: string, over: Partial<Client.Contact> = {}): Client.Contact => ({
  contactId: id, tenantId: 't', name, email: 'ana@x.test', stage: 'lead' as Client.Contact['stage'], createdAt, updatedAt: createdAt, ...over,
} as Client.Contact);
const A = contact('c-a', 'Ana Ruiz', '2026-01-05T00:00:00Z', { company: 'Acme', phone: '+1 555 0100' });
const B = contact('c-b', 'Ana R.', '2026-03-01T00:00:00Z');
const C = contact('c-c', 'A. Ruiz', '2026-06-01T00:00:00Z');
const GROUP = { key: 'ana@x.test', contacts: [B, A, C] };
const event = (survivorId: string, sourceId: string, id: string): Client.ContactMergeEvent => ({ mergeEventId: id, survivorId, sourceId, filledFields: {}, mergedAt: '2026-12-18T00:00:00Z' });

async function found(): Promise<void> {
  render(<DuplicatesTab />);
  fireEvent.click(screen.getByRole('button', { name: 'Find duplicates' }));
  await screen.findByTestId('crm-duplicates-group');
}
const confirmMerge = async (): Promise<HTMLElement> => {
  fireEvent.click(screen.getByRole('button', { name: /^Merge 2 contacts into the one kept$/ }));
  return screen.findByRole('dialog');
};

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  api.listDuplicateContacts.mockResolvedValue([GROUP]);
  api.mergeContact.mockResolvedValue(A);
  api.listContactMergeEvents.mockResolvedValue([]);
  api.unmergeContact.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('CRM-06 — duplicates tab', () => {
  it('1. nothing is read until asked; a group shows its contacts with the oldest chosen to keep', async () => {
    render(<DuplicatesTab />);
    expect(api.listDuplicateContacts).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Find duplicates' }));
    const group = await screen.findByTestId('crm-duplicates-group');
    expect(within(group).getAllByTestId('crm-duplicates-contact')).toHaveLength(3);
    expect((within(group).getByRole('radio', { name: 'Ana Ruiz' }) as HTMLInputElement).checked).toBe(true);
    expect(group.textContent).toContain('Acme');
    expect(group.textContent).toContain('No company');
    expect(defaultSurvivor([B, A, C])).toBe('c-a');
  });

  it('2. merge asks first, names who is removed, then merges each other contact into the one kept', async () => {
    api.listContactMergeEvents.mockResolvedValue([event('c-a', 'c-b', 'm1'), event('c-a', 'c-c', 'm2')]);
    await found();
    const dialog = await confirmMerge();
    expect(api.mergeContact).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain('Keep Ana Ruiz and merge the rest?');
    expect(dialog.textContent).toContain('Ana R., A. Ruiz will be removed.');
    api.listDuplicateContacts.mockResolvedValue([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(api.mergeContact.mock.calls).toEqual([['c-a', 'c-b'], ['c-a', 'c-c']]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findAllByTestId('crm-duplicates-done-row')).map((r) => r.textContent)).toEqual(['Ana R. was merged into Ana Ruiz.Undo', 'A. Ruiz was merged into Ana Ruiz.Undo']);
    expect(await screen.findByText('No duplicates')).toBeTruthy();
  });

  it('3. the user can choose a different contact to keep', async () => {
    await found();
    fireEvent.click(screen.getByRole('radio', { name: 'A. Ruiz' }));
    const dialog = await confirmMerge();
    expect(dialog.textContent).toContain('Keep A. Ruiz and merge the rest?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(api.mergeContact.mock.calls).toEqual([['c-c', 'c-b'], ['c-c', 'c-a']]));
  });

  it('4. a failed merge stops the rest, and the page says which contact and that earlier ones stand', async () => {
    api.mergeContact.mockResolvedValueOnce(A).mockRejectedValueOnce(new CrmRequestError('conflict', 409));
    api.listContactMergeEvents.mockResolvedValue([event('c-a', 'c-b', 'm1')]);
    const three = { key: 'ana@x.test', contacts: [B, A, C, contact('c-d', 'Fourth', '2026-07-01T00:00:00Z')] };
    api.listDuplicateContacts.mockResolvedValue([three]);
    await found();
    fireEvent.click(screen.getByRole('button', { name: /^Merge 3 contacts into the one kept$/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    expect(await screen.findByText(/^A\. Ruiz was not merged: .* Contacts merged before it stay merged\.$/)).toBeTruthy();
    expect(api.mergeContact).toHaveBeenCalledTimes(2);
    // The dialog is closed (its group is out of date) and the groups were re-read.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.listDuplicateContacts).toHaveBeenCalledTimes(2);
    expect(screen.getAllByTestId('crm-duplicates-done-row')).toHaveLength(1);
  });

  it('5. Undo reverses that merge by its record id and takes it off the list', async () => {
    api.listContactMergeEvents.mockResolvedValue([event('c-a', 'c-c', 'm2'), event('c-a', 'c-b', 'm1')]);
    await found();
    const dialog = await confirmMerge();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    await screen.findAllByTestId('crm-duplicates-done-row');
    fireEvent.click(screen.getByRole('button', { name: 'Undo the merge of Ana R.' }));
    await waitFor(() => expect(api.unmergeContact).toHaveBeenCalledWith('m1'));
    await waitFor(() => expect(screen.getAllByTestId('crm-duplicates-done-row')).toHaveLength(1));
    expect(screen.queryByRole('button', { name: 'Undo the merge of Ana R.' })).toBeNull();
  });

  it('6. a failed read says so and can be retried; a merge whose record cannot be read has no Undo', async () => {
    api.listDuplicateContacts.mockRejectedValueOnce(new Error('down'));
    render(<DuplicatesTab />);
    fireEvent.click(screen.getByRole('button', { name: 'Find duplicates' }));
    expect(await screen.findByText('Duplicates could not be loaded. Nothing has changed.')).toBeTruthy();
    expect(screen.queryByText('No duplicates')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByTestId('crm-duplicates-group');
    api.listContactMergeEvents.mockRejectedValue(new Error('down'));
    const dialog = await confirmMerge();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    const rows = await screen.findAllByTestId('crm-duplicates-done-row');
    expect(rows[0]!.textContent).toContain('The merge record could not be read, so it cannot be undone from here.');
    expect(screen.queryByRole('button', { name: /^Undo the merge/ })).toBeNull();
  });
});
