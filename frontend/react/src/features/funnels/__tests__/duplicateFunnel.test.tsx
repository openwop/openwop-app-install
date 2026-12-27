/**
 * Campaign Studio FUN-10 — Duplicate on the funnels list:
 *  1. an editor gets Duplicate on every row (an archived one too); a Viewer gets none;
 *  2. it asks for a copy under a localized name and lands on the copy's own page;
 *  3. a second click while the first is running makes no second copy;
 *  4. a refused copy says why in words and stays on the list; a row that is gone says
 *     so and the list catches up;
 *  5. the client posts the name to the funnel's clone address.
 *
 * Sabotage-witnessed: dropping the `cloning` guard reds 3; navigating to the SOURCE
 * funnel reds 2.
 *
 * Campaign Studio FUN-05 (ADR 1277) — "Start from a template", which needs no AI: the
 * gallery lists the templates with their steps and needs; an opt-in template cannot be
 * created until a form is chosen; a create lands on the new funnel; a stale form says
 * so in words and keeps the dialog; a failed gallery read can be retried; a Viewer is
 * not offered it; an empty list offers it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { JSX } from 'react';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import type * as FC from '../funnelsClient.js';
import type { Funnel } from '../funnelsClient.js';

const access = vi.hoisted(() => ({ useFeatureAccess: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: access.useFeatureAccess }));
const who = vi.hoisted(() => ({ scopes: ['workspace:read', 'workspace:write'] as string[] }));
vi.mock('../../../client/accessClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, getEffectiveAccess: vi.fn(async () => ({ roles: ['member'], scopes: who.scopes, basis: 'member' as const })) };
});
const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toasts }));
const api = vi.hoisted(() => ({
  listOrgs: vi.fn<typeof FC.listOrgs>(),
  listFunnels: vi.fn<typeof FC.listFunnels>(),
  cloneFunnel: vi.fn<typeof FC.cloneFunnel>(),
  listFunnelTemplates: vi.fn<typeof FC.listFunnelTemplates>(),
  createFunnelFromTemplate: vi.fn<typeof FC.createFunnelFromTemplate>(),
}));
const forms = vi.hoisted(() => ({ listForms: vi.fn() }));
vi.mock('../../forms/formsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...forms };
});
vi.mock('../funnelsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
vi.mock('../FunnelArchitectPanel.js', () => ({ FunnelArchitectPocket: () => <div data-testid="architect-pocket" /> }));

const { FunnelsPage } = await import('../FunnelsPage.js');
const { FunnelsError } = await import('../funnelsClient.js');
const { templateLocale } = await import('../FunnelTemplatePicker.js');

const funnel = (over: Partial<Funnel>): Funnel => ({
  funnelId: 'f1', orgId: 'o1', name: 'Summer launch', slug: 'summer', status: 'draft',
  steps: [{ stepId: 's1', kind: 'landing', pageId: 'p1' }],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});
const LIVE = funnel({});
const ARCHIVED = funnel({ funnelId: 'f2', name: 'Old one', slug: 'old', status: 'archived' });
const COPY = funnel({ funnelId: 'f9', name: 'Summer launch (copy)', slug: 'summer-copy' });

function Landed(): JSX.Element { return <p>landed on {useParams().funnelId}</p>; }
const list = (): void => {
  render(
    <MemoryRouter initialEntries={['/funnels']}>
      <Routes>
        <Route path="/funnels" element={<FunnelsPage />} />
        <Route path="/funnels/:funnelId" element={<Landed />} />
      </Routes>
    </MemoryRouter>,
  );
};
const duplicateButtons = (): HTMLButtonElement[] => screen.getAllByRole('button', { name: 'Duplicate' }) as HTMLButtonElement[];

beforeEach(() => {
  vi.clearAllMocks();
  who.scopes = ['workspace:read', 'workspace:write'];
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }]);
  api.listFunnels.mockResolvedValue([LIVE, ARCHIVED]);
});
afterEach(cleanup);

describe('FUN-10 — Duplicate on the funnels list', () => {
  // Red when: the name field shows over a non-empty list, a chip's count or filter is
  // wrong, the empty Archived chip is offered, or the Slug column comes back.
  it('the list matches the board: New funnel in the header, status chips with counts, no slug column', async () => {
    api.listFunnels.mockResolvedValue([LIVE, funnel({ funnelId: 'f3', name: 'Quote funnel', slug: 'quote', status: 'published' })]);
    list();
    await screen.findByRole('link', { name: 'Summer launch' });
    expect(screen.queryByLabelText('Funnel name'), 'the name field waits for New funnel').toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Slug' })).toBeNull();
    expect(screen.getByRole('button', { name: 'All 2' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: /^Archived/ }), 'an empty facet is not offered').toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Published 1' }));
    expect(screen.queryByRole('link', { name: 'Summer launch' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Quote funnel' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Draft 1' }));
    expect(screen.getByRole('link', { name: 'Summer launch' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New funnel' }));
    expect(screen.getByLabelText('Funnel name')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Funnel name')).toBeNull();
  });

  it('an editor gets Duplicate on every row, an archived one too; a Viewer gets none', async () => {
    list();
    await screen.findByRole('link', { name: 'Summer launch' });
    expect(duplicateButtons()).toHaveLength(2);
    cleanup();
    who.scopes = ['workspace:read'];
    list();
    await screen.findByRole('link', { name: 'Summer launch' });
    await screen.findByText(/funnels are read-only for you/i);
    expect(screen.queryByRole('button', { name: 'Duplicate' })).toBeNull();
  });

  it('asks for a copy under a localized name and lands on the copy', async () => {
    api.cloneFunnel.mockResolvedValue(COPY);
    list();
    await screen.findByRole('link', { name: 'Summer launch' });
    fireEvent.click(duplicateButtons()[0]!);
    expect(await screen.findByText('landed on f9')).toBeTruthy();
    expect(api.cloneFunnel.mock.calls).toEqual([['o1', 'f1', 'Summer launch (copy)']]);
    expect(toasts.success).toHaveBeenCalledWith('Copied as “Summer launch (copy)”. It is a draft.');
  });

  it('a second click while the first is running makes no second copy', async () => {
    let finish: (f: Funnel) => void = () => undefined;
    api.cloneFunnel.mockImplementation(() => new Promise<Funnel>((r) => { finish = r; }));
    list();
    await screen.findByRole('link', { name: 'Summer launch' });
    fireEvent.click(duplicateButtons()[0]!);
    await waitFor(() => expect(duplicateButtons().every((b) => b.disabled)).toBe(true));
    for (const b of duplicateButtons()) fireEvent.click(b);
    expect(api.cloneFunnel).toHaveBeenCalledTimes(1);
    finish(COPY);
    expect(await screen.findByText('landed on f9')).toBeTruthy();
  });

  it('a refused copy says why and stays on the list; a row that is gone says so and the list reloads', async () => {
    api.cloneFunnel.mockRejectedValueOnce(new FunnelsError('Funnel limit reached for this workspace.', 400));
    list();
    await screen.findByRole('link', { name: 'Summer launch' });
    fireEvent.click(duplicateButtons()[0]!);
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Funnel limit reached for this workspace.'));
    expect(screen.getByRole('link', { name: 'Summer launch' })).toBeTruthy();
    await waitFor(() => expect(duplicateButtons().every((b) => !b.disabled)).toBe(true));

    const loads = api.listFunnels.mock.calls.length;
    api.cloneFunnel.mockRejectedValueOnce(new FunnelsError('Funnel not found.', 404));
    fireEvent.click(duplicateButtons()[0]!);
    await waitFor(() => expect(api.listFunnels.mock.calls.length).toBeGreaterThan(loads));
    expect(toasts.error).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/^landed on/)).toBeNull();
  });

  it('the client posts the name to the funnel\'s clone address', async () => {
    const orig = await vi.importActual<typeof FC>('../funnelsClient.js');
    const transport = vi.fn(async () => new Response(JSON.stringify({ funnel: COPY }), { status: 201 }));
    vi.stubGlobal('fetch', transport);
    try {
      expect(await orig.cloneFunnel('o 1', 'f/1', 'Summer launch (copy)')).toEqual(COPY);
      const [url, init] = transport.mock.calls[0] as unknown as [string, RequestInit];
      expect(String(url).endsWith('/funnels/orgs/o%201/funnels/f%2F1/clone')).toBe(true);
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual({ name: 'Summer launch (copy)' });
    } finally { vi.unstubAllGlobals(); }
  });
});

const TEMPLATES: FC.FunnelTemplate[] = [
  { templateId: 'lead-magnet', steps: [{ kind: 'optin', name: 'Opt-in' }, { kind: 'thankyou', name: 'Thank you' }], needs: { form: true, webinar: false, applicationForm: false, products: false } },
  { templateId: 'webinar', steps: [{ kind: 'webinar', name: 'Registration' }, { kind: 'thankyou', name: 'Confirmation' }], needs: { form: false, webinar: true, applicationForm: false, products: false } },
  { templateId: 'consultation', steps: [{ kind: 'landing', name: 'Landing' }, { kind: 'application', name: 'Application' }, { kind: 'thankyou', name: 'Thank you' }], needs: { form: false, webinar: false, applicationForm: true, products: false } },
];
const MADE = funnel({ funnelId: 'f-new', name: 'Spring guide' });
const openGallery = async (): Promise<void> => {
  list();
  await screen.findByRole('link', { name: 'Summer launch' });
  fireEvent.click(screen.getByRole('button', { name: 'Start from a template' }));
  await screen.findByRole('dialog', { name: 'Funnel templates' });
};
const cards = (): HTMLElement[] => screen.queryAllByTestId('funnel-template-card');
const dlg = (): ReturnType<typeof within> => within(screen.getByRole('dialog', { name: 'Funnel templates' }));

describe('FUN-05 — start a funnel from a template (ADR 1277)', () => {
  beforeEach(() => {
    api.listFunnelTemplates.mockResolvedValue(TEMPLATES);
    api.createFunnelFromTemplate.mockResolvedValue(MADE);
    forms.listForms.mockResolvedValue([{ formId: 'form-1', orgId: 'o1', title: 'Guide signup', status: 'published', fields: [], createToContact: true }]);
  });

  it('the gallery lists each template with its steps in order and what it needs before publishing', async () => {
    await openGallery();
    await waitFor(() => expect(cards()).toHaveLength(3));
    expect(api.listFunnelTemplates).toHaveBeenCalledWith('o1', 'en');
    const lead = cards()[0]!;
    expect(lead.textContent).toContain('Lead magnet');
    expect(lead.textContent).toContain('2 steps');
    expect(within(lead).getByRole('list', { name: 'Steps of Lead magnet' }).textContent).toBe('Opt-inThank you');
    expect(lead.textContent).toContain('Before publishing: a form to capture leads');
    expect(cards()[1]!.textContent).toContain('Before publishing: a webinar');
  });

  it('an opt-in template is created only once a form is chosen, and lands on the new funnel', async () => {
    await openGallery();
    await waitFor(() => expect(cards()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Use the Lead magnet template' }));
    const create = await dlg().findByRole('button', { name: 'Create funnel' }) as HTMLButtonElement;
    const formSelect = await screen.findByRole('combobox', { name: 'Form that captures the lead' }) as HTMLSelectElement;
    await waitFor(() => expect(formSelect.disabled).toBe(false));
    expect(create.disabled, 'no form chosen').toBe(true);
    fireEvent.change(dlg().getByRole('textbox', { name: 'Funnel name' }), { target: { value: '  Spring guide ' } });
    fireEvent.change(formSelect, { target: { value: 'form-1' } });
    expect(create.disabled).toBe(false);
    fireEvent.click(create);
    expect(await screen.findByText('landed on f-new')).toBeTruthy();
    expect(api.createFunnelFromTemplate).toHaveBeenCalledWith('o1', { templateId: 'lead-magnet', name: 'Spring guide', locale: 'en', formId: 'form-1' });
    expect(toasts.success).toHaveBeenCalled();
  });

  it('a template without an opt-in asks for no form, says what to bind later, and posts no form', async () => {
    await openGallery();
    await waitFor(() => expect(cards()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Use the Webinar template' }));
    expect(await screen.findByText('Bind the webinar or the products to sell in the funnel editor before publishing.')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Form that captures the lead' })).toBeNull();
    expect(forms.listForms).not.toHaveBeenCalled();
    expect((dlg().getByRole('textbox', { name: 'Funnel name' }) as HTMLInputElement).value).toBe('Webinar');
    fireEvent.click(dlg().getByRole('button', { name: 'Create funnel' }));
    await screen.findByText('landed on f-new');
    expect(api.createFunnelFromTemplate).toHaveBeenCalledWith('o1', { templateId: 'webinar', name: 'Webinar', locale: 'en' });
  });

  it('a form that is gone says so in words and keeps the dialog open; Back returns to the gallery', async () => {
    api.createFunnelFromTemplate.mockRejectedValueOnce(new FunnelsError('That form is not one of this workspace\'s forms.', 400, 'form_not_found'));
    await openGallery();
    await waitFor(() => expect(cards()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Use the Lead magnet template' }));
    const formSelect = await screen.findByRole('combobox', { name: 'Form that captures the lead' }) as HTMLSelectElement;
    await waitFor(() => expect(formSelect.disabled).toBe(false));
    fireEvent.change(formSelect, { target: { value: 'form-1' } });
    fireEvent.click(dlg().getByRole('button', { name: 'Create funnel' }));
    expect(await screen.findByText('That form is no longer in this workspace. Choose another.')).toBeTruthy();
    expect(screen.queryByText(/^landed on/)).toBeNull();
    expect((dlg().getByRole('button', { name: 'Create funnel' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Back to templates' }));
    await waitFor(() => expect(cards()).toHaveLength(3));
  });

  it('a failed gallery read can be retried', async () => {
    api.listFunnelTemplates.mockRejectedValueOnce(new FunnelsError('boom', 500));
    await openGallery();
    expect(await screen.findByText('Could not load the templates.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(cards()).toHaveLength(3));
  });

  it('a Viewer is not offered it; an empty list offers it to an editor', async () => {
    who.scopes = ['workspace:read'];
    list();
    await screen.findByRole('link', { name: 'Summer launch' });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start from a template' }) as HTMLButtonElement).disabled).toBe(true));
    cleanup();
    who.scopes = ['workspace:read', 'workspace:write'];
    api.listFunnels.mockResolvedValue([]);
    list();
    await screen.findByText('No funnels yet');
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Start from a template' })).toHaveLength(2));
  });

  it('asks the server for the reader\'s language, falling back to English', () => {
    expect(['en', 'es', 'fr-CA', 'pt', 'pt-PT', 'pt-BR', 'de', undefined].map(templateLocale)).toEqual(['en', 'es', 'fr', 'pt-BR', 'pt-BR', 'pt-BR', 'en', 'en']);
  });
});
