/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the `booking_manage` and `sign_request` capability-link resolvers, registered into the sharing
 * resolver seam (`sharing/shareResolverRegistry.ts`) by this feature's
 * `feature.ts`. Moved VERBATIM from the closed `RESOLVERS` map that used to live
 * in `sharing/sharingService.ts`: the toggle id, the mint `validate`, the
 * publisher `entitlement` and the public `load`/`card` projections are
 * unchanged. A build without this feature has no resolver for `booking_manage`, `sign_request`, so
 * those links answer the uniform 404 (fail closed).
 */
import { registerShareResolver, ORG_SCOPED_ENTITLEMENT } from '../sharing/shareResolverRegistry.js';
import { bookingShareValidate, bookingShareLoad } from './bookingService.js';
import { signShareValidate, signShareLoad } from './signService.js';

/** Register `booking_manage`, `sign_request` (idempotent: a later registration replaces). */
export function registerCrmShareResolvers(): void {
  // ADR 0402 — the reschedule/cancel capability token a booking confirmation
  // carries. A CAPABILITY link (an action, not shareable content): `load` serves
  // the manage projection behind the token; `card` is null (never a social
  // preview — it's a private management link). crm toggle-gated (fail-closed).
  registerShareResolver('booking_manage', {
    toggleId: 'crm',
    async validate(tenantId, orgId, resourceId) {
      await bookingShareValidate(tenantId, orgId, resourceId);
    },
    async load(tenantId, orgId, resourceId) {
      return bookingShareLoad(tenantId, orgId, resourceId);
    },
    async card() {
      return null; // private management link — no social card
    },
    entitlement: ORG_SCOPED_ENTITLEMENT, // system-minted (visitor lane) — never re-checked (ADR 0887 D1 step 1)
  });
  // ADR 0402 §b — the per-signer e-signature capability token. A CAPABILITY link
  // (an action, not shareable content): `load` serves the signing projection +
  // the legal notice behind the token; `card` is null. crm toggle-gated.
  registerShareResolver('sign_request', {
    toggleId: 'crm',
    async validate(tenantId, orgId, resourceId) {
      await signShareValidate(tenantId, orgId, resourceId);
    },
    async load(tenantId, orgId, resourceId) {
      return signShareLoad(tenantId, orgId, resourceId);
    },
    async card() {
      return null; // private signing link — no social card
    },
    entitlement: ORG_SCOPED_ENTITLEMENT, // system-minted (visitor lane) — never re-checked (ADR 0887 D1 step 1)
  });
}
