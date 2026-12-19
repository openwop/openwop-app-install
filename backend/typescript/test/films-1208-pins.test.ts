import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FILM_SCENE_COMPILER, FILM_SCENE_DRIVER_SHA256, lfNormalise as contractLf } from '../../../contracts/filmSceneCompiler.js';
import type { FilmRegistry } from '../../../contracts/films.js';
import { filmSceneImportIssues, filmScenePinIssues, lfNormalise, sourceSha256 } from '../../../scripts/check-film-scene-pins.mjs';
import { checkFilmScenePackPins, filmExportIssues, filmSceneExportStatus } from '../src/features/filmSceneRegistry.js';
import { LADDER, ladderFilm } from './support/filmSceneTestRegistry.js';

/** ADR 1208 P5 (D3a): one pin, checked at app build, at backend startup, and here. */
const REPO = join(__dirname, '..', '..', '..');
const temps: string[] = [];
afterEach(() => { for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true }); });
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'film-pins-'));
  temps.push(root);
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); }
  return root;
}
const RENDERER = "import type { FilmSceneRenderer } from '../../../../../../../contracts/filmSceneRenderer.js';\nexport const renderer: FilmSceneRenderer = { context: '2d', init: () => false, text: () => 'ladder' };\n";
const descriptor = (pin: string) => `export const filmSceneDescriptor = { id: 'decktalk.ladder@1', maxParamsBytes: 1024, sourceSha256: '${pin}', paramsSchema: { type: 'object', additionalProperties: false, properties: {} } };\n`;

describe('ADR 1208 P5: the compiler and driver pins (U3)', () => {
  it('names the esbuild both lockfiles pin', () => {
    for (const lock of ['frontend/react/package-lock.json', 'backend/typescript/package-lock.json']) {
      const pkg = (JSON.parse(readFileSync(join(REPO, lock), 'utf8')) as { packages: Record<string, { version?: string }> }).packages['node_modules/esbuild'];
      expect(pkg?.version, lock).toBe(FILM_SCENE_COMPILER.esbuild);
    }
    expect(FILM_SCENE_COMPILER.options).toMatchObject({ minify: false, target: 'es2022', format: 'esm' });
    expect(Object.isFrozen(FILM_SCENE_COMPILER.options)).toBe(true);
  });
  it('pins the shared-context driver: change it and this pin in one commit', () => {
    expect(sourceSha256(readFileSync(join(REPO, 'contracts/filmSceneDriver.ts'), 'utf8'))).toBe(FILM_SCENE_DRIVER_SHA256);
  });
  it('hashes LF-normalised source, identically in the contract and the build check', () => {
    expect(lfNormalise('a\r\nb\rc\n')).toBe('a\nb\nc\n');
    expect(contractLf('a\r\nb\rc\n')).toBe(lfNormalise('a\r\nb\rc\n'));
    expect(sourceSha256('x\r\n')).toBe(createHash('sha256').update('x\n').digest('hex'));
  });
});

describe('ADR 1208 P5: app-build pin check (scripts/check-film-scene-pins.mjs)', () => {
  const mod = 'frontend/react/src/adopter/features/decktalk/film-scenes/ladder.ts';
  const desc = 'contracts/adopter/film-scenes/decktalk/ladder.ts';
  it('runs in the frontend build, before vite bundles the modules it pins', () => {
    const build = (JSON.parse(readFileSync(join(REPO, 'frontend/react/package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts.build;
    const steps = build.split('&&').map(s => s.trim());
    const pins = steps.indexOf('node ../../scripts/check-film-scene-pins.mjs');
    expect(pins, 'frontend build must run scripts/check-film-scene-pins.mjs (ADR 1208 D3a)').toBeGreaterThanOrEqual(0);
    expect(pins).toBeLessThan(steps.findIndex(s => s.includes('vite.js build')));
  });
  it('passes upstream and on a pinned adopter module', () => {
    expect(filmScenePinIssues(REPO)).toEqual([]);
    expect(filmScenePinIssues(tree({ [mod]: RENDERER, [desc]: descriptor(sourceSha256(RENDERER)) }))).toEqual([]);
  });
  it('refuses one changed byte without a re-pin', () => {
    const issues = filmScenePinIssues(tree({ [mod]: RENDERER.replace("'ladder'", "'ladder!'"), [desc]: descriptor(sourceSha256(RENDERER)) }));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/differs from its pin .* re-pin in the same commit/);
  });
  it('refuses a missing pin, a missing module and an undeclared module', () => {
    expect(filmScenePinIssues(tree({ [mod]: RENDERER, [desc]: descriptor('x') }))).toEqual([`${desc}: no sourceSha256 literal (ADR 1208 D3a)`]);
    expect(filmScenePinIssues(tree({ [desc]: descriptor(sourceSha256(RENDERER)) }))).toEqual([`${desc}: its module ${mod} does not exist`]);
    expect(filmScenePinIssues(tree({ [mod]: RENDERER }))).toEqual([`${mod}: no descriptor at ${desc}`]);
  });
  it('refuses any import but `import type` from contracts/', () => {
    expect(filmSceneImportIssues(RENDERER)).toEqual([]);
    expect(filmSceneImportIssues("import { x } from './util.js';")).toEqual(["import from './util.js' (only `import type` is allowed)"]);
    expect(filmSceneImportIssues("import type { X } from 'three';")).toEqual(["import type from 'three' (only contracts/ types)"]);
    expect(filmSceneImportIssues("export { a } from './a.js';\nimport './side.js';\nconst m = await import('x');")).toEqual(["export from './a.js' (only `import type` is allowed)", "side-effect import './side.js'", 'dynamic import()']);
    const bad = "import { helper } from './helper.js';\n" + RENDERER;
    expect(filmScenePinIssues(tree({ [mod]: bad, [desc]: descriptor(sourceSha256(bad)) }))).toEqual([`${mod}: import from './helper.js' (only \`import type\` is allowed)`]);
  });
});

describe('ADR 1208 P5: startup check of packs\' inlined copies (U2)', () => {
  const pin = 'f'.repeat(64);
  const source = 'export const renderer = 1;\n';
  const registry: FilmRegistry = { scenes: new Map([[LADDER.id, { ...LADDER, sourceSha256: sourceSha256(source) }]]), transitions: new Map() };
  const runtime = (src: string, sha = sourceSha256(src), driver = FILM_SCENE_DRIVER_SHA256) => `export const filmScenesRuntime = ${JSON.stringify({
    version: 1, renderers: { [LADDER.id]: { source: src, sourceSha256: sha, literalSha256: pin } }, transitions: {},
    driver: { source: '/* driver */', sourceSha256: driver, literalSha256: pin },
  })};\n`;
  const check = (files: Record<string, string>, driverSha256 = sourceSha256('/* driver */')) => checkFilmScenePackPins({ roots: [tree(files)], registry, driverSha256 });

  it('ok when a pack inlines exactly the pinned source and the host driver', async () => {
    expect((await check({ 'vendor.test.nodes/film-scenes-runtime.mjs': runtime(source, undefined, sourceSha256('/* driver */')) })).get(LADDER.id)).toBe('ok');
    expect(filmSceneExportStatus(LADDER.id)).toBe('ok');
    expect(filmExportIssues(ladderFilm())).toEqual([]);
  });
  it('a drifted renderer copy is refused for export, typed', async () => {
    const statuses = await check({ 'vendor.test.nodes/film-scenes-runtime.mjs': runtime('export const renderer = 2;\n', undefined, sourceSha256('/* driver */')) });
    expect(statuses.get(LADDER.id)).toBe('scene_renderer_drift');
    expect(filmExportIssues(ladderFilm())).toEqual([{ code: 'scene_renderer_drift', id: LADDER.id }]);
  });
  it('a pack whose source does not hash to its own claimed pin is drift too', async () => {
    expect((await check({ 'p/film-scenes-runtime.mjs': runtime('tampered', sourceSha256(source), sourceSha256('/* driver */')) })).get(LADDER.id)).toBe('scene_renderer_drift');
  });
  it('a different inlined driver drifts every renderer the pack carries', async () => {
    expect((await check({ 'p/film-scenes-runtime.mjs': runtime(source, undefined, 'e'.repeat(64)) })).get(LADDER.id)).toBe('scene_renderer_drift');
  });
  it('not packaged when no pack carries it, and malformed runtimes are ignored', async () => {
    expect((await check({ 'p/film-scenes-runtime.mjs': 'export const filmScenesRuntime = { version: 2 };' })).get(LADDER.id)).toBe('not_packaged');
    expect(filmExportIssues(ladderFilm())).toEqual([{ code: 'scene_renderer_unavailable', id: LADDER.id }]);
  });
  it('imports nothing from any pack when the registry is empty (openwop-app)', async () => {
    const g = globalThis as { __filmPackImported?: boolean };
    delete g.__filmPackImported;
    const statuses = await checkFilmScenePackPins({ roots: [tree({ 'p/film-scenes-runtime.mjs': 'globalThis.__filmPackImported = true; export const filmScenesRuntime = {};' })], registry: { scenes: new Map(), transitions: new Map() } });
    expect(statuses.size).toBe(0);
    expect(g.__filmPackImported).toBeUndefined();
  });
});
