/**
 * ADR 1227 P5 (PRV-7) — the campaign-ops (agency operations) business export.
 *
 * In: client accounts, jobs, requests, change sets, campaign assets, client
 * approval decisions, the client approvers in the legacy store, agent bindings,
 * client context snapshots and their sources, proposed client notes,
 * collaborator asset intakes, report definitions and generated reports.
 *
 * Left out:
 *  - approval links: each opens one approver's review, so a link is a credential;
 *  - the held bytes of pending or rejected intake files: unaccepted uploads from
 *    an outside collaborator, purged on rejection (an accepted file becomes an
 *    asset above);
 *  - report-link send records: the link is a sharing grant, which sharing exports;
 *  - the asset and change-set idempotency claims and the house-client pointer:
 *    derived from the rows above.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportAgentBindingRows } from './agentBindingService.js';
import { exportClientDecisionRows } from './approval.js';
import { exportCampaignAssetRows } from './assetService.js';
import { exportChangeSetRows } from './changeSetService.js';
import { exportClientContextRows } from './clientContext.js';
import { exportClientNoteProposalRows } from './clientMemory.js';
import { exportClientRows } from './clientService.js';
import { exportIntakeRows } from './collaboration/intake.js';
import { exportJobRows } from './execution.js';
import { exportClientApproverRows } from './portal.js';
import { exportReportRows } from './reports/reportService.js';
import { exportRequestRows } from './requestService.js';

export async function exportCampaignOpsData(tenantId: string): Promise<FeatureDataSections> {
  if (!tenantId) return {};
  return {
    ...(await exportClientRows(tenantId)),
    ...(await exportJobRows(tenantId)),
    ...(await exportRequestRows(tenantId)),
    ...(await exportChangeSetRows(tenantId)),
    ...(await exportCampaignAssetRows(tenantId)),
    ...(await exportClientDecisionRows(tenantId)),
    ...(await exportClientApproverRows(tenantId)),
    ...(await exportAgentBindingRows(tenantId)),
    ...(await exportClientContextRows(tenantId)),
    ...(await exportClientNoteProposalRows(tenantId)),
    ...(await exportIntakeRows(tenantId)),
    ...(await exportReportRows(tenantId)),
  };
}
