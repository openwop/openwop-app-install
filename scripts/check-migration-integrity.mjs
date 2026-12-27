#!/usr/bin/env node
/**
 * Migration-integrity + version-lockstep gate (ADR 0052 §"the skill", step 4).
 *
 * Run by `/cut-app-release` BEFORE publishing. Fails (exit 1) unless:
 *  - the sqlite + postgres `MIGRATIONS` maps are CONTIGUOUS `1..LATEST_SCHEMA_VERSION`
 *    with no gaps/dupes and `max key === LATEST_SCHEMA_VERSION` (a gap means a
 *    customer mid-version can't replay forward);
 *  - the app-migration `version`s are contiguous `1..N` (or empty), no dupes;
 *  - the app version is in LOCKSTEP across `/VERSION`, both `package.json`s,
 *    both lockfiles' root version, and `src/version.ts` `APP_VERSION`
 *    (ADR 0052 §D4 — one SSoT, propagated);
 *  - `releases.json` validates (`scripts/upgrade-plan.mjs`, ADR 0052 §D2a), and
 *    `releases.next.json` is valid and not stale (ADR 1215 D3);
 *  - the `latest` release, from 0.26.2 on, has a CHANGELOG "Upgrading from" block
 *    holding every conversion id and `operatorActions` sentence verbatim when it
 *    needs one (ADR 1217 D6, `upgradingNotesProblems`);
 *  - the two ladders are in step: LATEST(sqlite) − LATEST(postgres) == 2
 *    (ADR 1215 D9). A schema change adds a step to both; a backend that needs
 *    nothing adds a commented no-op.
 *
 *  - WARNS (never fails) when this project's newest recorded restore drill in
 *    `docs/qualification/restore-drills/` is over 100 days old, did not PASS,
 *    or is missing (ADR 1218 D6, REC-8). Nothing may hold a release, so this is
 *    a printed `WARN restore-drill:` line and the exit code is unchanged.
 *    `OPENWOP_DRILL_AGE_NOW` (an ISO time) pins "now" for the gate's own test.
 *  - the cut carried the fragment: the release entry above the fragment's
 *    `after`, as it was BEFORE this change, holds every id and action that
 *    fragment held (ADR 1215 D3). "Before" is `--before-fragment <file>`, else
 *    `releases.next.json` at `OPENWOP_RELEASE_BASE_REF` (default origin/main);
 *    with neither readable (no git, as in the white-label bundle) it is skipped
 *    and says so.
 *
 *   node scripts/check-migration-integrity.mjs [--root <repo dir>] [--before-fragment <file>]
 *   (`--root` is for the gate's own test, which runs it on a sabotaged copy.)
 *
 * No deps; parses the sources textually (cheap + CI-safe).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReleases, validateNextFragment, fragmentMergeProblems, ladderProblem, upgradingNotesProblems } from './upgrade-plan.mjs';

const rootArg = process.argv.indexOf('--root');
const ROOT = rootArg !== -1 && process.argv[rootArg + 1] ? process.argv[rootArg + 1] : join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const fail = [];

/** Extract the numeric MIGRATIONS keys between `const MIGRATIONS` and `applyMigrations`. */
function migrationKeys(src) {
  const start = src.indexOf('MIGRATIONS');
  const end = src.indexOf('applyMigrations');
  const body = src.slice(start, end > start ? end : undefined);
  return [...body.matchAll(/^\s+(\d+):\s*(?:async\s*)?\(/gm)].map((m) => Number(m[1]));
}

function checkSchema(label, file) {
  const src = read(file);
  const keys = migrationKeys(src).sort((a, b) => a - b);
  const max = keys[keys.length - 1] ?? 0;
  // `LATEST_SCHEMA_VERSION` is now DERIVED from the MIGRATIONS map
  // (`= Math.max(...Object.keys(MIGRATIONS).map(Number))`) rather than a
  // hand-bumped literal — so a "latest ≠ max migration" gap is impossible by
  // construction. Accept either form: a literal (legacy), or the derived
  // expression (latest := max key). Anything else is a real defect.
  const literal = /LATEST_SCHEMA_VERSION\s*=\s*(\d+)/.exec(src)?.[1];
  const derived = /LATEST_SCHEMA_VERSION\s*=\s*Math\.max\(\s*\.\.\.\s*Object\.keys\(\s*MIGRATIONS\s*\)/.test(src);
  const latest = literal !== undefined ? Number(literal) : derived ? max : NaN;
  if (!Number.isInteger(latest)) {
    fail.push(`${label}: LATEST_SCHEMA_VERSION not found (neither a numeric literal nor the derived Math.max(...Object.keys(MIGRATIONS)) form)`);
    return;
  }
  const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
  if (dupes.length) fail.push(`${label}: duplicate migration keys ${[...new Set(dupes)].join(',')}`);
  for (let v = 1; v <= latest; v++) {
    if (!keys.includes(v)) fail.push(`${label}: missing migration ${v} (LATEST=${latest})`);
  }
  if (max !== latest) fail.push(`${label}: max migration ${max} ≠ LATEST_SCHEMA_VERSION ${latest}`);
  return latest;
}

const sqliteLatest = checkSchema('sqlite', 'backend/typescript/src/storage/sqlite/schema.ts');
const postgresLatest = checkSchema('postgres', 'backend/typescript/src/storage/postgres/schema.ts');
// ADR 1215 D9 — the two ladders move in step.
{
  const ladder = ladderProblem(sqliteLatest, postgresLatest);
  if (ladder) fail.push(ladder);
}

// App migrations contiguous 1..N (or empty).
const appSrc = read('backend/typescript/src/host/appMigrations.ts');
const appBody = appSrc.slice(appSrc.indexOf('APP_MIGRATIONS'));
const appVers = [...appBody.matchAll(/version:\s*(\d+)/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
appVers.forEach((v, i) => { if (v !== i + 1) fail.push(`app-migrations: non-contiguous version ${v} at position ${i + 1}`); });

// Version lockstep (ADR 0052 §D4).
const versionFile = read('VERSION').trim();
const be = JSON.parse(read('backend/typescript/package.json')).version;
const fe = JSON.parse(read('frontend/react/package.json')).version;
const code = /APP_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(read('backend/typescript/src/version.ts'))?.[1];
// The lockfile ROOT mirrors too (2026-10-18): they sat at 0.4.0 through v0.5.0
// and v0.5.1 because nothing bumped or checked them, so the next `npm install`
// rewrote them into an unrelated PR. `bump-version.mjs` now writes them.
const lockRoot = (rel) => { const j = JSON.parse(read(rel)); return { top: j.version, root: j.packages?.['']?.version }; };
const beLock = lockRoot('backend/typescript/package-lock.json');
const feLock = lockRoot('frontend/react/package-lock.json');
for (const [name, v] of [['package.json (backend)', be], ['package.json (frontend)', fe], ['src/version.ts', code],
  ['package-lock.json (backend) version', beLock.top], ['package-lock.json (backend) packages[""].version', beLock.root],
  ['package-lock.json (frontend) version', feLock.top], ['package-lock.json (frontend) packages[""].version', feLock.root]]) {
  if (v !== versionFile) fail.push(`version lockstep: ${name} is ${v}, /VERSION is ${versionFile}`);
}

// Release manifest (ADR 0052 §D2a): the stop/rolling-safety data an upgrade
// tool plans from must be complete and self-consistent before a release ships.
const manifest = JSON.parse(read('releases.json'));
for (const e of validateReleases(manifest)) fail.push(`releases.json: ${e}`);
// ADR 1215 D3 — the unreleased release's fields; stale after a cut that did not merge them.
for (const e of validateNextFragment(manifest, JSON.parse(read('releases.next.json')))) fail.push(e);
// ADR 1217 D6 — the latest release's "Upgrading from" block holds its conversion ids and operator actions.
for (const e of upgradingNotesProblems(manifest, read('CHANGELOG.md'))) fail.push(e);
// A cut copies the fragment into the new entry and resets it in the same commit,
// so the check above never sees the old fragment. Read it from before the change.
const beforeArg = process.argv.indexOf('--before-fragment');
let beforeFragment = null;
let beforeFrom = '';
if (beforeArg !== -1 && process.argv[beforeArg + 1]) {
  beforeFrom = process.argv[beforeArg + 1];
  beforeFragment = JSON.parse(readFileSync(beforeFrom, 'utf8'));
} else {
  const ref = process.env.OPENWOP_RELEASE_BASE_REF || 'origin/main';
  try {
    beforeFragment = JSON.parse(execFileSync('git', ['-C', ROOT, 'show', `${ref}:releases.next.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    beforeFrom = `${ref}:releases.next.json`;
  } catch {
    console.log('  note: no earlier releases.next.json readable (no git, no base ref, or the base has none yet); the cut-carried-the-fragment check is skipped');
  }
}
if (beforeFragment) for (const e of fragmentMergeProblems(manifest, beforeFragment)) fail.push(`${e} (before = ${beforeFrom})`);

// ADR 1218 D6 (REC-8): this project drills every quarter. Warn, never fail.
const DRILL_DIR = 'docs/qualification/restore-drills';
const DRILL_OVERDUE_DAYS = 100;
{
  let newest = null;
  try {
    for (const f of readdirSync(join(ROOT, DRILL_DIR))) {
      if (!f.endsWith('.json')) continue;
      let r;
      try { r = JSON.parse(read(`${DRILL_DIR}/${f}`)); } catch { continue; }
      const at = Date.parse(r.at ?? '');
      if (Number.isFinite(at) && (!newest || at > newest.at)) newest = { at, file: f, verdict: r.verdict };
    }
  } catch { /* no directory: reported below */ }
  const now = process.env.OPENWOP_DRILL_AGE_NOW ? Date.parse(process.env.OPENWOP_DRILL_AGE_NOW) : Date.now();
  if (!newest) {
    console.log(`  WARN restore-drill: no drill recorded in ${DRILL_DIR}; run one (deploy/RESTORE.md) and record it with --record`);
  } else {
    const days = Math.floor((now - newest.at) / 86_400_000);
    if (days > DRILL_OVERDUE_DAYS) console.log(`  WARN restore-drill: the newest drill (${newest.file}) is ${days} days old, over ${DRILL_OVERDUE_DAYS}; run the quarterly drill (ADR 1218 D6)`);
    else if (newest.verdict !== 'PASS') console.log(`  WARN restore-drill: the newest drill (${newest.file}) did not pass (verdict ${newest.verdict ?? 'missing'})`);
    else console.log(`  restore-drill: newest drill ${newest.file} passed, ${days} days old`);
  }
}

if (fail.length) {
  console.error('✗ migration-integrity: FAILED\n  - ' + fail.join('\n  - '));
  process.exit(1);
}
console.log(`✓ migration-integrity: schema contiguous (sqlite LATEST=${sqliteLatest}, postgres LATEST=${postgresLatest}, in step), app-migrations contiguous (${appVers.length}), version lockstep @ ${versionFile}`);
