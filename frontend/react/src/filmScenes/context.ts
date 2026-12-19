/** ADR 1208 D5 — what a film stage draws scene elements with: the install registry,
 * its adopter modules, and the document's ONE shared-context driver. A context so the
 * presenter's two stages and the editor preview share one driver, and so tests can
 * supply their own. */
import { createContext } from 'react';
import { createFilmSceneDriver, type FilmSceneDriver } from '../../../../contracts/filmSceneDriver.js';
import type { FilmRegistry } from '../../../../contracts/films.js';
import { FILM_MODULES, FILM_REGISTRY, type FilmModules } from './registry.js';

export interface FilmScenesValue { registry: FilmRegistry; modules: FilmModules; driver: FilmSceneDriver }
let documentDriver: FilmSceneDriver | null = null;
/** The document's driver, created on first use; null-surface (alt only) without OffscreenCanvas. */
export function documentFilmSceneDriver(): FilmSceneDriver {
  documentDriver ??= createFilmSceneDriver({
    createSurface: () => typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1) : null,
    now: () => performance.now(),
  });
  return documentDriver;
}
const defaults: FilmScenesValue = {
  registry: FILM_REGISTRY, modules: FILM_MODULES,
  get driver() { return documentFilmSceneDriver(); },
};
export const FilmScenesContext = createContext<FilmScenesValue>(defaults);
