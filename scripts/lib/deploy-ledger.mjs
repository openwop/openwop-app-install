/**
 * The deploy ledger (ADR 1169 F5/F6): one JSON line per backend deploy that
 * reached a verdict, appended by deploy.sh through deploy-canary.mjs.
 *
 *   {"at":"…","commit":"…","revision":"…","target":"run:p/r/s","healthy":true,
 *    "canary":true,"schema":{"postgres":52,"app":27}}
 *
 * The migration guard reads it to decide whether a contract migration's expand
 * has been live and healthy for long enough. The release bus keeps only the
 * CURRENT production per target, not its history, so the bus cannot answer that
 * question; each healthy record is also published to the bus as a
 * `deploy-healthy` event, so another machine can rebuild it later.
 *
 * Location: OPENWOP_DEPLOY_LEDGER, else <git-common-dir>/deploy-ledger/<target>.jsonl,
 * shared by every worktree of the clone. A ledger that is absent is UNKNOWN
 * history, and the guard refuses a contract on unknown history.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';

export function deployTarget(env = process.env) {
  if (!env.OPENWOP_DEPLOY_PROJECT || !env.OPENWOP_DEPLOY_SERVICE) return null;
  return `run:${env.OPENWOP_DEPLOY_PROJECT}/${env.OPENWOP_DEPLOY_REGION || 'us-central1'}/${env.OPENWOP_DEPLOY_SERVICE}`;
}

export function ledgerPath(root, env = process.env) {
  if (env.OPENWOP_DEPLOY_LEDGER) return env.OPENWOP_DEPLOY_LEDGER;
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  let common = r.stdout.trim();
  if (!isAbsolute(common)) common = join(root, common);
  const target = (deployTarget(env) ?? 'unknown-target').replace(/[^A-Za-z0-9._-]+/g, '_');
  return join(common, 'deploy-ledger', `${target}.jsonl`);
}

export function readLedger(path) {
  if (!path || !existsSync(path)) return null;
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

export function appendLedger(path, record) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

/**
 * When did schema item `ref` ({ family: 'postgres'|'app', version }) first go live
 * in a HEALTHY deploy that production has not since rolled back below? Returns
 * epoch ms, or null when the ledger cannot say. Production schema never moves
 * backwards (migrations are forward-only), so the first healthy record at or
 * above the version is when it went live; an UNHEALTHY record at or above it
 * after that restarts the clock, conservatively.
 */
export function liveSince(records, ref) {
  if (!records) return null;
  let since = null;
  for (const r of records) {
    const v = Number(r?.schema?.[ref.family]);
    if (!Number.isFinite(v) || v < ref.version) continue;
    // ADR 1374: a Postgres step at or below the recorded version may still not
    // have run (`pgPending`). Such a record says nothing about it.
    if (ref.family === 'postgres' && Array.isArray(r?.schema?.pgPending) && r.schema.pgPending.map(Number).includes(ref.version)) continue;
    const at = Date.parse(r.at);
    if (!Number.isFinite(at)) continue;
    if (r.healthy === true) { if (since === null) since = at; } else since = null;
  }
  return since;
}
