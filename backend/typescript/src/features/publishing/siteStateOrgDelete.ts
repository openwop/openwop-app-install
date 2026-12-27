/** ADR 1370 D1 — the site's change counter, look and design setting go with its organisation. Here and not in
 *  `host/siteState.ts`, which `accessControlService` imports. */
import { onOrgDeleted } from '../../host/accessControlService.js';
import { deleteDesignPolicyForOrg } from '../../host/designPolicy.js';
import { deleteSiteBrandForOrg } from '../../host/siteBrand.js';
import { deleteSiteStateForOrg } from '../../host/siteState.js';

export function registerSiteStateOrgDeletedHook(): void {
  onOrgDeleted('publishing.siteState', (d) => deleteSiteStateForOrg(d.orgId), { collections: ['site:state'] });
  onOrgDeleted('publishing.siteBrand', (d) => deleteSiteBrandForOrg(d.tenantId, d.orgId), { collections: ['site:brand'] });
  onOrgDeleted('publishing.designPolicy', (d) => deleteDesignPolicyForOrg(d.orgId), { collections: ['cms:designpolicy'] });
}
