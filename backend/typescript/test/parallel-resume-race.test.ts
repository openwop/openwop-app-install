/**
 * Regression test for the parallel-resume race in
 * `routes/interrupts.ts::resolveAndResume`.
 *
 * Bug (pre-fix): when a single run has N parallel-suspended interrupts
 * (a fan-out workflow where N approval nodes all suspend on the same
 * run) and the user resolves all N in quick succession, only some of
 * them complete. The route layer read `run.schedulerSnapshot` at API
 * time and scheduled `executeRun` via setImmediate; the N executors
 * then raced — each hydrated from the same stale snapshot, marked
 * only its own node `completed`, drained, and persisted. Each persist
 * overwrote the previous one, leaving only the *last* writer's view
 * in the stored snapshot.
 *
 * Symptom in the event log: N × `interrupt.resolved`, but only
 * 1-2 × `run.resumed` + `node.completed`. The run stays "Running"
 * forever from the user's perspective.
 *
 * Fix: per-run resume serialization chain (`runResumeChains`) that
 * makes each resume read the freshest snapshot and run its executor
 * to completion before the next resume starts. This test drives 4
 * parallel resolves through the `__resolveAndResumeForTests` seam and
 * asserts every approval emits `node.completed` and the run reaches
 * `completed`.
 *
 * Events are compared as sorted ARRAYS (exact multiplicity), not Sets, so a
 * double dispatch (a node completing twice, a second `run.completed`) is a red
 * too, which is what the sequential case's "no extra events" promises.
 *
 * Witnessed: dropping the per-run chain from `resolveAndResume` (probe
 * 8fw1g1-pr-chain) reds the concurrent case, so the four resolves DO race
 * without it.
 */

import { describe, expect, it, beforeAll, vi } from 'vitest';
import { executeRun, RUN_DISPATCH_LEASE_MS } from '../src/executor/executor.js';
import { getInstanceId } from '../src/host/instanceId.js';
import { GRACE_MS, sweepOrphanedRuns } from '../src/host/runDispatchSweeper.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { openStorage } from '../src/storage/index.js';
import { setEventLogBackend } from '../src/executor/eventLog.js';
import { setSuspendBackend } from '../src/executor/suspendManager.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { createHostAdapterSuite } from '../src/host/index.js';
import { registerWorkflow as registerHostWorkflow } from '../src/host/workflowsRegistry.js';
import {
  __resolveAndResumeForTests,
  __awaitRunResumeChainForTests,
} from '../src/routes/interrupts.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import type { InterruptRecord, RunRecord } from '../src/types.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const storage = await openStorage('memory://');
setEventLogBackend(storage);
setSuspendBackend(storage);
initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-resume-')) });

const hostSuite = createHostAdapterSuite({ storage });

beforeAll(() => {
  const registry = getNodeRegistry();
  // A node that suspends on first execution and completes on resume.
  // The `resumed_<nodeId>` typeId distinguishes the 4 parallel
  // approvals so the scheduler treats them as independent.
  registry.register({
    typeId: 'test.parallel-approval',
    version: '1.0.0',
    async execute() {
      return {
        status: 'suspended',
        interrupt: { kind: 'approval', data: { actions: ['approve', 'reject'] } },
      };
    },
  });
  registry.register({
    typeId: 'test.sink',
    version: '1.0.0',
    async execute(ctx) {
      // Echo whichever upstream value the converge node received.
      return { status: 'success', outputs: { output: ctx.inputs ?? null } };
    },
  });
});

async function newRun(workflowId: string): Promise<RunRecord> {
  const now = new Date().toISOString();
  const run: RunRecord = {
    runId: `run-${Math.random().toString(36).slice(2)}`,
    workflowId,
    tenantId: 'demo',
    status: 'pending',
    inputs: {},
    metadata: {},
    configurable: {},
    createdAt: now,
    updatedAt: now,
  };
  await storage.insertRun(run);
  return run;
}

describe('parallel resume — race regression', () => {
  it('resolving 4 parallel-suspended approvals concurrently completes every branch', async () => {
    // Fan-out: a single source feeds 4 parallel approval nodes; all 4
    // converge at a `sink` with default trigger (all_success). Pre-fix
    // this workflow would lose 2-3 of the 4 approvals when their
    // resolves arrived concurrently.
    const workflowId = 'wf.parallel-approvals';
    const def: WorkflowDefinition = {
      workflowId,
      nodes: [
        { nodeId: 'a1', typeId: 'test.parallel-approval' },
        { nodeId: 'a2', typeId: 'test.parallel-approval' },
        { nodeId: 'a3', typeId: 'test.parallel-approval' },
        { nodeId: 'a4', typeId: 'test.parallel-approval' },
        { nodeId: 'sink', typeId: 'test.sink' },
      ],
      edges: [
        { edgeId: 'e1', sourceNodeId: 'a1', targetNodeId: 'sink', triggerRule: 'all_success' },
        { edgeId: 'e2', sourceNodeId: 'a2', targetNodeId: 'sink', triggerRule: 'all_success' },
        { edgeId: 'e3', sourceNodeId: 'a3', targetNodeId: 'sink', triggerRule: 'all_success' },
        { edgeId: 'e4', sourceNodeId: 'a4', targetNodeId: 'sink', triggerRule: 'all_success' },
      ],
    };
    // Register so `hostSuite.workflowCatalog.getWorkflow(workflowId)`
    // resolves inside `resolveAndResume` — the catalog reads
    // `getRegisteredWorkflow` for non-sample workflowIds.
    registerHostWorkflow(def);

    const run = await newRun(workflowId);

    // Initial drain — every approval suspends.
    const initial = await executeRun(storage, run, def);
    expect(initial.status).toBe('waiting-approval');
    expect(new Set(initial.pausedNodeIds)).toEqual(new Set(['a1', 'a2', 'a3', 'a4']));

    // Confirm the suspend manager has 4 open interrupts on this run.
    const open = await storage.listOpenInterrupts(run.runId);
    expect(open.length).toBe(4);
    const interruptIds = open.map((i) => i.interruptId);

    // The actual race reproducer: fire all 4 resolves in parallel.
    // Pre-fix, 2-3 of these would silently no-op (only
    // interrupt.resolved, no run.resumed / node.completed).
    await Promise.all(
      interruptIds.map((id) =>
        __resolveAndResumeForTests(storage, hostSuite, id, { action: 'approve' }),
      ),
    );
    // Block until the chained executors have all settled — the
    // function above returns *after* enqueueing each resume on the
    // per-run chain, not after the executor finishes.
    await __awaitRunResumeChainForTests(run.runId);

    // Verify: every approval node and the sink emitted node.completed,
    // and the run reached terminal completed.
    const events = await storage.listEvents(run.runId);
    const completedIds = events
      .filter((e) => e.type === 'node.completed')
      .map((e) => e.nodeId);
    expect([...completedIds].sort()).toEqual(['a1', 'a2', 'a3', 'a4', 'sink']);
    expect(events.filter((e) => e.type === 'run.completed')).toHaveLength(1);

    // And the per-interrupt resolve event fired exactly once for each.
    const resolved = events.filter((e) => e.type === 'interrupt.resolved').map((e) => e.nodeId);
    expect([...resolved].sort()).toEqual(['a1', 'a2', 'a3', 'a4']);

    // Run record reflects terminal status.
    const finalRun = await storage.getRun(run.runId);
    expect(finalRun?.status).toBe('completed');
  });

  it('serialization preserves single-resume behaviour for sequential resolves', async () => {
    // Sanity guard: the chain MUST also work when resolves happen
    // strictly sequentially — no extra waits, no extra events. This
    // is the common case (one approval per fan-out branch with the
    // user clicking each in turn) and would regress if the chain
    // accidentally double-dispatched or held a stale entry.
    const workflowId = 'wf.parallel-approvals-sequential';
    const def: WorkflowDefinition = {
      workflowId,
      nodes: [
        { nodeId: 'a1', typeId: 'test.parallel-approval' },
        { nodeId: 'a2', typeId: 'test.parallel-approval' },
        { nodeId: 'sink', typeId: 'test.sink' },
      ],
      edges: [
        { edgeId: 'e1', sourceNodeId: 'a1', targetNodeId: 'sink', triggerRule: 'all_success' },
        { edgeId: 'e2', sourceNodeId: 'a2', targetNodeId: 'sink', triggerRule: 'all_success' },
      ],
    };
    registerHostWorkflow(def);
    const run = await newRun(workflowId);

    await executeRun(storage, run, def);
    const open = await storage.listOpenInterrupts(run.runId);
    expect(open.length).toBe(2);

    // Sequential resolves — await each before issuing the next.
    for (const interrupt of open) {
      await __resolveAndResumeForTests(storage, hostSuite, interrupt.interruptId, { action: 'approve' });
      await __awaitRunResumeChainForTests(run.runId);
    }

    const events = await storage.listEvents(run.runId);
    const completedIds = events
      .filter((e) => e.type === 'node.completed')
      .map((e) => e.nodeId);
    expect([...completedIds].sort()).toEqual(['a1', 'a2', 'sink']);
    expect(events.filter((e) => e.type === 'run.completed')).toHaveLength(1);
    const resolved = events.filter((e) => e.type === 'interrupt.resolved').map((e) => e.nodeId);
    expect([...resolved].sort()).toEqual(['a1', 'a2']);
  });

  /** `work` is slow and on its own branch. `publish` needs BOTH approvals. */
  let k = 0;
  function branching(): { def: WorkflowDefinition; ran: { work: number; publish: number }; release: () => void } {
    k += 1;
    const ran = { work: 0, publish: 0 };
    let release: () => void = () => undefined;
    const released = new Promise<void>((r) => { release = r; });
    getNodeRegistry().register({ typeId: `test.slow-work-${k}`, version: '1.0.0', async execute() { ran.work += 1; await released; return { status: 'success', outputs: {} }; } });
    getNodeRegistry().register({ typeId: `test.publish-${k}`, version: '1.0.0', async execute() { ran.publish += 1; return { status: 'success', outputs: {} }; } });
    const def: WorkflowDefinition = {
      workflowId: `wf.answer-early-${k}`,
      nodes: [
        { nodeId: 'work', typeId: `test.slow-work-${k}` },
        { nodeId: 'a1', typeId: 'test.parallel-approval' },
        { nodeId: 'a2', typeId: 'test.parallel-approval' },
        { nodeId: 'publish', typeId: `test.publish-${k}` },
      ],
      edges: [
        { edgeId: 'e1', sourceNodeId: 'a1', targetNodeId: 'publish', triggerRule: 'all_success' },
        { edgeId: 'e2', sourceNodeId: 'a2', targetNodeId: 'publish', triggerRule: 'all_success' },
      ],
    };
    registerHostWorkflow(def);
    return { def, ran, release: () => release() };
  }
  const gateOf = async (runId: string, nodeId: string): Promise<string> =>
    (await storage.listOpenInterrupts(runId)).find((i) => i.nodeId === nodeId)!.interruptId;
  const completions = async (runId: string): Promise<string[]> =>
    (await storage.listEvents(runId)).filter((e) => e.type === 'node.completed').map((e) => e.nodeId ?? '').sort();

  it('one approval is answered while another branch still works: the step that needs both does not run', async () => {
    const { def, ran, release } = branching();
    const run = await newRun(def.workflowId);
    const first = executeRun(storage, run, def);
    await vi.waitFor(async () => { expect(await storage.listOpenInterrupts(run.runId)).toHaveLength(2); }, { timeout: 10_000, interval: 20 });
    expect(await storage.getRun(run.runId)).toMatchObject({ status: 'running' });
    await __resolveAndResumeForTests(storage, hostSuite, await gateOf(run.runId, 'a2'), { action: 'approve' });
    await new Promise((r) => setTimeout(r, 100)); // the resume has read the run by now
    release();
    await first;
    await __awaitRunResumeChainForTests(run.runId);
    expect(ran.publish, 'it ran although a1 was never approved').toBe(0);
    expect((await storage.getRun(run.runId))?.status).toBe('waiting-approval');

    await __resolveAndResumeForTests(storage, hostSuite, await gateOf(run.runId, 'a1'), { action: 'approve' });
    await __awaitRunResumeChainForTests(run.runId);
    expect((await storage.getRun(run.runId))?.status).toBe('completed');
    expect(ran).toEqual({ work: 1, publish: 1 });
    expect(await completions(run.runId)).toEqual(['a1', 'a2', 'publish', 'work']);
  });

  it('two hosts answer two approvals from the same snapshot: neither answer is lost and nothing runs twice', async () => {
    const { def, ran, release } = branching();
    release();
    const run = await newRun(def.workflowId);
    await executeRun(storage, run, def);
    const old = await storage.getRun(run.runId);
    const second = await gateOf(run.runId, 'a2');
    await __resolveAndResumeForTests(storage, hostSuite, await gateOf(run.runId, 'a1'), { action: 'approve' });
    await __awaitRunResumeChainForTests(run.runId);
    // The other host read the run before that answer was applied.
    let claims = 0;
    const otherHost = new Proxy(storage, {
      get: (t, key, r) => {
        if (key === 'getRun') return async (id: string) => (claims === 0 && id === run.runId ? old : t.getRun(id));
        if (key === 'claimRunExecution') return async (...args: Parameters<typeof storage.claimRunExecution>) => { claims += 1; return t.claimRunExecution(...args); };
        return Reflect.get(t, key, r) as unknown;
      },
    });
    await __resolveAndResumeForTests(otherHost, hostSuite, second, { action: 'approve' });
    await __awaitRunResumeChainForTests(run.runId);
    expect((await storage.getRun(run.runId))?.status).toBe('completed');
    expect(ran).toEqual({ work: 1, publish: 1 });
    expect(await completions(run.runId)).toEqual(['a1', 'a2', 'publish', 'work']);
  });

  it('the store does not answer the claim at first: the answer is still applied', async () => {
    const { def, ran, release } = branching();
    release();
    const run = await newRun(def.workflowId);
    await executeRun(storage, run, def);
    const spy = vi.spyOn(storage, 'claimRunExecution').mockRejectedValueOnce(new Error('store blip'));
    try {
      for (const nodeId of ['a1', 'a2']) {
        await __resolveAndResumeForTests(storage, hostSuite, await gateOf(run.runId, nodeId), { action: 'approve' });
        await __awaitRunResumeChainForTests(run.runId);
      }
      expect(spy, 'one failed try, then one claim per answer').toHaveBeenCalledTimes(3);
    } finally { spy.mockRestore(); }
    expect((await storage.getRun(run.runId))?.status).toBe('completed');
    expect(ran).toEqual({ work: 1, publish: 1 });
  });

  it('the host that executed the run is gone: the answer is stored and the resume stands back', async () => {
    const { def, ran, release } = branching();
    release();
    const run = await newRun(def.workflowId);
    await executeRun(storage, run, def);
    const gate = await gateOf(run.runId, 'a2');
    await storage.updateRun(run.runId, { status: 'running' });
    await storage.setRunDispatchLease(run.runId, 'dead-host', Date.now() - 1_000);
    await __resolveAndResumeForTests(storage, hostSuite, gate, { action: 'approve' });
    await __awaitRunResumeChainForTests(run.runId);
    expect(await storage.getRun(run.runId)).toMatchObject({ status: 'running', dispatchOwner: 'dead-host' });
    expect((await storage.getInterrupt(gate))?.resolvedAt).toBeTruthy();
    expect(await completions(run.runId)).toEqual(['work']);
    expect(ran.publish).toBe(0);
  });

  /** Parked at both approvals, then `running` with no host named and no snapshot. */
  async function unowned() {
    const { def, ran, release } = branching();
    release();
    const run = await newRun(def.workflowId);
    await executeRun(storage, run, def);
    const parked = (await storage.getRun(run.runId))!;
    const gate = await gateOf(run.runId, 'a2');
    await storage.updateRun(run.runId, { status: 'running', schedulerSnapshot: undefined });
    await storage.setRunDispatchLease(run.runId, null, null);
    const row = await storage.getRun(run.runId);
    expect([row?.status, row?.dispatchOwner ?? null, row?.schedulerSnapshot]).toEqual(['running', null, undefined]);
    const park = (): Promise<void> => storage.updateRun(run.runId, { status: parked.status, schedulerSnapshot: parked.schedulerSnapshot });
    return { runId: run.runId, gate, ran, park };
  }

  it('a running run that names no host: the answer waits until the run is parked', async () => {
    const { runId, gate, ran, park } = await unowned();
    await __resolveAndResumeForTests(storage, hostSuite, gate, { action: 'approve' });
    await new Promise((r) => setTimeout(r, 200));
    expect((await storage.getRun(runId))?.dispatchOwner ?? null, 'the resume took a run that was not parked').toBeNull();
    expect(await completions(runId)).toEqual(['work']);
    await park();
    await __awaitRunResumeChainForTests(runId);
    expect(await completions(runId)).toEqual(['a2', 'work']);
    expect((await storage.getRun(runId))?.status).toBe('waiting-approval');
    expect(ran).toEqual({ work: 1, publish: 0 });
  });

  it('a running run that names no host: the sweeper takes it and the wait ends', async () => {
    const { runId, gate, ran } = await unowned();
    await __resolveAndResumeForTests(storage, hostSuite, gate, { action: 'approve' });
    await sweepOrphanedRuns({ storage, hostSuite }, getInstanceId(), Date.now() + GRACE_MS + 1_000);
    await vi.waitFor(async () => { expect((await storage.getRun(runId))?.status).toBe('waiting-approval'); }, { timeout: 10_000, interval: 20 });
    await __awaitRunResumeChainForTests(runId);
    expect((await storage.getRun(runId))?.status).toBe('waiting-approval');
    expect(ran.publish).toBe(0);
    const open = (await storage.listOpenInterrupts(runId)).map((i) => i.nodeId);
    expect(open).toContain('a1');
    const done = await completions(runId);
    expect(open.filter((nodeId) => done.includes(nodeId)), 'a finished gate still asks').toEqual([]);
  });

  it('a running run that names no host and that nobody takes: the wait ends after one lease', async () => {
    const { runId, gate, ran } = await unowned();
    await __resolveAndResumeForTests(storage, hostSuite, gate, { action: 'approve' });
    await new Promise((r) => setTimeout(r, 100)); // it has looked once by now
    const real = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + RUN_DISPATCH_LEASE_MS + 1_000);
    try { await __awaitRunResumeChainForTests(runId); } finally { clock.mockRestore(); }
    expect(await storage.getRun(runId)).toMatchObject({ status: 'running' });
    expect((await storage.getInterrupt(gate))?.resolvedAt).toBeTruthy();
    expect(await completions(runId)).toEqual(['work']);
    expect(ran.publish).toBe(0);
    await storage.updateRun(runId, { status: 'cancelled' }); // no later sweep picks it up
  });

  it('the run is cancelled while an answer waits: the wait ends and nothing starts', async () => {
    const { runId, gate, ran } = await unowned();
    await __resolveAndResumeForTests(storage, hostSuite, gate, { action: 'approve' });
    await new Promise((r) => setTimeout(r, 100));
    await storage.updateRun(runId, { status: 'cancelled' });
    await __awaitRunResumeChainForTests(runId);
    expect((await storage.getRun(runId))?.status).toBe('cancelled');
    expect(await completions(runId)).toEqual(['work']);
    expect(ran.publish).toBe(0);
  });

  it('a parked run without a snapshot and with another question open: the answer is stored and nothing starts', async () => {
    const { runId, gate, ran } = await unowned();
    await storage.updateRun(runId, { status: 'waiting-approval' });
    await __resolveAndResumeForTests(storage, hostSuite, gate, { action: 'approve' });
    await __awaitRunResumeChainForTests(runId);
    expect((await storage.getRun(runId))?.status).toBe('waiting-approval');
    expect((await storage.getInterrupt(gate))?.resolvedAt).toBeTruthy();
    expect(await completions(runId)).toEqual(['work']);
    expect(ran.publish).toBe(0);
  });

  it('the store fails now and then during the wait: only failures in a row end it', async () => {
    const { runId, gate, park } = await unowned();
    const script: boolean[] = [];
    const flaky = new Proxy(storage, {
      get: (t, key, r) => (key === 'getRun'
        ? async (id: string) => { if (id === runId && script.shift() === false) throw new Error('store blip'); return t.getRun(id); }
        : Reflect.get(t, key, r) as unknown),
    });
    await __resolveAndResumeForTests(flaky, hostSuite, gate, { action: 'approve' });
    script.push(false, false, false, true, false, false); // five failures, never five in a row
    await vi.waitFor(() => { expect(script).toEqual([]); }, { timeout: 15_000, interval: 20 });
    await park();
    await __awaitRunResumeChainForTests(runId);
    expect(await completions(runId)).toEqual(['a2', 'work']);
  }, 30_000);

  it('the store writes the claim but does not confirm it: the answer is applied once', async () => {
    const { def, ran, release } = branching();
    release();
    const run = await newRun(def.workflowId);
    await executeRun(storage, run, def);
    let claims = 0;
    const unconfirming = new Proxy(storage, {
      get: (t, key, r) => (key === 'claimRunExecution'
        ? async (...args: Parameters<typeof storage.claimRunExecution>) => { claims += 1; await t.claimRunExecution(...args); throw new Error('no answer'); }
        : Reflect.get(t, key, r) as unknown),
    });
    await __resolveAndResumeForTests(unconfirming, hostSuite, await gateOf(run.runId, 'a2'), { action: 'approve' });
    await __awaitRunResumeChainForTests(run.runId);
    expect(claims).toBe(1);
    expect(await completions(run.runId)).toEqual(['a2', 'work']);
    expect((await storage.getRun(run.runId))?.status).toBe('waiting-approval');
    expect(ran).toEqual({ work: 1, publish: 0 });
  });

  /** Parked at both approvals, with a second open copy of `a2`, as a restart leaves it. */
  async function askedTwice(laterMs: number) {
    const { def, ran, release } = branching();
    release();
    const run = await newRun(def.workflowId);
    await executeRun(storage, run, def);
    const older = (await storage.getInterrupt(await gateOf(run.runId, 'a2')))!;
    const newer: InterruptRecord = { ...older, interruptId: `${older.interruptId}-2`, token: `${older.token}-2`, createdAt: new Date(Date.parse(older.createdAt) + laterMs).toISOString() };
    await storage.insertInterrupt(newer);
    await storage.appendEvent({ eventId: randomUUID(), runId: run.runId, nodeId: 'a2', type: 'node.suspended', timestamp: new Date().toISOString(), payload: { interruptId: newer.interruptId, kind: newer.kind } });
    expect((await storage.getInterruptByNode(run.runId, 'a2'))?.interruptId, 'a person is shown the newer one').toBe(newer.interruptId);
    const answer = async (row: InterruptRecord, action: string): Promise<void> => {
      await __resolveAndResumeForTests(storage, hostSuite, row.interruptId, { action });
      await __awaitRunResumeChainForTests(run.runId);
    };
    const failed = async (): Promise<number> => (await storage.listEvents(run.runId)).filter((e) => e.type === 'node.failed').length;
    return { runId: run.runId, older, newer, ran, answer, failed };
  }

  it.each([['later', 1_000], ['at the same moment', 0]])('a gate asked twice (%s): the newer answer goes on, and the older card changes nothing after it', async (_when, laterMs) => {
    const { runId, older, newer, ran, answer, failed } = await askedTwice(laterMs);
    await answer(newer, 'approve');
    expect(await completions(runId)).toEqual(['a2', 'work']);
    await answer(older, 'reject');
    expect(await completions(runId)).toEqual(['a2', 'work']);
    expect(await failed()).toBe(0);
    expect((await storage.getRun(runId))?.status).toBe('waiting-approval');
    expect(ran.publish).toBe(0);
  });

  it.each([['later', 1_000], ['at the same moment', 0]])('a gate asked twice (%s): the older answer starts nothing', async (_when, laterMs) => {
    const { runId, older, newer, answer, failed } = await askedTwice(laterMs);
    await answer(older, 'reject');
    expect(await completions(runId)).toEqual(['work']);
    expect(await failed()).toBe(0);
    expect((await storage.getRun(runId))?.status).toBe('waiting-approval');
    expect((await storage.getInterrupt(newer.interruptId))?.resolvedAt).toBeFalsy();
    await answer(newer, 'approve');
    expect(await completions(runId)).toEqual(['a2', 'work']);
  });

  it('a gate asked twice, the newer one answered but not applied yet: the older answer is not applied in its place', async () => {
    const { runId, older, newer, answer, failed } = await askedTwice(1_000);
    expect(await storage.resolveInterrupt(newer.interruptId, { action: 'approve' }, new Date().toISOString())).toBe(true);
    await answer(older, 'reject');
    expect(await completions(runId)).toEqual(['work']);
    expect(await failed()).toBe(0);
    expect((await storage.getRun(runId))?.status).toBe('waiting-approval');
  });
});
