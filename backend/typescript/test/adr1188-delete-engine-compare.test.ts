/**
 * ADR 1188 — the catalog delete engine, COMPARE MODE.
 *
 * WHY THIS EXISTS. Deletes are carried out by a dozen hand-kept bespoke
 * cascades. The engine reads the catalog's declared inbound references and,
 * after a bespoke delete has finished, reports every reference that still
 * points at the deleted id. It must find what a bespoke cascade forgot, stay
 * quiet when the cascade was complete, tell `refuse` and `keep` apart from a
 * miss, stay bounded, and never delete anything.
 *
 * Red when: a forgotten child is not reported, or is reported against the wrong
 * reference (1); a complete cascade shows a diff (2); a dangling `unlink` is not
 * reported (3); a delete that went through a `refuse` reference is not reported
 * (4); a `keep` reference counts as a diff (4); a polymorphic field counts as a
 * diff (5); another tenant's row counts (6); a live target is compared (7); the
 * row or read bound is ignored (8); the compare step deletes or changes a data
 * row (9); the summary row stops folding diffs, or carries an id (10); a seam
 * stops calling `afterEntityDeleted` with its catalog namespace (11).
 *
 * Review HIGH-1/HIGH-2 (2026-11-29): a reference read only in part, or with
 * matches whose tenant is unknown, and nothing found counts as `clean` (12); the
 * database read is not LIMITed, or `truncated` is not the database's word (13);
 * the per-row budget is ignored (14); the REF-2b bar passes without enough
 * complete compares, or across an incomplete one, or on an old summary row (15).
 * The `wfreg`, `access-orgs` and `chat:conversation` seams are covered in (11b)/(11c).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planReference } from '../src/host/orphanScan.js';
import { registerReferenceTargetResolver, __unregisterReferenceTargetResolver } from '../src/host/referenceTargetResolvers.js';
import { _resetChainRegistryForTest, loadWorkflowChainPacks } from '../src/host/workflowChainPackLoader.js';
import { registerChainBackedWorkflow, _resetChainBackedWorkflowsForTest } from '../src/host/chainBackedWorkflows.js';
import { resolveTxScope } from '../src/storage/tenantTxContext.js';
import { runUnderContract } from '../src/storage/eventEraAdapter.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { CollectionDeclaration, ReferenceDeclaration } from '../src/host/dataCatalog.js';
import { ORPHAN_SCAN_REPORT_KEY, referenceTrustKey, scanOrphans, mergeVerified, type CatalogEntryLike } from '../src/host/orphanScan.js';
import {
  compareDelete, buildReverseIndex, recordDeleteCompare, readDeleteEngineSummary, daysWithoutDiff,
  DELETE_ENGINE_SUMMARY_KEY, deleteEngineCompareEnabled, runDeleteCompare, __drainDeleteEngineCompares,
  REF2B_MIN_COMPLETE_COMPARES, pendingDeleteEngineSkips, __resetPendingDeleteEngineSkips, flushHeldDeleteEngineSkips, __holdDeleteEngineSkip, drainDeleteEngineForShutdown, drainDeleteEngineWithin, type DeleteCompareResult,
} from '../src/host/deleteEngine.js';
import { afterEntityDeleted, setEntityDeletedListener } from '../src/host/entityDeleted.js';
import { declareCollection } from '../src/host/dataCatalog.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { fireCrmRecordDeleted, __resetCrmRecordLifecycleHooks } from '../src/host/crmRecordLifecycle.js';
import { fireProductDeleted } from '../src/features/commerce/productLifecycleSeam.js';
import { fireRosterMemberDeleted } from '../src/host/rosterLifecycle.js';
import { fireConnectionRevoked } from '../src/host/connectionLifecycle.js';
import { fireCampaignDeleted } from '../src/host/campaignLifecycle.js';
import { buildDataHealthReport } from '../src/features/data-health/service.js';
import { deleteRegisteredWorkflow, registerWorkflow, registerWorkflowDurable, __resetWorkflowRegistryForTests } from '../src/host/workflowsRegistry.js';
import { _setDurableStorageForTesting } from '../src/host/durable/durableKv.js';
import { createOrg, deleteOrg } from '../src/host/accessControlService.js';
import { deleteConversationCompletely } from '../src/host/conversationCascade.js';

const T = 'tenant-a';
const OTHER = 'tenant-b';

const decl = (tenantKey: CollectionDeclaration['tenantKey'], references: ReferenceDeclaration[] = [], extra: Partial<CollectionDeclaration> = {}): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey, pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, references, ...extra,
});

/** A parent (`t:parent`, bare-id keys) and children pointing at it with every action. */
const entries: CatalogEntryLike[] = [
  { namespace: 't:parent', declaration: decl('field') },
  { namespace: 't:other-target', declaration: decl('field') },
  { namespace: 't:line', declaration: decl('field', [{ field: 'parentId', target: 't:parent', onDelete: 'cascade' }]) },
  { namespace: 't:line:sub', declaration: decl('field', [{ field: 'parentId', target: 't:parent', onDelete: 'cascade' }]) },
  { namespace: 't:tagging', declaration: decl('field', [{ field: 'parentIds', target: 't:parent', onDelete: 'unlink' }]) },
  { namespace: 't:invoice', declaration: decl('field', [{ field: 'parentId', target: 't:parent', onDelete: 'refuse' }]) },
  { namespace: 't:audit', declaration: decl('field', [{ field: 'parentId', target: 't:parent', onDelete: 'keep' }]) },
  {
    namespace: 't:poly',
    declaration: decl('field', [
      { field: 'subjectId', target: 't:parent', onDelete: 'cascade' },
      { field: 'subjectId', target: 't:other-target', onDelete: 'cascade' },
    ]),
  },
  { namespace: 't:scoped', declaration: decl('id-prefix', [{ field: 'parentId', target: 't:parent', onDelete: 'cascade' }], { rowKey: { kind: 'tenant-id', separator: '::' } }) },
];

const put = (s: Storage, ns: string, id: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${id}`, JSON.stringify(row));

/** Grade fix DEL-1 — store an orphan report that lists every reference in
 *  `list` as `verified`, the positive evidence a reference needs to read clean. */
async function trust(s: Storage, list: readonly CatalogEntryLike[], only?: (r: { source: string; field: string; target: string }) => boolean): Promise<void> {
  const verified = list.flatMap((e) => (e.declaration?.references ?? []).map((r) => ({ source: e.namespace, field: r.field, target: r.target, valuePrefix: r.valuePrefix })))
    .filter((r) => (only ? only(r) : true)).map((r) => referenceTrustKey(r.source, r.field, r.target, r.valuePrefix));
  await s.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify({
    version: 1, generatedAt: '2026-11-29T00:00:00.000Z', rowsPerSource: 2000,
    totals: { references: verified.length, resolvable: verified.length, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 },
    references: [], needsRowKey: [], verified,
  }));
}

/** A fresh in-memory store whose orphan report trusts every reference in `list`. */
async function trusted(list: readonly CatalogEntryLike[]): Promise<Storage> {
  const s = await openStorage('memory://');
  await trust(s, list);
  return s;
}

let storage: Storage;
beforeAll(async () => { storage = await openStorage('memory://'); });
afterAll(async () => { await storage.close(); });

/** Seed a parent and one child of every kind in `T`, plus noise. */
async function seed(s: Storage, parentId: string): Promise<void> {
  await put(s, 't:parent', parentId, { tenantId: T, id: parentId });
  await put(s, 't:line', `${parentId}-l1`, { tenantId: T, parentId });
  await put(s, 't:line', `${parentId}-l2`, { tenantId: T, parentId });
  await put(s, 't:line:sub', `${parentId}-s1`, { tenantId: T, parentId });
  await put(s, 't:tagging', `${parentId}-g1`, { tenantId: T, parentIds: ['other', parentId] });
  await put(s, 't:invoice', `${parentId}-i1`, { tenantId: T, parentId });
  await put(s, 't:audit', `${parentId}-a1`, { tenantId: T, parentId });
  await put(s, 't:poly', `${parentId}-p1`, { tenantId: T, subjectId: parentId });
  await put(s, 't:scoped', `${T}::${parentId}-c1`, { tenantId: T, parentId });
  // Noise: another parent's child, and a row that merely mentions the id elsewhere.
  await put(s, 't:line', `${parentId}-noise`, { tenantId: T, parentId: 'someone-else', note: parentId });
}

/** A "bespoke delete": the parent row plus the listed children. */
async function bespokeDelete(s: Storage, parentId: string, children: string[]): Promise<void> {
  await s.kvDelete(`hostext:t:parent:${parentId}`);
  for (const k of children) await s.kvDelete(`hostext:${k}`);
}

const COMPLETE = (p: string): string[] => [
  `t:line:${p}-l1`, `t:line:${p}-l2`, `t:line:sub:${p}-s1`, `t:tagging:${p}-g1`, `t:poly:${p}-p1`, `t:scoped:${T}::${p}-c1`,
];

const refOf = (r: Awaited<ReturnType<typeof compareDelete>>, source: string, field = 'parentId') => {
  const hit = r.references.find((x) => x.source === source && x.field === field);
  if (!hit) throw new Error(`no result for ${source}.${field}`);
  return hit;
};

async function snapshot(s: Storage): Promise<string> {
  return JSON.stringify(await s.kvList('hostext:'));
}

describe('ADR 1188 — reverse index', () => {
  it('lists every declared inbound reference, marking a polymorphic field', () => {
    const idx = buildReverseIndex(entries).get('t:parent') ?? [];
    expect(idx.map((x) => `${x.source}.${x.field}:${x.onDelete}`).sort()).toEqual([
      't:audit.parentId:keep', 't:invoice.parentId:refuse', 't:line.parentId:cascade', 't:line:sub.parentId:cascade',
      't:poly.subjectId:cascade', 't:scoped.parentId:cascade', 't:tagging.parentIds:unlink',
    ]);
    expect(idx.find((x) => x.source === 't:poly')?.polymorphic).toBe(true);
    expect(idx.find((x) => x.source === 't:line')?.polymorphic).toBe(false);
  });
});

describe('ADR 1188 — compareDelete', () => {
  it('(1) a bespoke delete that forgets one child: one miss, on the right reference', async () => {
    const s = await trusted(entries);
    await seed(s, 'p1');
    await bespokeDelete(s, 'p1', COMPLETE('p1').filter((k) => k !== 't:line:p1-l2'));
    const r = await compareDelete(s, 't:parent', T, 'p1', { entries });
    expect(r.target).toBe('gone');
    expect(r.totals.missed).toBe(1);
    const line = refOf(r, 't:line');
    expect(line).toMatchObject({ status: 'missed', onDelete: 'cascade', remaining: 1, sampleIds: ['p1-l2'] });
    // The noise row mentions the id outside the declared field: not counted.
    expect(r.references.filter((x) => x.status === 'missed').map((x) => x.source)).toEqual(['t:line']);
    // A nested namespace's rows are its own, not the parent's.
    expect(refOf(r, 't:line:sub').status).toBe('clean');
    await s.close();
  });

  it('(2) a complete bespoke cascade: zero diff', async () => {
    const s = await trusted(entries);
    await seed(s, 'p2');
    await bespokeDelete(s, 'p2', [...COMPLETE('p2'), 't:invoice:p2-i1']);
    const r = await compareDelete(s, 't:parent', T, 'p2', { entries });
    expect(r.totals.diffs).toBe(0);
    expect(r.totals.missed).toBe(0);
    expect(r.totals.refuseViolated).toBe(0);
    // The audit row is `keep`: allowed by declaration, never a diff, never read.
    expect(refOf(r, 't:audit')).toMatchObject({ status: 'kept', remaining: 0 });
    // Every reference was read in full and the target is gone: a complete compare.
    expect(r.target).toBe('gone');
    expect(r.complete).toBe(true);
    await s.close();
  });

  it('(3) an unlink reference left dangling is recorded, array fields included', async () => {
    const s = await trusted(entries);
    await seed(s, 'p3');
    await bespokeDelete(s, 'p3', [...COMPLETE('p3').filter((k) => !k.startsWith('t:tagging')), 't:invoice:p3-i1']);
    const r = await compareDelete(s, 't:parent', T, 'p3', { entries });
    expect(refOf(r, 't:tagging', 'parentIds')).toMatchObject({ status: 'missed', onDelete: 'unlink', remaining: 1 });
    expect(r.totals.diffs).toBe(1);
    // Unlinking (clearing the id) is enough: a row that no longer holds it is clean.
    await put(s, 't:tagging', 'p3-g1', { tenantId: T, parentIds: ['other'] });
    expect((await compareDelete(s, 't:parent', T, 'p3', { entries })).totals.diffs).toBe(0);
    await s.close();
  });

  it('(4) a delete that went through a refuse reference is recorded; keep never is', async () => {
    const s = await trusted(entries);
    await seed(s, 'p4');
    await bespokeDelete(s, 'p4', COMPLETE('p4')); // the invoice still points at p4
    const r = await compareDelete(s, 't:parent', T, 'p4', { entries });
    expect(refOf(r, 't:invoice')).toMatchObject({ status: 'refuse-violated', onDelete: 'refuse', remaining: 1 });
    expect(r.totals).toMatchObject({ refuseViolated: 1, missed: 0, diffs: 1, kept: 1 });
    await s.close();
  });

  it('(5) a polymorphic field match is ambiguous, never a diff', async () => {
    const s = await trusted(entries);
    await seed(s, 'p5');
    await bespokeDelete(s, 'p5', [...COMPLETE('p5').filter((k) => !k.startsWith('t:poly')), 't:invoice:p5-i1']);
    const r = await compareDelete(s, 't:parent', T, 'p5', { entries });
    expect(refOf(r, 't:poly', 'subjectId')).toMatchObject({ status: 'ambiguous', remaining: 1 });
    expect(r.totals).toMatchObject({ diffs: 0, ambiguous: 1 });
    // DEL-N1 — a leak through a polymorphic field is not a complete compare:
    // otherwise only leaky deletes (never the clean ones, which read
    // `unverified`) would fill the REF-2b bar.
    expect(r.complete).toBe(false);
    await s.close();
  });

  it('(5b) ADR 1222 D7: a discriminated, composite field is matched by its type and id, not ambiguous', async () => {
    const disc: CatalogEntryLike[] = [
      { namespace: 't:parent', declaration: decl('field') },
      { namespace: 't:other-target', declaration: decl('field') },
      {
        namespace: 't:thread',
        declaration: decl('field', [
          { field: 'resourceId', target: 't:parent', onDelete: 'cascade', when: { field: 'resourceType', in: ['parent_msg'] }, idBefore: '#' },
          { field: 'resourceId', target: 't:other-target', onDelete: 'cascade', when: { field: 'resourceType', in: ['other'] } },
        ]),
      },
    ];
    expect(buildReverseIndex(disc).get('t:parent')?.[0]?.polymorphic).toBe(false);
    const s = await trusted(disc);
    await put(s, 't:parent', 'q1', { tenantId: T, id: 'q1' });
    await put(s, 't:thread', 'th1', { tenantId: T, resourceType: 'parent_msg', resourceId: 'q1#m1' });
    await put(s, 't:thread', 'th2', { tenantId: T, resourceType: 'parent_msg', resourceId: 'q1' });
    // Not this reference's: the same id under the other type, and a longer id sharing the prefix.
    await put(s, 't:thread', 'th3', { tenantId: T, resourceType: 'other', resourceId: 'q1' });
    await put(s, 't:thread', 'th4', { tenantId: T, resourceType: 'parent_msg', resourceId: 'q10#m1' });
    await s.kvDelete('hostext:t:parent:q1');
    const r = await compareDelete(s, 't:parent', T, 'q1', { entries: disc });
    expect(refOf(r, 't:thread', 'resourceId')).toMatchObject({ status: 'missed', remaining: 2 });
    expect(r.totals).toMatchObject({ diffs: 1, ambiguous: 0 });
    await s.kvDelete('hostext:t:thread:th1');
    await s.kvDelete('hostext:t:thread:th2');
    const clean = await compareDelete(s, 't:parent', T, 'q1', { entries: disc });
    expect(refOf(clean, 't:thread', 'resourceId').status).toBe('clean');
    expect(clean.complete).toBe(true);
    await s.close();
  });

  it('(6) only the deleted row\'s tenant counts; a tenant-prefixed source is read in its slice', async () => {
    const s = await trusted(entries);
    await seed(s, 'p6');
    await bespokeDelete(s, 'p6', [...COMPLETE('p6'), 't:invoice:p6-i1']);
    await put(s, 't:line', 'p6-foreign', { tenantId: OTHER, parentId: 'p6' });
    await put(s, 't:scoped', `${OTHER}::p6-foreign`, { tenantId: OTHER, parentId: 'p6' });
    const r = await compareDelete(s, 't:parent', T, 'p6', { entries });
    expect(r.totals.diffs).toBe(0);
    // The tenant-prefixed child the cascade forgot is found, and its sample carries no tenant.
    await put(s, 't:scoped', `${T}::p6-left`, { tenantId: T, parentId: 'p6' });
    const r2 = await compareDelete(s, 't:parent', T, 'p6', { entries });
    expect(refOf(r2, 't:scoped')).toMatchObject({ status: 'missed', remaining: 1, sampleIds: ['p6-left'] });
    await s.close();
  });

  it('(7) a target that still resolves is not compared (soft delete, early seam)', async () => {
    const s = await trusted(entries);
    await seed(s, 'p7');
    const r = await compareDelete(s, 't:parent', T, 'p7', { entries });
    expect(r.target).toBe('live');
    expect(r.references).toEqual([]);
    expect(r.totals.diffs).toBe(0);
    await s.close();
  });

  it('(7b) ADR 1222 D8: a resolver-backed target is checked in the delete\'s tenant, not in its empty legacy namespace', async () => {
    let alive = true;
    registerReferenceTargetResolver('t:kern', { resolve: async (rid, tenant) => (alive && rid === 'k7' && tenant === T ? { exists: true, tenantId: T } : { exists: false }) });
    try {
      const kern: CatalogEntryLike[] = [
        { namespace: 't:kern', declaration: decl('field') },
        { namespace: 't:kchild', declaration: decl('field', [{ field: 'kernId', target: 't:kern', onDelete: 'cascade' }]) },
      ];
      const s = await trusted(kern);
      await put(s, 't:kchild', 'kc1', { tenantId: T, kernId: 'k7' });
      expect((await compareDelete(s, 't:kern', T, 'k7', { entries: kern })).target).toBe('live');
      alive = false;
      const r = await compareDelete(s, 't:kern', T, 'k7', { entries: kern });
      expect(r.target).toBe('gone');
      expect(refOf(r, 't:kchild', 'kernId')).toMatchObject({ status: 'missed', remaining: 1 });
      await s.close();
    } finally {
      __unregisterReferenceTargetResolver('t:kern');
    }
  });

  it('(8) the row bound and the per-delete read budget are honoured', async () => {
    const s = await trusted(entries);
    await put(s, 't:parent', 'p8', { tenantId: T });
    await s.kvDelete('hostext:t:parent:p8');
    for (let i = 0; i < 12; i += 1) await put(s, 't:line', `p8-${String(i).padStart(2, '0')}`, { tenantId: T, parentId: 'p8' });
    const capped = await compareDelete(s, 't:parent', T, 'p8', { entries, rowsPerRef: 5 });
    expect(refOf(capped, 't:line')).toMatchObject({ status: 'missed', remaining: 5, truncated: true });
    expect(refOf(capped, 't:line').sampleIds.length).toBeLessThanOrEqual(5);
    expect(capped.complete).toBe(false);
    // Three reads: the target re-check, the orphan report, one reference. `keep`
    // (t:audit) costs no read; every other reference is not reached.
    const budgeted = await compareDelete(s, 't:parent', T, 'p8', { entries, maxReads: 3 });
    expect(budgeted.truncated).toBe('budget');
    expect(refOf(budgeted, 't:audit').status).toBe('kept');
    expect(budgeted.totals.notReached).toBe(budgeted.totals.references - 2);
    expect(budgeted.totals.reads).toBeLessThanOrEqual(3);
    expect(budgeted.complete).toBe(false);
    // A spent clock stops it too (only the unread `keep` reference is not "not reached").
    let t = 0;
    const timed = await compareDelete(s, 't:parent', T, 'p8', { entries, budgetMs: 10, clock: () => (t += 100) });
    expect(timed.totals.notReached).toBe(timed.totals.references - 1);
    expect(timed.complete).toBe(false);
    await s.close();
  });

  it('(9) the compare step deletes and changes nothing', async () => {
    const s = await trusted(entries);
    await seed(s, 'p9');
    await bespokeDelete(s, 'p9', ['t:line:p9-l1']);
    const before = await snapshot(s);
    const count = (await s.kvList('')).length;
    const r = await compareDelete(s, 't:parent', T, 'p9', { entries });
    expect(r.totals.diffs).toBeGreaterThan(0);
    expect(await snapshot(s)).toBe(before);
    expect((await s.kvList('')).length).toBe(count);
    await s.close();
  });

  it('(10) the summary row folds diffs per collection and reference, with no ids', async () => {
    const s = await trusted(entries);
    await seed(s, 'p10');
    await bespokeDelete(s, 'p10', COMPLETE('p10').filter((k) => k !== 't:line:p10-l1'));
    const now = Date.parse('2026-11-28T00:00:00Z');
    await recordDeleteCompare(s, await compareDelete(s, 't:parent', T, 'p10', { entries }), now);
    await recordDeleteCompare(s, null, now);
    const sum = await readDeleteEngineSummary(s);
    expect(sum).toMatchObject({ compares: 1, withDiff: 1, skipped: 1 });
    expect(sum?.byCollection['t:parent']).toMatchObject({ compares: 1, withDiff: 1 });
    expect(sum?.byReference['t:line.parentId>t:parent']).toMatchObject({ onDelete: 'cascade', missed: 1, refuseViolated: 0 });
    expect(sum?.byReference['t:invoice.parentId>t:parent']).toMatchObject({ onDelete: 'refuse', refuseViolated: 1 });
    const raw = (await s.kvGet(DELETE_ENGINE_SUMMARY_KEY)) ?? '';
    expect(raw).not.toContain('p10');
    expect(raw).not.toContain(T);
    // One compare, and it had a diff: the REF-2b bar has nothing to stand on.
    expect(daysWithoutDiff(sum!, now + 3 * 86_400_000)).toBe(0);
    // Data Health shows it, info-level, and never fails the doctor.
    const health = await buildDataHealthReport({ storage: s });
    const check = health.checks.find((c) => c.id === 'delete-engine');
    expect(check).toMatchObject({ status: 'info', code: 'diff' });
    expect(check?.params).toMatchObject({ complete: 1, incomplete: 0, cleanDays: 0, minComplete: REF2B_MIN_COMPLETE_COMPARES });
    await s.close();
  });

  it('(12) a reference read only in part, or with tenant-unknown matches, and nothing found is incomplete, never clean', async () => {
    const s = await trusted(entries);
    await put(s, 't:parent', 'p12', { tenantId: T });
    await s.kvDelete('hostext:t:parent:p12');
    // Six rows that mention the id outside the declared field: the database
    // filter matches them, the exact filter drops them, and a cap of 5 cuts the read.
    for (let i = 0; i < 6; i += 1) await put(s, 't:line', `p12-n${i}`, { tenantId: T, parentId: 'someone-else', note: 'p12' });
    const r = await compareDelete(s, 't:parent', T, 'p12', { entries, rowsPerRef: 5 });
    expect(refOf(r, 't:line')).toMatchObject({ status: 'incomplete', remaining: 0, truncated: true });
    expect(r.totals).toMatchObject({ diffs: 0, incomplete: 1 });
    expect(r.complete).toBe(false);
    // Same rows under the cap: read in full, so clean, and the compare is complete.
    const full = await compareDelete(s, 't:parent', T, 'p12', { entries, rowsPerRef: 50 });
    expect(refOf(full, 't:line').status).toBe('clean');
    expect(full.complete).toBe(true);
    // A pointing row with no tenant on a `field` source is skipped: not clean either.
    await put(s, 't:invoice', 'p12-i1', { parentId: 'p12' });
    const skipped = await compareDelete(s, 't:parent', T, 'p12', { entries, rowsPerRef: 50 });
    expect(refOf(skipped, 't:invoice')).toMatchObject({ status: 'incomplete', remaining: 0, skipped: 1 });
    expect(skipped.complete).toBe(false);
    await s.close();
  });

  it('(13) the reference read is LIMITed in the database to cap+1, and truncated comes from it', async () => {
    const s = await trusted(entries);
    for (let i = 0; i < 4; i += 1) await put(s, 't:line', `k${i}`, { tenantId: T, parentId: 'p13' });
    // The adapter honours the limit, first rows in key order; no limit = every row.
    const limited = await s.kvListContaining!('hostext:t:line:', '"p13"', 2);
    expect(limited.map((x) => x.key)).toEqual(['hostext:t:line:k0', 'hostext:t:line:k1']);
    expect((await s.kvListContaining!('hostext:t:line:', '"p13"')).length).toBe(4);
    // The engine asks for cap+1 on every reference read, through the
    // scan-bounded read (grade fix DEL-4), with a scan cap and a timeout.
    const limits: Array<number | undefined> = [];
    const caps: number[] = [];
    const spy = new Proxy(s, {
      get(target, prop, receiver) {
        if (prop === 'kvScanContaining') {
          return (prefix: string, needle: string, o: { limit: number; scanCap: number; timeoutMs?: number; tenantId?: string; excludePrefixes?: readonly string[] }) => {
            limits.push(o.limit); caps.push(o.scanCap);
            expect(o.timeoutMs).toBeGreaterThan(0);
            return target.kvScanContaining!(prefix, needle, o);
          };
        }
        if (prop === 'kvListContaining') throw new Error('the engine must use the scan-bounded read when the backend has one');
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const r = await compareDelete(spy, 't:parent', T, 'p13', { entries, rowsPerRef: 3 });
    expect(limits.length).toBeGreaterThan(0);
    expect(limits.every((l) => l === 4)).toBe(true);
    expect(caps.every((c) => c === 5000)).toBe(true);
    expect(refOf(r, 't:line')).toMatchObject({ status: 'missed', remaining: 3, truncated: true });
    // Exactly cap rows: the database returned no extra row, so not truncated.
    const exact = await compareDelete(s, 't:parent', T, 'p13', { entries, rowsPerRef: 4 });
    expect(refOf(exact, 't:line')).toMatchObject({ status: 'missed', remaining: 4, truncated: false });
    await s.close();
  });

  it('(14) the read budget holds inside a reference, before each per-row tenant read', async () => {
    const s = await openStorage('memory://');
    const idxEntries: CatalogEntryLike[] = [
      { namespace: 't:parent', declaration: decl('field') },
      { namespace: 't:idx', declaration: decl('indexed', [{ field: 'parentId', target: 't:parent', onDelete: 'cascade' }]) },
    ];
    await trust(s, idxEntries);
    // Rows with no tenantId: each match costs one `hostextidx:` point read.
    for (let i = 0; i < 5; i += 1) {
      await put(s, 't:idx', `r${i}`, { parentId: 'p14' });
      await s.kvSet(`hostextidx:t:idx:${T}:r${i}`, '1');
    }
    // 3 reads before the rows (target, orphan report, the listing), 2 row reads, then stop.
    const r = await compareDelete(s, 't:parent', T, 'p14', { entries: idxEntries, maxReads: 5 });
    expect(r.totals.reads).toBe(5);
    expect(refOf(r, 't:idx')).toMatchObject({ status: 'missed', remaining: 2, truncated: true });
    expect(r.truncated).toBe('budget');
    expect(r.complete).toBe(false);
    // Budget enough for every row: all five found, not truncated.
    const all = await compareDelete(s, 't:parent', T, 'p14', { entries: idxEntries, maxReads: 64 });
    expect(refOf(all, 't:idx')).toMatchObject({ remaining: 5, truncated: false });
    await s.close();
  });

  it('(15) the REF-2b bar needs enough complete compares, and an incomplete one restarts it', async () => {
    const s = await openStorage('memory://');
    const DAY = 86_400_000;
    const t0 = Date.parse('2026-11-01T00:00:00Z');
    const fake = (over: Partial<DeleteCompareResult>, diffs = 0): DeleteCompareResult => ({
      version: 1, collection: 't:parent', id: 'x', target: 'gone', complete: true, orphanReport: 'ok', references: [],
      totals: { references: 3, diffs, missed: diffs, refuseViolated: 0, kept: 0, ambiguous: 0, suspect: 0, notReached: 0, incomplete: 0, unverified: 0, reads: 3 },
      ...over,
    });
    // Twenty compares that never finished (and live targets) prove nothing.
    for (let i = 0; i < REF2B_MIN_COMPLETE_COMPARES; i += 1) await recordDeleteCompare(s, fake({ complete: false, truncated: 'budget' }), t0);
    for (let i = 0; i < 5; i += 1) await recordDeleteCompare(s, fake({ target: 'live', complete: false }), t0);
    let sum = (await readDeleteEngineSummary(s))!;
    expect(sum).toMatchObject({ compares: 25, withDiff: 0, complete: 0, incomplete: REF2B_MIN_COMPLETE_COMPARES, completeInWindow: 0 });
    expect(daysWithoutDiff(sum, t0 + 30 * DAY)).toBe(0);
    expect(daysWithoutDiff(sum, t0 + 30 * DAY, 't:parent')).toBe(0);
    // One short of the floor: still 0. At the floor: days since the window opened.
    for (let i = 0; i < REF2B_MIN_COMPLETE_COMPARES - 1; i += 1) await recordDeleteCompare(s, fake({}), t0 + DAY);
    sum = (await readDeleteEngineSummary(s))!;
    expect(daysWithoutDiff(sum, t0 + 30 * DAY, 't:parent')).toBe(0);
    await recordDeleteCompare(s, fake({}), t0 + DAY);
    sum = (await readDeleteEngineSummary(s))!;
    expect(sum.byCollection['t:parent']).toMatchObject({ complete: REF2B_MIN_COMPLETE_COMPARES, completeInWindow: REF2B_MIN_COMPLETE_COMPARES });
    // The window opened at the last incomplete compare (t0), not at `since`.
    expect(daysWithoutDiff(sum, t0 + 15 * DAY, 't:parent')).toBe(15);
    expect(daysWithoutDiff(sum, t0 + 15 * DAY)).toBe(15);
    // An incomplete compare after that restarts the window and empties it.
    await recordDeleteCompare(s, fake({ complete: false, truncated: 'budget' }), t0 + 10 * DAY);
    sum = (await readDeleteEngineSummary(s))!;
    expect(sum.byCollection['t:parent']).toMatchObject({ completeInWindow: 0, lastIncompleteAt: new Date(t0 + 10 * DAY).toISOString() });
    expect(daysWithoutDiff(sum, t0 + 30 * DAY, 't:parent')).toBe(0);
    // So does a diff, even on a complete compare.
    for (let i = 0; i < REF2B_MIN_COMPLETE_COMPARES; i += 1) await recordDeleteCompare(s, fake({}), t0 + 11 * DAY);
    expect(daysWithoutDiff((await readDeleteEngineSummary(s))!, t0 + 20 * DAY, 't:parent')).toBe(10);
    await recordDeleteCompare(s, fake({}, 1), t0 + 12 * DAY);
    expect(daysWithoutDiff((await readDeleteEngineSummary(s))!, t0 + 20 * DAY, 't:parent')).toBe(0);
    // Data Health carries the counts.
    const health = await buildDataHealthReport({ storage: s });
    expect(health.checks.find((c) => c.id === 'delete-engine')?.params).toMatchObject({
      incomplete: REF2B_MIN_COMPLETE_COMPARES + 1, complete: 2 * REF2B_MIN_COMPLETE_COMPARES + 1,
    });
    await s.close();
  });

  it('(15b) a summary row written before the counters existed never passes the bar', async () => {
    const s = await openStorage('memory://');
    await s.kvSet(DELETE_ENGINE_SUMMARY_KEY, JSON.stringify({
      version: 1, since: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', compares: 500, withDiff: 0, skipped: 0,
      byCollection: { 't:parent': { compares: 500, withDiff: 0 } }, byReference: {},
    }));
    const sum = (await readDeleteEngineSummary(s))!;
    expect(sum).toMatchObject({ compares: 500, complete: 0, incomplete: 0, completeInWindow: 0 });
    expect(daysWithoutDiff(sum, Date.parse('2026-11-29T00:00:00Z'))).toBe(0);
    expect(daysWithoutDiff(sum, Date.parse('2026-11-29T00:00:00Z'), 't:parent')).toBe(0);
    await s.close();
  });

  it('Data Health says not-run before any compare', async () => {
    const health = await buildDataHealthReport({ storage });
    expect(health.checks.find((c) => c.id === 'delete-engine')).toMatchObject({ status: 'info', code: 'not-run' });
  });
});

describe('ADR 1188 — afterEntityDeleted end to end', () => {
  it('runs the compare in the background against the live catalog and records it', async () => {
    const s = await openStorage('memory://');
    initHostExtPersistence(s);
    declareCollection('t1188:parent', decl('field'));
    declareCollection('t1188:child', decl('field', [{ field: 'parentId', target: 't1188:parent', onDelete: 'cascade' }]));
    await put(s, 't1188:child', 'c1', { tenantId: T, parentId: 'gone-1' });
    const prev = process.env.OPENWOP_DELETE_ENGINE_COMPARE;
    process.env.OPENWOP_DELETE_ENGINE_COMPARE = 'true';
    setEntityDeletedListener(runDeleteCompare);
    try {
      const before = await snapshot(s);
      afterEntityDeleted('t1188:parent', T, 'gone-1');
      await __drainDeleteEngineCompares();
      expect(await snapshot(s)).toBe(before);
      const sum = await readDeleteEngineSummary(s);
      expect(sum).toMatchObject({ compares: 1, withDiff: 1 });
      expect(sum?.byReference['t1188:child.parentId>t1188:parent']).toMatchObject({ missed: 1 });
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_DELETE_ENGINE_COMPARE; else process.env.OPENWOP_DELETE_ENGINE_COMPARE = prev;
      __resetHostExtPersistence();
      await s.close();
    }
  });
});

describe('ADR 1188 — the seams call afterEntityDeleted', () => {
  const calls: Array<[string, string | undefined, string]> = [];
  beforeAll(() => { __resetCrmRecordLifecycleHooks(); setEntityDeletedListener((c, t, id) => { calls.push([c, t, id]); }); });
  afterEach(() => { calls.length = 0; });
  afterAll(() => setEntityDeletedListener(null));

  it('(11) each seam reports its catalog namespace after its handlers ran', async () => {
    await fireCrmRecordDeleted({ tenantId: T, entity: 'deal', recordId: 'd1', orgId: 'o1' });
    await fireProductDeleted({ tenantId: T, orgId: 'o1', productId: 'pr1' });
    await fireRosterMemberDeleted({ tenantId: T, rosterId: 'host:x-1' });
    await fireConnectionRevoked({ tenantId: T, connectionId: 'c1' });
    await fireCampaignDeleted({ tenantId: T, orgId: 'o1', campaignId: 'cmp1' });
    expect(calls).toEqual([
      ['crm:deal', T, 'd1'], ['commerce:product', T, 'pr1'], ['roster', T, 'host:x-1'],
      ['connections:connection', T, 'c1'], ['campaign-orchestration:campaign', T, 'cmp1'],
    ]);
  });

  it('(11b) the workflow registry reports wfreg once its delete hooks settle, per tenant or tenantless', async () => {
    // DEL-6: only a delete that removed a registered definition is reported.
    registerWorkflow({ workflowId: 'w1188', nodes: [{ nodeId: 'n1', typeId: 'core.flow.noop@1.0.0' }], edges: [] });
    registerWorkflow({ workflowId: 'w1188-global', nodes: [{ nodeId: 'n1', typeId: 'core.flow.noop@1.0.0' }], edges: [] });
    deleteRegisteredWorkflow('w1188', ['t']);
    deleteRegisteredWorkflow('w1188-global');
    // The report waits on the (background) delete hooks: poll briefly for both.
    for (let i = 0; i < 100 && calls.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual(['wfreg', 't', 'w1188']);
    expect(calls).toContainEqual(['wfreg', undefined, 'w1188-global']);
  });

  it('(11c) deleteOrg and deleteConversationCompletely report after their cascades; a missing conversation is NOT reported (DEL-6)', async () => {
    const s = await openStorage('memory://');
    initHostExtPersistence(s);
    try {
      const org = await createOrg({ tenantId: T, createdBy: 'test', name: 'ADR 1188 seam org' });
      calls.length = 0;
      expect((await deleteOrg(org.orgId)).org).toBe(true);
      // Grade fix DEL-6 — this test used to assert the defect: a conversation
      // that never existed was reported as deleted. It is not, now.
      expect(await deleteConversationCompletely(s, T, 'conv-1188-missing')).toBe(false);
      expect(calls).toEqual([['access-orgs', T, org.orgId]]);
      // One that existed is reported, once its cascade has run.
      const now = new Date().toISOString();
      await s.createChatSession({ sessionId: 'conv-1188', tenantId: T, title: 'seam', createdAt: now, updatedAt: now, messageCount: 0, titleSource: 'given' });
      expect(await deleteConversationCompletely(s, T, 'conv-1188')).toBe(true);
      expect(calls).toEqual([['access-orgs', T, org.orgId], ['chat:conversation', T, 'conv-1188']]);
    } finally {
      __resetHostExtPersistence();
      await s.close();
    }
  });

  it('(11e) FGWF-1: a definition stored durably but not in this instance\'s cache is still reported', async () => {
    const s = await openStorage('memory://');
    _setDurableStorageForTesting(s);
    try {
      await registerWorkflowDurable({ workflowId: 'w1188-cold', nodes: [{ nodeId: 'n1', typeId: 'core.flow.noop@1.0.0' }], edges: [] });
      // A fresh instance: the definition is in storage, not in the cache.
      __resetWorkflowRegistryForTests();
      expect(deleteRegisteredWorkflow('w1188-cold', ['t'])).toBe(false); // the return keeps its cache-only meaning
      for (let i = 0; i < 100 && calls.length < 1; i += 1) await new Promise((r) => setTimeout(r, 10));
      expect(calls).toEqual([['wfreg', 't', 'w1188-cold']]);
      expect(await s.kvGet('wfreg:w1188-cold')).toBeNull();
    } finally {
      _setDurableStorageForTesting(null);
      await s.close();
    }
  });

  it('(11d) DEL-6: a re-run delete of an already retired campaign and an unregistered workflow are not reported', async () => {
    await fireCampaignDeleted({ tenantId: T, orgId: 'o1', campaignId: 'cmp-retired' }, { removed: false });
    deleteRegisteredWorkflow('w1188-never-registered', ['t']);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toEqual([]);
    await fireCampaignDeleted({ tenantId: T, orgId: 'o1', campaignId: 'cmp-live' }, { removed: true });
    expect(calls).toEqual([['campaign-orchestration:campaign', T, 'cmp-live']]);
  });

  it('compare mode is off under NODE_ENV=test unless asked for, and can be turned off', () => {
    expect(deleteEngineCompareEnabled({ NODE_ENV: 'test' })).toBe(false);
    expect(deleteEngineCompareEnabled({ NODE_ENV: 'test', OPENWOP_DELETE_ENGINE_COMPARE: 'true' })).toBe(true);
    expect(deleteEngineCompareEnabled({ NODE_ENV: 'production' })).toBe(true);
    expect(deleteEngineCompareEnabled({ NODE_ENV: 'production', OPENWOP_DELETE_ENGINE_COMPARE: 'false' })).toBe(false);
  });
});

describe('ADR 1188 grade fixes (2026-11-29) — the compare never reads incomplete evidence as clean, and held skips survive drains, shutdown and lost writes', () => {
  it('DEL-1: with no orphan report, a reference with nothing left is unverified, never clean, and the compare is not complete', async () => {
    const s = await openStorage('memory://');
    await seed(s, 'u1');
    await bespokeDelete(s, 'u1', [...COMPLETE('u1'), 't:invoice:u1-i1']);
    const r = await compareDelete(s, 't:parent', T, 'u1', { entries });
    expect(r.orphanReport).toBe('absent');
    expect(refOf(r, 't:line').status).toBe('unverified');
    expect(r.totals.unverified).toBeGreaterThan(0);
    expect(r.totals.diffs).toBe(0);
    expect(r.complete).toBe(false);
    // A found pointer is still a diff without trust: the value form matched.
    await put(s, 't:line', 'u1-left', { tenantId: T, parentId: 'u1' });
    expect(refOf(await compareDelete(s, 't:parent', T, 'u1', { entries }), 't:line').status).toBe('missed');
    // Trust one reference only: that one reads clean, the rest stay unverified.
    await s.kvDelete('hostext:t:line:u1-left');
    await trust(s, entries, (x) => x.source === 't:line:sub');
    const one = await compareDelete(s, 't:parent', T, 'u1', { entries });
    expect(refOf(one, 't:line:sub').status).toBe('clean');
    expect(refOf(one, 't:line').status).toBe('unverified');
    expect(one.complete).toBe(false);
    await s.close();
  });

  it('DEL-1: a field that stores `conn:<id>` (valuePrefix) is matched on the prefixed value, and a bare-id search would have been unverified', async () => {
    const laneEntries: CatalogEntryLike[] = [
      { namespace: 't:conn', declaration: decl('field') },
      { namespace: 't:lane', declaration: decl('field', [{ field: 'laneKey', target: 't:conn', onDelete: 'cascade', valuePrefix: 'conn:' }]) },
    ];
    const s = await trusted(laneEntries);
    await put(s, 't:lane', 'l1', { tenantId: T, laneKey: 'conn:c9' });
    await put(s, 't:lane', 'l2', { tenantId: T, laneKey: 'relay:c9' }); // another kind of lane: not a pointer
    const r = await compareDelete(s, 't:conn', T, 'c9', { entries: laneEntries });
    expect(refOf(r, 't:lane', 'laneKey')).toMatchObject({ status: 'missed', remaining: 1, sampleIds: ['l1'] });
    // The prefix is declared in the reverse index.
    expect(buildReverseIndex(laneEntries).get('t:conn')?.[0]?.valuePrefix).toBe('conn:');
    await s.close();
  });

  it('DEL-1: the orphan scan strips valuePrefix before the lookup, and lists a sound reference as verified', async () => {
    const laneEntries: CatalogEntryLike[] = [
      { namespace: 't:conn', declaration: decl('field') },
      { namespace: 't:lane', declaration: decl('field', [{ field: 'laneKey', target: 't:conn', onDelete: 'cascade', valuePrefix: 'conn:' }]) },
      { namespace: 't:bare', declaration: decl('field', [{ field: 'laneKey', target: 't:conn', onDelete: 'cascade' }]) },
    ];
    const s = await openStorage('memory://');
    await put(s, 't:conn', 'c1', { tenantId: T });
    await put(s, 't:lane', 'l1', { tenantId: T, laneKey: 'conn:c1' });
    await put(s, 't:bare', 'b1', { tenantId: T, laneKey: 'conn:c1' }); // undeclared prefix: never resolves
    const report = await scanOrphans(s, { entries: laneEntries });
    expect(report.references.find((x) => x.source === 't:lane')?.status).toBe('clean');
    expect(report.verified).toContain(referenceTrustKey('t:lane', 'laneKey', 't:conn', 'conn:'));
    expect(report.verified).not.toContain(referenceTrustKey('t:bare', 'laneKey', 't:conn'));
    // ORS-N2 — the prefix is part of the key: the same reference without it is not trusted.
    expect(report.verified).not.toContain(referenceTrustKey('t:lane', 'laneKey', 't:conn'));
    // A later pass that finds a reference suspect removes it; an unreached one keeps its verdict.
    const merged = mergeVerified({ ...report }, { ...report, references: [{ ...report.references[0]!, source: 't:lane', field: 'laneKey', target: 't:conn', valuePrefix: 'conn:', status: 'suspect' }], verified: [] });
    expect(merged).not.toContain(referenceTrustKey('t:lane', 'laneKey', 't:conn', 'conn:'));
    await s.close();
  });

  it('ORS-N2 / DEL-10: rows with no checkable id are `unchecked` and never verified; a pass that resolves none revokes trust', async () => {
    const refEntries: CatalogEntryLike[] = [
      { namespace: 't:conn', declaration: decl('field') },
      { namespace: 't:ptr', declaration: decl('field', [{ field: 'connId', target: 't:conn', onDelete: 'cascade' }]) },
    ];
    const key = referenceTrustKey('t:ptr', 'connId', 't:conn');
    const s = await openStorage('memory://');
    await put(s, 't:conn', 'c1', { tenantId: T });
    // An empty source: verified (there is nothing to point anywhere).
    const empty = await scanOrphans(s, { entries: refEntries });
    expect(empty.references.find((x) => x.source === 't:ptr')?.status ?? 'no-rows').toBe('no-rows');
    expect(empty.verified).toContain(key);
    let trustList = mergeVerified(null, empty);
    expect(trustList).toContain(key);
    // Rows whose value is an object (no checkable id): `unchecked`, not verified, and it revokes.
    await put(s, 't:ptr', 'o1', { tenantId: T, connId: { id: 'c1' } });
    const objects = await scanOrphans(s, { entries: refEntries });
    expect(objects.references.find((x) => x.source === 't:ptr')).toMatchObject({ status: 'unchecked', checked: 0 });
    expect(objects.verified).not.toContain(key);
    expect(objects.totals.unchecked).toBe(1);
    expect(mergeVerified({ ...empty, verified: trustList }, objects)).not.toContain(key);
    // A field that is absent from every row is not evidence either.
    await s.kvDelete('hostext:t:ptr:o1');
    await put(s, 't:ptr', 'n1', { tenantId: T, other: 'c1' });
    const absent = await scanOrphans(s, { entries: refEntries });
    expect(absent.verified).not.toContain(key);
    // DEL-12: and it REVOKES the trust the empty pass granted (rows read, no id checked).
    expect(absent.references.find((x) => x.source === 't:ptr')).toMatchObject({ scanned: 1, checked: 0 });
    expect(mergeVerified({ ...empty, verified: trustList }, absent)).not.toContain(key);
    // DEL-10: trusted from the empty pass, then two rows whose ids never resolve
    // (below the suspect floor of 20, so `orphans`, not `suspect`): revoked.
    await s.kvDelete('hostext:t:ptr:n1');
    await put(s, 't:ptr', 'm1', { tenantId: T, connId: 'conn:c1' });
    await put(s, 't:ptr', 'm2', { tenantId: T, connId: 'conn:c1' });
    const misshaped = await scanOrphans(s, { entries: refEntries });
    expect(misshaped.references.find((x) => x.source === 't:ptr')).toMatchObject({ status: 'orphans', checked: 2, found: 0 });
    trustList = mergeVerified({ ...empty, verified: trustList }, misshaped);
    expect(trustList).not.toContain(key);
    // So the delete engine reads that reference unverified, never clean.
    await s.kvSet(ORPHAN_SCAN_REPORT_KEY, JSON.stringify({ ...misshaped, references: [], verified: trustList }));
    await s.kvDelete('hostext:t:conn:c1');
    const r = await compareDelete(s, 't:conn', T, 'c1', { entries: refEntries });
    expect(refOf(r, 't:ptr', 'connId').status).toBe('unverified');
    expect(r.complete).toBe(false);
    // A pass where an id resolves earns it back.
    await put(s, 't:conn', 'c2', { tenantId: T });
    await put(s, 't:ptr', 'g1', { tenantId: T, connId: 'c2' });
    expect((await scanOrphans(s, { entries: refEntries })).verified).toContain(key);
    await s.close();
  });

  it('ORS-N2 review (PR #6455): a pre-v2 trust key in the prior report is dropped, never carried forward', () => {
    const legacy = 't:ptr|connId|t:conn';
    const v2 = referenceTrustKey('t:ptr', 'connId', 't:conn');
    const next = { version: 1 as const, generatedAt: '2026-11-29T00:00:00.000Z', rowsPerSource: 1, references: [], needsRowKey: [], verified: [],
      totals: { references: 0, resolvable: 0, unresolvable: 0, unsupported: 0, rowsRead: 0, orphans: 0, referencesWithOrphans: 0, keptDangling: 0, crossTenant: 0, suspect: 0, truncated: 0 } };
    const merged = mergeVerified({ ...next, verified: [legacy, v2] }, next);
    expect(merged).toEqual([v2]);
  });

  it('DEL-11: Data Health reads `clean` only after a compare fully checked; zero diffs over incomplete compares is `unverified`', async () => {
    const s = await openStorage('memory://');
    const fake = (complete: boolean): DeleteCompareResult => ({
      version: 1, collection: 't:x', id: 'x', target: 'gone', complete, orphanReport: 'ok', references: [],
      totals: { references: 1, diffs: 0, missed: 0, refuseViolated: 0, kept: 0, ambiguous: 0, suspect: 0, notReached: 0, incomplete: complete ? 0 : 1, unverified: 0, reads: 2 },
    });
    await recordDeleteCompare(s, fake(false), Date.parse('2026-11-29T00:00:00Z'));
    const before = (await buildDataHealthReport({ storage: s })).checks.find((c) => c.id === 'delete-engine');
    expect(before).toMatchObject({ status: 'info', code: 'unverified' });
    await recordDeleteCompare(s, fake(true), Date.parse('2026-11-29T01:00:00Z'));
    const after = (await buildDataHealthReport({ storage: s })).checks.find((c) => c.id === 'delete-engine');
    expect(after).toMatchObject({ status: 'info', code: 'clean' });
    await s.close();
  });

  it('DEL-7: an orphan report that cannot be read is said, never an empty suspect set', async () => {
    const s = await trusted(entries);
    await seed(s, 'u7');
    await bespokeDelete(s, 'u7', [...COMPLETE('u7'), 't:invoice:u7-i1']);
    const broken = new Proxy(s, {
      get(target, prop) {
        const v: unknown = Reflect.get(target, prop, target);
        if (prop === 'kvGet') return async (key: string) => { if (key === ORPHAN_SCAN_REPORT_KEY) throw new Error('report read down'); return target.kvGet(key); };
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const r = await compareDelete(broken, 't:parent', T, 'u7', { entries });
    expect(r.orphanReport).toBe('unreadable');
    expect(r.complete).toBe(false);
    expect(refOf(r, 't:line').status).toBe('unverified');
    await s.close();
  });

  it('DEL-2: a collection first compared today has 0 days, whatever the install age', async () => {
    const s = await openStorage('memory://');
    const DAY = 86_400_000;
    const t0 = Date.parse('2026-10-01T00:00:00Z');
    const fake = (collection: string): DeleteCompareResult => ({
      version: 1, collection, id: 'x', target: 'gone', complete: true, orphanReport: 'ok', references: [],
      totals: { references: 1, diffs: 0, missed: 0, refuseViolated: 0, kept: 0, ambiguous: 0, suspect: 0, notReached: 0, incomplete: 0, unverified: 0, reads: 2 },
    });
    await recordDeleteCompare(s, fake('t:old'), t0); // the install's first compare, 30 days ago
    const today = t0 + 30 * DAY;
    for (let i = 0; i < REF2B_MIN_COMPLETE_COMPARES; i += 1) await recordDeleteCompare(s, fake('t:new'), today);
    const sum = (await readDeleteEngineSummary(s))!;
    expect(sum.since).toBe(new Date(t0).toISOString());
    expect(sum.byCollection['t:new']?.firstAt).toBe(new Date(today).toISOString());
    expect(daysWithoutDiff(sum, today, 't:new')).toBe(0);
    expect(daysWithoutDiff(sum, today + 3 * DAY, 't:new')).toBe(3);
    await s.close();
  });

  it('DEL-3: skips and thrown compares are held in memory and folded into the next compare as incomplete for their collection', async () => {
    const s = await openStorage('memory://');
    initHostExtPersistence(s);
    __resetPendingDeleteEngineSkips();
    declareCollection('t1188s:parent', decl('field'));
    declareCollection('t1188s:child', decl('field', [{ field: 'parentId', target: 't1188s:parent', onDelete: 'cascade' }]));
    const prev = process.env.OPENWOP_DELETE_ENGINE_COMPARE;
    process.env.OPENWOP_DELETE_ENGINE_COMPARE = 'true';
    setEntityDeletedListener(runDeleteCompare);
    let casCalls = 0;
    try {
      // Fill the in-flight slots with slow compares, then burst.
      const t = Date.parse('2026-11-29T00:00:00Z');
      for (let i = 0; i < 50; i += 1) afterEntityDeleted('t1188s:parent', T, `burst-${i}`);
      const held = pendingDeleteEngineSkips();
      expect(held.get('t1188s:parent') ?? 0).toBeGreaterThanOrEqual(48);
      await __drainDeleteEngineCompares();
      // The skips cost no write of their own: they ride the compares that ran.
      const counting = new Proxy(s, {
        get(target, prop) {
          const v: unknown = Reflect.get(target, prop, target);
          if (prop === 'kvCompareAndSwap' && typeof v === 'function') return (...a: unknown[]) => { casCalls += 1; return Reflect.apply(v, target, a); };
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const sum = (await readDeleteEngineSummary(s))!;
      expect(sum.skipped).toBeGreaterThanOrEqual(48);
      const w = sum.byCollection['t1188s:parent']!;
      expect(w.incomplete).toBeGreaterThanOrEqual(48);
      expect(w.completeInWindow).toBe(0);
      expect(pendingDeleteEngineSkips().size).toBe(0);
      // A null record (one skip) folds with one CAS.
      await recordDeleteCompare(counting, null, t);
      expect(casCalls).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_DELETE_ENGINE_COMPARE; else process.env.OPENWOP_DELETE_ENGINE_COMPARE = prev;
      __resetPendingDeleteEngineSkips();
      __resetHostExtPersistence();
      await s.close();
    }
  });

  it('DEL-N3: held skips fold on their own (drain or shutdown); a lost CAS or a storage error keeps them held', async () => {
    const s = await openStorage('memory://');
    __resetPendingDeleteEngineSkips();
    try {
      const t = Date.parse('2026-12-02T00:00:00Z');
      for (let i = 0; i < 3; i += 1) __holdDeleteEngineSkip('t1188n3:parent');
      __holdDeleteEngineSkip('');
      // A storage that never wins the CAS: nothing folds, nothing is lost.
      const losing = new Proxy(s, {
        get(target, prop) {
          if (prop === 'kvCompareAndSwap') return async () => ({ swapped: false });
          const v: unknown = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      await flushHeldDeleteEngineSkips(losing, t);
      expect(pendingDeleteEngineSkips().get('t1188n3:parent')).toBe(3);
      // A storage that throws: the flush never throws, and the skips stay held.
      const broken = new Proxy(s, {
        get(target, prop) {
          if (prop === 'kvGet') return async () => { throw new Error('down'); };
          const v: unknown = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      await expect(flushHeldDeleteEngineSkips(broken, t)).resolves.toBeUndefined();
      expect(pendingDeleteEngineSkips().get('t1188n3:parent')).toBe(3);
      // A working storage: folded once, as incomplete evidence, with no compare counted.
      await flushHeldDeleteEngineSkips(s, t);
      expect(pendingDeleteEngineSkips().size).toBe(0);
      const sum = (await readDeleteEngineSummary(s))!;
      expect(sum.skipped).toBe(4);
      expect(sum.compares).toBe(0);
      expect(sum.byCollection['t1188n3:parent']!.incomplete).toBe(3);
      // Nothing held: no write at all.
      const before = await s.kvGet(DELETE_ENGINE_SUMMARY_KEY);
      await flushHeldDeleteEngineSkips(s, t + 1000);
      expect(await s.kvGet(DELETE_ENGINE_SUMMARY_KEY)).toBe(before);
    } finally {
      __resetPendingDeleteEngineSkips();
      await s.close();
    }
  });

  // Review M4 — the triggers and the race, each witnessed on its own.
  const passthrough = (target: Storage, prop: string | symbol): unknown => {
    const v: unknown = Reflect.get(target, prop, target);
    return typeof v === 'function' ? v.bind(target) : v;
  };

  it('DEL-N3 drain trigger: a compare that fails as the last one in flight has its skip folded when it settles', async () => {
    const s = await openStorage('memory://');
    let failSummaryReads = 1;
    const flaky = new Proxy(s, {
      get(target, prop) {
        if (prop === 'kvGet') return async (k: string) => {
          if (k === DELETE_ENGINE_SUMMARY_KEY && failSummaryReads > 0) { failSummaryReads -= 1; throw new Error('blip'); }
          return target.kvGet(k);
        };
        return passthrough(target, prop);
      },
    });
    initHostExtPersistence(flaky);
    __resetPendingDeleteEngineSkips();
    declareCollection('t1188d:lone', decl('field'));
    const prev = process.env.OPENWOP_DELETE_ENGINE_COMPARE;
    process.env.OPENWOP_DELETE_ENGINE_COMPARE = 'true';
    setEntityDeletedListener(runDeleteCompare);
    try {
      afterEntityDeleted('t1188d:lone', T, 'x1');
      await __drainDeleteEngineCompares();
      expect(failSummaryReads).toBe(0); // the compare's own fold did fail
      expect(pendingDeleteEngineSkips().size).toBe(0); // and the drain folded what it left
      const sum = (await readDeleteEngineSummary(s))!;
      expect(sum.byCollection['t1188d:lone']?.incomplete).toBe(1);
      expect(sum.skipped).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_DELETE_ENGINE_COMPARE; else process.env.OPENWOP_DELETE_ENGINE_COMPARE = prev;
      __resetPendingDeleteEngineSkips();
      __resetHostExtPersistence();
      await s.close();
    }
  });

  it('DEL-N3 shutdown: drainDeleteEngineForShutdown folds what is held through the host storage', async () => {
    const s = await openStorage('memory://');
    initHostExtPersistence(s);
    __resetPendingDeleteEngineSkips();
    try {
      __holdDeleteEngineSkip('t1188sd:c');
      __holdDeleteEngineSkip('t1188sd:c');
      await drainDeleteEngineForShutdown(Date.parse('2026-12-02T00:00:00Z'));
      expect(pendingDeleteEngineSkips().size).toBe(0);
      expect((await readDeleteEngineSummary(s))!.byCollection['t1188sd:c']?.incomplete).toBe(2);
    } finally {
      __resetPendingDeleteEngineSkips();
      __resetHostExtPersistence();
      await s.close();
    }
  });

  it('shutdown cap: when the 2 s cap wins, the skips still held or mid-fold are counted, not lost silently', async () => {
    const s = await openStorage('memory://');
    // A wedged store: every summary read hangs, so the fold never finishes.
    const wedged = new Proxy(s, {
      get(t, k, r) {
        if (k === 'kvGet') return () => new Promise<never>(() => {});
        const v: unknown = Reflect.get(t, k, r);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    initHostExtPersistence(wedged);
    __resetPendingDeleteEngineSkips();
    try {
      __holdDeleteEngineSkip('t1188cap:c');
      __holdDeleteEngineSkip('t1188cap:c');
      __holdDeleteEngineSkip('t1188cap:d');
      expect(await drainDeleteEngineWithin(30)).toEqual({ outcome: 'capped', heldSkips: 3 });
    } finally {
      __resetPendingDeleteEngineSkips();
      __resetHostExtPersistence();
      await s.close();
    }
    // A store that answers drains inside the cap and reports nothing held.
    const ok = await openStorage('memory://');
    initHostExtPersistence(ok);
    try {
      __holdDeleteEngineSkip('t1188cap:e');
      expect(await drainDeleteEngineWithin(5_000)).toEqual({ outcome: 'drained', heldSkips: 0 });
      expect((await readDeleteEngineSummary(ok))!.byCollection['t1188cap:e']?.incomplete).toBe(1);
    } finally {
      __resetPendingDeleteEngineSkips();
      __resetHostExtPersistence();
      await ok.close();
    }
  });

  it('shutdown drain failure: a drain that rejects logs the held skips and reports `failed`, never `drained`', async () => {
    __resetPendingDeleteEngineSkips();
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });
    try {
      __holdDeleteEngineSkip('t1188fail:c');
      __holdDeleteEngineSkip('t1188fail:c');
      __holdDeleteEngineSkip('t1188fail:d');
      const r = await drainDeleteEngineWithin(5_000, Date.parse('2026-12-09T00:00:00Z'), () => Promise.reject(new Error('pool gone')));
      expect(r).toEqual({ outcome: 'failed', heldSkips: 3 });
    } finally {
      write.mockRestore();
      __resetPendingDeleteEngineSkips();
    }
    const logged = lines.filter((l) => l.includes('delete_engine_shutdown_drain_failed')).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 'warn', heldSkips: 3, error: 'pool gone', capMs: 5_000 });
    expect(lines.some((l) => l.includes('delete_engine_shutdown_cap_hit'))).toBe(false);
  });

  it('DEL-N4: two folds started together count the held skips once', async () => {
    const s = await openStorage('memory://');
    __resetPendingDeleteEngineSkips();
    try {
      const t = Date.parse('2026-12-02T00:00:00Z');
      for (let i = 0; i < 5; i += 1) __holdDeleteEngineSkip('t1188n4:c');
      await Promise.all([flushHeldDeleteEngineSkips(s, t), flushHeldDeleteEngineSkips(s, t), recordDeleteCompare(s, null, t)]);
      const sum = (await readDeleteEngineSummary(s))!;
      expect(sum.byCollection['t1188n4:c']?.incomplete).toBe(5);
      expect(sum.skipped).toBe(6); // five held, plus the one null record
      expect(pendingDeleteEngineSkips().size).toBe(0);
    } finally {
      __resetPendingDeleteEngineSkips();
      await s.close();
    }
  });

  it('DEL-N5: a window stored before firstAt existed gets one at its next compare', async () => {
    const s = await openStorage('memory://');
    try {
      const t1 = Date.parse('2026-11-01T00:00:00Z');
      const t2 = Date.parse('2026-12-01T00:00:00Z');
      const fake = (collection: string): DeleteCompareResult => ({
        version: 1, collection, id: 'x', target: 'gone', complete: true, orphanReport: 'ok', references: [],
        totals: { references: 1, diffs: 0, missed: 0, refuseViolated: 0, kept: 0, ambiguous: 0, suspect: 0, notReached: 0, incomplete: 0, unverified: 0, reads: 2 },
      });
      await recordDeleteCompare(s, fake('t1188n5:c'), t1);
      // Rewrite the stored window as an older release wrote it: no firstAt.
      const raw = (await s.kvGet(DELETE_ENGINE_SUMMARY_KEY))!;
      const old = JSON.parse(raw) as { byCollection: Record<string, Record<string, unknown>> };
      delete old.byCollection['t1188n5:c']!.firstAt;
      expect((await s.kvCompareAndSwap(DELETE_ENGINE_SUMMARY_KEY, raw, JSON.stringify(old))).swapped).toBe(true);
      expect((await readDeleteEngineSummary(s))!.byCollection['t1188n5:c']?.firstAt).toBeUndefined();
      await recordDeleteCompare(s, fake('t1188n5:c'), t2);
      expect((await readDeleteEngineSummary(s))!.byCollection['t1188n5:c']?.firstAt).toBe(new Date(t2).toISOString());
    } finally {
      await s.close();
    }
  });

  it('DEL-5: a retired marker in place of the row reads as gone; unchecked targets do not zero the install-wide window', async () => {
    const tombEntries: CatalogEntryLike[] = [
      { namespace: 't:camp', declaration: decl('id-prefix', [], { rowKey: { kind: 'tenant-id', separator: '::' } }) },
      { namespace: 't:camp-run', declaration: decl('field', [{ field: 'campaignId', target: 't:camp', onDelete: 'cascade' }]) },
      { namespace: 't:nokey', declaration: decl('id-prefix') },
      { namespace: 't:nokey-child', declaration: decl('field', [{ field: 'parentId', target: 't:nokey', onDelete: 'cascade' }]) },
    ];
    const s = await trusted(tombEntries);
    await put(s, 't:camp', `${T}::cmp1`, { tenantId: T, id: 'cmp1', retired: true, successorId: 'cmp2' });
    const r = await compareDelete(s, 't:camp', T, 'cmp1', { entries: tombEntries });
    expect(r.target).toBe('gone');
    expect(r.complete).toBe(true);
    // A target whose key scheme is undeclared stays unchecked: incomplete for
    // its collection, neutral for the install-wide window.
    const u = await compareDelete(s, 't:nokey', T, 'n1', { entries: tombEntries });
    expect(u.target).toBe('unchecked');
    const now = Date.parse('2026-11-29T00:00:00Z');
    await recordDeleteCompare(s, r, now);
    await recordDeleteCompare(s, u, now);
    const sum = (await readDeleteEngineSummary(s))!;
    expect(sum.incomplete).toBe(0);
    expect(sum.completeInWindow).toBe(1);
    expect(sum.byCollection['t:nokey']).toMatchObject({ incomplete: 1, completeInWindow: 0 });
    await s.close();
  });

  it('DEL-8: on the committed catalog, every seam namespace has a resolvable target plan or sits on the allowlist', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const catalog = JSON.parse(readFileSync(join(here, '../../../docs/data-catalog.json'), 'utf8')) as { entries: CatalogEntryLike[] };
    const decls = new Map(catalog.entries.filter((e) => e.declaration).map((e) => [e.namespace, e.declaration!]));
    const names = new Set(catalog.entries.map((e) => e.namespace));
    // Every namespace a seam passes to afterEntityDeleted (crm:* expands per entity).
    const seams = ['chat:conversation', 'wfreg', 'access-orgs', 'campaign-orchestration:campaign', 'connections:connection', 'roster', 'commerce:product'];
    // Targets the engine cannot re-check on purpose, each with its reason. Empty today.
    const ALLOW: Record<string, string> = {};
    const unresolvable = seams.filter((ns) => {
      const plan = planReference('', { field: 'id', target: ns, onDelete: 'cascade' }, (n) => decls.get(n), (n) => names.has(n));
      return !(plan.kind === 'hostext' || plan.kind === 'run' || plan.kind === 'wfreg') && !(ns in ALLOW);
    });
    expect(unresolvable).toEqual([]);
    // DEL-1: every reference to a connection through `laneKey` declares the `conn:` prefix.
    const lane = catalog.entries.flatMap((e) => (e.declaration?.references ?? []).filter((r) => r.field === 'laneKey' && r.target === 'connections:connection'));
    expect(lane.length).toBe(3);
    expect(lane.every((r) => r.valuePrefix === 'conn:')).toBe(true);
  });

  it('DEL-8: SQLite parity of case (13) — the scan-bounded read honours limit, cap and the tenant stamp', async () => {
    const s = await openStorage('memory://');
    for (let i = 0; i < 4; i += 1) await put(s, 't:line', `k${i}`, { tenantId: T, parentId: 'p13s' });
    await s.kvSet('hostext:t:line:k9', JSON.stringify({ tenantId: OTHER, parentId: 'p13s' }), { ns: 't:line', tenantId: OTHER });
    await s.kvSet('hostext:t:line:sub:k0', JSON.stringify({ tenantId: T, parentId: 'p13s' }));
    const scan = s.kvScanContaining!.bind(s);
    const limited = await scan('hostext:t:line:', '"p13s"', { limit: 2, scanCap: 50 });
    expect(limited.rows.map((x) => x.key)).toEqual(['hostext:t:line:k0', 'hostext:t:line:k1']);
    // The tenant stamp narrows the range (another tenant's stamped row is out;
    // unstamped rows stay), and a child range is excluded in SQL.
    const mine = await scan('hostext:t:line:', '"p13s"', { limit: 50, scanCap: 50, tenantId: T, excludePrefixes: ['hostext:t:line:sub:'] });
    expect(mine.rows.map((x) => x.key)).toEqual(['hostext:t:line:k0', 'hostext:t:line:k1', 'hostext:t:line:k2', 'hostext:t:line:k3']);
    expect(mine.scanned).toBe(4);
    await s.close();
  });

  it('W3WF-6: a chain-backed same-id workflow reads target live, and nothing is compared', async () => {
    const root = mkdtempSync(join(tmpdir(), 'owp-1188-cb-'));
    const CHAIN = 'test.adr1188.chain-backed';
    try {
      mkdirSync(join(root, 'p'));
      writeFileSync(join(root, 'p', 'pack.json'), JSON.stringify({
        name: 'vendor.test.adr1188-cb', version: '1.0.0', kind: 'workflow-chain', engines: { openwop: '>=1.0.0 <3.0.0' },
        chains: [{ chainId: CHAIN, version: '1.0.0', label: 'cb', description: 'fixture', parameters: { type: 'object', properties: {} }, dag: { nodes: [{ id: 'a', typeId: 'core.flow.noop@1.0.0' }], edges: [] } }],
      }));
      _resetChainRegistryForTest();
      expect(loadWorkflowChainPacks({ roots: [root] }).errors).toEqual([]);
      _resetChainBackedWorkflowsForTest();
      registerChainBackedWorkflow(CHAIN);
      const wfEntries: CatalogEntryLike[] = [{ namespace: 't:wfref', declaration: decl('field', [{ field: 'workflowId', target: 'wfreg', onDelete: 'cascade' }]) }];
      const s = await trusted(wfEntries);
      await put(s, 't:wfref', 'r1', { tenantId: 't', workflowId: CHAIN });
      const r = await compareDelete(s, 'wfreg', 't', CHAIN, { entries: wfEntries });
      expect(r.target).toBe('live');
      expect(r.references).toEqual([]);
      await s.close();
    } finally {
      _resetChainBackedWorkflowsForTest();
      _resetChainRegistryForTest();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('W3WF-2: the background compare runs as the named host job, not in the request scope', async () => {
    const s = await openStorage('memory://');
    const seen: unknown[] = [];
    // Every storage read the compare makes records the database scope it ran in.
    const watching = new Proxy(s, {
      get(target, prop) {
        const v: unknown = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => { seen.push(resolveTxScope()); return Reflect.apply(v, target, a); };
      },
    });
    initHostExtPersistence(watching);
    declareCollection('t1188w:parent', decl('field'));
    declareCollection('t1188w:child', decl('field', [{ field: 'parentId', target: 't1188w:parent', onDelete: 'cascade' }]));
    const prev = process.env.OPENWOP_DELETE_ENGINE_COMPARE;
    process.env.OPENWOP_DELETE_ENGINE_COMPARE = 'true';
    setEntityDeletedListener(runDeleteCompare);
    try {
      // Fired from inside a request scope for tenant-a, the compare's reads see the host job.
      runUnderContract(2, () => afterEntityDeleted('t1188w:parent', T, 'gone-w'), () => T);
      await __drainDeleteEngineCompares();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((x) => JSON.stringify(x) === JSON.stringify({ hostJob: 'delete-engine-compare' }))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_DELETE_ENGINE_COMPARE; else process.env.OPENWOP_DELETE_ENGINE_COMPARE = prev;
      __resetHostExtPersistence();
      await s.close();
    }
  });
});
