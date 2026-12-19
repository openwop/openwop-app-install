/**
 * ADR 0742 — Runtime posture (warm / cold) admin surface. Superadmin only,
 * read-only against Cloud Run: it reads the live posture and issues audited
 * change requests; it never applies one.
 *
 * Originally always-on (no toggle): off Cloud Run it reports "unavailable", so there is no
 * risk surface to gate.
 *
 * Core-shrink W1b (ADR 1241 P5, 2026-12-16): no longer always-on. It left core for the
 * non-sellable `operator-console` grouping and gained a toggle (default ON, today's
 * state) that gates its routes and nav. It is read-only against Cloud Run either way.
 *
 * @see docs/adr/0742-runtime-posture-admin.md
 */
import type { BackendFeature } from '../types.js';
import { registerRuntimePostureRoutes } from './routes.js';

export const runtimePostureFeature: BackendFeature = {
  id: 'runtime-posture',
  registerRoutes: (deps) => registerRuntimePostureRoutes(deps),
  // Core-shrink W1b (ADR 1241 P5): the toggle this operator console gained to leave
  // core for the non-sellable `operator-console` grouping. Default ON keeps today's
  // state. It gates the console (routes, nav) only; the seam it fills stays wired.
  toggleDefault: {
    id: 'runtime-posture',
    label: 'Runtime posture',
    description:
      'The operator page that reads how this installation runs on Cloud Run (warm or cold) and records audited change requests with the commands to apply them. Only superadmins can open it. Turning it off hides the page and its routes; it never changes the service.',
    category: 'Admin',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'runtime-posture',
  },
};
