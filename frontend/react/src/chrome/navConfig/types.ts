/**
 * ADR 0139 — Configurable Navigation Menu: the override data model.
 *
 * The navigation is declared by `FEATURES[].nav` (chrome/features.tsx) — the
 * SUGGESTED defaults. A `MenuConfig` is a SPARSE overlay that re-groups
 * / re-orders / hides those declared items and renames/reorders/adds headers.
 * Three layers stack (`adopter` ← `tenant` ← `user`, ADR 1106 D2); empty
 * layers reproduce today's menu exactly (see `resolveNav` + its regression test).
 *
 * The `adopter` layer is build-time DATA from the adopter seam file
 * `src/adopter/menu.ts` (ADR 1031; loaded by `adopterMenu.ts`, absent upstream),
 * never a stored row. It alone may rename entries and give headers a catalog key
 * (`AdopterItemOverride` / `AdopterHeaderDef`); the stored layers stay closed to
 * those fields both server-side (`validateMenuConfig`) and in the resolver.
 *
 * Stored host-side under `/host/openwop-app/menu-config` (ADR 0139 Phase 2):
 * the `tenant` layer is superadmin-edited + shared; the `user` layer is the
 * caller's personalization. Per-browser section-collapse state is NOT here — it
 * lives in a cookie (`navCollapseCookie.ts`).
 */
import type { FeatureTier } from '../featureTypes.js';

/** A per-item override, keyed by the item's route `path` in `MenuConfig.items`.
 *  Every field is optional — a sparse patch over the declared `nav`. */
export interface ItemOverride {
  /** @deprecated Legacy persisted field. Ignored by the resolver because tier
   *  selects the route shell and authority boundary, not menu presentation. */
  tier?: FeatureTier;
  /** Re-home the item under a different header — stores a header **id**
   *  (built-in id = the declared group label; custom id = `hdr_*`). */
  group?: string;
  /** Position within its (possibly overridden) header. */
  order?: number;
  /** Hide the item from the menu (presentation only; the route still
   *  resolves). IGNORED for a `nav.lockVisible` entry (ADR 1106 D1), which can
   *  be moved but never hidden. */
  hidden?: boolean;
}

/** A header (nav category). Built-in headers only need an entry here when
 *  renamed or reordered; custom headers always have one. */
export interface HeaderDef {
  /** Stable key. Built-in = the declared group label ('Platform'); custom = `hdr_*`. */
  id: string;
  /** Which menu the header belongs to. */
  tier: FeatureTier;
  /** Display label override. When set, the literal wins over the i18n lookup
   *  (and over an adopter `labelKey`). */
  label?: string;
  /** Position among headers in its tier (falls back to GROUP_ORDER rank). */
  order?: number;
  /** True for a user/admin-created header (not one of the built-ins). */
  custom?: boolean;
}

/** One override layer. */
export interface MenuConfig {
  items: Record<string, ItemOverride>;
  headers: HeaderDef[];
}

/**
 * ADR 1106 D2 — an adopter-layer item override. The stored fields plus the
 * entry's words, which only the adopter layer may change. A rename replaces the
 * declared words as a pair: setting `label` and/or `labelKey` drops the declared
 * ones (a host `labelKey` would otherwise beat the adopter's literal), and the
 * same for `hint`/`hintKey`. Keys resolve in the `nav` namespace, where an
 * adopter feature's `navMessages` already land (`<feature id>.<key>`, ADR 0916).
 */
export interface AdopterItemOverride extends Omit<ItemOverride, 'tier'> {
  label?: string;
  labelKey?: string;
  hint?: string;
  hintKey?: string;
  /** Issue 7256 — more pages that light this entry, ADDED to the feature's own
   *  `activeFor` (e.g. an adopter's setup pages light "Projects"). A path covers
   *  every page under it. Highlight only: it opens and hides nothing. */
  activeFor?: string[];
  /** Issue 7256 — pages that must NOT light this entry, added to its own `notUnder`.
   *  `notUnder` wins over `activeFor`. */
  notUnder?: string[];
  /** ADR 1236 O2 — show this entry to host superadmins only. It can add the
   *  restriction and never lift a declared one, so the only value is `true`.
   *  Presentation: the page and its routes keep their own checks. */
  superadminOnly?: true;
}

/** ADR 1106 D2 — an adopter-layer header. Adds a catalog key for the header's
 *  title (`nav` namespace, as for items); a literal `label` from any layer wins. */
export interface AdopterHeaderDef extends HeaderDef {
  labelKey?: string;
}

/** The adopter layer: `ADOPTER_MENU` in `src/adopter/menu.ts`. */
export interface AdopterMenuConfig {
  items: Record<string, AdopterItemOverride>;
  headers: AdopterHeaderDef[];
}

export const EMPTY_ADOPTER_MENU: AdopterMenuConfig = { items: {}, headers: [] };

/** Both stored layers as returned by the combined GET. */
export interface MenuConfigBundle {
  tenant: MenuConfig;
  user: MenuConfig;
}

export const EMPTY_MENU_CONFIG: MenuConfig = { items: {}, headers: [] };
export const EMPTY_MENU_CONFIG_BUNDLE: MenuConfigBundle = {
  tenant: EMPTY_MENU_CONFIG,
  user: EMPTY_MENU_CONFIG,
};
