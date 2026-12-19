/** ADR 1208 D3 — the backend's copy of the install's ONE closed film registry: the
 * adopter descriptors under `contracts/adopter/film-scenes/` (none in openwop-app),
 * composed and checked at module load, so a bad descriptor stops the boot exactly as
 * a duplicate feature id does (`composeBackendFeatures`). Every film write and read
 * passes this registry to `validateFilm` (`features/films/feature.ts`).
 *
 * This is the backend shell seam adopter code uses too (DeckTalk upstream ask U1): it
 * sits outside `src/features/`, so `validateFilm(value, installFilmRegistry(), mode)`
 * needs no import of the excludable films feature (ADR 0630).
 *
 * D3a "App startup" (upstream ask U2): `checkFilmScenePackPins` compares each mounted
 * pack's generated `film-scenes-runtime.mjs` with the descriptor pins and with the
 * host's own shared-context driver, and records an export status per renderer and
 * transition. A drifted copy makes export (release generation, render requests) fail
 * typed; live presenting never consults it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { composeFilmRegistry } from '../../../../contracts/filmSceneRegistry.js';
import { FILM_SCENE_DRIVER_SHA256, filmScenesRuntimeIssues, lfNormalise, type FilmScenesRuntime } from '../../../../contracts/filmSceneCompiler.js';
import type { FilmRegistry, FilmSpec } from '../../../../contracts/films.js';
// ADR 1208 D3: the feature ids come from the film index, not adopterFeatures.generated.ts, whose
// feature imports reach src/index.ts and form a cycle when an adopter ships features.
import { ADOPTER_FILM_DESCRIPTORS, ADOPTER_FILM_FEATURE_DIRS as ADOPTER_FEATURE_DIRS } from './adopterFilmScenes.generated.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.filmScenes');
const REGISTRY: FilmRegistry = composeFilmRegistry(ADOPTER_FILM_DESCRIPTORS, ADOPTER_FEATURE_DIRS);
export function installFilmRegistry(): FilmRegistry { return REGISTRY; }

/**
 * `ok`: a mounted pack inlines exactly the pinned source (and the host's driver).
 * `scene_renderer_drift`: a pack inlines a different source or driver, or its runtime
 * module is malformed. `not_packaged`: no mounted pack carries it; export cannot draw
 * it either, so it is refused as `scene_renderer_unavailable`.
 */
export type FilmSceneExportStatus = 'ok' | 'scene_renderer_drift' | 'not_packaged';
let exportStatus = new Map<string, FilmSceneExportStatus>();
export function filmSceneExportStatus(id: string): FilmSceneExportStatus { return exportStatus.get(id) ?? 'not_packaged'; }
/** Every status the last startup check recorded, for adopter export code and diagnostics. */
export function filmSceneExportStatuses(): ReadonlyMap<string, FilmSceneExportStatus> { return exportStatus; }

/** The typed reasons a film cannot be exported (released or rendered) right now; empty = it can. */
export function filmExportIssues(film: FilmSpec): { code: 'scene_renderer_drift' | 'scene_renderer_unavailable'; id: string }[] {
  const ids = new Set<string>();
  for (const scene of film.scenes) {
    for (const e of scene.elements) if (e.kind === 'scene' && e.renderer) ids.add(e.renderer);
    if (scene.enter && !scene.enter.transition.startsWith('openwop.')) ids.add(scene.enter.transition);
  }
  return [...ids].sort().flatMap(id => {
    const status = filmSceneExportStatus(id);
    return status === 'ok' ? [] : [{ code: status === 'scene_renderer_drift' ? 'scene_renderer_drift' as const : 'scene_renderer_unavailable' as const, id }];
  });
}

const sha256 = (text: string) => createHash('sha256').update(lfNormalise(text), 'utf8').digest('hex');
export function defaultFilmScenePackRoots(): string[] { return [process.env.OPENWOP_PACK_DIR ?? join(homedir(), '.openwop-packs')]; }

export async function checkFilmScenePackPins(options: { roots?: string[]; registry?: FilmRegistry; driverSha256?: string } = {}): Promise<ReadonlyMap<string, FilmSceneExportStatus>> {
  const registry = options.registry ?? REGISTRY;
  const pins = new Map<string, string>();
  for (const d of registry.scenes.values()) if (d.sourceSha256) pins.set(d.id, d.sourceSha256);
  for (const d of registry.transitions?.values() ?? []) if (d.sourceSha256) pins.set(d.id, d.sourceSha256);
  const next = new Map<string, FilmSceneExportStatus>([...pins.keys()].map(id => [id, 'not_packaged']));
  // Upstream (no adopter descriptor) nothing is imported from any pack.
  if (pins.size === 0) { exportStatus = next; return next; }
  const driverSha = options.driverSha256 ?? FILM_SCENE_DRIVER_SHA256;
  for (const root of options.roots ?? defaultFilmScenePackRoots()) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root).sort()) {
      const file = join(root, entry, 'film-scenes-runtime.mjs');
      try { if (!statSync(join(root, entry)).isDirectory() || !existsSync(file)) continue; } catch { continue; }
      let runtime: unknown;
      try { runtime = ((await import(pathToFileURL(file).href)) as { filmScenesRuntime?: unknown }).filmScenesRuntime; } catch (error) {
        log.error('film_scenes_runtime_unloadable', { pack: entry, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const shape = filmScenesRuntimeIssues(runtime);
      const r = runtime as FilmScenesRuntime;
      const ids = shape.length ? [] : [...Object.keys(r.renderers), ...Object.keys(r.transitions)];
      if (shape.length) { log.error('film_scenes_runtime_malformed', { pack: entry, issues: shape }); continue; }
      const driverOk = r.driver.sourceSha256 === driverSha && sha256(r.driver.source) === driverSha;
      if (!driverOk) log.error('scene_renderer_drift', { pack: entry, reason: 'the inlined shared-context driver is not the host\'s', expected: driverSha, found: r.driver.sourceSha256 });
      for (const id of ids) {
        const pin = pins.get(id);
        if (!pin) continue;
        const inlined = (r.renderers[id] ?? r.transitions[id])!;
        // `literalSha256` is checked by the adopter's own test (it needs the pinned compiler);
        // here the source pin and the driver decide.
        const ok = driverOk && inlined.sourceSha256 === pin && sha256(inlined.source) === pin;
        if (!ok && driverOk) log.error('scene_renderer_drift', { pack: entry, id, pin, found: inlined.sourceSha256 });
        // One drifted copy anywhere marks the id drifted: which pack an export uses is not known here.
        if (!ok) next.set(id, 'scene_renderer_drift');
        else if (next.get(id) !== 'scene_renderer_drift') next.set(id, 'ok');
      }
    }
  }
  exportStatus = next;
  return next;
}
