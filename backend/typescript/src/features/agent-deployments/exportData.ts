/**
 * ADR 1227 P5 (PRV-7) — the agent-deployments business export: each agent
 * version's deployment record and each agent's stored promotion policy.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportDeploymentRows } from './service.js';
import { exportPolicyRows } from './policy.js';

export async function exportAgentDeploymentData(tenantId: string): Promise<FeatureDataSections> {
  return { deployments: await exportDeploymentRows(tenantId), policies: await exportPolicyRows(tenantId) };
}
