/**
 * ADR 0748 correction (2026-09-27) — deleting a LIVE page is admin tier on the
 * server (like unpublish). While the caller's rights are not known, Delete is
 * offered and the server decides, so it must SAY what is at stake before, and
 * explain the remedy after an editor's 403. A generic "no permission" toast leaves
 * the editor with no next step. Once the rights are known to stop short of
 * publishing, Delete is not offered on a live page (ADR 1377 D5).
 *
 * The caller is an EDITOR (no `host:content:publish`, ADR 0942 D13) and the 403 is the real
 * `CmsApiError` envelope shape. Sabotage-witnessed (/grade-tests w17): the plain
 * confirm body for a live page reds case 1; treating every page as live reds
 * the draft case; dropping the live-403 remedy copy reds case 1; offering Delete to a
 * known editor on a live page reds case 2.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import type { ReactNode } from 'react';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

vi.mock('../PublicPreviewFrame.js', () => ({
  PublicPreviewFrame: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: (id: string) => makeFeatureAccess({ enabled: id !== 'comments' }),
}));
const ui = vi.hoisted(() => ({
  confirm: vi.fn(async (_opts: { title: string; body?: string }) => true),
  toastError: vi.fn(),
  status: 'published' as string,
  rights: vi.fn(),
}));
vi.mock('../../../ui/confirm.js', () => ({ confirm: ui.confirm }));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: ui.toastError } }));
vi.mock('../cmsClient.js', async (orig) => {
  const real = await orig<typeof import('../cmsClient.js')>();
  return {
  SECTION_TYPES: ['hero'],
  PAGE_STATUSES: ['draft', 'in_review', 'published', 'archived'],
  SYSTEM_SITE_ORG: 'host-site',
  assetUrl: (token: string) => `/asset/${token}`,
  cmsErrorInfo: real.cmsErrorInfo,
  CmsApiError: real.CmsApiError,
  listOrgs: vi.fn(async () => [{ orgId: 'o1', name: 'Org One' }]),
  listPages: vi.fn(async () => [
    { pageId: 'p1', title: 'Live Page', slug: 'live', status: ui.status, sections: [], version: 1, updatedAt: '2026-01-01T00:00:00Z' },
  ]),
  getDesignPolicy: async () => ({ designersOnly: false, lockStructure: false, mayDesign: true, mayManage: true }),
  getLanguageSettings: vi.fn(async () => ({ baseLocale: 'en', supportedLocales: [], autoTranslateOnPublish: false })),
  putLanguageSettings: vi.fn(), getPageReview: vi.fn(async () => null), getPage: vi.fn(),
  createPage: vi.fn(),
  // What the server answers an editor deleting a live page (admin tier).
  deletePage: vi.fn(async () => { throw new real.CmsApiError('Missing required scope: host:content:publish', 'forbidden_scope', 403, { requiredScope: 'host:content:publish' }); }), savePage: vi.fn(), transition: vi.fn(), translateSection: vi.fn(),
  listVersions: vi.fn(async () => []), restoreVersion: vi.fn(),
  schedulePublish: vi.fn(), cancelSchedule: vi.fn(),
  listSharedSections: vi.fn(async () => []), createSharedSection: vi.fn(), updateSharedSection: vi.fn(),
  deleteSharedSection: vi.fn(), listSharedSectionPages: vi.fn(async () => []),
  listLocaleGrants: vi.fn(async () => []), putLocaleGrant: vi.fn(), setLocalePublish: vi.fn(), getTranslationStatus: vi.fn(async () => ({ locales: [], sections: {}, counts: {} })), confirmTranslationSource: vi.fn(),
  };
});
// ADR 0836 — the editor reads the caller's org access: an EDITOR here (no admin
// tier), the caller the server 403s on a live delete.
vi.mock('../../../client/accessClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listMembers: vi.fn(async () => []), getEffectiveAccess: ui.rights }));
vi.mock('../../media/mediaClient.js', () => ({ listAssets: vi.fn(async () => []), uploadAsset: vi.fn(), absoluteServeUrl: (u: string) => u }));
vi.mock('../../sharing/sharingClient.js', () => ({ createLink: vi.fn(), listLinks: vi.fn(async () => []), revokeLink: vi.fn(), sharedPageUrl: (t: string) => `/shared/${t}` }));
// The Page tab reads and writes the page's search and social record.
vi.mock('../../publishing/publishingClient.js', () => ({ getSeo: vi.fn(async () => null), putSeo: vi.fn(async (_o: string, _p: string, seo: unknown) => seo) }));
vi.mock('../../site/siteConfigClient.js', () => ({ getSiteConfig: vi.fn(async () => { throw new Error('forbidden'); }), putSiteConfig: vi.fn(), invalidateFrontPage: vi.fn() }));

import { CmsPage } from '../CmsPage.js';
import { CmsApiError, deletePage, listPages } from '../cmsClient.js';

const EDITOR = { roles: ['editor'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' };
beforeEach(() => { ui.rights.mockReset().mockResolvedValue(EDITOR); });

afterEach(() => { cleanup(); ui.confirm.mockClear(); ui.toastError.mockClear(); });

async function openPageMenu(): Promise<void> {
  render(
    <MemoryRouter initialEntries={['/cms']}>
      <Routes><Route path="/cms" element={<CmsPage />} /></Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText('Live Page')).toBeTruthy());
  fireEvent.click(screen.getAllByRole('button', { name: /Live Page/ }).find((b) => b.getAttribute('aria-haspopup'))!);
}
async function deleteFromMenu(): Promise<void> {
  await openPageMenu();
  fireEvent.click(await screen.findByRole('menuitem', { name: /Delete/ }));
  await waitFor(() => expect(ui.confirm).toHaveBeenCalled());
}

describe('CMS delete of a live page (ADR 0748 correction)', () => {
  it('the confirm says the page is live and that only an admin can delete it; an editor 403 explains the remedy', async () => {
    ui.status = 'published';
    ui.rights.mockRejectedValue(new Error('rights not read'));
    await deleteFromMenu();
    expect(ui.confirm.mock.calls[0]![0].body).toMatch(/live/i);
    expect(ui.confirm.mock.calls[0]![0].body).toMatch(/admin/i);
    await waitFor(() => expect(ui.toastError).toHaveBeenCalled());
    expect(String(ui.toastError.mock.calls[0]![0])).toMatch(/Unpublish it first, or ask an admin/);
  });

  it('an editor whose rights are known is not offered Delete on a live page, and can still copy it', async () => {
    ui.status = 'published';
    await openPageMenu();
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: /Delete/ })).toBeNull());
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent?.trim())).toEqual(['Open', 'Clone']);
  });

  // The list was read before the page went live. Sabotage: send no status with the delete.
  it('a page that went live since the list was read is asked about again, as a live page', async () => {
    ui.status = 'draft';
    ui.rights.mockResolvedValue({ ...EDITOR, scopes: [...EDITOR.scopes, 'host:content:publish'] });
    const moved = (): CmsApiError => new CmsApiError('moved', 'conflict', 409, { reason: 'status_changed', currentStatus: 'published', expectedStatus: 'draft' });
    vi.mocked(deletePage).mockClear().mockRejectedValueOnce(moved()).mockResolvedValueOnce(undefined);
    vi.mocked(listPages).mockClear();
    await deleteFromMenu();
    await waitFor(() => expect(ui.confirm).toHaveBeenCalledTimes(2));
    expect(ui.confirm.mock.calls.map(([o]) => /live/i.test(o.body ?? ''))).toEqual([false, true]);
    await waitFor(() => expect(vi.mocked(deletePage).mock.calls).toEqual([['o1', 'p1', 'draft'], ['o1', 'p1', 'published']]));
    expect(vi.mocked(listPages).mock.calls.length, 'the list is read again').toBeGreaterThan(1);
    expect(ui.toastError).not.toHaveBeenCalled();
  });

  // ADR 1315 — only whoever manages members may save a redirect. Sabotage: offer it to everyone.
  it('after a live page is deleted, a redirect is offered to an administrator, and not to a publisher', async () => {
    ui.status = 'published';
    const publisher = [...EDITOR.scopes, 'host:content:publish'];
    for (const [scopes, asked] of [[publisher, 1], [[...publisher, 'host:members:manage'], 2]] as const) {
      ui.confirm.mockClear();
      ui.rights.mockResolvedValue({ ...EDITOR, scopes });
      vi.mocked(deletePage).mockClear().mockResolvedValueOnce(undefined);
      vi.mocked(listPages).mockClear();
      await openPageMenu();
      await waitFor(() => expect(ui.rights).toHaveBeenCalled());
      fireEvent.click(await screen.findByRole('menuitem', { name: /Delete/ }));
      await waitFor(() => expect(vi.mocked(listPages).mock.calls.length, 'read again after the delete').toBeGreaterThan(1));
      await act(async () => { await Promise.resolve(); });
      expect(ui.confirm, scopes.join(' ')).toHaveBeenCalledTimes(asked);
      cleanup();
    }
    expect(ui.confirm.mock.calls[1]![0].body).toContain('/p/live');
  });

  it('an editor whose page went live since is told why it stays, and is not asked again', async () => {
    ui.status = 'draft';
    vi.mocked(deletePage).mockClear().mockRejectedValueOnce(new CmsApiError('moved', 'conflict', 409, { reason: 'status_changed', currentStatus: 'published', expectedStatus: 'draft' }));
    await deleteFromMenu();
    await waitFor(() => expect(ui.toastError).toHaveBeenCalledWith(expect.stringMatching(/Unpublish it first, or ask an admin/)));
    expect(ui.confirm).toHaveBeenCalledTimes(1);
    expect(deletePage).toHaveBeenCalledTimes(1);
  });

  it('a draft keeps the plain "cannot be undone" confirm', async () => {
    ui.status = 'draft';
    await deleteFromMenu();
    expect(ui.confirm.mock.calls[0]![0].body).toMatch(/cannot be undone/i);
    expect(ui.confirm.mock.calls[0]![0].body).not.toMatch(/live/i);
  });
});
