import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeFilmRegistry, type FilmDescriptorEntry } from '../../../contracts/filmSceneRegistry.js';
import { validateFilm } from '../../../contracts/films.js';
import { generateAdopterFeatures, scanAdopterFilmDescriptors } from '../scripts/gen-adopter-features.mjs';
import { installFilmRegistry } from '../src/features/filmSceneRegistry.js';
import { ADOPTER_FILM_DESCRIPTORS } from '../src/features/adopterFilmScenes.generated.js';
import { LADDER, ladderFilm } from './support/filmSceneTestRegistry.js';

/** ADR 1208 P2: the closed registry is composed from adopter descriptors and refuses
 * anything else at boot, identically on both sides (the browser runs the same
 * composeFilmRegistry, frontend/react/src/filmScenes/__tests__/registry.test.ts). */
const PIN = 'a'.repeat(64);
const ladder = { id: 'decktalk.ladder@1', paramsSchema: LADDER.paramsSchema, maxParamsBytes: 4096, sourceSha256: PIN };
const entry = (path: string, module: Record<string, unknown>): FilmDescriptorEntry => ({ path, module });
const compose = (entries: FilmDescriptorEntry[]) => composeFilmRegistry(entries, ['decktalk']);

describe('ADR 1208 P2: composeFilmRegistry boot checks', () => {
  it('composes renderer and transition descriptors that the validator then knows', () => {
    const registry = compose([entry('decktalk/ladder.ts', { filmSceneDescriptor: ladder }), entry('decktalk/curtain.ts', { filmTransitionDescriptor: { id: 'decktalk.curtain@1', sourceSha256: PIN } })]);
    expect([...registry.scenes.keys()]).toEqual(['decktalk.ladder@1']);
    expect([...registry.transitions!.keys()]).toEqual(['decktalk.curtain@1']);
    const film = ladderFilm('decktalk.ladder@1'); film.scenes[1]!.enter = { transition: 'decktalk.curtain@1', durationMs: 500 };
    expect(validateFilm(film, registry, 'write')).toEqual([]);
    film.scenes[1]!.enter.transition = 'decktalk.gone@1';
    expect(validateFilm(film, registry, 'write')).toEqual([{ path: 'two', message: 'Unknown scene transition.' }]);
    expect(validateFilm(film, registry, 'read')).toEqual([]);
  });

  it.each([
    ['a duplicate id', [entry('decktalk/a.ts', { filmSceneDescriptor: ladder }), entry('decktalk/b.ts', { filmSceneDescriptor: ladder })], /duplicate id 'decktalk.ladder@1'/],
    ['a duplicate of a host transition', [entry('decktalk/a.ts', { filmTransitionDescriptor: { id: 'openwop.fade@1', sourceSha256: PIN } })], /openwop\. namespace belongs to the host/],
    ['a wrong namespace', [entry('decktalk/a.ts', { filmSceneDescriptor: { ...ladder, id: 'other.ladder@1' } })], /must be namespaced by its directory's feature id 'decktalk'/],
    ['an unregistered owner', [entry('stranger/a.ts', { filmSceneDescriptor: { ...ladder, id: 'stranger.ladder@1' } })], /'stranger' is not a registered ADR 1031 adopter feature/],
    ['an unsupported schema keyword', [entry('decktalk/a.ts', { filmSceneDescriptor: { ...ladder, paramsSchema: { ...ladder.paramsSchema, $ref: '#/x' } } })], /unsupported keyword \$ref/],
    ['an open params object', [entry('decktalk/a.ts', { filmSceneDescriptor: { ...ladder, paramsSchema: { type: 'object', properties: {} } } })], /additionalProperties: false/],
    ['an oversize limit', [entry('decktalk/a.ts', { filmSceneDescriptor: { ...ladder, maxParamsBytes: 9000 } })], /maxParamsBytes/],
    ['code in a descriptor', [entry('decktalk/a.ts', { filmSceneDescriptor: { ...ladder, load: () => null } })], /pure data/],
    ['an unknown descriptor field', [entry('decktalk/a.ts', { filmSceneDescriptor: { ...ladder, shader: 'void main(){}' } })], /unknown descriptor fields: shader/],
    ['both exports', [entry('decktalk/a.ts', { filmSceneDescriptor: ladder, filmTransitionDescriptor: { id: 'decktalk.x@1', sourceSha256: PIN } })], /exactly one of/],
    ['a bad path', [entry('Decktalk/a.ts', { filmSceneDescriptor: ladder })], /must live at contracts\/adopter\/film-scenes/],
    ['a bad id', [entry('decktalk/a.ts', { filmSceneDescriptor: { ...ladder, id: 'decktalk.ladder' } })], /is not <feature-id>\.<name>@<major>/],
    ['a transition with params', [entry('decktalk/a.ts', { filmTransitionDescriptor: { id: 'decktalk.x@1', sourceSha256: PIN, params: {} } })], /\{ id, sourceSha256 \} only/],
    ['a malformed pin', [entry('decktalk/a.ts', { filmSceneDescriptor: { ...ladder, sourceSha256: 'abc' } })], /sourceSha256/],
    ['a missing pin', [entry('decktalk/a.ts', { filmSceneDescriptor: { id: ladder.id, paramsSchema: ladder.paramsSchema, maxParamsBytes: 10 } })], /sourceSha256 \(64 lowercase hex characters\) is required/],
    ['a transition without a pin', [entry('decktalk/a.ts', { filmTransitionDescriptor: { id: 'decktalk.x@1' } })], /sourceSha256 \(64 lowercase hex characters\) is required/],
  ])('refuses %s', (_why, entries, error) => {
    expect(() => compose(entries)).toThrow(error);
  });

  it('the install registry is composed at module load and is empty in openwop-app', () => {
    // An adopter's install registry holds exactly its own descriptors (none upstream).
    const count = (key: string) => ADOPTER_FILM_DESCRIPTORS.filter((d) => key in d.module).length;
    expect(installFilmRegistry().scenes.size).toBe(count('filmSceneDescriptor'));
    expect(installFilmRegistry().transitions!.size).toBe(count('filmTransitionDescriptor'));
  });
});

const temps: string[] = [];
afterEach(() => { for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true }); });
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'film-scenes-'));
  temps.push(root);
  mkdirSync(join(root, 'backend', 'typescript'), { recursive: true });
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); }
  return join(root, 'backend', 'typescript');
}
describe('ADR 1208 P2: the generated backend index', () => {
  it('lists every descriptor file and imports it from the repo-root contracts tree', () => {
    const pkgRoot = repo({
      'contracts/adopter/film-scenes/decktalk/ladder.ts': 'export const filmSceneDescriptor = {};',
      'contracts/adopter/film-scenes/decktalk/curtain.ts': 'export const filmTransitionDescriptor = {};',
      'contracts/adopter/film-scenes/decktalk/ladder.test.ts': 'test',
    });
    expect(scanAdopterFilmDescriptors(pkgRoot).map(d => d.path)).toEqual(['decktalk/curtain.ts', 'decktalk/ladder.ts']);
    const out = generateAdopterFeatures({ pkgRoot, write: false });
    expect(out.filmScenesSource).toContain("import * as filmDescriptor1 from '../../../../contracts/adopter/film-scenes/decktalk/ladder.js';");
    expect(out.filmScenesSource).toContain("{ path: 'decktalk/ladder.ts', module: filmDescriptor1 }");
  });
  it('fails loud on a misplaced or exportless file', () => {
    expect(() => scanAdopterFilmDescriptors(repo({ 'contracts/adopter/film-scenes/DeckTalk/a.ts': 'export const filmSceneDescriptor = {};' }))).toThrow(/not a <feature-id> directory/);
    expect(() => scanAdopterFilmDescriptors(repo({ 'contracts/adopter/film-scenes/decktalk/a.ts': 'export const somethingElse = {};' }))).toThrow(/must export filmSceneDescriptor or filmTransitionDescriptor/);
    expect(() => scanAdopterFilmDescriptors(repo({ 'contracts/adopter/film-scenes/decktalk/Ladder.ts': 'export const filmSceneDescriptor = {};' }))).toThrow(/kebab-case/);
    expect(scanAdopterFilmDescriptors(repo({}))).toEqual([]);
  });
});
