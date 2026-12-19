/**
 * UX_UPGRADE-media ROUND 3 — MED2-M4.
 *
 * A failed asset list used to render as a PERMANENT skeleton (the catch set
 * `error` and never touched `assets`), and the error banner outlived the
 * failure (nothing cleared it when a later search succeeded). Failure is its
 * own state now, with retry; success clears the banner. Both polarities.
 *
 * The org/collection resilience and the post-delete focus cases are ADR 0363
 * Phase 1 (70aee16ef, "harden accessibility and failure states").
 *
 * Sabotage: swallow the asset-read error → case 1 and 2; stop reloading on a
 * search → case 2; a no-op org Retry → case 3; a collection Retry that does not
 * re-read → case 4; drop the post-delete focus → case 5.
 *
 * Ceiling (double guard): `assetsFailed` is cleared both by the load effect and
 * by the read's success handler, so removing either one alone is a no-op.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type * as Client from '../mediaClient.js';
import type { MediaAsset } from '../mediaClient.js';
import type * as SiteClient from '../../site/siteConfigClient.js';
import type { confirm as realConfirm } from '../../../ui/confirm.js';

const { listOrgs, listCollections, listAssets, deleteAsset, listAssetUsage, getSiteConfig, confirm } = vi.hoisted(() => ({
  listOrgs: vi.fn<typeof Client.listOrgs>(),
  listCollections: vi.fn<typeof Client.listCollections>(),
  listAssets: vi.fn<typeof Client.listAssets>(),
  deleteAsset: vi.fn<typeof Client.deleteAsset>(),
  listAssetUsage: vi.fn<typeof Client.listAssetUsage>(),
  getSiteConfig: vi.fn<typeof SiteClient.getSiteConfig>(),
  confirm: vi.fn<typeof realConfirm>(),
}));
vi.mock('../mediaClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listOrgs, listCollections, listAssets, deleteAsset, listAssetUsage,
}));
// ADR 0817: the page probes the super-admin site config; a normal user's 403.
vi.mock('../../site/siteConfigClient.js', () => ({ getSiteConfig }));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../../ui/confirm.js', () => ({ confirm }));

import { MediaLibraryPage } from '../MediaLibraryPage.js';
import { MAX_SAVED_FILTERS, isFiltering, kindOf, mergeTagCounts, ofKind, readSavedFilters, tagChoices, withSavedFilter, writeSavedFilters, type SavedFilter } from '../mediaFilters.js';

const mount = async (): Promise<void> => {
  render(<MemoryRouter initialEntries={['/media']}><MediaLibraryPage /></MemoryRouter>);
  await act(async () => {});
};

beforeEach(() => {
  // reset, not clear: a `…Once` value a failed case left unconsumed must not leak.
  vi.resetAllMocks();
  listAssetUsage.mockResolvedValue([]);
  getSiteConfig.mockRejectedValue(new Error('403'));
  confirm.mockResolvedValue(true);
  deleteAsset.mockResolvedValue(undefined);
  listOrgs.mockResolvedValue([{ orgId: 'org1', name: 'Org One' }]);
  listCollections.mockResolvedValue([]);
});
afterEach(cleanup);

describe('MED2-M4 — a failed asset read is a designed state, and success clears the banner', () => {
  it('failure shows the failed-read card (not a skeleton), and Retry re-reads', async () => {
    listAssets.mockRejectedValueOnce(new Error('assets down'));
    listAssets.mockResolvedValue([]);
    await mount();
    expect(await screen.findByText(/assets could not be loaded/i)).toBeTruthy();
    expect(screen.getByText(/failed read, not an empty library/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.queryByText(/assets could not be loaded/i)).toBeNull());
    expect(await screen.findByText(/no assets/i)).toBeTruthy(); // the DESIGNED empty state, post-retry
  });

  it('a later successful search clears the stale error banner', async () => {
    listAssets.mockRejectedValueOnce(new Error('assets down'));
    listAssets.mockResolvedValue([]);
    await mount();
    await screen.findByText(/assets could not be loaded/i);
    // A new search triggers the load effect; success must clear the banner.
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'logo' } });
    // The SUCCESSFUL read landed (the designed no-match state) — not merely the
    // load effect's own reset of the flag, which happens before the read.
    expect(await screen.findByText(/no matching assets/i)).toBeTruthy();
    expect(screen.queryByText(/assets could not be loaded/i)).toBeNull();
    expect(listAssets).toHaveBeenLastCalledWith('org1', { q: 'logo' });
  });
});

describe('admin resilience — organization and collection reads remain distinct from empty', () => {
  it('a failed organization read terminates with Retry instead of a permanent skeleton', async () => {
    listOrgs.mockRejectedValueOnce(new Error('orgs down')).mockResolvedValueOnce([{ orgId: 'org1', name: 'Org One' }]);
    listAssets.mockResolvedValue([]);
    await mount();
    await screen.findByText(/organizations could not be loaded/i);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByText(/no assets/i)).toBeTruthy();
  });

  it('a failed collection read is disclosed and retryable without claiming no collections', async () => {
    listCollections.mockRejectedValueOnce(new Error('collections down')).mockResolvedValueOnce([]);
    listAssets.mockResolvedValue([]);
    await mount();
    await screen.findByText(/collections could not be loaded/i);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.queryByText(/collections could not be loaded/i)).toBeNull());
    expect(listCollections).toHaveBeenCalledTimes(2);
  });
});

describe('destructive-action focus recovery', () => {
  it('moves focus to the stable asset-results region after deletion removes the trigger', async () => {
    const brand: MediaAsset = {
      assetId: 'asset-1', orgId: 'org1', name: 'Brand mark', contentType: 'image/png',
      sizeBytes: 1024, tags: [], usageCount: 0, serveUrl: '/asset-1',
      createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
    };
    listAssets.mockResolvedValue([brand]);
    await mount();
    const deleteButton = await screen.findByRole('button', { name: /delete asset/i });
    fireEvent.click(deleteButton);
    const results = screen.getByRole('region', { name: /media assets/i });
    await waitFor(() => expect(document.activeElement).toBe(results));
    expect(screen.queryByText('Brand mark')).toBeNull();
  });
});

// Campaign Studio MED-05 (part) — filter by tag and kind, and saved filters.
// Red when: the tag is not sent to the list read; a kind shows another kind's files;
// choosing a tag shrinks the tag list to that tag; filters survive an org switch; a
// filtered-empty library reads as an empty library; a saved filter is not restored
// whole, is shared across organizations, replaces under a new name, or exceeds the cap;
// a malformed stored entry breaks the list; a saved collection that is gone is kept.
describe('MED-05 — tag, kind and saved filters', () => {
  const mk = (assetId: string, contentType: string, tags: string[]): MediaAsset => ({ assetId, orgId: 'org1', name: `${assetId}.bin`, contentType, sizeBytes: 10, tags, usageCount: 0, serveUrl: `/${assetId}`, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' });
  const LIB = [mk('a1', 'image/png', ['hero', 'spring']), mk('a2', 'IMAGE/JPEG', ['hero']), mk('a3', 'video/mp4', ['spring']), mk('a4', 'application/pdf', []), mk('a5', 'audio/mpeg', ['hero'])];
  const shownIds = (): string[] => LIB.map((a) => a.assetId).filter((id) => screen.queryAllByText(`${id}.bin`).length > 0);
  const select = (label: RegExp | string, value: string): void => { fireEvent.change(screen.getByRole('combobox', { name: label }), { target: { value } }); };
  beforeEach(() => { localStorage.clear(); });

  it('the rules: kinds, tag counts that do not shrink, and what counts as filtering', () => {
    expect(LIB.map(kindOf)).toEqual(['image', 'image', 'video', 'document', 'audio']);
    expect(ofKind(LIB, 'image').map((a) => a.assetId)).toEqual(['a1', 'a2']);
    expect(ofKind(LIB, 'document').map((a) => a.assetId)).toEqual(['a4']);
    expect(ofKind(LIB, 'all')).toHaveLength(5);
    const first = mergeTagCounts(new Map(), LIB);
    expect([...first]).toEqual([['hero', 3], ['spring', 2]]);
    // A narrower read (only the spring-tagged files) lowers nothing and loses no tag.
    const second = mergeTagCounts(first, [LIB[2]!]);
    expect([...second]).toEqual([['hero', 3], ['spring', 2]]);
    expect(tagChoices(second, '')).toEqual(['hero', 'spring']);
    expect(tagChoices(new Map([['b', 1], ['a', 1]]), 'gone')).toEqual(['gone', 'a', 'b']);
    // Most used first, even when that is not the alphabetical order.
    expect(tagChoices(new Map([['apple', 1], ['zebra', 5], ['mango', 5]]), '')).toEqual(['mango', 'zebra', 'apple']);
    expect([isFiltering({ q: ' ', tag: '', kind: 'all' }), isFiltering({ q: 'x', tag: '', kind: 'all' }), isFiltering({ q: '', tag: 't', kind: 'all' }), isFiltering({ q: '', tag: '', kind: 'video' })]).toEqual([false, true, true, true]);
  });

  it('saving: a name is needed, something must be filtered, the same name replaces, and the list is capped', () => {
    const f = { collection: 'all', q: ' logo ', tag: 'hero', kind: 'image' } as const;
    expect(withSavedFilter([], '  ', f, 'all')).toEqual({ ok: false, reason: 'name_missing' });
    expect(withSavedFilter([], 'x', { collection: 'all', q: '', tag: '', kind: 'all' }, 'all')).toEqual({ ok: false, reason: 'nothing_to_save' });
    // A collection alone is worth saving.
    expect(withSavedFilter([], 'x', { collection: 'c1', q: '', tag: '', kind: 'all' }, 'all')).toMatchObject({ ok: true });
    const one = withSavedFilter([], ' Heroes ', f, 'all');
    expect(one).toEqual({ ok: true, list: [{ name: 'Heroes', collection: 'all', q: 'logo', tag: 'hero', kind: 'image' }] });
    const list = one.ok ? one.list : [];
    const two = withSavedFilter(list, 'Videos', { ...f, kind: 'video' }, 'all');
    expect(two.ok && two.list.map((x) => x.name)).toEqual(['Videos', 'Heroes']);
    const replaced = withSavedFilter(two.ok ? two.list : [], 'Heroes', { ...f, tag: 'spring' }, 'all');
    expect(replaced.ok && replaced.list.map((x) => [x.name, x.tag])).toEqual([['Videos', 'hero'], ['Heroes', 'spring']]);
    const full: SavedFilter[] = Array.from({ length: MAX_SAVED_FILTERS }, (_, i) => ({ ...f, name: `f${i}` }));
    expect(withSavedFilter(full, 'one more', f, 'all')).toEqual({ ok: false, reason: 'full' });
    expect(withSavedFilter(full, 'f3', { ...f, q: 'new' }, 'all')).toMatchObject({ ok: true });
  });

  it('stored filters are per organization, and a malformed entry is dropped without breaking the rest', () => {
    const good: SavedFilter = { name: 'Heroes', collection: 'all', q: '', tag: 'hero', kind: 'image' };
    expect(writeSavedFilters('org1', [good])).toBe(true);
    expect(readSavedFilters('org1')).toEqual([good]);
    expect(readSavedFilters('org2')).toEqual([]);
    localStorage.setItem('openwop.media.savedFilters.v1:org2', JSON.stringify([good, { name: 'bad kind', collection: 'all', q: '', tag: '', kind: 'gif' }, { name: '', collection: 'all', q: '', tag: '', kind: 'all' }, 'text', null, { ...good, q: 7 }, { ...good, tag: 'dup' }]));
    expect(readSavedFilters('org2')).toEqual([good]);
    localStorage.setItem('openwop.media.savedFilters.v1:org2', '{not json');
    expect(readSavedFilters('org2')).toEqual([]);
    localStorage.setItem('openwop.media.savedFilters.v1:org2', '{"a":1}');
    expect(readSavedFilters('org2')).toEqual([]);
  });

  it('the page sends the tag to the list read, narrows by kind on screen, and names a filtered-empty result', async () => {
    listAssets.mockImplementation(async (_org, filter) => LIB.filter((a) => !filter?.tag || a.tags.includes(filter.tag)));
    await mount();
    await screen.findByText('a1.bin');
    expect(within(screen.getByRole('combobox', { name: 'Tag' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['Any tag', 'hero', 'spring']);
    select('Tag', 'spring');
    await waitFor(() => expect(listAssets).toHaveBeenLastCalledWith('org1', { tag: 'spring' }));
    await waitFor(() => expect(shownIds()).toEqual(['a1', 'a3']));
    // Choosing a tag did not shrink the list of tags to choose from.
    expect(within(screen.getByRole('combobox', { name: 'Tag' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['Any tag', 'hero', 'spring']);
    const reads = listAssets.mock.calls.length;
    select('Kind of file', 'video');
    expect(shownIds()).toEqual(['a3']);
    // Kind is decided on the rows already read: no new request.
    expect(listAssets.mock.calls.length).toBe(reads);
    select('Kind of file', 'document');
    expect(screen.getByText('No asset matches these filters.')).toBeTruthy();
    expect(screen.queryByText(/no assets/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(shownIds()).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']));
    expect(listAssets).toHaveBeenLastCalledWith('org1', {});
  });

  it('a saved filter restores search, tag and kind together, survives a reload, and can be removed', async () => {
    listAssets.mockImplementation(async (_org, filter) => LIB.filter((a) => !filter?.tag || a.tags.includes(filter.tag)));
    listCollections.mockResolvedValue([]);
    await mount();
    await screen.findByText('a1.bin');
    expect(screen.queryByRole('combobox', { name: 'Saved filters' })).toBeNull();
    select('Tag', 'hero');
    select('Kind of file', 'image');
    await waitFor(() => expect(shownIds()).toEqual(['a1', 'a2']));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name for this filter' }), { target: { value: 'Hero images' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save filter' }));
    expect(readSavedFilters('org1')).toEqual([{ name: 'Hero images', collection: '__all__', q: '', tag: 'hero', kind: 'image' }]);
    expect((screen.getByRole('combobox', { name: 'Saved filters' }) as HTMLSelectElement).value).toBe('Hero images');
    // Clear, then a fresh page: the saved filter is offered and brings all three back.
    cleanup();
    await mount();
    await waitFor(() => expect(shownIds()).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']));
    select('Saved filters', 'Hero images');
    await waitFor(() => expect(listAssets).toHaveBeenLastCalledWith('org1', { tag: 'hero' }));
    await waitFor(() => expect(shownIds()).toEqual(['a1', 'a2']));
    expect((screen.getByRole('combobox', { name: 'Kind of file' }) as HTMLSelectElement).value).toBe('image');
    fireEvent.click(screen.getByRole('button', { name: 'Remove “Hero images”' }));
    expect(readSavedFilters('org1')).toEqual([]);
    expect(screen.queryByRole('combobox', { name: 'Saved filters' })).toBeNull();
    // Removing the shortcut leaves the filters that are on.
    expect(shownIds()).toEqual(['a1', 'a2']);
  });

  it('another organization starts with no filter, no tags from the first, and its own saved filters', async () => {
    listOrgs.mockResolvedValue([{ orgId: 'org1', name: 'Org One' }, { orgId: 'org2', name: 'Org Two' }]);
    listAssets.mockImplementation(async (org, filter) => (org === 'org1' ? LIB.filter((a) => !filter?.tag || a.tags.includes(filter.tag)) : [mk('b1', 'image/png', ['other'])]));
    listCollections.mockImplementation(async (org) => (org === 'org1' ? [{ collectionId: 'c1', orgId: 'org1', name: 'Brand', createdAt: '2026-12-01T00:00:00Z' }] : []));
    writeSavedFilters('org1', [{ name: 'Mine', collection: 'gone-collection', q: '', tag: 'hero', kind: 'all' }, { name: 'Brand springs', collection: 'c1', q: '', tag: 'spring', kind: 'all' }]);
    await mount();
    await screen.findByText('a1.bin');
    // A saved filter brings its collection back with it.
    select('Saved filters', 'Brand springs');
    await waitFor(() => expect(listAssets).toHaveBeenLastCalledWith('org1', { collectionId: 'c1', tag: 'spring' }));
    // A saved collection that no longer exists falls back to every collection.
    select('Saved filters', 'Mine');
    await waitFor(() => expect(listAssets).toHaveBeenLastCalledWith('org1', { tag: 'hero' }));
    select('Kind of file', 'audio');
    select(/organization/i, 'org2');
    await screen.findByText('b1.bin');
    expect(listAssets).toHaveBeenLastCalledWith('org2', {});
    expect((screen.getByRole('combobox', { name: 'Kind of file' }) as HTMLSelectElement).value).toBe('all');
    expect(within(screen.getByRole('combobox', { name: 'Tag' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['Any tag', 'other']);
    expect(screen.queryByRole('combobox', { name: 'Saved filters' })).toBeNull();
  });
});

