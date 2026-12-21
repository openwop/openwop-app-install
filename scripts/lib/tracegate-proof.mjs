// ADR 1237 P3 — Proofline: proofs that travel.
//
// A Tracegate footprint says which functions, constants, modules and files a test
// depended on. Until P3 its verdict could only be reused through a git DIFF from
// the commit it was recorded at, so a proof needed that commit in the local object
// database: a footprint from the other Mac's train, from a gc'd merge, or from the
// upstream repo (for an adopter) was "footprint commit unavailable" and ran.
//
// P3 adds a CONTENT proof beside each footprint. It is the footprint's inputs named
// by what they contain, not by where they came from:
//   tree    a blob: path → git object id (a content hash) at the recorded tree, for
//           every path the ingest's footprints loaded or read, plus the test files;
//   global  one digest of every lane-global input (lockfiles, vitest config, setup);
//   proj    for projected reads, the answer the projection gave at that tree;
//   mods/   per changed source module, the hash of the text each function, constant,
//           value import and top-level statement owns, keyed by the module's object
//           id. Shared by every footprint and every repo that has that exact file.
// A verdict is reusable on tree H when, for everything its footprint touched, the
// content at H is the same — the same rule invalidates() applies to a diff, judged
// on hashes. Object ids are content hashes, so the check needs no shared history:
// it holds on any worktree, either Mac, or an adopter repo whose files match.
//
// Every Tracegate safety rule holds unchanged here, and each has a witness in
// scripts/test-tracegate.mjs: a footprint older than MAX_AGE_HOURS is never reused
// (export, import and decide each check), a failed file's footprints are dropped
// AND tombstoned so no sync or import can bring an older green back, and ingest
// still refuses a moved tree (H101) before any proof is written.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { FULL_NAME_RE, foldName, formatFull, ownSealOk, parseFull } from './tracegate-full.mjs';
import { isLockfile, isPackageJson, keylessReason, lockDirsNeeded, packageKey, projectPackageJson, rootsFor } from './tracegate-pkgkey.mjs';

// Bump when model()'s owner attribution changes: a digest made under one rule must
// never be compared with one made under another.
// 2: ownerDigests hashes a separator after each run (review of #6688).
export const MODS_VERSION = 2;
// A footprint dated this far in the future (another machine's clock) is refused.
export const MAX_SKEW_MS = 10 * 60_000;
/**
 * ADR 1237, the remote prover: a verdict holds only on the os and cpu it was proven
 * on. Native bindings in node_modules (esbuild, rollup, sharp, …) differ per
 * platform and are not in any footprint, so the content proof cannot tell a
 * linux-x64 green from a darwin-arm64 one. A footprint records both; a missing pair
 * means "this machine" only for a footprint recorded HERE (no origin, i.e. before
 * this field existed), never for an imported one.
 */
export function platformMismatch(fp, platform = process.platform, arch = process.arch) {
  const p = fp.platform ?? (fp.origin ? null : platform), a = fp.arch ?? (fp.origin ? null : arch);
  return p === platform && a === arch ? null : `platform ${p ?? '?'}-${a ?? '?'} → ${platform}-${arch}`;
}
const SRC_RE = /\.tsx?$/;
const TEST_RE = /\.(test|spec)\.tsx?$/;

/**
 * @param {object} c  the host predictor's pieces (scripts/tracegate.mjs):
 *   root, ledger, host, fpVersion, maxAgeHours(), nowMs(), model(src, file),
 *   putBlob(v), getBlob(h), testDir(lane, file), keepPerTest
 */
export function makeProof(c) {
  const git = (args, opts = {}) => execFileSync('git', ['-C', c.root, ...args], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'], ...opts });
  const gz = (o) => zlib.gzipSync(JSON.stringify(o));
  const ungz = (p) => JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8'));
  const writeAtomic = (p, buf) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, p);
  };

  // ── tree object ids ────────────────────────────────────────────────────────
  const _trees = new Map();
  /** path → object id for every blob AND tree at commit-ish H (a directory read is its tree id). */
  function treeOids(H) {
    let m = _trees.get(H);
    if (m) return m;
    m = new Map();
    m.trees = new Set();
    const out = git(['ls-tree', '-r', '-t', '-z', '--full-tree', H]);
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const meta = rec.slice(0, tab).split(' ');
      const p = rec.slice(tab + 1);
      m.set(p, meta[2]);
      if (meta[1] === 'tree') m.trees.add(p);
    }
    _trees.set(H, m);
    return m;
  }
  const catBlob = (oid) => { try { return git(['cat-file', 'blob', oid]); } catch { return null; } };

  /**
   * One digest over every lane-global input, as invalidates() reads them: the
   * blobs matching the lane's `global` pattern, test files there excepted. Trees
   * are skipped (a directory's id would fold its test files back in).
   */
  function globalDigest(ln, oids) {
    const h = crypto.createHash('sha256');
    for (const p of [...oids.keys()].sort()) {
      if (oids.trees.has(p) || !ln.global.test(p) || TEST_RE.test(p)) continue;
      h.update(`${p}\0${oids.get(p)}\n`);
    }
    return h.digest('hex').slice(0, 32);
  }
  /**
   * P3b: the global digest for a footprint that carries a PACKAGE key. Lockfiles
   * leave it (the package key judges what a test can reach in them), and each
   * package.json counts by projectPackageJson (metadata and dependency maps out).
   */
  function globalDigest2(ln, oids, textOf) {
    const h = crypto.createHash('sha256');
    for (const p of [...oids.keys()].sort()) {
      if (oids.trees.has(p) || !ln.global.test(p) || TEST_RE.test(p) || isLockfile(p)) continue;
      if (isPackageJson(p)) { const t = textOf(p, oids.get(p)); h.update(`${p}\0pkg:${t === null ? 'absent' : projectPackageJson(t)}\n`); continue; }
      h.update(`${p}\0${oids.get(p)}\n`);
    }
    return h.digest('hex').slice(0, 32);
  }
  // The lockfiles packages resolve through: EVERY package-lock.json in the tree. A
  // root resolves through the ones above its importer (lockChain), so a frontend test
  // that loads backend sources resolves their packages through the backend lockfile.
  const lockPath = (d) => (d ? `${d}/package-lock.json` : 'package-lock.json');
  const lockDirsFor = (oids) => [...oids.keys()].filter((p) => !oids.trees.has(p) && isLockfile(p) && !p.includes('node_modules/')).map((p) => (p === 'package-lock.json' ? '' : p.slice(0, -'/package-lock.json'.length))).sort();
  const _lockDirs = new WeakMap();
  const lockDirsAt = (oids) => { let v = _lockDirs.get(oids); if (!v) _lockDirs.set(oids, (v = lockDirsFor(oids))); return v; };
  const _locks = new Map();
  function locksAt(dirs, oids) {
    const out = {};
    for (const d of dirs) {
      const oid = oids.get(lockPath(d));
      if (!oid) { out[d] = null; continue; }
      if (!_locks.has(oid)) { let j; try { j = JSON.parse(catBlob(oid)); } catch { j = { unparseable: true }; /* present but unreadable → opaque in packageKey */ } if (j === null) j = { unparseable: true }; _locks.set(oid, j); }
      out[d] = _locks.get(oid);
    }
    return out;
  }
  const _pkgKeys = new Map();
  /**
   * The package key of a roots blob against a tree's lockfiles (cached per pair).
   * Opaque (a workspace link it cannot follow) reads `keyless:…`, which never equals
   * a recorded key.
   */
  function pkgDigest(ln, rootsBlob, oids) {
    const roots = c.getBlob(rootsBlob);
    const dirs = lockDirsNeeded(roots, lockDirsAt(oids));
    const k = `${rootsBlob}\0${dirs.map((d) => `${d}=${oids.get(lockPath(d)) ?? '-'}`).join(',')}`;
    if (!_pkgKeys.has(k)) _pkgKeys.set(k, packageKey(roots, locksAt(dirs, oids)).digest);
    return _pkgKeys.get(k);
  }
  const blobText = (p, oid) => (oid ? catBlob(oid) : null);
  const _has = new Map();
  /**
   * Is commit C in this repository's object database? true / false, or null when git
   * could not say (an error, a malformed id). null is NOT "foreign": the caller then
   * takes the stricter diff rule, whose whole-lockfile check runs first.
   */
  function hasCommit(C) {
    if (_has.has(C)) return _has.get(C);
    if (typeof C !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(C)) return null;
    let v = null;
    try { git(['rev-parse', '--verify', '--quiet', `${C}^{commit}`]); v = true; } catch (e) { v = e?.status === 1 ? false : null; }
    if (v !== null) _has.set(C, v);
    return v;
  }

  // ── per-module owner digests (mods/v<N>/<oid>.<ext>.json.gz) ────────────────
  const modPath = (oid, file) => path.join(c.ledger, 'mods', `v${MODS_VERSION}`, oid.slice(0, 2), `${oid}.${file.endsWith('.tsx') ? 'tsx' : 'ts'}.json.gz`);
  const _mods = new Map();
  function readMod(oid, file) {
    const k = oid + file.slice(-4);
    if (_mods.has(k)) return _mods.get(k);
    let v = null; try { v = ungz(modPath(oid, file)); } catch { /* not recorded */ }
    _mods.set(k, v);
    return v;
  }
  /** Owner digests of the module with object id `oid`; computed (and cached in memory) when absent. */
  const readText = (p) => () => fs.readFileSync(path.join(c.root, p), 'utf8');
  // `local`: never read mods/ (which sync and import fill from other ledgers);
  // the CURRENT tree's digests are always computed here (review of #6688).
  const _local = new Map();
  function modDigests(oid, file, { write = false, text = null, local = false } = {}) {
    const lk = oid + file.slice(-4);
    if (local && _local.has(lk)) return _local.get(lk);
    let v = local ? null : readMod(oid, file);
    if (v) return v;
    const src = typeof text === 'function' ? text() : text ?? catBlob(oid);
    if (src === null) return null;
    v = c.model(src, file).ownerDigests();
    _local.set(lk, v);
    if (!local) _mods.set(lk, v);
    if (write) { const p = modPath(oid, file); if (!fs.existsSync(p)) writeAtomic(p, gz(v)); }
    return v;
  }

  // ── ingest side ────────────────────────────────────────────────────────────
  // The tree blob is the WHOLE tree at H (path → object id, blobs and directories),
  // one per tree: ~16k entries, ~0.6 MB gzipped, shared by every footprint of the
  // ingest and by both lanes (putBlob is content-addressed). A per-footprint list
  // would cost ~80 KB × 3,700 files per run.
  let _ingest = null;
  function proofForIngest(ln, H) {
    if (_ingest?.H === H && _ingest.lane === ln.name) return _ingest.proof;
    if (H !== git(['rev-parse', 'HEAD']).trim()) throw new Error('proofForIngest: H is not HEAD');
    const oids = treeOids(H);
    const tree = {}; for (const p of [...oids.keys()].sort()) tree[p] = oids.get(p);
    _ingest = { H, lane: ln.name, proof: { tree: c.putBlob(tree), global: globalDigest(ln, oids), global2: globalDigest2(ln, oids, blobText) } };
    return _ingest.proof;
  }
  /**
   * P3b: the footprint's package roots (a shared blob) and its package key at H (the
   * working tree is H). `rec` holds the raw recorder fields { packages, pkgReads,
   * pkgUnmapped }. A footprint the static read cannot bound (keylessReason) gets
   * `{ pkgKeyless: reason }` and no key, so it keeps the whole-lockfile rule.
   */
  const _wtText = { H: null, m: new Map() };
  function packageProof(ln, H, loaded, rec = {}) {
    const oids = treeOids(H);
    // One read per file per ingest (the tree is fixed at H, H101): the same string
    // instance lets the package key's per-file analysis cache hit by pointer.
    if (_wtText.H !== H) { _wtText.H = H; _wtText.m = new Map(); }
    const textOf = (f) => { if (!_wtText.m.has(f)) { let t = null; try { t = fs.readFileSync(path.join(c.root, f), 'utf8'); } catch { /* unreadable */ } _wtText.m.set(f, t); } return _wtText.m.get(f); };
    const why = keylessReason(ln, loaded, textOf, rec, lockDirsAt(oids));
    if (why) return { pkgKeyless: why };
    const roots = c.putBlob(rootsFor(ln, loaded, textOf, rec.packages ?? [], rec.pkgReads));
    const pkgs = pkgDigest(ln, roots, oids);
    if (pkgs.startsWith('keyless:')) return { pkgKeyless: 'package key uncomputable (a lockfile it cannot read, or a workspace link it cannot follow)' };
    return { roots, pkgs };
  }
  /** Owner digests for every source module a footprint loaded, so another tree can compare against them. */
  function recordMods(ln, H, loaded) {
    const oids = treeOids(H);
    for (const p of loaded) {
      const oid = oids.get(p);
      if (!oid || !SRC_RE.test(p) || TEST_RE.test(p) || !p.startsWith(ln.dir + '/src/')) continue;
      // The working tree IS H here (ingest refused a dirty tree, H101), so read the
      // file instead of spawning `git cat-file` once per module.
      try { modDigests(oid, p, { write: true, text: readText(p) }); } catch { /* no digest → an edit to that module runs the file */ }
    }
  }

  // ── decide side: invalidates(), judged on content ──────────────────────────
  /** null if the footprint's verdict holds on tree H by content, else the reason. */
  function invalidatesContent(ln, testFile, fp, H, nodeVersion, lock) {
    if (fp.v !== c.fpVersion) return 'footprint format changed';
    if (fp.subprocess !== false) return 'opaque subprocess input';
    if (fp.node !== nodeVersion) return `node ${fp.node} → ${nodeVersion}`;
    { const pm = platformMismatch(fp); if (pm) return pm; }
    // P3b: a footprint with a package key is judged by the packages it can reach,
    // not by the whole lockfile; one without keeps the lockfile hash.
    const byPkg = !!(fp.proof?.pkgs && fp.proof.roots && fp.proof.global2);
    if (!byPkg && fp.lock !== lock) return 'lockfile changed';
    const ageH = (c.nowMs() - Date.parse(fp.recordedAt)) / 3_600_000;
    if (!(ageH <= c.maxAgeHours())) return `footprint older than ${c.maxAgeHours()} h (time-dependent tests)`;
    if (!fp.proof?.tree || !fp.proof.global) return 'no content proof';
    let then, loaded, reads;
    try { then = c.getBlob(fp.proof.tree); loaded = c.getBlob(fp.loaded); reads = c.getBlob(fp.reads); } catch { return 'footprint blob missing'; }
    const now = treeOids(H);
    if (byPkg) {
      if (globalDigest2(ln, now, blobText) !== fp.proof.global2) return 'global input changed (content)';
      let pk; try { pk = pkgDigest(ln, fp.proof.roots, now); } catch { return 'footprint blob missing'; }
      // An opaque closure (keyless:…) never proves anything, even if it matches.
      if (pk.startsWith('keyless:')) return 'a package it can reach changed (package key opaque here)';
      if (pk !== fp.proof.pkgs) return 'a package it can reach changed (package key)';
    } else if (globalDigest(ln, now) !== fp.proof.global) return 'global input changed (content)';
    // A path git does not track is null on both sides: as in invalidates(), which
    // diffs commits, an untracked file can never invalidate (the same blind spot).
    const at = (p) => now.get(p) ?? null;
    const was = (p) => then[p] ?? null;
    if (was(testFile) === null) return 'no content proof for the test file';
    if (was(testFile) !== at(testFile)) return 'the test file changed';
    const loadedSet = new Set(loaded);
    const consts = new Set(fp.consts);
    for (const p of loaded) {
      const w = was(p), is = at(p);
      if (w === is) continue;
      const isSrc = p.startsWith(ln.dir + '/src/') && SRC_RE.test(p) && !TEST_RE.test(p);
      if (!isSrc) return `loaded module ${p}`;
      if (is === null) return `loaded module deleted ${p}`;
      if (w === null) return `loaded module ${p}`;
      if ((fp.unmapped ?? []).includes(p)) return `unmapped module ${p}`;
      const before = readMod(w, p);
      if (!before) return `no owner digests for ${p} at its recorded content`;
      const after = modDigests(is, p, { local: true });
      if (!after) return `loaded module ${p} unreadable`;
      const why = ownerChange(p, before, after, fp.keys[p] ?? [], consts);
      if (why) return why;
    }
    const proj = fp.proof.proj ?? {};
    for (const r of reads) {
      if (loadedSet.has(r)) continue;
      if (was(r) === at(r)) continue;
      const answer = c.projectedAnswer?.(ln, r);
      if (answer && r in proj && was(r) !== null && at(r) !== null) {
        if (answer(testFile, catBlob(at(r))) !== proj[r]) return `projected input ${r} (its answer for this test changed)`;
        continue;
      }
      return `read input ${r}`;
    }
    return null;
  }
  /** invalidates()'s per-key rules over two owner-digest records. */
  function ownerChange(p, before, after, exec, consts) {
    const names = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const k of [...names].sort()) {
      if (before[k] === after[k]) continue;
      if (k.startsWith('<import:')) return `value import ${k.slice(8, -1)} added, removed or changed in ${p}`;
      if (k === '<top>') return `top-level change in ${p}`;
      if (k.startsWith('<const:')) { if (consts.has(`${p}::${k.slice(7, -1)}`)) return `constant ${k.slice(7, -1)} in ${p}`; continue; }
      if (exec.includes(k)) return `executed function ${k} in ${p}`;
    }
    return null;
  }

  // ── tombstones: a red verdict outlives every copy of an older green ─────────
  // dropFps deletes this ledger's footprints for a failed file; a sync or an import
  // could bring an OLDER green back from elsewhere. The tombstone travels with
  // them, and readFps ignores every footprint recorded at or before it.
  const tombDir = (lane, testFile) => path.join(c.ledger, 'tomb', lane, path.basename(c.testDir(lane, testFile)));
  function tombstone(lane, testFile, why = 'failed') {
    const at = new Date(c.nowMs()).toISOString();
    try { writeAtomic(path.join(tombDir(lane, testFile), `${at.replace(/[:.]/g, '-')}-${c.host}.json`), JSON.stringify({ testFile, at, host: c.host, why })); } catch { /* best effort: dropFps still removed ours */ }
  }
  /** The newest tombstone's time (−∞ if none); `upTo` ignores later ones (a replay sees only its past). */
  function tombAt(lane, testFile, upTo = Infinity) {
    let best = -Infinity;
    let names = []; try { names = fs.readdirSync(tombDir(lane, testFile)); } catch { return best; }
    for (const n of names) { try { const t = Date.parse(JSON.parse(fs.readFileSync(path.join(tombDir(lane, testFile), n), 'utf8')).at); if (t > best && t <= upTo) best = t; } catch { /* torn */ } }
    return best;
  }

  // ── the shared store: export / import ──────────────────────────────────────
  // A store is a directory (or a gs:// prefix staged through one) laid out like the
  // ledger: fp/, blobs/, mods/, tomb/, the exporter's full-<host>.tsv and STORE.json. Everything in it is
  // content-addressed or append-only, so stores union safely: nothing is ever
  // overwritten or deleted by an exchange.
  const fpBlobs = (fp) => [fp.loaded, fp.reads, fp.proof?.tree, fp.proof?.roots, fp.i18n?.keys, fp.boot?.only].filter(Boolean);
  const isGs = (s) => /^gs:\/\//.test(s);
  const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  // Bounded like the remote prover's own calls (OPENWOP_TRACEGATE_REMOTE_TIMEOUT_S):
  // a hung upload must not hold a daemon tick.
  function gcloud(args) { execFileSync(process.env.OPENWOP_TRACEGATE_GCLOUD || 'gcloud', args, { stdio: ['ignore', 'inherit', 'inherit'], timeout: 1000 * Number(process.env.OPENWOP_TRACEGATE_REMOTE_TIMEOUT_S || 180) }); }
  function stagingFor(uri) { return path.join(c.ledger, 'store-staging', crypto.createHash('sha256').update(uri).digest('hex').slice(0, 16)); }
  // Atomic: a reader (a gate's decide) never sees a half-copied blob or digest.
  const copyIfAbsent = (from, to) => {
    if (fs.existsSync(to) || !fs.existsSync(from)) return false;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const tmp = `${to}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.copyFileSync(from, tmp); fs.renameSync(tmp, to);
    return true;
  };
  const listFps = (base) => {
    const out = [];
    for (const lane of safeDir(path.join(base, 'fp'))) for (const td of safeDir(path.join(base, 'fp', lane))) for (const n of safeDir(path.join(base, 'fp', lane, td))) if (n.endsWith('.json.gz')) out.push({ lane, td, n });
    return out;
  };

  /** Copy every footprint that could still prove something, with what it needs, to a store. */
  function exportStore(o) {
    const to = o.to; if (!to || to === true) throw new Error('export needs --to <dir|gs://bucket/prefix>');
    const dest = isGs(to) ? stagingFor(to) : path.resolve(to);
    const maxH = Math.min(Number(o['max-age-h'] ?? c.maxAgeHours()), c.maxAgeHours());
    let fps = 0, skipped = 0, files = 0;
    for (const { lane, td, n } of listFps(c.ledger)) {
      if (o.lane && o.lane !== true && o.lane !== lane) continue;
      let fp; try { fp = ungz(path.join(c.ledger, 'fp', lane, td, n)); } catch { continue; }
      const ageH = (c.nowMs() - Date.parse(fp.recordedAt)) / 3_600_000;
      if (fp.v !== c.fpVersion || !fp.proof || !(ageH <= maxH) || Date.parse(fp.recordedAt) <= tombAt(lane, fp.testFile)) { skipped++; continue; }
      for (const b of fpBlobs(fp)) files += copyIfAbsent(path.join(c.ledger, 'blobs', b + '.json.gz'), path.join(dest, 'blobs', b + '.json.gz'));
      try {
        const tree = c.getBlob(fp.proof.tree);
        for (const p of c.getBlob(fp.loaded)) { const oid = tree[p]; if (oid && SRC_RE.test(p)) files += copyIfAbsent(modPath(oid, p), path.join(dest, path.relative(c.ledger, modPath(oid, p)))); }
      } catch { /* the importer re-checks */ }
      files += copyIfAbsent(path.join(c.ledger, 'fp', lane, td, n), path.join(dest, 'fp', lane, td, n));
      fps++;
    }
    for (const lane of safeDir(path.join(c.ledger, 'tomb'))) for (const td of safeDir(path.join(c.ledger, 'tomb', lane))) for (const n of safeDir(path.join(c.ledger, 'tomb', lane, td))) {
      files += copyIfAbsent(path.join(c.ledger, 'tomb', lane, td, n), path.join(dest, 'tomb', lane, td, n));
    }
    // The manifest: every footprint and tombstone this store holds that is still
    // valid, with its sha256. An importer takes only what it lists, and checks each
    // hash (ADR 1237, the remote prover). A footprint past the age limit is pruned
    // from a staging directory so the manifest never lists it.
    const listedFiles = {};
    for (const { lane, td, n } of listFps(dest)) {
      const rel = path.join('fp', lane, td, n), abs = path.join(dest, rel);
      let fp; try { fp = ungz(abs); } catch { continue; }
      if (!((c.nowMs() - Date.parse(fp.recordedAt)) / 3_600_000 <= maxH) || Date.parse(fp.recordedAt) <= tombAt(lane, fp.testFile)) { if (isGs(to)) fs.rmSync(abs, { force: true }); continue; }
      listedFiles[rel] = sha256File(abs);
    }
    // This host's complete FULL runs travel too (ADR 0880 D8; user decision
    // 2026-12-19): only full-<this host>.tsv, which import never writes, so rows
    // another host's import brought here are never re-exported as ours. Rows past
    // the age limit stay home. The importer applies no trust: lib/tracegate-full.mjs
    // judges each foreign row on read, exactly as for the SSH sync.
    const fullName = `full-${c.host}.tsv`;
    let fullRows = 0;
    for (const n of safeDir(dest)) if (FULL_NAME_RE.test(n) && n !== fullName && isGs(to)) fs.rmSync(path.join(dest, n), { force: true });
    {
      // Only a SEALED log is ours to speak for (lib/tracegate-full.mjs): an unsealed
      // or changed one may hold rows an import or sync put there.
      let rows = []; try { if (ownSealOk(c.ledger, c.host)) rows = parseFull(fs.readFileSync(path.join(c.ledger, fullName), 'utf8')); } catch { /* no full run yet */ }
      rows = rows.filter((r) => { const t = Date.parse(r.at); return Number.isFinite(t) && (c.nowMs() - t) / 3_600_000 <= maxH; });
      if (rows.length) { writeAtomic(path.join(dest, fullName), formatFull(rows)); listedFiles[fullName] = sha256File(path.join(dest, fullName)); fullRows = rows.length; }
      else fs.rmSync(path.join(dest, fullName), { force: true });
    }
    const meta = { format: 1, modsVersion: MODS_VERSION, fpVersion: c.fpVersion, exportedAt: new Date(c.nowMs()).toISOString(), host: c.host, node: process.version, platform: process.platform, arch: process.arch, files: listedFiles };
    if (isGs(to)) {
      // gs:// publishes ATOMICALLY: the content first, STORE.json (the manifest)
      // LAST, so a reader that finds a manifest finds everything it lists.
      fs.rmSync(path.join(dest, 'STORE.json'), { force: true });
      const metaPath = `${dest}.STORE.json`;
      writeAtomic(metaPath, JSON.stringify(meta, null, 1) + '\n');
      const base = to.replace(/\/+$/, '');
      gcloud(['storage', 'rsync', '-r', dest, base]);
      gcloud(['storage', 'cp', metaPath, `${base}/STORE.json`]);
    } else writeAtomic(path.join(dest, 'STORE.json'), JSON.stringify(meta, null, 1) + '\n');
    console.log(`tracegate export: ${fps} footprint(s) to ${to} (${files} new file(s)); ${skipped} not exported (older than ${maxH} h, tombstoned, an old format, or no content proof); ${fullRows} full-run row(s).`);
    return { fps, skipped, files, fullRows };
  }

  /**
   * Take a store's footprints into this ledger. Tombstones come first, so a red
   * recorded anywhere beats every older green. A footprint is refused when it is
   * past the age limit, dated in the future, older than a tombstone, of another
   * format, without a content proof, or missing a blob it needs. An accepted one
   * keeps its recordedAt (the age limit runs from when it was PROVEN) and gains
   * `origin`, so a miss on it names where it came from.
   */
  function importStore(o) {
    const from = o.from; if (!from || from === true) throw new Error('import needs --from <dir|gs://bucket/prefix>');
    const src = isGs(from) ? stagingFor(from) : path.resolve(from);
    if (isGs(from)) { fs.mkdirSync(src, { recursive: true }); gcloud(['storage', 'rsync', '-r', from.replace(/\/+$/, ''), src]); }
    let meta = o.manifest ?? {}; if (!o.manifest) try { meta = JSON.parse(fs.readFileSync(path.join(src, 'STORE.json'), 'utf8')); } catch { /* checked below */ }
    if (meta.format !== 1) throw new Error(`import: ${from} is not a Tracegate proof store (no STORE.json format 1)`);
    const origin = (o.origin && o.origin !== true ? o.origin : null) ?? meta.host ?? 'store';
    // Owner digests from another model version would be compared against ours: take
    // none (a footprint without them runs wherever a loaded module differs).
    const modsOk = meta.modsVersion === MODS_VERSION;
    let tombs = 0;
    for (const lane of safeDir(path.join(src, 'tomb'))) for (const td of safeDir(path.join(src, 'tomb', lane))) for (const n of safeDir(path.join(src, 'tomb', lane, td))) {
      tombs += copyIfAbsent(path.join(src, 'tomb', lane, td, n), path.join(c.ledger, 'tomb', lane, td, n));
    }
    const refused = { age: 0, future: 0, tomb: 0, format: 0, proof: 0, blob: 0, present: 0, mods: 0, unlisted: 0, hash: 0, platform: 0, fullOwn: 0, fullHost: 0 };
    // `o.manifest` (the remote prover): take only the footprints it lists, each with
    // the hash it lists. Anything else is from a later, unfinished publish.
    // A store written since the manifest existed carries one in STORE.json itself.
    const listed = meta.files ?? null;
    let taken = 0;
    const touched = new Set();
    for (const { lane, td, n } of listFps(src)) {
      if (o.lane && o.lane !== true && o.lane !== lane) continue;
      const destDir = path.join(c.ledger, 'fp', lane, td);
      if (fs.existsSync(path.join(destDir, n))) { refused.present++; continue; }
      let fp; try { fp = ungz(path.join(src, 'fp', lane, td, n)); } catch { refused.format++; continue; }
      const t = Date.parse(fp.recordedAt);
      if (fp.v !== c.fpVersion || fp.lane !== lane || path.basename(c.testDir(lane, fp.testFile ?? '')) !== td) { refused.format++; continue; }
      if (!fp.proof?.tree || !fp.proof.global) { refused.proof++; continue; }
      if (platformMismatch({ ...fp, origin: fp.origin ?? origin })) { refused.platform++; continue; }
      if (!(t <= c.nowMs() + MAX_SKEW_MS)) { refused.future++; continue; }
      if (!((c.nowMs() - t) / 3_600_000 <= c.maxAgeHours())) { refused.age++; continue; }
      if (t <= tombAt(lane, fp.testFile)) { refused.tomb++; continue; }
      // After the safety checks, so a refusal names its real reason.
      if (listed) {
        const rel = path.join('fp', lane, td, n);
        if (!(rel in listed)) { refused.unlisted++; continue; }
        if (sha256File(path.join(src, rel)) !== listed[rel]) { refused.hash++; continue; }
      }
      const need = fpBlobs(fp);
      if (!need.every((b) => fs.existsSync(path.join(src, 'blobs', b + '.json.gz')) || fs.existsSync(path.join(c.ledger, 'blobs', b + '.json.gz')))) { refused.blob++; continue; }
      for (const b of need) copyIfAbsent(path.join(src, 'blobs', b + '.json.gz'), path.join(c.ledger, 'blobs', b + '.json.gz'));
      try {
        const tree = c.getBlob(fp.proof.tree);
        for (const p of c.getBlob(fp.loaded)) { const oid = tree[p]; if (!(oid && SRC_RE.test(p))) continue; if (!modsOk) { refused.mods++; continue; } copyIfAbsent(path.join(src, path.relative(c.ledger, modPath(oid, p))), modPath(oid, p)); }
      } catch { /* decide() runs a file whose proof it cannot read */ }
      writeAtomic(path.join(destDir, n), gz({ ...fp, origin: fp.origin ?? origin }));
      touched.add(destDir);
      taken++;
    }
    // Keep the newest KEEP_PER_TEST by when each was PROVEN (writeFp trims by
    // mtime, which an import would make look newest).
    for (const d of touched) {
      const all = safeDir(d).filter((f) => f.endsWith('.json.gz')).map((f) => { try { return { f, t: Date.parse(ungz(path.join(d, f)).recordedAt) }; } catch { return { f, t: -Infinity }; } }).sort((a, b) => b.t - a.t);
      for (const x of all.slice(c.keepPerTest)) { try { fs.rmSync(path.join(d, x.f)); } catch { /* raced */ } }
    }
    // The exporting host's complete FULL runs (ADR 0880 D8; user decision
    // 2026-12-19). Taken only as full-<exporter>.tsv: never under our own name (our
    // rows are trusted unconditionally, so a foreign row written there would skip
    // the soundness rule), and never a third host's file (a store speaks only for
    // the host that wrote it). Rows are unioned into that file; whether one may
    // reset a lane's 24 h clock is decided on READ by lib/tracegate-full.mjs.
    let fullRows = 0;
    for (const n of safeDir(src)) {
      if (!FULL_NAME_RE.test(n)) continue;
      // Case-folded (review of #7091): on APFS a case-variant of our name IS our file.
      if (foldName(n) === foldName(`full-${c.host}.tsv`) || foldName(meta.host) === foldName(c.host)) { refused.fullOwn++; continue; }
      // ASCII only: APFS also folds non-ASCII letters (U+017F long s, the Kelvin
      // sign) onto ASCII ones, which toLowerCase does not model.
      if (!/^[A-Za-z0-9_-]+$/.test(meta.host ?? '') || foldName(n) !== foldName(`full-${meta.host}.tsv`)) { refused.fullHost++; continue; }
      if (listed) {
        if (!(n in listed)) { refused.unlisted++; continue; }
        if (sha256File(path.join(src, n)) !== listed[n]) { refused.hash++; continue; }
      }
      let incoming = []; try { incoming = parseFull(fs.readFileSync(path.join(src, n), 'utf8')); } catch { refused.format++; continue; }
      const dest = path.join(c.ledger, n); // n matched the ASCII FULL_NAME_RE
      let have = []; try { have = parseFull(fs.readFileSync(dest, 'utf8')); } catch { /* first */ }
      const key = (r) => `${r.at}\t${r.lane}\t${r.head}`;
      const byKey = new Map(have.map((r) => [key(r), r]));
      let added = 0;
      for (const r of incoming) {
        if (!Number.isFinite(Date.parse(r.at)) || !/^[a-z][a-z0-9_-]*$/.test(r.lane ?? '')) { refused.format++; continue; }
        const was = byKey.get(key(r));
        if (!was) { byKey.set(key(r), r); added++; } else if (!was.tree && r.tree) was.tree = r.tree;
      }
      const all = [...byKey.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const text = formatFull(all);
      let old = null; try { old = fs.readFileSync(dest, 'utf8'); } catch { /* first */ }
      if (text !== old) writeAtomic(dest, text);
      fullRows += added;
    }
    const r = Object.entries(refused).filter(([, v]) => v).map(([k, v]) => `${v} ${k}`).join(', ');
    console.log(`tracegate import: ${taken} footprint(s) from ${from} (origin ${origin}); ${tombs} tombstone(s); ${fullRows} new full-run row(s)${r ? `; refused: ${r}` : ''}.`);
    return { taken, tombs, refused, origin, fullRows };
  }

  /** The projected answers a footprint's reads had at the ingest tree (H101: the working tree IS H). */
  function projAnswers(ln, testFile, reads) {
    const out = {};
    for (const r of reads) {
      const answer = c.projectedAnswer?.(ln, r);
      if (!answer) continue;
      let text = null; try { text = fs.readFileSync(path.join(c.root, r), 'utf8'); } catch { /* absent */ }
      out[r] = answer(testFile, text);
    }
    return out;
  }

  return { treeOids, globalDigest, globalDigest2, pkgDigest, hasCommit, packageProof, proofForIngest, recordMods, projAnswers, invalidatesContent, tombstone, tombAt, exportStore, importStore, modDigests };
}

function safeDir(d) { try { return fs.readdirSync(d); } catch { return []; } }
