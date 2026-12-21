#!/usr/bin/env node
// ADR 1215 D5 (P6a) — the upgrade fixtures' Postgres dumps live on a GitHub
// release, not in git, and are fetched by the hash their manifest records.
//
//   node scripts/upgrade-fixture/pg-dumps.mjs fetch [<fixture>…]   (default: every built fixture)
//   node scripts/upgrade-fixture/pg-dumps.mjs push <fixture>       (after build-upgrade-fixture.sh)
//
// Why: D5 caps the committed fixtures at 5 MB and says the Postgres dumps move to
// a release asset fetched by hash once they would cross it. The four P4/P5
// fixtures already took 4.47 MB, and each P6 release adds ~1 MB.
//
// Where: release `upgrade-fixtures` of openwop/openwop-app, one asset per
// fixture, named `<fixture>.postgres.sql.gz`. A fetched dump lands at
// backend/typescript/test/fixtures/upgrade/<fixture>/postgres.sql.gz, which git
// ignores. It is kept only when its bytes and sha256 equal manifest.files.
// OPENWOP_UPGRADE_FIXTURE_PG_DIR names a local directory of the same assets
// to copy from instead (offline machines). Needs `gh`, signed in, otherwise.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from '../lib/entry-module.mjs';

export const REPO = 'openwop/openwop-app';
export const RELEASE = 'upgrade-fixtures';
export const DUMP = 'postgres.sql.gz';
export const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'backend', 'typescript', 'test', 'fixtures', 'upgrade');

export const assetName = (fixture) => `${fixture}.${DUMP}`;

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

function expected(fixture, dir) {
  const m = JSON.parse(readFileSync(join(dir, fixture, 'manifest.json'), 'utf8'));
  const want = m.files?.[DUMP];
  if (!m.built || !want) return null;
  return want;
}

/** True when `path` holds exactly the dump the manifest names. */
export function dumpMatches(path, want) {
  return existsSync(path) && statSync(path).size === want.bytes && sha256(path) === want.sha256;
}

/** Built fixtures (those whose manifest names a Postgres dump). */
export function builtFixtures(dir = FIXTURE_DIR) {
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, 'manifest.json')))
    .filter((d) => expected(d, dir) !== null)
    .sort();
}

/**
 * Make `<dir>/<fixture>/postgres.sql.gz` the dump its manifest names, fetching
 * it when absent or different. Throws (never returns a wrong or missing file).
 */
export function ensureDump(fixture, { dir = FIXTURE_DIR, env = process.env } = {}) {
  const want = expected(fixture, dir);
  if (!want) throw new Error(`${fixture}: its manifest names no ${DUMP} (not built?)`);
  const dest = join(dir, fixture, DUMP);
  if (dumpMatches(dest, want)) return dest;
  const work = mkdtempSync(join(tmpdir(), 'owp-pg-dump-'));
  try {
    const got = join(work, assetName(fixture));
    const local = env.OPENWOP_UPGRADE_FIXTURE_PG_DIR;
    if (local) {
      const src = join(local, assetName(fixture));
      if (!existsSync(src)) throw new Error(`${fixture}: ${src} does not exist (OPENWOP_UPGRADE_FIXTURE_PG_DIR)`);
      copyFileSync(src, got);
    } else {
      const r = spawnSync('gh', ['release', 'download', RELEASE, '-R', REPO, '-p', assetName(fixture), '-D', work], { encoding: 'utf8' });
      if (r.error || r.status !== 0) {
        throw new Error(`${fixture}: could not download ${assetName(fixture)} from release ${RELEASE} of ${REPO} `
          + `(${r.error?.message ?? r.stderr.trim()}). Sign in with gh, or set OPENWOP_UPGRADE_FIXTURE_PG_DIR.`);
      }
    }
    if (!dumpMatches(got, want)) {
      throw new Error(`${fixture}: ${assetName(fixture)} does not match manifest.files (want ${want.bytes} bytes, sha256 ${want.sha256})`);
    }
    renameSync(got, dest);
    return dest;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Upload a freshly built fixture's dump, refusing one that differs from its manifest. */
export function pushDump(fixture, { dir = FIXTURE_DIR } = {}) {
  const want = expected(fixture, dir);
  const src = join(dir, fixture, DUMP);
  if (!want || !dumpMatches(src, want)) throw new Error(`${fixture}: ${src} is missing or does not match its manifest`);
  const work = mkdtempSync(join(tmpdir(), 'owp-pg-dump-'));
  try {
    const named = join(work, assetName(fixture));
    copyFileSync(src, named);
    // No --clobber: a fixture is built once and never rebuilt (D5), so an asset
    // that already exists is never replaced.
    const r = spawnSync('gh', ['release', 'upload', RELEASE, named, '-R', REPO], { encoding: 'utf8', stdio: ['ignore', 'inherit', 'inherit'] });
    if (r.status !== 0) throw new Error(`${fixture}: gh release upload failed`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isEntryModule(import.meta.url)) {
  const [cmd, ...names] = process.argv.slice(2);
  try {
    if (cmd === 'fetch') {
      for (const f of names.length ? names : builtFixtures()) console.log(`${f}: ${ensureDump(f)}`);
    } else if (cmd === 'push' && names.length === 1) {
      pushDump(names[0]);
      console.log(`${names[0]}: uploaded ${assetName(names[0])} to release ${RELEASE}`);
    } else {
      console.error('usage: pg-dumps.mjs fetch [<fixture>…] | push <fixture>');
      process.exit(2);
    }
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}
