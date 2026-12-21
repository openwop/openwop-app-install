// ADR 1253 D4: the prebuilt image outputs (prebuilt-image.mjs, prebuilt-verify.sh, Dockerfile).
// Run: node --test scripts/test-prebuilt-image.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKEND_COPIES, SITE_COPIES, clean, listFiles, outDirFor, pack, sumsText } from './prebuilt-image.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const COMMIT = 'a'.repeat(40);
const w = (root, f, t) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); };

function repo({ commit = COMMIT } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prebuilt-test-')));
  for (const [from] of [...BACKEND_COPIES, ...SITE_COPIES]) w(root, /\.(json|ts)$/.test(from) ? from : `${from}/x.ts`, `// ${from}\n`);
  // An install newer than its lockfile, as `npm ci` leaves it.
  const later = new Date(Date.now() + 60_000);
  for (const ws of ['backend/typescript', 'frontend/react']) { w(root, `${ws}/node_modules/.package-lock.json`, '{}\n'); fs.utimesSync(path.join(root, ws, 'node_modules/.package-lock.json'), later, later); }
  if (commit !== null) w(root, 'build-meta/commit.txt', commit + '\n');
  return root;
}
// A stand-in for the two builds: records where and with what it ran, and writes outputs.
function fakeRun(log, { backend = true, site = true } = {}) {
  return (cmd, args, cwd, env) => {
    log.push({ args, cwd, env, files: fs.readdirSync(path.dirname(cwd), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(path.dirname(cwd), path.join(e.parentPath, e.name))) });
    // From <stage>/app/src/features/films, 3 to 6 `..` must all land on the staged contracts.
    if (args[0] === 'scripts/build.mjs') log[log.length - 1].climbs = [3, 4, 5, 6].map((n) => { try { return path.basename(fs.realpathSync(path.join(cwd, 'src/features/films', ...Array(n + 1).fill('..'), 'contracts'))) + (fs.existsSync(path.join(cwd, 'src/features/films', ...Array(n + 1).fill('..'), 'contracts/x.ts')) ? '' : ':empty'); } catch { return 'unresolved'; } });
    if (args[0] === 'scripts/build.mjs' && backend) { w(cwd, 'lib/index.js', 'main\n'); w(cwd, 'lib/index.js.map', '{}\n'); w(cwd, 'lib/worker/w.js', 'w\n'); }
    if (args[0] !== 'scripts/build.mjs' && site) { w(cwd, 'dist-site-runtime/manifest.json', '{"entry":"m.js"}\n'); w(cwd, 'dist-site-runtime/m.js', 'm\n'); }
  };
}
// What the Dockerfile's `prebuilt` stage does: the directory's contents beside a copy of
// the Dockerfile, checked against build-meta/commit.txt read from OUTSIDE that directory.
function verifyRepo(root) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prebuilt-in-'));
  fs.writeFileSync(path.join(d, 'Dockerfile'), 'FROM x\n');
  if (fs.existsSync(path.join(root, 'prebuilt'))) fs.cpSync(path.join(root, 'prebuilt'), d, { recursive: true, verbatimSymlinks: true });
  return spawnSync('sh', [path.join(HERE, 'prebuilt-verify.sh'), d, path.join(root, 'build-meta/commit.txt')], { encoding: 'utf8' });
}

// ── the Dockerfile keeps both paths, and the staging tree copies what it copies ──
const dockerfile = fs.readFileSync(path.join(REPO, 'Dockerfile'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n').replace(/\\\n\s*/g, ' ').replace(/[ \t]+/g, ' ');
const stageText = (name) => { const m = dockerfile.split(/^FROM .* AS /m).find((s) => s.startsWith(`${name}\n`)); assert.ok(m, `stage ${name}`); return m; };

test('pack builds in a staging tree shaped like the image stages, and the image check accepts the result', () => {
  const root = repo(); const log = [];
  const r = pack({ root, run: fakeRun(log), env: { PATH: process.env.PATH, VITE_API_BASE: 'https://x', OPENWOP_DISTRIBUTION: 'default', NODE_ENV: 'development', NODE_OPTIONS: '--x', KEEP: '1' } });
  assert.equal(r.commit, COMMIT); assert.equal(r.files, 5);
  // Backend: cwd is <stage>/app with contracts as its sibling, like /app and /contracts.
  assert.equal(path.basename(log[0].cwd), 'app');
  assert.ok(log[0].files.includes('contracts/x.ts') && log[0].files.includes('app/src/x.ts') && log[0].files.includes('app/scripts/x.ts'));
  assert.ok(!log[0].cwd.startsWith(root), 'never built inside the checkout');
  // Site runtime: only what the stage copies; no env file can be in reach.
  assert.equal(path.basename(log[1].cwd), 'fe');
  assert.deepEqual(log[1].args, ['node_modules/vite/bin/vite.js', 'build', '-c', 'vite.site-runtime.config.ts']);
  assert.equal(fs.existsSync(path.dirname(log[1].cwd)), false, 'the staging tree is removed afterwards');
  // The image's root clamps extra `..`; the staging tree links contracts at each level above it instead.
  assert.deepEqual(log[0].climbs, ['contracts', 'contracts', 'contracts', 'contracts']);
  assert.ok(fs.existsSync(path.join(root, 'backend/typescript/node_modules')), '…without following the node_modules link');
  // The builds get an allowlisted environment, as the image's stages set none.
  for (const c of log) assert.deepEqual(c.env, { PATH: process.env.PATH });
  assert.deepEqual(fs.readdirSync(path.join(root, 'prebuilt')).sort(), ['PREBUILT_COMMIT', 'SHA256SUMS', 'backend-lib', 'site-runtime']);
  assert.equal(fs.readFileSync(path.join(root, 'prebuilt/SHA256SUMS'), 'utf8'), sumsText(path.join(root, 'prebuilt')));
  const v = verifyRepo(root);
  assert.equal(v.status, 0, v.stderr); assert.match(v.stdout, /verified 5 files for commit a{40}/);
  clean({ root }); assert.equal(fs.existsSync(path.join(root, 'prebuilt')), false);
});

test('pack refuses, and leaves nothing behind, when it cannot produce a complete directory', () => {
  // Every refusal also removes a directory an earlier run left (found on the real pack: an early refusal kept it).
  const bad = (opts, re, mut) => { const root = repo(opts.repo); w(root, 'prebuilt/PREBUILT_COMMIT', 'left by an earlier run\n'); mut?.(root); assert.throws(() => pack({ root, run: fakeRun([], opts.run), env: opts.env ?? {} }), re); assert.equal(fs.existsSync(path.join(root, 'prebuilt')), false); assert.equal(fs.existsSync(path.join(root, 'prebuilt.building')), false); };
  bad({ repo: { commit: null } }, /holds no commit/);
  bad({ repo: { commit: 'unknown' } }, /holds no commit/);
  bad({ env: { OPENWOP_DISTRIBUTION: 'slim' } }, /not supported/);
  bad({ run: { backend: false } }, /no lib\/index\.js/);
  bad({ run: { site: false } }, /no manifest\.json/);
  bad({}, /node_modules is missing/, (root) => fs.rmSync(path.join(root, 'frontend/react/node_modules'), { recursive: true }));
  // An install older than its lockfile: the site runtime would bundle other library code.
  bad({}, /frontend\/react\/node_modules is older than its lockfile/, (root) => { const t = new Date(Date.now() + 120_000); fs.utimesSync(path.join(root, 'frontend/react/package-lock.json'), t, t); });
  bad({}, /cannot tell whether backend\/typescript\/node_modules matches/, (root) => fs.rmSync(path.join(root, 'backend/typescript/node_modules/.package-lock.json')));
  bad({}, /contracts is missing/, (root) => fs.rmSync(path.join(root, 'contracts'), { recursive: true }));
  // A stale directory from an earlier run is removed even when this run fails.
  const root = repo(); w(root, 'prebuilt/PREBUILT_COMMIT', 'old\n');
  assert.throws(() => pack({ root, run: () => { throw new Error('build broke'); }, env: {} }), /build broke/);
  assert.equal(fs.existsSync(path.join(root, 'prebuilt')), false);
});

test('pack and clean refuse an output path outside the repo, and delete nothing there', () => {
  const root = repo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'prebuilt-outside-'));
  w(outside, 'keep.txt', 'not ours\n');
  for (const out of [outside, path.relative(root, outside), '..', '.', '']) {
    assert.throws(() => pack({ root, out, run: () => { throw new Error('must not build'); }, env: {} }), /--out must be a directory inside the repo/, `pack ${out}`);
    assert.throws(() => clean({ root, out }), /--out must be a directory inside the repo/, `clean ${out}`);
  }
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'not ours\n');
  assert.equal(fs.existsSync(path.join(root, 'contracts')), true);
  assert.equal(outDirFor(root, 'prebuilt'), path.join(root, 'prebuilt'));
  fs.rmSync(outside, { recursive: true, force: true });
});

test('the image check refuses every way a prebuilt directory can be wrong', () => {
  const make = () => { const root = repo(); pack({ root, run: fakeRun([]), env: {} }); return root; };
  const refuse = (mut, re) => { const root = make(); mut(root); const v = verifyRepo(root); assert.notEqual(v.status, 0, `accepted: ${re}`); assert.match(v.stderr, re); };
  // Made for another commit: the stale-directory case.
  refuse((r) => fs.writeFileSync(path.join(r, 'build-meta/commit.txt'), 'b'.repeat(40) + '\n'), /built for commit a{40}, but this image is commit b{40}/);
  refuse((r) => fs.rmSync(path.join(r, 'build-meta/commit.txt')), /no image commit/);
  // The directory cannot supply the commit it is checked against (review lane, #6997):
  // a commit.txt inside it is an unexpected entry, and the image's own commit still decides.
  refuse((r) => { fs.writeFileSync(path.join(r, 'build-meta/commit.txt'), 'b'.repeat(40) + '\n'); fs.writeFileSync(path.join(r, 'prebuilt/commit.txt'), COMMIT + '\n'); }, /unexpected entry commit\.txt/);
  refuse((r) => fs.writeFileSync(path.join(r, 'prebuilt/prebuilt-verify.sh'), 'exit 0\n'), /unexpected entry prebuilt-verify\.sh/);
  refuse((r) => fs.writeFileSync(path.join(r, 'prebuilt/.hidden'), 'x'), /unexpected entry \.hidden/);
  refuse((r) => { fs.writeFileSync(path.join(r, 'build-meta/commit.txt'), 'unknown\n'); fs.writeFileSync(path.join(r, 'prebuilt/PREBUILT_COMMIT'), 'unknown\n'); }, /empty or unknown/);
  // Contents.
  refuse((r) => fs.appendFileSync(path.join(r, 'prebuilt/backend-lib/index.js'), 'x'), /hash mismatch for backend-lib\/index\.js/);
  refuse((r) => fs.rmSync(path.join(r, 'prebuilt/backend-lib/worker/w.js')), /not the files SHA256SUMS lists/);
  refuse((r) => fs.writeFileSync(path.join(r, 'prebuilt/site-runtime/extra.js'), 'x'), /not the files SHA256SUMS lists/);
  // A repeated line must not hide an extra file behind an equal count.
  refuse((r) => { fs.rmSync(path.join(r, 'prebuilt/backend-lib/index.js.map')); fs.writeFileSync(path.join(r, 'prebuilt/backend-lib/evil.js'), 'x'); }, /not the files SHA256SUMS lists/);
  refuse((r) => { const s = path.join(r, 'prebuilt/SHA256SUMS'); const first = fs.readFileSync(s, 'utf8').split('\n')[0]; fs.appendFileSync(s, first + '\n'); fs.writeFileSync(path.join(r, 'prebuilt/backend-lib/evil.js'), 'x'); }, /not the files SHA256SUMS lists/);
  // A link is not a file: `cp -R` would carry it into the image.
  refuse((r) => fs.symlinkSync('/etc/passwd', path.join(r, 'prebuilt/backend-lib/link.js')), /link\.js is not a regular file or directory/);
  refuse((r) => { fs.rmSync(path.join(r, 'prebuilt/site-runtime'), { recursive: true }); fs.symlinkSync(path.join(r, 'prebuilt/backend-lib'), path.join(r, 'prebuilt/site-runtime')); }, /no site-runtime directory/);
  refuse((r) => fs.rmSync(path.join(r, 'prebuilt/SHA256SUMS')), /no SHA256SUMS/);
  refuse((r) => fs.appendFileSync(path.join(r, 'prebuilt/SHA256SUMS'), `${'0'.repeat(64)}  PREBUILT_COMMIT\n`), /not the files SHA256SUMS lists/);
  refuse((r) => fs.appendFileSync(path.join(r, 'prebuilt/SHA256SUMS'), `${'0'.repeat(64)}  backend-lib/../PREBUILT_COMMIT\n`), /not the files SHA256SUMS lists/);
  // Listed and hashed, but not what the image runs.
  refuse((r) => { fs.rmSync(path.join(r, 'prebuilt/site-runtime/manifest.json')); fs.writeFileSync(path.join(r, 'prebuilt/SHA256SUMS'), sumsText(path.join(r, 'prebuilt'))); }, /no site-runtime\/manifest\.json/);
  // No prebuilt at all is not this script's case: the Dockerfile never calls it then.
  assert.match(dockerfile, /RUN if \[ -f \/prebuilt-in\/PREBUILT_COMMIT \]; then sh \/prebuilt-verify\.sh \/prebuilt-in \/prebuilt-commit\/commit\.txt; else echo/);
});

test('Dockerfile: each skipped step still runs its original command when there is no prebuilt directory', () => {
  const b = stageText('builder'), s = stageText('site-runtime');
  const guarded = (text, cmd) => assert.ok(text.includes(`if [ -f /prebuilt-in/PREBUILT_COMMIT ]; then`) && new RegExp(`else\\s+${cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text), `fallback kept: ${cmd}`);
  guarded(b, 'apt-get update && apt-get install -y --no-install-recommends python3 build-essential');
  guarded(b, 'npm ci --include=dev;');
  guarded(b, 'npm run build;');
  guarded(s, 'npm ci --include=dev --ignore-scripts;');
  guarded(s, 'node node_modules/vite/bin/vite.js build -c vite.site-runtime.config.ts;');
  // The verification is its own first stage: the script and the commit sit OUTSIDE the
  // directory they judge, and both build stages take the directory from that stage only.
  const p0 = stageText('prebuilt');
  assert.match(p0, /^COPY Dockerfile prebuil\[t\] \/prebuilt-in\/$/m);
  assert.match(p0, /^COPY scripts\/prebuilt-verify\.sh \/prebuilt-verify\.sh$/m);
  assert.match(p0, /^COPY build-meta \/prebuilt-commit\/$/m);
  assert.ok(dockerfile.indexOf(' AS prebuilt') < dockerfile.indexOf(' AS builder'));
  for (const st of [b, s]) { assert.match(st, /^COPY --from=prebuilt \/prebuilt-in \/prebuilt-in$/m); assert.ok(!/build-meta|prebuil\[t\]/.test(st), 'no build stage reads the commit or the context directory itself'); }
  assert.ok(b.indexOf('COPY --from=prebuilt') < b.indexOf('apt-get update'));
  assert.match(b, /&& test -s lib\/index\.js/); assert.match(s, /&& test -s dist-site-runtime\/manifest\.json/);
  // The runtime stage is untouched by all this: it installs its own dependencies and copies from the stages.
  const r = stageText('runtime');
  assert.ok(!r.includes('prebuilt')); assert.match(r, /npm ci --omit=dev/); assert.match(r, /COPY --chown=node:node --from=builder \/app\/lib \.\/lib/);
});

test('the staging tree copies exactly what the two Dockerfile stages COPY', () => {
  const copies = (text, base) => [...text.matchAll(/^COPY (?!--from)(.+)$/gm)].flatMap((m) => {
    const parts = m[1].trim().split(/\s+/); const dest = parts.pop();
    return parts.filter((p) => !/build-meta|prebuil\[t\]|prebuilt-verify/.test(p)).map((src) => {
      const s = src.replace(/\*$/, '');
      const d = dest === './' ? `${base}/${path.basename(s)}` : dest.startsWith('/') ? dest.slice(1) : `${base}/${dest.replace(/^\.\//, '')}`;
      return `${s} -> ${d}`;
    });
  }).sort();
  const want = (list) => list.map(([a, b]) => `${a} -> ${b}`).sort();
  assert.deepEqual(copies(stageText('builder'), 'app'), want(BACKEND_COPIES));
  assert.deepEqual(copies(stageText('site-runtime'), 'fe'), want(SITE_COPIES));
});

test('prebuilt/ is ignored by git, uploaded to the build, and not excluded from the Docker context', () => {
  const lines = (f) => fs.readFileSync(path.join(REPO, f), 'utf8').split('\n').map((l) => l.trim());
  assert.ok(lines('.gitignore').includes('prebuilt/**'), '.gitignore');
  assert.ok(lines('.gcloudignore').includes('!prebuilt/**'), '.gcloudignore re-includes it (it includes .gitignore)');
  assert.ok(!lines('.dockerignore').some((l) => /^prebuilt|^scripts(\/|$)|^build-meta/.test(l)), '.dockerignore');
});
