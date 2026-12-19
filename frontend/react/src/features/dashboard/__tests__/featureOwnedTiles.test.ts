/**
 * Core-shrink S8 (ADR 1241 Wave 0; SYNTHESIS D-iii) — product tiles ride their
 * owning feature, never the dashboard's host list.
 *
 * Before S8, `HOST_DASHBOARD_TILES` hard-wired 28 tiles whose owner is a non-core
 * feature, and their modules imported those features' clients. A distribution that
 * excluded crm, bi or csm still shipped those clients inside the core dashboard's
 * lazy chunks, a feature→feature edge no gate could see. The tiles now come from
 * each feature's `features/<dir>/dashboardTiles.ts`, listed in the tile registry
 * (`features/dashboardTiles.registry.ts`) that gen-distribution filters per
 * distribution and only the lazy dashboard imports.
 *
 * Guards:
 *   1. Each moved tile is contributed exactly once, by the feature that owns it,
 *      gated on that feature's own toggle, with the definition the host had
 *      (id = persisted layout key, order, tier, size, default) — so the default
 *      distribution shows the same tiles in the same order.
 *   2. No host tile names a non-core owner (read from distributions/bundles.json),
 *      except the shrink-only list below whose owner has no FrontendFeature yet.
 *   3. Excluding a feature drops its tiles: every registry entry names a composed
 *      feature and follows the `<camelId>DashboardTiles` convention gen-distribution
 *      filters by, and the registry stays out of the entry chunk (only the dashboard
 *      imports it).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_DASHBOARD_TILES, HOST_DASHBOARD_TILES, composeDashboardTiles } from '../allTiles.js';
import { resolveTiles } from '../resolveTiles.js';
import { FRONTEND_FEATURES } from '../../registry.js';
import { loadFeatureExtensions } from '../../featureExtensions.js';
import { FEATURE_DASHBOARD_TILES } from '../../dashboardTiles.registry.js';

const REPO_ROOT = join(import.meta.dirname, '../../../../../..');
const CORE = new Set((JSON.parse(readFileSync(join(REPO_ROOT, 'distributions/bundles.json'), 'utf8')) as { core: string[] }).core);

/** tile id → [owning FrontendFeature id, defaultOrder, requiredTier, defaultEnabled], as the host declared them at origin/main 1de9b912fb. */
const MOVED: Record<string, [string, number, 'workspace' | 'admin', boolean]> = {
  'scheduled-agents': ['scheduled-agent-chats', 30, 'workspace', false],
  'ai-briefing': ['scheduled-agent-chats', 31, 'workspace', false],
  'recent-documents': ['documents', 40, 'workspace', false],
  'continue-working': ['documents', -8, 'workspace', true],
  'crm-pipeline': ['crm', 50, 'admin', false],
  'pipeline-trend': ['crm', 310, 'admin', false],
  'commerce-summary': ['commerce', 60, 'admin', false],
  'campaign-kpis': ['campaign-intel', 70, 'admin', false],
  'spend-pacing': ['campaign-intel', 330, 'admin', false],
  'funnel-conversion': ['funnels', 80, 'admin', false],
  'funnel-daily': ['funnels', 320, 'admin', false],
  'top-priorities': ['priority-matrix', 90, 'admin', false],
  'strategy-health': ['strategy', 150, 'workspace', false],
  'csm-health': ['csm', 160, 'workspace', false],
  'health-distribution': ['csm', 390, 'workspace', false],
  'advisory-boards': ['advisory-board', 170, 'workspace', false],
  'site-traffic': ['analytics', 200, 'workspace', false],
  'ad-spend-roas': ['campaign-connectors', 220, 'workspace', false],
  'platform-performance': ['campaign-connectors', 340, 'workspace', false],
  commissions: ['sales-commissions', 230, 'workspace', false],
  'model-leaderboard': ['evals', 240, 'admin', false],
  'live-promotions': ['promotions', 250, 'workspace', false],
  'campaigns-in-flight': ['campaign-orchestration', 270, 'workspace', false],
  'deal-registrations': ['dealers', 300, 'workspace', false],
  'bi-metric': ['bi', 315, 'workspace', false],
  'production-status': ['production', 370, 'workspace', false],
  'quota-attainment': ['territories', 380, 'workspace', false],
  'plugin-health': ['ui-plugins', 450, 'admin', false],
  // Core-shrink W3 (w3ch): channels left core for `team-collaboration`, as at origin/main ea7da16598.
  'mentions-inbox': ['channels', 470, 'workspace', false],
};

/** SHRINK-ONLY: host tiles whose owner is non-core but has no FrontendFeature to carry them. */
const HOST_NON_CORE_PENDING: Record<string, string> = {
  'recent-notebooks': 'notebooks has no FrontendFeature (its UI is a project tab, ADR 0084); give it one, then move the tile',
};

const SRC = join(import.meta.dirname, '../../..');
const loaded = await loadFeatureExtensions();
/** Every tile a feature contributes, through the tile registry or the ADR 1031 seams. */
const contributions: Array<{ featureId: string; tiles: readonly { id: string; owningFeatureToggle?: string }[] }> = [
  ...FEATURE_DASHBOARD_TILES,
  ...loaded.map(({ feature, ext }) => ({ featureId: feature.id, tiles: [...(feature.dashboardTiles ?? []), ...(ext.dashboardTiles ?? [])] })),
];
const contributedBy = new Map<string, string[]>();
for (const { featureId, tiles } of contributions) {
  for (const t of tiles) contributedBy.set(t.id, [...(contributedBy.get(t.id) ?? []), featureId]);
}

describe('feature-owned dashboard tiles (core-shrink S8)', () => {
  it.each(Object.entries(MOVED))('%s is contributed once, by %s, unchanged', (id, [owner, order, tier, enabled]) => {
    expect(contributedBy.get(id)).toEqual([owner]);
    expect(HOST_DASHBOARD_TILES.some((t) => t.id === id)).toBe(false);
    const t = ALL_DASHBOARD_TILES.filter((x) => x.id === id);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ owningFeatureToggle: owner, defaultOrder: order, requiredTier: tier, defaultEnabled: enabled });
    expect(t[0]!.i18nNamespace).toBeUndefined(); // labels stay in the `dashboard` catalog
  });

  it('a feature contributes only tiles gated on its own toggle', () => {
    for (const { featureId, tiles } of contributions) {
      for (const t of tiles) expect(t.owningFeatureToggle, `${featureId} contributes ${t.id}`).toBe(featureId);
    }
  });

  it('every tile-registry entry names a composed feature, under the name gen-distribution filters by', () => {
    const ids = new Set(FRONTEND_FEATURES.map((f) => f.id));
    const camel = (k: string) => k.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    const src = readFileSync(join(SRC, 'features/dashboardTiles.registry.ts'), 'utf8');
    for (const { featureId } of FEATURE_DASHBOARD_TILES) {
      expect(ids.has(featureId), featureId).toBe(true);
      const v = `${camel(featureId)}DashboardTiles`;
      // the two shapes scripts/gen-distribution.mjs `filterRegistry` removes
      expect(src, v).toMatch(new RegExp(`^import \\{ ${v} \\} from '\\./[^']+/dashboardTiles\\.js';$`, 'm'));
      expect(src, v).toMatch(new RegExp(`^  ${v},$`, 'm'));
    }
    expect(new Set(FEATURE_DASHBOARD_TILES.map((f) => f.featureId)).size).toBe(FEATURE_DASHBOARD_TILES.length);
  });

  it('only the dashboard imports the tile registry (it stays out of the entry chunk)', () => {
    const importers = ['features/registry.ts', 'chrome/features.tsx', 'App.tsx', 'main.tsx']
      .filter((f) => readFileSync(join(SRC, f), 'utf8').includes('dashboardTiles.registry'));
    expect(importers).toEqual([]);
    expect(readFileSync(join(SRC, 'features/dashboard/allTiles.ts'), 'utf8')).toContain("from '../dashboardTiles.registry.js'");
  });

  it('no host tile names a non-core owner (shrink-only exceptions listed)', () => {
    const offenders = HOST_DASHBOARD_TILES
      .filter((t) => t.owningFeatureToggle !== undefined && !CORE.has(t.owningFeatureToggle))
      .map((t) => t.id);
    expect(offenders.sort()).toEqual(Object.keys(HOST_NON_CORE_PENDING).sort());
  });

  it('the default arrangement (everything visible, admin) is the 55 tiles in defaultOrder', () => {
    const ids = resolveTiles({ registry: ALL_DASHBOARD_TILES, saved: null, toggleEnabled: () => true, isAdmin: true }).map((r) => r.def.id);
    expect(ids).toHaveLength(55);
    const orders = ids.map((id) => ALL_DASHBOARD_TILES.find((t) => t.id === id)!.defaultOrder);
    expect([...orders].sort((a, b) => a - b)).toEqual(orders);
  });

  it('a distribution without a feature has none of its tiles', () => {
    const without = FEATURE_DASHBOARD_TILES.filter((f) => f.featureId !== 'crm' && f.featureId !== 'bi');
    const tiles = composeDashboardTiles(HOST_DASHBOARD_TILES, without.flatMap((f) => f.tiles));
    const ids = new Set(tiles.map((t) => t.id));
    for (const id of ['crm-pipeline', 'pipeline-trend', 'bi-metric']) expect(ids.has(id), id).toBe(false);
    expect(ids.has('commerce-summary')).toBe(true);
  });
});
