import { readFileSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';
// ADR 1031 — generate the adopter-feature registry module (gitignored) at config
// load, so a bare `vitest run` (Tracegate, the gate, an editor) never compiles
// against a missing or stale one. A no-op write when nothing changed.
import { generateAdopterFeatures } from './scripts/gen-adopter-features.mjs';

generateAdopterFeatures();

// The gate's serial load-sensitive lane (scripts/lib/load-sensitive-tests.txt):
// scripts/ci.sh sets OPENWOP_VITEST_EXCLUDE_LIST on its PARALLEL backend run only,
// then runs the listed files in their own one-worker vitest. Unset (every other
// run, targeted ones included), nothing is excluded. An unreadable list throws:
// a gate that asked for the exclusion must not silently run without it.
const serialLaneExclude = process.env.OPENWOP_VITEST_EXCLUDE_LIST
  ? readFileSync(process.env.OPENWOP_VITEST_EXCLUDE_LIST, 'utf8')
      .split('\n')
      .map((l) => l.replace(/#.*/, '').trim())
      .filter(Boolean)
  : [];

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    // ADR 0498 addendum — `*.external.test.ts` witnesses run ONLY against an explicitly
    // supplied, hash-pinned external pack overlay (OPENWOP_CORE_AI_SCALAR_OVERLAY +
    // _SHA256; see test/support/coreAiScalarOverlay.ts). Without one they are not part of
    // the ordinary suite, so they never red a gate that has no overlay to test.
    exclude: [...configDefaults.exclude, ...(process.env.OPENWOP_CORE_AI_SCALAR_OVERLAY ? [] : ['test/**/*.external.test.ts']), ...serialLaneExclude],
    testTimeout: 15_000,
    // 540 test files boot the whole app (`createApp`) in a `beforeAll`, and that
    // boot alone costs ~10s — exactly vitest's DEFAULT hookTimeout. None of them
    // override it, so every one was a scheduling hiccup away from a red
    // "Hook timed out in 10000ms" (which then cascades into a confusing
    // `afterAll` TypeError when the server ref was never assigned). Give hooks
    // the same headroom the tests get, so a timeout means genuinely stuck rather
    // than merely unlucky.
    hookTimeout: 30_000,
    // Per-worker isolated ~/.openwop-packs so parallel workers don't race
    // symlink churn in the shared dir (fixes the intermittent setup-timeout
    // flake). See test/setup/isolatePackDir.ts.
    // The clock-shift lane is OPT-IN (OPENWOP_CI_CLOCKSHIFT=1). See
    // test/setup/clockShift.ts — it advances the wall clock so a date bomb fires
    // in CI instead of on a random Tuesday, pointing at an innocent diff.
    // testServerKeepAlive.ts lifts every test server's keep-alive: a synchronous
    // stretch past Node's 5s default made the next pooled request ECONNRESET.
    // ADR 0863 D8 — a full suite outside a gate waits for a running gate's
    // claim first. Targeted runs never wait. See test/setup/queueBehindGate.ts.
    globalSetup: ['test/setup/queueBehindGate.ts'],
    // ADR 0880 — the Tracegate recorder rides along ONLY when a run asks for it
    // (OPENWOP_TRACEGATE_RECORD=<dir>). Unset, nothing is loaded and nothing changes.
    setupFiles: [
      // ADR 0880 — FIRST, so modules the other setup files load are mapped too.
      ...(process.env.OPENWOP_TRACEGATE_RECORD ? ['test/setup/tracegateRecorder.ts'] : []),
      'test/setup/isolatePackDir.ts',
      'test/setup/testServerKeepAlive.ts',
      ...(process.env.OPENWOP_CI_CLOCKSHIFT === '1' ? ['test/setup/clockShift.ts'] : []),
    ],
    // ADR 0880 — the recorder needs each file's verdict, which a setup file cannot
    // see. The JSON reporter rides beside the default one; unset, reporters are
    // exactly vitest's default. The gate's serial lane records into the SAME run
    // dir under another name (OPENWOP_TRACEGATE_RESULTS_NAME) and ci.sh merges it
    // into results.json before `tracegate.mjs report` reads it.
    ...(process.env.OPENWOP_TRACEGATE_RECORD
      ? { reporters: ['default', ['json', { outputFile: `${process.env.OPENWOP_TRACEGATE_RECORD}/${process.env.OPENWOP_TRACEGATE_RESULTS_NAME || 'results.json'}` }]] }
      : {}),
  },
});
