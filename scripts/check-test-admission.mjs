#!/usr/bin/env node
/**
 * check-test-admission — a NEW test file must say which break only it catches.
 *
 * Why: measured on 2026-12-18 at 7ba8b26043, the suite was 5,160 test files and
 * 38,111 cases, and grew by 572 files in 25 days while 1 was deleted. 2,243 of
 * the 4,725 files with a Tracegate footprint ran no product function that
 * another test file did not also run. The usual new file was one more witness
 * for a behavior an existing file already guarded.
 *
 * The rule. Every test file is one of:
 *
 *   1. listed in docs/steward/test-admission-grandfather.txt (the files that
 *      existed when this check landed; the list may only shrink), or
 *   2. carrying, in its first 60 lines, a statement of the form
 *
 *        unique-kill: <path of a product source file> — <the break in it that
 *                     this file turns red and no existing test does>
 *
 *      where the path exists, is not itself a test, and the description is at
 *      least 40 characters.
 *
 * So the cheap path for a new assertion is a new CASE in the existing test file
 * for that subject, which needs no statement. A new FILE costs one honest
 * sentence, and the pruning pass (/grade-tests) checks that sentence with a
 * sabotage probe.
 *
 * The cap. docs/steward/test-file-cap.txt holds one number: the most test files
 * the tree may hold. Above it the check fails, whatever statements the new files
 * carry. It was added on 2026-12-19 because the statement rule alone did not
 * slow the inflow (71 files in the day after it landed).
 *
 * What it cannot do: it cannot tell whether the sentence is true. It can only
 * make the author write it and name a real file.
 *
 * The grandfather list is shrink-only. With git and an `origin/main` ref, a
 * line the list has that origin/main's copy does not is a failure. Stale lines
 * (a listed file that is gone) are reported, not failed; `--prune` removes them.
 *
 * The white-label bundle strips docs/steward/ and backend/typescript/test/steward/.
 * With BOTH absent the check SKIPS: an adopter's tests are not this repo's
 * business. With either present, a missing list is a FAILURE, so deleting the
 * list cannot switch the gate off.
 *
 * Usage:
 *   node scripts/check-test-admission.mjs            verify (exit 1 on a violation)
 *   node scripts/check-test-admission.mjs --prune    drop stale lines from the list
 *   node scripts/check-test-admission.mjs --set-cap  lower the file-count cap to today's count (never raises it)
 *   node scripts/check-test-admission.mjs --init     write the list from the tree (first landing only)
 *   node scripts/check-test-admission.mjs --root <dir>   check another tree (the behaviour test)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
};
const opt = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const ROOT = opt('--root') ?? join(dirname(fileURLToPath(import.meta.url)), '..');
const PRUNE = flag('--prune');
const INIT = flag('--init');
const SET_CAP = flag('--set-cap');

const LIST_REL = 'docs/steward/test-admission-grandfather.txt';
const LIST = join(ROOT, LIST_REL);
const TEST_RE = /\.(test|spec)\.(ts|tsx|mts|mjs|js)$/;
const IS_TEST_PATH = /\.(test|spec)\.|(^|\/)test\/|__tests__/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'lib', 'build', 'coverage', '.next']);
const HEADER_LINES = 60;
const MIN_DESCRIPTION = 40;
const STATEMENT_RE = /unique-kill:\s*(\S+)\s*(?:—|--|-|:)\s*(.+)/;

function git(...a) {
  return execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full.slice(ROOT.length + 1));
  }
  return out;
}

function testFiles() {
  let all;
  try {
    all = git('ls-files').split('\n').filter(Boolean);
  } catch {
    all = walk(ROOT);
  }
  return all.filter((f) => TEST_RE.test(f) && !f.includes('node_modules/')).sort();
}

const files = testFiles();

if (INIT) {
  if (existsSync(LIST)) {
    console.error(`check-test-admission: ${LIST_REL} already exists. The list only shrinks; --init is for the first landing.`);
    process.exit(2);
  }
  writeFileSync(LIST, `${files.join('\n')}\n`);
  console.log(`check-test-admission: wrote ${files.length} paths to ${LIST_REL}`);
  process.exit(0);
}

if (!existsSync(LIST)) {
  // The list being absent is NOT what makes this an adopter bundle: a PR that
  // deleted the list would switch the gate off and still read green (review
  // lane, #6973). A bundle is a tree with NEITHER steward marker, the same two
  // scripts/lib/steward-lane.sh reads. With either marker present, a missing
  // list is a failure.
  const stewardDocs = existsSync(join(ROOT, 'docs/steward'));
  const stewardTests = existsSync(join(ROOT, 'backend/typescript/test/steward'));
  if (!stewardDocs && !stewardTests) {
    console.log('check-test-admission: SKIPPED — adopter bundle (docs/steward/ and backend/typescript/test/steward/ are both absent).');
    process.exit(0);
  }
  console.error(
    `check-test-admission: ${LIST_REL} is missing, and this is the full repo (docs/steward/ present=${stewardDocs}, test/steward/ present=${stewardTests}).\n` +
      '  The list is what the gate reads; without it every new test file would pass unchecked. Restore it from origin/main.',
  );
  process.exit(1);
}

const listed = readFileSync(LIST, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const listedSet = new Set(listed);
const present = new Set(files);
const stale = listed.filter((f) => !present.has(f));

if (PRUNE) {
  const kept = listed.filter((f) => present.has(f));
  writeFileSync(LIST, `${kept.join('\n')}\n`);
  console.log(`check-test-admission: pruned ${stale.length} stale line(s); ${kept.length} remain.`);
  process.exit(0);
}

const problems = [];

// The cap (2026-12-19). The statement rule alone did not slow the inflow: 71
// test files were added in the day after it landed, each with its sentence. So
// the NUMBER of test files is capped too. At the cap, a new test file needs a
// deletion in the same change, or its cases go into an existing file. The cap
// only goes down (`--set-cap`, after a pruning wave); a missing cap file fails,
// for the same reason a missing list does.
const CAP_REL = 'docs/steward/test-file-cap.txt';
const CAP = join(ROOT, CAP_REL);
const readCap = (text) => { const n = Number.parseInt(String(text).trim(), 10); return Number.isInteger(n) && n > 0 ? n : null; };
if (SET_CAP) {
  const old = existsSync(CAP) ? readCap(readFileSync(CAP, 'utf8')) : null;
  if (old !== null && files.length > old) {
    console.error(`check-test-admission: --set-cap would RAISE the cap (${old} -> ${files.length}). The cap only goes down.`);
    process.exit(2);
  }
  writeFileSync(CAP, `${files.length}\n`);
  console.log(`check-test-admission: cap set to ${files.length}${old !== null ? ` (was ${old})` : ''}.`);
  process.exit(0);
}
let cap = null;
if (!existsSync(CAP)) {
  problems.push(`${CAP_REL} is missing. It holds the cap on the number of test files; restore it from origin/main.`);
} else {
  cap = readCap(readFileSync(CAP, 'utf8'));
  if (cap === null) problems.push(`${CAP_REL} does not hold a positive whole number.`);
  else if (files.length > cap) {
    problems.push(
      `${files.length} test files, and the cap is ${cap} (${files.length - cap} over).\n` +
        '    Put the new cases in the existing test file for that subject, or delete a test file in the same change.\n' +
        '    The cap is not raised to make room.',
    );
  }
  try {
    const baseCap = readCap(git('show', `origin/main:${CAP_REL}`));
    if (cap !== null && baseCap !== null && cap > baseCap) problems.push(`${CAP_REL} was raised (${baseCap} -> ${cap}). The cap only goes down.`);
  } catch { /* no git, no origin/main, or the cap is not on origin/main yet: the count rule above still applies */ }
}

// Shrink-only: no line may be added to the list. Needs git and origin/main;
// without them this leg says so and the statement rule still applies.
let shrinkLeg = 'checked against origin/main';
try {
  const base = new Set(git('show', `origin/main:${LIST_REL}`).split('\n').map((l) => l.trim()).filter(Boolean));
  const added = listed.filter((f) => !base.has(f));
  if (added.length) {
    problems.push(
      `${LIST_REL} gained ${added.length} line(s). The list only shrinks: a new test file takes a unique-kill statement, not a line here.\n` +
        added.slice(0, 20).map((f) => `    + ${f}`).join('\n'),
    );
  }
} catch {
  shrinkLeg = 'not checked (no git, no origin/main ref, or the list is not on origin/main yet)';
}
if (shrinkLeg.startsWith('not checked')) console.log(`check-test-admission: NOTE — shrink-only leg ${shrinkLeg}. The statement rule below still applies.`);

let admitted = 0;
for (const file of files) {
  if (listedSet.has(file)) continue;
  const head = readFileSync(join(ROOT, file), 'utf8').split('\n').slice(0, HEADER_LINES).join('\n');
  const m = STATEMENT_RE.exec(head);
  if (!m) {
    problems.push(`${file}\n    new test file with no \`unique-kill:\` statement in its first ${HEADER_LINES} lines.`);
    continue;
  }
  const [, subject, description] = m;
  const subjectPath = subject.replace(/[`'",;]+$/g, '').replace(/^[`'"]+/, '');
  if (!existsSync(join(ROOT, subjectPath)) || !statSync(join(ROOT, subjectPath)).isFile()) {
    problems.push(`${file}\n    unique-kill names \`${subjectPath}\`, which is not a file in this repo. Give the repo-relative path of the product file it guards.`);
    continue;
  }
  if (IS_TEST_PATH.test(subjectPath)) {
    problems.push(`${file}\n    unique-kill names \`${subjectPath}\`, which is a test. Name the PRODUCT file whose break this test catches.`);
    continue;
  }
  if (description.trim().length < MIN_DESCRIPTION) {
    problems.push(`${file}\n    unique-kill description is ${description.trim().length} characters; say in at least ${MIN_DESCRIPTION} what break turns this file red.`);
    continue;
  }
  admitted += 1;
}

if (problems.length) {
  console.error(`check-test-admission: ${problems.length} problem(s)\n`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  console.error(`
Two ways to fix a new test file:
  1. Move its cases into the existing test file for the same subject. A new CASE needs no statement.
  2. Keep the file, and put this in its header comment:
       unique-kill: <repo-relative product file> — <the break in it that this file turns red and no existing test does>
     /grade-tests checks the sentence with a sabotage probe and deletes the file if it is not true.`);
  process.exit(1);
}

console.log(
  `check-test-admission: ok — ${files.length} test files: ${files.length - admitted} grandfathered, ${admitted} admitted by a unique-kill statement. ` +
    `List ${listed.length} lines (${stale.length} stale${stale.length ? '; run --prune' : ''}); shrink-only ${shrinkLeg}. Cap ${cap} (${cap - files.length} free).`,
);
