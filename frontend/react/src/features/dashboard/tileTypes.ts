/**
 * Dashboard tile registration types (ADR 0375 Phase 2).
 *
 * A tile is a compact PROJECTION over an existing feature's client — the
 * dashboard owns no tile data (ADR 0082). Each contributing feature exports a
 * `DashboardTileDef[]`; the central `allTiles.ts` composes them, and
 * `DashboardPage` reads that. Kept in a module SEPARATE from the nav manifest
 * (`chrome/features.tsx`): that manifest imports `DashboardPage` as the route
 * element, so a tile registry it depended on would cycle
 * (chrome/features ⇄ DashboardPage). Architect-corrected seam.
 */

import type { ComponentType, LazyExoticComponent } from 'react';

export type TileSize = 'half' | 'full';
export type TileCategory = 'Work' | 'Business' | 'Content' | 'AI' | 'Operations';

/** Every tile component receives a compact flag (rendered denser at `half`). */
export interface DashboardTileProps {
  compact: boolean;
}

/** Build-time definition of a registrable tile. */
export interface DashboardTileDef {
  /** Stable, unique tile id (persisted in the layout). */
  id: string;
  /** English label; `labelKey` is the i18n key in the `dashboard` namespace. */
  label: string;
  labelKey: string;
  /** Short description for the customization picker. */
  descriptionKey: string;
  /** A `ui/icons` Lucide component. */
  icon: ComponentType<{ size?: number; className?: string }>;
  category: TileCategory;
  /** Reuse the existing tier gate ('workspace' = everyone; 'admin' = admins). */
  requiredTier: 'workspace' | 'admin';
  /** The feature-toggle id that gates this tile; absent ⇒ always available.
   *  The tile is absent from BOTH the grid and the picker when this is OFF. */
  owningFeatureToggle?: string;
  defaultEnabled: boolean;
  defaultOrder: number;
  defaultSize: TileSize;
  /** May the user toggle half↔full at runtime? */
  resizable: boolean;
  /** Show the per-tile refresh control. `false` for a tile that reads no data
   *  (ADR 0844 — the Ask composer), where "refresh" would do nothing. */
  refreshable?: boolean;
  /** Lazy component — registered eagerly (metadata), rendered lazily. */
  component: LazyExoticComponent<ComponentType<DashboardTileProps>>;
  /**
   * ADR 1031 — the i18n namespace `labelKey`/`descriptionKey` resolve in.
   * Absent ⇒ `dashboard` (every host tile). A feature-contributed tile
   * (`FrontendFeature.dashboardTiles`) names its own catalog here, because a
   * feature outside this repo cannot add keys to the `dashboard` one.
   */
  i18nNamespace?: string;
}

/** Core-shrink S8 — one first-party feature's tiles, listed in
 *  `features/dashboardTiles.registry.ts`. Every tile is gated on `featureId`'s own toggle. */
export interface FeatureDashboardTiles {
  featureId: string;
  tiles: readonly DashboardTileDef[];
}

/** ADR 1031 — the namespace a tile's label + description translate in. */
export function tileNamespace(def: Pick<DashboardTileDef, 'i18nNamespace'>): string {
  return def.i18nNamespace ?? 'dashboard';
}
