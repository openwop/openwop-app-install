/**
 * ADR 0558 P3 — the builder's page-break row and the walkers around it.
 *
 * Red when: a page break row grows a Required box or help text, loses its step
 * hint, offers a break as a condition controller, saves an empty step, or a
 * break gets a CSV column (the inbox walks `submission.values`, which never
 * carries a break key, so it is unchanged by construction; the server half is
 * pinned in `backend/typescript/test/adr0558-forms-multipage.test.ts`).
 *
 * unique-kill: frontend/react/src/features/forms/FormDetailPage.tsx — a page-break row grows a Required box or saves an empty step
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { FormDef, FormField } from '../formsClient.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

type FC = typeof import('../formsClient.js');
const client = vi.hoisted(() => ({
  listOrgs: vi.fn<FC['listOrgs']>(), listForms: vi.fn<FC['listForms']>(), getForm: vi.fn<FC['getForm']>(),
  createForm: vi.fn<FC['createForm']>(), updateForm: vi.fn<FC['updateForm']>(), deleteForm: vi.fn<FC['deleteForm']>(),
  setFormStatus: vi.fn<FC['setFormStatus']>(), listIntakeLists: vi.fn<FC['listIntakeLists']>(),
  listSubmissionsPage: vi.fn<FC['listSubmissionsPage']>(), listSubmissions: vi.fn<FC['listSubmissions']>(),
  deleteSubmission: vi.fn<FC['deleteSubmission']>(), releaseSubmission: vi.fn<FC['releaseSubmission']>(),
  retrySubmissionContact: vi.fn<FC['retrySubmissionContact']>(),
  listFormTemplates: vi.fn<FC['listFormTemplates']>(), createFormFromTemplate: vi.fn<FC['createFormFromTemplate']>(),
}));
vi.mock('../formsClient.js', async (orig) => ({ ...(await orig<FC>()), ...client }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => makeFeatureAccess({ enabled: true, loading: false }),
}));

const { FormDetailPage } = await import('../FormDetailPage.js');

const FIELDS: FormField[] = [
  { key: 'name', label: 'Name', type: 'text', required: true },
  { key: 'kind', label: 'Kind', type: 'select', required: true, options: ['person', 'company'] },
  { key: 'step_co', label: 'Company details', type: 'pageBreak', required: false, when: { type: 'equals', left: 'fields.kind', right: 'company' } },
  { key: 'company', label: 'Company', type: 'text', required: false },
];
const form = (over: Partial<FormDef> = {}): FormDef => ({
  formId: 'f1', orgId: 'o1', title: 'Signup', status: 'published', fields: FIELDS,
  createToContact: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  ...over,
});
const renderDetail = (tab?: 'analysis' | 'submissions') => render(
  <MemoryRouter initialEntries={[tab ? `/forms/f1?org=o1&tab=${tab}` : '/forms/f1?org=o1']}>
    <Routes><Route path="/forms/:formId" element={<FormDetailPage />} /></Routes>
  </MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  client.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Personal workspace' }]);
  client.getForm.mockResolvedValue(form());
  client.listIntakeLists.mockResolvedValue([]);
  client.listSubmissionsPage.mockResolvedValue({ submissions: [], nextCursor: null, flaggedCount: 0, droppedCount: 0 });
  client.listFormTemplates.mockResolvedValue([]);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The builder row (`.surface-inset`) holding a label input with this value. */
const rowOf = (label: string): HTMLElement => (screen.getByDisplayValue(label).closest('.surface-inset') as HTMLElement);

describe('ADR 0558 — the builder page-break row', () => {
  it('authors a step name and one condition, with no Required box, help text or autofill', async () => {
    renderDetail();
    await screen.findByDisplayValue('Company details');
    const brk = rowOf('Company details');
    expect(within(brk).getByText(/Page break — starts step 2/)).toBeTruthy();
    expect(within(brk).queryByLabelText(/required/i)).toBeNull();
    expect(within(brk).queryByLabelText(/autofill/i)).toBeNull();
    // The step's condition is authored with the field condition editor.
    const controller = within(brk).getByLabelText(/Show this step/) as HTMLSelectElement;
    expect(controller.value).toBe('kind');
    // A data row keeps every control.
    expect(within(rowOf('Name')).getByLabelText(/required/i)).toBeTruthy();
    // A later field's condition can never name the break.
    const companyController = within(rowOf('Company')).getByLabelText(/Show this field/) as HTMLSelectElement;
    expect([...companyController.options].map((o) => o.value)).not.toContain('step_co');
  });

  it('blocks a save that would open an empty step', async () => {
    renderDetail();
    await screen.findByDisplayValue('Company details');
    fireEvent.click(screen.getByRole('button', { name: /Add page break/ }));
    const inputs = screen.getAllByPlaceholderText('Step name');
    fireEvent.change(inputs[inputs.length - 1]!, { target: { value: 'Last' } });
    expect(await screen.findByText(/The page break “Last” opens an empty step/)).toBeTruthy();
  });

  it('the CSV export has no column for a page break', async () => {
    client.listSubmissionsPage.mockResolvedValue({
      submissions: [{ submissionId: 's1', formId: 'f1', values: { name: 'Ada', kind: 'company', company: 'Acme' }, createdAt: '2026-02-01T00:00:00.000Z' }],
      nextCursor: null, flaggedCount: 0, droppedCount: 0,
    });
    let captured = '';
    const RealBlob = globalThis.Blob;
    class SpyBlob extends RealBlob {
      constructor(parts: BlobPart[], options?: BlobPropertyBag) { captured = parts.map((x) => String(x)).join(''); super(parts, options); }
    }
    vi.stubGlobal('Blob', SpyBlob);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    renderDetail('submissions');
    fireEvent.click(await screen.findByRole('button', { name: /download csv/i }));
    await waitFor(() => expect(captured).toContain('Ada'));
    const header = captured.replace(/^\ufeff/, '').split('\r\n')[0]!;
    expect(header.startsWith('"Name","Kind","Company",')).toBe(true);
    expect(header).not.toContain('Company details');
  });
});
