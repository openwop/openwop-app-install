/**
 * Dealer Network, Retail Outlets & PRM — the backend feature module (ADR 0281).
 *
 * Dealer records (referencing a CRM company + optional territory) + retail-outlet
 * store-location records + (P2) a capability-token partner portal for deal
 * registration. Host-extension only — no OpenWOP RFC. Ships `off` (ADR 0001 §6);
 * `bucketUnit: 'tenant'` (shared B2B surface). The ctx.features.dealers surface +
 * packs land in P3.
 *
 * @see docs/adr/0281-dealer-network-prm.md
 */

import type { BackendFeature } from '../types.js';
import { registerDealerRoutes } from './routes.js';
import { registerDealerCrmLifecycle } from './lifecycle.js';
import { buildDealerSurface } from './surface.js';
import { registerDealerAgentTools } from './agentTools.js';
import { registerDealerRegistrationGate } from './registrationApproval.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { eraseSubjectDealers, exportSubjectDealers } from './entities/registration.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportDealersData } from './dataExport.js';
import { dealersAppMigrations } from './appMigrations.js';
import { dealersDemo } from './demoSeeders.js';

export const dealersFeature: BackendFeature = {
  id: 'dealers',
  demo: dealersDemo, // ADR 1241 S4 — this feature's example-data seeders
  registerRoutes: (deps) => {
    registerFeatureDataExporter('dealers', exportDealersData); // ADR 0820 §7 — read-only export, served after a plan lapse
    registerDealerRoutes(deps);
    // ADR 0283 — suspend dealers whose CRM company is deleted (closes DEAL-DATA-2).
    // Safe regardless of toggle state (touches only this feature's own rows).
    registerDealerCrmLifecycle();
    // CFP-1 (D9) — the advisory Channel Manager's READ chat tools (self-gating on
    // the `dealers` toggle per call; fail-empty without an acting user).
    registerDealerAgentTools();
    // CFP-1 (D9) — the deal-registration DECIDE handler on the shared approvals
    // hook. A partner-submitted registration queues a `dealer-registration`
    // approval (reviews inbox); this gate applies the flip behind host:dealers:manage
    // (replacing the demolished bespoke approve/reject route). Safe regardless of
    // toggle state (only registers a decision handler).
    registerDealerRegistrationGate();
    // R2 DLR2-M3 — subject erasure. Registered unconditionally: an erasure must not
    // depend on a feature toggle being on today. See `eraseSubjectDealers`.
    registerSubjectEraser(eraseSubjectDealers);
    registerSubjectExporter(exportSubjectDealers, { mirrors: ['eraseSubjectDealers'] });
  },
  // Face 2 (ADR 0014) — the ctx.features.dealers workflow surface (P3).
  surface: { id: 'dealers', build: buildDealerSurface },
  hostContributions: { appMigrations: dealersAppMigrations }, // ADR 1241 S4 — this feature's app-migration bodies
  toggleDefault: {
    id: 'dealers',
    label: 'Dealer Network',
    description: 'Dealer-network + retail-outlet records over CRM companies, with a partner portal for deal registration. Dealers are territory-assignable.',
    category: 'Sales',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'dealers',
  },
  // Dealer-network + outlet records sit over CRM companies; works best with CRM on.
  recommends: ['crm'],
  requiredPacks: [
    'feature.dealers.nodes',
    'vendor.openwop-app.dealers.agents',
  ],
};
