import { useEffect, useState } from 'react';
// ADR 1031 P2 — the composed features' lazy declarations, nav copy for this rail
// included, resolve (top-level await) before this chunk renders: no English flash.
import '../features/featureExtensions.js';
import { useTranslation } from 'react-i18next';
import { Link, Outlet, matchPath, useLocation } from 'react-router-dom';
import { setNavSource } from './navSource.js';
import { chromeFor, featureFor, navItemIsActive, FEATURES } from './features.js';
import { ChevronDownIcon, ChevronRightIcon } from '../ui/icons/index.js';
import { IconButton } from '../ui/IconButton.js';
import { useFeatureBadge, useFeatureLocked } from '../featureToggles/FeatureAccessContext.js';
import { useLockedNav } from '../featureToggles/lockedTargets.js';
import { useNavConfig, useResolvedNav } from './navConfig/NavConfigProvider.js';
import { readExpandedHeaders, toggleExpandedHeader } from './navConfig/navCollapseCookie.js';
import { isAdminCaller, useEffectiveAccessState } from '../client/useEffectiveAccess.js';
import { Button } from '../ui/Button.js';
import { StateCard } from '../ui/StateCard.js';
import { Skeleton } from '../ui/Skeleton.js';
import { ShieldIcon } from '../ui/icons/index.js';
import { Notice } from '../ui/Notice.js';
import { Tooltip } from '../ui/Tooltip.js';
import { recordRecentAdminDestination } from './adminRecents.js';
import { useMediaQuery } from '../ui/useMediaQuery.js';
import { AdminRouteProvider, type AdminParentRoute } from './AdminRouteContext.js';
import { NavRailItemContent, NavRailSection } from './NavRailPrimitives.js';
import { navGroupTitle, navHint, navLabel } from './navText.js';
import { adopterNav } from './navConfig/resolveNav.js';
import { opensWithoutAdmin } from './navConfig/navAuthority.js';
import { ADOPTER_MENU_LAYER } from './navConfig/adopterMenu.js';

const COLLAPSE_KEY = 'openwop.admin.railCollapsed';

/**
 * <AdminLayout> — the single Admin surface with its own embedded left rail
 * (white-label PRD §2: two-tier IA shipped as framework chrome, not a fork).
 *
 * Mounted as a PATHLESS layout route wrapping every admin-tier feature, so the
 * secondary admin rail stays pinned while you move between Organizations,
 * Keys, Capabilities, etc. The wrapped routes keep their original top-level
 * paths — existing deep links keep working; only the surrounding chrome
 * changes. Which routes render here is declared in the feature manifest
 * (`features.tsx` `tier: 'admin'`) — this component hard-codes nothing.
 *
 * The rail collapses to an icon strip (default expanded); the chevron toggle
 * persists the choice per browser.
 */
export function AdminLayout(): JSX.Element {
  const { t } = useTranslation('chrome');
  const { t: tn } = useTranslation('nav');
  const lockedFor = useLockedNav(useFeatureLocked(), t('navLocked'), 'admin-rail');
  const location = useLocation();
  const mobile = useMediaQuery('(max-width: 839px)') // ADR 1350 D1: the admin rail is a rail from 840px (expanded) up;
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; }
  });
  const toggle = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  };
  // DSA-026 (ADR 0510 Phase 7) — ≤860px the rail used to render as a wrapping
  // link CLOUD above the content. It is now a compact disclosure: one labeled
  // row naming the current admin destination; the sections expand on demand
  // and close again on navigation. Inline disclosure (aria-expanded), not a
  // modal drawer — no focus trap wanted.
  const [mobileOpen, setMobileOpen] = useState(false);
  // The effective admin rail (ADR 0139): declared nav overlaid with the menu
  // config + feature-gated by `resolveNav` (a `beta` feature renders a badge).
  const badgeFor = useFeatureBadge();
  const { admin: navGroups, degraded } = useResolvedNav();
  const navConfig = useNavConfig();
  // Per-section collapse (ADR 0139, inverted 2026-07-06: collapsed by default),
  // shared cookie with the workspace rail. Mirrors Sidebar: the active route's
  // group is revealed in state (mount + navigation), never written to the cookie.
  const activeGroupId = (): string | undefined =>
    navGroups.find((g) => g.items.some((item) => navItemIsActive(item, location.pathname)))?.id;
  const [expandedSections, setExpandedSections] = useState<Set<string>>(() => {
    const ids = readExpandedHeaders();
    const active = activeGroupId();
    if (active) ids.add(active);
    return ids;
  });
  const toggleSection = (id: string) => setExpandedSections(toggleExpandedHeader(id));
  // Close the mobile disclosure on NAVIGATION only — its own effect, keyed on
  // the pathname alone: `navGroups` below is identity-unstable per render, and
  // closing on it made the disclosure re-close the instant it opened.
  useEffect(() => { setMobileOpen(false); }, [location.pathname]);
  useEffect(() => {
    const active = activeGroupId();
    if (!active) return;
    setExpandedSections((prev) => (prev.has(active) ? prev : new Set(prev).add(active)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- activeGroupId derives from these two
  }, [location.pathname, navGroups]);
  // One bounded local recency projection for the Admin home. Record the
  // canonical manifest destination rather than the visited deep URL, and only
  // after it survives the effective access/toggle/menu resolver.
  const recentDestination = navGroups.flatMap((group) => group.items)
    .find((item) => navItemIsActive(item, location.pathname))?.to;
  useEffect(() => {
    if (recentDestination) recordRecentAdminDestination(recentDestination);
  }, [recentDestination]);
  /** The current destination's nav label — the mobile disclosure row names
   *  where you ARE, so the collapsed state is informative, not a bare menu. */
  const currentItemLabel = (): string | undefined => {
    for (const g of navGroups) {
      const hit = g.items.find((item) => navItemIsActive(item, location.pathname));
      if (hit) return navLabel(hit, tn);
    }
    return undefined;
  };
  // Width chrome still derives from the manifest: a `narrow` admin page (CLI,
  // demo-data) keeps its reading width inside the admin content column.
  const narrow = chromeFor(location.pathname) === 'narrow';
  const parentRoute = (() : AdminParentRoute | null => {
    const current = FEATURES.find((feature) => matchPath({ path: feature.path, end: true }, location.pathname));
    if (!current?.parentPath) return null;
    const parent = FEATURES.find((feature) => feature.path === current.parentPath);
    if (!parent?.nav || parent.tier !== 'admin') return null;
    // ADR 1106 D2 — the breadcrumb names the parent as the rail does (an adopter rename included).
    const words = adopterNav(parent.nav, ADOPTER_MENU_LAYER.items[parent.path]);
    return { path: parent.path, ...(words.label !== undefined ? { label: words.label } : {}), ...(words.labelKey ? { labelKey: words.labelKey } : {}) };
  })();
  // ADR 0203 — admin-tier PAGE enforcement (ADM-8). Presentation-only (every
  // backend route 403s on its own); the ONE layout wrapping all admin routes,
  // so present and future admin pages are covered with zero per-page wiring.
  // Unresolved → quiet loading (no deny flash); resolved non-admin → honest
  // StateCard, no redirect (deep links stay shareable; the auth-change
  // re-resolve lands an admin who signs in on this URL correctly). Demo host
  // unaffected (anon resolves basis:'tenant-owner' server-side).
  const { access, resolved, failed, retry } = useEffectiveAccessState();
  if (failed) {
    return (
      <div className="admin-shell">
        <div className="admin-content">
          <StateCard
            icon={<ShieldIcon size={20} />}
            title={t('adminAccessReadFailedTitle')}
            body={t('adminAccessReadFailedBody')}
            action={<Button variant="secondary" onClick={retry}>{t('common:retry')}</Button>}
            announce
          />
        </div>
      </div>
    );
  }
  if (!resolved) {
    // UXDEF-2 — a visible skeleton beats a momentarily blank shell on slow
    // networks (one resolve per page load; usually sub-100ms).
    return (
      <div className="admin-shell admin-shell--bare" aria-busy="true">
        <div className="admin-content" role="status" aria-label={t('common:loading')}>
          <Skeleton width="40%" height={20} />
          <div className="u-mt-3"><Skeleton width="100%" height={14} /></div>
          <div className="u-mt-2"><Skeleton width="80%" height={14} /></div>
          <span className="sr-only">{t('common:loading')}</span>
        </div>
      </div>
    );
  }
  // ADR 1377 item 8: a screen that opens for a right of its own, and only that one. No admin rail.
  if (!isAdminCaller(access) && opensWithoutAdmin(featureFor(location.pathname), access)) {
    return (
      <div className="admin-shell admin-shell--bare">
        <div className={narrow ? 'admin-content admin-content--narrow' : 'admin-content'}><Outlet /></div>
      </div>
    );
  }
  if (!isAdminCaller(access)) {
    return (
      <div className="admin-shell admin-shell--bare">
        <div className="admin-content">
          <StateCard
            icon={<ShieldIcon size={20} />}
            title={t('adminAccessRequiredTitle')}
            body={t('adminAccessRequiredBody')}
          />
        </div>
      </div>
    );
  }
  return (
    <div className={`admin-shell${collapsed ? ' is-collapsed' : ''}${mobileOpen ? ' is-mobile-nav-open' : ''}`}>
      <aside className="admin-rail" aria-label={t('adminSections')}>
        {/* Under 840px only (CSS-hidden wider): the compact disclosure row. */}
        <button
          type="button"
          className="admin-rail-mobile-toggle u-fw-600"
          aria-expanded={mobileOpen}
          aria-controls="admin-rail-nav"
          onClick={() => setMobileOpen((v) => !v)}
        >
          <span className="admin-rail-mobile-current">
            {tn('groupAdmin', { defaultValue: 'Admin' })}
            {currentItemLabel() ? <> · {currentItemLabel()}</> : null}
          </span>
          <span className={`admin-nav-group-chevron${mobileOpen ? '' : ' is-collapsed'}`} aria-hidden><ChevronDownIcon size={14} /></span>
        </button>
        <div className="admin-rail-head">
          {!collapsed && <div className="admin-rail-title">{tn('groupAdmin', { defaultValue: 'Admin' })}</div>}
          <IconButton
            className="admin-rail-toggle"
            onClick={toggle}
            label={collapsed ? t('expandAdminMenu') : t('collapseAdminMenu')}
            aria-pressed={collapsed}
            title={collapsed ? t('expand') : t('collapse')}
            icon={<ChevronRightIcon size={16} />}
          />
        </div>
        <nav id="admin-rail-nav" aria-label={t('adminSections')}>
          {navGroups.map((group) => {
            const isRoot = group.id === 'Admin';
            const title = navGroupTitle(group, tn);
            // The root 'Admin' group (Overview) is header-less + never collapses
            // (the rail title already names the tier). Section toggles also hide
            // when the rail collapses to the icon strip.
            // Desktop collapse is an icon strip (all destination icons remain
            // reachable). Mobile is a labeled accordion and must not inherit
            // that desktop preference, or every item opens without headings.
            const sectionCollapsed = !isRoot && (mobile || !collapsed) && !expandedSections.has(group.id);
            return (
            <NavRailSection key={group.id} classPrefix="admin-nav" title={title} showHeader={!isRoot && (mobile || !collapsed)} collapsed={sectionCollapsed} onToggle={() => toggleSection(group.id)}>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = navItemIsActive(item, location.pathname);
                  const badge = badgeFor(item.featureId);
                  const locked = lockedFor(item.featureId);
                  const label = navLabel(item, tn);
                  const tooltip = locked ? locked.label : collapsed
                    ? label
                    : (navHint(item, tn));
                  return (
                    <li key={item.to}>
                      <Tooltip text={tooltip} disabled={!collapsed}>
                      <Link
                        to={locked ? locked.to : item.to}
                        onClick={() => { setNavSource('admin-rail'); locked?.onClick(); }}
                        className={`admin-nav-link${active && !locked ? ' is-active' : ''}`}
                        {...(active && !locked ? { 'aria-current': 'page' as const } : {})}
                        aria-label={collapsed ? label : undefined}
                        title={!collapsed ? tooltip : undefined}
                      >
                        <NavRailItemContent classPrefix="admin-nav" icon={<Icon size={24} />} label={label} locked={!!locked} lockedLabel={locked?.label ?? ''} badge={badge} compact={collapsed && !mobile} />
                      </Link>
                      </Tooltip>
                    </li>
                  );
                })}
            </NavRailSection>
            );
          })}
        </nav>
      </aside>
      <div className={narrow ? 'admin-content admin-content--narrow' : 'admin-content'}>
        {degraded ? (
          <Notice variant="warning" announce={t('adminNavDegraded')}>
            <span>{t('adminNavDegraded')}</span>
            <Button variant="secondary" size="sm" onClick={navConfig.reload} loading={navConfig.loading}>{t('common:retry')}</Button>
          </Notice>
        ) : null}
        {navGroups.length === 0 ? <StateCard title={t('adminNavEmptyTitle')} body={t('adminNavEmptyBody')} /> : null}
        <AdminRouteProvider parent={parentRoute}><Outlet /></AdminRouteProvider>
      </div>
    </div>
  );
}
