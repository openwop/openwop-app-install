/**
 * ADR 1218 D8 / P7 — the deploy-pack qualification record and its runner.
 *
 *  1. packs.md is what scripts/qualification-table.mjs generates from packs.json.
 *  2. One row per pack and tier: six packs, two tiers.
 *  3. A `passed` step names an evidence file that exists, says PASS, and matches
 *     its row; a `not-run` step says why.
 *  4. The Compose runner refuses before starting anything: below the memory
 *     floor, when its project already has containers, or with a project name
 *     its teardown could confuse with another stack.
 *  5. The runner never prunes and never stops or removes containers by name:
 *     every compose call is scoped to its own project.
 *
 * Sabotage witness (docs/qualification/sabotage/adr1218-qualification-table.patch):
 * mark the Compose install step `passed` with an evidence file that does not
 * exist → case 3 red.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PACKS = join(ROOT, 'docs/qualification/packs.json');
const RUNNER = join(ROOT, 'scripts/qualify-compose.sh');

interface Step { status: 'passed' | 'failed' | 'not-run'; reason: string | null; release: string | null; date: string | null; evidence: string | null }
interface Row { pack: string; tier: string; steps: Record<'install' | 'upgrade' | 'drill', Step> }
const doc = JSON.parse(readFileSync(PACKS, 'utf8')) as { rows: Row[] };

describe('ADR 1218 D8 — docs/qualification/packs.json', () => {
  it('1. packs.md is generated from packs.json', () => {
    const r = spawnSync('node', [join(ROOT, 'scripts/qualification-table.mjs'), '--check'], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  });

  it('2. one row per pack and tier', () => {
    const keys = doc.rows.map((r) => `${r.pack}/${r.tier}`).sort();
    const want = ['compose', 'gcp', 'aws', 'azure', 'fly', 'render'].flatMap((p) => [`${p}/small-team`, `${p}/production`]).sort();
    expect(keys).toEqual(want);
  });

  it('3. a passed step has its evidence; a not-run step says why', () => {
    const problems: string[] = [];
    for (const row of doc.rows) {
      for (const [name, s] of Object.entries(row.steps)) {
        const at = `${row.pack}/${row.tier}/${name}`;
        if (!['passed', 'failed', 'not-run'].includes(s.status)) problems.push(`${at}: status ${String(s.status)}`);
        if (s.status === 'not-run' && !(typeof s.reason === 'string' && s.reason.trim().length > 0)) problems.push(`${at}: not-run without a reason`);
        if (s.status === 'passed' || s.status === 'failed') {
          if (!s.release || !s.date) problems.push(`${at}: ${s.status} without a release and date`);
        }
        if (s.status === 'passed') {
          const file = s.evidence ? join(ROOT, s.evidence) : '';
          if (!s.evidence || !existsSync(file)) { problems.push(`${at}: passed, but its evidence file ${String(s.evidence)} does not exist`); continue; }
          const ev = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
          if (ev.verdict !== 'PASS') problems.push(`${at}: evidence verdict ${String(ev.verdict)}`);
          if (ev.pack !== row.pack || ev.tier !== row.tier || ev.step !== name) problems.push(`${at}: evidence is for ${String(ev.pack)}/${String(ev.tier)}/${String(ev.step)}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe('ADR 1218 P7 — scripts/qualify-compose.sh', () => {
  let work = '';
  let bin = '';
  let log = '';

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'qualify-compose-'));
    bin = join(work, 'bin');
    execFileSync('mkdir', ['-p', bin]);
    log = join(work, 'docker.log');
    // A fake Docker engine: answers the runner's preflight and logs every call.
    const docker = join(bin, 'docker');
    writeFileSync(docker, `#!/usr/bin/env bash
echo "$*" >> "${log}"
case "$*" in
  "compose version --short") echo "\${FAKE_COMPOSE_VERSION:-2.29.1}" ;;
  "compose version") echo "Docker Compose version v\${FAKE_COMPOSE_VERSION:-2.29.1}" ;;
  "info --format {{.MemTotal}}") echo "\${FAKE_MEM_TOTAL:-4294967296}" ;;
  "info") echo ok ;;
  "stats --no-stream --format {{.MemUsage}}") printf '%b' "\${FAKE_STATS:-}" ;;
  compose\\ -p\\ *\\ ps\\ -a\\ -q) echo "\${FAKE_PS:-}" ;;
  *) echo "unexpected docker call: $*" >&2; exit 9 ;;
esac
`);
    chmodSync(docker, 0o755);
  });
  afterAll(() => { if (work) rmSync(work, { recursive: true, force: true }); });

  const run = (args: string[], env: Record<string, string> = {}) => {
    writeFileSync(log, '');
    const r = spawnSync('bash', [RUNNER, '--steps', 'install', '--web-port', '18481', '--db-port', '15481', ...args], {
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: process.env.HOME ?? work, ...env }, encoding: 'utf8',
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(log, 'utf8') };
  };

  it('4a. refuses below the free-memory floor and starts nothing', () => {
    // 4 GiB engine with two containers using 1.5 GiB and 900 MiB: about 1.6 GB free.
    const r = run([], { FAKE_STATS: '1.5GiB / 3.8GiB\\n900MiB / 3.8GiB\\n' });
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/refusing: the Docker engine has about 16\d\d MB free, below the 2048 MB floor/);
    expect(r.calls).not.toMatch(/\bup\b|\bdown\b|\bstop\b|\brm\b|\bprune\b/);
  });

  it('4b. refuses when its project already has containers', () => {
    const r = run([], { FAKE_PS: 'abc123' });
    expect(r.status).toBe(2);
    expect(r.out).toContain("project 'openwop-qual' already has containers");
    expect(r.calls).not.toMatch(/\bup\b|\bdown\b/);
  });

  it('4c. refuses a project name outside its own prefix, and an old Compose', () => {
    expect(run(['--project', 'openwop-app']).out).toContain("--project must start with 'openwop-qual'");
    const old = run([], { FAKE_COMPOSE_VERSION: '2.20.0' });
    expect(old.status).toBe(2);
    expect(old.out).toContain('2.24 or newer is required');
  });

  it('5. never prunes, and every compose call is scoped to its project', () => {
    const text = readFileSync(RUNNER, 'utf8');
    const code = text.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
    expect(code).not.toMatch(/\bprune\b/);
    expect(code).not.toMatch(/docker\s+(stop|rm|kill|container|volume|network)\b/);
    const composeCalls = code.match(/docker compose [^\n]*/g) ?? [];
    expect(composeCalls.length).toBeGreaterThan(0);
    for (const call of composeCalls) {
      if (/^docker compose version/.test(call)) continue;
      expect(call, call).toContain('-p "$PROJECT"');
    }
  });
});
