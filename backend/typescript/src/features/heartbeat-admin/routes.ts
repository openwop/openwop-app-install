/**
 * ADR 0318 — heartbeat admin settings routes (superadmin only, host-extension).
 *
 *   GET  /host/openwop-app/heartbeat/settings   → saved config + live effective state
 *   PUT  /host/openwop-app/heartbeat/settings   → upsert (validated)
 *
 * Non-normative host-extension namespace — never touches the OpenWOP wire, so no
 * RFC. Gated by `requireSuperadmin` exactly like feature-toggles / navigation-settings.
 */
import { createLogger } from '../../observability/logger.js';
import { requireSuperadmin } from '../../host/superadmin.js';
import { requireFeatureEnabled } from '../featureRoute.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { getView, saveConfig, validateConfig } from './service.js';

const log = createLogger('features.heartbeatAdmin');
// ADR 0812 P3b — registered unversioned.
const BASE = '/host/openwop-app/heartbeat/settings';

export function registerHeartbeatAdminRoutes(deps: RouteDeps): void {
  const { app } = deps;

  app.get(BASE, async (req, res, next) => {
    try {
      requireSuperadmin(req);
      // Core-shrink W1b (ADR 1241): operators first, then the console's own toggle.
      await requireFeatureEnabled(req, 'heartbeat-admin', 'Heartbeat settings');
      res.json(await getView());
    } catch (err) {
      next(err);
    }
  });

  app.put(BASE, async (req, res, next) => {
    try {
      requireSuperadmin(req);
      // Core-shrink W1b (ADR 1241): operators first, then the console's own toggle.
      await requireFeatureEnabled(req, 'heartbeat-admin', 'Heartbeat settings');
      const config = validateConfig(req.body);
      const saved = await saveConfig(config, req.userId ?? 'admin'); // census wave G: the acting user's id, not the caller's tenant id
      log.info('heartbeat_admin_saved', {
        status: saved.status,
        hostDefaultIntervalMs: saved.hostDefaultIntervalMs,
        enabledUntil: saved.enabledUntil,
        runBudgetPerHour: saved.runBudgetPerHour,
      });
      res.json(await getView());
    } catch (err) {
      next(err);
    }
  });
}
