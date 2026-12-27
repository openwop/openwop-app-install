import type { FeatureRatchetDeclarations } from '../types.js';
import { PLAN_LIMIT_ACTIVE_CAMPAIGNS } from './campaignService.js';

/** ADR 1031 P2 — this feature's rows in the repo's exception-table ratchets. Test-only. */
export const ratchetDeclarations: FeatureRatchetDeclarations = {
  enforcedPlanLimitSites: { [PLAN_LIMIT_ACTIVE_CAMPAIGNS]: ['campaignService.ts', 'await assertPlanRoom(tenantId, PLAN_LIMIT_ACTIVE_CAMPAIGNS,'] }, // ADR-1346
};
