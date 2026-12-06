/**
 * DGATE-3 — run the deploy-gate harness inside the lane people actually run.
 *
 * WHY THIS EXISTS. `scripts/test-deploy-gates.sh` is the ONLY executable
 * coverage of `preflight-deploy.sh` / `deploy.sh` / `verify-deploy.sh`, and
 * `scripts/ci.sh` runs it BEFORE the vitest lanes. On 2026-08-10 (#3106) a new
 * preflight gate landed without the fixture line its pass-expecting cases
 * needed; three of them flipped and `npm run ci` aborted for EVERY session in
 * the repo until #3108.
 *
 * The tooling was not missing — `npm run ci` would have caught it. The author
 * ran the backend vitest suite (1440 files, 10442 tests, green) and reported
 * THAT as "the gate". So the fix is not another gate in the lane that was
 * skipped; it is putting this coverage in the lane that was actually run. A
 * tripwire that only fires when you run the thing you already skipped is worth
 * nothing.
 *
 * WHY NOT A STATIC PARITY CHECK. The obvious alternative — assert the count of
 * `# ── Gate N:` headers in `preflight-deploy.sh` matches the harness — keys on
 * COMMENTS, and would pass the moment someone writes the header whether or not
 * they add a fixture: it asserts the easy thing, not the thing that broke. The
 * label-parity variant is measurably worse: `preflight` emits
 * `BACKWARD|FETCH|STALE|UNKNOWN|WAIVED` labels the harness never mentions
 * literally (it asserts EXIT CODES), so such a gate would go red today against
 * five fully-covered gates. A gate whose first act is false positives teaches
 * people to disable it.
 *
 * WHY THIS IS SAFE UNDER THE VITEST POOL — by construction, not by luck:
 *   - the harness binds an EPHEMERAL port and writes the assigned value to a
 *     file, so ~10 concurrent workers cannot collide on it;
 *   - its git repos are throwaway trees under `mktemp`, independent of this
 *     checkout's branch state;
 *   - shelling out from a backend test is established precedent —
 *     `test/source-hygiene.test.ts:25` is ungated, runs every CI pass, and
 *     execs `git` from the repo root. The only novel part here is that the
 *     binary is `bash`.
 *
 * CORRECTED 2026-12-03: the "~2.5s" below is stale. The harness grew to 328
 * cases and measured ~60 s quiet, 227 s at background QoS; see the watchdog in the
 * test body. The double run in the gate (ci.sh + this file) is now the larger cost.
 *
 * KNOWN COST, accepted: `npm run ci` now runs the harness twice (once at
 * `ci.sh:155`, once here) for ~2.5s. The lanes have different audiences — the
 * merge gate vs. the person iterating on backend tests, who is exactly the
 * person who broke it. Deliberately NOT deduped behind an env flag: a
 * conditional skip is how this test would quietly stop running.
 *
 * TST-CVB-5. Red when any harness case fails (e.g. preflight Gate 8 stops exiting
 * 1 on a held cut lock) or the harness runs fewer cases than the floor below
 * (e.g. its summary line reports 0 passed).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const harness = join(repoRoot, 'scripts/test-deploy-gates.sh');
/** The hang detector: the longest a LIVE harness goes without printing is one case
 *  (the slowest, the no-gcloud PATH farm, measured 20 s at background QoS before it
 *  was cut to one `ln` per directory). */
const HARNESS_SILENCE_MS = 90_000;
/** Outer bound only; the silence watchdog above is what catches a hang. */
const HARNESS_OUTER_MS = 900_000;

describe('deploy gates — the shell harness runs inside the backend suite (DGATE-3)', () => {
  it('the harness exists where ci.sh and this test both expect it', () => {
    // If someone moves or renames it, fail HERE with a clear message rather than
    // letting `bash` produce a bare 127 below.
    expect(existsSync(harness), `${harness} is missing — ci.sh:155 runs it too`).toBe(true);
  });

  it(
    'every deploy-gate case passes',
    async () => {
      // A SILENCE watchdog, not a wall-clock deadline (CI flake workstream D,
      // 2026-12-03). The harness prints one line per case, so a live run is never
      // quiet for long; a hung one is. The old guard was `execFileSync(…, {timeout:
      // 240_000})`: MEASURED, the harness takes ~60 s on a quiet machine and 227 s at
      // background QoS, and in the gate it runs beside the whole backend suite (and
      // beside ci.sh's own copy of it), so the 240 s cap was crossed in 16 red packets
      // that week with every case passing when the file re-ran alone. The deadline
      // measured the machine. Now: fail when the harness prints nothing for
      // HARNESS_SILENCE_MS; otherwise wait for it to finish. The vitest budget below
      // is only the outer bound.
      const { code, signal, stdout, stderr, silent } = await new Promise<{
        code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; silent: boolean;
      }>((resolve, reject) => {
        // Its own process group, so a hang kill takes the harness's children too: a
        // killed bash alone leaves e.g. a `sleep` holding the pipes open, and `close`
        // would then wait for it (sabotage-measured: 310 s instead of 90 s).
        const child = spawn('bash', [harness], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
        let out = '';
        let err = '';
        let silent = false;
        const watchdog = setTimeout(() => {
          silent = true;
          try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        }, HARNESS_SILENCE_MS);
        child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; watchdog.refresh(); });
        child.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; watchdog.refresh(); });
        child.once('error', (e) => { clearTimeout(watchdog); reject(e); });
        child.once('close', (c, sig) => { clearTimeout(watchdog); resolve({ code: c, signal: sig, stdout: out, stderr: err, silent }); });
      });
      if (code !== 0) {
        // Surface the harness's own output. A wrapped "exit 1" with no stdout is
        // undebuggable, and the harness already names each failing case.
        throw new Error(
          `scripts/test-deploy-gates.sh FAILED` +
            (silent ? ` (no output for ${HARNESS_SILENCE_MS} ms: the harness HUNG, killed)` : ` (exit ${code}, signal ${signal})`) +
            `.\nAdding a preflight gate usually needs a matching fixture line in the harness ` +
            `(Gate 4 needed \`stamp_head\`).\n\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
        );
      }

      // Exit 0 alone is not enough: a harness that silently ran ZERO cases would
      // also exit 0. Pin the summary line so an empty run cannot read as a pass —
      // the same vacuity this whole gate exists to prevent.
      expect(stdout).toMatch(/deploy-gates: \d+ passed, 0 failed/);
      const passed = Number(/deploy-gates: (\d+) passed/.exec(stdout)?.[1] ?? 0);
      // Liveness floor: MEASURED 306 passed on 2026-10-29 (this test, run through
      // vlock); the floor is that count minus one. A harness change that
      // legitimately removes cases edits this floor in the same change.
      expect(passed).toBeGreaterThanOrEqual(305);
    },
    HARNESS_OUTER_MS,
  );
});
