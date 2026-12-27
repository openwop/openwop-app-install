/**
 * Portability feature (RFC 0098) — ADR 0039 §Phase 3.
 *
 * Self-contained feature-package (ADR 0001): appended to BACKEND_FEATURES. Serves
 * the `/v1/host/openwop-app/{export,import}` seam unconditionally; the top-level
 * `portability` capability is advertised separately in `discovery.ts` gated on
 * `OPENWOP_PORTABILITY_ENABLED`. openwop-app is the `portability.import`
 * non-vacuous graduation witness for RFC 0098 (Active→Accepted).
 */

import type { BackendFeature } from '../types.js';
import { registerPortabilityRoutes } from './routes.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { registerDerivedScheduledJobIds } from '../../host/scheduledJobFireGates.js';
import { erasePortabilitySubject, exportPortabilitySubject, IMPORTED_JOB_PREFIX } from './portabilityService.js';

export const portabilityFeature: BackendFeature = {
  id: 'portability',
  registerRoutes: (deps) => {
    registerPortabilityRoutes(deps);
    registerDerivedScheduledJobIds('portability', (jobId) => jobId.startsWith(IMPORTED_JOB_PREFIX));
    // CHAN-F19 #6 (ADR 0464 §9) — a DSAR deletes the person's private-prompt import claims.
    registerSubjectEraser(erasePortabilitySubject);
    registerSubjectExporter(exportPortabilitySubject, { mirrors: ['erasePortabilitySubject'] }); // ADR 1170 P2
  },
};
