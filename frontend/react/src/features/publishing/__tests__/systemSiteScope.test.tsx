/**
 * PublishingPage system-site scope (#4807, fix e6df3114e) — the reserved
 * `host-site` scope (the deployment's public site, `cms/siteOrg.ts`) exists in
 * the picker ONLY for a caller the superadmin probe (`getSiteConfig`) confirms;
 * a `?org=host-site` deep link is honoured for that caller; and a page's SEO is
 * NEVER read under a scope it was not listed in.
 *
 * The last is a REAL incident, not a flake: the gate measured
 * `getSeo('org:one', 'page:host-site-home')` — the deep-linked scope's pages
 * landed, the org read fell back to the first workspace, and on that render the
 * previous scope's list was still in state. Case 3 forces that ordering with
 * held promises. Case 4 (ADR 1349): the copied address is the one the server
 * gave, and a page with none says so.
 *
 * Sabotage-witnessed (/grade-tests w52): dropping the `loadedPages.orgId ===
 * orgId` scope filter, offering the scope without the probe (or on a FAILED
 * probe), not restoring the deep link, and reading SEO under another scope each
 * turn a case red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { CmsPageRef, MediaAssetRef, Org, PageSeo } from '../publishingClient.js';
import type { SiteConfig } from '../../site/siteConfigClient.js';

const api = vi.hoisted(() => ({
  listOrgs: vi.fn<() => Promise<Org[]>>(),
  listPages: vi.fn<(orgId: string) => Promise<CmsPageRef[]>>(),
  listMediaAssets: vi.fn<(orgId: string) => Promise<MediaAssetRef[]>>(),
  getSeo: vi.fn<(orgId: string, pageId: string) => Promise<PageSeo | null>>(),
  putSeo: vi.fn<(orgId: string, pageId: string, seo: PageSeo, version: string | undefined) => Promise<PageSeo>>(),
  address: vi.fn<(orgId: string, pageId: string) => string | null>(),
  getSiteConfig: vi.fn<() => Promise<SiteConfig>>(),
}));

const SITE: SiteConfig = { id: 'site', enabled: true, updatedBy: 'admin', updatedAt: '2026-09-19T00:00:00Z' };
const HOME: CmsPageRef = { pageId: 'page:host-site-home', title: 'Home', slug: 'home', status: 'published' };

vi.mock('../publishingClient.js', () => ({
  listOrgs: api.listOrgs,
  listPages: api.listPages,
  listMediaAssets: api.listMediaAssets,
  getSeoEntry: async (orgId: string, pageId: string) => ({ seo: await api.getSeo(orgId, pageId), address: api.address(orgId, pageId) }),
  putSeo: api.putSeo,
  feedUrl: (orgId: string) => `/feed/${orgId}`,
  sitemapUrl: (orgId: string) => `/sitemap/${orgId}`,
}));

vi.mock('../../site/siteConfigClient.js', () => ({
  getSiteConfig: api.getSiteConfig,
}));

import { PublishingPage } from '../PublishingPage.js';
import { CmsApiError } from '../../cms/cmsClient.js';
import { toast } from '../../../ui/toast.js';

function renderPage(entry = '/publishing'): void {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes><Route path="/publishing" element={<PublishingPage />} /></Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.listOrgs.mockResolvedValue([{ orgId: 'org:one', name: 'Org One' }]);
  api.listPages.mockImplementation(async (orgId: string) => orgId === 'host-site' ? [HOME] : []);
  api.listMediaAssets.mockResolvedValue([]);
  api.getSeo.mockResolvedValue(null);
  api.address.mockReturnValue(null);
  api.getSiteConfig.mockRejectedValue(new Error('forbidden'));
});

afterEach(cleanup);

describe('PublishingPage system-site scope', () => {
  it('does not expose the reserved scope to a non-superadmin', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('option', { name: 'Org One' })).toBeTruthy());
    // The probe has SETTLED (refused) before the absence is read — not still loading.
    await waitFor(() => expect(api.getSiteConfig).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('option', { name: /Front page \(public site\)/i })).toBeNull();
    const picker = screen.getByRole('combobox', { name: /organization/i }) as HTMLSelectElement;
    expect(Array.from(picker.options).map((o) => o.value)).toEqual(['org:one']);
    expect(api.listPages).not.toHaveBeenCalledWith('host-site');
  });

  it('offers the public-site scope and honors its deep link for a superadmin', async () => {
    api.getSiteConfig.mockResolvedValue(SITE);
    renderPage('/publishing?org=host-site&page=page%3Ahost-site-home');

    await waitFor(() => expect(screen.getByRole('option', { name: /Front page \(public site\)/i })).toBeTruthy());
    await waitFor(() => expect(api.listPages).toHaveBeenCalledWith('host-site'));
    expect((screen.getByRole('combobox', { name: /organization/i }) as HTMLSelectElement).value).toBe('host-site');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Home' })).toBeTruthy());
    await waitFor(() => expect(api.getSeo).toHaveBeenCalledWith('host-site', 'page:host-site-home'));
    expect(api.getSeo).not.toHaveBeenCalledWith('org:one', expect.anything());
  });

  // The order that went red in a loaded gate, forced: the deep-linked scope's
  // pages land first, the org read then falls back to the first workspace, and
  // the superadmin probe restores the scope last. The fallback render must not
  // read the deep-linked page's SEO under the workspace's id.
  it('never reads a page under a scope it was not listed in', async () => {
    let releaseOrgs!: () => void;
    let releaseSite!: () => void;
    api.listOrgs.mockReturnValue(new Promise((r) => { releaseOrgs = () => r([{ orgId: 'org:one', name: 'Org One' }]); }));
    api.getSiteConfig.mockReturnValue(new Promise((r) => { releaseSite = () => r(SITE); }));
    renderPage('/publishing?org=host-site&page=page%3Ahost-site-home');

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Home' })).toBeTruthy());
    await act(async () => { releaseOrgs(); });
    await waitFor(() => expect(api.listPages).toHaveBeenCalledWith('org:one'));
    await act(async () => { releaseSite(); });
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Home' })).toBeTruthy());

    expect(api.getSeo).not.toHaveBeenCalledWith('org:one', expect.anything());
    expect(api.getSeo).toHaveBeenLastCalledWith('host-site', 'page:host-site-home');
  });

  // ADR 1349 (PAG-07) — a published page offers the address the server named,
  // never the JSON read, and says so when there is no address yet.
  it('copies the page address the server gives, and says when there is none', async () => {
    const PAGE: CmsPageRef = { pageId: 'page:one', title: 'Offer', slug: 'offer', status: 'published' };
    api.listPages.mockResolvedValue([PAGE]);
    api.address.mockReturnValue('https://pages.example.test/org:one/p/offer');
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderPage('/publishing?org=org%3Aone&page=page%3Aone');
    const button = await screen.findByRole('button', { name: 'Copy page address' });
    await act(async () => { button.click(); });
    expect(writeText).toHaveBeenCalledWith('https://pages.example.test/org:one/p/offer');
    cleanup();

    api.address.mockReturnValue(null);
    renderPage('/publishing?org=org%3Aone&page=page%3Aone');
    expect(await screen.findByText('No page address yet. Connect a domain to get one.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy page address' })).toBeNull();
  });
});

describe('PublishingPage SEO read', () => {
  it('cannot save until the page\'s SEO was read, and a failed read offers Retry', async () => {
    api.listPages.mockResolvedValue([HOME]);
    let release!: () => void;
    api.getSeo
      .mockRejectedValueOnce(new Error('503'))
      .mockReturnValueOnce(new Promise((r) => { release = () => r({ metaTitle: 'Stored title', noindex: true }); }));
    renderPage('/publishing?page=page%3Ahost-site-home');

    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByRole('button', { name: 'Save SEO' })).toBeNull();
    fireEvent.click(retry);
    const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Save SEO' });
    expect(save.disabled).toBe(true); // the second read has not landed yet
    await act(async () => { release(); });
    expect(save.disabled).toBe(false);
    expect(screen.getByDisplayValue('Stored title')).toBeTruthy();
  });

  it('says a page has no address only once that was read', async () => {
    const none = 'No page address yet. Connect a domain to get one.';
    api.listPages.mockResolvedValue([HOME]);
    let release!: () => void;
    api.getSeo
      .mockRejectedValueOnce(new Error('503'))
      .mockReturnValueOnce(new Promise((r) => { release = () => r(null); }));
    renderPage('/publishing?page=page%3Ahost-site-home');

    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByText(none)).toBeNull(); // the read failed
    fireEvent.click(retry);
    await screen.findByRole('button', { name: 'Save SEO' });
    expect(screen.queryByText(none)).toBeNull(); // the second read has not landed yet
    await act(async () => { release(); });
    expect(screen.getByText(none)).toBeTruthy();
  });

  it('a save reply that lands after another page was opened does not fill that page\'s form', async () => {
    api.listPages.mockResolvedValue([HOME, { pageId: 'page:b', title: 'Page B', slug: 'b', status: 'draft' }]);
    api.getSeo.mockImplementation(async (_org, pageId) => ({ metaTitle: pageId === 'page:b' ? 'B title' : 'A title', noindex: false }));
    let release!: () => void;
    api.putSeo.mockReturnValue(new Promise((r) => { release = () => r({ metaTitle: 'A saved', noindex: true }); }));
    renderPage('/publishing?page=page%3Ahost-site-home');

    await screen.findByDisplayValue('A title');
    fireEvent.click(screen.getByRole('button', { name: 'Save SEO' }));
    fireEvent.click(screen.getByRole('link', { name: /Page B/ }));
    await screen.findByDisplayValue('B title');
    await act(async () => { release(); });
    expect(screen.getByDisplayValue('B title')).toBeTruthy();
    expect(screen.queryByDisplayValue('A saved')).toBeNull();

    // The same reply does fill its own page's form.
    fireEvent.click(screen.getByRole('link', { name: /Home/ }));
    await screen.findByDisplayValue('A title');
    fireEvent.click(screen.getByRole('button', { name: 'Save SEO' }));
    await act(async () => { release(); });
    expect(await screen.findByDisplayValue('A saved')).toBeTruthy();
  });

  it('text typed while a save is in flight is kept, on the saved version', async () => {
    api.listPages.mockResolvedValue([HOME]);
    api.getSeo.mockResolvedValue({ metaTitle: 'A title', noindex: false, etag: 's1' });
    let release!: () => void;
    api.putSeo
      .mockReturnValueOnce(new Promise((r) => { release = () => r({ metaTitle: 'A title', noindex: false, etag: 's2' }); }))
      .mockResolvedValue({ metaTitle: 'Typed since', noindex: false, etag: 's3' });
    renderPage('/publishing?page=page%3Ahost-site-home');
    const field = await screen.findByDisplayValue('A title');
    fireEvent.click(screen.getByRole('button', { name: 'Save SEO' }));
    fireEvent.change(field, { target: { value: 'Typed since' } });
    await act(async () => { release(); });
    expect(screen.getByDisplayValue('Typed since')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save SEO' })); });
    expect(api.putSeo.mock.calls[1]!.slice(2)).toEqual([{ metaTitle: 'Typed since', noindex: false, etag: 's2' }, 's2']);
  });

  it('back on a page whose save was still running, the saved value replaces the older read', async () => {
    api.listPages.mockResolvedValue([HOME, { pageId: 'page:b', title: 'Page B', slug: 'b', status: 'draft' }]);
    api.getSeo.mockImplementation(async (_org, pageId) => ({ metaTitle: pageId === 'page:b' ? 'B title' : 'A title', noindex: false }));
    let release!: () => void;
    api.putSeo.mockReturnValue(new Promise((r) => { release = () => r({ metaTitle: 'A typed', noindex: false }); }));
    renderPage('/publishing?page=page%3Ahost-site-home');
    fireEvent.change(await screen.findByDisplayValue('A title'), { target: { value: 'A typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save SEO' }));
    fireEvent.click(screen.getByRole('link', { name: /Page B/ }));
    await screen.findByDisplayValue('B title');
    fireEvent.click(screen.getByRole('link', { name: /Home/ }));
    await screen.findByDisplayValue('A title');
    await act(async () => { release(); });
    expect(screen.getByDisplayValue('A typed')).toBeTruthy();
  });

  it('a read that began before the save was answered does not put the old values back', async () => {
    api.listPages.mockResolvedValue([HOME, { pageId: 'page:b', title: 'Page B', slug: 'b', status: 'draft' }]);
    let releaseRead!: () => void;
    let releaseSave!: () => void;
    api.getSeo
      .mockResolvedValueOnce({ metaTitle: 'A title', noindex: false })
      .mockResolvedValueOnce({ metaTitle: 'B title', noindex: false })
      .mockReturnValueOnce(new Promise((r) => { releaseRead = () => r({ metaTitle: 'A title', noindex: false }); }));
    api.putSeo.mockReturnValue(new Promise((r) => { releaseSave = () => r({ metaTitle: 'A saved', noindex: true }); }));
    renderPage('/publishing?page=page%3Ahost-site-home');

    await screen.findByDisplayValue('A title');
    fireEvent.click(screen.getByRole('button', { name: 'Save SEO' }));
    fireEvent.click(screen.getByRole('link', { name: /Page B/ }));
    await screen.findByDisplayValue('B title');
    fireEvent.click(screen.getByRole('link', { name: /Home/ }));
    await act(async () => { releaseSave(); });
    await act(async () => { releaseRead(); });
    expect(screen.getByDisplayValue('A saved')).toBeTruthy();
    expect(screen.queryByDisplayValue('A title')).toBeNull();
  });

  it('a save names the version it was built on, and a refused one says the settings changed', async () => {
    const shown = vi.spyOn(toast, 'error');
    api.listPages.mockResolvedValue([HOME]);
    api.getSeo.mockResolvedValue({ metaTitle: 'Stored', noindex: false, etag: 's1' });
    api.putSeo
      .mockResolvedValueOnce({ metaTitle: 'Saved', noindex: false, etag: 's2' })
      .mockRejectedValueOnce(new CmsApiError('conflict', 'conflict', 409, { reason: 'stale_write' }));
    renderPage('/publishing?page=page%3Ahost-site-home');
    await screen.findByDisplayValue('Stored');
    const save = async (): Promise<void> => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save SEO' })); }); };
    await save();
    await save();
    expect(api.putSeo.mock.calls.map((c) => c[3])).toEqual(['s1', 's2']);
    expect(shown).toHaveBeenCalledWith(expect.stringMatching(/^Someone changed this page’s search settings/));
    shown.mockRestore();
  });

  it('the client sends the version as If-Match, and If-None-Match when there was no record', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ seo: { noindex: false } }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const client = await vi.importActual<typeof import('../publishingClient.js')>('../publishingClient.js');
      await client.putSeo('o', 'p', { noindex: false }, 's1');
      await client.putSeo('o', 'p', { noindex: false }, undefined);
      const sent = fetchMock.mock.calls.map(([, init]) => { const h = new Headers(init?.headers); return [h.get('If-Match'), h.get('If-None-Match')]; });
      expect(sent).toEqual([['"s1"', null], [null, '*']]);
    } finally { vi.unstubAllGlobals(); }
  });
});
