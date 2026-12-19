/**
 * Core-shrink W2d2 (ADR 1241 U3) — `priced ⟹ gated` across a build that leaves
 * billing out.
 *
 * Billing left core for the non-sellable `monetization` grouping, so a
 * distribution can now be built without it. Without billing no entitlement check,
 * plan-limits resolver or prepaid balance is registered (`host/entitlementSeam.ts`,
 * `host/planLimitsSeam.ts`), so a narrowed plan gates nothing, a plan cap is
 * `null` (unlimited runs), and a price sells nothing: every priced or capped
 * feature would be free, silently. That is fine for a host that sells and caps
 * nothing, and wrong for one whose operator configured either. So boot REFUSES
 * (fail-closed) when any selling or capping variable is set and billing is not in
 * the build. A build that ships billing (every stock and production build) is
 * unaffected, whatever the env says.
 *
 * Every `OPENWOP_BILLING_*` variable the backend reads is classified below, either
 * as GUARDED or as UNGUARDED with the reason it cannot sell or cap on its own. A
 * test greps the source for the variables and pins the two lists against it, so a
 * new variable must be classified before it ships.
 *
 * Pure apart from reading `env`, so the boot path and the test call the same code.
 */

/** The variables that make a host SELL or CAP: set any of them and billing must ship. */
export const PRICING_ENV_VARS = [
  'OPENWOP_BILLING_PLAN_FEATURES', // a narrowed plan: features gated by plan
  'OPENWOP_BILLING_PLAN_LIMITS', // per-plan caps (ADR 0821): runs, AI credits, seats
  'OPENWOP_BILLING_PLAN_PRICES', // plans for sale
  'OPENWOP_BILLING_BUNDLE_PRICES', // feature bundles for sale (ADR 0419)
  'OPENWOP_BILLING_TOKEN_PACK_PRICES', // prepaid credit packs for sale
  'OPENWOP_BILLING_STANDALONE_BUNDLES', // bundles sold only on their own (ADR 0820 §5)
] as const;

/** Every other `OPENWOP_BILLING_*` variable, and why it cannot sell or cap alone. */
export const UNGUARDED_BILLING_ENV_VARS: Readonly<Record<string, string>> = {
  OPENWOP_BILLING_ALLOW_PROMOTION_CODES: 'a checkout option; needs a price a guarded variable sets',
  OPENWOP_BILLING_BUNDLE_DISPLAY: 'display copy for a priced bundle',
  OPENWOP_BILLING_BUNDLE_ONETIME: 'makes a priced bundle one-time; needs BUNDLE_PRICES',
  OPENWOP_BILLING_BUNDLE_PRICE_CADENCE: 'the cadence of a bundle price; needs BUNDLE_PRICES',
  OPENWOP_BILLING_CHECKOUT_TAX: 'a checkout option; needs a price a guarded variable sets',
  OPENWOP_BILLING_CREDIT_RATES: 'metering rates; the credit cap itself is PLAN_LIMITS',
  OPENWOP_BILLING_EXEMPT_TENANTS: 'exempts tenants from caps; never adds one',
  OPENWOP_BILLING_FUNNEL_WEEKLY_SUMMARY: 'an operator report',
  OPENWOP_BILLING_PAST_DUE_GRACE_DAYS: 'grace on a paid subscription; needs PLAN_PRICES or BUNDLE_PRICES',
  OPENWOP_BILLING_PLAN_DISPLAY: 'display copy for the pricing page',
  OPENWOP_BILLING_PLAN_PRICE_CADENCE: 'the cadence of a plan price; needs PLAN_PRICES',
  OPENWOP_BILLING_PUBLIC_LAPSE_GRACE_DAYS: 'lapse policy over entitlements; without billing every owner is entitled',
  OPENWOP_BILLING_TOKEN_PACK_DISPLAY: 'display copy for a priced credit pack',
  OPENWOP_BILLING_TOKENS_PER_CREDIT: 'a unit conversion; the credit cap itself is PLAN_LIMITS',
  OPENWOP_BILLING_TRIAL_CARD: 'a trial checkout option; needs a price',
  OPENWOP_BILLING_TRIAL_DAYS: 'trials on a priced plan or bundle; needs a price',
};

/** The configured selling or capping vars (set and non-blank). */
export function configuredPricingEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return PRICING_ENV_VARS.filter((k) => (env[k] ?? '').trim() !== '');
}

/**
 * Throw when selling or capping is configured but the build registers no
 * `billing` feature. `featureIds` is the composed backend registry
 * (`BACKEND_FEATURES` ids).
 */
export function assertPricingHasBilling(featureIds: readonly string[], env: NodeJS.ProcessEnv = process.env): void {
  if (featureIds.includes('billing')) return;
  const set = configuredPricingEnv(env);
  if (set.length === 0) return;
  throw new Error(
    `boot refused: ${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} set, so this host sells or caps features, ` +
      'but this build does not include billing, so nothing would be paywalled or capped and every priced feature would be free. ' +
      "Build a distribution that selects the 'monetization' grouping, or unset the pricing variables.",
  );
}
