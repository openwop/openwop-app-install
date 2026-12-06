#!/usr/bin/env node
// ADR 1228 — the docs-only fast lane: which PRs qualify, and which tests a
// doc change can reach.
//
//   node scripts/lib/docs-lane.mjs qualify  --base <rev> --head <rev> [--root <dir>]
//   node scripts/lib/docs-lane.mjs affected --root <dir> --head <rev> --base <rev>
//                                           [--lanes backend,frontend] [--max N]
//
// QUALIFY. A change is docs-only iff EVERY path it touches is prose that no
// build consumes: a regular-file (100644) text `.md` under `docs/`, or the
// root `STATUS.md`, each ADDED or MODIFIED. Anything else disqualifies the
// whole change: a delete, rename, copy, mode/type change, a binary, a symlink,
// CLAUDE.md / AGENTS.md anywhere, a hidden path segment, any other extension,
// and an empty diff. It fails CLOSED: a git error is "does not qualify".
// Exit 0 = qualifies, 3 = does not (the JSON on stdout says why).
//
// AFFECTED. The test files a doc change can reach, per vitest lane, from the
// Tracegate ledger (ADR 0880). A file RUNS when any of these holds:
//   1. decide() at <head> (the PR merged onto main) cannot reuse its verdict:
//      it read or loaded a changed doc, its code changed since its footprint,
//      it has no footprint, … — every reason decide() knows;
//   2. any footprint the ledger KEPT for it (any age) read or loaded a changed
//      path or a directory above one (a superset of 1 for doc reads);
//   3. its footprint is OPAQUE (it spawned a child process the recorder cannot
//      see) and scripts/docs-lane-opaque.tsv does not clear it: no entry, an
//      entry recorded for a different version of the test file, an entry whose
//      `at` commit is not an ancestor of <head>, an entry whose `runs` (the
//      scripts and other files its children execute) changed between `at` and
//      <head>, a script path the test names that `runs` does not cover, or an
//      entry whose scope covers a changed path (scope `always`: a test that
//      reads git HISTORY, e.g. commit subjects, which any merge changes);
//   4. its lane is SUSPENDED by a recent Tracegate miss (entry bar not met for
//      a miss) — then the whole backend steward lane runs too.
// The footprint AGE limit (72 h) is lifted for this question only: it guards
// reusing a VERDICT across time (date bombs), and here no verdict is carried
// across time — main's own verdict is what a doc change is compared against,
// and the question is only whether the change is in the test's read set.
// More than --max files (DEFAULT_MAX, the one constant; docs-lane.sh passes
// --max only when OPENWOP_DOCSLANE_MAX overrides it), or any error: exit 3.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isEntryModule } from './entry-module.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OPAQUE_TSV = 'scripts/docs-lane-opaque.tsv';
export const DEFAULT_MAX = 60;
export const STEWARD_DIR = 'backend/typescript/test/steward/';

/** Is this repo-relative path one the docs lane may carry? (Content checks are separate.) */
export function isDocPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 400) return false;
  if (/[\0\n\r\t\\]/.test(p)) return false;
  const seg = p.split('/');
  if (seg.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.') || s.startsWith('-'))) return false;
  const base = seg[seg.length - 1];
  if (/^(claude|agents)\.md$/i.test(base)) return false;
  if (p === 'STATUS.md') return true;
  return seg.length >= 2 && seg[0] === 'docs' && /^[^/]+\.md$/.test(base) && base !== '.md';
}

const gitIn = (root) => (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });

/** Qualify the change base..head. Returns { ok, why, paths }. Never throws. */
export function qualify(root, base, head) {
  const git = gitIn(root);
  let ns, num;
  try {
    ns = git('diff', '-z', '--no-ext-diff', '--no-textconv', '--name-status', '-M', '-C', base, head);
    num = git('diff', '-z', '--no-ext-diff', '--no-textconv', '--numstat', '--no-renames', base, head);
  } catch (e) { return { ok: false, why: `git diff failed: ${String(e.stderr || e.message).trim().split('\n')[0]}`, paths: [] }; }
  const tok = ns.split('\0'); if (tok[tok.length - 1] === '') tok.pop();
  const paths = [];
  for (let i = 0; i < tok.length;) {
    const st = tok[i++];
    if (/^[RC]/.test(st)) return { ok: false, why: `${st[0] === 'R' ? 'rename' : 'copy'} ${tok[i]} -> ${tok[i + 1]}`, paths };
    const p = tok[i++];
    if (p === undefined) return { ok: false, why: 'unparseable diff', paths };
    if (st !== 'A' && st !== 'M') return { ok: false, why: `status ${st} on ${p} (only added or modified docs qualify)`, paths };
    if (!isDocPath(p)) return { ok: false, why: `not a docs-lane path: ${p}`, paths };
    paths.push({ st, path: p });
  }
  if (!paths.length) return { ok: false, why: 'empty change', paths };
  // Binary: numstat prints "-\t-\t<path>".
  for (const rec of num.split('\0')) {
    if (/^-\t-\t/.test(rec)) return { ok: false, why: `binary content in ${rec.slice(4) || 'a changed file'}`, paths };
  }
  // Mode: a regular, non-executable file. A symlink named x.md is not prose.
  for (const { path: p } of paths) {
    let ls; try { ls = git('ls-tree', '-z', head, '--', p); } catch { return { ok: false, why: `cannot read ${p} at head`, paths }; }
    const mode = ls.split(' ')[0];
    if (mode !== '100644') return { ok: false, why: `${p} has mode ${mode || 'unknown'} (only 100644 files qualify)`, paths };
  }
  return { ok: true, why: `${paths.length} doc path(s)`, paths };
}

/**
 * scripts/docs-lane-opaque.tsv → Map(test → {blob, at, runs[], scope[], reason}).
 * Columns: test, blob (the test file's blob when classified), at (the commit it
 * was classified at), runs (`-` or a comma list of repo paths, `dir/` prefixes
 * allowed, that the test's child processes execute), scope, reason.
 * Throws on a malformed row.
 */
export function readOpaque(text) {
  const out = new Map();
  for (const [n, line] of text.split('\n').entries()) {
    if (!line.trim() || line.startsWith('#') || line.startsWith('test\tblob\t')) continue;
    const cols = line.split('\t');
    const [test, blob, at, runs, scope, reason] = cols;
    if (cols.length !== 6 || !test || !/^[0-9a-f]{40}$/.test(blob ?? '') || !/^[0-9a-f]{40}$/.test(at ?? '') || !runs || !scope || !reason) throw new Error(`${OPAQUE_TSV}:${n + 1}: malformed row (want test, blob, at, runs, scope, reason)`);
    const rn = runs === '-' ? [] : runs.split(',').map((s) => s.trim());
    if (rn.some((r) => !r || r.startsWith('/') || r.split('/').includes('..'))) throw new Error(`${OPAQUE_TSV}:${n + 1}: runs must be - or repo-relative paths`);
    const sc = scope === 'none' ? [] : scope === 'always' ? ['always'] : scope.split(',').map((s) => s.trim());
    if (sc.some((s) => !(s === 'always' || s === 'STATUS.md' || /^docs\/([^/]+\/)*$/.test(s)))) throw new Error(`${OPAQUE_TSV}:${n + 1}: scope must be none, always, or docs/… prefixes and/or STATUS.md`);
    out.set(test, { blob, at, runs: rn, scope: sc, reason });
  }
  return out;
}

const SCRIPT_EXT = '(?:sh|mjs|cjs|js|ts)';
/**
 * The script paths a test's text names (`scripts/x.mjs`, `deploy/gcp/up.sh`, or
 * `join(ROOT, 'scripts', 'x.sh')`), as written. A row whose `runs` misses one of
 * them is incomplete, so it is voided. A name that resolves nowhere is dropped
 * by the caller (nothing can execute it).
 */
export function namedScripts(text) {
  const out = new Set();
  for (const m of text.matchAll(new RegExp(`(?<![\\w.-])((?:(?:\\.\\.?|[\\w-]+)/)*(?:scripts|deploy)/[\\w./-]+\\.${SCRIPT_EXT})(?![\\w])`, 'g'))) out.add(m[1].replace(/^(?:\.\.?\/)+/, ''));
  for (const m of text.matchAll(new RegExp(`'(scripts|deploy)'((?:\\s*,\\s*'[^']+')+)`, 'g'))) {
    const segs = [m[1], ...[...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1])];
    if (new RegExp(`\\.${SCRIPT_EXT}$`).test(segs[segs.length - 1])) out.add(segs.join('/'));
  }
  return [...out];
}
const covers = (runs, p) => runs.some((r) => r === p || (r.endsWith('/') && p.startsWith(r)));

/** A script path the test names (and that exists at <head>) which the row's runs do not cover, or null. */
export function unlistedScript(root, head, testFile, row, testText) {
  const git = gitIn(root);
  const exists = (p) => { try { git('cat-file', '-e', `${head}:${p}`); return true; } catch { return false; } };
  const pkg = testFile.startsWith('frontend/react/') ? 'frontend/react/' : testFile.startsWith('backend/typescript/') ? 'backend/typescript/' : '';
  for (const n of namedScripts(testText)) {
    const cands = [n, ...(pkg ? [pkg + n] : [])].filter(exists);
    if (cands.length && !cands.some((c) => covers(row.runs, c))) return cands[0];
  }
  return null;
}

/**
 * Why an opaque row no longer holds at <head>, or null when it does. Fail-closed:
 * every git error voids the row.
 */
export function rowVoid(root, head, testFile, row, testText) {
  const git = gitIn(root);
  try { execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', row.at, head], { stdio: 'ignore' }); }
  catch { return `classified at ${row.at.slice(0, 12)}, which is not an ancestor of the tree under test`; }
  const u = unlistedScript(root, head, testFile, row, testText);
  if (u) return `names ${u}, which its runs column does not list`;
  if (row.runs.length) {
    let changed;
    try { changed = git('diff', '--name-only', '--no-renames', row.at, head, '--', ...row.runs).split('\n').filter(Boolean); }
    catch (e) { return `cannot diff its runs since ${row.at.slice(0, 12)}: ${e.message}`; }
    if (changed.length) return `a script its children run changed since ${row.at.slice(0, 12)}: ${changed[0]}${changed.length > 1 ? ` (+${changed.length - 1})` : ''}`;
  }
  return null;
}
export const scopeHits = (scope, paths) => scope.includes('always') || paths.some((p) => scope.some((s) => p === s || (s.endsWith('/') && p.startsWith(s))));
const touches = (inputs, paths) => paths.some((p) => [...inputs].some((r) => r === p || p.startsWith(r.endsWith('/') ? r : r + '/') || r === '.' || r === ''));

/** The tests a doc change base..head can reach. Returns { ok, why, run, reasons, suspended }. */
export async function affected({ root, head, base, lanes = ['backend', 'frontend'], max = DEFAULT_MAX }) {
  const q = qualify(root, base, head);
  if (!q.ok) return { ok: false, why: `does not qualify: ${q.why}` };
  const paths = q.paths.map((x) => x.path);
  // Set BEFORE tracegate.mjs loads: it reads both at import time.
  process.env.OPENWOP_TRACEGATE_ROOT = root;
  process.env.OPENWOP_TRACEGATE_MAX_AGE_HOURS = String(10 * 365 * 24);
  const tgPath = process.env.OPENWOP_DOCSLANE_TRACEGATE || path.join(HERE, '..', 'tracegate.mjs');
  const tg = await import(pathToFileURL(tgPath).href);
  let opaque;
  // From the tree under test, never the working tree: a docs change cannot edit it.
  try { opaque = readOpaque(gitIn(root)('show', `${head}:${OPAQUE_TSV}`)); } catch (e) { return { ok: false, why: `opaque classification unreadable: ${e.message}` }; }
  const git = gitIn(root);
  const blobAt = (f) => { try { return git('rev-parse', `${head}:${f}`).trim(); } catch { return null; } };
  const run = {}; const reasons = {}; const suspended = [];
  for (const laneName of lanes) {
    const ln = tg.LANES[laneName];
    if (!ln) return { ok: false, why: `unknown lane ${laneName}` };
    let files;
    try { files = tg.allTestFiles({ ...ln, name: laneName }); } catch (e) { return { ok: false, why: `cannot list ${laneName} test files: ${e.message}` }; }
    const lock = tg.lockHash(ln);
    const bar = tg.entryBar(laneName);
    const sel = new Map();
    for (const f of files) {
      let d;
      try { d = tg.decide(f, head, process.version, lock, laneName, { allowSubprocess: true }); } catch (e) { d = { run: true, reason: `predictor error: ${e.message}` }; }
      if (d.run) { sel.set(f, `cannot reuse: ${d.reason}`); continue; }
      let inputs; try { inputs = tg.footprintInputs(f, laneName); } catch { inputs = null; }
      if (!inputs) { sel.set(f, 'footprint inputs unreadable'); continue; }
      if (touches(inputs, paths)) { sel.set(f, 'a kept footprint read a changed doc'); continue; }
      if (d.subprocess) {
        const c = opaque.get(f);
        if (!c) { sel.set(f, 'opaque subprocess, not classified in ' + OPAQUE_TSV); continue; }
        if (c.blob !== blobAt(f)) { sel.set(f, 'opaque subprocess, classification is for another version of the test'); continue; }
        let text; try { text = git('show', `${head}:${f}`); } catch { text = null; }
        const v = text === null ? 'the test file is unreadable at the tree under test' : rowVoid(root, head, f, c, text);
        if (v) { sel.set(f, `opaque subprocess, classification void: ${v}`); continue; }
        if (scopeHits(c.scope, paths)) { sel.set(f, `opaque subprocess reads ${c.scope.join(',')}`); continue; }
      }
    }
    if (bar.recentMiss) {
      suspended.push(laneName);
      if (laneName === 'backend') for (const f of files) if (f.startsWith(STEWARD_DIR) && !sel.has(f)) sel.set(f, 'lane suspended by a recent Tracegate miss: steward lane runs');
    }
    run[laneName] = [...sel.keys()].sort();
    for (const [f, r] of sel) reasons[f] = r;
  }
  const n = Object.values(run).reduce((a, l) => a + l.length, 0);
  if (n > max) return { ok: false, why: `${n} test files would run (more than ${max}); this is the train's work`, run, reasons, suspended, paths };
  return { ok: true, why: `${n} test file(s) to run`, run, reasons, suspended, paths, count: n };
}

function args() {
  const a = process.argv.slice(3); const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1] === undefined || a[i + 1].startsWith('--') ? true : a[++i];
  return o;
}

if (isEntryModule(import.meta.url)) {
  const cmd = process.argv[2]; const o = args();
  const root = path.resolve(o.root || process.cwd());
  try {
    if (cmd === 'qualify') {
      if (!o.base || !o.head) throw new Error('qualify needs --base and --head');
      const r = qualify(root, o.base, o.head);
      console.log(JSON.stringify(r));
      process.exit(r.ok ? 0 : 3);
    } else if (cmd === 'affected') {
      if (!o.base || !o.head) throw new Error('affected needs --base and --head');
      const r = await affected({ root, head: o.head, base: o.base, lanes: (o.lanes || 'backend,frontend').split(','), max: o.max === undefined ? DEFAULT_MAX : Number(o.max) });
      console.log(JSON.stringify(r));
      process.exit(r.ok ? 0 : 3);
    } else {
      console.error('usage: docs-lane.mjs qualify|affected …'); process.exit(2);
    }
  } catch (e) {
    console.log(JSON.stringify({ ok: false, why: `error: ${e.message}` }));
    process.exit(3);
  }
}
