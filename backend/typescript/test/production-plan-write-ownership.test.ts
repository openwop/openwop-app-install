/**
 * Chosen-id ownership + ADR 0728/PIC-3 service-snapshot writes. SOURCE PROPOSAL;
 * native qualification UNRUN. Uses actual memory SQLite, collection and service.
 * Only real storage-leaf reads are paused; CAS results are never fabricated.
 * Observe primary/index BEFORE list reads can self-heal a losing marker.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage, type Storage } from '../src/storage/index.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { getPlan, listPlans, savePlan, transitionPlan, type ProductionPlan } from '../src/features/production/productionService.js';
import { OpenwopError } from '../src/types.js';

const OWNER = { tenantId: 'plan-owner', orgId: 'owner-org' };
const ID = 'pln:chosen-owner';
const KEY = `hostext:production:plan:${ID}`;
const input = (tenantId = OWNER.tenantId, orgId = OWNER.orgId, strategySummary = 'Owner content') => ({ tenantId, orgId, planId: ID, strategySummary, recommendations: [] });
const WRITERS = [
  ['another tenant', 'plan-writer', 'writer-org'],
  ['another org in the same tenant', OWNER.tenantId, 'writer-org'],
] as const;

let storage: Storage | undefined;
let releases: (() => void)[];
let restores: (() => void)[];
let pending: Promise<unknown>[];
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

function deferred<T>() {
  const state: { resolve?: (value: T) => void } = {};
  const promise = new Promise<T>((resolve) => { state.resolve = resolve; });
  if (!state.resolve) throw new Error('fixture: promise resolver was not initialized');
  return { promise, resolve: state.resolve };
}

function currentStorage(): Storage {
  const current = storage;
  if (!current) throw new Error('fixture: memory storage is not initialized');
  return current;
}

function requiredItem<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`fixture: missing read gate ${index}`);
  return item;
}

/** Capture domain outcomes immediately; every case asserts the actual outcome. */
function track<T>(p: Promise<T>): Promise<Outcome<T>> {
  const result = p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
  pending.push(result);
  return result;
}

/** Pause AFTER SQLite returned each actual primary value, not a fake scoped read. */
function pauseReads(count: number) {
  const current = currentStorage();
  const original = current.kvGet;
  const realGet = original.bind(current);
  const gates = Array.from({ length: count }, () => ({ entered: deferred<string | null>(), resume: deferred<void>() }));
  let at = 0;
  current.kvGet = async (key) => {
    const value = await realGet(key);
    if (key === KEY && at < gates.length) {
      const gate = requiredItem(gates, at);
      at += 1;
      gate.entered.resolve(value);
      await gate.resume.promise;
    }
    return value;
  };
  releases.push(...gates.map((g) => () => g.resume.resolve(undefined)));
  restores.push(() => { current.kvGet = original; });
  return gates;
}

async function observed(writerTenant: string) {
  const current = currentStorage();
  const ownerIndex = [...await current.kvList(`hostextidx:production:plan:${OWNER.tenantId}:`)].sort((a, b) => a.key.localeCompare(b.key));
  const writerIndex = [...await current.kvList(`hostextidx:production:plan:${writerTenant}:`)].sort((a, b) => a.key.localeCompare(b.key));
  return { primary: await current.kvGet(KEY), ownerIndex, writerIndex };
}

function expectNotFound(result: Outcome<ProductionPlan>) {
  expect(result.ok, 'chosen foreign id must refuse, not return a replacement').toBe(false);
  if (result.ok) throw new Error('The ownership assertion above must fail first.');
  expect(result.error).toBeInstanceOf(OpenwopError);
  if (!(result.error instanceof OpenwopError)) throw result.error;
  expect({ code: result.error.code, httpStatus: result.error.httpStatus, message: result.error.message, details: result.error.details }).toEqual({
    code: 'not_found', httpStatus: 404, message: 'Production plan not found.', details: { planId: ID },
  });
}

beforeEach(async () => {
  storage = undefined;
  __resetHostExtPersistence();
  releases = []; restores = []; pending = [];
  const opened = await openStorage('memory://');
  storage = opened;
  initHostExtPersistence(opened);
});

afterEach(async () => {
  const current = storage;
  try {
    for (const release of releases) release();
    await Promise.all(pending);
    for (const restore of restores.reverse()) restore();
  } finally {
    try { if (current) await current.close(); }
    finally { storage = undefined; __resetHostExtPersistence(); }
  }
});

describe('ProductionPlan chosen-id ownership and atomic service writes', () => {
  it.each(WRITERS)('sequential collision from %s is uniformly not-found and preserves owner primary/index', async (_label, tenantId, orgId) => {
    await savePlan(input());
    const approved = await transitionPlan(OWNER.tenantId, OWNER.orgId, ID, 'approved', 'owner-human');
    expect(approved).toMatchObject({ status: 'approved', updatedBy: 'owner-human', strategySummary: 'Owner content' });
    expect(await getPlan(tenantId, orgId, ID), 'foreign row is already hidden on reads').toBeNull();
    const own = await savePlan({ ...input(tenantId, orgId, 'Own positive'), planId: 'pln:writer-positive' });
    expect(await getPlan(tenantId, orgId, own.planId), 'writer can create/read its own fresh id').toEqual(own);
    await listPlans(OWNER.tenantId, OWNER.orgId); await listPlans(tenantId, orgId);
    const before = await observed(tenantId);
    const outcome = await track(savePlan(input(tenantId, orgId, 'Attempted foreign replacement')));
    const after = await observed(tenantId);
    expect(after, 'raw owner primary/index remain unchanged before any self-healing list').toStrictEqual(before);
    expectNotFound(outcome);
    expect(await getPlan(OWNER.tenantId, OWNER.orgId, ID)).toStrictEqual(approved);
    expect(await getPlan(tenantId, orgId, ID)).toBeNull();
    expect((await listPlans(OWNER.tenantId, OWNER.orgId)).map((p) => p.planId)).toContain(ID);
    expect((await listPlans(tenantId, orgId)).map((p) => p.planId)).not.toContain(ID);
  });

  it('same owner retains generated create, explicit draft update, approved retry/refusal and sequential transitions', async () => {
    const created = await savePlan({ ...OWNER, strategySummary: 'First', recommendations: [] });
    expect(created.planId).toMatch(/^pln:/);
    const updated = await savePlan({ ...OWNER, planId: created.planId, strategySummary: 'Second', recommendations: [] });
    expect(updated).toMatchObject({ planId: created.planId, status: 'draft', strategySummary: 'Second', generatedAt: created.generatedAt });
    await transitionPlan(OWNER.tenantId, OWNER.orgId, created.planId, 'approved', 'owner-human');
    const retried = await savePlan({ ...OWNER, planId: created.planId, strategySummary: 'Second', recommendations: [] });
    expect(retried).toMatchObject({ status: 'approved', strategySummary: 'Second', generatedAt: created.generatedAt });
    const before = await getPlan(OWNER.tenantId, OWNER.orgId, created.planId);
    await expect(savePlan({ ...OWNER, planId: created.planId, strategySummary: 'Unapproved replacement', recommendations: [] })).rejects.toMatchObject({ code: 'conflict', details: { reason: 'plan_not_draft' } });
    expect(await getPlan(OWNER.tenantId, OWNER.orgId, created.planId)).toStrictEqual(before);
    expect(await transitionPlan(OWNER.tenantId, OWNER.orgId, created.planId, 'in_production', 'owner-human')).toMatchObject({ status: 'in_production', strategySummary: 'Second' });
    expect(await transitionPlan(OWNER.tenantId, OWNER.orgId, created.planId, 'completed', 'owner-human')).toMatchObject({ status: 'completed', strategySummary: 'Second' });
  });

  it.each(WRITERS)('two real absent reads: the losing creator from %s cannot adopt the winning owner', async (_label, tenantId, orgId) => {
    await listPlans(OWNER.tenantId, OWNER.orgId); await listPlans(tenantId, orgId);
    const gates = pauseReads(2);
    const a = requiredItem(gates, 0);
    const b = requiredItem(gates, 1);
    const first = track(savePlan(input()));
    expect(await a.entered.promise, 'owner actually captured absent SQLite primary').toBeNull();
    const second = track(savePlan(input(tenantId, orgId, 'Losing foreign create')));
    expect(await b.entered.promise, 'writer actually captured the same absent primary').toBeNull();
    a.resume.resolve(undefined);
    expect(await first).toMatchObject({ ok: true, value: { tenantId: OWNER.tenantId, orgId: OWNER.orgId } });
    const approved = await transitionPlan(OWNER.tenantId, OWNER.orgId, ID, 'approved', 'winner-human');
    expect(approved).toMatchObject({ status: 'approved', updatedBy: 'winner-human' });
    const beforeLoser = await observed(tenantId);
    b.resume.resolve(undefined);
    const outcome = await second;
    const afterLoser = await observed(tenantId);
    expect(afterLoser, 'the real losing CAS repairs its marker without rewriting the winner').toStrictEqual(beforeLoser);
    expectNotFound(outcome);
    expect(await getPlan(OWNER.tenantId, OWNER.orgId, ID)).toStrictEqual(approved);
    expect(await getPlan(tenantId, orgId, ID)).toBeNull();
  });

  it('same-owner concurrent creates revalidate into the documented draft upsert instead of a blanket refusal', async () => {
    const gates = pauseReads(2);
    const a = requiredItem(gates, 0);
    const b = requiredItem(gates, 1);
    const first = track(savePlan(input()));
    expect(await a.entered.promise).toBeNull();
    const second = track(savePlan(input(OWNER.tenantId, OWNER.orgId, 'Second draft intent')));
    expect(await b.entered.promise).toBeNull();
    a.resume.resolve(undefined);
    expect(await first).toMatchObject({ ok: true, value: { status: 'draft', strategySummary: 'Owner content' } });
    const created = await getPlan(OWNER.tenantId, OWNER.orgId, ID);
    expect(created).not.toBeNull();
    b.resume.resolve(undefined);
    expect(await second).toMatchObject({ ok: true, value: { status: 'draft', strategySummary: 'Second draft intent', generatedAt: created?.generatedAt } });
    expect(await getPlan(OWNER.tenantId, OWNER.orgId, ID)).toMatchObject({ tenantId: OWNER.tenantId, orgId: OWNER.orgId, status: 'draft', strategySummary: 'Second draft intent', generatedAt: created?.generatedAt });
    expect((await listPlans(OWNER.tenantId, OWNER.orgId)).map((p) => p.planId)).toEqual([ID]);
  });

  it('a draft save captured before approval cannot drop that approval or replace its content', async () => {
    await savePlan(input());
    const raw = await currentStorage().kvGet(KEY);
    const gate = requiredItem(pauseReads(1), 0);
    const saving = track(savePlan(input(OWNER.tenantId, OWNER.orgId, 'Late draft replacement')));
    expect(await gate.entered.promise, 'save captured the real draft').toBe(raw);
    const approved = await transitionPlan(OWNER.tenantId, OWNER.orgId, ID, 'approved', 'owner-human');
    expect(approved).toMatchObject({ status: 'approved', strategySummary: 'Owner content' });
    const before = await observed(OWNER.tenantId);
    gate.resume.resolve(undefined);
    const outcome = await saving;
    const after = await observed(OWNER.tenantId);
    expect(after, 'the already approved primary/index cannot be overwritten by the stale save').toStrictEqual(before);
    expect(outcome).toMatchObject({ ok: false, error: { code: 'conflict', httpStatus: 409, details: { reason: 'plan_not_draft' } } });
    expect(await getPlan(OWNER.tenantId, OWNER.orgId, ID)).toStrictEqual(approved);
  });

  it('a captured transition cannot approve a later draft; a new reviewed request can', async () => {
    await savePlan(input());
    const raw = await currentStorage().kvGet(KEY);
    const gate = requiredItem(pauseReads(1), 0);
    const approving = track(transitionPlan(OWNER.tenantId, OWNER.orgId, ID, 'approved', 'owner-human'));
    expect(await gate.entered.promise, 'transition captured the real original draft').toBe(raw);
    const latest = await savePlan(input(OWNER.tenantId, OWNER.orgId, 'New draft to review'));
    expect(latest).toMatchObject({ status: 'draft', strategySummary: 'New draft to review' });
    const before = await observed(OWNER.tenantId);
    gate.resume.resolve(undefined);
    const outcome = await approving;
    const after = await observed(OWNER.tenantId);
    expect(after, 'the captured transition cannot resurrect the older primary').toStrictEqual(before);
    expect(outcome).toMatchObject({ ok: false, error: { code: 'conflict', httpStatus: 409, details: { reason: 'plan_write_contended' } } });
    expect(await getPlan(OWNER.tenantId, OWNER.orgId, ID)).toStrictEqual(latest);
    // Explicit new request, after observing the new content, not an automatic retry.
    expect(await transitionPlan(OWNER.tenantId, OWNER.orgId, ID, 'approved', 'owner-human')).toMatchObject({ status: 'approved', strategySummary: 'New draft to review', updatedBy: 'owner-human' });
  });

  it('three actual CAS losses to genuine concurrent service writes refuse without a blind fallback', async () => {
    await savePlan(input());
    const current = currentStorage();
    const original = current.kvCompareAndSwap;
    const realCAS = original.bind(current);
    let injecting = false;
    let attempts = 0;
    const swaps: boolean[] = [];
    current.kvCompareAndSwap = async (key, expected, next) => {
      const target = key === KEY && !injecting;
      if (target) {
        attempts += 1;
        injecting = true;
        try { await savePlan(input(OWNER.tenantId, OWNER.orgId, `Concurrent content ${attempts}`)); }
        finally { injecting = false; }
      }
      const result = await realCAS(key, expected, next);
      if (target) swaps.push(result.swapped);
      return result;
    };
    restores.push(() => { current.kvCompareAndSwap = original; });
    await expect(savePlan(input(OWNER.tenantId, OWNER.orgId, 'Wanted replacement'))).rejects.toMatchObject({ code: 'conflict', httpStatus: 409, details: { reason: 'plan_write_contended' } });
    expect(attempts).toBe(3);
    expect(swaps, 'SQLite itself rejected three stale expected values').toEqual([false, false, false]);
    expect(await getPlan(OWNER.tenantId, OWNER.orgId, ID)).toMatchObject({ status: 'draft', strategySummary: 'Concurrent content 3' });
  });
});
