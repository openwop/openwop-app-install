/** ADR 1151: ONE real-v2 completed old→new cold SQLite upgrade journey.
 * Exact pack artifacts, normal admission, no restored/directly inserted runs.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { deploymentMarker } from '../src/host/oidcTrustGuard.js';
import { bareRunId } from './support/bareRunId.js';
import {
  PACK, CHAT, OPERATOR, REGISTRY, MODEL, REF, DUMMY_KEY, SEED, SEED_TASK, EVIDENCE, TASK, OLD_ANSWER, LIVE_TRAP,
  childEnvironment, createFixture, integer, layout, record, text, writeCapsule, type Capsule,
} from './support/coreAiOutcomeFixture.js';
// Bounds a hung fixture child, sized for a loaded merge-train gate (see startHost).
const BOOT_BOUND_MS = 60_000;

interface Termination { code: number | null; signal: NodeJS.Signals | null }
interface Host {
  proc: ChildProcess; base: string; ready: Record<string, unknown>;
  state(runIds?: string[]): Promise<Record<string, unknown>>;
  stop(): Promise<Termination>;
}
let capsule: Capsule | undefined, old: Host | undefined;
let live = true;
let orchestrationFault: Error | undefined;
const children = new Set<ChildProcess>();
const closeReceipts = new Map<ChildProcess, Promise<Termination>>();
function assertLive(): void {
  assert(live, 'Owned orchestration already closed');
  if (orchestrationFault) throw orchestrationFault;
}

async function startHost(phase: 'old' | 'fresh'): Promise<Host> {
  assertLive(); assert(capsule);
  const own = capsule;
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(deploymentMarker(process.env), null, 'ORIGINAL parent posture must admit a local test seam');
  const launchEnv = childEnvironment(own.root);
  const entry = fileURLToPath(new URL('./support/coreAiOutcomeHost.ts', import.meta.url));
  // Same real Node/tsx child convention as test/support/appProcess.ts.
  // Check ORIGINAL posture above before dropping every non-allowlisted env key.
  const proc = spawn(process.execPath, ['--import', 'tsx', entry, layout(own.root).capsule, own.nonce, phase], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: launchEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(proc);
  let ended = false, stopping = false, readyReceived = false, seq = 0;
  const pending = new Map<number, { yes: (value: Record<string, unknown>) => void; no: (error: Error) => void }>();
  let readyYes: ((value: Record<string, unknown>) => void) | undefined;
  let readyNo: ((error: Error) => void) | undefined;
  const readyPromise = new Promise<Record<string, unknown>>((yes, no) => { readyYes = yes; readyNo = no; });
  function fail(error: Error): void {
    orchestrationFault ??= error; // A late/unrequested IPC fault cannot disappear.
    clearTimeout(timer); readyNo?.(error);
    for (const waiter of pending.values()) waiter.no(error);
    pending.clear();
    // Only this exact fixture child is terminated; its actual close is still owed.
    if (!ended && proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  }
  // A cold tsx boot of the whole host takes ~5 s quiet but overran 15 s at load
  // 25-31 on 8 cores in merge trains T8/T8b (2026-12-13), passing alone each time.
  // The bound guards a hung child, not boot speed, so it is sized for a loaded gate.
  const timer = setTimeout(() => { fail(new Error('Owned SQLite host did not reach actual startup admission')); }, BOOT_BOUND_MS);
  const closed = new Promise<Termination>(resolve => {
    proc.once('close', (code, signal) => {
      ended = true; clearTimeout(timer);
      const error = new Error('Owned host closed before its pending operation settled');
      if (!stopping && live) fail(error);
      readyNo?.(error);
      for (const waiter of pending.values()) waiter.no(error);
      pending.clear(); resolve({ code, signal });
    });
  });
  closeReceipts.set(proc, closed);
  proc.once('error', fail);
  // Preserve full real child diagnostics in the test runner's stdout/stderr.
  proc.stdout?.on('data', (data: Buffer) => { process.stdout.write(data); });
  proc.stderr?.on('data', (data: Buffer) => { process.stderr.write(data); });
  proc.on('message', (value: unknown) => {
    try {
      const message = record(value);
      if (message.ready === true) {
        assert.equal(readyReceived, false, 'Duplicate child readiness');
        readyReceived = true;
        assert.equal(message.nonce, own.nonce); assert.equal(message.phase, phase);
        assert.equal(integer(message.pid), proc.pid);
        const port = integer(message.port); assert(port > 0 && port <= 65535);
        clearTimeout(timer); readyYes?.(message); return;
      }
      const id = integer(message.id), waiter = pending.get(id);
      assert(waiter, 'Unrequested child IPC reply');
      if (message.ok !== true) { pending.delete(id); waiter.no(new Error(text(message.error))); return; }
      const state = record(message.state); pending.delete(id); waiter.yes(state);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      fail(failure);
    }
  });
  function send(cmd: 'state' | 'exit', id: number, runIds: string[] = []): void {
    assertLive(); assert(!ended && proc.connected, 'No command may target an ended host');
    proc.send({ id, cmd, runIds, nonce: own.nonce }, error => { if (error) fail(error); });
  }
  const ready = await readyPromise; assertLive();
  const base = 'http://127.0.0.1:' + integer(ready.port);
  return { proc, base, ready,
    state(runIds: string[] = []) {
      assertLive(); const id = ++seq;
      return new Promise<Record<string, unknown>>((yes, no) => {
        pending.set(id, { yes, no });
        try { send('state', id, runIds); } catch (error) { pending.delete(id); no(error instanceof Error ? error : new Error(String(error))); }
      });
    },
    async stop() {
      assertLive(); assert(!ended, 'A spontaneous exit is not the requested shutdown control');
      stopping = true;
      send('exit', ++seq);
      const receipt = await closed; assertLive();
      expect(receipt).toEqual({ code: 0, signal: null });
      expect(proc.exitCode).toBe(0); expect(proc.signalCode).toBeNull();
      return receipt;
    },
  };
}
function http(base: string) {
  const origin = new URL(base); assert.equal(origin.protocol, 'http:'); assert.equal(origin.hostname, '127.0.0.1');
  let cookie = '';
  async function request(method: 'GET' | 'POST', path: string, body?: unknown) {
    assertLive(); assert(path.startsWith('/'));
    const response = await fetch(base + path, { method, redirect: 'error', headers: {
      'content-type': 'application/json', 'OpenWOP-Version': '2.0', 'accept-language': 'en',
      ...(cookie ? { cookie } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assertLive();
    const headers: Headers & { getSetCookie?: () => string[] } = response.headers;
    assert(typeof headers.getSetCookie === 'function');
    for (const value of headers.getSetCookie()) { const next = /(__session=[^;]+)/.exec(value)?.[1]; if (next) cookie = next; }
    const raw: unknown = await response.json(); assertLive();
    return { status: response.status, body: record(raw), headers: response.headers };
  }
  return { get: (path: string) => request('GET', path), post: (path: string, body?: unknown) => request('POST', path, body),
    hasCookie: () => cookie.startsWith('__session=') };
}
type Client = ReturnType<typeof http>;
async function admit(host: Host): Promise<Client> {
  const client = http(host.base);
  const login = await client.post('/host/openwop-app/test/login', { email: 'core-ai-outcome@example.invalid', tenantId: OPERATOR });
  expect(login.status, JSON.stringify(login.body)).toBe(201); expect(text(record(login.body.user).userId).length).toBeGreaterThan(0);
  expect(client.hasCookie()).toBe(true); return client;
}
async function catalog(client: Client, descriptor: '1.0.0' | '1.1.0'): Promise<void> {
  const response = await client.get('/host/openwop-app/node-catalog'); expect(response.status).toBe(200);
  assert(Array.isArray(response.body.nodes));
  const row = response.body.nodes.map(record).find(n => n.typeId === CHAT); assert(row);
  expect(row).toMatchObject({ typeId: CHAT, version: descriptor, source: 'pack', packName: PACK });
}
function selected(state: Record<string, unknown>, version: '1.5.2' | '1.6.0'): void {
  expect(state).toMatchObject({ version, markerValid: true, unexpected: [], bodyEntries: 0, invocationWrites: 0, invocationClaims: 0, toolInvocationWrites: 0, toolEventWrites: 0, usageWrites: 0, provider: [] });
  expect(state.marker).toMatchObject({ name: PACK, version, registry: REGISTRY, publicKeyRef: 'core-ai-outcome-key' });
  expect(state.selected).toMatchObject({ typeId: CHAT, moduleVersion: version, role: 'side-effect',
    sideEffecting: true, effective: true, sameObject: true, placement: { kind: 'in-process' },
    origin: { packName: PACK, packVersion: version, tier: 'operator-trusted', typeId: CHAT },
    census: { pack: PACK, served: true, why: 'role-side-effect' } });
  for (const ext of ['json', 'tgz', 'sig']) {
    assert(Array.isArray(state.requests));
    expect(state.requests.filter(url => url === REGISTRY + '/v2/packs/' + PACK + '/-/' + version + '.' + ext)).toHaveLength(1);
  }
}
async function terminal(client: Client, wireId: string): Promise<Record<string, unknown>[]> {
  await vi.waitFor(async () => {
    const snapshot = await client.get('/runs/' + encodeURIComponent(wireId));
    expect(snapshot.status, JSON.stringify(snapshot.body)).toBe(200); expect(snapshot.body.status).toBe('completed');
  });
  const poll = await client.get('/runs/' + encodeURIComponent(wireId) + '/events/poll?timeout=1&limit=1000');
  expect(poll.status, JSON.stringify(poll.body)).toBe(200); assert(Array.isArray(poll.body.events));
  const events = poll.body.events.map(record);
  expect(events.filter(e => e.type === 'run.completed')).toHaveLength(1);
  expect(events.filter(e => e.type === 'run.failed' || text(e.type).startsWith('replay.diverged'))).toEqual([]);
  return events;
}
function output(events: Record<string, unknown>[], nodeId: string): Record<string, unknown> {
  // The real major-2 envelope and payload both retain nodeId; no v1 body proxy.
  const completed = events.filter(e => e.type === 'node.completed' && e.nodeId === nodeId);
  expect(completed).toHaveLength(1); return record(record(completed[0]!.payload).outputs);
}
function stored(state: Record<string, unknown>, bare: string): Record<string, unknown> { return record(record(state.runs)[bare]); }
function closed(phase: 'old' | 'fresh', pid: number): void {
  assert(capsule); const receipt = record(JSON.parse(readFileSync(join(capsule.root, phase + '-closed.json'), 'utf8')));
  expect(receipt).toEqual({ phase, pid, listenerClosed: true, storageCloseAttempted: true, lateBlocked: [], unexpected: [], failures: [] });
}
beforeAll(async () => { capsule = createFixture(); old = await startHost('old'); }, BOOT_BOUND_MS + 30_000);
afterAll(async () => {
  live = false;
  for (const proc of children) if (proc.exitCode === null && proc.signalCode === null && proc.pid !== undefined) proc.kill('SIGKILL');
  await Promise.all(closeReceipts.values());
  if (capsule) rmSync(capsule.root, { recursive: true, force: true });
  if (orchestrationFault) throw orchestrationFault;
});
it('serves the exact completed 1.5.2 nth outcomes after a genuine cold 1.6.0 upgrade; the same current live HTTP launch reaches transport', async () => {
  assert(capsule && old); selected(record(old.ready.state), '1.5.2');
  const client = await admit(old); await catalog(client, '1.0.0');
  const credential = await client.post('/host/openwop-app/byok/secrets', { credentialRef: REF, value: DUMMY_KEY });
  expect(credential.status, JSON.stringify(credential.body)).toBe(201); expect(credential.body.credentialRef).toBe(REF);
  const definition: WorkflowDefinition = {
    workflowId: 'core-ai-outcome.' + capsule.nonce,
    nodes: [
      { nodeId: 'source', typeId: CHAT, inputs: { messages: [{ role: 'user', content: SEED }] }, config: { provider: 'google', model: MODEL, systemPrompt: SEED_TASK } },
      { nodeId: 'chat', typeId: CHAT, config: { provider: 'google', model: MODEL, systemPrompt: TASK } },
    ],
    edges: [{ edgeId: 'evidence', sourceNodeId: 'source', sourceOutput: 'content', targetNodeId: 'chat', targetInput: 'input' }],
    // A pin names the node's own version (1.0.0 in pack 1.5.2, 1.1.0 in pack 1.6.0).
    metadata: { expandedFrom: { nodePins: { [CHAT]: '1.0.0' } } },
  };
  const registered = await client.post('/host/openwop-app/workflows', definition);
  expect(registered.status, JSON.stringify(registered.body)).toBe(201); expect(registered.body.workflowId).toBe(definition.workflowId);
  const start = await client.post('/runs', { workflowId: definition.workflowId, inputs: {}, configurable: { version: 1, ai: { credentialRef: REF } } });
  expect(start.status, JSON.stringify(start.body)).toBe(201);
  const sourceId = text(start.body.runId), sourceBare = bareRunId(sourceId);
  const sourceEvents = await terminal(client, sourceId);
  expect(output(sourceEvents, 'source').content).toBe(EVIDENCE); expect(output(sourceEvents, 'chat').content).toBe(OLD_ANSWER);
  const sourceState = await old.state([sourceBare]), source = stored(sourceState, sourceBare), sourceRow = record(source.run);
  expect(sourceState).toMatchObject({ bodyEntries: 2, invocationWrites: 2, toolInvocationWrites: 0, toolEventWrites: 0, usageWrites: 2 });
  expect(sourceState.provider).toHaveLength(2);
  expect(record(sourceRow.metadata).owner).toBeDefined(); expect(sourceRow.tenantId).toBe(OPERATOR);
  expect(record(sourceRow.metadata).definitionRevision).toBe(registered.body.revision);
  expect(record(record(record(record(source.revision).definition).metadata).expandedFrom).nodePins).toEqual({ [CHAT]: '1.0.0' });
  expect(record(sourceRow.metadata).nodePinMismatches).toBeUndefined();
  assert(Array.isArray(source.records)); expect(source.records).toHaveLength(2);
  expect(source.records.map(record).map(r => record(r.effect)).sort((a, b) => text(a.nodeId).localeCompare(text(b.nodeId))).map(e => [e.nodeId, e.attempt, e.completed])).toEqual([
    ['chat', 1, true], ['source', 1, true],
  ]);
  assert(Array.isArray(sourceState.provider));
  expect(JSON.stringify(record(sourceState.provider[0]).body)).toContain(SEED);
  // Original 1.5.2 loses the unwrapped scalar: this is the historical bug,
  // not a successful grounding assertion. Bind the exact request it did send.
  const oldChatRequest = record(record(sourceState.provider[1]).body);
  expect(oldChatRequest.contents).toEqual([{ role: 'user', parts: [{ text: TASK }] }]);
  expect(oldChatRequest.systemInstruction).toBeUndefined();
  expect(JSON.stringify(oldChatRequest)).not.toContain(EVIDENCE);
  assert(Array.isArray(source.outcomes));
  expect(source.outcomes.map(record).map(o => [o.nodeId, o.nth])).toEqual([
    ['source', [[1, { kind: 'completed', outputs: output(sourceEvents, 'source') }]]],
    ['chat', [[1, { kind: 'completed', outputs: output(sourceEvents, 'chat') }]]],
  ]);
  const oldPid = old.proc.pid; assert(oldPid); const oldExit = await old.stop(); expect(oldExit.code).toBe(0); closed('old', oldPid);
  writeCapsule({ root: capsule.root, nonce: capsule.nonce, phase: 'old-exited', oldPid, oldExitCode: 0, oldDigest: text(sourceState.digest) });
  const fresh = await startHost('fresh'); expect(fresh.proc.pid).not.toBe(oldPid); selected(record(fresh.ready.state), '1.6.0');
  const consumer = await admit(fresh); await catalog(consumer, '1.1.0');
  const before = await fresh.state([sourceBare]); expect(stored(before, sourceBare)).toEqual(source);
  // HTTP performs the actual owner, revision/relaunch, plan and preflight guards.
  // No ctx.definition/direct insert or synthetic exemption is supplied.
  const fork = await consumer.post('/runs/' + encodeURIComponent(sourceId) + ':fork', { mode: 'replay' });
  expect(fork.status, JSON.stringify(fork.body)).toBe(201); const forkId = text(fork.body.runId), forkBare = bareRunId(forkId);
  const replayEvents = await terminal(consumer, forkId);
  expect(output(replayEvents, 'source')).toEqual(output(sourceEvents, 'source'));
  expect(output(replayEvents, 'chat')).toEqual(output(sourceEvents, 'chat'));
  expect(replayEvents.filter(e => e.type === 'provider.usage')).toEqual([]);
  const after = await fresh.state([sourceBare, forkBare]), replay = stored(after, forkBare), replayRow = record(replay.run);
  expect(after).toMatchObject({ bodyEntries: 0, invocationWrites: 0, invocationClaims: 0, toolInvocationWrites: 0, toolEventWrites: 0, usageWrites: 0, provider: [], unexpected: [] });
  expect(replay.records).toEqual([]); expect(stored(after, sourceBare)).toEqual(source);
  expect(replayRow).toMatchObject({ tenantId: OPERATOR, parentRunId: sourceBare, forkMode: 'replay', inputs: sourceRow.inputs, configurable: sourceRow.configurable });
  expect(record(replayRow.metadata)).toMatchObject({ owner: record(sourceRow.metadata).owner,
    definitionRevision: record(sourceRow.metadata).definitionRevision, definitionResolvedFrom: 'revision' });
  // A real NEW HTTP live run in the same current host proves the transport/call
  // and storage observers would see forbidden replay execution. No reset/cache edit.
  const current = await consumer.post('/runs', { workflowId: definition.workflowId, inputs: {}, configurable: { version: 1, ai: { credentialRef: REF } } });
  expect(current.status, JSON.stringify(current.body)).toBe(201); const currentId = text(current.body.runId), currentBare = bareRunId(currentId);
  const currentEvents = await terminal(consumer, currentId); expect(output(currentEvents, 'chat').content).toBe(LIVE_TRAP);
  const positive = await fresh.state([sourceBare, forkBare, currentBare]);
  expect(positive).toMatchObject({ bodyEntries: 2, invocationWrites: 2, toolInvocationWrites: 0, toolEventWrites: 0, usageWrites: 2, unexpected: [] }); expect(positive.provider).toHaveLength(2);
  assert(Array.isArray(positive.provider));
  const currentChatRequest = record(record(positive.provider[1]).body);
  expect(currentChatRequest.contents).toEqual([{ role: 'user', parts: [{ text: EVIDENCE }] }]);
  expect(currentChatRequest.systemInstruction).toEqual({ parts: [{ text: TASK }] });
  expect(stored(positive, currentBare).records).toHaveLength(2); expect(stored(positive, sourceBare)).toEqual(source);
  expect(currentEvents.filter(e => e.type === 'provider.usage')).toHaveLength(2);
  expect(record(record(stored(positive, currentBare).run).metadata).nodePinMismatches).toEqual([{ typeId: CHAT, pinned: '1.0.0', installed: '1.1.0' }]);
  console.info('adr1151 actual cold-upgrade observations', JSON.stringify({ oldPid, freshPid: fresh.proc.pid, sourceId, forkId, currentId,
    selected: positive.selected, sourceRecords: source.records, sourceOutcomes: source.outcomes,
    replayCounters: { bodyEntries: after.bodyEntries, provider: after.provider, invocationWrites: after.invocationWrites,
      invocationClaims: after.invocationClaims, toolInvocationWrites: after.toolInvocationWrites, toolEventWrites: after.toolEventWrites, usageWrites: after.usageWrites },
    liveCounters: { bodyEntries: positive.bodyEntries, providerCalls: Array.isArray(positive.provider) ? positive.provider.length : -1, invocationWrites: positive.invocationWrites, usageWrites: positive.usageWrites } }));
  const freshPid = fresh.proc.pid; assert(freshPid); await fresh.stop(); closed('fresh', freshPid);
}, 2 * BOOT_BOUND_MS + 60_000);
