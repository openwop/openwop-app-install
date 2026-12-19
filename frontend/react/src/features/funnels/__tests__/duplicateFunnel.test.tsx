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
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { JSX } from 'react';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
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
}));
vi.mock('../funnelsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
vi.mock('../FunnelArchitectPanel.js', () => ({ FunnelArchitectPocket: () => <div data-testid="architect-pocket" /> }));

const { FunnelsPage } = await import('../FunnelsPage.js');
const { FunnelsError } = await import('../funnelsClient.js');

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
