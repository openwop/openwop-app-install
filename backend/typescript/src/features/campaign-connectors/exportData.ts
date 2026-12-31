/**
 * ADR 1227 P5 (PRV-7) — the campaign-connectors business export: daily ad
 * performance rows, catalog feed settings, ad pixel configs and sync settings.
 *
 * Left out:
 *  - the conversion relay queue: site visitors' hashed contact data waiting to
 *    be sent, people outside the workspace, and a queue, not a record;
 *  - sync cooldowns, backfill progress, the catalog push ledger and the last
 *    delivery state each platform reported: operational state that the next
 *    sync rewrites.
 */
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { exportCatalogFeedSettings } from './catalogFeed.js';
import { exportPerformanceRecords } from './performanceService.js';
import { exportPixelConfigs } from './pixelService.js';
import { exportConnectorSettings } from './syncService.js';

export async function exportCampaignConnectorsData(tenantId: string): Promise<FeatureDataSections> {
  return {
    performance: await exportPerformanceRecords(tenantId),
    catalogFeeds: await exportCatalogFeedSettings(tenantId),
    pixels: await exportPixelConfigs(tenantId),
    syncSettings: await exportConnectorSettings(tenantId),
  };
}
