import { describe, it, expect } from 'vitest';
import { isValidElement } from 'react';
import { Navigate } from 'react-router-dom';
import { FEATURES } from '../features.js';
import { visibleHubRoutes, tabIdOf } from '../hubProjection.js';
import { resolveNav } from '../navConfig/resolveNav.js';

/**
 * ADR 0200 Phase 2 — Campaign Studio console. Asserts the manifest wiring that
 * consolidates the campaign chain: the console projects exactly the six campaign
 * tabs (and only its own), each gated by its own toggle, the standalone Marketing
 * nav collapses via `hiddenWhenFeature: 'campaigns'` while the routes stay
 * reachable, and the anchor id is `campaigns` (NOT `campaign-studio`, which is the
 * unrelated ADR 0153 in-chat canvas). Pure manifest derivations.
 *
 * Sabotage-witnessed (/grade-tests w30, re-probed wave 119 `w119g4-ch-*`):
 * reordering a tab, dropping a `hiddenWhenFeature`, sharing a tab's toggle,
 * renaming the anchor toggle to `campaign-studio`, moving the container off the
 * workspace tier, and dropping a route element or replacing it with a redirect
 * each turn a case red.
 * (A former "does not collide" case was cut: its anchor half is case 2, and its
 * cross-console half could not fail — `inHub` puts a route in exactly one hub.)
 */
const byPath = (p: string) => FEATURES.find((r) => r.path === p);
const all = (): boolean => true;
const CAMPAIGN_PATHS = ['/campaign-ops', '/campaign-brief', '/campaigns', '/campaign-performance', '/campaign-intelligence', '/campaign-playbooks'];

describe('ADR 0200 — Campaign Studio console', () => {
  // ADR 0926 D1 — Operations is the FIRST tab.
  it('projects exactly Operations → Briefs → Campaigns → Performance → Intelligence → Playbooks, in order', () => {
    expect(visibleHubRoutes(FEATURES, all, true, 'campaigns').map(tabIdOf)).toEqual([
      'campaign-ops', 'campaign-brief', 'campaigns', 'campaign-performance', 'campaign-intelligence', 'campaign-playbooks',
    ]);
  });

  it('the /campaign-studio container is workspace-tier, gated on the `campaigns` toggle, not itself a tab', () => {
    const hub = byPath('/campaign-studio');
    expect(hub?.tier).toBe('workspace');
    expect(hub?.nav?.featureId).toBe('campaigns');
    expect(hub?.nav?.requiresHubMember).toBe('campaigns');
    expect(hub?.hubTab).toBeUndefined();
  });

  // ADR 1154 D9 (correction 2026-12-22): `campaigns` is the menu layout only.
  const marketing = (on: string[], locked: string[] = []): string[] =>
    resolveNav({ features: FEATURES, access: (id) => !id || on.includes(id), locked: (id) => !!id && locked.includes(id) })
      .workspace.flatMap((g) => g.items.map((i) => i.to))
      .filter((to) => to === '/campaign-studio' || CAMPAIGN_PATHS.includes(to));

  it('no campaign page on: no Campaign Studio entry onto an empty home', () => {
    expect(marketing(['campaigns'])).toEqual([]);
  });

  it('`campaigns` on with some campaign pages on: one Campaign Studio entry; off: each page its own entry', () => {
    expect(marketing(['campaigns', 'campaign-ops', 'campaign-brief'])).toEqual(['/campaign-studio']);
    expect(marketing(['campaign-ops', 'campaign-brief']).sort()).toEqual(['/campaign-brief', '/campaign-ops']);
  });

  // The plan without Marketing: `campaigns` and the Marketing pages are locked
  // (they show, with a lock that upsells), but Operations and Playbooks are in no
  // bundle. A locked Campaign Studio entry must not hide them.
  it('a plan without Marketing: Operations and Playbooks keep their own entries beside the locked Campaign Studio', () => {
    const on = ['campaigns', 'campaign-ops', 'campaign-playbooks', 'campaign-brief'];
    const out = marketing(on, ['campaigns', 'campaign-brief']);
    expect(out).toContain('/campaign-ops');
    expect(out).toContain('/campaign-playbooks');
    expect(out).toContain('/campaign-studio');
    // Entitled: they collapse into the one entry again.
    expect(marketing(on)).toEqual(['/campaign-studio']);
  });

  it('collapses the six standalone Marketing nav entries once `campaigns` is enabled', () => {
    for (const p of CAMPAIGN_PATHS) {
      expect(byPath(p)?.nav?.hiddenWhenFeature, p).toBe('campaigns');
    }
  });

  it('keeps the legacy routes reachable for deep links (no redirect)', () => {
    for (const p of CAMPAIGN_PATHS) {
      // Exactly one claimant (a second, site-tier one would pre-empt it, ADR 0718)…
      expect(FEATURES.filter((r) => r.path === p).length, p).toBe(1);
      // …whose element is a page, not a `<Navigate>` shim (the /channels shape).
      const el = byPath(p)?.element;
      if (!isValidElement(el)) throw new Error(`${p}: no route element`);
      expect(el.type, p).not.toBe(Navigate);
    }
  });

  it('each tab gates on its own sub-feature toggle (single-source gating)', () => {
    const only = (keep: string) => (id?: string) => id === keep || id === 'campaigns';
    expect(visibleHubRoutes(FEATURES, only('campaign-brief'), true, 'campaigns').map(tabIdOf)).toEqual(['campaign-brief']);
    expect(visibleHubRoutes(FEATURES, only('campaign-intel'), true, 'campaigns').map(tabIdOf)).toEqual(['campaign-intelligence']);
    expect(visibleHubRoutes(FEATURES, only('campaign-ops'), true, 'campaigns').map(tabIdOf)).toEqual(['campaign-ops']);
    expect(visibleHubRoutes(FEATURES, only('campaign-playbooks'), true, 'campaigns').map(tabIdOf)).toEqual(['campaign-playbooks']);
    expect(visibleHubRoutes(FEATURES, (id) => id !== 'campaign-playbooks', true, 'campaigns').map(tabIdOf)).toEqual([
      'campaign-ops', 'campaign-brief', 'campaigns', 'campaign-performance', 'campaign-intelligence',
    ]);
  });
});
