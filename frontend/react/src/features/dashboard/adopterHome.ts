/**
 * ADR 1107 D2 (P3, issue 5788) — an adopter's home at `/dashboard`.
 *
 * A white-label downstream declares it in `src/adopter/home.ts`, a path openwop-app
 * never writes (ADR 1031):
 *
 *   export const ADOPTER_HOME: AdopterHome = {
 *     element: lazy(() => import('./features/studio/StudioHome.js')),
 *   };
 *
 * `element` is drawn in place of the stock dashboard. The address, its access rules, the
 * `/` redirect, the logo and the pinned menu entry stay as they are. Without an `element`,
 * `tiles` changes which stock tiles a person starts with; their own saved layout wins.
 *
 * Read when the page opens, so nothing of it is in the entry chunk.
 * `scripts/hostOnlyBuild.mjs` points this glob literal away in an adopter's host-only
 * budget build. This loader checks nothing. Make the value `{}` under the test runner
 * (`import.meta.env.MODE === 'test'`), as for the menu, and check the real one in your
 * own test with `adopterHomeProblems`.
 */
import { createElement, type ComponentType } from 'react';
import type { DashboardTileDef, TileSize } from './tileTypes.js';

export interface HomeTileDefault {
  enabled?: boolean;
  order?: number;
  size?: TileSize;
}
export type HomeTileDefaults = Readonly<Record<string, HomeTileDefault>>;

export interface AdopterHome {
  /** Drawn at `/dashboard` instead of the stock dashboard. May be a `lazy()` component. */
  element?: ComponentType;
  /** Per stock tile id, what it starts as. Not read when there is an `element`. */
  tiles?: HomeTileDefaults;
}

type HomeFiles = Readonly<Record<string, () => Promise<{ ADOPTER_HOME?: AdopterHome }>>>;
type StockHome = () => Promise<{ DashboardPage: ComponentType<{ tileDefaults?: HomeTileDefaults }> }>;

/** What the `/dashboard` route draws. */
export async function loadHome(
  stock: StockHome,
  files: HomeFiles = import.meta.glob<{ ADOPTER_HOME?: AdopterHome }>('/src/adopter/home.ts'),
): Promise<{ default: ComponentType }> {
  const file = Object.values(files)[0];
  const home = file ? (await file()).ADOPTER_HOME : undefined;
  // Wrapped, not returned: React refuses a `lazy()` that resolves to another `lazy()`.
  const element = home?.element;
  if (element) return { default: () => createElement(element) };
  const { DashboardPage } = await stock();
  const tiles = home?.tiles;
  return { default: tiles ? () => createElement(DashboardPage, { tileDefaults: tiles }) : DashboardPage };
}

/** The registry with the adopter's starting values. Tiles it does not name are untouched. */
export function withTileDefaults(registry: readonly DashboardTileDef[], tiles: HomeTileDefaults | undefined): readonly DashboardTileDef[] {
  if (!tiles) return registry;
  return registry.map((def) => {
    const d = tiles[def.id];
    if (!d) return def;
    return { ...def, defaultEnabled: d.enabled ?? def.defaultEnabled, defaultOrder: d.order ?? def.defaultOrder, defaultSize: d.size ?? def.defaultSize };
  });
}

/** What is wrong with an adopter's value, for its own test: `registry` is
 *  `ALL_DASHBOARD_TILES`. Empty when it is fine. */
export function adopterHomeProblems(home: AdopterHome, registry: readonly DashboardTileDef[]): string[] {
  const out = Object.keys(home).filter((k) => k !== 'element' && k !== 'tiles').map((k) => `unknown field ${k}`);
  if (home.element && home.tiles) out.push('tiles is not read when there is an element');
  for (const [id, d] of Object.entries(home.tiles ?? {})) {
    const def = registry.find((t) => t.id === id);
    if (!def) { out.push(`tiles: no dashboard tile "${id}"`); continue; }
    for (const k of Object.keys(d)) if (k !== 'enabled' && k !== 'order' && k !== 'size') out.push(`tiles.${id}: unknown field ${k}`);
    if (d.order !== undefined && !Number.isFinite(d.order)) out.push(`tiles.${id}: order must be a number`);
    if (d.size !== undefined && d.size !== 'half' && d.size !== 'full') out.push(`tiles.${id}: size must be half or full`);
    else if (d.size !== undefined && d.size !== def.defaultSize && !def.resizable) out.push(`tiles.${id}: this tile has one size`);
  }
  return out;
}
