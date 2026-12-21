#!/usr/bin/env node
/**
 * ADR 1210 D1 — the visual baseline contract. `-pinned` baselines are the comparison
 * standard: the gate's visual lane renders in the version-pinned Playwright image's
 * browser (frontend/react/e2e/pinned-browser.json) and compares against `-pinned`
 * images, on every machine and in every white-label fork.
 *
 * This ratchet refuses a baseline set that breaks the contract:
 *   1. every VISUAL spec (an e2e/*.spec.ts that calls toHaveScreenshot) has a
 *      snapshot directory holding at least one `-pinned` image;
 *   2. every `-darwin` image has a `-pinned` twin. A fork that kept only `-darwin`
 *      images (kicktodo, 2026-12-03) fails here with the list of missing files,
 *      instead of failing the visual lane once per screenshot;
 *   3. where a `-darwin` twin exists, the `-pinned` image was rendered beside it
 *      (ADR 0863 D9): its sha256 is in frontend/react/e2e/pinned-baselines.lock.json
 *      and still matches. On 2026-11-07 two commits re-recorded four `-darwin`
 *      images and not their twins, so the gate VM went red on code the Macs passed;
 *   4. no snapshot directory belongs to a spec that is gone or no longer visual.
 *
 * `-darwin` twins are OPTIONAL (ADR 1210 D1 decision, recorded in the PR): they are a
 * local-development convenience for a Mac run without the pinned container, never
 * what the gate compares. A set with only `-pinned` images (decktalk) passes. A lock
 * entry whose `-darwin` image is gone is reported as stale and pruned by --write; it
 * does not fail the check.
 *
 * The ACTIVE baseline root is the one Playwright reads (e2e/snapshotPaths.ts): an
 * adopter-owned e2e/brand-snapshots/ when it exists, else e2e/. Only that root is
 * checked. The lock hashes each root in its own map (`darwin` top-level,
 * `brandDarwin` brand-snapshots/), so a fork's two same-named sets never collide. Tree-only and fast, so it runs in ci:quick.
 *
 * ADOPTER-OWNED BRAND LOCK (2026-12-20, release manager 76; ADR 1241 G4 fork-overlay
 * follow-up). The brand root's hashes live in `e2e/brand-snapshots/pinned-baselines.lock.json`
 * (`{ "version": 1, "darwin": { "<dir>/<name>": "<sha256 of the -darwin image>" } }`),
 * beside the images they describe, inside the adopter-owned directory. Keeping them
 * in upstream's `e2e/pinned-baselines.lock.json` (`brandDarwin`) made every fork edit
 * an upstream file and conflict on every sync. In brand mode `--write` writes ONLY the
 * brand lock and leaves upstream's lock untouched (its `darwin` map still matches the
 * synced top-level images, so a fork's older checker keeps passing). A fork with no
 * brand lock yet is still read through upstream's lock (`brandDarwin`, then the first
 * D1 cut's `darwin` keying), so nothing reddens on the day this lands; `--write`
 * moves it. Upstream has no brand-snapshots/ root, so none of this runs there.
 *
 *   node scripts/check-pinned-baselines.mjs [--root <repo>]                     check
 *   node scripts/check-pinned-baselines.mjs [--root <repo>] --write             rewrite the lock (the generator, after a clean recording)
 *   node scripts/check-pinned-baselines.mjs [--root <repo>] --list-visual-specs print the visual spec files, one per line
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const at = args.indexOf('--root');
const ROOT = at >= 0 ? resolve(args[at + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRITE = args.includes('--write');
const E2E = join(ROOT, 'frontend/react/e2e');
const LOCK = join(E2E, 'pinned-baselines.lock.json');
const BRAND = join(E2E, 'brand-snapshots');
const BRAND_LOCK = join(BRAND, 'pinned-baselines.lock.json');
const BRAND_LOCK_LABEL = 'e2e/brand-snapshots/pinned-baselines.lock.json';
const BASE = existsSync(BRAND) ? BRAND : E2E;
const BASE_LABEL = BASE === BRAND ? 'e2e/brand-snapshots/' : 'e2e/';
const RECORD = 'scripts/e2e-pinned-baselines.sh';
const REMEDY = `Record the -pinned baselines with ${RECORD} (Docker; see its header), review them, and commit the images and the lock.`;

// A visual spec is one that asserts a screenshot. Playwright's own snapshot layout
// keys the directory by the spec's file name.
const visualSpecs = existsSync(E2E)
  ? readdirSync(E2E).filter((f) => f.endsWith('.spec.ts') && /\btoHaveScreenshot\s*\(/.test(readFileSync(join(E2E, f), 'utf8'))).sort()
  : [];
if (args.includes('--list-visual-specs')) {
  if (visualSpecs.length) console.log(visualSpecs.join('\n'));
  process.exit(0);
}

const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
/** "<dir>/<name>-chromium" -> { darwin, pinned } for one baseline root. */
function collect(base) {
  const dirs = existsSync(base)
    ? readdirSync(base).filter((n) => n.endsWith('-snapshots') && statSync(join(base, n)).isDirectory()).sort()
    : [];
  const out = new Map();
  for (const d of dirs) {
    for (const f of readdirSync(join(base, d))) {
      const m = /^(.*)-(darwin|pinned)\.png$/.exec(f);
      if (!m) continue;
      const key = `${d}/${m[1]}`;
      out.set(key, { ...out.get(key), [m[2]]: join(base, d, f) });
    }
  }
  return { dirs, pairs: out };
}
const { dirs: snapshotDirs, pairs } = collect(BASE);

// THE LOCK KEEPS ONE MAP PER ROOT (kicktodo#182). Top-level images are hashed under
// `darwin`, adopter brand-snapshots/ images under `brandDarwin`, with the same
// "<dir>/<name>" keys. Both roots hold images of the same name with different bytes
// (47 of kicktodo's 53), so one map cannot satisfy both: a fork's older checker still
// hashes the top-level set under `darwin` and reports any key it has no image for,
// so brand hashes must neither overwrite `darwin` nor add keys to it.
const BRAND_MODE = BASE === BRAND;
const LOCK_FIELD = BRAND_MODE ? 'brandDarwin' : 'darwin';
const hashes = (ps) => {
  const o = {};
  for (const [key, p] of [...ps].sort()) if (p.darwin && p.pinned) o[key] = sha(p.darwin);
  return o;
};
const doc = existsSync(LOCK) ? JSON.parse(readFileSync(LOCK, 'utf8')) : { version: 1 };
const BRAND_LOCK_NOTE = 'The sha256 of each adopter brand-snapshots/ -darwin baseline its -pinned twin was rendered beside (ADR 0863 D9, ADR 1210 D1). Adopter-owned: upstream never writes this file. Written by scripts/check-pinned-baselines.mjs --write after a clean recording; never edit by hand.';
if (WRITE && BRAND_MODE) {
  // Brand mode writes only the adopter-owned lock: upstream's lock is never edited in a fork.
  writeFileSync(BRAND_LOCK, `${JSON.stringify({ version: 1, note: BRAND_LOCK_NOTE, darwin: hashes(pairs) }, null, 2)}\n`);
  console.log(`  wrote ${Object.keys(hashes(pairs)).length} brand-snapshots/ pairs to ${BRAND_LOCK_LABEL}`);
} else if (WRITE) {
  // Both maps come from the tree, so a lock this writes satisfies the old checker
  // (top-level `darwin`) and this one (`brandDarwin`) at once. It also migrates a
  // lock written by the first D1 cut, which put brand hashes under `darwin`.
  const next = { ...doc, darwin: hashes(collect(E2E).pairs) };
  if (BRAND_MODE) next.brandDarwin = hashes(pairs); else delete next.brandDarwin;
  writeFileSync(LOCK, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`  wrote ${Object.keys(next.darwin).length} top-level`
    + `${BRAND_MODE ? ` and ${Object.keys(next.brandDarwin).length} brand-snapshots/` : ''} pairs to e2e/pinned-baselines.lock.json`);
}
const written = WRITE && !BRAND_MODE ? JSON.parse(readFileSync(LOCK, 'utf8')) : doc;
const brandLock = BRAND_MODE && existsSync(BRAND_LOCK) ? JSON.parse(readFileSync(BRAND_LOCK, 'utf8')) : null;
const lock = brandLock ? brandLock.darwin ?? {} : written[LOCK_FIELD] ?? {};
const LOCK_NAME = brandLock ? BRAND_LOCK_LABEL : 'pinned-baselines.lock.json';
const LOCK_KEY = brandLock ? 'darwin' : LOCK_FIELD;
// A brand pair with no `brandDarwin` entry may still be recorded under `darwin` by the
// first D1 cut's keying. Accept it only when the hash matches the BRAND image; a
// `darwin` hash is otherwise the top-level namesake's and says nothing about this one,
// so it is "not recorded", never "changed".
const legacy = BRAND_MODE && !brandLock ? written.darwin ?? {} : {};

const problems = [];
const notes = [];
let pinnedCount = 0;
for (const spec of visualSpecs) {
  const d = `${spec}-snapshots`;
  const n = [...pairs].filter(([k, p]) => k.startsWith(`${d}/`) && p.pinned).length;
  pinnedCount += n;
  if (!snapshotDirs.includes(d)) problems.push(`${spec}: asserts screenshots but has no baseline directory (${BASE_LABEL}${d}/)`);
  else if (n === 0) problems.push(`${spec}: no -pinned baselines in ${BASE_LABEL}${d}/`);
}
for (const d of snapshotDirs) {
  const spec = d.replace(/-snapshots$/, '');
  if (!visualSpecs.includes(spec)) problems.push(`${BASE_LABEL}${d}/: no visual spec e2e/${spec} asserts these baselines (spec gone or no longer visual)`);
}
for (const [key, p] of [...pairs].sort()) {
  if (!p.pinned) problems.push(`${BASE_LABEL}${key}-pinned.png: missing (its -darwin twin exists; -pinned is the standard)`);
  else if (!p.darwin) continue; // a -pinned image alone meets the contract
  else if (!lock[key]) {
    if (legacy[key] === sha(p.darwin)) notes.push(`${BASE_LABEL}${key}: recorded under "darwin" (old keying); --write moves it to ${BRAND_LOCK_LABEL}`);
    else if (BRAND_MODE) problems.push(`${BASE_LABEL}${key}: not in ${BRAND_LOCK_LABEL} (the adopter-owned brand lock; record it with ${RECORD}, or --write)`);
    else problems.push(`${BASE_LABEL}${key}: not in pinned-baselines.lock.json "${LOCK_FIELD}" (record it with ${RECORD}, or --write)`);
  } else if (lock[key] !== sha(p.darwin)) problems.push(`${BASE_LABEL}${key}: the -darwin image changed after its -pinned twin was rendered`);
}
for (const key of Object.keys(lock).sort()) {
  if (!pairs.get(key)?.darwin) notes.push(`${key}: stale ${brandLock ? `${LOCK_NAME} "${LOCK_KEY}"` : `"${LOCK_FIELD}"`} lock entry (no -darwin image); ${RECORD} or --write prunes it`);
}

for (const n of notes) console.log(`  note: ${n}`);
if (problems.length) {
  console.error(`✗ check-pinned-baselines: ${problems.length} problem(s)\n  ${problems.join('\n  ')}\n  ${REMEDY}`);
  process.exit(1);
}
const twins = [...pairs.values()].filter((p) => p.darwin && p.pinned).length;
console.log(`✓ check-pinned-baselines: ${visualSpecs.length} visual spec(s), ${pinnedCount} -pinned baseline(s); `
  + `${twins} optional -darwin twin(s), each rendered beside its -pinned image`);
