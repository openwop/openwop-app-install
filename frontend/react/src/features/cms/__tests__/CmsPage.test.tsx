/**
 * FP-2 (docs/steward/CODEBASE-ASSESSMENT.md): the headline feature pages had no component
 * tests. Covers CmsPage's access-gate tri-state — loading → skeleton (no gate
 * copy, no content). ALWAYS-ON correction (/browser 2026-07-03): CMS's toggle
 * was retired by ADR 0027, so the page must render REGARDLESS of the
 * feature-access feed (an absent id resolves to the OFF fallback and bricked
 * fresh installs) — the old "disabled → StateCard" case is now the opposite (the
 * FE-is-never-the-authority gate, ADR 0009), and enabled → renders the page
 * header + the org's fetched pages.
 *
 * `useFeatureAccess` answers OFF (the fresh-install shape) for every case (the
 * ADR-1317 comment cases switch on `comments` alone), so
 * each case also re-proves "no gate". CmsPage does not read the feed at all
 * today; the absence of a gate cannot be sabotaged by a one-line edit, so the
 * always-on claim is an honest ceiling (incident witness, no anchor). The
 * feature's `cmsClient.js` is fully mocked (the single data-access seam shared
 * by CmsPage + SectionsEditor + CmsLanguageSettings), and so is every other
 * client the page reaches — no live fetch (ADR 0661).
 *
 * Sabotage-witnessed (/grade-tests w17): emptying the page list, the schedule
 * label, the history row / Restore, the site-admin check (both ways), the
 * preview's sections, the menu labels, the resolved-vs-raw menu source, and
 * the preview-links failed/empty states each turn their case red.
 */
import { describe, it, expect, vi, afterEach, onTestFinished } from 'vitest';
import { act, render, screen, within, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import { fireAuthChanged } from '../../../client/config.js';
import { useEffect, type ReactNode } from 'react';
import type { Page, SharedSection } from '../cmsClient.js';
import * as cmsClient from '../cmsClient.js';
import { getEffectiveAccess } from '../../../client/accessClient.js';
import { mergeSections } from '../mergePage.js';
import { getContributedCommands } from '../../../ui/commandContributions.js';
import type { Comment, CommentAnchor } from '../../comments/commentsClient.js';
import type { ShareLink } from '../../sharing/sharingClient.js';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

// The Public-preview iframe portals React into a fresh <iframe> document — a
// real-browser pattern jsdom can't tear down cleanly. This is a CMS-logic test,
// so render its children inline (the real isolation is verified in the browser).
vi.mock('../PublicPreviewFrame.js', () => ({
  PublicPreviewFrame: ({ children, onDocument }: { children: ReactNode; onDocument?: (doc: Document) => void }) => {
    // The comment cases need the frame's document: focus returns to a button inside it.
    useEffect(() => { if (comments.on) onDocument?.(document); }, [onDocument]);
    return <div data-testid="public-preview">{children}</div>;
  },
}));

vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  // Off unless a case switches it on: `comments` (ADR-1317), typing on the page (ADR 1364).
  useFeatureAccess: (id: string) => makeFeatureAccess({ enabled: (id === 'comments' && comments.on) || (id === 'cms-inline-editing' && typing.on) || switched.has(id), loading: false }),
}));

const typing = vi.hoisted(() => ({ on: false }));
const switched = vi.hoisted(() => new Set<string>());
// ADR-1317 D6 — the page's comments. Off unless a case turns them on.
const comments = vi.hoisted(() => ({
  on: false,
  readThread: vi.fn<typeof import('../../comments/commentsClient.js').readThread>(),
  postComment: vi.fn<typeof import('../../comments/commentsClient.js').postComment>(),
  updateComment: vi.fn<typeof import('../../comments/commentsClient.js').updateComment>(),
}));
vi.mock('../../comments/commentsClient.js', async (orig) => ({
  ...(await orig<typeof import('../../comments/commentsClient.js')>()),
  readThread: comments.readThread, postComment: comments.postComment, updateComment: comments.updateComment,
}));

// The opened page + the org's shared sections. Case-local overrides are reset
// in afterEach.
const cms = vi.hoisted(() => {
  const defaultPage: Page = {
    pageId: 'p1', title: 'Landing Page', slug: 'landing', status: 'draft',
    sections: [{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Hi' } }],
    version: 3, updatedAt: '2026-01-01T00:00:00Z',
  };
  // The real error's shape, so a rejected call reaches the page's own `instanceof` arms.
  class ApiError extends Error {
    constructor(message: string, readonly code: string | null, readonly status: number, readonly details?: Record<string, unknown>) { super(message); }
  }
  return { defaultPage, page: defaultPage, shared: [] as SharedSection[], ApiError };
});

const ui = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('../../../ui/confirm.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), confirm: ui.confirm }));
vi.mock('../../../ui/toast.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), toast: ui.toast }));

vi.mock('../cmsClient.js', () => ({
  SECTION_TYPES: ['hero', 'richText', 'image', 'cta', 'columns'],
  PAGE_STATUSES: ['draft', 'in_review', 'published', 'archived'],
  SYSTEM_SITE_ORG: 'host-site',
  assetUrl: (token: string) => `/asset/${token}`,
  listOrgs: vi.fn(async () => [{ orgId: 'o1', name: 'Org One' }, { orgId: 'org-1', name: 'Org Two' }]),
  getMyLocaleGrant: vi.fn(async () => null),
  listPages: vi.fn(async () => [
    { pageId: 'p1', title: 'Landing Page', slug: 'landing', status: 'draft', sections: [], version: 1, updatedAt: '2026-01-01T00:00:00Z' },
  ]),
  getDesignPolicy: vi.fn(async () => ({ designersOnly: false, lockStructure: false, mayDesign: true, mayManage: true })),
  getLanguageSettings: vi.fn(async () => ({ baseLocale: 'en', supportedLocales: [], autoTranslateOnPublish: false })),
  putLanguageSettings: vi.fn(),
  // ADR 0593 D4 (CMSAU-5) — the editor now reads the page's latest review
  // outcome so a rejection is visible to the submitter. Enrichment: null ⇒
  // no notice, which is what every case below expects.
  getPageReview: vi.fn(async () => null),
  getPage: vi.fn(async () => cms.page), createPage: vi.fn(), deletePage: vi.fn(), savePage: vi.fn(),
  // PAG-06 — the template library, read only when its picker is opened.
  listPageTemplates: vi.fn(async () => ({ goals: ['lead'], industries: ['general'], templates: [{ templateId: 'tp', name: 'Guide download', description: 'd', goal: 'lead', industry: 'general', sections: [{ type: 'hero', data: { heading: '[Headline]' } }] }] })),
  // ADR-1320 P2 — bring in a page: read and propose (stores nothing), then accept.
  proposePageImport: vi.fn(), acceptPageImport: vi.fn(),
  transition: vi.fn(), translateSection: vi.fn(),
  listVersions: vi.fn(async () => [
    { versionId: 'pver:1', version: 2, snapshot: { title: 'Landing Page', slug: 'landing', sections: [] }, publishedAt: '2026-01-01T00:00:00Z', publishedBy: 'u1' },
  ]), restoreVersion: vi.fn(), rollbackLiveVersion: vi.fn(),
  openLiveDraft: vi.fn(), publishLiveDraft: vi.fn(), keepLiveDraft: vi.fn(),
  CmsApiError: cms.ApiError,
  // ADR 0204 — scheduling + shared sections
  schedulePublish: vi.fn(), cancelSchedule: vi.fn(),
  listSharedSections: vi.fn(async () => cms.shared), createSharedSection: vi.fn(),
  updateSharedSection: vi.fn(), deleteSharedSection: vi.fn(),
  listSharedSectionPages: vi.fn(async () => []),
  // ADR 0205 — locale governance
  listLocaleGrants: vi.fn(async () => []), putLocaleGrant: vi.fn(),
  setLocalePublish: vi.fn(),
  getTranslationStatus: vi.fn(async () => ({ locales: [], sections: {}, counts: {} })),
  confirmTranslationSource: vi.fn(),
}));

// The org-asset list now comes from the media feature's client (ADR 0206 B4).
vi.mock('../../media/mediaClient.js', () => ({
  listAssets: vi.fn(async () => []),
  uploadAsset: vi.fn(),
  absoluteServeUrl: (u: string) => u,
}));

// Preview links ride the sharing feature (ADR 0204 C3).
const sharing = vi.hoisted(() => ({ listLinks: vi.fn(async (): Promise<ShareLink[]> => []) }));
vi.mock('../../sharing/sharingClient.js', () => ({
  createLink: vi.fn(), listLinks: sharing.listLinks, revokeLink: vi.fn(),
  sharedPageUrl: (token: string) => `/shared/${token}`,
}));

// Front-page collapse (ADR 0027): the superadmin-gated site-config probe. The
// default suite runs as a non-superadmin, so it REJECTS — the Front-page scope
// stays hidden and the org-only behavior is unchanged.
// The Page tab reads and writes the page's search and social record.
vi.mock('../../publishing/publishingClient.js', () => ({ getSeo: vi.fn(async () => null), putSeo: vi.fn(async (_o: string, _p: string, seo: unknown) => seo) }));
// ADR 0836 — the editor reads the caller's org access (admin tier): an admin here.
// `listMembers` (CmsLanguageSettings) is mocked too: left real it was a live fetch.
vi.mock('../../../client/accessClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listMembers: vi.fn(async () => []), getEffectiveAccess: vi.fn(async () => ({ roles: ['owner'], scopes: ['workspace:read', 'workspace:write', 'host:members:manage', 'host:content:publish'], basis: 'member' })) }));
vi.mock('../../site/siteConfigClient.js', () => ({
  getSiteConfig: vi.fn(async () => { throw new Error('forbidden'); }),
  putSiteConfig: vi.fn(),
  invalidateFrontPage: vi.fn(),
}));

import { CmsPage } from '../CmsPage.js';
import { getSiteConfig } from '../../site/siteConfigClient.js';

/** Land DIRECTLY on the deep link (no click through the list) — a different
 *  code path from `renderPage`, and the one a shared editor URL uses. */
const renderDeepLink = (query = '') => render(
  <MemoryRouter initialEntries={[`/cms/p/org-1/p1${query}`]}>
    <Routes>
      <Route path="/cms" element={<CmsPage />} />
      <Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} />
    </Routes>
  </MemoryRouter>,
);

const renderPage = () => render(
  <MemoryRouter initialEntries={['/cms']}>
    <Routes>
      <Route path="/cms" element={<CmsPage />} />
      <Route path="/cms/p/:routeOrgId/:routePageId" element={<CmsPage />} />
    </Routes>
  </MemoryRouter>,
);

afterEach(() => { cleanup(); comments.on = false; typing.on = false; comments.readThread.mockReset(); comments.postComment.mockReset(); comments.updateComment.mockReset(); cms.page = cms.defaultPage; cms.shared = []; vi.mocked(cmsClient.rollbackLiveVersion).mockReset(); vi.mocked(cmsClient.openLiveDraft).mockReset(); vi.mocked(cmsClient.publishLiveDraft).mockReset(); ui.confirm.mockClear(); ui.toast.success.mockClear(); ui.toast.error.mockClear(); });

describe('CmsPage (always-on, ADR 0027)', () => {
  it('renders REGARDLESS of the feature-access feed (retired toggle ⇒ absent id must not gate)', async () => {
    renderPage(); // the feed answers OFF — the fresh-install shape
    await waitFor(() => expect(screen.getByText(/Page Builder/i)).toBeTruthy());
    // …and the org's pages land after the async list fetch.
    await waitFor(() => expect(screen.getByText('Landing Page')).toBeTruthy());
    expect(screen.queryByText(/CMS is not enabled/i)).toBeNull();
  });

  // CMSGAP-4 — the ADR 0206/0204/0205 editor panels render for a selected draft.
  it('opening a draft shows the History + Preview-links panels and the schedule control', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Landing Page')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Landing Page' }));

    // Detail header lands with the draft's version…
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
    // …page-level settings live on the settings panel's Page tab…
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    // …the schedule control is offered for a draft (ADR 0204 C2)…
    expect(screen.getByLabelText(/publish at/i)).toBeTruthy(); // CMSUX-6 — visible label
    // …and the collapsed panels exist.
    expect(screen.getByText(/history/i)).toBeTruthy();
    expect(screen.getByText(/preview links/i)).toBeTruthy();

    // Opening History lazily loads + lists the captured version (ADR 0206 B1).
    fireEvent.click(screen.getByText(/history/i));
    await waitFor(() => expect(screen.getByText('v2')).toBeTruthy());
    expect(screen.getByRole('button', { name: /compare/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /restore/i })).toBeTruthy();
  });
});

// The Campaign Studio page-editor board: Versions in the header, the live version
// named beside the draft's, and a Desktop / Tablet / Phone segmented control.
describe('CmsPage — page editor matches its board', () => {
  // Red when: the header loses Versions (or it stops opening the history), the
  // live version is not named when the page is ahead of it, or the device chips
  // stop switching.
  it('Versions opens the history; the header names the live version; device chips switch', async () => {
    cms.page = { ...cms.defaultPage, status: 'published', version: 5, publishedVersion: 4 };
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v5/)).toBeTruthy());
    expect(screen.getByTestId('cms-live-version').textContent).toBe('Version 4 is live');
    const desktop = screen.getByRole('button', { name: 'Desktop' });
    expect(desktop.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Mobile' }));
    expect(screen.getByRole('button', { name: 'Mobile' }).getAttribute('aria-pressed')).toBe('true');
    expect(desktop.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Versions' }));
    await waitFor(() => expect(screen.getByText('v2')).toBeTruthy());
    expect(screen.getByRole('tab', { name: 'Page' }).getAttribute('aria-selected')).toBe('true');
  });
});

// Two people on one page. Sabotage: take either side's sections whole; drop the "both
// changed it" answer; keep the undo history across the merge.
describe('CmsPage — somebody else saved first', () => {
  const sec = (sectionId: string, heading: string): Page['sections'][number] => ({ sectionId, type: 'hero', data: { heading } });
  const heads = (list: Page['sections'] | null): string[] | null => list && list.map((x) => String((x.data as { heading?: unknown }).heading));
  it('merges section by section, and leaves a real clash to the person', () => {
    const base = [sec('a', 'A'), sec('b', 'B')];
    expect(heads(mergeSections([sec('a', 'A mine'), sec('b', 'B')], base, [sec('a', 'A'), sec('b', 'B theirs')]))).toEqual(['A mine', 'B theirs']);
    expect(heads(mergeSections([sec('b', 'B'), sec('n', 'New'), sec('a', 'A')], base, [sec('a', 'A theirs'), sec('b', 'B')])), 'my order, their words').toEqual(['B', 'New', 'A theirs']);
    expect(heads(mergeSections([sec('a', 'A mine'), sec('b', 'B')], base, [sec('c', 'C'), sec('a', 'A')])), 'their order, my words').toEqual(['C', 'A mine']);
    expect(mergeSections([sec('a', 'mine'), sec('b', 'B')], base, [sec('a', 'theirs'), sec('b', 'B')]), 'one section, two edits').toBeNull();
    expect(mergeSections([sec('b', 'B')], base, [sec('a', 'A theirs'), sec('b', 'B')]), 'I removed what they changed').toBeNull();
    expect(mergeSections([sec('a', 'A'), sec('b', 'B mine')], base, [sec('a', 'A')]), 'they removed what I changed').toBeNull();
    expect(mergeSections([sec('b', 'B'), sec('a', 'A')], base, [sec('a', 'A')]), 'arranged in two ways').toBeNull();
  });

  it('keeps both people\'s work where they changed different things, and asks where they did not', async () => {
    ui.toast.info.mockClear();
    onTestFinished(() => { vi.mocked(cmsClient.savePage).mockReset(); });
    const stale = (): Error => new cms.ApiError('stale', 'conflict', 409, { currentVersion: 4 });
    renderDeepLink();
    fireEvent.click(await screen.findByRole('tab', { name: 'Page' }));
    fireEvent.change(await screen.findByDisplayValue('Landing Page'), { target: { value: 'My title' } });
    cms.page = { ...cms.defaultPage, version: 4, sections: [sec('sec:1', 'Their heading')] };
    vi.mocked(cmsClient.savePage).mockRejectedValueOnce(stale());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(ui.toast.info).toHaveBeenCalledWith(expect.stringMatching(/^Someone else changed other parts of this page/)));
    expect(screen.getByDisplayValue('My title')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Edit' }));
    expect(within(await screen.findByTestId('public-preview')).getByText('Their heading')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }).disabled, 'undo cannot take their words out').toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    expect(screen.getByText('Unsaved changes')).toBeTruthy();

    cms.page = { ...cms.page, version: 5, title: 'Their title' };
    vi.mocked(cmsClient.savePage).mockRejectedValueOnce(stale());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('button', { name: /Overwrite/ })).toBeTruthy();
    expect(vi.mocked(cmsClient.savePage).mock.lastCall?.[2]).toMatchObject({ title: 'My title', expectedVersion: 4 });
    expect(screen.getByDisplayValue('My title')).toBeTruthy();
  });
});

/** ADR 1364 D3 — words being typed on the page outlive a save. Sabotage: key a section by its
 *  id; look for the id it had; say true when no section matched; drop the kept words. */
describe('CmsPage — typing on the page while it saves', () => {
  const page = (): HTMLElement => screen.getByTestId('public-preview');
  const type = async (shown: string, words: string): Promise<HTMLElement> => {
    await waitFor(() => expect(within(page()).getByText(shown).tabIndex).toBe(0));
    fireEvent.keyDown(within(page()).getByText(shown), { key: 'Enter' });
    const box = page().querySelector<HTMLElement>('.cms-cv-box')!;
    box.textContent = words;
    return box;
  };
  const start = async (): Promise<void> => {
    typing.on = true;
    onTestFinished(() => { vi.mocked(cmsClient.savePage).mockReset(); });
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
  };

  it('a copied section gets its own id under an open box, and the words go into it', async () => {
    cms.page = { ...cms.defaultPage, sections: [{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Hi' } }, { sectionId: 'sec:2', type: 'cta', data: { heading: 'Buy', label: 'Go', url: '/p/go' } }] };
    let version = 3;
    vi.mocked(cmsClient.savePage).mockImplementation(async (_o, _p, patch) => {
      version += 1;
      return { ...cms.page, version, sections: (patch.sections ?? []).map((x) => (x.sectionId.startsWith('new:') ? { ...x, sectionId: 'sec:3' } : x)) };
    });
    await start();
    fireEvent.click(within(page()).getByRole('button', { name: /Duplicate.*Buy/i }));
    await waitFor(() => expect(within(page()).getAllByText('Buy')).toHaveLength(2));
    const copy = within(page()).getAllByText('Buy')[1]!;
    await waitFor(() => expect(copy.tabIndex).toBe(0));
    fireEvent.keyDown(copy, { key: 'Enter' });
    const box = page().querySelector<HTMLElement>('.cms-cv-box')!;
    box.textContent = 'Buy n';
    await waitFor(() => expect(screen.getByText(/\/landing · v4/)).toBeTruthy(), { timeout: 4000 });
    expect(page().querySelector('[data-section-id="sec:3"]')!.contains(box), 'the box stands').toBe(true);
    box.textContent = 'Buy now';
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(within(page()).getByText('Buy now')).toBeTruthy();
    expect(ui.toast.error).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(vi.mocked(cmsClient.savePage).mock.lastCall?.[2].sections?.map((x) => [x.sectionId, (x.data as { heading?: unknown }).heading])).toEqual([['sec:1', 'Hi'], ['sec:2', 'Buy'], ['sec:3', 'Buy now']]));
  });

  it('keeps the words, and says so, when somebody took the section away or changed that text', async () => {
    cms.page = { ...cms.defaultPage, sections: [{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Hi' } }, { sectionId: 'sec:2', type: 'hero', data: { heading: 'Two' } }] };
    await start();
    const meanwhile = async (sections: Page['sections']): Promise<void> => {
      const next = cms.page.version + 1;
      cms.page = { ...cms.page, version: next, sections };
      vi.mocked(cmsClient.savePage).mockRejectedValueOnce(new cms.ApiError('stale', 'conflict', 409, { currentVersion: next }));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.getByText(new RegExp(`/landing · v${next}`))).toBeTruthy());
    };
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    fireEvent.change(await screen.findByDisplayValue('Landing Page'), { target: { value: 'My title' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Edit' }));
    let box = await type('Two', 'Two and more');
    await meanwhile([{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Hi' } }]);
    const kept = await screen.findByTestId('stray-words');
    expect(kept.textContent).toMatch(/“Two”/);
    expect(within(kept).getByText('Two and more')).toBeTruthy();
    fireEvent.click(within(kept).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('stray-words')).toBeNull();

    box = await type('Hi', 'Hi there');
    await meanwhile([{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Hello from a colleague' } }]);
    if (box.isConnected) fireEvent.keyDown(box, { key: 'Enter' });
    expect(within(await screen.findByTestId('stray-words')).getByText('Hi there')).toBeTruthy();
    expect(within(page()).getByText('Hello from a colleague'), 'their words stand').toBeTruthy();
  });
});

// ADR 1377 item 27. Sabotage: send the page anyway; say only that the save failed.
describe('CmsPage — words past a field\'s limit', () => {
  const label = 'x'.repeat(5000);
  // Sabotage: refuse the page because of the words it already held.
  it('words that were stored before the limit do not stop a save of something else', async () => {
    vi.mocked(cmsClient.savePage).mockClear();
    onTestFinished(() => { vi.mocked(cmsClient.savePage).mockReset(); });
    cms.page = { ...cms.defaultPage, sections: [{ sectionId: 'sec:1', type: 'cta', data: { heading: 'Join us', label, url: '/p/x' } }] };
    vi.mocked(cmsClient.savePage).mockResolvedValue(cms.page);
    renderDeepLink();
    fireEvent.click(await screen.findByRole('tab', { name: 'Page' }));
    fireEvent.change(await screen.findByDisplayValue('Landing Page'), { target: { value: 'My title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(vi.mocked(cmsClient.savePage).mock.calls[0]?.[2]).toMatchObject({ title: 'My title', sections: [{ data: { label } }] }));
  });

  it('saves nothing, and names the section and the field', async () => {
    vi.mocked(cmsClient.savePage).mockClear();
    onTestFinished(() => { vi.mocked(cmsClient.savePage).mockReset(); });
    cms.page = { ...cms.defaultPage, sections: [{ sectionId: 'sec:1', type: 'cta', data: { heading: 'Join us', label: 'Go now', url: '/p/x' } }] };
    renderDeepLink();
    fireEvent.click(await within(await screen.findByTestId('public-preview')).findByRole('button', { name: 'Edit “Join us”' }));
    fireEvent.change((await screen.findAllByDisplayValue('Go now'))[0]!, { target: { value: label } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(ui.toast.error).toHaveBeenCalledWith(expect.stringMatching(/in “Join us” is too long\. Nothing was cut or saved/)));
    expect(cmsClient.savePage).not.toHaveBeenCalled();
    expect(screen.getByText(/Shorten the text marked in “Join us”/)).toBeTruthy();
  });
});

// ADR 1356 (PAG-07) — draft changes beside the live page.
describe('CmsPage — draft changes beside the live page (PAG-07)', () => {
  const live: Page = { ...cms.defaultPage, status: 'published', version: 5, publishedVersion: 5 };
  const draft: Page = { ...cms.defaultPage, pageId: 'p1~draft', slug: 'landing-draft', status: 'draft', version: 3, draftOf: 'p1' };

  it('a live page offers "Edit as draft", which opens its draft; the draft says what visitors see and has no plain Publish', async () => {
    cms.page = live;
    vi.mocked(cmsClient.openLiveDraft).mockImplementation(async () => { cms.page = draft; return draft; });
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v5/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Edit as draft' }));
    await waitFor(() => expect(cmsClient.openLiveDraft).toHaveBeenCalledWith('org-1', 'p1'));
    await waitFor(() => expect(screen.getByText('Draft of changes to a live page')).toBeTruthy());
    expect(screen.getByText('Visitors keep seeing “Landing Page” until these changes are published.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Publish changes' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit as draft' })).toBeNull();
  });

  // Sabotage: show the server's draft without the typed words; ignore a draft that differs.
  it('words typed before "Edit as draft" go into the draft, and never over a draft somebody else changed', async () => {
    cms.page = live;
    const others = { ...draft, sections: [{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Changed by a colleague' } }] } as Page;
    vi.mocked(cmsClient.openLiveDraft).mockImplementationOnce(async () => others);
    renderDeepLink();
    fireEvent.click(await screen.findByRole('tab', { name: 'Page' }));
    const title = await screen.findByDisplayValue('Landing Page');
    fireEvent.change(title, { target: { value: 'Typed first' } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit as draft' }));
    await waitFor(() => expect(ui.toast.error).toHaveBeenCalledWith(expect.stringMatching(/^This page already has a draft with other changes/)));
    expect(screen.getByDisplayValue('Typed first')).toBeTruthy();
    expect(screen.queryByText('Draft of changes to a live page')).toBeNull();

    vi.mocked(cmsClient.openLiveDraft).mockImplementationOnce(async () => { cms.page = draft; return draft; });
    fireEvent.click(screen.getByRole('button', { name: 'Edit as draft' }));
    await waitFor(() => expect(screen.getByText('Draft of changes to a live page')).toBeTruthy());
    // The page is read again as it opens; the words stay.
    await waitFor(() => expect(cmsClient.getPage).toHaveBeenLastCalledWith('org-1', 'p1~draft'));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    expect(screen.getByDisplayValue('Typed first')).toBeTruthy();
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
  });

  // Sabotage: navigate at once; offer a draft as a page of its own.
  it('the app search finds the site\'s pages, and asks before leaving unsaved words', async () => {
    const list = vi.mocked(cmsClient.listPages);
    const usual = list.getMockImplementation()!;
    onTestFinished(() => { list.mockImplementation(usual); });
    list.mockImplementation(async () => [cms.defaultPage, { ...cms.defaultPage, pageId: 'p2', title: 'Spring menu', slug: 'spring' }, draft]);
    renderDeepLink();
    await waitFor(() => expect(getContributedCommands().map((c) => c.label)).toEqual(expect.arrayContaining(['Landing Page', 'Spring menu'])));
    expect(getContributedCommands().filter((c) => c.label === 'Landing Page')).toHaveLength(1);
    fireEvent.click(await screen.findByRole('tab', { name: 'Page' }));
    fireEvent.change(await screen.findByDisplayValue('Landing Page'), { target: { value: 'Typed' } });
    ui.confirm.mockResolvedValueOnce(false);
    const go = (): void => getContributedCommands().find((c) => c.label === 'Spring menu')?.run();
    await act(async () => { go(); });
    expect(ui.confirm).toHaveBeenCalledTimes(1);
    expect(cmsClient.getPage).not.toHaveBeenCalledWith('org-1', 'p2');
    await act(async () => { go(); });
    await waitFor(() => expect(cmsClient.getPage).toHaveBeenCalledWith('org-1', 'p2'));
    cleanup();
    expect(getContributedCommands()).toEqual([]);
  });

  // ADR 1377 item 8 — the starting roles, as the page shows them. Sabotage: offer Publish to a
  // writer; let a reviewer type; let a writer type on a live page.
  describe('each starting role is offered what its card says, and one line says why not the rest', () => {
    const read = ['runs:read', 'workspace:read'];
    const roles = {
      writer: [...read, 'workspace:write'], publisher: [...read, 'workspace:write', 'host:content:publish'],
      reviewer: [...read, 'host:comments:write', 'host:content:publish'], designer: [...read, 'workspace:write', 'host:content:design'], spender: [...read, 'approvals:respond', 'host:ads:spend'],
    };
    type Offer = [Record<'edit' | 'submit' | 'publish' | 'draft', boolean>, number, boolean];
    const draftPage: Page = { ...cms.defaultPage, status: 'draft' };
    const livePage: Page = { ...cms.defaultPage, status: 'published', version: 5, publishedVersion: 5 };
    const writes: Offer = [{ edit: true, submit: true, publish: false, draft: false }, 1, false];
    const looks: Offer = [{ edit: false, submit: false, publish: false, draft: false }, 1, true];
    // A case each: eight whole pages in one case do not fit its time on a busy machine.
    it.each<[string, string[], Page, Offer]>([
      ['a writer, a draft', roles.writer, draftPage, writes],
      ['a designer, a draft', roles.designer, draftPage, writes],
      ['a publisher, a draft', roles.publisher, draftPage, [{ edit: true, submit: true, publish: true, draft: false }, 0, false]],
      ['a reviewer, a draft', roles.reviewer, draftPage, [{ edit: false, submit: false, publish: true, draft: false }, 1, true]],
      ['a spender, a draft', roles.spender, draftPage, looks],
      ['a writer, a live page', roles.writer, livePage, [{ edit: false, submit: false, publish: false, draft: true }, 1, true]],
      ['a publisher, a live page', roles.publisher, livePage, [{ edit: true, submit: false, publish: false, draft: true }, 0, false]],
      ['a spender, a live page', roles.spender, livePage, looks],
    ])('%s', async (_who, scopes, page, offer) => {
      const access = vi.mocked(getEffectiveAccess);
      const usual = access.getMockImplementation()!;
      onTestFinished(() => { access.mockImplementation(usual); vi.mocked(cmsClient.listPageTemplates).mockClear(); });
      access.mockImplementation(async () => ({ roles: [], scopes, basis: 'member' }) as never);
      cms.page = page;
      renderDeepLink();
      await screen.findByRole('tab', { name: 'Page' });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      const has = (role: string, name: RegExp): boolean => screen.queryAllByRole(role, { name }).length > 0;
      const got = { edit: has('tab', /^Edit$/), submit: has('button', /^Submit/), publish: has('button', /^Publish/), draft: has('button', /^Edit as draft/) };
      const why = [/needs the right to write/, /Choose “Edit as draft”/, /Someone who may publish puts this page live/].filter((x) => screen.queryAllByText(x).length > 0).length;
      fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
      const title = document.querySelector<HTMLInputElement>('.cms-page-group input');
      const locked = title?.matches(':disabled');
      expect([got, why, locked]).toEqual(offer);
    });
  });

  describe('who the page is for (ADR 1377 item 8)', () => {
    const access = vi.mocked(getEffectiveAccess), grant = vi.mocked(cmsClient.getMyLocaleGrant), pages = vi.mocked(cmsClient.listPages);
    const usual = access.getMockImplementation()!, usualPages = pages.getMockImplementation()!;
    const as = (...scopes: string[]): void => { access.mockImplementation(async () => ({ roles: [], scopes: ['runs:read', 'workspace:read', ...scopes], basis: 'member' }) as never); };
    const WRITER = ['workspace:write'];
    const at = async (path: string): Promise<void> => {
      cleanup(); act(() => { fireAuthChanged(); });
      const Where = (): JSX.Element => { const l = useLocation(); return <p>{`translator surface ${l.pathname}${l.search}`}</p>; };
      render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            {['/cms', '/cms/p/:routeOrgId/:routePageId'].map((p) => <Route key={p} path={p} element={<CmsPage />} />)}
            {['/cms/translate', '/cms/translate/:routeOrgId/:routePageId'].map((p) => <Route key={p} path={p} element={<Where />} />)}
          </Routes>
        </MemoryRouter>,
      );
      for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    };
    const offered = (): string[] => ['New page', 'Start from a template', 'Bring in a page'].filter((name) => screen.queryByRole('button', { name }));
    afterEach(() => { access.mockImplementation(usual); pages.mockImplementation(usualPages); grant.mockReset().mockResolvedValue(null); switched.clear(); act(() => { fireAuthChanged(); }); });

    // Sabotage: leave the grant out of `canWrite`; drop the redirect.
    it('a translator works on their own surface, or looks where there is none', async () => {
      as(...WRITER, 'host:content:publish');
      grant.mockResolvedValue({ subject: 'u', locales: ['es'], updatedAt: '' } as never);
      switched.add('cms-localization');
      await at('/cms?org=org-1');
      expect(screen.getByText('translator surface /cms/translate?org=org-1')).toBeTruthy();
      await at('/cms/p/org-1/p1');
      expect(screen.getByText('translator surface /cms/translate/org-1/p1')).toBeTruthy();
      switched.clear();
      await at('/cms');
      expect(screen.getByText(/To translate, open Translations in the menu/)).toBeTruthy();
      expect(offered()).toEqual([]);
      fireEvent.click(screen.getAllByRole('button', { name: /Landing Page/ }).find((b) => b.getAttribute('aria-haspopup'))!);
      expect(screen.getAllByRole('menuitem').map((m) => m.textContent?.trim())).toEqual(['Open']);
      await at('/cms/p/org-1/p1');
      for (const name of [/^Submit/, /^Publish/, /^Save/]) expect(screen.queryByRole('button', { name }), String(name)).toBeNull();
      fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
      expect(document.querySelector('.cms-page-group input')?.matches(':disabled')).toBe(true);
    });

    // Sabotage: open the first site for an unknown `?org=`; ignore `?org=`.
    it('opens the site a link names, and says once when it is not theirs', async () => {
      as(...WRITER);
      await at('/cms?org=org-1');
      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Organization' }).value).toBe('org-1');
      for (const path of ['/cms?org=elsewhere', '/cms/p/elsewhere/p1']) {
        pages.mockReset().mockRejectedValue(new cms.ApiError('Missing required scope', 'forbidden_scope', 403));
        ui.toast.error.mockClear();
        await at(path);
        expect(screen.getAllByText('You don’t have access to this website').length, path).toBeGreaterThan(0);
        expect(screen.getByRole('link', { name: 'Open your websites' }).getAttribute('href')).toBe('/cms');
        for (const text of [/You can look at everything/, /Missing required scope/]) expect(screen.queryByText(text), path).toBeNull();
        expect([offered(), document.querySelectorAll('.skeleton, [aria-busy="true"]').length], path).toEqual([[], 0]);
      }
      expect(pages).not.toHaveBeenCalledWith('o1');
    });

    // Sabotage: count a failed read of the front page's settings as a refusal.
    it('a front page that could not be read is offered again; only a refusal is "not yours"', async () => {
      const site = vi.mocked(getSiteConfig), refusal = 'You don’t have access to this website';
      as(...WRITER);
      site.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 429 }));
      await at('/cms?org=host-site');
      expect(screen.queryByText(refusal)).toBeNull();
      expect(screen.getAllByText('The front page could not be opened').length).toBeGreaterThan(0);
      site.mockRejectedValueOnce(Object.assign(new Error('no'), { status: 403 }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
      expect(screen.getAllByText(refusal).length).toBeGreaterThan(0);
      expect(screen.queryByText('The front page could not be opened')).toBeNull();
    });

    // Sabotage: follow `?org=` only while no site is open.
    it('Back to a link opens the site its address names again', async () => {
      const orgs = vi.mocked(cmsClient.listOrgs), usualOrgs = orgs.getMockImplementation()!;
      orgs.mockImplementation(async () => [{ orgId: 'org-1', name: 'One' }, { orgId: 'org-2', name: 'Two' }]);
      try {
        as(...WRITER);
        cleanup(); act(() => { fireAuthChanged(); });
        let back = (): void => {};
        const Back = (): null => { const go = useNavigate(); back = () => go(-1); return null; };
        render(<MemoryRouter initialEntries={['/cms?org=org-1']}><Back /><Routes><Route path="/cms" element={<CmsPage />} /></Routes></MemoryRouter>);
        const picker = (): HTMLSelectElement => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Organization' });
        await waitFor(() => expect(picker().value).toBe('org-1'));
        await act(async () => { fireEvent.change(picker(), { target: { value: 'org-2' } }); });
        expect(picker().value).toBe('org-2');
        await act(async () => { back(); });
        expect(picker().value).toBe('org-1');
      } finally { orgs.mockImplementation(usualOrgs); }
    });

    // Sabotage: call it "CMS · Page Builder" for everyone; tell a reader to create a page.
    it('is "Website" for someone here by their own right, and asks a reader for nothing', async () => {
      pages.mockResolvedValue([]);
      as();
      await at('/cms');
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Website');
      expect(screen.queryByText('Platform')).toBeNull();
      expect(screen.getByText('No pages yet.')).toBeTruthy();
      expect(screen.queryByText(/Create your first page/)).toBeNull();
      as(...WRITER);
      await at('/cms');
      expect(screen.getByText(/Create your first page/)).toBeTruthy();
      access.mockImplementation(usual);
      await at('/cms');
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('CMS · Page Builder');
    });

    // Sabotage: offer the language switch to a writer; leave the assistant on beside a live page.
    it('a writer is not offered a language switch, nor the assistant on a live page', async () => {
      switched.add('cms-page-assistant');
      switched.add('cms-localization'); // off, nobody is offered it
      vi.mocked(cmsClient.getLanguageSettings).mockResolvedValue({ baseLocale: 'en', supportedLocales: ['es'], autoTranslateOnPublish: false });
      onTestFinished(() => { vi.mocked(cmsClient.getLanguageSettings).mockResolvedValue({ baseLocale: 'en', supportedLocales: [], autoTranslateOnPublish: false }); });
      const draftPage: Page = { ...cms.defaultPage, sections: [{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Hi' }, localizations: { es: { heading: 'Hola' } } }] };
      const seen = async (page: Page): Promise<{ assistant: boolean; language: boolean }> => {
        cms.page = page;
        await at('/cms/p/org-1/p1');
        const assistant = screen.queryByRole('button', { name: 'Assistant' }) !== null;
        const edit = screen.queryByRole('tab', { name: /^Edit$/ });
        if (edit) { fireEvent.click(edit); await act(async () => {}); fireEvent.click(await screen.findByRole('button', { name: 'Edit “Hi”' })); }
        const es = screen.queryByRole('tab', { name: /Hola|es\b|Spanish|español/i });
        if (es) { fireEvent.click(es); await act(async () => {}); }
        return { assistant, language: screen.queryByRole('button', { name: 'Withhold locale' }) !== null };
      };
      as(...WRITER);
      expect(await seen(draftPage)).toEqual({ assistant: true, language: false });
      expect((await seen({ ...draftPage, status: 'published', publishedVersion: 3 })).assistant).toBe(false);
      expect(screen.getByText(/Choose “Edit as draft”/)).toBeTruthy();
      as(...WRITER, 'host:content:publish');
      expect(await seen(draftPage)).toEqual({ assistant: true, language: true });
      expect((await seen({ ...draftPage, status: 'published', publishedVersion: 3 })).assistant).toBe(true);
    });
  });

  it('says so when the changes are live but the draft is still there', async () => {
    cms.page = draft;
    ui.toast.warning.mockClear();
    vi.mocked(cmsClient.publishLiveDraft).mockResolvedValueOnce({ ...live, version: 6, publishedVersion: 6, draftKept: true });
    renderDeepLink();
    fireEvent.click(await screen.findByRole('button', { name: 'Publish changes' }));
    await waitFor(() => expect(ui.toast.warning).toHaveBeenCalledWith(expect.stringMatching(/^Changes published, but the draft and its comments could not be cleared away\./), 0));
    expect(ui.toast.success).not.toHaveBeenCalled();
  });

  it('publishes the changes pinned to the draft version on screen; a gated workspace is told to submit', async () => {
    cms.page = draft;
    vi.mocked(cmsClient.publishLiveDraft).mockResolvedValueOnce({ ...live, version: 6, publishedVersion: 6 });
    renderDeepLink();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Publish changes' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Publish changes' }));
    await waitFor(() => expect(cmsClient.publishLiveDraft).toHaveBeenCalledWith('org-1', 'p1~draft', 3));
    await waitFor(() => expect(ui.toast.success).toHaveBeenCalledWith('Changes published. The live page now shows them.'));
    cleanup();
    cms.page = draft;
    vi.mocked(cmsClient.publishLiveDraft).mockRejectedValueOnce(new cms.ApiError('gated', 'conflict', 409, { gate: 'cms-approval-gate' }));
    renderDeepLink();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Publish changes' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Publish changes' }));
    await waitFor(() => expect(ui.toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Changes to live pages need approval in this workspace\. Submit this draft/)));
  });
});

// ADR 1356 correction — the live page changed after the draft was opened.
describe('CmsPage — a draft over a live page that moved', () => {
  const live: Page = { ...cms.defaultPage, status: 'published', version: 8, publishedVersion: 8 };
  const draft: Page = { ...cms.defaultPage, pageId: 'p1~draft', slug: 'landing-draft', status: 'draft', version: 3, draftOf: 'p1' };
  const moved = (): Error => new cms.ApiError('moved', 'conflict', 409, { reason: 'live_moved', liveVersion: 7 });

  it('asks, then keeps the draft over the version it was told about and publishes the kept draft', async () => {
    cms.page = draft;
    vi.mocked(cmsClient.publishLiveDraft).mockReset().mockRejectedValueOnce(moved()).mockResolvedValueOnce(live);
    vi.mocked(cmsClient.keepLiveDraft).mockReset().mockResolvedValueOnce({ ...draft, version: 4 });
    renderDeepLink();
    fireEvent.click(await screen.findByRole('button', { name: 'Publish changes' }));
    await waitFor(() => expect(cmsClient.publishLiveDraft).toHaveBeenLastCalledWith('org-1', 'p1~draft', 4));
    expect(ui.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'The live page changed since you opened this draft', confirmLabel: 'Keep my draft' }));
    expect(cmsClient.keepLiveDraft).toHaveBeenCalledWith('org-1', 'p1~draft', 7);
  });

  it('stepping back publishes nothing', async () => {
    cms.page = draft;
    vi.mocked(cmsClient.publishLiveDraft).mockReset().mockRejectedValueOnce(moved());
    vi.mocked(cmsClient.keepLiveDraft).mockReset();
    ui.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    renderDeepLink();
    fireEvent.click(await screen.findByRole('button', { name: 'Publish changes' }));
    await waitFor(() => expect(ui.confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Keep my draft' })));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Publish changes' }) as HTMLButtonElement).disabled).toBe(false));
    expect(cmsClient.keepLiveDraft).not.toHaveBeenCalled();
    expect(cmsClient.publishLiveDraft).toHaveBeenCalledTimes(1);
  });
});

// ADR 1351 (PAG-10) — dynamic text in the editor.
describe('CmsPage — dynamic text (PAG-10)', () => {
  it('warns about a token that would show as written, and previews link values (unsafe ones fall back to the default)', async () => {
    cms.page = { ...cms.defaultPage, sections: [
      { sectionId: 'sec:1', type: 'hero', data: { heading: '{{utm_term|Running shoes}} for you' } },
      { sectionId: 'sec:2', type: 'richText', data: { text: 'Hi {{first_name}}' } },
    ] };
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/will show as written: \{\{first_name\}\}\. Write a parameter and a default, such as \{\{utm_term\|Default text\}\}/)).toBeTruthy());
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }));
    const input = await screen.findByRole('textbox', { name: /utm_term/ });
    const frameText = (): string => screen.getByTestId('public-preview').textContent ?? '';
    await waitFor(() => expect(frameText()).toContain('Running shoes for you'));
    fireEvent.change(input, { target: { value: 'Trail shoes' } });
    await waitFor(() => expect(frameText()).toContain('Trail shoes for you'));
    fireEvent.change(input, { target: { value: 'https://evil.example' } });
    await waitFor(() => expect(frameText()).toContain('Running shoes for you'));
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(/Visitors see the default/)).toBeTruthy();
  });
});

// ADR 1280 D2 (PAG-07) — a live page rolls back and stays live.
describe('CmsPage — roll a live page back (PAG-07)', () => {
  const live: Page = { ...cms.defaultPage, status: 'published', version: 5, publishedVersion: 5 };
  const openHistory = async () => {
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v5/)).toBeTruthy());
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    fireEvent.click(screen.getByText(/history/i));
    await waitFor(() => expect(screen.getByText('v2')).toBeTruthy());
  };
  const versions = [
    { versionId: 'pver:5', version: 5, snapshot: { title: 'Landing Page', slug: 'landing', sections: [] }, publishedAt: '2026-01-02T00:00:00Z', publishedBy: 'u1', origin: 'publish' as const },
    { versionId: 'pver:2', version: 2, snapshot: { title: 'Landing Page', slug: 'landing', sections: [] }, publishedAt: '2026-01-01T00:00:00Z', publishedBy: 'u1', origin: 'publish' as const },
  ];

  it('marks the live version and rolls back to another one, pinned to the version on screen', async () => {
    cms.page = live;
    vi.mocked(cmsClient.listVersions).mockResolvedValueOnce(versions);
    vi.mocked(cmsClient.rollbackLiveVersion).mockResolvedValue({ ...live, version: 6, publishedVersion: 6 });
    await openHistory();
    const liveRow = screen.getByText('v5').parentElement!;
    expect(within(liveRow).getByText('Live')).toBeTruthy();
    expect(within(liveRow).queryByRole('button', { name: /roll back/i })).toBeNull();
    const oldRow = screen.getByText('v2').parentElement!;
    expect(within(oldRow).queryByText('Live')).toBeNull();
    fireEvent.click(within(oldRow).getByRole('button', { name: /roll back/i }));
    await waitFor(() => expect(cmsClient.rollbackLiveVersion).toHaveBeenCalledWith('org-1', 'p1', 'pver:2', 5));
    const rollbackAsk = (ui.confirm.mock.calls as unknown as Array<[{ title?: string; danger?: boolean }]>)[0]?.[0];
    expect(rollbackAsk).toMatchObject({ title: 'Roll back to version 2?' });
    expect(rollbackAsk?.danger).toBeUndefined();
    await waitFor(() => expect(ui.toast.success).toHaveBeenCalledWith('Rolled back to version 2. The page stayed live.'));
    expect(cmsClient.restoreVersion).not.toHaveBeenCalled();
  });

  it('ADR 1290 — a one-change test version is not page history, and never reads as live', async () => {
    cms.page = live;
    vi.mocked(cmsClient.listVersions).mockResolvedValueOnce([
      { versionId: 'pver:test', version: 5, snapshot: { title: 'Landing Page', slug: 'landing' }, publishedAt: '2026-01-03T00:00:00Z', publishedBy: 'tester', origin: 'variant' as const, variantOf: { baseVersion: 5, sectionId: 'sec:1', fields: ['heading'] } },
      ...versions,
    ]);
    await openHistory();
    expect(screen.getAllByText('v5')).toHaveLength(1);
    expect(screen.queryByText(/tester/)).toBeNull();
    expect(screen.getAllByText('Live')).toHaveLength(1);
  });

  it('a gated workspace is told to restore and submit; a stale page is told to reload', async () => {
    cms.page = live;
    vi.mocked(cmsClient.listVersions).mockResolvedValue(versions);
    vi.mocked(cmsClient.rollbackLiveVersion).mockRejectedValueOnce(new cms.ApiError('gated', 'conflict', 409, { gate: 'cms-approval-gate' }));
    await openHistory();
    fireEvent.click(within(screen.getByText('v2').parentElement!).getByRole('button', { name: /roll back/i }));
    await waitFor(() => expect(ui.toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Changes to live pages need approval in this workspace\./)));
    vi.mocked(cmsClient.rollbackLiveVersion).mockRejectedValueOnce(new cms.ApiError('stale', 'conflict', 409, { currentVersion: 6 }));
    fireEvent.click(within(screen.getByText('v2').parentElement!).getByRole('button', { name: /roll back/i }));
    await waitFor(() => expect(ui.toast.error).toHaveBeenCalledTimes(2));
    expect(ui.toast.error.mock.calls[1]?.[0]).not.toMatch(/approval/);
    vi.mocked(cmsClient.listVersions).mockReset();
  });

  it('offers no roll back on a draft, and no Live mark when the page carries an older published number', async () => {
    // Edited live before every live edit was kept: its published number names an older
    // listed row whose content readers no longer see.
    cms.page = { ...live, status: 'published', publishedVersion: 2 };
    vi.mocked(cmsClient.listVersions).mockResolvedValueOnce(versions);
    await openHistory();
    expect(screen.queryByText('Live')).toBeNull();
    expect(screen.getAllByRole('button', { name: /roll back/i })).toHaveLength(2);
    cleanup();
    cms.page = { ...live, status: 'draft' };
    vi.mocked(cmsClient.listVersions).mockResolvedValueOnce(versions);
    await openHistory();
    expect(screen.queryByRole('button', { name: /roll back/i })).toBeNull();
    expect(screen.getAllByRole('button', { name: /restore/i }).length).toBeGreaterThan(0);
  });
});

// Front-page collapse (ADR 0027): a super admin sees the reserved "Front page"
// scope in the workspace picker; a non-superadmin never does.
describe('CmsPage — start from a template (PAG-06)', () => {
  it('the library is read only when opened; using one creates ONE draft from its sections, titled as typed', async () => {
    vi.mocked(cmsClient.createPage).mockResolvedValue({ ...cms.page, pageId: 'p9', title: 'Spring guide' });
    renderPage();
    const open = await screen.findByRole('button', { name: 'Start from a template' });
    expect(cmsClient.listPageTemplates).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('New page title'), { target: { value: ' Spring guide ' } });
    fireEvent.click(open);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the Guide download template' }));
    await waitFor(() => expect(cmsClient.createPage).toHaveBeenCalledTimes(1));
    expect(vi.mocked(cmsClient.createPage).mock.calls[0]).toEqual(['o1', 'Spring guide', [{ type: 'hero', data: { heading: '[Headline]' } }]]);
    // The picker closes once the draft exists.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Use the Guide download template' })).toBeNull());
  });
});

describe('CmsPage — a template under the design lock (ADR 1365 D5)', () => {
  // Red when: the template's own look is sent, which the server refuses for this person.
  it('someone who may not design still gets the page, with the template\u2019s words and no look', async () => {
    vi.mocked(cmsClient.getDesignPolicy).mockResolvedValue({ designersOnly: true, lockStructure: false, mayDesign: false, mayManage: false });
    vi.mocked(cmsClient.listPageTemplates).mockResolvedValueOnce({ goals: ['lead'], industries: ['general'], templates: [{ templateId: 'tp', name: 'Guide download', description: 'd', goal: 'lead', industry: 'general', sections: [{ type: 'hero', data: { heading: '[Headline]', visual: 'none' } }, { type: 'faq', data: { items: [{ q: 'Q', a: 'A' }], tone: 'muted' } }] }] });
    vi.mocked(cmsClient.createPage).mockReset().mockResolvedValue({ ...cms.page, pageId: 'p9', title: 'Guide download' });
    try {
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Start from a template' }));
      await waitFor(() => expect(cmsClient.getDesignPolicy).toHaveBeenCalled());
      fireEvent.click(await screen.findByRole('button', { name: 'Use the Guide download template' }));
      await waitFor(() => expect(cmsClient.createPage).toHaveBeenCalledTimes(1));
      expect(vi.mocked(cmsClient.createPage).mock.calls[0]![2]).toEqual([{ type: 'hero', data: { heading: '[Headline]' } }, { type: 'faq', data: { items: [{ q: 'Q', a: 'A' }] } }]);
    } finally { vi.mocked(cmsClient.getDesignPolicy).mockResolvedValue({ designersOnly: false, lockStructure: false, mayDesign: true, mayManage: true }); }
  });
});

describe('CmsPage — bring in a page (ADR-1320 P2)', () => {
  // Red when: the page is read without the rights box, anything is saved before
  // Create draft, an unticked section or picture is sent, or the new draft does not open.
  it('reads only after the rights box, saves nothing before Create draft, and sends only what was kept', async () => {
    const proposal: cmsClient.PageImportProposal = {
      source: { url: 'https://example.com/service' },
      title: 'Service plans',
      sections: [
        { sectionId: 'sec:a', type: 'hero', data: { heading: 'Keep every pump running' } },
        { sectionId: 'sec:b', type: 'richText', data: { text: 'Cookie notice text' } },
      ],
      pictures: [{ url: 'https://example.com/pump.jpg', alt: 'A pump', afterSection: 'sec:a' }],
      leftOut: [{ kind: 'form', count: 1, examples: ['Get a quote'] }],
      arranged: 'by_ai',
    };
    vi.mocked(cmsClient.createPage).mockClear();
    vi.mocked(cmsClient.proposePageImport).mockResolvedValue(proposal);
    vi.mocked(cmsClient.acceptPageImport).mockResolvedValue({ page: { ...cms.page, pageId: 'p7', title: 'Service plans' }, pictures: [] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Bring in a page' }));
    const read = screen.getByRole('button', { name: 'Read the page' }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText('Page address'), { target: { value: ' https://example.com/service ' } });
    expect(read.disabled, 'no read without the rights confirmation').toBe(true);
    fireEvent.click(screen.getByLabelText('I own this page or have permission to copy it.'));
    fireEvent.click(read);
    await screen.findByText(/Keep every pump running/);
    expect(vi.mocked(cmsClient.proposePageImport).mock.calls[0]).toEqual(['o1', 'https://example.com/service']);
    expect(cmsClient.acceptPageImport, 'reading saves nothing').not.toHaveBeenCalled();
    expect(cmsClient.createPage).not.toHaveBeenCalled();
    expect(screen.getByText('Forms: 1. Add one of your own forms instead.')).toBeTruthy();
    // Every section starts kept and every picture starts unticked.
    const picture = screen.getByLabelText(/A pump/) as HTMLInputElement;
    expect(picture.checked).toBe(false);
    fireEvent.click(screen.getByLabelText(/Cookie notice text/));
    fireEvent.click(screen.getByRole('button', { name: 'Create draft' }));
    await waitFor(() => expect(cmsClient.acceptPageImport).toHaveBeenCalledTimes(1));
    expect(vi.mocked(cmsClient.acceptPageImport).mock.calls[0]).toEqual(['o1', {
      url: 'https://example.com/service', title: 'Service plans',
      sections: [proposal.sections[0]], pictures: [],
    }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Create draft' })).toBeNull());
    expect(ui.toast.success).toHaveBeenCalledWith('Draft created from the page. Check it before you publish.');
  });

  // ADR 1377 item 27. Sabotage: send the long words and let the server refuse them; hide the box.
  it('a title or a description that is too long is shortened here, by the person', async () => {
    const alt = 'A pump in a hall. '.repeat(12).trim();
    vi.mocked(cmsClient.proposePageImport).mockResolvedValue({ source: { url: 'https://example.com/s' }, title: 'x'.repeat(170), sections: [{ sectionId: 'sec:a', type: 'hero', data: { heading: 'Pumps' } }], pictures: [{ url: 'https://example.com/p.jpg', alt }], leftOut: [], arranged: 'by_ai' });
    vi.mocked(cmsClient.acceptPageImport).mockReset().mockResolvedValue({ page: cms.page, pictures: [] });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Bring in a page' }));
    fireEvent.change(screen.getByLabelText('Page address'), { target: { value: 'https://example.com/s' } });
    fireEvent.click(screen.getByLabelText('I own this page or have permission to copy it.'));
    fireEvent.click(screen.getByRole('button', { name: 'Read the page' }));
    const create = await screen.findByRole<HTMLButtonElement>('button', { name: 'Create draft' });
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByDisplayValue('x'.repeat(170)), { target: { value: 'Pumps' } });
    expect(create.disabled).toBe(false);
    fireEvent.click(screen.getByLabelText(/A pump in a hall/));
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByDisplayValue(alt), { target: { value: 'A pump' } });
    fireEvent.click(create);
    await waitFor(() => expect(vi.mocked(cmsClient.acceptPageImport).mock.calls[0]?.[1]).toMatchObject({ title: 'Pumps', pictures: [{ alt: 'A pump' }] }));
  });
});

describe('CmsPage — Front-page scope (ADR 0027 collapse)', () => {
  it('hides the Front-page scope when the site-config probe 403s (non-superadmin)', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText(/Page Builder/i)).toBeTruthy());
    // getSiteConfig rejects (default mock) ⇒ no System optgroup / Front-page option.
    expect(screen.queryByText(/Front page \(public site\)/i)).toBeNull();
  });

  it('offers the Front-page scope + the "show at /" switch to a super admin', async () => {
    vi.mocked(getSiteConfig).mockResolvedValueOnce({
      id: 'site', enabled: true, updatedBy: 'admin', updatedAt: '2026-01-01T00:00:00Z',
    });
    renderPage();
    // The reserved scope appears as a picker option…
    await waitFor(() => expect(screen.getByRole('option', { name: /Front page \(public site\)/i })).toBeTruthy());
    // …and selecting it surfaces the on/off switch for the public homepage.
    fireEvent.change(screen.getByLabelText(/organization/i), { target: { value: 'host-site' } });
    await waitFor(() => expect(screen.getByLabelText(/show the front page at/i)).toBeTruthy());
  });
});

/**
 * Deep-link render (2026-08-03). A local browser pass on a freshly created page
 * showed the Public preview AND the Outline both blank, and the cause was left
 * "unknown" — an unsatisfying place to stop, because a deep-linked editor that
 * renders no sections is a real defect if it is one. These pin the deep-link
 * path end to end: the sections a page HAS must reach the preview and the
 * outline, so a regression here fails here instead of in someone's browser.
 */
describe('CmsPage — deep link renders the page\'s sections', () => {
  it('landing on /cms/p/:org/:pageId renders the section content in the Public preview', async () => {
    renderDeepLink();
    // The detail header proves the page loaded…
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
    // …and the preview must actually contain the section's content, not an
    // empty stage (the mocked PublicPreviewFrame renders children inline).
    await waitFor(() => expect(screen.getByTestId('public-preview')).toBeTruthy());
    expect(within(screen.getByTestId('public-preview')).getByText('Hi')).toBeTruthy();
  });

  // ADR 1377 item 20. Sabotage: ignore `?section=` → red.
  it('?section= opens that section for editing; one the page has not got opens the page', async () => {
    cms.page = { ...cms.defaultPage, sections: [...cms.defaultPage.sections, { sectionId: 'sec:2', type: 'richText', data: { heading: 'Second' } }] };
    renderDeepLink('?section=sec%3A2');
    expect(await screen.findByRole('button', { name: 'Done' })).toBeTruthy();
    cleanup();
    renderDeepLink('?section=sec%3Anone');
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('the Sections menu names the sections too (the resolved, not the raw, list)', async () => {
    // A by-reference block (ADR 0204 C4): its own data is empty, so only the
    // RESOLVED list can name it after the shared section's heading.
    cms.page = { ...cms.defaultPage, sections: [...cms.defaultPage.sections, { sectionId: 'sec:2', type: 'richText', data: {}, ref: { sharedSectionId: 'ss1' } }] };
    cms.shared = [{ sharedSectionId: 'ss1', name: 'Footer', type: 'richText', data: { heading: 'Shared heading' }, version: 1, updatedAt: '2026-01-01T00:00:00Z' }];
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Jump to a section' }));
    expect(await screen.findByRole('menuitem', { name: /Hi/ })).toBeTruthy();
    expect(await screen.findByRole('menuitem', { name: /Shared heading/ })).toBeTruthy();
  });
});

/**
 * A failed share-link read must not read as "No active preview links."
 * (sentinel triage, 2026-08-03). An author seeing that could conclude a live
 * preview link had been revoked — a claim we cannot make when the request
 * never returned. Both polarities, because the "absent" arm alone is vacuous.
 */
describe('CmsPage — preview links: failed read vs genuinely none', () => {
  const openPanel = async (): Promise<void> => {
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
    // The panels live on the settings panel's Page tab.
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    fireEvent.click(screen.getByText(/preview links/i)); // <details> lazy-loads on toggle
  };

  it('read FAILS: says so, and never claims there are none', async () => {
    sharing.listLinks.mockRejectedValueOnce(new Error('boom'));
    await openPanel();
    await waitFor(() => expect(screen.getByText(/failed read/i)).toBeTruthy());
    expect(screen.queryByText('No active preview links.')).toBeNull();
  });

  it('read SUCCEEDS with none: the real "No active preview links." survives', async () => {
    sharing.listLinks.mockResolvedValueOnce([]);
    await openPanel();
    await waitFor(() => expect(screen.getByText('No active preview links.')).toBeTruthy());
    expect(screen.queryByText(/failed read/i)).toBeNull();
  });
});

/** ADR 1362 D1 — the page's place in the site menu. A save replaces the whole stored
 *  object, so what this form has no control for must come back with it. */
describe('CmsPage — taking a wrong translation down (ADR 1377)', () => {
  // Sabotage: offer the actions whatever the switch says; hide them always.
  it.each([[false], [true]])('with content localization on = %s, a stored translation can be changed, and only then withheld, released, confirmed and translated', async (on) => {
    if (on) switched.add('cms-localization');
    onTestFinished(() => { switched.clear(); });
    cms.page = { ...cms.defaultPage, status: 'published', sections: [{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Hi' }, localizations: { es: { heading: 'Hola' }, fr: { heading: 'Salut' } } }], localePublishState: { fr: 'draft' } };
    vi.mocked(cmsClient.getLanguageSettings).mockResolvedValue({ baseLocale: 'en', supportedLocales: ['es', 'fr'], autoTranslateOnPublish: false });
    onTestFinished(() => { vi.mocked(cmsClient.getLanguageSettings).mockResolvedValue({ baseLocale: 'en', supportedLocales: [], autoTranslateOnPublish: false }); });
    vi.mocked(cmsClient.getTranslationStatus).mockResolvedValue({ locales: ['es', 'fr'], sections: { 'sec:1': { es: 'outdated', fr: 'outdated' } }, counts: {} });
    onTestFinished(() => { vi.mocked(cmsClient.getTranslationStatus).mockResolvedValue({ locales: [], sections: {}, counts: {} }); });
    renderDeepLink();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit “Hi”' }));
    fireEvent.click(await screen.findByRole('tab', { name: /^español/ }));
    expect(await screen.findByDisplayValue('Hola')).toBeTruthy();
    // The status says that both are out of date, so confirming is possible as far as the text goes.
    expect(await screen.findByText('Outdated')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeTruthy();
    const offers = (names: RegExp[]): void => { for (const name of names) expect(screen.queryAllByRole('button', { name }), String(name)).toHaveLength(on ? 1 : 0); };
    offers([/^Withhold locale$/, /^Translate from base$/, /^Mark the español translation of this section up to date$/]);
    // French is withheld already: the same place offers its release.
    fireEvent.click(screen.getByRole('tab', { name: /^français/ }));
    expect(await screen.findByDisplayValue('Salut')).toBeTruthy();
    offers([/^Publish locale$/]);
  });

  // Sabotage: say only the language that was asked for; show only the languages that are offered.
  it('says which language went with it; a stored language that is not offered can be opened and withheld, not released', async () => {
    switched.add('cms-localization');
    onTestFinished(() => { switched.clear(); });
    cms.page = { ...cms.defaultPage, status: 'published', sections: [{ sectionId: 'sec:1', type: 'hero', data: { heading: 'Hi' }, localizations: { es: { heading: 'Mal' }, pt: { heading: '[TODO]' } } }] };
    vi.mocked(cmsClient.getLanguageSettings).mockResolvedValue({ baseLocale: 'en', supportedLocales: ['es'], autoTranslateOnPublish: false });
    onTestFinished(() => { vi.mocked(cmsClient.getLanguageSettings).mockResolvedValue({ baseLocale: 'en', supportedLocales: [], autoTranslateOnPublish: false }); });
    vi.mocked(cmsClient.setLocalePublish).mockResolvedValueOnce({ ...cms.page, version: 4, localePublishState: { es: 'draft', pt: 'draft' }, alsoWithheld: ['pt'] });
    renderDeepLink();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit “Hi”' }));
    fireEvent.click(await screen.findByRole('tab', { name: /^español/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Withhold locale' }));
    await waitFor(() => expect(ui.toast.success).toHaveBeenCalledWith(expect.stringMatching(/^español is withheld, and so is português/)));
    expect(await screen.findByRole('button', { name: 'Publish locale' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /^português/ }));
    expect(screen.queryByRole('button', { name: 'Publish locale' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Withhold locale' })).toBeNull();
  });
});

describe('CmsPage — the site menu settings', () => {
  it('saves the chosen group with the stored links, and says where a live draft keeps it', async () => {
    const links = [{ label: 'Blog', href: '/blog', group: 'resources' }];
    cms.page = { ...cms.defaultPage, siteNav: { links } };
    vi.mocked(cmsClient.savePage).mockImplementation(async (_o, _p, patch) => ({ ...cms.page, ...patch, version: 4 }) as Page);
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    fireEvent.change(screen.getByLabelText('Menu group'), { target: { value: 'company' } });
    await waitFor(() => expect(cmsClient.savePage).toHaveBeenCalled(), { timeout: 4000 });
    expect(vi.mocked(cmsClient.savePage).mock.calls[0]?.[2]).toMatchObject({ siteNav: { links, group: 'company' } });
    vi.mocked(cmsClient.savePage).mockReset();
    cleanup();

    cms.page = { ...cms.defaultPage, draftOf: 'p0' };
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
    fireEvent.click(screen.getByRole('tab', { name: 'Page' }));
    expect(screen.queryByLabelText('Menu group')).toBeNull();
    expect(screen.getByText(/Open the live page to change it/)).toBeTruthy();
  });
});

/**
 * ADR-1317 D6 (PAG-16) — comments pinned to a section, from the editor. Section
 * `sec:1` is on the page; `sec:gone` was removed after someone commented on it.
 */
describe('CmsPage — comments on a page and its sections (PAG-16)', () => {
  const comment = (id: string, over: Partial<Comment> = {}): Comment => ({
    commentId: id, orgId: 'org-1', resourceType: 'cms_page', resourceId: 'p1', body: `body ${id}`, authorId: 'u2', status: 'open',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...over,
  });
  const pin = (sectionId: string, subjectVersion = '1'): CommentAnchor => ({ subjectVersion, target: { kind: 'element', sectionId } });
  const thread = [comment('hero', { anchor: pin('sec:1') }), comment('lost', { anchor: pin('sec:gone', '2') }), comment('page')];
  const viewer = { userId: 'u1', canWrite: true, canModerate: false };
  const open = async (): Promise<void> => {
    comments.on = true;
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
  };

  it('counts open threads per section, and pins a new comment to the section at the saved version', async () => {
    comments.readThread.mockResolvedValue({ comments: thread, viewer });
    comments.postComment.mockResolvedValue(comment('new'));
    await open();
    expect(await screen.findByRole('button', { name: 'Comments on this page, 3 open' })).toBeTruthy();
    const onSection = await screen.findByRole('button', { name: 'Comments on Hi, 1 open' });
    fireEvent.click(onSection);
    const dialog = await screen.findByRole('dialog', { name: 'Comments on this page' });
    await within(dialog).findByText('body hero');
    expect(within(dialog).queryByText('body page')).toBeNull();
    expect(within(dialog).queryByText('body lost')).toBeNull();
    // A pin made on an older version is shown, with that version.
    expect(within(dialog).getByText('On 01 · Hi, version 1')).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Add a comment on 01 · Hi' }), { target: { value: 'Shorter' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(comments.postComment).toHaveBeenCalledWith('org-1', { resourceType: 'cms_page', resourceId: 'p1', body: 'Shorter', anchor: pin('sec:1', '3') }));
    // Escape closes it and focus returns to the section's own button.
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement?.getAttribute('data-comments-for')).toBe('sec:1'));
  });

  it('a comment whose section was removed is listed, can be resolved, and takes no new pin', async () => {
    comments.readThread.mockResolvedValue({ comments: thread, viewer });
    comments.updateComment.mockResolvedValue(comment('lost', { status: 'resolved' }));
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Comments on this page, 3 open' }));
    const dialog = await screen.findByRole('dialog', { name: 'Comments on this page' });
    // Never dropped from the whole list, and labelled there too.
    await within(dialog).findByText('body lost');
    expect(within(dialog).getByText('On a section that was removed, version 2')).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Show' }), { target: { value: 'removed' } });
    expect(within(dialog).getByText('body lost')).toBeTruthy();
    expect(within(dialog).queryByText('body hero')).toBeNull();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Resolve' }));
    await waitFor(() => expect(comments.updateComment).toHaveBeenCalledWith('org-1', 'lost', { status: 'resolved' }));
  });

  it('a failed read shows no number; comments off shows no control and reads nothing', async () => {
    comments.readThread.mockRejectedValue(new Error('boom'));
    await open();
    expect(await screen.findByRole('button', { name: 'Comments on Hi' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Comments' })).toBeTruthy();
    cleanup();
    comments.on = false; comments.readThread.mockClear();
    renderDeepLink();
    await waitFor(() => expect(screen.getByText(/\/landing · v3/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /^Comments/ })).toBeNull();
    expect(comments.readThread).not.toHaveBeenCalled();
  });
});
