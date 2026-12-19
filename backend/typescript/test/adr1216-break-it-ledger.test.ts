/**
 * ADR 1216 D4 (QUA-2) — the break-it ledger holds together.
 *
 * `docs/qualification/ratchets.json` lists every ratchet the Data A+ plan
 * introduced or relies on, each with a sabotage patch under
 * `docs/qualification/sabotage/`. `scripts/break-it.mjs` applies one patch at a
 * time, runs the ratchet's test file, and appends a row to
 * `docs/qualification/break-it-ledger.json`. This file checks the three agree:
 *
 *  1. every row names a test file and a patch that exist, and no guard names
 *     test code (`TEST_PATH`: a test, a fixture or a baseline). What each patch
 *     actually touches is read by git, so it lives in the steward lane
 *     (`steward/adr1216-sabotage-paths`): the white-label zip has no `.git`, and
 *     an adopter who edits a patched file must not get a red first `npm test`;
 *  2. every row has a `red` ledger run for its CURRENT patch (the hash matches),
 *     or says why not in `open`: `pending-run` (not yet run, ADR 1216 P2) or a
 *     finding (`green-under-sabotage …`, `red-off-case …`) whose latest run
 *     shows exactly that. A row cannot carry `open` once it has a red run;
 *  3. every ledger run names an inventory row, and the runner's verdict counts a
 *     run as `red` only when the NAMED case failed, never when the file merely
 *     failed to load.
 *
 * Shipped with the bundle (docs/ and scripts/ are), so it reads nothing under
 * docs/steward/. Its steward twin, `steward/adr1216-ratchet-inventory`, checks
 * the inventory is complete against the keyword scans.
 *
 * Sabotage witnesses: deleting one row's patch file → case 1 red; dropping the
 * `open` field from a row with no red run → case 2 red; making `verdict` return
 * `red` for any failing file → case 3 red.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { verdict, controlGreen, TEST_PATH } from '../../../scripts/break-it.mjs';

const ROOT = join(__dirname, '..', '..', '..');
const Q = join(ROOT, 'docs', 'qualification');

interface Row {
  id: string; test: string; case: string; adr: string; planTask: string | null;
  lane: string; guards: string[]; sabotage: string; why: string; open?: string;
}
interface Run { ratchet: string; patchSha256: string; outcome: string; commit: string; runner: string; case: string; failingCases: string[] }

const inv = JSON.parse(readFileSync(join(Q, 'ratchets.json'), 'utf8')) as { ratchets: Row[] };
const ledger = JSON.parse(readFileSync(join(Q, 'break-it-ledger.json'), 'utf8')) as { runs: Run[] };
const sha = (p: string): string => createHash('sha256').update(readFileSync(join(ROOT, p))).digest('hex');

describe('ADR 1216 D4 — the break-it ledger', () => {
  it('every inventory row names a test and a patch that exist, and no guard names test code', () => {
    expect(inv.ratchets.length).toBeGreaterThan(0);
    const ids = new Set<string>();
    for (const r of inv.ratchets) {
      expect(ids.has(r.id), `duplicate id ${r.id}`).toBe(false);
      ids.add(r.id);
      expect(['gate', 'pg-live', 'frontend'], `${r.id}: lane`).toContain(r.lane);
      expect(r.case, `${r.id}: case`).toBeTruthy();
      expect(existsSync(join(ROOT, r.test)), `${r.id}: test file ${r.test}`).toBe(true);
      expect(r.sabotage, `${r.id}: patch path`).toBe(`docs/qualification/sabotage/${r.id}.patch`);
      expect(existsSync(join(ROOT, r.sabotage)), `${r.id}: patch ${r.sabotage}`).toBe(true);
      for (const g of r.guards) expect(TEST_PATH.test(g), `${r.id}: a guard names test code ${g}`).toBe(false);
    }
  });

  it('every row has a red run for its current patch, or says in `open` why not', () => {
    const problems: string[] = [];
    for (const r of inv.ratchets) {
      const runs = ledger.runs.filter((x) => x.ratchet === r.id);
      const current = runs.filter((x) => x.patchSha256 === sha(r.sabotage));
      const red = current.some((x) => x.outcome === 'red');
      if (red && r.open) problems.push(`${r.id}: has a red run but still says open: ${r.open}`);
      if (red) continue;
      if (!r.open) { problems.push(`${r.id}: no red run for its current patch and no \`open\` reason`); continue; }
      if (r.open === 'pending-run') continue;
      const kind = r.open.split(' ')[0];
      const latest = current[current.length - 1];
      if (!['green-under-sabotage', 'red-off-case', 'control-red'].includes(kind)) problems.push(`${r.id}: unknown open kind ${kind}`);
      else if (!latest || latest.outcome !== kind) problems.push(`${r.id}: open says ${kind} but the latest run is ${latest?.outcome ?? 'missing'}`);
    }
    expect(problems).toEqual([]);
  });

  it('every ledger run names an inventory row, and only a failure of the NAMED case is red', () => {
    const ids = new Set(inv.ratchets.map((r) => r.id));
    for (const run of ledger.runs) {
      expect(ids.has(run.ratchet), `ledger run for unknown ratchet ${run.ratchet}`).toBe(true);
      expect(run.commit, `${run.ratchet}: commit`).toMatch(/^[0-9a-f]{40}$/);
      expect(run.runner, `${run.ratchet}: runner`).toBeTruthy();
      if (run.outcome === 'red') expect(run.failingCases, `${run.ratchet}: red without its case`).toContain(run.case);
    }
    const green = { report: true, exit: 0, passed: 3, failed: 0, skipped: 0, loadError: false, failingCases: [] };
    expect(controlGreen(green)).toBe(true);
    expect(controlGreen({ ...green, passed: 0 })).toBe(false);
    expect(verdict(green, { ...green, exit: 1, failed: 1, failingCases: ['the ceiling holds'] }, 'the ceiling holds')).toBe('red');
    expect(verdict(green, { ...green, exit: 1, failed: 1, failingCases: ['another case'] }, 'the ceiling holds')).toBe('red-off-case');
    expect(verdict(green, { ...green, exit: 1, loadError: true }, 'the ceiling holds')).toBe('red-off-case');
    expect(verdict(green, green, 'the ceiling holds')).toBe('green-under-sabotage');
    expect(verdict({ ...green, exit: 1, failed: 1 }, green, 'x')).toBe('control-red');
    expect(verdict(green, null, 'x')).toBe('patch-stale');
  });
});
