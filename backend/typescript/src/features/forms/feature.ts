/**
 * Forms feature (ADR 0017 + ADR 0330) — the app's standalone capture
 * primitive. An authed org-scoped builder + a PUBLIC submit; destination
 * effects run through the submission-sink seam (`submissionSinks.ts`) that
 * integrator features register at boot (CRM's `crm-contact` sink creates a
 * contact when the tenant's `crm` toggle is on — forms imports no destination
 * feature). Also extends the core app: a `ctx.features.forms` read surface
 * (ADR 0014) + `feature.forms.{nodes,agents}`, all gated by the SAME `forms`
 * toggle. Off by default (a new product surface).
 */

import type { BackendFeature } from '../types.js';
import { registerFormsRoutes } from './routes.js';
import { buildFormsSurface } from './surface.js';
import { registerFormsAgentTools } from './agentTools.js';
import { registerFormsErasure } from './erasure.js';
import { registerPublicFormPort } from '../../host/publicFormPort.js';
import { getForm } from './formsService.js';
import { registerFormFieldReader } from '../../host/formFieldReader.js';
import { siteFormPort } from './siteForm.js';
import { registerSinkRetrySweep } from './sinkRetry.js';
import { registerSubmissionAlertSink } from './submissionAlert.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportFormsData } from './formsService.js';

export const formsFeature: BackendFeature = {
  id: 'forms',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('forms', exportFormsData); // ADR 1227 P5 — read-only workspace export
    registerFormsRoutes(deps);
    // CFP-1 — the Forms Lead Insights agent's real read tools (list-forms /
    // list-submissions). Process-wide + inert until the pack allowlists the ids;
    // per-tenant toggle honesty lives inside each tool's run().
    registerFormsAgentTools();
    // FORM-1 (ADR 0584) — the ADR 0464 subject eraser over `forms:submission`.
    // Registered here, beside the routes, so it is armed on every boot that can
    // serve a submit: a store that can be WRITTEN by the public must be
    // ERASABLE in the same process.
    registerFormsErasure();
    // ADR 0295 correction 2026-12-15 — the form on a workspace's custom domain:
    // publishing renders the page, this port renders and takes the form.
    registerPublicFormPort(siteFormPort);
    // ADR 1322 D1 — form analysis may count a form's on-screen, non-sensitive
    // fields; only their keys and labels leave forms, never an answer.
    registerFormFieldReader(async (tenantId, orgId, formId) => {
      const form = await getForm(tenantId, orgId, formId);
      return form ? form.fields.filter((f) => f.type !== 'hidden' && f.type !== 'pageBreak' && !f.sensitivity).map((f) => ({ key: f.key, label: f.label })) : null;
    });
    registerSinkRetrySweep();
    // FRM-11 — the opt-in "tell me when a response arrives" alert.
    registerSubmissionAlertSink();
  },
  // Face 2 (ADR 0014): `ctx.features.forms` — a thin tenant-guarded read surface
  // over formsService that backs the feature.forms.nodes pack.
  surface: { id: 'forms', build: buildFormsSurface },
  toggleDefault: {
    id: 'forms',
    label: 'Forms',
    description: 'Form builder + submission inbox — compose CRM, pages, and funnels optionally.',
    category: 'Author',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'forms',
  },
  requiredPacks: [
    'feature.forms.nodes', // ADR 0584 §Correction: get-submission emits `flagged` + `route` (FORM-QUAR-1 / WF-FORM-5); 1.3.0 adds response-notice (ADR 0330 A3)
    'vendor.openwop-app.forms.agents', // ADR 0330 CRM-optional persona; CFP-1 real read tools
  ],
  // ADR 0330 — no `dependsOn`: forms is a standalone capture primitive. The
  // CRM contact write is an optional destination registered by crm itself
  // (`crm/formsSubmissionSink.ts`), gated at call time on the tenant's `crm`
  // toggle — so disabling CRM no longer needs a disable-lock here.
};
