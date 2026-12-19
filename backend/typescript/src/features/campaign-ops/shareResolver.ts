/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `campaign_approval` and `client_report` capability-link resolvers, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `campaign_approval`, `client_report`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, ORG_SCOPED_ENTITLEMENT } from '../sharing/shareResolverRegistry.js';
import { approvalShareValidate, approvalShareLoad } from './portal.js';
import { reportShareValidate, reportShareLoad } from './reports/portalLinks.js';

/** Register `campaign_approval`, `client_report` (idempotent: a later registration replaces). */
export function registerCampaignOpsShareResolvers(): void {
  // ADR 0924 D5 — the client approver's link to ONE change set (resourceId
  // `${changeSetId}:${approverId}`). A CAPABILITY link: `load` serves only the
  // review package and re-runs every per-use check (approver active, client
  // active on the `client` policy, change set in review); `card` is null. Gated on
  // the portal sub-toggle; `portalEnabled` also requires its parent.
  registerShareResolver('campaign_approval', {
    toggleId: 'campaign-ops-client-portal',
    expiredAsNotFound: true, // ADR 0924 P2c (L1): expired and unknown are byte-identical

    async validate(tenantId, orgId, resourceId) {
      await approvalShareValidate(tenantId, orgId, resourceId);
    },
    async load(tenantId, orgId, resourceId) {
      return approvalShareLoad(tenantId, orgId, resourceId);
    },
    async card() {
      return null; // private approval link — no social card
    },
    entitlement: ORG_SCOPED_ENTITLEMENT, // system-minted (visitor lane) — never re-checked (ADR 0887 D1 step 1)
  });
  // ADR 0957 D5 (P2) — a client stakeholder's link to ONE published report
  // (resourceId `${reportId}:${grantId}`). A CAPABILITY link: `load` serves the
  // frozen snapshot and re-runs every per-use check (both portal toggles and both
  // client-report toggles, client active, grant live and current, sender still
  // able to write the client, report published with its hash intact); `card` is
  // null. Gated on the portal sub-toggle; the rest is checked in the hooks.
  registerShareResolver('client_report', {
    toggleId: 'campaign-ops-client-portal',
    async validate(tenantId, orgId, resourceId) {
      await reportShareValidate(tenantId, orgId, resourceId);
    },
    async load(tenantId, orgId, resourceId) {
      return reportShareLoad(tenantId, orgId, resourceId);
    },
    async card() {
      return null; // private report link — no social card, no figures in an unfurl
    },
    entitlement: ORG_SCOPED_ENTITLEMENT, // system-minted (visitor lane) — never re-checked (ADR 0887 D1 step 1)
  });
}
