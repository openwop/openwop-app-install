/**
 * Core-shrink S9 (ADR 1241 Wave 0) — billing's account-deletion hook.
 *
 * MyndHyve R2: account self-delete stops every recurring charge the tenant holds
 * BEFORE the wipe deletes the billing rows that name them. This was an inline
 * call in `routes/account.ts`; it is now registered into the host seam
 * (`host/accountDeletion.ts`) from `billing/feature.ts`, with the same call, the
 * same position in the delete (step 1, before anything irreversible) and the
 * same failure semantics: `cancelTenantStripeSubscriptions` throws a 503
 * `service_unavailable` on a missing key with an open subscription or on a
 * Stripe failure, and that throw refuses the delete unchanged.
 */
import { registerAccountDeletionHook } from '../../host/accountDeletion.js';
import { resolveSecret } from '../../byok/secretResolver.js';
import { cancelTenantStripeSubscriptions, STRIPE_KEY_REF } from './billingService.js';

export function registerBillingAccountDeletionHook(): void {
  registerAccountDeletionHook({
    id: 'billing',
    order: 100,
    async beforeDelete(tenantId) {
      const r = await cancelTenantStripeSubscriptions(tenantId, await resolveSecret(STRIPE_KEY_REF));
      return { subscriptions: { canceled: r.canceled.length, alreadyEnded: r.alreadyEnded.length, unknown: r.unknownToStripe.length } };
    },
  });
}
