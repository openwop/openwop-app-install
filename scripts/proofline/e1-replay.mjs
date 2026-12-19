#!/usr/bin/env node
// ADR 1237 E1 — replay the start-up split over the Tracegate ledger.
//
// Question: if a backend test depended on a change only through (a) functions it
// executed AFTER app start-up, or (b) start-up work it plausibly reads, instead of
// through every module it loaded or function it executed, how much of the suite
// would a main commit have to run?
//
// READ-ONLY on the ledger (`$(git rev-parse --git-common-dir)/tracegate/`). It never
// writes there. It runs vitest only in `probe` and `validate` (a few targeted files,
// recorder in its ADR 0968 boot-split mode), never a suite.
//
// USAGE NOTE (2026-12-11, #6764 review): `probe` WRITES
// backend/typescript/test/zz-proofline-e1-probe.test.ts into the working tree (and
// deletes it after), and `probe` / `validate` start vitest directly, NOT through the
// machine's heavy slot. Run them only in a dedicated worktree where no other suite or
// gate is running, and wrap the call yourself:
//   bash scripts/heavy.sh <session>:e1-probe -- node scripts/proofline/e1-replay.mjs probe …
// (`replay` and `misses` read the ledger and git only.)
//
//   node scripts/proofline/e1-replay.mjs probe     [--out startup.json]
//        Boots the app once (createApp, nothing else) under the recorder with
//        OPENWOP_TRACEGATE_BOOT=1. The import window plus the createApp window of
//        that file IS the start-up set S (functions per file, loaded app modules,
//        reads). The probe test is written, run and deleted; it is never committed.
//   node scripts/proofline/e1-replay.mjs validate  --startup startup.json --files a.test.ts,b.test.ts [--out v.json]
//        Runs real test files the same way and measures the approximation's hole:
//        keys a test's TRUE post-start-up phase ran that the replay's proxy
//        (executed keys minus S, per file) cannot see.
//   node scripts/proofline/e1-replay.mjs replay    --startup startup.json [--dual v.json] [--commits 50] [--ref origin/main] [--out r.json]
//        Scores the last N backend-touching first-parent commits under every rule in
//        RULES, from each test file's newest footprint.
//   node scripts/proofline/e1-replay.mjs misses    --startup startup.json [--dual v.json] [--main origin/main] [--out m.json]
//        For every recorded red packet whose failing file failed ALONE (a real red),
//        asks whether each rule would have selected that file for what the red tree
//        adds to main.
//
// RULES: current (tracegate.mjs invalidates()); proxy (start-up split, arm a only);
// split / splitEnum (arm a + a module-level registry arm, b); proxyKit (arm a, with
// whole-app tests kept on the current rule); proxyKitImp (proxyKit + import changes
// judged by the bindings they touch).
//
// Method notes (the weak points are in ADR 1237 "E1 results"):
// - A footprint is a name set (function keys are `outer/inner` chains, not hashes), so
//   the newest footprint stands in for every commit in the window.
// - Changed keys come from the same parse tracegate.mjs uses (its exported model()),
//   per changed file per commit; changedKeys() below is a copy of tracegate.mjs's.
// - Binary coverage (what gates record) reports a function once whatever the phase, so
//   the replay cannot know whether a start-up function ALSO ran after start-up. The proxy:
//   a start-up function's change counts for a test when the test ran any non-start-up
//   function in the same file, or a test-side file imports that file directly.
//   `validate` measures how often that proxy is wrong.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { model } from '../tracegate.mjs';
import { ModuleMap } from '../lib/tracegate-recorder.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LANE_DIR = 'backend/typescript';
const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
const COMMON = path.resolve(ROOT, git('rev-parse', '--git-common-dir').trim());
const LEDGER = process.env.OPENWOP_TRACEGATE_LEDGER || path.join(COMMON, 'tracegate');
// Same lane-global inputs as tracegate.mjs LANES.backend.global.
const GLOBAL = /^(backend\/typescript\/(package(-lock)?\.json|vitest\.config\.ts|tsconfig[^/]*\.json|test\/setup\/)|package(-lock)?\.json|\.nvmrc|\.node-version|scripts\/lib\/tracegate-recorder\.mjs)/;
const isAppSrc = (p) => p.startsWith(LANE_DIR + '/src/') && /\.tsx?$/.test(p) && !/\.(test|spec)\.tsx?$/.test(p) && !/(^|\/)(__tests__|test|tests)\//.test(p.slice(LANE_DIR.length + 5));

function args() {
  const a = process.argv.slice(3); const o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1]?.startsWith('--') || a[i + 1] === undefined ? true : a[++i];
  return o;
}
const ungz = (p) => JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8'));
const _blobs = new Map();
const blob = (h) => { if (!_blobs.has(h)) _blobs.set(h, ungz(path.join(LEDGER, 'blobs', h + '.json.gz'))); return _blobs.get(h); };
const showAt = (c, p) => { try { return git('show', `${c}:${p}`); } catch { return null; } };
const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };

// ── raw recorder output → function keys (as tracegate.mjs ingest maps it) ───────
const _maps = new Map();
function startLines(run, ex) {
  if (Array.isArray(ex)) return ex;
  let mm = _maps.get(ex.code);
  if (mm === undefined) { try { mm = new ModuleMap(fs.readFileSync(path.join(run, 'codes', ex.code + '.js'), 'utf8')); } catch { mm = null; } _maps.set(ex.code, mm); }
  if (!mm || !mm.mappings) return null;
  const ls = new Set();
  for (const off of ex.offs) { if (off < mm.prefix) continue; const l = mm.originalLine(off); if (l) ls.add(l); }
  return [...ls];
}
const _src = new Map();
function srcModel(file) {
  if (!_src.has(file)) { let s = null; try { s = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { /* gone */ } _src.set(file, s === null ? null : model(s, file)); }
  return _src.get(file);
}
function mapExec(run, execObj) {
  const out = {};
  for (const [file, ex] of Object.entries(execObj ?? {})) {
    const ls = startLines(run, ex); if (!ls) continue;
    const m = srcModel(file); if (!m) continue;
    const ks = new Set(); for (const l of ls) for (const k of m.fnsStartingAt(l)) ks.add(k);
    out[file] = [...ks].sort();
  }
  return out;
}
const union = (a, b) => { const o = { ...a }; for (const [f, ks] of Object.entries(b)) o[f] = [...new Set([...(o[f] ?? []), ...ks])].sort(); return o; };

function runRecorded(files, tag) {
  const run = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', `proofline-e1-${tag}-`));
  const r = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=2', ...files], {
    cwd: path.join(ROOT, LANE_DIR), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 28,
    env: { ...process.env, OPENWOP_SKIP_TESTCONTAINERS: '1', OPENWOP_TRACEGATE_BOOT: '1', OPENWOP_TRACEGATE_RECORD: run },
  });
  process.stderr.write((r.stdout ?? '').split('\n').filter((l) => /Test Files|Tests |✗|FAIL/.test(l)).join('\n') + '\n');
  const raws = fs.readdirSync(path.join(run, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(run, 'raw', f), 'utf8')));
  return { run, raws };
}
/** Split one boot-mode raw into start-up keys (import window app source + createApp) and post-start-up keys. */
function splitRaw(run, raw) {
  const b = raw.boot;
  if (!b) return null;
  const imp = mapExec(run, b.impExec), boot = mapExec(run, b.exec), test = mapExec(run, b.testExec);
  const impApp = {}, impTest = {};
  for (const [f, ks] of Object.entries(imp)) (isAppSrc(f) ? impApp : impTest)[f] = ks;
  return { startup: union(impApp, boot), post: union(test, impTest), all: mapExec(run, raw.exec), n: b.n, reads: [...new Set([...b.reads, ...(b.impReads ?? [])])].sort(), loaded: raw.loaded };
}

// ── probe ──────────────────────────────────────────────────────────────────────
const PROBE = 'test/zz-proofline-e1-probe.test.ts';
const PROBE_SRC = `// Proofline E1 probe (ADR 1237): boots the app and does nothing else, so its
// footprint IS the start-up set. Written and deleted by scripts/proofline/e1-replay.mjs.
import { beforeAll, expect, it } from 'vitest';
let ok = false;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  ok = true;
}, 300_000);
it('boots', () => { expect(ok).toBe(true); });
`;
function probe(o) {
  const p = path.join(ROOT, LANE_DIR, PROBE);
  fs.writeFileSync(p, PROBE_SRC);
  let res;
  try { res = runRecorded([PROBE], 'probe'); } finally { fs.rmSync(p, { force: true }); }
  const s = splitRaw(res.run, res.raws[0]);
  if (!s || s.n !== 1) throw new Error('probe: no boot marks recorded (is OPENWOP_TRACEGATE_BOOT honoured by the recorder?)');
  const startup = {};
  for (const [f, ks] of Object.entries(s.startup)) if (isAppSrc(f)) startup[f] = ks;
  const out = {
    head: git('rev-parse', 'HEAD').trim(), at: new Date().toISOString(),
    // App modules evaluated by start-up: their top-level code is start-up work.
    loaded: s.loaded.filter(isAppSrc),
    keys: startup,
    // What the probe still ran after createApp returned (timers, background loops): NOT start-up.
    afterStartup: s.post,
    reads: s.reads,
  };
  const nk = Object.values(startup).reduce((a, ks) => a + ks.length, 0);
  console.log(`probe at ${out.head.slice(0, 9)}: start-up ran ${nk} function keys in ${Object.keys(startup).length} app files; ${out.loaded.length} app modules evaluated; ${out.reads.length} start-up reads; ${Object.keys(s.post).length} files ran after start-up.`);
  fs.writeFileSync(o.out && o.out !== true ? o.out : 'startup.json', JSON.stringify(out));
}

function loadStartup(o) {
  const s = JSON.parse(fs.readFileSync(o.startup && o.startup !== true ? o.startup : 'startup.json', 'utf8'));
  const keys = new Map(Object.entries(s.keys).map(([f, ks]) => [f, new Set(ks)]));
  const orig = new Map(Object.entries(s.keys).map(([f, ks]) => [f, new Set(ks)]));
  const dualSet = new Set();
  // --dual <validate.json>[,<more>]: start-up functions that a real test ALSO ran after
  // start-up (measured with the phase-split recorder). Binary footprints cannot see that,
  // so they are taken out of S: an edit to one counts for every test that executed it.
  let dual = 0;
  if (o.dual && o.dual !== true) for (const f of String(o.dual).split(',')) for (const r of JSON.parse(fs.readFileSync(f, 'utf8'))) for (const id of r.dualUse ?? []) {
    dualSet.add(id); const i = id.lastIndexOf('#'); const set = keys.get(id.slice(0, i)); if (set?.delete(id.slice(i + 1))) dual++;
  }
  if (dual) console.log(`start-up set: ${dual} dual-use key(s) removed (measured post-start-up use).`);
  return { head: s.head, loaded: new Set(s.loaded), keys, orig, dualSet, reads: new Set(s.reads), dual };
}

// ── validate: how wrong is "executed minus S" as the post-start-up set? ──────────
function validate(o) {
  const S = loadStartup(o);
  const files = String(o.files).split(',').filter(Boolean);
  const res = runRecorded(files, 'validate');
  const rows = [];
  for (const raw of res.raws) {
    const s = splitRaw(res.run, raw);
    if (!s) { rows.push({ testFile: raw.testFile, boot: false }); continue; }
    let trueKeys = 0, hidden = 0, caught = 0; const holes = []; const dual = [];
    for (const [f, ks] of Object.entries(s.post)) {
      if (!isAppSrc(f)) continue;
      const sf = S.keys.get(f) ?? new Set();
      const proxyPost = (s.all[f] ?? []).filter((k) => !sf.has(k));
      for (const k of ks) {
        trueKeys++;
        if (!sf.has(k)) continue; // the proxy sees it directly
        hidden++; dual.push(`${f}#${k}`);
        if (proxyPost.length) caught++; // same-file arm still selects an edit to k
        else holes.push(`${f}#${k}`);
      }
    }
    rows.push({ testFile: raw.testFile, boot: true, boots: s.n, truePostKeys: trueKeys, alsoStartup: hidden, caughtBySameFile: caught, holes: holes.length, holeSample: holes.slice(0, 8), holeKeys: holes, dualUse: dual });
  }
  for (const r of rows) console.log(r.boot ? `${r.testFile}: ${r.truePostKeys} post-start-up keys; ${r.alsoStartup} of them also ran in start-up; ${r.caughtBySameFile} caught by the same-file arm; ${r.holes} HOLES ${r.holeSample.slice(0, 3).join(' ')}` : `${r.testFile}: no boot mark (does not call createApp)`);
  if (o.out && o.out !== true) fs.writeFileSync(o.out, JSON.stringify(rows, null, 1));
}

// ── footprints ─────────────────────────────────────────────────────────────────
function readDir(d) {
  const list = [];
  let names; try { names = fs.readdirSync(d); } catch { return list; }
  for (const f of names) {
    if (!f.endsWith('.json.gz')) continue;
    let fp; try { fp = ungz(path.join(d, f)); } catch { continue; }
    if (fp.v === 4) list.push(fp);
  }
  return list.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
}
/** testFile → its newest v4 footprint (newest at or before `before`, when given). */
function newestFootprints(before = null) {
  const D = path.join(LEDGER, 'fp', 'backend');
  const out = new Map();
  for (const d of fs.readdirSync(D)) {
    const list = readDir(path.join(D, d));
    const fp = before ? list.find((x) => x.recordedAt <= before) : list[0];
    if (fp) out.set(fp.testFile, fp);
  }
  return out;
}
/** All kept footprints of one test file, newest first (tracegate.mjs testDir naming). */
const footprintsOf = (testFile) => readDir(path.join(LEDGER, 'fp', 'backend', createHash('sha256').update(testFile).digest('hex').slice(0, 32)));
const _prep = new WeakMap();
const _testSide = new Map();
function testSideInfo(file) {
  if (_testSide.has(file)) return _testSide.get(file);
  let src = null; try { src = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { /* gone */ }
  const imports = new Set(); const idents = new Set();
  if (src !== null) {
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const r = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1])).replace(/\.js$/, '.ts');
      imports.add(r); imports.add(r.replace(/\.ts$/, '/index.ts'));
    }
    for (const w of src.match(/[A-Za-z_$][\w$]*/g) ?? []) idents.add(w);
  }
  const info = { imports, idents };
  _testSide.set(file, info);
  return info;
}
function prep(fp) {
  let p = _prep.get(fp);
  if (p) return p;
  const loaded = new Set(blob(fp.loaded)); const reads = blob(fp.reads);
  const testSide = [...loaded].filter((f) => /\.tsx?$/.test(f) && !isAppSrc(f) && f.startsWith(LANE_DIR + '/'));
  const direct = new Set(); const idents = new Set();
  for (const f of testSide) { const i = testSideInfo(f); for (const x of i.imports) direct.add(x); for (const w of i.idents) idents.add(w); }
  p = { loaded, reads, consts: new Set(fp.consts), direct, idents, unmapped: new Set(fp.unmapped ?? []) };
  _prep.set(fp, p);
  return p;
}

// ── changed keys: a copy of tracegate.mjs changedKeys() ─────────────────────────
const _ck = new Map();
function changedKeys(C, H, p) {
  const ck = `${C}..${H}:${p}`;
  if (_ck.has(ck)) return _ck.get(ck);
  const keys = new Set();
  const diff = git('diff', '-U0', C, H, '--', p);
  const before = showAt(C, p), after = showAt(H, p);
  const pre = before !== null ? model(before, p) : null, post = after !== null ? model(after, p) : null;
  for (const h of diff.split(/^(?=@@ )/m).filter((x) => x.startsWith('@@'))) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(h);
    const oldStart = +m[1], oldN = m[2] === undefined ? 1 : +m[2], newStart = +m[3], newN = m[4] === undefined ? 1 : +m[4];
    const body = h.split('\n').slice(1);
    const removed = body.filter((l) => l.startsWith('-')).map((l) => l.slice(1));
    const added = body.filter((l) => l.startsWith('+')).map((l) => l.slice(1));
    const paired = Math.min(removed.length, added.length);
    for (let i = 0; i < Math.max(oldN, newN, 1); i++) {
      let r0 = 0, r1 = Infinity, a0 = 0, a1 = Infinity;
      if (i < paired) {
        const o = removed[i], n = added[i];
        let q0 = 0; while (q0 < o.length && q0 < n.length && o[q0] === n[q0]) q0++;
        let q = 0; while (q < o.length - q0 && q < n.length - q0 && o[o.length - 1 - q] === n[n.length - 1 - q]) q++;
        r0 = q0; r1 = o.length - q; a0 = q0; a1 = n.length - q;
      }
      if (pre && i < oldN && r1 > r0) for (const k of pre.keysAt(oldStart + i, r0, r1)) keys.add(k.startsWith('<import:') ? `<import-old:${k.slice(8)}` : k);
      if (post && i < newN && a1 > a0) for (const k of post.keysAt(newStart + i, a0, a1)) keys.add(k);
    }
  }
  _ck.set(ck, keys);
  return keys;
}

const _exp = new Map();
function exportsName(H, p, name) {
  const k = `${H}:${p}:${name}`;
  if (!_exp.has(k)) {
    const src = showAt(H, p) ?? '';
    const re = new RegExp(`export\\s+(const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\b|export\\s*\\{[^}]*\\b${name.replace(/\$/g, '\\$')}\\b[^}]*\\}`);
    _exp.set(k, re.test(src));
  }
  return _exp.get(k);
}
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[^;]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g;
function valueImports(src, file) {
  const out = new Set();
  for (const m of (src ?? '').matchAll(IMPORT_RE)) {
    const r = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1] ?? m[2])).replace(/\.js$/, '.ts');
    out.add(r); out.add(r.replace(/\.ts$/, '/index.ts'));
  }
  return out;
}
const _imp = new Map();
/** What p imports at either side of the change, plus what any file the change ADDS and p imports imports. */
function importsPlus(C, H, p, ch) {
  const k = `${C}..${H}:${p}`;
  if (_imp.has(k)) return _imp.get(k);
  const out = new Set([...valueImports(showAt(H, p), p), ...valueImports(showAt(C, p), p)]);
  const added = new Set(ch.filter((c) => c.st === 'A').map((c) => c.path));
  for (const m of [...out]) if (added.has(m)) for (const x of valueImports(showAt(H, m), m)) out.add(x);
  _imp.set(k, out);
  return out;
}
const _srcAt = new Map();
const srcAt = (c, p) => { const k = `${c}:${p}`; if (!_srcAt.has(k)) { const t = showAt(c, p); _srcAt.set(k, t === null ? null : model(t, p)); } return _srcAt.get(k); };
const _spanNames = new WeakMap();
function spanNames(m, key) {
  if (!m) return [];
  let c = _spanNames.get(m); if (!c) _spanNames.set(m, (c = new Map()));
  if (!c.has(key)) {
    const sp = m.spanOf(key); const out = new Set();
    if (sp) for (let i = sp.s; i <= sp.e; i++) for (const w of m.lines[i - 1]?.match(/[A-Za-z_$][\w$]*/g) ?? []) out.add(w);
    c.set(key, [...out]);
  }
  return c.get(key);
}
/** Local name → source module, for every VALUE import binding of a file. */
function importBindings(src) {
  const out = new Map();
  for (const m of (src ?? '').matchAll(/(?:^|\n)\s*import\s+(?!type\b)([^'";]*?)\s+from\s*['"]([^'"]+)['"]/g)) {
    const clause = m[1]; const spec = m[2];
    const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause); if (ns) out.set(ns[1], spec);
    const def = /^([A-Za-z_$][\w$]*)\s*(,|$)/.exec(clause.trim()); if (def) out.set(def[1], spec);
    const br = /\{([^}]*)\}/.exec(clause);
    if (br) for (const part of br[1].split(',')) {
      const t = part.trim(); if (!t || t.startsWith('type ')) continue;
      const mm = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(t); if (mm) out.set(mm[2] ?? mm[1], `${spec}#${mm[1]}`);
    }
  }
  return out;
}
const _cb = new Map();
/** Bindings a change adds, drops or re-points (same name, other module or export). */
function changedBindings(C, H, p) {
  const k = `${C}..${H}:${p}`;
  if (!_cb.has(k)) {
    const a = importBindings(showAt(C, p)), b = importBindings(showAt(H, p)); const out = new Set();
    for (const [n, v] of a) if (b.get(n) !== v) out.add(n);
    for (const [n, v] of b) if (a.get(n) !== v) out.add(n);
    _cb.set(k, out);
  }
  return _cb.get(k);
}
// ── the rules ──────────────────────────────────────────────────────────────
// Returns null (reusable) or a reason. `split` adds the start-up arm; with it off
// this is tracegate.mjs invalidates() for one change set (no i18n/projected: backend).
// split: false = tracegate.mjs invalidates() for one change set (no i18n/projected:
// backend); 'proxy' = arm (a) only, a change seen only through start-up is absorbed;
// 'registry' = arms (a) + (b): an absorbed start-up change in p still counts when the
// test used, after start-up, a module p imports through functions start-up never ran
// and that are not measured dual-use (the reader side of a registry p writes to).
function judge(fp, C, H, ch, S, split) {
  if (split === 'kit') return judge(fp, C, H, ch, S, isKit(fp.testFile) ? false : 'proxy');
  if (split === 'kitimp') return judge(fp, C, H, ch, S, isKit(fp.testFile) ? false : 'imp');
  const p0 = prep(fp);
  let viaStartupRead = null;
  const regHit = (p) => {
    if (split !== 'registry' && split !== 'enum') return null;
    // 'enum' narrows the reader side to functions NAMED like enumerators (a heuristic:
    // the manifest design would record which registry entries a test read instead).
    const reader = (k) => split !== 'enum' || ENUM_RE.test(k.split('/').pop());
    for (const m of importsPlus(C, H, p, ch)) {
      if (!p0.loaded.has(m) || !S.loaded.has(m)) continue;
      const so = S.orig.get(m);
      if ((fp.keys[m] ?? []).some((k) => !(so?.has(k)) && !S.dualSet.has(`${m}#${k}`) && reader(k)) || p0.direct.has(m)) return `start-up change in ${p} feeds ${m}, used after start-up`;
    }
    return null;
  };
  for (const c of ch) {
    const p = c.path;
    if (p === fp.testFile) return 'the test file changed';
    // An ADDED file cannot be in the footprint taken BEFORE the commit (what a gate
    // would hold); the newest footprint lists it only because it was recorded later.
    // It reaches a test through a changed importer, which is in the same change set.
    if (p0.loaded.has(p) && c.st !== 'A') {
      if (!isAppSrc(p)) return `loaded module ${p}`;
      if (c.st === 'D') return `loaded module deleted ${p}`;
      if (p0.unmapped.has(p)) return `unmapped module ${p}`;
      const exec = fp.keys[p] ?? [];
      const sk = S.keys.get(p);
      const startupFile = !!split && S.loaded.has(p);
      // The proxy for "the test touched p after start-up".
      const post = () => exec.some((k) => !(sk?.has(k))) || p0.direct.has(p);
      let absorbed = false;
      for (const k of changedKeys(C, H, p)) {
        if (k === '<blank>' || k === '<import>') continue;
        if (k.startsWith('<import-old:') || k.startsWith('<import:') || k === '<top>') {
          if (startupFile && !post()) { absorbed = true; continue; }
          // 'imp': a value-import change reaches post-start-up code only through a binding
          // it adds, drops or re-points, and only in a function that names that binding.
          // A binding-free change (a side-effect import) changes what start-up evaluates.
          if (split === 'imp' && startupFile && k !== '<top>') {
            const names = changedBindings(C, H, p);
            const m = srcAt(H, p) ?? srcAt(C, p);
            if (!names.size || !exec.some((fk) => spanNames(m, fk).some((w) => names.has(w)))) { absorbed = true; continue; }
          }
          return `${k.startsWith('<import') ? 'import' : 'top-level'} change in ${p}`;
        }
        if (k.startsWith('<const:')) {
          const name = k.slice(7, -1);
          if (!p0.consts.has(`${p}::${name}`)) continue;
          // A non-exported constant is reachable only through p's own functions (post()) or
          // its top level (start-up); an exported one also through test code that names it.
          if (startupFile && !post() && !(p0.idents.has(name) && exportsName(H, p, name))) { absorbed = true; continue; }
          return `constant ${name} in ${p}`;
        }
        if (!exec.includes(k)) continue;
        if (split && sk?.has(k) && !post()) { absorbed = true; continue; }
        return `executed function ${k} in ${p}`;
      }
      if (absorbed) { const r = regHit(p); if (r) return r; }
      continue;
    }
    for (const r of p0.reads) {
      if (!(r === p || p.startsWith(r + '/'))) continue;
      // Start-up reads stay a dependence here (conservative); counted separately.
      if (split && S.reads.has(r)) { viaStartupRead ??= `start-up read ${p}`; break; }
      return `read input ${p}`;
    }
  }
  return viaStartupRead;
}
const reasonClass = (r) => r.replace(/ in .*| [^ ]*\/.*$/, '').replace(/^executed function .*/, 'executed function').replace(/^constant .*/, 'constant');

const ENUM_RE = /^(list|all|registered|enumerate|each|every|snapshot|catalog|describe|known|collect|build[A-Z]\w*(Catalog|Index|Table|Manifest)|get(All|Registered)|\w*(Ids|Names|Registry|Entries|Catalog)$)/;
const RULES = [['current', false], ['proxy', 'proxy'], ['split', 'registry'], ['splitEnum', 'enum'], ['proxyKit', 'kit'], ['proxyKitImp', 'kitimp']];
// 'kit': arm (a) for ordinary tests; a WHOLE-APP test (one that enumerates a registry:
// routes, stores, tools, exporters, ratchets, catalogs; matched on its source text)
// keeps today's rule. That is the ADR 1237 plan: such tests become manifest checks (E3).
const KIT_RE = /_router\.stack|router\.stack|routeTable|listRoutes|registered[A-Z]\w*\(|all[A-Z]\w*(Stores|Routes|Features|Tools|Nodes|Collections|Hooks|Exporters|Erasers)\(|list(Registered|All)[A-Z]?\w*\(|getRegistered\w*\(|\.registry\b|Registry\(\)|registry\.(list|all|entries|keys|values)\(|ratchet|catalog/;
const _kit = new Map();
const isKit = (testFile) => { if (!_kit.has(testFile)) { let t = ''; try { t = fs.readFileSync(path.join(ROOT, testFile), 'utf8'); } catch { /* gone */ } _kit.set(testFile, KIT_RE.test(t)); } return _kit.get(testFile); };
function score(fps, C, H, ch, S) {
  const total = { n: fps.size, ms: 0 };
  const acc = Object.fromEntries(RULES.map(([name]) => [name, { n: 0, ms: 0, why: {}, top: {}, viaStartupRead: 0, viaStartupReadMs: 0 }]));
  const g = ch.find((c) => GLOBAL.test(c.path) && !/\.(test|spec)\.tsx?$/.test(c.path));
  for (const fp of fps.values()) {
    const ms = fp.durationMs ?? 0; total.ms += ms;
    let curWhy = null;
    for (const [name, mode] of RULES) {
      const x = acc[name];
      const why = g ? `global input ${g.path}` : judge(fp, C, H, ch, S, mode);
      if (mode === false) curWhy = why;
      if (!why) continue;
      x.n++; x.ms += ms; const k = reasonClass(why); x.why[k] = (x.why[k] ?? 0) + 1; x.top[why] = (x.top[why] ?? 0) + 1;
      if (why.startsWith('start-up read')) { x.viaStartupRead++; x.viaStartupReadMs += ms; }
      if (!curWhy && !why.startsWith('start-up read')) throw new Error(`${name} selected what current did not: ${fp.testFile} @ ${H}: ${why}`);
    }
  }
  for (const x of Object.values(acc)) x.top = Object.entries(x.top).sort((p, q) => q[1] - p[1]).slice(0, 8);
  return { global: g?.path ?? null, total, ...acc };
}
const changeSet = (C, H) => git('diff', '--no-renames', '--name-status', C, H).trim().split('\n').filter(Boolean).map((l) => { const [st, p] = l.split('\t'); return { st, path: p }; });

function replay(o) {
  const S = loadStartup(o);
  const ref = o.ref && o.ref !== true ? o.ref : 'origin/main';
  const n = Number(o.commits && o.commits !== true ? o.commits : 50);
  const commits = git('log', '--first-parent', '--format=%H%x09%s', `-${n}`, ref, '--', LANE_DIR).trim().split('\n').map((l) => { const [h, ...s] = l.split('\t'); return { h, s: s.join('\t') }; });
  const fps = newestFootprints();
  if (o.dual && o.dual !== true) console.log('replay: corrected with measured dual-use keys');
  console.log(`replay: ${commits.length} first-parent commits on ${ref} touching ${LANE_DIR}; ${fps.size} test files with a v4 footprint; start-up set from ${S.head.slice(0, 9)}.`);
  const rows = [];
  for (const { h, s } of commits) {
    const C = `${h}^1`;
    const ch = changeSet(C, h);
    const r = score(fps, C, h, ch, S);
    rows.push({ commit: h, subject: s, changed: ch.length, ...r });
    const f = (x) => `${String(x.n).padStart(5)} (${(100 * x.n / r.total.n).toFixed(1).padStart(5)}% files, ${(100 * x.ms / r.total.ms).toFixed(1).padStart(5)}% time)`;
    console.log(`${h.slice(0, 9)} cur ${f(r.current)}  proxy ${f(r.proxy)}  split ${f(r.split)}  enum ${f(r.splitEnum)}  kit ${f(r.proxyKit)}${r.global ? `  GLOBAL ${r.global}` : ''}  ${s.slice(0, 50)}`);
  }
  const col = (sel) => rows.map(sel);
  const summary = {};
  for (const [name] of RULES) {
    const k = name;
    const fs_ = col((r) => 100 * r[k].n / r.total.n), ts_ = col((r) => 100 * r[k].ms / r.total.ms), ns = col((r) => r[k].n), ms = col((r) => r[k].ms);
    const nr = col((r) => r[k].n - r[k].viaStartupRead), tr = col((r) => 100 * (r[k].ms - r[k].viaStartupReadMs) / r.total.ms);
    summary[name] = {
      medianFiles: median(ns), p90Files: pct(ns, 0.9), medianFilesPct: median(fs_), p90FilesPct: pct(fs_, 0.9),
      medianTimeS: median(ms) / 1000, p90TimeS: pct(ms, 0.9) / 1000, medianTimePct: median(ts_), p90TimePct: pct(ts_, 0.9), meanTimePct: ts_.reduce((a, b) => a + b, 0) / ts_.length,
      // The same rule if a file selected ONLY through a start-up read (a pack manifest,
      // a schema) were absorbed too: the upper bound of what a manifest buys on reads.
      ifStartupReadsAbsorbed: { medianFiles: median(nr), p90Files: pct(nr, 0.9), medianTimePct: median(tr), p90TimePct: pct(tr, 0.9) },
    };
  }
  const tot = rows[0]?.total;
  summary.suite = { files: tot?.n, timeS: tot ? tot.ms / 1000 : 0 };
  summary.globalCommits = rows.filter((r) => r.global).length;
  console.log(JSON.stringify(summary, null, 1));
  if (o.out && o.out !== true) fs.writeFileSync(o.out, JSON.stringify({ summary, rows }, null, 1));
}

// ── misses: would the split rule have selected every real red? ────────────────
function misses(o) {
  const S = loadStartup(o);
  const dir = path.join(LEDGER, 'red');
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    let pk; try { pk = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (pk.lane !== 'backend') continue;
    for (const fl of pk.failed ?? []) {
      const real = fl.recheckAlone === 'failed' || fl.solo?.class === 'real';
      if (!real) continue;
      const row = { packet: pk.id, at: pk.at, head: pk.head, base: pk.base, file: fl.file, miss: !!fl.miss };
      let C, H;
      // The packet's own base is head^: for a train that is only the LAST car, so the
      // cause of the red can sit outside it. Judge against everything the tree adds to
      // main instead: the merge base with main (a train's main tip, a PR's fork point).
      try {
        H = git('rev-parse', `${pk.head}^{commit}`).trim();
        C = git('merge-base', H, o.main && o.main !== true ? o.main : 'origin/main').trim();
        if (C === H) C = git('rev-parse', `${pk.base}^{commit}`).trim();
      } catch { row.verdict = 'commit unavailable'; out.push(row); continue; }
      row.base = C;
      // The newest footprint recorded before the red, else the newest at all (structure proxy).
      const list = footprintsOf(fl.file);
      let fp = list.find((x) => x.recordedAt <= pk.at); row.fpFrom = 'before';
      if (!fp) { fp = list[0]; row.fpFrom = 'after'; }
      if (!fp) { row.verdict = 'no footprint (both rules run it)'; out.push(row); continue; }
      const ch = changeSet(C, H);
      const g = ch.find((c) => GLOBAL.test(c.path) && !/\.(test|spec)\.tsx?$/.test(c.path));
      if (g) { row.verdict = `global ${g.path} (both run)`; out.push(row); continue; }
      for (const [name, mode] of RULES) row[name] = judge(fp, C, H, ch, S, mode);
      const sel = (x) => !!x && !x.startsWith('start-up read') ? 'run' : x ? 'run (start-up read)' : 'skip';
      row.verdict = !row.current ? 'neither selects (not a split question)' : `proxy ${sel(row.proxy)}, split ${sel(row.split)}, enum ${sel(row.splitEnum)}, kit ${sel(row.proxyKit)}`;
      out.push(row);
    }
  }
  const tally = {}; for (const r of out) tally[r.verdict.replace(/ [^ ]*\/.*$/, '')] = (tally[r.verdict.replace(/ [^ ]*\/.*$/, '')] ?? 0) + 1;
  console.log(`real reds (failed alone), backend: ${out.length} file-packets`); console.log(tally);
  for (const r of out.filter((x) => / skip/.test(x.verdict ?? ''))) console.log(`${r.verdict}: ${r.packet} ${r.file}: current "${r.current}"${r.split ? `; split "${r.split}"` : ''}`);
  for (const r of out.filter((x) => x.verdict.startsWith('neither'))) console.log(`neither: ${r.packet} ${r.file} (tracegate miss=${r.miss})`);
  if (o.out && o.out !== true) fs.writeFileSync(o.out, JSON.stringify(out, null, 1));
}

const cmd = process.argv[2];
const o = args();
if (cmd === 'probe') probe(o);
else if (cmd === 'validate') validate(o);
else if (cmd === 'replay') replay(o);
else if (cmd === 'misses') misses(o);
else { console.error('usage: e1-replay.mjs probe|validate|replay|misses [options] (see the header)'); process.exit(2); }
