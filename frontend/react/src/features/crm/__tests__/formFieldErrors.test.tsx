/**
 * CRM-UX-15 — a validation failure on a core form ATTACHES to its field.
 *
 * Before: `DealsTab` / `DealDetailPage` / `ContactsTab` raised `toast.error`
 * and left the field unmarked — a screen-reader user heard "Amount must be a
 * number" with no way to find which control, and a sighted one had to map the
 * toast back to a box. `ui/Field` already wires `aria-invalid` +
 * `aria-describedby` → the message (`PipelinesPage` used it in this same
 * feature); these tests pin that the core forms do too, and that focus MOVES
 * to the failed field. No request goes out.
 *
 * Sabotage-witnessed (wave-4 /grade-tests, w4g5-ffe-*): dropping the
 * `setAmountError` mark or the `amountRef` focus in DealsTab / DealDetailPage,
 * the amount input's clear-on-type, the currency-without-amount mark, the
 * email mark, the required custom-field marks, or the edit modal's focus each
 * turns its case red.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { createSubmit, openCreate } from '../__testing__/createDialog.js';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ContactFieldDef, Contact } from '../crmClient.js';
import type { Deal, Pipeline } from '../crmOrgClient.js';

type OrgApi = typeof import('../crmOrgClient.js');
type CrmApi = typeof import('../crmClient.js');

const org = vi.hoisted(() => ({
  listCompanies: vi.fn<OrgApi['listCompanies']>(),
  listDeals: vi.fn<OrgApi['listDeals']>(),
  listPipelines: vi.fn<OrgApi['listPipelines']>(),
  createDeal: vi.fn<OrgApi['createDeal']>(),
  getDeal: vi.fn<OrgApi['getDeal']>(),
  getCompany: vi.fn<OrgApi['getCompany']>(),
  updateDeal: vi.fn<OrgApi['updateDeal']>(),
  listActivities: vi.fn<OrgApi['listActivities']>(async () => []),
  listTasks: vi.fn<OrgApi['listTasks']>(async () => []),
}));
vi.mock('../crmOrgClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return { ...actual, ...org };
});
const crm = vi.hoisted(() => ({
  listContacts: vi.fn<CrmApi['listContacts']>(),
  listSegments: vi.fn<CrmApi['listSegments']>(async () => []),
  listContactFields: vi.fn<CrmApi['listContactFields']>(),
  createContact: vi.fn<CrmApi['createContact']>(),
  updateContactFields: vi.fn<CrmApi['updateContactFields']>(),
  getContactAccess: vi.fn<CrmApi['getContactAccess']>(),
}));
vi.mock('../crmClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return { ...actual, ...crm };
});
vi.mock('../../../featureToggles/FeatureAccessContext.js', async () => {
  const { makeFeatureAccess } = await import('../../../featureToggles/__testing__/makeFeatureAccess.js');
  return {
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
  };
});
vi.mock('../../../orgs/orgMembers.js', () => ({
  loadOrgMembers: vi.fn(async () => []),
  invalidateOrgMembers: vi.fn(),
}));
const toastError = vi.hoisted(() => vi.fn<(message: string) => void>());
vi.mock('../../../ui/toast.js', async (orig) => {
  const actual = await orig<{ toast: Record<string, unknown> }>();
  return { ...actual, toast: { ...actual.toast, error: toastError } };
});

import { DealsTab } from '../DealsTab.js';
import { DealDetailPage } from '../DealDetailPage.js';
import { ContactsTab } from '../ContactsTab.js';
import { CrmRequestError } from '../crmRequestError.js';

const PIPELINE: Pipeline = { pipelineId: 'p1', name: 'Sales', stages: [{ stageId: 's1', name: 'New', probability: 10 }] };
const DEAL: Deal = { dealId: 'd1', title: 'Globex expansion', pipelineId: 'p1', stageId: 's1', amount: 5000, currency: 'USD', status: 'open' };

/** The field's `aria-describedby` must resolve to an element carrying the message. */
function expectAttached(input: HTMLElement, message: RegExp): void {
  expect(input.getAttribute('aria-invalid')).toBe('true');
  const ids = (input.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
  expect(ids.length).toBeGreaterThan(0);
  const texts = ids.map((id) => document.getElementById(id)?.textContent ?? '');
  expect(texts.some((tx) => message.test(tx))).toBe(true);
  expect(document.activeElement).toBe(input);
}

beforeEach(() => {
  vi.resetAllMocks();
  window.localStorage.clear();
  org.listPipelines.mockResolvedValue([PIPELINE]);
  org.listDeals.mockResolvedValue([]);
  org.listCompanies.mockResolvedValue([]);
  org.getDeal.mockResolvedValue(DEAL);
  // DEAL has no companyId, so getCompany is never read.
  crm.listContacts.mockResolvedValue([]);
  crm.listContactFields.mockResolvedValue([]);
  crm.getContactAccess.mockResolvedValue({ canAssign: true, canAddUnassigned: true, clients: [], writableClients: null });
});
afterEach(cleanup);

describe('DealsTab create form (CRM-UX-15)', () => {
  // Red when: the add form shows over existing deals (the Campaign Studio board leads
  // with the deals), or New deal / Cancel stop opening and closing it.
  it('with deals listed, the form waits behind New deal', async () => {
    org.listDeals.mockResolvedValue([DEAL]);
    render(<MemoryRouter><DealsTab orgId="org:1" /></MemoryRouter>);
    // Wait for the deals to land: the form must stay closed over them.
    await screen.findAllByText('Globex expansion');
    expect(screen.queryByLabelText('Title')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'New deal' }));
    expect(screen.getByLabelText('Title')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Title')).toBeNull();
    expect(screen.getByRole('button', { name: 'New deal' })).toBeTruthy();
  });

  it('amount "abc": the AMOUNT field is aria-invalid, described by the message, focused; no createDeal', async () => {
    render(<MemoryRouter><DealsTab orgId="org:1" /></MemoryRouter>);
    await waitFor(() => expect(org.listPipelines).toHaveBeenCalled());
    await openCreate('New deal');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Big one' } });
    const amount = screen.getByLabelText('Amount');
    fireEvent.change(amount, { target: { value: 'abc' } });
    fireEvent.submit(amount.closest('form')!);
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expectAttached(amount, /must be a number/i);
    expect(org.createDeal).not.toHaveBeenCalled();
    // Typing again clears the mark.
    fireEvent.change(amount, { target: { value: '12' } });
    expect(amount.getAttribute('aria-invalid')).toBeNull();
  });

  it('currency with no amount attaches "needs an amount" to the AMOUNT field (where the fix goes)', async () => {
    render(<MemoryRouter><DealsTab orgId="org:1" /></MemoryRouter>);
    await waitFor(() => expect(org.listPipelines).toHaveBeenCalled());
    await openCreate('New deal');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Big one' } });
    fireEvent.change(screen.getByLabelText('Currency'), { target: { value: 'EUR' } });
    fireEvent.submit(screen.getByLabelText('Amount').closest('form')!);
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expectAttached(screen.getByLabelText('Amount'), /needs an amount/i);
    expect(org.createDeal).not.toHaveBeenCalled();
  });
});

// Campaign Studio CRM-12 — the lists carry an export control, named for what it exports.
describe('CRM-12 — export controls on the lists', () => {
  it('Deals and Contacts each offer "Export CSV"', async () => {
    const deals = render(<MemoryRouter><DealsTab orgId="org:1" /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: "Export this client's deals as a CSV file" })).toBeTruthy();
    deals.unmount();
    render(<MemoryRouter><ContactsTab /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Export all contacts as a CSV file' })).toBeTruthy();
  });
});

describe('DealDetailPage edit form (CRM-UX-15)', () => {
  it('amount "abc" on Save: the field is marked + focused; no updateDeal', async () => {
    render(
      <MemoryRouter initialEntries={['/crm/deals/d1?org=o1']}>
        <Routes><Route path="/crm/deals/:dealId" element={<DealDetailPage />} /></Routes>
      </MemoryRouter>,
    );
    const amount = await screen.findByLabelText('Amount');
    fireEvent.change(amount, { target: { value: 'abc' } });
    fireEvent.submit(amount.closest('form')!);
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expectAttached(amount, /must be a number/i);
    expect(org.updateDeal).not.toHaveBeenCalled();
  });
});

describe('ContactsTab email (CRM-UX-15)', () => {
  it('email "not-an-address": the EMAIL field is aria-invalid, described by the message, focused; no createContact', async () => {
    render(<MemoryRouter><ContactsTab /></MemoryRouter>);
    await waitFor(() => expect(crm.listContactFields).toHaveBeenCalled());
    await openCreate(/add contact/i);
    fireEvent.change(screen.getByLabelText(/^name$/i), { target: { value: 'Ada' } });
    const email = screen.getByLabelText('Email');
    fireEvent.change(email, { target: { value: 'not-an-address' } });
    fireEvent.click(createSubmit(/add contact/i));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expectAttached(email, /valid email/i);
    expect(crm.createContact).not.toHaveBeenCalled();
    // Typing again clears the mark.
    fireEvent.change(email, { target: { value: 'ada@example.com' } });
    expect(email.getAttribute('aria-invalid')).toBeNull();
  });
});

describe('ContactsTab at the plan\'s contact limit (ADR-1346)', () => {
  it('a refused add says the limit in the dialog, with the plan link, never "no access" or the server\'s English', async () => {
    crm.createContact.mockRejectedValue(new CrmRequestError('SERVER ENGLISH', 403, { reason: 'plan_limit_reached', limitKey: 'contacts', limit: 1000, count: 1000 }));
    render(<MemoryRouter><ContactsTab /></MemoryRouter>);
    const dialog = await openCreate(/add contact/i);
    fireEvent.change(screen.getByLabelText(/^name$/i), { target: { value: 'Ada' } });
    fireEvent.click(createSubmit(/add contact/i));
    await waitFor(() => expect(dialog.textContent).toContain('Contact limit reached: this workspace uses 1,000 of the 1,000 in your plan.'));
    expect(dialog.textContent).not.toContain('SERVER ENGLISH');
    expect(dialog.querySelector('a[href="/billing"]')?.textContent).toBe('See your plan');
  });

  it('says the workspace is over its plan only when the server says so', async () => {
    const { unmount } = render(<MemoryRouter><ContactsTab /></MemoryRouter>);
    await waitFor(() => expect(crm.getContactAccess).toHaveBeenCalled());
    expect(screen.queryByText(/your plan includes/)).toBeNull();
    unmount();
    crm.getContactAccess.mockResolvedValue({ canAssign: true, canAddUnassigned: true, clients: [], writableClients: null, overPlan: { limitKey: 'contacts', limit: 2, count: 4 } });
    render(<MemoryRouter><ContactsTab /></MemoryRouter>);
    expect(await screen.findByText(/This workspace has 4 contacts and your plan includes 2\./)).toBeTruthy();
  });
});

describe('ContactsTab required custom fields (CRM-UX-15)', () => {
  const DEFS: ContactFieldDef[] = [
    { defId: 'f1', key: 'tier', label: 'Tier', type: 'enum', required: false, options: ['Bronze', 'Gold'], createdAt: '2026-01-01T00:00:00Z' },
    { defId: 'f2', key: 'seats', label: 'Seats', type: 'number', required: true, createdAt: '2026-01-01T00:00:00Z' },
  ];

  it('Add contact with a required field empty: THAT input is aria-invalid + focused; no createContact', async () => {
    crm.listContactFields.mockResolvedValue(DEFS);
    render(<MemoryRouter><ContactsTab /></MemoryRouter>);
    await openCreate(/add contact/i);
    const seats = await screen.findByLabelText(/Seats/);
    fireEvent.change(screen.getByLabelText(/^name$/i), { target: { value: 'Ada' } });
    fireEvent.click(createSubmit(/add contact/i));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expectAttached(seats, /required/i);
    expect(crm.createContact).not.toHaveBeenCalled();
    // The optional field is NOT marked.
    expect(screen.getByLabelText(/Tier/).getAttribute('aria-invalid')).toBeNull();
  });

  it('the edit modal: saving with the required field cleared marks + focuses it inside the modal; no PATCH', async () => {
    crm.listContactFields.mockResolvedValue(DEFS);
    const ADA: Contact = { contactId: 'c1', tenantId: 't1', name: 'Ada Devine', stage: 'lead', customFields: { seats: 4 }, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
    crm.listContacts.mockResolvedValue([ADA]);
    render(<MemoryRouter><ContactsTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Ada Devine’s custom fields' }));
    const dialog = await screen.findByRole('dialog');
    const seats = dialog.querySelector<HTMLInputElement>('#crm-fields-c1-f2')!;
    expect(seats.value).toBe('4');
    fireEvent.change(seats, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expectAttached(seats, /required/i);
    expect(crm.updateContactFields).not.toHaveBeenCalled();
  });
});
