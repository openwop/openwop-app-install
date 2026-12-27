/**
 * ADR 1284 — the Material 3 COMPACT window class (width < 600px, a phone held
 * upright). The shared chat's header switches to its compact form here: the
 * agent and the conversation's subject first, the model controls in ⋮ More.
 *
 * A breakpoint, never a measurement loop (the canvas top bar's CV-15 precedent,
 * `ui/useMediaQuery`). 599px is the governed `600 - 1` complement
 * (scripts/check-breakpoints.mjs). jsdom has no matchMedia, so tests render the
 * wide header unless they stub it.
 */
import { useMediaQuery } from '../../ui/useMediaQuery.js';

export const COMPACT_WINDOW_QUERY = '(max-width: 599px)';

export function useCompactWindow(): boolean {
  return useMediaQuery(COMPACT_WINDOW_QUERY);
}
