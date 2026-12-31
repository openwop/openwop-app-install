/**
 * ADR 1191 — tenant teardown and org delete compared against a catalog walk
 * (Data A+ plan WS12 REF-5 and REF-4 step 1), COMPARE MODE.
 *
 * WHY THIS EXISTS. Tenant teardown is a hand-sequenced list of purge calls and
 * the org delete a hand-registered list of hooks. The catalog now declares
 * every store's tenant keying and references, so both lists can be generated.
 * Before anything switches over, the generated walk runs beside the hand lists
 * and reports where they differ. It must order the plan children-first, find a
 * store the hand teardown left holding rows, name a store the hand list touches
 * that the catalog does not declare, never count an unfinished read as clean,
 * never fail a teardown, record each teardown's progress, and diff the org
 * subscribers.
 *
 * The code-review pass on #6423 added: a finished teardown cannot be re-marked
 * `failed` (H1); progress records expire, the account lane stores only a hash
 * of the tenant id, and failed/stalled anon teardowns are retried (H2); the
 * store scan itself is capped (H3); an `indexed` store whose rows carry no
 * tenantId is `markers-only`, never clean (M1); an unreadable progress list is
 * `unknown`, not `ok` (M2); a heartbeat keeps a long step from reading as
 * stalled (M3); keyed-by-org hooks are covered-by-key (M4); and (8) runs on
 * the real feature registrations (M5).
 *
 * Red when: a child store is planned after its parent, a host-global store is
 * planned, or a cycle is not flagged (1); a leftover store is missed, or another
 * tenant's row counts (2); an undeclared store the hand list touched is not
 * named, or a declared one is (3); a truncated, skipped or out-of-budget read
 * counts as complete (4); the summary stops folding leftovers or the REF-5b bar
 * passes without enough complete compares (5); a compare failure reaches the
 * teardown (6); progress is not recorded, not removed on success, not kept as
 * `failed` on a throw, re-marked `failed` after `done()`, never expires, holds
 * a raw account tenant id, or a failed anon teardown is never retried (7); the
 * org-subscriber diff misses a missing, undeclared or unmapped subscriber, or
 * counts a keyed-by-org store as a diff (8); the scan is not capped (9); the
 * heartbeat writes more than once per 30 s or not at all (10).
 *
 * Written while a peer's merge train held the shared heavy slot: NOT YET RUN
 * when committed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { declarePurgeHook, type CollectionDeclaration, type PurgeHookDeclaration, type ReferenceDeclaration } from '../src/host/dataCatalog.js';
import type { CatalogEntryLike } from '../src/host/orphanScan.js';
import { initHostExtPersistence, __resetHostExtPersistence, purgeTenantHostExt, registerTenantPurgeHook } from '../src/host/hostExtPersistence.js';
import {
  planTenantTeardown, compareTenantTeardown, undeclaredTouched, recordTeardownCompare, readTeardownSummary,
  teardownDaysWithoutLeftover, startTeardownProgress, readTeardownProgress, listTeardownProgress, classifyTeardownProgress,
  runTeardownCompare, __drainTeardownCompares, sweepTeardownProgress, teardownTenantRef,
  REF5B_MIN_COMPLETE_COMPARES, TEARDOWN_STALL_MS, TEARDOWN_SUMMARY_KEY, TEARDOWN_PROGRESS_PREFIX, TEARDOWN_PROGRESS_TTL_MS,
  TEARDOWN_PROGRESS_OLD_MS, TEARDOWN_HEARTBEAT_MS, TEARDOWN_MAX_ATTEMPTS, TEARDOWN_RETRY_LEASE_MS,
  claimTeardownRetry, summarizeTeardownProgress, teardownCompareVerdict, unprobedStores,
  type TeardownCompareResult,
} from '../src/host/tenantTeardownWalk.js';
import { startRetentionSweepDaemon } from '../src/host/retentionSweepDaemon.js';
import { resolveTxScope } from '../src/storage/tenantTxContext.js';
import { runUnderContract } from '../src/storage/eventEraAdapter.js';
import { compareOrgDeletedSubscribers, planOrgDeletedSubscribers } from '../src/host/orgDeleteSubscribers.js';
import { listOrgDeletedHooks, ORG_DELETE_OWN_CASCADE } from '../src/host/accessControlService.js';
import '../src/features/orgs/invitationsService.js';
import { registerWebinarSyncOrgDeletedHook } from '../src/features/webinars/webinarSyncService.js';
import { registerProposalOrgDeletedHook } from '../src/features/cms/proposalRoutes.js';
import { registerComponentOrgDeletedHook } from '../src/features/cms/componentService.js';
import { registerReleaseOrgDeletedHook } from '../src/features/cms/releaseService.js';
import { registerSiteStateOrgDeletedHook } from '../src/features/publishing/siteStateOrgDelete.js';
import { registerLegacyMigrationOrgDeletedHook } from '../src/features/cms/pageExperimentsService.js';
import { registerAiCrawlerOrgDeletedHook } from '../src/features/analytics/feature.js';
import { registerSimulatedVisitOrgDeletedHook } from '../src/features/cms/simulatedVisitRoutes.js';
import { registerWorkspaceSsoOrgDeletedHook } from '../src/host/auth/workspaceSso.js';
import { registerOrgKeysOrgDeletedHook } from '../src/routes/byok.js';
import { pruneAbandonedAnonTenants, isLaterThan } from '../src/host/retentionSweepDaemon.js';
import { buildDataHealthReport } from '../src/features/data-health/service.js';
import type { RunRecord } from '../src/types.js';

const T = 'tenant-a';
const OTHER = 'tenant-b';

const decl = (tenantKey: CollectionDeclaration['tenantKey'], references: ReferenceDeclaration[] = [], extra: Partial<CollectionDeclaration> = {}): CollectionDeclaration => ({
  owner: 'test', description: 'a test store', tenantKey, pii: [], erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: 30 }, references, ...extra,
});

/**
 * parent <- line <- line-note; parent <- scoped; a cycle a <-> b; a host-global
 * config; references to the external `run` and `sql:things` stores; and an
 * undeclared namespace.
 */
const entries: CatalogEntryLike[] = [
  { namespace: 'w:parent', declaration: decl('field', [{ field: 'runId', target: 'run', onDelete: 'keep' }]) },
  { namespace: 'w:line', declaration: decl('indexed', [{ field: 'parentId', target: 'w:parent', onDelete: 'cascade' }]) },
  { namespace: 'w:line-note', declaration: decl('field', [{ field: 'lineId', target: 'w:line', onDelete: 'cascade' }, { field: 'thingId', target: 'sql:things', onDelete: 'unlink' }]) },
  { namespace: 'w:scoped', declaration: decl('id-prefix', [{ field: 'parentId', target: 'w:parent', onDelete: 'cascade' }], { rowKey: { kind: 'tenant-id', separator: '::' } }) },
  { namespace: 'w:cycle-a', declaration: decl('field', [{ field: 'bId', target: 'w:cycle-b', onDelete: 'unlink' }]) },
  { namespace: 'w:cycle-b', declaration: decl('field', [{ field: 'aId', target: 'w:cycle-a', onDelete: 'unlink' }]) },
  { namespace: 'w:config', declaration: decl('host-global', [], { erasure: 'not-subject-keyed' }) },
  { namespace: 'w:mystery' },
];

const put = (s: Storage, ns: string, id: string, row: Record<string, unknown>): Promise<void> => s.kvSet(`hostext:${ns}:${id}`, JSON.stringify(row));

/** One row of every planned store for `tenant`, plus the `w:line` index marker. */
async function seedTenant(s: Storage, tenant: string, tag: string): Promise<void> {
  await put(s, 'w:parent', `${tag}-p`, { tenantId: tenant, id: `${tag}-p` });
  await put(s, 'w:line', `${tag}-l`, { parentId: `${tag}-p` }); // indexed: no tenantId field
  await s.kvSet(`hostextidx:w:line:${tenant}:${tag}-l`, '1');
  await put(s, 'w:line-note', `${tag}-n`, { tenantId: tenant, lineId: `${tag}-l`, mentions: tenant });
  await put(s, 'w:scoped', `${tenant}::${tag}-s`, { parentId: `${tag}-p` });
  await put(s, 'w:cycle-a', `${tag}-a`, { tenantId: tenant });
  await put(s, 'w:cycle-b', `${tag}-b`, { tenantId: tenant });
}

/** The "hand teardown": delete every listed key. */
async function handTeardown(s: Storage, keys: string[]): Promise<void> {
  for (const k of keys) await s.kvDelete(k);
}

const ALL_OF = (tenant: string, tag: string): string[] => [
  `hostext:w:parent:${tag}-p`, `hostext:w:line:${tag}-l`, `hostextidx:w:line:${tenant}:${tag}-l`, `hostext:w:line-note:${tag}-n`,
  `hostext:w:scoped:${tenant}::${tag}-s`, `hostext:w:cycle-a:${tag}-a`, `hostext:w:cycle-b:${tag}-b`,
];

const storeOf = (r: TeardownCompareResult, store: string) => r.stores.find((x) => x.store === store);

describe('ADR 1191 — (1) the generated teardown plan', () => {
  it('lists every tenant store and its external targets, children before parents', () => {
    const plan = planTenantTeardown(entries);
    const order = plan.steps.map((s) => s.store);
    const at = (s: string): number => order.indexOf(s);
    // Host-global is never torn down per tenant; an undeclared store is reported, not planned.
    expect(order).not.toContain('w:config');
    expect(order).not.toContain('w:mystery');
    expect(plan.undeclared).toEqual(['w:mystery']);
    // Children before parents along every declared reference.
    expect(at('w:line-note')).toBeLessThan(at('w:line'));
    expect(at('w:line')).toBeLessThan(at('w:parent'));
    expect(at('w:scoped')).toBeLessThan(at('w:parent'));
    expect(at('w:parent')).toBeLessThan(at('run'));
    expect(at('w:line-note')).toBeLessThan(at('sql:things'));
    // Targets outside the feature store are planned as external steps.
    expect(plan.steps.filter((s) => s.kind === 'external').map((s) => s.store).sort()).toEqual(['run', 'sql:things']);
    // The a <-> b cycle is broken once, deterministically, and flagged.
    expect(plan.cycles).toBe(1);
    expect(plan.steps.filter((s) => s.cycle).map((s) => s.store)).toEqual(['w:cycle-a']);
    expect(planTenantTeardown(entries).steps.map((s) => s.store)).toEqual(order);
  });
});

describe('ADR 1191 — (2)-(4) compareTenantTeardown', () => {
  let s: Storage;
  beforeEach(async () => { s = await openStorage('memory://'); });
  afterEach(async () => { await s.close(); });

  it('(2) a hand teardown that forgets a store: one leftover, on that store; another tenant never counts', async () => {
    await seedTenant(s, T, 'x');
    await seedTenant(s, OTHER, 'y');
    await handTeardown(s, ALL_OF(T, 'x').filter((k) => k !== 'hostext:w:line-note:x-n'));
    const before = JSON.stringify(await s.kvList(''));
    const r = await compareTenantTeardown(s, T, { entries });
    expect(r.leftover).toEqual(['w:line-note']);
    expect(storeOf(r, 'w:line-note')).toMatchObject({ status: 'leftover', remaining: 1 });
    // Review M1: `w:line` is indexed and its rows (OTHER's are still there) carry
    // no tenantId, so only its markers could be checked: markers-only, and the
    // compare is not complete.
    expect(storeOf(r, 'w:line')).toMatchObject({ status: 'markers-only', remaining: 0 });
    expect(r.totals.markersOnly).toBe(1);
    expect(r.complete).toBe(false);
    // Read-only: no row changed.
    expect(JSON.stringify(await s.kvList(''))).toBe(before);

    // A stranded index marker is a leftover of its own; an id-prefix slice is read by key.
    await s.kvSet(`hostextidx:w:line:${T}:x-l`, '1');
    await put(s, 'w:scoped', `${T}::x-s2`, { parentId: 'x-p' });
    const r2 = await compareTenantTeardown(s, T, { entries });
    expect(r2.leftover.sort()).toEqual(['w:line', 'w:line-note', 'w:scoped']);
    expect(storeOf(r2, 'w:line')).toMatchObject({ markers: true, remaining: 0 });

    // The other tenant's full set is still there and is not T's leftover; its own compare sees it all.
    const r3 = await compareTenantTeardown(s, OTHER, { entries });
    expect(r3.leftover.sort()).toEqual(['w:cycle-a', 'w:cycle-b', 'w:line', 'w:line-note', 'w:parent', 'w:scoped']);
  });

  it('(3) stores the hand list touched that the catalog does not declare are named', async () => {
    const touched = { lane: 'account' as const, steps: ['sql-tables', 'kanban', 'durable-surfaces', 'vectors'] as const, hostextNamespaces: ['w:parent', 'w:mystery', 'gone:ns'], ghostRows: 2 };
    const u = undeclaredTouched([...entries, { namespace: 'kanban:board', declaration: decl('field') }, { namespace: 'kanban:card', declaration: decl('indexed') }], { ...touched, steps: [...touched.steps] });
    // `sql:*`, the durable keyspace and the vector mirror are outside the catalog;
    // `w:mystery` is registered but undeclared; `gone:ns` is not in the catalog;
    // ghost rows belong to no live collection. Declared stores are never named.
    expect(u).toEqual(expect.arrayContaining(['sql:*', 'hostsurf:*', 'vector:host_vectors', 'w:mystery', 'gone:ns', 'hostext:<ghost>']));
    expect(u).not.toContain('w:parent');
    expect(u).not.toContain('kanban:board');
    expect(u).not.toContain('kanban:card');
    // An external store a declared reference names (`run`, `sql:things`) is declared by it.
    expect(undeclaredTouched(entries, { lane: 'anon', steps: [], hostextNamespaces: ['run', 'sql:things'] })).toEqual([]);
    // It reaches the compare result.
    const r = await compareTenantTeardown(s, T, { entries, touched: { ...touched, steps: [...touched.steps] } });
    expect(r.undeclared).toContain('hostsurf:*');
    expect(r.lane).toBe('account');
  });

  it('(4) incomplete vs complete: a clean walk is complete; a truncated, skipped or out-of-budget one is not', async () => {
    await seedTenant(s, T, 'c');
    await handTeardown(s, ALL_OF(T, 'c'));
    const clean = await compareTenantTeardown(s, T, { entries });
    expect(clean).toMatchObject({ complete: true, leftover: [] });
    expect(clean.totals).toMatchObject({ leftover: 0, incomplete: 0, markersOnly: 0, notReached: 0, external: 2 });

    // Truncated: more rows mention the tenant than the per-store LIMIT reads, none of them T's.
    await put(s, 'w:parent', 'n1', { tenantId: OTHER, note: T });
    await put(s, 'w:parent', 'n2', { tenantId: OTHER, note: T });
    const truncated = await compareTenantTeardown(s, T, { entries, rowsPerStore: 1 });
    expect(storeOf(truncated, 'w:parent')).toMatchObject({ status: 'incomplete', truncated: true, remaining: 0 });
    expect(truncated.complete).toBe(false);

    // Skipped: a `field` row with no tenantId that mentions the tenant cannot be placed.
    const s2 = await openStorage('memory://');
    await put(s2, 'w:cycle-a', 'orphan', { note: T });
    const skipped = await compareTenantTeardown(s2, T, { entries });
    expect(storeOf(skipped, 'w:cycle-a')).toMatchObject({ status: 'incomplete', skipped: 1 });
    expect(skipped.complete).toBe(false);
    // Issue 7539: finding a row of the tenant's own beside it does not make the store read in full.
    await put(s2, 'w:cycle-a', 'mine', { tenantId: T });
    const both = await compareTenantTeardown(s2, T, { entries });
    expect(storeOf(both, 'w:cycle-a')).toMatchObject({ status: 'leftover', remaining: 1, skipped: 1 });
    expect(both.complete).toBe(false);
    await s2.close();
    // Nor does a marker, when the store's rows do not name their tenant.
    const s3 = await openStorage('memory://');
    await put(s3, 'w:line', 'l1', { note: 'no tenant field' });
    await s3.kvSet(`hostextidx:w:line:${T}:l1`, '1');
    const marked = await compareTenantTeardown(s3, T, { entries });
    expect(storeOf(marked, 'w:line')).toMatchObject({ status: 'leftover', remaining: 0, markersOnly: true });
    expect(marked.complete).toBe(false);
    await s3.close();

    // Out of budget: stores past the read budget are not reached, and the walk says so.
    const budget = await compareTenantTeardown(s, T, { entries, maxReads: 1 });
    expect(budget.totals.notReached).toBeGreaterThan(0);
    expect(budget.truncated).toBe('budget');
    expect(budget.complete).toBe(false);
    // The clock budget the same way.
    let t = 0;
    const clock = (): number => { t += 1000; return t; };
    const slow = await compareTenantTeardown(s, T, { entries, budgetMs: 1500, clock });
    expect(slow.complete).toBe(false);
    expect(slow.truncated).toBe('budget');
  });
});

describe('ADR 1191 — (5) the summary row, the REF-5b bar and Data Health', () => {
  it('folds leftovers and undeclared stores by name, restarts the window, and needs complete compares', async () => {
    const s = await openStorage('memory://');
    const base: TeardownCompareResult = {
      version: 1, lane: 'account', planned: 8, stores: [], leftover: [], undeclared: [],
      totals: { probed: 6, clean: 6, leftover: 0, incomplete: 0, markersOnly: 0, notReached: 0, external: 2, reads: 9 }, complete: true,
    };
    const day0 = Date.parse('2026-11-01T00:00:00Z');
    await recordTeardownCompare(s, { ...base, leftover: ['w:line'], undeclared: ['sql:*'] }, day0);
    const read = async () => {
      const r = await readTeardownSummary(s);
      if (!r) throw new Error('the summary row is missing');
      return r;
    };
    let sum = await read();
    expect(sum).toMatchObject({ compares: 1, withLeftover: 1, completeInWindow: 0 });
    expect(sum.byStore['w:line']).toMatchObject({ leftover: 1 });
    expect(sum.undeclared['sql:*']).toMatchObject({ count: 1 });
    // No tenant id anywhere in the row.
    expect(await s.kvGet(TEARDOWN_SUMMARY_KEY)).not.toContain(T);

    for (let i = 1; i < REF5B_MIN_COMPLETE_COMPARES; i += 1) await recordTeardownCompare(s, base, day0 + i * 1000);
    sum = await read();
    expect(sum.completeInWindow).toBe(REF5B_MIN_COMPLETE_COMPARES - 1);
    expect(teardownDaysWithoutLeftover(sum, day0 + 20 * 86_400_000)).toBe(0); // one short
    await recordTeardownCompare(s, base, day0 + 60_000);
    sum = await read();
    // The window opened at the leftover (day 0).
    expect(teardownDaysWithoutLeftover(sum, day0 + 15 * 86_400_000)).toBe(15);
    // An incomplete compare restarts the window.
    await recordTeardownCompare(s, { ...base, complete: false }, day0 + 2 * 86_400_000);
    sum = await read();
    expect(sum.completeInWindow).toBe(0);
    expect(teardownDaysWithoutLeftover(sum, day0 + 15 * 86_400_000)).toBe(0);
    // A skip is counted, never folded as a compare.
    await recordTeardownCompare(s, null, day0 + 3 * 86_400_000);
    expect((await readTeardownSummary(s))).toMatchObject({ skipped: 1, compares: REF5B_MIN_COMPLETE_COMPARES + 2 });

    const health = await buildDataHealthReport({ storage: s, now: () => new Date(day0 + 4 * 86_400_000) });
    expect(health.checks.find((c) => c.id === 'teardown-walk')).toMatchObject({
      status: 'info', code: 'leftover', params: expect.objectContaining({ withLeftover: 1, stores: 1, undeclared: 1, undeclaredStores: 'sql:*' }),
    });
    await s.close();
  });

  it('Data Health says not-run before any compare, and lists the org-subscriber check', async () => {
    const s = await openStorage('memory://');
    const health = await buildDataHealthReport({ storage: s });
    expect(health.checks.find((c) => c.id === 'teardown-walk')).toMatchObject({ status: 'info', code: 'not-run' });
    expect(health.checks.find((c) => c.id === 'teardown-progress')).toMatchObject({ status: 'ok', code: 'none' });
    expect(health.checks.find((c) => c.id === 'org-subscribers')?.status).toBe('info');
    await s.close();
  });
});

const NOW = Date.parse('2026-07-15T12:00:00.000Z');
const anonRun = (runId: string, tenantId: string, daysAgo: number): RunRecord => ({
  runId, workflowId: 'wf', tenantId, status: 'completed', inputs: {}, configurable: {}, metadata: {},
  createdAt: new Date(NOW - daysAgo * 86_400_000).toISOString(), updatedAt: new Date(NOW - daysAgo * 86_400_000).toISOString(),
});
const noopHooks = { purgeHostExt: async () => undefined, purgeToggleOverrides: async () => undefined, purgeOwnedWorkflowDefs: async () => undefined };

/** `storage` with the listed methods replaced by ones that throw. */
function breaking(storage: Storage, methods: ReadonlyArray<keyof Storage>): Storage {
  return new Proxy(storage, {
    get(target, prop) {
      if (typeof prop === 'string' && (methods as readonly string[]).includes(prop)) return async () => { throw new Error(`${prop} down`); };
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

describe('ADR 1191 — (6) a teardown never fails because of the compare', () => {
  let s: Storage;
  const prev = process.env.OPENWOP_TEARDOWN_COMPARE;
  beforeEach(async () => {
    s = await openStorage('memory://');
    initHostExtPersistence(s);
    process.env.OPENWOP_TEARDOWN_COMPARE = 'true';
  });
  afterEach(async () => {
    await __drainTeardownCompares();
    delete process.env.OPENWOP_ANON_TENANT_RETENTION_DAYS;
    if (prev === undefined) delete process.env.OPENWOP_TEARDOWN_COMPARE; else process.env.OPENWOP_TEARDOWN_COMPARE = prev;
    __resetHostExtPersistence();
    await s.close();
  });

  it('the anon lane tears down and returns normally when every compare read and the summary write throw', async () => {
    process.env.OPENWOP_ANON_TENANT_RETENTION_DAYS = '14';
    await s.insertRun(anonRun('cmp-old', 'anon:cmp', 60));
    const broken = breaking(s, ['kvListContaining', 'kvScanContaining', 'kvListPage', 'kvCompareAndSwap']);
    const torn = await pruneAbandonedAnonTenants({ storage: broken }, NOW, noopHooks);
    expect(torn).toBe(1);
    expect(await s.getRun('cmp-old')).toBeNull();
    expect(await readTeardownSummary(s)).toBeNull(); // the compare (awaited on this lane) failed quietly
  });

  it('runTeardownCompare and the progress recorder never throw, even when storage does', async () => {
    const dead = breaking(s, ['kvGet', 'kvSet', 'kvDelete', 'kvList', 'kvListPage', 'kvListContaining', 'kvScanContaining', 'kvCompareAndSwap']);
    expect(() => runTeardownCompare(dead, T, { lane: 'account', steps: ['hostext'] })).not.toThrow();
    await __drainTeardownCompares();
    const p = await startTeardownProgress(dead, T, 'account');
    await expect(p.step('sql-tables')).resolves.toBeUndefined();
    await expect(p.failed()).resolves.toBeUndefined();
    await expect(p.done()).resolves.toBeUndefined();
    expect(() => p.heartbeat()).not.toThrow();
    await expect(sweepTeardownProgress(dead)).resolves.toEqual({ expired: 0, retry: [] });
  });
});

describe('ADR 1191 — (7) the progress record', () => {
  let s: Storage;
  beforeEach(async () => { s = await openStorage('memory://'); initHostExtPersistence(s); });
  afterEach(async () => { delete process.env.OPENWOP_ANON_TENANT_RETENTION_DAYS; __resetHostExtPersistence(); await s.close(); });

  it('records each finished step with a time, is removed on success, and is kept as failed on a throw', async () => {
    let t = Date.parse('2026-11-29T10:00:00Z');
    const now = (): number => (t += 1000);
    const p = await startTeardownProgress(s, T, 'account', now);
    await p.step('usage-buckets');
    await p.step('sql-tables');
    const mid = await readTeardownProgress(s, T, 'account');
    expect(mid).toMatchObject({ lane: 'account', status: 'running', lastStep: 'sql-tables' });
    expect(mid?.steps.map((x) => x.step)).toEqual(['usage-buckets', 'sql-tables']);
    expect(mid?.steps.every((x) => typeof x.at === 'string')).toBe(true);
    // Outside the `hostext:` keyspace and with no `tenantId` field: no tenant purge reaches it.
    expect(TEARDOWN_PROGRESS_PREFIX.startsWith('hostext')).toBe(false);
    // Review H2: the account lane keys and labels the record by a HASH of the
    // tenant id; the raw id appears nowhere in the stored row or its key.
    const stored = await s.kvList(TEARDOWN_PROGRESS_PREFIX);
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(T);
    expect(JSON.stringify(stored)).not.toContain('"tenantId"');
    expect(mid?.tenant).toBe(teardownTenantRef(T, 'account'));
    expect(mid?.tenant).toMatch(/^sha256:[0-9a-f]{32}$/);
    // Grade fix TDW-1 (flipped): the expiry is fixed 30 days after the START,
    // never 30 days after the last write (which let a failing record live forever).
    expect(Date.parse(mid?.expiresAt ?? '')).toBe(Date.parse(mid?.startedAt ?? '') + TEARDOWN_PROGRESS_TTL_MS);
    expect(Date.parse(mid?.expiresAt ?? '')).not.toBe(Date.parse(mid?.updatedAt ?? '') + TEARDOWN_PROGRESS_TTL_MS);
    expect(p.ran).toEqual(['usage-buckets', 'sql-tables']);
    await p.done();
    expect(await readTeardownProgress(s, T, 'account')).toBeNull();

    const q = await startTeardownProgress(s, OTHER, 'account', now);
    await q.step('kanban');
    await q.failed();
    expect(await readTeardownProgress(s, OTHER, 'account')).toMatchObject({ status: 'failed', lastStep: 'kanban' });

    // A re-run after a crash keeps the earlier steps as history.
    const r = await startTeardownProgress(s, OTHER, 'account', now);
    await r.step('usage-buckets');
    expect((await readTeardownProgress(s, OTHER, 'account'))?.steps.map((x) => x.step)).toEqual(['kanban', 'usage-buckets']);
  });

  it('H1: after done(), neither failed() nor step() writes the record back', async () => {
    const p = await startTeardownProgress(s, T, 'account');
    await p.step('usage-buckets');
    await p.done();
    // What the route's catch does when something AFTER done() throws.
    await p.failed();
    await p.step('sql-tables');
    p.heartbeat();
    await p.done();
    expect(await readTeardownProgress(s, T, 'account')).toBeNull();
    expect(await s.kvList(TEARDOWN_PROGRESS_PREFIX)).toEqual([]);
    expect(p.ran).toEqual(['usage-buckets']);
  });

  it('LOW: a record with a bad status, time or step is dropped, never half-trusted', async () => {
    const good = { version: 1, tenant: 'anon:x', lane: 'anon', status: 'failed', startedAt: '2026-11-29T10:00:00.000Z', updatedAt: '2026-11-29T10:00:00.000Z', steps: [] };
    await s.kvSet(`${TEARDOWN_PROGRESS_PREFIX}anon:ok`, JSON.stringify(good));
    await s.kvSet(`${TEARDOWN_PROGRESS_PREFIX}anon:bad-status`, JSON.stringify({ ...good, status: 'exploded' }));
    await s.kvSet(`${TEARDOWN_PROGRESS_PREFIX}anon:bad-time`, JSON.stringify({ ...good, updatedAt: 'yesterday' }));
    await s.kvSet(`${TEARDOWN_PROGRESS_PREFIX}anon:bad-step`, JSON.stringify({ ...good, steps: [{ step: 'rm-rf', at: good.updatedAt }] }));
    await s.kvSet(`${TEARDOWN_PROGRESS_PREFIX}anon:bad-json`, '{');
    const { rows } = await listTeardownProgress(s, 100, Date.parse('2026-11-29T11:00:00Z'));
    expect(rows.map((r) => r.tenant)).toEqual(['anon:x']);
  });

  it('H2: records expire after 30 days, and the sweep deletes expired and malformed ones', async () => {
    const t0 = Date.parse('2026-11-01T10:00:00Z');
    const p = await startTeardownProgress(s, 'anon:exp', 'anon', () => t0);
    await p.failed();
    await s.kvSet(`${TEARDOWN_PROGRESS_PREFIX}anon:junk`, 'not json');
    expect((await listTeardownProgress(s, 100, t0 + TEARDOWN_PROGRESS_TTL_MS - 1)).rows).toHaveLength(1);
    // Past its expiry it is no longer listed, and the sweep deletes it.
    expect((await listTeardownProgress(s, 100, t0 + TEARDOWN_PROGRESS_TTL_MS)).rows).toEqual([]);
    const swept = await sweepTeardownProgress(s, t0 + TEARDOWN_PROGRESS_TTL_MS);
    expect(swept).toEqual({ expired: 2, retry: [] });
    expect(await s.kvList(TEARDOWN_PROGRESS_PREFIX)).toEqual([]);
  });

  it('H2: the sweep returns failed and stalled anon teardowns for retry, never account ones or running ones', async () => {
    const t0 = Date.parse('2026-11-29T10:00:00Z');
    const failed = await startTeardownProgress(s, 'anon:failed', 'anon', () => t0);
    await failed.failed();
    await startTeardownProgress(s, 'anon:stalled', 'anon', () => t0);
    await startTeardownProgress(s, 'anon:live', 'anon', () => t0 + TEARDOWN_STALL_MS);
    const acct = await startTeardownProgress(s, T, 'account', () => t0);
    await acct.failed();
    const { retry } = await sweepTeardownProgress(s, t0 + TEARDOWN_STALL_MS + 1000);
    expect(retry.sort()).toEqual(['anon:failed', 'anon:stalled']);
  });

  it('H2: the anon sweep finishes a failed teardown from its record alone, even with nothing left to enumerate', async () => {
    // The tenant has no runs and no rows: the enumerator cannot see it. Only the record can.
    const rec = await startTeardownProgress(s, 'anon:orphaned', 'anon', () => NOW - 3_600_000);
    await rec.step('owned-workflow-defs');
    await rec.failed();
    const seen: string[] = [];
    const hooks = { ...noopHooks, purgeHostExt: async (tenantId: string) => { seen.push(tenantId); } };
    // The lifecycle is OFF: the retry still runs, because the tenant is already partly deleted.
    expect(await pruneAbandonedAnonTenants({ storage: s }, NOW, hooks)).toBe(1);
    expect(seen).toEqual(['anon:orphaned']);
    expect(await readTeardownProgress(s, 'anon:orphaned', 'anon')).toBeNull();
    const audit = await s.listAudit({ actionPrefix: 'governance.retention.purged' });
    expect(audit.some((a) => (a.payload as { retried?: boolean } | undefined)?.retried === true)).toBe(true);
  });

  it('a stalled running record and a failed one are counted and shown on Data Health', async () => {
    const start = Date.parse('2026-11-29T10:00:00Z');
    const stuck = await startTeardownProgress(s, 'tenant-stuck', 'anon', () => start);
    await stuck.step('hostext');
    const live = await startTeardownProgress(s, 'tenant-live', 'account', () => start + TEARDOWN_STALL_MS);
    await live.step('sql-tables');
    // The records are dated `start`: read them on that clock, or they expire 30 days later.
    const { rows } = await listTeardownProgress(s, 100, start + TEARDOWN_STALL_MS + 1000);
    expect(classifyTeardownProgress(rows, start + TEARDOWN_STALL_MS + 1000)).toEqual({ running: 1, stalled: 1, failed: 0 });
    const health = await buildDataHealthReport({ storage: s, now: () => new Date(start + TEARDOWN_STALL_MS + 1000) });
    const check = health.checks.find((c) => c.id === 'teardown-progress');
    // DH3-1 (grade fix): the only unfinished record is an anonymous tenant, which
    // the next sweep retries, so it is a note (`retrying`), not attention. The
    // crash window is part of the finding (DH3-10), shown because one is stalled.
    expect(check).toMatchObject({ status: 'info', code: 'retrying', params: expect.objectContaining({ stalled: 1, failed: 0, running: 1, anon: 1, account: 0, old: 0, truncated: 0, recentAnon: 1, recentAccount: 0 }) });
    expect(check?.detail).toContain('next retention sweep retries');
    expect(check?.detail).toContain('15 minutes');
    expect(check?.action).toBeUndefined();
  });

  it('H2: an account record names its step; records older than 7 days are info, not attention', async () => {
    const start = Date.parse('2026-11-01T10:00:00Z');
    const acct = await startTeardownProgress(s, T, 'account', () => start);
    await acct.step('sql-tables');
    await acct.failed();
    const fresh = await buildDataHealthReport({ storage: s, now: () => new Date(start + 60_000) });
    const c1 = fresh.checks.find((c) => c.id === 'teardown-progress');
    expect(c1).toMatchObject({ status: 'attention', code: 'stalled', params: expect.objectContaining({ account: 1, accountSteps: 'sql-tables', accountFailed: 1, accountStalled: 0, recentAccount: 1 }) });
    expect(c1?.action).toContain('sql-tables');
    expect(c1?.action).toContain('partly deleted');
    // DH3-9: a FAILED record was answered with an error; the stalled wording is absent.
    expect(c1?.action).toContain('was shown an error');
    expect(c1?.action).not.toContain('without an answer');
    const later = await buildDataHealthReport({ storage: s, now: () => new Date(start + TEARDOWN_PROGRESS_OLD_MS + 60_000) });
    expect(later.checks.find((c) => c.id === 'teardown-progress')).toMatchObject({ status: 'info', code: 'stalled-old', params: expect.objectContaining({ old: 1 }) });
  });

  it('M2: a progress list that cannot be read is unknown, never ok', async () => {
    // Only the progress prefix fails; every other read of the report works.
    const broken = new Proxy(s, {
      get(target, prop) {
        const v: unknown = Reflect.get(target, prop, target);
        if (prop === 'kvListPage' || prop === 'kvList') {
          return async (prefix: string, ...rest: unknown[]) => {
            if (prefix.startsWith(TEARDOWN_PROGRESS_PREFIX)) throw new Error('progress read down');
            return typeof v === 'function' ? Reflect.apply(v, target, [prefix, ...rest]) : undefined;
          };
        }
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const health = await buildDataHealthReport({ storage: broken });
    expect(health.checks.find((c) => c.id === 'teardown-progress')).toMatchObject({ status: 'unknown', code: 'unreadable' });
  });

  it('the anon lane records its steps: removed on success, failed and kept when a purge throws', async () => {
    process.env.OPENWOP_ANON_TENANT_RETENTION_DAYS = '14';
    await s.insertRun(anonRun('pg-old', 'anon:pg', 60));
    const boom = { ...noopHooks, purgeHostExt: async () => { throw new Error('hostext purge failed'); } };
    expect(await pruneAbandonedAnonTenants({ storage: s }, NOW, boom)).toBe(0);
    expect(await readTeardownProgress(s, 'anon:pg', 'anon')).toMatchObject({ lane: 'anon', status: 'failed', lastStep: 'owned-workflow-defs' });
    expect(await pruneAbandonedAnonTenants({ storage: s }, NOW, noopHooks)).toBe(1);
    expect(await readTeardownProgress(s, 'anon:pg', 'anon')).toBeNull();
  });

  it('the anon lane reports purged namespaces through onPurged, and awaits its compare', async () => {
    process.env.OPENWOP_ANON_TENANT_RETENTION_DAYS = '14';
    const prev = process.env.OPENWOP_TEARDOWN_COMPARE;
    process.env.OPENWOP_TEARDOWN_COMPARE = 'true';
    try {
      await s.insertRun(anonRun('op-old', 'anon:op', 60));
      const hooks = {
        ...noopHooks,
        purgeHostExt: async (_t: string, opts?: { onPurged?: (ns: string, rows: number) => void }) => {
          opts?.onPurged?.('adr1191:not-in-catalog', 3);
          return { deleted: 3, ghostRows: 0, collections: 1 };
        },
      };
      expect(await pruneAbandonedAnonTenants({ storage: s }, NOW, hooks)).toBe(1);
      // No drain: the anon lane awaited the compare, so the summary is already there.
      const sum = await readTeardownSummary(s);
      expect(sum?.byLane.anon).toBe(1);
      expect(sum?.undeclared['adr1191:not-in-catalog']).toMatchObject({ count: 1 });
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_TEARDOWN_COMPARE; else process.env.OPENWOP_TEARDOWN_COMPARE = prev;
    }
  });
});

describe('ADR 1191 review — (10) the heartbeat and the onPurged path', () => {
  let s: Storage;
  beforeEach(async () => { s = await openStorage('memory://'); initHostExtPersistence(s); });
  afterEach(async () => { __resetHostExtPersistence(); await s.close(); });

  it('M3: heartbeat bumps updatedAt at most once per 30 s, and never after done()', async () => {
    let t = Date.parse('2026-11-29T10:00:00Z');
    let writes = 0;
    const counting = new Proxy(s, {
      get(target, prop) {
        const v: unknown = Reflect.get(target, prop, target);
        if (prop === 'kvSet' && typeof v === 'function') {
          return (...args: unknown[]) => { writes += 1; return Reflect.apply(v, target, args); };
        }
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const p = await startTeardownProgress(counting, 'anon:hb', 'anon', () => t);
    expect(writes).toBe(1);
    const at0 = (await readTeardownProgress(s, 'anon:hb', 'anon'))?.updatedAt;
    t += TEARDOWN_HEARTBEAT_MS - 1;
    p.heartbeat();
    await p.step('owned-workflow-defs'); // drains the write chain
    const afterStep = (await readTeardownProgress(s, 'anon:hb', 'anon'))?.updatedAt;
    expect(afterStep).toBe(new Date(t).toISOString()); // the step wrote; the early heartbeat did not
    expect(writes).toBe(2); // start + step: the early heartbeat wrote nothing
    t += 1000;
    p.heartbeat(); // 1 s after the step's write: throttled
    p.heartbeat();
    t += TEARDOWN_HEARTBEAT_MS;
    p.heartbeat(); // 31 s after: writes once
    p.heartbeat(); // and not again at the same instant
    await p.done(); // waits for the queued heartbeat, marks the record `done`, then deletes
    expect(writes).toBe(4); // + the `done` mark (review, PR #6455)
    expect(at0).toBeDefined();
    expect(await readTeardownProgress(s, 'anon:hb', 'anon')).toBeNull();
    t += TEARDOWN_HEARTBEAT_MS;
    p.heartbeat(); // after done(): nothing
    await new Promise((r) => setImmediate(r));
    expect(writes).toBe(4);
    expect(await readTeardownProgress(s, 'anon:hb', 'anon')).toBeNull();
  });

  it('M3: a heartbeat keeps a long step from reading as stalled', async () => {
    const t0 = Date.parse('2026-11-29T10:00:00Z');
    let t = t0;
    const p = await startTeardownProgress(s, 'anon:long', 'anon', () => t);
    t += TEARDOWN_STALL_MS - 1000;
    p.heartbeat(); // what onPurged does during a long hostext walk
    await new Promise((r) => setImmediate(r)); // let the fire-and-forget write land
    const rec = await readTeardownProgress(s, 'anon:long', 'anon');
    expect(rec?.updatedAt).toBe(new Date(t).toISOString());
    const later = t + 2000; // past the stall line from the START, not from the heartbeat
    expect(later - t0).toBeGreaterThan(TEARDOWN_STALL_MS);
    const { rows } = await listTeardownProgress(s, 100, later);
    expect(classifyTeardownProgress(rows, later)).toEqual({ running: 1, stalled: 0, failed: 0 });
  });

  it('LOW: a tenant purge hook that deletes rows is reported through onPurged', async () => {
    registerTenantPurgeHook('adr1191-probe', async (tenantId) => (tenantId === 'tenant-onpurged' ? 2 : 0));
    const seen: Array<[string, number]> = [];
    await purgeTenantHostExt('tenant-onpurged', { onPurged: (ns, n) => { seen.push([ns, n]); } });
    expect(seen).toContainEqual(['purge-hook:adr1191-probe', 2]);
    // A hook that deleted nothing is not reported.
    const none: string[] = [];
    await purgeTenantHostExt('tenant-other', { onPurged: (ns) => { none.push(ns); } });
    expect(none).not.toContain('purge-hook:adr1191-probe');
    // It reaches the compare's undeclared list unless its id is a declared namespace.
    expect(undeclaredTouched(entries, { lane: 'account', steps: [], hostextNamespaces: ['purge-hook:adr1191-probe', 'purge-hook:w:parent'] }))
      .toEqual(['purge-hook:adr1191-probe']);
  });

  it('ENV-N4: a purge hook that declares what it deletes is declared; a cover the catalog does not declare keeps it undeclared', () => {
    const hooks = new Map<string, PurgeHookDeclaration>([
      ['raw-probe', { id: 'raw-probe', owner: 'host', description: 'a raw kv prefix', covers: ['external:media-blobs', 'sql:analytics_event_outbox'] }],
      ['ns-probe', { id: 'ns-probe', owner: 'host', description: 'rows of a declared namespace', covers: ['w:parent'] }],
      ['bad-probe', { id: 'bad-probe', owner: 'host', description: 'names an undeclared namespace', covers: ['not:declared'] }],
      // Naming an external store or SQL table off the closed list covers nothing.
      ['forged-probe', { id: 'forged-probe', owner: 'host', description: 'names stores off the list', covers: ['external:anything', 'sql:whatever'] }],
    ]);
    const touched = { lane: 'account' as const, steps: [], hostextNamespaces: ['purge-hook:raw-probe', 'purge-hook:ns-probe', 'purge-hook:bad-probe', 'purge-hook:forged-probe', 'purge-hook:undeclared-probe'] };
    expect(undeclaredTouched(entries, touched, hooks)).toEqual(['purge-hook:bad-probe', 'purge-hook:forged-probe', 'purge-hook:undeclared-probe']);
    // The registry refuses an unusable declaration and a conflicting re-declaration.
    expect(() => declarePurgeHook({ id: 'x-envn4', owner: 'host', description: 'd', covers: [] })).toThrow(/covers names nothing/);
    expect(() => declarePurgeHook({ id: 'x-envn4', owner: 'host', description: 'd', covers: ['not a store'] })).toThrow(/is not a namespace/);
    // An external store or SQL table must be on the closed list, or the declaration fails.
    expect(() => declarePurgeHook({ id: 'x-envn4-forged', owner: 'host', description: 'd', covers: ['external:a'] })).toThrow(/PURGE_HOOK_EXTERNAL_STORES/);
    expect(() => declarePurgeHook({ id: 'x-envn4-forged', owner: 'host', description: 'd', covers: ['sql:users'] })).toThrow(/PURGE_HOOK_EXTERNAL_STORES/);
    declarePurgeHook({ id: 'x-envn4', owner: 'host', description: 'd', covers: ['external:media-blobs'] });
    declarePurgeHook({ id: 'x-envn4', owner: 'host', description: 'd', covers: ['external:media-blobs'] });
    expect(() => declarePurgeHook({ id: 'x-envn4', owner: 'host', description: 'd', covers: ['external:analytics-files'] })).toThrow(/declared twice/);
  });
});

describe('ADR 1191 review H3 — (9) the store scan is capped', () => {
  let s: Storage;
  beforeEach(async () => { s = await openStorage('memory://'); });
  afterEach(async () => { await s.close(); });

  it('kvScanContaining reads at most scanCap keys and says when it was cut', async () => {
    for (let i = 0; i < 10; i += 1) await put(s, 'w:parent', `r${i}`, { tenantId: i === 9 ? T : OTHER });
    const scan = s.kvScanContaining;
    if (!scan) throw new Error('the sqlite adapter must implement kvScanContaining');
    // The only match is the LAST key: a scan capped at 5 keys never reaches it.
    const capped = await scan.call(s, 'hostext:w:parent:', JSON.stringify(T), { limit: 10, scanCap: 5 });
    expect(capped.rows).toEqual([]);
    expect(capped.scanned).toBe(6); // read to cap + 1: more keys exist
    const whole = await scan.call(s, 'hostext:w:parent:', JSON.stringify(T), { limit: 10, scanCap: 50 });
    expect(whole.rows.map((r) => r.key)).toEqual(['hostext:w:parent:r9']);
    expect(whole.scanned).toBe(10);
  });

  it('a store whose scan hit the cap is incomplete, never clean', async () => {
    for (let i = 0; i < 10; i += 1) await put(s, 'w:parent', `r${i}`, { tenantId: OTHER });
    const r = await compareTenantTeardown(s, T, { entries, scanCap: 5 });
    expect(storeOf(r, 'w:parent')).toMatchObject({ status: 'incomplete', truncated: true });
    expect(r.complete).toBe(false);
    const whole = await compareTenantTeardown(s, T, { entries, scanCap: 50 });
    expect(storeOf(whole, 'w:parent')).toBeUndefined(); // clean stores are not listed
  });

  it('a probe that throws (a statement timeout) makes that store incomplete, not the compare', async () => {
    const timingOut = breaking(s, ['kvScanContaining']);
    const r = await compareTenantTeardown(timingOut, T, { entries });
    expect(r.totals.incomplete).toBeGreaterThan(0);
    expect(r.complete).toBe(false);
  });
});

describe('ADR 1191 — (8) the org-delete subscribers the catalog implies', () => {
  const orgEntries: CatalogEntryLike[] = [
    { namespace: 'access-orgs', declaration: decl('indexed') },
    { namespace: 'o:team', declaration: decl('field', [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }]) },
    { namespace: 'o:tagging', declaration: decl('field', [{ field: 'orgIds', target: 'access-orgs', onDelete: 'unlink' }]) },
    { namespace: 'o:invite', declaration: decl('field', [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }]) },
    { namespace: 'o:deal', declaration: decl('indexed', [{ field: 'orgId', target: 'access-orgs', onDelete: 'refuse' }]) },
    { namespace: 'o:audit', declaration: decl('indexed', [{ field: 'orgId', target: 'access-orgs', onDelete: 'keep' }]) },
    { namespace: 'o:keyed', declaration: decl('id-prefix') },
  ];

  it('generates one subscriber per cascade/unlink reference, and diffs it against the hand coverage', () => {
    expect(planOrgDeletedSubscribers(orgEntries).map((g) => g.id)).toEqual(['catalog:o:invite.orgId', 'catalog:o:tagging.orgIds', 'catalog:o:team.orgId']);
    const d = compareOrgDeletedSubscribers(orgEntries, {
      ownCascade: ['o:team'],
      hooks: [{ id: 'f.invites', collections: ['o:invite'] }, { id: 'f.keyed', collections: ['o:keyed'] }, { id: 'f.blind' }],
    });
    expect(d.covered).toEqual([{ id: 'catalog:o:invite.orgId', by: 'hook:f.invites' }, { id: 'catalog:o:team.orgId', by: 'deleteOrg' }]);
    expect(d.missing.map((m) => m.source)).toEqual(['o:tagging']);
    expect(d.undeclared).toEqual([{ hook: 'f.keyed', collection: 'o:keyed' }]);
    expect(d.unmapped).toEqual(['f.blind']);
    expect(d.refuseGuarded).toBe(1);
    expect(d.diffs).toBe(3);
    // Fully covered and declared: no diff.
    const clean = compareOrgDeletedSubscribers(orgEntries, { ownCascade: ['o:team', 'o:tagging'], hooks: [{ id: 'f.invites', collections: ['o:invite'] }] });
    expect(clean.diffs).toBe(0);
  });

  it('M4: a keyed-by-org hook collection is covered by key, never a diff', () => {
    const d = compareOrgDeletedSubscribers(orgEntries, {
      ownCascade: ['o:team', 'o:tagging'],
      hooks: [
        { id: 'f.invites', collections: ['o:invite', 'o:invite-idx'], keyedByOrg: ['o:invite-idx'] },
        { id: 'f.keyed', collections: ['o:keyed'], keyedByOrg: true },
      ],
    });
    expect(d.coveredByKey).toEqual([{ hook: 'f.invites', collection: 'o:invite-idx' }, { hook: 'f.keyed', collection: 'o:keyed' }]);
    expect(d.undeclared).toEqual([]);
    expect(d.diffs).toBe(0);
  });

  it('M5: on the committed catalog, deleteOrg plus the REAL registered hooks cover every implied subscriber', async () => {
    // The real registrations: orgs at module load, webinars, cms, publishing, workspace sign-on and org keys through the
    // functions their features' registerRoutes call.
    registerWebinarSyncOrgDeletedHook();
    registerLegacyMigrationOrgDeletedHook();
    registerSiteStateOrgDeletedHook();
    registerReleaseOrgDeletedHook();
    registerComponentOrgDeletedHook();
    registerProposalOrgDeletedHook();
    registerWorkspaceSsoOrgDeletedHook();
    registerSimulatedVisitOrgDeletedHook();
    registerAiCrawlerOrgDeletedHook();
    registerOrgKeysOrgDeletedHook();
    const hooks = listOrgDeletedHooks();
    expect(hooks.map((h) => h.id)).toEqual(expect.arrayContaining(['orgs.invitations', 'webinars.sync-state', 'cms.experiments-legacy-migration', 'workspace-sso.connection']));
    const here = dirname(fileURLToPath(import.meta.url));
    const catalog = JSON.parse(readFileSync(join(here, '../../../docs/data-catalog.json'), 'utf8')) as { entries: CatalogEntryLike[] };
    const d = compareOrgDeletedSubscribers(catalog.entries, { ownCascade: ORG_DELETE_OWN_CASCADE, hooks });
    expect(d.missing).toEqual([]);
    expect(d.unmapped).toEqual([]);
    // The six stores whose org link is in the key are covered by it, not diffs.
    expect(d.coveredByKey.map((u) => u.collection).sort()).toEqual(['auth:workspace-sso', 'experiments:legacy-migration', 'navigation-settings:config', 'orgs:invite-hashidx', 'sql:byok_secrets', 'webinars:sync-state']);
    expect(d.undeclared).toEqual([]);
    expect(d.diffs).toBe(0);
    expect(d.refuseGuarded).toBeGreaterThan(0);
    // And Data Health reads clean on them.
    const s = await openStorage('memory://');
    try {
      const health = await buildDataHealthReport({ storage: s });
      expect(health.checks.find((c) => c.id === 'org-subscribers')).toMatchObject({ code: 'clean', params: expect.objectContaining({ coveredByKey: 6, missing: 0, unmapped: 0 }) });
    } finally { await s.close(); }
  });
});

describe('ADR 1191 grade fixes (2026-11-29) — written while a peer train held the heavy slot: NOT YET RUN', () => {
  let s: Storage;
  beforeEach(async () => { s = await openStorage('memory://'); initHostExtPersistence(s); });
  afterEach(async () => {
    delete process.env.OPENWOP_ANON_TENANT_RETENTION_DAYS;
    delete process.env.OPENWOP_RETENTION_SWEEP_ENABLED;
    delete process.env.OPENWOP_TEARDOWN_REF_SECRET;
    await __drainTeardownCompares();
    __resetHostExtPersistence();
    await s.close();
  });

  it('TDW-1: the expiry is carried across a retry, and the record stops being retried after the attempt cap', async () => {
    const t0 = Date.parse('2026-11-01T10:00:00Z');
    let t = t0;
    const first = await startTeardownProgress(s, 'anon:cap', 'anon', () => t);
    await first.failed();
    const r1 = await readTeardownProgress(s, 'anon:cap', 'anon');
    expect(r1).toMatchObject({ status: 'failed', attempts: 1, expiresAt: new Date(t0 + TEARDOWN_PROGRESS_TTL_MS).toISOString() });
    for (let i = 2; i <= TEARDOWN_MAX_ATTEMPTS; i += 1) {
      t += 86_400_000; // a day later, a retry that fails again
      const again = await startTeardownProgress(s, 'anon:cap', 'anon', () => t);
      await again.failed();
    }
    const last = await readTeardownProgress(s, 'anon:cap', 'anon');
    expect(last?.attempts).toBe(TEARDOWN_MAX_ATTEMPTS);
    // The expiry never moved, so the record does expire.
    expect(last?.expiresAt).toBe(new Date(t0 + TEARDOWN_PROGRESS_TTL_MS).toISOString());
    // Out of attempts: never handed out for retry, and shown as failed-permanent.
    expect((await sweepTeardownProgress(s, t + 1000)).retry).toEqual([]);
    const { rows } = await listTeardownProgress(s, 100, t + 1000);
    expect(summarizeTeardownProgress(rows, t + 1000)).toMatchObject({ failed: 1, failedPermanent: 1 });
    // It still expires and is swept.
    expect((await sweepTeardownProgress(s, t0 + TEARDOWN_PROGRESS_TTL_MS)).expired).toBe(1);
  });

  it('TDW-1: every retry spends a batch slot, failed or not', async () => {
    for (let i = 0; i < 8; i += 1) {
      const p = await startTeardownProgress(s, `anon:fail-${i}`, 'anon', () => NOW - 3_600_000);
      await p.failed();
    }
    let tries = 0;
    const boom = { ...noopHooks, purgeHostExt: async () => { tries += 1; throw new Error('still failing'); } };
    expect(await pruneAbandonedAnonTenants({ storage: s }, NOW, boom)).toBe(0);
    expect(tries).toBe(5); // ANON_TEARDOWN_BATCH, not 8
  });

  it('TDW-2: with the opt-in flag unset, a retention tick still deletes expired progress records', async () => {
    const t0 = Date.parse('2020-01-01T00:00:00Z'); // long expired
    const p = await startTeardownProgress(s, T, 'account', () => t0);
    await p.failed();
    expect(await s.kvList(TEARDOWN_PROGRESS_PREFIX)).toHaveLength(1);
    delete process.env.OPENWOP_RETENTION_SWEEP_ENABLED;
    const daemon = startRetentionSweepDaemon({ storage: s });
    try { await daemon.tickNow(); } finally { daemon.stop(); }
    expect(await s.kvList(TEARDOWN_PROGRESS_PREFIX)).toEqual([]);
  });

  it('TDW-3: the verdict is clean only after a complete compare with no leftover; otherwise unverified', () => {
    const base = { version: 1 as const, since: 'x', updatedAt: 'x', compares: 3, withLeftover: 0, complete: 0, incomplete: 3, completeInWindow: 0, skipped: 0, byLane: {}, byStore: {}, undeclared: {}, unprobed: {} };
    expect(teardownCompareVerdict(base)).toBe('unverified');
    expect(teardownCompareVerdict({ ...base, complete: 1, completeInWindow: 1 })).toBe('clean');
    expect(teardownCompareVerdict({ ...base, complete: 1, completeInWindow: 1, withLeftover: 1 })).toBe('leftover');
  });

  it('TDW-4: the compare names the stores it did not read, and the summary keeps them by name', async () => {
    const r = await compareTenantTeardown(s, T, { entries, touched: { lane: 'account', steps: ['sql-tables', 'durable-surfaces', 'vectors', 'toggle-overrides', 'hostext'] } });
    expect(r.unprobed).toEqual(expect.arrayContaining(['run', 'sql:things', 'sql:*', 'hostsurf:*', 'vector:host_vectors', 'feature-toggle']));
    expect(r.unprobed).not.toContain('w:parent');
    await recordTeardownCompare(s, r, Date.parse('2026-11-29T00:00:00Z'));
    expect(Object.keys((await readTeardownSummary(s))?.unprobed ?? {})).toEqual(expect.arrayContaining(['sql:*', 'hostsurf:*']));
    // Pure form: no touched steps means every hand step's stores are considered.
    expect(unprobedStores(planTenantTeardown(entries), [], undefined)).toEqual(expect.arrayContaining(['workspaces:active-pref', 'access-members']));
  });

  it('TDW-5: another tenant\'s stamped rows do not spend the scan cap, and child namespaces are excluded', async () => {
    for (let i = 0; i < 10; i += 1) {
      await s.kvSet(`hostext:w:parent:o${i}`, JSON.stringify({ tenantId: OTHER, note: T }), { ns: 'w:parent', tenantId: OTHER });
    }
    await s.kvSet('hostext:w:parent:z-mine', JSON.stringify({ tenantId: T }), { ns: 'w:parent', tenantId: T });
    // Ten other-tenant rows sort first; a cap of 5 used to stop before the tenant's row.
    const r = await compareTenantTeardown(s, T, { entries, scanCap: 5 });
    expect(storeOf(r, 'w:parent')).toMatchObject({ status: 'leftover', remaining: 1, truncated: false });
  });

  it('TDW-6: a retry is claimed with a CAS lease; a second claim (another instance) is refused until it lapses', async () => {
    const t0 = Date.parse('2026-11-29T10:00:00Z');
    const p = await startTeardownProgress(s, 'anon:lease', 'anon', () => t0);
    await p.failed();
    expect(await claimTeardownRetry(s, 'anon:lease', t0, 'instance-a')).toBe(true);
    expect(await claimTeardownRetry(s, 'anon:lease', t0 + 1000, 'instance-b')).toBe(false);
    // A leased record is not handed out again by the sweep meanwhile.
    expect((await sweepTeardownProgress(s, t0 + 1000)).retry).toEqual([]);
    expect(await claimTeardownRetry(s, 'anon:lease', t0 + TEARDOWN_RETRY_LEASE_MS + 1, 'instance-b')).toBe(true);
  });

  it('TDW-N8: a claimed retry keeps its lease while it runs, renews it per step, and gives it up when it fails', async () => {
    const t0 = Date.parse('2026-11-29T12:00:00Z');
    const first = await startTeardownProgress(s, 'anon:n8', 'anon', () => t0);
    await first.failed();
    expect(await claimTeardownRetry(s, 'anon:n8', t0 + 1, 'inst-a')).toBe(true);
    let t = t0 + 2;
    const run = await startTeardownProgress(s, 'anon:n8', 'anon', () => t, { claimed: true });
    expect(await readTeardownProgress(s, 'anon:n8', 'anon')).toMatchObject({ status: 'running', leaseOwner: 'inst-a' });
    expect(await claimTeardownRetry(s, 'anon:n8', t + 1000, 'inst-b')).toBe(false);
    // A step just before the first lease ends renews it: past the first lease, the claim still holds.
    t = t0 + TEARDOWN_RETRY_LEASE_MS - 1000;
    await run.step('sql-tables');
    expect(await claimTeardownRetry(s, 'anon:n8', t0 + TEARDOWN_RETRY_LEASE_MS + 1000, 'inst-b')).toBe(false);
    t += 2000;
    await run.failed();
    const after = await readTeardownProgress(s, 'anon:n8', 'anon');
    expect(after).toMatchObject({ status: 'failed' });
    expect(after?.leaseOwner).toBeUndefined();
    expect(after?.leaseUntil).toBeUndefined();
  });

  it('TDW-6: an anon tenant active again since its teardown started is not retried', async () => {
    const started = Date.parse('2026-07-01T00:00:00Z');
    const p = await startTeardownProgress(s, 'anon:back', 'anon', () => started);
    await p.failed();
    await s.insertRun({ ...anonRun('back-new', 'anon:back', 0), createdAt: new Date(started + 86_400_000).toISOString(), updatedAt: new Date(started + 86_400_000).toISOString() });
    const seen: string[] = [];
    const hooks = { ...noopHooks, purgeHostExt: async (tenantId: string) => { seen.push(tenantId); } };
    await pruneAbandonedAnonTenants({ storage: s }, NOW, hooks);
    expect(seen).toEqual([]);
    expect(await readTeardownProgress(s, 'anon:back', 'anon')).toMatchObject({ status: 'failed' });
  });

  it('TDW-8: a Postgres-rendered run time later the same day counts as activity (instants, not strings)', async () => {
    const started = Date.parse('2026-11-30T09:00:00Z');
    const p = await startTeardownProgress(s, 'anon:pgfmt', 'anon', () => started);
    await p.failed();
    // What `max(created_at)::text` gives on Postgres: a space, not 'T'. As a
    // string it sorts BELOW '2026-11-30T09:00:00.000Z', which read as inactive.
    const pgLater = '2026-11-30 14:00:00+00';
    let lastRun = pgLater;
    expect(pgLater > new Date(started).toISOString()).toBe(false);
    expect(isLaterThan(pgLater, new Date(started).toISOString())).toBe(true);
    expect(isLaterThan('2026-11-30 08:00:00+00', new Date(started).toISOString())).toBe(false);
    expect(isLaterThan('not a time', new Date(started).toISOString())).toBe(true);
    const pgShaped = new Proxy(s, {
      get(target, prop) {
        if (prop === 'listTenantActivity') {
          return async () => [{ tenantId: 'anon:pgfmt', firstRunAt: '2026-06-01 00:00:00+00', lastHumanRunAt: lastRun, lastChatAt: null }];
        }
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === 'function' ? (...a: unknown[]) => Reflect.apply(v, target, a) : v;
      },
    });
    const seen: string[] = [];
    const hooks = { ...noopHooks, purgeHostExt: async (tenantId: string) => { seen.push(tenantId); } };
    await pruneAbandonedAnonTenants({ storage: pgShaped }, started + 6 * 3_600_000, hooks);
    expect(seen).toEqual([]);
    expect(await readTeardownProgress(s, 'anon:pgfmt', 'anon')).toMatchObject({ status: 'failed' });
    // Control: the same shape BEFORE the teardown started is retried.
    lastRun = '2026-11-30 08:00:00+00';
    await pruneAbandonedAnonTenants({ storage: pgShaped }, started + 6 * 3_600_000, hooks);
    expect(seen).toEqual(['anon:pgfmt']);
  });

  it('TDW-N1: a claim counts the attempt, so a retry that keeps crashing mid-step stops being retried', async () => {
    const t0 = Date.parse('2026-11-01T10:00:00Z');
    const first = await startTeardownProgress(s, 'anon:crash', 'anon', () => t0);
    await first.failed(); // attempts 1
    let t = t0;
    for (let i = 2; i <= TEARDOWN_MAX_ATTEMPTS; i += 1) {
      t += TEARDOWN_RETRY_LEASE_MS + TEARDOWN_STALL_MS + 1000;
      expect(await claimTeardownRetry(s, 'anon:crash', t, `inst-${i}`)).toBe(true);
      // The retry starts and then the instance dies: no failed(), no done().
      await startTeardownProgress(s, 'anon:crash', 'anon', () => t, { claimed: true });
      expect((await readTeardownProgress(s, 'anon:crash', 'anon'))?.attempts).toBe(i);
    }
    t += TEARDOWN_RETRY_LEASE_MS + TEARDOWN_STALL_MS + 1000;
    expect(await claimTeardownRetry(s, 'anon:crash', t, 'inst-last')).toBe(false);
    expect((await sweepTeardownProgress(s, t)).retry).toEqual([]);
    const { rows } = await listTeardownProgress(s, 100, t);
    expect(summarizeTeardownProgress(rows, t)).toMatchObject({ failedPermanent: 1 });
    // A claimed run that then fails is not counted twice.
    const other = await startTeardownProgress(s, 'anon:once', 'anon', () => t0);
    await other.failed();
    expect(await claimTeardownRetry(s, 'anon:once', t0 + 1, 'x')).toBe(true);
    const rerun = await startTeardownProgress(s, 'anon:once', 'anon', () => t0 + 2, { claimed: true });
    await rerun.failed();
    expect((await readTeardownProgress(s, 'anon:once', 'anon'))?.attempts).toBe(2);
  });

  it('TDW-N2: an unfinished anon record leaves an audit tombstone before it expires', async () => {
    const t0 = Date.parse('2026-10-01T10:00:00Z');
    const p = await startTeardownProgress(s, 'anon:gone', 'anon', () => t0);
    await p.step('hostext');
    await p.failed();
    expect((await sweepTeardownProgress(s, t0 + TEARDOWN_PROGRESS_TTL_MS)).expired).toBe(1);
    const audit = await s.listAudit({ actionPrefix: 'governance.retention.abandoned' });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).toContain('anon:gone');
    // While the tombstone cannot be written the record is kept.
    const q = await startTeardownProgress(s, 'anon:kept', 'anon', () => t0);
    await q.failed();
    const noAudit = new Proxy(s, {
      get(target, prop) {
        if (prop === 'appendAudit') return async () => { throw new Error('audit down'); };
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === 'function' ? (...a: unknown[]) => Reflect.apply(v, target, a) : v;
      },
    });
    expect((await sweepTeardownProgress(noAudit, t0 + TEARDOWN_PROGRESS_TTL_MS)).expired).toBe(0);
    expect(await readTeardownProgress(s, 'anon:kept', 'anon')).not.toBeNull();
  });

  it('TDW-N2 review (PR #6455): the tombstone is claimed by CAS, written once, and never for a finished or live teardown', async () => {
    const t0 = Date.parse('2026-10-01T10:00:00Z');
    const expiry = t0 + TEARDOWN_PROGRESS_TTL_MS;
    const failing = (target: Storage, method: 'kvDelete' | 'appendAudit'): Storage => new Proxy(target, {
      get(tg, prop) {
        if (prop === method) return async () => { throw new Error(`${method} down`); };
        const v: unknown = Reflect.get(tg, prop, tg);
        return typeof v === 'function' ? (...a: unknown[]) => Reflect.apply(v, tg, a) : v;
      },
    });
    const abandoned = async (): Promise<number> => (await s.listAudit({ actionPrefix: 'governance.retention.abandoned' })).length;

    // (a) Audited, then the delete fails: the next pass deletes it without a second audit.
    const a = await startTeardownProgress(s, 'anon:twice', 'anon', () => t0);
    await a.failed();
    expect((await sweepTeardownProgress(failing(s, 'kvDelete'), expiry)).expired).toBe(0);
    expect(await abandoned()).toBe(1);
    expect((await readTeardownProgress(s, 'anon:twice', 'anon'))?.tombstonedAt).toBeDefined();
    expect((await sweepTeardownProgress(s, expiry + 1000)).expired).toBe(1);
    expect(await abandoned()).toBe(1);
    expect(await readTeardownProgress(s, 'anon:twice', 'anon')).toBeNull();

    // A failed audit takes the marker back off, so the next pass audits it.
    const k = await startTeardownProgress(s, 'anon:retry-audit', 'anon', () => t0);
    await k.failed();
    expect((await sweepTeardownProgress(failing(s, 'appendAudit'), expiry)).expired).toBe(0);
    expect((await readTeardownProgress(s, 'anon:retry-audit', 'anon'))?.tombstonedAt).toBeUndefined();
    expect((await sweepTeardownProgress(s, expiry)).expired).toBe(1);
    expect(await abandoned()).toBe(2);

    // (b) A finished teardown whose delete failed: `done`, never audited, never retried or listed.
    const b = await startTeardownProgress(failing(s, 'kvDelete'), 'anon:finished', 'anon', () => t0);
    await b.step('hostext');
    await b.done();
    expect(await readTeardownProgress(s, 'anon:finished', 'anon')).toMatchObject({ status: 'done' });
    expect((await listTeardownProgress(s, 100, t0 + 1000)).rows).toEqual([]);
    expect(await claimTeardownRetry(s, 'anon:finished', t0 + TEARDOWN_STALL_MS + 1000)).toBe(false);
    const swept = await sweepTeardownProgress(s, expiry);
    expect(swept.retry).toEqual([]);
    expect(swept.expired).toBe(1);
    expect(await abandoned()).toBe(2);
    expect(await readTeardownProgress(s, 'anon:finished', 'anon')).toBeNull();

    // (c) Expired but written within the stall window: it may still be running, so it is left alone.
    let clock = t0;
    const c = await startTeardownProgress(s, 'anon:live', 'anon', () => clock);
    clock = expiry - 1000;
    await c.step('hostext');
    expect((await sweepTeardownProgress(s, expiry + 1000)).expired).toBe(0);
    expect(await abandoned()).toBe(2);
    expect(await readTeardownProgress(s, 'anon:live', 'anon')).not.toBeNull();
  });

  it('TDW-N4: an account deletion that failed five times is not counted as a failed-permanent anon teardown', async () => {
    const t0 = Date.parse('2026-11-01T10:00:00Z');
    for (let i = 0; i < TEARDOWN_MAX_ATTEMPTS; i += 1) {
      const p = await startTeardownProgress(s, T, 'account', () => t0 + i);
      await p.failed();
    }
    const { rows } = await listTeardownProgress(s, 100, t0 + 10);
    expect(summarizeTeardownProgress(rows, t0 + 10)).toMatchObject({ failedPermanent: 0, account: 1, anon: 0 });
  });

  it('TDW-N7: the sweep pages past the first 100 records, so anon keys cannot hide the rest', async () => {
    const t0 = Date.parse('2026-11-29T10:00:00Z');
    for (let i = 0; i < 105; i += 1) {
      const p = await startTeardownProgress(s, `anon:p${String(i).padStart(3, '0')}`, 'anon', () => t0);
      await p.failed();
    }
    const r = await sweepTeardownProgress(s, t0 + 1000, 100);
    expect(r.retry).toHaveLength(105);
    expect(r.retry).toContain('anon:p104');
  });

  it('TDW-N7 review (PR #6455): Data Health reads every page, so 105 anon records cannot hide the account ones', async () => {
    const t0 = Date.parse('2026-11-29T10:00:00Z');
    for (let i = 0; i < 105; i += 1) {
      const p = await startTeardownProgress(s, `anon:d${String(i).padStart(3, '0')}`, 'anon', () => t0);
      await p.failed();
    }
    for (const u of ['user:acc-1', 'user:acc-2']) {
      const p = await startTeardownProgress(s, u, 'account', () => t0);
      await p.failed();
    }
    const listed = await listTeardownProgress(s, 100, t0 + 1000);
    expect(listed.rows).toHaveLength(107);
    expect(listed.truncated).toBe(false);
    expect(summarizeTeardownProgress(listed.rows, t0 + 1000)).toMatchObject({ anon: 105, account: 2 });
    const health = await buildDataHealthReport({ storage: s, now: () => new Date(t0 + 1000) });
    expect(health.checks.find((c) => c.id === 'teardown-progress')).toMatchObject({ params: expect.objectContaining({ anon: 105, account: 2, accountFailed: 2, truncated: 0 }) });
  });

  it('TDW-7: with a host secret the account reference is keyed, so the uid alone does not give it', () => {
    delete process.env.OPENWOP_TEARDOWN_REF_SECRET;
    const prevSession = process.env.OPENWOP_SESSION_SECRET;
    delete process.env.OPENWOP_SESSION_SECRET;
    try {
      const plain = teardownTenantRef('user:u1', 'account');
      process.env.OPENWOP_TEARDOWN_REF_SECRET = 'a-host-secret-of-reasonable-length';
      const keyed = teardownTenantRef('user:u1', 'account');
      expect(keyed).toMatch(/^sha256:[0-9a-f]{32}$/);
      expect(keyed).not.toBe(plain);
      expect(teardownTenantRef('anon:x', 'anon')).toBe('anon:x');
    } finally {
      if (prevSession === undefined) delete process.env.OPENWOP_SESSION_SECRET; else process.env.OPENWOP_SESSION_SECRET = prevSession;
    }
  });

  it('TDW-N5: after a secret rotation the account record is found under its old key and moved', async () => {
    const prevRef = process.env.OPENWOP_TEARDOWN_REF_SECRET;
    const prevOld = process.env.OPENWOP_TEARDOWN_REF_PREVIOUS_SECRET;
    try {
      process.env.OPENWOP_TEARDOWN_REF_SECRET = 'secret-before-the-rotation-000';
      delete process.env.OPENWOP_TEARDOWN_REF_PREVIOUS_SECRET;
      const first = await startTeardownProgress(s, 'user:rot', 'account');
      await first.step('owned-workflow-defs');
      await first.failed();
      const oldKeys = (await s.kvList(TEARDOWN_PROGRESS_PREFIX)).map((i) => i.key);
      expect(oldKeys).toHaveLength(1);
      // Rotated, with no previous secret: the record is not found (the stranding this fixes).
      process.env.OPENWOP_TEARDOWN_REF_SECRET = 'secret-after-the-rotation-1111';
      expect(await readTeardownProgress(s, 'user:rot', 'account')).toBeNull();
      // Rotated, with the previous secret set: found, then moved by the next start.
      process.env.OPENWOP_TEARDOWN_REF_PREVIOUS_SECRET = 'secret-before-the-rotation-000';
      expect(await readTeardownProgress(s, 'user:rot', 'account')).toMatchObject({ status: 'failed', attempts: 1 });
      // A move whose first write fails keeps the old record (review of #7806):
      // deleting it then would leave no record of an unfinished erasure.
      const setSpy = vi.spyOn(s, 'kvSet').mockRejectedValueOnce(new Error('kv down'));
      await startTeardownProgress(s, 'user:rot', 'account');
      setSpy.mockRestore();
      expect((await s.kvList(TEARDOWN_PROGRESS_PREFIX)).map((i) => i.key)).toEqual(oldKeys);
      expect(await readTeardownProgress(s, 'user:rot', 'account')).toMatchObject({ status: 'failed', attempts: 1 });
      const again = await startTeardownProgress(s, 'user:rot', 'account');
      const keys = (await s.kvList(TEARDOWN_PROGRESS_PREFIX)).map((i) => i.key);
      expect(keys).toHaveLength(1);
      expect(keys[0]).not.toBe(oldKeys[0]);
      const moved = await readTeardownProgress(s, 'user:rot', 'account');
      expect(moved).toMatchObject({ status: 'running', attempts: 1, tenant: teardownTenantRef('user:rot', 'account') });
      expect(moved?.steps.map((x) => x.step)).toEqual(['owned-workflow-defs']);
      await again.done();
    } finally {
      if (prevRef === undefined) delete process.env.OPENWOP_TEARDOWN_REF_SECRET; else process.env.OPENWOP_TEARDOWN_REF_SECRET = prevRef;
      if (prevOld === undefined) delete process.env.OPENWOP_TEARDOWN_REF_PREVIOUS_SECRET; else process.env.OPENWOP_TEARDOWN_REF_PREVIOUS_SECRET = prevOld;
    }
  });

  it('W3WF-3: a wfreg definition still stored after its ownership row went is a leftover', async () => {
    await s.kvSet('wfreg:wf-left', JSON.stringify({ workflowId: 'wf-left', nodes: [] }));
    const r = await compareTenantTeardown(s, T, { entries, touched: { lane: 'account', steps: ['owned-workflow-defs'], ownedWorkflowIds: ['wf-left', 'wf-gone'] } });
    expect(r.leftover).toContain('wfreg');
    expect(storeOf(r, 'wfreg')).toMatchObject({ status: 'leftover', remaining: 1 });
    expect(r.unprobed).not.toContain('wfreg');
    // Without the ids, wfreg is named as not probed rather than read as clean.
    const blind = await compareTenantTeardown(s, T, { entries, touched: { lane: 'account', steps: ['owned-workflow-defs'] } });
    expect(blind.leftover).not.toContain('wfreg');
    expect(blind.unprobed).toContain('wfreg');
  });

  it('W3WF-2: the account-lane compare runs as the named host job, not in the request scope', async () => {
    const prev = process.env.OPENWOP_TEARDOWN_COMPARE;
    process.env.OPENWOP_TEARDOWN_COMPARE = 'true';
    const seen: unknown[] = [];
    const watching = new Proxy(s, {
      get(target, prop) {
        const v: unknown = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => { seen.push(resolveTxScope()); return Reflect.apply(v, target, a); };
      },
    });
    try {
      runUnderContract(2, () => runTeardownCompare(watching, T, { lane: 'account', steps: ['hostext'] }), () => T);
      await __drainTeardownCompares();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((x) => JSON.stringify(x) === JSON.stringify({ hostJob: 'teardown-compare' }))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_TEARDOWN_COMPARE; else process.env.OPENWOP_TEARDOWN_COMPARE = prev;
    }
  });
});
