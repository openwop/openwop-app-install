/**
 * Forms optional intake reads must distinguish refusal/error from genuine empty.
 * Real FormDetailPage + formsClient + config; only fetch and feature discovery
 * are controlled. No source/API implementation mock or artificial owner state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { FormDef, IntakeBinding } from '../formsClient.js';
import i18n from '../../../i18n/index.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
}));

const { FormDetailPage } = await import('../FormDetailPage.js');
const binding: IntakeBinding = { listId: 'list-kept', titleField: 'name', requesterField: 'email', notesField: 'notes' };
const baseForm = (): FormDef => ({
  formId: 'f-intake', orgId: 'o-intake', title: 'Private intake fixture', status: 'draft',
  fields: [
    { key: 'name', label: 'Name', type: 'text', required: true },
    { key: 'email', label: 'Email', type: 'email', required: false },
    { key: 'notes', label: 'Notes', type: 'textarea', required: false },
  ],
  createToContact: false, createTicket: false, submitMessage: 'Private QA acknowledgement',
  createdAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z',
});
let stored: FormDef;
let listsStatus: number;
let rejectLists: boolean;
let lists: Array<{ id: string; name: string; orgId: string }>;
let requests: Array<{ path: string; method: string }>;
let patches: unknown[];

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  localStorage.clear();
  stored = baseForm();
  listsStatus = 200; rejectLists = false; lists = []; requests = []; patches = [];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'http://localhost');
    const method = init?.method ?? 'GET';
    requests.push({ path: url.pathname, method });
    if (url.pathname.endsWith('/priority-matrix/lists') && method === 'GET') {
      if (rejectLists) throw new TypeError('Controlled transport refusal');
      return listsStatus === 200
        ? response({ lists })
        : response({ error: { code: listsStatus === 404 ? 'not_found' : 'forbidden', details: { feature: 'priority-matrix' } } }, listsStatus);
    }
    if (url.pathname.endsWith('/forms/orgs/o-intake/forms/f-intake/submissions') && method === 'GET') {
      return response({ submissions: [], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
    }
    if (url.pathname.endsWith('/forms/orgs/o-intake/forms/f-intake')) {
      if (method === 'GET') return response(stored);
      if (method === 'PATCH') {
        if (typeof init?.body !== 'string') throw new Error('Expected actual JSON form update');
        const payload: unknown = JSON.parse(init.body);
        if (typeof payload !== 'object' || payload === null || !('title' in payload) || typeof payload.title !== 'string') {
          throw new Error('Expected actual form title in update');
        }
        patches.push(payload);
        stored = { ...stored, title: payload.title };
        return response(stored);
      }
    }
    throw new Error(`Unexpected controlled HTTP path: ${method} ${url.pathname}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function mount(): void {
  render(<MemoryRouter initialEntries={['/forms/f-intake?org=o-intake']}>
    <Routes><Route path="/forms/:formId" element={<FormDetailPage />} /></Routes>
  </MemoryRouter>);
}
function picker(): HTMLSelectElement {
  const element = screen.getByRole('combobox', { name: i18n.t('forms:intakeListLabel') });
  if (!(element instanceof HTMLSelectElement)) throw new Error('Expected real intake select');
  return element;
}
function saveButton(): HTMLButtonElement {
  const element = screen.getByRole('button', { name: i18n.t('common:save') });
  if (!(element instanceof HTMLButtonElement)) throw new Error('Expected real form Save');
  return element;
}

/** Low-level response is the causal entry; a high-level [] mock would hide it. */
describe('Forms intake availability through actual HTTP', () => {
  it.each([403, 404])('shows lookup failure rather than a false empty-org claim for HTTP %i', async (status) => {
    listsStatus = status;
    mount();
    await screen.findByText(i18n.t('forms:intakeListsFailed'));
    expect(screen.queryByText(i18n.t('forms:intakeNoLists'))).toBeNull();
    expect(await screen.findByRole('heading', { level: 1, name: 'Private intake fixture' })).toBeTruthy();
    expect(saveButton().disabled).toBe(false);
    expect(picker().value).toBe('');
    expect(requests.some((row) => row.path.endsWith('/priority-matrix/lists') && row.method === 'GET')).toBe(true);
    expect(requests.filter((row) => row.method !== 'GET')).toEqual([]);
  });

  it('renders a genuine successful empty-list read as empty', async () => {
    mount();
    await screen.findByText(i18n.t('forms:intakeNoLists'));
    expect(screen.queryByText(i18n.t('forms:intakeListsFailed'))).toBeNull();
    expect(picker().options.length).toBe(1);
    expect(picker().value).toBe('');
    expect(saveButton().disabled).toBe(false);
    expect(requests.filter((row) => row.method !== 'GET')).toEqual([]);
  });

  it('shows only lists from this form organization after a successful read', async () => {
    lists = [
      { id: 'own-list', name: 'Own intake list', orgId: 'o-intake' },
      { id: 'other-list', name: 'Other client list', orgId: 'other-org' },
    ];
    mount();
    await screen.findByRole('option', { name: 'Own intake list' });
    expect(screen.queryByRole('option', { name: 'Other client list' })).toBeNull();
    expect(screen.queryByText(i18n.t('forms:intakeNoLists'))).toBeNull();
    expect(screen.queryByText(i18n.t('forms:intakeListsFailed'))).toBeNull();
    expect(requests.filter((row) => row.method !== 'GET')).toEqual([]);
  });

  // Campaign Studio FRM-06 — the strict spam check is an opt-in the editor saves,
  // with its trade said beside the box. Sabotage (each run, each red): the box
  // not bound to the stored value; the save not sending it; the hint not tied
  // to the box.
  it('FRM-06: shows the stored strict spam check, says its trade, and saves a change', async () => {
    stored = { ...baseForm(), strictSpamCheck: true };
    mount();
    const box = await screen.findByRole('checkbox', { name: i18n.t('forms:strictSpamCheck') }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    // The trade is the box's description, so a screen reader hears it with the box.
    const hint = document.getElementById(box.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe(i18n.t('forms:strictSpamCheckHint'));
    expect(hint?.textContent).toMatch(/can also hold a real visitor/);
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(patches.length).toBe(1));
    expect(patches[0]).toMatchObject({ strictSpamCheck: false });
  });

  it('FRM-06: a form that never opted in shows the box unticked, and ticking it is saved', async () => {
    mount();
    const box = await screen.findByRole('checkbox', { name: i18n.t('forms:strictSpamCheck') }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    fireEvent.click(saveButton());
    await waitFor(() => expect(patches.length).toBe(1));
    expect(patches[0]).toMatchObject({ strictSpamCheck: true });
  });

  it.each([403, 404, 500])('keeps saved intake routing and ordinary editing intact after HTTP %i', async (status) => {
    listsStatus = status;
    stored = { ...baseForm(), intakeBinding: { ...binding } };
    const beforeFields = stored.fields;
    mount();
    await screen.findByText(i18n.t('forms:intakeListsFailed'));
    expect(picker().value).toBe(binding.listId);
    expect(screen.getByRole('option', { name: i18n.t('forms:intakeListUnknown') })).toBeTruthy();
    expect(screen.queryByText(i18n.t('forms:intakeNoLists'))).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: i18n.t('forms:titleLabel') }), { target: { value: 'Private renamed intake fixture' } });
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(patches.length).toBe(1));
    expect(patches[0]).toEqual({
      title: 'Private renamed intake fixture', fields: beforeFields,
      createToContact: false, createTicket: false, alertOnSubmission: false, strictSpamCheck: false, emailOptInField: null,
      submitMessage: 'Private QA acknowledgement', intakeBinding: binding,
    });
    await screen.findByRole('heading', { level: 1, name: 'Private renamed intake fixture' });
    expect(picker().value).toBe(binding.listId);
    const writes = requests.filter((row) => row.method !== 'GET');
    expect(writes).toHaveLength(1);
    expect(writes[0]?.method).toBe('PATCH');
    expect(writes[0]?.path).toMatch(/\/host\/openwop-app\/forms\/orgs\/o-intake\/forms\/f-intake$/);
  });

  it('keeps an HTTP server error distinct from a successful empty collection', async () => {
    listsStatus = 500;
    mount();
    await screen.findByText(i18n.t('forms:intakeListsFailed'));
    expect(screen.queryByText(i18n.t('forms:intakeNoLists'))).toBeNull();
    expect(saveButton().disabled).toBe(false);
    expect(requests.filter((row) => row.method !== 'GET')).toEqual([]);
  });

  it('keeps a transport rejection distinct from a successful empty collection', async () => {
    rejectLists = true;
    mount();
    await screen.findByText(i18n.t('forms:intakeListsFailed'));
    expect(screen.queryByText(i18n.t('forms:intakeNoLists'))).toBeNull();
    expect(saveButton().disabled).toBe(false);
    expect(requests.filter((row) => row.method !== 'GET')).toEqual([]);
  });
});
