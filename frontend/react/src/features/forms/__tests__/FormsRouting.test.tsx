/**
 * ADR 0519 — Forms is a standard collection page, and a form opens at its OWN URL.
 *
 * The three behaviours worth pinning are the ones the old page got wrong, each
 * of which looked fine on screen:
 *   1. cells are real `<Link>`s to `/forms/:formId` — an `onClick` selector
 *      renders identically and silently breaks cmd-click, middle-click, "copy
 *      link address", and browser history;
 *   2. NO delete control on a collection cell — it sat one mis-aimed click from
 *      the row you meant to open (§4.5 rule 12 puts it on the detail surface);
 *   3. the detail page loads its OWN form by id, so a bookmark / shared link /
 *      reload works with no list in memory — the failure mode of the old
 *      in-page selection, which had nothing to restore from.
 *
 * Sabotages that redden it (grade-tests wave 8): dropping `?org=` from
 * `formHref`, a delete button on a card, the no-match branch or its
 * clear-filters handler, a mistargeted `getForm`, 404 → not-found, the delete
 * call or its return navigation, the held-row CSV filter / reason column, the
 * Held inbox filter, and a Discard on a clean row.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { FormsRequestError, type FormDef, type Submission } from '../formsClient.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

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
  retrySubmissionContact: vi.fn<FC['retrySubmissionContact']>(),
  listFormTemplates: vi.fn<FC['listFormTemplates']>(), createFormFromTemplate: vi.fn<FC['createFormFromTemplate']>(),
  // ADR 1323 D5 — read once the contact map is on screen (this fixture makes contacts).
  listContactFieldOptions: vi.fn<FC['listContactFieldOptions']>(),
}));
vi.mock('../formsClient.js', async (orig) => ({ ...(await orig<FC>()), ...client }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
}));

const { FormsPage } = await import('../FormsPage.js');
const { FormDetailPage } = await import('../FormDetailPage.js');

const form = (over: Partial<FormDef> = {}): FormDef => ({
  formId: 'f1', orgId: 'o1', title: 'Contact Us', status: 'published',
  fields: [{ key: 'name', label: 'Name', type: 'text', required: true }],
  createToContact: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  ...over,
});

const renderList = () => render(
  <MemoryRouter initialEntries={['/forms?org=o1']}>
    <Routes><Route path="/forms" element={<FormsPage />} /></Routes>
  </MemoryRouter>);

const renderDetail = (entry = '/forms/f1?org=o1') => render(
  <MemoryRouter initialEntries={[entry]}>
    <Routes>
      <Route path="/forms/:formId" element={<FormDetailPage />} />
      <Route path="/forms" element={<p>back at the collection</p>} />
    </Routes>
  </MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  client.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Personal workspace' }]);
  client.listForms.mockResolvedValue([form()]);
  client.getForm.mockResolvedValue(form());
  client.listIntakeLists.mockResolvedValue([]);
  client.listSubmissionsPage.mockResolvedValue({ submissions: [], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
  client.listFormTemplates.mockResolvedValue([]);
  client.deleteForm.mockResolvedValue(undefined);
  client.listContactFieldOptions.mockResolvedValue([]);
});
// `captureCsv` stubs the global Blob and spies on URL — never let either
// outlive its case (they used to leak into every later case in the file).
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the collection page', () => {
  it('renders each form as a real link to its own URL', async () => {
    renderList();
    const link = await screen.findByRole('link', { name: /Contact Us/ });
    // `?org=` rides along so a shared link resolves the same workspace.
    expect(link.getAttribute('href')).toBe('/forms/f1?org=o1');
  });

  it('puts NO delete control on a collection cell', async () => {
    renderList();
    await screen.findByRole('link', { name: /Contact Us/ });
    expect(screen.queryByRole('button', { name: /delete/i })).toBeNull();
  });

  // Red when: the create card shows over a non-empty list, a status chip's count or
  // filter is wrong, or New form / Cancel stop opening and closing the card.
  it('matches the board: New form in the header, status chips with counts', async () => {
    client.listForms.mockResolvedValue([form({ formId: 'f1', title: 'Quote form', status: 'published' }), form({ formId: 'f2', title: 'Pump size calculator', status: 'draft' })]);
    renderList();
    await screen.findByRole('link', { name: /Quote form/ });
    expect(screen.queryByRole('button', { name: 'Start from a template' }), 'the create card waits for New form').toBeNull();
    expect(screen.getByRole('button', { name: 'All 2' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Draft 1' }));
    expect(screen.queryByRole('link', { name: /Quote form/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Pump size calculator/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^New form$/ }));
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: /^New form$/ })).toBeTruthy();
  });

  it('renders a designed no-match state with a clear-filters action, not a blank region', async () => {
    // Five forms so the filter controls render (gated on the unfiltered total).
    client.listForms.mockResolvedValue([1, 2, 3, 4, 5].map((n) => form({ formId: `f${n}`, title: `Form ${n}` })));
    renderList();
    const search = await screen.findByRole('searchbox', { name: /filter forms/i });
    fireEvent.change(search, { target: { value: 'zzz-no-such-form' } });
    expect(await screen.findByText('No forms match')).toBeTruthy();
    // The action must WORK, not just exist: clearing brings the forms back.
    fireEvent.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(await screen.findByRole('link', { name: /Form 1/ })).toBeTruthy();
    expect((screen.getByRole('searchbox', { name: /filter forms/i }) as HTMLInputElement).value).toBe('');
  });
});

describe('the detail page', () => {
  it('loads its own form by id — no list in memory required', async () => {
    renderDetail();
    await waitFor(() => expect(client.getForm).toHaveBeenCalledWith('o1', 'f1'));
    // The entity name IS the page h1 (§4.5 rule 12).
    expect(await screen.findByRole('heading', { level: 1, name: 'Contact Us' })).toBeTruthy();
    // Holds by construction (the detail page does not import listForms); kept
    // as the statement of intent, not as the guard — getForm above is.
    expect(client.listForms).not.toHaveBeenCalled();
  });

  it('renders the not-found state for a stale link instead of an empty builder', async () => {
    // ADR 0584 — reject with what the CLIENT actually throws. This used to be a
    // bare `new Error('getForm returned 404')` and the page sniffed the MESSAGE
    // (`/\b404\b/`), which would equally have matched a server sentence about a
    // form titled "404". The status is carried now, so both sides are typed.
    client.getForm.mockRejectedValue(new FormsRequestError('getForm', 404));
    renderDetail('/forms/gone?org=o1');
    // The name is the page h1 AND the StateCard title — assert on the heading.
    expect(await screen.findByRole('heading', { level: 1, name: /form not found/i })).toBeTruthy();
    // The builder must NOT render — an empty editor would invite editing a
    // form that does not exist and 404 on save.
    expect(screen.queryByRole('button', { name: /^save$/i })).toBeNull();
  });

  it('owns the delete action, and returns to the collection after it succeeds', async () => {
    // No <ConfirmRoot> is mounted, so `ui/confirm` falls back to window.confirm;
    // there are no loaded leads, so no type-to-confirm is armed.
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: /delete/i }));
    await waitFor(() => expect(client.deleteForm).toHaveBeenCalledWith('o1', 'f1'));
    expect(await screen.findByText('back at the collection')).toBeTruthy();
  });
});

/**
 * ADR 0584 §Correction — the held-submission operator surface (PR #3368 R2).
 */
describe('the submissions inbox — held rows (FORM-CSV-1 / FORM-UX-1b / FORM-BUDGET-1)', () => {
  const sub = (over: Partial<Submission> = {}): Submission => ({
    submissionId: 's1', formId: 'f1', values: { name: 'Ada' },
    createdAt: '2026-02-01T00:00:00.000Z', ...over,
  });

  /** Capture the CSV text the export writes, without a real download. */
  function captureCsv(): { text: () => string } {
    let captured = '';
    const RealBlob = globalThis.Blob;
    class SpyBlob extends RealBlob {
      constructor(parts: BlobPart[], options?: BlobPropertyBag) {
        captured = parts.map((x) => String(x)).join('');
        super(parts, options);
      }
    }
    vi.stubGlobal('Blob', SpyBlob);
    // SPY, never replace `URL`: spreading the class drops `new URL(...)`, which
    // react-router calls on every render — the page would not mount at all and
    // the assertion below would fail for a reason that has nothing to do with
    // the export.
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    return { text: () => captured };
  }

  it('FORM-CSV-1: the export EXCLUDES held rows by default and labels the column that names them', async () => {
    client.listSubmissionsPage.mockResolvedValue({
      submissions: [sub({ submissionId: 's1', values: { name: 'Ada' } }), sub({ submissionId: 's2', values: { name: 'Bot' }, flagged: 'honeypot' })],
      nextCursor: null, flaggedCount: 1, droppedCount: 0,
    });
    const csv = captureCsv();
    renderDetail('/forms/f1?org=o1&tab=submissions');
    const exportBtn = await screen.findByRole('button', { name: /download csv/i });
    fireEvent.click(exportBtn);
    await waitFor(() => expect(csv.text()).toContain('Ada'));
    // The lead is there; the quarantined row is NOT. Before this, the export
    // walked the cursor to completion and carried held rows into whatever CRM
    // or mail tool the operator imported it into, byte-indistinguishable from
    // a real lead — defeating the "no CRM contact, no email" property.
    expect(csv.text()).not.toContain('Bot');
    // …and the column exists regardless, so an included held row is named.
    expect(csv.text().split('\r\n')[0]).toMatch(/Held/i);
  });

  it('FORM-CSV-1: ticking the opt-in includes them, and each carries WHICH control held it', async () => {
    client.listSubmissionsPage.mockResolvedValue({
      submissions: [sub({ submissionId: 's1', values: { name: 'Ada' } }), sub({ submissionId: 's2', values: { name: 'Bot' }, flagged: 'honeypot' })],
      nextCursor: null, flaggedCount: 1, droppedCount: 0,
    });
    const csv = captureCsv();
    renderDetail('/forms/f1?org=o1&tab=submissions');
    const optIn = await screen.findByLabelText(/include held/i);
    fireEvent.click(optIn);
    fireEvent.click(screen.getByRole('button', { name: /download csv/i }));
    await waitFor(() => expect(csv.text()).toContain('Bot'));
    expect(csv.text()).toMatch(/hidden-field trap/i);
  });

  it('FORM-UX-1b: a Held filter narrows the inbox to the quarantined rows', async () => {
    client.listSubmissionsPage.mockResolvedValue({
      submissions: [sub({ submissionId: 's1', values: { name: 'Ada' } }), sub({ submissionId: 's2', values: { name: 'Botly' }, flagged: 'guard' })],
      nextCursor: null, flaggedCount: 1, droppedCount: 0,
    });
    renderDetail('/forms/f1?org=o1&tab=submissions');
    const chip = await screen.findByRole('button', { name: /held \(1\)/i });
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(chip);
    await waitFor(() => expect(screen.queryByText(/Ada/)).toBeNull());
    expect(screen.getAllByText(/Botly/).length).toBeGreaterThan(0);
  });

  it('FORM-BUDGET-1: a held row offers a discard, and a clean row does not', async () => {
    client.listSubmissionsPage.mockResolvedValue({
      submissions: [sub({ submissionId: 's1', values: { name: 'Ada' } })],
      nextCursor: null, flaggedCount: 0, droppedCount: 0,
    });
    const clean = renderDetail('/forms/f1?org=o1&tab=submissions');
    await screen.findAllByText(/Ada/);
    expect(screen.queryByRole('button', { name: /^discard$/i }), 'a real lead must not grow a one-click delete').toBeNull();
    clean.unmount();

    client.listSubmissionsPage.mockResolvedValue({
      submissions: [sub({ submissionId: 's2', values: { name: 'Botly' }, flagged: 'honeypot' })],
      nextCursor: null, flaggedCount: 1, droppedCount: 0,
    });
    renderDetail('/forms/f1?org=o1&tab=submissions');
    expect(await screen.findByRole('button', { name: /^discard$/i })).toBeTruthy();
  });
});
