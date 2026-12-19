import { FEATURES } from '../../chrome/features.js';
import { resolveNav, type AccessPredicate, type NavAuthority, type ResolvedNav } from '../../chrome/navConfig/resolveNav.js';
import { EMPTY_MENU_CONFIG, type AdopterMenuConfig, type MenuConfig, type MenuConfigBundle } from '../../chrome/navConfig/types.js';

export type MenuPreviewScope = 'user' | 'tenant';

/** Preview through the production resolver. Tenant previews intentionally omit
 * the current operator's personal overlay: this is what everyone will inherit.
 * The adopter base layer (ADR 1106 D2) sits under both. */
export function resolveMenuPreview(scope: MenuPreviewScope, working: MenuConfig, bundle: MenuConfigBundle, access: AccessPredicate, authority: NavAuthority, adopter: AdopterMenuConfig): ResolvedNav {
  return resolveNav({
    features: FEATURES,
    adopter,
    tenant: scope === 'tenant' ? working : bundle.tenant,
    user: scope === 'tenant' ? EMPTY_MENU_CONFIG : working,
    access,
    authority,
  });
}
