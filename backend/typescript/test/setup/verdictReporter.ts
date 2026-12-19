/**
 * ADR 1237 P2 — appends one JSON line per test file to $OPENWOP_VITEST_VERDICTS:
 * `{ file, pool, state }`, where `pool` is the vitest project that ran it
 * (`warm`, `cold`, or `cold` for the single-project OPENWOP_VITEST_POOL=cold run).
 * scripts/lib/proofline-ab.mjs compares a cold run's lines with a warm run's on
 * the same tree; a file whose verdicts differ is a P0 (scripts/ci.sh, FULL lane).
 */
import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { Reporter, TestModule } from 'vitest/node';

export default class VerdictReporter implements Reporter {
  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    const out = process.env.OPENWOP_VITEST_VERDICTS;
    if (!out) return;
    const lines = testModules.map((m) => JSON.stringify({
      file: relative(process.cwd(), m.moduleId).split('\\').join('/'),
      pool: m.project.name || 'cold',
      state: m.state(),
    }));
    if (lines.length) appendFileSync(out, `${lines.join('\n')}\n`);
  }
}
