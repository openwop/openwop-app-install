/**
 * Core-shrink S8 (SYNTHESIS D-iii) — the locked-page upsell is a registry slot
 * (`FrontendFeature.lockedUpsell`), so `LockedState` no longer imports
 * `features/marketplace` and a distribution without the bundle shop still renders
 * an honest locked page.
 *
 * Guards:
 *   1. The default distribution composes exactly one provider, `marketplace`, and
 *      its two members reach the same modules the shell used to import
 *      (`LockedUpgradePrompt` for the page, `lockedUpsell` for the nav targets),
 *      through one hop (`lockedUpsellSlot`) that keeps their dependency lists out
 *      of the entry chunk's preload map (the bundle budget).
 *   2. With no provider composed, a locked page settles on the generic copy (never
 *      a busy card forever, never a CTA) and the nav's targets are empty, so the
 *      caller keeps its `?feature=` link.
 *   3. `LockedState.tsx` names no feature module (source witness).
 * The upsell arms themselves stay pinned by `LockedState.test.tsx`, which now runs
 * through this slot.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const registry = vi.hoisted(() => ({ empty: false }));
vi.mock('../../features/registry.js', async (orig) => {
  const real = await orig<typeof import('../../features/registry.js')>();
  return {
    ...real,
    get FRONTEND_FEATURES() { return registry.empty ? [] : real.FRONTEND_FEATURES; },
  };
});

afterEach(() => { cleanup(); registry.empty = false; });

describe('the lockedUpsell slot (core-shrink S8)', () => {
  it('the default distribution composes one provider: marketplace', async () => {
    const { FRONTEND_FEATURES } = await import('../../features/registry.js');
    expect(FRONTEND_FEATURES.filter((f) => f.lockedUpsell).map((f) => f.id)).toEqual(['marketplace']);
    const src = readFileSync(join(process.cwd(), 'src/features/marketplace/routes.tsx'), 'utf8');
    expect(src).toContain("import('./lockedUpsellSlot.js').then((m) => m.resolve(featureId))");
    expect(src).toContain("import('./lockedUpsellSlot.js').then((m) => m.targets())");
    // The hop module is what keeps the prompt's dependency list out of the entry
    // preload map: it reaches the two real modules dynamically and has no static
    // (value) import of its own.
    const slot = readFileSync(join(process.cwd(), 'src/features/marketplace/lockedUpsellSlot.ts'), 'utf8');
    expect(slot).toContain("import('./LockedUpgradePrompt.js').then((m) => m.resolveLockedUpsell(featureId))");
    expect(slot).toContain("import('./lockedUpsell.js').then((m) => m.lockedTargets())");
    expect(slot.match(/^import\s+(?!type\b)/gm)).toBeNull();
  });

  it('without a provider, a locked page settles on the generic copy, with no CTA', async () => {
    registry.empty = true;
    const { LockedState } = await import('../LockedState.js');
    render(<MemoryRouter><LockedState featureId="crm" /></MemoryRouter>);
    expect(await screen.findByText(/It is not part of your current plan, and it is not currently available to buy/)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it('without a provider, the nav targets are empty (the caller keeps its ?feature= link)', async () => {
    registry.empty = true;
    const { lockedTargets } = await import('../LockedState.js');
    const t = await lockedTargets();
    expect(t.href('crm')).toBeUndefined();
    expect(t.label('crm')).toBeUndefined();
  });

  it('LockedState names no feature module (it reads the registry only)', () => {
    const src = readFileSync(join(process.cwd(), 'src/featureToggles/LockedState.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|(^|[^:'"])\/\/[^\n]*/g, '$1');
    expect(src).not.toMatch(/['"]\.\.\/features\/(?!registry\.js['"])/);
  });
});
