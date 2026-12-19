/**
 * ADR 0990 — the site owner chooses the free tier's provider and model.
 *
 * Originally always-on (no toggle): with no saved row the free tier runs on the env default
 * exactly as before, so there is no risk surface to gate.
 *
 * Core-shrink W1b (ADR 1241 P5, 2026-12-16): no longer always-on. It left core for the
 * non-sellable `operator-console` grouping and gained a toggle (default ON, today's
 * state). The toggle gates the console's routes and nav; the seam stays wired, so a
 * workspace turning it off never changes what the free tier resolves to.
 *
 * The feature registers
 * its reader into the core `registerManagedTierConfigProvider` seam at boot, and
 * core never imports the feature (the ADR 0318 fill-a-seam pattern).
 *
 * @see docs/adr/0990-managed-tier-owner-select.md
 */
import type { BackendFeature } from '../types.js';
import { registerManagedTierConfigProvider } from '../../providers/managedProvider.js';
import { registerManagedTierAdminRoutes } from './routes.js';
import { readForCore } from './service.js';

let wired = false;

/** Idempotent boot wiring — safe across repeated `registerBackendFeatures` (tests). */
function wireProvider(): void {
  if (wired) return;
  wired = true;
  registerManagedTierConfigProvider(() => readForCore());
}

export const managedTierAdminFeature: BackendFeature = {
  id: 'managed-tier-admin',
  registerRoutes: (deps) => {
    wireProvider();
    registerManagedTierAdminRoutes(deps);
  },
  // Core-shrink W1b (ADR 1241 P5): the toggle this operator console gained to leave
  // core for the non-sellable `operator-console` grouping. Default ON keeps today's
  // state. It gates the console (routes, nav) only; the seam it fills stays wired.
  toggleDefault: {
    id: 'managed-tier-admin',
    label: 'Free-tier settings',
    description:
      'The operator page that chooses the provider and model the free tier runs on for everyone without their own key, with a daily allowance and a test message. Only superadmins can open it. Turning it off hides the page and its settings routes; the saved choice keeps applying to the free tier.',
    category: 'Admin',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'managed-tier-admin',
  },
};
