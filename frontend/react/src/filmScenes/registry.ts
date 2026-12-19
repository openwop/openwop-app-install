/**
 * ADR 1208 D3 — the browser's copy of the install's ONE closed film registry, and the
 * shell seam that pairs each descriptor with the adopter module that draws it.
 *
 * A shell module, outside `src/features/`, so adopter code never imports the
 * excludable films feature (ADR 0630); the films feature reads this registry and owns
 * no second one. Composition runs at module load, the first time a films surface
 * imports this module: a bad descriptor, a descriptor with no module, or a module with
 * no descriptor throws (review H4). It is kept out of the entry chunk
 * (check-bundle-budget); `features/registry.ts` runs only the cheap adopter-only check
 * at boot (`adopterOnly.ts`). The backend composes the same descriptors at boot, so a
 * bad descriptor still stops the install, and `__tests__/registry.test.ts` loads this
 * module, so CI runs the pairing check over the adopter's real files before release.
 */
import { composeFilmRegistry, type FilmDescriptorEntry } from '../../../../contracts/filmSceneRegistry.js';
import type { FilmRegistry } from '../../../../contracts/films.js';
import type { FilmSceneRenderer } from '../../../../contracts/filmSceneRenderer.js';
import { filmTransitionIssues, hostFilmTransition, type FilmTransition } from '../../../../contracts/filmTransitions.js';
import { ADOPTER_FRONTEND_FEATURES } from '../features/adopterFeatures.js';
import type { FrontendFeature } from '../features/registry.js';

const DESCRIPTOR_PATH_RE = /\/contracts\/adopter\/film-scenes\/([^/]+\/[^/]+\.ts)$/;
/** Glob keys (any relative prefix) → `<feature-id>/<name>.ts` entries. */
export function filmDescriptorEntries(globbed: Readonly<Record<string, unknown>>): FilmDescriptorEntry[] {
  return Object.entries(globbed).map(([key, module]) => {
    const path = DESCRIPTOR_PATH_RE.exec(key.replace(/\\/g, '/'))?.[1] ?? key;
    return { path, module: (module ?? {}) as Readonly<Record<string, unknown>> };
  });
}

export interface FilmModules {
  scenes: ReadonlyMap<string, () => Promise<FilmSceneRenderer>>;
  transitions: ReadonlyMap<string, () => Promise<FilmTransition>>;
}
/** Pair every descriptor with exactly one adopter module, and refuse the rest. */
export function composeFilmModules(registry: FilmRegistry, adopter: readonly FrontendFeature[]): FilmModules {
  const scenes = new Map<string, () => Promise<FilmSceneRenderer>>(), transitions = new Map<string, () => Promise<FilmTransition>>();
  const add = <T>(into: Map<string, () => Promise<T>>, kind: string, owner: string, id: string, load: () => Promise<T>) => {
    if (into.has(id)) throw new Error(`film ${kind} '${id}' is declared twice (feature '${owner}') (ADR 1208 D3)`);
    into.set(id, load);
  };
  for (const feature of adopter) {
    for (const d of feature.filmScenes ?? []) add(scenes, 'scene renderer', feature.id, d.id, d.load);
    for (const d of feature.filmTransitions ?? []) add(transitions, 'transition', feature.id, d.id, d.load);
  }
  const unpaired = (kind: string, descriptors: Iterable<string>, modules: ReadonlyMap<string, unknown>) => {
    const ids = new Set(descriptors);
    for (const id of ids) if (!modules.has(id)) throw new Error(`film ${kind} '${id}' has a descriptor but no module: declare it on the owning adopter feature (ADR 1208 D3, review H4)`);
    for (const id of modules.keys()) if (!ids.has(id)) throw new Error(`film ${kind} '${id}' has a module but no descriptor under contracts/adopter/film-scenes/ (ADR 1208 D3, review H4)`);
  };
  unpaired('scene renderer', registry.scenes.keys(), scenes);
  unpaired('transition', registry.transitions?.keys() ?? [], transitions);
  return { scenes, transitions };
}
export { assertAdopterOnlyFilmModules } from './adopterOnly.js';

const DESCRIPTORS = import.meta.glob(['../../../../contracts/adopter/film-scenes/*/*.ts', '!**/*.test.ts', '!**/*.d.ts'], { eager: true });
export const FILM_REGISTRY: FilmRegistry = composeFilmRegistry(filmDescriptorEntries(DESCRIPTORS), ADOPTER_FRONTEND_FEATURES.map(f => f.id));
export const FILM_MODULES: FilmModules = composeFilmModules(FILM_REGISTRY, ADOPTER_FRONTEND_FEATURES);

interface Loaded<T> { ready: Map<string, T | null>; pending: Map<string, Promise<T | undefined>> }
const caches = new WeakMap<FilmModules, { scenes: Loaded<FilmSceneRenderer>; transitions: Loaded<FilmTransition> }>();
function cacheFor(modules: FilmModules) {
  let c = caches.get(modules);
  if (!c) { c = { scenes: { ready: new Map(), pending: new Map() }, transitions: { ready: new Map(), pending: new Map() } }; caches.set(modules, c); }
  return c;
}
function load<T>(cache: Loaded<T>, id: string, loader: (() => Promise<T>) | undefined, accept: (value: T) => string[], kind: string): Promise<T | undefined> {
  if (cache.ready.has(id)) return Promise.resolve(cache.ready.get(id) ?? undefined);
  const inflight = cache.pending.get(id);
  if (inflight) return inflight;
  if (!loader) return Promise.resolve(undefined);
  const run = loader().then(value => {
    const issues = accept(value);
    if (issues.length) { console.error(`film ${kind} ${id} refused (ADR 1208): ${issues.join('; ')}`); return undefined; }
    return value;
  }, (error: unknown) => { console.error(`film ${kind} ${id} failed to load`, error); return undefined; })
    .then(value => { cache.ready.set(id, value ?? null); cache.pending.delete(id); return value; });
  cache.pending.set(id, run);
  return run;
}

/** A transition ready to composite now: a host built-in, or an adopter one already loaded. */
export function peekFilmTransition(id: string, modules: FilmModules = FILM_MODULES): FilmTransition | undefined {
  return hostFilmTransition(id) ?? cacheFor(modules).transitions.ready.get(id) ?? undefined;
}
/**
 * Load an adopter transition. One that fails the continuity/purity check (review H3)
 * or names another id is refused: it is never used, and the stage cuts instead.
 */
export function loadFilmTransition(id: string, modules: FilmModules = FILM_MODULES): Promise<FilmTransition | undefined> {
  const built = hostFilmTransition(id);
  if (built) return Promise.resolve(built);
  return load(cacheFor(modules).transitions, id, modules.transitions.get(id), t => t.id === id ? filmTransitionIssues(t) : [`module id '${t.id}' is not '${id}'`], 'transition');
}
/** A scene renderer already loaded (undefined while loading, unknown, or refused). */
export function peekFilmScene(id: string, modules: FilmModules = FILM_MODULES): FilmSceneRenderer | undefined {
  return cacheFor(modules).scenes.ready.get(id) ?? undefined;
}
/** Load a registered renderer module; a module that is not a renderer is refused. */
export function loadFilmScene(id: string, modules: FilmModules = FILM_MODULES): Promise<FilmSceneRenderer | undefined> {
  return load(cacheFor(modules).scenes, id, modules.scenes.get(id), r => r && (r.context === 'webgl2' || r.context === '2d') && typeof r.init === 'function' && typeof r.text === 'function' ? [] : ['not a FilmSceneRenderer'], 'scene renderer');
}
