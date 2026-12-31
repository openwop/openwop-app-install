/**
 * ADR 1227 P5 (PRV-7) — the analytics business export, in the PAGED form (events
 * and identity links grow with traffic).
 *
 * In: event definitions and their per-org settings, the events still inside the
 * retention window, the links from anonymous sessions to CRM contacts, and the
 * daily aggregates that outlive the events (heatmaps and their page catalogs,
 * form behavior, excluded traffic).
 *
 * Left out:
 *  - session replays (recording index, subject pointers, enablement, eligibility,
 *    admissions): consented per-visitor recordings whose bytes live in object
 *    storage, which this export cannot stream yet (the same open item as media);
 *  - replay playback grants and the daily visitor salts: credentials and secrets;
 *  - the unknown-event observations, the legacy heat-page index, the retention
 *    watermark, replay toggle writes and replay metadata: diagnostics and
 *    operational state;
 *  - navigation telemetry: counts of how this app's own screens are used.
 */
import { phasedPagedExporter } from '../../host/featureDataExport.js';
import { exportAnalyticsEventsPage } from './analyticsService.js';
import { exportDefinitionSettingsPage, exportEventDefinitionsPage } from './eventDefinitions.js';
import { exportExcludedDaysPage } from './excludedTraffic.js';
import { exportFormDailyPage } from './formBehavior.js';
import { exportHeatCatalogsPage, exportHeatRowsPage } from './heatStore.js';
import { exportIdentityLinksPage } from './identityLinkService.js';

export const exportAnalyticsDataPage = phasedPagedExporter((tenantId) => [
  { section: 'eventDefinitions', page: (a, n) => exportEventDefinitionsPage(tenantId, a, n) },
  { section: 'definitionSettings', page: (a, n) => exportDefinitionSettingsPage(tenantId, a, n) },
  { section: 'events', page: (a, n) => exportAnalyticsEventsPage(tenantId, a, n) },
  { section: 'identityLinks', page: (a, n) => exportIdentityLinksPage(tenantId, a, n) },
  { section: 'heatmaps', page: (a, n) => exportHeatRowsPage(tenantId, a, n) },
  { section: 'heatmapPages', page: (a, n) => exportHeatCatalogsPage(tenantId, a, n) },
  { section: 'formBehavior', page: (a, n) => exportFormDailyPage(tenantId, a, n) },
  { section: 'excludedTraffic', page: (a, n) => exportExcludedDaysPage(tenantId, a, n) },
]);
