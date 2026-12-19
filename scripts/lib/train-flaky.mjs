#!/usr/bin/env node
/**
 * train-flaky.mjs — the merge train's flaky verdict (ADR 1229 D1).
 *
 * A red train gate leaves Tracegate red packets: each failing test file, its
 * failure text, and whether it passed when the gate re-ran it alone. This reads
 * those packets (through the Tracegate CLI, never its internals) and classes
 * every failing file:
 *
 *   kind      timeout    vitest's own test/hook timeout, ETIMEDOUT, a worker that
 *                        never answered: the machine was too slow, not wrong
 *             load       a resource refused under load (EADDRINUSE, EMFILE,
 *                        ENOMEM, a "busy" error, a dead worker)
 *             assertion  a wrong VALUE (AssertionError, expected/received). Never
 *                        flaky, whatever else the text says (systemSiteScope,
 *                        #4807, passed alone every time and was a real bug)
 *             unknown    anything else, including no text at all
 *   critical  the file is in a critical area: auth, tenant data and erasure,
 *             payments/Stripe, migrations, secrets/BYOK. By its path, by the
 *             explicit list below, or because its failure's stack runs through
 *             source the review lane's risk rules put in one of those areas.
 *
 * and then the red as a whole:
 *
 *   flaky     EVERY file is timeout or load, none is critical, every one is a
 *             backend file (the gate's serial lane can hold it), and none
 *             failed its packet's solo re-run. merge-train.sh then re-gates the
 *             SAME tree once with those files moved to the serial lane, and a
 *             green re-gate lands as GREEN-WITH-FLAKY (never a plain pass).
 *   critical  some file is critical: never retried (the caller stops, NOT A PR)
 *   assertion some file failed on a wrong value: handled as a real red
 *   unknown   none of the above: the caller's older not-a-PR path
 *   none      no failing file could be read from the packets
 *
 *   node scripts/lib/train-flaky.mjs classify --since <iso> --head <sha> [--root <dir>]
 *   node scripts/lib/train-flaky.mjs record --class-json <file> --tree <tree> --train <id> --prs <a,b> [--root <dir>]
 *
 * `classify` prints one JSON object. `record` appends one row per file to
 * <git-common-dir>/train-flaky.tsv, triages each file that was a Tracegate miss
 * as `flake` (`tracegate.mjs triage`), and leaves an escalate-only note on each
 * packet (`tracegate.mjs red annotate … --escalate false`, which can never lower
 * or raise anything). Test seam: OPENWOP_TRAIN_PACKETS_FILE (a JSON array of
 * packets) replaces the CLI reads; OPENWOP_TRAIN_FLAKY_NO_TRACEGATE=1 skips the
 * two CLI writes.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));

// ── failure kind ─────────────────────────────────────────────────────────────
// Order matters: an assertion anywhere in the text wins, so a wrong value that
// ALSO mentions a timeout (expect.poll, waitFor) is never called flaky.
const ASSERTION = [
  /AssertionError/,
  /\bexpected\b[\s\S]{0,400}\b(to|not)\s+(be|equal|deep|have|contain|include|match|throw|satisfy|strictly)/i,
  /^\s*[-+] (Expected|Received)\b/m,
  /^\s*(Expected|Received)( value)?:/m,
  /\bto(Be|Equal|StrictEqual|Match|MatchObject|Contain|ContainEqual|HaveLength|HaveProperty|Throw|BeDefined|BeUndefined|BeNull|BeTruthy|BeFalsy|BeGreaterThan|BeLessThan|HaveBeenCalled\w*)\b/,
];
const TIMEOUT = [
  /\b(Test|Hook) timed out in \d+ ?ms/,
  // vitest's timeout error keeps the stack of the Error it made at registration,
  // whose message is this placeholder: the text then starts with it and nothing
  // else carries it (node_modules/@vitest/runner makeTimeoutError).
  /^\s*(\S*\s)?Error: STACK_TRACE_ERROR\b/m,
  /\bETIMEDOUT\b/,
  /\bTimeoutError\b/,
  /Timeout waiting for worker/,
  /\btimed out after \d+/i,
];
const LOAD = [
  /\bE(ADDRINUSE|MFILE|NFILE|NOMEM|AGAIN|CONNRESET|CONNREFUSED|PIPE)\b/,
  /Failed to start (forks|threads|vmThreads|vmForks) worker/,
  /Worker (exited|terminated) unexpectedly/i,
  /heap out of memory/i,
  /socket hang up/,
  /\b\w*BusyError\b/,
  /maximum number of [\w\s]+ (queries|connections|workers)/i,
  /\bSQLITE_BUSY\b|database is locked/,
  /too many clients already/i,
];
export function failureKind(text) {
  const t = String(text ?? '');
  if (!t.trim()) return 'unknown';
  if (ASSERTION.some((r) => r.test(t))) return 'assertion';
  if (TIMEOUT.some((r) => r.test(t))) return 'timeout';
  if (LOAD.some((r) => r.test(t))) return 'load';
  return 'unknown';
}

// ── critical areas ───────────────────────────────────────────────────────────
// The user's list (2026-12-03): auth, tenant data and erasure, payments/Stripe,
// migrations, secrets/BYOK. A false positive only costs a flaky landing; a false
// negative lets a critical test pass on a retry, so these lean wide.
export const CRITICAL_PATH_WORDS = [
  ['auth', /auth(?!or)|authority|oidc|saml|scim|(^|[^a-z])sso([^a-z]|$)|csrf|log-?in|sign-?in|session|api-?key|principal|identity|impersonat|rbac|permission|access-?control|(^|\/)(orgs?|users?)[-_.]|invit/i],
  ['erasure-tenant', /tenant|erasure|eraser|(^|[^a-z])erase|dsar|gdpr|consent|portability|legal-?hold|retention|purge|delet|cascade|destructive|subject|(^|[^a-z])rls([^a-z]|$)|row-?level/i],
  // `bundle` means a PAID feature bundle (ADR 0419/0892), not a JS build bundle
  // (bundleBudgetHashNoise, check-bundle-budget), a bundled pack, or a
  // certification bundle (ADR 1229 correction, 2026-12-11).
  ['payments', /stripe|billing|payment|payout|refund|commerce|checkout|invoice|storefront|dispute|entitlement|paid|(?<!certification-?)bundle(?![dr]|-?(budget|size|hash|split|stats))|pricing|subscription|seller/i],
  ['migration', /migration|migrate|\/migrations?\//i],
  ['secrets', /secret|byok|\bkms|kms[A-Z_-]|redact|credential|encrypt|vault/i],
];
// Files whose name says nothing but which guard one of those areas.
export const CRITICAL_FILES = new Map([
  // ADR 0657 D8: derives every destructive (erasure) lane from source and
  // proves each one consults the tenant legal hold.
  ['backend/typescript/test/destructive-lane-census.test.ts', 'erasure-tenant'],
]);
// The critical areas, as scripts/lib/risk-rules.mjs defines them for SOURCE files.
// egress is included: #6610 (ADR 1231) counts it, and the two must not disagree.
// approvals too (#6843): it guards which tool calls may run.
export const CRITICAL_AREAS = new Set(['auth', 'erasure-tenant', 'payments', 'migration', 'secrets', 'egress', 'approvals']);
// ADR 1229 review-lane correction (2026-12-03): a NAME cannot decide this. A
// timeout's stack never reaches src/, and ~175 security tests have names the
// words miss (kb-cross-org-isolation, service-account-jwt). So the test is judged
// by what it LOADS: its newest Tracegate footprint's loaded modules, transitive,
// run through risk-rules. NO footprint (or an unreadable one) ⇒ critical, because
// it cannot be shown safe. Copied from #6610's scripts/lib/quarantine.mjs
// `criticalReason` (ADR 1231); converge on ONE helper once both land (ADR 1229 Q6).
export const CRITICAL_NAME = /(^|[^a-z])(auth|oidc|saml|scim|sso|session|csrf|cookie|login|principal|tenant|rls|isolation|erasure|eraser|dsar|gdpr|consent|portability|retention|purge|stripe|billing|payment|commerce|checkout|refund|payout|invoice|migration|migrate|secret|byok|kms|vault|credential|redact|encrypt|signing|api-?key|egress|ssrf|outbound)/i;
const LANE_DIRS = { backend: 'backend/typescript', frontend: 'frontend/react' };

// ADR 1229 correction (2026-12-11): a module that holds no behaviour cannot make
// a test critical by being loaded. Almost every frontend test loads
// src/auth/i18n/en.ts through i18next, so "it loads auth/" stopped every
// frontend red as critical and a batch whose 21 failing files all passed alone
// could not land (batch/core-shrink-w0, two gates). Two kinds are inert:
//   - a translation catalog: a file named for a locale tag directly under an
//     i18n/ or locales/ directory (or under i18n/<tag>/), .ts or .json;
//   - a types-only or literal-constants module: .d.ts, or a file whose every
//     top-level statement is a type, an interface, a type-only import/export,
//     or `export const NAME = <one string/number/boolean literal>;`. That is
//     judged from the file's TEXT in the train checkout; unreadable ⇒ not inert.
// Real code in the same directories (auth/backendSession.ts, auth/firebase.ts,
// byok/lib/byokClient.ts) is still critical.
const LOCALE_TAG = String.raw`[a-z]{2,3}(?:-(?:[A-Z]{2}|[A-Z][a-z]{3}|\d{3}))?`;
export const CATALOG_MODULE = new RegExp(String.raw`(^|/)(i18n|locales?)/(${LOCALE_TAG}/[A-Za-z][A-Za-z0-9_-]*|${LOCALE_TAG})\.(ts|json)$`);
const TOP_LEVEL_INERT = [
  /^$/,
  /^(export\s+)?(declare\s+)?(type|interface)\s/,
  /^import\s+type\s/,
  /^export\s+type\s*\{/,
  /^export\s+(const|let)\s+[A-Za-z_$][\w$]*(\s*:\s*[\w$.<>[\]| ]+)?\s*=\s*('[^'\\\n]*'|"[^"\\\n]*"|`[^`$\\\n]*`|-?\d[\d_.eE+-]*|true|false)\s*(as\s+const\s*)?;?$/,
  /^[})\]|&>]/, // the closing or continuation line of a multi-line type
];
export function isTypesOrConstantsOnly(src) {
  const s = String(src).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  if (!s.trim()) return false; // an empty read proves nothing
  return s.split('\n').every((l) => /^\s/.test(l) || TOP_LEVEL_INERT.some((re) => re.test(l.trimEnd())));
}
export function inertModule(mod, root) {
  if (CATALOG_MODULE.test(mod) || /\.d\.ts$/.test(mod)) return true;
  if (!/\.[cm]?[jt]sx?$/.test(mod) || !root) return false;
  try { return isTypesOrConstantsOnly(readFileSync(join(root, mod), 'utf8')); } catch { return false; }
}

let riskRules = null;
async function loadRiskRules() {
  if (riskRules !== null) return riskRules;
  try { riskRules = await import(pathToFileURL(join(HERE, 'risk-rules.mjs')).href); } catch { riskRules = false; }
  return riskRules;
}
// Repo-relative source files a failure's stack runs through.
export function stackSources(text) {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(/((?:backend\/typescript|frontend\/react)\/src\/[^\s:)'"]+?\.[cm]?[jt]sx?)(?=[:)\s]|$)/g)) out.add(m[1]);
  return [...out];
}
function importsOf(text) {
  const out = []; const re = /(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
  let m; while ((m = re.exec(text))) out.push(m[1]);
  return out;
}
export function defaultLedger(root) {
  if (process.env.OPENWOP_TRACEGATE_LEDGER) return process.env.OPENWOP_TRACEGATE_LEDGER;
  try { return join(resolve(root, execFileSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()), 'tracegate'); } catch { return null; }
}
/** The modules a test loaded in its newest Tracegate footprint (repo-relative), or null. */
export function loadedModules(file, ledger) { return footprintOf(file, ledger)?.modules ?? null; }
/**
 * Every repo path a footprint says the test depends on: the modules it LOADED and
 * the repo files it READ. A test that reads a data file (a ledger, a fixture, a
 * sabotage patch it hashes) depends on it as much as on a module it imports.
 * Watching only `loaded` missed that (2026-12-19: adr1216-break-it-ledger went red
 * on main because #7014 changed two patches the test hashes, and a car changing
 * the ledger JSON it reads was invisible to blame and to the flaky checks).
 */
export function watchedPaths(fp) { return [...(fp?.modules ?? []), ...(fp?.reads ?? [])]; }
/**
 * The paths among `paths` the footprint covers: an exact loaded or read path, or a
 * file under a directory the test read (a `reads` entry can be a directory it
 * listed). The same rule as Tracegate's own reuse check (tracegate.mjs, "read
 * input"), so a file ADDED under such a directory counts (review lane, #7068).
 */
export function footprintHits(fp, paths) {
  const exact = new Set(watchedPaths(fp));
  const dirs = (fp?.reads ?? []).filter(Boolean);
  return paths.filter((p) => exact.has(p) || dirs.some((d) => p.startsWith(`${d}/`)));
}
/** The newest footprint (live, else the one kept before the drop): { modules, reads, commit, recordedAt, source } or null. */
export function footprintOf(file, ledger) {
  const lane = Object.keys(LANE_DIRS).find((l) => file.startsWith(`${LANE_DIRS[l]}/`)); if (!lane || !ledger) return null;
  const d = join(ledger, 'fp', lane, createHash('sha256').update(file).digest('hex').slice(0, 32));
  let newest = null;
  try {
    for (const n of readdirSync(d).filter((f) => f.endsWith('.json.gz'))) {
      try { const fp = JSON.parse(gunzipSync(readFileSync(join(d, n))).toString('utf8')); if (!newest || (fp.recordedAt ?? '') > (newest.recordedAt ?? '')) newest = fp; } catch { /* torn */ }
    }
    if (newest?.loaded) {
      const blob = (id) => JSON.parse(gunzipSync(readFileSync(join(ledger, 'blobs', `${id}.json.gz`))).toString('utf8'));
      const mods = blob(newest.loaded);
      // A footprint with a `reads` blob that cannot be read is not used: a partial
      // list would clear a test of a change to a file it reads.
      const reads = newest.reads ? blob(newest.reads) : [];
      if (Array.isArray(mods) && Array.isArray(reads)) return { modules: mods, reads, commit: newest.commit ?? null, recordedAt: newest.recordedAt ?? null, source: 'live' };
    }
  } catch { /* fall through to the record kept before the drop */ }
  return droppedFootprint(file, ledger, lane);
}
// A red gate's `tracegate.mjs report` drops every failed file's footprints
// (review lane, 2026-12-03), so by the time the train classifies, a failing
// file usually has none. tracegate.mjs keeps what the newest one loaded in
// dropped-loaded/ first (the ADR 1229 hook). Dropped over DROPPED_MAX_DAYS ago:
// unused. (Its RECORDING age is judged by footprintStale, at FP_MAX_HOURS.)
export const DROPPED_MAX_DAYS = 14;
export function droppedModules(file, ledger, lane) { return droppedFootprint(file, ledger, lane)?.modules ?? null; }
export function droppedFootprint(file, ledger, lane = Object.keys(LANE_DIRS).find((l) => file.startsWith(`${LANE_DIRS[l]}/`))) {
  if (!lane || !ledger) return null;
  try {
    const r = JSON.parse(gunzipSync(readFileSync(join(ledger, 'dropped-loaded', lane, `${createHash('sha256').update(file).digest('hex').slice(0, 32)}.json.gz`))).toString('utf8'));
    if (r.testFile !== file || !Array.isArray(r.modules)) return null;
    if (!(Date.now() - Date.parse(r.droppedAt ?? '') <= DROPPED_MAX_DAYS * 864e5)) return null;
    // A record kept before reads were kept (2026-12-19) has none: it clears a test
    // only of changes to what it loaded, as before.
    return { modules: r.modules, reads: Array.isArray(r.reads) ? r.reads : [], commit: r.commit ?? null, recordedAt: r.recordedAt ?? null, source: 'kept' };
  } catch { return null; }
}
// A footprint describes the tree it was recorded on (review lane, round 5,
// 2026-12-04). It may clear a test only when (a) it was recorded within
// FP_MAX_HOURS (Tracegate's own 72 h reuse bound), (b) its commit is in the
// train checkout and an ancestor of main's base, and (c) nothing it loaded,
// nor the test file itself, changed between that commit and the train. Else
// the reason it cannot clear the test (the `unknown` path); null when it can.
export const FP_MAX_HOURS = 72;
export function footprintStale(file, fp, { root, baseRef, now = Date.now() }) {
  if (!fp) return null; // no footprint: handled as noFootprint
  if (!fp.commit) return 'its footprint names no commit';
  if (!(now - Date.parse(fp.recordedAt ?? '') <= FP_MAX_HOURS * 3600e3)) return `its footprint was recorded ${fp.recordedAt ?? 'at an unknown time'}, over ${FP_MAX_HOURS} h ago`;
  const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try { git(['cat-file', '-e', `${fp.commit}^{commit}`]); } catch { return `its footprint's commit ${String(fp.commit).slice(0, 12)} is not in the train checkout`; }
  try { git(['merge-base', '--is-ancestor', fp.commit, baseRef]); } catch { return `its footprint's commit ${String(fp.commit).slice(0, 12)} is not an ancestor of main's base`; }
  let changed;
  try { changed = git(['diff', '--name-only', fp.commit, 'HEAD']).split('\n').filter(Boolean); } catch { return `the diff since its footprint's commit ${String(fp.commit).slice(0, 12)} could not be read`; }
  const hit = [...new Set([...footprintHits(fp, changed), ...changed.filter((c) => c === file)])];
  if (hit.length) return `${hit.slice(0, 3).join(', ')}${hit.length > 3 ? ', …' : ''} changed since its footprint (${String(fp.commit).slice(0, 12)})`;
  return null;
}
export async function criticalArea(file, text, { root = process.cwd(), ledger } = {}) {
  if (CRITICAL_FILES.has(file)) return { area: CRITICAL_FILES.get(file), why: 'listed in train-flaky.mjs CRITICAL_FILES' };
  for (const [area, re] of CRITICAL_PATH_WORDS) if (re.test(file)) return { area, why: `its path matches the ${area} words` };
  const hit = CRITICAL_NAME.exec(file.split('/').pop());
  if (hit) return { area: 'named', why: `its name names a critical area (${hit[2].toLowerCase()})` };
  const rr = await loadRiskRules();
  if (!rr) return { area: 'unknown', why: 'risk-rules.mjs is unavailable, so what it loads cannot be checked' };
  const critOf = (mod) => (inertModule(mod, root) ? undefined : rr.RULES.find((r) => CRITICAL_AREAS.has(r.id) && r.pattern.test(mod)));
  let src = ''; try { src = readFileSync(join(root, file), 'utf8'); } catch { /* judged by its footprint */ }
  for (const spec of importsOf(src)) {
    const rel = posix.normalize(posix.join(posix.dirname(file), spec)).replace(/\.(m?js)$/, '.ts');
    const cands = /\.[cm]?[jt]sx?$/.test(rel) ? [rel] : [`${rel}.ts`, `${rel}.tsx`, `${rel}/index.ts`];
    for (const c of cands) { const r = critOf(c); if (r) return { area: r.id, why: `it imports ${c} (${r.label})` }; }
  }
  for (const s of stackSources(text)) { const r = critOf(s); if (r) return { area: r.id, why: `its failure runs through ${s} (${r.label})` }; }
  const led = ledger === undefined ? defaultLedger(root) : ledger;
  const loaded = loadedModules(file, led);
  // No footprint, live or kept before the drop: nothing shows it is NOT critical,
  // so it can never be FLAKY; verdict() sends it down the pre-1229 path (one
  // identical re-gate), not a critical stop (review lane, 2026-12-03).
  if (!loaded) return { area: 'no-footprint', why: 'no readable Tracegate footprint (live or kept before the drop), so it cannot be shown to load no critical module' };
  for (const m of loaded) { const r = critOf(m); if (r) return { area: r.id, why: `it loads ${m} (${r.label})` }; }
  return null;
}

// ── packets ──────────────────────────────────────────────────────────────────
function tg(root, args) {
  return execFileSync('node', [join(root, 'scripts/tracegate.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, TRACEGATE_ROOT: root }, stdio: ['ignore', 'pipe', 'ignore'] });
}
// The packets THIS gate wrote: since <since>, for the train's own commit (a
// peer's run in another worktree of the clone writes to the same ledger).
export function readPackets({ root, since, head }) {
  if (process.env.OPENWOP_TRAIN_PACKETS_FILE) {
    const all = JSON.parse(readFileSync(process.env.OPENWOP_TRAIN_PACKETS_FILE, 'utf8'));
    return all.filter((p) => (!since || String(p.at) >= since) && (!head || String(p.head ?? '').startsWith(head.slice(0, 12)) || String(p.id ?? '').includes(`-${head.slice(0, 12)}-`)));
  }
  const h = String(head ?? '').slice(0, 12);
  if (!h) return [];
  let list = '';
  try { list = tg(root, ['red', 'list', '--n', '20']); } catch { return []; }
  const out = [];
  for (const line of list.split('\n')) {
    const m = line.match(/^\S?\s*(\S+Z)\s+(\S+)\s+failed/);
    if (!m || m[1] < since || !m[2].includes(`-${h}-`)) continue;
    try { out.push(JSON.parse(tg(root, ['red', 'show', m[2]]))); } catch { /* unreadable packet: its files are simply absent */ }
  }
  return out;
}

export async function classifyPackets(packets, opts = {}) {
  const byFile = new Map();
  for (const p of packets) {
    for (const f of p.failed ?? []) {
      if (!f.file) continue;
      const prev = byFile.get(f.file);
      const text = [prev?.text, f.text].filter(Boolean).join('\n');
      byFile.set(f.file, {
        file: f.file, lane: p.lane ?? (f.file.startsWith('frontend/') ? 'frontend' : 'backend'), text,
        packets: [...(prev?.packets ?? []), p.id].filter(Boolean),
        miss: Boolean(prev?.miss || f.miss), head: p.head ?? prev?.head ?? '',
        recheckAlone: prev?.recheckAlone === 'failed' ? 'failed' : (f.recheckAlone ?? f.solo?.result ?? prev?.recheckAlone ?? 'unchecked'),
      });
    }
  }
  // The footprint (live or kept) was recorded on an OLDER tree (review lane, round
  // 3, 2026-12-03). If the train's own diff touches critical source, or a module
  // the test loaded, a module it already imports may now reach critical code, and
  // the old list cannot show otherwise. opts.changed: the train's diff (paths), or
  // null when it could not be read; undefined = not checked (library callers).
  let diffWhy = null;
  if (opts.changed === null) diffWhy = 'the train\'s diff could not be read, so a footprint from an older tree cannot clear it';
  else if (Array.isArray(opts.changed)) {
    const rr = await loadRiskRules();
    const crit = rr ? opts.changed.filter((c) => rr.RULES.some((r) => CRITICAL_AREAS.has(r.id) && r.pattern.test(c))) : opts.changed;
    if (crit.length) diffWhy = `the train's diff touches critical source (${crit.slice(0, 5).join(', ')}${crit.length > 5 ? ', …' : ''}), so a footprint from an older tree cannot clear it`;
  }
  const changed = new Set(Array.isArray(opts.changed) ? opts.changed : []);
  const led = opts.ledger === undefined ? defaultLedger(opts.root ?? process.cwd()) : opts.ledger;
  const files = [];
  for (const r of byFile.values()) {
    const kind = failureKind(r.text);
    const crit = await criticalArea(r.file, r.text, opts);
    const noFp = crit?.area === 'no-footprint';
    const fpr = footprintOf(r.file, led);
    const touched = changed.size ? footprintHits(fpr, [...changed]) : [];
    // Whenever a diff check is asked for, the footprint must also be fresh
    // against its OWN commit; without a base ref it cannot be judged.
    const stale = opts.changed === undefined || noFp ? null
      : !opts.baseRef ? 'no base ref to judge its footprint against'
      : footprintStale(r.file, fpr, { root: opts.root ?? process.cwd(), baseRef: opts.baseRef });
    files.push({ file: r.file, lane: r.lane, kind, critical: crit && !noFp ? crit.area : null, criticalWhy: crit && !noFp ? crit.why : null, noFootprint: noFp, diffTouchesLoaded: touched, staleFootprint: stale, recheckAlone: r.recheckAlone, miss: r.miss, head: r.head, packets: r.packets });
  }
  return { ...verdict(files, { diffWhy }), files };
}

export function verdict(files, { diffWhy = null } = {}) {
  if (!files.length) return { class: 'none', why: 'no failing file could be read from the red packets' };
  const crit = files.filter((f) => f.critical);
  if (crit.length) return { class: 'critical', why: `critical area, never retried: ${crit.map((f) => `${f.file} (${f.critical}: ${f.criticalWhy})`).join('; ')}` };
  const asrt = files.filter((f) => f.kind === 'assertion');
  if (asrt.length) return { class: 'assertion', why: `a wrong-value assertion is never retried as flaky: ${asrt.map((f) => f.file).join(', ')}` };
  const failedAlone = files.filter((f) => f.recheckAlone === 'failed');
  if (failedAlone.length) return { class: 'unknown', why: `failed its solo re-run: ${failedAlone.map((f) => f.file).join(', ')}` };
  const noFp = files.filter((f) => f.noFootprint);
  if (noFp.length) return { class: 'unknown', why: `no footprint shows what it loads, so it cannot be cleared of the critical areas: ${noFp.map((f) => f.file).join(', ')}` };
  if (diffWhy) return { class: 'unknown', why: diffWhy };
  const old = files.filter((f) => f.staleFootprint);
  if (old.length) return { class: 'unknown', why: `a footprint from another tree cannot clear it: ${old.map((f) => `${f.file} (${f.staleFootprint})`).join('; ')}` };
  const stale = files.filter((f) => (f.diffTouchesLoaded ?? []).length);
  if (stale.length) return { class: 'unknown', why: `the train's diff changes a module the failing test loaded, so its footprint from an older tree cannot clear it: ${stale.map((f) => `${f.file} (${f.diffTouchesLoaded.slice(0, 3).join(', ')})`).join('; ')}` };
  const unk = files.filter((f) => f.kind === 'unknown');
  if (unk.length) return { class: 'unknown', why: `not a timeout or load failure: ${unk.map((f) => f.file).join(', ')}` };
  const fe = files.filter((f) => f.lane !== 'backend' || !f.file.startsWith('backend/typescript/'));
  if (fe.length) return { class: 'unknown', why: `only backend files can move to the serial lane: ${fe.map((f) => f.file).join(', ')}` };
  return { class: 'flaky', why: files.map((f) => `${f.file} (${f.kind})`).join(', ') };
}

// ── record ───────────────────────────────────────────────────────────────────
function commonDir(root) {
  return execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
}
export function record({ root, classJson, tree, train, prs }) {
  const c = JSON.parse(readFileSync(classJson, 'utf8'));
  const ledger = process.env.OPENWOP_TRAIN_FLAKY_LEDGER || join(commonDir(root), 'train-flaky.tsv');
  if (!existsSync(ledger)) writeFileSync(ledger, 'at\toutcome\ttrain\tprs\ttree\tfile\tkind\tmiss\tpackets\n');
  const at = new Date().toISOString();
  for (const f of c.files ?? []) {
    appendFileSync(ledger, [at, 'FLAKY', train, prs, tree, f.file, f.kind, f.miss ? 'miss' : '-', (f.packets ?? []).join(',')].join('\t') + '\n');
  }
  if (process.env.OPENWOP_TRAIN_FLAKY_NO_TRACEGATE === '1') return ledger;
  for (const f of c.files ?? []) {
    // The triage log takes misses only (`triage` refuses a file with no logged
    // miss); the gate's own recheck has usually written this row already.
    if (f.miss) { try { tg(root, ['triage', '--lane', f.lane, '--file', f.file, '--verdict', 'flake', ...(f.head ? ['--head', f.head.slice(0, 12)] : [])]); } catch { /* recorded in train-flaky.tsv either way */ } }
  }
  for (const id of new Set((c.files ?? []).flatMap((f) => f.packets ?? []))) {
    try {
      tg(root, ['red', 'annotate', id, '--verdict', 'flake-suspect', '--escalate', 'false', '--confidence', '0.5', '--by', 'merge-train',
        '--reasons', `ADR 1229: the train landed GREEN-WITH-FLAKY at tree ${String(tree).slice(0, 12)} (train ${train}); every failing file was a timeout/load failure outside the critical areas, passed alone, and passed again in the serial lane of a full re-gate of the same tree`]);
    } catch { /* an opinion is advisory */ }
  }
  return ledger;
}

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[i + 1]?.startsWith('--') || argv[i + 1] === undefined ? true : argv[++i];
  return o;
}
async function main(argv) {
  const [cmd, ...rest] = argv; const o = args(rest);
  const root = resolve(o.root && o.root !== true ? o.root : process.cwd());
  if (cmd === 'classify') {
    const packets = readPackets({ root, since: o.since === true ? '' : (o.since ?? ''), head: o.head === true ? '' : (o.head ?? '') });
    // --src: the tree whose test sources are read for direct imports (the train's
    // own checkout, never the main one); --root keeps the Tracegate CLI and ledger.
    const src = o.src && o.src !== true ? resolve(o.src) : root;
    // --diff-base: the train's base; the diff base..HEAD of --src is checked
    // against the critical areas and each test's loaded modules.
    let changed;
    // Given but empty or bare (an unset BASE_OID): unreadable, so FLAKY is refused.
    if ('diff-base' in o) {
      const base = typeof o['diff-base'] === 'string' ? o['diff-base'].trim() : '';
      if (!base) changed = null;
      else { try { changed = execFileSync('git', ['-C', src, 'diff', '--name-only', base, 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean); } catch { changed = null; } }
    }
    const baseRef = typeof o['diff-base'] === 'string' && o['diff-base'].trim() ? o['diff-base'].trim() : undefined;
    process.stdout.write(JSON.stringify(await classifyPackets(packets, { root: src, ledger: o.ledger && o.ledger !== true ? o.ledger : defaultLedger(root), changed, baseRef })) + '\n');
  } else if (cmd === 'kind') {
    process.stdout.write(failureKind(readFileSync(0, 'utf8')) + '\n');
  } else if (cmd === 'record') {
    if (!o['class-json'] || !o.tree || !o.train) { console.error('usage: train-flaky.mjs record --class-json <f> --tree <t> --train <id> --prs <a,b>'); process.exit(2); }
    console.log(record({ root, classJson: o['class-json'], tree: o.tree, train: o.train, prs: o.prs === true ? '' : (o.prs ?? '') }));
  } else {
    console.error('usage: train-flaky.mjs classify --since <iso> --head <sha> [--root <dir>] | record … | kind < text'); process.exit(2);
  }
}
const isEntry = (() => { try { return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1])); } catch { return false; } })();
if (isEntry) {
  main(process.argv.slice(2)).catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
}
