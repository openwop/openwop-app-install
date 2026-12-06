#!/usr/bin/env node
/**
 * Remove `~/.openwop-packs` symlinks whose source checkout no longer exists.
 *
 * ── WHY THIS EXISTS AS A SCRIPT ────────────────────────────────────────────
 * `ensureLocalPacksMounted` already prunes these — but only on the NEXT backend
 * boot. The damage happens at `git worktree remove`, and git has **no**
 * post-worktree-remove hook to attach to, so there is a window between the two
 * in which the pack namespace is broken and nothing has run.
 *
 * That window is not theoretical: it fired **three times in one session**
 * (2026-08-06/07), each time leaving all ~174 repo-vendored symlinks dangling,
 * because the removed worktree was the last one to mount packs.
 *
 * ── WHAT A DANGLING MOUNT COSTS ────────────────────────────────────────────
 * Not a missing pack — a LYING one. The namespace still lists it, so any
 * non-vitest boot (`npm run dev`, `scripts/e2e-routes.sh`, a manual
 * `node lib/index.js`) fails against a path that no longer exists, which reads
 * as a corrupt install rather than a stale link. Backend vitest is unaffected:
 * `test/setup/isolatePackDir.ts` gives each worker its own dir — which is
 * exactly why this class never turns a test red.
 *
 * A dangling symlink resolves to nothing, so removing one cannot lose data.
 * Real directories (registry-installed, signed packs) are never touched.
 *
 * ── WHY THIS DUPLICATES `mountLocalPacks.ts` RATHER THAN IMPORTING IT ──────
 * Two implementations of one rule is this repo's favourite drift generator, so
 * the duplication is a decision, not an oversight.
 *
 * Importing the mount's helper would make a plain `node scripts/…` invocation
 * depend on the backend's TypeScript BUILD — so the tool you reach for when the
 * pack namespace is broken would itself require a working build to run. That is
 * strictly worse than restating four lines of `lstat`/`existsSync`.
 *
 * The shared rule is one line and is asserted in BOTH places:
 *   a symlink whose target does not resolve is dangling; everything else is not.
 * `backend/typescript/test/mount-local-packs-prune.test.ts` pins the mount's
 * copy; the same three cases (dangling link / live link / real directory) are
 * the ones this script is probed against.
 *
 * ── SECOND PASS: STALE REGISTRY CHAIN PACKS ARE PARKED, NEVER DELETED ─────
 * A registry-installed `kind:"workflow-chain"` pack (a REAL directory) that is
 * v1-signed, or older than its `examples/workflow-chain-packs/` twin, can never
 * load: the chain loader refuses a v1 signing block by name
 * (`workflow_chain_pack_signing_v1`) and the newer in-tree copy registers
 * instead. So the pack is dead weight that prints refusal lines on every
 * non-vitest boot. MEASURED 2026-11-27 on this Mac: 16 such packs, installed
 * 2026-07-22, produced 102 refusal lines per boot and read as "0 chains" to a
 * peer (it was 291 chains; nothing was broken).
 *
 * The remedy, behind `--park-stale` ONLY, is to RENAME it to `<name>.registry-<version>`, the park
 * convention `mountLocalPacks.ts` already uses (`isParkedPackDirName`): every
 * scanner skips that name, and `mv` undoes it. Nothing is deleted, because a
 * signed install is somebody's evidence. It is OPT-IN because a plain
 * `npm run packs:prune` is the routine step every session runs after `git
 * worktree remove`; parking by default would rewrite a shared pack dir as a
 * side effect of someone else's cleanup. A plain run REPORTS stale packs and
 * exits 0. It never runs at boot either, for the WF-CMNT-10 reason recorded in
 * `mountLocalPacks.ts`: a boot must not rewrite a signed install on its own.
 *
 * The v1 rule restates `v1SigningFields` (`host/workflowChainPackLoader.ts`):
 * any of `method` / `publicKeyRef` / `signatureRef` on `signing`. Same
 * no-build reason as above.
 *
 * Usage:
 *   node scripts/prune-dangling-packs.mjs                # remove dangling links; report stale chain packs
 *   node scripts/prune-dangling-packs.mjs --park-stale   # also park the stale chain packs
 *   node scripts/prune-dangling-packs.mjs --check        # report only, exit 1 if anything is found
 */
import { readdirSync, lstatSync, existsSync, rmSync, readlinkSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const CHECK_ONLY = process.argv.includes('--check');
const PARK_STALE = process.argv.includes('--park-stale');
const DIR = process.env.OPENWOP_PACK_DIR ?? join(homedir(), '.openwop-packs');

if (!existsSync(DIR)) {
  console.log(`prune-dangling-packs: no pack dir at ${DIR} — nothing to do.`);
  process.exit(0);
}

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const EXAMPLES_DIR = process.env.OPENWOP_PRUNE_EXAMPLES_DIR ?? join(REPO_ROOT, 'examples', 'workflow-chain-packs');
/** `mountLocalPacks.ts` `isParkedPackDirName`, restated. */
const isParked = (name) => /\.registry-[0-9]/.test(name);

function readManifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'pack.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** `v1SigningFields` from the chain loader, restated. */
function v1SigningFields(signing) {
  if (!signing || typeof signing !== 'object') return [];
  return ['method', 'publicKeyRef', 'signatureRef'].filter((k) => k in signing);
}

/** -1 / 0 / 1 on MAJOR.MINOR.PATCH; null when either side is not a plain version. */
function compareVersions(a, b) {
  const parse = (v) => (typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// name → version of every in-tree chain pack (the twin a stale install loses to).
const examplesByName = new Map();
if (existsSync(EXAMPLES_DIR)) {
  for (const entry of readdirSync(EXAMPLES_DIR)) {
    const m = readManifest(join(EXAMPLES_DIR, entry));
    if (m && m.kind === 'workflow-chain' && typeof m.name === 'string') examplesByName.set(m.name, m.version);
  }
}

const dangling = [];
const stale = [];
let symlinks = 0;
let realDirs = 0;

for (const entry of readdirSync(DIR)) {
  const p = join(DIR, entry);
  let st;
  try {
    st = lstatSync(p);
  } catch {
    continue;
  }
  if (!st.isSymbolicLink()) {
    realDirs += 1;
    if (!st.isDirectory() || isParked(entry)) continue;
    const m = readManifest(p);
    if (!m || m.kind !== 'workflow-chain') continue;
    const v1 = v1SigningFields(m.signing);
    const twin = examplesByName.get(m.name);
    const older = twin !== undefined && compareVersions(m.version, twin) === -1;
    if (v1.length > 0 || older) {
      const why = [
        ...(v1.length > 0 ? [`v1 signing (${v1.join(', ')})`] : []),
        ...(older ? [`older than examples/ ${twin}`] : []),
      ].join('; ');
      stale.push({ entry, version: String(m.version ?? 'unknown'), why });
    }
    continue;
  }
  symlinks += 1;
  // `existsSync` FOLLOWS the link, so false here means the target is gone.
  if (!existsSync(p)) {
    let target = '<unreadable>';
    try {
      target = readlinkSync(p);
    } catch { /* keep the placeholder */ }
    dangling.push({ entry, target });
  }
}

if (dangling.length === 0 && stale.length === 0) {
  console.log(
    `✓ prune-dangling-packs: ${symlinks} symlink(s) all resolve; ${realDirs} registry dir(s) untouched.`,
  );
  process.exit(0);
}

if (dangling.length > 0) {
  // Group by the checkout that vanished — one removed worktree typically accounts
  // for all of them, and saying so is more useful than 174 near-identical lines.
  const byTarget = new Map();
  for (const d of dangling) {
    const root = d.target.split('/packs/')[0] ?? d.target;
    byTarget.set(root, (byTarget.get(root) ?? 0) + 1);
  }
  console.error(`${CHECK_ONLY ? '✗' : '⚠'} ${dangling.length} dangling pack symlink(s) in ${DIR}:`);
  for (const [root, n] of [...byTarget.entries()].sort((a, b) => b[1] - a[1])) {
    console.error(`    ${n.toString().padStart(4)} → ${root} (gone)`);
  }
}

if (stale.length > 0) {
  console.error(`${CHECK_ONLY ? '✗' : '⚠'} ${stale.length} stale registry chain pack(s) in ${DIR} (the loader refuses them):`);
  for (const s of stale) console.error(`    ${s.entry}@${s.version} — ${s.why}`);
  if (!CHECK_ONLY && !PARK_STALE) {
    console.error('  Left in place. Park them (rename to <name>.registry-<version>, undo with mv) with --park-stale.');
  }
}

if (CHECK_ONLY) {
  console.error('\n  Run `node scripts/prune-dangling-packs.mjs` to remove dangling links; add --park-stale to park stale chain packs.');
  process.exit(1);
}

let removed = 0;
for (const d of dangling) {
  try {
    rmSync(join(DIR, d.entry), { force: true });
    removed += 1;
  } catch (err) {
    console.error(`  failed to remove ${d.entry}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let parked = 0;
let failed = 0;
for (const s of PARK_STALE ? stale : []) {
  const dest = join(DIR, `${s.entry}.registry-${s.version}`);
  if (existsSync(dest)) {
    console.error(`  not parking ${s.entry}: ${dest} already exists`);
    failed += 1;
    continue;
  }
  try {
    renameSync(join(DIR, s.entry), dest);
    parked += 1;
  } catch (err) {
    console.error(`  failed to park ${s.entry}: ${err instanceof Error ? err.message : String(err)}`);
    failed += 1;
  }
}

console.log(
  `✓ removed ${removed} dangling symlink(s); parked ${parked} stale chain pack(s) as <name>.registry-<version> `
  + `(undo with mv). ${realDirs - parked} registry dir(s) untouched.`
  + (removed > 0 ? ' The next backend boot from a current checkout re-mounts this repo\'s packs.' : ''),
);
process.exit(failed > 0 ? 1 : 0);
