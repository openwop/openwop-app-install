/**
 * ADR 1256 D2 — the contact on an order, a quote or a subscription a CALLER writes: one
 * the caller can see, and not another client's. Anything else gets the answer a missing
 * contact gets. A lane that resolved the buyer itself (the storefront checkout, a paid
 * order's next cycle) does not ask.
 */
import { canLinkContact, type ContactViewer } from '../crm/contactVisibility.js';
import { getCompany, getDeal } from '../crm/crmEntitiesService.js';
import { resolveSubjectAccess } from '../../host/subjectAccess.js';
import { resolveSubjectOrg } from '../../host/subjectOrgScope.js';
import { OpenwopError } from '../../types.js';
import { cleanIds, type PriceList } from './pricing.js';

export async function assertOrderContact(viewer: () => Promise<ContactViewer>, tenantId: string, orgId: string, contactId: string): Promise<void> {
  if (!(await canLinkContact(viewer, tenantId, orgId, contactId))) {
    throw new OpenwopError('validation_error', 'contactId does not reference a contact in this tenant.', 400, { field: 'contactId' });
  }
}

/** Issue 7217 — the project a quote or an order is for: one of this store's own org that the
 *  caller can open. A private project they are not in gets the answer a missing one gets. */
export async function assertProjectLink(tenantId: string, orgId: string, projectId: string, callerSubject: string | undefined): Promise<void> {
  const project = { kind: 'project' as const, id: projectId };
  const ok = projectId.length <= 200 && (await resolveSubjectOrg(tenantId, project)) === orgId
    && ['read', 'write'].includes((await resolveSubjectAccess(tenantId, project, callerSubject)) ?? 'none');
  if (!ok) throw new OpenwopError('validation_error', 'projectId does not reference a project in this org.', 400, { field: 'projectId' });
}

async function assertCompany(tenantId: string, orgId: string, companyId: string, field: string): Promise<void> {
  if (!(await getCompany(tenantId, orgId, companyId))) throw new OpenwopError('validation_error', `${field} does not reference a company in this org.`, 400, { field });
}

/** A quote's CRM links: the contact as above, and a company and a deal of the store's own org. */
export async function assertQuoteLinks(viewer: () => Promise<ContactViewer>, tenantId: string, orgId: string, links: { contactId?: string; companyId?: string; dealId?: string }): Promise<void> {
  if (links.contactId) await assertOrderContact(viewer, tenantId, orgId, links.contactId);
  if (links.companyId) await assertCompany(tenantId, orgId, links.companyId, 'companyId');
  if (links.dealId && !(await getDeal(tenantId, orgId, links.dealId))) throw new OpenwopError('validation_error', 'dealId does not reference a deal in this org.', 400, { field: 'dealId' });
}

/** The buyers a price list is written for. An id the list already has is not a new link, so
 *  a list keeps saving after one of its buyers was deleted. */
export async function assertPriceListBuyers(viewer: () => Promise<ContactViewer>, tenantId: string, orgId: string, sent: { contactIds?: unknown; companyIds?: unknown }, current?: PriceList['assignment']): Promise<void> {
  const added = (raw: unknown, had: string[] | undefined): string[] => [...new Set(cleanIds(raw))].filter((id) => !had?.includes(id));
  for (const id of added(sent.contactIds, current?.contactIds)) {
    if (!(await canLinkContact(viewer, tenantId, orgId, id))) throw new OpenwopError('validation_error', 'contactIds does not reference a contact in this tenant.', 400, { field: 'contactIds' });
  }
  for (const id of added(sent.companyIds, current?.companyIds)) await assertCompany(tenantId, orgId, id, 'companyIds');
}
