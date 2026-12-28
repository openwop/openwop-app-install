/**
 * Who may link a CRM record from a project or a board card (issue 7217): the caller must be
 * able to see it, it must belong to the linking row's own organization (a contact may also
 * be one no client owns), and it may not be a merged-away record.
 */
import type { Request } from 'express';
import type { CrmLink } from '../../host/crmLinks.js';
import { filterVisibleCrmRecords } from '../../host/crmRecordVisibility.js';
import { callerSubjectSpellings, tenantOf } from '../featureRoute.js';
import { contactRefCheck, contactViewerForRequest } from './contactVisibility.js';
import { getCompany, getDeal } from './crmEntitiesService.js';

export async function callerMayLinkCrm(req: Request, tenantId: string, orgId: string, link: CrmLink): Promise<boolean> {
  // The rules below judge the caller in their active workspace, so only its rows qualify.
  if (tenantId !== tenantOf(req)) return false;
  if (link.kind === 'contact') return contactRefCheck(() => contactViewerForRequest(req), tenantId, orgId)(link.id);
  const row = link.kind === 'company' ? await getCompany(tenantId, orgId, link.id) : await getDeal(tenantId, orgId, link.id);
  if (!row || ('mergedInto' in row && row.mergedInto)) return false;
  if (req.principal?.tenants?.includes('*') === true) return true;
  const auth = req.principal?.auth;
  const subjects = auth?.kind === 'api-key' ? [auth.issuer] : await callerSubjectSpellings(req);
  for (const callerSubject of subjects) {
    if ((await filterVisibleCrmRecords({ tenantId, orgId, target: link.kind, callerSubject, rows: [row], idOf: () => link.id })).length > 0) return true;
  }
  return false;
}
