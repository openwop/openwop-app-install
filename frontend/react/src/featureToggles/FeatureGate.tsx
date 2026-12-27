/**
 * FeatureGate — the lock, for a PART of a page (ADR 0419).
 *
 * `EntitlementGuard` locks a whole route. A card on an open page that belongs to
 * another feature had no such check, so on a plan without that feature it showed a
 * failed read, a wrong reason, or a dialog that failed when it was submitted. This
 * asks the same access context and says the same thing first, in one line.
 *
 * It decides nothing: `useFeatureLocked` says what is locked, the store's own upsell
 * says who may buy it (`LockedLine`), and the server enforces both.
 * A plan is only ever read, never named here. An operator the server exempts is
 * sent an unrestricted plan, so nothing is locked for them.
 *
 * Import it from lazily loaded pages only; the line itself is one more hop.
 */
import { lazy, Suspense, type ReactElement, type ReactNode } from 'react';
import { InlineState } from '../ui/InlineState.js';
import { useAllFeatureAccess, useFeatureLocked, useFeatureVisible } from './FeatureAccessContext.js';
import type { LockedPart } from './LockedLine.js';

const LockedLine = lazy(() => import('./LockedLine.js').then((m) => ({ default: m.LockedLine })));

/**
 * - `on`: show it.
 * - `locked`: switched on, but the plan does not include it.
 * - `off`: switched off for this workspace. This wins over the plan: buying it
 *   would not turn it on.
 * - `unknown`: not resolved yet, or the read failed. Never read it as `off`.
 */
export type FeatureGateState = 'on' | 'locked' | 'off' | 'unknown';

export function useFeatureGate(): (featureId: string) => FeatureGateState {
  const { loading, resolutionFailed } = useAllFeatureAccess();
  const visible = useFeatureVisible();
  const locked = useFeatureLocked();
  return (featureId) => {
    if (loading || resolutionFailed) return 'unknown';
    if (!visible(featureId)) return 'off';
    return locked(featureId) ? 'locked' : 'on';
  };
}

/** The locked ones among `parts` as one line; nothing when none is locked. */
export function LockedParts({ parts }: { parts: readonly LockedPart[] }): ReactElement | null {
  const gate = useFeatureGate();
  const locked = parts.filter((p) => gate(p.featureId) === 'locked');
  if (locked.length === 0) return null;
  return <Suspense fallback={<InlineState kind="loading" />}><LockedLine parts={locked} /></Suspense>;
}

export function FeatureGate({ featureId, label, off = null, quiet = false, children }: LockedPart & {
  /** What to show when the workspace has it switched off (nothing by default). */
  off?: ReactNode;
  /** Show nothing when locked: the page lists it in its own `LockedParts`. */
  quiet?: boolean;
  children: ReactNode;
}): ReactElement | null {
  const { loading } = useAllFeatureAccess();
  const state = useFeatureGate()(featureId);
  if (state === 'locked') return quiet ? null : <LockedParts parts={[{ featureId, label }]} />;
  if (state === 'off') return <>{off}</>;
  // A failed read shows the part: its own request gets the server's real answer.
  if (state === 'unknown' && loading) return null;
  return <>{children}</>;
}
