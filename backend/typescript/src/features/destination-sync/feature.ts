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
import { onAnyRunTerminal } from '../../executor/runLifecycle.js';
import { getDestinationSync } from './destinationSyncService.js';
import { ONWARD_SYNC_WORKFLOW_ID } from './onwardSyncWorkflow.js';
import { RUN_RECORDS_TOGGLE, recordTerminalSyncRun } from './syncRunRecords.js';
import { registerRunStartGuard } from '../../host/runInsert.js';
import { destinationSyncRunStartGuard } from './runStartGuard.js';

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
    // ADR 1268 Q3 — the onward workflow's terminal write onto its run row (keyed: a repeated
    // boot overwrites the slot). A no-op while the run-records sub-flag is off.
    onAnyRunTerminal('destination-sync-run-records', (runId, status) => recordTerminalSyncRun(
      deps.storage, ONWARD_SYNC_WORKFLOW_ID,
      async (tenantId, syncId) => (await getDestinationSync(tenantId, syncId)) !== null,
      runId, status,
    ));
    // ADR 1268 (review finding on #7151) — a branch fork or redrive of a sync run re-checks
    // the sync's current state (paused, or a subject erased since) before its row is
    // written. Registered regardless of the toggle, like the eligibility above: a run
    // recorded while the feature was on can be forked after it is switched off.
    registerRunStartGuard('destination-sync', destinationSyncRunStartGuard);
  },
  surface: { id: 'destination-sync', build: buildDestinationSyncSurface },
  // ADR 1268 — run history and the per-sync pause switch, OFF until switched on per workspace.
  extraToggleDefaults: [{
    id: RUN_RECORDS_TOGGLE,
    label: 'Destination sync run history',
    description: 'Records each run of a destination sync (counts, status, the linked workflow run) and adds a switch to pause one sync. While off, nothing is recorded and a sync cannot be paused. A sub-capability of Destination Sync.',
    category: 'Customer Data Platform',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'destination-sync-run-records',
  }],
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
