/**
 * ADR 1237 P2 — every test file that swaps modules runs in the COLD project.
 *
 * The backend lane runs most files in warm workers (`isolate: false`, one module
 * graph per worker). A `vi.mock` / `vi.doMock` / `vi.resetModules` /
 * `vi.importActual` file cannot share that graph: when the module it replaces was
 * already evaluated by an earlier file, the mock never takes effect and the file
 * tests the REAL module while believing it tests the mock (ADR 1237 E2:
 * adr0910-operator-sweep and adr1203-typed-table-parity both failed that way).
 *
 * Red when: a module-swapping file lands in the warm project (1); the scan stops
 * recognising one of the swapping APIs (2); the config stops wiring the scan into
 * the projects, or the warm project stops being isolate:false / the cold one
 * isolate:true (3).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MODULE_SWAP, coldTestFiles, handColdFiles, listTestFiles } from './setup/warmPool.js';

const laneDir = join(import.meta.dirname, '..');

describe('ADR 1237 P2 — warm/cold routing', () => {
  it('1. every module-swapping test file is in the cold set, and the hand list names real files', () => {
    const all = listTestFiles(laneDir);
    expect(all.length).toBeGreaterThan(1000); // a floor: an empty scan cannot pass
    const cold = new Set(coldTestFiles(laneDir));
    const swapping = all.filter((f) => MODULE_SWAP.test(readFileSync(join(laneDir, f), 'utf8')));
    expect(swapping.length).toBeGreaterThan(100);
    expect(swapping.filter((f) => !cold.has(f))).toEqual([]);
    const known = new Set(all);
    expect(handColdFiles(laneDir).filter((f) => !known.has(f))).toEqual([]);
  });

  it('2. the scan recognises every module-swapping API, and not a bare mention', () => {
    // Built from parts, so this file does not itself match the scan and stays warm.
    const swapApis = ['mock', 'doMock', 'unmock', 'doUnmock', 'resetModules', 'importActual', 'importMock'];
    for (const call of swapApis.map((api) => `await vi.${api} ('x')`).concat(swapApis.map((api) => `vi.${api}("x")`))) {
      expect(MODULE_SWAP.test(call), call).toBe(true);
    }
    for (const benign of ['vi.fn()', 'vi.spyOn(a, "b")', 'vi.hoisted(() => 1)', 'vi.mocked(f)', 'const mock = 1']) {
      expect(MODULE_SWAP.test(benign), benign).toBe(false);
    }
  });

  it('3. vitest.config.ts runs the cold set cold and everything else warm', () => {
    const cfg = readFileSync(join(laneDir, 'vitest.config.ts'), 'utf8');
    // The config is read as text: importing it here would start a second pool.
    expect(cfg).toMatch(/const coldFiles = coldPool \? \[\] : coldTestFiles\(laneDir\);/);
    expect(cfg).toMatch(/name: 'warm',[\s\S]*?exclude: coldFiles,[\s\S]*?isolate: false,[\s\S]*?pool: recyclingForksPool\(\),[\s\S]*?setupFiles: \['test\/setup\/warmReset\.ts'\]/);
    expect(cfg).toMatch(/name: 'cold', include: coldFiles, isolate: true/);
  });

  it('4. COLD is the default; warm runs only when OPENWOP_VITEST_POOL=warm asks (user decision B, 2026-12-09)', () => {
    // Every gate lane (partial or FULL) runs vitest without OPENWOP_VITEST_POOL=warm,
    // so a warm leak cannot reach a gate verdict; only the A/B's warm pass opts in.
    const cfg = readFileSync(join(laneDir, 'vitest.config.ts'), 'utf8');
    expect(cfg).toMatch(/const coldPool = process\.env\.OPENWOP_VITEST_POOL !== 'warm';/);
    expect(cfg).toMatch(/export default coldPool\s*\? defineConfig\(base\)/);
    const ci = readFileSync(join(laneDir, '../../scripts/ci.sh'), 'utf8');
    const ciCode = ci.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(ciCode).not.toMatch(/OPENWOP_VITEST_POOL=warm/);
    // #6690 review: cold is FORCED in every recording lane, enforce included, not
    // merely left as the config default (an exported =warm from the caller would win).
    expect(ciCode).toMatch(/^export OPENWOP_VITEST_POOL=cold$/m);
    expect(ciCode).toMatch(/^BE_POOL_ENV=\(OPENWOP_VITEST_POOL=cold\)$/m);
    expect(ciCode).not.toMatch(/^BE_POOL_ENV=\(\)$/m);
    const exportAt = ciCode.search(/^export OPENWOP_VITEST_POOL=cold$/m);
    const lanesAt = ciCode.search(/^be_vitest_lanes /m);
    expect(exportAt).toBeGreaterThan(-1);
    expect(lanesAt).toBeGreaterThan(exportAt); // set before the backend lanes (and their recheck) run
    // Every BE_POOL_ENV assignment keeps cold first.
    for (const m of ciCode.matchAll(/^\s*BE_POOL_ENV=\((.*)\)$/gm)) expect(m[1]).toMatch(/^OPENWOP_VITEST_POOL=cold\b/);
    const lane = readFileSync(join(laneDir, '../../scripts/lib/proofline-ab-lane.sh'), 'utf8');
    expect(lane).toMatch(/OPENWOP_VITEST_POOL=warm OPENWOP_VITEST_EXCLUDE_LIST=/);
  });
});
