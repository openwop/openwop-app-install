/**
 * ADR 1227 P5 (PRV-7) — the CMS business export.
 *
 * In: page versions, reusable sections, translator grants, components and their
 * published versions, redirects, releases and the pages frozen into them,
 * assistant proposals and simulated visits.
 *
 * Out:
 *  - the pages themselves: they are content-kernel rows, which `entities` owns
 *    and exports;
 *  - the scheduled publish and unpublish markers and the release timers: when
 *    something runs next, derived from the pages and releases above;
 *  - the legacy `cms:page` and `cms:pageexperiment` rows: kept read-dark for the
 *    migration's rollback window, read by nothing, and superseded by the kernel
 *    pages and the experiment engine.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportCmsServiceRows } from './cmsService.js';
import { components, componentVersions } from './componentStore.js';
import { proposals } from './proposalStore.js';
import { redirects } from './redirectStore.js';
import { frozenItems, releases } from './releaseStore.js';
import { exportSimulatedVisits } from './simulatedVisitStore.js';

export async function exportCmsData(tenantId: string): Promise<FeatureDataSections> {
  if (!tenantId) return {};
  const own = <T extends { tenantId: string }>(rows: T[]): T[] => rows.filter((r) => r.tenantId === tenantId);
  const service = await exportCmsServiceRows(tenantId);
  return {
    ...service,
    components: own(await components.listForTenantIndexed(tenantId)),
    componentVersions: own(await componentVersions.listForTenantIndexed(tenantId)),
    redirects: own(await redirects.listForTenantIndexed(tenantId)),
    releases: own(await releases.listForTenantIndexed(tenantId)),
    releaseItems: own(await frozenItems.listForTenantIndexed(tenantId)),
    proposals: own(await proposals.listForTenantIndexed(tenantId)),
    simulatedVisits: await exportSimulatedVisits(tenantId),
  };
}
