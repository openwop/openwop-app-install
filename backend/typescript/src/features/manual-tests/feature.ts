/**
 * Manual-test runner backend (ADR 0183) — durable per-user run persistence for the `/test`
 * runner. The routes are authed + structurally self-scoped (a caller only touches their own
 * runs). Host-extension, no wire.
 *
 * Core-shrink Wave 1 (ADR 1241 P5, 2026-12-16): manual-tests left core. It is the steward's
 * own QA surface (`bundles.json` `stewardOnly`), so it is STANDALONE, never in a sellable
 * bundle, and every non-default distribution excludes it. It gained a toggle (`manual-tests`,
 * default ON, so the stock build behaves as before; ADR 1106 D3.4). OFF for a workspace, its
 * routes answer 404 and the `/test` page shows its not-enabled state. The DSAR eraser and
 * exporter stay registered whatever the toggle says: data outlives the switch.
 *
 * @see docs/adr/0183-manual-test-runner-feature-parity.md
 */
import type { BackendFeature } from '../types.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { MANUAL_TESTS_LABEL, registerManualTestsRoutes } from './routes.js';
import { eraseManualTestRunsSubject, exportManualTestRunsSubject } from './manualTestsService.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportManualTestsData } from './manualTestsService.js';

export const manualTestsFeature: BackendFeature = {
  id: 'manual-tests',
  // The id is spelled literally (= MANUAL_TESTS_TOGGLE) so gen-distribution's toggle
  // catalog, which reads string literals only, sees it.
  toggleDefault: {
    id: 'manual-tests',
    label: MANUAL_TESTS_LABEL,
    description:
      'The in-app manual test runner at /test: per-feature test plans a person works through, with their own pass/fail results and notes kept per suite. '
      + 'Its menu entry also needs Developer tools. Turn OFF to hide the runner and refuse its routes for this workspace; saved results are kept.',
    category: 'Platform',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'manual-tests',
  },
  registerRoutes: (deps) => {
    registerFeatureDataExporter('manual-tests', exportManualTestsData); // ADR 1227 P5 — read-only workspace export
    registerManualTestsRoutes(deps);
    // ADR 0464 correction (DSAR-DBL) — a run's verdicts and notes are the tester's own data.
    registerSubjectEraser(eraseManualTestRunsSubject);
    registerSubjectExporter(exportManualTestRunsSubject, { mirrors: ['eraseManualTestRunsSubject'] });
  },
};
