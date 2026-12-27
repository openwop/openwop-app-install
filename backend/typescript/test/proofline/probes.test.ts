/**
 * ADR 1237 P5 — the generated probes (src/proofline/probes.ts) against ONE
 * booted app, with a witness that they can fail.
 *
 * What is pinned, and what is not:
 *  - the ORG probe is pinned green: every declared org cascade/unlink reference
 *    it can seed is gone or cleared after `deleteOrg` (the adr1191
 *    seed-then-delete class, generated from the catalog);
 *  - the SUBJECT probe is pinned non-vacuous and able to fail: an eraser-declared
 *    store with no eraser behind it SURVIVES. Its survivor count is a measurement
 *    (synthetic rows; see probes.ts), reported here; its no-growth ceiling is
 *    upstream-only and lives in test/steward/proofline-probe-ceiling.test.ts
 *    (an adopter's own stores change the count, ADR 1217 D3/D4).
 *
 * Red when: the org probe leaves a real store's row behind, or misses the witness
 * store no hook covers (1); the subject probe seeds
 * nothing, erases nothing, or reports a store no eraser touches as erased (2);
 * the survivor triage drops a verdict, leaves an erasure write unattributed
 * (the fan-out stops naming erasers), or misclassifies the no-eraser witness (3).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ProbeReport } from '../../src/proofline/probes.js';
import { bootAndProbe, ORG_WITNESS, WITNESS } from './probeHarness.js';

let report: ProbeReport;
let sabotaged: ProbeReport;
let ms = 0;

beforeAll(async () => {
  const r = await bootAndProbe({ sabotage: true });
  report = r.report; sabotaged = r.sabotaged!; ms = r.ms;
}, 300_000);

describe('ADR 1237 P5 — generated probes', () => {
  it('1. org probe: every seeded org reference is gone or cleared after deleteOrg', () => {
    expect(report.org.probed).toBeGreaterThanOrEqual(5);
    // A store whose synthetic row stops passing its validator drops out of the probe;
    // that must fail here, not shrink the probe silently (review of #7763).
    expect(report.org.skipped.filter((s) => /refuses a synthetic row/.test(s.why))).toEqual([]);
    expect(report.org.survivors).toEqual([]);
    // Witness: with a store no org-delete path covers, the probe goes red (the
    // refuse-while-populated guard then blocks the whole delete, so every row stays).
    expect(sabotaged.org.survivors.map((x) => x.namespace)).toContain(ORG_WITNESS);
  });

  it('2. subject probe: real population, erasers reach rows, and a store with no eraser survives (witness)', () => {
    expect(report.subject.probed).toBeGreaterThan(200);
    expect(report.subject.outcomes.deleted + report.subject.outcomes.scrubbed).toBeGreaterThan(50);
    expect(report.subject.survivors.map((s) => s.namespace)).not.toContain(WITNESS);
    expect(sabotaged.subject.survivors.map((s) => s.namespace)).toContain(WITNESS);
    expect(report.subject.exportBefore.rowCount).toBeGreaterThan(report.subject.exportAfter.rowCount);
    process.stdout.write(`proofline probes: ${Math.round(ms)} ms; subject ${JSON.stringify(report.subject.outcomes)}; org ${JSON.stringify(report.org.outcomes)}\n`);
  });

  it('3. survivor triage: each survivor carries a verdict, and every read or write is attributed to a named eraser', () => {
    const traced = report.subject.survivors.filter((s) => s.outcome === 'survived');
    expect(traced.length).toBeGreaterThan(0);
    for (const s of traced) expect(s.trace?.verdict, s.namespace).toMatch(/^(not-reached|selector-unknown|partial-scrub|eraser-threw)$/);
    // The fan-out names each eraser before calling it (__setSubjectEraserProbe), so every
    // write made during erasure is attributed to one. (Reads may be '(none)': the subject's
    // linked keys are resolved, e.g. from analytics:identity-link, before the fan-out starts.)
    const written = traced.filter((s) => (s.trace?.writtenBy.length ?? 0) > 0);
    expect(written.length).toBeGreaterThan(0);
    for (const s of written) expect(s.trace!.writtenBy, s.namespace).not.toContain('(none)');
    // The witness store has no eraser: nothing reads it, so it is not-reached.
    const w = sabotaged.subject.survivors.find((s) => s.namespace === WITNESS);
    expect(w?.trace).toMatchObject({ read: false, written: false, verdict: 'not-reached', readBy: [], piiStillHolding: ['userId'] });
  });
});
