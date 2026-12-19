/**
 * ADR 1237 P2 — the warm-vs-cold verdict A/B (scripts/lib/proofline-ab.mjs).
 *
 * Red when: a file that passed cold and failed warm (a leak) or failed cold and
 * passed warm (the warm pool hiding a failure) is not reported (1); a skipped
 * file is compared, or a file judged cold that the warm pass never ran is NOT
 * reported, unless the lane excludes it (2); a comparison over nothing reads as
 * agreement (3); through ci.sh's lane function (scripts/lib/proofline-ab-lane.sh):
 * a cold-red, warm-green file, a crashed warm pass with no failing file the
 * comparison judges, or a file the warm pass never ran or never judged does not
 * fail it, or a cold-red pass runs more than the cold-failed files (4); ci.sh
 * stops running the A/B before its cold-red exit, stops failing the gate on it,
 * or hands the warm pass any exclude list but the cold run's own (5).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { coldFailedFiles, compareVerdicts, readExcludeList, readVerdicts, warmExitUnexplained } from '../../../scripts/lib/proofline-ab.mjs';

const SCRIPT = join(import.meta.dirname, '../../../scripts/lib/proofline-ab.mjs');
const jsonl = (rows: Array<{ file: string; state: string; pool?: string }>) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

describe('ADR 1237 P2 — warm/cold verdict A/B', () => {
  it('1. reports a warm-only red as a leak and a warm-only green as a hidden failure', () => {
    const cold = readVerdicts(jsonl([{ file: 'a', state: 'passed' }, { file: 'b', state: 'failed' }, { file: 'c', state: 'passed' }]));
    const warm = readVerdicts(jsonl([{ file: 'a', state: 'failed', pool: 'warm' }, { file: 'b', state: 'passed', pool: 'warm' }, { file: 'c', state: 'passed', pool: 'warm' }]));
    const { compared, diffs } = compareVerdicts(cold, warm);
    expect(compared).toBe(3);
    expect(diffs).toEqual([
      { file: 'a', cold: 'passed', warm: 'failed', warmPool: 'warm', kind: 'warm-leak' },
      { file: 'b', cold: 'failed', warm: 'passed', warmPool: 'warm', kind: 'warm-hides-failure' },
    ]);
  });

  it('2. skipped files are not compared; a judged cold file the warm pass never ran is a difference unless excluded', () => {
    const cold = readVerdicts(jsonl([{ file: 'a', state: 'skipped' }, { file: 'b', state: 'passed' }, { file: 'only-cold', state: 'passed' }, { file: 'serial', state: 'passed' }, { file: 'b', state: 'failed' }]));
    const warm = readVerdicts(jsonl([{ file: 'a', state: 'failed' }, { file: 'b', state: 'failed' }]));
    const exclude = readExcludeList('# the serial lane\nserial   # why\n');
    expect(compareVerdicts(cold, warm, exclude)).toEqual({ compared: 1, diffs: [{ file: 'only-cold', cold: 'passed', warm: 'missing', kind: 'warm-missing' }] });
    expect(compareVerdicts(cold, warm, new Set(['serial', 'only-cold']))).toEqual({ compared: 1, diffs: [] });
  });

  it('2b. a cold-judged file whose warm row is skipped, pending or queued is warm-missing, not agreement', () => {
    const cold = readVerdicts(jsonl([{ file: 'a', state: 'failed' }, { file: 'b', state: 'passed' }, { file: 'c', state: 'passed' }, { file: 'd', state: 'passed' }]));
    const warm = readVerdicts(jsonl([{ file: 'a', state: 'skipped' }, { file: 'b', state: 'pending' }, { file: 'c', state: 'queued' }, { file: 'd', state: 'passed' }]));
    expect(compareVerdicts(cold, warm)).toEqual({ compared: 1, diffs: [
      { file: 'a', cold: 'failed', warm: 'skipped', kind: 'warm-missing' },
      { file: 'b', cold: 'passed', warm: 'pending', kind: 'warm-missing' },
      { file: 'c', cold: 'passed', warm: 'queued', kind: 'warm-missing' },
    ] });
  });

  it('2c. a warm non-zero exit is explained only by a failed file the comparison judges', () => {
    const cold = readVerdicts(jsonl([{ file: 'y', state: 'passed' }, { file: 'sk', state: 'skipped' }, { file: 'ex', state: 'failed' }]));
    const exclude = new Set(['ex']);
    const warm = (rows: Array<{ file: string; state: string }>) => readVerdicts(jsonl(rows));
    expect(warmExitUnexplained(cold, warm([{ file: 'y', state: 'passed' }]), exclude, 0)).toBe(false);
    expect(warmExitUnexplained(cold, warm([{ file: 'y', state: 'failed' }]), exclude, 1)).toBe(false);
    // Failed rows the comparison never judges do not explain the exit.
    expect(warmExitUnexplained(cold, warm([{ file: 'y', state: 'passed' }, { file: 'unknown', state: 'failed' }]), exclude, 1)).toBe(true);
    expect(warmExitUnexplained(cold, warm([{ file: 'y', state: 'passed' }, { file: 'sk', state: 'failed' }]), exclude, 1)).toBe(true);
    expect(warmExitUnexplained(cold, warm([{ file: 'y', state: 'passed' }, { file: 'ex', state: 'failed' }]), exclude, 1)).toBe(true);
    expect(coldFailedFiles(readVerdicts(jsonl([{ file: 'b', state: 'failed' }, { file: 'a', state: 'failed' }, { file: 'p', state: 'passed' }, { file: 'ex', state: 'failed' }])), exclude)).toEqual(['a', 'b']);
  });

  it('3. the CLI fails on a difference and on an empty comparison, and logs the difference', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proofline-ab-'));
    const run = (cold: string, warm: string, extra: string[] = []): number => {
      writeFileSync(join(dir, 'c'), cold); writeFileSync(join(dir, 'w'), warm);
      try { execFileSync(process.execPath, [SCRIPT, '--cold', join(dir, 'c'), '--warm', join(dir, 'w'), ...extra], { stdio: 'pipe', env: { ...process.env, OPENWOP_PROOFLINE_AB: 'on' } }); return 0; } catch (e) { return (e as { status: number }).status; }
    };
    expect(run(jsonl([{ file: 'a', state: 'passed' }]), jsonl([{ file: 'a', state: 'passed' }]))).toBe(0);
    expect(run(jsonl([{ file: 'a', state: 'passed' }]), jsonl([{ file: 'a', state: 'failed' }]), ['--log', join(dir, 'ab.tsv'), '--head', 'abc'])).toBe(1);
    expect(readFileSync(join(dir, 'ab.tsv'), 'utf8')).toMatch(/\tabc\ta\tpassed\tfailed\twarm-leak\n$/);
    expect(run('', '')).toBe(1);
  });

  // 4 and 5 drive the lane function ci.sh sources, with a stub in place of the
  // warm `npm run test` (OPENWOP_PROOFLINE_AB_WARM_CMD), so the exit-code and
  // crash handling under test are the gate's own.
  const LANE_LIB = join(import.meta.dirname, '../../../scripts/lib/proofline-ab-lane.sh');
  const lane = (cold: string, stub: string, exclude = '', only?: string, mode = 'on'): { rc: number; out: string; args: string; tsv: string; env: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'proofline-lane-'));
    writeFileSync(join(dir, 'cold.jsonl'), cold);
    writeFileSync(join(dir, 'exclude.txt'), exclude);
    writeFileSync(join(dir, 'stub.sh'), `printf '%s\\n' "$@" > "${dir}/args"\nprintf '%s' "\${OPENWOP_VITEST_POOL:-}" > "${dir}/pool"\n${stub}`);
    if (only !== undefined) writeFileSync(join(dir, 'only.txt'), only);
    const script = `. "${LANE_LIB}"; proofline_ab_lane "${dir}" "${dir}" "${dir}/exclude.txt" "${dir}/ab.tsv" testhead${only !== undefined ? ` "${dir}/only.txt"` : ''}`;
    const read = (f: string, dflt: string): string => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return dflt; } };
    const env: NodeJS.ProcessEnv = { ...process.env, OPENWOP_PROOFLINE_AB_WARM_CMD: `bash ${dir}/stub.sh` };
    if (mode === '<unset>') delete env.OPENWOP_PROOFLINE_AB; else env.OPENWOP_PROOFLINE_AB = mode;
    try {
      const out = execFileSync('bash', ['-c', script], { encoding: 'utf8', stdio: 'pipe', env });
      return { rc: 0, out, args: read('args', '<not run>'), tsv: read('ab.tsv', ''), env: read('pool', '<not run>') };
    } catch (e) { const x = e as { status: number; stdout: string }; return { rc: x.status, out: x.stdout, args: read('args', '<not run>'), tsv: read('ab.tsv', ''), env: read('pool', '<not run>') }; }
  };
  const writes = (rows: Array<{ file: string; state: string }>, exit = 0) => `printf '%s' '${jsonl(rows)}' > "$OPENWOP_VITEST_VERDICTS"\nexit ${exit}\n`;

  it('4. the lane fails on a cold-red/warm-green file, a crashed warm pass, and a file the warm pass never ran', () => {
    const hidden = lane(jsonl([{ file: 'x', state: 'failed' }, { file: 'y', state: 'passed' }]), writes([{ file: 'x', state: 'passed' }, { file: 'y', state: 'passed' }]));
    expect(hidden.rc).not.toBe(0);
    expect(hidden.out).toMatch(/warm-hides-failure: x/);
    const crashed = lane(jsonl([{ file: 'y', state: 'passed' }]), writes([{ file: 'y', state: 'passed' }], 1));
    expect(crashed.rc).not.toBe(0);
    expect(crashed.out).toMatch(/exited 1 with no failing file/);
    const missing = lane(jsonl([{ file: 'y', state: 'passed' }, { file: 'z', state: 'passed' }]), writes([{ file: 'y', state: 'passed' }]));
    expect(missing.rc).not.toBe(0);
    expect(missing.out).toMatch(/warm-missing: z/);
    // Baselines: agreement passes, an excluded file is exempt, and a warm red
    // that cold shares (a red lane) is not a crash.
    expect(lane(jsonl([{ file: 'y', state: 'passed' }, { file: 's', state: 'passed' }]), writes([{ file: 'y', state: 'passed' }]), 's\n').rc).toBe(0);
    expect(lane(jsonl([{ file: 'y', state: 'failed' }]), writes([{ file: 'y', state: 'failed' }], 1)).rc).toBe(0);
    // A warm failure in a file the cold run never judged does not hide a crash.
    const stray = lane(jsonl([{ file: 'y', state: 'passed' }]), writes([{ file: 'y', state: 'passed' }, { file: 'stray', state: 'failed' }], 1));
    expect(stray.rc).not.toBe(0);
    expect(stray.out).toMatch(/exited 1 with no failing file the comparison judges/);
    // A warm row that is not a verdict (skipped) is warm-missing.
    const unjudged = lane(jsonl([{ file: 'y', state: 'passed' }, { file: 'z', state: 'failed' }]), writes([{ file: 'y', state: 'passed' }, { file: 'z', state: 'skipped' }]));
    expect(unjudged.rc).not.toBe(0);
    expect(unjudged.out).toMatch(/warm-missing: z — cold failed, warm skipped/);
    // Cold red: the warm pass gets exactly the listed (cold-failed) files and
    // compares only those; the other cold files are not warm-missing.
    const scoped = lane(jsonl([{ file: 'y', state: 'passed' }, { file: 'z', state: 'failed' }]), writes([{ file: 'z', state: 'failed' }], 1), '', 'z\n');
    expect(scoped.args).toBe('z\n');
    expect(scoped.rc).toBe(0);
    const scopedHidden = lane(jsonl([{ file: 'y', state: 'passed' }, { file: 'z', state: 'failed' }]), writes([{ file: 'z', state: 'passed' }]), '', 'z\n');
    expect(scopedHidden.rc).not.toBe(0);
    expect(scopedHidden.out).toMatch(/warm-hides-failure: z/);
    const none = lane(jsonl([{ file: 'y', state: 'passed' }]), writes([], 1), '', '');
    expect(none.rc).toBe(0);
    expect(none.args).toBe('<not run>');
    expect(none.out).toMatch(/no cold-failed file/);
  });

  it('4b. REPORT is the default (user decision B, 2026-12-09): a warm-only red, a crash and a missing verdict are logged as P0, and never fail', () => {
    const leak = lane(jsonl([{ file: 'y', state: 'passed' }, { file: 'v', state: 'passed' }]), writes([{ file: 'y', state: 'passed' }, { file: 'v', state: 'failed' }], 1), '', undefined, '<unset>');
    expect(leak.rc).toBe(0);
    expect(leak.out).toMatch(/report mode/);
    expect(leak.out).toMatch(/P0 proofline A\/B: 1 of 2 file\(s\) differ/);
    expect(leak.tsv).toMatch(/\ttesthead\tv\tpassed\tfailed\twarm-leak\n$/); // still logged to ab-diffs.tsv
    expect(leak.env).toBe('warm'); // the warm pass opts into the pool; cold is the default elsewhere
    const crashed = lane(jsonl([{ file: 'y', state: 'passed' }]), writes([{ file: 'y', state: 'passed' }], 1), '', undefined, '<unset>');
    expect(crashed.rc).toBe(0);
    expect(crashed.out).toMatch(/exited 1 with no failing file/);
    const hidden = lane(jsonl([{ file: 'x', state: 'failed' }]), writes([{ file: 'x', state: 'passed' }]), '', undefined, 'report');
    expect(hidden.rc).toBe(0);
    expect(hidden.out).toMatch(/warm-hides-failure: x/);
    // Baseline: the same leak under =on fails.
    expect(lane(jsonl([{ file: 'y', state: 'passed' }, { file: 'v', state: 'passed' }]), writes([{ file: 'y', state: 'passed' }, { file: 'v', state: 'failed' }], 1), '', undefined, 'on').rc).not.toBe(0);
  });

  it('5. ci.sh\'s own call site runs the A/B on a cold red (exiting with the cold result) and fails the gate on an A/B red', () => {
    // The real lines, extracted from ci.sh (from `be_rc=0` to the A/B exit), run
    // with the lanes stubbed: the stub A/B says whether it ran.
    const ci = readFileSync(join(import.meta.dirname, '../../../scripts/ci.sh'), 'utf8');
    const from = ci.indexOf('\nbe_rc=0\n');
    const to = ci.indexOf('\n', ci.indexOf('[ "$ab_lane_rc" -eq 0 ] ||', from));
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const callSite = ci.slice(from, to);
    expect(callSite).toMatch(/proofline_ab_full_lane/);
    const stubs = 'set -u\nbe_vitest_lanes() { return "$COLD_RC"; }\ntg_end() { :; }\ntg_recheck_reds() { :; }\ntg_red_packet() { :; }\n'
      + 'proofline_ab_full_lane() { echo AB-RAN; return "$AB_RC"; }\nOPENWOP_PAYLOAD_AUDIT_DIR=x\n';
    const run = (coldRc: number, abRc: number, mode = 'on'): { rc: number; out: string } => {
      const env: NodeJS.ProcessEnv = { ...process.env, COLD_RC: String(coldRc), AB_RC: String(abRc) };
      if (mode === '<unset>') delete env.OPENWOP_PROOFLINE_AB; else env.OPENWOP_PROOFLINE_AB = mode;
      try {
        const out = execFileSync('bash', ['-c', `${stubs}${callSite}\necho REACHED-END`], { encoding: 'utf8', stdio: 'pipe', env });
        return { rc: 0, out };
      } catch (e) { const x = e as { status: number; stdout: string }; return { rc: x.status, out: x.stdout }; }
    };
    const coldRed = run(3, 0);
    expect(coldRed.out).toMatch(/AB-RAN/); // the A/B runs when the cold lane is red
    expect(coldRed.rc).toBe(3); // and the gate exits with the cold result
    expect(run(3, 1).rc).toBe(3);
    const abRed = run(0, 1);
    expect(abRed.rc).not.toBe(0); // an A/B red fails a cold-green gate
    expect(abRed.out).not.toMatch(/REACHED-END/);
    const green = run(0, 0);
    expect(green.rc).toBe(0);
    expect(green.out).toMatch(/AB-RAN[\s\S]*REACHED-END/);
    // REPORT is the default (user decision B, 2026-12-09): an A/B that fails for
    // ANY reason, its own errors included, never fails a cold-green gate.
    for (const mode of ['<unset>', 'report']) {
      const reported = run(0, 1, mode);
      expect(reported.rc).toBe(0);
      expect(reported.out).toMatch(/report mode, the gate is not failed[\s\S]*REACHED-END/);
    }
    expect(run(3, 1, '<unset>').rc).toBe(3); // a cold red still fails, with the cold result
  });

  it('5b. ci.sh\'s proofline_ab_full_lane hands the lane the cold run\'s own exclude list, and on a cold red only the cold-failed files', () => {
    // The real wrapper, extracted from ci.sh, with the lane function stubbed to
    // record what it was given.
    const ci = readFileSync(join(import.meta.dirname, '../../../scripts/ci.sh'), 'utf8');
    const from = ci.indexOf('\nproofline_ab_full_lane() {');
    const to = ci.indexOf('\n}\n', from) + 3;
    expect(from).toBeGreaterThan(0);
    const wrapper = ci.slice(from, to);
    // The copy the wrapper relies on: be_vitest_lanes saves its exclude list.
    expect(ci).toMatch(/cp "\$BE_EXCLUDE_FILE" "\$PROOFLINE_AB_DIR\/exclude\.txt"/);
    const root = join(import.meta.dirname, '../../..');
    const run = (coldRc: number, withExclude = true) => {
      const dir = mkdtempSync(join(tmpdir(), 'proofline-wrap-'));
      writeFileSync(join(dir, 'cold.jsonl'), jsonl([{ file: 'p', state: 'passed' }, { file: 'f', state: 'failed' }, { file: 'q', state: 'failed' }]));
      if (withExclude) writeFileSync(join(dir, 'exclude.txt'), 'q\nserial\n');
      const stubs = `set -u\nROOT="${root}"\nCI_HEAD_AT_START=h\nPROOFLINE_AB_DIR="${dir}"\nPROOFLINE_AB_MJS="${SCRIPT}"\nstep() { :; }\n`
        + `proofline_ab_lane() { echo "EXCL=$3"; echo "ONLY=\${6:-<none>}"; [ -z "\${6:-}" ] || echo "ONLYFILES=$(tr '\\n' ' ' < "$6")"; return 0; }\n`;
      let rc = 0; let out = '';
      try { out = execFileSync('bash', ['-c', `${stubs}${wrapper}\nproofline_ab_full_lane ${coldRc}`], { encoding: 'utf8', stdio: 'pipe' }); } catch (e) { const x = e as { status: number; stdout: string }; rc = x.status; out = x.stdout; }
      return { rc, out, dir };
    };
    const green = run(0);
    expect(green.rc).toBe(0);
    expect(green.out).toContain(`EXCL=${green.dir}/exclude.txt`);
    expect(green.out).toContain('ONLY=<none>');
    const red = run(3);
    expect(red.out).toContain(`EXCL=${red.dir}/exclude.txt`);
    expect(red.out).toContain('ONLYFILES=f '); // q is excluded, p passed
    const lost = run(0, false);
    expect(lost.rc).not.toBe(0); // no exclude list from the cold run: never guess one
    expect(lost.out).toMatch(/left no exclude list/);
  });
});
