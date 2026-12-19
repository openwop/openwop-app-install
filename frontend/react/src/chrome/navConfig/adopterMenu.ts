/**
 * ADR 1106 D2 (P2) — the adopter menu layer's loader.
 *
 * An adopter (a white-label downstream such as CasaVoga) declares its default
 * menu in `src/adopter/menu.ts`, a path openwop-app never writes (ADR 1031; the
 * white-label zip refuses to track anything under `src/adopter/`):
 *
 *   export const ADOPTER_MENU: AdopterMenuConfig = { items: { … }, headers: [ … ] };
 *
 * It is DATA, not a function over `FEATURES`, so it cannot widen a route's tier
 * or authority: it goes through `resolveNav` as the lowest of three layers
 * (`adopter ← tenant ← user`). An EAGER glob loads it, like the adopter feature
 * routes (`features/adopterFeatures.ts`); with no file (openwop-app itself) the
 * layer is `EMPTY_ADOPTER_MENU`, so the stock menu is unchanged.
 * `scripts/hostOnlyBuild.mjs` points this glob literal away in the adopter's
 * host-only budget build, as it does the feature globs.
 *
 * Entry-chunk code, so it refuses nothing here (ADR 0916 D3): the closed-world
 * check is `adopterMenuCheck.ts`, run as a test over this same file.
 */
import { EMPTY_ADOPTER_MENU, type AdopterMenuConfig } from './types.js';

/** The first module's `ADOPTER_MENU`, or the empty layer. */
export function collectAdopterMenu(modules: Readonly<Record<string, { ADOPTER_MENU?: AdopterMenuConfig }>>): AdopterMenuConfig {
  return Object.values(modules)[0]?.ADOPTER_MENU ?? EMPTY_ADOPTER_MENU;
}

/** The adopter's menu layer (empty in openwop-app, which has no `src/adopter/`). */
export const ADOPTER_MENU_LAYER: AdopterMenuConfig = collectAdopterMenu(
  import.meta.glob<{ ADOPTER_MENU?: AdopterMenuConfig }>('/src/adopter/menu.ts', { eager: true }),
);
