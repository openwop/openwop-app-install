#!/usr/bin/env node
/**
 * train-delta.mjs — may a train whose main moved re-gate as a DELTA? (ADR 1229 D3)
 *
 * The train gated green, then main moved by commits that are not docs-only
 * (ADR 1228 handles those). The train is rebuilt on the new main, so the tree
 * that would land is new and MUST be gated. But the green gate a few minutes
 * ago left fresh Tracegate footprints for nearly every test file, and the only
 * difference between that tree and the new one is the commits main gained. So
 * the re-gate is a full `npm run ci` on the exact merged tree, with each vitest
 * lane SELECTED by Tracegate (enforce) instead of run whole: only the files
 * whose footprints the new commits touch run, plus Tracegate's random audit.
 * Every other lane (statics, typechecks, builds, conformance, e2e) runs as
 * always, and the final tree check in merge-train.sh is unchanged.
 *
 * It answers with the lanes to force into enforce, or none, and why. Any doubt
 * means NONE, i.e. the ordinary re-gate (Tracegate's own mode, full in shadow):
 *
 *   - OPENWOP_TRAIN_DELTA_REGATE=off;
 *   - the caller already set OPENWOP_TRACEGATE / _BACKEND / _FRONTEND (never overridden);
 *   - the old gated commit or the new one cannot be read;
 *   - a changed path is one Tracegate's footprints do not see, or that
 *     changes how every test runs (lockfiles, package.json, test and build
 *     configs, setup files, the gate's own scripts, vendored schemas and
 *     fixtures, packs, the Node pin) — see UNSURE;
 * and per lane, that lane stays on its own mode when:
 *   - it has no complete FULL run in the last 24 h (Tracegate's daily backstop
 *     must run full: forcing enforce would skip it);
 *   - an uncleared prediction error is recorded for it in the last 14 days:
 *     a `hole` (triage or escalation, the latest verdict for its file and
 *     head), or a MISS nobody triaged (see recentHoles). That is what keeps
 *     Tracegate's own entry bar shut, and this never overrides it. (So the
 *     one thing this does NOT require that auto mode does is the warm-up
 *     count of observations and days, which both lanes passed long ago.)
 *
 * It reads the ledger's logs (full-, misses-, triage-, escalations-*.tsv)
 * read-only, and calls nothing in tracegate.mjs (its full-run rule is the shared
 * lib/tracegate-full.mjs).
 *
 *   node scripts/lib/train-delta.mjs decide --old <commit> --new <commit> [--root <dir>]
 *
 * prints {"lanes":{"backend":"enforce"|null,"frontend":…},"env":"OPENWOP_TRACEGATE_BACKEND=enforce …","why":[…],"paths":N}
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lastFullHours as lastTrustedFullHours } from './tracegate-full.mjs';

export const LANES = ['backend', 'frontend'];
export const FULL_RUN_MAX_HOURS = 24;     // tracegate.mjs FULL_RUN_MAX_HOURS
export const HOLE_WINDOW_DAYS = 14;       // tracegate.mjs MISS_SUSPEND_DAYS
export const UNSURE = [
  /(^|\/)package(-lock)?\.json$/, /(^|\/)npm-shrinkwrap\.json$/, /(^|\/)\.npmrc$/,
  /^\.nvmrc$/, /^\.node-version$/, /^\.tool-versions$/,
  /(^|\/)(vitest|vite|tsconfig|eslint|playwright|babel|postcss|tailwind)[^/]*\.(json|[cm]?[jt]s)$/,
  /^backend\/typescript\/test\/(setup|support|fixtures?)\//, /^frontend\/react\/src\/test\//,
  /^scripts\//, /^\.github\//, /^Dockerfile/, /^hyvemind\.json$/,
  /^schemas\//, /^conformance-fixtures\//, /^packs\//, /^examples\//,
  /(^|\/)\.env[^/]*$/,
];

function git(root, ...a) { return execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 1 << 28 }).trim(); }
function ledgerDir(root) {
  if (process.env.OPENWOP_TRACEGATE_LEDGER) return process.env.OPENWOP_TRACEGATE_LEDGER;
  return join(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'tracegate');
}
export function readTsv(dir, prefix) {
  let names = []; try { names = readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.tsv')); } catch { return []; }
  const rows = [];
  for (const n of names) {
    const lines = readFileSync(join(dir, n), 'utf8').trim().split('\n');
    const hdr = lines.shift()?.split('\t') ?? [];
    for (const l of lines) { if (!l) continue; const v = l.split('\t'); rows.push(Object.fromEntries(hdr.map((h, i) => [h, v[i]]))); }
  }
  return rows;
}
// Same rule as the gate (lib/tracegate-full.mjs): another host's full run counts
// only when its tree is in the rebuilt train's history (ADR 0880 D8 note 2026-12-19).
export function lastFullHours(dir, lane, now = Date.now(), root = process.cwd(), against = 'HEAD') {
  return lastTrustedFullHours(dir, lane, { root, against, now });
}
// A prediction error the lane has not cleared: the latest verdict per (lane,
// file, head) decides, as in tracegate.mjs entryBar. A `hole` (triage or
// escalation) counts, and so does a MISS with no verdict at all: the gate's own
// recheck triages a miss that passes alone as `flake` at once, so an untriaged
// one failed alone or timed out alone, and nobody has shown it is not a hole.
export function recentHoles(dir, lane, now = Date.now()) {
  const recent = (t) => now - Date.parse(t.at) < HOLE_WINDOW_DAYS * 86_400_000;
  const v = [...readTsv(dir, 'triage-'), ...readTsv(dir, 'escalations-')]
    .filter((t) => t.lane === lane && (t.verdict === 'flake' || t.verdict === 'hole'))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const last = new Map(); for (const t of v) last.set(`${t.file}\0${t.head}`, t.verdict);
  const holes = v.filter((t) => t.verdict === 'hole' && last.get(`${t.file}\0${t.head}`) === 'hole' && recent(t)).map((t) => ({ ...t, why: 'hole' }));
  const untriaged = readTsv(dir, 'misses-').filter((m) => m.lane === lane && recent(m) && !last.has(`${m.file}\0${m.head}`)).map((m) => ({ ...m, why: 'untriaged miss' }));
  return [...holes, ...untriaged];
}

export function decide({ root, oldRef, newRef, env = process.env, now = Date.now() }) {
  const lanes = Object.fromEntries(LANES.map((l) => [l, null]));
  const why = [];
  const none = (w) => ({ lanes, env: '', why: [w], paths: 0 });
  if ((env.OPENWOP_TRAIN_DELTA_REGATE ?? 'on') === 'off') return none('OPENWOP_TRAIN_DELTA_REGATE=off');
  // Review lane (2026-12-03): never override a Tracegate mode the CALLER chose. A
  // train launched with OPENWOP_TRACEGATE*=off/shadow asked for whole lanes.
  const set = ['OPENWOP_TRACEGATE', 'OPENWOP_TRACEGATE_BACKEND', 'OPENWOP_TRACEGATE_FRONTEND'].filter((k) => (env[k] ?? '') !== '');
  if (set.length) return none(`the caller set ${set.map((k) => `${k}=${env[k]}`).join(' ')}, which a delta would override`);
  let paths;
  try {
    git(root, 'rev-parse', '--verify', '-q', `${oldRef}^{commit}`); git(root, 'rev-parse', '--verify', '-q', `${newRef}^{commit}`);
    paths = git(root, 'diff', '--name-only', '--no-renames', oldRef, newRef).split('\n').filter(Boolean);
  } catch { return none('the gated commit or the rebuilt train cannot be read'); }
  if (!paths.length) return none('the rebuilt train has the same tree as the gated one (nothing for a delta to run)');
  const unsure = paths.filter((p) => UNSURE.some((r) => r.test(p)));
  if (unsure.length) return { ...none(`main's new commits change what Tracegate cannot see or how every test runs: ${unsure.slice(0, 5).join(', ')}${unsure.length > 5 ? ` (+${unsure.length - 5})` : ''}`), paths: paths.length };
  const dir = ledgerDir(root);
  for (const l of LANES) {
    const h = lastFullHours(dir, l, now, root, newRef);
    if (!(h < FULL_RUN_MAX_HOURS)) { why.push(`${l}: its last complete full run is ${Number.isFinite(h) ? `${Math.round(h)} h` : 'not recorded'} old (≥ ${FULL_RUN_MAX_HOURS} h), so it keeps its own mode and the daily full run happens`); continue; }
    const holes = recentHoles(dir, l, now);
    if (holes.length) { why.push(`${l}: ${holes.length} uncleared prediction error(s) in the last ${HOLE_WINDOW_DAYS} days (${holes[0].why}: ${holes[0].file} at ${holes[0].head}) keep selection suspended`); continue; }
    lanes[l] = 'enforce';
    why.push(`${l}: selected by Tracegate (enforce, with its audit) against the green gate's fresh footprints`);
  }
  const envs = LANES.filter((l) => lanes[l]).map((l) => `OPENWOP_TRACEGATE_${l.toUpperCase()}=enforce`);
  return { lanes, env: envs.join(' '), why, paths: paths.length };
}

function main(argv) {
  const [cmd, ...rest] = argv; let root = process.cwd(); let oldRef = ''; let newRef = '';
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--root') root = rest[++i];
    else if (rest[i] === '--old') oldRef = rest[++i];
    else if (rest[i] === '--new') newRef = rest[++i];
  }
  if (cmd !== 'decide' || !oldRef || !newRef) { console.error('usage: train-delta.mjs decide --old <commit> --new <commit> [--root <dir>]'); process.exit(2); }
  process.stdout.write(JSON.stringify(decide({ root: resolve(root), oldRef, newRef })) + '\n');
}
const isEntry = (() => { try { return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1])); } catch { return false; } })();
if (isEntry) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(String(e?.message ?? e)); process.exit(1); }
}
