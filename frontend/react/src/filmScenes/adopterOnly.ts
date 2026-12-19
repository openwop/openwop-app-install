/**
 * ADR 1208 D3 — the boot-time rule that only ADOPTER features may declare film
 * modules. Kept apart from `registry.ts` so `features/registry.ts` (entry chunk)
 * can run it without pulling the film contracts into the entry bundle; the full
 * registry is composed, and refuses an unpaired id, when a films surface loads.
 */
import type { FrontendFeature } from '../features/registry.js';

/** The registry is populated only from ADOPTER code: a first-party feature may not declare film modules. */
export function assertAdopterOnlyFilmModules(firstParty: readonly FrontendFeature[]): void {
  const offenders = firstParty.filter(f => (f.filmScenes?.length ?? 0) + (f.filmTransitions?.length ?? 0) > 0).map(f => f.id);
  if (offenders.length) throw new Error(`film scene/transition modules come only from adopter features (ADR 1208 D3): ${offenders.join(', ')}`);
}
