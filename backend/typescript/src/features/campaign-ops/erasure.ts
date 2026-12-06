/**
 * Campaign ops subject erasure (ADR 0464 store ledger). Client accounts,
 * assets, agent bindings (ADR 0943), report definitions, reports and report links (ADR 0957), and change
 * requests (ADR 0923; their text and answer values, CHAN-F19 #3) are the agency's configuration for a
 * client, so they are never deleted on a person's erasure. What goes is the
 * person in them: `createdBy` (a binding's `updatedBy`) becomes the erased-user
 * tombstone. Tenant-scoped only: a principal id is not
 * issuer-qualified, so it is never matched in another tenant.
 */
import { changeSetsCreatedBy, eraseChangeSetCreators } from './changeSetService.js';
import { eraseJobActors, jobActorRows } from './execution.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { clientsCreatedBy, eraseClientCreators } from './clientService.js';
import { assetsCreatedBy, eraseAssetCreators } from './assetService.js';
import { approvalLinksSentBy, eraseApproverCreators, purgePortalForOrg, dropApprovalLinksOfCollaborator } from './portal.js';
import { clientDecisionsWrittenAs, eraseClientDecisionWriters, eraseClientDecisionApprover } from './approval.js';
import { agentBindingsEditedBy, eraseAgentBindingEditors } from './agentBindingService.js';
import { eraseReportActors, reportActorRows } from './reports/reportService.js';
import { dropReportLinksOfCollaborator, eraseReportLinkSenders, reportLinksSentBy } from './reports/portalLinks.js';
import { eraseClientNoteProposalDeciders, noteProposalsDecidedBy } from './clientMemory.js';
import { contextSourcesEditedBy, eraseClientContextSourceEditors } from './clientContext.js';
import { eraseRequestActors, requestActorRows } from './requestService.js';
import { purgeCollaboratorsForOrg, registerCollaboratorEraseHook, registerCollaboratorPurgeHook, type ExternalCollaborator } from '../../host/externalCollaborators.js';
import { purgeLinksForResource } from '../sharing/sharingService.js';
import { eraseIntakesOfCollaborator, purgeIntakesForOrg } from './collaboration/intake.js';
import { getRetentionHold } from '../../host/retentionHold.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('campaign-ops.erasure');

export async function eraseCampaignOpsSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 }; // never an unscoped sweep
  const forms = subjectKeyForms(subjectKey).forms;
  const rowsTouched = (await eraseClientCreators(tenantId, forms, ERASED_USER_REF))
    + (await eraseAssetCreators(tenantId, forms, ERASED_USER_REF))
    + (await eraseApproverCreators(tenantId, forms, ERASED_USER_REF))
    + (await eraseClientDecisionWriters(tenantId, forms, ERASED_USER_REF))
    + (await eraseAgentBindingEditors(tenantId, forms, ERASED_USER_REF))
    + (await eraseReportActors(tenantId, forms, ERASED_USER_REF))
    + (await eraseReportLinkSenders(tenantId, forms, ERASED_USER_REF)) // ADR 0957 P2 — who sent a report link
    + (await eraseClientNoteProposalDeciders(tenantId, forms, ERASED_USER_REF))
    + (await eraseClientContextSourceEditors(tenantId, forms, ERASED_USER_REF))
    + (await eraseRequestActors(tenantId, forms, ERASED_USER_REF)) // CHAN-F19 #3 — change requests
    + (await eraseChangeSetCreators(tenantId, forms, ERASED_USER_REF)) // Data A+ — change set authors
    + (await eraseJobActors(tenantId, forms, ERASED_USER_REF)); // Data A+ — job actors and step resolvers
  return { rowsTouched };
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseCampaignOpsSubject`, through the
 * read half of each of the twelve helpers the eraser calls (same tenant, same
 * forms). Each row names what the person did, never another person's id (a client
 * approver or link recipient is `other-participant`). Left out: link URLs and
 * grants, a binding's credential ref, idempotency keys, report snapshots, asset
 * locators and the change-set entries themselves. Read only.
 */
export async function exportCampaignOpsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return {};
  const forms = subjectKeyForms(subjectKey).forms;
  const { definitions, reports } = await reportActorRows(tenantId, forms);
  const sections: Record<string, readonly unknown[]> = {
    campaignClientsCreated: await clientsCreatedBy(tenantId, forms),
    campaignAssetsCreated: await assetsCreatedBy(tenantId, forms),
    campaignApprovalLinksSent: await approvalLinksSentBy(tenantId, forms),
    campaignClientDecisionsWrittenAs: await clientDecisionsWrittenAs(tenantId, forms),
    campaignAgentBindingsEdited: await agentBindingsEditedBy(tenantId, forms),
    campaignReportDefinitionsCreated: definitions,
    campaignReportsActedOn: reports,
    campaignReportLinksSent: await reportLinksSentBy(tenantId, forms),
    campaignNoteProposalsDecided: await noteProposalsDecidedBy(tenantId, forms),
    campaignContextSourcesEdited: await contextSourcesEditedBy(tenantId, forms),
    campaignChangeRequests: await requestActorRows(tenantId, forms),
    campaignChangeSetsCreated: await changeSetsCreatedBy(tenantId, forms),
    campaignJobs: await jobActorRows(tenantId, forms),
  };
  return Object.fromEntries(Object.entries(sections).filter(([, rows]) => rows.length > 0));
}

/** ADR 0958 P5 — campaign-ops' rows that name an external collaborator: their
 *  intakes and their single-use invite link. Runs inside the host eraser,
 *  before the collaborator record is deleted, for both the home-tenant and the
 *  agency (email-keyed) erasure. */
export async function eraseCollaboratorRows(c: ExternalCollaborator): Promise<number> {
  const n = await eraseIntakesOfCollaborator(c) + await dropReportLinksOfCollaborator(c) // ADR 0957 P2
    + await dropApprovalLinksOfCollaborator(c) // census wave E — their dead approval links
    + await eraseClientDecisionApprover(c.tenantId, c.collaboratorId); // census wave E — the decisions they made are kept
  return n + await purgeLinksForResource(c.tenantId, 'collab_invite', c.collaboratorId);
}

/** ADR 0958 P5 — campaign-ops' rows that name a collaborator, deleted when the
 *  client org is torn down: every intake (accepted ones too) and the invite link. */
export async function purgeCollaboratorRows(c: ExternalCollaborator): Promise<number> {
  const n = await purgeIntakesForOrg(c.tenantId, c.orgId, (r) => r.collaboratorId === c.collaboratorId)
    + await dropReportLinksOfCollaborator(c); // ADR 0957 P2
  return n + await purgeLinksForResource(c.tenantId, 'collab_invite', c.collaboratorId);
}

/**
 * ADR 0958 P5 — tear down a client org's external collaboration: the portal's
 * approver links, then every collaborator with its grants and the rows the
 * purge hooks own, then any intake whose collaborator is already gone. After
 * it the org holds no collaboration rows, so the RI-7 refuse-while-populated
 * check no longer counts them. Under a legal hold on the tenant nothing is
 * deleted (the hold keeps the org's records, and its deletion stays refused).
 */
export async function purgeCollaborationForOrg(tenantId: string, orgId: string): Promise<number> {
  if (await getRetentionHold(tenantId)) {
    log.warn('collaboration_teardown_held', { tenantId, orgId });
    return 0;
  }
  let n = await purgePortalForOrg(tenantId, orgId);
  n += await purgeCollaboratorsForOrg(tenantId, orgId);
  return n + await purgeIntakesForOrg(tenantId, orgId);
}

export function registerCampaignOpsErasure(): void {
  registerSubjectEraser(eraseCampaignOpsSubject);
  registerSubjectExporter(exportCampaignOpsSubject, { mirrors: ['eraseCampaignOpsSubject'] }); // ADR 1170 P2
  registerCollaboratorEraseHook(eraseCollaboratorRows);
  registerCollaboratorPurgeHook(purgeCollaboratorRows);
}
