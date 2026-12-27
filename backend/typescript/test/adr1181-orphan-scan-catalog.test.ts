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
import { buildDataCatalog, undiscriminatedReferenceFields } from '../src/host/dataCatalog.js';
import { scanOrphans, type OrphanScanReport } from '../src/host/orphanScan.js';
import { hostExtCollectionForPrefix, hostExtCollectionProbe, registeredHostExtNamespaces } from '../src/host/hostExtPersistence.js';

/** MEASURED 2026-11-28 on the ADR 1169 catalog (607 stores, 363 references): 263 resolvable. Raise it as rowKey hints land; never lower it.
 *  CORRECTED 2026-11-28 (grade-data ORS-2/3): 260. Three of the 263 only looked
 *  resolvable: two named an object field the scan skips (`ownerSubject`) and one
 *  was a polymorphic gate id. They are declared honestly now, as polymorphic.
 *  RAISED 2026-12-25 (ADR 1181 P2): 371, measured on main with eight more rowKey hints
 *  (brand, campaign-brief, knowledge-sync, three podcasts stores, priority-matrix, strategy). */
const RESOLVABLE_FLOOR = 371;

/**
 * CAT-12 — declarations whose tenantKey the key check could not confirm,
 * measured 2026-12-25 (50 of 592). SHRINK-ONLY: never add an entry.
 *
 * `field` is not checked against the key: teardown finds a `field` store's rows
 * by the tenant they name, whatever the key looks like, so a key that embeds the
 * tenant (a per-tenant singleton keyed by the tenant id) is declared correctly.
 * Only `id-prefix` (teardown reads the `<tenant>:` prefix) and `indexed` (the
 * marker) depend on how the key or index is built.
 *  - `|id-prefix` (50): CONFIRMED BY READING 2026-12-25 (PR #7690): each
 *    writer builds the stored key as `${tenantId}:…` or `${tenantId}::…`
 *    (directly or through a tenant-led prefix helper, a tenant-led taxonomy
 *    or type id). `analytics:replay-toggle-writes` also keeps host-wide
 *    writes under a global scope. Pinned because the probe cannot see them:
 *    `idOf` returns a stored `key`/`k`/`id` field verbatim,
 *    so a synthetic row cannot show whether that key starts with the tenant.
 *    Unconfirmed, not known wrong. Confirm each with a real row and drop it.
 */
const CAT12_KNOWN: ReadonlySet<string> = new Set([
  'ads:delivery-request|id-prefix',
  'agent-toolallowlist-override|id-prefix',
  'agent:tool-boundary-run|id-prefix',
  'agent:tool-boundary|id-prefix',
  'analytics:identity-link|id-prefix',
  'analytics:replay-toggle-writes|id-prefix',
  'approval:by-tenant-status|id-prefix',
  'assistant:commitment:by-status|id-prefix',
  'assistant:commitment:by-tenant|id-prefix',
  'campaign-brief:briefversion|id-prefix',
  'campaign-connectors:delivery-state|id-prefix',
  'campaign-connectors:sync-state|id-prefix',
  'campaign-intel:pacing|id-prefix',
  'campaign-intel:prediction|id-prefix',
  'campaign-journeys:enrollment|id-prefix',
  'campaign-orchestration:ad-upload-report|id-prefix',
  'campaign-orchestration:campaignversion|id-prefix',
  'cdp:destination-sync-run|id-prefix',
  'cms:localegrant|id-prefix',
  'codeexec:budget|id-prefix',
  'commerce:order-idem|id-prefix',
  'creative-video:budget|id-prefix',
  'crm:suppression|id-prefix',
  'discovery:embedding-stale|id-prefix',
  'egress:sent|id-prefix',
  'email:sent|id-prefix',
  'entity:count|id-prefix',
  'entity:ref-idx|id-prefix',
  'entity:sysidx-build|id-prefix',
  'entity:sysidx-built|id-prefix',
  'entity:sysidx-count|id-prefix',
  'entity:sysidx-manifest|id-prefix',
  'entity:sysidx-pend|id-prefix',
  'entity:sysidx|id-prefix',
  'entity:term-idx|id-prefix',
  'eval-counter|id-prefix',
  'experiments:first-exposure|id-prefix',
  'funnels:visit|id-prefix',
  'host-event-log|id-prefix',
  'imagegen:budget|id-prefix',
  'kb:docrev|id-prefix',
  'kb:embedusage|id-prefix',
  'kb:reindex|id-prefix',
  'kb:veccache|id-prefix',
  'navigation-settings:config|id-prefix',
  'portability:import-claims|id-prefix',
  'subject-knowledge|id-prefix',
  'subject-memory:note|id-prefix',
  'webinars:sync-state|id-prefix',
  'whatsapp:delivery-failure|id-prefix',
]);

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
    // a project or a roster agent. ADR 1222 D7: `ownerSubject.kind` tells them
    // apart, so neither is unresolvable any more.
    for (const source of ['canvas', 'scheduler:job']) {
      expect(of(source, 'ownerSubject')).toEqual([]);
      const refs = of(source, 'ownerSubject.id');
      expect(refs.map((x) => x.target).sort()).toEqual(['projects:project', 'roster']);
      expect(refs.some((x) => x.status === 'unresolvable' && /polymorphic/.test(x.reason ?? ''))).toBe(false);
    }
    // ORS-3: a gate id is an approval id OR a runtime interrupt id.
    const gate = of('review:decision', 'gateId');
    expect(gate.map((x) => x.target).sort()).toEqual(['approval', 'sql:interrupts']);
    expect(gate.every((x) => x.status === 'unresolvable')).toBe(true);
  });

  it('ADR 1222 D7 (REF-9): no field is declared against several targets without a discriminator (cap 0, only goes down)', () => {
    // MEASURED before D7: 3 (comments:thread.resourceId, canvas and scheduler:job
    // ownerSubject.id). All-keep fields (review:decision.gateId) need nothing.
    const undiscriminated = buildDataCatalog().entries.filter((e) => e.declaration)
      .flatMap((e) => undiscriminatedReferenceFields(e.declaration!).map((f) => `${e.namespace}.${f}`));
    expect(undiscriminated).toEqual([]);
    // What the scan still calls polymorphic is all-keep, so it costs no delete path anything.
    const poly = report.references.filter((x) => /polymorphic/.test(x.reason ?? ''));
    expect(poly.map((x) => `${x.source}.${x.field}`)).toContain('review:decision.gateId');
    expect(poly.filter((x) => x.onDelete !== 'keep')).toEqual([]);
  });

  it('CAT-12: each declaration\'s tenantKey matches how its live collection builds keys', () => {
    // A synthetic row whose every field reads as a placeholder, except the tenant;
    // the collection's OWN idOf builds the key. Nothing is written.
    const T = 'tenant-cat12';
    const row = (): Record<string, unknown> => new Proxy({}, {
      get: (_t, k) => (typeof k !== 'string' ? undefined : k === 'tenantId' ? T : k === 'createdAt' || k === 'updatedAt' ? '2026-01-01T00:00:00.000Z' : `p-${k}`),
    });
    const live = new Set(registeredHostExtNamespaces());
    const mismatches: string[] = [];
    let checked = 0;
    for (const e of buildDataCatalog().entries) {
      const d = e.declaration;
      if (!d || d.tenantKey === 'host-global' || !live.has(e.namespace)) continue;
      const probe = hostExtCollectionProbe(e.namespace);
      if (!probe) continue;
      let id: string;
      try { id = probe.idOf(row()); } catch { continue; }
      if (typeof id !== 'string' || id.length === 0) continue;
      checked += 1;
      if (d.tenantKey === 'id-prefix' && !id.startsWith(T)) mismatches.push(`${e.namespace}|id-prefix`);
      if (d.tenantKey === 'indexed' && hostExtCollectionForPrefix(`hostext:${e.namespace}:`)?.indexed !== true) mismatches.push(`${e.namespace}|indexed`);
    }
    if (process.env.CAT12_OUT) writeFileSync(process.env.CAT12_OUT, JSON.stringify({ checked, mismatches }, null, 2));
    // MEASURED 2026-12-25 on 1d86a591c0: 592 stores checked.
    expect(checked).toBeGreaterThan(500);
    // A new store is checked the day it is declared: no mismatch outside the list.
    expect(mismatches.filter((m) => !CAT12_KNOWN.has(m))).toEqual([]);
    // SHRINK-ONLY: an entry that now matches must leave the list.
    expect([...CAT12_KNOWN].filter((m) => !mismatches.includes(m))).toEqual([]);
  });

  it('the resolvable share does not fall below the measured floor', () => {
    expect(report.totals.resolvable).toBeGreaterThanOrEqual(RESOLVABLE_FLOOR);
  });
});
