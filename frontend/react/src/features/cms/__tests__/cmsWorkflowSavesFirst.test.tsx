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
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import type { ReactNode } from 'react';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
import type { Page, Section } from '../cmsClient.js';
import { UNSAVED_COPY_MAX_AGE_MS, UNSAVED_COPY_MAX_CHARS, dropUnsavedCopy, keepUnsavedCopy, readUnsavedCopy, type UnsavedCopy } from '../unsavedCopy.js';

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
  putLanguageSettings: vi.fn(), getPageReview: vi.fn(async () => null), getPage: vi.fn(async () => ui.page),
  createPage: vi.fn(), deletePage: vi.fn(), savePage: ui.savePage, transition: ui.transition, translateSection: vi.fn(),
  listVersions: vi.fn(async () => []), restoreVersion: vi.fn(),
  schedulePublish: vi.fn(), cancelSchedule: vi.fn(),
  listSharedSections: vi.fn(async () => []), createSharedSection: vi.fn(), updateSharedSection: vi.fn(),
  deleteSharedSection: vi.fn(), listSharedSectionPages: vi.fn(async () => []),
  listLocaleGrants: vi.fn(async () => []), putLocaleGrant: vi.fn(), setLocalePublish: vi.fn(), getTranslationStatus: vi.fn(async () => ({ locales: [], sections: {}, counts: {} })), confirmTranslationSource: vi.fn(),
}));
// ADR 0836 — the editor reads the caller's org access (admin tier): an admin here.
vi.mock('../../../client/accessClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listMembers: vi.fn(async () => []), getEffectiveAccess: vi.fn(async () => ({ roles: ['owner'], scopes: ['workspace:read', 'workspace:write', 'workspace:admin', 'host:members:manage', 'host:content:publish'], basis: 'member' as const })) }));
vi.mock('../../users/usersClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getMeIfSignedIn: vi.fn(async () => null) }));
vi.mock('../../media/mediaClient.js', () => ({ listAssets: vi.fn(async () => []), uploadAsset: vi.fn(), absoluteServeUrl: (u: string) => u }));
vi.mock('../../sharing/sharingClient.js', () => ({ createLink: vi.fn(), listLinks: vi.fn(async () => []), revokeLink: vi.fn(), sharedPageUrl: (t: string) => `/shared/${t}` }));
// The Page tab reads and writes the page's search and social record.
vi.mock('../../publishing/publishingClient.js', () => ({ getSeo: vi.fn(async () => null), putSeo: vi.fn(async (_o: string, _p: string, seo: unknown) => seo) }));
vi.mock('../../site/siteConfigClient.js', () => ({ getSiteConfig: vi.fn(async () => { throw new Error('forbidden'); }), putSiteConfig: vi.fn(), invalidateFrontPage: vi.fn() }));

import { CmsPage } from '../CmsPage.js';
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
