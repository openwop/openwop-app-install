/**
 * Publishing & SEO (ADR 0012). COMPOSES the CMS (ADR 0009): owns per-page SEO
 * metadata + a PUBLIC distribution surface (published-page read, sitemap.xml,
 * robots.txt, feed.rss) without modifying CMS data. The public surface is
 * unauthenticated (org→tenant from the URL).
 *
 * ALWAYS-ON (ADR 0027): no `toggleDefault` — retired from the toggle catalog
 * (the front page rides on its public surface). The per-tenant "site online"
 * switch is gone; the CMS editorial `published` status is now the sole public
 * gate (Sharing, ADR 0013, covers private/draft access). This overturns ADR 0012
 * Alternative 4. Authed SEO routes keep their org-scoped RBAC gate.
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportPublishingData } from './publishingService.js';
import { registerPublishingRoutes } from './routes.js';
import { registerReleasePreviewRoutes } from './releasePreviewRoutes.js';
import { registerSeoAssetGrantProvider } from './assetGrantProvider.js';
import { onCmsPageLifecycle } from '../../host/cmsPageLifecycle.js';
import { deleteSeoForPage, seedDraftPageDescription, writeDraftSeoFields } from './publishingService.js';
import { registerSiteStateHooks } from '../../host/siteState.js';
import { registerSiteStateOrgDeletedHook } from './siteStateOrgDelete.js';
import { registerDraftPageDescriptionWriter, registerDraftPageSeoWriter } from '../../host/draftPageDescription.js';
import { registerPageCheckRunner } from '../../host/pageCheckPort.js';
import { runPageChecks } from './pageChecks.js';
import { registerVisitorReader } from '../../host/visitorReadingPort.js';
import { visitorReading } from './visitorReading.js';

export const publishingFeature: BackendFeature = {
  id: 'publishing',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('publishing', exportPublishingData); // ADR 1227 P5
    registerPublishingRoutes(deps);
    registerReleasePreviewRoutes(deps); // ADR 1366 D4
    registerSeoAssetGrantProvider(); // ADR 1122 P1 — a published page's SEO image is public
    // RI-13 — a deleted page's SEO row goes with it (cms stays ignorant of publishing).
    onCmsPageLifecycle('publishing.seoCascade', async (e) => {
      if (e.event === 'deleted') await deleteSeoForPage(e.tenantId, e.orgId, e.pageId);
    });
    // ADR 1370 — a visible change raises the site's number; the row goes with its org.
    registerSiteStateHooks();
    registerSiteStateOrgDeletedHook();
    // ADR-1316 P1 — the checks both cms submit lanes report.
    registerPageCheckRunner(runPageChecks);
    registerVisitorReader(visitorReading); // ADR 1377 item 20
    // GEN-02 — a workflow-created draft page's generated search description (cms asks, publishing writes).
    registerDraftPageDescriptionWriter((i) => seedDraftPageDescription(i.tenantId, i.orgId, i.pageId, i.actor, i.description));
    registerDraftPageSeoWriter(writeDraftSeoFields); // ADR 1369 D1
  },
};
