/**
 * The page editor (ADR 0822 / ADR 0828): Edit, Preview and Page tabs; sections
 * edit and reorder in place on the page; drafts save themselves, a live page
 * only on request; undo, compare-and-take and AI rewrites work on the page's
 * content.
 *
 * Sabotage that turns it red (each probed in /grade-tests w17): the autosave
 * gate (`autosaveDraft`, and `opts.silent` for the toast), undo coalescing and
 * the save-is-not-an-edit key check, the insert index, the `new:`→`sec:` editor
 * id remap, the delete confirm (asked AND honoured), jump-selects-without-
 * opening, Apply vs Discard on an AI proposal, `typedSlug`, the SEO-only save.
 *
 * Since (each probed in /grade-tests w112, `w112g4-ws-*`):
 *  - CMS-HERO-AUTOSAVE-1 (ADR 0828, `12e8a02b1f`): a newly inserted Hero with no
 *    heading stays local (the `isUnfinished` autosave gate and its status
 *    note) and saves once with the loaded version when a heading is typed; an
 *    explicit Save still submits it and shows the server's refusal without
 *    claiming it saved. The two insert cases type a heading for that reason.
 *  - UXG-1112-14 / DG-1112-12 (ADR 1112, `348b8a676d`, `0c76098ad3`): History
 *    lists summaries and Compare reads ONE capture (`getVersion` with that
 *    version's id); closing the diff returns focus to Compare; a capture that
 *    cannot be read toasts the catalog line, opens no dialog and re-enables
 *    Compare.
 *
 * Timing: every autosave case runs the 1.5 s `AUTOSAVE_MS` debounce on fake
 * time (`runAutosave`), so none waits on the wall clock; the live-page case
 * advances 10 s of fake time to prove no save ever fires. "Publish is last"
 * can only red on an inverted order —
 * `ACTIONS_FOR.draft` already lists publish last, so `orderedActions` is a
 * no-op for a draft.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, within, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { Link, MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
import type { Section } from '../cmsClient.js';

vi.mock('../PublicPreviewFrame.js', () => ({
  PublicPreviewFrame: ({ children }: { children: ReactNode }) => <div data-testid="public-preview">{children}</div>,
}));
const off = vi.hoisted(() => new Set<string>());
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: (id: string) => makeFeatureAccess({ enabled: !off.has(id) && id !== 'comments', loading: false }),
}));
const ui = vi.hoisted(() => {
  const page = {
    pageId: 'p1', title: 'Launch post', slug: 'p', status: 'draft', version: 1, updatedAt: '2026-01-01T00:00:00Z',
    sections: [
      { sectionId: 'sec:a', type: 'richText', data: { heading: 'The story we were sold', text: 'Body A' } },
      { sectionId: 'sec:b', type: 'richText', data: { heading: 'Where it shows up', text: 'Body B' } },
    ],
  };
  return {
    page,
    getPage: vi.fn(async (_org: string, pageId: string) => ({ ...page, pageId })),
    confirm: vi.fn(async () => true),
    listVersions: vi.fn(async (): Promise<unknown[]> => []),
    getVersion: vi.fn(async (): Promise<unknown> => { throw new Error('not stubbed'); }),
    rewriteSection: vi.fn(async (_org: string, input: { data: Record<string, unknown> }) => ({ ...input.data, text: 'Short body.' })),
    savePage: vi.fn(async (_org: string, _id: string, patch: Record<string, unknown>) => {
      // Like the server: a `new:` section gets a minted `sec:` id on save.
      const sections = Array.isArray(patch.sections)
        ? (patch.sections as Array<{ sectionId: string }>).map((x, i) => (x.sectionId.startsWith('new:') ? { ...x, sectionId: `sec:minted-${i}` } : x))
        : page.sections;
      return { ...page, ...patch, sections, version: page.version + 1 };
    }),
    transition: vi.fn(async () => page),
  };
});
vi.mock('../../../ui/confirm.js', () => ({ confirm: ui.confirm }));
const toastApi = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toastApi }));
vi.mock('../cmsClient.js', () => ({
  SECTION_TYPES: ['hero'],
  PAGE_STATUSES: ['draft', 'in_review', 'published', 'archived'],
  SYSTEM_SITE_ORG: 'host-site',
  assetUrl: (token: string) => `/asset/${token}`,
  cmsErrorInfo: () => null,
  CmsApiError: class extends Error {
    constructor(message: string, readonly code: string | null, readonly status: number, readonly details?: Record<string, unknown>) { super(message); }
  },
  listOrgs: vi.fn(async () => [{ orgId: 'o1', name: 'Org One' }]),
  listPages: vi.fn(async () => [ui.page]),
  getDesignPolicy: async () => ({ designersOnly: false, lockStructure: false, mayDesign: true, mayManage: true }),
  getLanguageSettings: vi.fn(async () => ({ baseLocale: 'en', supportedLocales: [], autoTranslateOnPublish: false })),
  putLanguageSettings: vi.fn(), getPageReview: vi.fn(async () => null), getPage: ui.getPage,
  createPage: vi.fn(), deletePage: vi.fn(), savePage: ui.savePage, transition: ui.transition, translateSection: vi.fn(),
  listVersions: ui.listVersions, getVersion: ui.getVersion, restoreVersion: vi.fn(), rewriteSection: ui.rewriteSection,
  schedulePublish: vi.fn(), cancelSchedule: vi.fn(),
  listSharedSections: vi.fn(async () => []), createSharedSection: vi.fn(), updateSharedSection: vi.fn(),
  deleteSharedSection: vi.fn(), listSharedSectionPages: vi.fn(async () => []),
  listLocaleGrants: vi.fn(async () => []), putLocaleGrant: vi.fn(), setLocalePublish: vi.fn(), getTranslationStatus: vi.fn(async () => ({ locales: [], sections: {}, counts: {} })), confirmTranslationSource: vi.fn(),
}));
// ADR 0836 — the editor reads the caller's org access (admin tier): an admin here.
vi.mock('../../../client/accessClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listMembers: vi.fn(async () => []), getEffectiveAccess: vi.fn(async () => ({ roles: ['owner'], scopes: ['workspace:read', 'workspace:write', 'host:members:manage', 'host:content:publish'], basis: 'member' })) }));
vi.mock('../../media/mediaClient.js', () => ({ listAssets: vi.fn(async () => []), uploadAsset: vi.fn(), absoluteServeUrl: (u: string) => u }));
vi.mock('../../sharing/sharingClient.js', () => ({ createLink: vi.fn(), listLinks: vi.fn(async () => []), revokeLink: vi.fn(), sharedPageUrl: (t: string) => `/shared/${t}` }));
// The Page tab reads and writes the page's search and social record.
const seoApi = vi.hoisted(() => ({
  getSeo: vi.fn(async (_o?: string, _p?: string): Promise<Record<string, unknown> | null> => ({ metaDescription: 'Old description', noindex: false })),
  putSeo: vi.fn(async (_o: string, _p: string, seo: unknown, _version?: string) => seo),
}));
vi.mock('../../publishing/publishingClient.js', () => seoApi);
vi.mock('../../site/siteConfigClient.js', () => ({ getSiteConfig: vi.fn(async () => { throw new Error('forbidden'); }), putSiteConfig: vi.fn(), invalidateFrontPage: vi.fn() }));

// ADR 1366 — a small in-memory release store; `edited` makes the first undo ask.
const rel = vi.hoisted(() => {
  type R = Record<string, unknown> & { releaseId: string; state: string; items: Array<{ kind: string; pageId: string; title: string }> };
  const s = { list: [] as R[], approvalRequired: false, edited: false, calls: [] as unknown[][] };
  const make = (over: Record<string, unknown>): R => ({ releaseId: 'r1', orgId: 'o1', name: 'Spring launch', state: 'draft', items: [], problems: [], editedSince: [], canUndo: false, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...over }) as R;
  const get = (id: string): R => { const r = s.list.find((x) => x.releaseId === id); if (!r) throw new Error('gone'); return r; };
  const log = (name: string, change?: (r: R) => void) => vi.fn(async (org: string, id: string, ...rest: unknown[]) => { s.calls.push([name, org, id, ...rest]); const r = get(id); change?.(r); return { ...r }; });
  return { s, make, api: {
    OPEN_RELEASE_STATES: new Set(['draft', 'in_review', 'approved', 'scheduled', 'switching', 'failed']),
    listReleases: vi.fn(async () => ({ releases: s.list.map((r) => ({ ...r })), approvalRequired: s.approvalRequired })),
    getRelease: vi.fn(async (_o: string, id: string) => ({ ...get(id) })),
    createRelease: vi.fn(async (org: string, name: string) => { const r = make({ releaseId: 'r-new', name }); s.calls.push(['create', org, name]); s.list.push(r); return r; }),
    renameRelease: log('rename'), deleteRelease: log('delete'), addToRelease: log('add'), SITE_STYLE_ITEM: 'site-style', addStylesToRelease: log('addStyles', (r) => { r.siteStyles = true; r.canAddStyles = false; }), removeFromRelease: log('remove', (r) => { r.items = []; }),
    getReleaseContent: vi.fn(async () => ({ title: 'Home', sections: [{ sectionId: 'sec:f', type: 'richText', data: { heading: 'The reviewed words', text: 'x' } }] })),
    submitRelease: log('submit', (r) => { r.state = 'in_review'; }), reopenRelease: log('reopen', (r) => { r.state = 'draft'; }),
    publishRelease: log('publish', (r) => { r.state = 'live'; r.liveAt = '2026-01-02T00:00:00Z'; r.canUndo = true; }), scheduleRelease: log('schedule'),
    undoRelease: vi.fn(async (_o: string, id: string, edited?: string) => { s.calls.push(['undo', id, edited]); if (s.edited && !edited) throw Object.assign(new Error('edited'), { edited: [{ title: 'Pricing' }] }); return make({ releaseId: id, state: 'live' }); }),
    editedSinceOf: (e: unknown) => (e as { edited?: unknown }).edited ?? null,
  } };
});
vi.mock('../releaseClient.js', () => rel.api);
// ADR 1368 — the assistant's suggestions; the shared chat itself is drawn as its props.
const sug = vi.hoisted(() => ({
  s: { proposals: [] as unknown[], conversationId: undefined as string | undefined, chat: {} as Record<string, unknown> & { focus?: { part?: string }; beforeSend?: () => Promise<{ ok: boolean }> } },
  list: vi.fn(), decide: vi.fn(),
}));
vi.mock('../proposalClient.js', () => ({ listProposals: sug.list, decideProposal: sug.decide }));
vi.mock('../../../chat/EmbeddedChatPanel.js', () => ({ EmbeddedChatPanel: (p: Record<string, unknown>) => { sug.s.chat = p; return <div data-testid="chat" />; } }));

import { CmsPage } from '../CmsPage.js';
import { ReleasesPage } from '../ReleasesPage.js';
import { RenderSections } from '../SectionRenderer.js';
import { FieldMarksContext } from '../fieldMarks.js';
import { fieldAt, getField } from '../cmsSectionFields.js';
import { uploadAsset } from '../../media/mediaClient.js';
import { sizeHints } from '../sizeHints.js';
import { isUnfinished } from '../sectionNeeds.js';
import { docToProse, proseRoundTrips, proseToDoc } from '../proseDoc.js';
import { CmsApiError } from '../cmsClient.js';
import { toast } from '../../../ui/toast.js';

afterEach(() => {
  cleanup(); vi.useRealTimers();
  ui.savePage.mockClear(); ui.confirm.mockClear(); ui.rewriteSection.mockClear(); ui.transition.mockClear();
  seoApi.putSeo.mockClear(); seoApi.getSeo.mockClear();
  vi.mocked(toast.success).mockClear(); vi.mocked(toast.error).mockClear();
  ui.page.status = 'draft'; off.clear();
  rel.s.list = []; rel.s.calls = []; rel.s.approvalRequired = false; rel.s.edited = false;
});

function renderDetail(): void {
  render(
    <MemoryRouter initialEntries={['/cms/p/o1/p1']}>
      <Routes><Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} /></Routes>
    </MemoryRouter>,
  );
}
const canvas = (): HTMLElement => screen.getByTestId('public-preview');
const editing = (name: string): HTMLElement => screen.getByRole('group', { name: `Editing “${name}”` });
const pagePanel = (): HTMLElement => screen.getByRole('tabpanel');
/** Run the draft autosave (`AUTOSAVE_MS`, 1.5 s) on fake time: the case calls
 *  `vi.useFakeTimers({ shouldAdvanceTime: true })` first; afterEach restores. */
async function runAutosave(): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(2000));
}
async function openEditor(name: string): Promise<HTMLElement> {
  fireEvent.click(await within(await screen.findByTestId('public-preview', {}, { timeout: 3000 })).findByRole('button', { name: `Edit “${name}”` }));
  return editing(name);
}

describe('the page editor', () => {
  it('Edit opens only that section in place; the others stay drawn; Done closes it', async () => {
    renderDetail();
    const card = await openEditor('Where it shows up');
    expect(within(card).getByDisplayValue('Where it shows up')).toBeTruthy();
    expect(within(card).queryByDisplayValue('The story we were sold')).toBeNull();
    // The other section is still DRAWN (its public h2), not a second editor —
    // an open editor's head also prints the name, so plain text proves nothing.
    expect(within(canvas()).getByRole('heading', { level: 2, name: 'The story we were sold' })).toBeTruthy();
    expect(screen.getAllByRole('group', { name: /^Editing/ })).toHaveLength(1);
    fireEvent.click(within(card).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('group', { name: /^Editing/ })).toBeNull();
  });

  it('Escape inside the editor closes it', async () => {
    renderDetail();
    const card = await openEditor('The story we were sold');
    fireEvent.keyDown(within(card).getByDisplayValue('The story we were sold'), { key: 'Escape' });
    expect(screen.queryByRole('group', { name: /^Editing/ })).toBeNull();
  });

  it('a draft saves itself shortly after an edit, without a toast or a click', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderDetail();
    const card = await openEditor('The story we were sold');
    fireEvent.change(within(card).getByDisplayValue('The story we were sold'), { target: { value: 'The story I was sold' } });
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    await runAutosave();
    await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1));
    const sent = ui.savePage.mock.calls[0]![2] as { sections: Array<{ data: { heading: string } }> };
    expect(sent.sections[0]!.data.heading).toBe('The story I was sold');
    await waitFor(() => expect(screen.getByText('All changes saved')).toBeTruthy());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a published page never saves itself: the status says Save updates the live page', async () => {
    ui.page.status = 'published';
    renderDetail();
    const card = await openEditor('The story we were sold');
    // Fake only the timer the autosave effect would schedule, and run well past it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.change(within(card).getByDisplayValue('The story we were sold'), { target: { value: 'Live edit' } });
    expect(screen.getByText(/save to update the live page/i)).toBeTruthy();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(ui.savePage).not.toHaveBeenCalled();
    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1));
  });

  // Publishing moves no version, so only the status can tell a draft's autosave that the page
  // is live now. Sabotage: send no `expectedStatus`; or ignore `status_changed` in `save`.
  it.each([
    ['published', 'This page went live while you were writing.', 'Save to the live page', true],
    ['in_review', 'This page was sent for review while you were writing.', 'Save', true],
    ['published', 'This page went live while you were writing.', 'Save to the live page', false],
  ])('a draft that became %s elsewhere stops saving itself, keeps the words and says so (%#)', async (status, title, saveLabel, canReadAgain) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderDetail();
    const card = await openEditor('The story we were sold');
    fireEvent.change(within(card).getByDisplayValue('The story we were sold'), { target: { value: 'Words of mine' } });
    ui.page.status = status;
    if (!canReadAgain) ui.getPage.mockRejectedValueOnce(new Error('offline')); // the refusal alone has to stop it
    ui.savePage.mockRejectedValueOnce(new CmsApiError('moved', 'conflict', 409, { reason: 'status_changed', currentStatus: status, expectedStatus: 'draft', currentVersion: 1 }));
    await runAutosave();
    const notice = await screen.findByTestId('status-moved');
    expect(ui.savePage.mock.calls[0]![2]).toMatchObject({ expectedVersion: 1, expectedStatus: 'draft' });
    expect(within(notice).getByText(title)).toBeTruthy();
    expect(within(notice).queryByRole('button', { name: 'Put my changes in a draft' }) !== null).toBe(status === 'published');
    expect(within(card).getByDisplayValue('Words of mine')).toBeTruthy();
    fireEvent.change(within(card).getByDisplayValue('Words of mine'), { target: { value: 'Words of mine, and more' } });
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(ui.savePage).toHaveBeenCalledTimes(1);
    fireEvent.click(within(notice).getByRole('button', { name: saveLabel }));
    await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(2));
    expect(ui.savePage.mock.calls[1]![2]).toMatchObject({ expectedStatus: status, sections: [{ data: { heading: 'Words of mine, and more' } }, {}] });
    await waitFor(() => expect(screen.queryByTestId('status-moved')).toBeNull());
  });

  // The server refuses a writer's save of a page that is no draft. Sabotage: offer Save to everyone.
  it.each(['published', 'in_review'])('a writer whose page became %s is offered no Save it would refuse, and is told what to do', async (status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { getEffectiveAccess } = await import('../../../client/accessClient.js');
    vi.mocked(getEffectiveAccess).mockResolvedValue({ roles: ['editor'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' } as never);
    try {
      renderDetail();
      const card = await openEditor('The story we were sold');
      fireEvent.change(within(card).getByDisplayValue('The story we were sold'), { target: { value: 'Words of mine' } });
      ui.page.status = status;
      ui.savePage.mockRejectedValueOnce(new CmsApiError('moved', 'conflict', 409, { reason: 'status_changed', currentStatus: status, expectedStatus: 'draft', currentVersion: 1 }));
      await runAutosave();
      const notice = await screen.findByTestId('status-moved');
      expect(within(notice).getAllByRole('button').map((b) => b.textContent)).toEqual([...(status === 'published' ? ['Put my changes in a draft'] : []), 'Discard them']);
      expect(within(notice).queryByText(/ask someone who may publish/) !== null).toBe(status === 'in_review');
    } finally {
      vi.mocked(getEffectiveAccess).mockResolvedValue({ roles: ['owner'], scopes: ['workspace:read', 'workspace:write', 'host:members:manage', 'host:content:publish'], basis: 'member' } as never);
    }
  });

  it('"+" after a section inserts there, through the picker, and opens the new section', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderDetail();
    fireEvent.click(await within(await screen.findByTestId('public-preview', {}, { timeout: 3000 })).findByRole('button', { name: 'Add a section after “The story we were sold”' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Add a section' })).getByRole('button', { name: /^Hero/ }));
    // Persist/remap a valid user-authored Hero; blank intermediate autosave has
    // its own regression below. Every insertion/remap assertion stays intact.
    fireEvent.change(within(screen.getByRole('group', { name: /^Editing/ })).getByRole('textbox', { name: /^Heading/ }), { target: { value: 'A real QA heading' } });
    expect(screen.queryByRole('dialog', { name: 'Add a section' })).toBeNull();
    await runAutosave();
    const sent = await waitFor(() => { expect(ui.savePage).toHaveBeenCalled(); return ui.savePage.mock.calls[0]![2] as { sections: Array<{ type: string }> }; });
    expect(sent.sections.map((x) => x.type)).toEqual(['richText', 'hero', 'richText']);
    expect(screen.getByRole('group', { name: /^Editing/ })).toBeTruthy();
  });

  it('a new section stays open in its editor across the save that gives it its permanent id', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderDetail();
    fireEvent.click(await within(await screen.findByTestId('public-preview', {}, { timeout: 3000 })).findByRole('button', { name: 'Add a section at the top' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Add a section' })).getByRole('button', { name: /^Hero/ }));
    // Persist/remap a valid user-authored Hero; blank intermediate autosave has
    // its own regression below. Every insertion/remap assertion stays intact.
    fireEvent.change(within(screen.getByRole('group', { name: /^Editing/ })).getByRole('textbox', { name: /^Heading/ }), { target: { value: 'A real QA heading' } });
    await runAutosave();
    await waitFor(() => expect(ui.savePage).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText('All changes saved')).toBeTruthy());
    expect(screen.getByRole('group', { name: /^Editing/ })).toBeTruthy();
  });

  it('Delete asks first, then removes the section from the page', async () => {
    renderDetail();
    const deleteBtn = async (): Promise<HTMLElement> => within(await screen.findByTestId('public-preview', {}, { timeout: 3000 })).findByRole('button', { name: 'Delete “The story we were sold”' });
    // Declined: the section stays.
    ui.confirm.mockResolvedValueOnce(false);
    fireEvent.click(await deleteBtn());
    await waitFor(() => expect(ui.confirm).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setImmediate(r)); });
    expect(within(canvas()).getByText('The story we were sold')).toBeTruthy();
    // Confirmed: it goes.
    fireEvent.click(await deleteBtn());
    await waitFor(() => expect(ui.confirm).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(canvas()).queryByText('The story we were sold')).toBeNull());
    expect(within(canvas()).getByText('Where it shows up')).toBeTruthy();
  });

  it('move and duplicate act on the page in place', async () => {
    renderDetail();
    fireEvent.click(await within(await screen.findByTestId('public-preview', {}, { timeout: 3000 })).findByRole('button', { name: 'Move “Where it shows up” up' }));
    const order = (): string[] => Array.from(canvas().querySelectorAll('[data-section-id]')).map((n) => n.querySelector('h2')?.textContent ?? '');
    expect(order()).toEqual(['Where it shows up', 'The story we were sold']);
    fireEvent.click(within(canvas()).getByRole('button', { name: 'Duplicate “Where it shows up”' }));
    expect(order()).toEqual(['Where it shows up', 'Where it shows up', 'The story we were sold']);
  });

  // PAG-04 (ADR 1287) — the section editor's screen settings start on the screen the
  // preview shows; the canvas keeps hidden sections selectable (dimmed by the CSS).
  // Red when CmsPage stops providing the previewed screen, or the canvas items lose
  // `data-owp-show-hidden`.
  it('screen settings start on the previewed screen; canvas items keep hidden sections on screen', async () => {
    renderDetail();
    // The viewport is a Desktop / Tablet / Mobile segmented control (the page-editor board).
    fireEvent.click(within(await screen.findByRole('group', { name: 'Viewport' }, { timeout: 3000 })).getByRole('button', { name: 'Mobile' }));
    const editor = await openEditor('Where it shows up');
    expect((within(editor).getByRole('radio', { name: /Mobile/ }) as HTMLInputElement).checked).toBe(true);
    const items = Array.from(canvas().querySelectorAll('.cms-cv-section'));
    expect(items.length).toBe(2);
    for (const item of items) expect(item.hasAttribute('data-owp-show-hidden')).toBe(true);
  });

  it('every section has a drag handle named for it, with keyboard instructions', async () => {
    renderDetail();
    const handle = await within(await screen.findByTestId('public-preview', {}, { timeout: 3000 })).findByRole('button', { name: 'Drag to reorder The story we were sold' });
    const describedBy = handle.getAttribute('aria-describedby');
    expect(describedBy && document.getElementById(describedBy)?.textContent).toMatch(/arrow keys/i);
  });

  it('the Sections menu lists the sections and jumps without opening an editor', async () => {
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'Jump to a section' }, { timeout: 3000 }));
    expect(await screen.findByRole('menuitem', { name: /The story we were sold/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: /Where it shows up/ }));
    // Jumped: that section is now the selected one…
    await waitFor(() => expect(canvas().querySelector('[data-section-id="sec:b"]')?.getAttribute('data-selected')).toBe('true'));
    // …and no editor opened.
    expect(screen.queryByRole('group', { name: /^Editing/ })).toBeNull();
  });

  it('Undo and Redo restore and re-apply an edit; a burst of typing is one step', async () => {
    renderDetail();
    const card = await openEditor('The story we were sold');
    const heading = within(card).getByDisplayValue('The story we were sold');
    const undo = screen.getByRole('button', { name: 'Undo' });
    expect((undo as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(heading, { target: { value: 'The story' } });
    fireEvent.change(heading, { target: { value: 'The story I was sold' } });
    fireEvent.click(undo);
    expect(within(editing('The story we were sold')).getByDisplayValue('The story we were sold')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(screen.getByDisplayValue('The story I was sold')).toBeTruthy();
  });

  it('Cmd+Z outside a text field undoes; inside one it is left to the field', async () => {
    renderDetail();
    const card = await openEditor('The story we were sold');
    const heading = within(card).getByDisplayValue('The story we were sold');
    fireEvent.change(heading, { target: { value: 'Edited' } });
    fireEvent.keyDown(heading, { key: 'z', metaKey: true });
    expect(screen.getByDisplayValue('Edited')).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true });
    expect(screen.getByDisplayValue('The story we were sold')).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'z', metaKey: true, shiftKey: true });
    expect(screen.getByDisplayValue('Edited')).toBeTruthy();
  });

  it('an autosave adds no undo step: Undo still goes back to before the edit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderDetail();
    const card = await openEditor('The story we were sold');
    fireEvent.change(within(card).getByDisplayValue('The story we were sold'), { target: { value: 'Saved edit' } });
    await runAutosave();
    await waitFor(() => expect(screen.getByText('All changes saved')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByDisplayValue('The story we were sold')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('the section picker filters by search and says so when nothing matches', async () => {
    renderDetail();
    fireEvent.click(await within(await screen.findByTestId('public-preview', {}, { timeout: 3000 })).findByRole('button', { name: 'Add a section at the top' }));
    const dialog = screen.getByRole('dialog', { name: 'Add a section' });
    expect(within(dialog).getByRole('button', { name: /^Hero/ })).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Search sections' }), { target: { value: 'zzz' } });
    expect(within(dialog).getByText('No section matches that search.')).toBeTruthy();
  });

  it('an AI rewrite is a proposal: Reject changes nothing, Accept edits the section, Undo takes it back', async () => {
    renderDetail();
    const card = await openEditor('The story we were sold');
    fireEvent.click(within(card).getByRole('button', { name: 'Shorten' }));
    const proposal = await within(card).findByRole('region', { name: 'Proposed rewrite' });
    expect(within(proposal).getByText('Short body.')).toBeTruthy();
    expect(ui.rewriteSection.mock.calls[0]![1]).toMatchObject({ sectionType: 'richText', action: 'shorten' });
    fireEvent.click(within(proposal).getByRole('button', { name: 'Reject' }));
    expect(within(card).getByDisplayValue('Body A')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Shorten' }));
    fireEvent.click(within(await within(card).findByRole('region', { name: 'Proposed rewrite' })).getByRole('button', { name: 'Accept' }));
    expect(within(editing('The story we were sold')).getByDisplayValue('Short body.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(within(editing('The story we were sold')).getByDisplayValue('Body A')).toBeTruthy();
  });
});

// ADR 1368. Sabotage: accept without saving first; drop the chosen text; refetch over what is typed.
describe('the assistant beside the page', () => {
  const field = (id: string, path: string, from: string, to: string, more = {}) => ({ id, kind: 'field', sectionId: 'sec:a', path, from, to, state: 'open', ...more });
  const offered = (...items: unknown[]): void => { sug.s.proposals = [{ proposalId: 'pp', pageId: 'p1', summary: 'Sharper words', items, createdAt: '', expiresAt: '' }]; };
  beforeEach(() => {
    sug.s.proposals = []; sug.s.conversationId = undefined; sug.s.chat = {};
    sug.list.mockReset().mockImplementation(async () => ({ proposals: sug.s.proposals, ...(sug.s.conversationId ? { conversationId: sug.s.conversationId } : {}) }));
    sug.decide.mockReset().mockImplementation(async () => {
      sug.s.proposals = [];
      return { page: { ...ui.page, version: 7, sections: [{ ...ui.page.sections[0]!, data: { heading: 'A sharper story', text: 'Body A' } }, ui.page.sections[1]!] }, proposal: {} };
    });
  });
  const start = async (): Promise<HTMLElement> => {
    renderDetail();
    await screen.findByTestId('public-preview', {}, { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: 'Assistant' }));
    return screen.findByRole('complementary', { name: 'Page assistant' });
  };

  it('on a live page, says that accepting changes it for visitors at once', async () => {
    offered(field('c1', 'heading', 'The story we were sold', 'A sharper story'));
    expect(await within(await start()).findByText(/^Accepting saves the page as you/)).toBeTruthy();
    cleanup();
    ui.page.status = 'published';
    expect(await within(await start()).findByText(/changes it for visitors at once/)).toBeTruthy();
  });

  it('opens beside the page, about what is chosen, and gives focus back when closed', async () => {
    sug.s.conversationId = 'c-1';
    const panel = await start();
    await within(panel).findByTestId('chat');
    expect(document.activeElement).toBe(within(panel).getByRole('heading', { name: 'Page assistant' }));
    expect(sug.s.chat).toMatchObject({ persist: true, conversationId: 'c-1', focus: { kind: 'cms.page', id: 'p1' } });
    expect(within(panel).getByText('Asking about: the whole page')).toBeTruthy();
    await openEditor('Where it shows up');
    await waitFor(() => expect(sug.s.chat.focus?.part).toBe('sec:b'));
    expect(within(panel).getByText('Asking about: Where it shows up')).toBeTruthy();
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(screen.queryByRole('complementary', { name: 'Page assistant' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Assistant' }));
  });

  it('saves what is typed, then takes one change; an out-of-date one can only be refused', async () => {
    offered(field('c1', 'heading', 'The story we were sold', 'A sharper story', { reason: 'Shorter' }), field('c2', 'text', 'Gone', 'New', { outOfDate: true }));
    const panel = await start();
    const review = await within(panel).findByRole('region', { name: 'Proposed rewrite' });
    expect(within(review).getByText('Shorter')).toBeTruthy();
    expect(within(review).getAllByRole('button', { name: 'Accept' })).toHaveLength(1);
    expect(within(review).getAllByRole('button', { name: 'Reject' })).toHaveLength(2);
    const card = await openEditor('Where it shows up');
    fireEvent.change(within(card).getByDisplayValue('Body B'), { target: { value: 'Typed just now' } });
    const order: string[] = [];
    ui.savePage.mockImplementationOnce(async (_o, _p, patch) => { order.push('save'); return { ...ui.page, ...patch, sections: patch.sections as typeof ui.page.sections, version: 2 }; });
    const done = sug.decide.getMockImplementation()!;
    sug.decide.mockImplementation(async (...a: unknown[]) => { order.push('decide'); return done(...a) as unknown; });
    fireEvent.click(within(review).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(order).toEqual(['save', 'decide']));
    expect(sug.decide.mock.calls[0]).toEqual(['o1', 'p1', 'pp', ['c1'], []]);
    expect(await within(canvas()).findByText('A sharper story')).toBeTruthy();
    await waitFor(() => expect(within(panel).queryByRole('region', { name: 'Proposed rewrite' })).toBeNull());
  });

  it('applies nothing when the page could not be saved, and says when the page moved on', async () => {
    offered(field('c1', 'heading', 'The story we were sold', 'A sharper story'));
    const panel = await start();
    const review = await within(panel).findByRole('region', { name: 'Proposed rewrite' });
    const card = await openEditor('Where it shows up');
    fireEvent.change(within(card).getByDisplayValue('Body B'), { target: { value: 'Typed' } });
    ui.savePage.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(within(review).getByRole('button', { name: 'Accept' }));
    expect(await within(panel).findByText(/could not be saved, so nothing was sent/)).toBeTruthy();
    expect(sug.decide).not.toHaveBeenCalled();
    sug.decide.mockRejectedValueOnce(new CmsApiError('no', 'conflict', 409, { reason: 'out_of_date' }));
    fireEvent.click(within(review).getByRole('button', { name: 'Accept' }));
    expect(await within(panel).findByText(/changed since these were suggested/)).toBeTruthy();
  });

  it('a message goes out only after the page is saved, and a failed read is said', async () => {
    sug.list.mockRejectedValueOnce(new Error('down'));
    const panel = await start();
    expect(await within(panel).findByText('Suggested changes could not be loaded.')).toBeTruthy();
    fireEvent.change(within(await openEditor('Where it shows up')).getByDisplayValue('Body B'), { target: { value: 'Typed' } });
    ui.savePage.mockRejectedValueOnce(new Error('offline'));
    let sent: { ok: boolean } | undefined;
    await act(async () => { sent = await sug.s.chat.beforeSend?.(); });
    expect(sent?.ok).toBe(false);
  });

  // Sabotage: let the panel save whatever is typed.
  it('on a live page, unsaved edits are never saved for you: no message goes, no change is taken', async () => {
    ui.page.status = 'published';
    offered(field('c1', 'heading', 'The story we were sold', 'A sharper story'));
    const panel = await start();
    const review = await within(panel).findByRole('region', { name: 'Proposed rewrite' });
    await act(async () => { expect(await sug.s.chat.beforeSend?.()).toEqual({ ok: true }); });
    fireEvent.change(within(await openEditor('Where it shows up')).getByDisplayValue('Body B'), { target: { value: 'Half a sen' } });
    await act(async () => { expect(await sug.s.chat.beforeSend?.()).toMatchObject({ ok: false, reason: expect.stringMatching(/live and has edits/) }); });
    fireEvent.click(within(review).getByRole('button', { name: 'Accept' }));
    expect(await within(panel).findByText(/live and has edits you have not saved/)).toBeTruthy();
    expect(sug.decide).not.toHaveBeenCalled();
    expect(ui.savePage).not.toHaveBeenCalled();
  });

  it('with the setting off, the page keeps its old way to the assistant', async () => {
    off.add('cms-page-assistant');
    renderDetail();
    await screen.findByTestId('public-preview', {}, { timeout: 3000 });
    expect(screen.queryByRole('button', { name: 'Assistant' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /more/i }));
    expect(await screen.findByRole('menuitem', { name: /assistant/i })).toBeTruthy();
  });
});

describe('the header', () => {
  it('Site styles asks before leaving unsaved edits', async () => {
    renderDetail();
    const panel = await openEditor('The story we were sold');
    fireEvent.change(within(panel).getByDisplayValue('The story we were sold'), { target: { value: 'Changed' } });
    ui.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Site styles' }));
    await waitFor(() => expect(ui.confirm).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('public-preview')).toBeTruthy();
  });

  it('Publish is the last workflow action; occasional actions live under More', async () => {
    renderDetail();
    await screen.findByTestId('public-preview', {}, { timeout: 3000 });
    expect(screen.queryByRole('button', { name: /check accessibility/i })).toBeNull();
    const submit = screen.getByRole('button', { name: /^Submit$/ });
    const publish = screen.getByRole('button', { name: /^Publish$/ });
    expect(submit.compareDocumentPosition(publish) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(await screen.findByRole('menuitem', { name: /check accessibility/i })).toBeTruthy();
  });
});

describe('the Page tab', () => {
  it('cleans the address as it is typed and saves it with the page', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
    const address = within(pagePanel()).getByLabelText(/address/i) as HTMLInputElement;
    fireEvent.change(address, { target: { value: 'My New Post!' } });
    expect(address.value).toBe('my-new-post-');
    await runAutosave();
    await waitFor(() => expect(ui.savePage).toHaveBeenCalled());
    expect(ui.savePage.mock.calls[0]![2]).toMatchObject({ slug: 'my-new-post-' });
  });

  it('the description saves through the search and social record, keeping its other fields', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
    const description = await within(pagePanel()).findByDisplayValue('Old description');
    fireEvent.change(description, { target: { value: 'A sharper description' } });
    expect(within(pagePanel()).getByText('21 / 160')).toBeTruthy();
    await runAutosave();
    await waitFor(() => expect(seoApi.putSeo).toHaveBeenCalledTimes(1));
    expect(seoApi.putSeo.mock.calls[0]![2]).toEqual({ metaDescription: 'A sharper description', noindex: false });
    expect(ui.savePage).not.toHaveBeenCalled();
  });

  it('each search-settings save names the version the last read or save returned', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    seoApi.getSeo.mockResolvedValueOnce({ metaDescription: 'Old description', noindex: false, etag: 's1' });
    seoApi.putSeo.mockImplementationOnce(async (_o, _p, seo) => ({ ...(seo as Record<string, unknown>), etag: 's2' }));
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
    const description = await within(pagePanel()).findByDisplayValue('Old description');
    fireEvent.change(description, { target: { value: 'First edit' } });
    await runAutosave();
    await waitFor(() => expect(seoApi.putSeo).toHaveBeenCalledTimes(1));
    fireEvent.change(await within(pagePanel()).findByDisplayValue('First edit'), { target: { value: 'Second edit' } });
    await runAutosave();
    await waitFor(() => expect(seoApi.putSeo).toHaveBeenCalledTimes(2));
    expect(seoApi.putSeo.mock.calls.map((c) => c[3])).toEqual(['s1', 's2']);
  });

  describe('search settings somebody else saved first', () => {
    afterEach(() => localStorage.clear());
    /** Description edited here, the save refused, then the title edited too. */
    const refused = async (): Promise<HTMLElement> => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      seoApi.getSeo.mockResolvedValueOnce({ metaDescription: 'Old description', canonicalUrl: 'https://example.com/old', noindex: false, etag: 's1' });
      seoApi.putSeo.mockRejectedValueOnce(new CmsApiError('stale', 'conflict', 409, { reason: 'stale_write' }));
      renderDetail();
      fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
      fireEvent.change(await within(pagePanel()).findByDisplayValue('Old description'), { target: { value: 'Mine' } });
      await runAutosave();
      const notice = await screen.findByTestId('seo-conflict');
      fireEvent.change(within(pagePanel()).getByDisplayValue('Launch post'), { target: { value: 'New title' } });
      await runAutosave();
      expect(ui.savePage).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(seoApi.putSeo).toHaveBeenCalledTimes(1);
      seoApi.getSeo.mockResolvedValueOnce({ metaDescription: 'Theirs', canonicalUrl: 'https://example.com/new', noindex: false, etag: 's2' });
      return notice;
    };

    it('says so once and waits; Overwrite saves only the changed field on top of their version', async () => {
      const notice = await refused();
      fireEvent.click(within(notice).getByRole('button', { name: 'Overwrite with mine' }));
      await waitFor(() => expect(seoApi.putSeo).toHaveBeenCalledTimes(2));
      expect(seoApi.putSeo.mock.calls[1]!.slice(2)).toEqual([{ metaDescription: 'Mine', canonicalUrl: 'https://example.com/new', noindex: false, etag: 's2' }, 's2', 'draft']);
      await waitFor(() => expect(screen.queryByTestId('seo-conflict')).toBeNull());
    });

    it('Reload shows their version and saves none of mine', async () => {
      const notice = await refused();
      fireEvent.click(within(notice).getByRole('button', { name: 'Reload their version' }));
      expect(await within(pagePanel()).findByDisplayValue('Theirs')).toBeTruthy();
      expect(screen.queryByTestId('seo-conflict')).toBeNull();
      // The page's own edit is untouched.
      expect(within(pagePanel()).getByDisplayValue('New title')).toBeTruthy();
      expect(seoApi.putSeo).toHaveBeenCalledTimes(1);
    });
  });

  describe('moving to another page before a reply lands', () => {
    afterEach(() => localStorage.clear());
    /** Page p8 open, with a link to p9. Ids of its own, so no kept copy reaches another case. */
    const renderTwo = (): void => {
      render(
        <MemoryRouter initialEntries={['/cms/p/o1/p8']}>
          <Link to="/cms/p/o1/p9">go to p9</Link>
          <Link to="/cms/p/o1/p8">go to p8</Link>
          <Routes><Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} /></Routes>
        </MemoryRouter>,
      );
    };
    const pageTab = async (): Promise<void> => { fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 })); };

    it('a late read of the first page\'s search settings is not shown on the second', async () => {
      let release!: () => void;
      seoApi.getSeo
        .mockReturnValueOnce(new Promise((r) => { release = () => r({ metaDescription: 'About p8', noindex: true }); }))
        .mockResolvedValueOnce({ metaDescription: 'About p9', noindex: false });
      renderTwo();
      await pageTab();
      fireEvent.click(screen.getByRole('link', { name: 'go to p9' }));
      await pageTab();
      await within(pagePanel()).findByDisplayValue('About p9');
      await act(async () => { release(); });
      expect(within(pagePanel()).getByDisplayValue('About p9')).toBeTruthy();
      expect(seoApi.getSeo.mock.calls.map((c) => c[1])).toEqual(['p8', 'p9']);
    });

    /** p8 → p9 → p8, waiting for each opening's own reads. */
    const leaveAndReturn = async (): Promise<void> => {
      fireEvent.click(screen.getByRole('link', { name: 'go to p9' }));
      await waitFor(() => expect(seoApi.getSeo).toHaveBeenCalledTimes(2));
      await act(async () => {});
      fireEvent.click(screen.getByRole('link', { name: 'go to p8' }));
      await waitFor(() => expect(seoApi.getSeo).toHaveBeenCalledTimes(3));
      await act(async () => {});
      await pageTab();
    };

    it('back on a page whose save was still running, the old title is not saved over the new one', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let release!: () => void;
      ui.savePage.mockReturnValueOnce(new Promise((r) => { release = () => r({ ...ui.page, pageId: 'p8', title: 'New title', version: 2 }); }));
      renderTwo();
      await pageTab();
      fireEvent.change(await within(pagePanel()).findByDisplayValue('Launch post'), { target: { value: 'New title' } });
      await runAutosave();
      await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1));
      await leaveAndReturn();
      await within(pagePanel()).findByDisplayValue('Launch post'); // read before the save landed
      await act(async () => { release(); });
      expect(within(pagePanel()).getByDisplayValue('New title')).toBeTruthy();
      await runAutosave();
      expect(ui.savePage).toHaveBeenCalledTimes(1);
    });

    it.each([['nothing typed since', null], ['text typed since', 'Newer p8']])('back on a page whose search settings were still saving, with %s', async (_name, typed) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let release!: () => void;
      seoApi.getSeo
        .mockResolvedValueOnce({ metaDescription: 'About p8', noindex: false, etag: 'a1' })
        .mockResolvedValueOnce({ metaDescription: 'About p9', noindex: false, etag: 'b1' })
        .mockResolvedValueOnce({ metaDescription: 'About p8', noindex: false, etag: 'a1' });
      seoApi.putSeo.mockReturnValueOnce(new Promise((r) => { release = () => r({ metaDescription: 'New p8', noindex: false, etag: 'a2' }); }));
      renderTwo();
      await pageTab();
      fireEvent.change(await within(pagePanel()).findByDisplayValue('About p8'), { target: { value: 'New p8' } });
      await runAutosave();
      await waitFor(() => expect(seoApi.putSeo).toHaveBeenCalledTimes(1));
      await leaveAndReturn();
      const field = await within(pagePanel()).findByDisplayValue('About p8');
      if (typed) fireEvent.change(field, { target: { value: typed } });
      await act(async () => { release(); });
      expect(within(pagePanel()).getByDisplayValue(typed ?? 'New p8')).toBeTruthy();
      await runAutosave();
      expect(seoApi.putSeo.mock.calls.map((c) => c[3])).toEqual(typed ? ['a1', 'a2'] : ['a1']);
    });

    it('a late save reply of the first page does not become the second page\'s baseline', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let release!: () => void;
      seoApi.getSeo
        .mockResolvedValueOnce({ metaDescription: 'About p8', noindex: false, etag: 'a1' })
        .mockResolvedValueOnce({ metaDescription: 'About p9', noindex: false, etag: 'b1' });
      seoApi.putSeo.mockReturnValueOnce(new Promise((r) => { release = () => r({ metaDescription: 'New p8', noindex: false, etag: 'a2' }); }));
      renderTwo();
      await pageTab();
      fireEvent.change(await within(pagePanel()).findByDisplayValue('About p8'), { target: { value: 'New p8' } });
      await runAutosave();
      await waitFor(() => expect(seoApi.putSeo).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('link', { name: 'go to p9' }));
      await pageTab();
      const second = await within(pagePanel()).findByDisplayValue('About p9');
      await act(async () => { release(); });
      fireEvent.change(second, { target: { value: 'New p9' } });
      await runAutosave();
      await waitFor(() => expect(seoApi.putSeo).toHaveBeenCalledTimes(2));
      expect(seoApi.putSeo.mock.calls[1]!.slice(1)).toEqual(['p9', { metaDescription: 'New p9', noindex: false, etag: 'b1' }, 'b1', 'draft']);
    });
  });

  it('a failed search-and-social read says so and offers no fields to overwrite it', async () => {
    seoApi.getSeo.mockRejectedValueOnce(new Error('boom'));
    renderDetail();
    fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
    expect(await within(pagePanel()).findByText(/could not be read/i)).toBeTruthy();
    expect(within(pagePanel()).queryByLabelText(/^description/i)).toBeNull();
  });

  it('History compares a seeded update by position and takes one section; Undo takes it back', async () => {
    const head = { versionId: 'pver:seed', version: 1, origin: 'seed', publishedAt: '2026-10-05T09:00:00Z', publishedBy: 'system (seeded update)' };
    // UXG-1112-14: the list carries no sections; Compare reads the capture.
    ui.listVersions.mockResolvedValue([{ ...head, snapshot: { title: 'Launch post', slug: 'p' } }]);
    ui.getVersion.mockResolvedValueOnce({ ...head, snapshot: { title: 'Launch post', slug: 'p', sections: [
      { sectionId: 'sec:s1', type: 'richText', data: { heading: 'The story we were sold', text: 'Body A' } },
      { sectionId: 'sec:s2', type: 'richText', data: { heading: 'Where it shows up, with an example', text: 'Body B' } },
    ] } });
    try {
      renderDetail();
      fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
      fireEvent.click(within(pagePanel()).getByText('History'));
      fireEvent.click(await within(pagePanel()).findByRole('button', { name: 'Compare' }));
      const dialog = await screen.findByRole('dialog');
      expect(ui.getVersion).toHaveBeenCalledWith('o1', ui.page.pageId, 'pver:seed');
      expect(within(dialog).queryByText('Only in your draft.')).toBeNull();
      expect(within(dialog).getAllByText('Heading').length).toBeGreaterThan(0); // the form's name, not the key
      expect(within(dialog).queryByText('heading')).toBeNull();
      fireEvent.click(within(dialog).getByRole('button', { name: /^Use this version of Where it shows up/ }));
      fireEvent.click(within(dialog).getByRole('button', { name: /close/i }));
      // Focus goes back to Compare, not to <body> (the busy button was disabled).
      await waitFor(() => expect(document.activeElement?.textContent).toBe('Compare'));
      // The draft has it: open that section on the Edit tab.
      fireEvent.click(screen.getByRole('tab', { name: 'Edit' }));
      const card = await openEditor('Where it shows up, with an example');
      expect(within(card).getByDisplayValue('Where it shows up, with an example')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      expect(screen.getByDisplayValue('Where it shows up')).toBeTruthy();
    } finally {
      ui.listVersions.mockResolvedValue([]);
    }
  });

  it('a Compare whose capture cannot be read says so and opens nothing', async () => {
    ui.listVersions.mockResolvedValue([{ versionId: 'pver:gone', version: 2, origin: 'publish', publishedAt: '2026-10-05T09:00:00Z', publishedBy: 'u', snapshot: { title: 'Launch post', slug: 'p' } }]);
    ui.getVersion.mockRejectedValueOnce(new Error('boom'));
    try {
      renderDetail();
      fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
      fireEvent.click(within(pagePanel()).getByText('History'));
      const compare = await within(pagePanel()).findByRole('button', { name: 'Compare' });
      fireEvent.click(compare);
      await waitFor(() => expect(toastApi.error).toHaveBeenCalledWith('Could not load this version to compare. Try again.'));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(compare.hasAttribute('disabled')).toBe(false);
    } finally {
      ui.listVersions.mockResolvedValue([]);
    }
  });
});

// CMS-HERO-AUTOSAVE-1: use the actual picker and form, not a prefilled section.
describe('incomplete Hero draft autosave', () => {
  async function addHero(): Promise<HTMLElement> {
    renderDetail();
    fireEvent.click(await within(await screen.findByTestId('public-preview')).findByRole('button', { name: 'Add a section at the top' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Add a section' })).getByRole('button', { name: /^Hero/ }));
    return screen.getByRole('group', { name: /^Editing/ });
  }

  it('keeps a new Hero with no heading local, then saves the entered heading once with the loaded version', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const editor = await addHero();
    const heading = within(editor).getByRole('textbox', { name: /^Heading/ });
    if (!(heading instanceof HTMLInputElement)) throw new Error('Actual Hero heading input missing');
    // It starts with a note that says what to write; emptied, the server would refuse the page.
    expect(heading.value).toBe('[TODO: What this page promises, in one line]');
    fireEvent.change(heading, { target: { value: '' } });
    await runAutosave();
    expect(ui.savePage).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    expect(screen.getByText('Finish “Hero” so the page can save itself. Your changes are not saved yet.')).toBeTruthy();
    fireEvent.change(heading, { target: { value: 'One small next step' } });
    await runAutosave();
    await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1));
    expect(ui.savePage).toHaveBeenCalledWith('o1', 'p1', expect.objectContaining({ expectedVersion: 1, sections: expect.arrayContaining([expect.objectContaining({ type: 'hero', data: expect.objectContaining({ heading: 'One small next step' }) })]) }));
    // Await the status the save's resolution writes, rather than racing it.
    expect(await screen.findByText('All changes saved')).toBeTruthy();
    expect(screen.queryByText('Finish “Hero” so the page can save itself. Your changes are not saved yet.')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  // The server refuses each of these; a finished one of the same type must not be held back.
  it('knows an unfinished section of every kind the server refuses', () => {
    const s = (type: string, data: Record<string, unknown>, ref?: string): Section => ({ sectionId: 'x', type, data, ...(ref ? { ref } : {}) }) as unknown as Section;
    const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['hero', { heading: '  ' }, { heading: 'H' }],
      ['cta', { href: '/a' }, { label: 'Go' }],
      ['form', {}, { formId: 'f' }],
      ['productGrid', { storeOrgId: 'o', productIds: [] }, { storeOrgId: 'o', productIds: ['p'] }],
      ['entityDetail', { tenantId: 't', typeName: 'n', titleField: 'a' }, { tenantId: 't', typeName: 'n', titleField: 'a', entityId: 'e' }],
      ['faq', { items: [{ q: 'Q', a: '' }] }, { items: [{ q: 'Q', a: 'A' }] }],
      ['quotes', { items: [{ quote: '' }] }, { items: [{ quote: 'Good' }] }],
      ['video', { title: 'T', description: 'D' }, { title: 'T', description: 'D', youtubeUrl: 'https://youtu.be/x' }],
      ['embed', { src: 'https://a.example' }, { src: 'https://a.example', title: 'Map' }],
    ];
    for (const [type, missing, done] of pairs) {
      expect(isUnfinished(s(type, missing)), type).toBe(true);
      expect(isUnfinished(s(type, done)), type).toBe(false);
    }
    expect(isUnfinished(s('hero', {}, 'shared-1')), 'a shared section keeps its content elsewhere').toBe(false);
    expect(isUnfinished(s('richText', {}))).toBe(false);
  });

  it('explicit Save still submits the invalid Hero and exposes the server validation error without claiming it saved', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.change(within(await addHero()).getByRole('textbox', { name: /^Heading/ }), { target: { value: '' } });
    ui.savePage.mockRejectedValueOnce(new Error('hero.heading is required.'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('hero.heading is required.'));
    expect(ui.savePage).toHaveBeenCalledTimes(1);
    expect(ui.savePage).toHaveBeenCalledWith('o1', 'p1', expect.objectContaining({ expectedVersion: 1, sections: expect.arrayContaining([expect.objectContaining({ type: 'hero', data: expect.objectContaining({ heading: '' }) })]) }));
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    expect(screen.queryByText('All changes saved')).toBeNull();
    await runAutosave();
    expect(ui.savePage).toHaveBeenCalledTimes(1);
  });
});

/**
 * ADR 1364 — typing on the page. Sabotage: mark the published page (drop the context
 * check in `useFieldMarks`); save without `expected`; let a needed text be emptied.
 */
describe('typing on the page (ADR 1364)', () => {
  const drawn = (name: string): Promise<HTMLElement> => within(canvas()).findByRole('heading', { level: 2, name });
  const boxes = (): HTMLElement[] => within(canvas()).queryAllByRole('textbox');
  const type = (el: HTMLElement, text: string): void => { el.textContent = text; fireEvent.input(el); };

  it('a headline is edited with the keyboard alone, as one undo step', async () => {
    renderDetail();
    await screen.findByTestId('public-preview', {}, { timeout: 3000 });
    const heading = await drawn('The story we were sold');
    expect(heading.tabIndex).toBe(0);
    heading.focus();
    fireEvent.keyDown(heading, { key: 'Enter' });
    const box = within(canvas()).getByRole('textbox', { name: 'Heading in “The story we were sold”' });
    expect(box.textContent).toBe('The story we were sold');
    type(box, 'A better story');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await drawn('A better story')).toBeTruthy();
    expect(boxes()).toHaveLength(0);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('A better story'));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await drawn('The story we were sold')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Escape puts the text back; leaving the box keeps what was typed', async () => {
    renderDetail();
    await screen.findByTestId('public-preview', {}, { timeout: 3000 });
    fireEvent.click(await drawn('Where it shows up'));
    type(boxes()[0]!, 'Nope');
    fireEvent.keyDown(boxes()[0]!, { key: 'Escape' });
    fireEvent.click(await drawn('Where it shows up'));
    type(boxes()[0]!, 'Where it is seen');
    fireEvent.blur(boxes()[0]!);
    expect(await drawn('Where it is seen')).toBeTruthy();
  });

  it('typing past the limit is refused, and counted near it', async () => {
    renderDetail();
    await screen.findByTestId('public-preview', {}, { timeout: 3000 });
    fireEvent.click(await drawn('Where it shows up'));
    const box = boxes()[0]!;
    type(box, 'x'.repeat(199));
    expect(within(canvas()).getByText('199 of 200 characters')).toBeTruthy();
    const input = (data: string): boolean => fireEvent(box, new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true }));
    expect(input('y')).toBe(true);
    expect(input('yz')).toBe(false);
    // Past the limit by a route the browser does not let us stop: not saved, not cut.
    type(box, 'x'.repeat(201));
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(boxes()).toHaveLength(1);
    fireEvent.keyDown(box, { key: 'Escape' });
  });

  it('off, a click on the page edits nothing and nothing is marked', async () => {
    off.add('cms-inline-editing');
    renderDetail();
    await screen.findByTestId('public-preview', {}, { timeout: 3000 });
    fireEvent.click(await drawn('Where it shows up'));
    expect(boxes()).toHaveLength(0);
    expect(canvas().querySelector('[data-cms-field]')).toBeNull();
  });

  it('a published page carries no marks', () => {
    const { container } = render(<MemoryRouter><RenderSections mode="public" sections={[
      { sectionId: 'h', type: 'hero', data: { heading: 'H', ctaLabel: 'Go', ctaUrl: '/x' } },
      { sectionId: 'f', type: 'faq', data: { items: [{ q: 'Q', a: 'A' }] } },
      { sectionId: 'c', type: 'columns', data: { columns: [{ title: 'T', text: 'x' }] } },
      { sectionId: 'r', type: 'richText', data: { heading: 'R', text: 'Body' } },
    ]} /></MemoryRouter>);
    expect(container.textContent).toContain('Body');
    expect(container.innerHTML).not.toContain('data-cms-');
    expect(container.querySelector('details')!.open).toBe(false);
  });

  it('rich text goes to the editor and back unchanged, or is edited as written', () => {
    const text = 'One **bold** and *leaning* `code` ==lit== [a link](/x).\n\n### Sub\n\n- a\n- **b**\n\n1. c\n2. d\n\n> said\n\nLast *';
    expect(docToProse(proseToDoc(text))).toBe(text);
    expect(proseRoundTrips(text)).toBe(true);
    expect(proseRoundTrips('* a\n* b\n\n3) c')).toBe(true); // other marks for the same list
    // A mark on a trailing space would show its asterisks.
    expect(docToProse({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'bold ', marks: [{ type: 'bold' }] }, { type: 'text', text: 'on' }] }] })).toBe('**bold** on');
    expect(proseRoundTrips('**bold **word')).toBe(false);
  });

  // P3. Sabotage: number an item by its place on the page; store a dropped file's name
  // instead of the library's token; let a list pass its limit.
  it('every mark names the stored field it shows, past items the page leaves out', () => {
    const cols = [{ text: '' }, { title: 'First', text: 'One', eyebrow: 'E1', badge: 'B1', imageToken: 'i1', alt: 'A1', items: [{ label: '' }, { label: 'Row', meta: 'M' }] }, { title: 'Second', text: 'Two', imageToken: 'i2', alt: 'A2' }];
    const layouts = ['cards', 'list', 'plans', 'board', 'gallery', 'logos', 'features', 'marquee', 'bento', 'split', 'rows', 'steps', 'timeline', 'tiles', 'stats'];
    const queue = { title: 'Queue', label: 'QL', note: 'QN', rows: [{ id: 'x' }, { title: 'Job', meta: 'JM', status: 'S' }] };
    const samples: { type: string; data: Record<string, unknown> }[] = [
      ...layouts.map((layout) => ({ type: 'columns', data: { layout, heading: `L ${layout}`, columns: cols } })),
      { type: 'pricing', data: { plans: [{ blurb: 'no name' }, { name: 'Pro', status: 'Open', blurb: 'PB', ctaLabel: 'Buy', ctaUrl: '/b' }] } },
      { type: 'quotes', data: { items: [{ name: 'nobody' }, { quote: 'Good', name: 'Ann', role: 'Lead' }] } },
      { type: 'comparison', data: { columns: ['A', 'B'], rows: [{ cells: ['x'] }, { label: 'Speed', cells: ['fast', 'slow'] }], note: 'CN', legend: 'CL' } },
      { type: 'image', data: { token: 't1', alt: 'Pic', caption: 'Cap' } },
      { type: 'cta', data: { heading: 'C', label: 'Go', url: '/x', imageToken: 't2', alt: 'Back', queue } },
      { type: 'statusTable', data: { heading: 'ST', label: 'SL', points: ['p1'], columns: ['Tag', 'Item'], rows: [{ cells: ['a', 'b'], status: 'Late', tone: 'bad' }] } },
      { type: 'conversation', data: { title: 'CT', subtitle: 'CS', exchanges: [{ q: 'no answer' }, { q: 'Q1', a: 'A1', gate: 'G' }] } },
      { type: 'featureIndex', data: { groups: [{ name: 'empty' }, { name: 'Leads', key: 'L', lede: 'GL', items: [{ label: 'Capture' }] }] } },
      { type: 'partyViews', data: { parties: [{ needs: ['x'] }, { label: 'Owner', needsLabel: 'NL', needs: ['n1'], viewTitle: 'VT', viewLabel: 'VL', note: 'PN', rows: [{ id: 'z' }, { title: 'Sofa', meta: 'SM' }] }] } },
      { type: 'stageChart', data: { note: 'SN', stages: [{ label: 'no count' }, { label: 'Asked', count: 3 }] } },
      { type: 'decisionTree', data: { trees: [{ title: 'empty' }, { title: 'T', question: 'TQ', evidence: 'TE', nodes: [{ id: 'n', text: 'Node?', options: [{ label: 'Y' }] }] }] } },
    ];
    for (const { type, data } of samples) {
      const { container, unmount } = render(<MemoryRouter><FieldMarksContext.Provider value><RenderSections mode="public" sections={[{ sectionId: 's', type, data } as never]} /></FieldMarksContext.Provider></MemoryRouter>);
      const marks = [...container.querySelectorAll<HTMLElement>('[data-cms-field]')];
      const name = `${type} ${String(data.layout ?? '')}`;
      expect(marks.length, name).toBeGreaterThan(1);
      for (const el of marks) {
        const path = el.getAttribute('data-cms-field')!;
        const stored = getField(data, path);
        // An element drawn empty can be typed into: the item is there, its words are not.
        if (!el.textContent && el.tagName !== 'IMG') { expect(stored ?? '', `${name} ${path}`).toBe(''); continue; }
        expect(typeof stored, `${name} ${path}`).toBe('string');
        expect(el.tagName === 'IMG' ? el.getAttribute('src') : el.textContent, `${name} ${path}`).toContain(stored);
        expect(fieldAt(type, path)?.kind, `${name} ${path}`).toMatch(el.tagName === 'IMG' ? /^image$/ : /^(text|rich)$/);
      }
      unmount();
    }
  });

  const withSections = async (sections: unknown[], run: () => Promise<void>): Promise<void> => {
    const was = ui.page.sections;
    ui.page.sections = sections as typeof was;
    try { renderDetail(); await screen.findByTestId('public-preview', {}, { timeout: 3000 }); await run(); } finally { ui.page.sections = was; }
  };

  it('a file dropped on a picture goes through the media library, with its description', async () => {
    vi.mocked(uploadAsset).mockResolvedValue({ assetId: 'n', name: 'n.png', serveUrl: '/n', serveToken: 'tok-new', altText: 'A new view' } as never);
    await withSections([{ sectionId: 'sec:i', type: 'image', data: { token: 'tok-old', alt: 'An old view', caption: 'C' } }], async () => {
      const img = await within(canvas()).findByRole('button', { name: 'Replace picture: An old view' });
      const file = new File(['x'], 'n.png', { type: 'image/png' });
      fireEvent.drop(img, { dataTransfer: { files: [new File(['x'], 'n.txt', { type: 'text/plain' })], types: ['Files'] } });
      expect(uploadAsset).not.toHaveBeenCalled();
      fireEvent.drop(img, { dataTransfer: { files: [file], types: ['Files'] } });
      expect(uploadAsset).toHaveBeenCalledWith('o1', file);
      await waitFor(() => expect(img.getAttribute('src')).toBe('/asset/tok-new'));
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      await waitFor(() => expect(img.getAttribute('src')).toBe('/asset/tok-old'));
      fireEvent.click(img);
      expect(await screen.findByRole('dialog')).toBeTruthy();
    });
  });

  it('a list item is moved, added and removed where it stands, by key or by button', async () => {
    const items = [{ q: 'One?', a: 'First.' }, { q: 'Two?', a: 'Second.' }];
    await withSections([{ sectionId: 'sec:f', type: 'faq', data: { items } }], async () => {
      const asked = (): (string | null)[] => [...canvas().querySelectorAll('summary')].map((x) => x.textContent);
      const one = await within(canvas()).findByText('One?');
      one.focus();
      fireEvent.keyDown(one, { key: 'ArrowUp', altKey: true }); // already first
      expect(asked()).toEqual(['One?', 'Two?']);
      fireEvent.keyDown(one, { key: 'ArrowDown', altKey: true });
      await waitFor(() => expect(asked()).toEqual(['Two?', 'One?']));
      await waitFor(() => expect(document.activeElement?.textContent).toBe('One?'));
      const bar = within(canvas()).getByRole('toolbar', { name: 'Items, item 2' });
      fireEvent.click(within(bar).getByRole('button', { name: 'Add an item after 2 in Items' }));
      await waitFor(() => expect(asked()).toEqual(['Two?', 'One?', 'Question']));
      fireEvent.keyDown(within(canvas()).getByText('Question'), { key: 'Backspace', altKey: true });
      await waitFor(() => expect(asked()).toEqual(['Two?', 'One?']));
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
      await waitFor(() => expect(asked()).toHaveLength(3));
    });
  });

  // P5 (D6). Sabotage: give a hint the first section's name; draw the canvas in every
  // frame; count a section inside a scrolling box as too wide.
  it('all sizes: one frame takes edits, the others follow, and a hint names its section', async () => {
    const was = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes('1100px'), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as never;
    try {
      renderDetail();
      await screen.findByTestId('public-preview', {}, { timeout: 3000 });
      fireEvent.click(within(screen.getByRole('group', { name: 'Viewport' })).getByRole('button', { name: 'All sizes' }));
      const frame = (name: string): HTMLElement => screen.getByRole('region', { name });
      const desktop = frame('Desktop, 1280 px');
      const phone = frame('Mobile, 390 px');
      expect(within(desktop).getAllByRole('toolbar').length).toBe(2);
      expect(phone.querySelector('[data-cms-field], .cms-cv')).toBeNull();
      fireEvent.click(within(phone).getByRole('button', { name: 'Edit here' }));
      expect(desktop.querySelector('.cms-cv')).toBeNull();
      const heading = within(phone).getByRole('heading', { name: 'The story we were sold' });
      fireEvent.click(heading);
      const box = within(phone).getByRole('textbox');
      box.textContent = 'Told once'; fireEvent.input(box); fireEvent.keyDown(box, { key: 'Enter' });
      await waitFor(() => expect(desktop.textContent).toContain('Told once'));
      // A form needs a whole width: that size alone, until it is closed.
      fireEvent.click(within(phone).getByRole('button', { name: 'Edit “Told once”' }));
      expect(screen.queryByRole('region', { name: 'Desktop, 1280 px' })).toBeNull();
    } finally { window.matchMedia = was; }
  });

  it('a size hint finds text past the edge, cut text and small targets, in the right section', () => {
    document.body.innerHTML = `
      <div data-section-id="ok"><p>Fine</p><p>In <a href="/x" style="display:inline" data-r="0,0,30,12">a line</a></p><div style="overflow-x:auto"><table data-r="0,0,900,40"><tbody><tr><td>x</td></tr></tbody></table></div></div>
      <div data-cms-section="wide"><div class="cms-cv-chrome"><button data-r="0,0,9,9">e</button></div><p data-r="0,0,500,20">Long</p></div>
      <div data-section-id="tight"><p style="overflow-x:hidden" data-s="300">Cut</p><button data-r="0,0,20,20">x</button></div>`;
    Object.defineProperty(document.documentElement, 'clientWidth', { value: 390, configurable: true });
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const [x, y, w, h] = (this.getAttribute('data-r') ?? '0,0,100,30').split(',').map(Number) as [number, number, number, number];
      return new DOMRect(x, y, w, h);
    });
    document.querySelectorAll<HTMLElement>('[data-s]').forEach((el) => Object.defineProperty(el, 'scrollWidth', { value: Number(el.dataset.s) }));
    try {
      expect(sizeHints(document, ['ok', 'wide', 'tight'])).toEqual([
        { sectionId: 'wide', problem: 'wide' },
        { sectionId: 'tight', problem: 'clipped' }, { sectionId: 'tight', problem: 'target' },
      ]);
    } finally { rect.mockRestore(); delete (document.documentElement as { clientWidth?: number }).clientWidth; document.body.innerHTML = ''; }
  });
});

/**
 * ADR 1366 P4 — releases in the editor and on their own page. Sabotage: `heldAction`
 * always false; drop `blocked` from Publish all; show Publish while approval is required;
 * send the first undo with a choice already made.
 */
describe('site releases (ADR 1366)', () => {
  const home = { kind: 'page', pageId: 'p1', title: 'Launch post' };
  const openRelease = (): void => {
    render(
      <MemoryRouter initialEntries={['/cms/releases/o1/r1']}>
        <Routes><Route path="/cms/releases/:routeOrgId/:releaseId" element={<ReleasesPage />} /></Routes>
      </MemoryRouter>,
    );
  };

  it('a page in a release says where it goes live, loses its own launch buttons, and gets them back when taken out', async () => {
    rel.s.list = [rel.make({ items: [home] })];
    renderDetail();
    expect(await screen.findByText(/goes live with the release “Spring launch”/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open the release' }).getAttribute('href')).toBe('/cms/releases/o1/r1');
    const timed = (): Element | null => document.querySelector('#cms-pg-publishing ~ .action-bar input[type="datetime-local"]');
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    expect(timed(), 'no time of its own').toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Take out' }));
    expect(await screen.findByRole('button', { name: 'Publish' })).toBeTruthy();
    expect(timed()).toBeTruthy();
    expect(rel.s.calls).toEqual([['remove', 'o1', 'r1', 'p1']]);
  });

  it('the More menu puts a page in a new release', async () => {
    renderDetail();
    await screen.findByTestId('public-preview', {}, { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: /more/i }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Add to a release/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Add to a release' });
    fireEvent.change(await within(dialog).findByLabelText('Release name'), { target: { value: 'Autumn' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(rel.s.calls).toEqual([['create', 'o1', 'Autumn'], ['add', 'o1', 'r-new', 'p1', undefined]]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('nothing goes live while a page has a problem, and the problem is named', async () => {
    rel.s.list = [rel.make({ items: [home], problems: [{ pageId: 'p1', title: 'Launch post', reason: 'slug_taken' }] })];
    openRelease();
    expect(await screen.findByText('Another live page has this address.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Publish all' }).hasAttribute('disabled')).toBe(true);
  });

  it('where publishing needs approval the only way on is review; a page can be read as it will be', async () => {
    rel.s.approvalRequired = true;
    rel.s.list = [rel.make({ items: [home] })];
    openRelease();
    const send = await screen.findByRole('button', { name: 'Send for review' });
    expect(screen.queryByRole('button', { name: 'Publish all' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Preview Launch post' }));
    expect(await screen.findByRole('heading', { name: 'The reviewed words' })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: /close/i })[0]!);
    fireEvent.click(send);
    expect(await screen.findByText(/Waiting for approval/)).toBeTruthy();
    expect(rel.s.calls).toEqual([['submit', 'o1', 'r1', undefined]]);
  });

  it('a new look joins the release, launches without a page, and can be taken out', async () => {
    rel.s.list = [rel.make({ canAddStyles: true })];
    openRelease();
    expect(await screen.findByText('No pages in this release')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add the site styles' }));
    expect((await screen.findByRole('link', { name: 'Site styles' })).getAttribute('href')).toBe('/domains#site-styles');
    expect(screen.getByText('New look goes live')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Preview Site styles' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Publish all' }));
    await waitFor(() => expect(rel.s.calls.map((c) => c[0])).toEqual(['addStyles', 'publish']));
    cleanup();
    rel.s.calls = [];
    rel.s.list = [rel.make({ siteStyles: true, problems: [{ pageId: 'site-style', title: 'Site styles', reason: 'style_brand_locked' }] })];
    openRelease();
    expect(await screen.findByText(/colours of a locked brand/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Publish all' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Take Site styles out of the release' }));
    await waitFor(() => expect(rel.s.calls).toEqual([['remove', 'o1', 'r1', 'site-style']]));
  });

  it('a release that a workflow made says what it changed, why, and what it left out', async () => {
    rel.s.list = [rel.make({ items: [home], about: {
      changes: [{ pageId: 'p1', title: 'Launch post', reason: 'Shorter heading', toFix: 1, warnings: 0, unknown: 0 }],
      leftOut: [{ pageId: 'p2', title: 'Pricing', reason: 'draft_open' }, { pageId: 'p3', title: 'About', reason: 'rate_limited' }],
    } })];
    openRelease();
    const made = (await screen.findByRole('heading', { name: 'What was changed' })).closest('section')!;
    expect(made.textContent).toContain('Launch post: Shorter heading');
    expect(made.textContent).toContain('1 thing to fix');
    const out = screen.getByRole('heading', { name: 'Left out' }).closest('section')!;
    expect(out.textContent).toContain('Pricing: Someone is already editing it.');
    expect(out.textContent).toContain('About: It could not be changed.');
  });

  // Sabotage: drop `mayPublish` from the reopen button.
  it('someone who may not launch it cannot stop a timed launch, but may take back one in review', async () => {
    const { getEffectiveAccess } = await import('../../../client/accessClient.js');
    const editor = { roles: ['editor'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' as const };
    vi.mocked(getEffectiveAccess).mockResolvedValueOnce(editor as never);
    rel.s.list = [rel.make({ items: [home], state: 'scheduled', scheduledAt: '2099-01-01T00:00:00Z' })];
    openRelease();
    await screen.findByRole('button', { name: 'Preview Launch post' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Change it again' })).toBeNull());
    cleanup();
    vi.mocked(getEffectiveAccess).mockResolvedValueOnce(editor as never);
    rel.s.list = [rel.make({ items: [home], state: 'in_review' })];
    openRelease();
    expect(await screen.findByRole('button', { name: 'Change it again' })).toBeTruthy();
  });

  it('publish all, then undo: a page changed since the launch is asked about, not overwritten', async () => {
    rel.s.edited = true;
    rel.s.list = [rel.make({ items: [home] })];
    openRelease();
    const publish = await screen.findByRole('button', { name: 'Publish all' });
    await waitFor(() => expect(publish.hasAttribute('disabled')).toBe(false));
    fireEvent.click(publish);
    fireEvent.click(await screen.findByRole('button', { name: 'Undo this release' }));
    const dialog = await screen.findByRole('dialog', { name: 'Some pages changed since the launch' });
    expect(within(dialog).getByText('Pricing')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Leave them as they are' }));
    await waitFor(() => expect(rel.s.calls).toEqual([['publish', 'o1', 'r1'], ['undo', 'r1', undefined], ['undo', 'r1', 'leave']]));
  });
});

// ADR 1369 D4. Sabotage: the menu without releases (all three workflows end in one); no organization in the address.
describe('Work on several pages', () => {
  const Where = (): JSX.Element => { const at = useLocation(); return <p data-testid="where">{at.pathname + at.search}</p>; };
  const list = (): void => {
    render(<MemoryRouter initialEntries={['/cms']}><Routes><Route path="/cms" element={<CmsPage />} /><Route path="/builder" element={<Where />} /></Routes></MemoryRouter>);
  };

  it('opens the chosen workflow\'s own start form, for this organization', async () => {
    list();
    fireEvent.click(await screen.findByRole('button', { name: 'Work on several pages' }));
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
    fireEvent.click(screen.getAllByRole('menuitem')[1]!);
    expect((await screen.findByTestId('where')).textContent).toBe('/builder?template=cms.bulk-edit&orgId=o1');
  });

  it('is not offered while releases are off', async () => {
    off.add('cms-site-releases');
    list();
    expect(await screen.findByRole('button', { name: /New page/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Work on several pages' })).toBeNull();
  });
});
