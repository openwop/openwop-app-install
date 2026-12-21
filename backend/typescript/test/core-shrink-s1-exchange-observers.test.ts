/**
 * Core-shrink S1 (ADR 1241 Wave 0) — the exchange observer seam in
 * `host/exchange/persistExchange.ts`.
 *
 * Before: persistExchange imported chat-autotitle and memory-auto-extract directly
 * and called them bare. After: each feature registers an observer from its own
 * `feature.ts`, and the host calls the registered observers at the same two sites.
 * Wave 0 is "no behaviour change", so this pins the parts a seam could quietly
 * change:
 *  1. order is registration order, and re-registering an id keeps its slot;
 *  2. errors are NOT swallowed — the old bare call let a throw reach the caller,
 *     and a wrapper try/catch would be a behaviour change;
 *  3. with nothing registered (a build without either feature) both notifiers are
 *     no-ops, and core names neither feature;
 *  4. the two features' registrations carry the old call sites' contract
 *     (autotitle synchronous, extraction awaited).
 * Default-build firing is witnessed end-to-end by `chat-autotitle-call-site.test.ts`
 * (createApp → interrupts route → binding), which also asserts both observers are
 * registered in a booted app.
 *
 * Sabotage: wrap either notifier's call in try/catch → leg 2 reds; iterate in reverse
 * or push on re-register → leg 1 reds; call `onConversationClose` without `await`
 * → leg 2b's ordering assertion reds; re-add a feature import to persistExchange →
 * leg 3 reds.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '../src/types.js';
import type { ConversationTurn } from '../src/host/conversation.js';
import type { Storage } from '../src/storage/storage.js';
import {
  registerExchangeObserver, notifyExchangeObservers, notifyConversationClosed,
  exchangeObserverIds, __resetExchangeObserversForTest, type ExchangeCompletedEvent,
} from '../src/host/exchange/persistExchange.js';

const SRC = join(import.meta.dirname, '..', 'src');
const AT = '2026-01-01T00:00:00.000Z';
const run: RunRecord = {
  runId: 'r1', workflowId: 'w1', tenantId: 't1', status: 'completed', inputs: {},
  metadata: {}, configurable: {}, createdAt: AT, updatedAt: AT,
};
const turns: ConversationTurn[] = [{ messageId: 'c:0:user', turnIndex: 0, from: 'u', content: 'hi', ts: 0, role: 'user' }];
const event = (): ExchangeCompletedEvent => ({
  run, chatSessionId: 'cs1', conversationId: 'c', nodeId: 'gate', userText: 'hi', replyText: 'hello',
  storage: {} as Storage, served: undefined, firstExchange: true,
});

// A file that booted the app earlier in the same warm worker left its observers registered;
// each case asserts the exact registry it builds, so it starts empty (ADR 1237 P2).
beforeEach(() => { __resetExchangeObserversForTest(); });
afterEach(() => { __resetExchangeObserversForTest(); });

describe('S1 leg 1 — deterministic order', () => {
  it('calls observers in registration order; re-registering an id replaces it in place', async () => {
    const calls: string[] = [];
    registerExchangeObserver({ id: 'a', afterExchange: () => { calls.push('a1'); }, onConversationClose: async () => { calls.push('a-close'); } });
    registerExchangeObserver({ id: 'b', afterExchange: () => { calls.push('b'); }, onConversationClose: async () => { calls.push('b-close'); } });
    registerExchangeObserver({ id: 'a', afterExchange: () => { calls.push('a2'); } });
    expect(exchangeObserverIds()).toEqual(['a', 'b']);
    notifyExchangeObservers(event());
    await notifyConversationClosed(run, turns);
    // 'a' was replaced by an observer with no close hook, so only 'b' closes.
    expect(calls).toEqual(['a2', 'b', 'b-close']);
  });
});

describe('S1 leg 2 — error handling is the old bare call', () => {
  it('a throwing afterExchange observer propagates to the caller and stops later observers', () => {
    const later = vi.fn();
    registerExchangeObserver({ id: 'boom', afterExchange: () => { throw new Error('observer threw'); } });
    registerExchangeObserver({ id: 'later', afterExchange: later });
    expect(() => notifyExchangeObservers(event())).toThrow('observer threw');
    expect(later).not.toHaveBeenCalled();
  });

  it('a rejecting close observer rejects the notifier (awaited, not detached)', async () => {
    registerExchangeObserver({ id: 'boom', onConversationClose: async () => { throw new Error('close threw'); } });
    await expect(notifyConversationClosed(run, turns)).rejects.toThrow('close threw');
  });

  it('leg 2b: close observers are awaited one after another, and the notifier resolves after the last', async () => {
    const order: string[] = [];
    registerExchangeObserver({ id: 'slow', onConversationClose: async () => { await new Promise((r) => setTimeout(r, 20)); order.push('slow'); } });
    registerExchangeObserver({ id: 'fast', onConversationClose: async () => { order.push('fast'); } });
    await notifyConversationClosed(run, turns);
    order.push('returned');
    expect(order).toEqual(['slow', 'fast', 'returned']);
  });
});

describe('S1 leg 3 — a build without the features', () => {
  it('with no observer registered both notifiers are no-ops', async () => {
    expect(exchangeObserverIds()).toEqual([]);
    expect(() => notifyExchangeObservers(event())).not.toThrow();
    await expect(notifyConversationClosed(run, turns)).resolves.toBeUndefined();
  });

  it('core names neither feature: persistExchange and conversationExchange import no feature package', () => {
    for (const rel of ['host/exchange/persistExchange.ts', 'host/conversationExchange.ts']) {
      const src = readFileSync(join(SRC, rel), 'utf8');
      expect(src, rel).not.toMatch(/from\s+['"][^'"]*features\/(chat-autotitle|memory-auto-extract)\//);
    }
    expect(readFileSync(join(SRC, 'host/exchange/persistExchange.ts'), 'utf8')).not.toMatch(/from\s+['"][^'"]*\/features\//);
  });
});

describe('S1 leg 4 — the features register the old call sites’ contract', () => {
  it('chat-autotitle registers a synchronous afterExchange observer and no close hook', async () => {
    const { chatAutotitleFeature } = await import('../src/features/chat-autotitle/feature.js');
    const { chatAutotitleExchangeObserver } = await import('../src/features/chat-autotitle/exchangeObserver.js');
    chatAutotitleFeature.registerRoutes({} as Parameters<typeof chatAutotitleFeature.registerRoutes>[0]);
    chatAutotitleFeature.registerRoutes({} as Parameters<typeof chatAutotitleFeature.registerRoutes>[0]);
    expect(exchangeObserverIds(), 'idempotent across repeat boots').toEqual(['chat-autotitle']);
    expect(typeof chatAutotitleExchangeObserver.afterExchange).toBe('function');
    expect(chatAutotitleExchangeObserver.onConversationClose).toBeUndefined();
  });

  it('memory-auto-extract registers an awaited close observer and no afterExchange hook', async () => {
    const { memoryAutoExtractCloseObserver, maybeExtractMemoryOnClose } = await import('../src/features/memory-auto-extract/closeObserver.js');
    expect(memoryAutoExtractCloseObserver.id).toBe('memory-auto-extract');
    expect(memoryAutoExtractCloseObserver.onConversationClose).toBe(maybeExtractMemoryOnClose);
    expect(memoryAutoExtractCloseObserver.afterExchange).toBeUndefined();
    const featureSrc = readFileSync(join(SRC, 'features/memory-auto-extract/feature.ts'), 'utf8');
    expect(featureSrc).toMatch(/registerExchangeObserver\(memoryAutoExtractCloseObserver\)/);
  });
});
