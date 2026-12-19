/**
 * ADR 1241 Q18 (core-shrink G5) — `distributions/upstream-core.json`, the core of
 * the upstream release a fork synced.
 *
 * It is produced EXACTLY ONCE, by `build-whitelabel-zip.sh` in openwop-app, from
 * the ARCHIVED commit (`git show <commit>:distributions/bundles.json`, never the
 * working tree, so a dirty tree cannot stamp a core the zip does not carry). The
 * openwop-app-install mirror then TRACKS the file (publish-install-repo.sh
 * unzips the bundle there and `git add -A`s it) and its publish-release.yml
 * rebuilds the zip with the same script; there the tracked stamp is VERIFIED
 * against that commit's bundles.json and kept byte for byte, so its `commit`
 * still names openwop-app's release commit (#6770 review).
 *
 * `coreSha256` is the sha256 of the sorted core list. `gen-distribution --check`
 * recomputes it, and in a fork also compares the stamp and `bundles.json` with
 * the commit the fork's pin records (`fork-signal.mjs` `upstreamPins`), so
 * editing the stamp and the core together does not pass.
 *
 *   node scripts/lib/stamp-upstream-core.mjs zip <repo-root> <zip> <prefix>
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isEntryModule } from './entry-module.mjs';

export const STAMP_PATH = 'distributions/upstream-core.json';
export const STAMP_DOC = 'ADR 1241 Q18: the core of the upstream release this tree was synced from, stamped once by openwop-app\'s build-whitelabel-zip.sh from the archived commit. Do not edit it: gen-distribution --check fails when it, its coreSha256 or distributions/bundles.json core disagree, and in a fork it is compared with the pinned commit. A fork adds to core in distributions/core-delta.json instead.';

const git = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** `<path>` as committed at `commit` in `root`, or undefined when absent. */
export function showAt(root, commit, path) {
  try {
    return git(root, ['show', `${commit}:${path}`]);
  } catch {
    return undefined;
  }
}

export function coreDigest(core) {
  return createHash('sha256').update(JSON.stringify([...core].sort())).digest('hex');
}

/** The stamp for `commit`, read from that commit (never the working tree). */
export function upstreamCoreStamp(root, commit) {
  const bundles = showAt(root, commit, 'distributions/bundles.json');
  if (bundles === undefined) throw new Error(`stamp: ${commit} has no distributions/bundles.json`);
  const core = JSON.parse(bundles).core ?? [];
  let version = null;
  const pkg = showAt(root, commit, 'package.json');
  if (pkg !== undefined) {
    try { version = JSON.parse(pkg).version ?? null; } catch { version = null; }
  }
  return { $doc: STAMP_DOC, version, commit, core, coreSha256: coreDigest(core) };
}

/** Errors when a stamp is malformed, its digest does not match its core, or its
 *  core differs from `core` (when given). Pure. */
export function verifyStamp(stamp, core) {
  const errors = [];
  if (!stamp || !Array.isArray(stamp.core)) return [`${STAMP_PATH}: \`core\` must be an array`];
  if (stamp.coreSha256 !== coreDigest(stamp.core)) errors.push(`${STAMP_PATH}: coreSha256 does not match its core list (the stamp was edited)`);
  if (core !== undefined) {
    const a = new Set(stamp.core);
    const b = new Set(core);
    const diff = [...[...b].filter((f) => !a.has(f)).map((f) => `+${f}`), ...[...a].filter((f) => !b.has(f)).map((f) => `-${f}`)];
    if (diff.length > 0) errors.push(`distributions/bundles.json core differs from ${STAMP_PATH} (the released core): ${diff.sort().join(' ')}`);
  }
  return errors;
}

/**
 * The zip step. HEAD tracks a stamp (the install mirror): verify it against
 * HEAD's bundles.json and keep it (git archive already put it in the zip).
 * Otherwise (openwop-app): stamp HEAD and add the file to the zip.
 * Returns a one-line note; throws on a stamp that fails verification.
 */
export function stampZip(root, zip, prefix) {
  const tracked = git(root, ['ls-tree', '--name-only', 'HEAD', '--', STAMP_PATH]).trim() !== '';
  if (tracked) {
    const stamp = JSON.parse(showAt(root, 'HEAD', STAMP_PATH));
    const core = JSON.parse(showAt(root, 'HEAD', 'distributions/bundles.json')).core ?? [];
    const errors = verifyStamp(stamp, core);
    if (errors.length > 0) throw new Error(`tracked ${STAMP_PATH} fails verification:\n  ${errors.join('\n  ')}`);
    return `verified tracked ${STAMP_PATH} (source commit ${String(stamp.commit).slice(0, 10)}); kept as is`;
  }
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const stamp = upstreamCoreStamp(root, head);
  const dir = mkdtempSync(join(tmpdir(), 'owp-stamp-'));
  try {
    mkdirSync(join(dir, prefix, 'distributions'), { recursive: true });
    writeFileSync(join(dir, prefix, STAMP_PATH), `${JSON.stringify(stamp, null, 2)}\n`);
    execFileSync('zip', ['-q', zip, `${prefix}${STAMP_PATH}`], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return `stamped ${STAMP_PATH} from ${head.slice(0, 10)}`;
}

if (isEntryModule(import.meta.url)) {
  const [mode, root, zip, prefix] = process.argv.slice(2);
  if (mode !== 'zip' || !root || !zip || prefix === undefined) {
    console.error('usage: node scripts/lib/stamp-upstream-core.mjs zip <repo-root> <zip> <prefix>');
    process.exit(64);
  }
  try {
    console.log(`[whitelabel-zip] ${stampZip(root, zip, prefix)} (ADR 1241 Q18)`);
  } catch (err) {
    console.error(`[whitelabel-zip] FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
