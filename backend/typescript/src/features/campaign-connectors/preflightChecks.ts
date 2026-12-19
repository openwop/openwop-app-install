/**
 * ADR 1246 D5 — campaign-connectors' advisory launch check: is a conversion pixel
 * set up and delivering for the campaign's client org? Advice, never a gate (the
 * registry's contract). Applies only to a campaign that runs ads or a landing page,
 * where conversions are what the results are measured by.
 */
import { registerCampaignPreflightCheck } from '../../host/campaignPreflight.js';
import { conversionHealth } from './conversionDelivery.js';

const NEEDS_PIXEL = new Set(['ad_variants', 'landing_page']);

export function registerCampaignConnectorsPreflightChecks(): void {
  registerCampaignPreflightCheck('pixel', {
    featureId: 'campaign-connectors',
    source: 'launch',
    fixPath: '/campaign-performance',
    run: async ({ tenantId, orgId, channels }) => {
      if (!channels.some((c) => NEEDS_PIXEL.has(c))) return null;
      const health = await conversionHealth(tenantId, orgId);
      const configured = health.platforms.filter((p) => p.configured);
      if (configured.length === 0) return { status: 'warn', missing: ['no_pixel'] };
      if (!configured.some((p) => p.live)) return { status: 'warn', missing: ['pixel_not_live'] };
      const failing = configured.filter((p) => p.lastError).map((p) => `error:${p.platform}`);
      return failing.length > 0 ? { status: 'warn', missing: failing } : { status: 'ok' };
    },
  });
}
