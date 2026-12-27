import type { FeatureRatchetDeclarations } from '../types.js';
import { PLAN_LIMIT_CLIENTS } from './clientService.js';

/** ADR 1031 P2 — this feature's rows in the repo's exception-table ratchets. Test-only. */
export const ratchetDeclarations: FeatureRatchetDeclarations = {
  enforcedPlanLimitSites: { [PLAN_LIMIT_CLIENTS]: ['clientService.ts', 'await assertPlanRoom(tenantId, PLAN_LIMIT_CLIENTS,'] }, // ADR-1346
};
