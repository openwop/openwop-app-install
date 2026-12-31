/** The caller's access as the menus, the admin layout and the menu editor read it: one copy. */
import type { EffectiveAccess } from '../../client/accessClient.js';
import { holdsSomewhere, isAdminCaller } from '../../client/useEffectiveAccess.js';
import type { FeatureRoute } from '../featureTypes.js';
import type { NavAuthority } from './resolveNav.js';

export const navAuthorityOf = (access: EffectiveAccess): NavAuthority => ({
  admin: isAdminCaller(access),
  superadmin: access.superadmin === true,
  scopes: access.scopes,
  holds: (scope) => holdsSomewhere(access, scope),
});

/** May this person, who is no administrator, open this admin screen? */
export const opensWithoutAdmin = (f: Pick<FeatureRoute, 'opensFor'> | null, access: EffectiveAccess): boolean =>
  f?.opensFor !== undefined && f.opensFor !== 'admin-only' && holdsSomewhere(access, f.opensFor);
