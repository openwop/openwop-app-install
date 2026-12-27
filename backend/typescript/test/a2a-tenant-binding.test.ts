/**
 * ADR 0552 P2 / RFC 0152 §E — identity: `tenant` is a hint, never a selector,
 * and a task the caller cannot read is INDISTINGUISHABLE from one that does not
 * exist.
 *
 * Two real principals against one real store, because the failure this guards
 * is only visible with two: a codec that ignores the binding entirely passes
 * every single-tenant test ever written. The store is the production
 * `DurableCollection` over `memory://` storage and the runs are real runs —
 * a stubbed store would be asserting the stub's isolation, not the host's.
 *
 * CancelTask is DOUBLE-GUARDED, by design: `a2aService.cancelTask` first reads
 * the record through `getA2aTaskFor(…, 'strict')` (outer guard: a foreign
 * record reads as missing), then re-checks `run.tenantId !== principal.tenantId`
 * on the backing run (inner guard). Removing either alone stays green (wave 58
 * probe `tb-cancelrunguard`: vacuous, as predicted); removing both reds the
 * CancelTask case (`tb-cancelboth-r2`).
 *
 * Tracker TST-BG1-12. Red when (probe-witnessed, wave 58): `readableBy` lets a
 * bound record cross tenants, or drops the strict or the operator arm; the
 * `tenant` hint selects the tenant; ListTasks reads beyond the tenant slice; the
 * message claim loses its denormalized `tenantId` (teardown misses it); both
 * CancelTask guards go. The "record and run" cases hold a record whose run is in
 * the other tenant, so there the inner CancelTask guard is witnessed on its own.
 *
 * @see spec/v1/a2a-integration.md §"A2A 1.0 versioned composition" §E
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleA2aRequest10 } from '../src/host/a2aServer10.js';
import { derivedA2aTaskId, handleA2aRequest } from '../src/host/a2aServer.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { initHostExtPersistence, purgeTenantHostExt } from '../src/host/hostExtPersistence.js';
import { createHostAdapterSuite } from '../src/host/index.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { A2aPrincipal, A2aServiceDeps } from '../src/host/a2aService.js';
import { __resetA2aTaskStore, getA2aMessageClaim, getA2aTask, setA2aPushSink, upsertA2aTask } from '../src/host/a2aTaskStore.js';

let storage: Storage;
let deps: A2aServiceDeps;

const ALICE: A2aPrincipal = { tenantId: 'tenant-alice', principalId: 'p-alice', protocolVersion: '1.0' };
const MALLORY: A2aPrincipal = { tenantId: 'tenant-mallory', principalId: 'p-mallory', protocolVersion: '1.0' };

function req(method: string, params: unknown, id = 1) {
  return { jsonrpc: '2.0' as const, id, method, params: params as Record<string, unknown> };
}

async function send(principal: A2aPrincipal, method: string, params: unknown, id = 1) {
  return handleA2aRequest10(req(method, params, id), { agentCard: {}, principal, deps });
}

beforeAll(async () => {
  // The push-config leg needs the capability ON, or it short-circuits on
  // PUSH_NOTIFICATION_NOT_SUPPORTED and never reaches the §E check it exists to
  // exercise — a green that measures the wrong refusal.
  process.env.OPENWOP_A2A_DURABLE_TASKS = 'true';
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  deps = { storage, hostSuite: createHostAdapterSuite({ storage }) };
});

beforeEach(async () => {
  await __resetA2aTaskStore();
});

afterAll(() => {
  delete process.env.OPENWOP_A2A_DURABLE_TASKS;
});

/** Open a real task under `principal` and return its id (= the run id). */
async function openTask(principal: A2aPrincipal, messageId: string): Promise<string> {
  const sent = await send(principal, 'SendMessage', {
    message: { messageId, role: 'ROLE_USER', parts: [{ text: 'hello' }] },
  });
  const id = ((sent.result as { task?: { id?: string } } | undefined)?.task?.id) ?? '';
  expect(id, 'the fixture failed to open a task — every assertion below would be vacuous').not.toBe('');
  return id;
}

describe('RFC 0152 §E — no enumeration across tenants', () => {
  it('GetTask on another tenant\'s task answers TASK_NOT_FOUND, exactly as a missing id does', async () => {
    const alicesTask = await openTask(ALICE, 'm-1');
    // Non-vacuity: Alice CAN read it, so a not-found for Mallory is isolation
    // rather than a broken fixture.
    const mine = await send(ALICE, 'GetTask', { id: alicesTask }, 2);
    expect(mine.error).toBeUndefined();
    expect((mine.result as { id?: string }).id).toBe(alicesTask);

    const theirs = await send(MALLORY, 'GetTask', { id: alicesTask }, 3);
    const absent = await send(MALLORY, 'GetTask', { id: 'run_no_such_thing' }, 4);
    expect(theirs.result).toBeUndefined();
    expect(theirs.error?.code).toBe(-32001);
    // The two answers must be BYTE-identical apart from the id echoed back, or
    // the difference is the enumeration oracle §E forbids.
    expect(theirs.error?.data).toEqual(absent.error?.data);
    expect(theirs.error?.code).toBe(absent.error?.code);
    // ADR 0744 — and the shared answer is the A2A 1.0.1 §9.5 `Any[]` with no
    // metadata at all, so the equality above compares real ErrorInfo content
    // rather than two empty objects (an `Object.keys` comparison of a
    // one-element array would be `["0"]` either way — vacuous).
    expect(absent.error?.data).toEqual([
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TASK_NOT_FOUND', domain: 'a2a-protocol.org' },
    ]);
  });

  it('CancelTask on another tenant\'s task is TASK_NOT_FOUND and does NOT move the run', async () => {
    const alicesTask = await openTask(ALICE, 'm-2');
    const before = await storage.getRun(alicesTask);
    const denied = await send(MALLORY, 'CancelTask', { id: alicesTask }, 5);
    expect(denied.error?.code).toBe(-32001);
    expect(denied.error?.data).toEqual([
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TASK_NOT_FOUND', domain: 'a2a-protocol.org' },
    ]);
    // The dangerous half: a refused cancel that cancelled anyway.
    expect((await storage.getRun(alicesTask))?.status).toBe(before?.status);
  });

  it('ListTasks never returns another tenant\'s task', async () => {
    const alicesTask = await openTask(ALICE, 'm-3');
    await openTask(MALLORY, 'm-4');
    const listed = await send(MALLORY, 'ListTasks', {}, 6);
    const ids = ((listed.result as { tasks?: Array<{ id?: string }> }).tasks ?? []).map((t) => t.id);
    expect(ids).not.toContain(alicesTask);
    // Non-vacuity: Mallory sees her OWN task, so the filter is not "return
    // nothing".
    expect(ids.length).toBeGreaterThan(0);
  });

  it('a push config cannot be attached to (or used to probe for) another tenant\'s task', async () => {
    const alicesTask = await openTask(ALICE, 'm-5');
    const denied = await send(
      MALLORY,
      'CreateTaskPushNotificationConfig',
      { taskId: alicesTask, url: 'https://cb.example/hook' },
      7,
    );
    expect(denied.error?.code).toBe(-32001);
    expect((await getA2aTask(alicesTask))?.pushConfig).toBeUndefined();
  });
});

describe('RFC 0152 §E — `tenant` is a hint, never a selector', () => {
  it('a disagreeing tenant hint is NEUTRALIZED to the principal\'s binding', async () => {
    // The run must be created in Mallory's tenant, not the one she asked for,
    // and nothing in the answer may reveal whether `tenant-alice` exists.
    const sent = await send(MALLORY, 'SendMessage', {
      tenant: ALICE.tenantId,
      message: { messageId: 'm-hint', role: 'ROLE_USER', parts: [{ text: 'take me to alice' }] },
    });
    const id = (sent.result as { task?: { id?: string } }).task?.id;
    expect(id).toBeDefined();
    expect((await storage.getRun(id!))?.tenantId).toBe(MALLORY.tenantId);
    expect((await getA2aTask(id!))?.tenantId).toBe(MALLORY.tenantId);
    // And the hint is not echoed back as if it had been honoured.
    expect(JSON.stringify(sent.result)).not.toContain(ALICE.tenantId);
  });

  it('a ListTasks tenant hint does not widen the result', async () => {
    const alicesTask = await openTask(ALICE, 'm-6');
    await openTask(MALLORY, 'm-7');
    const listed = await send(MALLORY, 'ListTasks', { tenant: ALICE.tenantId }, 8);
    const ids = ((listed.result as { tasks?: Array<{ id?: string }> }).tasks ?? []).map((t) => t.id);
    expect(ids).not.toContain(alicesTask);
    expect(ids.length).toBeGreaterThan(0);
  });
});

describe('ADR 0464 / ADR 0284 — the tenant-teardown claim is enforced, not asserted', () => {
  it('tenant teardown reaches BOTH the a2a task row and its messageId claim', async () => {
    // `subject-erasure-coverage.test.ts` exempts `a2a:task` and `a2a:msgclaim`
    // with `tenantTeardownClaim: true`. That registry entry is prose; this is
    // the check. The claim row is the one at risk: its identity lives in a
    // COMPOSITE KEY, so before `tenantId` was denormalized onto it the purge
    // could reach neither through `tenantOf` nor through the JSON probe, and
    // the row would have outlived the task it points at.
    const taskId = await openTask(ALICE, 'm-teardown');
    expect(await getA2aMessageClaim(ALICE.tenantId, ALICE.principalId, 'm-teardown')).toBe(taskId);

    await purgeTenantHostExt(ALICE.tenantId);

    expect(await getA2aTask(taskId), 'the durable task survived tenant teardown').toBeNull();
    expect(
      await getA2aMessageClaim(ALICE.tenantId, ALICE.principalId, 'm-teardown'),
      'the messageId claim survived tenant teardown — the exemption reason would be false',
    ).toBeNull();
  });

  it('teardown of ANOTHER tenant leaves these rows alone', async () => {
    // Non-vacuity: a purge that deleted everything would pass the case above.
    const taskId = await openTask(ALICE, 'm-teardown-2');
    await purgeTenantHostExt(MALLORY.tenantId);
    expect(await getA2aTask(taskId)).not.toBeNull();
    expect(await getA2aMessageClaim(ALICE.tenantId, ALICE.principalId, 'm-teardown-2')).toBe(taskId);
  });
});

describe('ADR 0552 P2 — the strict / operator read arms are BOTH real', () => {
  it('the 1.0 arm is STRICT: an unbound pre-P2 record is unreadable, not readable-by-all', async () => {
    // The permissive-resolver trap: a single lenient rule would serve unbound
    // rows to every tenant forever and nothing would notice, because the
    // migration has no deadline. 1.0 requires the binding.
    await upsertA2aTask({ taskId: 'legacy-task', runId: 'legacy-task', state: 'working' });
    const got = await send(ALICE, 'GetTask', { id: 'legacy-task' }, 9);
    expect(got.result).toBeUndefined();
    expect(got.error?.code).toBe(-32001);
  });

  it('at 0.3 an unbound record is not found for a tenant, on every method, and the row is kept', async () => {
    await upsertA2aTask({ taskId: 'legacy-task', runId: 'legacy-task', state: 'working' });
    const before = await getA2aTask('legacy-task');
    // `default` is a tenant like any other here: the operator is a flag, not a name.
    for (const tenantId of [ALICE.tenantId, 'default']) {
      const opts = { agentCard: {}, durableTasks: true, tenantId };
      for (const [method, params] of [
        ['tasks/get', {}],
        ['tasks/resubscribe', {}],
        ['tasks/pushNotificationConfig/set', { pushNotificationConfig: { url: 'https://hooks.example.com/push' } }],
        ['message/send', { agentId: 'peer.agent', message: { parts: [{ text: 'go' }] } }],
      ] as const) {
        const got = await handleA2aRequest(req(method, { ...params, id: 'legacy-task' }, 10), opts);
        expect(got.error, `${tenantId} ${method}`).toEqual({ code: -32001, message: 'task not found: legacy-task' });
      }
    }
    expect(await getA2aTask('legacy-task')).toEqual(before);
  });

  it('at 0.3 the wildcard operator still reads it, but not a record bound to a tenant', async () => {
    await upsertA2aTask({ taskId: 'legacy-task', runId: 'legacy-task', state: 'working' });
    await upsertA2aTask({ taskId: 'bound-task', runId: 'bound-task', state: 'working', tenantId: ALICE.tenantId });
    const get = (id: string) => handleA2aRequest(req('tasks/get', { id }, 10), {
      agentCard: {}, durableTasks: true, tenantId: 'default', operator: true,
    });
    expect(((await get('legacy-task')).result as { id?: string } | undefined)?.id).toBe('legacy-task');
    expect((await get('bound-task')).error?.code).toBe(-32001);
  });

  it('the 0.3 arm still refuses a record BOUND to another tenant', async () => {
    // A bound record is a decision someone made; no read arm undoes it.
    await upsertA2aTask({ taskId: 'bound-task', runId: 'bound-task', state: 'working', tenantId: ALICE.tenantId });
    const got = await handleA2aRequest(req('tasks/get', { id: 'bound-task' }, 11), {
      agentCard: {},
      durableTasks: true,
      tenantId: MALLORY.tenantId,
    });
    expect(got.result).toBeUndefined();
    expect(got.error?.code).toBe(-32001);
  });
});

describe('ADR 1045 D4 — a task record and its run are in the same tenant', () => {
  const HOOK = 'https://hooks.example.com/push';
  const pushed: unknown[] = [];

  beforeEach(() => {
    process.env.OPENWOP_A2A_STREAMING = 'true'; // or SubscribeToTask is refused before the record
    pushed.length = 0;
    setA2aPushSink((_target, event) => { pushed.push(event); });
    getAgentRegistry().register({
      agentId: 'peer.agent', persona: 'Peer', modelClass: 'general', systemPrompt: 'Respond.',
      packName: 'test', packVersion: '0', toolAllowlist: [], confidence: { defaultThreshold: 0.5 },
    });
  });
  afterEach(() => {
    delete process.env.OPENWOP_A2A_STREAMING;
    vi.restoreAllMocks();
    setA2aPushSink(null);
    getAgentRegistry()._resetForTest();
  });

  const send03 = (principal: A2aPrincipal, method: string, params: Record<string, unknown>) =>
    handleA2aRequest(req(method, params), {
      agentCard: {}, durableTasks: true, tenantId: principal.tenantId, principalId: principal.principalId,
    });
  const message03 = (principal: A2aPrincipal, extra: Record<string, unknown> = {}) =>
    send03(principal, 'message/send', { agentId: 'peer.agent', message: { parts: [{ text: 'go' }] }, ...extra });

  /** Alice's run, waiting on a `credential` interrupt. */
  async function alicesWaitingRun(messageId: string): Promise<string> {
    const runId = await openTask(ALICE, messageId);
    await storage.insertInterrupt({
      interruptId: `int-${messageId}`, runId, nodeId: 'gate', kind: 'credential', token: `tok-${messageId}`,
      data: { provider: 'example', scopes: ['read'], connectUrl: 'https://connect.example.com/a' },
      createdAt: new Date().toISOString(),
    });
    await storage.updateRun(runId, { status: 'waiting-input' });
    return runId;
  }

  it('every 1.0 method returns such a record as stored and never reads the other tenant\'s run', async () => {
    const runId = await alicesWaitingRun('m-run-1');
    // Control: Alice's own task does project the interrupt.
    expect((await send(ALICE, 'GetTask', { id: runId })).error).toBeUndefined();
    expect((await getA2aTask(runId))?.state).toBe('auth-required');

    await upsertA2aTask({ taskId: 'mallory-task', runId, tenantId: MALLORY.tenantId, state: 'working' });
    const interrupts = vi.spyOn(storage, 'listOpenInterrupts');
    const id = 'mallory-task';
    const answers = {
      push: await send(MALLORY, 'CreateTaskPushNotificationConfig', { taskId: id, url: HOOK }),
      get: await send(MALLORY, 'GetTask', { id }),
      list: await send(MALLORY, 'ListTasks', {}),
      subscribe: await send(MALLORY, 'SubscribeToTask', { id }),
      pushRead: await send(MALLORY, 'ListTaskPushNotificationConfigs', { taskId: id }),
      message: await send(MALLORY, 'SendMessage', { message: { messageId: 'm-run-1b', taskId: id, role: 'ROLE_USER', parts: [{ text: 'x' }] } }),
    };
    // Each method reached the record; none was refused before it.
    for (const name of ['push', 'get', 'list', 'subscribe', 'pushRead'] as const) {
      expect(answers[name].error, name).toBeUndefined();
    }
    expect(answers.message.error?.code).toBe(-32004);
    expect((answers.list.result as { tasks: unknown[] }).tasks).toHaveLength(1);
    expect(interrupts).not.toHaveBeenCalled();
    expect(JSON.stringify(answers)).not.toContain('connect.example.com');
    const after = await getA2aTask(id);
    expect(after?.state).toBe('working');
    expect(after?.statusMessage).toBeUndefined();
    expect(pushed).toEqual([]);
  });

  it('CancelTask on such a record is TASK_NOT_FOUND and does not move the run', async () => {
    const runId = await alicesWaitingRun('m-run-2');
    await upsertA2aTask({ taskId: 'mallory-task', runId, tenantId: MALLORY.tenantId, state: 'working' });
    expect((await send(MALLORY, 'CancelTask', { id: 'mallory-task' })).error?.code).toBe(-32001);
    expect((await storage.getRun(runId))?.status).toBe('waiting-input');
  });

  it('0.3 message/send with an id that names no readable task is -32001 and opens nothing', async () => {
    const runId = await openTask(ALICE, 'm-run-3');
    await __resetA2aTaskStore(); // the run is there, no task record names it
    for (const id of [runId, 'run_no_such_thing']) {
      const answer = await message03(MALLORY, { id });
      expect(answer.result, id).toBeUndefined();
      expect(answer.error, id).toEqual({ code: -32001, message: `task not found: ${id}` });
      expect(await getA2aTask(id), id).toBeNull();
    }
    // Control: with no id a task opens, and its id then resumes it.
    const opened = ((await message03(MALLORY)).result as { id?: string } | undefined)?.id;
    expect(opened).toBe(derivedA2aTaskId('peer.agent', MALLORY.tenantId));
    expect((await message03(MALLORY, { id: opened })).error).toBeUndefined();
  });

  it('0.3 message/send reads the task id in the message, and refuses two different ones', async () => {
    const send = (principal: A2aPrincipal, taskId: string, extra: Record<string, unknown> = {}) =>
      message03(principal, { message: { taskId, parts: [{ text: 'go' }] }, ...extra });
    const id = derivedA2aTaskId('peer.agent', ALICE.tenantId);
    // Opened here, under an id of its own, so that a send that ignores the id is seen.
    await upsertA2aTask({ taskId: 'alice-task', runId: 'alice-task', tenantId: ALICE.tenantId, protocolVersion: '0.3', contextId: 'ctx-a', state: 'working' });
    expect((await send(ALICE, 'alice-task')).result).toMatchObject({ id: 'alice-task' });
    expect((await send(ALICE, 'alice-task', { id: 'alice-task' })).result, 'the same id twice').toMatchObject({ id: 'alice-task' });
    expect(await getA2aTask(id), 'no other task was opened').toBeNull();

    // The same check as for `params.id`: another tenant's task and an unknown one look alike.
    for (const [who, taskId] of [[MALLORY, 'alice-task'], [ALICE, 'no-such-task']] as const) {
      expect((await send(who, taskId)).error, taskId).toEqual({ code: -32001, message: `task not found: ${taskId}` });
    }

    const before = await getA2aTask('alice-task');
    for (const other of ['no-such-task', id]) {
      expect((await send(ALICE, 'alice-task', { id: other })).error?.code, other).toBe(-32602);
      expect((await send(ALICE, other, { id: 'alice-task' })).error?.code, other).toBe(-32602);
    }
    expect(await getA2aTask('alice-task')).toEqual(before);
    expect(await getA2aTask(id)).toBeNull();

    // An empty id names nothing, as on the 1.0 interface: a new task opens.
    expect((await send(ALICE, '')).result).toMatchObject({ id });
  });

  it('0.3 message/send into a task that a workflow run stands behind is -32004 and changes nothing', async () => {
    const over10 = await openTask(ALICE, 'm-run-4');
    expect((await send(ALICE, 'CreateTaskPushNotificationConfig', { taskId: over10, url: HOOK })).error).toBeUndefined();
    // As `tasks/start` writes it: a tenant and a run, and no protocol version.
    const started = 'run-started';
    await upsertA2aTask({ taskId: started, runId: started, tenantId: ALICE.tenantId, state: 'input-required', interruptKind: 'approval' });
    pushed.length = 0;
    for (const taskId of [over10, started]) {
      const before = await getA2aTask(taskId);
      expect(before, taskId).not.toBeNull();
      for (const extra of [{ id: taskId }, { message: { taskId, parts: [{ text: 'go' }] } }]) {
        expect((await message03(ALICE, extra)).error?.code, taskId).toBe(-32004);
        // Another tenant still learns nothing.
        expect((await message03(MALLORY, extra)).error, taskId).toEqual({ code: -32001, message: `task not found: ${taskId}` });
      }
      expect(await getA2aTask(taskId), taskId).toEqual(before);
    }
    expect((await getA2aTask(over10))?.pushConfig?.url).toBe(HOOK);
    expect(pushed).toEqual([]);
  });

  it('a tenant\'s derived 0.3 id cannot be opened by another tenant, and is replaced if one holds it', async () => {
    const id = derivedA2aTaskId('peer.agent', ALICE.tenantId);
    expect((await message03(MALLORY, { id })).error?.code).toBe(-32001);
    expect(await getA2aTask(id)).toBeNull();

    // A record already stored under Alice's id by another tenant.
    await upsertA2aTask({ taskId: id, runId: id, tenantId: MALLORY.tenantId, contextId: 'ctx-m', state: 'working', pushConfig: { url: HOOK } });
    const mine = await message03(ALICE);
    expect(mine.error).toBeUndefined();
    const rec = await getA2aTask(id);
    expect(rec?.tenantId).toBe(ALICE.tenantId);
    expect(rec?.pushConfig).toBeUndefined();
    expect(rec?.contextId).toBeUndefined();
    expect(pushed).toEqual([]);
    expect((await send03(MALLORY, 'tasks/get', { id })).error?.code).toBe(-32001);
  });
});
