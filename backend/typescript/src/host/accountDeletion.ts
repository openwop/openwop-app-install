/**
 * Core-shrink S9 (ADR 1241 Wave 0) — the account-deletion hook seam.
 *
 * `routes/account.ts` (`DELETE /host/openwop-app/account`) used to import the
 * billing service directly to cancel the tenant's Stripe subscriptions, which
 * made billing reachable from every build. The step is now a hook the owning
 * feature registers from its `feature.ts` (billing registers `billing`).
 *
 * WHEN a hook runs, and what its failure means — unchanged from the inline call:
 *  - All hooks run at step (1) of the delete, AFTER the sole-owner and legal-hold
 *    refusals and BEFORE anything irreversible (the row disable, the delegation
 *    revocation, the wipe).
 *  - In ascending `order` (ties: registration order). A hook that THROWS stops
 *    the run: later hooks do not run, and the error propagates unchanged as the
 *    delete's response (billing's 503 `service_unavailable`), so nothing is wiped
 *    and the person can retry. A hook must therefore be safe to re-run.
 *  - With no hook registered (a build without billing) the run is a no-op and
 *    reports zero subscriptions — what the inline call returned for a tenant
 *    with no open subscription.
 *
 * The subscription counts are summed across hooks and keep feeding the same
 * response and audit fields (`stripeSubscriptionsCanceled`, …).
 */

import { createLogger } from '../observability/logger.js';

const log = createLogger('host.accountDeletion');

/** Recurring charges a hook dealt with, by outcome (counts only). */
export interface AccountDeletionSubscriptions {
  /** Canceled by this delete. */
  canceled: number;
  /** Already ended at the provider: nothing to do. */
  alreadyEnded: number;
  /** Unknown to the provider for the configured key: nothing to cancel. */
  unknown: number;
}

export interface AccountDeletionHookResult {
  subscriptions?: AccountDeletionSubscriptions;
}

export interface AccountDeletionHook {
  /** Stable id (the owning feature's id), for diagnostics and the census. */
  id: string;
  /** Lower runs first. */
  order: number;
  /** Runs before anything irreversible. Throwing REFUSES the delete. */
  beforeDelete(tenantId: string, ctx?: { actingUserId?: string }): Promise<AccountDeletionHookResult | void>;
  /** The retention sweep is about to tear down an abandoned anonymous tenant. Nobody is
   *  there to retry, so a throw is logged and the teardown goes on. */
  beforeAnonTeardown?(tenantId: string): Promise<void>;
}

export interface AccountDeletionHooksOutcome {
  subscriptions: AccountDeletionSubscriptions;
}

const hooks: AccountDeletionHook[] = [];

/** Register (or, by `id`, replace) an account-deletion hook. Idempotent per id,
 *  so a repeated `createApp` (tests, hot reload) does not run a hook twice. */
export function registerAccountDeletionHook(hook: AccountDeletionHook): void {
  const at = hooks.findIndex((h) => h.id === hook.id);
  if (at >= 0) hooks[at] = hook;
  else hooks.push(hook);
}

/** The registered hook ids, in run order. */
export function registeredAccountDeletionHookIds(): string[] {
  return ordered().map((h) => h.id);
}

/** Test seam (never routed): drop one hook by id; returns a restore fn. */
export function __unregisterAccountDeletionHookForTests(id: string): () => void {
  const at = hooks.findIndex((h) => h.id === id);
  if (at < 0) return () => {};
  const [prev] = hooks.splice(at, 1);
  return () => { if (prev && !hooks.some((h) => h.id === prev.id)) hooks.splice(Math.min(at, hooks.length), 0, prev); };
}

function ordered(): AccountDeletionHook[] {
  return hooks.map((h, i) => ({ h, i })).sort((a, b) => a.h.order - b.h.order || a.i - b.i).map(({ h }) => h);
}

/** Run every hook for `tenantId`, in order. A throw stops the run and propagates. */
export async function runAccountDeletionHooks(tenantId: string, ctx: { actingUserId?: string } = {}): Promise<AccountDeletionHooksOutcome> {
  const subscriptions: AccountDeletionSubscriptions = { canceled: 0, alreadyEnded: 0, unknown: 0 };
  for (const hook of ordered()) {
    const r = await hook.beforeDelete(tenantId, ctx);
    if (r?.subscriptions) {
      subscriptions.canceled += r.subscriptions.canceled;
      subscriptions.alreadyEnded += r.subscriptions.alreadyEnded;
      subscriptions.unknown += r.subscriptions.unknown;
    }
  }
  return { subscriptions };
}

/** Run every hook's anonymous-teardown step. Never throws. */
export async function runAnonTeardownHooks(tenantId: string): Promise<void> {
  for (const hook of ordered()) {
    try { await hook.beforeAnonTeardown?.(tenantId); }
    catch (err) { log.warn('anon_teardown_hook_failed', { tenantId, hook: hook.id, error: err instanceof Error ? err.message : String(err) }); }
  }
}
