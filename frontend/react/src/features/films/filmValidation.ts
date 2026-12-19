import { validateFilm, type FilmIssue } from '../../../../../contracts/films.js';
import { FILM_REGISTRY } from '../../filmScenes/registry.js';

/** ADR 1208 D4: every browser path that loads a film reads it. It tolerates only a
 * scene renderer the install no longer has (drawn as `alt`); a known renderer's
 * params are still checked. Writes are the backend's, and strict. */
export function filmReadIssues(film: unknown): FilmIssue[] { return validateFilm(film, FILM_REGISTRY, 'read'); }
