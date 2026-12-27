import '@testing-library/jest-dom/vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { saveTabDeck } from '../tabDeckPersistence.js';
import type { UseChatSessionsResult } from '../../hooks/useChatSessions.js';
import type { ChatSessionHeader } from '../../../client/chatSessionsClient.js';
import type { BYOKActiveConfig } from '../../../byok/lib/useBYOKConfig.js';
import type { CompactDeckControls } from '../compactTabSwitcher.js';

/**
 * ADR 0140 P7 (+ G3, amend) + ADR 0896 IL2UX-2 — deep links (`?conversation=` opens or
 * focuses without duplicating; `?agent=` opens a NEW tab scoped to that agent, and the
 * scope follows a re-key; `?conversation=` + `?agent=` scopes THAT tab), the Alt-based
 * deck shortcuts, and opening a rail row as a tab. Breaks if a deep link is dropped,
 * a restore is lost, the scope lands on the wrong tab or is lost on re-key, or a
 * shortcut/row is unwired.
 */

// `rekeyOnMount` stands in for useSessionPersistence's mount-404 recovery: a
// deck-minted tab has no BE row, so its first history read 404s and the session
// re-keys to a fresh id. Off by default; the re-key test turns it on.
const rekey = vi.hoisted(() => ({ on: false, done: new Set<string>() }));
// ADR 0978 D4 — the deck resolves the active workspace before it restores.
vi.mock('../../../client/workspaceClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../client/workspaceClient.js')>()),
  listMyWorkspaces: async () => ({ workspaces: [], active: 'ws-test', personal: 'ws-test' }),
}));
vi.mock('../TabSession.js', async () => {
  const { useEffect } = await import('react');
  // ADR 1284 P2 (the compact-deck cases below): on a phone the deck hands the visible
  // session its switcher controls, which the real TabSession renders in its CompactChatBar.
  const { CompactChatBar } = await import('../../CompactChatBar.js');
  return {
    TabSession: ({ sessionId, scopeAgentId, onSessionIdChange, compactDeck }: { sessionId: string; scopeAgentId?: string; onSessionIdChange?: (oldId: string, newId: string) => void; compactDeck?: CompactDeckControls }) => {
      useEffect(() => {
        if (!rekey.on || rekey.done.has(sessionId) || sessionId.startsWith('rekeyed-')) return;
        rekey.done.add(sessionId);
        onSessionIdChange?.(sessionId, `rekeyed-${sessionId}`);
      }, [sessionId, onSessionIdChange]);
      return (
        <div data-testid="tabsession" data-sid={sessionId} data-scope={scopeAgentId ?? ''}>
          {compactDeck ? (
            <CompactChatBar
              title={`Agent of ${sessionId}`}
              menuItems={compactDeck.menuItems}
              leading={compactDeck.leading}
              switcher={{ label: `Switch tab (${compactDeck.tabCount})`, items: compactDeck.switcherItems }}
            />
          ) : null}
        </div>
      );
    },
  };
});
// messageCount > 0 — the rail hides empty conversations that aren't open as tabs.
const listed = (): ChatSessionHeader[] => [row({ sessionId: 'a', title: 'Alpha', messageCount: 2 }), row({ sessionId: 'b', title: 'Beta', messageCount: 5 })];
let sessionsState: Pick<UseChatSessionsResult, 'sessions' | 'isLoading' | 'error'> = { sessions: [], isLoading: false, error: null };
// Closing a deck-minted tab asks whether it is still empty (the reap check; the compact cases close one).
vi.mock('../../../client/chatSessionsClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../client/chatSessionsClient.js')>()),
  listChatSessionMessagesPage: async () => ({ messages: [], nextCursor: null }),
}));
vi.mock('../../hooks/useChatSessions.js', () => ({ useChatSessions: () => sessionsStub(sessionsState) }));
vi.mock('../../../auth/useAuth.js', () => ({ useAuth: () => ({ user: { uid: 'u1' } }) }));
vi.mock('../../conversations/useRunningConversations.js', () => ({ useRunningConversations: () => new Set<string>() }));
vi.mock('../../reviews/reviewClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../reviews/reviewClient.js')>()),
  listReviews: async () => [],
  getReview: async () => { throw new Error('not used in this test'); },
}));

import { TabChatDeck } from '../TabChatDeck.js';

// Typed stand-ins for the deck's server reads (X4/X3): every UseChatSessionsResult
// member, production-shaped rows, and the two other server reads the deck makes
// (the reviews inbox poll and the running-conversations poll) — never live (ADR 0661).
const row = (o: Partial<ChatSessionHeader> & { sessionId: string }): ChatSessionHeader => ({
  tenantId: 't1', title: 'New chat', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', messageCount: 1, ...o,
});
function sessionsStub(over: Partial<UseChatSessionsResult> = {}): UseChatSessionsResult {
  return {
    sessions: [], isLoading: false, error: null,
    refresh: vi.fn(async () => undefined),
    createSession: vi.fn(async () => row({ sessionId: 'created' })),
    openWith: vi.fn(async () => row({ sessionId: 'opened' })),
    createConversation: vi.fn(async () => row({ sessionId: 'conversation' })),
    openWorkspace: vi.fn(async () => null),
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    markRead: vi.fn(async () => undefined),
    attachBoard: vi.fn(async () => undefined),
    addParticipant: vi.fn(async () => undefined),
    removeParticipant: vi.fn(async () => undefined),
    ...over,
  };
}
const CONFIG: BYOKActiveConfig = { provider: 'demo', model: 'demo-model', credentialRef: 'managed:demo' };
// Conversation tabs carry data-sid; the persistent Conversations rail also renders a
// mode tablist (Conversations/Workflow/Reviews) whose tabs have none — filter them out.
const convTabs = () => screen.getAllByRole('tab').filter((el) => el.getAttribute('data-sid'));
const tabSids = () => convTabs().map((el) => el.getAttribute('data-sid'));

function renderDeck(initialEntry = '/') {
  return render(<MemoryRouter initialEntries={[initialEntry]}><TabChatDeck config={CONFIG} byokStored onReconfigureBYOK={vi.fn()} /></MemoryRouter>);
}

beforeEach(() => {
  localStorage.clear();
  sessionsState = { sessions: listed(), isLoading: false, error: null };
  rekey.on = false;
  rekey.done.clear();
});
afterEach(() => cleanup()); // unmount + tear down any open modal portal between tests

describe('TabChatDeck P7 — deep-link', () => {
  it('opens a tab for ?conversation=<id> (known conversation)', async () => {
    await act(async () => { renderDeck('/?conversation=b'); });
    expect(tabSids()).toContain('b');
  });

  // The no-duplicate half is a DOUBLE GUARD: useTabDeck's openTab focuses an open id
  // AND the reducer's openTab dedupes too (two files; the reducer copy is witnessed by
  // tabDeckModel.test.ts "open on an already-open id dedupes"). The restore half is
  // asserted exactly: the deck holds ONLY the restored 'b' (no bootstrap tab), so a
  // restore that silently failed would show two tabs (w114 probe w114g3-p7-restore).
  it('does NOT duplicate when the deep-linked conversation is already a restored tab', async () => {
    // ADR 0978 D4 — the current per-workspace subject (uid@workspace; ws-test is mocked).
    saveTabDeck({ tabs: [{ sessionId: 'b', pinned: false, lastActiveSeq: 1 }], activeSessionId: 'b', seq: 1 }, 'u1@ws-test');
    await act(async () => { renderDeck('/?conversation=b'); });
    expect(tabSids()).toEqual(['b']); // restored, focused, not duplicated
  });

  it('?agent=<id> opens a NEW tab scoped to that agent (ADR 0140 G3)', async () => {
    await act(async () => { renderDeck('/?agent=code-reviewer'); });
    const scoped = screen.getAllByTestId('tabsession').filter((el) => el.getAttribute('data-scope') === 'code-reviewer');
    expect(scoped).toHaveLength(1); // exactly one tab carries the agent scope
    const sid = scoped[0]!.getAttribute('data-sid');
    expect(sid).not.toBe('a'); // a NEW tab, not a listed conversation
    expect(sid).not.toBe('b');
    // …and it is the tab the user lands on.
    expect(convTabs().find((el) => el.getAttribute('data-sid') === sid)?.getAttribute('aria-selected')).toBe('true');
  });

  it('?agent=<id> keeps its scope when the new tab re-keys to the BE-minted session id', async () => {
    rekey.on = true;
    await act(async () => { renderDeck('/?agent=code-reviewer'); });
    const scoped = screen.getAllByTestId('tabsession').filter((el) => el.getAttribute('data-scope') === 'code-reviewer');
    expect(scoped).toHaveLength(1);
    expect(scoped[0]!.getAttribute('data-sid')).toMatch(/^rekeyed-/); // the scope followed the re-key
  });
});

describe('TabChatDeck — ?conversation= + ?agent= scopes THAT tab (ADR 0896 IL2UX-2)', () => {
  it('scopes the named conversation\'s tab to the agent and opens no new tab', async () => {
    await act(async () => { renderDeck('/?conversation=b&agent=chief-of-staff'); });
    const scoped = screen.getAllByTestId('tabsession').filter((el) => el.getAttribute('data-scope') === 'chief-of-staff');
    expect(scoped.map((el) => el.getAttribute('data-sid'))).toEqual(['b']);
    // Exactly the bootstrapped tab + 'b': no extra tab was minted for the agent
    // (`?conversation=b` alone yields the same two).
    const sids = tabSids();
    expect(sids).toHaveLength(2);
    expect(sids.filter((s) => s === 'b')).toHaveLength(1);
  });
});

describe('TabChatDeck P7 — keyboard shortcuts (Alt-based)', () => {
  it('Alt+N opens a new tab', async () => {
    await act(async () => { renderDeck(); });
    expect(tabSids()).toHaveLength(1); // the bootstrapped tab
    await act(async () => { fireEvent.keyDown(window, { altKey: true, code: 'KeyN' }); });
    expect(tabSids()).toHaveLength(2);
  });

  it('Alt+Digit focuses the Nth tab', async () => {
    await act(async () => { renderDeck(); });
    await act(async () => { fireEvent.keyDown(window, { altKey: true, code: 'KeyN' }); }); // 2 tabs now
    const sids = tabSids();
    expect(sids).toHaveLength(2);
    // Precondition: the NEW (second) tab is active, so landing on the first is a move.
    expect(convTabs().find((el) => el.getAttribute('aria-selected') === 'true')?.getAttribute('data-sid')).toBe(sids[1]);
    await act(async () => { fireEvent.keyDown(window, { altKey: true, code: 'Digit1' }); });
    const active = convTabs().find((el) => el.getAttribute('aria-selected') === 'true');
    expect(active?.getAttribute('data-sid')).toBe(sids[0]);
  });
});

describe('TabChatDeck — persistent Conversations rail (ADR 0140 amend)', () => {
  it('opens on the Conversations panel by default; selecting a row opens it as a tab', async () => {
    await act(async () => { renderDeck(); });
    // The Conversations list is visible by default (non-mobile) — no launcher click.
    // The row's open action is a real <button> whose name is the title exactly
    // ("Rename Beta"/"Delete Beta" are the sibling row controls).
    const betaRow = screen.getByRole('button', { name: /Beta/ });
    await act(async () => { fireEvent.click(betaRow); });
    expect(tabSids()).toContain('b');
  });
});

/**
 * ADR 1267 CHAT-7 amendment (2026-12-23) — 840–1199px: the rail overlays the thread
 * instead of docking (at 840 the docked 320px rail left the thread ~250px), starts
 * closed, and steps aside once a conversation is picked. 1200 and up keeps it docked
 * and open. Breaks if the rail docks or opens by default under 1200, or stays over
 * the thread after a pick. Sabotage: `overlay={false}` on the deck's LeftRail.
 */
describe('TabChatDeck — the rail overlays the thread under 1200 (CHAT-7 amendment)', () => {
  function setExpanded(): void {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true, writable: true,
      value: (query: string) => ({ matches: query === '(max-width: 1199px)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined }),
    });
  }
  afterEach(() => { Reflect.deleteProperty(window, 'matchMedia'); });
  const rail = (): HTMLElement | null => document.querySelector<HTMLElement>('aside.leftrail-aside');

  it('starts closed, opens as an overlay, and closes after a pick', async () => {
    setExpanded();
    await act(async () => { renderDeck(); });
    expect(rail()).toBeNull();
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /chat tools/i })[0]!); });
    expect(rail()).toHaveClass('leftrail-aside--overlay');
    expect(rail()).not.toHaveClass('leftrail-aside--mobile');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Beta/ })); });
    expect(tabSids()).toContain('b');
    expect(rail()).toBeNull();
  });

  it('known positive: at 1200 and up the rail is docked and open', async () => {
    await act(async () => { renderDeck(); });
    expect(rail()).not.toBeNull();
    expect(rail()).not.toHaveClass('leftrail-aside--overlay');
  });
});

// Folded from TabChatDeck.compactTabs.test.tsx (test-file cap). Its own sessions
// stub had no rows, so the rail starts empty here too.
describe('TabChatDeck on a phone (ADR 1284 P2)', () => {
  function setWindow(compact: boolean): void {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true, writable: true,
      value: (query: string) => ({ matches: compact && query === '(max-width: 599px)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined }),
    });
  }

  async function mount(): Promise<void> {
    await act(async () => { render(<MemoryRouter><TabChatDeck config={CONFIG} byokStored onReconfigureBYOK={vi.fn()} /></MemoryRouter>); });
  }
  /** The visible tab's id (inactive panels are display:none, so not in the a11y tree). */
  const visibleSid = (): string | null => screen.getAllByTestId('tabsession')
    .find((el) => el.closest<HTMLElement>('[id^="tabpanel-"]')?.style.display !== 'none')?.getAttribute('data-sid') ?? null;
  const switcher = (): HTMLElement => screen.getByRole('button', { name: /^Switch tab/ });
  async function openSwitcher(): Promise<void> { await act(async () => { fireEvent.click(switcher()); }); }
  async function select(name: string | RegExp): Promise<void> {
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name })); });
  }

  beforeEach(() => { sessionsState = { sessions: [], isLoading: false, error: null }; });
  afterEach(() => { Reflect.deleteProperty(window, 'matchMedia'); });

  describe('cases', () => {
    it('hides the tab strip and leads the bar with the rail toggle', async () => {
      setWindow(true);
      await mount();
      expect(screen.queryByRole('tablist', { name: 'Open chat tabs' })).toBeNull();
      expect(document.querySelector('[id^="tabpanel-"][role="tabpanel"]')).toBeNull();
      expect(screen.getByRole('button', { name: /chat tools/i })).toHaveAttribute('aria-pressed');
      expect(switcher()).toHaveAttribute('aria-haspopup', 'menu');
      expect(switcher()).toHaveAttribute('aria-expanded', 'false');
    });

    it('lists the open tabs with the current one checked, and switches tab on select', async () => {
      setWindow(true);
      await mount();
      const first = visibleSid();
      await openSwitcher();
      await select('New chat');
      const second = visibleSid();
      expect(second).not.toBe(first);

      await openSwitcher();
      expect(switcher()).toHaveAttribute('aria-expanded', 'true');
      const tabs = screen.getAllByRole('menuitemradio');
      expect(tabs).toHaveLength(2);
      expect(tabs.map((el) => el.getAttribute('aria-checked'))).toEqual(['false', 'true']);

      await act(async () => { fireEvent.click(tabs[0]!); });
      expect(visibleSid()).toBe(first);
    });

    it('moves with the arrow keys; Escape closes and returns focus to the title', async () => {
      setWindow(true);
      await mount();
      await openSwitcher();
      await select('New chat');
      const trigger = switcher();
      trigger.focus();
      await act(async () => { fireEvent.keyDown(trigger, { key: 'ArrowDown' }); });
      const [tabA, tabB] = screen.getAllByRole('menuitemradio');
      expect(document.activeElement).toBe(tabA);
      await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' }); });
      expect(document.activeElement).toBe(tabB);
      await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(switcher());
    });

    it('keeps the strip’s tab actions reachable: move down and close the current tab', async () => {
      setWindow(true);
      await mount();
      const first = visibleSid()!;
      await openSwitcher();
      await select('New chat');
      const second = visibleSid()!;

      // Current tab is the last one: Move down is disabled, Move up moves it first.
      await openSwitcher();
      expect(screen.getByRole('menuitem', { name: 'Move this tab down' })).toBeDisabled();
      await select('Move this tab up');
      await openSwitcher();
      expect(screen.getAllByRole('menuitemradio').map((el) => el.getAttribute('aria-checked'))).toEqual(['true', 'false']);

      await select(/^Close /);
      expect(screen.getAllByTestId('tabsession').map((el) => el.getAttribute('data-sid'))).toEqual([first]);
      expect(second).not.toBe(first);
    });

    it('keeps the wide deck unchanged: the strip, tabpanels, no switcher', async () => {
      setWindow(false);
      await mount();
      expect(screen.getByRole('tablist', { name: 'Open chat tabs' })).toBeInTheDocument();
      expect(document.querySelector('[id^="tabpanel-"][role="tabpanel"]')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Switch tab/ })).toBeNull();
    });
  });
});
