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
import { HAS_STEWARD_LANE } from './helpers/forkAware.js';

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
    // A hand-listed steward-lane file is absent from a white-label bundle (the zip strips
    // test/steward/; KickTodo 9c546ec67), so only there may it be missing. Upstream has the
    // lane, so every entry must still name a real file.
    const stripped = (f: string): boolean => !HAS_STEWARD_LANE && f.startsWith('test/steward/');
    expect(handColdFiles(laneDir).filter((f) => !known.has(f) && !stripped(f))).toEqual([]);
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

  it('4. the gate forces its pool: WARM, and cold only for the in-gate A/B; the config default stays cold (user decision 2026-12-19, reversing B)', () => {
    // A local `npm test` is unchanged: only OPENWOP_VITEST_POOL=warm opts in.
    const cfg = readFileSync(join(laneDir, 'vitest.config.ts'), 'utf8');
    expect(cfg).toMatch(/const coldPool = process\.env\.OPENWOP_VITEST_POOL !== 'warm';/);
    expect(cfg).toMatch(/export default coldPool\s*\? defineConfig\(base\)/);
    const ci = readFileSync(join(laneDir, '../../scripts/ci.sh'), 'utf8');
    const ciCode = ci.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    // #6690 review, still true: the gate FORCES the pool in every recording lane,
    // enforce included, so a caller's exported OPENWOP_VITEST_POOL never decides it.
    const exports = [...ciCode.matchAll(/^\s*export OPENWOP_VITEST_POOL=(.*)$/gm)].map((m) => m[1]);
    expect(exports).toEqual(['"$BE_POOL"']);
    // The default is warm, and the only other value is cold (the in-gate A/B's baseline).
    const pools = [...ciCode.matchAll(/^\s*BE_POOL=(.*)$/gm)].map((m) => m[1]);
    expect(pools).toEqual(['warm', 'cold']);
    // Every BE_POOL_ENV passes the same pool the block chose, never an empty env.
    const envs = [...ciCode.matchAll(/^\s*BE_POOL_ENV=\((.*)\)$/gm)].map((m) => m[1].split(' ')[0]);
    expect(envs).toEqual(['OPENWOP_VITEST_POOL=warm', 'OPENWOP_VITEST_POOL=cold']);
    const exportAt = ciCode.search(/^export OPENWOP_VITEST_POOL=/m);
    const lanesAt = ciCode.search(/^be_vitest_lanes /m);
    expect(exportAt).toBeGreaterThan(-1);
    expect(lanesAt).toBeGreaterThan(exportAt); // set before the backend lanes (and their recheck) run
    // ...and after the block that chooses the pool: an export above it would read an unset
    // BE_POOL, and the config's cold default would silently win (#7110 review).
    const lastPoolAt = Math.max(...[...ciCode.matchAll(/^\s*BE_POOL=/gm)].map((m) => m.index ?? -1));
    expect(exportAt).toBeGreaterThan(lastPoolAt);
    const lane = readFileSync(join(laneDir, '../../scripts/lib/proofline-ab-lane.sh'), 'utf8');
    expect(lane).toMatch(/OPENWOP_VITEST_POOL=warm OPENWOP_VITEST_EXCLUDE_LIST=/);
  });
});
