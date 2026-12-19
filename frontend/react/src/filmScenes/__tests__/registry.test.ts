import { describe, expect, it, vi } from 'vitest';
import { composeFilmRegistry } from '../../../../../contracts/filmSceneRegistry.js';
import type { FilmTransition } from '../../../../../contracts/filmTransitions.js';
import type { FilmSceneRenderer } from '../../../../../contracts/filmSceneRenderer.js';
import type { FrontendFeature } from '../../features/registry.js';
import { assertAdopterOnlyFilmModules, composeFilmModules, filmDescriptorEntries, FILM_MODULES, FILM_REGISTRY, loadFilmTransition } from '../registry.js';

/** ADR 1208 P2 (review H4): the browser pairs every descriptor with one adopter module. */
const schema = { type: 'object', additionalProperties: false, properties: { rungs: { type: 'integer', minimum: 1, maximum: 9 } } };
const registry = composeFilmRegistry(filmDescriptorEntries({
  '../../../../contracts/adopter/film-scenes/decktalk/ladder.ts': { filmSceneDescriptor: { id: 'decktalk.ladder@1', paramsSchema: schema, maxParamsBytes: 2048, sourceSha256: 'a'.repeat(64) } },
  '../../../../contracts/adopter/film-scenes/decktalk/curtain.ts': { filmTransitionDescriptor: { id: 'decktalk.curtain@1', sourceSha256: 'a'.repeat(64) } },
}), ['decktalk']);
const renderer: FilmSceneRenderer = { context: '2d', init: () => false, text: () => '' };
const curtain: FilmTransition = { id: 'decktalk.curtain@1', composite: p => ({ outgoing: { opacity: p < 1 ? 1 : 0, x: 0, y: 0, scale: 1 }, incoming: { opacity: p, x: 0, y: 0, scale: 1, clip: { kind: 'inset', top: 0, right: 0, bottom: 0, left: 0 } }, order: 'incoming-over' }) };
const feature = (over: Partial<FrontendFeature>): FrontendFeature => ({ id: 'decktalk', routes: [], ...over });
const both = feature({ filmScenes: [{ id: 'decktalk.ladder@1', load: async () => renderer }], filmTransitions: [{ id: 'decktalk.curtain@1', load: async () => curtain }] });

describe('ADR 1208 P2: the browser film registry', () => {
  it('composes the real install registry at load (empty in openwop-app; an adopter pairs every descriptor)', () => {
    // An adopter install registers its own scenes, so the load-time check is that every descriptor has exactly one module, not that
    // the registry is empty.
    expect([...FILM_MODULES.scenes.keys()].sort()).toEqual([...FILM_REGISTRY.scenes.keys()].sort());
    expect([...FILM_MODULES.transitions.keys()].sort()).toEqual([...(FILM_REGISTRY.transitions?.keys() ?? [])].sort());
  });
  it('pairs descriptors with modules, and refuses an unpaired id either way', () => {
    expect([...composeFilmModules(registry, [both]).scenes.keys()]).toEqual(['decktalk.ladder@1']);
    expect(() => composeFilmModules(registry, [feature({ filmTransitions: both.filmTransitions! })])).toThrow(/'decktalk.ladder@1' has a descriptor but no module/);
    expect(() => composeFilmModules(registry, [feature({ ...both, filmScenes: [...both.filmScenes!, { id: 'decktalk.extra@1', load: async () => renderer }] })])).toThrow(/'decktalk.extra@1' has a module but no descriptor/);
    expect(() => composeFilmModules(registry, [both, both])).toThrow(/declared twice/);
  });
  it('keeps film modules adopter-only', () => {
    expect(() => assertAdopterOnlyFilmModules([feature({ id: 'films', filmScenes: both.filmScenes! })])).toThrow(/only from adopter features \(ADR 1208 D3\): films/);
    expect(() => assertAdopterOnlyFilmModules([feature({ id: 'films' })])).not.toThrow();
  });
  it('loads an adopter transition only if it passes the continuity check', async () => {
    const modules = composeFilmModules(registry, [both]);
    expect(await loadFilmTransition('decktalk.curtain@1', modules)).toBe(curtain);
    expect((await loadFilmTransition('openwop.fade@1', modules))?.id).toBe('openwop.fade@1');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken: FilmTransition = { ...curtain, composite: p => ({ ...curtain.composite(p, undefined), incoming: { opacity: 0.5, x: 0, y: 0, scale: 1 } }) };
    const bad = composeFilmModules(registry, [feature({ ...both, filmTransitions: [{ id: 'decktalk.curtain@1', load: async () => broken }] })]);
    expect(await loadFilmTransition('decktalk.curtain@1', bad)).toBeUndefined();
    const misnamed = composeFilmModules(registry, [feature({ ...both, filmTransitions: [{ id: 'decktalk.curtain@1', load: async () => ({ ...curtain, id: 'decktalk.other@1' }) }] })]);
    expect(await loadFilmTransition('decktalk.curtain@1', misnamed)).toBeUndefined();
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});
