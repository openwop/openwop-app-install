import { readFileSync } from 'node:fs';
import { configDefaults, defineConfig, type ViteUserConfig as UserConfig } from 'vitest/config';
// ADR 1031 — generate the adopter-feature registry module (gitignored) at config
// load, so a bare `vitest run` (Tracegate, the gate, an editor) never compiles
// against a missing or stale one. A no-op write when nothing changed.
import { generateAdopterFeatures } from './scripts/gen-adopter-features.mjs';
import { coldTestFiles, recyclingForksPool, warmRssDir } from './test/setup/warmPool.js';
import { PrioritySequencer } from './test/setup/prioritySequencer.js';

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

type Reporters = NonNullable<NonNullable<UserConfig['test']>['reporters']>;
type ReporterEntry = Extract<Reporters, unknown[]>[number];
function extraReporters(): ReporterEntry[] {
  const out: ReporterEntry[] = ['default'];
  if (process.env.OPENWOP_TRACEGATE_RECORD) {
    out.push(['json', { outputFile: `${process.env.OPENWOP_TRACEGATE_RECORD}/${process.env.OPENWOP_TRACEGATE_RESULTS_NAME || 'results.json'}` }]);
  }
  if (process.env.OPENWOP_VITEST_VERDICTS) out.push('./test/setup/verdictReporter.ts');
  return out;
}

const base = {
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
      // ADR 1028 P3 prep — the tracegate-ci PACKAGE's recorder, for `tracegate-package.sh
      // record backend` only, as the frontend has had since P1b. Never beside the fork's: two
      // recorders would share one V8 session. Without it the package records nothing here,
      // so P3's 20 compared backend gates could never start.
      ...(process.env.TRACEGATE_RECORD && !process.env.OPENWOP_TRACEGATE_RECORD ? ['tracegate-ci/vitest-setup'] : []),
      'test/setup/isolatePackDir.ts',
      'test/setup/testServerKeepAlive.ts',
      ...(process.env.OPENWOP_CI_CLOCKSHIFT === '1' ? ['test/setup/clockShift.ts'] : []),
    ],
    // ADR 0880 — the recorder needs each file's verdict, which a setup file cannot
    // see. The JSON reporter rides beside the default one; unset, reporters are
    // exactly vitest's default. The gate's serial lane records into the SAME run
    // dir under another name (OPENWOP_TRACEGATE_RESULTS_NAME) and ci.sh merges it
    // into results.json before `tracegate.mjs report` reads it.
    // ADR 1237 P2 — OPENWOP_VITEST_VERDICTS=<file> appends each file's verdict and
    // pool (warm/cold) as JSON lines, for the gate's warm-vs-cold A/B.
    ...(process.env.OPENWOP_TRACEGATE_RECORD || process.env.OPENWOP_VITEST_VERDICTS
      ? { reporters: extraReporters() }
      : {}),
    // ADR 1252 D2 — under the gate, start the files this change touched first
    // (Tracegate's priority.txt). Order only; unset, vitest's own order.
    ...(process.env.OPENWOP_TRACEGATE_RECORD ? { sequence: { sequencer: PrioritySequencer } } : {}),
  },
} satisfies UserConfig;

// ADR 1237 P2 — the warm pool. Every test file runs in a WARM worker
// (`isolate: false`: the module graph survives from file to file, so a file
// after the worker's first starts in ~15 ms instead of ~2 s) EXCEPT the files
// that swap modules, which run cold as before. test/setup/warmPool.ts has the
// split and the recycling pool, test/setup/warmReset.ts the per-file reset, and
// test/warm-pool-cold-routing.test.ts keeps every module-swapping file cold.
// `OPENWOP_VITEST_POOL=cold` is today's behaviour exactly: one project, a fresh
// process per file. Until 2026-12-19 the gate ran its FULL backend lane that way.
//
// CORRECTED 2026-12-09 (user decision, option B): COLD IS THE DEFAULT. The first
// train with warm partial lanes went red on 65 warm-only failures in ~20 files:
// state that one file leaves in a module singleton (a KMS client, a closed DB
// handle, host-ext storage, cleared import-time registrations…) and a later file
// in the same worker inherits. Until those classes are fixed at the source, warm
// runs only where it is asked for: `OPENWOP_VITEST_POOL=warm` (the FULL lane's
// warm A/B pass, scripts/lib/proofline-ab-lane.sh, in report mode).
//
// CORRECTED 2026-12-19 (user decision, reversing B for the GATE only): #7110 fixed
// every leak a full warm sweep found, and scripts/ci.sh now forces
// OPENWOP_VITEST_POOL=warm on its backend lanes (cold only for the in-gate A/B).
// This file's default stays cold, so a local run is unchanged.
const laneDir = import.meta.dirname;
const coldPool = process.env.OPENWOP_VITEST_POOL !== 'warm';
const coldFiles = coldPool ? [] : coldTestFiles(laneDir);
const { include, ...baseTest } = base.test;

export default coldPool
  ? defineConfig(base)
  : defineConfig({
    test: {
      ...baseTest,
      projects: [
        {
          extends: true,
          test: {
            name: 'warm',
            include,
            exclude: coldFiles,
            isolate: false,
            pool: recyclingForksPool(),
            setupFiles: ['test/setup/warmReset.ts'],
            env: { OPENWOP_TRACEGATE_WARM: '1', OPENWOP_WARM_RSS_DIR: warmRssDir() },
          },
        },
        ...(coldFiles.length ? [{ extends: true as const, test: { name: 'cold', include: coldFiles, isolate: true } }] : []),
      ],
    },
  });
