import { describe, expect, it, vi } from 'vitest';
import { LADDER, ladderFilm } from './support/filmSceneTestRegistry.js';

/**
 * ADR 1208 P1 (review M5), the seed half. The `from-artifact` seed route needs a real
 * readable run, so this pins the wiring one level down: the films feature hands
 * the canvas-editor seam a save validator AND a seed validator, and both are the
 * strict, registry-carrying write check. The HTTP save path is covered end to end by
 * films-1208-routes.test.ts.
 */
vi.mock('../src/features/filmSceneRegistry.js', async (importOriginal) => {
  const fixture = await import('./support/filmSceneTestRegistry.js');
  return { ...await importOriginal<typeof import('../src/features/filmSceneRegistry.js')>(), installFilmRegistry: () => fixture.TEST_REGISTRY };
});
const captured = vi.hoisted(() => ({ cfg: null as null | Record<string, unknown> }));
vi.mock('../src/features/canvasEditorRoutes.js', () => ({ registerCanvasEditorRoutes: (_deps: unknown, cfg: Record<string, unknown>) => { captured.cfg = cfg; } }));

describe('ADR 1208 P1: both film writers are strict', () => {
  it('save and seed validators refuse an unknown renderer and bad params, and accept a known one', async () => {
    const { filmsFeature } = await import('../src/features/films/feature.js');
    filmsFeature.registerRoutes!({} as never);
    type Validate = (state: Record<string, unknown>) => { errors: { message: string }[] };
    const cfg = captured.cfg as { validate: Validate; validateSeed: Validate };
    for (const writer of [cfg.validate, cfg.validateSeed]) {
      const run = (film: unknown) => writer(film as Record<string, unknown>).errors.map(e => e.message);
      expect(run(ladderFilm())).toEqual([]);
      expect(run(ladderFilm('test.removed@1'))).toEqual(['Unknown scene renderer.']);
      expect(run(ladderFilm(LADDER.id, { rungs: 0 }))).toEqual(['Number is outside its limits.']);
    }
  });
});
