/**
 * UX_UPGRADE-crm-console ROUND 2 — CC-SP-1: contact email.
 *
 * `Contact.email` was on the model, accepted by the create route AND the
 * PATCH route, keyed on by campaigns (`skipped 'no_email'`), suppression,
 * consent, and Gmail sync — and the console could neither SHOW nor SET it.
 * An agent-set email was invisible; a human-created contact could never be
 * emailed. The exact round-1 CRM-G1 shape, on the CRM's most important field.
 *
 * Sabotage that turns it red (wave-4 /grade-tests probes, 4/4 witnessed): the
 * list rendering the email without its mailto link; a blank email sent as
 * `email: ''`; a cleared email PATCHed as `''` instead of `null`; leadSource
 * dropped from the search predicate.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { createSubmit, openCreate } from '../__testing__/createDialog.js';
import { MemoryRouter } from 'react-router-dom';
import { Toaster } from '../../../ui/toast.js';
import type * as CrmClient from '../crmClient.js';
import type { Contact } from '../crmClient.js';

const listContacts = vi.fn<typeof CrmClient.listContacts>();
const createContact = vi.fn<typeof CrmClient.createContact>();
const updateContactFields = vi.fn<typeof CrmClient.updateContactFields>();
const assignContacts = vi.fn<typeof CrmClient.assignContacts>();
// ADR 1256 — who the screen thinks the caller is. Default: an admin of a workspace
// with no clients yet (the shape every older case here assumes).
const ADMIN_NO_CLIENTS: CrmClient.ContactAccess = { canAssign: true, canAddUnassigned: true, clients: [], writableClients: null };
const access = { value: ADMIN_NO_CLIENTS };
vi.mock('../crmClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getContactAccess: async () => access.value,
  assignContacts: (...a: Parameters<typeof CrmClient.assignContacts>) => assignContacts(...a),
  listContacts: (...a: Parameters<typeof CrmClient.listContacts>) => listContacts(...a),
  createContact: (...a: Parameters<typeof CrmClient.createContact>) => createContact(...a),
  updateContactFields: (...a: Parameters<typeof CrmClient.updateContactFields>) => updateContactFields(...a),
  listSegments: vi.fn<typeof CrmClient.listSegments>(async () => []),
  // CRM-UX-7 — stubbed because this factory SPREADS the original: an unstubbed
  // export is a REAL fetch from a jsdom test.
  listContactFields: vi.fn<typeof CrmClient.listContactFields>(async () => []),
}));

const { ContactsTab } = await import('../ContactsTab.js');

// A COMPLETE `Contact` — no cast: a field the type requires is a type error here.
const contact = (id: string, name: string, over: Partial<Contact> = {}): Contact => ({
  contactId: id, tenantId: 't1', name, stage: 'lead',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...over,
});

const renderTab = () => render(<MemoryRouter><ContactsTab /></MemoryRouter>);

beforeEach(() => { vi.resetAllMocks(); access.value = ADMIN_NO_CLIENTS; });
afterEach(cleanup);

describe('CRM contacts — the email a human could not see or set (CC-SP-1)', () => {
  it('shows an AGENT-set email as a mailto link in the list', async () => {
    listContacts.mockResolvedValue([contact('c1', 'Ada Devine', { email: 'ada@example.com' })]);
    renderTab();
    const link = await screen.findByRole('link', { name: 'ada@example.com' });
    expect(link.getAttribute('href')).toContain('mailto:');
  });

  it('create sends the typed email on the wire; the absent key is the honest shape when blank', async () => {
    listContacts.mockResolvedValue([]);
    createContact.mockResolvedValue(contact('c9', 'New person'));
    renderTab();
    await screen.findByText(/no contacts/i);
    await openCreate(/add contact/i);
    fireEvent.change(screen.getByLabelText(/^name$/i), { target: { value: 'New person' } });
    fireEvent.change(screen.getByLabelText(/^email$/i), { target: { value: 'new@example.com' } });
    fireEvent.click(createSubmit(/add contact/i));
    await waitFor(() => expect(createContact).toHaveBeenCalled());
    expect(createContact.mock.calls[0]![0]).toMatchObject({ name: 'New person', email: 'new@example.com' });

    createContact.mockClear();
    listContacts.mockResolvedValue([]);
    createContact.mockResolvedValue(contact('c10', 'No mail'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await openCreate(/add contact/i);
    fireEvent.change(screen.getByLabelText(/^name$/i), { target: { value: 'No mail' } });
    fireEvent.click(createSubmit(/add contact/i));
    await waitFor(() => expect(createContact).toHaveBeenCalled());
    expect('email' in createContact.mock.calls[0]![0]).toBe(false);
  });

  it('the modal edit PATCHes the email — a real email input, not window.prompt (review F5)', async () => {
    listContacts.mockResolvedValue([contact('c1', 'Ada Devine')]);
    updateContactFields.mockResolvedValue(contact('c1', 'Ada Devine', { email: 'ada@new.com' }));
    renderTab();
    await screen.findByText('Ada Devine');
    fireEvent.click(screen.getByRole('button', { name: /edit email for .*Ada Devine/i }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText(/email/i, { selector: 'input[type="email"]' });
    fireEvent.change(input, { target: { value: 'ada@new.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateContactFields).toHaveBeenCalledWith('c1', { email: 'ada@new.com' }));
  });

  it('clearing sends null, not the empty string (the PATCH route distinguishes them)', async () => {
    listContacts.mockResolvedValue([contact('c1', 'Ada Devine', { email: 'old@example.com' })]);
    updateContactFields.mockResolvedValue(contact('c1', 'Ada Devine'));
    renderTab();
    await screen.findByText('Ada Devine');
    fireEvent.click(screen.getByRole('button', { name: /edit email for .*Ada Devine/i }));
    const input = await screen.findByDisplayValue('old@example.com');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateContactFields).toHaveBeenCalledWith('c1', { email: null }));
  });

  it('Cancel PATCHes nothing and closes the modal', async () => {
    listContacts.mockResolvedValue([contact('c1', 'Ada Devine', { email: 'old@example.com' })]);
    renderTab();
    await screen.findByText('Ada Devine');
    fireEvent.click(screen.getByRole('button', { name: /edit email for .*Ada Devine/i }));
    await screen.findByDisplayValue('old@example.com');
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByDisplayValue('old@example.com')).toBeNull());
    expect(updateContactFields).not.toHaveBeenCalled();
  });

  it('leadSource is finally READABLE (write-only in round 1) and searchable', async () => {
    listContacts.mockResolvedValue([
      contact('c1', 'Ada', { leadSource: 'webinar' }),
      contact('c2', 'Grace', { leadSource: 'referral' }),
      contact('c3', 'Lin', {}),
      contact('c4', 'Max', {}),
    ]);
    renderTab();
    await screen.findByText('Ada');
    // #7812 — the host's own `webinar` id reads as its name; typed text is left alone.
    expect(screen.getByText('Webinar')).toBeTruthy();
    expect(screen.getByText('referral')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/search contacts/i), { target: { value: 'referral' } });
    await waitFor(() => expect(screen.queryByText('Ada')).toBeNull());
    expect(screen.getByText('Grace')).toBeTruthy();
  });
});

describe('CRM contacts per client (ADR 1256 P1)', () => {
  const clients = [{ orgId: 'org:a', name: 'Alpha' }, { orgId: 'org:b', name: 'Beta' }];

  it('a client member sees each contact\'s client, and a new contact goes to their one client', async () => {
    access.value = { canAssign: false, canAddUnassigned: false, clients, writableClients: ['org:a'] };
    listContacts.mockResolvedValue([contact('c1', 'Ada Devine', { orgId: 'org:a' })]);
    createContact.mockResolvedValue(contact('c2', 'New person', { orgId: 'org:a' }));
    renderTab();
    const row = (await screen.findByText('Ada Devine')).closest('tr')!;
    expect(within(row).getByText('Alpha')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /select/i }), 'no bulk assign for a member').toBeNull();
    // One client they can add to: no picker, and the contact goes to it.
    await openCreate(/add contact/i);
    expect(screen.queryByLabelText(/^client$/i)).toBeNull();
    fireEvent.change(screen.getByLabelText(/^name$/i), { target: { value: 'New person' } });
    fireEvent.click(createSubmit(/add contact/i));
    await waitFor(() => expect(createContact).toHaveBeenCalled());
    expect(createContact.mock.calls[0]![0]).toMatchObject({ orgId: 'org:a', name: 'New person' });
  });

  it('an admin sees not-assigned contacts, may add one with no client, and assigns selected contacts to a client', async () => {
    access.value = { canAssign: true, canAddUnassigned: true, clients, writableClients: null };
    listContacts.mockResolvedValue([contact('c1', 'Ada Devine'), contact('c3', 'Bo Beta', { orgId: 'org:b' })]);
    createContact.mockResolvedValue(contact('c2', 'Loose'));
    assignContacts.mockResolvedValue([{ contactId: 'c1', outcome: 'assigned' }]);
    renderTab();
    const row = (await screen.findByText('Ada Devine')).closest('tr')!;
    expect(within(row).getByText('Not assigned')).toBeTruthy();
    // The picker offers "Not assigned" first, and that is the default.
    await openCreate(/add contact/i);
    const picker = await screen.findByLabelText(/^client$/i) as HTMLSelectElement;
    expect([...picker.options].map((o) => o.textContent)).toEqual(['Not assigned', 'Alpha', 'Beta']);
    fireEvent.change(screen.getByLabelText(/^name$/i), { target: { value: 'Loose' } });
    fireEvent.click(createSubmit(/add contact/i));
    await waitFor(() => expect(createContact).toHaveBeenCalled());
    expect('orgId' in createContact.mock.calls[0]![0]).toBe(false);

    fireEvent.click(within(row).getByRole('checkbox'));
    const choose = await screen.findByRole('combobox', { name: /assign 1 contact to/i });
    const assign = screen.getByRole('button', { name: /^assign$/i }) as HTMLButtonElement;
    expect(assign.disabled, 'nothing to assign to until a client is chosen').toBe(true);
    fireEvent.change(choose, { target: { value: 'org:a' } });
    fireEvent.click(assign);
    await waitFor(() => expect(assignContacts).toHaveBeenCalledWith(['c1'], 'org:a'));
  });

  it('ADR 1256 P3: a contact the client already holds at that email is reported as not assigned, with what to do', async () => {
    access.value = { canAssign: true, canAddUnassigned: true, clients, writableClients: null };
    listContacts.mockResolvedValue([contact('c1', 'Ada Devine'), contact('c4', 'Cy Devine')]);
    assignContacts.mockResolvedValue([{ contactId: 'c1', outcome: 'assigned' }, { contactId: 'c4', outcome: 'conflict', existingContactId: 'c9' }]);
    render(<MemoryRouter><ContactsTab /><Toaster /></MemoryRouter>);
    for (const n of ['Ada Devine', 'Cy Devine']) fireEvent.click(within((await screen.findByText(n)).closest('tr')!).getByRole('checkbox'));
    fireEvent.change(await screen.findByRole('combobox', { name: /assign 2 contacts to/i }), { target: { value: 'org:a' } });
    fireEvent.click(screen.getByRole('button', { name: /^assign$/i }));
    expect(await screen.findByText('1 contact assigned to Alpha. 1 was not assigned: Alpha already has a contact with the same email. Merge the two instead.')).toBeTruthy();
  });

  it('a contact whose no did not fit on a full suppression list is reported as not moved, with what to do', async () => {
    access.value = { canAssign: true, canAddUnassigned: true, clients, writableClients: null };
    listContacts.mockResolvedValue([contact('c1', 'Ada Devine'), contact('c4', 'Cy Devine')]);
    assignContacts.mockResolvedValue([{ contactId: 'c1', outcome: 'assigned' }, { contactId: 'c4', outcome: 'refusal_not_kept' }]);
    render(<MemoryRouter><ContactsTab /><Toaster /></MemoryRouter>);
    for (const n of ['Ada Devine', 'Cy Devine']) fireEvent.click(within((await screen.findByText(n)).closest('tr')!).getByRole('checkbox'));
    fireEvent.change(await screen.findByRole('combobox', { name: /assign 2 contacts to/i }), { target: { value: 'org:a' } });
    fireEvent.click(screen.getByRole('button', { name: /^assign$/i }));
    expect(await screen.findByText(/^1 contact assigned to Alpha\. 1 was not moved: it asked not to be contacted, and the suppression list .* is full\./)).toBeTruthy();
    // The one that did not move stays selected, so the person can see which it is.
    await screen.findByRole('combobox', { name: /assign 1 contact to/i });
    const ticked = (n: string): boolean => (within(screen.getByText(n).closest('tr')!).getByRole('checkbox') as HTMLInputElement).checked;
    expect([ticked('Ada Devine'), ticked('Cy Devine')]).toEqual([false, true]);
  });
});
