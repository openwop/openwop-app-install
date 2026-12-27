/**
 * ADR 1215 D9 (P3) — the migration-integrity gate (`scripts/check-migration-integrity.mjs`,
 * run by `/cut-app-release` step 4) refuses a tree whose two schema ladders are
 * out of step: LATEST(sqlite) − LATEST(postgres) must be exactly 2. It also
 * refuses a stale `releases.next.json` (ADR 1215 D3: a cut that did not merge it),
 * and a cut whose new entry dropped an id or an action the fragment held before
 * the cut (`--before-fragment`; red when `fragmentMergeProblems` is not called).
 *
 * The gate runs for real, as a child process, on a copy of the files it reads
 * (`--root`), so the sabotage is applied to the copy and never to the tree.
 * Red when the ladder rule is removed from the gate: "SQLite step 62 alone"
 * then exits 0. The same step added to BOTH ladders passes, so the rule is the
 * offset, not "no new steps".
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const GATE = join(ROOT, 'scripts', 'check-migration-integrity.mjs');
const SQLITE = 'backend/typescript/src/storage/sqlite/schema.ts';
const POSTGRES = 'backend/typescript/src/storage/postgres/schema.ts';
const FILES = [
  'releases.json', 'releases.next.json', 'VERSION',
  'backend/typescript/package.json', 'backend/typescript/package-lock.json', 'backend/typescript/src/version.ts',
  SQLITE, POSTGRES, 'backend/typescript/src/host/appMigrations.ts',
  'frontend/react/package.json', 'frontend/react/package-lock.json',
  // ADR 1217 D6 / P8: the gate checks the latest release's Upgrading-from block.
  'CHANGELOG.md',
];

let copy: string;
beforeEach(() => {
  copy = mkdtempSync(join(tmpdir(), 'adr1215-ladder-'));
  for (const f of FILES) {
    mkdirSync(dirname(join(copy, f)), { recursive: true });
    cpSync(join(ROOT, f), join(copy, f));
  }
});
afterEach(() => rmSync(copy, { recursive: true, force: true }));

const gate = () => spawnSync('node', [GATE, '--root', copy], { encoding: 'utf8' });
/** Add the next step (a no-op) to one ladder of the copy. */
const addStep = (file: string): number => {
  const p = join(copy, file);
  const src = readFileSync(p, 'utf8');
  const open = /export const MIGRATIONS: Record<number, [^\n]*> = \{\n/.exec(src)!;
  const keys = [...src.slice(open.index, src.indexOf('applyMigrations')).matchAll(/^\s+(\d+):\s*(?:async\s*)?\(/gm)].map((m) => Number(m[1]));
  const next = Math.max(...keys) + 1;
  writeFileSync(p, src.slice(0, open.index + open[0].length) + `  ${next}: () => {},\n` + src.slice(open.index + open[0].length));
  return next;
};

describe('ADR 1215 D9 — the migration-integrity gate checks the ladders move in step', () => {
  it('passes the real tree, and says both ladders are in step', () => {
    expect(execFileSync('node', [GATE], { encoding: 'utf8' })).toMatch(/sqlite LATEST=\d+, postgres LATEST=\d+, in step/);
    const r = gate();
    expect(r.status, r.stderr).toBe(0);
  });

  it('a SQLite step added alone fails the gate, naming the offset', () => {
    const step = addStep(SQLITE);
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`schema ladders out of step: sqlite ${step} − postgres ${step - 3} = 3, must be 2`));
  });

  it('a Postgres step added alone fails it too', () => {
    addStep(POSTGRES);
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/schema ladders out of step: .* = 1, must be 2/);
  });

  it('the same change on both ladders passes', () => {
    addStep(SQLITE);
    addStep(POSTGRES);
    const r = gate();
    expect(r.status, r.stderr).toBe(0);
  });

  it('a cut that dropped a fragment id or action fails the gate (the fragment as it was before the cut)', () => {
    const rels = (JSON.parse(readFileSync(join(copy, 'releases.json'), 'utf8')) as { releases: { version: string; backfills?: string[]; operatorActions?: string[] }[] }).releases;
    const [latest, previous] = rels;
    const before = join(copy, 'releases.next.before.json');
    const write = (backfills: string[], operatorActions: string[]) =>
      writeFileSync(before, JSON.stringify({ after: previous!.version, backfills, operatorActions, requiresBackfills: [], migrationRunnerChange: null }));
    const gateFrom = () => spawnSync('node', [GATE, '--root', copy, '--before-fragment', before], { encoding: 'utf8' });

    write([...(latest!.backfills ?? [])], [...(latest!.operatorActions ?? [])]);
    const ok = gateFrom();
    expect(ok.status, ok.stderr).toBe(0);

    write([...(latest!.backfills ?? []), 'dropped-at-the-cut'], [...(latest!.operatorActions ?? []), 'one more action']);
    const r = gateFrom();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`releases.json ${latest!.version}: backfills is missing "dropped-at-the-cut"`);
    expect(r.stderr).toMatch(/operatorActions, but releases\.next\.json .* held \d+; the cut dropped some/);
  });

  it('a stale releases.next.json (written before the newest release) fails the gate', () => {
    const p = join(copy, 'releases.next.json');
    const frag = JSON.parse(readFileSync(p, 'utf8')) as { after: string };
    const latest = (JSON.parse(readFileSync(join(copy, 'releases.json'), 'utf8')) as { latest: string }).latest;
    frag.after = '0.0.1';
    writeFileSync(p, JSON.stringify(frag));
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`written after 0\\.0\\.1, but the newest release is ${latest.replace(/\./g, '\\.')}`));
  });

  // ADR 1218 D6 (REC-8): the release gate warns on an overdue or failed drill, and never fails on it.
  describe('restore-drill age (ADR 1218 D6, warn only)', () => {
    const drills = () => join(copy, 'docs/qualification/restore-drills');
    const writeDrill = (name: string, at: string, verdict: string) => {
      mkdirSync(drills(), { recursive: true });
      writeFileSync(join(drills(), name), JSON.stringify({ at, verdict }));
    };
    const gateAt = (now: string) => spawnSync('node', [GATE, '--root', copy], { encoding: 'utf8', env: { ...process.env, OPENWOP_DRILL_AGE_NOW: now } });

    it('a passing drill 100 days old is quiet; 101 days warns, and the gate still exits 0', () => {
      writeDrill('2026-01-01-small-team.json', '2026-01-01T00:00:00Z', 'PASS');
      writeDrill('2025-06-01-small-team.json', '2025-06-01T00:00:00Z', 'PASS');
      const ok = gateAt('2026-04-11T00:00:00Z');
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('newest drill 2026-01-01-small-team.json passed, 100 days old');
      expect(ok.stdout).not.toContain('WARN restore-drill');
      const late = gateAt('2026-04-12T00:00:00Z');
      expect(late.status).toBe(0);
      expect(late.stdout).toContain('WARN restore-drill: the newest drill (2026-01-01-small-team.json) is 101 days old');
    });

    it('a newest drill that failed warns, even when an older one passed', () => {
      writeDrill('a.json', '2026-01-01T00:00:00Z', 'PASS');
      writeDrill('b.json', '2026-01-02T00:00:00Z', 'FAIL');
      const r = gateAt('2026-01-10T00:00:00Z');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('WARN restore-drill: the newest drill (b.json) did not pass (verdict FAIL)');
    });

    it('no recorded drill warns', () => {
      const r = gateAt('2026-01-10T00:00:00Z');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('WARN restore-drill: no drill recorded');
    });

    it("this project's own drills are read from the real tree", () => {
      const r = spawnSync('node', [GATE], { encoding: 'utf8', env: { ...process.env, OPENWOP_DRILL_AGE_NOW: '2026-12-20T00:00:00Z' } });
      expect(r.stdout).toMatch(/restore-drill: newest drill \S+\.json passed, \d+ days old/);
    });
  });
});
