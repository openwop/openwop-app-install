/**
 * ADR 0318 — Heartbeat admin settings.
 *
 * A superadmin-owned host-wide control for the ADR 0313 autonomous work loop:
 * a master on/off, an auto-disabling "run for N hours" window, an editable
 * host-default cadence, and a runtime run-budget override — all without a
 * redeploy (turning the `OPENWOP_HEARTBEAT_DEFAULT_MS` env into a stored setting).
 *
 * Originally always-on (no toggle): with no saved config the loop inherits the env default
 * exactly as before, so there is no risk surface to gate.
 *
 * Core-shrink W1b (ADR 1241 P5, 2026-12-16): no longer always-on. It left core for the
 * non-sellable `operator-console` grouping and gained a toggle (default ON, today's
 * state). The toggle gates the console's routes and nav; the seam stays wired, so a
 * workspace turning it off never changes what the loop resolves to.
 *
 * The feature registers
 * its resolver into the core `registerHeartbeatConfigProvider` seam at boot —
 * core never imports the feature (the ADR 0313 `registerAgentTurnFallback` pattern).
 *
 * @see docs/adr/0318-heartbeat-admin-settings.md
 */
import type { BackendFeature } from '../types.js';
import { registerHeartbeatConfigProvider } from '../../host/heartbeatService.js';
import { registerHeartbeatAdminRoutes } from './routes.js';
import { resolveForCore } from './service.js';

let wired = false;

/** Idempotent boot wiring — safe across repeated `registerBackendFeatures` (tests). */
function wireProvider(): void {
  if (wired) return;
  wired = true;
  // The provider resolves the durable admin config (applying the auto-disable
  // window) per heartbeat pass; core fail-opens to the env default on any error.
  registerHeartbeatConfigProvider(() => resolveForCore());
}

export const heartbeatAdminFeature: BackendFeature = {
  id: 'heartbeat-admin',
  registerRoutes: (deps) => {
    wireProvider();
    registerHeartbeatAdminRoutes(deps);
  },
  // Core-shrink W1b (ADR 1241 P5): the toggle this operator console gained to leave
  // core for the non-sellable `operator-console` grouping. Default ON keeps today's
  // state. It gates the console (routes, nav) only; the seam it fills stays wired.
  toggleDefault: {
    id: 'heartbeat-admin',
    label: 'Heartbeat settings',
    description:
      'The operator page that controls the autonomous work loop for the whole installation: a master on/off, a run window that turns itself off, the check cadence and the run budget. Only superadmins can open it. Turning it off hides the page and its settings routes; the saved settings keep applying to the loop.',
    category: 'Admin',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'heartbeat-admin',
  },
};
