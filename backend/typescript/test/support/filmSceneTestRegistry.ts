/** ADR 1208 P1 — a test-only scene renderer descriptor and films that use it. */
import type { FilmRegistry, FilmSceneDescriptor, FilmSpec } from '../../../../contracts/films.js';
import { storyFilm } from './filmIdentityFixtures.js';

export const LADDER: FilmSceneDescriptor = {
  id: 'test.ladder@1', maxParamsBytes: 8192,
  paramsSchema: { type: 'object', additionalProperties: false, required: ['rungs'], properties: {
    rungs: { type: 'integer', minimum: 1, maximum: 10 }, label: { type: 'string', maxLength: 40 },
    colors: { type: 'array', maxItems: 4, items: { enum: ['accent', 'ink'] } },
  } },
};
export const TEST_REGISTRY: FilmRegistry = { scenes: new Map([[LADDER.id, LADDER]]) };

/** storyFilm with one ladder scene element in scene two, climbing over three cues. */
export function ladderFilm(renderer = LADDER.id, params: Record<string, unknown> = { rungs: 3, label: 'Growth' }): FilmSpec {
  const film = storyFilm();
  film.scenes[1]!.elements.push({ id: 'ladder', kind: 'scene', renderer, params, alt: 'A ladder that climbs three rungs', width: 0.4, height: 0.6, initial: { x: 0.5, y: 0.2, opacity: 1, scale: 1 } });
  film.scenes[1]!.cues = [0.33, 0.66, 1].map((phase, i) => ({ id: `rung-${i + 1}`, label: `Rung ${i + 1}`, durationMs: 600, changes: [{ elementId: 'ladder', to: { phase } }] }));
  return film;
}
