#!/usr/bin/env node
/**
 * The canary JUDGE and the failure notice (ADR 1169 F5), called by deploy.sh
 * through scripts/lib/deploy-rollback.sh.
 *
 *   watch    --new-rev R --prev-rev P --sha S --shift-at EPOCH_S [--verdict-file F]
 *            After the new revision serves 100% BY NAME and the post-ship gate
 *            (verify + smoke) passed: read the previous revision's baseline over
 *            the window BEFORE the shift, then watch the new revision for
 *            OPENWOP_CANARY_MIN minutes (default 15). Healthy → a ledger record,
 *            exit 0. A breach, or metrics it cannot read → the reason in F, exit 5.
 *            It SHIFTS NOTHING: deploy_canary_gate hands a breach to rollback_run
 *            in deploy-rollback.sh, the one rollback executor (ADR 1198; the two
 *            were reconciled 2026-12-02), so the canary obeys the same rules as a
 *            failed verify, never rolling the backend back across a migration.
 *   notify   --sha S --prev-commit C --revision R --reason TEXT --outcome O [--migration-state F]
 *            A deploy failed (O: rolled-back | kept-migration | unconfirmed | left-live):
 *            publish a fix request listing the deploy's PRs, record the deploy
 *            unhealthy in the ledger, and print the backup restore command if
 *            migrations ran (never run). Always exit 0.
 *   record   --commit S --revision R --healthy true|false --canary true|false
 *            Append a deploy-ledger record (deploy-ledger.mjs).
 *   prs      --from C --to S     The PR numbers merged between two commits.
 *
 * Environment: the deploy.env values deploy.sh exports (OPENWOP_DEPLOY_SERVICE,
 * _PROJECT, _ACCOUNT). Metrics come from lib/cloud-monitoring.mjs
 * (OPENWOP_CANARY_FAKE_METRICS selects the fake). Timing knobs:
 *   OPENWOP_CANARY_MIN     window length in minutes (default 15; fractions allowed)
 *   OPENWOP_CANARY_POLL_S  seconds between interim reads (default 60)
 *   OPENWOP_CANARY_LAG_S   extra wait after the window for metric ingestion (default 180)
 *
 * It never deploys, never shifts traffic and never restores a database.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';
import { parseContractGrant, pgReached } from './lib/pg-contract-grant.mjs';
import { judgeCanary, monitoringClientFromEnv, readReadiness, thresholdsFromEnv, withoutBenignReadiness } from './lib/cloud-monitoring.mjs';
import { appendLedger, deployTarget, ledgerPath } from './lib/deploy-ledger.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const nowS = () => Date.now() / 1000;

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) o[k] = 'true'; else { o[k] = v; i++; } }
  }
  return o;
}

/** The PR numbers between two commits on main: merge commits, and squash subjects ending "(#N)". */
export function prsBetween(from, to, root = ROOT) {
  if (!from || !to) return { prs: [], known: false };
  const ok = spawnSync('git', ['-C', root, 'cat-file', '-e', `${from}^{commit}`]).status === 0;
  if (!ok) return { prs: [], known: false };
  const r = spawnSync('git', ['-C', root, 'log', '--first-parent', '--format=%s', `${from}..${to}`], { encoding: 'utf8' });
  if (r.status !== 0) return { prs: [], known: false };
  const prs = new Set();
  for (const s of r.stdout.split('\n')) {
    const m = /^Merge pull request #(\d+)/.exec(s) ?? /\(#(\d+)\)\s*$/.exec(s);
    if (m) prs.add(Number(m[1]));
  }
  return { prs: [...prs].sort((a, b) => a - b), known: true };
}

function repoName() {
  if (env.OPENWOP_CANARY_REPO) return env.OPENWOP_CANARY_REPO;
  const r = spawnSync('git', ['-C', ROOT, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  const m = /([^/:]+?)(?:\.git)?\s*$/.exec(r.stdout ?? '');
  return m ? m[1] : 'openwop-app';
}

/** Publish through release-bus.mjs (advisory, fail-open, OPENWOP_RELEASE_BUS=off honoured). */
export function busPublish(event) {
  if ((env.OPENWOP_RELEASE_BUS ?? 'on') === 'off') { console.log(`  bus       OFF — would have published: ${JSON.stringify(event)}`); return; }
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/lib/release-bus.mjs'), 'publish', JSON.stringify(event)], { encoding: 'utf8', timeout: 30_000 });
  process.stdout.write(`  bus       ${(r.stdout || r.stderr || '').trim() || 'no output'}\n`);
}

const OUTCOME_TEXT = {
  'rolled-back': 'rolled back',
  'kept-migration': 'failed; the backend was NOT rolled back because the release changed migrations',
  unconfirmed: 'failed; the rollback was NOT confirmed',
  'left-live': 'failed and was left live (auto-rollback off)',
};
export function fixRequest({ sha, prevCommit, reason, migration, outcome = 'rolled-back' }) {
  const { prs, known } = prsBetween(prevCommit, sha);
  const repo = repoName();
  const text = `deploy ${String(sha).slice(0, 12)} ${OUTCOME_TEXT[outcome] ?? outcome}: ${reason}. `
    + (known ? (prs.length ? `PRs in it: ${prs.map((n) => `#${n}`).join(' ')}.` : 'No PR merges between the two commits.') : 'PR list unavailable (the previous commit is not in this clone).')
    + (migration ? ` Migrations ran (backup ${migration.backupId ?? '?'}); the backup is NOT restored automatically.` : '');
  return {
    kind: 'note',
    from: `deploy@${hostname().split('.')[0]}`,
    to: env.OPENWOP_FIX_REQUEST_TO || '*',
    re: `fix-request ${repo} deploy ${sha}`,
    text,
    repo, sha, prevCommit: prevCommit || null, prs, reason, outcome,
  };
}

function readMigrationState(file) {
  if (!file || !existsSync(file)) return null;
  try { const s = JSON.parse(readFileSync(file, 'utf8')); return s && s.ran ? s : null; } catch { return null; }
}

/**
 * The schema this deploy's revision REACHES, for the ledger the migration guard
 * times contracts by. Postgres: the newest migration, unless deploy.sh says the
 * revision was granted fewer contracts (ADR 1169 F6, decision 2026-12-20). Then
 * it is what the boot runner does: from the serving revision's state
 * (OPENWOP_DEPLOY_PG_BASE, plus OPENWOP_DEPLOY_PG_BASE_PENDING, the steps at or
 * below it that had not run) under the new grant (OPENWOP_DEPLOY_PG_GRANT).
 * Since ADR 1374 the runner SKIPS an ungranted contract and runs later steps, so
 * `postgres` is the highest step that ran and `pgPending` lists the steps that
 * did not (omitted when none), a contract above `postgres` included. `liveSince` never counts a record
 * whose `pgPending` names the expand it is asked about. Recording the newest
 * migration with no pending list would start a contract's clock on an expand
 * that never ran, or claim a contract that did not.
 */
export function schemaNow(env_ = env) {
  try {
    const pg = readFileSync(join(ROOT, 'backend/typescript/src/storage/postgres/schema.ts'), 'utf8');
    const app = readFileSync(join(ROOT, 'backend/typescript/src/host/appMigrations.ts'), 'utf8');
    // pgEntries searches for the end marker AFTER the table: `LATEST_SCHEMA_VERSION`
    // is also named near the top of schema.ts, and slicing to that first hit gave an
    // empty body, so every ledger record said postgres 0 and no contract could pass.
    const grant = env_.OPENWOP_DEPLOY_PG_GRANT;
    const base = Number(env_.OPENWOP_DEPLOY_PG_BASE);
    const basePending = String(env_.OPENWOP_DEPLOY_PG_BASE_PENDING ?? '').split(',').map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).map(Number);
    const { reached, pending } = pgReached(pg, grant === undefined ? 'all' : parseContractGrant(grant).grant, Number.isFinite(base) && base > 0 ? base : 0, basePending);
    const appMax = Math.max(0, ...[...app.slice(app.indexOf('APP_MIGRATIONS')).matchAll(/version:\s*(\d+)/g)].map((m) => Number(m[1])));
    return { postgres: reached, ...(pending.length ? { pgPending: pending } : {}), app: appMax, ...(grant !== undefined ? { pgContractGrant: String(grant) } : {}) };
  } catch { return null; }
}

export function record({ commit, revision, healthy, canary, reason }) {
  const path = ledgerPath(ROOT);
  if (!path) { console.log('  ledger    SKIPPED — no git common dir and no OPENWOP_DEPLOY_LEDGER'); return; }
  const rec = { at: new Date().toISOString(), commit, revision, target: deployTarget(), healthy, canary, schema: schemaNow(), ...(reason ? { reason } : {}) };
  appendLedger(path, rec);
  console.log(`  ledger    ${healthy ? 'healthy' : 'UNHEALTHY'} ${String(commit).slice(0, 12)} ${revision} → ${path}`);
  if (healthy) busPublish({ kind: 'deploy-healthy', commit, revision, target: rec.target, canary, schema: rec.schema });
}

/** A failed deploy, told once (rollback_run / the gates in deploy-rollback.sh call it). */
export function notify({ sha, prevCommit, revision, reason, outcome, migrationState }) {
  const migration = readMigrationState(migrationState);
  const req = fixRequest({ sha, prevCommit, reason, migration, outcome });
  console.log(`  fix-request: ${req.re} — ${req.text}`);
  busPublish(req);
  record({ commit: sha, revision, healthy: false, canary: true, reason });
  if (migration) printMigrationRecovery(migration, outcome);
  return 0;
}

function printMigrationRecovery(m, outcome) {
  console.log('');
  if (outcome === 'rolled-back') console.log('  migrations ran in this deploy. The code is rolled back; the SCHEMA is not.');
  else console.log('  migrations ran in this deploy. The backend was NOT rolled back: the previous binary was never run against this schema.');
  if (m.scratch) console.log(`  The rehearsal copy is kept for the fixer: ${m.scratch}`);
  if (m.restoreCommand) {
    console.log('  Restoring the backup over production LOSES EVERY WRITE SINCE IT WAS TAKEN. It is the user\'s call alone.');
    console.log('  If, and only if, the user decides to, the command is (NOT run):');
    console.log(`    ${m.restoreCommand}`);
  }
}

export async function watch({ newRev, prevRev, sha, shiftAt, verdictFile }) {
  const client = monitoringClientFromEnv(process.env, { newRev, prevRev });
  const windowMin = Number(env.OPENWOP_CANARY_MIN ?? 15);
  const fromEnv = thresholdsFromEnv();
  // A window shorter than the p95 wait must still judge p95 in its final read.
  const thresholds = { ...fromEnv, p95MinMinutes: Math.min(fromEnv.p95MinMinutes, windowMin) };
  const pollS = Number(env.OPENWOP_CANARY_POLL_S ?? 60);
  const lagS = Number(env.OPENWOP_CANARY_LAG_S ?? 180);
  if (!(windowMin > 0) || !(pollS >= 0) || !(lagS >= 0) || !Number.isFinite(shiftAt)) {
    console.error(`deploy-canary: OPENWOP_CANARY_MIN must be > 0 (got ${env.OPENWOP_CANARY_MIN}), POLL_S/LAG_S ≥ 0, and --shift-at an epoch`);
    return 2;
  }
  const end = shiftAt + windowMin * 60;
  // Every verdict line carries its UTC time, so a rollback can be timed from the
  // deploy log alone (the ADR 1253 phase 2 drill had to use Cloud Run's audit log).
  const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  // A breach is a verdict, not an action: the reason goes to the caller, which
  // rolls back through deploy-rollback.sh (or reports, with auto-rollback off).
  const roll = (reason) => {
    console.log(`  canary    BREACH — ${reason}  [${stamp()}]`);
    if (verdictFile) writeFileSync(verdictFile, reason);
    return 5;
  };
  // #6813 — the deploy's own readiness probes are left out only while this host's
  // readiness 503 is the accepted kind (a managed provider with no key; config and
  // storage passing). Read again before EVERY verdict that has probes to leave out: one
  // bad reading (storage failing, another commit, no answer) counts them all, for the
  // rest of the watch.
  let keylessSeen = false; let badSeen = false;
  const forVerdict = async (stats) => {
    if (!stats?.readinessProbes) return stats;
    if (!badSeen) {
      const now = await readReadiness({ base: env.BASE, sha });
      if (now === 'keyless') keylessSeen = true;
      if (now === 'bad') { badSeen = true; console.log(`  note      readiness is not a plain keyless-provider 503: its probes count as 5xx from here on  [${stamp()}]`); }
    }
    return keylessSeen && !badSeen ? withoutBenignReadiness(stats) : stats;
  };
  const readWithRetry = async (rev, a, b) => {
    let last;
    for (let i = 0; i < 3; i++) {
      try { return { stats: await client.revisionStats(rev, a, b) }; } catch (e) { last = e; await sleep(Math.min(5, pollS) * 1000); }
    }
    return { error: last?.message ?? 'unreadable' };
  };
  console.log('');
  console.log(`▶ canary — ${newRev} for ${windowMin} min against ${prevRev}'s baseline (${client.kind})  [${stamp()}]`);
  const base = await readWithRetry(prevRev, shiftAt - windowMin * 60, shiftAt);
  if (base.error) return roll(`canary: the baseline could not be read (${base.error})`);
  // The baseline too: probes left out of one side only would loosen or tighten the limit.
  let b = await forVerdict(base.stats);
  const how = (x) => (x?.p95Source === 'request-log' ? ` (${x.streams} live stream(s) left out)` : x?.p95Source ? ' (metric: live streams counted)' : '') + (x?.readiness503 ? ` (${x.readiness503} readiness 503 probe(s) left out)` : '');
  console.log(`  baseline  ${b ? `${b.requests} req, ${b.r5xx} 5xx, p95 ${b.p95Ms ?? '?'} ms${how(b)}, ${b.errorLogs} error logs` : 'none recorded'}`);
  // Interim reads stop early on a clear breach (enough traffic to judge); the final read decides.
  while (nowS() + pollS < end + lagS) {
    await sleep(pollS * 1000);
    const t = Math.min(nowS(), end);
    const r = await readWithRetry(newRev, shiftAt, t);
    if (r.error) continue;
    r.stats = await forVerdict(r.stats);
    if (badSeen) b = base.stats;
    const v = judgeCanary({ baseline: b, canary: r.stats, baselineMin: windowMin, canaryMin: Math.max((t - shiftAt) / 60, 1 / 60), thresholds });
    console.log(`  t+${Math.round((t - shiftAt) / 60)}m     ${r.stats?.requests ?? 0} req, ${r.stats?.r5xx ?? 0} 5xx, p95 ${r.stats?.p95Ms ?? '?'} ms${how(r.stats)}, ${r.stats?.errorLogs ?? 0} error logs${v.healthy ? '' : ` — BREACH: ${v.breaches.join('; ')}`}  [${stamp()}]`);
    if (!v.healthy && (r.stats?.requests ?? 0) >= thresholds.minRequests) return roll(`canary breach at t+${Math.round((t - shiftAt) / 60)}m: ${v.breaches.join('; ')}`);
  }
  await sleep((end + lagS - nowS()) * 1000);
  const fin = await readWithRetry(newRev, shiftAt, end);
  if (fin.error) return roll(`canary: the new revision's metrics could not be read (${fin.error})`);
  fin.stats = await forVerdict(fin.stats);
  if (badSeen) b = base.stats;
  const v = judgeCanary({ baseline: b, canary: fin.stats ?? { requests: 0, r5xx: 0, p95Ms: null, errorLogs: 0 }, baselineMin: windowMin, canaryMin: windowMin, thresholds });
  const s = fin.stats ?? { requests: 0, r5xx: 0, p95Ms: null, errorLogs: 0 };
  console.log(`  window    ${s.requests} req, ${s.r5xx} 5xx, p95 ${s.p95Ms ?? '?'} ms${how(s)}, ${s.errorLogs} error logs`);
  for (const n of v.notes) console.log(`  note      ${n}`);
  if (!v.healthy) return roll(`canary breach: ${v.breaches.join('; ')}`);
  console.log(`  canary    HEALTHY — ${newRev} keeps 100%  [${stamp()}]`);
  record({ commit: sha, revision: newRev, healthy: true, canary: true });
  return 0;
}

if (isEntryModule(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = parseArgs(rest);
  const run = async () => {
    switch (cmd) {
      case 'watch':
        if (!o['new-rev'] || !o['prev-rev'] || o['prev-rev'] === 'true' || !o.sha || !o['shift-at']) { console.error('watch needs --new-rev --prev-rev --sha --shift-at'); return 2; }
        return watch({ newRev: o['new-rev'], prevRev: o['prev-rev'], sha: o.sha, shiftAt: Number(o['shift-at']), verdictFile: o['verdict-file'] });
      case 'notify': {
        if (!o.sha || !o.reason) { console.error('notify needs --sha --reason [--prev-commit --revision --outcome --migration-state]'); return 2; }
        const val = (k) => (o[k] && o[k] !== 'true' ? o[k] : '');
        return notify({ sha: o.sha, prevCommit: val('prev-commit'), revision: val('revision'), reason: o.reason, outcome: val('outcome') || 'unconfirmed', migrationState: val('migration-state') });
      }
      case 'record':
        record({ commit: o.commit, revision: o.revision, healthy: o.healthy === 'true', canary: o.canary === 'true' }); return 0;
      case 'prs': { const r = prsBetween(o.from, o.to); console.log(r.known ? r.prs.join(' ') : 'unknown'); return 0; }
      default:
        console.error('usage: deploy-canary.mjs watch|notify|record|prs …  (see the header)'); return 2;
    }
  };
  run().then((code) => process.exit(code)).catch((e) => { console.error(`deploy-canary: ${e.stack ?? e}`); process.exit(4); });
}
