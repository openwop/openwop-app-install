/**
 * Campaign Studio PAG-12 — the checklist's own page list: unfiltered, read only while
 * the checklist is open, and no answer while loading, after a failure, or for another
 * workspace.
 *
 * Sabotage-witnessed: passing a filter to the read turns the first case red. Dropping
 * the `orgId` comparison on return does NOT turn anything red: the effect already
 * clears the list when the workspace changes, so that comparison is a second guard.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, cleanup, waitFor } from '@testing-library/react';
import type * as CC from '../cmsClient.js';
import type { Page } from '../cmsClient.js';

const api = vi.hoisted(() => ({ listPages: vi.fn<typeof CC.listPages>() }));
vi.mock('../cmsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
const red = vi.hoisted(() => ({ listRedirects: vi.fn() }));
vi.mock('../redirectClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...red }));
const { useRedirectsForChecks, useSitePagesForChecks } = await import('../useSitePagesForChecks.js');

const pg = (slug: string): Page => ({ pageId: slug, title: slug, slug, status: 'draft', version: 1, updatedAt: '2026-10-05T00:00:00Z', sections: [] });

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

describe('PAG-12 — the checklist\'s page list', () => {
  it('reads nothing until the checklist is open, then every page with no filter', async () => {
    api.listPages.mockResolvedValue([pg('a'), pg('b')]);
    const { result, rerender } = renderHook(({ active }) => useSitePagesForChecks('o1', active), { initialProps: { active: false } });
    expect(result.current).toBeUndefined();
    expect(api.listPages).not.toHaveBeenCalled();
    rerender({ active: true });
    expect(result.current, 'no claim while loading').toBeUndefined();
    await waitFor(() => expect(result.current?.map((p) => p.slug)).toEqual(['a', 'b']));
    expect(api.listPages.mock.calls).toEqual([['o1']]);
  });

  // Sabotage: answer [] after a failed read → red: `/contact` would be called empty although it is redirected.
  it('the redirected addresses: only those that work, no answer where the app answers or after a failed read', async () => {
    const redirects = [{ kind: 'path', fromPath: '/contact' }, { kind: 'path', fromPath: '/soon', problem: 'target_not_live' }, { kind: 'path', fromPath: '/now', problem: 'page_here' }, { kind: 'slug', fromSlug: 'x' }];
    red.listRedirects.mockResolvedValueOnce({ redirects, site: { hosts: [], own: [] } }).mockResolvedValueOnce({ redirects, site: { hosts: [], own: [], withApp: true } }).mockRejectedValue(new Error('503'));
    const { result, rerender } = renderHook(({ orgId }) => useRedirectsForChecks(orgId, true), { initialProps: { orgId: 'o1' } });
    await waitFor(() => expect(result.current).toEqual(['/contact', '/now']));
    for (const [n, orgId] of [[2, 'the-app'], [3, 'o3']] as const) {
      rerender({ orgId });
      await waitFor(() => expect(red.listRedirects).toHaveBeenCalledTimes(n));
      await act(async () => { await Promise.resolve(); });
      expect(result.current, orgId).toBeUndefined();
    }
  });

  it('a failed read is no answer, not an empty workspace', async () => {
    api.listPages.mockRejectedValue(new Error('503'));
    const { result } = renderHook(() => useSitePagesForChecks('o1', true));
    await waitFor(() => expect(api.listPages).toHaveBeenCalled());
    await Promise.resolve();
    expect(result.current).toBeUndefined();
  });

  it('one workspace\'s pages are never returned for another, and each opening reads again', async () => {
    api.listPages.mockImplementation(async (orgId) => [pg(`${orgId}-page`)]);
    const { result, rerender } = renderHook(({ orgId, active }) => useSitePagesForChecks(orgId, active), { initialProps: { orgId: 'o1', active: true } });
    await waitFor(() => expect(result.current?.[0]?.slug).toBe('o1-page'));
    let release: (v: Page[]) => void = () => undefined;
    api.listPages.mockImplementationOnce(() => new Promise<Page[]>((r) => { release = r; }));
    rerender({ orgId: 'o2', active: true });
    expect(result.current, 'o1\'s pages are not o2\'s').toBeUndefined();
    release([pg('o2-page')]);
    await waitFor(() => expect(result.current?.[0]?.slug).toBe('o2-page'));
    rerender({ orgId: 'o2', active: false });
    expect(result.current).toBeUndefined();
    rerender({ orgId: 'o2', active: true });
    await waitFor(() => expect(result.current?.[0]?.slug).toBe('o2-page'));
    expect(api.listPages).toHaveBeenCalledTimes(3);
  });
});
