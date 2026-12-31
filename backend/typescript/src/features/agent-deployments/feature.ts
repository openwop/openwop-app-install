/**
 * RFC 0082 agent deployment lifecycle (ADR 1005). Self-contained feature-package
 * (ADR 0001): the v2 routes, and the channel resolver registered into the host
 * seam the executor calls (`host/agentChannelPin.ts`). Both answer as
 * unadvertised until `OPENWOP_AGENT_DEPLOYMENT=on` (`capability.ts`).
 *
 * Core-shrink Wave 1 (ADR 1241, SYNTHESIS §5): the feature left core for the
 * `governance` bundle. Two switches, two scopes:
 *  - the env flag is the HOST's advertisement switch (discovery, through the S6
 *    seam; the boot refuses the flag when this feature is not composed);
 *  - the `agent-deployments` toggle (default ON, so the stock distribution is
 *    unchanged) is the WORKSPACE switch. Off for a workspace, it behaves there as
 *    a build without the feature: the routes 404, a channel-bound node fails
 *    closed (`channel_not_advertised`), and an unpinned agent runs its head.
 *    Recorded pins are still re-read on replay and fork (never re-resolved), and
 *    the data hooks (retention pins, deleted-agent cleanup, draft minting) stay
 *    on, so turning the toggle off never prunes a version a row names or leaves a
 *    deleted agent's rows behind.
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportAgentDeploymentData } from './exportData.js';
import { registerDiscoveryFacet } from '../../host/discoveryFacets.js';
import { registerAgentChannelResolver } from '../../host/agentChannelPin.js';
import { resolveAgentForTenant } from '../../host/agentVisibility.js';
import { registerHostRunInterruptHandler } from '../../host/hostRunInterrupts.js';
import { getAgentRegistry } from '../../executor/agentRegistry.js';
import { setAgentPackInstalledHook, setArchivePinnedVersions } from '../../packs/agentPackArchive.js';
import { registerAgentServingResolver } from '../../host/agentServing.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { DEPLOYMENT_MANAGEMENT_WORKFLOW_ID, abandonApprovalsOfDeletedAgent, allNamedVersions, deleteAgentDeployments, deploymentApprovalHandler, hasStoredRows, isReservedAgent, listDeployments, mintDraft, mintInstalledDrafts, resolveChannel, versionsNamedByRows } from './service.js';
import { setUserAgentDeletedHook, setUserAgentPinnedRevisions, setUserAgentRevisedHook } from '../../host/userAgentRevisions.js';
import { prefetchVersions } from './prefetch.js';
import { advertisedDeploymentStates, agentDeploymentFacet } from './capability.js';
import { registerAgentDeploymentPolicyRoutes } from './policyRoutes.js';
import { clearPolicyOfDeletedAgent } from './policy.js';
import { AGENT_DEPLOYMENTS_FEATURE, registerAgentDeploymentV2Routes } from './v2Routes.js';

/**
 * The workspace switch on the executor lanes (ADR 0820 §8.2 `resolveOne`: toggle +
 * plan). `off` is a decision (toggle off, killed, or not in the plan); `fault` is a
 * toggle-store or entitlement read that failed, which each lane fails closed.
 */
export async function deploymentsAccessFor(tenantId: string, resolve: typeof resolveOne = resolveOne): Promise<'on' | 'off' | 'fault'> {
  let access;
  try {
    access = await resolve(AGENT_DEPLOYMENTS_FEATURE.toggleId, { tenantId });
  } catch {
    return 'fault';
  }
  if (access?.enabled === true) return 'on';
  return access?.blockedBy === 'unresolved' ? 'fault' : 'off';
}

export const agentDeploymentsFeature: BackendFeature = {
  id: 'agent-deployments',
  // Core-shrink Wave 1 (ADR 1241 / ADR 1106 D3): sold in `governance`; default ON.
  toggleDefault: {
    id: 'agent-deployments',
    label: 'Agent deployments',
    description:
      'Versioned agent releases for a workspace: deployment records, stable and canary channels, rollback and a promotion policy. Turn OFF and agents run their installed version, channel-bound workflow steps fail instead of running, and the Deployments tab is hidden; records and policies are kept.',
    category: 'Governance',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'agent-deployments',
  },
  registerRoutes: (deps) => {
    registerFeatureDataExporter('agent-deployments', exportAgentDeploymentData); // ADR 1227 P5
    // RFC 0254 §B — a malformed OPENWOP_AGENT_DEPLOYMENT_STATES refuses the boot here,
    // not later inside discovery, where the throw would fail the whole document.
    advertisedDeploymentStates();
    // Core-shrink S6 (ADR 1241) — discovery advertises `agents.deployment` only from this registration.
    registerDiscoveryFacet('agents.deployment', 'agent-deployments', agentDeploymentFacet);
    registerAgentDeploymentV2Routes(deps);
    registerAgentDeploymentPolicyRoutes(deps);
    // ADR 1005 D14 — a gated transition's run resolves through the ordinary interrupt route.
    registerHostRunInterruptHandler(DEPLOYMENT_MANAGEMENT_WORKFLOW_ID, deploymentApprovalHandler(deps.storage));
    registerAgentChannelResolver({
      async resolve(tenantId, agentId, channel, drawKey) {
        // Off or unreadable: the node fails closed, as on a host without the feature.
        if ((await deploymentsAccessFor(tenantId)) !== 'on') return { ok: false, reason: 'channel_not_advertised' };
        let baseline: string | undefined;
        if (!isReservedAgent(agentId)) {
          const a = await resolveAgentForTenant(agentId, tenantId);
          if (!a) return { ok: false, reason: 'no_active_deployment' };
          baseline = a.packVersion || undefined;
        }
        return resolveChannel(tenantId, agentId, channel, drawKey, baseline);
      },
      // ADR 1014 P0/D2 — the installed head, or an archived version (D1) this host can load.
      async available(tenantId, agentId, version) {
        if (isReservedAgent(agentId)) return true;
        const a = await resolveAgentForTenant(agentId, tenantId);
        if (!a) return false;
        if ((a.packVersion || undefined) === version) return true;
        if ((await getAgentRegistry().resolve(agentId, tenantId, version)) !== null) return true;
        // Not on this instance: fail this run now (typed) and fetch it for the next.
        void prefetchVersions([{ tenant: tenantId, agentId, version }]).catch(() => undefined);
        return false;
      },
    });
    // ADR 1014 Q3 — an archived version a deployment row names is never pruned.
    setArchivePinnedVersions((_packName, agentIds) => versionsNamedByRows(agentIds));
    // ADR 1014 D4 — under OPENWOP_AGENT_VERSIONS=on, an unpinned execution of a pack
    // agent with rows runs what `stable` serves; with no rows, its head.
    registerAgentServingResolver(async (tenantId, agentId, drawKey) => {
      if (isReservedAgent(agentId) || !agentDeploymentFacet()) return undefined;
      // Off: the head, as on a host without the feature. Unreadable: nothing runs,
      // because running other code than the deployment chose is what ADR 1014 removes.
      const access = await deploymentsAccessFor(tenantId);
      if (access === 'fault') return null;
      if (access === 'off') return undefined;
      if (!(await hasStoredRows(tenantId, agentId))) return undefined;
      const r = await resolveChannel(tenantId, agentId, 'stable', drawKey);
      return r.ok ? r.version : null;
    });
    // ADR 1014 P5 — a user agent's revisions: rows pin theirs, and an edit of a deployed
    // user agent arrives as a draft (flag-gated, like an install).
    setUserAgentPinnedRevisions(async (tenant, agentId) => new Set((await listDeployments(tenant, agentId)).map((r) => r.version)));
    // Minting changes nothing that runs, so it does not wait for the flag: with the
    // flag off, a deployment pinned to a channel can still promote the edit (review M3).
    setUserAgentRevisedHook(async (tenant, agentId, revision) => {
      if (!(await hasStoredRows(tenant, agentId))) return;
      await mintDraft(tenant, agentId, revision, 'agent-edit');
    });
    // RI-13 — a user agent's id is derived from its persona, so a re-created agent
    // reuses it: an open approval or a stored policy of the deleted one must not
    // carry over. Approvals first, so none can commit between the two steps.
    setUserAgentDeletedHook(async (tenant, agentId) => {
      await abandonApprovalsOfDeletedAgent(deps.storage, tenant, agentId);
      await deleteAgentDeployments(tenant, agentId);
      await clearPolicyOfDeletedAgent(tenant, agentId);
    });
    setAgentPackInstalledHook(async (_packName, version, agentIds) => {
      await mintInstalledDrafts(agentIds, version);
    });
    // ADR 1014 D1 — at startup, fetch every version a deployment names (background).
    setImmediate(() => {
      if (!agentDeploymentFacet()) return;
      void allNamedVersions().then(prefetchVersions).catch(() => undefined);
    });
  },
};
