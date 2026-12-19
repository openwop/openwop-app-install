/**
 * ADR 1107 D1 / P2 (ADR 1236 PR 6, #5788 §3) — the shell's organization.
 *
 * The P2 row asks for three things of the hook, all asserted here through the
 * real `useOrgSelection` and the real `ui/shellOrg` store, rendered inside an
 * `.app-shell` element as the app renders pages:
 *   1. a choice on page A is page B's initial (and survives a reload, per
 *      workspace and per person, never across them);
 *   2. a stale stored id falls back to the first org;
 *   3. a failed org read keeps the `orgsFailed` state, so `OrgSelectionState`
 *      still renders failed above everything (the stored id must not turn a
 *      failure into a selected org).
 * Plus the seam: `useShellOrg()` returns `{ orgId, setOrgId }` and a choice made
 * through it is the next hook page's initial; a confirmed deep link wins over
 * the shell and seeds it; the store is inert outside the app shell and looks up
 * its workspace only when a consumer mounts inside it; another person never
 * inherits a choice.
 *
 * SABOTAGE that turns each red (case 1 witnessed by hand, 2026-12-09; the
 * others are predictions, not yet run):
 *  - case 1: drop `pref && o.some(...) ? pref :` in `useOrgSelection`'s `.then`
 *    (page B renders the first org, `o1`, before the late-follow effect moves
 *    it to `o2`). Its first witness, 2026-12-09, stayed GREEN: case 1 then
 *    asserted only the end state, which the late-follow effect also reaches.
 *    The `history.b` assertion was added for that reason;
 *  - case 2: take `pref` without the `o.some` membership check (B selects `gone`);
 *  - case 3: seed `useState(initialOrgId || shellOrgId)` instead of preferring
 *    through the read (a failed read then reports `orgId: 'o2'`);
 *  - case 4: drop `if (scope) writeRaw(...)` in `setShellOrgId`;
 *  - case 5: let `preferred` ignore `initialOrgId` (the deep link loses);
 *  - case 6: drop the late-follow effect (the scope resolves after the read
 *    and the page stays on `o1`);
 *  - case 8: drop `!shellMounted()` from `demand()` (a page outside the shell
 *    makes the workspace request), or call `resolveScope()` at module load;
 *  - case 9: drop `applyScope(null)` from the subject listener (uid-2 sees
 *    uid-1's choice until the lookup lands).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { useOrgSelection, type OrgSelection } from '../useOrgSelection.js';
import { OrgSelectionState } from '../OrgSelectionState.js';
import { useShellOrg, __resetShellOrgForTest, __setShellOrgScopeForTest } from '../shellOrg.js';
import { STORAGE_PREFIXES } from '../../platform/storage.js';

interface Org { orgId: string; name: string }
const A: Org = { orgId: 'o1', name: 'Acme' };
const B: Org = { orgId: 'o2', name: 'Beta' };
const C: Org = { orgId: 'o3', name: 'Gamma' };
const SCOPE = 'ws:team:uid-1';
const KEY = (scope: string) => `${STORAGE_PREFIXES.shellOrg.prefix}${scope}`;

type Sel = OrgSelection<Org>;
const seen: Record<string, Sel> = {};
/** The last selection the named page rendered; throws when it never rendered. */
function rendered(name: string): Sel {
  const got = seen[name];
  if (!got) throw new Error(`page ${name} never rendered`);
  return got;
}
/** Every `orgId` each page rendered, so a case can assert what a page NEVER showed. */
const history: Record<string, string[]> = {};

/** The app renders every page inside this element; the store is inert outside it. */
function Shell({ children }: { children: ReactNode }): JSX.Element {
  return <div className="app-shell">{children}</div>;
}

function Page({ name, list, initial = '' }: { name: string; list: () => Promise<Org[]>; initial?: string }): JSX.Element {
  const sel = useOrgSelection<Org>(list, true, initial);
  seen[name] = sel;
  (history[name] ??= []).push(sel.orgId);
  return <span data-testid={name}>{sel.orgId}</span>;
}

function Nav({ children }: { children: (page: string, go: (p: string) => void) => ReactNode }): JSX.Element {
  const [page, setPage] = useState('a');
  return <>{children(page, setPage)}</>;
}

beforeEach(() => {
  localStorage.clear();
  __resetShellOrgForTest();
  for (const k of Object.keys(seen)) delete seen[k];
  for (const k of Object.keys(history)) delete history[k];
});

describe('ADR 1107 P2 — the shell holds the selected organization', () => {
  it('1. a choice on page A is page B\'s initial, persisted per workspace and person', async () => {
    __setShellOrgScopeForTest(SCOPE);
    const list = vi.fn(() => Promise.resolve([A, B, C]));
    let go: (p: string) => void = () => {};
    const tree = (
      <Shell>
        <Nav>{(page, setPage) => { go = setPage; return page === 'a' ? <Page key="a" name="a" list={list} /> : <Page key="b" name="b" list={list} />; }}</Nav>
      </Shell>
    );
    const { unmount } = render(tree);
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('o1'));
    act(() => rendered('a').setOrgId('o2'));
    act(() => go('b')); // page A unmounts, page B mounts fresh (distinct keys)
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('b').textContent).toBe('o2'));
    // B lands on o2 DIRECTLY. Passing through the first org would fire B's
    // dependent load for an org the person did not choose; the late-follow
    // effect alone would still END on o2, so the end state cannot see this.
    expect(history.b, `page B rendered ${JSON.stringify(history.b)}`).not.toContain('o1');
    expect(localStorage.getItem(KEY(SCOPE))).toBe('o2');
    unmount();

    // A reload (a fresh store, same workspace and person) starts on o2.
    __resetShellOrgForTest();
    __setShellOrgScopeForTest(SCOPE);
    render(tree);
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('o2'));
  });

  it('1b. another workspace or person never inherits the choice', async () => {
    localStorage.setItem(KEY(SCOPE), 'o2');
    __setShellOrgScopeForTest('ws:other:uid-1');
    const list = vi.fn(() => Promise.resolve([A, B]));
    render(<Shell><Page name="a" list={list} /></Shell>);
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('o1'));
  });

  it('2. a stale stored id falls back to the first org', async () => {
    localStorage.setItem(KEY(SCOPE), 'gone');
    __setShellOrgScopeForTest(SCOPE);
    const list = vi.fn(() => Promise.resolve([A, B]));
    render(<Shell><Page name="a" list={list} /></Shell>);
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('o1'));
    expect(rendered('a').orgsFailed).toBe(false);
  });

  it('3. a failed org read keeps orgsFailed: no selected org, and the failed card wins', async () => {
    localStorage.setItem(KEY(SCOPE), 'o2');
    __setShellOrgScopeForTest(SCOPE);
    const list = vi.fn(() => Promise.reject(new Error('503')));
    function Failing(): JSX.Element {
      const sel = useOrgSelection<Org>(list);
      seen.f = sel;
      return (
        <OrgSelectionState orgs={sel.orgs} orgsFailed={sel.orgsFailed} retry={sel.retry} emptyBody="Forms belong to an organization">
          <span data-testid="content">content for {sel.orgId}</span>
        </OrgSelectionState>
      );
    }
    render(<Shell><Failing /></Shell>);
    await waitFor(() => expect(rendered('f').orgsFailed).toBe(true));
    expect(rendered('f').orgs).toBeNull();
    expect(rendered('f').orgId).toBe('');
    expect(screen.queryByTestId('content')).toBeNull();
    expect(screen.getByRole('button')).toBeTruthy(); // the retry control of the failed card
    expect(localStorage.getItem(KEY(SCOPE))).toBe('o2'); // a failure does not rewrite the choice
  });

  it('4. useShellOrg() returns { orgId, setOrgId }, and its choice is the next page\'s initial', async () => {
    __setShellOrgScopeForTest(SCOPE);
    let shell: ReturnType<typeof useShellOrg> = { orgId: '', setOrgId: () => {} };
    function AdopterPage(): JSX.Element { shell = useShellOrg(); return <span data-testid="adopter">{shell.orgId}</span>; }
    const list = vi.fn(() => Promise.resolve([A, B, C]));
    let go: (p: string) => void = () => {};
    render(
      <Shell>
        <Nav>{(page, setPage) => { go = setPage; return page === 'a' ? <AdopterPage /> : <Page name="b" list={list} />; }}</Nav>
      </Shell>,
    );
    expect(Object.keys(shell).sort()).toEqual(['orgId', 'setOrgId']);
    act(() => shell.setOrgId('o3'));
    expect(screen.getByTestId('adopter').textContent).toBe('o3');
    expect(localStorage.getItem(KEY(SCOPE))).toBe('o3');
    act(() => go('b'));
    await waitFor(() => expect(screen.getByTestId('b').textContent).toBe('o3'));
  });

  it('5. a confirmed deep link wins over the shell and seeds it', async () => {
    localStorage.setItem(KEY(SCOPE), 'o2');
    __setShellOrgScopeForTest(SCOPE);
    const list = vi.fn(() => Promise.resolve([A, B, C]));
    render(<Shell><Page name="a" list={list} initial="o3" /></Shell>);
    await waitFor(() => expect(localStorage.getItem(KEY(SCOPE))).toBe('o3'));
    expect(screen.getByTestId('a').textContent).toBe('o3');
  });

  it('6. a scope that resolves after the read moves an unchosen page to the stored org', async () => {
    localStorage.setItem(KEY(SCOPE), 'o2');
    __setShellOrgScopeForTest(null);
    const list = vi.fn(() => Promise.resolve([A, B]));
    render(<Shell><Page name="a" list={list} /></Shell>);
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('o1'));
    act(() => __setShellOrgScopeForTest(SCOPE));
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('o2'));
  });

  it('7. a page\'s own choice is never overridden by a later shell value', async () => {
    __setShellOrgScopeForTest(SCOPE);
    const list = vi.fn(() => Promise.resolve([A, B, C]));
    let shell: ReturnType<typeof useShellOrg> = { orgId: '', setOrgId: () => {} };
    function Both(): JSX.Element { shell = useShellOrg(); return <Page name="a" list={list} />; }
    render(<Shell><Both /></Shell>);
    await waitFor(() => expect(screen.getByTestId('a').textContent).toBe('o1'));
    act(() => rendered('a').setOrgId('o2'));
    act(() => shell.setOrgId('o3'));
    expect(screen.getByTestId('a').textContent).toBe('o2');
  });

  describe('identity and laziness (fresh modules, the real lookup path)', () => {
    async function freshStore(tenant: string | null) {
      vi.resetModules();
      const ensure = vi.fn(() => Promise.resolve(tenant));
      vi.doMock('../../client/v2Wire.js', () => ({ ensureWireTenant: ensure }));
      const storage = await import('../../platform/storage.js');
      const store = await import('../shellOrg.js');
      vi.doUnmock('../../client/v2Wire.js');
      return { ensure, storage, store };
    }

    it('8. inert outside the app shell; inside it, the workspace is looked up once, on first use', async () => {
      const { ensure, storage, store } = await freshStore('ws:team');
      storage.setStorageSubject('uid-1');
      function Consumer({ id }: { id: string }): JSX.Element {
        const s = store.useShellOrg();
        return <button type="button" data-testid={id} onClick={() => s.setOrgId('o9')}>{s.orgId || 'none'}</button>;
      }
      // A page rendered on its own (every existing page test): no request, no choice kept.
      const alone = render(<Consumer id="alone" />);
      await act(async () => { await Promise.resolve(); });
      act(() => screen.getByTestId('alone').click());
      expect(ensure).not.toHaveBeenCalled();
      expect(screen.getByTestId('alone').textContent).toBe('none');
      alone.unmount();

      render(<Shell><Consumer id="c1" /><Consumer id="c2" /></Shell>);
      await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
      act(() => screen.getByTestId('c1').click());
      await waitFor(() => expect(localStorage.getItem(KEY('ws:team:uid-1'))).toBe('o9'));
      expect(screen.getByTestId('c2').textContent).toBe('o9');
    });

    it('9. a different person never sees the previous person\'s choice', async () => {
      localStorage.setItem(KEY('ws:team:uid-1'), 'o2');
      const { storage, store } = await freshStore('ws:team');
      storage.setStorageSubject('uid-1');
      function Consumer(): JSX.Element { const s = store.useShellOrg(); return <span data-testid="c">{s.orgId || 'none'}</span>; }
      render(<Shell><Consumer /></Shell>);
      await waitFor(() => expect(screen.getByTestId('c').textContent).toBe('o2'));
      act(() => storage.setStorageSubject('uid-2'));
      expect(screen.getByTestId('c').textContent).toBe('none');
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(screen.getByTestId('c').textContent).toBe('none'); // uid-2 has nothing stored
    });
  });
});
