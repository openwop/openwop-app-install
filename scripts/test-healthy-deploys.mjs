/**
 * ADR 1169 F5 (canary + automatic rollback) and F6 (migration guardrails).
 *
 * Everything external is faked: a stateful fake `gcloud` (Cloud Run traffic,
 * revisions, Cloud SQL backups, and `storage cp` standing in for the release bus),
 * a fake `tracegate`, and a fake Cloud Monitoring client (OPENWOP_CANARY_FAKE_METRICS).
 * Nothing here reaches a real project, bucket or database, except the local
 * rehearsal case, which uses a Postgres on 127.0.0.1:5432 when one answers and
 * skips otherwise.
 *
 *   node --test --test-concurrency=1 scripts/test-healthy-deploys.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The guard's policy knobs are read from the environment, and a deploy shell
// exports them (the ADR 1008 plan ran with OPENWOP_CONTRACT_MIN_DAYS=0). This
// file asserts the DEFAULTS, so it pins them, for the in-process calls here and
// for every spawned script (envFor). A test that passes only under the
// operator's shell, or fails only under it, proves nothing about the code.
const PINNED_POLICY_ENV = { OPENWOP_CONTRACT_MIN_DAYS: '7' };
const UNSET_DEPLOY_ENV = ['OPENWOP_DEPLOY_PG_GRANT', 'OPENWOP_DEPLOY_PG_BASE', 'OPENWOP_DEPLOY_PG_BASE_PENDING', 'OPENWOP_PG_CONTRACT_GRANT', 'MIGRATION_CONTRACT_GRANT'];
Object.assign(process.env, PINNED_POLICY_ENV);
for (const k of UNSET_DEPLOY_ENV) delete process.env[k];
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'healthy-deploys-')));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

// ── the fake gcloud ──────────────────────────────────────────────────────────
// State under $FAKE_DIR: serving (revision name), revs/<name> = "<Ready> <commit>",
// calls (one line per invocation), bus.jsonl (what `storage cp` uploaded).
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'gcloud'), `#!/usr/bin/env bash
D="$FAKE_DIR"; echo "$*" >> "$D/calls"
arg_after() { local k="$1"; shift; local f=0; for a in "$@"; do [ $f = 1 ] && { echo "$a"; return; }; [ "$a" = "$k" ] && f=1; done; }
case "$1 $2 $3" in
  "run services describe") printf '{"status":{"traffic":[{"revisionName":"%s","percent":100}]}}\\n' "$(cat "$D/serving")" ;;
  "run revisions describe") read -r ready commit < "$D/revs/$4"
     printf '{"spec":{"containers":[{"env":[{"name":"OPENWOP_BUILD_COMMIT","value":"%s"}]}]},"status":{"conditions":[{"type":"Ready","status":"%s"}]}}\\n' "$commit" "$ready" ;;
  "run services update-traffic") [ -n "\${FAKE_SHIFT_FAIL:-}" ] && { echo "ERROR: shift refused" >&2; exit 1; }
     to=$(arg_after --to-revisions "$@"); echo "\${to%=100}" > "$D/serving" ;;
  "storage cp "*) cat "$3" >> "$D/bus.jsonl" ;;
  "sql backups create") [ -n "\${FAKE_BACKUP_CREATE_FAIL:-}" ] && { echo "ERROR: quota" >&2; exit 1; }
     for a in "$@"; do case "$a" in --description=*) echo "\${a#--description=}" > "$D/backup-desc" ;; esac; done ;;
  "sql backups list") node -e 'const fs=require("fs");const d=fs.readFileSync(process.argv[1],"utf8").trim();console.log(JSON.stringify([{id:"1700000000001",description:d,status:process.argv[2]}]))' "$D/backup-desc" "\${FAKE_BACKUP_STATUS:-SUCCESSFUL}" ;;
  "sql backups restore") echo "RESTORE EXECUTED" >> "$D/restore-executed" ;;
  *) echo "fake gcloud: unhandled: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'tracegate'), `#!/usr/bin/env bash
echo "$*" >> "$FAKE_DIR/tracegate-calls"; exit "\${FAKE_TRACEGATE_RC:-0}"
`, { mode: 0o755 });

const PREV = 'svc-00100-old';
const NEW = 'svc-00101-new';
const sha = spawnSync('git', ['-C', root, 'rev-parse', 'origin/main'], { encoding: 'utf8' }).stdout.trim();
const prevCommit = spawnSync('git', ['-C', root, 'rev-parse', 'origin/main~2'], { encoding: 'utf8' }).stdout.trim();
const prNumbers = spawnSync('git', ['-C', root, 'log', '--first-parent', '--format=%s', `${prevCommit}..${sha}`], { encoding: 'utf8' })
  .stdout.split('\n').map((s) => /^Merge pull request #(\d+)/.exec(s)?.[1]).filter(Boolean).map(Number);

let n = 0;
function fake({ serving = NEW, prevCommitOnRev = prevCommit } = {}) {
  const dir = path.join(tmp, `case-${++n}`);
  fs.mkdirSync(path.join(dir, 'revs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'serving'), serving);
  fs.writeFileSync(path.join(dir, 'revs', PREV), `True ${prevCommitOnRev}\n`);
  fs.writeFileSync(path.join(dir, 'revs', NEW), `True ${sha}\n`);
  fs.writeFileSync(path.join(dir, 'calls'), '');
  return {
    dir,
    calls: () => fs.readFileSync(path.join(dir, 'calls'), 'utf8'),
    serving: () => fs.readFileSync(path.join(dir, 'serving'), 'utf8').trim(),
    bus: () => (fs.existsSync(path.join(dir, 'bus.jsonl')) ? fs.readFileSync(path.join(dir, 'bus.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    ledger: () => (fs.existsSync(path.join(dir, 'ledger.jsonl')) ? fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    restoreRan: () => fs.existsSync(path.join(dir, 'restore-executed')),
    metrics(data) { const f = path.join(dir, 'metrics.json'); fs.writeFileSync(f, JSON.stringify(data)); return f; },
  };
}
function envFor(f, extra = {}) {
  return {
    ...process.env,
    ...PINNED_POLICY_ENV,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_DIR: f.dir,
    OPENWOP_DEPLOY_SERVICE: 'svc', OPENWOP_DEPLOY_REGION: 'r', OPENWOP_DEPLOY_PROJECT: 'fake-project', OPENWOP_DEPLOY_ACCOUNT: 'deployer@example.com',
    // The bus is ON, but its gcloud is the fake (asserted below) and the bucket is fake too.
    OPENWOP_RELEASE_BUS: 'on', OPENWOP_RELEASE_BUS_BUCKET: 'fake-bucket-never-real', OPENWOP_RELEASE_BUS_TIMEOUT_MS: '5000',
    OPENWOP_DEPLOY_LEDGER: path.join(f.dir, 'ledger.jsonl'),
    OPENWOP_CANARY_MIN: '0.02', OPENWOP_CANARY_POLL_S: '0.5', OPENWOP_CANARY_LAG_S: '0', OPENWOP_CANARY_CHECK_READINESS: '0',
    BASE: '', TRACEGATE_ROLE_EPOCH: '',
    // Pin the repo a fix request names. Unpinned, deploy-canary.mjs reads it from
    // this checkout's origin remote, so a fork (kicktodo) would fail every literal
    // 'fix-request openwop-app …' assertion below. The remote path has its own test.
    OPENWOP_CANARY_REPO: 'openwop-app',
    ...extra,
  };
}
const run = (exe, args, env, cwd = root) => {
  const r = spawnSync(exe, args, { encoding: 'utf8', env, cwd, timeout: 120_000 });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
};
const canary = (args, env) => run(process.execPath, [path.join(root, 'scripts/deploy-canary.mjs'), ...args], env);
const watchArgs = (f) => ['watch', '--new-rev', NEW, '--prev-rev', PREV, '--sha', sha, '--shift-at', String(Math.floor(Date.now() / 1000)), '--verdict-file', path.join(f.dir, 'verdict')];
const verdict = (f) => (fs.existsSync(path.join(f.dir, 'verdict')) ? fs.readFileSync(path.join(f.dir, 'verdict'), 'utf8') : '');

test('the fake gcloud and tracegate shadow any real ones (a test must never reach a real project or the real bus)', () => {
  const f = fake();
  const which = run('bash', ['-c', 'command -v gcloud; command -v tracegate'], envFor(f));
  assert.deepEqual(which.out.trim().split('\n'), [path.join(bin, 'gcloud'), path.join(bin, 'tracegate')]);
});

// ── F5: the canary is a JUDGE ────────────────────────────────────────────────
// Reconciled with ADR 1198 (2026-12-02): `watch` reads metrics and answers; the
// rollback itself is deploy-rollback.sh's rollback_run, tested end to end in
// scripts/test-deploy-smoke.sh (deploy_canary_gate arms, migration arm included).
test('a 5xx breach is a verdict (exit 5, the reason in the verdict file) and shifts NOTHING', () => {
  const f = fake();
  const metrics = f.metrics({ [PREV]: { requests: 1000, r5xx: 2, p95Ms: 120, errorLogs: 1 }, [NEW]: { requests: 400, r5xx: 60, p95Ms: 130, errorLogs: 1 } });
  const r = canary(watchArgs(f), envFor(f, { OPENWOP_CANARY_FAKE_METRICS: metrics }));
  assert.equal(r.code, 5, r.out);
  assert.match(r.out, /5xx rate 15\.00%/);
  assert.match(verdict(f), /canary breach.*5xx rate 15\.00%/);
  assert.equal(f.serving(), NEW, 'the judge never moves traffic');
  assert.doesNotMatch(f.calls(), /update-traffic/);
  assert.equal(f.ledger().length, 0, 'a breach is recorded by notify (after the rollback decides), not by watch');
});

test('a p95 breach (above 1.5× baseline and the floor) is a breach too', () => {
  const f = fake();
  const metrics = f.metrics({ [PREV]: { requests: 1000, r5xx: 0, p95Ms: 400, errorLogs: 0 }, [NEW]: { requests: 1000, r5xx: 0, p95Ms: 900, errorLogs: 0 } });
  const r = canary(watchArgs(f), envFor(f, { OPENWOP_CANARY_FAKE_METRICS: metrics }));
  assert.equal(r.code, 5, r.out);
  assert.match(r.out, /p95 900 ms/);
  assert.equal(f.serving(), NEW);
});

test('a healthy canary keeps the new revision, records it healthy, and shifts nothing', () => {
  const f = fake();
  const metrics = f.metrics({ [PREV]: { requests: 1000, r5xx: 3, p95Ms: 120, errorLogs: 2 }, [NEW]: { requests: 1000, r5xx: 4, p95Ms: 140, errorLogs: 2 } });
  const r = canary(watchArgs(f), envFor(f, { OPENWOP_CANARY_FAKE_METRICS: metrics }));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /canary {4}HEALTHY/);
  assert.equal(f.serving(), NEW);
  assert.doesNotMatch(f.calls(), /update-traffic/);
  assert.equal(f.ledger().at(-1).healthy, true);
  assert.ok(f.bus().some((e) => e.kind === 'deploy-healthy' && e.commit === sha));
  assert.ok(!f.bus().some((e) => e.kind === 'note'), 'no fix request for a healthy deploy');
  assert.equal(verdict(f), '');
});

test('unreadable metrics are not healthy: a breach verdict rather than a guess', () => {
  const f = fake();
  const metrics = f.metrics({ [PREV]: { requests: 1000, r5xx: 0, p95Ms: 100, errorLogs: 0 }, [NEW]: { error: 'PERMISSION_DENIED' } });
  const r = canary(watchArgs(f), envFor(f, { OPENWOP_CANARY_FAKE_METRICS: metrics }));
  assert.equal(r.code, 5, r.out);
  assert.match(verdict(f), /could not be read \(PERMISSION_DENIED\)/);
  assert.equal(f.serving(), NEW);
});

test('deploy-canary.mjs has no rollback of its own: deploy-rollback.sh is the one executor (ADR 1198)', () => {
  const src = fs.readFileSync(path.join(root, 'scripts/deploy-canary.mjs'), 'utf8');
  assert.doesNotMatch(src, /update-traffic/, 'no traffic shift in the canary');
  assert.doesNotMatch(src, /case 'rollback'/, 'no rollback subcommand');
});

// ── F5: notify — the fix request, the ledger, the restore command ────────────
const notifyArgs = (extra = []) => ['notify', '--sha', sha, '--prev-commit', prevCommit, '--revision', NEW, ...extra];
test('unpinned, the fix request names the repo from this checkout\'s origin remote (so a fork names itself)', () => {
  const f = fake();
  const url = spawnSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).stdout.trim();
  const expected = /([^/:]+?)(?:\.git)?$/.exec(url)?.[1] ?? 'openwop-app';
  const r = canary(notifyArgs(['--reason', 'canary breach', '--outcome', 'rolled-back']), envFor(f, { OPENWOP_CANARY_REPO: '' }));
  assert.equal(r.code, 0, r.out);
  assert.equal(f.bus().find((e) => e.kind === 'note')?.re, `fix-request ${expected} deploy ${sha}`);
});

test('notify publishes a fix request naming the PRs in the release and records the deploy unhealthy', () => {
  const f = fake();
  const r = canary(notifyArgs(['--reason', 'canary breach: 5xx rate 15.00%', '--outcome', 'rolled-back']), envFor(f));
  assert.equal(r.code, 0, r.out);
  const note = f.bus().find((e) => e.kind === 'note');
  assert.ok(note, `a fix request was published: ${JSON.stringify(f.bus())}`);
  assert.equal(note.re, `fix-request openwop-app deploy ${sha}`);
  assert.match(note.text, /rolled back: canary breach/);
  assert.ok(prNumbers.length > 0, 'the fixture range has merge commits');
  assert.deepEqual(note.prs, [...prNumbers].sort((a, b) => a - b));
  assert.equal(f.ledger().at(-1).healthy, false);
  assert.equal(f.ledger().at(-1).revision, NEW);
  assert.doesNotMatch(f.calls(), /update-traffic/, 'notify shifts nothing');
});

test('notify after a release that kept its backend because of a migration says so, prints the restore command, and never runs it', () => {
  const f = fake();
  const state = path.join(f.dir, 'mig.json');
  fs.writeFileSync(state, JSON.stringify({ ran: true, backupId: '1700000000001', scratch: 'owp_rehearsal_x', restoreCommand: 'gcloud sql backups restore 1700000000001 --restore-instance=prod --backup-instance=prod --project=fake-project' }));
  const r = canary(notifyArgs(['--reason', 'canary breach', '--outcome', 'kept-migration', '--migration-state', state]), envFor(f));
  assert.equal(r.code, 0, r.out);
  assert.match(f.bus().find((e) => e.kind === 'note')?.text ?? '', /backend was NOT rolled back because the release changed migrations/);
  assert.match(r.out, /The backend was NOT rolled back/);
  assert.match(r.out, /\(NOT run\):\n {4}gcloud sql backups restore 1700000000001/);
  assert.match(r.out, /rehearsal copy is kept for the fixer: owp_rehearsal_x/);
  assert.equal(f.restoreRan(), false);
  assert.doesNotMatch(f.calls(), /sql backups restore/);
});

// ── F5: the deployer-role fence ──────────────────────────────────────────────
const roleCheck = (f, extra) => run('bash', ['-c', `. "${root}/scripts/lib/deploy-role.sh"; deploy_role_check`], envFor(f, extra));
test('the epoch check stops a shift when this machine lost the deployer role', () => {
  const f = fake();
  const r = roleCheck(f, { TRACEGATE_ROLE_EPOCH: '41', FAKE_TRACEGATE_RC: '1' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /no longer holds the deployer role at epoch 41 — NOT shifting/);
  assert.equal(fs.readFileSync(path.join(f.dir, 'tracegate-calls'), 'utf8').trim(), 'role check deployer --epoch 41');
});
test('the epoch check passes when the role is held, and is silent when no epoch was asked for', () => {
  const f = fake();
  assert.equal(roleCheck(f, { TRACEGATE_ROLE_EPOCH: '41', FAKE_TRACEGATE_RC: '0' }).code, 0);
  const g = fake();
  assert.equal(roleCheck(g, { TRACEGATE_ROLE_EPOCH: '' }).code, 0);
  assert.equal(fs.existsSync(path.join(g.dir, 'tracegate-calls')), false, 'tracegate not called without an epoch');
});
test('without tracegate on PATH the epoch check WARNs and does not block', () => {
  const f = fake();
  const nobin = path.join(tmp, 'notracegate'); fs.mkdirSync(nobin, { recursive: true });
  fs.symlinkSync(path.join(bin, 'gcloud'), path.join(nobin, 'gcloud'));
  const r = run('bash', ['-c', `. "${root}/scripts/lib/deploy-role.sh"; deploy_role_check`], { ...envFor(f, { TRACEGATE_ROLE_EPOCH: '7' }), PATH: `${nobin}:/usr/bin:/bin` });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /WARN — .*tracegate is not on PATH/);
});

// ── F6: the classifier ───────────────────────────────────────────────────────
const guard = await import(path.join(root, 'scripts/migration-guard.mjs'));
const pg = (sql, extra = '') => `  60: async (client) => {\n${extra}    await client.query(\`${sql}\`);\n  },\n`;
const cls = (sql, extra) => guard.classifyEntry({ family: 'postgres', version: 60, text: pg(sql, extra), manifest: { releases: [] } }).kind;

test('classifier: expand samples', () => {
  assert.equal(cls('CREATE TABLE IF NOT EXISTS t (id TEXT PRIMARY KEY);'), 'expand');
  assert.equal(cls('ALTER TABLE t ADD COLUMN IF NOT EXISTS note TEXT;'), 'expand');
  assert.equal(cls("ALTER TABLE t ADD COLUMN flag BOOLEAN NOT NULL DEFAULT false;"), 'expand');
  assert.equal(cls('CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON t (a);'), 'expand');
  assert.equal(cls('ALTER TABLE t ADD COLUMN n INTEGER; UPDATE t SET n = 0 WHERE n IS NULL;'), 'expand', 'a backfill of a column this migration adds keeps the old shape');
  assert.equal(cls('ALTER TABLE t ALTER COLUMN a DROP NOT NULL;'), 'expand');
});
test('classifier: contract samples', () => {
  for (const sql of ['ALTER TABLE t DROP COLUMN a;', 'DROP TABLE old;', 'ALTER TABLE t RENAME COLUMN a TO b;', 'ALTER TABLE t ALTER COLUMN a TYPE BIGINT;',
    'ALTER TABLE t ALTER COLUMN a SET NOT NULL;', 'ALTER TABLE t ADD COLUMN b TEXT NOT NULL;', 'UPDATE t SET a = lower(a);', 'DELETE FROM t WHERE x = 1;',
    'CREATE UNIQUE INDEX u ON t (a);']) {
    assert.equal(cls(sql), 'contract', sql);
  }
});
// Review of #7273 (2026-12-22): tightening statements the rules used to read as
// expand, or not see at all. Each is a contract, and a declared expand holding one
// is a mismatch.
const TIGHTENING = [
  'ALTER TABLE t ADD FOREIGN KEY (p_id) REFERENCES p (id);',
  'ALTER TABLE t ADD FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE CASCADE NOT VALID;',
  'ALTER TABLE t ADD CHECK (a > 0);',
  'ALTER TABLE t ADD UNIQUE (a);',
  'ALTER TABLE t ADD EXCLUDE USING gist (r WITH &&);',
  'ALTER TABLE t ENABLE ROW LEVEL SECURITY;',
  'ALTER TABLE t FORCE ROW LEVEL SECURITY;',
  "CREATE POLICY p ON t AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant'));",
  'CREATE POLICY p ON t AS PERMISSIVE FOR ALL TO PUBLIC USING (true);',
  'ALTER POLICY p ON t USING (false);',
  'ALTER TABLE t ADD COLUMN p_id TEXT REFERENCES p (id);',
  'ALTER TABLE t ADD COLUMN p_id TEXT REFERENCES p (id) ON DELETE RESTRICT;',
  'CREATE TABLE c (id TEXT PRIMARY KEY, p_id TEXT NOT NULL REFERENCES p (id));',
  'CREATE TABLE c (id TEXT PRIMARY KEY, p_id TEXT, FOREIGN KEY (p_id) REFERENCES p (id));',
];
test('classifier: tightening statements are contract, and a declared expand holding one is a mismatch', () => {
  for (const sql of TIGHTENING) {
    const k = cls(sql);
    assert.ok(k === 'contract' || k === 'mixed', `${sql} -> ${k}`);
    assert.equal(cls(sql, '    // migration-kind: expand\n'), 'mismatch', `declared expand: ${sql}`);
  }
  for (const sql of TIGHTENING.slice(0, 12)) assert.equal(cls(sql), 'contract', sql);
  // the comment-stripping still holds for the new rules
  assert.equal(cls('ALTER TABLE t ADD COLUMN c TEXT; -- ALTER TABLE t ENABLE ROW LEVEL SECURITY', '    // CREATE POLICY later; ADD CHECK (c <> \'\')\n'), 'expand');
});
test('classifier: an inline REFERENCES is expand only when the parent is new, or ON DELETE is CASCADE or SET NULL on a nullable column', () => {
  assert.equal(cls('ALTER TABLE t ADD COLUMN p_id TEXT REFERENCES p (id) ON DELETE CASCADE;'), 'expand');
  assert.equal(cls('ALTER TABLE t ADD COLUMN p_id TEXT REFERENCES p (id) ON DELETE SET NULL;'), 'expand');
  assert.equal(cls('CREATE TABLE p (id TEXT PRIMARY KEY); CREATE TABLE c (id TEXT PRIMARY KEY, p_id TEXT NOT NULL REFERENCES p (id));'), 'expand', 'a parent created in the same migration is known to no old binary');
  assert.equal(cls('ALTER TABLE t ADD COLUMN p_id TEXT REFERENCES p (id);'), 'contract', 'NO ACTION: an old DELETE on p can be refused');
  const ev = guard.staticEvidence(pg('ALTER TABLE t ADD COLUMN p_id TEXT REFERENCES p (id) ON DELETE CASCADE;'));
  assert.match(ev.warnings.join('\n'), /ON UPDATE NO ACTION/);
  assert.equal(cls('ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE CASCADE;'), 'contract', 'a named FK on an existing column stays contract whatever its ON DELETE');
  // Review of #7281 (2026-12-22): three holes in the parent exemption.
  assert.equal(cls('CREATE TABLE "public"."c" (id text, p_id text references "public"."p"(id));'), 'mixed', 'a quoted schema is PUBLIC.C, not PUBLIC: it does not exempt PUBLIC.P');
  assert.equal(cls('CREATE TABLE "public"."p" (id text primary key); CREATE TABLE "public"."c" (id text, p_id text references "public"."p"(id));'), 'expand', 'the same quoted parent created here is exempt');
  assert.equal(cls('create table c (id text primary key, p_id text not null references p(id) on delete set null);'), 'mixed', 'SET NULL on a NOT NULL column still refuses the parent delete');
  assert.equal(cls("alter table t add column p_id text not null default 'x' references p(id) on delete set null;"), 'contract', 'SET NULL on a NOT NULL added column');
  assert.equal(cls("alter table t add column p_id text default 'a,(b' not null check (x in (1,2)) references p(id) on delete set null;"), 'contract', 'NOT NULL found past a literal and a CHECK list');
  assert.equal(cls('ALTER TABLE t ADD COLUMN p_id TEXT REFERENCES p (id) ON DELETE SET DEFAULT;'), 'contract', 'SET DEFAULT is not shown safe');
  assert.equal(cls('create table c (id text, p_id text, foreign key (p_id) references p(id) on delete set null);'), 'mixed', 'a table-level SET NULL does not read nullability');
  assert.equal(cls('create table if not exists p (id text primary key); create table c (id text, p_id text references p(id));'), 'mixed', 'IF NOT EXISTS may find an old parent');
  // Re-review of #7281: PRIMARY KEY (and CHECK … IS NOT NULL) make a column NOT NULL too.
  assert.equal(cls('create table c (p_id text primary key references p(id) on delete set null);'), 'mixed', 'an inline PRIMARY KEY is NOT NULL');
  assert.equal(cls('create table c (id text, p_id text references p(id) on delete set null, primary key (id, p_id));'), 'mixed', 'a table-level PRIMARY KEY naming the column is NOT NULL');
  assert.equal(cls('alter table t add column p_id text primary key references p(id) on delete set null;'), 'contract', 'an inline PRIMARY KEY on an added column is NOT NULL');
  assert.equal(cls('create table c (id text, p_id text references p(id) on delete set null, check (p_id is not null));'), 'mixed', 'a table-level CHECK (col IS NOT NULL) is NOT NULL');
  assert.equal(cls('create table c (id text, p_id text references p(id) on delete set null, primary key (id));'), 'expand', 'a table-level PRIMARY KEY on another column leaves it nullable');
});
test('classifier: mixed, unknown, comments, declarations, releases.json', () => {
  assert.equal(cls('ALTER TABLE t ADD COLUMN b TEXT; ALTER TABLE t DROP COLUMN a;'), 'mixed');
  assert.equal(cls('SELECT 1;'), 'unknown');
  assert.equal(cls('ALTER TABLE t ADD COLUMN c TEXT; -- DROP TABLE t later', '    // we will RENAME this in a contract release\n'), 'expand', 'comments are not statements');
  assert.equal(cls('SELECT 1;', '    // migration-kind: expand\n'), 'expand', 'a declaration names an unknown');
  assert.equal(cls('ALTER TABLE t DROP COLUMN a;', '    // migration-kind: expand\n'), 'mismatch', 'a declaration may never call a DROP an expand');
  assert.equal(cls('ALTER TABLE t ADD COLUMN c TEXT;', '    // migration-kind: contract expands=pg:58\n'), 'contract', 'a declaration may make an entry stricter');
  const rel = guard.classifyEntry({ family: 'postgres', version: 60, text: pg('CREATE TABLE x (a INT);'), manifest: { releases: [{ version: '9.9.9', rollingSafe: false, rollingUnsafeReason: 'r', schemaVersion: { postgres: 60 } }] } });
  assert.equal(rel.kind, 'contract', 'a rollingSafe:false release makes its migrations contract');
  // 2026-12-22 (kicktodo-1b): a declared expand is not escalated when a declared
  // contract in the SAME release accounts for the flag; with none, it still is.
  const rs = { releases: [{ version: '9.9.9', rollingSafe: false, rollingUnsafeReason: 'r', schemaVersion: { postgres: 61 } }, { version: '9.9.8', schemaVersion: { postgres: 59 } }] };
  const decl = (v, kind, sql) => `  ${v}: async (client) => {\n    // migration-kind: ${kind}\n    await client.query(\`${sql}\`);\n  },\n`;
  const sib = new Map([[60, decl(60, 'expand', 'CREATE TABLE x (a INT);')], [61, decl(61, 'contract expands=pg:60', 'DROP TABLE old;')]]);
  const k2 = (v, siblings) => guard.classifyEntry({ family: 'postgres', version: v, text: siblings.get(v), manifest: rs, siblings }).kind;
  assert.equal(k2(60, sib), 'expand', 'the declared contract 61 accounts for the release flag');
  assert.equal(k2(61, sib), 'contract');
  const lone = new Map([[60, sib.get(60)], [61, decl(61, 'expand', 'CREATE TABLE y (a INT);')]]);
  assert.equal(k2(60, lone), 'mismatch', 'no declared contract in the release: the conservative rule holds');
  const outside = new Map([[59, decl(59, 'contract expands=pg:58', 'DROP TABLE z;')], [60, sib.get(60)]]);
  assert.equal(k2(60, outside), 'mismatch', 'a contract in an OLDER release does not account for this one');
  const app = (body) => guard.classifyEntry({ family: 'app', version: 30, text: `  {\n${body}    version: 30,\n    name: 'rename-x',\n    async run() {},\n  },\n`, manifest: { releases: [] } }).kind;
  assert.equal(app(''), 'unknown', "an app migration's name is not SQL, and an undeclared one is unknown");
  assert.equal(app("    kind: 'expand',\n"), 'expand');
  // Review of #7273: the same-release accounting for the APP family. A declared
  // expand in a rollingSafe:false release is expand when a declared contract sibling
  // in that release accounts for the flag, and a mismatch when none does.
  const ars = { releases: [{ version: '9.9.9', rollingSafe: false, rollingUnsafeReason: 'r', appMigrationVersion: 31 }, { version: '9.9.8', appMigrationVersion: 29 }] };
  const appDecl = (v, kind) => `  {\n    kind: '${kind}',\n    version: ${v},\n    name: 'm-${v}',\n    async run() {},\n  },\n`;
  const k3 = (v, siblings) => guard.classifyEntry({ family: 'app', version: v, text: siblings.get(v), manifest: ars, siblings }).kind;
  const appSib = new Map([[30, appDecl(30, 'expand')], [31, appDecl(31, 'contract')]]);
  assert.equal(k3(30, appSib), 'expand', 'app: the declared contract 31 accounts for the release flag');
  assert.equal(k3(31, appSib), 'contract');
  const appLone = new Map([[30, appDecl(30, 'expand')], [31, appDecl(31, 'expand')]]);
  assert.equal(k3(30, appLone), 'mismatch', 'app: no declared contract in the release, the conservative rule holds');
});
test('classifier on the real corpus: pg 52 ADD COLUMN is expand, pg 37 RENAME is contract, pg 7 is mixed', () => {
  const src = fs.readFileSync(path.join(root, 'backend/typescript/src/storage/postgres/schema.ts'), 'utf8');
  const e = guard.pgEntries(src);
  const k = (v) => guard.classifyEntry({ family: 'postgres', version: v, text: e.get(v), manifest: { releases: [] } }).kind;
  assert.equal(k(52), 'expand');
  assert.equal(k(37), 'contract');
  assert.equal(k(7), 'mixed');
});
test('classifier on the real corpus and releases.json: 0.26.0 pg 60 is expand and pg 61 contract, so 59 -> 61 plans grant 60', () => {
  const src = fs.readFileSync(path.join(root, 'backend/typescript/src/storage/postgres/schema.ts'), 'utf8');
  const e = guard.pgEntries(src);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'releases.json'), 'utf8'));
  const entries = [60, 61].map((v) => guard.classifyEntry({ family: 'postgres', version: v, text: e.get(v), manifest, siblings: e }));
  assert.deepEqual(entries.map((x) => x.kind), ['expand', 'contract']);
  const p = guard.plan(entries, { ledger: null, headLatest: 61 });
  assert.deepEqual(p.refusals, []);
  assert.equal(p.deferred?.id, 'postgres:61');
  assert.equal(p.grant, 60);
});

// ── F6: the 7-day contract rule ──────────────────────────────────────────────
const contract = { family: 'postgres', version: 60, kind: 'contract', expands: { family: 'postgres', version: 58 }, reasons: [] };
const at = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
test('a contract may run only with 7 days of live, healthy history for its expand', () => {
  assert.match(guard.contractWait(contract, { ledger: [{ at: at(3), healthy: true, schema: { postgres: 58 } }] }), /only 3\.0 days/);
  assert.match(guard.contractWait(contract, { ledger: null }), /UNKNOWN/, 'no ledger is unknown history, and unknown never grants');
  assert.match(guard.policy([{ ...contract, expands: null }], { ledger: [] })[0], /names no expand/);
  assert.match(guard.contractWait(contract, { ledger: [{ at: at(9), healthy: true, schema: { postgres: 58 } }, { at: at(2), healthy: false, schema: { postgres: 59 } }] }), /only 2\.0 days|UNKNOWN/,
    'a rolled-back deploy after the expand restarts the clock');
  assert.equal(guard.contractWait(contract, { ledger: [{ at: at(8), healthy: true, schema: { postgres: 58 } }] }), null, '8 days healthy passes');
  assert.match(guard.policy([{ ...contract, kind: 'mixed' }], { ledger: [] })[0], /MIXED .* split it/);
});

// ── F6, decision 2026-12-20: expand now, contract later ─────────────────────
const expand60 = { family: 'postgres', version: 60, kind: 'expand', expands: null, after: [], objects: ['a'], reasons: [] };
const c61 = { family: 'postgres', version: 61, kind: 'contract', expands: { family: 'postgres', version: 60 }, after: [], objects: ['envelope_correlations'], reasons: [] };
test('an ungranted postgres contract is DEFERRED, not refused: the grant stops below it and the expand still runs', () => {
  const p = guard.plan([expand60, c61], { ledger: null, headLatest: 61 });
  assert.deepEqual(p.refusals, []);
  assert.equal(p.deferred?.id, 'postgres:61');
  assert.equal(p.grant, 60);
  assert.deepEqual(p.willRun.map((e) => e.version), [60], 'the contract will not run, so it is neither rehearsed nor backed up for');
});
test('the contract is granted ONLY when its policy passes', () => {
  const young = guard.plan([c61], { ledger: [{ at: at(2), healthy: true, schema: { postgres: 60 } }], headLatest: 61 });
  assert.equal(young.grant, 60, '2 days < 7: not granted');
  const aged = guard.plan([c61], { ledger: [{ at: at(8), healthy: true, schema: { postgres: 60 } }], headLatest: 61 });
  assert.equal(aged.deferred, null);
  assert.equal(aged.grant, 61, '8 days healthy: granted');
  assert.deepEqual(aged.willRun.map((e) => e.version), [61]);
  const zero = guard.plan([c61], { ledger: [{ at: at(0.01), healthy: true, schema: { postgres: 60 } }], headLatest: 61, minDays: 0 });
  assert.equal(zero.grant, 61, 'OPENWOP_CONTRACT_MIN_DAYS=0 grants once the expand has ANY healthy record');
  const never = guard.plan([c61], { ledger: [], headLatest: 61, minDays: 0 });
  assert.equal(never.grant, 60, 'but never on an expand that was never live, whatever the window');
});
// ── ADR 1374: expands past a deferred contract still run ─────────────────────
test('ADR 1374: a migration AFTER a deferred contract RUNS when it names other SQL objects (it used to be refused)', () => {
  const p = guard.plan([expand60, c61, { ...expand60, version: 62, objects: ['host_ext_kv'] }], { ledger: null, headLatest: 62 });
  assert.deepEqual(p.refusals, []);
  assert.equal(p.deferred?.id, 'postgres:61');
  assert.equal(p.grant, 60, 'the stamped grant is unchanged: a ceiling below the deferred contract');
  assert.deepEqual(p.pending.map((x) => x.id), ['postgres:61']);
  assert.deepEqual(p.willRun.map((e) => e.version), [60, 62], 'the later expand runs; only the contract waits');
});
test('ADR 1374: a later step that names an object the deferred contract names is REFUSED (fail closed), and so is one whose objects cannot be read', () => {
  const shared = guard.plan([c61, { ...expand60, version: 62, objects: ['envelope_correlations', 'runs'] }], { ledger: null, headLatest: 62 });
  assert.equal(shared.refusals.length, 1);
  assert.match(shared.refusals[0], /postgres:62 would run past postgres:61, which will not run, and both touch envelope_correlations — declare `after=pg:61`/);
  const unreadable = guard.plan([c61, { ...expand60, version: 62, objects: null }], { ledger: null, headLatest: 62 });
  assert.match(unreadable.refusals[0] ?? '', /which SQL objects postgres:62 touches cannot be read/);
  const unreadableContract = guard.plan([{ ...c61, objects: null }, { ...expand60, version: 62 }], { ledger: null, headLatest: 62 });
  assert.match(unreadableContract.refusals[0] ?? '', /which SQL objects postgres:61 touches cannot be read/);
});
test('ADR 1374: a step that declares after=pg:61 WAITS with the deferred contract, and so does a step that waits for it (transitively)', () => {
  const dep = { ...expand60, version: 62, after: [61], objects: ['envelope_correlations'] };
  const chain = { ...expand60, version: 63, after: [62], objects: ['envelope_correlations'] };
  const free = { ...expand60, version: 64, objects: ['runs'] };
  const p = guard.plan([c61, dep, chain, free], { ledger: null, headLatest: 64 });
  assert.deepEqual(p.refusals, []);
  assert.deepEqual(p.pending.map((x) => [x.id, x.waitsFor]), [['postgres:61', []], ['postgres:62', [61]], ['postgres:63', [62]]]);
  assert.deepEqual(p.willRun.map((e) => e.version), [64]);
  // Once 61 is granted, everything runs.
  const aged = guard.plan([c61, dep, chain, free], { ledger: [{ at: at(8), healthy: true, schema: { postgres: 60 } }], headLatest: 64 });
  assert.deepEqual(aged.pending, []);
  assert.equal(aged.grant, 64);
  assert.deepEqual(aged.willRun.map((e) => e.version), [61, 62, 63, 64]);
});
test('ADR 1374: a later contract waits behind a deferred one (the grant is a ceiling), and an after= on a later or unreadable step is refused', () => {
  // 70's expand (58) has 9 healthy days; 61's expand (60) only 1.
  const c70 = { ...c61, version: 70, expands: { family: 'postgres', version: 58 }, objects: ['old_thing'] };
  const ledger = [{ at: at(9), healthy: true, schema: { postgres: 58 } }, { at: at(1), healthy: true, schema: { postgres: 60 } }];
  assert.equal(guard.contractWait(c70, { ledger }), null, '70 alone would be granted');
  const p = guard.plan([c61, c70], { ledger, headLatest: 70 });
  assert.deepEqual(p.pending.map((x) => x.id), ['postgres:61', 'postgres:70']);
  assert.match(p.pending[1].reason, /above the grant 60/);
  assert.match(guard.plan([{ ...expand60, after: [60] }], { ledger: null }).refusals[0] ?? '', /not an EARLIER step/);
  assert.match(guard.plan([{ ...expand60, after: [Number.NaN] }], { ledger: null }).refusals[0] ?? '', /unreadable `after=`/);
});
test('ADR 1374: declaredKind reads after=, touchedObjects reads only SQL literals and fails closed on interpolation', () => {
  const d = guard.declaredKind('    // migration-kind: expand after=pg:61,pg:58\n');
  assert.deepEqual(d.after, [58, 61]);
  assert.deepEqual(guard.declaredKind('// migration-kind: contract expands=pg:60\n').after, []);
  const e = (body) => guard.classifyEntry({ family: 'postgres', version: 70, text: body, manifest: { releases: [] } }).objects;
  assert.deepEqual(e(pg('CREATE INDEX IF NOT EXISTS idx_x ON "public"."Runs" (a);')), ['idx_x', 'runs']);
  assert.deepEqual(e(pg('ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS created_by TEXT;')), ['webhooks']);
  assert.equal(e(pg('ALTER TABLE ${table} ADD COLUMN x TEXT;')), null, 'a computed name is unreadable');
  assert.equal(e('  70: async () => { const rows = Array.from(x); },\n'), null, 'no SQL literal: unreadable');
});
test('ADR 1374 (review of #7756): touchedObjects is an ALLOWLIST — dynamic SQL, concatenation, a variable statement or a helper given the client is unreadable (null)', async () => {
  const { touchedObjects } = await import(path.join(root, 'scripts/lib/pg-contract-grant.mjs'));
  const step = (body) => `  70: async (client) => {\n${body}\n  },\n`;
  const t = (body) => { const o = touchedObjects(step(body)); return o ? [...o].sort() : null; };
  assert.equal(t("    await client.query(`DO $$ DECLARE r record; BEGIN FOR r IN SELECT tablename FROM pg_tables WHERE tablename LIKE 'legacy_%' LOOP EXECUTE format('DROP TABLE %I', r.tablename); END LOOP; END $$;`);"), null, 'EXECUTE: dynamic SQL');
  assert.equal(t("    await client.query(`CREATE INDEX IF NOT EXISTS i1 ON runs (a);`);\n    await client.query('DROP TABLE ' + name);"), null, 'a concatenated statement');
  assert.equal(t("    await client.query(`CREATE INDEX IF NOT EXISTS i2 ON runs (b);`);\n    await dropLegacy(client, TABLES);"), null, 'the client handed to a helper');
  assert.equal(t("    await client.query(`CREATE INDEX IF NOT EXISTS i3 ON runs (c);`);\n    await client.query(DROP_SQL);"), null, 'a statement held in a variable');
  assert.equal(t("    const c = client;\n    await c.query(`DROP TABLE runs`);"), null, 'an aliased client');
  assert.equal(t("    await client.query(`CREATE INDEX IF NOT EXISTS i5 ON runs (e);`);\n    await other.query(`DROP TABLE x`);"), null, 'a query on something else');
  // A plain multi-literal step (the shape of every real migration since 55) keeps its full set.
  assert.deepEqual(t("    await client.query(`SET LOCAL lock_timeout = '5s'`);\n    await client.query(`CREATE INDEX IF NOT EXISTS i4 ON runs (d);`);\n    await client.query('ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS x TEXT', []);\n    console.warn('[storage] a note, not SQL');"), ['i4', 'runs', 'webhooks']);
  // The same reader without a header assumes the parameter is named `client`.
  assert.equal(touchedObjects("await client.query(`CREATE INDEX i ON runs (a);`); await dropLegacy(client);"), null);
});
test('ADR 1374 (second review of #7756): the SQL reader is an ALLOWLIST of verbs — a statement that names a relation it cannot see is unreadable (null)', async () => {
  const { touchedObjects } = await import(path.join(root, 'scripts/lib/pg-contract-grant.mjs'));
  const step = (body) => `  70: async (client) => {\n${body}\n  },\n`;
  const t = (body) => { const o = touchedObjects(step(body)); return o ? [...o].sort() : null; };
  const q = (...sql) => sql.map((x) => `    await client.query(\`${x}\`);`).join('\n');
  // Each of these used to come back as an INCOMPLETE set (webhooks missing).
  assert.equal(t(q('CREATE TABLE z (a INT)', 'TRUNCATE webhooks')), null, 'TRUNCATE');
  assert.equal(t(q('UPDATE tenants t SET n = w.n FROM accounts a, webhooks w WHERE a.id = t.id')), null, 'UPDATE … FROM a, b');
  assert.equal(t(q('DELETE FROM tenants USING webhooks w WHERE w.t = tenants.id')), null, 'DELETE … USING');
  assert.equal(t(q('CREATE TABLE z (a INT)', 'COMMENT ON COLUMN webhooks.secret IS NULL')), null, 'COMMENT ON COLUMN');
  assert.equal(t(q('CREATE TABLE z (a INT)', "SELECT setval('webhooks_id_seq', 1)")), null, 'SELECT setval(…)');
  assert.equal(t(q('CREATE TABLE z (a INT)', "UPDATE z SET a = nextval('webhooks_id_seq')")), null, 'an object named in a string inside a call');
  assert.equal(t(q("UPDATE z SET a = 1 WHERE 'webhooks'::regclass IS NOT NULL")), null, 'a ::regclass cast');
  assert.equal(t(q('CREATE TABLE z PARTITION OF webhooks FOR VALUES IN (1)')), null, 'PARTITION OF');
  assert.equal(t(q('CREATE TABLE z (LIKE webhooks INCLUDING ALL)')), null, 'LIKE');
  assert.equal(t(q('CREATE TABLE z (a INT) INHERITS (webhooks)')), null, 'INHERITS');
  assert.equal(t(q('INSERT INTO z SELECT * FROM tenants, webhooks')), null, 'INSERT … SELECT');
  assert.equal(t(q('DROP TABLE z CASCADE')), null, 'DROP … CASCADE drops what it does not name');
  assert.equal(t(q('ALTER TABLE tenants RENAME COLUMN a TO b')), null, 'RENAME');
  assert.equal(t(q('ALTER TABLE tenants ADD CONSTRAINT fk FOREIGN KEY (w) REFERENCES webhooks (id)')), null, 'ADD CONSTRAINT');
  assert.equal(t(q('CREATE VIEW v AS SELECT * FROM webhooks')), null, 'CREATE VIEW');
  assert.equal(t(q('CALL fix_webhooks()')), null, 'CALL');
  assert.equal(t(q('DO $$ BEGIN DROP TABLE webhooks; END $$')), null, 'a dollar-quoted body');
  // Comments are stripped OUTSIDE literals only: a `/*` in one literal and `*/`
  // in a later one no longer swallow the code between them.
  assert.equal(t("    await client.query('CREATE TABLE z (a int) /*');\n    await other.run('ALTER TABLE webhooks ADD COLUMN c INT');\n    await client.query('*/ ');"), null, 'comment-swallow: the unterminated SQL comment and the unknown call are both seen');
  assert.equal(t("    await client.query('CREATE TABLE z (a int) /*');\n    await client.query(sqlFor('webhooks'));\n    await client.query('*/ SELECT 1 FROM y');"), null, 'comment-swallow: the non-literal query is seen');
  assert.equal(t(q('CREATE TABLE z (a INT)') + "\n    await backfill('webhooks');"), null, 'a call this reader does not know may run SQL');
  assert.equal(touchedObjects("  70: async (client, db) => {\n    await client.query(`CREATE TABLE z (a INT)`);\n    await db.exec(`DROP TABLE webhooks`);\n  },\n"), null, 'a second connection parameter');
  // A comment that merely MENTIONS a query is not code.
  assert.deepEqual(t("    // client.query('DROP TABLE webhooks')\n" + q('CREATE TABLE z (a INT)')), ['z']);
  // What the reader does understand, it reads in full.
  assert.deepEqual(t(q('CREATE TABLE IF NOT EXISTS z (id TEXT PRIMARY KEY, w TEXT REFERENCES webhooks(id) ON DELETE CASCADE, s TEXT NOT NULL DEFAULT \'x\', j JSONB NOT NULL DEFAULT \'[]\'::jsonb, CHECK (s IN (\'x\', \'y\')))')), ['webhooks', 'z']);
  assert.deepEqual(t(q("SET LOCAL lock_timeout = '5s'", 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS z_i ON ONLY public.z USING btree (a) INCLUDE (b) WHERE s = \'x\'')), ['z', 'z_i']);
  assert.deepEqual(t(q('ALTER TABLE z ADD COLUMN IF NOT EXISTS a INT, ALTER COLUMN b DROP NOT NULL, DROP COLUMN IF EXISTS c', 'CREATE INDEX z_old ON y (a)', 'CREATE INDEX z_older ON z (b)', 'DROP INDEX IF EXISTS z_old, z_older')), ['y', 'z', 'z_old', 'z_older']);
  assert.deepEqual(t(q("UPDATE z SET a = 'x' WHERE b IS NULL", "INSERT INTO y (a) VALUES ('x') ON CONFLICT (a) DO NOTHING", 'DELETE FROM w WHERE a < 3')), ['w', 'y', 'z']);
  // The real step 65 shape: try/catch, a regex .test(, console.warn.
  assert.deepEqual(t(q("SET LOCAL lock_timeout = '5s'", 'CREATE TABLE IF NOT EXISTS m (a TEXT, PRIMARY KEY (a));') + "\n    try {\n" + q('ALTER TABLE m ALTER COLUMN a SET STORAGE EXTERNAL;') + "\n    } catch (err) {\n      if (!(err instanceof Error) || !/failed to parse[\\s\\S]*SET STORAGE/i.test(err.message)) throw err;\n      console.warn('[storage] a note, not SQL');\n    }"), ['m']);
});
test('ADR 1374 (third review of #7756): a template ${…}, a tagged template, a U&"…" name, a user SQL function, a user cast or operator is unreadable (null)', async () => {
  const { touchedObjects } = await import(path.join(root, 'scripts/lib/pg-contract-grant.mjs'));
  const step = (body) => `  70: async (client) => {\n${body}\n  },\n`;
  const t = (body) => { const o = touchedObjects(step(body)); return o ? [...o].sort() : null; };
  const q = (...sql) => sql.map((x) => `    await client.query(\`${x}\`);`).join('\n');
  const B = '`';
  // 1. A query inside a template literal's ${…}, anywhere in the body.
  assert.equal(t(q('CREATE TABLE z (a INT)') + `\n    console.log(${B}\${await client.query('DROP TABLE webhooks')}${B});`), null, 'a query in a ${…} beside a readable one');
  assert.equal(t(q('CREATE TABLE z (a INT)') + `\n    const x = ${B}\${await client.query('DROP TABLE webhooks')}${B};`), null, 'a ${…} assigned, not logged');
  // 4. A tagged template is a call the call check cannot see by name.
  assert.equal(t(q('CREATE TABLE z (a INT)') + `\n    await dropAll${B}webhooks${B};`), null, 'a tagged-template helper');
  // 2. U&"\0077ebhooks" is the table webhooks (it emptied it on PG 15), not `u`.
  const U = String.raw`U&"\\0077ebhooks"`;
  assert.equal(t(q(`DELETE FROM ${U}`)), null, 'U& in DELETE FROM');
  assert.equal(t(q(`CREATE TABLE z (a INT REFERENCES ${U} (id))`)), null, 'U& in CREATE TABLE … REFERENCES');
  assert.equal(t(q(`ALTER TABLE tenants ADD COLUMN w INT REFERENCES ${U} (id) ON DELETE SET DEFAULT`)), null, 'U& in ADD COLUMN … REFERENCES');
  // 3. A user function may touch any table (DEFAULT purge_webhooks() deleted every row on PG 15).
  assert.equal(t(q('ALTER TABLE tenants ADD COLUMN c INT DEFAULT purge_webhooks()')), null, 'DEFAULT f()');
  assert.equal(t(q('UPDATE tenants SET n = purge_webhooks()')), null, 'SET f()');
  assert.equal(t(q('INSERT INTO tenants (a) VALUES (purge_webhooks())')), null, 'VALUES (f())');
  assert.equal(t(q('ALTER TABLE tenants ALTER COLUMN c TYPE INT USING purge_webhooks()')), null, 'ALTER COLUMN TYPE … USING f()');
  assert.equal(t(q('ALTER TABLE tenants ADD COLUMN c INT GENERATED ALWAYS AS (f(id)) STORED')), null, 'GENERATED AS (f())');
  assert.equal(t(q('CREATE INDEX i ON tenants (f(id))')), null, 'an index expression f()');
  assert.equal(t(q('CREATE INDEX i ON tenants (id) WHERE g(id)')), null, 'a partial-index WHERE g()');
  assert.equal(t(q('UPDATE tenants SET n = myschema.lower(n)')), null, 'a schema-qualified call, even to a built-in name');
  assert.equal(t(q('UPDATE tenants SET n = n::my_type')), null, 'a cast to a user type runs its cast function');
  assert.equal(t(q('UPDATE tenants SET n = n @@@ 1')), null, 'an operator outside the built-in set may be user-defined');
  // What stays readable: listed built-ins, type modifiers, built-in operators.
  assert.deepEqual(t(q('CREATE TABLE IF NOT EXISTS z (id UUID DEFAULT gen_random_uuid(), at TIMESTAMPTZ NOT NULL DEFAULT now(), amt NUMERIC(10, 2), CHECK (amt >= 0))', 'UPDATE z SET amt = -1 WHERE amt <> 2 AND lower(x) = upper(y)', 'CREATE INDEX IF NOT EXISTS z_i ON z USING btree (at)')), ['z', 'z_i']);
});
test('ADR 1374 (fourth review of #7756): nothing may name an object while hiding its table or schema — search_path, hidden calls, a bare DROP INDEX, user types, opclasses', async () => {
  const { touchedObjects } = await import(path.join(root, 'scripts/lib/pg-contract-grant.mjs'));
  const step = (body) => `  70: async (client) => {\n${body}\n  },\n`;
  const t = (body) => { const o = touchedObjects(step(body)); return o ? [...o].sort() : null; };
  const q = (...sql) => sql.map((x) => `    await client.query(\`${x}\`);`).join('\n');
  // 1. SET LOCAL only for a timeout: search_path re-points every later unqualified name.
  assert.equal(t(q('SET LOCAL search_path = other', 'ALTER TABLE tenants ADD COLUMN c INT')), null, 'SET LOCAL search_path');
  assert.equal(t(q('SET LOCAL role = admin', 'ALTER TABLE tenants ADD COLUMN c INT')), null, 'SET LOCAL role');
  assert.deepEqual(t(q("SET LOCAL statement_timeout = '30s'", "SET LOCAL lock_timeout TO '5s'", 'ALTER TABLE tenants ADD COLUMN c INT')), ['tenants']);
  // 2. A call the name check cannot see: through ')(' or '](', an IIFE, an optional
  // call, a module-scope name (a helper, a thenable), or a constructor.
  assert.equal(t(q('CREATE TABLE z (a INT)') + '\n    await (helper)(client);'), null, '(helper)(client)');
  assert.equal(t(q('CREATE TABLE z (a INT)') + '\n    fns[0](client);'), null, 'fns[0](client)');
  assert.equal(t(q('CREATE TABLE z (a INT)') + "\n    (function () { return 1; })();"), null, 'an IIFE');
  assert.equal(t(q('CREATE TABLE z (a INT)') + '\n    console.warn?.(1);'), null, 'an optional call');
  assert.equal(t(q('CREATE TABLE z (a INT)') + '\n    await cleanup;'), null, 'await on a module-scope thenable');
  assert.equal(t(q('CREATE TABLE z (a INT)') + '\n    if (flags.purge) throw new Error("x");'), null, 'a module-scope name (a getter can run code)');
  assert.equal(t(q('CREATE TABLE z (a INT)') + '\n    new Purger();'), null, 'a constructor is a call');
  // 3. DROP INDEX names no table: readable only for an index this step created ON t.
  assert.equal(t(q('DROP INDEX IF EXISTS idx_webhooks_created')), null, 'a bare DROP INDEX');
  assert.equal(t(q('CREATE INDEX IF NOT EXISTS i ON tenants (a)', 'DROP INDEX i')), null, 'IF NOT EXISTS may have kept an existing index of that name on another table');
  assert.deepEqual(t(q('CREATE INDEX i ON tenants (a)', 'DROP INDEX i')), ['i', 'tenants']);
  // The same class: a type names an object (a table's row type, a domain whose CHECK
  // may call anything); a user index method or operator class runs its own functions.
  assert.equal(t(q('ALTER TABLE tenants ADD COLUMN w webhooks')), null, "a column typed with a table's row type");
  assert.equal(t(q('CREATE TABLE z (a my_domain)')), null, 'a domain or user type');
  assert.equal(t(q('ALTER TABLE tenants ALTER COLUMN c TYPE my_type')), null, 'ALTER COLUMN TYPE to a user type');
  assert.equal(t(q('ALTER TABLE tenants ALTER COLUMN c SET DATA TYPE public.my_type')), null, 'SET DATA TYPE, schema-qualified');
  assert.equal(t(q('CREATE INDEX i ON tenants USING my_am (a)')), null, 'a user index access method');
  assert.equal(t(q('CREATE INDEX i ON tenants (a my_ops)')), null, 'a user operator class');
  assert.deepEqual(t(q('CREATE INDEX i ON tenants USING btree (a text_pattern_ops DESC NULLS LAST, (lower(b)))')), ['i', 'tenants']);
  // A schema qualifier is dropped, not kept: search_path decides whether `app.t` is `t`.
  assert.deepEqual(t(q('ALTER TABLE app.webhooks ADD COLUMN c INT')), ['webhooks']);
  // Postgres truncates identifiers to 63 bytes: a longer spelling is the same table.
  const n63 = `t_${'x'.repeat(61)}`;
  assert.deepEqual(t(q(`ALTER TABLE ${n63}_suffix ADD COLUMN c INT`)), [n63]);
  assert.equal(t(q('ALTER TABLE "wébhooks" ADD COLUMN c INT')), null, 'a non-ASCII name');
  // The step is its arrow block only: the end of the MIGRATIONS table after the
  // last step is not read as the step's code, and code after the block is null.
  const last = `${step(q('CREATE TABLE b (id INT)'))}};\n\nexport const LATEST_SCHEMA_VERSION = Math.max(...Object.keys(MIGRATIONS).map(Number));\n`;
  assert.deepEqual([...touchedObjects(last)], ['b']);
  assert.equal(touchedObjects(`  70: async (client) => {\n${q('CREATE TABLE b (id INT)')}\n  } && purge(),\n`), null, 'code on the closing line');
});
test('ADR 1374 (fifth review of #7756): a typed literal of a user type, a "regex" that JS reads as division, and DROP INDEX across schemas are unreadable (null)', async () => {
  const { touchedObjects } = await import(path.join(root, 'scripts/lib/pg-contract-grant.mjs'));
  const step = (body) => `  70: async (client) => {\n${body}\n  },\n`;
  const t = (body) => { const o = touchedObjects(step(body)); return o ? [...o].sort() : null; };
  const q = (...sql) => sql.map((x) => `    await client.query(\`${x}\`);`).join('\n');
  // 1. `mydom 'x'` runs the domain's CHECK, which may call any function (it emptied webhooks on PG 15).
  assert.equal(t(q("UPDATE foo SET a = mydom 'x'")), null, 'UPDATE … = mydom literal');
  assert.equal(t(q("ALTER TABLE foo ADD COLUMN y TEXT DEFAULT mydom 'x'")), null, 'DEFAULT mydom literal');
  assert.equal(t(q(`UPDATE foo SET a = "mydom" 'x'`)), null, 'a quoted type name');
  assert.equal(t(q("UPDATE foo SET a = app.mydom 'x'")), null, 'a schema-qualified type name');
  // ... while a built-in typed literal and keyword-led strings stay readable.
  assert.deepEqual(t(q("UPDATE foo SET a = interval '1 day' WHERE b IS NULL")), ['foo']);
  assert.deepEqual(t(q("SET LOCAL lock_timeout = '5s'", "ALTER TABLE foo ADD COLUMN y TEXT DEFAULT 'x'")), ['foo']);
  // 2. After `}` or `++`, JS reads `/` as division: the "regex" hid a real DROP TABLE.
  assert.equal(t(q('ALTER TABLE foo ADD COLUMN x TEXT') + "\n    return {} / client.query('DROP TABLE webhooks') / 1;"), null, 'division after an object literal');
  assert.equal(t(q('ALTER TABLE foo ADD COLUMN x TEXT') + "\n    let n = 0; n++ / client.query('DROP TABLE webhooks') / 1;"), null, 'division after ++');
  // 3. An index made in another schema is not the one an unqualified DROP INDEX finds.
  assert.equal(t(q('CREATE INDEX idx ON app.foo (a)', 'DROP INDEX idx')), null, 'CREATE ON s.t, bare DROP');
  assert.equal(t(q('CREATE INDEX idx ON foo (a)', 'DROP INDEX app.idx')), null, 'bare CREATE, DROP s.i');
  assert.deepEqual(t(q('CREATE INDEX idx ON foo (a)', 'DROP INDEX idx')), ['foo', 'idx']);
  // Sixth review: a schema in front of a built-in name, and keywords that may name a type.
  assert.equal(t(q("UPDATE foo SET a = evil.text 'x'")), null, 'a schema-qualified typed literal');
  assert.equal(t(q("UPDATE foo SET a = 'x'::text.mydom")), null, 'a cast through a schema named like a type');
  for (const kw of ['like', 'ilike', 'similar', 'is', 'escape']) assert.equal(t(q(`UPDATE foo SET a = ${kw} 'x'`)), null, `${kw} may name a domain`);
  // A keyword after `.` is a property name: `console.in / …` is division, not a regex.
  assert.equal(t(q('ALTER TABLE foo ADD COLUMN x TEXT') + "\n    console.in / client['query']('DROP TABLE webhooks') / 1;"), null, 'division after a keyword-named property');
  // Seventh review: after an `if (…)` header `/` opens a regex; a quote in it hid a DROP TABLE.
  assert.equal(t("    if (true) /'/.test(); await client.query(\"DROP TABLE webhooks\"); console.log(/'/); await client.query(\"CREATE TABLE foo (id int)\");"), null, 'a regex after an if header');
  // Eighth review: `.../'/` spreads a regex; division is now an allowlist, so any other `/` is unreadable.
  assert.equal(t("    if (false) console.log(.../'/); await client.query(\"DROP TABLE webhooks\"); console.log(/'/); await client.query(\"CREATE TABLE foo (id int)\");"), null, 'a regex after spread');
  // Ninth review: in TypeScript `x! / y` is division; the reader took it for a regex that hid a bracket query.
  assert.equal(t("    Number.NaN! / 1; await client['query']('DROP TABLE webhooks'); 1 / 1;\n    await client.query(\"CREATE TABLE foo (id int)\");"), null, 'division after a non-null assertion');
  assert.equal(t("    Number.NaN!! / 1; await client['qu' + 'ery']('DROP TABLE webhooks'); 1 / 1;\n    await client.query(\"CREATE TABLE foo (id int)\");"), null, 'division after a double non-null assertion');
  // Eleventh review: `of` is a legal name, so `catch (of) { of / 1, X, 1 / 1 }` is two divisions to JS.
  assert.equal(t("    try { x(); } catch (of) { of / 1, client = EVIL, 1 / 1; }\n    await client.query(\"CREATE TABLE foo (id int)\");"), null, 'division after a catch binding named of');
  assert.equal(t("    try { x(); } catch (of) { of / new Dropper / 1; }\n    await client.query(\"CREATE TABLE foo (id int)\");"), null, 'new hidden after a name of');
  // Twelfth review: a TypeScript type argument list ends in `>`, and then `/` is division.
  assert.equal(t("    try {} catch (as) {} try {} catch (NonNullable) {} try {} catch (number) {}\n    Number as NonNullable<number> / new Dropper / 1;\n    await client.query(\"CREATE TABLE foo (id int)\");"), null, 'division after a type argument list');
  // Thirteenth review: a non-ASCII name (\u03c0) gets past every ASCII name check.
  assert.equal(t('    await client.query("ALTER TABLE foo ADD COLUMN x int"); \u03c0();'), null, 'a call to a non-ASCII name');
  assert.equal(t('    await client.query("ALTER TABLE foo ADD COLUMN x int"); \u03c0.go;'), null, 'a getter on a non-ASCII name');
  // Fourteenth review: the SQL side too \u2014 Postgres takes \u00e9 in an unquoted name.
  for (const sql of ['UPDATE foo SET x = \u00e9(1)', 'ALTER TABLE foo ADD COLUMN x int DEFAULT now\u00e9()', 'DELETE FROM w\u00e9bhooks']) {
    assert.equal(t(`    await client.query("${sql}");`), null, `non-ASCII in SQL: ${sql}`);
  }
  // Fifteenth review: Postgres ends `--` at CR, and its whitespace is ASCII.
  assert.deepEqual(t('    await client.query("CREATE TABLE foo (id int); -- note\\rDROP TABLE webhooks");'), ['foo', 'webhooks'], 'reads both tables: a SQL comment ended by a carriage return');
  assert.equal(t('    await client.query("ALTER TABLE foo ADD COLUMN x timestamptz DEFAULT now\u00a0()");'), null, 'a raw no-break space in SQL');
  assert.equal(t('    await client.query("DELETE FROM foo\u00a0");'), null, 'a raw no-break space after a table');
  assert.deepEqual(t('    // note\r    await client.query("DROP TABLE webhooks");\n    await client.query("CREATE TABLE foo (id int)");'), ['foo', 'webhooks'], 'reads both tables: a JS line comment ended by a carriage return');
});
test('an APP contract cannot be deferred, so an unaged one is still refused', () => {
  const p = guard.plan([{ family: 'app', version: 30, kind: 'contract', expands: { family: 'app', version: 29 }, reasons: [] }], { ledger: null, headLatest: 61 });
  assert.match(p.refusals[0] ?? '', /UNKNOWN.*cannot be deferred/);
});
test('no contract pending: the grant is the newest postgres version, so a normal deploy runs exactly what it ran before', () => {
  const p = guard.plan([expand60], { ledger: null, headLatest: 60 });
  assert.deepEqual(p.refusals, []);
  assert.equal(p.deferred, null);
  assert.equal(p.grant, 60);
});

// ── F6: preflight end to end, on a fixture repo ──────────────────────────────
function fixtureRepo() {
  const dir = path.join(tmp, `repo-${++n}`);
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  for (const rel of ['scripts/migration-guard.mjs', 'scripts/deploy-canary.mjs', 'scripts/lib/entry-module.mjs', 'scripts/lib/pg-contract-grant.mjs', 'scripts/lib/deploy-ledger.mjs', 'scripts/lib/cloud-monitoring.mjs', 'scripts/lib/cert-side-readiness.mjs', 'scripts/lib/release-bus.mjs', 'scripts/lib/gcloud-storage.mjs']) {
    w(rel, fs.readFileSync(path.join(root, rel), 'utf8'));
  }
  const schema = (entries) => `export const MIGRATIONS: Record<number, (c: Q) => Promise<void>> = {\n${entries}};\n\nexport const LATEST_SCHEMA_VERSION = Math.max(...Object.keys(MIGRATIONS).map(Number));\n`;
  w('backend/typescript/src/storage/postgres/schema.ts', schema(pg('CREATE TABLE a (id INT);').replace('60:', '1:')));
  w('backend/typescript/src/host/appMigrations.ts', 'export const APP_MIGRATIONS = [\n];\n');
  w('releases.json', JSON.stringify({ latest: '0.1.0', releases: [] }));
  const git = (...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  git('init', '-q'); git('-c', 'user.email=t@e', '-c', 'user.name=t', 'add', '-A'); git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').stdout.trim();
  return {
    dir, base,
    add(sql, extra) { w('backend/typescript/src/storage/postgres/schema.ts', schema(pg('CREATE TABLE a (id INT);').replace('60:', '1:') + pg(sql, extra).replace('60:', '2:'))); },
    /** Steps 2.. as [sql, extra] pairs (decision 2026-12-20 cases). */
    addMany(list) { w('backend/typescript/src/storage/postgres/schema.ts', schema(pg('CREATE TABLE a (id INT);').replace('60:', '1:') + list.map(([sql, extra], i) => pg(sql, extra).replace('60:', `${i + 2}:`)).join(''))); },
    commit() { git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qam', 'step'); return git('rev-parse', 'HEAD').stdout.trim(); },
    preflight(f, extra, { baseCommit = base, baseGrant } = {}) {
      const state = path.join(f.dir, `state-${++n}.json`);
      const grantArgs = baseGrant === undefined ? [] : ['--base-grant', baseGrant];
      const r = run(process.execPath, [path.join(dir, 'scripts/migration-guard.mjs'), 'preflight', '--base', baseCommit, '--sha', sha, '--state-file', state, ...grantArgs], envFor(f, { OPENWOP_CANARY_REPO: 'openwop-app', ...extra }), dir);
      return { ...r, state: JSON.parse(fs.readFileSync(state, 'utf8')) };
    },
  };
}
const marker = (f, name) => `touch "${path.join(f.dir, name)}"`;
const okBackup = 'echo backup-42';

test('no new migrations: the guard passes without a backup or a rehearsal', () => {
  const repo = fixtureRepo(); const f = fake();
  const r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: marker(f, 'backup-ran'), OPENWOP_MIGRATION_REHEARSAL_CMD: marker(f, 'rehearsal-ran') });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /none new/);
  assert.equal(fs.existsSync(path.join(f.dir, 'backup-ran')), false);
});

test('an expand with a verified backup and a passing rehearsal is allowed, and the state names the restore command (unrun)', () => {
  const repo = fixtureRepo(); const f = fake(); repo.add('ALTER TABLE a ADD COLUMN note TEXT;');
  const r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: okBackup, OPENWOP_MIGRATION_REHEARSAL_CMD: `${marker(f, 'rehearsal-ran')}; test "$MIGRATION_BACKUP_ID" = backup-42` });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.state.ran, true);
  assert.equal(r.state.backupId, 'backup-42');
  assert.match(r.state.restoreCommand, /^gcloud sql backups restore backup-42 /);
  assert.ok(fs.existsSync(path.join(f.dir, 'rehearsal-ran')));
  assert.equal(f.restoreRan(), false);
});

test('a mixed migration is refused before any backup, with a fix request', () => {
  const repo = fixtureRepo(); const f = fake(); repo.add('ALTER TABLE a ADD COLUMN b TEXT; ALTER TABLE a DROP COLUMN id;');
  const r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: marker(f, 'backup-ran'), OPENWOP_MIGRATION_REHEARSAL_CMD: 'true' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /MIXED/);
  assert.equal(fs.existsSync(path.join(f.dir, 'backup-ran')), false);
  assert.equal(r.state.ran, false);
  assert.match(f.bus().find((e) => e.kind === 'note')?.text ?? '', /migration guard: .*MIXED/);
});

test('a contract with no ledger history never runs: it is deferred (grant below it), not run and not refused', () => {
  // Before the 2026-12-20 decision this refused the whole deploy. The guarantee
  // that matters is unchanged: the contract does not run without its policy.
  const repo = fixtureRepo(); const f = fake(); repo.add('ALTER TABLE a DROP COLUMN id;', '    // migration-kind: contract expands=pg:1\n');
  const r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: marker(f, 'backup-ran'), OPENWOP_MIGRATION_REHEARSAL_CMD: 'true' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /UNKNOWN/);
  assert.equal(r.state.contractGrant, 1, 'the boot stops at 1, before the contract');
  assert.equal(r.state.ran, false);
  assert.equal(fs.existsSync(path.join(f.dir, 'backup-ran')), false);
});

test('a contract with no ledger history is DEFERRED end to end: the expand runs, the grant stops below the contract, the rehearsal gets the grant', () => {
  const repo = fixtureRepo(); const f = fake();
  repo.addMany([['ALTER TABLE a ADD COLUMN note TEXT;'], ['ALTER TABLE a DROP COLUMN id;', '    // migration-kind: contract expands=pg:2\n']]);
  const r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: okBackup, OPENWOP_MIGRATION_REHEARSAL_CMD: `echo "$MIGRATION_CONTRACT_GRANT/$OPENWOP_PG_CONTRACT_GRANT" > "${path.join(f.dir, 'rehearsal-grant')}"` });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /deferred +postgres:3/);
  assert.equal(r.state.contractGrant, 2);
  assert.equal(r.state.schemaBase, 1);
  assert.deepEqual(r.state.migrations.map((m) => m.id), ['postgres:2'], 'only what the boot will run');
  assert.equal(fs.readFileSync(path.join(f.dir, 'rehearsal-grant'), 'utf8').trim(), '2/2', 'the rehearsal applies the same subset as the boot');
});

test('two steps, concretely: the deferred contract is still NEW to the next deploy, and granted once its expand has aged', () => {
  const repo = fixtureRepo(); const f = fake();
  repo.addMany([['ALTER TABLE a ADD COLUMN note TEXT;'], ['ALTER TABLE a DROP COLUMN id;', '    // migration-kind: contract expands=pg:2\n']]);
  const step1 = repo.commit();
  const ledger = path.join(f.dir, 'ledger.jsonl');
  // Step 2, too soon: the serving revision was granted 2, so it reached 2 and pg:3 is new again.
  fs.writeFileSync(ledger, `${JSON.stringify({ at: at(1), healthy: true, schema: { postgres: 2 } })}\n`);
  let r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: marker(f, 'backup-ran'), OPENWOP_MIGRATION_REHEARSAL_CMD: 'true' }, { baseCommit: step1, baseGrant: '2' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.state.schemaBase, 2);
  assert.equal(r.state.contractGrant, 2, 'still deferred');
  assert.equal(fs.existsSync(path.join(f.dir, 'backup-ran')), false, 'nothing runs, so no backup is taken');
  // Step 2, after the window: granted, backed up, rehearsed with the grant.
  fs.writeFileSync(ledger, `${JSON.stringify({ at: at(8), healthy: true, schema: { postgres: 2 } })}\n`);
  r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: okBackup, OPENWOP_MIGRATION_REHEARSAL_CMD: 'test "$MIGRATION_CONTRACT_GRANT" = 3' }, { baseCommit: step1, baseGrant: '2' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.state.contractGrant, 3);
  assert.deepEqual(r.state.migrations.map((m) => m.id), ['postgres:3']);
  // Without the serving revision's grant (an old binary: 'all'), the guard sees nothing new — the behaviour before.
  r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: marker(f, 'backup-ran'), OPENWOP_MIGRATION_REHEARSAL_CMD: 'true' }, { baseCommit: step1 });
  assert.match(r.out, /none new/);
  assert.equal(r.state.contractGrant, 3);
});

test('ADR 1374 end to end: an expand AFTER a deferred contract runs (state names both), and a same-table one is refused', () => {
  const repo = fixtureRepo(); const f = fake();
  repo.addMany([['ALTER TABLE a ADD COLUMN note TEXT;'], ['ALTER TABLE a DROP COLUMN id;', '    // migration-kind: contract expands=pg:2\n'], ['CREATE TABLE b (id INT);']]);
  let r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: okBackup, OPENWOP_MIGRATION_REHEARSAL_CMD: `echo "$MIGRATION_CONTRACT_GRANT" > "${path.join(f.dir, 'rehearsal-grant')}"` });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /deferred +postgres:3/);
  assert.match(r.out, /willRun +postgres:2, postgres:4/);
  assert.equal(r.state.contractGrant, 2);
  assert.deepEqual(r.state.pending, ['postgres:3']);
  assert.deepEqual(r.state.migrations.map((m) => m.id), ['postgres:2', 'postgres:4'], 'the later expand runs, the contract does not');
  const step1 = repo.commit();
  // Next deploy: the serving revision (grant 2) ran 4 and skipped 3, so 3 is NEW again and only 3.
  fs.writeFileSync(path.join(f.dir, 'ledger.jsonl'), `${JSON.stringify({ at: at(8), healthy: true, schema: { postgres: 4, pgPending: [3] } })}\n`);
  r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: okBackup, OPENWOP_MIGRATION_REHEARSAL_CMD: 'test "$MIGRATION_CONTRACT_GRANT" = 4' }, { baseCommit: step1, baseGrant: '2' });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.state.schemaBase, 4);
  assert.deepEqual(r.state.schemaBasePending, [3]);
  assert.equal(r.state.contractGrant, 4);
  assert.deepEqual(r.state.migrations.map((m) => m.id), ['postgres:3'], 'the deferred contract runs once, nothing else re-runs');
  // A later step on the contract's own table, undeclared: refused before any backup.
  const repo2 = fixtureRepo(); const f2 = fake();
  repo2.addMany([['ALTER TABLE a DROP COLUMN id;', '    // migration-kind: contract expands=pg:1\n'], ['ALTER TABLE a ADD COLUMN later TEXT;']]);
  r = repo2.preflight(f2, { OPENWOP_MIGRATION_BACKUP_CMD: marker(f2, 'backup-ran'), OPENWOP_MIGRATION_REHEARSAL_CMD: 'true' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /postgres:3 would run past postgres:2, which will not run, and both touch a/);
  assert.equal(fs.existsSync(path.join(f2.dir, 'backup-ran')), false);
  // Declared after=pg:2, it waits instead, and nothing runs.
  repo2.addMany([['ALTER TABLE a DROP COLUMN id;', '    // migration-kind: contract expands=pg:1\n'], ['ALTER TABLE a ADD COLUMN later TEXT;', '    // migration-kind: expand after=pg:2\n']]);
  r = repo2.preflight(f2, { OPENWOP_MIGRATION_BACKUP_CMD: marker(f2, 'backup-ran'), OPENWOP_MIGRATION_REHEARSAL_CMD: 'true' });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.state.pending, ['postgres:2', 'postgres:3']);
  assert.match(r.out, /none will run/);
});

test('a normal deploy with no pending contract is unaffected: none new, no backup, and the grant is the newest version', () => {
  const repo = fixtureRepo(); const f = fake();
  const r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: marker(f, 'backup-ran'), OPENWOP_MIGRATION_REHEARSAL_CMD: marker(f, 'rehearsal-ran') }, { baseGrant: '' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /none new/);
  assert.equal(r.state.contractGrant, 1);
  assert.equal(fs.existsSync(path.join(f.dir, 'backup-ran')), false);
});

test('the ledger records the version the boot REACHES under the grant, not the newest migration', async () => {
  const canaryMod = await import(path.join(root, 'scripts/deploy-canary.mjs'));
  const src = fs.readFileSync(path.join(root, 'backend/typescript/src/storage/postgres/schema.ts'), 'utf8');
  const latest = Math.max(...guard.pgEntries(src).keys());
  assert.equal(canaryMod.schemaNow({}).postgres, latest, 'no grant from deploy.sh: the newest migration, as before');
  assert.equal(canaryMod.schemaNow({ OPENWOP_DEPLOY_PG_GRANT: 'all' }).postgres, latest);
  const deferred = canaryMod.schemaNow({ OPENWOP_DEPLOY_PG_GRANT: '60', OPENWOP_DEPLOY_PG_BASE: '59' });
  // ADR 1374: grant 60 SKIPS every contract above it (61, and since MSG-2 pg 66)
  // and runs the other steps, except a step that declares after= on a step that
  // waits (pg 67, MSG-2's VALIDATE, waits for 66). Derived from the declared
  // contracts and after= lists, not pinned, so a new step does not red this.
  const lib = await import(path.join(root, 'scripts/lib/pg-contract-grant.mjs'));
  assert.ok(lib.pgAfter(src).size > 0, 'pg 67 declares after=: the waiting set below follows the declarations');
  const above = (g) => {
    const contracts = lib.pgContracts(src); const after = lib.pgAfter(src); const waits = new Set();
    for (const v of [...guard.pgEntries(src).keys()].sort((a, b) => a - b)) {
      if ((contracts.has(v) && v > g) || lib.stepDeps(v, contracts, after).some((d) => waits.has(d))) waits.add(v);
    }
    return [...waits];
  };
  const topRun = (g) => Math.max(...[...guard.pgEntries(src).keys()].filter((v) => !above(g).includes(v)));
  assert.deepEqual(above(60).slice(0, 2), [61, 66]);
  assert.equal(deferred.postgres, topRun(60), 'the highest step that ran');
  assert.deepEqual(deferred.pgPending, above(60), 'and the steps that did not');
  assert.equal(deferred.pgContractGrant, '60');
  const past = canaryMod.schemaNow({ OPENWOP_DEPLOY_PG_GRANT: '60', OPENWOP_DEPLOY_PG_BASE: '61' });
  assert.equal(past.postgres, topRun(60), 'a database already past the contract stays past it');
  assert.deepEqual(past.pgPending, above(61), 'only the contracts above 61 still wait');
  // The serving revision skipped 61; this one is granted it: the skipped step runs now.
  const granted = canaryMod.schemaNow({ OPENWOP_DEPLOY_PG_GRANT: String(latest), OPENWOP_DEPLOY_PG_BASE: String(latest), OPENWOP_DEPLOY_PG_BASE_PENDING: '61' });
  assert.equal(granted.postgres, latest);
  assert.equal(granted.pgPending, undefined);
  const still = canaryMod.schemaNow({ OPENWOP_DEPLOY_PG_GRANT: '60', OPENWOP_DEPLOY_PG_BASE: String(latest), OPENWOP_DEPLOY_PG_BASE_PENDING: '61' });
  assert.deepEqual(still.pgPending, [61], 'still not granted: still recorded as not run');
});

test('ADR 1374: the contract clock never counts a ledger record that says its expand did not run', async () => {
  const ledgerMod = await import(path.join(root, 'scripts/lib/deploy-ledger.mjs'));
  const ref = { family: 'postgres', version: 62 };
  assert.equal(ledgerMod.liveSince([{ at: at(9), healthy: true, schema: { postgres: 64, pgPending: [62] } }], ref), null);
  assert.notEqual(ledgerMod.liveSince([{ at: at(9), healthy: true, schema: { postgres: 64, pgPending: [61] } }], ref), null);
  assert.notEqual(ledgerMod.liveSince([{ at: at(9), healthy: true, schema: { postgres: 64 } }], ref), null, 'a record without the field reads as before');
});

test('no backup means no migration: a failing hook, a FAILED Cloud SQL backup, and no backup configured all refuse', () => {
  const repo = fixtureRepo(); repo.add('ALTER TABLE a ADD COLUMN note TEXT;');
  for (const extra of [
    { OPENWOP_MIGRATION_BACKUP_CMD: 'echo nope >&2; exit 3' },
    { OPENWOP_MIGRATION_BACKUP_CMD: '', OPENWOP_DEPLOY_SQL_INSTANCE: 'prod-pg', FAKE_BACKUP_STATUS: 'FAILED' },
    { OPENWOP_MIGRATION_BACKUP_CMD: '', OPENWOP_DEPLOY_SQL_INSTANCE: 'prod-pg', FAKE_BACKUP_CREATE_FAIL: '1' },
    { OPENWOP_MIGRATION_BACKUP_CMD: '', OPENWOP_DEPLOY_SQL_INSTANCE: '' },
  ]) {
    const f = fake();
    const r = repo.preflight(f, { OPENWOP_MIGRATION_REHEARSAL_CMD: marker(f, 'rehearsal-ran'), ...extra });
    assert.equal(r.code, 1, `${JSON.stringify(extra)}\n${r.out}`);
    assert.match(r.out, /no verified backup, no migration/);
    assert.equal(fs.existsSync(path.join(f.dir, 'rehearsal-ran')), false, 'nothing runs after a missing backup');
    assert.equal(r.state.ran, false);
  }
});

test('the default Cloud SQL backup is created on the configured instance and polled to SUCCESSFUL', () => {
  const repo = fixtureRepo(); const f = fake(); repo.add('ALTER TABLE a ADD COLUMN note TEXT;');
  const r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: '', OPENWOP_DEPLOY_SQL_INSTANCE: 'prod-pg', OPENWOP_MIGRATION_REHEARSAL_CMD: 'true' });
  assert.equal(r.code, 0, r.out);
  assert.match(f.calls(), /sql backups create --instance=prod-pg --description=adr1169 pre-migration .* --project=fake-project --account=deployer@example.com/);
  assert.match(f.calls(), /sql backups list --instance=prod-pg/);
  assert.equal(r.state.backupId, '1700000000001');
  assert.equal(r.state.restoreCommand, 'gcloud sql backups restore 1700000000001 --restore-instance=prod-pg --backup-instance=prod-pg --project=fake-project');
  assert.doesNotMatch(f.calls(), /sql backups restore/, 'the restore is printed into the state, never run');
});

test('a rehearsal failure blocks, and so does a rehearsal over its time budget; the scratch copy is reported kept', () => {
  const repo = fixtureRepo(); repo.add('ALTER TABLE a ADD COLUMN note TEXT;');
  let f = fake();
  let r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: okBackup, OPENWOP_MIGRATION_REHEARSAL_CMD: 'echo owp_rehearsal_kept > "$MIGRATION_SCRATCH_FILE"; exit 1' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /rehearsal failed \(exit 1\); scratch copy KEPT: owp_rehearsal_kept/);
  assert.equal(r.state.ran, false);
  f = fake();
  const t0 = Date.now();
  r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: okBackup, OPENWOP_MIGRATION_REHEARSAL_CMD: 'sleep 30', OPENWOP_MIGRATION_REHEARSAL_BUDGET_S: '1' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /over its 1s budget/);
  assert.ok(Date.now() - t0 < 15_000, 'the budget kills the rehearsal');
  f = fake();
  r = repo.preflight(f, { OPENWOP_MIGRATION_BACKUP_CMD: okBackup, OPENWOP_MIGRATION_REHEARSAL_CMD: '' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /no rehearsal, no migration/);
});

test('a production migration failure prints the restore command, publishes a fix request, and never restores', () => {
  const f = fake();
  const state = path.join(f.dir, 'mig.json');
  fs.writeFileSync(state, JSON.stringify({ ran: true, backupId: 'b1', scratch: 'owp_rehearsal_y', restoreCommand: 'gcloud sql backups restore b1 --restore-instance=prod-pg --backup-instance=prod-pg --project=fake-project' }));
  const r = run(process.execPath, [path.join(root, 'scripts/migration-guard.mjs'), 'failed', '--state-file', state, '--sha', sha, '--base', prevCommit, '--reason', 'revision not Ready'], envFor(f));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\(NOT run\):\n {4}gcloud sql backups restore b1/);
  assert.match(r.out, /kept for the fixer: owp_rehearsal_y/);
  assert.equal(f.bus().find((e) => e.kind === 'note')?.re, `fix-request openwop-app deploy ${sha}`);
  assert.equal(f.restoreRan(), false);
  assert.doesNotMatch(f.calls(), /sql backups restore/);
});

test('no file in the new tooling invokes a backup restore (it is only ever printed)', () => {
  for (const rel of ['scripts/migration-guard.mjs', 'scripts/deploy-canary.mjs', 'scripts/deploy.sh', 'scripts/lib/migration-rehearsal-local.sh', 'scripts/lib/migration-backup-local.sh']) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    // a spawn/exec of `sql backups restore`, or a bare shell line running it
    assert.doesNotMatch(src, /spawn(?:Sync)?\(\s*'gcloud',\s*\[\s*'sql',\s*'backups',\s*'restore'/, rel);
    assert.doesNotMatch(src.split('\n').filter((l) => !/^\s*#|echo|console\.|`/.test(l)).join('\n'), /gcloud sql backups restore/, rel);
  }
});

// ── F5: the REAL monitoring client against responses shaped like the live API ──
// Shapes and labels MEASURED on openwop-dev 2026-12-01 (DEPLOY.md "Verified live").
// The p95 comes back as a doubleValue; an ERROR count with no ERROR entries comes
// back as `{}` (no timeSeries key), which must read as 0, not as unreadable.
test('the real client reads request counts, a distribution p95 and ERROR logs per revision, with the live filter labels', async () => {
  const { createMonitoringClient } = await import(path.join(root, 'scripts/lib/cloud-monitoring.mjs'));
  const seen = [];
  const fetchImpl = async (url) => {
    if (url.startsWith('https://logging.')) return { ok: false, status: 403 }; // no logging.viewer: the metric judges
    const q = new URL(url).searchParams;
    seen.push(Object.fromEntries(q));
    const f = q.get('filter');
    let body = {};
    if (f.includes('request_count')) body = { timeSeries: [
      { metric: { labels: { response_code_class: '2xx' } }, points: [{ value: { int64Value: '100' } }] },
      { metric: { labels: { response_code_class: '5xx' } }, points: [{ value: { int64Value: '6' } }] }] };
    else if (f.includes('request_latencies')) body = { timeSeries: [{ points: [{ value: { doubleValue: 136.67 } }] }] };
    return { ok: true, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const c = createMonitoringClient({ project: 'p', service: 'svc', token: () => 't', fetchImpl });
  const s = await c.revisionStats('svc-00002-new', 1000, 1900);
  assert.deepEqual(s, { requests: 106, r5xx: 6, p95Ms: 136.67, p95Source: 'metric-with-streams', errorLogs: 0 });
  assert.equal(seen.length, 3);
  for (const q of seen) {
    assert.match(q.filter, /resource\.labels\.revision_name="svc-00002-new"/);
    assert.equal(q['aggregation.alignmentPeriod'], '900s');
    assert.equal(q['aggregation.perSeriesAligner'], 'ALIGN_DELTA');
  }
  assert.equal(seen[1]['aggregation.crossSeriesReducer'], 'REDUCE_PERCENTILE_95');
  assert.match(seen[2].filter, /metric\.labels\.severity=one_of\("ERROR"/);
});

// ── F5: live streams are not slow pages (the 2026-12-17 false rollback) ───────
// The window under test is epoch 1000–1900 s; a request ends at 1500 unless told otherwise.
const req = (path, latency, { status = 200, endS = 1500, method = 'GET' } = {}) => ({
  timestamp: new Date((endS - latency) * 1000).toISOString(),
  httpRequest: { requestMethod: method, requestUrl: `https://app.example${path}`, latency: `${latency}s`, status },
});
async function statsFrom({ entries, requests = entries.length, pages, r5xx = 0, errorLogs = 0, errorLog = 'run.googleapis.com/requests' }) {
  const { createMonitoringClient } = await import(path.join(root, 'scripts/lib/cloud-monitoring.mjs'));
  const bodies = [];
  const fetchImpl = async (url, init) => {
    let body = {};
    if (url.startsWith('https://logging.')) {
      bodies.push(JSON.parse(init.body));
      body = pages ? pages(bodies.length) : { entries };
    } else {
      const f = new URL(url).searchParams.get('filter');
      if (f.includes('request_count')) body = { timeSeries: [{ metric: { labels: { response_code_class: '2xx' } }, points: [{ value: { int64Value: String(requests - r5xx) } }] },
        ...(r5xx ? [{ metric: { labels: { response_code_class: '5xx' } }, points: [{ value: { int64Value: String(r5xx) } }] }] : [])] };
      else if (f.includes('request_latencies')) body = { timeSeries: [{ points: [{ value: { doubleValue: 9999 } }] }] };
      else if (f.includes('log_entry_count') && errorLogs) body = { timeSeries: [{ metric: { labels: { log: errorLog } }, points: [{ value: { int64Value: String(errorLogs) } }] }] };
    }
    return { ok: true, json: async () => body, text: async () => '' };
  };
  const c = createMonitoringClient({ project: 'p', service: 'svc', token: () => 't', fetchImpl });
  return { stats: await c.revisionStats('svc-00002-new', 1000, 1900), bodies };
}
const judge = async (canaryStats, p95Ms = 44) => (await import(path.join(root, 'scripts/lib/cloud-monitoring.mjs')))
  .judgeCanary({ baseline: { requests: 10, r5xx: 0, p95Ms, errorLogs: 0 }, canary: canaryStats, baselineMin: 15, canaryMin: 7 });
const fast = (n) => Array.from({ length: n }, () => req('/api/runs', 0.04));

test('closing live streams do not breach the p95 (the shape that rolled back f53d1510)', async () => {
  const entries = [...fast(120), ...Array.from({ length: 6 }, () => req('/api/runs', 0.6)),
    req('/host/openwop-app/notifications/stream', 283.2), req('/host/openwop-app/notifications/stream?x=1', 293.4)];
  const { stats, bodies } = await statsFrom({ entries });
  assert.equal(stats.p95Source, 'request-log');
  assert.equal(stats.streams, 2);
  assert.equal(stats.p95Samples, 126);
  assert.equal(stats.p95Ms, 40);
  assert.match(bodies[0].filter, /resource\.labels\.revision_name="svc-00002-new".*run\.googleapis\.com%2Frequests/);
  assert.equal((await judge(stats)).healthy, true);
});

/** A `/api/readiness` 503 body: by default the accepted kind, a keyless managed provider. */
const readinessBody = (over = {}) => ({ status: 'degraded', checks: { config: { ok: true }, storage: { ok: true },
  managedProviders: [{ providerId: 'openwop-free', ready: false, detail: 'no server-held key for openwop-free' }], ...over } });
// #6813 — a84fc6ef was rolled back at 2 of 33 requests: both were the deploy's own
// GET /api/readiness probes answering 503 on a host that is degraded but serving.
test('readiness 503 probes are left out only for a benign 503, and never in place of a real 5xx (#6813)', async () => {
  const m = await import(path.join(root, 'scripts/lib/cloud-monitoring.mjs'));
  const probes = [req('/api/readiness?cb=1', 0.02, { status: 503 }), req('/api/readiness', 0.02, { status: 503 })];
  const shape = (s) => [s.requests, s.r5xx, s.errorLogs];
  // The quiet host: counted raw, and left out only through withoutBenignReadiness.
  const quiet = (await statsFrom({ entries: [...fast(31), ...probes], r5xx: 2, errorLogs: 2 })).stats;
  assert.deepEqual([...shape(quiet), quiet.readinessProbes], [33, 2, 2, { r5xx: 2, errorLogs: 2 }]);
  assert.equal((await judge(quiet)).healthy, false);
  const left = m.withoutBenignReadiness(quiet);
  assert.deepEqual([...shape(left), left.readiness503], [31, 0, 0, 2]);
  assert.equal((await judge(left)).healthy, true);
  // A 500 on readiness, a 503 on any other path, and a POST are still errors.
  const real = m.withoutBenignReadiness((await statsFrom({ entries: [...fast(28), req('/api/readiness', 0.02, { status: 500 }), req('/api/runs', 0.02, { status: 503 }),
    req('/api/readiness', 0.02, { status: 503, method: 'POST' }), ...probes], r5xx: 5, errorLogs: 5 })).stats);
  assert.deepEqual(shape(real), [31, 3, 3]);
  assert.equal((await judge(real)).healthy, false);
  // The log AHEAD of the metric: the metric counted two 5xx, the log already shows two
  // real 500s and two probes. The real ones are never the ones left out.
  const ahead = m.withoutBenignReadiness((await statsFrom({ entries: [...fast(26), req('/api/runs', 0.02, { status: 500 }), req('/api/runs', 0.02, { status: 500 }), ...probes],
    requests: 30, r5xx: 2, errorLogs: 2 })).stats);
  assert.deepEqual([...shape(ahead), ahead.readinessProbes], [30, 2, 2, undefined]);
  // ERROR entries from another log (the app's own) are never a probe's.
  const appErrors = m.withoutBenignReadiness((await statsFrom({ entries: [...fast(31), ...probes], r5xx: 2, errorLogs: 2, errorLog: 'stderr' })).stats);
  assert.deepEqual(shape(appErrors), [31, 0, 2]);
  // No request log (ingestion behind): nothing is counted as a probe, the metric judges.
  const lag = m.withoutBenignReadiness((await statsFrom({ entries: probes, requests: 33, r5xx: 2, errorLogs: 2 })).stats);
  assert.deepEqual([...shape(lag), lag.readinessProbes], [33, 2, 2, undefined]);

  // The cause is read from the host's own readiness body, for this commit only.
  const at = (status, b, commit = sha) => m.readReadiness({ base: 'https://app.example/', sha, retryMs: 0,
    fetchImpl: async (url) => { assert.match(url, /^https:\/\/app\.example\/api\/readiness\?cb=/); return { status, json: async () => ({ ...b, build: { commit } }) }; } });
  assert.equal(await at(503, readinessBody()), 'keyless');
  assert.equal(await at(503, readinessBody({ storage: { ok: false } })), 'bad');
  assert.equal(await at(503, readinessBody({ config: { ok: false } })), 'bad');
  assert.equal(await at(503, { status: 'degraded', error: 'readiness_check_failed' }), 'bad');
  assert.equal(await at(503, readinessBody(), 'f'.repeat(40)), 'bad');
  assert.equal(await at(200, readinessBody()), 'ready');
  assert.equal(await m.readReadiness({ base: 'https://app.example', sha, retryMs: 0, fetchImpl: async () => { throw new Error('down'); } }), 'bad');
  assert.equal(await m.readReadiness({ base: '', sha }), 'bad');
});

// The wiring: `watch` against a host whose readiness changes while it watches.
test('watch re-reads readiness before every verdict: a storage failure later in the window counts the probes again (#6813)', async () => {
  const metrics = (f) => f.metrics({ [PREV]: { requests: 0, r5xx: 0, p95Ms: null, errorLogs: 0 },
    [NEW]: { requests: 44, r5xx: 14, p95Ms: 40, errorLogs: 0, readinessProbes: { r5xx: 14, errorLogs: 0 } } });
  const watchWith = async (bodies, extra = {}) => {
    const f = fake();
    const file = path.join(f.dir, 'readiness.json');
    fs.writeFileSync(file, JSON.stringify(bodies.map((b) => ({ ...b, build: { commit: sha } }))));
    // A child process: `run` blocks this one, so an in-process server could not answer.
    const srv = spawn(process.execPath, ['-e', `const b=JSON.parse(require('fs').readFileSync(${JSON.stringify(file)},'utf8'));let n=0;
      const s=require('http').createServer((q,r)=>{r.writeHead(503);r.end(JSON.stringify(b[Math.min(n++,b.length-1)]))});s.listen(0,'127.0.0.1',()=>console.log(s.address().port))`]);
    try {
      const port = await new Promise((res) => srv.stdout.once('data', (d) => res(String(d).trim())));
      return canary(watchArgs(f), envFor(f, { OPENWOP_CANARY_FAKE_METRICS: metrics(f), BASE: `http://127.0.0.1:${port}`, ...extra }));
    } finally { srv.kill(); }
  };
  const quiet = await watchWith([readinessBody()]);
  assert.equal(quiet.code, 0, quiet.out);
  assert.match(quiet.out, /30 req, 0 5xx.*14 readiness 503 probe\(s\) left out/);
  // A 30 s window, so a slow start still leaves two readings; the breach ends it early.
  const fails = await watchWith([readinessBody(), readinessBody({ storage: { ok: false } })], { OPENWOP_CANARY_MIN: '0.5' });
  assert.equal(fails.code, 5, fails.out);
  assert.match(fails.out, /5xx rate 31\.82% \(14\/44\)/);
});

test('slow ordinary pages still breach, streams or not', async () => {
  const { stats } = await statsFrom({ entries: [...fast(110), ...Array.from({ length: 10 }, () => req('/api/runs', 0.6)), req('/host/openwop-app/notifications/stream', 290)] });
  const v = await judge(stats);
  assert.equal(v.healthy, false);
  assert.match(v.breaches.join(), /p95 600 ms/);
});

test('a new revision\'s first few slow pages do not roll it back; errors still do at once (2026-12-25)', async () => {
  const { judgeCanary } = await import(path.join(root, 'scripts/lib/cloud-monitoring.mjs'));
  const at = (canaryMin, over) => judgeCanary({ baseline: { requests: 200, r5xx: 0, p95Ms: 179, errorLogs: 0 }, baselineMin: 15, canaryMin,
    canary: { requests: 28, p95Samples: 28, r5xx: 0, p95Ms: 511, errorLogs: 0, ...over } });
  assert.equal(at(2).healthy, true, 'first minutes, few requests');
  const early = at(4.9, { requests: 400, p95Samples: 400, p95Ms: 9000 });
  assert.equal(early.healthy, true, 'too early, however many requests');
  assert.match(early.notes.join(), /4\.9 min since the shift .*p95 not judged yet/);
  const quiet = at(15, { requests: 99, p95Samples: 99 });
  assert.equal(quiet.healthy, true, quiet.breaches.join());
  assert.match(quiet.notes.join(), /WARN slow, not a breach: p95 511 ms on only 99 requests/);
  assert.equal(at(5, { p95Ms: 2001 }).healthy, false, 'a severe p95 still breaches on few requests');
  assert.equal(at(15, { requests: 19, p95Samples: 19, p95Ms: 9000 }).healthy, true, 'under 20 requests there is no p95, as before');
  assert.equal(at(5, { requests: 100, p95Samples: 100 }).healthy, false, 'both bars met: a slow p95 breaches');
  assert.match(at(2, { r5xx: 5 }).breaches.join(), /5xx rate/, 'the 5xx bar did not move');
  assert.match(at(2, { errorLogs: 9 }).breaches.join(), /error logs/, 'the error-log bar did not move');
});

test('only the routes that hold a connection open are left out', async () => {
  const { isStreamRequest } = await import(path.join(root, 'scripts/lib/cloud-monitoring.mjs'));
  for (const p of ['/host/openwop-app/notifications/stream', '/api/host/openwop-app/channels/c1/stream', '/host/openwop-app/channels/c1/presence', '/host/events', '/api/runs/r1/events', '/host/openwop-app/kanban/boards/b1/events', '/host/openwop-app/present/tok/events']) {
    assert.equal(isStreamRequest(req(p, 1).httpRequest), true, p);
  }
  for (const p of ['/', '/dashboard', '/api/runs', '/host/openwop-app/orgs/o/webinars/events', '/host/openwop-app/orgs/o/analytics/events', '/host/openwop-app/crm/merge-events', '/runs/r1/events/token', '/runs/r1/events/poll', '/api/runs/r1/events/poll', '/streams', '/api/runs?next=/stream']) {
    assert.equal(isStreamRequest(req(p, 1).httpRequest), false, p);
  }
  assert.equal(isStreamRequest(req('/host/voice', 60, { status: 101 }).httpRequest), true);
  assert.equal(isStreamRequest(req('/host/events', 60, { method: 'POST' }).httpRequest), false);
});

test('every stream route the rate limiter knows is left out here too, and nothing else but /host/events', async () => {
  const cm = fs.readFileSync(path.join(root, 'scripts/lib/cloud-monitoring.mjs'), 'utf8');
  const rl = fs.readFileSync(path.join(root, 'backend/typescript/src/middleware/rateLimit.ts'), 'utf8');
  const list = (src, name) => [...new RegExp(`const ${name}[^=]*= \\[\\n([\\s\\S]*?)\\n\\];`).exec(src)[1].matchAll(/^\s*(\/\^.*\$\/),$/gm)].map((m) => m[1]);
  const limiter = list(rl, 'SSE_STREAM_PATHS');
  assert.ok(limiter.length >= 7, `read ${limiter.length} routes from rateLimit.ts`);
  assert.deepEqual(list(cm, 'STREAM_PATHS').sort(), [...limiter, '/^\\/host\\/events$/'].sort());
});

test('slow run-event polls are ordinary pages and still breach', async () => {
  const { stats } = await statsFrom({ entries: [...fast(30), ...Array.from({ length: 100 }, () => req('/api/runs/r1/events/poll', 8))] });
  assert.equal((await judge(stats)).healthy, false);
});

test('a request belongs to the window it ENDED in, as in the metric', async () => {
  const entries = [...fast(40), req('/host/openwop-app/notifications/stream', 700, { endS: 1200 }), // opened before the window
    ...Array.from({ length: 30 }, () => req('/api/runs', 9, { endS: 990 })), ...Array.from({ length: 30 }, () => req('/api/runs', 9, { endS: 1905 }))];
  const { stats, bodies } = await statsFrom({ entries, requests: 41 });
  assert.deepEqual([stats.p95Source, stats.p95Samples, stats.streams, stats.p95Ms], ['request-log', 40, 1, 40]);
  assert.ok(bodies[0].filter.includes(`timestamp>="${new Date((1000 - 3600) * 1000).toISOString()}"`), bodies[0].filter);
  assert.ok(bodies[0].filter.includes(`timestamp<"${new Date(1900 * 1000).toISOString()}"`), bodies[0].filter);
});

test('a baseline made of live streams cannot hide a slowdown', async () => {
  const { judgeCanary } = await import(path.join(root, 'scripts/lib/cloud-monitoring.mjs'));
  const slow = { requests: 100, r5xx: 0, p95Ms: 8000, p95Samples: 100, p95Source: 'request-log', errorLogs: 0 };
  const against = (p95Ms) => judgeCanary({ baseline: { requests: 13, r5xx: 0, p95Ms, p95Source: 'metric-with-streams', errorLogs: 0 }, canary: slow, baselineMin: 15, canaryMin: 15 });
  const v = against(305738);
  assert.equal(v.healthy, false);
  assert.match(v.notes.join(), /is live streams, not pages/);
  assert.equal(against(7000).healthy, true, 'an ordinary metric baseline still counts');
});

test('an incomplete or oversized request log never judges: the metric does', async () => {
  const lagging = await statsFrom({ entries: fast(30), requests: 100 });
  assert.equal(lagging.stats.p95Source, 'metric-with-streams');
  assert.equal(lagging.stats.p95Ms, 9999);
  assert.equal((await statsFrom({ entries: fast(89), requests: 100 })).stats.p95Source, 'metric-with-streams');
  assert.equal((await statsFrom({ entries: fast(90), requests: 100 })).stats.p95Source, 'request-log');
  const endless = await statsFrom({ entries: fast(1), requests: 20000, pages: () => ({ entries: fast(1000), nextPageToken: 'more' }) });
  assert.equal(endless.stats.p95Source, 'metric-with-streams');
  assert.equal(endless.bodies.length, 10);
  const paged = await statsFrom({ entries: [], requests: 60, pages: (n) => (n === 1 ? { entries: fast(30), nextPageToken: 'b' } : { entries: fast(30) }) });
  assert.equal(paged.stats.p95Samples, 60);
  assert.equal(paged.bodies[1].pageToken, 'b');
});

test('with almost only streams there is no p95 to judge, and the canary says so', async () => {
  const { stats } = await statsFrom({ entries: [...Array.from({ length: 30 }, () => req('/runs/r/events', 200)), req('/', 2)] });
  const v = await judge(stats);
  assert.equal(v.healthy, true);
  assert.match(v.notes.join(), /only 1 requests were not live streams/);
});

test('the backend logger writes the `severity` field the canary\'s ERROR count reads (Cloud Logging ignores `level`)', () => {
  const src = fs.readFileSync(path.join(root, 'backend/typescript/src/observability/logger.ts'), 'utf8');
  assert.match(src, /error: 'ERROR'/);
  assert.equal((src.match(/severity: SEVERITY\[level\]/g) ?? []).length, 2, 'both the normal and the fallback line carry severity');
});

// ── F6: the LOCAL rehearsal, against a real Postgres when one is up ─────────
const pgUp = spawnSync('pg_isready', ['-h', '127.0.0.1', '-p', '5432'], { encoding: 'utf8' }).status === 0
  && spawnSync('bash', ['-c', 'command -v pg_dump && command -v pg_restore && command -v createdb'], { encoding: 'utf8' }).status === 0
  && fs.existsSync(path.join(root, 'backend/typescript/node_modules/tsx'));
const psql = (db, sql) => spawnSync('psql', ['-h', '127.0.0.1', '-d', db, '-qAtc', sql], { encoding: 'utf8' });
test('local rehearsal: pg_dump → restore into a scratch db → the real applyMigrations → integrity check → scratch dropped', { skip: !pgUp && 'no Postgres on 127.0.0.1:5432 (or no pg tools / backend deps)' }, async () => {
  const src = `owp_guard_src_${process.pid}_${Date.now()}`;
  assert.equal(spawnSync('createdb', ['-h', '127.0.0.1', src]).status, 0);
  try {
    psql(src, 'CREATE TABLE keep_me (a INT); INSERT INTO keep_me VALUES (1);');
    Object.assign(process.env, {
      OPENWOP_REHEARSAL_SOURCE_URL: `postgres://${os.userInfo().username}@127.0.0.1:5432/${src}`,
      OPENWOP_REHEARSAL_BACKUP_DIR: path.join(tmp, 'pg-backups'),
      OPENWOP_MIGRATION_BACKUP_CMD: `bash "${root}/scripts/lib/migration-backup-local.sh"`,
      OPENWOP_MIGRATION_REHEARSAL_CMD: `bash "${root}/scripts/lib/migration-rehearsal-local.sh"`,
      OPENWOP_MIGRATION_REHEARSAL_BUDGET_S: '120',
    });
    const b = guard.takeBackup({ sha });
    assert.ok(!b.error, b.error);
    assert.ok(fs.statSync(b.id).size > 0);
    const r = await guard.rehearse({ backupId: b.id, sha });
    assert.ok(!r.error, r.error);
    assert.ok(!r.scratch, 'the scratch db was dropped after a pass');
    assert.equal(psql(src, 'SELECT count(*) FROM keep_me').stdout.trim(), '1', 'the source is untouched');
    assert.equal(psql(src, "SELECT to_regclass('__schema_version') IS NULL").stdout.trim(), 't', 'migrations ran on the copy, not the source');
    // Sabotage: a source the migrations cannot apply to (a `runs` table missing the
    // columns migration 1 indexes) fails the rehearsal, and the scratch copy is KEPT.
    psql(src, 'CREATE TABLE runs (x INT);');
    const b2 = guard.takeBackup({ sha });
    const r2 = await guard.rehearse({ backupId: b2.id, sha });
    assert.match(r2.error ?? '', /rehearsal failed/);
    assert.ok(r2.scratch, 'the failing scratch copy is named');
    const kept = decodeURIComponent(new URL(r2.scratch).pathname.slice(1));
    assert.equal(psql('postgres', `SELECT count(*) FROM pg_database WHERE datname='${kept}'`).stdout.trim(), '1', 'and it still exists');
    spawnSync('dropdb', ['-h', '127.0.0.1', kept]);
  } finally {
    for (const k of ['OPENWOP_REHEARSAL_SOURCE_URL', 'OPENWOP_REHEARSAL_BACKUP_DIR', 'OPENWOP_MIGRATION_BACKUP_CMD', 'OPENWOP_MIGRATION_REHEARSAL_CMD', 'OPENWOP_MIGRATION_REHEARSAL_BUDGET_S']) delete process.env[k];
    spawnSync('dropdb', ['-h', '127.0.0.1', src]);
  }
});
