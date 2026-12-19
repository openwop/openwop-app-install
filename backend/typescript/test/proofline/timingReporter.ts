/**
 * ADR 1237 E2 — per-file timing reporter for the warm-image spike.
 *
 * Writes one JSON line per test file to $PROOFLINE_TIMINGS: vitest's own
 * per-module diagnostic (prepare = worker/file start, collect = importing the
 * file and its module graph, setup = setupFiles, duration = tests + hooks) plus
 * the verdict. Used by scripts/proofline/e2-measure.sh to compare the cold
 * (isolate: true) pool with the warm (isolate: false) one on the same files.
 */
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Reporter, TestModule } from 'vitest/node';

export default class ProoflineTimingReporter implements Reporter {
  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    const out = process.env.PROOFLINE_TIMINGS;
    if (!out) return;
    for (const m of testModules) {
      const d = m.diagnostic();
      const tests = [...m.children.allTests()];
      const failed = tests.filter((t) => t.result().state === 'failed').map((t) => t.fullName);
      appendFileSync(out, `${JSON.stringify({
        file: relative(process.cwd(), m.moduleId),
        state: m.state(),
        passed: tests.filter((t) => t.result().state === 'passed').length,
        failed,
        skipped: tests.filter((t) => t.result().state === 'skipped').length,
        prepareMs: Math.round(d.prepareDuration),
        collectMs: Math.round(d.collectDuration),
        setupMs: Math.round(d.setupDuration),
        envMs: Math.round(d.environmentSetupDuration),
        durationMs: Math.round(d.duration),
        heapMb: d.heap ? Math.round(d.heap / 1e6) : null,
        errors: m.errors().map((e) => String(e.message).slice(0, 300)),
      })}\n`);
    }
  }
}
