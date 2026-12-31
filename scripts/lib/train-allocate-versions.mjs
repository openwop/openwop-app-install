#!/usr/bin/env node
// The merge train allocates openwop-app's own pack versions (ADR 1199; this repo's
// hook, ADR 1252 D3). scripts/merge-train.sh runs this (through
// scripts/train-allocate-versions.sh) after each car merges into the train. Each pack
// the car changed whose version the car did not move past the train so far gets the
// next free version, and what follows from a version is rewritten. The train commits
// that and gates it, so what lands is what was gated.
//
// WHY. MEASURED 2026-12-18, the 35-PR Campaign Studio batch: #6904 and #6905 both took
// feature.creative-briefs.nodes to 1.5.0, and #6908 and #6915 both took
// feature.experiments.nodes to 1.4.1. Each PR was right alone; together each pack's
// content changed again at a version a sibling had already claimed, and the gate
// failed on it (check-pack-version-bump). The fix was by hand: bump again, re-pin,
// regenerate the steward manifest, re-gate. CasaVoga has had this hook since ADR
// 1199 (casavoga/scripts/train-allocate-versions.mjs); this is its port, scaled to
// what a version drives here.
//
//   node scripts/lib/train-allocate-versions.mjs scope
//       the packs check-pack-version-bump.mjs may leave un-bumped on a PR branch: NONE here.
//       Unlike CasaVoga, not every landing in this repo goes through the train (hand-made
//       batch branches, smash merges), so an author still bumps every pack they change.
//       The train only re-allocates when two siblings claimed the same version.
//   node scripts/lib/train-allocate-versions.mjs allocate <before> <car-head> <base>
//       in the train worktree, with the car merged at HEAD: allocate and regenerate.
//   node scripts/lib/train-allocate-versions.mjs resolve <before> <car-head> <base>
//       the car's merge conflicted: resolve the conflicts that are only DERIVED (the
//       steward manifest, and hunks that differ only in a pack version), keep both
//       entries where two cars only ADDED to CHANGELOG.md at one place, settle the
//       import-closure allowlist (settle-import-allowlist.mjs), and refuse anything else.
//   node scripts/lib/train-allocate-versions.mjs settle-imports [<main ref>=origin/main]
//       by hand, during a merge of main: settle that allowlist the same way, nothing else.
//
// In scope: the app's own packs, packs/feature.* and packs/vendor.openwop-app.*.
// Upstream packs (core.openwop.*, vendor.myndhyve.*, community.*) keep the versions
// they were synced at, and example chain packs keep their registry versions.
//
// What follows from a pack version, and is rewritten: pack.json's version line; the
// `$id` of each schema in the pack (check-pack-schema-ids.mjs); the pin in
// backend/typescript/src/features/packPins.ts; then packs/.steward-manifest.json
// (gen-steward-manifest.mjs). Node typeIds carry their own versions and are untouched.
//
// The version allocated: the version in the train before the car, raised by the
// level of the author's own bump when they made one, else by a patch.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEntryModule } from './entry-module.mjs';
import { IMPORT_ALLOWLIST, mainSideOf, settleImportAllowlist } from './settle-import-allowlist.mjs';

export const SCOPE = ['packs/feature.', 'packs/vendor.openwop-app.'];
const PINS = 'backend/typescript/src/features/packPins.ts';
const STEWARD_MANIFEST = 'packs/.steward-manifest.json';
const STRICT_ENV = { ...process.env, OPENWOP_TRAIN_GATE: '1' };

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
function parts(v) {
  const m = SEMVER.exec(String(v));
  if (!m) throw new Error(`not a major.minor.patch version: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}
/** -1, 0 or 1. */
export function compare(a, b) {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}
/** The level of the first component in which `to` is above `from`, or null when it is not above. */
export function levelOf(from, to) {
  if (compare(to, from) <= 0) return null;
  const x = parts(from);
  const y = parts(to);
  return x[0] !== y[0] ? 'major' : x[1] !== y[1] ? 'minor' : 'patch';
}
export function bump(version, level) {
  const [a, b, c] = parts(version);
  if (level === 'major') return `${a + 1}.0.0`;
  if (level === 'minor') return `${a}.${b + 1}.0`;
  if (level === 'patch') return `${a}.${b}.${c + 1}`;
  throw new Error(`not a bump level: ${level}`);
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A file's text as the content rule compares it: pack.json without `version`, a schema `$id` without its version. */
export function normalise(path, text, name) {
  if (text === null) return null;
  if (path.endsWith('/pack.json')) {
    try {
      const { version: _version, ...rest } = JSON.parse(text);
      return JSON.stringify(rest);
    } catch { return text; }
  }
  return name ? text.replace(new RegExp(`packs\\.openwop\\.dev/${escape(name)}/\\d+\\.\\d+\\.\\d+/`, 'g'), `packs.openwop.dev/${name}/*/`) : text;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

/** A view of the tree at a commit, or of the working tree when `ref` is null. */
export function treeAt(cwd, ref) {
  return {
    ref,
    read(path) {
      if (ref === null) return existsSync(join(cwd, path)) ? readFileSync(join(cwd, path), 'utf8') : null;
      try { return git(cwd, ['show', `${ref}:${path}`]); } catch { return null; }
    },
    packDirs() {
      const files = ref === null
        ? git(cwd, ['ls-files', '-co', '--exclude-standard', '--', 'packs'])
        : git(cwd, ['ls-tree', '-r', '--name-only', ref, '--', 'packs']);
      return files.split('\n')
        .filter((f) => /^packs\/[^/]+\/pack\.json$/.test(f) && SCOPE.some((p) => f.startsWith(p)))
        .map((f) => f.slice(0, -'/pack.json'.length));
    },
  };
}

export function packOf(tree, dir) {
  const text = tree.read(`${dir}/pack.json`);
  if (text === null) return null;
  const pack = JSON.parse(text);
  return { name: pack.name, version: pack.version, pack };
}

/** Whether a pack's content differs between two trees (see `normalise`). */
export function contentChanged(cwd, a, b, dir) {
  const range = b.ref === null ? [a.ref] : [a.ref, b.ref];
  const files = git(cwd, ['diff', '--no-renames', '--name-only', ...range, '--', dir]).split('\n').filter(Boolean);
  const name = packOf(b, dir)?.name ?? packOf(a, dir)?.name;
  return files.some((f) => normalise(f, a.read(f), name) !== normalise(f, b.read(f), name));
}

/** pack.json's version, rewritten as text so the file keeps its formatting. */
export function setVersionText(text, from, to) {
  const pattern = new RegExp(`("version"\\s*:\\s*")${escape(from)}(")`);
  if (!pattern.test(text)) throw new Error(`pack.json has no "version": "${from}"`);
  return text.replace(pattern, `$1${to}$2`);
}

function run(cwd, script, args = []) {
  try {
    return execFileSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', env: STRICT_ENV, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw new Error(`${script} ${args.join(' ')} failed:\n${String(err.stdout ?? '')}${String(err.stderr ?? '')}`.trim());
  }
}

/** Allocate for one car. `cwd` is the train worktree with the car merged at HEAD. Returns the lines to print. */
export function allocate(cwd, before, carHead, base) {
  const prev = treeAt(cwd, before);
  const merged = treeAt(cwd, 'HEAD');
  const work = treeAt(cwd, null);
  const mergeBase = git(cwd, ['merge-base', carHead, base]).trim();
  const authored = treeAt(cwd, carHead);
  const authoredFrom = treeAt(cwd, mergeBase);
  const prevDirs = new Set(prev.packDirs());
  const lines = [];
  const allocated = [];

  let touched = false;
  for (const dir of merged.packDirs()) {
    if (!prevDirs.has(dir)) { touched ||= true; continue; } // a new pack keeps its author's version
    if (!contentChanged(cwd, prev, merged, dir)) continue;
    touched = true;
    const was = packOf(prev, dir);
    const now = packOf(merged, dir);
    if (!was || !now || compare(now.version, was.version) > 0) continue;
    const a = packOf(authoredFrom, dir);
    const b = packOf(authored, dir);
    const level = (a && b ? levelOf(a.version, b.version) : null) ?? 'patch';
    const next = bump(was.version, level);
    const file = join(cwd, dir, 'pack.json');
    writeFileSync(file, setVersionText(readFileSync(file, 'utf8'), now.version, next));
    allocated.push({ dir, name: now.name, from: now.version, to: next });
    lines.push(`${now.name}: ${now.version} -> ${next} (${level}; the train before this car had ${was.version})`);
  }
  // A car that changed none of the app's packs needs nothing. One that did is
  // regenerated and checked even when its versions were already above the train:
  // a merge `resolve` settled took the train's side of a derived file.
  if (!touched) return lines;

  for (const { dir, name, to } of allocated) {
    const id = new RegExp(`packs\\.openwop\\.dev/${escape(name)}/\\d+\\.\\d+\\.\\d+/`, 'g');
    for (const f of git(cwd, ['ls-files', '--', dir]).split('\n').filter((p) => p.endsWith('.json') && !p.endsWith('/pack.json'))) {
      const text = readFileSync(join(cwd, f), 'utf8');
      const next = text.replace(id, `packs.openwop.dev/${name}/${to}/`);
      if (next !== text) writeFileSync(join(cwd, f), next);
    }
    const pinsFile = join(cwd, PINS);
    if (existsSync(pinsFile)) {
      const text = readFileSync(pinsFile, 'utf8');
      const pin = new RegExp(`'${escape(name)}': '\\d+\\.\\d+\\.\\d+'`, 'g');
      const hits = (text.match(pin) ?? []).length;
      if (hits === 1) writeFileSync(pinsFile, text.replace(pin, `'${name}': '${to}'`));
      else if (hits > 1) throw new Error(`${PINS}: ${name} is pinned ${hits} times; expected once`);
    }
  }
  if (existsSync(join(cwd, 'scripts/gen-steward-manifest.mjs'))) run(cwd, 'scripts/gen-steward-manifest.mjs');

  // The rule itself against the train before the car, then the repo's own checks.
  const problems = [];
  for (const dir of work.packDirs()) {
    if (!prevDirs.has(dir) || !contentChanged(cwd, prev, work, dir)) continue;
    const was = packOf(prev, dir);
    const now = packOf(work, dir);
    if (compare(now.version, was.version) <= 0) problems.push(`${now.name}: content changed, version ${now.version} is not above the train's ${was.version}`);
  }
  if (problems.length) throw new Error(`the allocation left packs unallocated:\n${problems.join('\n')}`);
  if (existsSync(join(cwd, 'scripts/check-pack-schema-ids.mjs'))) run(cwd, 'scripts/check-pack-schema-ids.mjs');
  if (existsSync(join(cwd, 'scripts/gen-steward-manifest.mjs'))) run(cwd, 'scripts/gen-steward-manifest.mjs', ['--check']);
  return lines;
}

// ── resolve: conflicts in derived files ────────────────────────────────────
const REGENERATED = [STEWARD_MANIFEST];
const CHANGELOG = 'CHANGELOG.md';
const SEMVER_IN = /\d+\.\d+\.\d+/g;
/** A line that only carries a pack version: a version line, a schema `$id`, or a pin. */
const VERSION_LINE = [
  /^\s*"version": "\d+\.\d+\.\d+",?\s*$/,
  /packs\.openwop\.dev\/[^/"]+\/\d+\.\d+\.\d+\//,
  /^\s*'(feature|vendor\.openwop-app)\.[^']+': '\d+\.\d+\.\d+',?\s*$/,
];
const versionOnly = (lines) => lines.length > 0 && lines.every((l) => VERSION_LINE.some((re) => re.test(l)));
const unversioned = (lines) => lines.map((l) => l.replace(SEMVER_IN, '*')).join('\n');

/** The text with every conflict hunk resolved to OURS (the train so far), or null when a hunk differs in more than pack versions. */
export function resolveVersionHunks(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('<<<<<<< ')) { out.push(lines[i]); continue; }
    const ours = [];
    const theirs = [];
    let side = ours;
    for (i += 1; i < lines.length && !lines[i].startsWith('>>>>>>> '); i += 1) {
      if (lines[i].startsWith('||||||| ')) side = null;
      else if (lines[i] === '=======') side = theirs;
      else if (side) side.push(lines[i]);
    }
    if (i >= lines.length) return null;
    if (!versionOnly(ours) || !versionOnly(theirs) || unversioned(ours) !== unversioned(theirs)) return null;
    out.push(...ours);
  }
  return out.join('\n');
}

const opensEntry = (l) => l.startsWith('- ');
const entryKeys = (l) => [l.trim(), /^- \*\*(.+?)\*\*/.exec(l)?.[1].trim()].filter(Boolean);
const firstText = (ls) => ls.find((l) => l.trim() !== '');

/**
 * The text with every conflict hunk resolved to both sides, the train's first, or null
 * when a hunk is more than two insertions at one place. `text` must carry the diff3
 * base section: without it an edit and an insertion look alike, so a hunk that has
 * none, or whose base is not empty (one side changed or removed a line), is refused.
 * An empty base alone does not prove two ENTRIES: one side may have continued the entry
 * above, or both may have inserted inside one. So each side must open with an entry
 * (`- ` at column 0), and what follows the hunk must open an entry or a heading, or end the file.
 */
export function resolveAddedEntries(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('<<<<<<< ')) { out.push(lines[i]); continue; }
    const ours = [];
    const base = [];
    const theirs = [];
    let hasBase = false;
    let side = ours;
    for (i += 1; i < lines.length && !lines[i].startsWith('>>>>>>> '); i += 1) {
      if (side === ours && lines[i].startsWith('||||||| ')) { hasBase = true; side = base; }
      else if (side !== theirs && lines[i] === '=======') side = theirs;
      else side.push(lines[i]);
    }
    if (i >= lines.length || !hasBase || base.length > 0) return null;
    // A heading inside a hunk means the sides may belong to different sections or releases.
    if ([...ours, ...theirs].some((l) => l.startsWith('#'))) return null;
    if (![ours, theirs].every((side) => opensEntry(firstText(side) ?? ''))) return null;
    const next = firstText(lines.slice(i + 1));
    if (next !== undefined && !opensEntry(next) && !next.startsWith('#')) return null;
    // The same entry on both sides (one PR carries the other's), or one title in two wordings.
    const keys = new Set(ours.flatMap(entryKeys));
    if (theirs.flatMap(entryKeys).some((k) => keys.has(k))) return null;
    out.push(...ours, ...theirs);
  }
  return out.join('\n');
}

/** `path`'s merge in progress, with diff3 markers whatever merge.conflictStyle says; null when a side is missing. */
function conflictText(cwd, path) {
  try { git(cwd, ['checkout', '--conflict=diff3', '--', path]); } catch { return null; }
  return existsSync(join(cwd, path)) ? readFileSync(join(cwd, path), 'utf8') : null;
}

/** Resolve the conflicts the train may settle in the merge in progress in `cwd`. Throws on any other. */
export function resolve(cwd) {
  const lines = [];
  const refused = [];
  const conflicts = git(cwd, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
  for (const path of conflicts.filter((p) => p !== IMPORT_ALLOWLIST)) {
    if (REGENERATED.includes(path)) {
      git(cwd, ['checkout', '--ours', '--', path]);
      lines.push(`${path}: the train's side, regenerated by the allocation`);
    } else if (path === CHANGELOG) {
      const text = conflictText(cwd, path);
      const next = text === null ? null : resolveAddedEntries(text);
      if (next === null) { refused.push(`${path}: a conflict in more than added entries`); continue; }
      writeFileSync(join(cwd, path), next);
      lines.push(`${path}: both cars' added entries, the train's first`);
    } else {
      const next = existsSync(join(cwd, path)) ? resolveVersionHunks(readFileSync(join(cwd, path), 'utf8')) : null;
      if (next === null) { refused.push(`${path}: a conflict in more than pack versions`); continue; }
      writeFileSync(join(cwd, path), next);
      lines.push(`${path}: version lines, the train's side (the allocation moves them on)`);
    }
    git(cwd, ['add', '--', path]);
  }
  // Last: it measures the merged tree, so every other file must be settled.
  if (conflicts.includes(IMPORT_ALLOWLIST)) {
    try {
      if (refused.length) throw new Error('not measured while another file is in conflict');
      lines.push(settleImportAllowlist(cwd, 'ours'));
    } catch (err) { refused.push(`${IMPORT_ALLOWLIST}: ${err.message}`); }
  }
  if (refused.length) throw new Error(`conflicts that are the author's to resolve:\n${refused.join('\n')}`);
  return lines;
}

if (isEntryModule(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  const cwd = process.cwd();
  try {
    if (mode === 'scope') {
      // Nothing is relaxed: authors still bump (see the header). SCOPE is what `allocate` covers.
    } else if (mode === 'allocate' && args.length === 3) {
      if (git(cwd, ['status', '--porcelain', '--untracked-files=no']).trim()) throw new Error('the train worktree has changes before allocation');
      const lines = allocate(cwd, ...args);
      if (lines.length) console.log(lines.join('\n'));
    } else if (mode === 'resolve' && args.length === 3) {
      const lines = resolve(cwd);
      if (lines.length) console.log(lines.join('\n'));
    } else if (mode === 'settle-imports' && args.length <= 1) {
      const conflicts = git(cwd, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
      if (!conflicts.includes(IMPORT_ALLOWLIST)) throw new Error(`${IMPORT_ALLOWLIST} is not in conflict here`);
      const others = conflicts.filter((p) => p !== IMPORT_ALLOWLIST && p !== CHANGELOG);
      if (others.length) throw new Error(`the merged tree is measured, so settle these first:\n${others.join('\n')}`);
      console.log(settleImportAllowlist(cwd, mainSideOf(cwd, args[0] ?? 'origin/main')));
    } else {
      console.error('Usage: node scripts/lib/train-allocate-versions.mjs scope | allocate <before> <car-head> <base> | resolve <before> <car-head> <base> | settle-imports [<main ref>]');
      process.exit(2);
    }
  } catch (err) {
    console.error(`train-allocate-versions: ${err.message}`);
    process.exit(1);
  }
}
