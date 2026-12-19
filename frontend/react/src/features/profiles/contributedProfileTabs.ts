/**
 * Core-shrink Wave 2 (ADR 1241, S8 `profileTabs`) — which feature-contributed My
 * Profile tabs the page lists, and in what state each panel is.
 *
 * Pure, so the rule is testable without the registry's top-level await. The page
 * (`ProfilePage.tsx`) reads the declarations through `featureProfileTabs()` and
 * passes them here with the caller's toggle state.
 *
 * The TWIN-UX-1 rule applies to every contributed tab, not only the twin one:
 * `useFeatureVisible` reads false for anything not resolved yet, which is true for a
 * moment on every page load, so gating the LIST on "enabled" alone would make
 * `?tab=<key>` bounce to the profile tab on a cold load, and a failed toggle read
 * would hide a tab whose feature is on. An unknown state keeps the tab listed; only
 * a toggle that RESOLVED off (or a plan lock) removes it. The panel then says which
 * of the three it is (ready, still checking, could not check).
 */
import type { FeatureProfileTab } from '../registry.js';

export type ContributedProfileTab = FeatureProfileTab & { featureId: string };

export interface ProfileTabAccess {
  /** The feature's toggle resolved ON for the caller. */
  enabled: (featureId: string) => boolean;
  /** The feature is on but the caller's plan does not entitle it. */
  locked: (featureId: string) => boolean;
  /** The toggle assignments are still being read. */
  loading: boolean;
  /** The last read of the assignments failed. */
  resolutionFailed: boolean;
}

/** The contributed tabs to list, in registry order. A key that collides with a host
 *  tab, or repeats an earlier contribution, is dropped (the host's tab wins). */
export function listedProfileTabs(
  contributed: readonly ContributedProfileTab[],
  hostKeys: readonly string[],
  access: ProfileTabAccess,
): ContributedProfileTab[] {
  const taken = new Set(hostKeys);
  const out: ContributedProfileTab[] = [];
  for (const tab of contributed) {
    if (taken.has(tab.key)) continue;
    if (access.locked(tab.featureId)) continue;
    if (!access.enabled(tab.featureId) && !access.loading && !access.resolutionFailed) continue;
    taken.add(tab.key);
    out.push(tab);
  }
  return out;
}

/** What a listed contributed tab's panel shows. */
export function contributedPanelState(tab: ContributedProfileTab, access: ProfileTabAccess): 'ready' | 'loading' | 'failed' {
  if (access.enabled(tab.featureId)) return 'ready';
  return access.resolutionFailed ? 'failed' : 'loading';
}
