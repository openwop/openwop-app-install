/**
 * ADR 1181 — the orphan scan over the REAL catalog of a booted app, on an empty
 * store: which declared references the scan can resolve, and which it cannot
 * and why. The counts are recorded in the ADR; this test keeps every declared
 * reference accounted for (resolvable + unresolvable + unsupported = declared),
 * and keeps an empty install free of reported orphans.
 *
 * Red when: a declared reference goes missing from the report; an empty store
 * reports an orphan or a suspect reference; the resolvable share drops below
 * the measured floor (a declaration change that made references unresolvable).
 */
import { writeFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { openStorage } from '../src/storage/index.js';
import { buildDataCatalog } from '../src/host/dataCatalog.js';
import { scanOrphans, type OrphanScanReport } from '../src/host/orphanScan.js';

/** MEASURED 2026-11-28 on the ADR 1169 catalog (607 stores, 363 references): 263 resolvable. Raise it as rowKey hints land; never lower it.
 *  CORRECTED 2026-11-28 (grade-data ORS-2/3): 260. Three of the 263 only looked
 *  resolvable: two named an object field the scan skips (`ownerSubject`) and one
 *  was a polymorphic gate id. They are declared honestly now, as polymorphic. */
const RESOLVABLE_FLOOR = 260;

let report: OrphanScanReport;
let declared = 0;

describe('ADR 1181 — the scan plan over the in-repo catalog', () => {
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    const catalog = buildDataCatalog();
    declared = catalog.entries.reduce((a, e) => a + (e.declaration?.references?.length ?? 0), 0);
    const empty = await openStorage('memory://');
    report = await scanOrphans(empty, { entries: catalog.entries });
    await empty.close();
    const reasons = new Map<string, number>();
    for (const r of report.references.filter((x) => x.reason)) {
      const k = (r.reason ?? '').replace(/"[^"]*"/g, '<ns>').replace(/\d+ targets/, 'N targets').replace(/table \S+/, 'table <t>');
      reasons.set(`${r.status}: ${k}`, (reasons.get(`${r.status}: ${k}`) ?? 0) + 1);
    }
    const byTarget = (s: string): string => s.startsWith('sql:') ? 'sql' : s === 'run' || s === 'wfreg' ? s : 'hostext';
    const resolvedBy = new Map<string, number>();
    for (const r of report.references.filter((x) => x.status !== 'unresolvable' && x.status !== 'unsupported')) resolvedBy.set(byTarget(r.target), (resolvedBy.get(byTarget(r.target)) ?? 0) + 1);
    // The ADR's numbers come from this summary (ADR1181_PLAN_OUT=<file> writes it).
    if (process.env.ADR1181_PLAN_OUT) writeFileSync(process.env.ADR1181_PLAN_OUT, JSON.stringify({ declared, totals: report.totals, resolvedBy: Object.fromEntries(resolvedBy), reasons: Object.fromEntries(reasons), needsRowKey: report.needsRowKey }, null, 2));
  }, 300_000);

  it('accounts for every declared reference', () => {
    expect(declared).toBeGreaterThan(300);
    expect(report.totals.references).toBe(declared);
    expect(report.totals.resolvable + report.totals.unresolvable + report.totals.unsupported).toBe(declared);
  });

  it('an empty install reports no orphans, no dangling ids and nothing suspect', () => {
    expect(report.totals.orphans).toBe(0);
    expect(report.totals.keptDangling).toBe(0);
    expect(report.totals.suspect).toBe(0);
    expect(report.totals.rowsRead).toBe(0);
  });

  it('declarations the scan could never resolve are fixed, not counted (grade-data ORS-1/2/3)', () => {
    const of = (source: string, field: string) => report.references.filter((x) => x.source === source && x.field === field);
    // ORS-1: workflow:ownership keys rows `${tenant}:${workflowId}`, so a bare id
    // never resolved against it. The binding points at the workflow registry.
    expect(of('hostevent:binding', 'workflowId').map((x) => x.target)).toEqual(['wfreg']);
    expect(report.references.some((x) => x.target === 'workflow:ownership')).toBe(false);
    // ORS-2: ownerSubject is a {kind, id} object (skipped by the scan); its id is
    // a project or a roster agent, so the reference is declared polymorphic.
    for (const source of ['canvas', 'scheduler:job']) {
      expect(of(source, 'ownerSubject')).toEqual([]);
      const refs = of(source, 'ownerSubject.id');
      expect(refs.map((x) => x.target).sort()).toEqual(['projects:project', 'roster']);
      expect(refs.every((x) => x.status === 'unresolvable')).toBe(true);
    }
    // ORS-3: a gate id is an approval id OR a runtime interrupt id.
    const gate = of('review:decision', 'gateId');
    expect(gate.map((x) => x.target).sort()).toEqual(['approval', 'sql:interrupts']);
    expect(gate.every((x) => x.status === 'unresolvable')).toBe(true);
  });

  it('the resolvable share does not fall below the measured floor', () => {
    expect(report.totals.resolvable).toBeGreaterThanOrEqual(RESOLVABLE_FLOOR);
  });
});
