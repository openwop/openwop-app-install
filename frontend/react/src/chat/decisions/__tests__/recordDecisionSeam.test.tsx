/**
 * Core-shrink W2c (ADR 1241) — the chat's "Record as decision" seam. The chat never
 * imports a recorder: it takes the first `chatDecisionRecorders` entry whose feature
 * is visible and not plan-locked, and offers the action only when that recorder
 * resolves a target. Stub recorders, so this pins the HOST's contract, not the
 * ledger's (that is `features/team-intent-ledger/__tests__/recordDecision.test.tsx`).
 *
 * Sabotage: drop the visibility filter → the "off" case reds; drop `!locked(...)` →
 * the "locked" case reds; offer the action before the target resolves → the
 * "null target" case reds.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';
import type { ChatMessage } from '../../types.js';

const access = vi.hoisted(() => ({ off: new Set<string>(), locked: new Set<string>() }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureVisible: () => (id?: string) => !id || !access.off.has(id),
  useFeatureLocked: () => (id?: string) => !!id && !access.off.has(id) && access.locked.has(id),
}));

const { useRecordDecision } = await import('../useRecordDecision.js');
type Recorders = NonNullable<Parameters<typeof useRecordDecision>[1]>;

const MSG: ChatMessage = { id: 'm1', role: 'user', content: 'Ship it', createdAt: '2026-12-17T00:00:00.000Z' };
const resolveA = vi.fn(async () => ({ where: 'a' }));
const recorders: Recorders = [{
  featureId: 'stub-a', id: 'a', resolveTarget: resolveA,
  Dialog: ({ target, message }) => <p>dialog {(target as { where: string }).where} {message.id} {message.text}</p>,
}];

function Harness({ list = recorders }: { list?: Recorders }): JSX.Element {
  const { onRecord, dialog } = useRecordDecision({ sessionId: 's1', projectIdHint: 'p1', isChannel: false }, list);
  return <>{onRecord ? <button type="button" onClick={() => onRecord(MSG)}>open</button> : <span>no-action</span>}{dialog}</>;
}
const settle = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); }); };

afterEach(() => { cleanup(); access.off.clear(); access.locked.clear(); resolveA.mockClear(); });

describe('chat decision seam (chatDecisionRecorders slot)', () => {
  it('a visible recorder that resolves a target offers the action and renders its dialog', async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: 'open' }));
    expect(await screen.findByText('dialog a m1 Ship it')).toBeTruthy();
    expect(resolveA).toHaveBeenCalledWith({ sessionId: 's1', projectIdHint: 'p1', isChannel: false });
  });

  it('the recorder\'s feature off: no action, no lookup', async () => {
    access.off.add('stub-a');
    render(<Harness />);
    await settle();
    expect(screen.getByText('no-action')).toBeTruthy();
    expect(resolveA).not.toHaveBeenCalled();
  });

  it('the recorder\'s feature plan-locked: no action, no lookup', async () => {
    access.locked.add('stub-a');
    render(<Harness />);
    await settle();
    expect(screen.getByText('no-action')).toBeTruthy();
    expect(resolveA).not.toHaveBeenCalled();
  });

  it('a null target or a failed lookup offers nothing', async () => {
    render(<Harness list={[{ ...recorders[0]!, resolveTarget: async () => null }]} />);
    await settle();
    expect(screen.getByText('no-action')).toBeTruthy();
    cleanup();
    render(<Harness list={[{ ...recorders[0]!, resolveTarget: async () => { throw new Error('404'); } }]} />);
    await settle();
    expect(screen.getByText('no-action')).toBeTruthy();
  });

  it('no recorder in the build: no action', async () => {
    render(<Harness list={[]} />);
    await settle();
    expect(screen.getByText('no-action')).toBeTruthy();
  });
});
