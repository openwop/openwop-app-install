/**
 * The workspace-settings index (ADR 0396, addition 2026-12-22): which existing
 * settings pages it lists, and which of them the caller can open. It holds no
 * setting and no state; every page keeps its own route, owner and access check.
 *
 * WHY NOT `useResolvedNav` (the ADR's wording). It drops entries hidden in Menu
 * settings, and hiding an entry does not close its page. The panel passes
 * `useOpenableNav`: the same gates, no menu layer. Even that is not enough alone.
 * Four of the listed pages can be missing from the menu while the caller can open them: `/orgs`,
 * `/connections` and `/access/api-keys` have no menu entry (they are Access Hub
 * tabs), and `/campaign-ops` drops its entry when the Campaign Studio console is
 * on. A menu-only filter would hide them from every admin. So a page counts as
 * openable when the menu OR the tab projection of its console contains it. Both
 * apply the same feature-toggle and admin-tier gates.
 */
import { FEATURES } from '../../chrome/features.js';
import { visibleHubRoutes } from '../../chrome/hubProjection.js';
import type { ResolvedNav } from '../../chrome/navConfig/resolveNav.js';

export interface WorkspaceSettingsLink {
  to: string;
  /** i18n keys in the `settings-shell` namespace, never literals. */
  titleKey: string;
  hintKey: string;
}

export interface WorkspaceSettingsSection {
  id: 'people' | 'clients' | 'channels' | 'records';
  titleKey: string;
  links: readonly WorkspaceSettingsLink[];
}

export const WORKSPACE_SETTINGS: readonly WorkspaceSettingsSection[] = [
  {
    id: 'people', titleKey: 'ws_people', links: [
      { to: '/users', titleKey: 'ws_users', hintKey: 'ws_usersHint' },
      { to: '/orgs', titleKey: 'ws_orgs', hintKey: 'ws_orgsHint' },
      { to: '/access/api-keys', titleKey: 'ws_apiKeys', hintKey: 'ws_apiKeysHint' },
    ],
  },
  {
    id: 'clients', titleKey: 'ws_clients', links: [
      { to: '/campaign-ops', titleKey: 'ws_clientSetup', hintKey: 'ws_clientSetupHint' },
      { to: '/brand', titleKey: 'ws_brand', hintKey: 'ws_brandHint' },
      { to: '/domains', titleKey: 'ws_domains', hintKey: 'ws_domainsHint' },
    ],
  },
  {
    id: 'channels', titleKey: 'ws_channels', links: [
      { to: '/connections', titleKey: 'ws_connections', hintKey: 'ws_connectionsHint' },
      { to: '/email', titleKey: 'ws_email', hintKey: 'ws_emailHint' },
    ],
  },
  {
    id: 'records', titleKey: 'ws_records', links: [
      { to: '/billing', titleKey: 'ws_billing', hintKey: 'ws_billingHint' },
      { to: '/consent', titleKey: 'ws_consent', hintKey: 'ws_consentHint' },
      { to: '/feature-toggles', titleKey: 'ws_features', hintKey: 'ws_featuresHint' },
      { to: '/audit-log', titleKey: 'ws_auditLog', hintKey: 'ws_auditLogHint' },
    ],
  },
];

/** The sections holding at least one page the caller can open, with only those pages.
 *  `nav` is `useOpenableNav()`, not the menu as arranged. */
export function openableWorkspaceSettings(
  nav: Pick<ResolvedNav, 'workspace' | 'admin'>,
  isVisible: (featureId?: string) => boolean,
  isAdmin: boolean,
): WorkspaceSettingsSection[] {
  const paths = new Set([
    ...[...nav.workspace, ...nav.admin].flatMap((group) => group.items.map((item) => item.to)),
    ...(['access', 'campaigns'] as const).flatMap((hub) => visibleHubRoutes(FEATURES, isVisible, isAdmin, hub).map((route) => route.path)),
  ]);
  return WORKSPACE_SETTINGS
    .map((section) => ({ ...section, links: section.links.filter((l) => paths.has(l.to)) }))
    .filter((section) => section.links.length > 0);
}

/** The feature whose plan lock covers a page: the key App.tsx's `EntitlementGuard` uses. */
export function lockFeatureOf(path: string): string | undefined {
  const route = FEATURES.find((f) => f.path === path);
  return route?.ownerFeatureId ?? route?.nav?.featureId;
}
