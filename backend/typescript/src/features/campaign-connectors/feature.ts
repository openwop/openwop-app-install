/**
 * Campaign Studio: Live Connectors & Performance (ADR 0159). CSV import + a
 * campaign performance store + KPI projection, plus the Google/Meta/LinkedIn Ads
 * RFC 0095 connection packs (loaded by the connection-pack loader) and a sync node
 * (honest-off until the broker reach is wired — ADR 0037). Composes Connections
 * (ADR 0024) + Analytics (ADR 0018); forks neither.
 *
 * RFC gate (ADR 0159): rides Accepted RFC 0095 + the broker. NO new RFC.
 *
 * @see docs/adr/0159-campaign-studio-connectors-performance.md
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportCampaignConnectorsData } from './exportData.js';
import { registerCampaignConnectorsRoutes } from './routes.js';
import { registerCampaignConnectorsPreflightChecks } from './preflightChecks.js';
import { registerCampaignConnectorsResultsSections } from './resultsSections.js';
import { buildCampaignConnectorsSurface, CAMPAIGN_CONNECTORS_SURFACE_POLICY } from './surface.js';
import { registerCampaignConnectorsErasure } from './erasure.js';
import { registerLeadConversionSink } from './leadConversion.js';
import { SCHEDULED_CONVERSIONS_TOGGLE } from './conversionDelivery.js';
import { setAdsAccountHoldersReader } from '../../host/adsAdapter.js';
import { orgsHoldingAdAccounts } from './syncService.js';
import { onConnectionRevoked } from '../../host/connectionLifecycle.js';
import { noticeRevokedAdConnection } from './revokedConnectionNotice.js';

export const campaignConnectorsFeature: BackendFeature = {
  id: 'campaign-connectors',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('campaign-connectors', exportCampaignConnectorsData); // ADR 1227 P5
    // ADR 0907 D8 — the relay-queue DSAR eraser, registered unconditionally.
    registerCampaignConnectorsErasure();
    registerCampaignConnectorsRoutes(deps);
    // ADR 1022 follow-up — publishing an ad and uploading an audience ask who holds the ad account.
    setAdsAccountHoldersReader((tenantId, target) => orgsHoldingAdAccounts(tenantId, target.platform, [target.adAccountId]));
    // ADR 1246 D2.3 — the base layer of the campaign results read.
    registerCampaignConnectorsResultsSections();
    // ADR 1246 D5 — the advisory pixel check on the campaign launch checklist.
    registerCampaignConnectorsPreflightChecks();
    // ADR 1289 D8 — a consented lead from a published form queues a server conversion.
    registerLeadConversionSink();
    // PLT-14 — tell the workspace admins when an ad platform connection is removed
    // (keyed: a repeated boot overwrites the slot).
    onConnectionRevoked('campaign-connectors-notice', async (e) => { await noticeRevokedAdConnection(deps.storage, e); });
  },
  surface: { id: 'campaign-connectors', build: buildCampaignConnectorsSurface, orgPolicy: CAMPAIGN_CONNECTORS_SURFACE_POLICY },
  // ADR 0907 D7 (lead amendment) — the SCHEDULED conversions delivery
  // (`campaign-sync.conversions-dispatch`) is OFF until switched on per
  // workspace: turning it on starts sending queued conversions to Meta (and to
  // TikTok/Google once verified) every hour. The manual "Dispatch" action is
  // the pre-existing ADR 0297 path and is not affected.
  extraToggleDefaults: [{
    id: SCHEDULED_CONVERSIONS_TOGGLE,
    label: 'Scheduled conversion delivery',
    description: 'Lets the hourly conversions-delivery chain send queued server-side conversions (Meta CAPI; TikTok and Google once verified) through the schedule owner\'s ad connections. Consent is re-checked per row at send, and events older than a platform\'s window are marked expired, never sent. Off until a workspace opts in. A sub-capability of Campaign Connectors.',
    category: 'Marketing',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'campaign-connectors-scheduled-conversions',
  }],
  requiredPacks: [
    'feature.campaign-connectors.nodes',
  ],
  toggleDefault: {
    id: 'campaign-connectors',
    label: 'Campaign Connectors & Performance',
    description:
      'Bring real ad-performance data into Campaign Studio — import platform CSV exports (Google / Meta / LinkedIn and more) onto a unified metric schema (spend, impressions, clicks, conversions, ROAS) with dedup + computed fields, and see KPI rollups per platform. Live sync reads Meta and Google Ads through your connected accounts (TikTok and LinkedIn once verified).',
    category: 'Marketing',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'campaign-connectors',
  },
  // Core-shrink Wave 2 (ADR 1241 P5, W2d1; user decision Q15) — consent left core.
  // Audience upload and the pixel service import the consent store,
  // so every build that ships this feature must ship consent: without it the store
  // would compile unregistered, and it reads an unregistered toggle as OFF
  // (permissive). Build scope only: no disable-lock, no bundle pull-in.
  buildRequires: ['consent'],
};
