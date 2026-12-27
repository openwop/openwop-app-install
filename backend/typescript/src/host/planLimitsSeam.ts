/**
 * Plan-limit seam (ADR 0821 D2/D6) — how core reads a tenant's plan LIMITS without
 * importing the billing feature (ADR 0001: core must not depend on a feature).
 *
 * The billing feature REGISTERS a resolver at boot (the same inversion as
 * `host/managedBalanceHook.ts` and `host/entitlementSeam.ts`). Core enforcement
 * sites read one key at a time through `resolvePlanLimit`:
 *
 *   - `workflowRuns`     → `host/runStarter.ts` (`host/planRunLimit.ts`), monthly per tenant;
 *   - `aiCreditsMonthly` → `providers/managedProvider.ts` (`host/managedCredits.ts`);
 *   - feature-declared keys (`BackendFeature.hostContributions.enforcedPlanLimitKeys`)
 *     (KickTodo's enrollment cap; it reads billing directly because it is itself a feature;
 *     `clients` in campaign-ops and `activeCampaigns` in campaign-orchestration go
 *     through `assertPlanRoom`, ADR-1346).
 *
 * `ENFORCED_PLAN_LIMIT_KEYS` is the list of keys that HAVE an enforcement site.
 * The public pricing page and the entitlements route filter limits through
 * `displayablePlanLimits`, so the product can never advertise a limit nobody
 * enforces (ADR 0821 D6; ratchet: `test/adr0821-displayed-limits-ratchet.test.ts`).
 *
 * `OPENWOP_BILLING_EXEMPT_TENANTS` (ADR 0821 architect #1) names operator-service
 * tenants (conformance, showcase) that are exempt from LIMITS AND CREDITS ONLY.
 * It is read by the limit/credit enforcement sites and NEVER by the feature
 * paywall (`features/billing/entitlementGuard.ts`): a service tenant must not
 * become a free-everything backdoor.
 */

import { OpenwopError } from '../types.js';
import { featureEnforcedPlanLimitKeys } from './featureContributions.js';

/** The plan-limit keys that have an enforcement site somewhere in the host. */
export const PLAN_LIMIT_WORKFLOW_RUNS = 'workflowRuns';
export const PLAN_LIMIT_AI_CREDITS_MONTHLY = 'aiCreditsMonthly';

export const ENFORCED_PLAN_LIMIT_KEYS: readonly string[] = [
  PLAN_LIMIT_WORKFLOW_RUNS,
  PLAN_LIMIT_AI_CREDITS_MONTHLY,
];

/** ADR 1031 P2 — the host keys, then every composed feature's
 *  `hostContributions.enforcedPlanLimitKeys` (KickTodo: its enrollment cap). */
export function enforcedPlanLimitKeys(): string[] {
  return [...ENFORCED_PLAN_LIMIT_KEYS, ...featureEnforcedPlanLimitKeys()];
}

/** Returns the tenant's plan limits (`{}` = none configured / billing off). */
export type PlanLimitsResolver = (tenantId: string) => Promise<Record<string, number>>;

let resolver: PlanLimitsResolver | null = null;

/** Wire the plan-limits resolver (billing feature, at boot). Last wins. */
export function registerPlanLimitsResolver(fn: PlanLimitsResolver | null): void {
  resolver = fn;
}

/**
 * One plan limit for a tenant, or `null` when none is configured (billing off,
 * superadmin tenant, unset key, or no resolver wired). FAIL-OPEN on a read
 * error, the same posture as `workflowBudgetExhausted`: a limit read must never
 * be why a paying tenant's run fails. Callers decide what `null` means: for a
 * CAP it is "unlimited", for an ALLOWANCE it is "zero".
 */
export async function resolvePlanLimit(tenantId: string, key: string): Promise<number | null> {
  if (!resolver) return null;
  try {
    const limits = await resolver(tenantId);
    const v = limits[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  } catch {
    return null;
  }
}

/**
 * `OPENWOP_BILLING_EXEMPT_TENANTS` — a JSON array (`["conformance-prod"]`) or a
 * comma list. EXACT tenant-id match: these are operator-named service tenants,
 * and a prefix match would let a tenant id minted from user input inherit the
 * exemption.
 */
export function billingExemptTenants(): string[] {
  const raw = process.env.OPENWOP_BILLING_EXEMPT_TENANTS?.trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim()) : [];
    } catch {
      return [];
    }
  }
  return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
}

/** True iff the tenant is exempt from plan LIMITS and AI CREDITS (never the paywall).
 *
 *  ADR 0877 Q3 (user decision 2026-10-12): this list is NOT read by commerce
 *  platform settlement. Exempting a tenant from limits never lets its storefront
 *  take live money on the operator's Stripe account — that is the explicit
 *  `OPENWOP_COMMERCE_PLATFORM_TENANTS` list (`commerce-connect/storefrontSettlement.ts`). */
export function isBillingExemptTenant(tenantId: string): boolean {
  return billingExemptTenants().includes(tenantId);
}

/** Where a person sees and changes the plan. */
const PLAN_PATH = '/billing';

/**
 * ADR-1346 D1 — is there room under a plan's limit for ONE more? The owner of the rows
 * calls this before it writes a new one or brings one back, and says what counts. No number set for the
 * plan means no limit and no count is read. Checked, not locked: several creates at the
 * same moment can go a few over, which is accepted. Rows in use are never touched.
 */
export async function assertPlanRoom(tenantId: string, key: string, words: string, count: () => Promise<number>): Promise<void> {
  if (isBillingExemptTenant(tenantId)) return;
  const limit = await resolvePlanLimit(tenantId, key);
  if (limit === null) return;
  const used = await count();
  if (used < limit) return;
  throw new OpenwopError('forbidden', `Your plan's limit for ${words} is ${limit}, and this workspace has ${used}. Archive one or change your plan to make room.`, 403,
    { reason: 'plan_limit_reached', limitKey: key, limit, count: used, planPath: PLAN_PATH });
}

/** Only the limit keys that have an enforcement site (ADR 0821 D6 display rule). */
export function displayablePlanLimits(limits: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(limits)) if (enforcedPlanLimitKeys().includes(k)) out[k] = v;
  return out;
}
