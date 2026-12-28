/**
 * CRM-UX-7, the half that actually closes the finding: a human can EDIT the
 * values, not merely define the fields.
 *
 * "An AI agent can write a field a human can neither define nor edit" was the
 * complaint. `ContactFieldsPage` answers "define"; this answers "edit" — the
 * contact create form carries the tenant's fields, and an existing contact's
 * values are reachable through a modal. A definitions editor alone would have
 * left agent-written values permanently unreachable to the person they describe.
 *
 * Sabotage that turns it red (wave-4 /grade-tests probes, 5/5 witnessed): the
 * create call dropping `customFields`; the edit sending an empty map; the
 * "Fields" action shown with no defs; the control's `required` attribute
 * dropped; the failed-defs chip rendering nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import { createSubmit, openCreate } from '../__testing__/createDialog.js';
// Type-only (erased at runtime, so it does not race `vi.mock`).
import type * as CrmClient from '../crmClient.js';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({
  listContacts: vi.fn<typeof CrmClient.listContacts>(),
  listSegments: vi.fn<typeof CrmClient.listSegments>(),
  listSegmentMembers: vi.fn<typeof CrmClient.listSegmentMembers>(),
  listContactFields: vi.fn<typeof CrmClient.listContactFields>(),
  createContact: vi.fn<typeof CrmClient.createContact>(),
  updateContactFields: vi.fn<typeof CrmClient.updateContactFields>(),
  getContactTouches: vi.fn<typeof CrmClient.getContactTouches>(),
  getFormSuggestions: vi.fn<typeof CrmClient.getFormSuggestions>(),
  acceptFormSuggestion: vi.fn<typeof CrmClient.acceptFormSuggestion>(),
  dismissFormSuggestion: vi.fn<typeof CrmClient.dismissFormSuggestion>(),
}));
vi.mock('../crmClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return { ...actual, ...api, getContactAccess: async () => ({ canAssign: true, canAddUnassigned: true, clients: [], writableClients: null }) };
});

import { ContactsTab } from '../ContactsTab.js';
import type { Contact, ContactFieldDef, ContactTouch, FormSuggestion } from '../crmClient.js';
import { CrmRequestError } from '../crmRequestError.js';

const DEFS: ContactFieldDef[] = [
  { defId: 'f1', key: 'tier', label: 'Tier', type: 'enum', required: false, options: ['Bronze', 'Gold'], createdAt: '2026-01-01T00:00:00Z' },
  { defId: 'f2', key: 'seats', label: 'Seats', type: 'number', required: true, createdAt: '2026-01-01T00:00:00Z' },
];
const ADA: Contact = {
  contactId: 'c1', tenantId: 't1', name: 'Ada Lovelace', stage: 'lead',
  customFields: { tier: 'Gold', seats: 12 },
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.resetAllMocks();
  api.listContacts.mockResolvedValue([ADA]);
  api.listSegments.mockResolvedValue([]);
  api.listSegmentMembers.mockResolvedValue([]);
  api.listContactFields.mockResolvedValue(DEFS);
  api.createContact.mockResolvedValue(ADA);
  api.updateContactFields.mockResolvedValue(ADA);
});
afterEach(cleanup);

const view = (): void => { render(<MemoryRouter><ContactsTab /></MemoryRouter>); };

describe('CRM-UX-7 — custom-field values on the contact form', () => {
  it('renders one control per tenant-defined field and sends the typed values', async () => {
    view();
    await openCreate('Add contact');
    await screen.findByLabelText('Tier');
    fireEvent.change(screen.getByPlaceholderText('Jane Doe'), { target: { value: 'Grace Hopper' } });
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'Bronze' } });
    fireEvent.change(screen.getByLabelText('Seats (required)'), { target: { value: '9' } });
    fireEvent.click(createSubmit('Add contact'));
    await waitFor(() => expect(api.createContact).toHaveBeenCalled());
    expect(api.createContact.mock.calls[0]![0].customFields).toEqual({ tier: 'Bronze', seats: 9 });
  });

  it('a REQUIRED field is marked as such and blocks the submit before the server 400s', async () => {
    // MEASURED: the control's own `required` attribute stops the submit, so the
    // JS `missingRequired` guard never runs on this path — it is defence for a
    // caller that renders a control without it, and is unit-tested as such in
    // `contactCustomFields.test.tsx`. Asserting the toast here would have been
    // a test of unreachable code (the probability-clamp lesson, again).
    view();
    await openCreate('Add contact');
    const seats = await screen.findByLabelText('Seats (required)') as HTMLInputElement;
    expect(seats.required).toBe(true);
    expect((screen.getByLabelText('Tier') as HTMLSelectElement).required).toBe(false);
    fireEvent.change(screen.getByPlaceholderText('Jane Doe'), { target: { value: 'Grace Hopper' } });
    fireEvent.click(createSubmit('Add contact'));
    // Drain instead of the old `waitFor(seats.required)` (already true, so it
    // waited for nothing): a submit that DID go through reaches `createContact`
    // only after a few microtasks. DOUBLE GUARD, recorded: jsdom's constraint
    // validation AND the JS `missingRequired` guard both stop this submit, so no
    // single sabotage reddens the `not.toHaveBeenCalled` leg — `seats.required`
    // above is the witnessed leg (probe w4g4-ccfv-required-attr).
    await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); });
    expect(api.createContact).not.toHaveBeenCalled();
  });

  it('edits an EXISTING contact’s values, sending the WHOLE map (the server replaces)', async () => {
    view();
    fireEvent.click(await screen.findByLabelText('Edit Ada Lovelace’s custom fields'));
    // Scoped to the DIALOG: the create form carries a 'Tier' control too, and an
    // unscoped query would have asserted against the wrong one.
    const dialog = await screen.findByRole('dialog');
    const tier = within(dialog).getByLabelText('Tier') as HTMLSelectElement;
    // Seeded from the stored values, so a save never drops a field this form
    // did not touch.
    expect(tier.value).toBe('Gold');
    fireEvent.change(tier, { target: { value: 'Bronze' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateContactFields).toHaveBeenCalledWith('c1', { customFields: { tier: 'Bronze', seats: 12 } }));
  });

  it('a FAILED definitions read is named, not silence', async () => {
    // Silence would render as "this tenant has no custom fields" — and a
    // REQUIRED one would then 400 on submit with no explanation on screen.
    api.listContactFields.mockRejectedValue(new Error('fields_500'));
    view();
    await openCreate('Add contact');
    expect(await screen.findByText('Contact fields didn’t load')).toBeTruthy();
    expect(screen.queryByLabelText('Tier')).toBeNull();
    const before = api.listContactFields.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.listContactFields.mock.calls.length).toBeGreaterThan(before));
  });

  it('offers no "Fields" action when the tenant has defined none', async () => {
    api.listContactFields.mockResolvedValue([]);
    view();
    await screen.findByText('Ada Lovelace');
    expect(screen.queryByLabelText('Edit Ada Lovelace’s custom fields')).toBeNull();
    // …and the route to define one is still offered.
    expect(screen.getByRole('link', { name: 'Define contact fields' })).toBeTruthy();
  });
});

// ADR 1275 (CRM-03) — the same contacts table opens a contact's campaign touches:
// read on open for that contact only, first and last named, every touch listed,
// and each state said (never a blank dialog).
describe('Contacts — a contact\'s campaign touches (CRM-03)', () => {
  const AD: ContactTouch = { at: '2026-12-01T10:00:00Z', orgId: 'o1', channel: 'cpc', campaignId: 'camp-1', campaignName: 'Spring sale', utmCampaign: 'spring-sale', source: 'google', medium: 'cpc', adRef: 'ad-42', path: '/spring' };
  const MAIL: ContactTouch = { at: '2026-12-05T10:00:00Z', orgId: 'o1', channel: 'email', campaignId: null, campaignName: null, utmCampaign: 'newsletter-12', source: 'newsletter', medium: 'email', path: '/blog' };
  const open = async (): Promise<HTMLElement> => {
    view();
    fireEvent.click(await screen.findByRole('button', { name: 'Campaign touches for Ada Lovelace' }));
    return screen.findByRole('dialog');
  };

  it('opens on demand for that contact, names the first and last touch and lists every touch newest first', async () => {
    api.getContactTouches.mockResolvedValue({ status: 'ok', first: AD, last: MAIL, touches: [AD, MAIL], total: 2, linkedSessions: 2 });
    view();
    await screen.findByRole('button', { name: 'Campaign touches for Ada Lovelace' });
    expect(api.getContactTouches, 'never fanned out across the list').not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Campaign touches for Ada Lovelace' }));
    const dialog = await screen.findByRole('dialog');
    expect(api.getContactTouches).toHaveBeenCalledWith('c1');
    const [first, last] = await within(dialog).findAllByTestId('touch-summary');
    expect(first!.textContent).toContain('First touch');
    expect(first!.textContent).toContain('Spring sale');
    expect(first!.textContent).toContain('google / cpc');
    expect(first!.textContent).toContain('Landed on /spring');
    expect(last!.textContent).toContain('Last touch');
    expect(last!.textContent).toContain('newsletter-12');
    const rows = within(dialog).getAllByTestId('touch-row');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('newsletter-12'), expect.stringContaining('ad-42')]);
  });

  it('with one touch, the first is named and no separate last', async () => {
    api.getContactTouches.mockResolvedValue({ status: 'ok', first: AD, last: AD, touches: [AD], total: 1, linkedSessions: 1 });
    const dialog = await open();
    expect(await within(dialog).findAllByTestId('touch-summary')).toHaveLength(1);
  });

  it.each([
    ['no linked visit', { status: 'ok' as const, first: null, last: null, touches: [], total: 0, linkedSessions: 0 }, /No visit is linked to this contact yet/],
    ['linked visits with no tag', { status: 'ok' as const, first: null, last: null, touches: [], total: 0, linkedSessions: 3 }, /carry no campaign tag/],
    ['a build that cannot read touches', { status: 'unavailable' as const }, /not available in this workspace/],
  ])('says so when there is %s', async (_name, body, text) => {
    api.getContactTouches.mockResolvedValue(body);
    const dialog = await open();
    expect(await within(dialog).findByText(text)).toBeTruthy();
    expect(within(dialog).queryAllByTestId('touch-row')).toHaveLength(0);
  });

  it('a failed read is said, never an empty list', async () => {
    api.getContactTouches.mockRejectedValue(new Error('down'));
    const dialog = await open();
    expect(await within(dialog).findByText(/Couldn’t load the touches/)).toBeTruthy();
  });
});

// ADR 1323 D5 (FRM-05) — a form never writes an existing contact, so the details its
// own submissions carry are offered here: read on open, accepted one by one or all at
// once, or dismissed, and a contact edited meanwhile is said, never written over.
describe('Contacts — new details from forms (FRM-05)', () => {
  const SUG: FormSuggestion = {
    submissionId: 's1', formId: 'f1', formTitle: 'Spring offer', submittedAt: '2026-12-05T10:00:00Z', contactVersion: 'v1',
    values: [
      { to: 'phone', label: 'Mobile', value: '+15559876543', current: '+15551234567' },
      { to: 'custom:tier', label: 'Plan', value: 'Bronze', current: 'Gold' },
    ],
  };
  const open = async (): Promise<HTMLElement> => {
    view();
    const button = await screen.findByRole('button', { name: 'Details Ada Lovelace sent in forms' });
    expect(api.getFormSuggestions, 'never fanned out across the list').not.toHaveBeenCalled();
    fireEvent.click(button);
    return screen.findByRole('dialog');
  };

  it('lists each new value beside what the contact holds, and accepts one value, then all, then dismisses', async () => {
    api.getFormSuggestions.mockResolvedValue([SUG]);
    api.acceptFormSuggestion.mockResolvedValue(ADA);
    api.dismissFormSuggestion.mockResolvedValue(undefined);
    const dialog = await open();
    expect(api.getFormSuggestions).toHaveBeenCalledWith('c1');
    const rows = await within(dialog).findAllByTestId('form-details-value');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^Phone\+15559876543Now: \+15551234567Use$/),
      expect.stringMatching(/^PlanBronzeNow: GoldUse$/),
    ]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use the new Phone' }));
    await waitFor(() => expect(api.acceptFormSuggestion).toHaveBeenCalledWith('c1', 's1', 'v1', ['phone']));
    expect(await within(dialog).findByRole('status')).toHaveProperty('textContent', 'Contact updated.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use all' }));
    await waitFor(() => expect(api.acceptFormSuggestion).toHaveBeenLastCalledWith('c1', 's1', 'v1', undefined));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(api.dismissFormSuggestion).toHaveBeenCalledWith('c1', 's1'));
  });

  it('a contact changed since the list was read is said, and the list re-read', async () => {
    api.getFormSuggestions.mockResolvedValue([SUG]);
    api.acceptFormSuggestion.mockRejectedValue(new CrmRequestError('stale', 409));
    const dialog = await open();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Use all' }));
    expect(await within(dialog).findByText(/changed since this list was loaded/)).toBeTruthy();
    await waitFor(() => expect(api.getFormSuggestions).toHaveBeenCalledTimes(2));
  });

  it('nothing new, and a failed read, are each said', async () => {
    api.getFormSuggestions.mockResolvedValue([]);
    expect(await within(await open()).findByText('No new details from forms.')).toBeTruthy();
    cleanup();
    api.getFormSuggestions.mockClear(); // the second open is a fresh page: no read before its click
    api.getFormSuggestions.mockRejectedValue(new Error('down'));
    expect(await within(await open()).findByText('The details from forms could not be loaded.')).toBeTruthy();
  });
});

