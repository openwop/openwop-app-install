/**
 * ADR 0586 D6 correction (ADR 0366) — which DSAR subject erasers a distribution
 * build may report as `excluded` instead of `missing`.
 *
 * The rule is BUNDLE REACHABILITY, never feature composition. `gen-distribution`
 * removes only a feature's `feature.ts` import and registry entry; esbuild still
 * bundles every module of that feature that something else imports. A host seeder
 * or migration that reaches a feature's store can write its rows in a build that
 * does not compose the feature (measured on slim-proof: host/demoTerritoriesSeed.ts
 * imports features/territories/entities/territories.ts). If that feature's eraser
 * registers from a module the bundle left out, the eraser is absent while the
 * store is present, and calling it `excluded` would hide unerased data.
 *
 * So an eraser registered under `src/features/<dir>/` is excludable only when the
 * bundle contains NO module under `src/features/<dir>/` at all. If any module of
 * that directory is bundled, its data may be written, and an unregistered eraser
 * stays `missing` (a DSAR failure). Host erasers are never excludable: those
 * registered outside `src/features/`, AND those registered by a feature but
 * DEFINED outside its directory (traced through the import), because composed
 * code can bundle and write the defining module's store on its own.
 *
 * Inputs are esbuild metafile `inputs`, which list exactly the files that went
 * into the bundle. `build.mjs` computes this list in a first pass and compiles it
 * into `src/host/subjectEraserExclusions.ts` in the second; the test
 * `test/subject-eraser-build-exclusions.test.ts` runs the same computation for
 * every committed distribution.
 *
 * Error direction: the source scan uses a regex. A registration it misses is
 * never excludable (reported `missing`, the safe side). A name it picks up from a
 * comment is only ever applied if that name is in the manifest, unregistered, and
 * its directory has no bundled module, which is the honest case anyway.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const REGISTRATION = /registerSubjectEraser\(\s*(?:async\s+function\s+)?([A-Za-z_$][\w$]*)/g;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.tsx?$/.test(p) && !p.endsWith('.test.ts') && !p.includes('__tests__')) out.push(p);
  }
  return out;
}

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

/** Does `src` define `name` itself (a function declaration or a binding)? */
function definesLocally(src, name) {
  const n = name.replace(/\$/g, '\\$');
  return new RegExp(`(?:^|[^\\w$.])(?:async\\s+)?function\\s*\\*?\\s*${n}\\s*\\(`).test(src)
    || new RegExp(`(?:^|[^\\w$.])(?:const|let|var)\\s+${n}\\s*[=:]`).test(src);
}

function resolveSpecifier(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const p = resolve(dirname(fromFile), spec);
  for (const c of [p, p.replace(/\.js$/, '.ts'), p.replace(/\.js$/, '.tsx'), `${p}.ts`, join(p, 'index.ts')]) {
    if (existsSync(c) && statSync(c).isFile() && /\.tsx?$/.test(c)) return c;
  }
  return null;
}

const IMPORT_LIST = /(?:import|export)\s*(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;

/** The file that DEFINES `name` as seen from `file`: the file itself, or the
 *  module an `import { name }` / `export { name } from` chain leads to (up to 6
 *  hops, aliases followed). `null` when it cannot be traced, which callers treat
 *  as host (never excludable). */
function definingFile(file, name, hops = 0) {
  if (hops > 6) return null;
  const src = stripComments(readFileSync(file, 'utf8'));
  if (definesLocally(src, name)) return file;
  for (const m of src.matchAll(IMPORT_LIST)) {
    for (const part of m[1].split(',')) {
      const t = part.trim().replace(/^type\s+/, '');
      const as = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(t);
      if (!as || (as[2] ?? as[1]) !== name) continue;
      const target = resolveSpecifier(file, m[2]);
      return target ? definingFile(target, as[1], hops + 1) : null;
    }
  }
  return null;
}

/** Every eraser registered under `src/features/<dir>/`: `{ id, file, dir,
 *  definedIn }` (paths relative to the package root, `/`-separated; `definedIn`
 *  is null when the definition could not be traced). */
export function featureEraserRegistrations(pkgRoot) {
  const featuresDir = join(pkgRoot, 'src', 'features');
  const rel = (f) => relative(pkgRoot, f).split(sep).join('/');
  const out = [];
  for (const file of walk(featuresDir)) {
    const parts = relative(featuresDir, file).split(sep);
    if (parts.length < 2) continue; // a file directly in features/ (the registry, helpers)
    for (const m of stripComments(readFileSync(file, 'utf8')).matchAll(REGISTRATION)) {
      const def = definingFile(file, m[1]);
      out.push({ id: m[1], file: rel(file), dir: parts[0], definedIn: def ? rel(def) : null });
    }
  }
  return out;
}

/** True when an eraser is DEFINED inside its registering feature's directory.
 *  One defined anywhere else (host code, another feature) is reached by whatever
 *  bundles that module, so it is a host eraser and never excludable. */
export function definedInOwnFeature(r) {
  return r.definedIn !== null && r.definedIn.startsWith(`src/features/${r.dir}/`);
}

/** The bundled source files, as package-relative `/` paths, from an esbuild
 *  metafile whose paths are relative to `absWorkingDir`. */
export function bundledFiles(metafile, absWorkingDir, pkgRoot) {
  return new Set(Object.keys(metafile.inputs).map((p) => relative(pkgRoot, resolve(absWorkingDir, p)).split(sep).join('/')));
}

/** Eraser ids a build with these bundled files may report as `excluded`. */
export function excludableErasers(bundled, registrations) {
  const reachedDirs = new Set();
  for (const f of bundled) {
    const m = /^src\/features\/([^/]+)\/./.exec(f);
    if (m) reachedDirs.add(m[1]);
  }
  const ids = new Set();
  const blocked = new Set();
  for (const r of registrations) {
    // An id registered from more than one place is excludable only if EVERY
    // registering directory is absent. An eraser DEFINED outside its registering
    // feature directory (review B1': two experiments erasers live in
    // host/experiments/, whose stores composed cms code writes) is a host eraser.
    if (!definedInOwnFeature(r) || reachedDirs.has(r.dir) || bundled.has(r.file) || bundled.has(r.definedIn)) blocked.add(r.id);
    else ids.add(r.id);
  }
  return [...ids].filter((id) => !blocked.has(id)).sort();
}

/** Source of the compiled-in exclusion list (substituted for
 *  `src/host/subjectEraserExclusions.ts`). It must import nothing, so the second
 *  pass bundles exactly the modules the first pass measured. */
export function exclusionsModuleSource(ids, distribution) {
  return `// GENERATED by scripts/build.mjs for distribution '${distribution}' from the esbuild metafile — DO NOT EDIT.\n`
    + `export const BUILD_EXCLUDED_SUBJECT_ERASERS: readonly string[] = Object.freeze(${JSON.stringify(ids)});\n`;
}

/** The esbuild options of the main backend bundle, shared by build.mjs and the
 *  test so both measure the same graph. `registrySource` substitutes the
 *  generated distribution registry for `src/features/index.ts`; `exclusionsSource`
 *  substitutes the compiled exclusion list. */
export function backendBundleOptions(pkgRoot, { registrySource, exclusionsSource } = {}) {
  const REGISTRY = resolve(pkgRoot, 'src/features/index.ts');
  const EXCLUSIONS = resolve(pkgRoot, 'src/host/subjectEraserExclusions.ts');
  const substitutes = new Map();
  if (registrySource !== undefined) substitutes.set(REGISTRY, registrySource);
  if (exclusionsSource !== undefined) substitutes.set(EXCLUSIONS, exclusionsSource);
  return {
    absWorkingDir: pkgRoot,
    entryPoints: [join(pkgRoot, 'src/index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outfile: join(pkgRoot, 'lib/index.js'),
    packages: 'external',
    sourcemap: true,
    banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
    plugins: substitutes.size ? [{
      // Substitute at LOAD time, keyed on the RESOLVED absolute path — immune
      // to import-specifier variance ('./features/index.js', '../features/…'),
      // which an onResolve filter is not (two of five importers aliased, the
      // rest resolved canonically and BOTH registries landed in the bundle).
      name: 'distribution-substitute',
      setup(b) {
        b.onLoad({ filter: /src[\\/](features[\\/]index|host[\\/]subjectEraserExclusions)\.ts$/ }, (args) => {
          const contents = substitutes.get(resolve(args.path));
          if (contents === undefined) return undefined;
          return { contents, loader: 'ts', resolveDir: resolve(args.path, '..') };
        });
      },
    }] : [],
  };
}
