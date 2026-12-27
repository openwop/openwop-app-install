/**
 * Core-shrink Wave 1 (ADR 1241) — the chat header's `chatHeaderActions` slot.
 * A feature-contributed action renders only while its feature is visible (toggle
 * resolved ON) AND not plan-locked; another feature's action is unaffected. The
 * actions are stubs, so this pins the HOST's contract, not any feature's button.
 *
 * Sabotage-witnessed: render every action without the visibility filter → the
 * "off" case reds; drop the `!locked(...)` half → the "locked" case reds; drop the
 * registry reader's `chatHeaderActions` read → the loader case reds; drop the slot
 * from `ChatHeader.tsx` → the source case reds.
 *
 * Core-shrink Wave 4 (ADR 1241 U13) — the context and the deck menu form. Sabotage:
 * render without passing `context` → the context case reds; list a menu entry
 * without the visibility filter or without `when` → the menu cases red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const access = vi.hoisted(() => ({ off: new Set<string>(), locked: new Set<string>() }));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureVisible: () => (id?: string) => !id || !access.off.has(id),
  useFeatureLocked: () => (id?: string) => !!id && !access.off.has(id) && access.locked.has(id),
}));

// ADR 1284 compact-header cases (folded from chatHeaderCompact.test.tsx, test-file cap).
// The BYOK card reads the provider catalog; its own tests cover it. Here it is a
// marker for "the model zone is on screen".
vi.mock('../../byok/ConfiguredProviderCard.js', () => ({
  ConfiguredProviderCard: () => <span data-testid="provider-card">Provider card</span>,
}));
const getProject = vi.hoisted(() => vi.fn());
vi.mock('../../features/projects/projectsClient.js', () => ({ getProject }));


const { ChatHeaderFeatureActions, useChatHeaderMenuActions } = await import('../ChatHeaderFeatureActions.js');
const { ChatHeader } = await import('../ChatHeader.js');
const { resetConversationSubjectNames, useConversationSubjectName } = await import('../lib/useConversationSubjectName.js');

const { featureChatHeaderActions, loadFeatureExtensions } = await import('../../features/featureExtensions.js');

const ACTIONS = [
  { featureId: 'stub-a', id: 'deck', render: () => <button type="button">Stub A</button> },
  { featureId: 'stub-b', id: 'other', render: () => <button type="button">Stub B</button> },
];
const CTX = { sessionId: 's-1', hasTurns: true };
const mount = () => render(<ChatHeaderFeatureActions context={CTX} actions={ACTIONS} />);

afterEach(() => { cleanup(); access.off.clear(); access.locked.clear(); });

describe('chat header feature actions (chatHeaderActions slot)', () => {
  it('renders every action whose feature is on and entitled', async () => {
    mount();
    expect(await screen.findByRole('button', { name: 'Stub A' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stub B' })).toBeTruthy();
  });

  it('hides an action while its feature is off; another feature keeps its action', async () => {
    access.off.add('stub-a');
    mount();
    expect(await screen.findByRole('button', { name: 'Stub B' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stub A' })).toBeNull();
  });

  it('hides an action while its feature is plan-locked (on, not entitled)', async () => {
    access.locked.add('stub-a');
    mount();
    expect(await screen.findByRole('button', { name: 'Stub B' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stub A' })).toBeNull();
  });

  it('the registry reader tags each declared action with its owning feature, in registry order', async () => {
    const loaded = await loadFeatureExtensions([
      { id: 'f1', routes: [], lazyExtensions: async () => ({ chatHeaderActions: [{ id: 'x', render: () => null }] }) },
      { id: 'f2', routes: [] },
      { id: 'f3', routes: [], lazyExtensions: async () => ({ chatHeaderActions: [{ id: 'y', render: () => null }] }) },
    ]);
    expect(featureChatHeaderActions(loaded).map((a) => `${a.featureId}:${a.id}`)).toEqual(['f1:x', 'f3:y']);
  });

  it('the chat header renders the slot', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'ChatHeader.tsx'), 'utf8');
    expect(src).toMatch(/<ChatHeaderFeatureActions\s+context=\{\{ sessionId: session\.id, hasTurns\b[^\n]*\/>/);
  });

  it('passes each action the conversation context (W4)', async () => {
    const seen: unknown[] = [];
    render(<ChatHeaderFeatureActions context={{ sessionId: 's-9', hasTurns: false, lastUserMessage: 'hi' }} actions={[{ featureId: 'stub-c', id: 'ctx', render: (c) => { seen.push(c); return <span>ctx</span>; } }]} />);
    expect(await screen.findByText('ctx')).toBeTruthy();
    expect(seen[0]).toEqual({ sessionId: 's-9', hasTurns: false, lastUserMessage: 'hi' });
  });

  describe('the deck menu form (useChatHeaderMenuActions, W4)', () => {
    const Dialog = ({ sessionId, onClose }: { sessionId: string; onClose: () => void }) => <button type="button" onClick={onClose}>dialog {sessionId}</button>;
    const MENU = [
      { featureId: 'stub-a', id: 'm', render: () => null, menu: { label: 'Menu A', when: (c: { hasTurns: boolean }) => c.hasTurns, Dialog } },
      { featureId: 'stub-b', id: 'plain', render: () => null },
    ];

    it('lists only actions that declare a menu, are visible, and whose `when` holds', () => {
      const on = renderHook(() => useChatHeaderMenuActions({ sessionId: 's-1', hasTurns: true }, MENU));
      expect(on.result.current.items.map((i) => i.id)).toEqual(['stub-a:m']);
      const noTurns = renderHook(() => useChatHeaderMenuActions({ sessionId: 's-1', hasTurns: false }, MENU));
      expect(noTurns.result.current.items).toEqual([]);
      access.off.add('stub-a');
      const off = renderHook(() => useChatHeaderMenuActions({ sessionId: 's-1', hasTurns: true }, MENU));
      expect(off.result.current.items).toEqual([]);
    });

    it('opens the dialog for the selected entry with the context, and closes it', async () => {
      const h = renderHook(() => useChatHeaderMenuActions({ sessionId: 's-7', hasTurns: true }, MENU));
      expect(h.result.current.dialog).toBeNull();
      act(() => { (h.result.current.items[0] as { onSelect: () => void }).onSelect(); });
      render(h.result.current.dialog!);
      const btn = await screen.findByRole('button', { name: 'dialog s-7' });
      act(() => { btn.click(); });
      expect(h.result.current.dialog).toBeNull();
    });
  });
});

describe('ChatHeader on a phone (ADR 1284)', () => {
  /** Stub matchMedia so `(max-width: 599px)` matches when `compact`. */
  function setWindow(compact: boolean): void {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: compact && query === '(max-width: 599px)',
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
  }

  const SESSION = {
    id: 's-1',
    title: 'Open items',
    createdAt: '2026-12-21T00:00:00.000Z',
    messages: [{ id: 'm1', role: 'user' as const, content: 'What is still open before install?' }],
  };
  const CONFIG = { provider: 'anthropic', model: 'claude-sonnet-5-5', credentialRef: 'ref-1' } as unknown as Parameters<typeof ChatHeader>[0]['config'];

  function mount(extra: Partial<Parameters<typeof ChatHeader>[0]> = {}) {
    const onNewChat = vi.fn();
    render(
      <ChatHeader
        config={CONFIG}
        onOpenSettings={() => undefined}
        onRemoveKey={() => undefined}
        onNewChat={onNewChat}
        onBranch={() => undefined}
        session={SESSION as unknown as Parameters<typeof ChatHeader>[0]['session']}
        modelSwitcher={<select aria-label="Model for this message"><option>Default</option></select>}
        onToggleRail={() => undefined}
        agentName="Voga"
        subjectName="Bellhaven Cottage"
        {...extra}
      />,
    );
    return { onNewChat };
  }

  beforeEach(() => { resetConversationSubjectNames(); getProject.mockReset(); });
  afterEach(() => { cleanup(); Reflect.deleteProperty(window, 'matchMedia'); });

  describe('compact chat header (ADR 1284)', () => {
    it('leads with the agent as a heading and the subject under it', () => {
      setWindow(true);
      mount();
      expect(screen.getByRole('heading', { name: 'Voga' })).toBeTruthy();
      expect(screen.getByText('Bellhaven Cottage')).toBeTruthy();
      // The model zone is not inline on a phone.
      expect(screen.queryByTestId('provider-card')).toBeNull();
      expect(screen.queryByRole('combobox', { name: 'Model for this message' })).toBeNull();
    });

    it('labels its icon buttons, and New chat starts a new conversation', () => {
      setWindow(true);
      const { onNewChat } = mount();
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
      expect(onNewChat).toHaveBeenCalledOnce();
      expect(screen.getByRole('button', { name: 'More actions' })).toBeTruthy();
      // The rail toggle stays: on a phone it is the way to the conversation list.
      expect(screen.getByRole('button', { name: 'Open chat tools' })).toBeTruthy();
    });

    it('reaches the model controls through ⋮ More as a real menu item', async () => {
      setWindow(true);
      mount();
      fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
      const item = await screen.findByRole('menuitem', { name: 'Model and cost' });
      // The other ⋮ actions are still there.
      expect(screen.getByRole('menuitem', { name: 'Branch' })).toBeTruthy();
      fireEvent.click(item);
      const dialog = await screen.findByRole('dialog', { name: 'Model for this chat' });
      expect(dialog.querySelector('[data-testid="provider-card"]')).toBeTruthy();
      expect(screen.getByRole('combobox', { name: 'Model for this message' })).toBeTruthy();
    });

    it('keeps the wide header unchanged above the compact class', () => {
      setWindow(false);
      mount();
      expect(screen.getByTestId('provider-card')).toBeTruthy();
      expect(screen.getByRole('combobox', { name: 'Model for this message' })).toBeTruthy();
      expect(screen.queryByRole('heading', { name: 'Voga' })).toBeNull();
      // The text New chat button, not the icon.
      expect(screen.getByRole('button', { name: 'New chat' }).textContent).toBe('New chat');
    });
  });

  describe('useConversationSubjectName (ADR 1284)', () => {
    function Probe(props: { subject?: { kind: string; id: string }; client?: { name: string }; enabled: boolean }): JSX.Element {
      return <span data-testid="subject">{useConversationSubjectName(props.subject, props.client, props.enabled) ?? '—'}</span>;
    }

    it('names a project subject from the reader’s own project read', async () => {
      getProject.mockResolvedValue({ id: 'p1', name: 'Bellhaven Cottage' });
      render(<Probe subject={{ kind: 'project', id: 'p1' }} enabled />);
      await waitFor(() => expect(screen.getByTestId('subject').textContent).toBe('Bellhaven Cottage'));
      expect(getProject).toHaveBeenCalledWith('p1');
    });

    it('shows no raw id when the project cannot be read, and reads nothing while not compact', async () => {
      getProject.mockRejectedValue(new Error('getProject failed (403)'));
      render(<Probe subject={{ kind: 'project', id: 'p2' }} enabled />);
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByTestId('subject').textContent).toBe('—');
      cleanup();
      getProject.mockClear();
      render(<Probe subject={{ kind: 'project', id: 'p3' }} client={{ name: 'The Hales' }} enabled={false} />);
      expect(getProject).not.toHaveBeenCalled();
      expect(screen.getByTestId('subject').textContent).toBe('The Hales');
    });
  });
});
