/**
 * A workflow action acts on what the editor shows. `transition` publishes the
 * SAVED page and its reply replaced the editor state, so Publish with unsaved
 * edits published the old content and silently dropped the edits (fixed in
 * f7b6a8053). The editor now saves first, and a failed save stops the
 * transition. Also pins the ADR 0828 phase 3 review checklist: a blocking
 * finding disables Publish, and "Show me" opens that section's editor.
 *
 * Sabotage that turns it red: drop `!(await save())` from `runAction`
 * (CmsPage.tsx) — or ignore its result; drop `blocked` from the checklist's
 * confirm `disabled`; make `onFix` stop calling `selectSection`.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, within, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom';
import type { ReactNode } from 'react';
import i18n from '../../../i18n/index.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
import type { Page, Section } from '../cmsClient.js';
import { UNSAVED_COPY_MAX_AGE_MS, UNSAVED_COPY_MAX_CHARS, dropUnsavedCopy, keepUnsavedCopy, keptWords, readUnsavedCopy, type UnsavedCopy } from '../unsavedCopy.js';

vi.mock('../PublicPreviewFrame.js', () => ({
  PublicPreviewFrame: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: (id: string) => makeFeatureAccess({ enabled: id !== 'comments' }),
}));
const ui = vi.hoisted(() => {
  const page: Page = { pageId: 'p1', title: 'Old title', slug: 'p', status: 'draft', sections: [] as Section[], version: 1, updatedAt: '2026-01-01T00:00:00Z' };
  return {
    page,
    confirm: vi.fn(async () => true),
    savePage: vi.fn(async (_org: string, _id: string, patch: { title?: string }): Promise<Page> => ({ ...page, title: patch.title ?? page.title, version: page.version + 1 })),
    getPage: vi.fn(async (_org: string, _id: string): Promise<Page> => page),
    openLiveDraft: vi.fn(),
    transition: vi.fn(async (): Promise<Page> => ({ ...page, title: 'New title', status: 'published', version: 2 })),
  };
});
vi.mock('../../../ui/confirm.js', () => ({ confirm: ui.confirm }));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../cmsClient.js', () => ({
  SECTION_TYPES: ['hero'],
  PAGE_STATUSES: ['draft', 'in_review', 'published', 'archived'],
  SYSTEM_SITE_ORG: 'host-site',
  assetUrl: (token: string) => `/asset/${token}`,
  cmsErrorInfo: () => null,
  CmsApiError: class extends Error {},
  listOrgs: vi.fn(async () => [{ orgId: 'o1', name: 'Org One' }]),
  listPages: vi.fn(async () => [ui.page]),
  getDesignPolicy: async () => ({ designersOnly: false, lockStructure: false, mayDesign: true, mayManage: true }),
  getLanguageSettings: vi.fn(async () => ({ baseLocale: 'en', supportedLocales: [], autoTranslateOnPublish: false })),
  putLanguageSettings: vi.fn(), getPageReview: vi.fn(async () => null), getPage: ui.getPage, openLiveDraft: ui.openLiveDraft,
  createPage: vi.fn(), deletePage: vi.fn(), savePage: ui.savePage, transition: ui.transition, translateSection: vi.fn(),
  listVersions: vi.fn(async () => []), restoreVersion: vi.fn(),
  schedulePublish: vi.fn(), cancelSchedule: vi.fn(),
  listSharedSections: vi.fn(async () => []), createSharedSection: vi.fn(), updateSharedSection: vi.fn(),
  deleteSharedSection: vi.fn(), listSharedSectionPages: vi.fn(async () => []),
  listLocaleGrants: vi.fn(async () => []), putLocaleGrant: vi.fn(), setLocalePublish: vi.fn(), getTranslationStatus: vi.fn(async () => ({ locales: [], sections: {}, counts: {} })), confirmTranslationSource: vi.fn(),
}));
// The checklist asks which old addresses are redirected (ADR 1377 item 6): none here.
vi.mock('../redirectClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listRedirects: vi.fn(async () => ({ redirects: [], site: { hosts: [], own: [] } })) }));
// ADR 0836 — the editor reads the caller's org access (admin tier): an admin here.
vi.mock('../../../client/accessClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listMembers: vi.fn(async () => []), getEffectiveAccess: vi.fn(async () => ({ roles: ['owner'], scopes: ['workspace:read', 'workspace:write', 'workspace:admin', 'host:members:manage', 'host:content:publish'], basis: 'member' as const })) }));
vi.mock('../../users/usersClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getMeIfSignedIn: vi.fn(async () => null) }));
vi.mock('../../media/mediaClient.js', () => ({ listAssets: vi.fn(async () => []), uploadAsset: vi.fn(), absoluteServeUrl: (u: string) => u }));
vi.mock('../../sharing/sharingClient.js', () => ({ createLink: vi.fn(), listLinks: vi.fn(async () => []), revokeLink: vi.fn(), sharedPageUrl: (t: string) => `/shared/${t}` }));
// The Page tab reads and writes the page's search and social record.
vi.mock('../../publishing/publishingClient.js', () => ({ getSeo: vi.fn(async () => null), putSeo: vi.fn(async (_o: string, _p: string, seo: unknown) => seo) }));
vi.mock('../../site/siteConfigClient.js', () => ({ getSiteConfig: vi.fn(async () => { throw new Error('forbidden'); }), putSiteConfig: vi.fn(), invalidateFrontPage: vi.fn() }));

import { CmsPage } from '../CmsPage.js';
import { getEffectiveAccess } from '../../../client/accessClient.js';
import { __resetBackendSessionForTest, setBackendSessionUser } from '../../../auth/backendSession.js';
import { __resetStorageSubjectForTest, setStorageSubject } from '../../../platform/storage.js';
import { getMeIfSignedIn, type User } from '../../users/usersClient.js';
import { getSeo } from '../../publishing/publishingClient.js';
import { toast } from '../../../ui/toast.js';

// The page is one shared object: each case starts from the draft the workflow cases expect.
afterEach(() => { __resetStorageSubjectForTest(); __resetBackendSessionForTest(); vi.mocked(getMeIfSignedIn).mockReset().mockResolvedValue(null); });
const signIn = (userId: string): void => { act(() => setBackendSessionUser({ userId } as User)); };
beforeEach(() => { localStorage.clear(); signIn('ana'); ui.page.status = 'draft'; ui.page.title = 'Old title'; ui.page.version = 1; ui.confirm.mockResolvedValue(true); });
afterEach(() => { cleanup(); ui.savePage.mockClear(); ui.transition.mockClear(); ui.confirm.mockClear(); vi.mocked(toast.error).mockClear(); });

async function editTitleThenPublish(): Promise<void> {
  render(
    <MemoryRouter initialEntries={['/cms/p/o1/p1']}>
      <Routes><Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} /></Routes>
    </MemoryRouter>,
  );
  // Generous waits: this suite runs inside a full gate on a shared machine.
  fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
  const title = await screen.findByDisplayValue('Old title', {}, { timeout: 3000 });
  fireEvent.change(title, { target: { value: 'New title' } });
  fireEvent.click(screen.getByRole('button', { name: /^Publish$/ }));
  // Publish opens the review checklist first (ADR 0828 phase 3); confirm it.
  const dialog = await screen.findByRole('dialog', { name: 'Review before you go on' }, { timeout: 3000 });
  fireEvent.click(within(dialog).getByRole('button', { name: /^Publish$/ }));
}

describe('a workflow action saves unsaved edits first', () => {
  it('Publish with an edited title saves it, then publishes', async () => {
    await editTitleThenPublish();
    // Save then publish is two round trips; allow for a loaded test runner.
    await waitFor(() => expect(ui.transition).toHaveBeenCalled(), { timeout: 3000 });
    expect(ui.savePage).toHaveBeenCalledTimes(1);
    expect(ui.savePage.mock.calls[0]![2]).toMatchObject({ title: 'New title', expectedVersion: 1 });
    expect(ui.savePage.mock.invocationCallOrder[0]!).toBeLessThan(ui.transition.mock.invocationCallOrder[0]!);
  });

  it('a failed save stops the publish', async () => {
    ui.savePage.mockRejectedValueOnce(new Error('validation failed'));
    await editTitleThenPublish();
    await waitFor(() => expect(ui.savePage).toHaveBeenCalled(), { timeout: 3000 });
    // The failed save reports itself and returns false in the same chain that
    // would call `transition` next — wait for the report, then drain.
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(ui.transition).not.toHaveBeenCalled();
  });

  // ADR 1315 — only whoever manages members may save a redirect. Sabotage: offer it to everyone.
  it.each([['an administrator', ['host:members:manage'], 1], ['a publisher', [], 0]] as const)('after "Unpublish", a redirect is offered to whoever may save one: %s', async (_name, more, offers) => {
    ui.page.status = 'published';
    const usual = vi.mocked(getEffectiveAccess).getMockImplementation()!;
    vi.mocked(getEffectiveAccess).mockResolvedValue({ roles: [], scopes: ['workspace:read', 'workspace:write', 'host:content:publish', ...more], basis: 'member' } as never);
    ui.transition.mockResolvedValueOnce({ ...ui.page, status: 'draft', version: 2 });
    try {
      render(
        <MemoryRouter initialEntries={['/cms/p/o1/p1']}>
          <Routes><Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} /></Routes>
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Unpublish' }, { timeout: 3000 }));
      expect(await screen.findByRole('button', { name: /^Publish$/ }, { timeout: 3000 })).toBeTruthy();
      expect(vi.mocked(ui.confirm).mock.calls.filter((call: unknown[]) => JSON.stringify(call).includes('/p/p'))).toHaveLength(offers);
    } finally { vi.mocked(getEffectiveAccess).mockImplementation(usual); }
  });

  it('a to-do left in the text blocks Publish in the checklist, and Show me selects that section', async () => {
    ui.page.sections = [{ sectionId: 'sec:t', type: 'richText', data: { heading: 'Examples', text: '[TODO: an example]' } }];
    try {
      render(
        <MemoryRouter initialEntries={['/cms/p/o1/p1']}>
          <Routes><Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} /></Routes>
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole('button', { name: /^Publish$/ }, { timeout: 3000 }));
      const dialog = await screen.findByRole('dialog', { name: 'Review before you go on' });
      const confirmBtn = within(dialog).getByRole('button', { name: 'Fix 1 first' }) as HTMLButtonElement;
      expect(confirmBtn.disabled).toBe(true);
      expect(within(dialog).getByText(/A to-do is left in .Examples./)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole('button', { name: /^Show me: A to-do is left in .Examples./ }));
      expect(screen.queryByRole('dialog', { name: 'Review before you go on' })).toBeNull();
      // "Show me" opens that section in place.
      expect(screen.getByRole('group', { name: 'Editing “Examples”' })).toBeTruthy();
      expect(ui.transition).not.toHaveBeenCalled();
    } finally {
      ui.page.sections = [];
    }
  });
});

/**
 * Campaign Studio PAG-01 — the editor keeps unsaved changes in this browser.
 *
 * Drives the real editor (the cmsWorkflowSavesFirst harness). Red when: changes to
 * a live page are not kept, or are kept after a save or a confirmed discard; the
 * kept copy is applied or saved unasked; the offer shows for a copy that says what
 * the page already says, is too old or malformed; an older base version is not
 * named; new edits overwrite an unanswered offer; one page's copy is offered on
 * another page or another org.
 */
const KEY = 'cms-unsaved:ana:o1:p1';
const stored = (): (UnsavedCopy & Record<string, unknown>) | null => { const raw = localStorage.getItem(KEY); return raw === null ? null : JSON.parse(raw) as UnsavedCopy & Record<string, unknown>; };
const content = (title: string): UnsavedCopy['content'] => ({ title, slug: 'p', sections: [] });
const seed = (over: Partial<UnsavedCopy> = {}): void => localStorage.setItem(KEY, JSON.stringify({ baseVersion: 4, at: Date.now() - 60_000, who: 'ana', content: content('Kept title'), seo: null, ...over }));
const offer = (): HTMLElement | null => screen.queryByTestId('unsaved-copy');

async function openEditor(): Promise<HTMLInputElement> {
  render(
    <MemoryRouter initialEntries={['/cms/p/o1/p1']}>
      <Routes><Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} /><Route path="/cms" element={<p>The page list</p>} /></Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('tab', { name: 'Page' }, { timeout: 3000 }));
  return screen.findByDisplayValue<HTMLInputElement>(ui.page.title, {}, { timeout: 3000 });
}
/** Past the copy's write delay (1 s), on real timers. */
const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 1200)); }); };

describe('PAG-01 — the editor keeps unsaved changes to a live page in the browser', () => {
beforeEach(() => { ui.page.status = 'published'; ui.page.title = 'Live title'; ui.page.version = 4; });

describe('the kept copy itself', () => {
  const NOW = 1_800_000_000_000;
  const copy = { baseVersion: 3, content: content('T'), seo: null };
  it('round-trips per org and page, and is removed on request', () => {
    expect(keepUnsavedCopy('ana', 'o1', 'p1', copy, NOW)).toBe(true);
    expect(readUnsavedCopy('ana', 'o1', 'p1', NOW)).toEqual({ ...copy, at: NOW });
    expect(readUnsavedCopy('ana', 'o1', 'p2', NOW)).toBeNull();
    expect(readUnsavedCopy('ana', 'o2', 'p1', NOW)).toBeNull();
    expect(readUnsavedCopy('ben', 'o1', 'p1', NOW), 'nobody else').toBeNull();
    expect(readUnsavedCopy(null, 'o1', 'p1', NOW), 'nobody known yet').toBeNull();
    dropUnsavedCopy('ana', 'o1', 'p2');
    expect(readUnsavedCopy('ana', 'o1', 'p1', NOW)).not.toBeNull();
    dropUnsavedCopy('ana', 'o1', 'p1');
    expect(localStorage.length).toBe(0);
    expect(keepUnsavedCopy('ana', '', 'p1', copy, NOW)).toBe(false);
    expect(keepUnsavedCopy(null, 'o1', 'p1', copy, NOW)).toBe(false);
    expect(keepUnsavedCopy('ana', 'o1', '', copy, NOW)).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it('is good for seven days to the millisecond, then removed', () => {
    keepUnsavedCopy('ana', 'o1', 'p1', copy, NOW);
    expect(UNSAVED_COPY_MAX_AGE_MS).toBe(604_800_000);
    expect(readUnsavedCopy('ana', 'o1', 'p1', NOW + UNSAVED_COPY_MAX_AGE_MS)).not.toBeNull();
    expect(readUnsavedCopy('ana', 'o1', 'p1', NOW + UNSAVED_COPY_MAX_AGE_MS + 1)).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('a copy too large to keep is refused and takes any older copy with it', () => {
    keepUnsavedCopy('ana', 'o1', 'p1', copy, NOW);
    expect(UNSAVED_COPY_MAX_CHARS).toBe(400_000);
    expect(keepUnsavedCopy('ana', 'o1', 'p1', { ...copy, content: content('x'.repeat(UNSAVED_COPY_MAX_CHARS)) }, NOW)).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it.each([
    ['not JSON', '{'],
    ['JSON null', 'null'],
    ['no content', JSON.stringify({ who: 'ana', baseVersion: 3, at: NOW, seo: null })],
    ['a title that is not text', JSON.stringify({ who: 'ana', baseVersion: 3, at: NOW, seo: null, content: { title: 5, slug: 'p', sections: [] } })],
    ['no slug', JSON.stringify({ who: 'ana', baseVersion: 3, at: NOW, seo: null, content: { title: 'T', sections: [] } })],
    ['sections that are not a list', JSON.stringify({ who: 'ana', baseVersion: 3, at: NOW, seo: null, content: { title: 'T', slug: 'p', sections: {} } })],
    ['no version', JSON.stringify({ who: 'ana', at: NOW, seo: null, content: content('T') })],
    ['a fractional version', JSON.stringify({ who: 'ana', baseVersion: 3.5, at: NOW, seo: null, content: content('T') })],
    ['no time', JSON.stringify({ who: 'ana', baseVersion: 3, seo: null, content: content('T') })],
    ['a time in the future', JSON.stringify({ who: 'ana', baseVersion: 3, at: NOW + 1, seo: null, content: content('T') })],
    ['a search record that is not an object', JSON.stringify({ who: 'ana', baseVersion: 3, at: NOW, seo: 'x', content: content('T') })],
  ])('refuses and removes %s', (_name, raw) => {
    localStorage.setItem(KEY, raw);
    expect(readUnsavedCopy('ana', 'o1', 'p1', NOW)).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});

describe('a browser that several people sign in on', () => {
  const written = (): string[] => Object.keys(localStorage).filter((k) => k.startsWith('cms-unsaved:')).sort();

  // Sabotage: leave the person out of the key.
  it('one person\'s words are not offered to the next, whose own are kept beside them; the first finds hers again', async () => {
    seed();
    signIn('ben');
    const title = await openEditor();
    await settle();
    expect(offer()).toBeNull();
    fireEvent.change(title, { target: { value: 'Ben\'s title' } });
    await settle();
    expect(written()).toEqual([KEY, 'cms-unsaved:ben:o1:p1']);
    cleanup();
    signIn('ana');
    await openEditor();
    fireEvent.click(within(await screen.findByTestId('unsaved-copy')).getByRole('button', { name: 'Restore the changes' }));
    expect(await screen.findByDisplayValue('Kept title')).toBeTruthy();
  });

  it('a copy stamped with another person is refused under any key', () => {
    seed();
    localStorage.setItem('cms-unsaved:ben:o1:p1', localStorage.getItem(KEY)!);
    expect(readUnsavedCopy('ben', 'o1', 'p1', Date.now())).toBeNull();
    expect(written()).toEqual([KEY]);
  });

  it('nothing is offered or kept until the person is known; then the offer appears', async () => {
    seed();
    act(() => __resetBackendSessionForTest());
    await openEditor();
    expect(offer()).toBeNull();
    signIn('ana');
    expect(await screen.findByTestId('unsaved-copy')).toBeTruthy();
  });

  // Sabotage: let a session without a user mean `anonymous` whatever the auth layer says.
  it('somebody signed in whose session has no person yet is asked for again, not filed as nobody', async () => {
    const kept = JSON.parse((seed(), localStorage.getItem(KEY)!)) as Record<string, unknown>;
    localStorage.setItem('cms-unsaved:anonymous:o1:p1', JSON.stringify({ ...kept, who: 'anonymous' }));
    vi.mocked(getMeIfSignedIn).mockResolvedValueOnce(null).mockResolvedValue({ userId: 'ana' } as User);
    act(() => { setBackendSessionUser(null); setStorageSubject('auth-uid-1'); });
    const title = await openEditor();
    await waitFor(() => expect(getMeIfSignedIn).toHaveBeenCalledTimes(1));
    await settle();
    expect(offer()).toBeNull();
    fireEvent.change(title, { target: { value: 'Typed before the answer' } });
    expect(await screen.findByTestId('unsaved-copy')).toBeTruthy();
    await settle();
    expect(stored()?.content.title).toBe('Kept title');
    expect(written()).toEqual([KEY, 'cms-unsaved:anonymous:o1:p1'].sort());
  });

  it('the next person leaving the page does not delete the copy of the one who opened it', async () => {
    fireEvent.change(await openEditor(), { target: { value: 'Ana typed this' } });
    await settle();
    expect(written()).toEqual([KEY]);
    signIn('ben');
    fireEvent.click(screen.getByRole('button', { name: /Back to pages/ }));
    await waitFor(() => expect(ui.confirm).toHaveBeenCalledTimes(1));
    await settle();
    expect(written()).toEqual([KEY]);
  });

  it('a visitor whom the auth layer calls signed out keeps a copy as nobody', async () => {
    act(() => { setBackendSessionUser(null); setStorageSubject(null); });
    fireEvent.change(await openEditor(), { target: { value: 'No account' } });
    await settle();
    expect(written()).toEqual(['cms-unsaved:anonymous:o1:p1']);
  });

  it('an open offer is hidden from the next person and returns with its owner', async () => {
    seed();
    await openEditor();
    expect(await screen.findByTestId('unsaved-copy')).toBeTruthy();
    signIn('ben');
    expect(offer()).toBeNull();
    signIn('ana');
    expect(offer()).not.toBeNull();
  });

  it('what is on screen when somebody else signs in is not kept as theirs', async () => {
    const title = await openEditor();
    signIn('ben');
    fireEvent.change(title, { target: { value: 'Ana typed this' } });
    await settle();
    expect(written()).toEqual([]);
  });

  it('a copy that names nobody, or is past its time, is removed when the editor opens; another person\'s fresh one stays', async () => {
    const kept = JSON.parse((seed(), localStorage.getItem(KEY)!)) as Record<string, unknown>;
    localStorage.clear();
    localStorage.setItem('cms-unsaved:o1:p1', JSON.stringify({ ...kept, who: undefined }));
    localStorage.setItem('cms-unsaved:cem:o1:p9', JSON.stringify({ ...kept, who: 'cem', at: Date.now() - UNSAVED_COPY_MAX_AGE_MS - 1 }));
    localStorage.setItem('cms-unsaved:ben:o1:p9', JSON.stringify({ ...kept, who: 'ben' }));
    await openEditor();
    expect(offer()).toBeNull();
    expect(written()).toEqual(['cms-unsaved:ben:o1:p9']);
  });
});

describe('editing a live page', () => {
  it('keeps the unsaved changes in the browser with the version they were made on, and saves nothing', async () => {
    const title = await openEditor();
    expect(stored()).toBeNull();
    fireEvent.change(title, { target: { value: 'Edited title' } });
    // Not on every keystroke: nothing is written a third of a second later.
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(stored()).toBeNull();
    await settle();
    expect(stored()).toMatchObject({ baseVersion: 4, content: { title: 'Edited title', slug: 'p', sections: [] }, seo: null });
    expect(ui.savePage).not.toHaveBeenCalled();
  });

  it('Save removes the copy', async () => {
    const title = await openEditor();
    fireEvent.change(title, { target: { value: 'Edited title' } });
    await settle();
    expect(stored()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }));
    await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 3000 });
  });

  it('typing the saved text back removes the copy', async () => {
    const title = await openEditor();
    fireEvent.change(title, { target: { value: 'Edited title' } });
    await settle();
    fireEvent.change(title, { target: { value: 'Live title' } });
    await waitFor(() => expect(stored()).toBeNull());
  });

  it('leaving and confirming the discard removes the copy; declining keeps it', async () => {
    const title = await openEditor();
    fireEvent.change(title, { target: { value: 'Edited title' } });
    await settle();
    ui.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: /Back to pages/ }));
    await waitFor(() => expect(ui.confirm).toHaveBeenCalledTimes(1));
    expect(stored()).toMatchObject({ content: { title: 'Edited title' } });
    fireEvent.click(screen.getByRole('button', { name: /Back to pages/ }));
    await screen.findByText('The page list');
    expect(stored()).toBeNull();
  });
});

describe('reopening a page that has a kept copy', () => {
  it('offers the changes without applying them, and Restore puts them in the editor unsaved', async () => {
    seed();
    const title = await openEditor();
    const box = within(await screen.findByTestId('unsaved-copy'));
    expect(box.getByText('This browser kept changes to this page that were never saved.')).toBeTruthy();
    expect(box.queryByText(/has been saved since/)).toBeNull();
    expect(title.value).toBe('Live title');
    fireEvent.click(box.getByRole('button', { name: 'Restore the changes' }));
    await waitFor(() => expect(title.value).toBe('Kept title'));
    expect(offer()).toBeNull();
    expect(ui.savePage).not.toHaveBeenCalled();
    // Restored work is unsaved work: it is kept again, on the page's current version.
    await settle();
    expect(stored()).toMatchObject({ baseVersion: 4, content: { title: 'Kept title' } });
  });

  it('Discard removes the copy and leaves the page as it was', async () => {
    seed();
    const title = await openEditor();
    fireEvent.click(within(await screen.findByTestId('unsaved-copy')).getByRole('button', { name: 'Discard them' }));
    expect(offer()).toBeNull();
    expect(stored()).toBeNull();
    expect(title.value).toBe('Live title');
  });

  it('says when the page has been saved since the changes were made', async () => {
    seed({ baseVersion: 2 });
    await openEditor();
    expect(within(await screen.findByTestId('unsaved-copy')).getByText('The page has been saved since (it is now version 4; these changes were made on version 2). Restoring puts the older changes on top of the newer page.')).toBeTruthy();
  });

  describe('with search settings that were saved since', () => {
    const base = { metaTitle: 'Old meta', metaDescription: 'Old words', noindex: false, etag: 's1' };
    const reopen = async (now: Partial<typeof base>): Promise<HTMLButtonElement> => {
      vi.mocked(getSeo).mockResolvedValueOnce({ ...base, ...now, etag: 's2' });
      seed({ content: content('Live title'), seo: { ...base, metaDescription: 'My words' }, seoBase: base });
      await openEditor();
      const restore = within(await screen.findByTestId('unsaved-copy')).getByRole<HTMLButtonElement>('button', { name: 'Restore the changes' });
      await waitFor(() => expect(restore.disabled).toBe(false));
      return restore;
    };
    const older = /^Someone saved the search settings after these changes were made/;

    it('Restore puts back only the field changed here', async () => {
      const restore = await reopen({ metaTitle: 'Their meta' });
      expect(screen.queryByText(older)).toBeNull();
      fireEvent.click(restore);
      expect(await screen.findByDisplayValue('My words')).toBeTruthy();
      // Kept again: their title (not shown in this editor) is still there, on the record it is now based on.
      await settle();
      expect(stored()).toMatchObject({ seo: { metaTitle: 'Their meta', metaDescription: 'My words' }, seoBase: { metaDescription: 'Old words', etag: 's2' } });
    });

    it('says so when both changed the same field', async () => {
      await reopen({ metaDescription: 'Their words' });
      expect(screen.getByText(older)).toBeTruthy();
    });
  });

  // The page they were writing went live: it is shown to a writer, not edited, so "Restore" has
  // nowhere to put the words. Sabotage: show the notice only when the page can be edited; forget
  // the copy when the draft opens instead of when it is stored.
  describe('as somebody who may not change it any more', () => {
    const words: UnsavedCopy['content'] = { title: 'Kept title', slug: 'p', sections: [{ sectionId: 'sec:a', type: 'richText', data: { heading: 'Kept heading', tone: 'muted' } }] };
    const draft: Page = { pageId: 'd1', draftOf: 'p1', title: 'Live title', slug: 'p-draft', status: 'draft', sections: [], version: 7, updatedAt: '2026-01-02T00:00:00Z' };
    const writeText = vi.fn(async (_text: string) => undefined);
    const administrator = vi.mocked(getEffectiveAccess).getMockImplementation()!;
    beforeEach(() => {
      vi.mocked(getEffectiveAccess).mockResolvedValue({ roles: ['editor'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' } as never);
      ui.getPage.mockImplementation(async (_org, id) => (id === 'd1' ? draft : ui.page));
      ui.openLiveDraft.mockReset().mockResolvedValue(draft);
      writeText.mockClear(); vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
    });
    afterEach(() => { vi.mocked(getEffectiveAccess).mockImplementation(administrator); ui.getPage.mockImplementation(async () => ui.page); vi.unstubAllGlobals(); });
    const reopen = async (beside: ReactNode = null): Promise<ReturnType<typeof within>> => {
      render(
        <MemoryRouter initialEntries={['/cms/p/o1/p1']}>
          {beside}
          <Routes><Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} /></Routes>
        </MemoryRouter>,
      );
      await waitFor(() => expect(screen.queryByRole('tab', { name: 'Edit' })).toBeNull(), { timeout: 3000 });
      const box = within(await screen.findByTestId('unsaved-copy', {}, { timeout: 3000 }));
      await waitFor(() => expect(box.queryByRole('button', { name: 'Restore the changes' })).toBeNull());
      return box;
    };

    it('puts the kept words into a draft of the live page, and forgets them only when the draft is stored', async () => {
      seed({ content: words });
      let store = (): void => undefined;
      ui.savePage.mockImplementationOnce((_org, _id, patch) => new Promise((done) => { store = () => done({ ...draft, ...patch, version: 8 }); }));
      const box = await reopen();
      fireEvent.click(box.getByRole('button', { name: 'Put my changes in a draft' }));
      expect(await screen.findByRole('tab', { name: 'Edit' }, { timeout: 3000 })).toBeTruthy();
      await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1), { timeout: 5000 });
      expect(ui.savePage.mock.calls[0]).toEqual(['o1', 'd1', expect.objectContaining({ title: 'Kept title', sections: words.sections, expectedVersion: 7, expectedStatus: 'draft' })]);
      expect(stored(), 'the draft is not stored yet').toMatchObject({ content: { title: 'Kept title' } });
      // Somebody else signs in before the reply: the copy that goes is the one that was used.
      localStorage.setItem('cms-unsaved:ben:o1:p1', JSON.stringify({ ...stored(), who: 'ben' }));
      signIn('ben');
      await act(async () => { store(); });
      await waitFor(() => expect(stored()).toBeNull());
      expect(localStorage.getItem('cms-unsaved:ben:o1:p1')).not.toBeNull();
    });

    // The browser's order: the address changes after the draft is on the screen, and the page draws
    // again before the draft's own read is answered. Sabotage: let go of the words when the opening
    // starts; read the live page again on the way; settle the copy for a draft shown without them.
    describe('while the draft is still being read', () => {
      let go: ReturnType<typeof useNavigate> = () => undefined;
      const Way = (): null => { go = useNavigate(); return null; };
      const press = async (): Promise<(p: Page | Error) => Promise<void>> => {
        seed({ content: words });
        let answer: (p: Page | Error) => void = () => undefined;
        let first = true;
        ui.getPage.mockImplementation((_org, id) => {
          if (id !== 'd1') return Promise.resolve({ ...ui.page, pageId: id });
          if (!first) return Promise.resolve(draft);
          first = false;
          return new Promise((yes, no) => { answer = (p) => (p instanceof Error ? no(p) : yes(p)); });
        });
        const box = await reopen(<Way />);
        ui.getPage.mockClear();
        fireEvent.click(box.getByRole('button', { name: 'Put my changes in a draft' }));
        await waitFor(() => expect(ui.getPage).toHaveBeenCalledWith('o1', 'd1'), { timeout: 3000 });
        return (p) => act(async () => { answer(p); await new Promise((r) => setTimeout(r, 0)); });
      };
      const speak = (language: string): Promise<void> => act(async () => { await i18n.changeLanguage(language); });
      afterEach(() => speak('en'));

      const reads = (): string[] => ui.getPage.mock.calls.map((c) => c[1]);
      it('the words arrive, though the page draws again with new texts while the draft is read', async () => {
        const answer = await press();
        await speak('es');
        await answer(draft);
        await waitFor(() => expect([screen.queryAllByText('Live title').length, screen.queryAllByText('Kept title').length]).toEqual([0, 1]));
        expect(reads(), 'read once').toEqual(['d1']);
      });

      it('the live page is not read again on the way', async () => {
        await press();
        expect(reads()).toEqual(['d1']);
      });

      it('a read that fails forgets nothing', async () => {
        await (await press())(new Error('offline'));
        await waitFor(() => expect(toast.error).toHaveBeenCalled());
        expect(stored()).toMatchObject({ content: { title: 'Kept title' } });
      });

      it('they do not turn up on a third page, nor in the draft when it is opened later', async () => {
        const answer = await press();
        await act(async () => { go('/cms/p/o1/p3'); });
        await answer(draft);
        expect(screen.queryByText('Kept title')).toBeNull();
        await act(async () => { go('/cms/p/o1/d1'); });
        await waitFor(() => expect([screen.queryAllByText('Live title').length, screen.queryAllByText('Kept title').length]).toEqual([1, 0]));
        expect(stored()).toMatchObject({ content: { title: 'Kept title' } });
      });

      it('a draft read again without them does not use up the copy', async () => {
        await (await press())(draft);
        await speak('es'); // before the first save: the page is read again
        expect(await screen.findByText('Live title')).toBeTruthy();
        fireEvent.click(screen.getAllByRole('tab')[2]!);
        fireEvent.change(document.querySelector<HTMLInputElement>('.cms-page-group input')!, { target: { value: 'Something else' } });
        await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1), { timeout: 4000 });
        await act(async () => { await Promise.resolve(); });
        expect(stored()).toMatchObject({ content: { title: 'Kept title' } });
      });
    });

    it('keeps them when the draft cannot be stored, or already has somebody else’s words', async () => {
      seed({ content: words });
      ui.savePage.mockRejectedValueOnce(new Error('offline'));
      fireEvent.click((await reopen()).getByRole('button', { name: 'Put my changes in a draft' }));
      await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1), { timeout: 5000 });
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(stored()).toMatchObject({ content: { title: 'Kept title' } });
      cleanup(); ui.savePage.mockClear(); vi.mocked(toast.error).mockClear();
      ui.openLiveDraft.mockResolvedValue({ ...draft, title: 'Their words' });
      fireEvent.click((await reopen()).getByRole('button', { name: 'Put my changes in a draft' }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/already has a draft with other changes/)));
      expect(offer(), 'still on the live page, with the words').not.toBeNull();
      expect(ui.savePage).not.toHaveBeenCalled();
      expect(stored()).toMatchObject({ content: { title: 'Kept title' } });
    });

    it('keeps the address and search changes, which no draft takes, after the words are stored', async () => {
      seed({ content: { ...words, slug: 'new-address' } });
      const box = await reopen();
      expect(box.getByText(/^A draft takes the title and the sections\./)).toBeTruthy();
      fireEvent.click(box.getByRole('button', { name: 'Put my changes in a draft' }));
      await waitFor(() => expect(ui.savePage).toHaveBeenCalledTimes(1), { timeout: 5000 });
      await screen.findByText('All changes saved');
      expect(stored()).toMatchObject({ content: { slug: 'new-address' } });
    });

    it.each([['a page in review', 'in_review', ['workspace:read', 'workspace:write']], ['no right to write', 'published', ['workspace:read']]])('offers the text to copy where no draft can be made: %s', async (_name, status, scopes) => {
      ui.page.status = status as Page['status'];
      vi.mocked(getEffectiveAccess).mockResolvedValue({ roles: [], scopes, basis: 'member' } as never);
      seed({ content: { ...words, slug: 'new-address' }, seo: { noindex: false, metaDescription: 'Kept description', metaTitle: 'Same' }, seoBase: { noindex: false, metaTitle: 'Same' } });
      const box = await reopen();
      expect(box.getAllByRole('button').map((b: HTMLElement) => b.textContent)).toEqual(['Copy the text', 'Discard them']);
      fireEvent.click(box.getByRole('button', { name: 'Copy the text' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('Kept title\n\nKept heading\n\nnew-address\n\nKept description'));
      expect(stored(), 'copying forgets nothing').not.toBeNull();
      expect(ui.openLiveDraft).not.toHaveBeenCalled();
    });

    // Sabotage: drop every single word whose field is not a known text; walk the whole section.
    it('copies every word a person wrote, single words and translations too, and no setting, id or time', () => {
      const at = '2026-01-02T00:00:00.000Z';
      const sections: Section[] = [
        { sectionId: 'sec:a', type: 'downtimeCalc', data: { heading: 'Same', tone: 'muted', currency: 'EUR', guessLabel: 'Estimate', sizes: [{ label: 'Small' }] }, localizations: { fr: { guessLabel: 'Estimation' } }, aiDrafted: { fr: at }, agentEdits: [{ at, source: 'run', runId: 'run-1', paths: ['guessLabel'] }], sourceDigest: { fr: 'abc123' } },
      ];
      const live = { ...ui.page, title: 'Kept title', sections: [{ sectionId: 'sec:a', type: 'downtimeCalc', data: { heading: 'Same' } }] } as Page;
      expect(keptWords({ baseVersion: 4, at: 0, seo: null, content: { title: 'Kept title', slug: live.slug, sections } }, live).split('\n\n')).toEqual(['Estimate', 'Small', 'Estimation']);
    });
  });

  it('new edits do not overwrite an unanswered offer', async () => {
    seed();
    const title = await openEditor();
    await screen.findByTestId('unsaved-copy');
    fireEvent.change(title, { target: { value: 'Typed over it' } });
    await settle();
    expect(stored()).toMatchObject({ content: { title: 'Kept title' } });
    expect(offer()).not.toBeNull();
  });

  it('makes no offer for a copy that says what the page already says, and removes it', async () => {
    seed({ content: content('Live title') });
    await openEditor();
    await waitFor(() => expect(stored()).toBeNull());
    expect(offer()).toBeNull();
  });

  it('makes no offer for a copy that is too old, or that belongs to another page', async () => {
    seed({ at: Date.now() - UNSAVED_COPY_MAX_AGE_MS - 60_000 });
    localStorage.setItem('cms-unsaved:ana:o1:p2', JSON.stringify({ who: 'ana', baseVersion: 1, at: Date.now(), content: content('Other page'), seo: null }));
    localStorage.setItem('cms-unsaved:ana:o2:p1', JSON.stringify({ who: 'ana', baseVersion: 1, at: Date.now(), content: content('Other org'), seo: null }));
    await openEditor();
    await waitFor(() => expect(stored()).toBeNull());
    expect(offer()).toBeNull();
    expect(localStorage.getItem('cms-unsaved:ana:o1:p2')).not.toBeNull();
  });
});
});
