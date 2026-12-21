/**
 * tracegate-full.mjs — which complete FULL runs (`full-<host>.tsv`) may reset a
 * lane's 24 h backstop clock (ADR 0880 D8, decision note 2026-12-19).
 *
 * A full run licenses the next 24 h of gates to ENFORCE: a subset run skips the
 * stale checks (live-fetch allowlist, event-payload admissions) and the miss
 * sweep, on the strength of a full run having made them recently. Our own rows
 * keep the old meaning. A row from ANOTHER host (a ledger synced in) counts only
 * when its run was on a tree this checkout's history contains:
 *
 *   - its `head` resolves here to a commit that is an ancestor of (or equal to)
 *     the tree being gated, OR
 *   - its `tree` (recorded since 2026-12-19) is the tree of one of the gated
 *     commit's last TREE_WINDOW commits. A merge train gates a merge commit that
 *     is never pushed; GitHub lands a different commit with the SAME tree
 *     (merge-train.sh checks it), so the head alone would never resolve.
 *
 * and its `at` is not in the future (beyond MAX_SKEW_MS of clock skew), which
 * would otherwise hold the clock open past 24 h. A foreign row on a branch this
 * checkout has not merged, on an unknown commit, or with no usable commit, is
 * ignored: it cannot reset the clock. Any git failure means "not trusted".
 *
 * Read by tracegate.mjs (modeDecision) and lib/train-delta.mjs (ADR 1229 D3).
 *
 * How a foreign row arrives does not matter: the SSH `sync`, or the proof store's
 * `import` (lib/tracegate-proof.mjs, user decision 2026-12-19), which writes it
 * only under the EXPORTING host's name, never ours, so this rule always applies.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

export const MAX_SKEW_MS = 10 * 60_000; // as lib/tracegate-proof.mjs
export const TREE_WINDOW = 1000;
export const hostName = () => (process.env.OPENWOP_TRACEGATE_HOST || os.hostname().split('.')[0] || 'host').replace(/[^A-Za-z0-9_-]/g, '_');

export const FULL_COLS = ['at', 'lane', 'head', 'tree'];
export const FULL_NAME_RE = /^full-([A-Za-z0-9_-]+)\.tsv$/;
/** The rows of one full log's text, keyed by its own header (an old log has no `tree`). */
export function parseFull(text) {
  const lines = String(text ?? '').trim().split('\n');
  const hdr = lines.shift()?.split('\t') ?? [];
  return lines.filter(Boolean).map((l) => { const v = l.split('\t'); return Object.fromEntries(hdr.map((h, i) => [h, v[i] ?? ''])); });
}
/** A full log's text in today's four columns. */
export const formatFull = (rows) => [FULL_COLS.join('\t'), ...rows.map((r) => FULL_COLS.map((k) => r[k] ?? '').join('\t'))].join('\n') + '\n';

// Host names compare CASE-FOLDED (review of #7091, 2026-12-19): on a
// case-insensitive volume (APFS, the default on both Macs) `full-davids-air.tsv`
// and `full-Davids-Air.tsv` are ONE file, so a store or a sync peer naming a
// case-variant of our host would write into our own log, whose rows are trusted
// without the rule below. Import (lib/tracegate-proof.mjs) and sync (tracegate.mjs)
// refuse such a name; the seal here catches anything that still gets through.
export const foldName = (s) => String(s ?? '').toLowerCase();
// The SEAL: `full-<host>.seal` holds the sha256 of our own log as full-done last
// wrote it. It never travels (sync and the store carry `full-*.tsv` only), so a log
// whose bytes no longer match its seal was written by something else (an import or
// a sync that landed on our name) and is judged like a foreign one. A log with no
// seal predates it (2026-12-19) and keeps its old meaning until full-done seals it.
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
export const sealPath = (dir, host = hostName()) => join(dir, `full-${host}.seal`);
export function sealOwn(dir, host = hostName()) {
  const text = readFileSync(join(dir, `full-${host}.tsv`), 'utf8');
  const p = sealPath(dir, host), tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, sha(text) + '\n'); renameSync(tmp, p);
}
/**
 * true only when our log has a seal and its bytes match it. An UNSEALED log is
 * not ours either (second review of #7091): every log predates the seal when it
 * lands, and a forged row in one would reset the clock, so the full lane that
 * would seal it never ran. Judged as foreign, its rows still count on our own
 * history; the cost is at most one extra full lane per host.
 */
export function ownSealOk(dir, host = hostName(), text = null) {
  let seal; try { seal = readFileSync(sealPath(dir, host), 'utf8').trim(); } catch { return false; }
  try { return sha(text ?? readFileSync(join(dir, `full-${host}.tsv`), 'utf8')) === seal; } catch { return false; }
}

function readRows(dir, host) {
  let names = []; try { names = readdirSync(dir).filter((f) => f.startsWith('full-') && f.endsWith('.tsv')); } catch { return []; }
  const rows = [];
  const own = `full-${host}.tsv`;
  for (const n of names) {
    let text = ''; try { text = readFileSync(join(dir, n), 'utf8'); } catch { continue; }
    // Ours only by the EXACT name, and only while it matches its seal. A name that
    // merely case-folds to ours, or a sealed log changed behind full-done, is foreign.
    const mine = n === own && ownSealOk(dir, host, text);
    for (const r of parseFull(text)) rows.push({ ...r, file: n, mine });
  }
  return rows;
}

/**
 * The full-run rows this checkout may trust, each with `trusted` and, for a
 * refused foreign row, `refused` (why). `root` is the checkout, `against` the
 * commit being gated (HEAD for a gate, the rebuilt train for train-delta).
 */
export function fullRuns(dir, { root, against = 'HEAD', host = hostName(), now = Date.now() } = {}) {
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let trees = null; // lazily: only a foreign row needs them
  const treeSet = () => {
    if (trees) return trees;
    try { trees = new Set(git('log', `-n${TREE_WINDOW}`, '--format=%T', against).split('\n').filter(Boolean)); } catch { trees = new Set(); }
    return trees;
  };
  const ancestor = (h) => {
    if (!/^[0-9a-f]{7,40}$/.test(h ?? '')) return false;
    try { const c = git('rev-parse', '--verify', '-q', `${h}^{commit}`); git('merge-base', '--is-ancestor', c, against); return true; } catch { return false; }
  };
  return readRows(dir, host).map((r) => {
    if (r.mine) return { ...r, trusted: true };
    const t = Date.parse(r.at);
    if (!Number.isFinite(t)) return { ...r, trusted: false, refused: 'no time' };
    if (t > now + MAX_SKEW_MS) return { ...r, trusted: false, refused: 'dated in the future' };
    if (ancestor(r.head)) return { ...r, trusted: true };
    if (/^[0-9a-f]{40}$/.test(r.tree ?? '') && treeSet().has(r.tree)) return { ...r, trusted: true };
    return { ...r, trusted: false, refused: 'its commit is not in this history' };
  });
}

/** Hours since the lane's last TRUSTED complete full run (Infinity if none). */
export function lastFullHours(dir, lane, opts = {}) {
  const now = opts.now ?? Date.now();
  const at = fullRuns(dir, { ...opts, now }).filter((r) => r.trusted && r.lane === lane).map((r) => Date.parse(r.at)).filter(Number.isFinite);
  return at.length ? (now - Math.max(...at)) / 3_600_000 : Infinity;
}
