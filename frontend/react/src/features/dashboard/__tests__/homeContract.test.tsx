/**
 * Root-route contracts (ADR 0487 — '/' is the public marketing home; the
 * Dashboard owns '/dashboard'):
 *  - the legacy chat deep links ('/?conversation=' / '?agent=' / '?new=')
 *    REDIRECT to /chat with the query intact (stored notification actionUrls
 *    must keep working — load-bearing);
 *  - a bare '/' reaching the app shell (a signed-in visitor) REDIRECTS to
 *    '/dashboard' (an anonymous visitor never reaches it — App.tsx shows the
 *    public home);
 *  - the todos tile classifies an auth-gated 401 as the quiet sign-in state,
 *    never the error state (the dashboard must not open broken for anons).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { RootRedirect } from '../routes.js';
import { lazy, Suspense } from 'react';
import { adopterHomeProblems, loadHome, withTileDefaults, type AdopterHome } from '../adopterHome.js';
import { ALL_DASHBOARD_TILES } from '../allTiles.js';
import { resolveTiles } from '../resolveTiles.js';

const listAssignedToMe = vi.fn<typeof import('../../../kanban/kanbanClient.js')['listAssignedToMe']>();
vi.mock('../../../kanban/kanbanClient.js', () => ({ listAssignedToMe: () => listAssignedToMe() }));

import TodosTile from '../tiles/TodosTile.js';

function LocationProbe(): JSX.Element {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname + loc.search}</div>;
}

const renderAt = (url: string) => render(
  <MemoryRouter initialEntries={[url]}>
    <Routes>
      <Route path="/" element={<RootRedirect />} />
      <Route path="/chat" element={<LocationProbe />} />
      <Route path="/dashboard" element={<LocationProbe />} />
    </Routes>
  </MemoryRouter>,
);

describe('root route contract (ADR 0487)', () => {
  it.each([
    ['/?conversation=abc123', '/chat?conversation=abc123'],
    ['/?agent=iris', '/chat?agent=iris'],
    ['/?new=1', '/chat?new=1'],
  ])('legacy %s redirects to %s (query intact)', async (from, to) => {
    const { getByTestId } = renderAt(from);
    await waitFor(() => expect(getByTestId('loc').textContent).toBe(to));
  });

  it('a bare "/" (signed-in in the app shell) redirects to /dashboard', async () => {
    const { getByTestId } = renderAt('/?utm_source=news'); // unrelated params → still the dashboard
    await waitFor(() => expect(getByTestId('loc').textContent).toBe('/dashboard'));
  });
});

describe('todos auth-gated state', () => {
  it('a 401 renders the sign-in hint, not the error state', async () => {
    // The client's real message shape (kanbanClient.listAssignedToMe).
    listAssignedToMe.mockRejectedValue(new Error('listAssignedToMe returned 401'));
    const { findByText, queryByText } = render(<MemoryRouter><TodosTile compact /></MemoryRouter>);
    expect(await findByText(/sign in to see tasks/i)).toBeTruthy();
    expect(queryByText(/could not load/i)).toBeNull();
  });

  it('a non-auth failure still renders the error state', async () => {
    listAssignedToMe.mockRejectedValue(new Error('listAssignedToMe returned 500'));
    const { findByText, queryByText } = render(<MemoryRouter><TodosTile compact /></MemoryRouter>);
    // The ERROR copy after the read settles — a failed read shown as the empty
    // state ("No tasks assigned to you.") also has no "sign in" (w50g1-hc-500).
    expect(await findByText(/could not load/i)).toBeTruthy();
    expect(queryByText(/no tasks assigned/i)).toBeNull();
    expect(queryByText(/sign in/i)).toBeNull();
  });
});

// ADR 1107 D2 — red when: the loader ignores `element` or returns a `lazy()` unwrapped,
// stops handing `tiles` to the stock page, or the defaults beat a saved layout.
describe('an adopter home (src/adopter/home.ts)', () => {
  const Stock = ({ tileDefaults }: { tileDefaults?: unknown }): JSX.Element => <p>stock {JSON.stringify(tileDefaults ?? null)}</p>;
  const stock = vi.fn(async () => ({ DashboardPage: Stock }));
  const at = (ADOPTER_HOME?: AdopterHome) => ({ '/src/adopter/home.ts': async () => (ADOPTER_HOME ? { ADOPTER_HOME } : {}) });
  const show = (files: Parameters<typeof loadHome>[1]) => {
    const Home = lazy(() => loadHome(stock, files));
    return render(<Suspense fallback={null}><Home /></Suspense>);
  };

  it('no file, or a file with no home, draws the stock dashboard itself', async () => {
    expect((await loadHome(stock, {})).default).toBe(Stock);
    expect((await loadHome(stock, at())).default).toBe(Stock);
  });

  it('draws the adopter\'s element, a lazy() one too, and never loads the stock page', async () => {
    stock.mockClear();
    const element = lazy(async () => ({ default: () => <p>Studio home</p> }));
    expect(await show(at({ element })).findByText('Studio home')).toBeTruthy();
    expect(stock).not.toHaveBeenCalled();
  });

  it('hands tiles to the stock dashboard', async () => {
    expect(await show(at({ tiles: { todos: { order: 1 } } })).findByText('stock {"todos":{"order":1}}')).toBeTruthy();
  });

  it('tiles change what a person starts with; a saved layout wins; the rest is untouched', () => {
    const [a, b] = ALL_DASHBOARD_TILES as [typeof ALL_DASHBOARD_TILES[number], typeof ALL_DASHBOARD_TILES[number]];
    const registry = withTileDefaults(ALL_DASHBOARD_TILES, { [a.id]: { enabled: !a.defaultEnabled, order: 9999, size: a.defaultSize === 'half' ? 'full' : 'half' } });
    const pick = (saved: Parameters<typeof resolveTiles>[0]['saved'], id: string) => {
      const r = resolveTiles({ registry, saved, toggleEnabled: () => true, isAdmin: true }).find((x) => x.def.id === id)!;
      return { order: r.order, size: r.size, enabled: r.enabled };
    };
    expect(pick(null, a.id)).toEqual({ order: 9999, size: a.defaultSize === 'half' ? 'full' : 'half', enabled: !a.defaultEnabled });
    expect(pick(null, b.id)).toEqual({ order: b.defaultOrder, size: b.defaultSize, enabled: b.defaultEnabled });
    const saved = { id: a.id, order: 3, size: a.defaultSize, enabled: a.defaultEnabled };
    expect(pick([saved], a.id)).toEqual({ order: 3, size: a.defaultSize, enabled: a.defaultEnabled });
    expect(withTileDefaults(ALL_DASHBOARD_TILES, undefined)).toBe(ALL_DASHBOARD_TILES);
  });

  it('adopterHomeProblems names every mistake', () => {
    const fixed = ALL_DASHBOARD_TILES.find((t) => !t.resizable)!;
    const bad = { extra: 1, element: () => null, tiles: { 'no-such-tile': {}, todos: { colour: 'red' }, [fixed.id]: { size: fixed.defaultSize === 'half' ? 'full' : 'half' } } } as unknown as AdopterHome;
    expect(adopterHomeProblems(bad, ALL_DASHBOARD_TILES)).toEqual([
      'unknown field extra', 'tiles is not read when there is an element', 'tiles: no dashboard tile "no-such-tile"',
      'tiles.todos: unknown field colour', `tiles.${fixed.id}: this tile has one size`,
    ]);
    expect(adopterHomeProblems({ tiles: { todos: { enabled: true, order: 1 } } }, ALL_DASHBOARD_TILES)).toEqual([]);
  });
});
