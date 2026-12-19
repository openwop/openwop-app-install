/** ADR 1208 D3a — the ONE definition of how a scene renderer, transition or the
 * shared-context driver is turned into the literal a pack build inlines into the
 * offline release and the MP4 scene markup, and of the runtime module that build
 * writes. Pure data and string functions: no hashing (callers use their platform's
 * SHA-256), no I/O, no compiler.
 *
 * `FILM_SCENE_COMPILER` (DeckTalk upstream ask U3) is what an adopter's generator
 * reads instead of guessing: one esbuild version and option set, so a source
 * compiles to the same literal on every machine. `test/films-1208-pins.test.ts`
 * keeps the version equal to the esbuild both lockfiles pin.
 */
export const FILM_SCENE_COMPILER = Object.freeze({
  esbuild: '0.28.1',
  /** `esbuild.transform(source, options)`. No bundling: a renderer may import nothing at runtime. */
  options: Object.freeze({ loader: 'ts', format: 'esm', target: 'es2022', minify: false, sourcemap: false, legalComments: 'none', charset: 'utf8' }),
});

/** D3a: the pin of `contracts/filmSceneDriver.ts` (SHA-256 of its LF-normalised
 * source). A pack's inlined driver must match it, or every renderer it carries is
 * refused for export. Change the driver and this pin in the same commit;
 * `test/films-1208-pins.test.ts` reds otherwise. */
export const FILM_SCENE_DRIVER_SHA256 = '0170384cd28cd174e0c20487a4460cc941f0f4f6ab14c6a45c1fe6ad3cf716b4';

/** The bytes a pin hashes: LF line endings, nothing else changed. */
export function lfNormalise(source: string): string { return source.replace(/\r\n?/g, '\n'); }

/** The import rule (D3a: nothing but `import type` from `contracts/`) is checked by
 * the app build, `scripts/check-film-scene-pins.mjs` (`filmSceneImportIssues`), which an
 * adopter's generator may import too. */

/** One inlined module in a pack's generated `film-scenes-runtime.mjs`. */
export interface FilmScenesRuntimeEntry { source: string; sourceSha256: string; literalSha256: string }
/** The generated module's one export, `filmScenesRuntime`: strings and hashes only. */
export interface FilmScenesRuntime {
  version: 1;
  renderers: Readonly<Record<string, FilmScenesRuntimeEntry>>;
  transitions: Readonly<Record<string, FilmScenesRuntimeEntry>>;
  driver: FilmScenesRuntimeEntry;
}
const hex = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const isEntry = (v: unknown): v is FilmScenesRuntimeEntry => !!v && typeof v === 'object' && typeof (v as FilmScenesRuntimeEntry).source === 'string'
  && hex((v as FilmScenesRuntimeEntry).sourceSha256) && hex((v as FilmScenesRuntimeEntry).literalSha256) && Object.keys(v).length === 3;
/** Shape check of an imported runtime module's export; empty = well formed. */
export function filmScenesRuntimeIssues(value: unknown): string[] {
  if (!value || typeof value !== 'object') return ['filmScenesRuntime is not an object'];
  const v = value as Record<string, unknown>, issues: string[] = [];
  if (v.version !== 1) issues.push('version must be 1');
  if (!isEntry(v.driver)) issues.push('driver must be { source, sourceSha256, literalSha256 }');
  for (const group of ['renderers', 'transitions'] as const) {
    const g = v[group];
    if (!g || typeof g !== 'object' || Array.isArray(g)) { issues.push(`${group} must be an object`); continue; }
    for (const [id, entry] of Object.entries(g)) if (!isEntry(entry)) issues.push(`${group}.${id} must be { source, sourceSha256, literalSha256 }`);
  }
  return issues;
}
