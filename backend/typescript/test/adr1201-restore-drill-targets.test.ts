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
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DRILL = join(ROOT, 'scripts', 'restore-drill.sh');
const SCRATCH = 'postgres://u@127.0.0.1:5432/openwop_restore_drill';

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
  *__schema_version*) echo 52 ;;
  *"count(*) FROM pg_tables"*) echo 2 ;;
  *"FROM events"*) echo 0 ;;
  *) : ;;
esac`);
});

afterAll(() => { if (work) rmSync(work, { recursive: true, force: true }); });

interface DrillResult { status: number | null; out: string; report: Record<string, unknown> | null }

function drill(args: string[], opts: { step?: number; archiveAt?: string; env?: Record<string, string> } = {}): DrillResult {
  const dump = join(work, 'newest.dump');
  writeFileSync(dump, 'fake');
  const report = join(work, `report-${Math.random().toString(36).slice(2)}.json`);
  const dateFile = join(work, `date-${Math.random().toString(36).slice(2)}`);
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FAKE_DATE_FILE: dateFile,
    FAKE_DATE_STEP: String(opts.step ?? 1),
    FAKE_ARCHIVE_AT: opts.archiveAt ?? new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC'),
    HOME: process.env.HOME ?? work,
    ...(opts.env ?? {}),
  };
  const r = spawnSync('bash', [DRILL, '--dump', dump, '--scratch', SCRATCH, '--report', report, ...args], { env, encoding: 'utf8' });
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
    const unreadable = drill(['--tier', 'small-team', '--newest-backup'], { archiveAt: 'sometime' });
    expect(unreadable.status).toBe(1);
    expect(unreadable.out).toContain('could not read when the dump was created');
  });

  it('3. a tier or PITR typo refuses to run (exit 2), from the flag or the env var', () => {
    for (const [args, env] of [
      [['--tier', 'Production'], {}],
      [[], { OPENWOP_RECOVERY_TIER: 'prod' }],
      [['--tier', 'small-team', '--pitr', 'yes'], {}],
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
