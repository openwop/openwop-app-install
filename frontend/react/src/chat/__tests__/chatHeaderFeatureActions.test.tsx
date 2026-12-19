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
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const access = vi.hoisted(() => ({ off: new Set<string>(), locked: new Set<string>() }));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureVisible: () => (id?: string) => !id || !access.off.has(id),
  useFeatureLocked: () => (id?: string) => !!id && !access.off.has(id) && access.locked.has(id),
}));

const { ChatHeaderFeatureActions, useChatHeaderMenuActions } = await import('../ChatHeaderFeatureActions.js');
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
