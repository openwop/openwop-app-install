// Settle a merge conflict in scripts/distribution-import-closure.allowlist.json (ADR 1252 D3,
// 2026-12-25). Its `ceilingHistory` only accepts records at the end, so every two PRs that add
// one conflict, and each landing made the others merge main and measure again by hand.
//
// Used by the merge train's hook (`resolve`) and by an owner after a merge of main
// (`bash scripts/train-allocate-versions.sh settle-imports`).
//
// What it does: main's records first and unchanged; the two sides' sites and reasons merged
// three ways, entry by entry; then ONE record, whose count gen-distribution.mjs measured on the
// merged tree and whose `why` is the PR's own words. A side that REMOVED a site removed it: the
// plain union would list an import that is gone.
//
// It never invents. It throws, and touches nothing, when both sides changed one entry
// differently, when the merged tree has an import neither side listed or lacks one they list,
// or when the count moved and the PR gave no reason.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const IMPORT_ALLOWLIST = 'scripts/distribution-import-closure.allowlist.json';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const SETTLED = / \[Settled at merge: \d+ -> \d+\]$/;

/** One entry merged three ways; `undefined` is "not there". Throws when both sides changed it differently. */
function three(what, base, main, car) {
  if (same(main, car) || same(car, base)) return main;
  if (same(main, base)) return car;
  throw new Error(`${what}: the two sides say different things`);
}

const fileOf = (site) => (typeof site === 'string' ? site : site.file);
function sitesOf(feature, group) {
  const sites = new Map((group?.sites ?? []).map((s) => [fileOf(s), s]));
  if (sites.size !== (group?.sites ?? []).length) throw new Error(`features['${feature}'] lists a site twice`);
  return sites;
}

function mergeFeature(feature, base, main, car) {
  const [b, m, c] = [base, main, car].map((g) => sitesOf(feature, g));
  const sites = [];
  for (const file of new Set([...m.keys(), ...c.keys()])) {
    const site = three(`${file} x '${feature}'`, b.get(file), m.get(file), c.get(file));
    if (site !== undefined) sites.push(site);
  }
  if (sites.length === 0) return undefined;
  const why = main && car ? three(`the reason of features['${feature}']`, base?.why, main.why, car.why) : (main ?? car).why;
  // Any other field a group may gain is merged like the rest, never dropped.
  const [bx, mx, cx] = [base, main, car].map((g) => ({ ...g, why: 0, sites: 0 }));
  return { ...mergeKeys((k) => `"${k}" of features['${feature}']`, main && car ? bx : {}, mx, cx), why, sites };
}

function mergeKeys(what, base = {}, main = {}, car = {}, merge = three) {
  const keys = [...Object.keys(main), ...Object.keys(car).filter((k) => !(k in main))];
  const out = keys.map((k) => [k, merge(what(k), base[k], main[k], car[k])]).filter(([, v]) => v !== undefined);
  return Object.fromEntries(out);
}

/** The merged allowlist, without its new record, plus the PR's own reasons. Pure. */
export function mergeAllowlist(base, main, car) {
  const old = base.ceilingHistory;
  for (const [side, json] of [['main', main], ['the PR', car]]) {
    if (!same(json.ceilingHistory.slice(0, old.length), old)) throw new Error(`${side} changed a ceilingHistory record that was already there`);
  }
  const whys = car.ceilingHistory.slice(old.length).filter((r) => !main.ceilingHistory.some((x) => same(x, r)));
  const features = mergeKeys((k) => k, base.features, main.features, car.features, mergeFeature);
  const merged = {
    ...mergeKeys((k) => `"${k}"`, { ...base, ceilingHistory: 0, auditCore: 0, features: 0 }, { ...main, ceilingHistory: 0, auditCore: 0, features: 0 }, { ...car, ceilingHistory: 0, auditCore: 0, features: 0 }),
    ceilingHistory: [...main.ceilingHistory],
    auditCore: mergeKeys((k) => `auditCore '${k}'`, base.auditCore, main.auditCore, car.auditCore),
    features: Object.fromEntries(Object.entries(features).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  return { merged, records: whys };
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

/** gen-distribution.mjs's own check of `json` against the tree in `cwd`: { count, unlisted, stale, errors }. */
function measure(cwd, json) {
  const dir = mkdtempSync(join(tmpdir(), 'import-allowlist.'));
  try {
    const allowlistPath = join(dir, 'allowlist.json');
    writeFileSync(allowlistPath, JSON.stringify(json));
    // The scan parses with the typescript package. The train runs its hook before any install,
    // so a worktree without one borrows the main checkout's; its own install still wins.
    const main = dirname(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
    const NODE_PATH = [process.env.NODE_PATH, join(main, 'backend/typescript/node_modules'), join(main, 'frontend/react/node_modules')].filter(Boolean).join(delimiter);
    const script = `const { checkImportClosureList } = await import(process.env.SETTLE_GEN);
      const { count, unlisted, stale, errors } = checkImportClosureList({ allowlistPath: process.env.SETTLE_LIST });
      console.log(JSON.stringify({ count, unlisted, stale, errors }));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, NODE_PATH, SETTLE_LIST: allowlistPath, SETTLE_GEN: pathToFileURL(join(cwd, 'scripts/gen-distribution.mjs')).href },
    });
    return JSON.parse(out.trim().split('\n').pop());
  } catch (err) {
    const said = String(err.stderr || err.message);
    throw new Error(`gen-distribution.mjs could not measure the merged tree: ${/^\w*Error: .*(?:\n {2}\S.*)*/m.exec(said)?.[0] ?? said.trim()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Settle the conflict of the merge in progress in `cwd`. `mainSide` is the side whose records
 * stay as they are: 'ours' in the train, 'theirs' when an owner merged main into their branch.
 * Writes and stages the file, and returns the line to print. Throws, changing nothing, when it
 * may not be settled.
 */
export function settleImportAllowlist(cwd, mainSide) {
  const stage = (n) => {
    try { return JSON.parse(git(cwd, ['show', `:${n}:${IMPORT_ALLOWLIST}`])); } catch { throw new Error('one side has no readable version of it'); }
  };
  const [base, ours, theirs] = [1, 2, 3].map(stage);
  const [main, car] = mainSide === 'ours' ? [ours, theirs] : [theirs, ours];
  const { merged, records } = mergeAllowlist(base, main, car);
  const count = Object.values(merged.features).reduce((n, g) => n + g.sites.length, 0);
  const last = main.ceilingHistory.at(-1);
  if (records.length > 0) {
    const why = records.map((r) => r.why.replace(SETTLED, '')).join(' ');
    const date = [last.date, ...records.map((r) => r.date)].sort().at(-1);
    merged.ceilingHistory.push({ date, count, why: `${why} [Settled at merge: ${last.count} -> ${count}]` });
  } else if (count !== last.count) {
    throw new Error(`the list goes from ${last.count} to ${count} sites and the PR gives no reason`);
  }
  const found = measure(cwd, merged);
  const wrong = [
    ...found.unlisted.map((s) => `${s.file} imports '${s.feature}', which neither side lists`),
    ...found.stale.map((s) => `${s.file} x '${s.feature}' is listed, and the merged tree has no such import`),
    ...found.errors,
  ];
  if (wrong.length === 0 && found.count !== count) wrong.push(`gen-distribution.mjs counts ${found.count} sites, not ${count}`);
  if (wrong.length > 0) throw new Error(wrong.join('\n'));
  writeFileSync(join(cwd, IMPORT_ALLOWLIST), `${JSON.stringify(merged, null, 2)}\n`);
  git(cwd, ['add', '--', IMPORT_ALLOWLIST]);
  return `${IMPORT_ALLOWLIST}: both sides' sites, ${count} measured (main had ${last.count})`;
}

/** The hand command's `mainSide`: which side of the merge in progress is already on `ref`. */
export function mainSideOf(cwd, ref) {
  const on = (commit) => { try { git(cwd, ['merge-base', '--is-ancestor', commit, ref]); return true; } catch { return false; } };
  try { git(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']); } catch { throw new Error('no merge is in progress'); }
  if (on('MERGE_HEAD')) return 'theirs';
  if (on('HEAD')) return 'ours';
  throw new Error(`neither side of this merge is on ${ref}; fetch it, or merge it itself`);
}
