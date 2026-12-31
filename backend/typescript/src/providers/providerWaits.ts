/**
 * Tells a live chat turn that a provider call is WAITING before it is sent again (a
 * rate limit or an overloaded provider, issue 7729), so the chat can say so instead of
 * showing "Thinking…" for up to a minute.
 *
 * A side channel for the same reason as `servedModelReports`: the wait is display
 * information about a live call, never part of a recorded result. The chat exchange
 * opens a scope around its dispatch; outside a scope a wait is reported to nobody.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** A shorter wait is over before anyone could read a line about it. */
export const MIN_REPORTED_WAIT_MS = 2_000;

const scope = new AsyncLocalStorage<(waitMs: number) => void>();

/** Called right before a wait starts. Never throws and never delays the call. */
export function noteProviderWait(waitMs: number): void {
  if (!Number.isFinite(waitMs) || waitMs < MIN_REPORTED_WAIT_MS) return;
  try { scope.getStore()?.(Math.round(waitMs)); } catch { /* display only */ }
}

/** Report `fn`'s waits to `onWait`, until `fn` settles: work it left running in the
 *  background keeps the scope, but no longer speaks for the turn. */
export async function withProviderWaits<T>(onWait: (waitMs: number) => void, fn: () => Promise<T>): Promise<T> {
  let live = true;
  try {
    return await scope.run((ms) => { if (live) onWait(ms); }, fn);
  } finally { live = false; }
}

/** Run `fn` outside any scope. The chat loop runs every tool this way: whatever a tool
 *  starts (a workflow, an evaluation) would otherwise inherit the turn's scope, because
 *  `AsyncLocalStorage` follows `setImmediate`, and its waits are not the chat's. */
export function withoutProviderWaits<T>(fn: () => T): T {
  return scope.exit(fn);
}
