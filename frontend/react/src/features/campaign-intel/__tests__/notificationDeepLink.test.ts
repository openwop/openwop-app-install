import { describe, it, expect } from 'vitest';
import { campaignIntelFeature } from '../routes.js';
import { tabIdOf } from '../../../chrome/hubProjection.js';

/**
 * Pin for the pacing and spend-cap alert links. The backend sends
 * `/campaign-intelligence?org=…&stage=…` (`campaign-intel/alertActions.ts`
 * CAMPAIGN_INTELLIGENCE_PATH), so renaming the route breaks every alert. Alerts sent
 * earlier name the old hub tab id, which `/campaigns` still redirects.
 */
describe('campaign-intel notification deep-link', () => {
  it('the page the alerts open is a real route, and keeps the tab id older alerts name', () => {
    const hubRoute = campaignIntelFeature.routes.find((r) => r.path === '/campaign-intelligence');
    expect(hubRoute, 'alerts open /campaign-intelligence').toBeDefined();
    expect(tabIdOf(hubRoute!)).toBe('campaign-intelligence');
  });
});
