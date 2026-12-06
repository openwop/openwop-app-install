/**
 * ADR 1213 D5 (ADR 1040 D5) — AgentChatPage composes the existing chat parts for
 * ONE agent.
 *
 * Claims:
 *  1. The list is that agent's: `useChatSessions` is called with `agentId`, and
 *     the panel gets the agent, `persist` and `hideContinueInFullChat`.
 *  2. Picking a row opens it in the panel (`conversationId`); "New" starts a
 *     fresh conversation even when the panel already holds a fresh one.
 *  3. A first send creates a row the list lacks: the page re-reads the list.
 *  4. Deleting the open conversation starts a fresh one.
 *  5. Signed out / no provider: the panel's gate fills the page, and neither the
 *     list nor the rail renders.
 *  6. The slots render: title, eyebrow, notice, left footer, right rail with its
 *     accessible name. No Workspace button (the rail's `onOpenWorkspace` is
 *     omitted).
 *
 * Sabotage that turns it red: drop `agentId` from the hook call (1); key the
 * panel on nothing (2: New would not remount); skip the refresh on an unknown
 * id (3); forget the gate branch (5).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const byok = vi.hoisted(() => ({ value: { config: { provider: 'x' } as unknown, isValid: true, status: 'ready' as string } }));
vi.mock('../../byok/lib/useBYOKConfig.js', () => ({ useBYOKConfig: () => byok.value }));

const hook = vi.hoisted(() => ({
  calls: [] as unknown[],
  sessions: [{ sessionId: 's1', title: 'First thread' }, { sessionId: 's2', title: 'Second thread' }] as { sessionId: string; title: string }[],
  refresh: vi.fn(() => Promise.resolve()),
  remove: vi.fn((_id: string) => Promise.resolve()),
  rename: vi.fn(() => Promise.resolve()),
}));
vi.mock('../hooks/useChatSessions.js', () => ({
  useChatSessions: (opts: unknown) => {
    hook.calls.push(opts);
    return { sessions: hook.sessions, isLoading: false, error: null, refresh: hook.refresh, remove: hook.remove, rename: hook.rename };
  },
}));

const panel = vi.hoisted(() => ({ mounts: 0, last: {} as Record<string, unknown> }));
vi.mock('../EmbeddedChatPanel.js', async () => {
  const React = await import('react');
  return {
    EmbeddedChatPanel: (props: Record<string, unknown>) => {
      panel.last = props;
      React.useEffect(() => { panel.mounts += 1; }, []);
      return <div data-testid="panel">{String(props.conversationId ?? 'fresh')}</div>;
    },
  };
});

vi.mock('../conversations/ConversationsRail.js', () => ({
  ConversationsRail: (p: { conversations: { sessionId: string; title: string }[]; onSelect: (id: string) => void; onNewChat: () => void; onDelete: (id: string) => Promise<void>; onOpenWorkspace?: unknown }) => (
    <nav aria-label="Conversations list">
      {p.conversations.map((c) => (
        <span key={c.sessionId}>
          <button type="button" onClick={() => p.onSelect(c.sessionId)}>{c.title}</button>
          <button type="button" onClick={() => { void p.onDelete(c.sessionId); }}>{`Delete ${c.title}`}</button>
        </span>
      ))}
      <button type="button" onClick={p.onNewChat}>New</button>
      {p.onOpenWorkspace ? <button type="button">Workspace</button> : null}
    </nav>
  ),
}));

const { AgentChatPage } = await import('../AgentChatPage.js');

function mount(): void {
  render(
    <AgentChatPage
      agentId="host:guide"
      title="Kai"
      eyebrow="Your guide"
      notice={<p>An AI assistant.</p>}
      leftFooter={<a href="/agents">Manage guide</a>}
      rightRail={<p>Brief</p>}
      rightRailLabel="Guide brief"
    />,
  );
}

beforeEach(() => {
  hook.calls = []; panel.mounts = 0; panel.last = {};
  hook.refresh.mockClear(); hook.remove.mockClear();
  byok.value = { config: { provider: 'x' }, isValid: true, status: 'ready' };
});
afterEach(() => cleanup());

describe('AgentChatPage', () => {
  it('lists only this agent and configures the panel as the agent’s own page', () => {
    mount();
    expect(hook.calls.at(-1)).toEqual({ agentId: 'host:guide' });
    expect(panel.last.agentId).toBe('host:guide');
    expect(panel.last.persist).toBe(true);
    expect(panel.last.hideContinueInFullChat).toBe(true);
    expect(screen.queryByRole('button', { name: 'Workspace' })).toBeNull();
  });

  it('opens a picked row, and New remounts a fresh conversation even from a fresh one', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Second thread' }));
    expect(screen.getByTestId('panel').textContent).toBe('s2');
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    expect(screen.getByTestId('panel').textContent).toBe('fresh');
    const before = panel.mounts;
    fireEvent.click(screen.getByRole('button', { name: 'New' }));
    expect(panel.mounts).toBe(before + 1);
  });

  it('re-reads the list when the panel reports a conversation the list lacks', () => {
    mount();
    act(() => { (panel.last.onConversationId as (id: string) => void)('s1'); });
    expect(hook.refresh).not.toHaveBeenCalled();
    act(() => { (panel.last.onConversationId as (id: string) => void)('s-new'); });
    expect(hook.refresh).toHaveBeenCalledTimes(1);
  });

  it('deleting the open conversation starts a fresh one', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'First thread' }));
    act(() => { (panel.last.onConversationId as (id: string) => void)('s1'); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete First thread' })); });
    expect(hook.remove).toHaveBeenCalledWith('s1');
    expect(screen.getByTestId('panel').textContent).toBe('fresh');
  });

  it('signed out / no provider: the gate fills the page, with no list and no rail', () => {
    byok.value = { config: null, isValid: false, status: 'needs-key' };
    mount();
    expect(screen.getByTestId('panel')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Conversations list' })).toBeNull();
    expect(screen.queryByText('Brief')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Kai' })).toBeTruthy();
  });

  it('renders the slots: heading, eyebrow, notice, left footer, a named right rail', () => {
    mount();
    expect(screen.getByRole('heading', { level: 1, name: 'Kai' })).toBeTruthy();
    expect(screen.getByText('Your guide')).toBeTruthy();
    expect(screen.getByText('An AI assistant.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Manage guide' })).toBeTruthy();
    const rail = screen.getByRole('complementary', { name: 'Guide brief' });
    expect(within(rail).getByText('Brief')).toBeTruthy();
  });
});
