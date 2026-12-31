/**
 * ADR 0850 — the operator side of the forms capture boundary:
 *  D3  a held row offers Release (before Discard); releasing replaces the row
 *      with the delivered one and moves the held count; an erased row says so;
 *  D5  a burst-held row names its reason;
 *  D2  a REQUIRED checkbox is not offered as the email opt-in, and a stored
 *      conflict is named with both fixes, which clear the save blocker;
 *  D7  conditional visibility is authorable: the controller list is the EARLIER
 *      fields, a checkbox controller offers only ticked / not ticked, and a
 *      condition that can never be met blocks the save by name.
 *
 * Sabotages that redden it (grade-tests wave 8): a mistargeted release, not
 * replacing the row, not moving the held count, the wrong toast, Discard before
 * Release, a Discard not disabled while a release is in flight, the erased /
 * contended reason split, the burst reason key, `createTicket` default or save,
 * the required-checkbox opt-in filter, the stored-conflict exemption, either
 * opt-in fix, the opt-in blocker, later fields offered as controllers, extra
 * checkbox operators, the clear path, effective-key controllers, FRM2CD-4
 * ownership, and each `whenProblem` verdict.
 *
 * HONEST CEILING: the in-flight case cannot witness the `rowBusy` guard inside
 * the action callbacks on its own — the buttons are also `disabled`, so React
 * never dispatches the click (probe w8g3-a5-busy-guard stays green). The
 * `disabled` half is the one this case pins.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { FormsRequestError, type FormDef, type FormDisplay, type Submission } from '../formsClient.js';
import { whenProblem } from '../FieldWhenEditor.js';
import { displayProblem } from '../FormDisplaysEditor.js';
import { endingLinkOk, endingProblem, endingsForSave, followRename } from '../FormEndingsEditor.js';

/**
 * The ONE typed formsClient double (grade-tests wave 8): the REAL module is
 * spread in — so `FormsRequestError`, `FIELD_TYPES` and the URL helpers are the
 * shipped ones, not hand-kept copies that had drifted (no `number` type, no
 * `reason` on the error) — and every network function is replaced by a
 * `vi.fn` typed against the real signature, so a fixture that contradicts the
 * client type is a compile error rather than a silent green.
 */
type FC = typeof import('../formsClient.js');
const client = vi.hoisted(() => ({
  listOrgs: vi.fn<FC['listOrgs']>(), listForms: vi.fn<FC['listForms']>(), getForm: vi.fn<FC['getForm']>(),
  createForm: vi.fn<FC['createForm']>(), updateForm: vi.fn<FC['updateForm']>(), deleteForm: vi.fn<FC['deleteForm']>(),
  setFormStatus: vi.fn<FC['setFormStatus']>(), listIntakeLists: vi.fn<FC['listIntakeLists']>(),
  listSubmissionsPage: vi.fn<FC['listSubmissionsPage']>(), listSubmissions: vi.fn<FC['listSubmissions']>(),
  deleteSubmission: vi.fn<FC['deleteSubmission']>(), releaseSubmission: vi.fn<FC['releaseSubmission']>(),
  retrySubmissionContact: vi.fn<FC['retrySubmissionContact']>(), listDisplayPages: vi.fn<FC['listDisplayPages']>(),
  listFormTemplates: vi.fn<FC['listFormTemplates']>(), createFormFromTemplate: vi.fn<FC['createFormFromTemplate']>(),
  listContactFieldOptions: vi.fn<FC['listContactFieldOptions']>(),
  getAlertEmailStatus: vi.fn<FC['getAlertEmailStatus']>(),
}));
vi.mock('../formsClient.js', async (orig) => ({ ...(await orig<FC>()), ...client }));
const access = vi.hoisted(() => ({ listMembers: vi.fn<(typeof import('../../../client/accessClient.js'))['listMembers']>() }));
vi.mock('../../../client/accessClient.js', async (orig) => ({ ...(await orig<typeof import('../../../client/accessClient.js')>()), ...access }));
const chain = vi.hoisted(() => ({
  instantiateChain: vi.fn<(typeof import('../../../builder/persistence/backendStore.js'))['instantiateChain']>(),
  createHostEventBinding: vi.fn<(typeof import('../../../client/hostEventBindingsClient.js'))['createHostEventBinding']>(),
}));
vi.mock('../../../builder/persistence/backendStore.js', async (orig) => ({ ...(await orig<typeof import('../../../builder/persistence/backendStore.js')>()), instantiateChain: chain.instantiateChain }));
vi.mock('../../../client/hostEventBindingsClient.js', async (orig) => ({ ...(await orig<typeof import('../../../client/hostEventBindingsClient.js')>()), createHostEventBinding: chain.createHostEventBinding }));
const ui = vi.hoisted(() => ({ confirm: vi.fn<(typeof import('../../../ui/confirm.js'))['confirm']>() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../ui/confirm.js', () => ({ confirm: ui.confirm }));
vi.mock('../../../ui/toast.js', () => ({ toast: toasts }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
}));

const { FormDetailPage } = await import('../FormDetailPage.js');

const form = (over: Partial<FormDef> = {}): FormDef => ({
  formId: 'f1', orgId: 'o1', title: 'Contact Us', status: 'draft',
  fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
  createToContact: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  ...over,
});
const sub = (over: Partial<Submission> = {}): Submission => ({ submissionId: 's1', formId: 'f1', values: { name: 'Ada' }, createdAt: '2026-01-03T00:00:00.000Z', ...over });

const renderDetail = (tab?: 'analysis' | 'submissions') => render(
  <MemoryRouter initialEntries={[tab ? `/forms/f1?org=o1&tab=${tab}` : '/forms/f1?org=o1']}>
    <Routes><Route path="/forms/:formId" element={<FormDetailPage />} /></Routes>
  </MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  ui.confirm.mockResolvedValue(true);
  localStorage.clear();
  client.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Personal workspace' }]);
  client.getForm.mockResolvedValue(form());
  client.listIntakeLists.mockResolvedValue([]);
  client.listContactFieldOptions.mockResolvedValue([]);
  client.getAlertEmailStatus.mockResolvedValue([]);
  access.listMembers.mockResolvedValue([]);
  client.listDisplayPages.mockResolvedValue([{ pageId: 'p1', title: 'Home' }, { pageId: 'p2', title: 'Pricing' }]);
  client.listSubmissionsPage.mockResolvedValue({ submissions: [], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
});

describe('ADR 0330 correction 2026-12-15 — a lead that did not reach CRM', () => {
  const page = (over: Partial<Submission>) => ({ submissions: [sub({ error: 'contact_create_failed', ...over })], nextCursor: null, flaggedCount: 0, droppedCount: 0 });

  it('says it is being retried, and offers no button, while an automatic try is planned', async () => {
    client.listSubmissionsPage.mockResolvedValue(page({ sinkRetry: { attempts: 2, nextAt: '2026-01-03T00:05:00.000Z' } }));
    renderDetail('submissions');
    expect((await screen.findByText('Not in CRM yet, retrying')).className).toContain('chip--warning');
    expect(screen.getByText(/tried again automatically/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add to CRM again' })).toBeNull();
  });

  it('offers the retry once the tries are over (or predate them), and shows the outcome on the row', async () => {
    client.listSubmissionsPage.mockResolvedValue(page({}));
    client.retrySubmissionContact.mockResolvedValueOnce({ delivered: false, submission: sub({ error: 'contact_create_failed', sinkRetry: { attempts: 7 } }) });
    client.retrySubmissionContact.mockResolvedValueOnce({ delivered: true, submission: sub({ contactId: 'crm:1' }) });
    renderDetail('submissions');
    fireEvent.click(await screen.findByRole('button', { name: 'Add to CRM again' }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.stringMatching(/still couldn’t be added/)));
    expect(client.retrySubmissionContact).toHaveBeenCalledWith('o1', 'f1', 's1');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Add to CRM again' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Add to CRM again' }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('Added to CRM.'));
    expect(screen.queryByRole('button', { name: 'Add to CRM again' })).toBeNull();
  });

  it('never offers it for a failure that cannot pass, or for an erased person', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ error: 'no_contact_fields' }), sub({ submissionId: 's2', error: 'contact_create_failed', erasedAt: '2026-01-04T00:00:00.000Z' })], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
    renderDetail('submissions');
    await screen.findByText('no contact fields');
    expect(screen.queryByRole('button', { name: 'Add to CRM again' })).toBeNull();
  });
});

describe('ADR 0850 D3/D5 — held rows', () => {
  it('Release delivers the row, replaces it in place, and moves the held count', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ flagged: 'honeypot', values: { name: 'Real Person' } })], nextCursor: null, flaggedCount: 1, droppedCount: 0 });
    client.releaseSubmission.mockResolvedValue({ released: true, submission: sub({ values: { name: 'Real Person' }, contactId: 'crm:1', releasedAt: '2026-01-04T00:00:00.000Z' }) });
    renderDetail('submissions');
    const release = await screen.findByRole('button', { name: /^release$/i });
    const discard = screen.getByRole('button', { name: /^discard$/i });
    // The server's held count, before…
    expect(screen.getAllByText(/1 held for review/).length).toBeGreaterThan(0);
    // Recovery is offered first — it is the point of the quarantine.
    expect(release.compareDocumentPosition(discard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(release);
    await waitFor(() => expect(client.releaseSubmission).toHaveBeenCalledWith('o1', 'f1', 's1'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^release$/i })).toBeNull());
    expect(screen.getAllByText(/^Released$/).length).toBeGreaterThan(0);
    expect(toasts.success).toHaveBeenCalledWith(expect.stringMatching(/released and delivered/i));
    // …and after: 1 → 0 held, 0 dropped, so the abuse notice unmounts.
    await waitFor(() => expect(screen.queryAllByText(/held for review/)).toHaveLength(0));
  });

  it('a second click while a release is in flight sends nothing (FRM2UX-3)', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ flagged: 'honeypot' })], nextCursor: null, flaggedCount: 1, droppedCount: 0 });
    let settle: (v: Awaited<ReturnType<FC['releaseSubmission']>>) => void = () => undefined;
    client.releaseSubmission.mockReturnValue(new Promise((r) => { settle = r; }));
    renderDetail('submissions');
    const release = await screen.findByRole('button', { name: /^release$/i });
    fireEvent.click(release);
    await waitFor(() => expect(client.releaseSubmission).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole('button', { name: /^discard$/i }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: /^discard$/i }));
    fireEvent.click(release); // the literal second click (see the header ceiling)
    expect(client.deleteSubmission).not.toHaveBeenCalled();
    settle({ released: true, submission: sub({ releasedAt: '2026-01-04T00:00:00.000Z' }) });
    await waitFor(() => expect(screen.queryByRole('button', { name: /^release$/i })).toBeNull());
    expect(client.releaseSubmission).toHaveBeenCalledTimes(1);
  });

  it('an erased row is named as erased, not as a generic failure', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ flagged: 'guard' })], nextCursor: null, flaggedCount: 1, droppedCount: 0 });
    client.releaseSubmission.mockRejectedValueOnce(new FormsRequestError('releaseSubmission', 409, 'erased', 'submission_erased'));
    renderDetail('submissions');
    fireEvent.click(await screen.findByRole('button', { name: /^release$/i }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.stringMatching(/erased on request/i)));
  });

  it('a 409 that is a contended row is NOT reported as an erasure (FRM2CD-5)', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ flagged: 'guard' })], nextCursor: null, flaggedCount: 1, droppedCount: 0 });
    client.releaseSubmission.mockRejectedValueOnce(new FormsRequestError('releaseSubmission', 409, 'kept changing', 'contended'));
    renderDetail('submissions');
    fireEvent.click(await screen.findByRole('button', { name: /^release$/i }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(toasts.error).not.toHaveBeenCalledWith(expect.stringMatching(/erased on request/i));
  });

  it('a burst-held row names its reason', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ flagged: 'burst' })], nextCursor: null, flaggedCount: 1, droppedCount: 0 });
    renderDetail('submissions');
    const chip = await screen.findByText(/^Held$/, { selector: '.chip' });
    expect(chip.getAttribute('title')).toMatch(/burst/i);
  });
});

describe('issue 5960 — a clean row has its own Delete', () => {
  it('confirms that it cannot be undone, deletes, and removes the row', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ values: { name: 'Test Entry' } })], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
    client.deleteSubmission.mockResolvedValue(undefined);
    renderDetail('submissions');
    const del = await screen.findByRole('button', { name: /^delete submission$/i });
    // A clean row is not in the quarantine: no Release, no Discard.
    expect(screen.queryByRole('button', { name: /^release$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^discard$/i })).toBeNull();
    fireEvent.click(del);
    await waitFor(() => expect(client.deleteSubmission).toHaveBeenCalledWith('o1', 'f1', 's1'));
    const asked = ui.confirm.mock.calls[0]![0];
    expect(asked.danger).toBe(true);
    expect(asked.body).toMatch(/can’t be undone/);
    expect(asked.body).toMatch(/CRM contact/);
    await waitFor(() => expect(screen.queryByText('Test Entry')).toBeNull());
    expect(toasts.success).toHaveBeenCalledWith(expect.stringMatching(/submission deleted/i));
  });

  it('a declined confirm deletes nothing', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub()], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
    ui.confirm.mockResolvedValue(false);
    renderDetail('submissions');
    fireEvent.click(await screen.findByRole('button', { name: /^delete submission$/i }));
    await waitFor(() => expect(ui.confirm).toHaveBeenCalled());
    expect(client.deleteSubmission).not.toHaveBeenCalled();
  });

  it('a legal hold is named, and the row stays', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ values: { name: 'Real Lead' } })], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
    client.deleteSubmission.mockRejectedValueOnce(new FormsRequestError('deleteSubmission', 409, 'legal hold', 'legal_hold'));
    renderDetail('submissions');
    fireEvent.click(await screen.findByRole('button', { name: /^delete submission$/i }));
    // The page's own copy, not the server detail echoed by the generic failure toast.
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.stringMatching(/so its submissions can’t be deleted/)));
    expect(screen.getAllByText('Real Lead').length).toBeGreaterThan(0);
  });

  it('a held row keeps Release and Discard, and gets no second Delete', async () => {
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ flagged: 'honeypot' })], nextCursor: null, flaggedCount: 1, droppedCount: 0 });
    renderDetail('submissions');
    await screen.findByRole('button', { name: /^discard$/i });
    expect(screen.queryByRole('button', { name: /^delete submission$/i })).toBeNull();
  });
});

describe('ADR 0850 D1 — the support-ticket opt-in (user decision: per form, default off)', () => {
  it('starts unticked on a form without the flag, and saves `createTicket: true` once ticked', async () => {
    client.updateForm.mockResolvedValue(form({ createTicket: true }));
    renderDetail();
    const box = await screen.findByRole('checkbox', { name: /create a support ticket/i });
    expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    expect(client.updateForm.mock.calls[0]![2]).toMatchObject({ createTicket: true });
  });
});

// ADR 0330 addition A1 (FRM-11) — who a form tells, and the email copy.
describe('ADR 0330 A1 — the people a form tells', () => {
  it('lists signed-in members, keeps a removed one visible, and saves the list and the email choice', async () => {
    const member = (subject: string | undefined, displayName: string) => ({ memberId: `m-${displayName}`, orgId: 'o1', tenantId: 't', ...(subject ? { subject } : {}), displayName, roles: ['viewer'], teamIds: [], createdAt: '', updatedAt: '' });
    access.listMembers.mockResolvedValue([member('u:ann', 'Ann'), member(undefined, 'Invited'), member('u:bo', 'Bo')]);
    client.getForm.mockResolvedValue(form({ alertOnSubmission: true, alertUserIds: ['u:gone'] }));
    client.updateForm.mockResolvedValue(form());
    renderDetail();
    expect(await screen.findByRole('checkbox', { name: 'Ann' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Invited' })).toBeNull(); // never signed in: cannot be told
    expect((screen.getByRole('checkbox', { name: 'u:gone (no longer a member)' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bo' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'u:gone (no longer a member)' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Also send an email' }));
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    expect(client.updateForm.mock.calls[0]![2]).toMatchObject({ alertUserIds: ['u:bo'], alertEmail: true });
    expect(client.getAlertEmailStatus).not.toHaveBeenCalled(); // the saved form had no email copy
  });

  it('says so when it cannot tell whose email copy will be sent', async () => {
    client.getForm.mockResolvedValue(form({ alertOnSubmission: true, alertUserIds: ['u:ann'], alertEmail: true }));
    access.listMembers.mockResolvedValue([]);
    client.getAlertEmailStatus.mockRejectedValue(new Error('down'));
    renderDetail();
    expect(await screen.findByText(/could not check who has email notifications/)).toBeTruthy();
  });

  it('names the people whose email copy will not be sent', async () => {
    access.listMembers.mockResolvedValue([{ memberId: 'm-ann', orgId: 'o1', tenantId: 't', subject: 'u:ann', displayName: 'Ann', roles: ['viewer'], teamIds: [], createdAt: '', updatedAt: '' }]);
    client.getForm.mockResolvedValue(form({ alertOnSubmission: true, alertUserIds: ['u:ann', 'u:cy'], alertEmail: true }));
    client.getAlertEmailStatus.mockResolvedValue([{ userId: 'u:ann', emailOn: false }, { userId: 'u:cy', emailOn: true }]);
    renderDetail();
    expect(await screen.findByText('No email will reach Ann: their email notifications are off. They still get the in-app notice.')).toBeTruthy();
  });
});

// ADR 0330 addition A3 (FRM-11) — new responses posted to a Slack channel.
describe('ADR 0330 A3 — post new responses to Slack', () => {
  it('makes the chain copy with this form and channel, binds it to the response event, and says where to manage it', async () => {
    client.getForm.mockResolvedValue(form());
    chain.instantiateChain.mockResolvedValue({ workflowId: 'wf-slack', nodeCount: 6 });
    chain.createHostEventBinding.mockResolvedValue({ bindingId: 'b1', eventType: 'host.forms.submission.created', workflowId: 'wf-slack', enabled: true } as Awaited<ReturnType<typeof chain.createHostEventBinding>>);
    renderDetail();
    fireEvent.change(await screen.findByLabelText('Post new responses to a Slack channel'), { target: { value: ' #leads ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set up' }));
    expect(await screen.findByText(/New responses will post to #leads\./)).toBeTruthy();
    expect(chain.instantiateChain).toHaveBeenCalledWith('forms-intake.notify-chat', { formId: form().formId, channel: '#leads' }, expect.any(String));
    expect(chain.createHostEventBinding).toHaveBeenCalledWith({ eventType: 'host.forms.submission.created', workflowId: 'wf-slack' });
    expect(screen.getByRole('link', { name: 'Pause or remove it under Event bindings' }).getAttribute('href')).toBe('/event-bindings');
  });

  it('says so when it cannot be set up, and binds nothing', async () => {
    client.getForm.mockResolvedValue(form());
    chain.instantiateChain.mockRejectedValue(new Error('forbidden_scope'));
    chain.createHostEventBinding.mockClear();
    renderDetail();
    fireEvent.change(await screen.findByLabelText('Post new responses to a Slack channel'), { target: { value: '#leads' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set up' }));
    expect(await screen.findByText(/It could not be set up\./)).toBeTruthy();
    expect(chain.createHostEventBinding).not.toHaveBeenCalled();
  });
});

// ADR 1323 D5 (FRM-05) — which answer fills what on a new contact.
describe('ADR 1323 D5 — the contact map', () => {
  it('a failed contact-field read says so, and never calls a saved field deleted', async () => {
    client.getForm.mockResolvedValue(form({ createToContact: true, contactMap: [{ field: 'name', to: 'custom:tier' }] }));
    client.listContactFieldOptions.mockRejectedValue(new Error('down'));
    renderDetail();
    expect(await screen.findByText(/contact fields could not be loaded/)).toBeTruthy();
    expect(screen.queryByText(/deleted contact field/)).toBeNull();
    expect(within(screen.getByTestId('contact-map-row')).getByRole('option', { name: 'tier' })).toBeTruthy();
  });

  it('offers only targets a question can fill, sends the map once it changed, and never otherwise', async () => {
    client.getForm.mockResolvedValue(form({ fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'mobile', label: 'Mobile', type: 'tel', required: false },
      { key: 'plan', label: 'Plan', type: 'select', options: ['a', 'b'], required: false },
    ] }));
    client.listContactFieldOptions.mockResolvedValue([{ key: 'tier', label: 'Tier', type: 'enum' }, { key: 'note', label: 'Note', type: 'string' }]);
    client.updateForm.mockResolvedValue(form());
    renderDetail();
    expect(await screen.findByText(/No rows: a new contact gets the first email question/)).toBeTruthy();
    // An unrelated save does not send the map (a contact field deleted since must not block it).
    fireEvent.change(screen.getByDisplayValue('Contact Us'), { target: { value: 'Contact us now' } });
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(client.updateForm).toHaveBeenCalledTimes(1));
    expect(client.updateForm.mock.calls[0]![2]).not.toHaveProperty('contactMap');

    fireEvent.click(screen.getByRole('button', { name: 'Add a row' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Question for row 1' }), { target: { value: 'mobile' } });
    const target = screen.getByRole('combobox', { name: 'Contact field for row 1' });
    await waitFor(() => expect(within(target).queryByRole('option', { name: 'Note' })).toBeTruthy());
    // A phone question can be a phone or a text field, never a name, an email or a choice.
    expect(within(target).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose a contact field', 'Phone', 'Note']);
    fireEvent.change(target, { target: { value: 'phone' } });
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(client.updateForm).toHaveBeenCalledTimes(2));
    expect(client.updateForm.mock.calls[1]![2]).toMatchObject({ contactMap: [{ field: 'mobile', to: 'phone' }] });
  });
});

describe('ADR 0850 D2 — consent is never a condition of submitting', () => {
  const fields: FormDef['fields'] = [
    { key: 'email', label: 'Email', type: 'email', required: true },
    { key: 'agree', label: 'I agree', type: 'checkbox', required: true },
    { key: 'news', label: 'News please', type: 'checkbox', required: false },
  ];

  it('a required checkbox is not offered as the opt-in', async () => {
    client.getForm.mockResolvedValue(form({ fields }));
    renderDetail();
    const picker = await screen.findByLabelText(/email opt-in field/i);
    const options = within(picker).getAllByRole('option').map((o) => o.textContent);
    expect(options.some((o) => /News please/.test(o ?? ''))).toBe(true);
    expect(options.some((o) => /I agree/.test(o ?? ''))).toBe(false);
  });

  it('a stored conflict is named with both fixes; making it optional clears it', async () => {
    client.getForm.mockResolvedValue(form({ fields, emailOptInField: 'agree' }));
    renderDetail();
    expect(await screen.findByText(/consent has to be optional/i)).toBeTruthy();
    // BOTH fixes are offered in place.
    expect(screen.getByRole('button', { name: /stop using it as the opt-in/i })).toBeTruthy();
    // The stored conflict alone does not block the save (FRM2-1): only a move INTO it does.
    expect(screen.queryByText(/fix these before saving:.*opt-in checkbox is required/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /make it optional/i }));
    await waitFor(() => expect(screen.queryByText(/consent has to be optional/i)).toBeNull());
  });

  it('designating a required checkbox is a named save blocker', async () => {
    client.getForm.mockResolvedValue(form({ fields, emailOptInField: 'news' }));
    renderDetail();
    const required = await screen.findAllByRole('checkbox', { name: /required/i });
    // The third field (`news`, the designated opt-in) made required.
    fireEvent.click(required[2]!);
    // The SAVE BLOCKER, not just the notice (whose copy also says "set as required").
    expect((await screen.findAllByText(/fix these before saving:.*opt-in checkbox is required/i)).length).toBeGreaterThan(0);
  });
});

describe('ADR 0850 D7 — conditional visibility is authorable', () => {
  it('offers only EARLIER fields, and a checkbox controller only ticked / not ticked', async () => {
    client.getForm.mockResolvedValue(form({ fields: [
      { key: 'agree', label: 'Agree', type: 'checkbox', required: false },
      { key: 'details', label: 'Details', type: 'text', required: false },
      { key: 'later', label: 'Later', type: 'text', required: false },
    ] }));
    renderDetail();
    const controller = await screen.findByLabelText(/show this field .*Details/i);
    // Judged AFTER load (it used to run before the page rendered anything, so it
    // could not fail): the first field has nothing earlier, so no editor…
    expect(screen.queryByLabelText(/show this field .*Agree/i)).toBeNull();
    // …and Details offers "always" plus the EARLIER field only — never `later`.
    expect(within(controller).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['', 'agree']);
    fireEvent.change(controller, { target: { value: 'agree' } });
    const op = await screen.findByLabelText(/rule for showing .Details/i);
    const ops = within(op).getAllByRole('option').map((o) => o.textContent);
    expect(ops).toEqual(['is ticked', 'is not ticked']);
    expect(screen.queryByLabelText(/value that shows .Details/i)).toBeNull();
  });

  it('a stored condition with nothing earlier keeps a clearable control (FRM2UX-1)', async () => {
    client.getForm.mockResolvedValue(form({ fields: [
      { key: 'details', label: 'Details', type: 'text', required: false, when: { type: 'truthy', left: 'fields.gone' } },
    ] }));
    renderDetail();
    const controller = await screen.findByLabelText(/show this field .*Details/i);
    expect((await screen.findAllByText(/depends on a field that is missing/i)).length).toBeGreaterThan(0);
    fireEvent.change(controller, { target: { value: '' } });
    await waitFor(() => expect(screen.queryByText(/depends on a field that is missing/i)).toBeNull());
  });

  it('an auto-keyed earlier field is still a controller, under the key it will be saved with (FRM2UX-4)', async () => {
    client.getForm.mockResolvedValue(form({ fields: [
      { key: 'plan', label: 'Plan', type: 'text', required: false },
      { key: 'notes', label: 'Notes', type: 'text', required: false },
    ] }));
    renderDetail();
    // Clear the first field's key: it saves as slug("Plan") = "plan" either way.
    const keys = await screen.findAllByLabelText(/^field key/i);
    fireEvent.change(keys[0]!, { target: { value: '' } });
    const controller = await screen.findByLabelText(/show this field .*Notes/i);
    expect(within(controller).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toContain('plan');
  });

  it('typing through ANOTHER field\'s key does not retarget that field\'s dependents (FRM2CD-4)', async () => {
    client.getForm.mockResolvedValue(form({ fields: [
      { key: 'x', label: 'X', type: 'text', required: false },
      { key: 'email', label: 'Email', type: 'text', required: false },
      { key: 'notes', label: 'Notes', type: 'text', required: false, when: { type: 'truthy', left: 'fields.email' } },
    ] }));
    renderDetail();
    const keys = await screen.findAllByLabelText(/^field key/i);
    fireEvent.change(keys[0]!, { target: { value: 'email' } });
    fireEvent.change(keys[0]!, { target: { value: 'email2' } });
    const controller = await screen.findByLabelText(/show this field .*Notes/i);
    expect((controller as HTMLSelectElement).value).toBe('email');
  });

  it('whenProblem names a condition that can never be met, and spares one that works', () => {
    const base = [
      { key: 'kind', type: 'select' as const, options: ['a', 'b'] },
      { key: 'ok', type: 'checkbox' as const },
    ];
    expect(whenProblem([...base, { key: 'x', type: 'text', when: { type: 'equals', left: 'fields.kind', right: 'a' } }], 2)).toBeNull();
    expect(whenProblem([...base, { key: 'x', type: 'text', when: { type: 'equals', left: 'fields.kind', right: 'gone' } }], 2)).toBe('option');
    expect(whenProblem([...base, { key: 'x', type: 'text', when: { type: 'equals', left: 'fields.ok', right: 'yes' } }], 2)).toBe('operator');
    // A pack template's checkbox `equals true` matches the boolean a checkbox submits.
    expect(whenProblem([...base, { key: 'x', type: 'text', when: { type: 'equals', left: 'fields.ok', right: true } }], 2)).toBeNull();
    // A multiple choice is a list: only "contains" one of its options can be met.
    const tools = { key: 'tools', type: 'multiselect' as const, options: ['CRM', 'Email'] };
    const onTools = (type: 'equals' | 'contains', right: string) => whenProblem([tools, { key: 'x', type: 'text', when: { type, left: 'fields.tools', right } }], 1);
    expect([onTools('equals', 'CRM'), onTools('contains', 'CRM'), onTools('contains', 'gone')]).toEqual(['operator', null, 'option']);
    expect(whenProblem([{ key: 'x', type: 'text', when: { type: 'truthy', left: 'fields.later' } }, { key: 'later', type: 'text' }], 0)).toBe('controller');
  });
});

// Campaign Studio FRM-11 — the per-form response alert. Sabotages (each run, each
// red): the box not seeded from the saved form reds 2; the flag not sent on save
// reds 1 and 2; the explanation shown while off reds 1.
// Campaign Studio FRM-03 — endings chosen by answer. Sabotage (run, each red):
// endings not sent on save; an empty link sent; a broken ending saved; a rename
// leaving the ending behind; a question after... (any question may be chosen)
// limited to earlier ones; the stored endings not loaded; a non-https link passing.
describe('FRM-03 — endings chosen by answer', () => {
  const FIELDS: FormDef['fields'] = [
    { key: 'size', label: 'Team size', type: 'select', required: true, options: ['Small', 'Large'] },
    { key: 'agree', label: 'Agree', type: 'checkbox', required: false },
    { key: 'notes', label: 'Notes', type: 'text', required: false },
  ];
  const large = { when: { type: 'equals' as const, left: 'fields.size', right: 'Large' }, message: 'Sales will call.' };
  const save = (): void => { fireEvent.click(screen.getByRole('button', { name: /^save/i })); };

  it('pure rules: what blocks an ending, what is sent, and how a rename is followed', () => {
    expect(endingProblem(FIELDS, large)).toBeNull();
    expect(endingProblem(FIELDS, { ...large, when: { ...large.when, left: 'fields.gone' } })).toBe('controller');
    expect(endingProblem(FIELDS, { ...large, when: { ...large.when, right: 'Huge' } })).toBe('option');
    expect(endingProblem(FIELDS, { when: { type: 'contains', left: 'fields.notes', right: ' ' }, message: 'x' })).toBe('value');
    expect(endingProblem(FIELDS, { when: { type: 'equals', left: 'fields.agree', right: 'yes' }, message: 'x' })).toBe('operator');
    // The LAST question is as good as the first: an ending is judged after every answer.
    expect(endingProblem(FIELDS, { when: { type: 'contains', left: 'fields.notes', right: 'urgent' }, message: 'x' })).toBeNull();
    expect(endingProblem(FIELDS, { ...large, message: '  ' })).toBe('message');
    expect(endingProblem(FIELDS, { ...large, message: 'x'.repeat(2_001) })).toBe('message');
    expect(endingProblem(FIELDS, { ...large, linkUrl: 'http://example.com' })).toBe('link');
    expect(['', undefined, ' https://example.com/a '].map(endingLinkOk)).toEqual([true, true, true]);
    expect(['example.com', 'javascript:alert(1)', 'https://u:p@example.com', `https://example.com/${'a'.repeat(2_000)}`].map(endingLinkOk)).toEqual([false, false, false, false]);
    expect(endingsForSave([{ ...large, message: ' Hi ', linkUrl: '  ' }, { ...large, linkUrl: ' https://example.com ' }]))
      .toEqual([{ when: large.when, message: 'Hi' }, { when: large.when, message: 'Sales will call.', linkUrl: 'https://example.com' }]);
    // FRM-03 redirect: needs a link; sent only with one; never sent as false.
    expect(endingProblem(FIELDS, { ...large, redirect: true })).toBe('redirect');
    expect(endingProblem(FIELDS, { ...large, redirect: true, linkUrl: 'https://client.example/x' })).toBeNull();
    expect(endingsForSave([{ ...large, redirect: true, linkUrl: ' https://client.example/x ' }, { ...large, redirect: false, linkUrl: 'https://client.example/y' }, { ...large, redirect: true, linkUrl: ' ' }]))
      .toEqual([{ when: large.when, message: 'Sales will call.', linkUrl: 'https://client.example/x', redirect: true }, { when: large.when, message: 'Sales will call.', linkUrl: 'https://client.example/y' }, { when: large.when, message: 'Sales will call.' }]);
    expect(followRename([large, { ...large, when: { type: 'truthy', left: 'fields.agree' } }], 'size', 'team')[0]!.when.left).toBe('fields.team');
    expect(followRename([large, { ...large, when: { type: 'truthy', left: 'fields.agree' } }], 'size', 'team')[1]!.when.left).toBe('fields.agree');
  });

  it('adds an ending on any question and saves it', async () => {
    client.getForm.mockResolvedValue(form({ fields: FIELDS }));
    client.updateForm.mockResolvedValue(form({ fields: FIELDS }));
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'Add an ending' }));
    const question = screen.getByLabelText('Question for ending 1');
    expect(within(question).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['size', 'agree', 'notes']);
    // A new ending has no message yet: it is named, and the save is blocked.
    expect(screen.getByTestId('form-ending-problem').textContent).toBe('This ending needs a message of up to 2,000 characters.');
    expect(screen.getByText(/Ending 1 is not complete/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Value for ending 1'), { target: { value: 'Large' } });
    fireEvent.change(within(screen.getByTestId('form-ending')).getByLabelText('Message'), { target: { value: ' Sales will call. ' } });
    fireEvent.change(within(screen.getByTestId('form-ending')).getByLabelText(/Link to offer/), { target: { value: 'http://example.com' } });
    expect(screen.getByTestId('form-ending-problem').textContent).toBe('The link must be a full https:// address with no user name or password.');
    fireEvent.change(within(screen.getByTestId('form-ending')).getByLabelText(/Link to offer/), { target: { value: '' } });
    expect(screen.queryByTestId('form-ending-problem')).toBeNull();
    save();
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    expect(client.updateForm.mock.calls[0]![2].endings).toEqual([{ when: { type: 'equals', left: 'fields.size', right: 'Large' }, message: 'Sales will call.' }]);
  });

  it('opens with the stored endings, follows a key rename, and removing one saves the rest', async () => {
    const stored = [large, { when: { type: 'truthy' as const, left: 'fields.agree' }, message: 'Thanks for agreeing.', linkUrl: 'https://example.com/next' }];
    client.getForm.mockResolvedValue(form({ fields: FIELDS, endings: stored }));
    client.updateForm.mockResolvedValue(form({ fields: FIELDS, endings: stored }));
    renderDetail();
    await screen.findByLabelText('Question for ending 2');
    const cards = screen.getAllByTestId('form-ending');
    expect((within(cards[1]!).getByLabelText('Message') as HTMLInputElement).value).toBe('Thanks for agreeing.');
    expect((within(cards[1]!).getByLabelText(/Link to offer/) as HTMLInputElement).value).toBe('https://example.com/next');
    expect(within(screen.getByLabelText('Rule for ending 2')).getAllByRole('option').map((o) => o.textContent)).toEqual(['is ticked', 'is not ticked']);
    // Rename the first question's key: its ending follows.
    fireEvent.change(screen.getByDisplayValue('size'), { target: { value: 'team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove ending 2' }));
    expect(screen.getAllByTestId('form-ending')).toHaveLength(1);
    save();
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    const sent = client.updateForm.mock.calls[0]![2];
    expect(sent.endings).toEqual([{ when: { type: 'equals', left: 'fields.team', right: 'Large' }, message: 'Sales will call.' }]);
    expect(sent.fields![0]!.key).toBe('team');
  });

  it('at ten no more can be added; removing them all clears them, and a form that never had one sends none', async () => {
    client.getForm.mockResolvedValue(form({ fields: FIELDS, endings: Array.from({ length: 10 }, () => large) }));
    client.updateForm.mockResolvedValue(form());
    renderDetail();
    expect(((await screen.findByRole('button', { name: 'Add an ending' })) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('A form can have up to 10 endings.')).toBeTruthy();
    for (let n = 10; n >= 1; n--) fireEvent.click(screen.getByRole('button', { name: `Remove ending ${n}` }));
    expect((screen.getByRole('button', { name: 'Add an ending' }) as HTMLButtonElement).disabled).toBe(false);
    save();
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    expect(client.updateForm.mock.calls[0]![2].endings).toEqual([]);

    // A form that never had an ending saves exactly as it did before endings existed.
    cleanup(); client.updateForm.mockClear();
    client.getForm.mockResolvedValue(form({ fields: FIELDS }));
    renderDetail();
    fireEvent.change(await screen.findByDisplayValue('Contact Us'), { target: { value: 'Renamed' } });
    save();
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    expect('endings' in client.updateForm.mock.calls[0]![2]).toBe(false);
  });
});

describe('FRM-11 — notify the creator of each new response (per form, default off)', () => {
  it('opens on Build; Submissions holds the inbox and Analysis the stopping points, and the tab lives in the address', async () => {
    renderDetail();
    expect(await screen.findByRole('heading', { name: /edit form/i })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Submissions' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Build' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: 'Submissions' }));
    expect(await screen.findByRole('heading', { name: 'Submissions' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /edit form/i })).toBeNull();
  });

  it('1. starts unticked, explains itself once ticked, and saves `alertOnSubmission: true`', async () => {
    client.updateForm.mockResolvedValue(form({ alertOnSubmission: true }));
    renderDetail();
    const box = await screen.findByRole('checkbox', { name: /notify the form’s creator/i });
    expect((box as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText(/never includes the answers/)).toBeNull();
    fireEvent.click(box);
    expect(screen.getByText(/never includes the answers/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    expect(client.updateForm.mock.calls[0]![2]).toMatchObject({ alertOnSubmission: true });
  });

  it('2. a form saved with the alert on opens ticked, and unticking saves `false`', async () => {
    client.getForm.mockResolvedValue(form({ alertOnSubmission: true }));
    client.updateForm.mockResolvedValue(form());
    renderDetail();
    const box = await screen.findByRole('checkbox', { name: /notify the form’s creator/i });
    expect((box as HTMLInputElement).checked).toBe(true);
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    expect(client.updateForm.mock.calls[0]![2]).toMatchObject({ alertOnSubmission: false });
  });
});


describe('ADR 1323 D1 — a field that changes kind loses the settings its new kind cannot carry', () => {
  it('to hidden: not required, no condition, help, sensitivity, error text or radio look; its link parameter is saved', async () => {
    client.getForm.mockResolvedValue(form({ fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'size', label: 'Size', type: 'select', required: true, options: ['S', 'M'], display: 'radio', description: 'Pick one', sensitivity: 'health', errorMessage: 'Choose a size.', when: { type: 'truthy', left: 'fields.name' } },
      { key: 'tier', label: 'Tier', type: 'select', required: false, options: ['A'], display: 'radio' },
    ] }));
    client.updateForm.mockImplementation(async (_o, _f, patch) => form(patch as Partial<FormDef>));
    renderDetail();
    const kinds = await screen.findAllByRole('combobox', { name: 'Field type' });
    fireEvent.change(kinds[1]!, { target: { value: 'hidden' } });
    fireEvent.change(kinds[2]!, { target: { value: 'text' } });
    fireEvent.change(await screen.findByRole('textbox', { name: 'Link parameter for “Size”' }), { target: { value: 'utm_term' } });
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    const [, size, tier] = client.updateForm.mock.calls[0]![2].fields!;
    expect(size).toMatchObject({ key: 'size', type: 'hidden', required: false, hidden: { param: 'utm_term' } });
    for (const gone of ['when', 'description', 'sensitivity', 'errorMessage', 'display']) expect(size).not.toHaveProperty(gone);
    expect(tier).toMatchObject({ key: 'tier', type: 'text' });
    expect(tier).not.toHaveProperty('display');
  });
});

describe('ADR 1323 D2 — consent words on a checkbox', () => {
  it('edits the words, shows their version, drops them when the field stops being a checkbox, and shows each response\'s evidence', async () => {
    client.getForm.mockResolvedValue(form({ fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'news', label: 'Email me news', type: 'checkbox', required: false, consent: { text: 'Old words.', version: 2, textHash: 'h' } },
      { key: 'terms', label: 'Terms', type: 'checkbox', required: false, consent: { text: 'Terms words.', version: 1, textHash: 'k' } },
    ] }));
    client.listSubmissionsPage.mockResolvedValue({ submissions: [sub({ values: { name: 'Ada', news: true }, consents: [{ field: 'news', version: 2, given: true, at: '2026-01-03T00:00:00.000Z' }] })], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
    client.updateForm.mockImplementation(async (_o, _f, patch) => form(patch as Partial<FormDef>));
    renderDetail();
    const words = await screen.findByRole('textbox', { name: 'Consent wording for “Email me news”' });
    expect(screen.getAllByText(/^Version 2\./).length).toBe(1);
    fireEvent.change(words, { target: { value: 'New words.' } });
    fireEvent.change(screen.getAllByRole('combobox', { name: 'Field type' })[2]!, { target: { value: 'text' } });
    // The evidence is on the Submissions tab; the unsaved edit survives the switch.
    fireEvent.click(screen.getByRole('tab', { name: 'Submissions' }));
    expect(await screen.findByText('Consent: Email me news')).toBeTruthy();
    expect(screen.getByText('Given (version 2)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    const [, news, terms] = (client.updateForm.mock.calls[0]![2] as unknown as { fields: Array<Record<string, unknown>> }).fields;
    expect((news!.consent as { text: string }).text).toBe('New words.');
    expect(terms).toMatchObject({ key: 'terms', type: 'text' });
    expect(terms).not.toHaveProperty('consent');
  });
});

// FRM-10 (ADR-1324 P1) — "Where it shows". Red when: a new display starts switched on;
// an incomplete one can be saved; a live form starts opening over pages unasked; a
// failed page read looks like "no pages".
describe('FRM-10 — where a form shows', () => {
  const shows = (over: Partial<FormDisplay> = {}): FormDisplay => ({ displayId: 'd1', enabled: true, as: 'popup', pages: { all: true }, trigger: { kind: 'delay', seconds: 15 }, audience: 'everyone', everyDays: 30, ...over });
  const editor = async (): Promise<ReturnType<typeof within>> => within(await screen.findByTestId('form-displays'));
  const saveButton = (): HTMLButtonElement => screen.getByRole('button', { name: /^save/i }) as HTMLButtonElement;

  it('names each problem a save would be refused for', () => {
    expect(displayProblem(shows())).toBeNull();
    expect(displayProblem(shows({ pages: { pageIds: [] } }))).toBe('pages');
    expect(displayProblem(shows({ enabled: false, pages: { pageIds: [] } })), 'off: nothing opens').toBeNull();
    expect(displayProblem(shows({ trigger: { kind: 'delay', seconds: 4 } }))).toBe('seconds');
    expect(displayProblem(shows({ trigger: { kind: 'scroll', percent: Number.NaN } }))).toBe('percent');
    expect(displayProblem(shows({ trigger: { kind: 'button', label: ' ' } }))).toBe('label');
    expect(displayProblem(shows({ everyDays: 366 }))).toBe('everyDays');
  });

  it('adds a display switched off, and will not save it switched on until it names a page', async () => {
    client.updateForm.mockImplementation(async (_o, _f, patch) => form({ ...(patch.displays ? { displays: patch.displays } : {}) }));
    renderDetail();
    const ed = await editor();
    fireEvent.click(ed.getByRole('button', { name: 'Add a display' }));
    expect((ed.getByRole('checkbox', { name: 'On' }) as HTMLInputElement).checked).toBe(false);
    fireEvent.change(ed.getByLabelText('On which pages'), { target: { value: 'some' } });
    expect(ed.getByText(/off because it names no page/)).toBeTruthy();
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(ed.getByRole('checkbox', { name: 'On' }));
    expect(ed.getByTestId('form-display-problem').textContent).toBe('Choose at least one page.');
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(await ed.findByRole('checkbox', { name: 'Pricing' }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(client.updateForm).toHaveBeenCalled());
    expect(client.updateForm.mock.calls[0]?.[2].displays).toMatchObject([{ enabled: true, as: 'popup', pages: { pageIds: ['p2'] } }]);
    expect(ui.confirm, 'a draft form opens nowhere, so nothing is asked').not.toHaveBeenCalled();
  });

  it('a published form names the pages before it starts opening over them; No saves nothing', async () => {
    client.getForm.mockResolvedValue(form({ status: 'published', displays: [shows({ enabled: false, pages: { pageIds: ['p1'] } })] }));
    ui.confirm.mockResolvedValue(false);
    renderDetail();
    const ed = await editor();
    await ed.findByRole('checkbox', { name: 'Home' });
    fireEvent.click(ed.getByRole('checkbox', { name: 'On' }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(ui.confirm).toHaveBeenCalledWith(expect.objectContaining({ body: 'It will open over: Home.' })));
    expect(client.updateForm).not.toHaveBeenCalled();
  });

  it('a display whose last page was deleted is shown switched off after a save, and does not block the next', async () => {
    client.getForm.mockResolvedValue(form({ displays: [shows({ pages: { pageIds: ['gone'] } })] }));
    client.updateForm.mockResolvedValue(form({ displays: [shows({ enabled: false, everyDays: 7, pages: { pageIds: [] } })] }));
    renderDetail();
    const ed = await editor();
    fireEvent.change(ed.getByLabelText(/^Days before/), { target: { value: '7' } });
    fireEvent.click(saveButton());
    expect(await ed.findByText(/off because it names no page/)).toBeTruthy();
    expect((ed.getByRole('checkbox', { name: 'On' }) as HTMLInputElement).checked).toBe(false);
    expect(saveButton().disabled).toBe(false);
  });

  it('choosing a button leaves no hidden problem behind from the days box', async () => {
    client.getForm.mockResolvedValue(form({ displays: [shows()] }));
    renderDetail();
    const ed = await editor();
    fireEvent.change(ed.getByLabelText(/^Days before/), { target: { value: '' } });
    expect(ed.getByTestId('form-display-problem')).toBeTruthy();
    fireEvent.change(ed.getByLabelText('Open it'), { target: { value: 'button' } });
    expect(ed.queryByTestId('form-display-problem')).toBeNull();
    expect(saveButton().disabled).toBe(false);
  });

  it('a failed page read says so', async () => {
    client.listDisplayPages.mockRejectedValue(new Error('down'));
    client.getForm.mockResolvedValue(form({ displays: [shows({ pages: { pageIds: ['p1'] } })] }));
    renderDetail();
    expect(await (await editor()).findByText(/could not be loaded/)).toBeTruthy();
  });
});
