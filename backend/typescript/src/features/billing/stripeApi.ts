/**
 * Compatibility re-export (core-shrink S10, ADR 1241). The ONE Stripe client moved,
 * unchanged, to `host/stripe/stripeApi.ts`, so commerce and commerce-connect no longer
 * reach into the billing feature for it. Upstream code imports the host path; this
 * module stays only because adopter forks import the old path (kicktodo's
 * `adopter/features/kicktodo-commerce`). It holds no code of its own: it must never
 * grow a second client, a call to the Stripe choke, or an effect of its own.
 */
export {
  type StorefrontCharge,
  storefrontApplicationFeeMinor,
  STRIPE_API_VERSION,
  isPermanentStripeReadError,
  createStripeCheckoutSession,
  getStripeCheckoutSession,
  isMissingStripeCustomerError,
  getStripeSubscription,
  createStripeTenantCustomer,
  createStripePortalSession,
  getStripePaymentIntent,
  toStripeMinorUnits,
  fromStripeMinorUnits,
  createStripeOrderCheckoutSession,
  createStripeSubscription,
  createStripeRefund,
  cancelStripeSubscription,
  createStripeConnectAccount,
  createStripeAccountLink,
  getStripeConnectAccount,
  createStripeConnectCheckoutSession,
  createStripeCustomer,
  createStripeOffSessionPaymentIntent,
} from '../../host/stripe/stripeApi.js';
