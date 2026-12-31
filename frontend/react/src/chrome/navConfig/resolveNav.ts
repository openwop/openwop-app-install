/**
 * ADR 0139 — the pure navigation resolver.
 *
 * `resolveNav` overlays an (adopter ← tenant ← user) `MenuConfig` on the declared
 * `FEATURES` nav (ADR 1106 D2 added the adopter base layer) and returns the grouped, ordered workspace + admin rails. It
 * does NOT re-implement grouping: it applies the sparse overrides, re-runs the
 * feature-toggle hard gate, then routes through the ONE shared `navGroups`
 * primitive (chrome/features.tsx) before applying header rename/reorder. With
 * empty layers + allow-all access it reproduces today's `WORKSPACE_NAV` /
 * `ADMIN_NAV_GROUPS` exactly (pinned by resolveNav.test.ts).
 */
import type { FeatureNav, FeatureRoute, FeatureTier } from '../featureTypes.js';
import { navGroups, groupRank, type NavGroup } from '../features.js';
import { visibleHubRoutes } from '../hubProjection.js';
import {
  EMPTY_ADOPTER_MENU, EMPTY_MENU_CONFIG,
  type AdopterHeaderDef, type AdopterItemOverride, type AdopterMenuConfig, type HeaderDef, type ItemOverride, type MenuConfig,
} from './types.js';

export interface ResolvedNav {
  workspace: NavGroup[];
  admin: NavGroup[];
  /** ADR 0641 — the `site` rail: product surfaces at clean root URLs, rendered
   *  by <SiteShell> instead of the workspace <Sidebar>.
   *
   *  This is the concrete form of ADR 0641's withdrawal of `cms.menu`. That
   *  decision claimed a new entity was needed because "all six destinations are
   *  feature routes, not pages" — true, and an argument for THIS manifest rather
   *  than for a second store. Site nav is derived from the same `FEATURES`
   *  declarations the workspace rail reads, through the same `access()` gate, so
   *  `featureId` gating and `hiddenWhenFeature` are inherited rather than
   *  restated. A second per-tenant menu record would be a second owner of "is
   *  this destination live for this tenant", and two owners of one fact drift. */
  site: NavGroup[];
}

/** Visibility predicate — mirrors the rails' `isVisible`: core items (no
 *  `featureId`) always pass; gated items pass only when enabled. */
export type AccessPredicate = (featureId?: string) => boolean;

export interface ResolveNavInput {
  features: FeatureRoute[];
  /** ADR 1106 D2 — the adopter's build-time base layer (`src/adopter/menu.ts`).
   *  The only layer whose renames and header `labelKey`s are honoured. */
  adopter?: AdopterMenuConfig;
  tenant?: MenuConfig;
  user?: MenuConfig;
  access: AccessPredicate;
  /** ADR 0419 — whether a feature is LOCKED for the caller (toggle on, plan does
   *  not entitle it). Omitted ⇒ nothing is locked. A locked entry still shows
   *  (with a lock that upsells), but it never SUBSUMES another entry: see the
   *  inverse gate in `resolveNav`. */
  locked?: AccessPredicate;
  /** Caller authority projected into navigation. Omit for declared/default
   *  catalogs and tests that intentionally inspect the complete manifest. */
  authority?: NavAuthority;
}

export interface NavAuthority {
  admin: boolean;
  superadmin: boolean;
  scopes: readonly string[];
  /** Held in at least one organization: what opens a route that `opensFor` a right. */
  holds?: (scope: string) => boolean;
}

/** The person has this admin entry by a right of their own (`opensFor`), not as an admin. */
export const heldByRight = (f: FeatureRoute, authority?: NavAuthority): boolean =>
  f.tier === 'admin' && authority !== undefined && !authority.admin
  && f.opensFor !== undefined && f.opensFor !== 'admin-only' && authority.holds?.(f.opensFor) === true;

/** One presentation-only authority predicate shared by the resolver and menu
 * editor. Omitted authority means "inspect the complete declared catalog". */
export function authorityAllows(f: FeatureRoute, authority?: NavAuthority): boolean {
  if (!authority) return true;
  if (f.tier === 'admin' && !authority.admin && !heldByRight(f, authority)) return false;
  if (f.nav?.superadminOnly && !authority.superadmin) return false;
  if (f.nav?.requiredScope && !authority.superadmin && !authority.scopes.includes(f.nav.requiredScope)) return false;
  return true;
}

/**
 * ADR 1236 O2 — the declared entries with the adopter's `superadminOnly` added. It is
 * folded into the declaration, before `authorityAllows` runs, so every reader of that
 * predicate narrows the same way and a stored layer, which is only read later, cannot
 * lift it. It never removes a declared restriction. Idempotent.
 */
export function adopterNarrowed(features: FeatureRoute[], adopter: AdopterMenuConfig): FeatureRoute[] {
  if (!Object.values(adopter.items).some((ov) => ov.superadminOnly)) return features;
  return features.map((f) => (f.nav && adopter.items[f.path]?.superadminOnly ? { ...f, nav: { ...f.nav, superadminOnly: true } } : f));
}

/** Merge layers into one effective config, lowest first (a later layer wins,
 *  per field): `mergeLayers(adopter, tenant, user)`. */
export function mergeLayers(...layers: MenuConfig[]): MenuConfig {
  const items: Record<string, ItemOverride> = {};
  const headers = new Map<string, HeaderDef>();
  for (const layer of layers) {
    for (const [path, ov] of Object.entries(layer.items)) items[path] = { ...items[path], ...ov };
    for (const h of layer.headers) headers.set(h.id, { ...headers.get(h.id), ...h });
  }
  return { items, headers: [...headers.values()] };
}

/**
 * The effective placement of the three layers, `adopter ← tenant ← user`. The
 * Menu settings editor reads this same merge, so what it shows and what the rails
 * render cannot differ. Entry and header WORDS are never read from it: they come
 * from the adopter layer object alone (`adopterNav`, `adopterHeaderKeys`), so a
 * stored row cannot rename anything whatever it holds.
 */
export function effectiveMenuConfig(adopter: AdopterMenuConfig, ...stored: MenuConfig[]): MenuConfig {
  return mergeLayers(adopter, ...stored);
}

/**
 * ADR 1106 D2 — apply an adopter rename to a declared nav entry. Setting
 * `label` and/or `labelKey` replaces the declared label PAIR (a declared host
 * key would otherwise beat an adopter literal); `hint`/`hintKey` likewise. The
 * pages that light the entry (`activeFor`, `notUnder`) are added to its own. An
 * override with none of these returns the entry unchanged.
 */
export function adopterNav(nav: FeatureNav, ov: AdopterItemOverride | undefined): FeatureNav {
  if (!ov) return nav;
  const renamesLabel = ov.label !== undefined || ov.labelKey !== undefined;
  const renamesHint = ov.hint !== undefined || ov.hintKey !== undefined;
  if (!renamesLabel && !renamesHint && !ov.activeFor && !ov.notUnder) return nav;
  const out: FeatureNav = { ...nav };
  if (ov.activeFor) out.activeFor = [...(nav.activeFor ?? []), ...ov.activeFor];
  if (ov.notUnder) out.notUnder = [...(nav.notUnder ?? []), ...ov.notUnder];
  if (renamesLabel) {
    delete out.label; delete out.labelKey;
    if (ov.label !== undefined) out.label = ov.label;
    if (ov.labelKey !== undefined) out.labelKey = ov.labelKey;
  }
  if (renamesHint) {
    delete out.hint; delete out.hintKey;
    if (ov.hint !== undefined) out.hint = ov.hint;
    if (ov.hintKey !== undefined) out.hintKey = ov.hintKey;
  }
  return out;
}

/**
 * Apply header rename + reorder on top of grouped output. Renamed headers carry
 * the literal label (and `custom: true` so the consumer skips the i18n lookup);
 * group order honours an override's `order`, falling back to GROUP_ORDER rank.
 * Stable sort keeps equal ranks in their incoming (navGroups) order.
 */
function applyHeaderOverrides(groups: NavGroup[], headers: Map<string, HeaderDef>, labelKeys: ReadonlyMap<string, string>): NavGroup[] {
  const decorated = groups.map((g) => {
    const h = headers.get(g.id);
    if (h?.label != null && h.label !== '') {
      return { ...g, label: h.label, custom: true };
    }
    // ADR 1106 D2 — an adopter header key, read by `navGroupTitle` (navText.ts).
    const key = labelKeys.get(g.id);
    if (key) return { ...g, labelKey: key };
    return g;
  });
  const rankOf = (id: string): number => {
    const o = headers.get(id)?.order;
    return o === undefined ? groupRank(id) : o;
  };
  // index map preserves the pre-sort order as the stable tiebreak.
  const idx = new Map(decorated.map((g, i) => [g, i] as const));
  return [...decorated].sort((a, b) => {
    const d = rankOf(a.id) - rankOf(b.id);
    return d !== 0 ? d : (idx.get(a) ?? 0) - (idx.get(b) ?? 0);
  });
}

/**
 * Resolve the effective navigation. Pure: no DOM / cookie / network access.
 */
export function resolveNav({ features: declared, adopter = EMPTY_ADOPTER_MENU, tenant = EMPTY_MENU_CONFIG, user = EMPTY_MENU_CONFIG, access, locked = () => false, authority }: ResolveNavInput): ResolvedNav {
  const features = adopterNarrowed(declared, adopter);
  const merged = effectiveMenuConfig(adopter, tenant, user);
  // ADR 1154 D9 (correction 2026-12-22) — a console entry with
  // `requiresHubMember` shows only while its console has a tab the caller can see.
  const hasHubMember = (f: FeatureRoute): boolean =>
    !f.nav?.requiresHubMember
    || visibleHubRoutes(features, access, authority ? authority.admin : true, f.nav.requiresHubMember).length > 0;
  // An entry the caller can actually open: toggle on, not locked, allowed by
  // authority, and (for a console) not empty.
  const usable = (f: FeatureRoute): boolean =>
    !!f.nav && authorityAllows(f, authority)
    && (!f.nav.featureId || (access(f.nav.featureId) && !locked(f.nav.featureId)))
    && hasHubMember(f);
  // The inverse gate hides an entry only when the entry that subsumes it is
  // usable. Before this, a LOCKED Campaign Studio entry (plan without Marketing)
  // still hid Operations and Playbooks, which no bundle sells, so they could not
  // be reached from the menu at all.
  const subsumed = (featureId: string): boolean => {
    const replacers = features.filter((r) => r.nav?.featureId === featureId);
    if (replacers.length === 0) return access(featureId) && !locked(featureId);
    return replacers.some(usable);
  };
  const knownHeaderIds = new Set(merged.headers.map((h) => h.id));

  const effective: FeatureRoute[] = [];
  for (const f of features) {
    if (!f.nav) continue;
    // Route tier is an authorization boundary (ADR 0203), not a menu-layout
    // preference. Project that same boundary into every navigation consumer.
    if (!authorityAllows(f, authority)) continue;
    // 1. feature-toggle HARD gate — runs before any override; a `hidden:false`
    //    can never reveal a disabled feature.
    if (f.nav.featureId && !access(f.nav.featureId)) continue;
    // 1b. inverse gate (ADR 0144) — hide an item that a DIFFERENT enabled feature
    //     has subsumed (the Access Hub collapsing the Access & data entries). A
    //     positive "hide when X is on" check; the route still resolves.
    if (f.nav.hiddenWhenFeature && subsumed(f.nav.hiddenWhenFeature)) continue;
    // 1c. ADR 1154 D9 — a console entry with no visible tab is not shown.
    if (!hasHubMember(f)) continue;

    const ov = merged.items[f.path] ?? {};
    // 2. hide override — applies to every entry except the ADR 1106 D1 lock set.
    if (ov.hidden && !f.nav.lockVisible) continue;

    // 2b. An admin screen this person has by a right of its own stands in the workspace menu.
    //     The admin rail's arrangement (its groups and order) does not apply there.
    if (heldByRight(f, authority)) {
      if (f.nav.forOthers) effective.push({ ...f, tier: 'workspace', nav: { ...adopterNav({ ...f.nav, ...f.nav.forOthers }, adopter.items[f.path]) } });
      continue;
    }

    // 3. group override — a stale id pointing at a deleted header falls back to
    //    the declared group (the item is never dropped). A built-in group id is
    //    always valid (it's a declared label); a custom id must still exist.
    const declaredGroup = f.nav.group;
    const wantGroup = ov.group;
    const groupEff =
      wantGroup && (wantGroup === declaredGroup || knownHeaderIds.has(wantGroup) || !isCustomId(wantGroup))
        ? wantGroup
        : declaredGroup;
    const orderEff = ov.order ?? f.nav.order;

    // exactOptionalPropertyTypes: only set `order` when defined (never `: undefined`).
    // 4. words and highlight paths — adopter layer only (ADR 1106 D2, issue 7256).
    const navEff = { ...adopterNav(f.nav, adopter.items[f.path]), group: groupEff, ...(orderEff !== undefined ? { order: orderEff } : {}) };
    // A saved legacy `tier` override is deliberately ignored. The declared
    // tier selects the route shell and its authority gate; menu configuration
    // may arrange a route only inside that boundary.
    effective.push({ ...f, nav: navEff });
  }

  const headerMap = new Map(merged.headers.map((h) => [h.id, h] as const));
  const wsHeaders = filterByTier(headerMap, 'workspace');
  const adHeaders = filterByTier(headerMap, 'admin');

  const siteHeaders = filterByTier(headerMap, 'site');

  return {
    workspace: applyHeaderOverrides(navGroups(effective.filter((f) => f.tier === 'workspace')), wsHeaders, adopterHeaderKeys(adopter.headers, 'workspace')),
    admin: applyHeaderOverrides(navGroups(effective.filter((f) => f.tier === 'admin')), adHeaders, adopterHeaderKeys(adopter.headers, 'admin')),
    site: applyHeaderOverrides(navGroups(effective.filter((f) => f.tier === 'site')), siteHeaders, adopterHeaderKeys(adopter.headers, 'site')),
  };
}

/** A custom (user-created) header id is namespaced `hdr_*`; everything else is a
 *  built-in group label. */
export function isCustomId(id: string): boolean {
  return id.startsWith('hdr_');
}

/** Allocate a fresh custom header id. Caller supplies existing ids + a counter
 *  seed (kept deterministic for testability — no Date.now/Math.random). */
export function nextHeaderId(existing: Iterable<string>): string {
  let n = 1;
  const set = new Set(existing);
  while (set.has(`hdr_${n}`)) n += 1;
  return `hdr_${n}`;
}

/** The adopter's header `labelKey`s in one tier, by header id. */
export function adopterHeaderKeys(headers: readonly AdopterHeaderDef[], tier: FeatureTier): Map<string, string> {
  return new Map(headers.flatMap((h) => (h.labelKey && h.tier === tier ? [[h.id, h.labelKey] as const] : [])));
}

function filterByTier(headers: Map<string, HeaderDef>, tier: FeatureTier): Map<string, HeaderDef> {
  const out = new Map<string, HeaderDef>();
  for (const [id, h] of headers) if (h.tier === tier) out.set(id, h);
  return out;
}
