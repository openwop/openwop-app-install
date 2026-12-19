#!/usr/bin/env node
// ADR 1237 P3b measurement (read-only): for each footprint in this ledger, would it
// carry a package key (keyed share), and is its key at an adopter's lockfiles equal
// to the key at upstream's? Under the old lockfile-hash key the answer is "no" for
// every file.
//
// Files are read at the footprint's OWN commit (git), falling back to the working
// tree only for files git does not track there (generated modules: run the lane's
// generators first). A footprint whose commit this repository lacks was recorded by
// another repository sharing the ledger: it is counted as foreign and skipped.
// Ledger footprints predate the recorder's pkgReads, so pkgReads is taken as empty:
// an upper bound on the keyed share (a real recording can only add keyless causes
// through an unmapped node_modules read).
// Usage: node scripts/proofline/p3b-pkgkey-measure.mjs [--lane backend|frontend] [--adopter /abs/checkout …] [--json]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { keylessReason, packageKey, rootsFor } from '../lib/tracegate-pkgkey.mjs';
const argv = process.argv.slice(2);
const adopters = argv.flatMap((a, i) => (a === '--adopter' ? [argv[i + 1]] : []));
const laneName = argv.includes('--lane') ? argv[argv.indexOf('--lane') + 1] : 'backend';
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
const ledger = process.env.OPENWOP_TRACEGATE_LEDGER || path.join(path.resolve(root, git(['rev-parse', '--git-common-dir']).trim()), 'tracegate');
const ln = { name: laneName, dir: laneName === 'frontend' ? 'frontend/react' : 'backend/typescript' };
const ungz = (p) => JSON.parse(zlib.gunzipSync(fs.readFileSync(p)));
const blob = (h) => ungz(path.join(ledger, 'blobs', `${h}.json.gz`));
const lockDirsIn = (dir) => ['', 'backend/typescript', 'frontend/react'].filter((d) => fs.existsSync(path.join(dir, d, 'package-lock.json')));
const locksIn = (dir) => Object.fromEntries(lockDirsIn(dir).map((d) => [d, JSON.parse(fs.readFileSync(path.join(dir, d, 'package-lock.json'), 'utf8'))]));
const up = locksIn(root);
const ad = adopters.map((a) => ({ a, locks: locksIn(a) }));
const hasCommit = new Map();
const present = (c) => { if (!hasCommit.has(c)) { let ok = false; try { git(['cat-file', '-e', `${c}^{commit}`]); ok = true; } catch { /* absent */ } hasCommit.set(c, ok); } return hasCommit.get(c); };
const trees = new Map();
const treeAt = (c) => {
  if (!trees.has(c)) {
    const m = new Map();
    for (const rec of git(['ls-tree', '-r', '-z', '--full-tree', c]).split('\0')) { if (!rec) continue; const tab = rec.indexOf('\t'); m.set(rec.slice(tab + 1), rec.slice(0, tab).split(' ')[2]); }
    trees.set(c, m);
  }
  return trees.get(c);
};
const blobs = new Map();
const blobText = (oid) => { if (!blobs.has(oid)) { let t = null; try { t = git(['cat-file', 'blob', oid]); } catch { /* unreadable */ } blobs.set(oid, t); } return blobs.get(oid); };
const work = new Map();
const workText = (f) => { if (!work.has(f)) { let t = null; try { t = fs.readFileSync(path.join(root, f), 'utf8'); } catch { /* absent */ } work.set(f, t); } return work.get(f); };
const fpDir = path.join(ledger, 'fp', ln.name);
const res = { footprints: 0, foreign: 0, keyed: 0, keyless: 0, keylessBy: {}, keylessFiles: {}, sizes: [], unresolvedRoots: 0, same: Object.fromEntries(adopters.map((a) => [a, 0])) };
for (const t of fs.readdirSync(fpDir)) {
  const fps = fs.readdirSync(path.join(fpDir, t)).filter((f) => f.endsWith('.json.gz')).sort();
  if (!fps.length) continue;
  let fp = null; for (const f of fps) { try { const x = ungz(path.join(fpDir, t, f)); if (!fp || x.recordedAt > fp.recordedAt) fp = x; } catch { /* unreadable */ } } if (!fp) continue;
  let loaded; try { loaded = blob(fp.loaded); } catch { continue; }
  res.footprints++;
  if (!present(fp.commit)) { res.foreign++; continue; }
  const tree = treeAt(fp.commit);
  const textOf = (f) => (tree.has(f) ? blobText(tree.get(f)) : workText(f));
  const kl = keylessReason(ln, loaded, textOf, { pkgReads: [] }, lockDirsIn(root));
  if (kl) {
    res.keyless++;
    const m = /^(.*?): (.*)$/.exec(kl); const cause = m && !/^loaded file/.test(kl) ? m[2].replace(/\(([0-9a-f]{12})\).*/, '($1)') : kl.replace(/ [^ ]+ unreadable$/, ' <f> unreadable');
    res.keylessBy[cause] = (res.keylessBy[cause] ?? 0) + 1;
    const file = m && !/^loaded file/.test(kl) ? m[1] : (/^loaded file (\S+)/.exec(kl)?.[1] ?? kl);
    res.keylessFiles[file] = (res.keylessFiles[file] ?? 0) + 1;
    continue;
  }
  res.keyed++;
  if (argv.includes('--keyless-only')) continue; // the keyed share alone (no closures, no adopters)
  const roots = rootsFor(ln, loaded, textOf);
  const k = packageKey(roots, up);
  res.sizes.push(k.packages); if (k.unresolved.some((u) => u.startsWith('?'))) res.unresolvedRoots++;
  for (const { a, locks } of ad) if (packageKey(roots, locks).digest === k.digest) res.same[a]++;
}
res.sizes.sort((x, y) => x - y);
const q = (p) => res.sizes[Math.floor(p * (res.sizes.length - 1))];
const own = res.footprints - res.foreign;
const top = (o, n) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n));
const out = {
  lane: ln.name, footprints: res.footprints, foreign: res.foreign, own,
  keyed: res.keyed, keyedShare: own ? `${(100 * res.keyed / own).toFixed(1)}%` : '-', keyless: res.keyless,
  keylessBy: top(res.keylessBy, 15), keylessTopFiles: top(res.keylessFiles, 15),
  closurePackages: { p10: q(0.1), p50: q(0.5), p90: q(0.9), max: res.sizes.at(-1) }, filesWithUnresolvedRoot: res.unresolvedRoots,
  keyUnchangedAtAdopter: Object.fromEntries(Object.entries(res.same).map(([a, n]) => [path.basename(a), `${n}/${res.keyed} (${res.keyed ? (100 * n / res.keyed).toFixed(1) : '-'}%)`])),
};
console.log(argv.includes('--json') ? JSON.stringify(out) : out);
