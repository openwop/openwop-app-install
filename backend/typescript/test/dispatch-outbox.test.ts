/**
 * ADR 0551 P1 — the durable dispatch outbox.
 *
 * The gap this closes: accepted work was handed off with
 * `setImmediate(executeRun)`, which is process memory. Between `insertRun` and
 * that callback there was nothing durable saying anyone intended to start the
 * run, so a Cloud Run instance recycled in that window left an accepted run
 * `pending` with only the orphan sweeper's 2-minute grace scan to find it.
 *
 * The two tests the ADR names as the P1 exit criterion (:183) are
 * `kill-after-201 …` and `duplicate delivery …` below. The rest pin the
 * properties those two depend on:
 *
 *   - the run row and the intent row commit ATOMICALLY (neither can exist alone
 *     at the moment of the write);
 *   - the intent is retired only on OBSERVED evidence that the run started;
 *   - the wakeup hint and the durable worker cannot both dispatch one run.
 *
 * Duplicate delivery is held by TWO fences in `runDispatchSweeper.ts` (the
 * status fence and the live-lease fence); each has its own isolating case, and
 * the w80 probe that breaks both in one edit reds the duplicate-delivery case.
 *
 * Sabotage (witnessed, w80): the enqueue gate, the hint grace, the claim lease
 * clause, the tenant-table introspection, the run+intent transaction, the
 * dispatch handoff, the deferred-override overlay, either fence, the
 * observed-start retirement, the attempt cap, the run-missing discharge and the
 * migration's CHECK and due index each red their case.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { createHostAdapterSuite, type HostAdapterSuite } from '../src/host/index.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { sweepDispatchOutbox } from '../src/host/runDispatchSweeper.js';
import { insertRunWithStartContext, DISPATCH_OUTBOX_HINT_GRACE_MS } from '../src/host/runInsert.js';
import { setEventLogBackend } from '../src/executor/eventLog.js';
import { setSuspendBackend } from '../src/executor/suspendManager.js';
import { __resetRunStartContributors } from '../src/host/runStartContext.js';
import { ensureNodesRegistered } from '../src/bootstrap/nodes.js';
import Database from 'better-sqlite3';
import { applyMigrations, LATEST_SCHEMA_VERSION } from '../src/storage/sqlite/schema.js';
import { legacyDbAtVersion } from './_legacyDbFixture.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// `core.noop` is dispatched for real below, so the node registry has to be
// populated — otherwise every run terminates `workflow_not_found` and the
// "it started" assertions would be measuring a broken executor.
ensureNodesRegistered();
initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-outbox-')) });

const NOW = 1_700_000_000_000;
const nowIso = new Date(NOW).toISOString();

function makeRun(over: Partial<RunRecord> & { runId: string }): RunRecord {
  return {
    workflowId: 'wf-1',
    tenantId: 't1',
    status: 'pending',
    inputs: null,
    metadata: {},
    configurable: {},
    createdAt: nowIso,
    updatedAt: nowIso,
    ...over,
  };
}

/** A host suite whose catalog resolves `wf-1` to a trivial one-node workflow.
 *  The rest is the real suite for this storage (no cast). */
function stubHostSuite(
  storage: Storage,
  getWorkflow?: () => Promise<{ workflowId: string; definition: WorkflowDefinition } | null>,
): HostAdapterSuite {
  return {
    ...createHostAdapterSuite({ storage }),
    workflowCatalog: {
      getWorkflow: getWorkflow ?? (async () => ({
        workflowId: 'wf-1',
        // One trivial node, not an empty graph: a node-less workflow FAILS, and a
        // failed run would satisfy any "it started" assertion phrased as
        // "no longer pending" without the dispatch having worked.
        definition: { workflowId: 'wf-1', nodes: [{ nodeId: 'a', typeId: 'core.noop' }], edges: [] },
      })),
    },
  };
}

/** Wait for the dispatched run to COMPLETE (a condition, not a tick budget).
 *  `completed`, not "no longer pending": the fail-closed tail marks a run that
 *  could not start `failed`. */
async function untilCompleted(storage: Storage, runId: string): Promise<void> {
  await vi.waitFor(async () => {
    expect((await storage.getRun(runId))?.status).toBe('completed');
  }, { timeout: 5_000, interval: 10 });
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`).get(name);
}

function columns(db: Database.Database, table: string): string[] {
  return (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[])
    .map((r) => r.name)
    .sort();
}

/**
 * ADR 1222 D1 — `dispatch_outbox` is a cascade child: `deleteRun` removes a
 * run's intent with it, so the Storage API can no longer leave an intent whose
 * run is gone. Such a row still exists as pre-1222 residue (and the table has no
 * foreign key, D3), and two cases below need one: the colliding intent of the
 * atomicity case and the sweeper's run-missing discharge. They use a file
 * database and seed that row raw, past the adapter.
 */
async function fileStorageWithResidueIntents(...runIds: string[]): Promise<Storage> {
  const file = join(mkdtempSync(join(tmpdir(), 'openwop-outbox-residue-')), 'outbox.db');
  const fs = await openStorage(`sqlite://${file}`);
  const raw = new Database(file);
  try {
    const ins = raw.prepare(
      `INSERT INTO dispatch_outbox (run_id, tenant_id, workflow_id, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, 't1', 'wf-1', 'pending', 0, ?, ?, ?)`,
    );
    for (const runId of runIds) ins.run(runId, NOW, nowIso, nowIso);
  } finally {
    raw.close();
  }
  return fs;
}

/** Let queued `setImmediate` work (the dispatch handoff) drain. Used only where
 *  the claim is that NOTHING further ran (a second delivery, a held lease, a
 *  run that never leaves pending): absence has no condition to wait for, so a
 *  tick drain is the honest ceiling there. Started runs use `untilCompleted`. */
async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

describe('ADR 0551 P1 — dispatch outbox: the intent is written with the run', () => {
  let storage: Storage;
  beforeEach(async () => {
    storage = await openStorage('memory://');
    setEventLogBackend(storage);
    setSuspendBackend(storage);
    __resetRunStartContributors();
  });
  afterEach(() => vi.restoreAllMocks());

  it('enqueues an intent only when the caller declares accepted work', async () => {
    await insertRunWithStartContext(storage, makeRun({ runId: 'declared' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    await insertRunWithStartContext(storage, makeRun({ runId: 'undeclared' }), { admission: { plan: 'exempt:test-fixture' } });

    const row = await storage.getDispatchOutbox('declared');
    expect(row).not.toBeNull();
    expect(row).toMatchObject({ runId: 'declared', tenantId: 't1', workflowId: 'wf-1', status: 'pending', attempts: 0 });
    // No lease until a worker claims it.
    expect(row?.claimedBy).toBeNull();

    // A run insert that made no start promise gets no intent — the outbox is
    // not a log of every run, it is a queue of undischarged promises.
    expect(await storage.getDispatchOutbox('undeclared')).toBeNull();
  });

  it('leaves the wakeup hint a real window before the worker may claim', async () => {
    const insertedAt = Date.now();
    await insertRunWithStartContext(storage, makeRun({ runId: 'early' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });

    // Probed with a WALL-CLOCK offset, not with the row's own `nextAttemptAt`.
    // Deriving the probe from the value under test makes the assertion true for
    // any grace including zero — the first draft of this test did exactly that
    // and stayed green when the constant was sabotaged to 0.
    expect(await storage.claimDispatchOutbox('w1', insertedAt + 1_000, 60_000, 10)).toEqual([]);

    // The floor itself, so the window cannot be quietly shrunk to something too
    // short to cover a slow `executeRun` reaching its first status write.
    expect(DISPATCH_OUTBOX_HINT_GRACE_MS).toBeGreaterThanOrEqual(5_000);
  });

  it('becomes claimable once the window has passed', async () => {
    const insertedAt = Date.now();
    await insertRunWithStartContext(storage, makeRun({ runId: 'early' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });

    const claimed = await storage.claimDispatchOutbox('w1', insertedAt + DISPATCH_OUTBOX_HINT_GRACE_MS + 1_000, 60_000, 10);
    expect(claimed.map((r) => r.runId)).toEqual(['early']);
    expect(claimed[0]!.claimedBy).toBe('w1');
  });

  it('a claimed row is invisible to a second claimer until its lease expires', async () => {
    await insertRunWithStartContext(storage, makeRun({ runId: 'leased' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    const due = (await storage.getDispatchOutbox('leased'))!.nextAttemptAt;

    expect((await storage.claimDispatchOutbox('w1', due, 60_000, 10)).map((r) => r.runId)).toEqual(['leased']);
    expect(await storage.claimDispatchOutbox('w2', due + 1, 60_000, 10)).toEqual([]);
    // Once the first worker's lease lapses the row is re-deliverable — this is
    // the mechanism that makes duplicate delivery a real, testable case rather
    // than a hypothetical one.
    expect((await storage.claimDispatchOutbox('w2', due + 60_001, 60_000, 10)).map((r) => r.runId)).toEqual(['leased']);
  });

  it('is swept by the tenant-delete cascade (it carries tenant_id for exactly this reason)', async () => {
    // Both adapters derive the cascade by INTROSPECTING which tables have a
    // `tenant_id` column (ADR 0284), never from a hand-kept list. So the column
    // on this table is not decoration — it is what enrols the queue in erasure.
    // Asserted rather than assumed: a table added without it would leave live
    // dispatch intents behind after a tenant was deleted.
    await insertRunWithStartContext(storage, makeRun({ runId: 'erased', tenantId: 'doomed' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    expect(await storage.getDispatchOutbox('erased')).not.toBeNull();

    await storage.deleteAllTenantData('doomed');
    expect(await storage.getDispatchOutbox('erased')).toBeNull();
  });

  it('rolls the run insert back when the intent cannot be written (one atomic operation)', async () => {
    // Arrange the one state where the intent write fails: an intent whose run
    // row is gone. Before ADR 1222 `deleteRun` left the outbox row behind and
    // this case arranged it that way; since ADR 1222 D1 it does not (see the
    // next case), so the run-less intent is pre-1222 residue, seeded raw.
    const fs = await fileStorageWithResidueIntents('atomic');
    setEventLogBackend(fs);
    setSuspendBackend(fs);
    try {
      expect(await fs.getRun('atomic')).toBeNull();
      expect(await fs.getDispatchOutbox('atomic')).not.toBeNull();

      // Inserting the run now collides on the outbox primary key.
      await expect(
        insertRunWithStartContext(fs, makeRun({ runId: 'atomic' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true }),
      ).rejects.toThrow();

      // THE ASSERTION: the run row must not survive a failed intent write. If
      // these were two statements instead of one transaction, the run would be
      // sitting here accepted with an intent that was never recorded — exactly
      // the state the outbox exists to make impossible.
      expect(await fs.getRun('atomic')).toBeNull();
    } finally {
      await fs.close();
    }
  });

  it('deleteRun removes the run\'s intent with it (ADR 1222 D1: dispatch_outbox is a cascade child)', async () => {
    // A `dead` intent is never claimed again, so before ADR 1222 one whose run
    // was deleted outlived it forever. The intent now dies with its run, in the
    // same transaction, whatever its state.
    await insertRunWithStartContext(storage, makeRun({ runId: 'deleted' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    await insertRunWithStartContext(storage, makeRun({ runId: 'deleted-dead' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    await storage.rescheduleDispatchOutbox('deleted-dead', NOW, true, 'gave up');
    expect(await storage.getDispatchOutbox('deleted')).toMatchObject({ status: 'pending' });
    expect(await storage.getDispatchOutbox('deleted-dead')).toMatchObject({ status: 'dead' });

    expect(await storage.deleteRun('deleted')).toBe(true);
    expect(await storage.deleteRun('deleted-dead')).toBe(true);

    expect(await storage.getDispatchOutbox('deleted')).toBeNull();
    expect(await storage.getDispatchOutbox('deleted-dead')).toBeNull();
  });
});

describe('ADR 0551 P1 — dispatch outbox worker', () => {
  let storage: Storage;
  beforeEach(async () => {
    storage = await openStorage('memory://');
    setEventLogBackend(storage);
    setSuspendBackend(storage);
    __resetRunStartContributors();
  });
  afterEach(() => vi.restoreAllMocks());

  it('kill-after-201: a run whose process died before the wakeup hint still starts', async () => {
    // The kill is modelled by what a kill actually leaves behind: the run and
    // its intent are durable (the 201 was honest), and NOTHING ran. No
    // `dispatchRunInBackground` call is made here on purpose.
    await insertRunWithStartContext(storage, makeRun({ runId: 'stranded' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    expect((await storage.getRun('stranded'))!.status).toBe('pending');

    const due = (await storage.getDispatchOutbox('stranded'))!.nextAttemptAt;
    // A DIFFERENT worker id: this is the surviving instance, not the dead one.
    const dispatched = await sweepDispatchOutbox({ storage, hostSuite: stubHostSuite(storage) }, 'instance-b', due);
    expect(dispatched).toBe(1);

    await untilCompleted(storage, 'stranded');
    // Eventual start, proven at the durable layer rather than by a spy.
    //
    // Asserted as `completed` + a `run.started` event, NOT as "no longer
    // pending": the fail-closed tail marks a run that could not start `failed`,
    // so `!== 'pending'` is satisfied by the dispatch BREAKING. An earlier draft
    // of this test passed for exactly that reason while `executeRun` was
    // throwing on every call.
    expect((await storage.getRun('stranded'))!.status).toBe('completed');
    expect(
      (await storage.listEvents('stranded', { limit: 100 })).filter((e) => e.type === 'run.started'),
    ).toHaveLength(1);
  });

  it('a crash before variable seeding recovers accepted inputs and deferred overrides before the first node', async () => {
    const typeId = 'test.outbox.variables';
    getNodeRegistry().register({ typeId, version: '1.0.0', execute: async (ctx) => {
      if (!ctx.variables) throw new Error('executor did not provide variables');
      return { status: 'success', outputs: { value: ctx.config?.picked, remembered: ctx.variables.get('target') } };
    } });
    const definition: WorkflowDefinition = {
      workflowId: 'wf-1',
      variables: [{ name: 'target', defaultValue: 'wrong default' }],
      metadata: { deferredParameterAliases: { bareTarget: 'target' } },
      nodes: [{ nodeId: 'read', typeId, config: { picked: '{{inputs.target}}' } }], edges: [],
    };
    await insertRunWithStartContext(storage, makeRun({ runId: 'unseeded-variables', inputs: { target: 'input' }, configurable: { bareTarget: 'accepted override' } }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    const due = (await storage.getDispatchOutbox('unseeded-variables'))!.nextAttemptAt;
    expect(await sweepDispatchOutbox({ storage, hostSuite: stubHostSuite(storage, async () => ({ workflowId: 'wf-1', definition })) }, 'survivor', due)).toBe(1);
    await untilCompleted(storage, 'unseeded-variables');
    expect((await storage.getRun('unseeded-variables'))?.status).toBe('completed');
    const completed = (await storage.listEvents('unseeded-variables', { limit: 100 })).find((e) => e.type === 'node.completed' && e.nodeId === 'read');
    expect(completed?.payload).toMatchObject({ outputs: { value: 'accepted override', remembered: 'accepted override' } });
  });

  it('duplicate delivery of one intent yields exactly one logical execution', async () => {
    await insertRunWithStartContext(storage, makeRun({ runId: 'dup' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    const due = (await storage.getDispatchOutbox('dup'))!.nextAttemptAt;
    const deps = { storage, hostSuite: stubHostSuite(storage) };

    expect(await sweepDispatchOutbox(deps, 'instance-a', due)).toBe(1);
    await untilCompleted(storage, 'dup');

    // Second delivery: the first holder's lease has lapsed, so the row is
    // re-claimable and IS re-claimed. It must not start the run again.
    const second = await sweepDispatchOutbox(deps, 'instance-b', due + 60_001);
    expect(second).toBe(0);

    await flush();
    // One logical execution, counted at the event log: `run.started` is
    // appended once per `executeRun` entry, so two dispatches would show two.
    const started = (await storage.listEvents('dup', { limit: 100 })).filter((e) => e.type === 'run.started');
    expect(started).toHaveLength(1);
    // And the intent is now discharged, so there is no third delivery.
    expect(await storage.getDispatchOutbox('dup')).toBeNull();
  });

  it('never re-dispatches a run that already left pending, even with no live lease', async () => {
    // Isolates the STATUS fence. The duplicate-delivery test above is also
    // covered by the live-dispatch-lease fence, so removing the status check
    // left it green — two fences guarding one path means neither is proven.
    // Here the lease is explicitly cleared, so the status check is the only
    // thing standing between a re-delivery and a second execution.
    await insertRunWithStartContext(storage, makeRun({ runId: 'terminal' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    const due = (await storage.getDispatchOutbox('terminal'))!.nextAttemptAt;
    const deps = { storage, hostSuite: stubHostSuite(storage) };

    await sweepDispatchOutbox(deps, 'instance-a', due);
    await untilCompleted(storage, 'terminal');
    await storage.setRunDispatchLease('terminal', null, null);

    expect(await sweepDispatchOutbox(deps, 'instance-b', due + 60_001)).toBe(0);
    await flush();
    expect((await storage.listEvents('terminal', { limit: 100 })).filter((e) => e.type === 'run.started')).toHaveLength(1);
    expect(await storage.getDispatchOutbox('terminal')).toBeNull();
  });

  it('keeps the intent pending until it can SEE the run start, then retires it', async () => {
    await insertRunWithStartContext(storage, makeRun({ runId: 'observed' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    const due = (await storage.getDispatchOutbox('observed'))!.nextAttemptAt;
    const deps = { storage, hostSuite: stubHostSuite(storage) };

    await sweepDispatchOutbox(deps, 'instance-a', due);
    // Still pending immediately after the handoff: the worker has dispatched
    // but has no evidence yet. If it retired the row here, a crash between the
    // handoff and `executeRun` would lose the intent silently.
    expect((await storage.getDispatchOutbox('observed'))?.status).toBe('pending');

    await untilCompleted(storage, 'observed');
    await sweepDispatchOutbox(deps, 'instance-a', due + 60_001);
    expect(await storage.getDispatchOutbox('observed')).toBeNull();
  });

  it('stops re-dispatching a run that never leaves pending, instead of looping', async () => {
    // The degraded path this bounds. `executeRun` records a start durably in TWO
    // places — the `running` status write and the dispatch lease — and the
    // worker treats either as evidence. So the loop needs BOTH to fail, which is
    // what this proxy models. (Neutering only `updateRun` does NOT reproduce it:
    // the lease still lands, the live-lease fence fires, and the row is retired
    // after one dispatch. That was this test's first draft, and it was measuring
    // nothing.)
    //
    // With both gone the run is permanently `pending` and unowned, so every
    // delivery dispatches again. Before the attempt count that repeated until
    // the orphan lane's one-hour abandon ceiling — `attempts` existed but was
    // never consumed on the dispatch path.
    const stuck: Storage = new Proxy(storage, {
      get(target, prop, recv) {
        if (prop === 'updateRun') return async () => { /* the status write never lands */ };
        if (prop === 'setRunDispatchLease') return async () => { /* nor the lease */ };
        // ADR 0740 — the dispatch-time lease now lands through the execution claim,
        // so "the lease never lands" has to neuter that too. `missing` makes
        // `executeRun` proceed unfenced into the no-op stamp above, which is the
        // permanently-pending-and-unowned run this test exists to model.
        if (prop === 'claimRunExecution') return async () => 'missing' as const;
        return Reflect.get(target, prop, recv);
      },
    });
    await insertRunWithStartContext(stuck, makeRun({ runId: 'looping' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    const deps = { storage: stuck, hostSuite: stubHostSuite(stuck) };
    let at = (await storage.getDispatchOutbox('looping'))!.nextAttemptAt;

    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await sweepDispatchOutbox(deps, 'w1', at)).toBe(1);
      await flush();
      const row = await storage.getDispatchOutbox('looping');
      expect(row?.attempts).toBe(attempt);
      expect(row?.status).toBe(attempt >= 5 ? 'dead' : 'pending');
      at = row!.nextAttemptAt;
    }
    // Dead: no further delivery, however far the clock advances.
    expect(await sweepDispatchOutbox(deps, 'w1', at + 86_400_000)).toBe(0);
    expect((await storage.getRun('looping'))!.status).toBe('pending');
  });

  it('refuses to dispatch a pending run that an instance already holds a live lease on', async () => {
    await insertRunWithStartContext(storage, makeRun({ runId: 'held' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    const due = (await storage.getDispatchOutbox('held'))!.nextAttemptAt;
    // An instance is between `run.started` and the status write.
    await storage.setRunDispatchLease('held', 'instance-a', due + 600_000);

    expect(await sweepDispatchOutbox({ storage, hostSuite: stubHostSuite(storage) }, 'instance-b', due)).toBe(0);
    await flush();
    expect((await storage.listEvents('held', { limit: 100 })).filter((e) => e.type === 'run.started')).toHaveLength(0);
    // The intent is discharged: an owner exists, and the orphan lane covers it
    // from here if that owner dies.
    expect(await storage.getDispatchOutbox('held')).toBeNull();
  });

  it('discharges an intent whose run no longer exists', async () => {
    // ADR 1222 D1: `deleteRun` now removes the intent itself, so this arranged
    // the state by deleting the run until then and would now pass without the
    // sweeper doing anything. The run-less intent is pre-1222 residue, seeded
    // raw, and asserted present before the sweep.
    const fs = await fileStorageWithResidueIntents('gone');
    try {
      expect(await fs.getRun('gone')).toBeNull();
      expect(await fs.getDispatchOutbox('gone')).not.toBeNull();

      expect(await sweepDispatchOutbox({ storage: fs, hostSuite: stubHostSuite(fs) }, 'w1', NOW)).toBe(0);
      expect(await fs.getDispatchOutbox('gone')).toBeNull();
    } finally {
      await fs.close();
    }
  });

  it('retries, then marks dead, an intent whose workflow cannot be resolved', async () => {
    await insertRunWithStartContext(storage, makeRun({ runId: 'unresolvable' }), { admission: { plan: 'exempt:test-fixture' }, enqueueDispatch: true });
    const deps = { storage, hostSuite: stubHostSuite(storage, async () => null) };
    let at = (await storage.getDispatchOutbox('unresolvable'))!.nextAttemptAt;

    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await sweepDispatchOutbox(deps, 'w1', at)).toBe(0);
      const row = await storage.getDispatchOutbox('unresolvable');
      expect(row?.attempts).toBe(attempt);
      expect(row?.lastError).toContain('workflow not found');
      // Dead on the 5th attempt (OUTBOX_MAX_ATTEMPTS) — not deleted, so the
      // undischarged intent stays visible to an operator.
      expect(row?.status).toBe(attempt >= 5 ? 'dead' : 'pending');
      at = row!.nextAttemptAt;
    }
    // A dead row is never delivered again, however long you wait.
    expect(await storage.claimDispatchOutbox('w1', at + 86_400_000, 60_000, 10)).toEqual([]);
  });
});

describe('ADR 0551 P1 — forward migration onto a real pre-outbox database', () => {
  it('creates dispatch_outbox on a deployment pinned before mig 40', () => {
    // A REAL fully-migrated schema rewound to v39 with the new table removed —
    // never a hand-rolled `CREATE TABLE runs (…)`, which models a database that
    // has never existed and broke three times in a row (see `_legacyDbFixture`).
    const db = legacyDbAtVersion(39, { dropTables: ['dispatch_outbox'] });
    expect(tableExists(db, 'dispatch_outbox')).toBe(false);

    applyMigrations(db);

    expect(tableExists(db, 'dispatch_outbox')).toBe(true);
    expect(columns(db, 'dispatch_outbox')).toEqual([
      'attempts', 'claim_expires_at', 'claimed_by', 'created_at', 'last_error',
      'next_attempt_at', 'run_id', 'status', 'tenant_id', 'updated_at', 'workflow_id',
    ]);
    // The due-scan index the claim query depends on. Without it the claim is a
    // full table scan on every tick of every instance.
    const indexes = (db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='dispatch_outbox'`).all() as { name: string }[])
      .map((r) => r.name);
    expect(indexes).toContain('idx_dispatch_outbox_due');
    // `status` is constrained, not free text: an unknown state must be a write
    // error rather than a row nobody can interpret.
    expect(() => db.prepare(
      `INSERT INTO dispatch_outbox (run_id, tenant_id, workflow_id, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES ('r','t','w','dispatched',0,0,'now','now')`,
    ).run()).toThrow();
    db.close();
  });

  it('the migration is at the head of the map (it will actually run)', () => {
    // The `recipient_role` class of drift: a migration defined past
    // LATEST_SCHEMA_VERSION is never executed. LATEST is derived, so this
    // asserts the outbox landed at the head rather than in a gap.
    // 41 = idx_audit_resource_ts (the RCL F2 subject pushdown, PR #3409).
    //
    // v2 charter P4-D: bumped to 45 (`webhooks.protocol_major`, the subscriber's
    // contract major — a delivery is an emission with no header to negotiate from).
    // v2 charter P4-C: bumped to 44 (`runs.event_log_schema_version`, the era key).
    // ADR 0618: bumped to 43 (`invocation_claim`, the Layer-2 atomic claim).
    // ADR 0591: bumped to 42 (`effect_escape_ledger`). Re-pinning the literal
    // keeps the assertion honest for the OUTBOX — what it must prove is that
    // migration 41 is reachable, i.e. at or below the head, not that 41 IS the
    // head forever. Asserting `>= 41` instead would go permanently green and
    // stop detecting the `recipient_role` drift class this test exists for
    // (a migration defined PAST the head never runs), so the literal stays and
    // moves with each new migration.
    // RFC 0187 webhook wire-id durability: migration 46 persists the exact
    // tenant-bound subscription id emitted by retries after restart.
    // ADR 0747 (RFC 0201): bumped to 47 (`webhooks.signature_algorithms` + the
    // rotation columns).
    // ADR 0752 P2 (RFC 0215 §A.3): bumped to 48 (`webhook_deliveries.tenant_id`).
    // RFC 0173 §C.2 (suite 2.42.5): bumped to 49 (`invocation_log.presented_key`).
    // ADR 0812 P3d: bumped to 50 (drop the major-1 webhook subscriptions).
    // ADR 0987 D2: bumped to 51 (`runs.admission_key` + its index).
    // ADR 1043 RELAY-LOG-RETENTION-1: bumped to 52 (`idx_messaging_delivery_log_at`).
    // ADR 1114: bumped to 53 (`idx_notifications_tenant_run_request` partial index).
    // ADR 1142 D7 (RFC 0260): bumped to 54 (`invocation_log.llm_cache_key`).
    // ADR 1165: bumped to 55 (tenant keys on `audit_log` and the run child tables).
    // ADR 1180 P2: bumped to 56 (`host_ext_kv` ns / tenant_id / version / expires_at).
    // ADR 1186 (WS14 ANA-2): bumped to 57 (`analytics_event_outbox`, a different
    // table from this file's `dispatch_outbox`).
    // ADR 1180 P7: bumped to 58 (a lockstep marker; postgres mig 56 adds
    // `host_ext_kv.v_json`, sqlite keeps `v` only).
    // ADR 1202 (WS15 SEC-3): bumped to 59 (`byok_tenant_secrets.expires_at`).
    // ADR 1185 ISO-9: 60 (nullable `tenant_id` on four tables; PR #6492).
    // ADR 1200 SEC-7 finding: bumped to 61 (`messaging_routing_rules.workflow_id`
    // becomes nullable, so agent-only routing rules can be stored).
    // ADR 1008 P1: 62 (`envelope_correlations` dropped). P2: 63 (the lockstep
    // no-op for postgres mig 61). ADR 1221 P2: 64 (`host_ext_kv_ns_expires`).
    // ADR 0755 correction: 65 (`webhooks.created_by`). ADR 1226 P5a: 66
    // (`idx_runs_completed`). ADR 1219 P4: 67 (`media_bytes`). MSG-2: 68
    // (routing-rule target triggers). MSG-2 VALIDATE: 69 (the no-op twin of postgres 67).
    expect(LATEST_SCHEMA_VERSION).toBe(69);
  });
});
