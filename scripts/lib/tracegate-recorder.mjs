// ADR 0880 — Tracegate recorder, shared by every vitest lane (backend, frontend).
//
// A lane's setup file calls `installRecorder({ afterAll, expect, repoRoot, laneDir })`
// when `OPENWOP_TRACEGATE_RECORD=<dir>` is set. For each test file it writes one
// raw footprint to `<dir>/raw/`:
//   exec   — per module, the source lines where an EXECUTED function starts;
//   loaded — every repo module the file evaluated;
//   reads  — every repo file the worker read or listed (symlinks resolved).
// `scripts/tracegate.mjs ingest` turns these into ledger entries after the run.
//
// It never changes what a test sees: no mocks, no return values, no timing it
// can avoid. Plain JS with node builtins only, so it loads in any lane.
//
// HOW COVERAGE IS MAPPED WITHOUT A DEBUGGER. V8 reports function offsets into the
// script it compiled. Vitest compiles each module with
//     vm.runInThisContext(`'use strict';async (<args>)=>{{<code>\n}}`, { filename })
// through its DEFAULT `vm` import, so a property patch on `vm.runInThisContext`
// sees that exact text at call time. The recorder keeps the text's line table and
// the inline source map of <code>, and maps each executed function's offset back
// to a source line (the wrapper shifts line 0 only, exactly as vitest's own
// `columnOffset` says). The first version used `Debugger.enable` +
// `getScriptSource` instead; MEASURED on 39 files that cost +90% wall time
// (ADR 0880 §Overhead). A capture through the transform cache's `readFileSync`
// was tried next and saw NOTHING: vitest's bundle binds `readFileSync` before any
// setup file runs, so patching it is invisible there.
//
// Nothing is assumed: a module with no captured text or no source map is
// reported as `unmapped`, and the predictor treats any change to an unmapped
// module the test loaded as "run". A vitest upgrade that moves this seam degrades
// to SAFE, and the shadow report prints the unmapped share so it is noticed.
import { Session } from 'node:inspector/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import vm from 'node:vm';
import childProcess from 'node:child_process';

/**
 * The package directory a repo-relative path under node_modules belongs to, as a
 * lockfile path with its lockfile directory in front ('a/node_modules/@s/b/lib/x.js'
 * → 'a/node_modules/@s/b'), or null when it does not name one (node_modules itself,
 * '.bin', '.vite', a bare scope directory, a package's own nested 'node_modules').
 *
 * A trailing 'node_modules' INSIDE a package's subdirectory ('…/b/lib/node_modules')
 * is Node's resolution probing from a file of b (better-sqlite3/lib requiring
 * 'bindings'). Whether it exists is decided by b's installed files, which b's
 * lockfile entry covers, so it maps to b. MEASURED 2026-12-19: this one probe made
 * 15,301 backend footprints keyless. The package's OWN 'b/node_modules' still maps
 * to nothing: what it holds is other packages' entries, not b's.
 * (ADR 1237 P3b. Moved here from tracegate-pkgkey.mjs, which re-exports it.)
 */
export function packageDirOf(rel) {
  const parts = rel.split('/');
  let end = -1;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== 'node_modules') continue;
    const a = parts[i + 1];
    if (a === undefined && end >= 0 && i > end + 1) return parts.slice(0, end + 1).join('/');
    if (!a || a.startsWith('.')) return null;
    if (a.startsWith('@')) {
      const b = parts[i + 2];
      if (a.length < 2 || !b || b.startsWith('.')) return null;
      end = i + 2; i += 2;
    } else { end = i + 1; i += 1; }
  }
  return end < 0 ? null : parts.slice(0, end + 1).join('/');
}

const WRAP_HEAD = "'use strict';async (";
// ADR 1237 P3b: a copy READS its source (the first argument), so cp/copyFile count.
// glob is wrapped apart (globWrap): its first argument is a pattern, not a path.
const FS_SYNC = ['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'openSync', 'accessSync', 'opendirSync', 'createReadStream', 'cpSync', 'copyFileSync'];
const FS_CB = ['readFile', 'readdir', 'stat', 'lstat', 'access', 'open', 'opendir', 'cp', 'copyFile'];
const FSP = ['readFile', 'readdir', 'stat', 'lstat', 'access', 'open', 'opendir', 'cp', 'copyFile'];
const GLOBS = [['fs', 'globSync'], ['fs', 'glob'], ['fsp', 'glob']];

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64I = new Int8Array(128).fill(-1); for (let i = 0; i < 64; i++) B64I[B64.charCodeAt(i)] = i;

/** Decode one generated line of a v3 `mappings` string into [genCol, srcIdx, srcLine][] (absolute). */
function decodeLine(seg, state) {
  const out = [];
  let col = 0;
  for (const s of seg.split(',')) {
    if (!s) continue;
    const vals = []; let v = 0, shift = 0;
    for (let i = 0; i < s.length; i++) {
      const d = B64I[s.charCodeAt(i)];
      v += (d & 31) << shift;
      if (d & 32) { shift += 5; continue; }
      vals.push(v & 1 ? -(v >>> 1) : v >>> 1); v = 0; shift = 0;
    }
    col += vals[0];
    if (vals.length >= 4) { state.src += vals[1]; state.line += vals[2]; out.push([col, state.src, state.line]); }
  }
  return out;
}

export class ModuleMap {
  /** `raw`: the code IS the source file (a module Node loaded natively): line = line. */
  constructor(code, { raw = false } = {}) {
    this.len = code.length;
    this.raw = raw;
    // vitest's wrapper is prepended to line 0; the source map describes <code>.
    this.prefix = code.startsWith(WRAP_HEAD) ? code.indexOf(')=>{{') + 5 : 0;
    const ls = [0];
    for (let i = code.indexOf('\n'); i !== -1; i = code.indexOf('\n', i + 1)) ls.push(i + 1);
    this.lineStarts = Uint32Array.from(ls);
    this.lines = null; // decoded lazily: index → [genCol, srcIdx, srcLine][]
    const at = code.lastIndexOf('//# sourceMappingURL=data:application/json');
    const m = at >= 0 ? /^\/\/# sourceMappingURL=data:application\/json[^,]*,([A-Za-z0-9+/=]+)/.exec(code.slice(at)) : null;
    let map = null;
    if (m) { try { map = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')); } catch { map = null; } }
    this.mappings = raw ? null : map?.mappings?.split(';') ?? null;
  }
  get mapped() { return this.raw || !!this.mappings; }
  /** Original 1-based source line for a 0-based offset into the code, or null. */
  originalLine(offset) {
    if (this.raw) {
      let lo = 0, hi = this.lineStarts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; }
      return lo + 1;
    }
    if (!this.mappings) return null;
    if (!this.lines) {
      // Decoding is stateful across lines, so decode all once (per module per worker).
      const st = { src: 0, line: 0 };
      this.lines = this.mappings.map((seg) => decodeLine(seg, st));
    }
    let lo = 0, hi = this.lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; }
    const col = offset - this.lineStarts[lo] - (lo === 0 ? this.prefix : 0);
    const segs = this.lines[lo] ?? [];
    let best = null;
    for (const s of segs) { if (s[0] <= col) best = s; else break; }
    if (!best && segs.length) best = segs[0];
    return best ? best[2] + 1 : null;
  }
}

// ADR 0968 P2 — BOOT PHASE (shadow data only; no decision reads it yet).
// RECORDED ONLY WHEN `OPENWOP_TRACEGATE_BOOT=1`, which only the background
// daemon sets (user decision 2026-10-24): it needs count-mode coverage (see
// init), which MEASURED +12.5% backend wall on a quiet box (130.3 s → 146.7 s,
// 127 files, ranges disjoint). Unset — every gate — the recorder is main's:
// binary coverage, no hook, one take per file.
// A lane may mark app boot by calling `globalThis.__tracegateBoot('start')` on
// entry to its boot function and `('end', app)` on return (the backend's
// createApp does; the hook is undefined unless this recorder is installed).
// Each mark takes coverage and moves the reads seen so far, so a footprint can
// say which functions and reads happened ONLY inside boot. A coverage take
// snapshots AND resets at the call, even un-awaited (MEASURED 2026-10-23), so
// the start mark never awaits.
// A take reports a script's top-level function only in the window that ran it
// (MEASURED 2026-10-23: after a reset, a later window lists the inner functions
// that ran and omits the top level). That function is what gives the script's
// length, which is how a script is matched to its source. So a window is folded
// raw, by scriptId, and lengths are resolved once at afterAll from whichever
// window saw each top level. Resolved that way, the UNION of the windows is what
// one take at afterAll would have reported.
function newAcc() { return { loaded: new Set(), scripts: new Map() }; }
/** ADR 1237 P2 — fold `src` into `dst` (a worker's cumulative footprint). */
function mergeAcc(dst, src) {
  for (const f of src.loaded) dst.loaded.add(f);
  for (const [id, e] of src.scripts) {
    let d = dst.scripts.get(id);
    if (!d) { d = { file: e.file, offs: new Set() }; dst.scripts.set(id, d); }
    for (const v of e.offs) d.offs.add(v);
  }
}
function fold(st, result, acc) {
  const filePrefix = 'file://' + st.repoRoot + '/';
  for (const s of result) {
    if (!s.url.startsWith(filePrefix)) continue;
    const nm = s.url.lastIndexOf('/node_modules/');
    if (nm >= 0) {
      // ADR 1237 P1 (for P3b): which installed packages this file's code ran. Only a
      // package with a script in the window is seen, so one a previous file of the
      // same worker loaded and this file never called is missed: a lower bound.
      const m = /^(@[^/]+\/[^/]+|[^/@][^/]*)/.exec(decodeURIComponent(s.url.slice(nm + 14)));
      if (m && st.packages) st.packages.add(m[1]);
      // ADR 1237 P3b: the exact package directory too (a nested copy, or another
      // workspace's node_modules), for the package key's `pkgReads` roots.
      st.recPkg?.(decodeURIComponent(s.url.slice(filePrefix.length)).split('?')[0]);
      continue;
    }
    const file = decodeURIComponent(s.url.slice(filePrefix.length)).split('?')[0];
    if (file === st.bootDigestFile) continue; // the digest's own module (see the boot marks)
    acc.loaded.add(file);
    if (!st.keyed(file)) continue; // test-side modules are tracked whole
    const r0 = s.functions[0]?.ranges[0];
    if (r0 && r0.startOffset === 0) st.lens.set(s.scriptId, r0.endOffset);
    let e = acc.scripts.get(s.scriptId);
    if (!e) { e = { file, offs: new Set() }; acc.scripts.set(s.scriptId, e); }
    for (let i = 1; i < s.functions.length; i++) {
      const r = s.functions[i].ranges[0];
      if (r && r.count > 0) e.offs.add(r.startOffset);
    }
    // functions[0] is an inner function when the top level is absent: count it too.
    if (r0 && r0.startOffset !== 0 && r0.count > 0) e.offs.add(r0.startOffset);
  }
}
/** Resolve folded windows to { loaded, exec, unmapped } against the module map. */
function resolveAcc(st, ...accs) {
  const loaded = new Set(); const exec = new Map(); const unmapped = new Set();
  for (const acc of accs) {
    for (const f of acc.loaded) loaded.add(f);
    for (const [id, e] of acc.scripts) {
      let mm = st.modules.get(path.join(st.repoRoot, e.file));
      // ADR 1237 P1: a keyed module Node loaded natively (no vitest text) maps by its
      // own source, offset = character in the file. Kept apart as `raw` so ingest
      // never applies a source map to it.
      if (!mm && st.rawModule) mm = st.rawModule(e.file);
      if (!mm || mm.len !== st.lens.get(id)) { unmapped.add(e.file); continue; }
      let o = exec.get(e.file);
      if (!o) { o = { code: mm.sha, offs: new Set(), ...(mm.raw ? { raw: true } : {}) }; exec.set(e.file, o); }
      for (const v of e.offs) o.offs.add(v);
    }
  }
  for (const f of unmapped) exec.delete(f);
  return { loaded, exec, unmapped };
}
const execJson = (r) => Object.fromEntries([...r.exec].map(([f, e]) => [f, { code: e.code, offs: [...e.offs].sort((x, y) => x - y), ...(e.raw ? { raw: true } : {}) }]));
const entriesJson = (m) => Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([src, keys]) => [src, [...keys].sort()]));

/** #6063 — how long a file's coverage takes may take before the file is recorded
 *  as "no footprint". Under vitest's default 30 s hook timeout, with room to write. */
function takeBudgetMs() {
  const n = Number(process.env.OPENWOP_TRACEGATE_TAKE_BUDGET_MS);
  return Number.isFinite(n) && n > 0 ? n : 20_000;
}

// ADR 1237 P1 — `keyed`: repo paths OUTSIDE the lane's src whose functions are keyed
// like src (the backend passes contracts/*.ts and packs/**/*.mjs). Unkeyed modules are
// tracked whole, as before. `beforeAll`: when given (and the boot split is on), a mark
// at the END OF IMPORT, so a file that never calls the lane's boot function still has
// its import window (app source evaluated on import = start-up) kept apart.
// `boot`: record the start-up phases (count-mode coverage + marks). Default: only when
// OPENWOP_TRACEGATE_BOOT=1. A lane may turn it on by default (the backend does, ADR 1237
// P1 / user decision 2026-12-08) and honour OPENWOP_TRACEGATE_BOOT=0 to turn it off.
// ADR 1237 P1 (#6717 review): the backend lane records phases by default ONLY when
// P2's warm pool is on in that worker (the user's condition for paying the ~+12.5%).
// OPENWOP_TRACEGATE_BOOT=1 forces it on, =0 forces it off.
export function phasesByDefault(env) {
  if (env.OPENWOP_TRACEGATE_BOOT === '1') return true;
  if (env.OPENWOP_TRACEGATE_BOOT === '0') return false;
  return env.OPENWOP_TRACEGATE_WARM === '1';
}
export async function installRecorder({ afterAll, beforeAll, expect, repoRoot, laneDir, bootDigest, bootDigestFile, keyed, boot }) {
  const outDir = process.env.OPENWOP_TRACEGATE_RECORD;
  if (!outDir) return;
  const g = globalThis;
  if (!g.__tracegate) g.__tracegate = await init(outDir, repoRoot, laneDir, keyed, typeof boot === 'boolean' ? boot : process.env.OPENWOP_TRACEGATE_BOOT === '1');
  const st = g.__tracegate;
  // ADR 1237 P2 — set by the backend lane's `warm` vitest project (isolate:false).
  if (st.cum === undefined) { st.warm = process.env.OPENWOP_TRACEGATE_WARM === '1'; st.cum = newAcc(); st.cumReads = new Set(); st.cumEntries = new Map(); st.cumPackages = new Set(); st.cumPkgReads = new Set(); st.cumPkgUnmapped = new Set(); }
  // Module evaluation for this test file happens AFTER the setup files load, so
  // from here on, reads and executed functions belong to this file.
  // Coverage is NOT reset here: the previous file's afterAll take already reset
  // it, and whatever ran in between (its teardown, these setup files) is then
  // counted for this file. That can only ADD functions to a footprint, i.e. cause
  // extra runs, never hide one; and it saves one take (~0.4 s on an app test).
  // ADR 1237 P2 (#6690 review): a file whose afterAll never ran (a collection failure,
  // or every test skipped, which vitest promotes to a file-mode skip) left its import-
  // time state in this warm worker, but its reads, package reads, entries and
  // subprocess flag are about to be wiped below without reaching the carried state.
  // Uncertain means affected: the worker's carried state is no longer complete, so
  // every later file in it records no footprint (cumBroken), as after a lost take.
  if (st.warm && st.fileOpen) { st.cumBroken = true; st.cumBrokenWhy = 'an earlier file in this warm worker never finished recording (its afterAll did not run)'; }
  st.fileOpen = true;
  st.reads.clear();
  st.resetSubprocess();
  st.bootDigest = st.bootOn ? bootDigest : undefined;
  st.bootDigestFile = bootDigestFile;
  st.test = newAcc(); st.boot = newAcc(); st.lens = new Map(); st.testReads = new Set(); st.bootReads = new Set(); st.bootN = 0; st.digests = []; st.bootErr = null; st.pending = [];
  // ADR 0968 correction (2026-10-27): the window before a file's FIRST 'start' mark is
  // module IMPORT. This app registers its features when their modules evaluate, so
  // filing that window as test phase made every feature module look test-used, and
  // the boot shadow absorbed 0 of 2,752 invalidations in its first week. It is kept
  // apart here; ingest decides which of it is boot (app source) and which is test.
  st.imp = newAcc(); st.impReads = new Set(); st.impDone = false;
  // ADR 1237 P1: the window now open ('imp' → 'boot' inside the boot function → 'test'),
  // and the entry-level reads each window made (see __tracegateEntry in init).
  st.phase = 'imp'; st.entries = { imp: new Map(), boot: new Map(), test: new Map() };
  st.packages = new Set();
  st.pkg.reads.clear(); st.pkg.unmapped.clear();
  if (st.bootOn && typeof beforeAll === 'function') beforeAll(() => st.markImportEnd());
  // A lane's later setup file may attach key-level i18n reads (frontend:
  // src/test/tracegate-i18n-recorder.ts); null is "not recorded", never "none read".
  st.i18n = null;

  afterAll(async () => {
    const testPath = expect.getState().testPath ?? '';
    const testFileEarly = testPath.startsWith(st.repoRoot + '/') ? testPath.slice(st.repoRoot.length + 1) : testPath;
    // #6063 — a recorder must never turn a passing file red. The takes are V8
    // coverage snapshots, serialised on one inspector session, each costing time in
    // proportion to the app's function count: a file that boots the app several
    // times queues several, and under load they outran vitest's 30 s hook timeout
    // (trains 284 and 288b). So the wait is BOUNDED, under that timeout. A file whose
    // takes do not settle in time gets an explicit "no footprint" record (ingest then
    // drops its footprints, so it runs next time) and one log line saying why; the
    // test file's own verdict is untouched.
    const budgetMs = takeBudgetMs();
    const TIMEOUT = Symbol('timeout');
    let timer;
    const settled = await Promise.race([
      Promise.all(st.pending).then(() => st.session.post('Profiler.takePreciseCoverage')), // every boot mark's take has been folded, then the test's own
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), budgetMs); }), // NOT unref'd: we await it, so it must hold the loop
    ]).finally(() => clearTimeout(timer));
    // ADR 1237 P2 — a warm worker that lost one file's windows can no longer give
    // any later file a complete superset, so every later file says so instead.
    if (settled === TIMEOUT && st.warm) st.cumBroken = true;
    if (settled === TIMEOUT || (st.warm && st.cumBroken)) {
      const reason = settled === TIMEOUT
        ? `coverage takes did not settle within ${budgetMs} ms (${st.pending.length} boot-mark take(s) pending)`
        : `${st.cumBrokenWhy ?? 'an earlier file in this warm worker recorded no footprint'}, so this file's starting state is unknown`;
      process.stderr.write(`tracegate: ${testFileEarly}: no footprint recorded: ${reason}\n`);
      const name = createHash('sha256').update(testFileEarly).digest('hex').slice(0, 24) + '.json';
      st.write(path.join(st.outDir, 'raw', name), JSON.stringify({ v: 3, testFile: testFileEarly, node: process.version, noFootprint: { reason } }));
      st.fileOpen = false;
      return;
    }
    const { result } = settled;
    fold(st, result, st.test);
    for (const r of st.reads) st.testReads.add(r);
    // ADR 1237 P2 — in a WARM worker (vitest isolate:false) modules evaluated, and
    // functions run, by an EARLIER file in the worker are part of this file's
    // starting state but never show up in its windows (a module evaluates once; a
    // binary-mode function is reported only in the first window it runs in). So a
    // warm file's footprint is its own windows PLUS everything the worker observed
    // before it: a superset, which can only cause extra runs, never hide one.
    const all = resolveAcc(st, st.test, st.boot, st.imp, ...(st.warm ? [st.cum] : [])); // the footprint is the union of every window
    const testFile = testPath.startsWith(st.repoRoot + '/') ? testPath.slice(st.repoRoot.length + 1) : testPath;
    // Boot shadow data (ADR 0968 P2): present only when the lane marked a boot.
    let boot;
    if (st.bootN || (st.bootErr && !st.impDone)) {
      boot = { n: st.bootN, exec: execJson(resolveAcc(st, st.boot)), testExec: execJson(resolveAcc(st, st.test)), reads: [...st.bootReads].sort(), testReads: [...st.testReads].sort(), digests: st.digests, impExec: execJson(resolveAcc(st, st.imp)), impReads: [...st.impReads].sort(), ...(st.bootErr ? { error: st.bootErr } : {}) };
    }
    // ADR 1237 P1: a file that never booted but had its import window closed by the
    // import-end mark still carries the split (n: 0), so ingest can tell start-up from test.
    if (!boot && st.bootOn && st.impDone) {
      boot = { n: 0, exec: {}, testExec: execJson(resolveAcc(st, st.test)), reads: [], testReads: [...st.testReads].sort(), digests: [], impExec: execJson(resolveAcc(st, st.imp)), impReads: [...st.impReads].sort(), ...(st.bootErr ? { error: st.bootErr } : {}) };
    }
    if (boot) boot.entries = { imp: entriesJson(st.entries.imp), boot: entriesJson(st.entries.boot), test: entriesJson(st.entries.test) };
    // ADR 1237 P2 × P1 — in a warm worker, what earlier files left behind is part of
    // this file's state but not of its OWN start-up, so the phase split files it as
    // TEST phase: functions, module text, reads and entries alike. Ingest then never
    // absorbs a change to inherited state as start-up-only (a superset again).
    if (boot && st.warm) {
      boot.testExec = execJson(resolveAcc(st, st.test, st.cum));
      boot.testReads = [...new Set([...st.testReads, ...st.cumReads])].sort();
      const test = new Map([...st.entries.test].map(([k, v]) => [k, new Set(v)]));
      for (const [src, keys] of st.cumEntries) { let t = test.get(src); if (!t) test.set(src, (t = new Set())); for (const k of keys) t.add(k); }
      boot.entries.test = entriesJson(test);
    }
    // #6690 review: a subprocess an earlier file of this warm worker spawned is an
    // opaque input of every later file in it too (its effects may persist).
    const out = { v: 3, testFile, node: process.version, subprocess: st.usedSubprocess() || (st.warm && st.cumSubprocess === true), loaded: [...all.loaded].sort(), exec: execJson(all), unmapped: [...all.unmapped], reads: [...new Set([...st.testReads, ...st.bootReads, ...st.impReads, ...(st.warm ? st.cumReads : [])])].sort(),
      packages: [...new Set([...st.packages, ...(st.warm ? st.cumPackages : [])])].sort(),
      // ADR 1237 P3b: package directories this file read (fs, under node_modules) or
      // ran code from, and node_modules paths that name no package (→ keyless).
      // ADR 1237 P2 × P3b: a warm file also carries the directories and unmapped
      // paths earlier files of its worker recorded (a package evaluates once per
      // worker), so a package bump cannot reuse a later warm file's proof.
      pkgReads: [...new Set([...st.pkg.reads, ...(st.warm ? st.cumPkgReads : [])])].sort(),
      pkgUnmapped: [...new Set([...st.pkg.unmapped, ...(st.warm ? st.cumPkgUnmapped : [])])].sort(),
      ...(st.warm ? { warm: true } : {}),
      ...(st.i18n ? { i18n: { keys: [...st.i18n.keys].sort(), whole: [...st.i18n.whole].sort() } } : {}), ...(boot ? { boot } : {}) };
    const name = createHash('sha256').update(testFile).digest('hex').slice(0, 24) + '.json';
    st.write(path.join(st.outDir, 'raw', name), JSON.stringify(out));
    if (st.warm) {
      for (const acc of [st.test, st.boot, st.imp]) mergeAcc(st.cum, acc);
      for (const r of [...st.testReads, ...st.bootReads, ...st.impReads]) st.cumReads.add(r);
      for (const m of Object.values(st.entries)) for (const [src, keys] of m) { let c = st.cumEntries.get(src); if (!c) st.cumEntries.set(src, (c = new Set())); for (const k of keys) c.add(k); }
      for (const pk of st.packages) st.cumPackages.add(pk);
      for (const d of st.pkg.reads) st.cumPkgReads.add(d);
      for (const u of st.pkg.unmapped) st.cumPkgUnmapped.add(u);
      if (st.usedSubprocess()) st.cumSubprocess = true;
    }
    st.fileOpen = false; // the end of this file's recording (see the open check at file start)
  });
}

async function init(outDir, repoRoot, laneDir, keyed, bootOn) {
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  // Function granularity (detailed:false). Without boot marks, binary mode
  // (callCount:false) is V8's cheapest and exactly what a footprint needs. With
  // them (ADR 0968 P2) it must count calls: binary mode reports a function only
  // in the FIRST window it runs in, never again (MEASURED 2026-10-23 in plain
  // node), which would hide every function that ran in boot AND in the test
  // from the test phase and make the shadow call an edit to it skippable. Count
  // mode reports a function in every window it runs in. A footprint keeps only
  // count > 0, so the union over windows is the same set either mode gives for a
  // whole file (MEASURED: 126/126 identical, three pairs, 2026-10-24).
  await session.post('Profiler.startPreciseCoverage', { callCount: bootOn, detailed: false });

  const reads = new Set();
  let subprocess = false;
  const modules = new Map(); // absolute source path → ModuleMap
  const realCache = new Map();
  const realpath = fs.realpathSync.native;
  const write = fs.writeFileSync; // captured before wrapping, so our own writes are not reads
  const readOwn = fs.readFileSync; // likewise: the recorder's own reads are not the test's
  const prefixRoot = repoRoot + '/';
  // ADR 1237 P3b: reads under node_modules are not repo reads, but they ARE inputs: a
  // package read as data (a conformance suite's fixtures, a resolve of its
  // package.json) must reach the package key. Kept per test file as package
  // directories; a node_modules path that names no package makes the file keyless.
  const pkg = { reads: new Set(), unmapped: new Set() };
  const recPkg = (rel) => {
    const d = packageDirOf(rel);
    if (d) pkg.reads.add(d);
    else if (pkg.unmapped.size < 20) pkg.unmapped.add(rel);
  };
  const inNodeModules = (rel) => rel.startsWith('node_modules/') || rel.includes('/node_modules/') || rel.endsWith('/node_modules') || rel === 'node_modules';
  const rec = (p) => {
    try {
      if (typeof p !== 'string' && !(p instanceof URL)) return;
      const abs = path.resolve(p instanceof URL ? p.pathname : p);
      let r = realCache.get(abs);
      if (r === undefined) {
        try { r = realpath(abs); } catch { r = abs; } // a probe of a missing path is still an input
        realCache.set(abs, r);
      }
      // The path as asked (a node_modules symlink into the repo or out of it still
      // names its package) and as resolved.
      if (abs.startsWith(prefixRoot) && inNodeModules(abs.slice(prefixRoot.length))) recPkg(abs.slice(prefixRoot.length));
      if (r.startsWith(prefixRoot)) {
        const rel = r.slice(prefixRoot.length);
        if (!inNodeModules(rel)) reads.add(rel);
        else if (r !== abs) recPkg(rel);
      }
    } catch { /* tracing must never change behaviour */ }
  };
  const codesDir = path.join(outDir, 'codes');
  fs.mkdirSync(codesDir, { recursive: true });
  for (const fnName of ['runInThisContext', 'runInContext']) {
    const orig = vm[fnName];
    vm[fnName] = function (code, ...rest) {
      try {
        const opts = fnName === 'runInThisContext' ? rest[0] : rest[1];
        let file = typeof opts === 'object' && opts ? opts.filename : typeof opts === 'string' ? opts : null;
        if (typeof file === 'string' && file.startsWith('file://')) file = decodeURIComponent(file.slice(7));
        // Isolation re-evaluates every module for every test file, with the SAME
        // text (the tree cannot change mid-run: H101), so each module's text is
        // hashed and written once per worker and only its id is kept after that.
        if (typeof code === 'string' && typeof file === 'string' && file.startsWith(prefixRoot) && modules.get(file)?.len !== code.length) {
          const sha = createHash('sha1').update(code).digest('hex');
          const p = path.join(codesDir, sha + '.js');
          if (!fs.existsSync(p)) { const tmp = `${p}.${process.pid}`; write(tmp, code); fs.renameSync(tmp, p); }
          modules.set(file, { len: code.length, sha });
        }
      } catch { /* recording must never change behaviour */ }
      return orig.call(this, code, ...rest);
    };
  }
  const wrap = (obj, names) => {
    for (const n of names) {
      const orig = obj[n];
      if (typeof orig !== 'function') continue;
      obj[n] = function (p, ...rest) {
        rec(p);
        return orig.call(this, p, ...rest);
      };
    }
  };
  wrap(fs, FS_SYNC);
  wrap(fs, FS_CB);
  wrap(fsp, FSP);
  // ADR 1237 P3b — glob(pattern | patterns, { cwd }). The directory a pattern starts
  // in (its static prefix) is read, like readdir. A pattern that names node_modules,
  // or whose wildcard part could descend into one (a `node_modules` found under its
  // base within a bounded walk, or the walk could not finish), is unmapped → keyless,
  // unless it stays inside one package directory with no `**`.
  const readdirOwn = fs.readdirSync;
  const nmUnder = new Map();
  const hasNodeModulesUnder = (dir) => {
    if (nmUnder.has(dir)) return nmUnder.get(dir);
    let found = false; let seen = 0; const stack = [dir];
    while (stack.length && !found) {
      const d = stack.pop();
      if (++seen > 4000) { found = true; break; } // could not finish: assume it can
      let ents; try { ents = readdirOwn.call(fs, d, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) { if (!e.isDirectory()) continue; if (e.name === 'node_modules') { found = true; break; } if (e.name !== '.git') stack.push(path.join(d, e.name)); }
    }
    nmUnder.set(dir, found);
    return found;
  };
  const MAGIC = /[*?[\]{}!()+@]/;
  const recGlob = (patterns, opts) => {
    try {
      const cwd = opts && typeof opts === 'object' && typeof opts.cwd === 'string' ? opts.cwd : (opts?.cwd instanceof URL ? opts.cwd.pathname : process.cwd());
      for (const p of Array.isArray(patterns) ? patterns : [patterns]) {
        if (typeof p !== 'string') { pkg.unmapped.add('glob:<non-string pattern>'); continue; }
        const abs = path.resolve(cwd, p);
        const segs = abs.split('/');
        const i = segs.findIndex((s) => MAGIC.test(s));
        const base = i < 0 ? abs : segs.slice(0, i).join('/') || '/';
        const rest = i < 0 ? '' : segs.slice(i).join('/');
        rec(base);
        if (!abs.startsWith(prefixRoot)) continue;
        const relBase = base.slice(prefixRoot.length);
        if (inNodeModules(relBase)) {
          const d = packageDirOf(relBase);
          if (d && !rest.includes('**') && !/(^|\/)node_modules(\/|$)/.test(rest)) pkg.reads.add(d);
          else if (pkg.unmapped.size < 20) pkg.unmapped.add(`glob:${abs.slice(prefixRoot.length)}`);
        } else if (/node_modules/.test(rest) || (rest && hasNodeModulesUnder(base))) {
          if (pkg.unmapped.size < 20) pkg.unmapped.add(`glob:${abs.slice(prefixRoot.length)}`);
        }
      }
    } catch { /* tracing must never change behaviour */ }
  };
  for (const [where, n] of GLOBS) {
    const obj = where === 'fs' ? fs : fsp;
    const orig = obj[n];
    if (typeof orig !== 'function') continue;
    obj[n] = function (pattern, ...rest) { recGlob(pattern, typeof rest[0] === 'function' ? undefined : rest[0]); return orig.call(this, pattern, ...rest); };
  }
  // A child's history/environment/reads are opaque to this worker. Async calls
  // pass through ChildProcess.spawn, including promisify(execFile)'s custom
  // implementation; patching exported execFile would break or bypass that
  // custom return shape. Sync entry points do not use the instance method.
  const spawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (...args) {
    subprocess = true;
    return spawn.apply(this, args);
  };
  for (const name of ['spawnSync', 'execSync', 'execFileSync']) {
    const original = childProcess[name];
    childProcess[name] = function (...args) {
      subprocess = true;
      return original.apply(this, args);
    };
  }
  // Named imports of builtins (`import { readFileSync } from 'node:fs'`) bind the
  // ORIGINAL function unless this runs after patching. MEASURED: without it the
  // trace reported zero repo reads where the truth was ~857 per app test.
  syncBuiltinESMExports();

  fs.mkdirSync(path.join(outDir, 'raw'), { recursive: true });
  const srcPrefix = laneDir + '/src/';
  const keyedRe = keyed instanceof RegExp ? keyed : null;
  const raws = new Map();
  const st = { session, reads, modules, repoRoot, srcPrefix, outDir, write, bootOn, pkg, recPkg,
    resetSubprocess: () => { subprocess = false; }, usedSubprocess: () => subprocess,
    // A module whose functions are keyed: the lane's src, or a `keyed` path elsewhere.
    keyed: (file) => !/\.(test|spec)\.[cm]?[jt]sx?$/.test(file) && (file.startsWith(srcPrefix) || (!!keyedRe && keyedRe.test(file))),
    rawModule: (file) => {
      if (!/\.[cm]?js$/.test(file) || !keyedRe || !keyedRe.test(file)) return null;
      if (raws.has(file)) return raws.get(file);
      let m = null;
      try {
        const code = readOwn.call(fs, path.join(repoRoot, file), 'utf8');
        const sha = createHash('sha1').update(code).digest('hex');
        const p = path.join(codesDir, sha + '.js');
        if (!fs.existsSync(p)) { const tmp = `${p}.${process.pid}`; write(tmp, code); fs.renameSync(tmp, p); }
        m = { len: code.length, sha, raw: true };
      } catch { m = null; }
      raws.set(file, m);
      return m;
    } };
  if (!bootOn) return st; // a gate: no hook, so createApp's marks are a no-op property read
  // ADR 1237 P1 — the END OF IMPORT. Registered per file as a setup-file beforeAll, so
  // it runs after the test file's own module graph evaluated and before its hooks. It
  // closes the import window exactly as a first boot 'start' would, and is a no-op if
  // the file already booted during import (top-level await).
  st.markImportEnd = () => {
    try {
      if (!st.test || st.impDone || st.bootN > 0 || st.phase !== 'imp') return;
      st.impDone = true; st.phase = 'test';
      for (const r of reads) st.impReads.add(r);
      reads.clear();
      st.pending.push(st.session.post('Profiler.takePreciseCoverage').then(({ result }) => fold(st, result, st.imp), (e) => { st.bootErr = String(e?.message ?? e); }));
    } catch (e) { st.bootErr = String(e?.message ?? e); }
  };
  // ADR 1237 P1 — ENTRY-LEVEL reads. App code calls `globalThis.__tracegateEntry?.(source,
  // key)` where it consults one entry of a start-up-built source: a data file it parsed
  // once ('packs/.steward-manifest.json', key = pack dir) or a host-manifest section
  // ('manifest:stores', key = namespace; '*' = it enumerated the whole section). Filed
  // under the window it ran in; only TEST-phase entries become dependences (ingest).
  globalThis.__tracegateEntry = (source, key) => {
    try {
      if (!st.entries || typeof source !== 'string' || typeof key !== 'string') return;
      const m = st.entries[st.phase] ?? st.entries.test;
      let set = m.get(source); if (!set) m.set(source, (set = new Set()));
      set.add(key);
    } catch { /* recording must never change behaviour */ }
  };
  // The boot marks (see newAcc). Synchronous: never awaits, never throws, and
  // returns nothing, so createApp's scheduling is exactly what it is without them.
  // At 'end' the lane's digest runs SYNCHRONOUSLY between two takes, and that
  // window is DISCARDED with its reads: no other code can run inside a synchronous call, so it holds exactly
  // the digest's own calls, and in count mode a function the test runs later
  // is still reported then. So the digest reads the registries as boot left
  // them (MEASURED 2026-10-23: read at afterAll it differed between two runs of
  // one commit in 3 of 20 files, each a test registering random-id workflows)
  // and adds nothing to the footprint.
  globalThis.__tracegateBoot = (phase, app) => {
    try {
      if (!st.test) return; // before the first test file's install
      if (phase !== 'start' && phase !== 'end') return;
      // The first 'start' closes the import window; a later one closes a test body.
      const first = phase === 'start' && !st.impDone && st.bootN === 0;
      if (first) st.impDone = true;
      st.phase = phase === 'start' ? 'boot' : 'test';
      const target = first ? st.imp : phase === 'start' ? st.test : st.boot;
      const targetReads = first ? st.impReads : phase === 'start' ? st.testReads : st.bootReads;
      for (const r of reads) targetReads.add(r);
      reads.clear();
      // The take resolves later, but its snapshot (and reset) is taken now.
      st.pending.push(st.session.post('Profiler.takePreciseCoverage').then(({ result }) => fold(st, result, target), (e) => { st.bootErr = String(e?.message ?? e); }));
      if (phase !== 'end') return;
      st.bootN++;
      if (!st.bootDigest) return;
      let d;
      try { d = String(st.bootDigest(app)); } catch (e) { d = `error: ${e?.message ?? e}`; }
      st.pending.push(st.session.post('Profiler.takePreciseCoverage').then(() => {}, () => {})); // the digest's window: discarded
      reads.clear();
      st.digests.push(d);
    } catch (e) { st.bootErr = String(e?.message ?? e); }
  };
  return st;
}
