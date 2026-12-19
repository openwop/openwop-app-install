/** ADR 1208 D3 — composing the install's ONE closed registry of scene renderer and
 * transition descriptors, identically in the backend (authority) and the browser
 * (player, audience window).
 *
 * Descriptors are pure data in adopter source at
 * `contracts/adopter/film-scenes/<feature-id>/<name>.ts`, a path openwop-app never
 * writes. Each file exports exactly one of `filmSceneDescriptor` or
 * `filmTransitionDescriptor`. The backend reaches them through a generated index
 * (`backend/typescript/scripts/gen-adopter-features.mjs`), the browser through an
 * eager glob (`frontend/react/src/filmScenes/registry.ts`); both hand the modules to
 * `composeFilmRegistry`, so both sides refuse exactly the same things at boot.
 *
 * Film data supplies only an id and params. It can never supply code, a URL,
 * shader text or a schema; a descriptor that carries anything but data is refused.
 */
import { filmParamsSchemaIssues, FILM_LIMITS, FILM_RENDERER_ID_PATTERN, type FilmRegistry, type FilmSceneDescriptor, type FilmTransitionDescriptor } from './films.js';
import { HOST_FILM_TRANSITIONS } from './filmTransitions.js';

/** `<feature-id>/<name>.ts`, relative to `contracts/adopter/film-scenes/`. */
export const FILM_DESCRIPTOR_PATH_RE = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/([a-z0-9][a-z0-9-]*)\.ts$/;
export interface FilmDescriptorEntry { path: string; module: Readonly<Record<string, unknown>> }
export const EMPTY_FILM_REGISTRY: FilmRegistry = Object.freeze({ scenes: new Map(), transitions: new Map() });

const isPlainData = (value: unknown): boolean => {
  try { return JSON.stringify(JSON.parse(JSON.stringify(value))) === JSON.stringify(value) && !hasFunction(value); } catch { return false; }
};
function hasFunction(value: unknown): boolean {
  if (typeof value === 'function') return true;
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).some(hasFunction);
  return false;
}
const idRe = new RegExp(FILM_RENDERER_ID_PATTERN);

/**
 * Compose the closed registry. Throws (= the app refuses to boot) on: a path that is
 * not `<feature-id>/<name>.ts`; a feature id that is not a registered ADR 1031 adopter
 * feature; a file exporting neither or both descriptors; an id whose namespace is not
 * the directory's feature id (review H4: the descriptor's directory binds an id to its
 * owner); the host's `openwop.` namespace; a duplicate id; a params schema outside the
 * interpreter subset; a size limit above 8 KB; a descriptor that is not pure data.
 */
export function composeFilmRegistry(entries: readonly FilmDescriptorEntry[], adopterFeatureIds: Iterable<string>): FilmRegistry {
  const owners = new Set(adopterFeatureIds);
  const scenes = new Map<string, FilmSceneDescriptor>(), transitions = new Map<string, FilmTransitionDescriptor>();
  const taken = new Set<string>(HOST_FILM_TRANSITIONS.map(t => t.id));
  for (const { path, module } of [...entries].sort((a, b) => a.path.localeCompare(b.path))) {
    const fail = (why: string): never => { throw new Error(`film scene descriptor '${path}': ${why} (ADR 1208 D3)`); };
    const match = FILM_DESCRIPTOR_PATH_RE.exec(path);
    if (!match) fail('must live at contracts/adopter/film-scenes/<feature-id>/<name>.ts');
    const featureId = match![1]!;
    if (!owners.has(featureId)) fail(`'${featureId}' is not a registered ADR 1031 adopter feature`);
    const scene = module.filmSceneDescriptor, transition = module.filmTransitionDescriptor;
    if ((scene === undefined) === (transition === undefined)) fail('must export exactly one of filmSceneDescriptor or filmTransitionDescriptor');
    const descriptor = (scene ?? transition) as Record<string, unknown>;
    if (!descriptor || typeof descriptor !== 'object' || !isPlainData(descriptor)) fail('a descriptor is pure data: no functions, classes or non-JSON values');
    const id = descriptor.id;
    if (typeof id !== 'string' || !idRe.test(id) || id.length > 100) fail(`id ${JSON.stringify(id)} is not <feature-id>.<name>@<major>`);
    const namespace = (id as string).slice(0, (id as string).indexOf('.'));
    if (namespace === 'openwop') fail(`the openwop. namespace belongs to the host`);
    if (namespace !== featureId) fail(`id '${String(id)}' must be namespaced by its directory's feature id '${featureId}'`);
    if (taken.has(id as string)) fail(`duplicate id '${String(id)}'`);
    taken.add(id as string);
    // D3a: every module the pack build inlines is pinned by the SHA-256 of its LF-normalised source.
    if (typeof descriptor.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(descriptor.sourceSha256)) fail('sourceSha256 (64 lowercase hex characters) is required (ADR 1208 D3a)');
    if (transition !== undefined) {
      if (Object.keys(descriptor).some(k => k !== 'id' && k !== 'sourceSha256')) fail('a transition descriptor is { id, sourceSha256 } only (v1 enter carries no params)');
      transitions.set(id as string, Object.freeze({ id: id as string, sourceSha256: descriptor.sourceSha256 as string }));
      continue;
    }
    const allowed = new Set(['id', 'paramsSchema', 'maxParamsBytes', 'sourceSha256']);
    const extra = Object.keys(descriptor).filter(k => !allowed.has(k));
    if (extra.length) fail(`unknown descriptor fields: ${extra.join(', ')}`);
    const issues = filmParamsSchemaIssues(descriptor.paramsSchema);
    if (issues.length) fail(`params schema is outside the supported subset: ${issues.join('; ')}`);
    const max = descriptor.maxParamsBytes;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > FILM_LIMITS.sceneParamsBytes) fail(`maxParamsBytes must be an integer from 1 to ${FILM_LIMITS.sceneParamsBytes}`);
    scenes.set(id as string, Object.freeze(structuredClone(descriptor) as unknown as FilmSceneDescriptor));
  }
  return Object.freeze({ scenes, transitions });
}
