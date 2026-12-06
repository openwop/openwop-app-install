/**
 * ADR 1200 (SEC-6) — the opt-in real-Postgres lane exists, is wired into the
 * gate behind its opt-in, drives every `*-postgres-live` file, and never turns a
 * missing or unreachable database into a pass.
 *
 * The lane itself needs a real Postgres, so this file checks what can be checked
 * without one: the gate's wiring (text, comment lines removed, the same rule as
 * `steward/ci-gate-coverage`), the npm entry, that every live file is drivable by
 * `OPENWOP_PG_TEST_DSN`, and the lane's two refusals as BEHAVIOUR (it is run).
 *
 * Sabotage witnesses (2026-11-30): deleting the `pg-live-lane.sh` line from the
 * ci.sh block → "the gate runs the lane" red; changing the lane's probe failure
 * to `exit 0` → "an unreachable database is a refusal" red; removing the
 * `"$pending" -gt 0` clause → "a skipped test fails the file" red; echoing
 * `$SCRATCH` in the keep-db line or passing `$OPENWOP_PG_TEST_DSN` to the
 * helper → "never prints the DSN" red; deleting the INT trap → "an interrupt
 * or TERM" red.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const BE = join(ROOT, 'backend', 'typescript');
const LANE = join(ROOT, 'scripts', 'pg-live-lane.sh');
const execText = (text: string): string => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

describe('ADR 1200 SEC-6 — the real-Postgres lane', () => {
  it('the gate runs the lane, only under OPENWOP_CI_PG_LIVE=1', () => {
    const ci = execText(readFileSync(join(ROOT, 'scripts', 'ci.sh'), 'utf8'));
    const open = ci.indexOf('if [ "${OPENWOP_CI_PG_LIVE:-0}" = "1" ]; then');
    expect(open, 'ci.sh must have the OPENWOP_CI_PG_LIVE block').toBeGreaterThan(-1);
    const block = ci.slice(open, ci.indexOf('\nfi', open));
    expect(block).toContain('scripts/pg-live-lane.sh');
    // Opt-in means the lane is not run anywhere else in the gate.
    expect(ci.split('pg-live-lane.sh').length - 1).toBe(1);
  });

  it('npm run ci:pg-live runs the lane', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['ci:pg-live']).toBe('bash scripts/pg-live-lane.sh');
    expect(pkg.scripts.ci).not.toContain('PG_LIVE');
  });

  it('every *-postgres-live file is driven by OPENWOP_PG_TEST_DSN, and the lane lists all of them', () => {
    const files = readdirSync(join(BE, 'test')).filter((f) => f.endsWith('-postgres-live.test.ts')).sort();
    expect(files.length).toBeGreaterThanOrEqual(25);
    const notDrivable = files.filter((f) => !readFileSync(join(BE, 'test', f), 'utf8').includes('OPENWOP_PG_TEST_DSN'));
    expect(notDrivable).toEqual([]);
    const listed = spawnSync('bash', [LANE, '--list'], { encoding: 'utf8' });
    expect(listed.status).toBe(0);
    expect(listed.stdout.trim().split('\n')).toEqual(files.map((f) => `test/${f}`));
  });

  it('no DSN is a refusal (exit 2), never a pass', () => {
    const env = { ...process.env };
    delete env.OPENWOP_PG_TEST_DSN;
    const r = spawnSync('bash', [LANE], { encoding: 'utf8', env });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('OPENWOP_PG_TEST_DSN is not set');
  });

  it('an unreachable database is a refusal (exit 2), never a pass', () => {
    // Port 1 has no server.
    const r = spawnSync('bash', [LANE, 'test/adr1170-usage-bucket-postgres-live.test.ts'], {
      encoding: 'utf8',
      env: { ...process.env, OPENWOP_PG_TEST_DSN: 'postgres://postgres@127.0.0.1:1/openwop_lane_probe' },
      timeout: 60_000,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('cannot reach Postgres');
  }, 70_000);

  it('never prints the DSN, and hands it to its helper in the environment, not argv', () => {
    const lane = execText(readFileSync(LANE, 'utf8'));
    const lines = lane.split('\n');
    // `$SCRATCH` is the scratch DSN; `$SCRATCH_DB` is only its name.
    const dsnVar = /\$\{?(?:SCRATCH(?![_A-Za-z0-9])|OPENWOP_PG_TEST_DSN\b|PG_LIVE_DSN\b)/;
    expect(lines.filter((l) => /\becho\b/.test(l) && dsnVar.test(l))).toEqual([]);
    expect(lines.filter((l) => /node "\$PGHELP"/.test(l) && dsnVar.test(l))).toEqual([]);
    expect(lane).toContain('export PG_LIVE_DSN="$OPENWOP_PG_TEST_DSN"');
    // The name comes from the helper, not from cutting up the DSN.
    expect(lane).not.toMatch(/\$\{SCRATCH##/);
    // Behaviour: a refusal does not echo the DSN either.
    const r = spawnSync('bash', [LANE, 'test/adr1170-usage-bucket-postgres-live.test.ts'], {
      encoding: 'utf8',
      env: { ...process.env, OPENWOP_PG_TEST_DSN: 'postgres://postgres:s3cret-marker@127.0.0.1:1/openwop_lane_probe' },
      timeout: 60_000,
    });
    expect(r.status).toBe(2);
    expect(`${r.stdout}${r.stderr}`).not.toContain('s3cret-marker');
  }, 70_000);

  it('an interrupt or TERM still drops the current scratch database', () => {
    const lane = execText(readFileSync(LANE, 'utf8'));
    expect(lane).toContain("trap 'exit 130' INT");
    expect(lane).toContain("trap 'exit 143' TERM");
    expect(lane).toContain('trap cleanup EXIT');
    const cleanup = lane.slice(lane.indexOf('cleanup() {'), lane.indexOf('\n}', lane.indexOf('cleanup() {')));
    expect(cleanup).toContain('node "$PGHELP" drop "$CURRENT_DB"');
    expect(cleanup).toContain('OPENWOP_PG_LIVE_KEEP_DB');
    // The drop runs before the helper it needs is removed.
    expect(cleanup.indexOf('drop "$CURRENT_DB"')).toBeLessThan(cleanup.indexOf('rm -f "$PGHELP"'));
    // The helper refuses to drop anything that is not a lane scratch database.
    expect(readFileSync(LANE, 'utf8')).toContain('not a lane scratch database');
  });

  it('a skipped test fails the file (the verdict reads skips, not the exit code)', () => {
    const lane = execText(readFileSync(LANE, 'utf8'));
    // The verdict line: zero passed, any pending (skipped) or todo fails.
    expect(lane).toMatch(/"\$passed" -eq 0 \] \|\| \[ "\$pending" -gt 0 \] \|\| \[ "\$todo" -gt 0 \]/);
    expect(lane).toContain('--reporter=json');
  });
});
