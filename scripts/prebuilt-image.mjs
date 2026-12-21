#!/usr/bin/env node
// ADR 1253 D4: build the image's two bundles ONCE, on the deploy host, so the
// image build does not install 1,400 dev packages to run ten seconds of bundling.
//
//   prebuilt-image.mjs pack   [--root <repo>] [--out <dir>]
//       Build the backend bundle and the site runtime in a staging tree laid out
//       like the Dockerfile's two stages, and write <root>/prebuilt/:
//         PREBUILT_COMMIT   the commit in build-meta/commit.txt
//         backend-lib/      what the builder stage's `npm run build` writes to lib/
//         site-runtime/     what the site-runtime stage writes to dist-site-runtime/
//         SHA256SUMS        every file under those two, sorted
//   prebuilt-image.mjs sums   <dir>          print the SHA256SUMS text for <dir>
//   prebuilt-image.mjs clean  [--root <repo>] [--out <dir>]
//
// WHY A STAGING TREE and not the checkout: the outputs must be what the image
// would have built. The image builds the backend at /app with the contracts at
// /contracts and no repo `scripts/`, and the site runtime with no env files in
// reach. Building in place differs in all three (relative paths in the bundle,
// gen-distribution running, VITE_ variables baked in). The staging tree copies
// exactly what each stage COPYs and links the host's node_modules.
//
// The Dockerfile verifies the result with scripts/prebuilt-verify.sh and falls
// back to building in the image when prebuilt/ is absent.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEntryModule } from './lib/entry-module.mjs';

export const OUT_DIR = 'prebuilt';
export const BUILD_ENV_KEEP = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'];
// What each Dockerfile stage COPYs, as [source in the repo, destination in the stage].
// test-prebuilt-image.mjs reads the Dockerfile and fails when these drift from it.
export const BACKEND_COPIES = [
  ['backend/typescript/package.json', 'app/package.json'],
  ['backend/typescript/package-lock.json', 'app/package-lock.json'],
  ['backend/typescript/tsconfig.json', 'app/tsconfig.json'],
  ['backend/typescript/vitest.config.ts', 'app/vitest.config.ts'],
  ['backend/typescript/src', 'app/src'],
  ['contracts', 'contracts'],
  ['backend/typescript/scripts', 'app/scripts'],
];
export const SITE_COPIES = [
  ['frontend/react/package.json', 'fe/package.json'],
  ['frontend/react/package-lock.json', 'fe/package-lock.json'],
  ['frontend/react/tsconfig.json', 'fe/tsconfig.json'],
  ['frontend/react/vite.site-runtime.config.ts', 'fe/vite.site-runtime.config.ts'],
  ['frontend/react/src', 'fe/src'],
];

/** Every file under `dir`, repo-style relative paths, sorted bytewise. */
export function listFiles(dir, prefix = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, rel));
    else if (e.isFile()) out.push(rel);
    else throw new Error(`prebuilt: ${rel} is neither a file nor a directory`);
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
/** The SHA256SUMS text for the two output directories under `dir` (sha256sum's own format). */
export function sumsText(dir) {
  const lines = [];
  for (const top of ['backend-lib', 'site-runtime']) {
    for (const f of listFiles(path.join(dir, top))) {
      const rel = `${top}/${f}`;
      if (/\s\s|\n/.test(rel)) throw new Error(`prebuilt: unsupported file name ${JSON.stringify(rel)}`);
      lines.push(`${createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex')}  ${rel}`);
    }
  }
  return lines.join('\n') + '\n';
}

function stage(root, stageDir, copies) {
  for (const [from, to] of copies) {
    const src = path.join(root, from);
    if (!fs.existsSync(src)) throw new Error(`prebuilt: ${from} is missing`);
    fs.mkdirSync(path.dirname(path.join(stageDir, to)), { recursive: true });
    fs.cpSync(src, path.join(stageDir, to), { recursive: true });
  }
}
const defaultRun = (cmd, args, cwd, env) => execFileSync(cmd, args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] });

/**
 * <root>/<out>, refused unless `out` names a directory INSIDE the repo. The
 * Dockerfile reads the directory from the build context, so one outside it is
 * never used; and pack and clean both DELETE this path first, so an absolute or
 * `..` path would delete something else. (Found on the first real check,
 * 2026-12-19: an absolute --out was joined onto the root and the pack landed
 * at <root>/private/tmp/….)
 */
export function outDirFor(root, out) {
  const dir = path.resolve(root, out);
  const rel = path.relative(root, dir);
  if (path.isAbsolute(out) || rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`prebuilt: --out must be a directory inside the repo, relative to it (got ${out})`);
  }
  return dir;
}

/**
 * Build both outputs into <root>/<out>. Throws on anything short of a complete,
 * self-consistent directory, and leaves no partial one behind.
 * `run(cmd, args, cwd, env)` is injectable for the test.
 */
export function pack({ root, out = OUT_DIR, run = defaultRun, env = process.env, tmp = os.tmpdir() }) {
  // First, before any refusal: whatever an earlier run left must not outlive this call.
  const outDir = outDirFor(root, out);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(`${outDir}.building`, { recursive: true, force: true });
  const dist = env.OPENWOP_DISTRIBUTION ?? 'default';
  // A named distribution is generated by the repo-root script the image build does
  // not have; the two builds would differ. Not supported here: build it in the image.
  if (dist !== 'default') throw new Error(`prebuilt: OPENWOP_DISTRIBUTION=${dist} is not supported (only 'default'); build in the image`);
  let commit = '';
  try { commit = fs.readFileSync(path.join(root, 'build-meta/commit.txt'), 'utf8').trim(); } catch { /* below */ }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('prebuilt: build-meta/commit.txt holds no commit (run scripts/write-build-commit.mjs first)');
  // The site runtime BUNDLES its dependencies from the host install, so an install
  // older than its lockfile would ship other library code under the right commit.
  // The same rule as ci.sh's stale-install guard: npm writes
  // node_modules/.package-lock.json on every install.
  for (const ws of ['backend/typescript', 'frontend/react']) {
    const nm = path.join(root, ws, 'node_modules');
    if (!fs.existsSync(nm)) throw new Error(`prebuilt: ${ws}/node_modules is missing (npm ci there first)`);
    let installed, lock;
    try { installed = fs.statSync(path.join(nm, '.package-lock.json')).mtimeMs; lock = fs.statSync(path.join(root, ws, 'package-lock.json')).mtimeMs; } catch { throw new Error(`prebuilt: cannot tell whether ${ws}/node_modules matches its lockfile (no node_modules/.package-lock.json)`); }
    if (lock > installed) throw new Error(`prebuilt: ${ws}/node_modules is older than its lockfile (npm ci there first)`);
  }
  // The image builds at /app with the contracts at /contracts, and backend sources
  // reach them with MORE `..` than /app is deep (`../../../../../contracts` from
  // src/features/films/): at the filesystem root the extra `..` are no-ops. A
  // staging tree is not at the root, so the same imports would climb out of it.
  // `stage/` therefore sits three levels down, and each level above it links
  // `contracts` back to stage/contracts. esbuild resolves a link to its real path,
  // so every import lands on stage/contracts and the bundle records the same
  // relative path (`../contracts/…`) the image's does.
  const top = fs.mkdtempSync(path.join(tmp, 'prebuilt-'));
  const work = path.join(top, 'l3', 'l2', 'l1', 'stage');
  fs.mkdirSync(path.join(work, 'contracts'), { recursive: true });
  for (const up of ['l3/l2/l1', 'l3/l2', 'l3']) fs.symlinkSync(path.join(work, 'contracts'), path.join(top, up, 'contracts'), 'dir');
  // The image's build stages set no ARG or ENV, so the builds get only what a
  // process needs to run: no VITE_*, NODE_ENV, NODE_OPTIONS or distribution.
  const buildEnv = {};
  for (const k of BUILD_ENV_KEEP) if (env[k] !== undefined) buildEnv[k] = env[k];
  try {
    // Backend: the builder stage. /app + /contracts, the host's node_modules linked in.
    stage(root, work, BACKEND_COPIES);
    fs.symlinkSync(path.join(root, 'backend/typescript/node_modules'), path.join(work, 'app/node_modules'), 'dir');
    run(process.execPath, ['scripts/build.mjs'], path.join(work, 'app'), buildEnv);
    // Site runtime: the site-runtime stage. No env file is copied, as in the image.
    stage(root, work, SITE_COPIES);
    fs.symlinkSync(path.join(root, 'frontend/react/node_modules'), path.join(work, 'fe/node_modules'), 'dir');
    run(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '-c', 'vite.site-runtime.config.ts'], path.join(work, 'fe'), buildEnv);
    const lib = path.join(work, 'app/lib'), site = path.join(work, 'fe/dist-site-runtime');
    if (!fs.existsSync(path.join(lib, 'index.js')) || fs.statSync(path.join(lib, 'index.js')).size === 0) throw new Error('prebuilt: the backend build wrote no lib/index.js');
    if (!fs.existsSync(path.join(site, 'manifest.json')) || fs.statSync(path.join(site, 'manifest.json')).size === 0) throw new Error('prebuilt: the site runtime build wrote no manifest.json');
    const building = `${outDir}.building`;
    fs.rmSync(building, { recursive: true, force: true });
    fs.mkdirSync(building, { recursive: true });
    fs.cpSync(lib, path.join(building, 'backend-lib'), { recursive: true });
    fs.cpSync(site, path.join(building, 'site-runtime'), { recursive: true });
    fs.writeFileSync(path.join(building, 'PREBUILT_COMMIT'), commit + '\n');
    fs.writeFileSync(path.join(building, 'SHA256SUMS'), sumsText(building));
    fs.renameSync(building, outDir);
    return { commit, files: listFiles(path.join(outDir, 'backend-lib')).length + listFiles(path.join(outDir, 'site-runtime')).length, out: outDir };
  } catch (e) {
    fs.rmSync(`${outDir}.building`, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    throw e;
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
}
export function clean({ root, out = OUT_DIR }) {
  fs.rmSync(outDirFor(root, out), { recursive: true, force: true });
  fs.rmSync(path.join(root, `${out}.building`), { recursive: true, force: true });
}

export function main(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i]; else o._.push(argv[i]); }
  const root = path.resolve(o.root ?? process.cwd());
  try {
    if (o._[0] === 'pack') {
      const t0 = Date.now();
      const r = pack({ root, out: o.out ?? OUT_DIR });
      console.log(`✓ prebuilt: ${r.files} files for ${r.commit.slice(0, 12)} in ${Math.round((Date.now() - t0) / 1000)} s → ${path.relative(root, r.out)}/`);
      return 0;
    }
    if (o._[0] === 'sums' && o._[1]) { process.stdout.write(sumsText(path.resolve(o._[1]))); return 0; }
    if (o._[0] === 'clean') { clean({ root, out: o.out ?? OUT_DIR }); return 0; }
  } catch (e) { console.error(String(e?.message ?? e)); return 1; }
  console.error('usage: prebuilt-image.mjs pack|clean [--root <repo>] [--out <dir>] | sums <dir>');
  return 2;
}
if (isEntryModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
