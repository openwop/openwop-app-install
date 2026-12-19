/**
 * Destination Sync (ADR 0266 / CDP-D) — the single non-ad egress owner. Ships the
 * config catalog + CDC watermark cursor + field-mapping; egress rides existing
 * http/connector nodes. OFF, tenant-bucketed. campaign-connectors remains the ad
 * specialist (ADR 0262 ruling #3).
 */
import type { BackendFeature } from '../types.js';
import { ONWARD_SYNC_WORKFLOWS } from './onwardSyncWorkflow.js';
import { registerWorkflowsFeature } from '../../host/workflowFeatureGate.js';
import { registerDestinationSyncRoutes } from './routes.js';
import { buildDestinationSyncSurface } from './surface.js';
import { registerDestinationSyncAgentTools } from './agentTools.js';
import { registerWarehouseLoadEligibility } from './approvalEligibility.js';
import { setWarehouseLoadStorage } from './warehouseLoadService.js';

export const destinationSyncFeature: BackendFeature = {
  id: 'destination-sync',
  registerRoutes: (deps) => {
    // ADR 0292 / CDP-D §6 — the `warehouseLoad` surface verb runs the governed
    // BigQuery insert through brokeredEgress, which types a `Storage`; a feature
    // surface is built from a BundleScope with no storage handle, so inject the app
    // Storage here. `createApp` used to do this by name (core-shrink S7, ADR 1241);
    // it is the same handle, set before any route or run can reach the verb.
    setWarehouseLoadStorage(deps.storage);
    // ADR 0820 §7 / G6 — this feature OWNS its chain-backed workflows (registered
    // in `features/index.ts`): every launch resolves 'destination-sync' (toggle + plan).
    registerWorkflowsFeature(ONWARD_SYNC_WORKFLOWS.map((w) => w.workflowId), 'destination-sync');
    registerDestinationSyncRoutes(deps);
    // ADR 1024 D3.4 — who may decide a warehouse-load approval (separation of duties).
    // Registered regardless of the toggle: a pending row outlives a toggle flip.
    registerWarehouseLoadEligibility();
    // CHAT-FIRST-PORT-AUDIT D7 — register the chat lane that ignites the onward
    // egress (openwop-host workflow + governed warehouse load) from the one chat.
    registerDestinationSyncAgentTools({ storage: deps.storage, hostSuite: deps.hostSuite });
  },
  surface: { id: 'destination-sync', build: buildDestinationSyncSurface },
  toggleDefault: {
    id: 'destination-sync',
    label: 'Destination Sync',
    description: 'Map + sync customer data to downstream destinations with CDC.',
    category: 'Customer Data Platform',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'destination-sync',
  },
  // Hard dep: onward sync imports CDP's purpose-label engine (`../cdp/purposeLabels`),
  // so it cannot function without the CDP core — disabling CDP while this is on would
  // orphan it (ADR 0194 disable-lock).
  // Core-shrink Wave 2 (ADR 1241 P5, W2d1; user decision Q15) — consent left core.
  // Onward sync imports the consent store,
  // so every build that ships this feature must ship consent: without it the store
  // would compile unregistered, and it reads an unregistered toggle as OFF
  // (permissive). Build scope only: no disable-lock, no bundle pull-in.
  dependsOn: ['cdp'],
  buildRequires: ['consent'],
  // Egress needs a BYOK Connection; purpose-propagation on onward sync needs Consent.
  recommends: ['connections', 'consent'],
  requiredPacks: ['feature.destination-sync.nodes'],
};
