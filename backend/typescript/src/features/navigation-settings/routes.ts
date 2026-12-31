/**
 * ADR 0139 — navigation-settings routes (host-extension, non-normative).
 *
 *   GET    /v1/host/openwop-app/menu-config         → { tenant, user }
 *   PUT    /v1/host/openwop-app/menu-config/tenant  → set the shared default (superadmin)
 *   PUT    /v1/host/openwop-app/menu-config/me      → set the caller's personalization
 *
 * The tenant layer is the workspace-wide default a superadmin curates (keyed by
 * the caller's tenant — `tenantOf(req)`; it needs no resolved *user*, so it works
 * for both a superadmin user and the admin bearer). The `me` layer is the caller's
 * own arrangement (needs a resolved user). GET returns both, and is open to any
 * authenticated principal (a signed-in user OR a superadmin bearer) — never to an
 * anonymous caller. Tenant isolation is structural: every key embeds the tenant.
 *
 * @see docs/adr/0139-configurable-navigation-menu.md
 */
import type { Request } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { tenantOf } from '../featureRoute.js';
import { requireSuperadmin } from '../../host/superadmin.js';
import type { User } from '../users/usersService.js';
import { bundleTag, getBundle, getTenantBundle, putTenantConfig, putUserConfig, tenantConfigVersion, tenantVersionOf, validateMenuConfig } from './service.js';
import type { MenuConfigBundle } from './types.js';

/** Resolve the caller's user, or null when there is no user identity (e.g. the
 *  superadmin bearer). Never throws for the no-user case. */
async function tryResolveUser(req: Request): Promise<User | null> {
  try {
    return await resolveCallerUser(req);
  } catch {
    return null;
  }
}

export function registerNavigationSettingsRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/menu-config';

  app.get(BASE, async (req, res, next) => {
    try {
      const user = await tryResolveUser(req);
      // CHN-6: the ETag carries the tenant-layer version, so an editor can round-trip it via
      // If-Match on the next PUT, and a hash of the whole answer, the caller's own layer included.
      const version = await tenantConfigVersion(tenantOf(req));
      const answer = (bundle: MenuConfigBundle): void => { res.setHeader('ETag', bundleTag(version, bundle)); res.json(bundle); };
      if (user) {
        answer(await getBundle(tenantOf(req), user.userId, user.tenantId));
      } else {
        // No durable user — an anonymous session, or a superadmin bearer with
        // no user identity: the caller's OWN tenant layer only. Menu config is
        // presentation preference, not a secret; the nav rail reads it on every
        // paint, so anonymous sessions get their (empty) own layer instead of a
        // 401 per page (day-1 UX P2 — anon console noise). Writes stay gated.
        answer(await getTenantBundle(tenantOf(req)));
      }
    } catch (err) { next(err); }
  });

  app.put(`${BASE}/tenant`, async (req, res, next) => {
    try {
      requireSuperadmin(req, 'Editing the workspace default menu layout');
      const config = validateMenuConfig((req.body as { config?: unknown })?.config);
      // The workspace the operator is in, the same one every GET in it reads. Not the resolved
      // user's tenant: that is their own home, where no colleague looks (ADR 0139 correction).
      const user = await tryResolveUser(req);
      const tenantId = tenantOf(req);
      // CHN-6: honor an optional If-Match (the ETag from GET) for optimistic concurrency.
      // Absent → legacy last-writer-wins; present → a stale/racing write is 409'd.
      const ifMatch = req.header('If-Match');
      const expectedVersion = ifMatch === undefined ? undefined : tenantVersionOf(ifMatch);
      const version = await putTenantConfig(tenantId, user?.userId ?? 'superadmin', config, expectedVersion);
      res.setHeader('ETag', JSON.stringify(version));
      res.json({ config });
    } catch (err) { next(err); }
  });

  app.put(`${BASE}/me`, async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const config = validateMenuConfig((req.body as { config?: unknown })?.config);
      await putUserConfig(user.tenantId, user.userId, config);
      res.json({ config });
    } catch (err) { next(err); }
  });
}
