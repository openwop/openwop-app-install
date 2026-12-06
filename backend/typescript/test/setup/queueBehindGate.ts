/**
 * ADR 0863 D8 — a FULL backend suite started outside a gate waits for a gate
 * that is already running in another worktree of this clone.
 *
 * Gates (`npm run ci`) already queue behind a running vitest. The other
 * direction was open: a bare `vitest run` started mid-gate took the cores the
 * gate's own vitest was using, and the gate's reds stopped being evidence
 * (MEASURED 2026-10-09: a peer suite starting mid-gate took load from ~3 to
 * ~35; a train then went red on a timeout).
 *
 * This waits on the gate's CLAIM only (`preflight-suite.sh --wait-claim`),
 * never on other processes, and never takes the claim. So two waiting suites
 * cannot deadlock on each other. Skipped for:
 *   - a targeted run (file filters or `-t`), which is small, and which the
 *     sessions iterating on a test need to stay instant;
 *   - watch mode;
 *   - the gate's own vitest (`OPENWOP_CI_PREFLIGHT_DONE=1` comes from ci.sh, and
 *     a claim from this worktree never blocks anyway);
 *   - `OPENWOP_VITEST_NO_WAIT=1`, `CI`, or a checkout without the script (the
 *     white-label zip).
 * The wait is capped by `OPENWOP_CI_WAIT_MAX_MIN` (default 90), the same cap
 * the gate uses. At the cap the suite starts anyway; it never fails a run.
 *
 * ADR 1166 D2: the same full run then takes the machine-wide heavy slot
 * (`scripts/heavy.sh`) for its whole duration and releases it at teardown, so a
 * bare full suite no longer runs beside a gate from ANOTHER repo either
 * (MEASURED 2026-12-01..02: 21 of 63 gates ran contended, mostly on suites run
 * outside the slot). Skipped, on top of the cases above, under
 * `OPENWOP_HEAVY_SLOT=off`, inside a holder (`OPENWOP_HEAVY_HELD`), or without
 * the script. A slot wait that gives up starts the suite anyway.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';

const SCRIPT = fileURLToPath(new URL('../../../../scripts/preflight-suite.sh', import.meta.url));
const HEAVY = fileURLToPath(new URL('../../../../scripts/heavy.sh', import.meta.url));

/** Exported for the unit test: why a waiting full run does not take the heavy slot, or null. */
export function heavySkipReason(env: NodeJS.ProcessEnv, scriptExists: boolean): string | null {
  if (env.OPENWOP_HEAVY_SLOT === 'off') return 'OPENWOP_HEAVY_SLOT=off';
  if (env.OPENWOP_HEAVY_HELD) return 'already inside the heavy slot';
  if (!scriptExists) return 'no scripts/heavy.sh';
  return null;
}

/**
 * Queue for the heavy slot and hold it until the returned release runs. The
 * holder's command touches a marker and then lives while the marker exists and
 * this process is alive, so a crashed vitest still frees the slot within ~2 s.
 */
async function takeHeavySlot(capS: number): Promise<() => Promise<void>> {
  const marker = join(tmpdir(), `openwop-vitest-heavy-${process.pid}-${Date.now()}`);
  const holder: ChildProcess = spawn(
    'bash',
    [HEAVY, '--max-wait', String(capS), 'vitest:full-backend', '--', 'bash', '-c',
      'touch "$1"; while [ -e "$1" ] && kill -0 "$2" 2>/dev/null; do sleep 2; done', '_', marker, String(process.pid)],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  let exited = false;
  const done = new Promise<void>((resolve) => holder.on('exit', () => { exited = true; resolve(); }));
  while (!exited && !existsSync(marker)) await new Promise((r) => setTimeout(r, 1000));
  if (exited) process.stderr.write('queueBehindGate (ADR 1166 D2): did not get the heavy slot; starting anyway.\n');
  return async () => {
    rmSync(marker, { force: true });
    await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]);
  };
}

/** Exported for the unit test: why this run does not wait, or null if it does. */
export function skipReason(opts: {
  env: NodeJS.ProcessEnv;
  filenamePattern: readonly string[] | undefined;
  /** False when this vitest no longer has the internal `filenamePattern` field. */
  filenamePatternKnown?: boolean;
  testNamePattern: unknown;
  watch: boolean;
  scriptExists: boolean;
}): string | null {
  if (opts.env.OPENWOP_VITEST_NO_WAIT === '1') return 'OPENWOP_VITEST_NO_WAIT=1';
  if (opts.env.OPENWOP_CI_PREFLIGHT_DONE === '1') return 'inside a gate';
  if (opts.env.CI) return 'CI';
  if (opts.watch) return 'watch mode';
  if (opts.filenamePatternKnown === false) return 'this vitest has no filenamePattern field (cannot tell a targeted run)';
  if ((opts.filenamePattern?.length ?? 0) > 0) return 'targeted run (file filter)';
  if (opts.testNamePattern) return 'targeted run (-t)';
  if (!opts.scriptExists) return 'no scripts/preflight-suite.sh';
  return null;
}

export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  const v = project.vitest;
  const skip = skipReason({
    env: process.env,
    // Internal to vitest 4 (a declared class field, set from the CLI's file
    // filters before global setup runs; not in its public types). If an upgrade
    // drops it, this run cannot tell targeted from full, so it does not wait and
    // says so. test/queue-behind-gate.test.ts goes red on that upgrade.
    filenamePattern: (v as unknown as { filenamePattern?: string[] }).filenamePattern,
    filenamePatternKnown: 'filenamePattern' in v,
    testNamePattern: v.config.testNamePattern,
    watch: Boolean(v.config.watch),
    scriptExists: existsSync(SCRIPT),
  });
  if (skip) {
    if (skip.startsWith('this vitest')) process.stderr.write(`queueBehindGate (ADR 0863 D8): not waiting for a running gate: ${skip}.\n`);
    return;
  }
  const capS = Math.max(1, Math.round(Number(process.env.OPENWOP_CI_WAIT_MAX_MIN ?? '90') * 60));
  spawnSync('bash', [SCRIPT, `--wait-claim=${capS}`], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (heavySkipReason(process.env, existsSync(HEAVY))) return;
  return takeHeavySlot(capS);
}
