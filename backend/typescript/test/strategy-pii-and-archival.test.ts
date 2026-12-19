/**
 * STRAT-5 / STRAT-6 — Strategy Nice-to-haves.
 *
 * STRAT-6: a strategy's free-text `summary`/`rationale` are declared PII (ADR 0077) so they
 *   mask in logs; `ownerUserId`/`createdBy` are opaque principals, not PII; there is
 *   deliberately no retention purger (strategy is intentional org data, soft-archived).
 * STRAT-5: resolving a set of strategy ids (the advisory-board context path) that includes
 *   an archived/missing ref now emits `strategy_context_refs_dropped` so the silent
 *   context-vanishing is observable — without mutating the board (un-archive stays lossless).
 *
 * Sabotage (grade-tests w19, all witnessed): dropping `summary` from
 * `declarePiiFields('strategy.record', …)` or declaring it `maskGloballyByFieldName:false` reds
 * the STRAT-6 case; removing the archived / missing counters or renaming the log event reds the
 * STRAT-5 positive case; logging unconditionally reds the clean-resolve negative case.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { isPiiField, isKnownPiiFieldName, maskPiiDeep } from '../src/host/dataClassification.js';
import {
  createStrategy, archiveStrategy, resolveStrategyEntriesByIds, __clearStrategies,
} from '../src/features/strategy/strategyService.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { strategyFeature } from '../src/features/strategy/feature.js';

function capture(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => {
    lines.push(typeof c === 'string' ? c : Buffer.from(c).toString());
    return true;
  });
  return fn().finally(() => spy.mockRestore()).then(() => lines.join(''));
}

beforeEach(async () => {
  initHostExtPersistence(openSqliteStorage(':memory:'));
  // G7 (ADR 0820 §8.1) — the context resolve now reads `resolveOne('strategy')`; this
  // unit harness boots no app, so register the feature's (default-on) toggle.
  // ADR 0892: strategy is opt-in; enable it as an operator would.
  if (strategyFeature.toggleDefault) registerToggleDefault({ ...strategyFeature.toggleDefault, status: 'on' });
  await __clearStrategies();
});

describe('STRAT-6 — strategy free-text declared PII', () => {
  it('summary + rationale are registered PII fields and mask under their keys', () => {
    // Importing strategyService ran `declarePiiFields('strategy.record', [...])` at load.
    expect(isPiiField('strategy.record', 'summary')).toBe(true);
    expect(isPiiField('strategy.record', 'rationale')).toBe(true);
    expect(isKnownPiiFieldName('summary')).toBe(true);
    const masked = maskPiiDeep({ summary: 'Jane will own Q3', rationale: 'see Bob', title: 'Growth' }) as Record<string, unknown>;
    expect(masked.summary).toMatch(/^pii_/);
    expect(masked.rationale).toMatch(/^pii_/);
    // Strategy does not declare `title` (it is operational for a strategy record).
    // CORRECTED (ADR 1237 P2): this used to assert `maskPiiDeep` leaves `title`
    // alone, which held only while no module that declares `title` globally was
    // loaded. In the running app `team-intent-ledger/suggestions.ts` does (as it
    // does `text` and `reason`, which logReasonCodes.ts relies on staying masked),
    // so a booted process masks every `title` key. The test passed in a fresh
    // per-file process and failed after any app boot in the same worker. The
    // property STRAT-6 owns is strategy's own declaration, asserted here.
    expect(isPiiField('strategy.record', 'title')).toBe(false);
  });
});

describe('STRAT-5 — archived/missing context refs are observable on resolve', () => {
  it('logs strategy_context_refs_dropped with reasons; keeps the live ones', async () => {
    // `user` scope = creator-readable, so subject 'u' can read its own live strategy — this
    // isolates the archived/missing drop reasons from RBAC (org scope would need workspace:read).
    const live = await createStrategy('t', 'org-1', 'u', { title: 'Live', scope: 'user' });
    const archived = await createStrategy('t', 'org-1', 'u', { title: 'Old', scope: 'user' });
    await archiveStrategy('t', archived.id);

    let entries: Awaited<ReturnType<typeof resolveStrategyEntriesByIds>> = [];
    const out = await capture(async () => {
      // A board's contextRefs pointing at: one live, one archived, one deleted/missing.
      entries = await resolveStrategyEntriesByIds('t', [live.id, archived.id, 'strat-missing'], 'u');
    });

    expect(entries.map((e) => e.id)).toEqual([live.id]); // only the live strategy survives
    expect(out).toContain('strategy_context_refs_dropped');
    expect(out).toMatch(/"droppedArchived":1/);
    expect(out).toMatch(/"droppedMissing":1/);
    expect(out).toMatch(/"kept":1/);
  });

  it('does not log when every ref resolves cleanly', async () => {
    const live = await createStrategy('t', 'org-1', 'u', { title: 'Live', scope: 'user' });
    const out = await capture(async () => { await resolveStrategyEntriesByIds('t', [live.id], 'u'); });
    expect(out).not.toContain('strategy_context_refs_dropped');
  });
});
