/**
 * Core-shrink S8 — the `FrontendFeature.lockedUpsell` provider's body, one dynamic
 * hop away from the entry chunk.
 *
 * `routes.tsx` is evaluated in the entry chunk, and Vite lists each dynamic
 * import's static dependencies in the ENTRY chunk's preload map. Importing
 * `LockedUpgradePrompt` straight from `routes.tsx` therefore cost entry bytes (its
 * whole dependency list, measured +54 B gzip over the budget). This module has no
 * static imports, so the entry holds ONE `import()` of it with an empty dependency
 * list; the two real imports below (and their preload maps) live in this chunk, as
 * they used to live in the `LockedState` chunk before the slot existed.
 */
import type { LockedNavTargets, LockedUpsellView } from '../registry.js';

/** The upsell for `featureId`, rendered as the prompt plus "Export your data"; null when no bundle sells it. */
export const resolve = (featureId: string): Promise<LockedUpsellView | null> =>
  import('./LockedUpgradePrompt.js').then((m) => m.resolveLockedUpsell(featureId));

/** The nav's lock targets (ADR 0419 R3). */
export const targets = (): Promise<LockedNavTargets> => import('./lockedUpsell.js').then((m) => m.lockedTargets());
