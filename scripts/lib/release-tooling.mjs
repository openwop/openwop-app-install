#!/usr/bin/env node
// The planner behind scripts/sync-release-tooling.sh (read that file's header for WHY).
//
//   closure --repo <dir> --rev <rev> --list <file>
//   refs    --path scripts/x.sh --exists <file> [--exists <file>…] [--list <file>]  < content
//   plan    --upstream <dir> --theirs <sha> --wl <dir> --tip <ref> --out <dir>
//
// `closure` walks every hard and guarded reference from the list's roots at <rev>
// and prints `file <path>`, `edge <from> <kind> <to>` and, for a reference into an
// excluded subsystem, `excluded <from> <kind> <to>`.
// `refs` prints `<kind> <path>` for ONE file's content on stdin.
// `plan` decides, for one white-label at <tip>, what the sync would write. It never
// touches the white-label's working tree: it writes the new file contents under
// <out>/files/, their paths and modes to <out>/files.tsv, and the human report to
// stdout. Exit 0 = planned (files.tsv may be empty: nothing to do), 3 = skip repo
// (the reason is the last report line), anything else = error.
//
// REFERENCES. A token that names a file (.sh .mjs .cjs .js .py .json .txt .tsv) and
// resolves to a path in the tree: relative to the repo root when it contains
// scripts/, else to the file's own directory, else to scripts/. Only paths under
// scripts/ count (product code outside it is the adopter's own). Full-line comments
// and trailing ` # …` / ` // …` comments are ignored. Per referenced path:
//   mention  every occurrence is in a message: an echo / printf / console.* / say /
//            die / warn line, or a quoted string with three or more spaces (a
//            sentence). Not a dependency; the closure does not follow it.
//   guarded  used, but tested for first (`[ -f …path ]`, -e, -x, -r,
//            `existsSync(…path`), so the caller survives the file being absent.
//   hard     used untested: deleting the file breaks the caller.
//   optional (refs/plan only) hard, but into an exclude the list marks `soft`.
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { isEntryModule } from './entry-module.mjs';

const TOKEN = /[A-Za-z0-9_.\/-]*[A-Za-z0-9_-]\.(?:sh|mjs|cjs|js|py|json|txt|tsv)\b/g;
const MESSAGE = /^\s*(?:echo|printf|say|die|warn|note|fail|info|log|err|console\.\w+|process\.stderr\.write)\b/;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const MANIFEST = 'scripts/release-tooling.paths';
const FULL_SYNC = '^sync: white-label bundle from openwop-app @';
const TRAILER = 'Release-Tooling-From';

// The token sits inside a quoted string that reads as a sentence (3+ spaces).
function inProse(line, at, len) {
  let l = at - 1;
  while (l >= 0 && line[l] !== '"' && line[l] !== "'") l--;
  if (l < 0) return false;
  const r = line.indexOf(line[l], at + len);
  if (r < 0) return false;
  return (line.slice(l + 1, r).match(/ /g) || []).length >= 3;
}

export function refsOf(self, content, exists) {
  const isJs = /\.(mjs|cjs|js)$/.test(self);
  const dir = path.posix.dirname(self);
  const strip = (line) => {
    if (/^\s*#/.test(line)) return '';
    if (isJs && /^\s*(?:\/\/|\*|\/\*)/.test(line)) return '';
    let out = line.replace(/(^|\s)#\s.*$/, '$1');
    if (isJs) out = out.replace(/(^|\s)\/\/\s.*$/, '$1');
    return out;
  };
  const resolve = (tok) => {
    const t = tok.replace(/^(?:\.\/)+/, '');
    const cands = [];
    const at = t.indexOf('scripts/');
    if (at >= 0) cands.push(t.slice(at));
    cands.push(path.posix.normalize(path.posix.join(dir, t)));
    cands.push(path.posix.normalize(path.posix.join('scripts', t)));
    for (const c of cands) if (c !== self && c.startsWith('scripts/') && exists.has(c)) return c;
    return null;
  };
  const used = new Map(); // path -> true once some occurrence is not a message
  for (const raw of content.split('\n')) {
    const line = strip(raw);
    if (!line) continue;
    for (const m of line.matchAll(TOKEN)) {
      const p = resolve(m[0]);
      if (!p) continue;
      const mention = MESSAGE.test(line) || inProse(line, m.index, m[0].length);
      used.set(p, used.get(p) || !mention);
    }
  }
  const out = [];
  for (const [p, isUsed] of used) {
    const base = esc(p.replace(/^scripts\//, ''));
    const guarded = new RegExp(`(?:-[fexrs]\\s+["']?[^\\s"']*${base}|existsSync\\([^)]*${base})`).test(content);
    out.push([!isUsed ? 'mention' : guarded ? 'guarded' : 'hard', p]);
  }
  return out;
}

// The list: one root per line, relative to scripts/; `!pattern [soft]` excludes
// (`*` matches any run of characters, `/` included; the first match wins; a root
// is never excluded); `#` starts a comment.
export function readList(text) {
  const roots = [], raw = [];
  for (const l of text.split('\n')) {
    const line = l.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    if (!line.startsWith('!')) { roots.push(line); continue; }
    const [pattern, flag] = line.slice(1).trim().split(/\s+/);
    raw.push({ pattern, soft: flag === 'soft', re: new RegExp(`^${pattern.split('*').map(esc).join('.*')}$`) });
  }
  const rootSet = new Set(roots.map((r) => `scripts/${r}`));
  const excludeOf = (p) => (rootSet.has(p) ? undefined : raw.find((e) => e.re.test(p.replace(/^scripts\//, ''))));
  return { roots, excludeOf };
}

const kindWithList = (k, p, excludeOf) => (k === 'hard' && excludeOf(p)?.soft ? 'optional' : k);

export function closure(show, exists, list) {
  const { roots, excludeOf } = list;
  const files = [], edges = [], excluded = [];
  const seen = new Set();
  const queue = roots.map((r) => `scripts/${r}`);
  for (const r of queue) if (!exists.has(r)) throw new Error(`root ${r} is not in the upstream tree`);
  while (queue.length) {
    const p = queue.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    files.push(p);
    for (const [k, r] of refsOf(p, show(p), exists)) {
      if (k === 'mention') continue;
      if (excludeOf(r)) { excluded.push([p, kindWithList(k, r, excludeOf), r]); continue; }
      edges.push([p, k, r]);
      queue.push(r);
    }
  }
  return { files, edges, excluded };
}

// ── git ──────────────────────────────────────────────────────────────────────
const gitIn = (dir) => (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
const tryShow = (git, rev, p) => { try { return git('show', `${rev}:${p}`); } catch { return null; } };
const lsTree = (git, rev) => new Set(git('ls-tree', '-r', '--name-only', rev).split('\n').filter(Boolean));
const modeOf = (git, rev, p) => (git('ls-tree', rev, '--', p).split(/\s/)[0] || '100644');

function mergeFile(ours, base, theirs) {
  const d = mkdtempSync(path.join(os.tmpdir(), 'rt-merge-'));
  try {
    for (const [n, c] of [['ours', ours], ['base', base], ['theirs', theirs]]) writeFileSync(path.join(d, n), c);
    const r = spawnSync('git', ['merge-file', '-p', '--quiet', path.join(d, 'ours'), path.join(d, 'base'), path.join(d, 'theirs')], { encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status === 0) return { ok: true, text: r.stdout };
    if (r.status > 0 && r.status < 128) return { ok: false, conflicts: r.status };
    throw new Error(`git merge-file failed: ${r.stderr}`);
  } finally { rmSync(d, { recursive: true, force: true }); }
}

export function readManifest(text) {
  const m = new Map();
  for (const l of (text || '').split('\n')) {
    if (!l.trim() || l.startsWith('#')) continue;
    const [p, sha] = l.split('\t');
    m.set(p.trim(), (sha || '').trim());
  }
  return m;
}
const writeManifest = (m) => [
  '# Managed by openwop-app scripts/sync-release-tooling.sh: the release tooling this',
  '# repo takes from upstream by three-way merge, and the openwop-app commit whose',
  '# version of each file it last took (the merge base for the next sync).',
  '# The boundary check treats every path here as upstream-managed. Do not edit.',
  ...[...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, s]) => `${p}\t${s}`),
  '',
].join('\n');

// ── boundary registration ────────────────────────────────────────────────────
// An adopter-owned boundary check (`<adopter>/scripts/check-boundar{y,ies}.mjs`)
// fails CI when a path differs from the pinned upstream commit unless registered.
// Registration is done ONCE: the check learns to read MANIFEST, so later syncs need
// no edit. Returns the patched text, or null when no known filter shape is found.
const HELPER = [
  "import { readFileSync as readReleaseToolingPaths } from 'node:fs';",
  '// openwop-app release tooling: paths scripts/sync-release-tooling.sh keeps in step with',
  '// upstream by three-way merge, listed in scripts/release-tooling.paths (see the upgrades doc).',
  "const RELEASE_TOOLING = new Set(['scripts/release-tooling.paths', ...(() => {",
  "  try { return readReleaseToolingPaths(new URL('../../scripts/release-tooling.paths', import.meta.url), 'utf8').split('\\n').map((l) => l.split('\\t')[0].trim()).filter((p) => p && !p.startsWith('#')); }",
  '  catch { return []; }',
  '})()]);',
  'const releaseTooling = (path) => RELEASE_TOOLING.has(path);',
];
export function registerBoundary(text) {
  if (text.includes('release-tooling.paths')) return text;
  let out = text, filters = 0;
  out = out.replace(/\.filter\(\(path\) => !allowed/g, () => { filters++; return '.filter((path) => !releaseTooling(path) && !allowed'; });
  out = out.replace(/for \(const file of files\) \{/g, () => { filters++; return 'for (const file of files) { if (releaseTooling(file)) continue;'; });
  if (!filters) return null;
  out = out.replace(/for \(const \[path, blob\] of CARRIED\) \{/g, 'for (const [path, blob] of CARRIED) { if (releaseTooling(path)) continue;');
  const lines = out.split('\n');
  let last = -1;
  lines.forEach((l, i) => { if (/^import .* from ['"][^'"]+['"];?\s*$/.test(l)) last = i; });
  lines.splice(last + 1, 0, ...HELPER);
  return lines.join('\n');
}
const UPGRADES_NOTE = (check) => [
  '',
  '## Release tooling (upstream-managed)',
  '',
  'The release and deploy tooling listed in `scripts/release-tooling.paths` is kept in',
  "step with openwop-app by its `scripts/sync-release-tooling.sh`: a three-way merge per",
  'file against the version this repo last took, one `chore(tooling): sync release',
  'tooling` PR per sync, and never a conflict marker (a conflicting file and the files',
  'that use it are left alone and named in the PR). A local edit to one of these files',
  'survives the merge; to stop taking a file, remove it from the list upstream.',
  `\`${check}\` treats every listed path as upstream-managed, so a tooling sync needs no`,
  'further registration here.',
  '',
].join('\n');

// ── plan ─────────────────────────────────────────────────────────────────────
function plan(opt) {
  const up = gitIn(opt.upstream), wl = gitIn(opt.wl);
  const theirs = opt.theirs, tip = opt.tip;
  const say = (s) => console.log(s);
  const skip = (s) => { say(`  SKIP: ${s}`); process.exit(3); };

  // 1. The merge base: the newest full-sync commit (M) or tooling-sync commit (T).
  const m = wl('log', '-1', '--format=%H%x09%s', `--grep=${FULL_SYNC}`, tip).trim();
  const t = wl('log', '-1', '--format=%H', `--grep=^${TRAILER}: `, tip).trim();
  if (!m && !t) skip(`no sync marker on ${tip} (no "sync: white-label bundle from openwop-app @ <sha>" commit and no ${TRAILER} trailer)`);
  const [mSha, mSubj = ''] = m.split('\t');
  const mUp = (mSubj.match(/@ ([0-9a-f]{7,40})/) || [])[1] || '';
  // The marker must be THIS repo's sync: a repo forked from another white-label
  // inherits that one's marker, which then names an upstream it never carried.
  if (mSha) {
    for (const d of wl('ls-tree', '--name-only', '-d', tip).split('\n').filter(Boolean)) {
      const pin = tryShow(wl, tip, `${d}/upstream.json`);
      if (!pin) continue;
      let j; try { j = JSON.parse(pin); } catch { continue; }
      const pins = [j.sourceCommit, j.sourceCommitFromDistributionMessage].filter((s) => typeof s === 'string' && s);
      const agree = (a, b) => a.startsWith(b) || b.startsWith(a);
      if (pins.length && !pins.some((p) => agree(p, mUp))) {
        skip(`the newest full-sync marker ${mSha.slice(0, 9)} names upstream ${mUp}, but ${d}/upstream.json pins ${pins.join(' / ')}: the marker is not this repo's own sync, so it is no merge base`);
      }
    }
  }
  const manifest = readManifest(tryShow(wl, tip, MANIFEST));
  const tNewer = t && (!mSha || spawnSync('git', ['-C', opt.wl, 'merge-base', '--is-ancestor', mSha, t]).status === 0);
  say(`  base: ${tNewer ? `tooling sync ${t.slice(0, 9)} (per file, from ${MANIFEST})` : `full sync ${mSha.slice(0, 9)} @ ${mUp}`}; upstream ${theirs.slice(0, 10)}`);

  // 2. The closure, read from upstream at <theirs> with the list at <theirs>.
  const upFiles = lsTree(up, theirs), wlFiles = lsTree(wl, tip);
  const listText = tryShow(up, theirs, 'scripts/release-tooling.list');
  if (listText === null) skip(`scripts/release-tooling.list is not in upstream ${theirs.slice(0, 10)}`);
  const list = readList(listText);
  const { files, edges } = closure((p) => up('show', `${theirs}:${p}`), upFiles, list);
  const users = new Map(); // to -> [from]
  for (const [from, , to] of edges) users.set(to, [...(users.get(to) || []), from]);

  // 3. Three-way merge per file.
  const st = new Map(); // path -> { status, text?, why? }
  for (const p of files) {
    const theirsText = up('show', `${theirs}:${p}`);
    const oursText = tryShow(wl, tip, p);
    if (oursText === null) { st.set(p, { status: 'added', text: theirsText }); continue; }
    if (oursText === theirsText) { st.set(p, { status: 'same' }); continue; }
    // Ours is byte-for-byte some earlier upstream version of this path (a carry
    // taken ahead of, or behind, the marker): no local edit to keep, so that
    // version IS the merge base and the result is theirs.
    const oursBlob = wl('rev-parse', `${tip}:${p}`).trim();
    const history = new Set(up('log', '--format=', '--raw', '--no-abbrev', '--no-renames', theirs, '--', p)
      .split('\n').flatMap((l) => l.split(/\s+/).slice(2, 4)));
    if (history.has(oursBlob)) { st.set(p, { status: 'merged', text: theirsText, why: 'was an older upstream version' }); continue; }
    const sha = tNewer ? manifest.get(p) : '';
    const baseText = (sha ? tryShow(up, sha, p) : tryShow(wl, mSha, p)) ?? '';
    const r = mergeFile(oursText, baseText, theirsText);
    if (!r.ok) st.set(p, { status: 'conflict', why: `${r.conflicts} conflicting hunk(s)` });
    else if (r.text === oursText) st.set(p, { status: 'same' });
    else st.set(p, { status: 'merged', text: r.text });
  }

  // 4. Hold a conflicting file's users (transitively) and any changed file whose
  //    hard references would not exist after the merge; repeat until stable,
  //    since holding an added file removes it from the result.
  const changed = (s) => s.status === 'added' || s.status === 'merged';
  const unionExists = new Set([...upFiles, ...wlFiles]);
  for (let moved = true; moved;) {
    moved = false;
    const held = [...st].filter(([, s]) => s.status === 'conflict' || s.status === 'refs' || s.status === 'depends');
    const queue = held.map(([p]) => p);
    while (queue.length) {
      const p = queue.shift();
      for (const u of users.get(p) || []) {
        const s = st.get(u);
        if (s && changed(s)) { st.set(u, { status: 'depends', why: `uses ${p}, which is held` }); queue.push(u); moved = true; }
      }
    }
    const result = new Set([...wlFiles, ...[...st].filter(([, s]) => s.status === 'added').map(([p]) => p)]);
    for (const [p, s] of st) {
      if (!changed(s)) continue;
      const missing = refsOf(p, s.text, unionExists)
        .map(([k, r]) => [kindWithList(k, r, list.excludeOf), r])
        .filter(([k, r]) => k === 'hard' && !result.has(r)).map(([, r]) => r);
      if (missing.length) { st.set(p, { status: 'refs', why: `needs ${missing.join(', ')}, absent after the merge` }); moved = true; }
    }
  }

  // 5. The report and the files to write.
  const group = (status) => [...st].filter(([, s]) => s.status === status);
  const show = (title, rows, withWhy) => {
    say(`  ${title} (${rows.length})${rows.length ? ':' : ''}`);
    for (const [p, s] of rows) say(`    ${p}${withWhy && s.why ? ` — ${s.why}` : ''}`);
  };
  show('added', group('added'));
  show('merged cleanly', group('merged'), true);
  say(`  already current (${group('same').length})`);
  show('CONFLICTING, left as is', group('conflict'), true);
  show('skipped, uses a held file', group('depends'), true);
  show('skipped for refs', group('refs'), true);

  const out = [];
  const put = (p, text, mode) => {
    mkdirSync(path.dirname(path.join(opt.out, 'files', p)), { recursive: true });
    writeFileSync(path.join(opt.out, 'files', p), text);
    out.push(`${p}\t${mode}`);
  };
  const toWrite = [...st].filter(([, s]) => changed(s));
  if (!toWrite.length) { say('  nothing to change'); writeFileSync(path.join(opt.out, 'files.tsv'), ''); return; }
  for (const [p, s] of toWrite) put(p, s.text, modeOf(up, theirs, p));
  for (const [p, s] of st) if (changed(s) || (s.status === 'same' && !manifest.has(p))) manifest.set(p, theirs);
  put(MANIFEST, writeManifest(manifest), '100644');

  // 6. Boundary registration (once per repo).
  const checks = [...wlFiles].filter((p) => /^[^/]+\/scripts\/check-boundar(y|ies)\.mjs$/.test(p));
  if (!checks.length) say('  boundary: no adopter boundary check');
  for (const c of checks) {
    const text = wl('show', `${tip}:${c}`);
    const patched = registerBoundary(text);
    if (patched === null) skip(`boundary check ${c} has no filter this tool knows how to register in; register ${MANIFEST} there by hand first`);
    if (patched === text) { say(`  boundary: ${c} already reads ${MANIFEST}`); continue; }
    put(c, patched, modeOf(wl, tip, c));
    const doc = `${c.split('/')[0]}/docs/upgrades.md`;
    const docText = tryShow(wl, tip, doc);
    if (docText !== null && !docText.includes('release-tooling.paths')) put(doc, docText.replace(/\n*$/, '\n') + UPGRADES_NOTE(c), modeOf(wl, tip, doc));
    say(`  boundary: registers ${MANIFEST} in ${c}${docText === null ? ` (no ${doc} to note it in)` : ` and ${doc}`}`);
  }
  writeFileSync(path.join(opt.out, 'files.tsv'), out.join('\n') + '\n');
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const opt = { exists: [] };
  for (let i = 0; i < args.length; i++) {
    const k = args[i].replace(/^--/, '');
    if (k === 'exists') opt.exists.push(args[++i]);
    else opt[k] = args[++i];
  }
  const list = opt.list ? readList(readFileSync(opt.list, 'utf8')) : { roots: [], excludeOf: () => undefined };
  if (cmd === 'refs') {
    const exists = new Set();
    for (const f of opt.exists) for (const l of readFileSync(f, 'utf8').split('\n')) if (l.trim()) exists.add(l.trim());
    for (const [k, p] of refsOf(opt.path, readFileSync(0, 'utf8'), exists)) console.log(`${kindWithList(k, p, list.excludeOf)} ${p}`);
    return;
  }
  if (cmd === 'closure') {
    const git = gitIn(opt.repo);
    const c = closure((p) => git('show', `${opt.rev}:${p}`), lsTree(git, opt.rev), list);
    for (const p of c.files) console.log(`file ${p}`);
    for (const e of c.edges) console.log(`edge ${e.join(' ')}`);
    for (const e of c.excluded) console.log(`excluded ${e.join(' ')}`);
    return;
  }
  if (cmd === 'plan') { mkdirSync(path.join(opt.out, 'files'), { recursive: true }); plan(opt); return; }
  console.error('usage: release-tooling.mjs closure|refs|plan …');
  process.exit(2);
}
if (isEntryModule(import.meta.url)) main();
