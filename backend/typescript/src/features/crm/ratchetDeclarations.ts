import type { FeatureRatchetDeclarations } from '../types.js';
import { PLAN_LIMIT_CONTACTS } from './contactsService.js';

/** ADR 1031 P2 — this feature's rows in the repo's exception-table ratchets. Test-only. */
export const ratchetDeclarations: FeatureRatchetDeclarations = {
  enforcedPlanLimitSites: { [PLAN_LIMIT_CONTACTS]: ['contactsService.ts', 'await assertPlanRoom(tenantId, PLAN_LIMIT_CONTACTS,'] }, // ADR-1346
};
