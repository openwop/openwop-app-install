/**
 * ADR 1201 D2b — the restore drill passes or fails against the install's
 * recovery tier.
 *
 * WHY THIS EXISTS. Before ADR 1201 the drill timed a restore but never judged
 * the time, so a restore that would blow the RTO still printed PASS. The tier's
 * targets live in `deploy/recovery-tiers.json` (a test-pinned copy of the
 * backend table). This test runs the real script against fake `pg_dump`,
 * `pg_restore`, `psql` and `date` binaries on PATH, so it needs no database and
 * no clock: `date +%s` advances by a fixed step per call, which makes the
 * measured restore time exactly that step.
 *
 * Red when: a restore over the tier's budget passes (1); a stale newest backup
 * passes, or the age is read from anything but the archive header (2); a tier
 * typo runs instead of refusing (3); the report stops recording the tier, its
 * targets and each target's verdict (4); a drill with no tier starts judging
 * time (5); point-in-time recovery's RPO is reported as passed (6).
 *
 * ADR 1218 D6 / P1 (cases 11–15): red when the report loses `appVersion`,
 * `postgresMajor` or `databaseBytes`; when `--record` files a report that holds
 * a DSN, a host, a password or a project id (sabotage-witnessed: write the
 * scratch DSN into the report); when the recorded table stops listing a drill;
 * when the shipped result directories hold anything but a generated README; or
 * when `--report-to` posts anything but the closed-world drill body.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DRILL = join(ROOT, 'scripts', 'restore-drill.sh');
const SCRATCH = 'postgres://u@127.0.0.1:5432/openwop_restore_drill';
// A DSN with every detail a published report must never carry.
const SECRET_PW = 's3cret-drill-pw';
const SECRET_HOST = 'db.drill-host.example';
const SECRET_PROJECT = 'acme-proj-4711';
const SECRET_SCRATCH = `postgres://drill_owner:${SECRET_PW}@${SECRET_HOST}:5432/openwop_restore_drill?host=/cloudsql/${SECRET_PROJECT}:us-central1:pg`;

let bin = '';
let work = '';

function fake(name: string, body: string): void {
  const p = join(bin, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'adr1201-drill-'));
  bin = join(work, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  // `date +%s` returns a counter that advances by FAKE_DATE_STEP per call.
  fake('date', `if [ "$1" = "+%s" ]; then
  f="$FAKE_DATE_FILE"; n=$(cat "$f" 2>/dev/null || echo 1000000000); echo "$n"; echo $(( n + FAKE_DATE_STEP )) > "$f"
else exec /bin/date "$@"; fi`);
  fake('pg_dump', 'for a in "$@"; do case "$a" in --file=*) : > "${a#--file=}";; esac; done; exit 0');
  // `pg_restore --list` prints the archive header; a restore succeeds silently.
  // Like the real one, it prints the creation time in ITS OWN zone (TZ): the
  // UTC rendering under TZ=UTC, otherwise the local one (FAKE_ARCHIVE_LOCAL,
  // e.g. "… CET", which Date.parse cannot read).
  fake('pg_restore', `if [ "$1" = "--list" ] || [ "$1" = "-l" ]; then
  at="$FAKE_ARCHIVE_AT"; [ "\${TZ:-}" = "UTC" ] || at="\${FAKE_ARCHIVE_LOCAL:-$FAKE_ARCHIVE_AT}"
  echo ";"; echo "; Archive created at $at"; echo ";     dbname: openwop"; exit 0
fi
exit 0`);
  // psql answers the drill's four kinds of query.
  fake('psql', `sql="\${@: -1}"
case "$sql" in
  *tenant_bypass*) case "$1" in *openwop_restore_drill*) echo "\${FAKE_SCRATCH_MARKER-on}" ;; *) echo "\${FAKE_SOURCE_MARKER-on}" ;; esac ;;
  *__schema_version*) echo 52 ;;
  *"count(*) FROM pg_tables"*) echo 2 ;;
  *"FROM events"*) case "$1" in *openwop_restore_drill*) echo "\${FAKE_EVENTS_BROKEN:-0}" ;; *) echo "\${FAKE_SOURCE_EVENTS_BROKEN:-0}" ;; esac ;;
  *"__app_meta"*) echo "\${FAKE_APP_VERSION:-0.31.0}" ;;
  *server_version_num*) echo 160004 ;;
  *pg_database_size*) echo 52428800 ;;
  *) : ;;
esac`);
});

afterAll(() => { if (work) rmSync(work, { recursive: true, force: true }); });

interface DrillResult { status: number | null; out: string; report: Record<string, unknown> | null }

interface DrillOpts { step?: number; archiveAt?: string; env?: Record<string, string>; scratch?: string; noReport?: boolean }

function drillEnv(opts: DrillOpts): Record<string, string> {
  return {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FAKE_DATE_FILE: join(work, `date-${Math.random().toString(36).slice(2)}`),
    FAKE_DATE_STEP: String(opts.step ?? 1),
    FAKE_ARCHIVE_AT: opts.archiveAt ?? new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC'),
    HOME: process.env.HOME ?? work,
    ...(opts.env ?? {}),
  };
}

function drill(args: string[], opts: DrillOpts = {}): DrillResult {
  const dump = join(work, 'newest.dump');
  writeFileSync(dump, 'fake');
  const report = join(work, `report-${Math.random().toString(36).slice(2)}.json`);
  const env = drillEnv(opts);
  const reportArgs = opts.noReport ? [] : ['--report', report];
  const r = spawnSync('bash', [DRILL, '--dump', dump, '--scratch', opts.scratch ?? SCRATCH, ...reportArgs, ...args], { env, encoding: 'utf8' });
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(readFileSync(report, 'utf8')) as Record<string, unknown>; } catch { parsed = null; }
  return { status: r.status, out: `${r.stdout}${r.stderr}`, report: parsed };
}

const utcAgo = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');

describe('ADR 1201 D2b — the drill judges the tier targets', () => {
  it('1. a restore over the tier budget fails; one within it passes', () => {
    // Production: budget 30 min. Each `date +%s` call advances by the step, so restore time = step.
    const over = drill(['--tier', 'production'], { step: 30 * 60 + 1 });
    expect(over.status).toBe(1);
    expect(over.out).toContain('over the production budget of 30 min');
    expect(over.out).toContain('restore-drill: FAIL');
    const within = drill(['--tier', 'production'], { step: 30 * 60 });
    expect(within.status, within.out).toBe(0);
    // The same restore time is inside the small-team budget (120 min).
    expect(drill(['--tier', 'small-team'], { step: 30 * 60 + 1 }).status).toBe(0);
    expect(drill(['--tier', 'small-team'], { step: 120 * 60 + 1 }).status).toBe(1);
  });

  it('2. --newest-backup fails a dump created more than 25 hours ago, read from the archive header', () => {
    const fresh = drill(['--tier', 'small-team', '--newest-backup'], { archiveAt: utcAgo(24) });
    expect(fresh.status, fresh.out).toBe(0);
    expect(fresh.out).toMatch(/newest backup: created .*, 24h ago, within 25h/);
    const stale = drill(['--tier', 'small-team', '--newest-backup'], { archiveAt: utcAgo(26) });
    expect(stale.status).toBe(1);
    expect(stale.out).toContain('the daily RPO is already broken');
    // RT-8 — a dump dated hours ahead is a wrong zone or clock, never a fresh backup.
    const future = drill(['--tier', 'small-team', '--newest-backup'], { archiveAt: utcAgo(-3) });
    expect(future.status, future.out).toBe(1);
    expect(future.out).toContain('in the future');
    const unreadable = drill(['--tier', 'small-team', '--newest-backup'], { archiveAt: 'sometime' });
    expect(unreadable.status).toBe(1);
    expect(unreadable.out).toContain('could not read when the dump was created');
  });

  it('3. a tier or PITR typo, production without PITR, or a flag missing its value refuses to run (exit 2), from the flag or the env var', () => {
    for (const [args, env] of [
      [['--tier', 'Production'], {}],
      [[], { OPENWOP_RECOVERY_TIER: 'prod' }],
      [['--tier', 'small-team', '--pitr', 'yes'], {}],
      // RT-9 — production with PITR off is refused, as the app and up.sh refuse it.
      [['--tier', 'production', '--pitr', 'off'], {}],
      [[], { OPENWOP_RECOVERY_TIER: 'production', OPENWOP_RECOVERY_PITR: 'false' }],
      // RT-7 — a value flag given last is a usage error, not a failed drill.
      [['--tier'], {}],
    ] as const) {
      const r = drill([...args], { env: { ...env } });
      expect(r.status, r.out).toBe(2);
      expect(r.report).toBeNull();
    }
  });

  it('4. the report records the tier, its targets and a verdict per target', () => {
    const r = drill(['--tier', 'small-team', '--pitr', 'on', '--newest-backup'], { step: 60, archiveAt: utcAgo(1) });
    expect(r.status, r.out).toBe(0);
    expect(r.report).toMatchObject({
      verdict: 'PASS', tier: 'small-team', pitr: true, targetsMet: 'partial',
      targets: { key: 'small-team+pitr', drillRestoreBudgetMinutes: 120, rtoMinutes: 240, rpoSeconds: 300, newestBackupMaxAgeHours: 25 },
    });
    const checks = r.report?.targetChecks as Array<{ target: string; verdict: string }>;
    expect(checks.map((c) => [c.target, c.verdict])).toEqual([
      ['restore-time', 'pass'], ['newest-backup-age', 'pass'], ['rpo', 'not-measured'],
    ]);
  });

  it('5. with no tier, or the evaluation tier, the drill judges no time (old behaviour)', () => {
    for (const args of [[], ['--tier', 'evaluation']]) {
      const r = drill(args, { step: 10 * 3600 });
      expect(r.status, r.out).toBe(0);
      expect(r.report).toMatchObject({ targets: null, targetChecks: [], targetsMet: null });
    }
    expect(drill([], { step: 1 }).out).toContain('tier: none given');
  });

  it('6. production never reports its PITR RPO as passed: a dump cannot measure it', () => {
    const r = drill(['--tier', 'production'], { step: 1 });
    const rpo = (r.report?.targetChecks as Array<{ target: string; verdict: string }>).find((c) => c.target === 'rpo');
    expect(rpo?.verdict).toBe('not-measured');
    expect(r.out).toContain('not measured by this drill');
  });
});

/** The wall clock of an instant in a zone, as pg_restore prints it ("YYYY-MM-DD HH:MM:SS"). */
function wallIn(tz: string, at: number): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

describe('ADR 1201 D2b — grade fixes: backup zone, --newest-backup without a tier, partial targets', () => {
  it('7. a fresh UTC dump passes on a drill machine in another zone (pg_restore runs in the backup zone)', () => {
    // FIWF-2: on a CET machine pg_restore used to print "… CET", which the age
    // parser could not read, so a fresh dump FAILED "unreadable".
    const at = Date.now() - 3600_000;
    const r = drill(['--tier', 'small-team', '--newest-backup'], {
      archiveAt: utcAgo(1),
      env: { TZ: 'Europe/Berlin', FAKE_ARCHIVE_LOCAL: `${wallIn('Europe/Berlin', at)} CET` },
    });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/newest backup: created .*, 1h ago, within 25h/);
  });

  it('8. --backup-tz reads a dump taken on a machine in that zone', () => {
    const at = Date.now() - 2 * 3600_000;
    const local = `${wallIn('Asia/Kolkata', at)} IST`;
    const r = drill(['--tier', 'small-team', '--newest-backup', '--backup-tz', 'Asia/Kolkata'], { env: { FAKE_ARCHIVE_LOCAL: local } });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/2h ago, within 25h/);
    // Read in the wrong zone, the same header is 5.5 h off: never "2h ago".
    const wrong = drill(['--tier', 'small-team', '--newest-backup'], { archiveAt: `${wallIn('Asia/Kolkata', at)} UTC` });
    expect(wrong.out).not.toMatch(/ 2h ago/);
  });

  it('9. --newest-backup without a tier with targets refuses (exit 2) instead of being ignored', () => {
    for (const args of [['--newest-backup'], ['--tier', 'evaluation', '--newest-backup']]) {
      const r = drill(args);
      expect(r.status, r.out).toBe(2);
      expect(r.out).toContain('--newest-backup needs --tier');
      expect(r.report).toBeNull();
    }
  });

  it('10. targetsMet is "all" only when every target was measured; the headline says what was not', () => {
    const partial = drill(['--tier', 'small-team'], { step: 1 });
    expect(partial.status).toBe(0);
    expect(partial.report).toMatchObject({ verdict: 'PASS', targetsMet: 'partial' });
    expect(partial.out).toContain('restore-drill: PASS (targets met: partial; not measured: newest-backup-age)');
    const all = drill(['--tier', 'small-team', '--newest-backup'], { step: 1, archiveAt: utcAgo(1) });
    expect(all.report).toMatchObject({ verdict: 'PASS', targetsMet: 'all' });
    expect(all.out).toMatch(/restore-drill: PASS\n/);
  });
});

const REPO_RECORD = (sub: string) => join(ROOT, sub);
const TABLE_MARKER = '<!-- drill-table: generated by scripts/restore-drill.sh --record; do not edit below this line -->';

describe('ADR 1218 D6 — the report is comparable, recordable and never names the database', () => {
  it('11. the report carries appVersion, postgresMajor and databaseBytes', () => {
    const r = drill(['--tier', 'small-team', '--newest-backup'], { archiveAt: utcAgo(1) });
    expect(r.status, r.out).toBe(0);
    expect(r.report).toMatchObject({ appVersion: '0.31.0', postgresMajor: 16, databaseBytes: 52428800 });
  });

  it('12. --record files the report by date and tier, and the filed copy holds no DSN, host, password or project id', () => {
    const dir = join(work, 'recorded');
    mkdirSync(dir, { recursive: true });
    const r = drill(['--tier', 'small-team', '--newest-backup', '--record', dir], { archiveAt: utcAgo(1), scratch: SECRET_SCRATCH, noReport: true });
    expect(r.status, r.out).toBe(0);
    const day = new Date().toISOString().slice(0, 10);
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files).toEqual([`${day}-small-team.json`]);
    const text = readFileSync(join(dir, files[0]!), 'utf8');
    expect(JSON.parse(text)).toMatchObject({ verdict: 'PASS', tier: 'small-team', targetsMet: 'all', databaseBytes: 52428800 });
    for (const secret of [SECRET_SCRATCH, '://', SECRET_PW, SECRET_HOST, SECRET_PROJECT, 'drill_owner', 'cloudsql']) {
      expect(text, `the recorded report contains "${secret}"`).not.toContain(secret);
    }
    // The script's log never prints the password either.
    expect(r.out).not.toContain(SECRET_PW);
    // A second drill the same day does not overwrite the first.
    expect(drill(['--tier', 'small-team', '--record', dir], { scratch: SECRET_SCRATCH, noReport: true }).status).toBe(0);
    expect(readdirSync(dir).filter((f) => f.endsWith('.json')).sort()).toEqual([`${day}-small-team-2.json`, `${day}-small-team.json`]);
    const readme = readFileSync(join(dir, 'README.md'), 'utf8');
    expect(readme).toContain(TABLE_MARKER);
    expect(readme).toContain(`[${day}-small-team.json](${day}-small-team.json)`);
    expect(readme).toMatch(/\| small-team \| PASS \| all \| \d+ \| 50\.0 MB \| 16 \| 0\.31\.0 \| 52 \|/);
    expect(readme).not.toContain(SECRET_HOST);
  });

  it('13. the shipped result directories hold only a README whose table is what --record generates', async () => {
    const { regenerateReadme } = await import('../../../scripts/lib/recovery-report.mjs');
    for (const sub of ['docs/qualification/restore-drills', 'deploy/drills']) {
      const shipped = readFileSync(REPO_RECORD(`${sub}/README.md`), 'utf8');
      const copy = join(work, `shipped-${sub.replace(/\//g, '-')}`);
      mkdirSync(copy, { recursive: true });
      // ADR 1218 D6: this project's own results are filed beside the README (the first L2 drill, 2026-12-17), so the
      // table is regenerated from the README and every filed result, as --record regenerates it.
      for (const f of readdirSync(REPO_RECORD(sub))) copyFileSync(REPO_RECORD(`${sub}/${f}`), join(copy, f));
      expect(regenerateReadme(copy), sub).toBe(shipped);
    }
    // Upstream never ships an operator's result: a sync must not conflict (ADR 1218 D6).
    expect(readdirSync(REPO_RECORD('deploy/drills'))).toEqual(['README.md']);
    expect(readdirSync(REPO_RECORD('docs/qualification/key-rotation-drills'))).toContain('README.md');
  });

  it('14. --report-to without a tier refuses (exit 2): the report must name the tier it was judged against', () => {
    const r = drill(['--report-to', 'http://127.0.0.1:9']);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('--report-to needs --tier');
  });

  it('15. --report-to posts exactly the closed-world drill body, with the token from OPENWOP_TOKEN', async () => {
    const seen: Array<{ auth: string | undefined; body: string }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => { seen.push({ auth: req.headers.authorization, body }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dump = join(work, 'newest.dump');
    writeFileSync(dump, 'fake');
    const out = await new Promise<{ status: number | null; out: string }>((resolve) => {
      const p = spawn('bash', [DRILL, '--dump', dump, '--scratch', SCRATCH, '--tier', 'small-team', '--newest-backup', '--report-to', base], {
        env: drillEnv({ archiveAt: utcAgo(1), env: { OPENWOP_TOKEN: 'tok-drill-report' } }),
      });
      let text = '';
      p.stdout.on('data', (c: Buffer) => { text += c.toString(); });
      p.stderr.on('data', (c: Buffer) => { text += c.toString(); });
      p.on('close', (status) => resolve({ status, out: text }));
    });
    await new Promise<void>((res) => server.close(() => res()));
    expect(out.status, out.out).toBe(0);
    expect(out.out).toContain('reported to Data Health');
    expect(out.out).not.toContain('tok-drill-report');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.auth).toBe('Bearer tok-drill-report');
    const body = JSON.parse(seen[0]!.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['at', 'kind', 'targetsMet', 'tier', 'verdict']);
    expect(body).toMatchObject({ kind: 'drill', tier: 'small-team', verdict: 'PASS', targetsMet: 'all' });
  });

  it('16. the record-time scan refuses a report holding a DSN, a URL or a connection detail, and passes a clean one', () => {
    // The guard behind --record (ADR 1218 D6). Case 12 shows a clean drill files a
    // clean report; this case shows the guard itself refuses, so a later change that
    // leaks a DSN into the report fails the drill rather than filing it.
    const helper = join(ROOT, 'scripts', 'lib', 'recovery-report.mjs');
    const scanFile = (text: string, needles: string[]) => {
      const f = join(work, `scan-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(f, text);
      return spawnSync('node', [helper, 'scan', f, ...needles], { encoding: 'utf8' });
    };
    const clean = JSON.stringify({ verdict: 'PASS', tier: 'small-team', targetsMet: 'all' });
    expect(scanFile(clean, [SECRET_SCRATCH, SECRET_HOST]).status).toBe(0);
    const withDsn = scanFile(JSON.stringify({ verdict: 'PASS', source: SECRET_SCRATCH }), []);
    expect(withDsn.status).toBe(1);
    expect(withDsn.stderr).not.toContain(SECRET_PW);
    expect(scanFile(JSON.stringify({ verdict: 'PASS', host: SECRET_HOST }), [SECRET_HOST]).status).toBe(1);
  });

  it('17. a refused --record leaves no filed copy, and the report on disk says FAIL, not PASS', () => {
    const dir = join(work, 'recorded-refused');
    mkdirSync(dir, { recursive: true });
    const r = drill(['--tier', 'small-team', '--newest-backup', '--record', dir], { archiveAt: utcAgo(1), env: { FAKE_APP_VERSION: 'http://leak.example/x' } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('not recorded');
    expect(readdirSync(dir).filter((f) => f.endsWith('.json'))).toEqual([]);
    expect(r.report).toMatchObject({ verdict: 'FAIL' });
  });

  it('18. event-sequence breakage the source already has is a warning; breakage the restore added fails; without --source it fails', () => {
    const SRC = 'postgres://u@127.0.0.1:5432/openwop_live';
    const same = drill(['--source', SRC], { env: { FAKE_EVENTS_BROKEN: '205', FAKE_SOURCE_EVENTS_BROKEN: '205' } });
    expect(same.status).toBe(0);
    expect(same.out).toContain('the source has the same 205: the restore preserved them');
    expect(same.report?.verdict).toBe('PASS');
    const added = drill(['--source', SRC], { env: { FAKE_EVENTS_BROKEN: '206', FAKE_SOURCE_EVENTS_BROKEN: '205' } });
    expect(added.status).toBe(1);
    expect(added.out).toContain('206 run(s) have a gap or duplicate in their event sequence (the source has 205)');
    const alone = drill([], { env: { FAKE_EVENTS_BROKEN: '205' } });
    expect(alone.status).toBe(1);
    expect(alone.out).toContain('205 run(s) have a gap or duplicate in their event sequence');
  });

  it('the drill prints the RLS marker of each session and refuses without it (ADR 1218 P8)', () => {
    const ok = drill(['--source', 'postgres://u@127.0.0.1:5432/openwop']);
    expect(ok.out).toContain('source session: app.tenant_bypass=on');
    expect(ok.out).toContain('restored session: app.tenant_bypass=on');

    const noSource = drill(['--source', 'postgres://u@127.0.0.1:5432/openwop'], { env: { FAKE_SOURCE_MARKER: '' } });
    expect(noSource.status).toBe(2);
    expect(noSource.out).toContain('refusing: the source session does not read app.tenant_bypass=on');

    const noScratch = drill([], { env: { FAKE_SCRATCH_MARKER: '' } });
    expect(noScratch.status).toBe(1);
    expect(noScratch.out).toContain('FAIL: the restored session does not read app.tenant_bypass=on');
  });
});
