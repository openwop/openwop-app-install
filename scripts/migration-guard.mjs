#!/usr/bin/env node
/**
 * The migration guardrails (ADR 1169 F6). deploy.sh calls `preflight` before the
 * backend deploy. A release that adds migrations ships only when all of these hold:
 *
 *   (a) every new postgres MIGRATIONS entry and APP_MIGRATIONS entry is classified
 *       expand / contract / mixed / unknown (static rules + releases.json + a
 *       declared kind, see `classifyEntry`);
 *   (b) nothing is mixed (split it) or unknown (declare it);
 *   (c) a contract names the expand it completes, and the deploy ledger shows that
 *       expand live and healthy for OPENWOP_CONTRACT_MIN_DAYS (default 7) days;
 *   (d) a fresh backup completed and was verified (OPENWOP_MIGRATION_BACKUP_CMD, or
 *       `gcloud sql backups create` on OPENWOP_DEPLOY_SQL_INSTANCE polled to SUCCESSFUL);
 *   (e) the rehearsal hook (OPENWOP_MIGRATION_REHEARSAL_CMD) restored that backup to
 *       a scratch copy, ran the migrations and the integrity check, inside the
 *       time budget (OPENWOP_MIGRATION_REHEARSAL_BUDGET_S, default 900).
 *
 * Restoring a backup over PRODUCTION is never done here or anywhere in the deploy.
 * It loses every write since the backup, so it is the user's decision alone: the
 * guard prints the exact command and runs nothing.
 *
 *   classify  --base <commit> | --all  [--head <commit>] [--json]
 *   preflight --base <commit> --sha <commit> [--head <commit>] --state-file <f>
 *             exit 0 = no new migrations, or every guardrail held; 1 = refused
 *   failed    --state-file <f> --sha <commit> --base <commit> --reason <text>
 *             a production migration failed: print the recovery, publish a fix request
 *   restore-hint --backup-id <id>      print (never run) the production restore command
 *
 * Postgres only: production is Postgres. The sqlite map mirrors it, and its table
 * rebuilds would read as DROP/RENAME to these rules, so it is not classified.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';
import { ledgerPath, liveSince, readLedger } from './lib/deploy-ledger.mjs';
import { busPublish, fixRequest } from './deploy-canary.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PG_FILE = 'backend/typescript/src/storage/postgres/schema.ts';
const APP_FILE = 'backend/typescript/src/host/appMigrations.ts';
const env = process.env;
const DAY_MS = 86_400_000;

// ── reading the sources ──────────────────────────────────────────────────────
export function readAt(commit, rel, root = ROOT) {
  if (!commit) return readFileSync(join(root, rel), 'utf8');
  const r = spawnSync('git', ['-C', root, 'show', `${commit}:${rel}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`cannot read ${rel} at ${commit}: ${(r.stderr || '').trim().split('\n')[0]}`);
  return r.stdout;
}

/** postgres MIGRATIONS → Map<version, body text>. */
export function pgEntries(src) {
  const start = src.indexOf('MIGRATIONS');
  let end = src.indexOf('LATEST_SCHEMA_VERSION', start);
  if (end < 0) end = src.length;
  const body = src.slice(start, end);
  const heads = [...body.matchAll(/^ {2}(\d+):\s*(?:async\s*)?\(/gm)];
  const out = new Map();
  heads.forEach((m, i) => out.set(Number(m[1]), body.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : body.length)));
  return out;
}

/** APP_MIGRATIONS → Map<version, entry text> (each top-level `{ … }` in the array). */
export function appEntries(src) {
  const start = src.indexOf('APP_MIGRATIONS');
  if (start < 0) return new Map();
  let end = src.indexOf('\n];', start);
  if (end < 0) end = src.length;
  const body = src.slice(start, end);
  const heads = [...body.matchAll(/^ {2}\{/gm)];
  const out = new Map();
  heads.forEach((m, i) => {
    const chunk = body.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : body.length);
    const v = /\bversion:\s*(\d+)/.exec(chunk);
    if (v) out.set(Number(v[1]), chunk);
  });
  return out;
}

// ── classification ───────────────────────────────────────────────────────────
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1')
    .replace(/(^|\s)--[^\n]*/g, '$1');
}

/** A declared kind: `// migration-kind: expand|contract [expands=pg:N|app:N]`, or `kind: 'expand'` (+ `expands: 'pg:N'`). */
export function declaredKind(text) {
  const c = /migration-kind:\s*(expand|contract)\b(?:[^\n]*?\bexpands=(pg|app):(\d+))?/.exec(text);
  if (c) return { kind: c[1], expands: c[2] ? { family: c[2] === 'pg' ? 'postgres' : 'app', version: Number(c[3]) } : null };
  const code = stripComments(text);
  const k = /\bkind:\s*['"](expand|contract)['"]/.exec(code);
  if (k) {
    const e = /\bexpands:\s*['"](pg|app):(\d+)['"]/.exec(code);
    return { kind: k[1], expands: e ? { family: e[1] === 'pg' ? 'postgres' : 'app', version: Number(e[2]) } : null };
  }
  return null;
}

/**
 * The static rules, on comment-stripped SQL text. Returns the evidence for each side.
 *   expand:   CREATE TABLE · ADD COLUMN (nullable, or with a DEFAULT) · CREATE INDEX
 *             (CONCURRENTLY, or plain with a warning) · DROP NOT NULL · CREATE
 *             SEQUENCE/EXTENSION · INSERT (seed) · an UPDATE whose SET targets are
 *             all columns this same migration adds (a backfill keeping the old shape)
 *   contract: DROP (anything but NOT NULL) · RENAME · ALTER … TYPE · SET NOT NULL ·
 *             ADD COLUMN … NOT NULL without a DEFAULT · ADD CONSTRAINT / PRIMARY KEY /
 *             CREATE UNIQUE INDEX (tightening) · DELETE FROM · TRUNCATE · any other UPDATE
 */
export function staticEvidence(text) {
  const sql = stripComments(text).replace(/\s+/g, ' ').toUpperCase();
  const expand = []; const contract = []; const warnings = [];
  const added = new Set();
  for (const m of sql.matchAll(/\bADD COLUMN (?:IF NOT EXISTS )?("?[A-Z_][A-Z0-9_]*"?)([^,;`'"]*)/g)) {
    const col = m[1].replace(/"/g, '');
    const rest = m[2];
    added.add(col);
    if (/\bNOT NULL\b/.test(rest) && !/\bDEFAULT\b/.test(rest)) contract.push(`ADD COLUMN ${col} NOT NULL without a DEFAULT`);
    else expand.push(`ADD COLUMN ${col}`);
  }
  if (/\bCREATE (?:UNLOGGED )?TABLE\b/.test(sql)) expand.push('CREATE TABLE');
  for (const m of sql.matchAll(/\bCREATE (UNIQUE )?INDEX (CONCURRENTLY )?/g)) {
    if (m[1]) contract.push('CREATE UNIQUE INDEX (tightens what the old binary may write)');
    else if (m[2]) expand.push('CREATE INDEX CONCURRENTLY');
    else { expand.push('CREATE INDEX'); warnings.push('plain CREATE INDEX blocks writes while it builds; the rehearsal time budget is what bounds it'); }
  }
  if (/\bDROP NOT NULL\b/.test(sql)) expand.push('DROP NOT NULL');
  if (/\bCREATE (?:SEQUENCE|EXTENSION)\b/.test(sql)) expand.push('CREATE SEQUENCE/EXTENSION');
  if (/\bINSERT INTO\b/.test(sql)) expand.push('INSERT (seed)');
  for (const m of sql.matchAll(/\bDROP (?!NOT NULL)([A-Z]+)/g)) contract.push(`DROP ${m[1]}`);
  if (/\bRENAME\b/.test(sql)) contract.push('RENAME');
  if (/\bALTER (?:COLUMN [A-Z_"][A-Z0-9_"]* (?:SET DATA )?TYPE|TYPE)\b/.test(sql)) contract.push('ALTER … TYPE');
  if (/\bSET NOT NULL\b/.test(sql)) contract.push('SET NOT NULL');
  if (/\bADD (?:CONSTRAINT|PRIMARY KEY)\b/.test(sql)) contract.push('ADD CONSTRAINT/PRIMARY KEY (tightening)');
  if (/\bDELETE FROM\b/.test(sql)) contract.push('DELETE FROM');
  if (/\bTRUNCATE\b/.test(sql)) contract.push('TRUNCATE');
  for (const m of sql.matchAll(/\bUPDATE ("?[A-Z_][A-Z0-9_.]*"?) SET (.*?)(?:\bWHERE\b|;|`|$)/g)) {
    if (m[1] === '__SCHEMA_VERSION') continue;
    const targets = [...m[2].matchAll(/(?:^|,)\s*"?([A-Z_][A-Z0-9_]*)"?\s*=/g)].map((t) => t[1]);
    if (targets.length && targets.every((t) => added.has(t))) expand.push(`UPDATE ${m[1]} backfilling new column(s) ${targets.join(', ')}`);
    else contract.push(`UPDATE ${m[1]} SET ${targets.join(', ') || '?'} (rewrites existing data)`);
  }
  return { expand, contract, warnings };
}

/** The release in releases.json that first carries `version` of `family`, if any. */
export function releaseFor(manifest, family, version) {
  const rel = [...(manifest?.releases ?? [])].reverse(); // oldest first
  return rel.find((r) => family === 'postgres' ? Number(r?.schemaVersion?.postgres) >= version : Number(r?.appMigrationVersion) >= version) ?? null;
}

/**
 * Classify one entry. kind ∈ expand | contract | mixed | unknown | mismatch.
 * A declaration may name an unknown entry's kind, or make an expand stricter
 * (contract); it may never call contract statements an expand (mismatch).
 */
export function classifyEntry({ family, version, text, manifest }) {
  // App migrations run over the Storage API, not SQL: the SQL rules would read
  // their names and helper calls as statements (`name: 'rename-…'` is not a RENAME).
  // Their kind is declared, or they are unknown.
  const ev = family === 'postgres' ? staticEvidence(text) : { expand: [], contract: [], warnings: [] };
  const decl = declaredKind(text);
  const reasons = family === 'postgres' ? [] : ['app migration: no SQL rules apply, the kind must be declared'];
  let stat = ev.contract.length && ev.expand.length ? 'mixed' : ev.contract.length ? 'contract' : ev.expand.length ? 'expand' : 'unknown';
  if (ev.contract.length) reasons.push(`contract: ${ev.contract.join('; ')}`);
  if (ev.expand.length) reasons.push(`expand: ${ev.expand.join('; ')}`);
  const release = releaseFor(manifest, family, version);
  if (release && release.rollingSafe === false) {
    // Release-level, so conservative: every migration that release introduced counts.
    reasons.push(`releases.json ${release.version} is rollingSafe:false: ${String(release.rollingUnsafeReason ?? 'no reason given').slice(0, 120)}`);
    if (stat === 'expand' || stat === 'unknown') stat = 'contract';
  }
  let kind = stat;
  if (decl) {
    reasons.push(`declared ${decl.kind}${decl.expands ? ` expanding ${decl.expands.family}:${decl.expands.version}` : ''}`);
    if (stat === 'unknown') kind = decl.kind;
    else if (decl.kind === 'contract' && stat === 'expand') kind = 'contract';
    else if (decl.kind === 'expand' && (stat === 'contract' || stat === 'mixed')) kind = 'mismatch';
  }
  return { family, version, kind, expands: decl?.expands ?? null, reasons, warnings: ev.warnings };
}

export function newEntries({ base, head, root = ROOT }) {
  const manifest = JSON.parse(readAt(head, 'releases.json', root));
  const out = [];
  for (const [family, file, parse] of [['postgres', PG_FILE, pgEntries], ['app', APP_FILE, appEntries]]) {
    const before = base === null ? new Map() : parse(readAt(base, file, root));
    const after = parse(readAt(head, file, root));
    const max = Math.max(0, ...before.keys());
    for (const [v, text] of [...after].sort((a, b) => a[0] - b[0])) if (v > max) out.push(classifyEntry({ family, version: v, text, manifest }));
  }
  return out;
}

// ── policy ───────────────────────────────────────────────────────────────────
export function policy(entries, { ledger, nowMs = Date.now(), minDays = Number(env.OPENWOP_CONTRACT_MIN_DAYS ?? 7) } = {}) {
  const refusals = [];
  for (const e of entries) {
    const id = `${e.family}:${e.version}`;
    if (e.kind === 'mixed') refusals.push(`${id} is MIXED (expand and contract in one step) — split it into an expand now and a contract in a later release`);
    else if (e.kind === 'unknown') refusals.push(`${id} matches no rule — declare it (\`// migration-kind: expand\`, or \`kind: 'expand'\` on an app migration)`);
    else if (e.kind === 'mismatch') refusals.push(`${id} is declared expand but contains contract statements (${e.reasons[0]})`);
    else if (e.kind === 'contract') {
      if (!e.expands) { refusals.push(`${id} is a CONTRACT that names no expand — declare \`expands=pg:N\` (or app:N) so its 7-day clock can be read`); continue; }
      const since = liveSince(ledger, e.expands);
      if (since === null) refusals.push(`${id} contracts ${e.expands.family}:${e.expands.version}, whose live-and-healthy history is UNKNOWN (no ledger record) — refusing`);
      else {
        const days = (nowMs - since) / DAY_MS;
        if (days < minDays) refusals.push(`${id} contracts ${e.expands.family}:${e.expands.version}, live and healthy only ${days.toFixed(1)} days (< ${minDays})`);
      }
    }
  }
  return refusals;
}

// ── backup ───────────────────────────────────────────────────────────────────
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const gcId = () => [`--project=${env.OPENWOP_DEPLOY_PROJECT ?? ''}`, ...(env.OPENWOP_DEPLOY_ACCOUNT ? [`--account=${env.OPENWOP_DEPLOY_ACCOUNT}`] : [])];

export function takeBackup({ sha }) {
  if (env.OPENWOP_MIGRATION_BACKUP_CMD) {
    // Contract: exit 0 and print the verified backup's id as the last stdout line.
    const r = spawnSync('bash', ['-c', env.OPENWOP_MIGRATION_BACKUP_CMD], { encoding: 'utf8', env: { ...env, MIGRATION_SHA: sha, MIGRATION_ROOT: ROOT }, timeout: Number(env.OPENWOP_MIGRATION_BACKUP_TIMEOUT_S ?? 1800) * 1000 });
    const id = (r.stdout ?? '').trim().split('\n').filter(Boolean).pop() ?? '';
    if (r.status !== 0 || !id) return { error: `backup hook exited ${r.status ?? r.signal}${r.stderr ? `: ${r.stderr.trim().split('\n').pop()}` : ''}${id ? '' : ' (printed no backup id)'}` };
    return { id, how: 'OPENWOP_MIGRATION_BACKUP_CMD' };
  }
  const inst = env.OPENWOP_DEPLOY_SQL_INSTANCE;
  if (!inst) return { error: 'no backup is configured: set OPENWOP_DEPLOY_SQL_INSTANCE in deploy.env (or OPENWOP_MIGRATION_BACKUP_CMD)' };
  const desc = `adr1169 pre-migration ${String(sha).slice(0, 12)} ${new Date().toISOString()}`;
  const c = spawnSync('gcloud', ['sql', 'backups', 'create', `--instance=${inst}`, `--description=${desc}`, ...gcId(), '--quiet'], { encoding: 'utf8', timeout: 3_600_000 });
  if (c.status !== 0) return { error: `gcloud sql backups create failed: ${(c.stderr ?? '').trim().split('\n').pop()}` };
  const deadline = Date.now() + Number(env.OPENWOP_MIGRATION_BACKUP_TIMEOUT_S ?? 1800) * 1000;
  const pollMs = Number(env.OPENWOP_MIGRATION_BACKUP_POLL_S ?? 15) * 1000;
  for (;;) {
    const l = spawnSync('gcloud', ['sql', 'backups', 'list', `--instance=${inst}`, '--limit=20', '--format=json', ...gcId()], { encoding: 'utf8', timeout: 120_000 });
    let items = [];
    try { items = JSON.parse(l.stdout || '[]'); } catch { /* re-poll */ }
    const mine = items.find((b) => b?.description === desc);
    if (mine?.status === 'SUCCESSFUL') return { id: String(mine.id), how: `gcloud sql backups (${inst})` };
    if (mine && /FAILED|DELETED|SKIPPED/.test(String(mine.status))) return { error: `backup ${mine.id} ended ${mine.status}` };
    if (Date.now() + pollMs > deadline) return { error: `backup not SUCCESSFUL within the timeout (last status: ${mine?.status ?? 'not listed'})` };
    sleepSync(pollMs);
  }
}

export function restoreCommand(backupId) {
  if (env.OPENWOP_MIGRATION_RESTORE_HINT) return env.OPENWOP_MIGRATION_RESTORE_HINT.replaceAll('{backup}', backupId);
  const inst = env.OPENWOP_DEPLOY_SQL_INSTANCE || '<instance>';
  return `gcloud sql backups restore ${backupId} --restore-instance=${inst} --backup-instance=${inst} --project=${env.OPENWOP_DEPLOY_PROJECT || '<project>'}`;
}

// ── rehearsal ────────────────────────────────────────────────────────────────
export function rehearse({ backupId, sha }) {
  const cmd = env.OPENWOP_MIGRATION_REHEARSAL_CMD;
  if (!cmd) return Promise.resolve({ error: 'no rehearsal is configured (OPENWOP_MIGRATION_REHEARSAL_CMD) — no rehearsal, no migration' });
  const budgetS = Number(env.OPENWOP_MIGRATION_REHEARSAL_BUDGET_S ?? 900);
  const dir = mkdtempSync(join(tmpdir(), 'owp-rehearsal-'));
  const scratchFile = join(dir, 'scratch');
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', cmd], { stdio: ['ignore', 'inherit', 'inherit'], detached: true,
      env: { ...env, MIGRATION_BACKUP_ID: backupId, MIGRATION_SHA: sha, MIGRATION_BUDGET_S: String(budgetS), MIGRATION_ROOT: ROOT, MIGRATION_SCRATCH_FILE: scratchFile } });
    let over = false;
    const timer = setTimeout(() => { over = true; try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref(); }, budgetS * 1000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      const scratch = existsSync(scratchFile) ? readFileSync(scratchFile, 'utf8').trim() : null;
      rmSync(dir, { recursive: true, force: true });
      if (over) resolve({ error: `rehearsal over its ${budgetS}s budget (killed)`, seconds, scratch });
      else if (code !== 0) resolve({ error: `rehearsal failed (exit ${code ?? signal})`, seconds, scratch });
      else resolve({ seconds, scratch });
    });
  });
}

// ── commands ─────────────────────────────────────────────────────────────────
function refuse(lines, { sha, base, publish = true }) {
  console.error('migration-guard: REFUSED — the deploy is held; no migration ran.');
  for (const l of lines) console.error(`  - ${l}`);
  if (publish) busPublish(fixRequest({ sha, prevCommit: base, reason: `migration guard: ${lines.join(' | ')}`.slice(0, 900), migration: null }));
  return 1;
}

export async function preflight({ base, head, sha, stateFile }) {
  const write = (s) => { if (stateFile) writeFileSync(stateFile, JSON.stringify(s, null, 2)); };
  write({ ran: false });
  if (!base) return refuse(['the previous serving commit is unknown, so which migrations are new cannot be told'], { sha, base });
  let entries;
  try { entries = newEntries({ base, head }); } catch (e) { return refuse([e.message], { sha, base }); }
  if (!entries.length) { console.log('  migrations none new since the serving commit'); return 0; }
  console.log(`▶ migration guard — ${entries.length} new migration(s) (ADR 1169 F6)`);
  for (const e of entries) {
    console.log(`  ${e.family}:${e.version}  ${e.kind.toUpperCase()}  ${e.reasons.join(' · ')}`);
    for (const w of e.warnings) console.log(`      warn: ${w}`);
  }
  const refusals = policy(entries, { ledger: readLedger(ledgerPath(ROOT)) });
  if (refusals.length) return refuse(refusals, { sha, base });
  const b = takeBackup({ sha });
  if (b.error) return refuse([`no verified backup, no migration: ${b.error}`], { sha, base });
  console.log(`  backup    ${b.id} SUCCESSFUL (${b.how})`);
  const r = await rehearse({ backupId: b.id, sha });
  if (r.error) return refuse([`${r.error}${r.scratch ? `; scratch copy KEPT: ${r.scratch}` : ''}`], { sha, base });
  console.log(`  rehearsal OK in ${r.seconds}s`);
  write({ ran: true, backupId: b.id, restoreCommand: restoreCommand(b.id), scratch: r.scratch ?? null, rehearsalS: r.seconds, migrations: entries.map((e) => ({ id: `${e.family}:${e.version}`, kind: e.kind })) });
  return 0;
}

export function failed({ stateFile, sha, base, reason }) {
  let s = null;
  try { s = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* none */ }
  console.error(`migration-guard: production migration FAILED — ${reason}`);
  if (s?.scratch) console.error(`  The rehearsal copy is kept for the fixer: ${s.scratch}`);
  if (s?.restoreCommand) {
    console.error('  Restoring the backup over production LOSES EVERY WRITE SINCE IT WAS TAKEN. It is the user\'s call alone.');
    console.error('  If, and only if, the user decides to, the command is (NOT run):');
    console.error(`    ${s.restoreCommand}`);
  }
  busPublish(fixRequest({ sha, prevCommit: base, reason: `production migration failed: ${reason}`, migration: s?.ran ? s : null }));
  return 1;
}

if (isEntryModule(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) { const v = rest[i + 1]; if (v === undefined || v.startsWith('--')) o[rest[i].slice(2)] = 'true'; else { o[rest[i].slice(2)] = v; i++; } }
  const val = (k) => (o[k] && o[k] !== 'true' ? o[k] : '');
  const run = async () => {
    switch (cmd) {
      case 'classify': {
        if (!o.all && !val('base')) { console.error('classify needs --base <commit> (or --all)'); return 2; }
        const entries = newEntries({ base: o.all ? null : val('base'), head: val('head') });
        if (o.json) console.log(JSON.stringify(entries, null, 2));
        else for (const e of entries) console.log(`${e.family}:${e.version}\t${e.kind}\t${e.reasons.join(' · ')}`);
        return 0;
      }
      case 'preflight': return preflight({ base: val('base'), head: val('head'), sha: val('sha'), stateFile: val('state-file') });
      case 'failed': return failed({ stateFile: val('state-file'), sha: val('sha'), base: val('base'), reason: val('reason') || 'unknown' });
      case 'restore-hint': console.log(restoreCommand(val('backup-id') || '<backup-id>')); return 0;
      default: console.error('usage: migration-guard.mjs classify|preflight|failed|restore-hint …  (see the header)'); return 2;
    }
  };
  run().then((c) => process.exit(c)).catch((e) => { console.error(`migration-guard: ${e.stack ?? e}`); process.exit(1); });
}
