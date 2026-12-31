/**
 * CMS + Page Builder (ADR 0009). Org-scoped pages with typed sections, an
 * RBAC editorial workflow, versions, and slug redirects. Section assets are
 * Media-Library tokens (ADR 0007).
 *
 * ALWAYS-ON (ADR 0027): no `toggleDefault` — CMS is core content tooling (the
 * front page composes it), so it is retired from the toggle catalog like
 * Notifications (ADR 0010 § Correction). Routes keep their org-scoped RBAC gate
 * (`requireOrgScope`); only the toggle gate is gone.
 */

import { registerCmsExperimentSurface } from './experimentSurface.js';
import { startLegacyCmsExperimentContract } from './pageExperimentsService.js';
import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportCmsData } from './exportData.js';
import { registerCmsExperimentStampResolver, registerLegacyMigrationOrgDeletedHook } from './pageExperimentsService.js';
import { registerCmsRoutes } from './routes.js';
import { registerPageScheduleCalendar } from './calendarSource.js';
import { pagesShowingType } from './cmsService.js';
import { registerEntityUseFinder } from '../../host/entityUsagePort.js';
import { registerComponentRoutes } from './componentRoutes.js';
import { registerComponentOrgDeletedHook } from './componentService.js';
import { registerReleaseRoutes } from './releaseRoutes.js';
import { registerReleaseApprovals, registerReleaseLookHolder, registerReleaseOrgDeletedHook } from './releaseService.js';
import { registerCmsHeatSectionResolver } from './heatSectionLabels.js';
import { registerContentProtocolRoutes } from './contentProtocolRoutes.js';
import { registerCmsErasure } from './erasure.js';
import { registerPageExperimentRoutes } from './pageExperimentsRoutes.js';
import { registerPageImportRoutes } from './pageImportRoutes.js';
import { registerRedirectRoutes } from './redirectRoutes.js';
import { siteRedirectOf } from './redirectService.js';
import { pagesAtAddressesOf } from './pageAddresses.js';
import { registerPageAddressResolver } from '../../host/pageAddressPort.js';
import { registerSiteRedirectResolver } from '../../host/siteRedirects.js';
import { registerToggleDefault } from '../../host/featureToggles/registry.js';
import { buildCmsSurface } from './surface.js';
import { registerContentApprovalGate } from './contentApproval.js';
import { registerCmsAgentTools } from './agentTools.js';
import { startCmsPublishSweep } from './publishSweep.js';
import { registerIntegrityGauge } from '../../host/integrityGauges.js';
import { cmsIntegrityGauge } from './integrityGauge.js';
import { registerCmsPlaybookContent } from './playbookContent.js';
import { registerCmsAssetGrantProvider } from './assetGrantProvider.js';
import { registerCmsShareResolvers } from './shareResolver.js';
import { ASSISTANT_TOGGLE, registerProposalOrgDeletedHook, registerProposalRoutes } from './proposalRoutes.js';
import { registerSimulatedVisitOrgDeletedHook, registerSimulatedVisitRoutes } from './simulatedVisitRoutes.js';
import { SIMULATED_VISITORS_TOGGLE } from './simulatedVisitStore.js';
import { registerReleaseShareResolver } from './releasePreview.js';

export const cmsFeature: BackendFeature = {
  id: 'cms',
  // ADR 0064 Phase 3 — `ctx.features.cms` read surface: workflow nodes fetch a
  // published page resolved for a target locale (the `feature.cms.nodes` pack
  // calls this; AI translation stays in the node, not the surface).
  // ADR 0836 D5 (`CMS2WF-2`) — the ADR 0832 org floor asks `workspace:read` for
  // any method a policy does not name, so the three WRITERS ran at read tier
  // while their routes require `workspace:write`. Name them.
  surface: {
    id: 'cms',
    build: buildCmsSurface,
    orgPolicy: { methodScopes: { createDraftPage: 'workspace:write', updateSectionDraft: 'workspace:write', submitPage: 'workspace:write', openLiveDraft: 'workspace:write', applyPageEdit: 'workspace:write', addSection: 'workspace:write', setPageSeo: 'workspace:write', createRelease: 'workspace:write', addToRelease: 'workspace:write', submitRelease: 'workspace:write', keepSimulatedVisit: 'workspace:write', visitorGuide: 'workspace:write', startSimulatedVisit: 'workspace:write', readAsVisitor: 'workspace:write' } },
  },
  // ADR 0064 Phase 3 + ADR 0204 C6 — the node pack over ctx.features.cms (reads
  // + the governed draft/submit write verbs) and the localizer/content-editor
  // agents tool-allowlisted to those nodes. Declared here so featurePackRefs()
  // installs them at boot (Phase 0) and the eager agent loader registers them.
  requiredPacks: [
    'feature.cms.nodes',
    'vendor.openwop-app.cms.agents',
  ],
  registerRoutes: (deps) => {
    registerFeatureDataExporter('cms', exportCmsData); // ADR 1227 P5
    registerReleaseShareResolver(); // ADR 1366 D4
    registerCmsShareResolvers(); // core-shrink S2 — this feature owns its share-link resolver(s)
    registerEntityUseFinder('cms', pagesShowingType); // ADR 1367 D4 — a type's editor asks which pages show it
    registerCmsPlaybookContent(); // ADR 0959 D5 — this feature owns its playbook content kind
    // R3 (UX_UPGRADE-content known-open) — DSAR erasure; registered with the
    // routes (the documents/media precedent) so a tenant that used CMS is erasable.
    registerCmsErasure();
    // RI-13 (ADR 1161) — the org's legacy-experiment migration marker carries no `orgId`.
    registerLegacyMigrationOrgDeletedHook();
    registerCmsRoutes(deps);
    registerPageScheduleCalendar(); // ADR-1302 P1 — page schedules on the campaign calendar
    // ADR 1366 — site releases: routes, the review of one, and its rows when the org goes.
    registerReleaseRoutes(deps);
    registerReleaseApprovals();
    registerReleaseLookHolder();
    registerReleaseOrgDeletedHook();
    // ADR 1365 — components arranged on screen.
    registerComponentRoutes(deps);
    registerComponentOrgDeletedHook();
    // ADR 1368 — the assistant on the open page: what it may be about, and its suggestions.
    registerProposalRoutes(deps);
    registerProposalOrgDeletedHook();
    // ADR 1377 item 20 — what simulated visitors did on a page.
    registerSimulatedVisitRoutes(deps);
    registerSimulatedVisitOrgDeletedHook();
    // ADR 0748 — RFC 0103 §D `/v1/content/*` (delivery + admin ops) over the
    // same kernel rows; the one owner of that path space.
    registerContentProtocolRoutes(deps.app);
    // CFP-1 (CHAT-FIRST-PORT-AUDIT #1) — the localizer/content-editor agents'
    // REAL conversational tools (`openwop:cms.<verb>`), registered on the ONE
    // `registerFeatureAgentTool` seam so the pack's allowlist resolves at
    // dispatch. Same `ctx.features.cms` owner as the node pack + the org-RBAC
    // gate the editor routes enforce; DRAFT/SUBMIT only, never publish.
    registerCmsAgentTools();
    // ADR 0236 (campaign gap D1) — visitor-scoped page experiments over the
    // existing PageVersion store; assignment happens on the publishing public
    // read (consent-gated), results project over stamped analytics events.
    registerPageExperimentRoutes(deps);
    registerPageImportRoutes(deps); // ADR-1320 P1 — bring in a page by address
    registerRedirectRoutes(deps); // ADR-1315 P1 — path redirects
    registerSiteRedirectResolver(siteRedirectOf); // ADR-1315 P2 — and what serves them on a customer site
    registerPageAddressResolver(pagesAtAddressesOf); // ADR 1377 item 7 — the page behind a slow address
    registerCmsExperimentStampResolver(); // ANLWF-3 / ADR 0651 D3
    registerCmsHeatSectionResolver(); // ADR 0951 P1 — names the sections a heat map counted
    registerCmsExperimentSurface(); // ADR 0949 P2a — the `cms.page` experiment adapter
    // ADR 0949 P2c — the contract step: import never-read legacy page experiments
    // and empty `cms:pageexperiment`. A no-op once it is empty.
    startLegacyCmsExperimentContract();
    // ADR 0204 C2 — the scheduled-publish sweep (retention-daemon pattern;
    // idempotent start, minute tick, per-(page,time) idempotency claim).
    startCmsPublishSweep();
    // ADR 1104 — PROBE-1038-1…3 as a daily read-only gauge.
    registerIntegrityGauge('cms', cmsIntegrityGauge);
    registerCmsAssetGrantProvider(); // ADR 1122 P1 — published pages grant their pictures
    // ADR 0066 — register the content-publish decision handler on the core
    // approvals hook (the inbox claim/reject path dispatches here for
    // `kind:'content-publish'` rows). Direction: feature → core only.
    registerContentApprovalGate();
    // ADR 0066 — interrupt-backed editorial approval (opt-in).
    //
    // CORRECTED 2026-08-21 (ADR 0593 / CMSA-5 / CMSAWF-4): this comment and the
    // description below both described the PRE-C1 semantics, which
    // `cms-approval-gate.test.ts:90` explicitly falsifies. `submit` queues the
    // shared row UNDER BOTH TOGGLE STATES; the decide path is toggle-independent.
    // What the toggle gates is the direct-publish BYPASS — publish, schedule, an
    // in-place PATCH of a published page, and (ADR 0593 D1) a shared-section
    // edit that would rewrite a published/in-review page. Distinct id from
    // `cms-localization`.
    registerToggleDefault({
      id: 'cms-approval-gate',
      label: 'CMS editorial approval gate',
      description: 'Gate CMS publishing on a human approval in the Approvals inbox. Submitting for review always queues an approval; this toggle decides whether an admin may bypass it by publishing, scheduling, or editing live content directly.',
      category: 'Content',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'cms-approval-gate-v1',
    });
    // ADR 0064 — CMS is always-on, but its NEW localization capability is opt-in.
    // This toggle (default OFF) gates the per-org language-settings WRITE (and the
    // FE locale editor). Distinct id (`cms-localization`, NOT the retired `cms` toggle).
    //
    // CORRECTED (ADR 0668 D4) — this used to read "OFF ⇒ no authored locales ⇒ delivery
    // byte-identical", which asserts that OFF IMPLIES no authored locales. It does not: a
    // workspace can author overlays and then flip this off, and delivery keeps serving them
    // because no delivery path reads this toggle. The byte-identical claim holds only for a
    // workspace that never authored a locale.
    registerToggleDefault({
      id: 'cms-localization',
      label: 'CMS content localization',
      // ADR 0668 D4 (CMSLWF-16) — this used to read "Per-locale content overrides +
      // Accept-Language delivery for CMS pages", which advertises DELIVERY as something the
      // toggle controls. It does not: MEASURED, all seven `cms-localization` reads are on
      // authoring/admin routes, and no delivery path reads the toggle at all. An operator
      // who flipped this OFF expecting Spanish to stop being served would have been misled
      // by the copy they read at the moment of the decision.
      description: 'Authoring for per-locale content overrides on CMS pages — the settings, the translator grants and the AI translate action. Delivery is NOT gated: pages that already carry authored overlays keep serving them under Accept-Language when this is OFF. To stop serving a locale, withhold it per page or remove its overlays.',
      category: 'Content',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'cms-localization-v1',
    });
    // ADR 1364 — typing on the page in the editor. Off means the section's form.
    registerToggleDefault({
      id: 'cms-inline-editing',
      label: 'Edit pages in place',
      description: 'In the page editor, click a headline or paragraph and type where it stands. Off, each section opens its form. Saving, roles, approvals and what visitors see are the same either way.',
      category: 'Content',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'cms-inline-editing-v1',
    });
    // ADR 1366 — turned off, no new release can be made or launched; one that has begun is finished.
    registerToggleDefault({
      id: 'cms-site-releases',
      label: 'Site releases',
      description: 'Prepare changes to several pages, then review, time, launch and undo them as one. Off, each page is published on its own.',
      category: 'Content',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'cms-site-releases-v1',
    });
    // ADR 1368 — the assistant beside the open page.
    registerToggleDefault({
      id: ASSISTANT_TOGGLE,
      label: 'Page assistant',
      description: 'Open the content editor assistant beside a page. It sees the page and the text you chose, and suggests changes you accept one by one. Off, it is reached from the main chat.',
      category: 'Content',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'cms-page-assistant-v1',
    });
    // ADR 1377 item 20 — off, no run can start or store one, and the results are not shown.
    registerToggleDefault({
      id: SIMULATED_VISITORS_TOGGLE,
      label: 'Simulated visitors',
      description: 'Before a page goes live, let AI play a few kinds of visitor who each try a task on it and say where they stop. Results are marked as simulated and are never part of the visitor figures. Uses the workspace\'s AI provider.',
      category: 'Content',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'cms-simulated-visitors-v1',
    });
    // ADR 1365 — turned off, no component can be made or changed; pages keep drawing theirs.
    registerToggleDefault({
      id: 'cms-components',
      label: 'Page components',
      description: 'Arrange your own page sections from known parts, with fields editors fill in and looks designers approve. Off, pages that use one keep showing it.',
      category: 'Content',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'cms-components-v1',
    });
    // ADR 0408 D2 — the `blocks` extension kind registers at cmsService
    // MODULE SCOPE (not here): the kernel page store needs it wherever
    // cmsService loads — bare-harness tests and the boot migration included.
  },
};
