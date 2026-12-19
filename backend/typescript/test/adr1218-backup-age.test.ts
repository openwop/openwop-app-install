/**
 * ADR 1218 D4 / P4 — `scripts/backup-age.sh` measures the newest backup's age
 * and its exit code is the alert.
 *
 * WHY THIS EXISTS. The app cannot see the database service's backups (ADR 1167
 * D2), so a stopped backup was visible to nobody until a restore was needed.
 * The operator schedules this script daily; exit 1 is the alert. This test runs
 * the real script against fake `pg_restore` and `gcloud` binaries on PATH, so it
 * needs no database, no Docker and no cloud account.
 *
 * Red when: a dump 26 hours old exits 0, or one 24 hours old exits 1 (1); the
 * threshold is typed into the script instead of read from the tiers file
 * (sabotage-witnessed: hard-code 26; case 2's 25.5-hour dump and the edited
 * tiers file both catch it); the newest dump is chosen by anything but its
 * archive header (3); the gcp pack reads anything but the newest SUCCESSFUL
 * backup (4); a pack it cannot read, or no backup at all, is anything but exit
 * 3 (5); bad usage is anything but exit 2 (6); the evaluation tier fails (7);
 * `--report-to` posts anything but the closed-world backup body, or leaks the
 * token (8).
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'backup-age.sh');
const TIERS = join(ROOT, 'deploy', 'recovery-tiers.json');

let work = '';
let bin = '';

function fake(name: string, body: string): void {
  const p = join(bin, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'adr1218-backup-age-'));
  bin = join(work, 'bin');
  mkdirSync(bin);
  // A fixture "dump" holds its own archive time as text; `pg_restore --list`
  // prints it back the way the real one prints the header.
  fake('pg_restore', `[ "$1" = "--list" ] || exit 1
echo ";"; echo "; Archive created at $(cat "$2")"; echo ";     dbname: openwop"`);
  fake('gcloud', `[ "$1 $2 $3" = "sql backups list" ] || exit 1
[ -n "\${FAKE_GCLOUD_FAIL:-}" ] && exit 1
printf '%s' "$FAKE_GCLOUD_JSON"`);
});

afterAll(() => { if (work) rmSync(work, { recursive: true, force: true }); });

/** The archive header's wall clock for an instant `hours` ago, in UTC. */
const headerAgo = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
const isoAgo = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();

/** A fresh directory of fixture dumps, each `name → hours ago`. */
function dumps(files: Record<string, number | string>): string {
  const dir = mkdtempSync(join(work, 'dumps-'));
  for (const [name, at] of Object.entries(files)) writeFileSync(join(dir, name), typeof at === 'number' ? headerAgo(at) : at);
  return dir;
}

const env = (extra: Record<string, string> = {}): Record<string, string> => ({ PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: process.env.HOME ?? work, ...extra });

function run(args: string[], extra: Record<string, string> = {}): { status: number | null; out: string; stdout: string } {
  const r = spawnSync('bash', [SCRIPT, ...args], { env: env(extra), encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

describe('ADR 1218 D4 — backup-age.sh: the exit code is the alert', () => {
  it('1. compose: a dump 26 hours old exits 1; one 24 hours old exits 0', () => {
    const stale = run(['--pack', 'compose', '--dir', dumps({ 'openwop-old.dump': 26 }), '--tier', 'small-team']);
    expect(stale.status, stale.out).toBe(1);
    expect(stale.out).toContain('OVER the 25h the small-team tier allows');
    const fresh = run(['--pack', 'compose', '--dir', dumps({ 'openwop-new.dump': 24 }), '--tier', 'small-team']);
    expect(fresh.status, fresh.out).toBe(0);
    expect(fresh.out).toContain('24h old: within the 25h the small-team tier allows');
  });

  it('2. the threshold is the tiers file\'s newestBackupMaxAgeHours, never a number in the script', () => {
    // 25.5 h: over the file's 25, under a hard-coded 26.
    expect(run(['--pack', 'compose', '--dir', dumps({ 'openwop-a.dump': 25.5 })]).status).toBe(1);
    // An edited tiers file moves the line: 26 h passes at 30, fails at 20.
    const tiers = JSON.parse(readFileSync(TIERS, 'utf8')) as { targets: Record<string, { newestBackupMaxAgeHours: number }> };
    for (const [hours, expected] of [[30, 0], [20, 1]] as const) {
      tiers.targets['small-team']!.newestBackupMaxAgeHours = hours;
      const file = join(work, `tiers-${hours}.json`);
      writeFileSync(file, JSON.stringify(tiers));
      const r = run(['--pack', 'compose', '--dir', dumps({ 'openwop-b.dump': 26 }), '--targets', file]);
      expect(r.status, `${hours}: ${r.out}`).toBe(expected);
      expect(r.out).toContain(`the ${hours}h the small-team tier allows`);
    }
  });

  it('3. compose picks the newest dump by its archive header, not by name or file time, and ignores half-written ones', () => {
    // The name sorts newest-last, the header says otherwise; a .partial is never read.
    const dir = dumps({ 'openwop-20990101T000000Z.dump': 30, 'openwop-20000101T000000Z.dump': 2, 'openwop-x.dump.partial': 0, 'other.dump': 0 });
    const r = run(['--pack', 'compose', '--dir', dir, '--json']);
    expect(r.status, r.out).toBe(0);
    const j = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(j).toMatchObject({ pack: 'compose', tier: 'small-team', maxAgeHours: 25, verdict: 'fresh' });
    expect(Math.abs(Date.parse(String(j.newestBackupAt)) - Date.parse(isoAgo(2)))).toBeLessThan(5_000);
    // An unreadable header is skipped, not counted as fresh.
    const bad = run(['--pack', 'compose', '--dir', dumps({ 'openwop-bad.dump': 'garbage', 'openwop-old.dump': 40 })]);
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('skipped openwop-bad.dump');
  });

  it('4. gcp reads the newest SUCCESSFUL backup from gcloud', () => {
    const list = JSON.stringify([
      { status: 'SUCCESSFUL', endTime: isoAgo(30) },
      { status: 'FAILED', endTime: isoAgo(1) },
      { status: 'SUCCESSFUL', endTime: isoAgo(3) },
    ]);
    const ok = run(['--pack', 'gcp', '--instance', 'pg', '--project', 'p'], { FAKE_GCLOUD_JSON: list });
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toContain('3h old');
    const stale = run(['--pack', 'gcp', '--instance', 'pg'], { FAKE_GCLOUD_JSON: JSON.stringify([{ status: 'SUCCESSFUL', endTime: isoAgo(26) }, { status: 'FAILED', endTime: isoAgo(1) }]) });
    expect(stale.status, stale.out).toBe(1);
  });

  it('5. it exits 3 when it cannot measure: an unread pack, no backups, a failing gcloud', () => {
    for (const pack of ['aws', 'azure', 'fly', 'render']) {
      const r = run(['--pack', pack]);
      expect(r.status, pack).toBe(3);
      expect(r.out).toContain('ADR 1218 P11');
    }
    expect(run(['--pack', 'compose', '--dir', dumps({})]).status).toBe(3);
    expect(run(['--pack', 'gcp', '--instance', 'pg'], { FAKE_GCLOUD_JSON: JSON.stringify([{ status: 'FAILED', endTime: isoAgo(1) }]) }).status).toBe(3);
    expect(run(['--pack', 'gcp', '--instance', 'pg'], { FAKE_GCLOUD_FAIL: '1', FAKE_GCLOUD_JSON: '[]' }).status).toBe(3);
  });

  it('6. bad usage exits 2', () => {
    const dir = dumps({ 'openwop-a.dump': 1 });
    for (const args of [[], ['--pack', 'nope'], ['--pack', 'compose'], ['--pack', 'compose', '--dir', dir, '--container', 'c'], ['--pack', 'gcp'], ['--pack', 'compose', '--dir', dir, '--tier', 'prod'], ['--bogus']]) {
      expect(run(args).status, args.join(' ')).toBe(2);
    }
  });

  it('7. the evaluation tier has no backup target: it reports the age and never fails', () => {
    const r = run(['--pack', 'compose', '--dir', dumps({ 'openwop-a.dump': 400 }), '--tier', 'evaluation']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('no backup-age target');
  });

  it('8. --report-to posts exactly { kind, newestBackupAt, source }, also for a stale backup, without printing the token', async () => {
    const seen: Array<{ url: string | undefined; auth: string | undefined; body: string }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => { seen.push({ url: req.url, auth: req.headers.authorization, body }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const result = await new Promise<{ status: number | null; out: string }>((resolve) => {
      const p = spawn('bash', [SCRIPT, '--pack', 'compose', '--dir', dumps({ 'openwop-a.dump': 26 }), '--report-to', base], { env: env({ OPENWOP_TOKEN: 'tok-backup-age' }) });
      let out = '';
      p.stdout.on('data', (c: Buffer) => { out += c.toString(); });
      p.stderr.on('data', (c: Buffer) => { out += c.toString(); });
      p.on('close', (status) => resolve({ status, out }));
    });
    await new Promise<void>((res) => server.close(() => res()));
    expect(result.status, result.out).toBe(1); // the measurement's exit code stands
    expect(result.out).toContain('reported to Data Health');
    expect(result.out).not.toContain('tok-backup-age');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('/host/openwop-app/data-health/recovery-observations');
    expect(seen[0]!.auth).toBe('Bearer tok-backup-age');
    const body = JSON.parse(seen[0]!.body) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['kind', 'newestBackupAt', 'source']);
    expect(body).toMatchObject({ kind: 'backup', source: 'compose' });
    expect(Math.abs(Date.parse(String(body.newestBackupAt)) - Date.parse(isoAgo(26)))).toBeLessThan(5_000);
  });

  it('9. a failed report is printed and does not change the exit code', () => {
    const r = run(['--pack', 'compose', '--dir', dumps({ 'openwop-a.dump': 1 }), '--report-to', 'http://127.0.0.1:9'], { OPENWOP_TOKEN: 't' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('report NOT SENT');
  });

  it('10. an unexpected failure is exit 3 (cannot measure), never exit 1 (stale)', () => {
    // A node that crashes on `-e` (the age calculation) but runs the helper.
    const crashBin = mkdtempSync(join(work, 'crashbin-'));
    const realNode = process.execPath;
    writeFileSync(join(crashBin, 'node'), `#!/bin/bash\nif [ "$1" = "-e" ]; then exit 7; fi\nexec "${realNode}" "$@"\n`);
    chmodSync(join(crashBin, 'node'), 0o755);
    const r = spawnSync('bash', [SCRIPT, '--pack', 'compose', '--dir', dumps({ 'openwop-a.dump': 2 })], {
      env: { ...env(), PATH: `${crashBin}:${bin}:${process.env.PATH ?? ''}` }, encoding: 'utf8',
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(3);
    expect(r.stderr).toContain('cannot measure');
  });
});
