/**
 * ADR 1167 — Data Health admin surface. Superadmin only, read-only except for
 * the pause switch on background data conversions.
 *
 * Always-on (no toggle): it reports on the install it runs in and stores
 * nothing of its own, so there is no risk surface to gate and no tenant data to
 * tear down.
 *
 * @see docs/adr/1167-data-health.md
 */
import type { BackendFeature } from '../types.js';
import { registerDataHealthRoutes } from './routes.js';

export const dataHealthFeature: BackendFeature = {
  id: 'data-health',
  // ADR 1242 D8 — exactly the alerts subtree is public: its routes take the
  // alerts token (OPENWOP_ALERTS_TOKEN) and nothing else, and answer the app's
  // own 404 to anything else. `/data-health` and `/data-health/test-alert`
  // stay session-authenticated.
  publicPaths: ['/host/openwop-app/data-health/alerts'],
  registerRoutes: (deps) => registerDataHealthRoutes(deps),
};
