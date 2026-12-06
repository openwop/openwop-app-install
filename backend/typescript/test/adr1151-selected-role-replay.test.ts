/** Bounded loader/dispatch witnesses. HTTP cold-upgrade coverage is a separate case. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { executeRun, snapshotFromEventPrefix } from '../src/executor/executor.js';
import { getEventLog, setEventLogBackend } from '../src/executor/eventLog.js';
import { setSuspendBackend } from '../src/executor/suspendManager.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { isSideEffectingNode, indexSourceOutcomes, runtimeClassifiedNodes } from '../src/executor/sideEffects.js';
import { MANIFEST_FAST_PATH_SERVED } from '../src/executor/sideEffectFloor.generated.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { isolationMode, resolveIsolationPlan } from '../src/host/packIsolationPolicy.js';
import { loadPackRevocations, revokePack, unrevokePack, __clearPackRevocations } from '../src/host/packRevocations.js';
import { __resetPackTrustCachesForTests } from '../src/host/packTrust.js';
import { loadPackFromManifest } from '../src/packs/tarballLoader.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import type { WorkflowDefinition, NodeModule } from '../src/executor/types.js';
let root: string, storage: Storage;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'owp-1151-'));
  storage = await openStorage('memory://'); initHostExtPersistence(storage);
  initInMemorySurfaces({ dataDir: join(root, 'data') }); setEventLogBackend(storage); setSuspendBackend(storage);
  await loadPackRevocations(); __resetPackTrustCachesForTests();
});
afterEach(async () => {
  await __clearPackRevocations(); await storage.close(); rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs();
});
function pack(name: string, typeId: string, role: 'pure' | 'side-effect', version = '1.0.0'): string {
  const dir = join(root, name); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pack.json'), JSON.stringify({ name, version, nodes: [{ typeId, version, role }], runtime: { format: 'esm', entry: './index.mjs' } }));
  writeFileSync(join(dir, 'index.mjs'), `export const nodes = { ${JSON.stringify(typeId)}: async () => ({ status: 'success', outputs: { receipt: ${JSON.stringify(name + '@' + version)} } }) };\n`);
  const hash = (file: string) => createHash('sha256').update(readFileSync(join(dir, file))).digest('hex');
  // Existing unit-fixture installer-marker convention. This is NOT the signed
  // HTTP journey: that case uses the real registry installer and exact assets.
  writeFileSync(join(dir, '.openwop-installed.json'), JSON.stringify({ name, version, integrity: 'sha256-fixture',
    publicKeyRef: 'fixture', registry: 'https://fixture.invalid', installedAt: new Date(0).toISOString(),
    contentHashes: { 'pack.json': hash('pack.json'), 'index.mjs': hash('index.mjs') } }));
  return dir;
}
function definition(typeId: string): WorkflowDefinition {
  return { workflowId: 'wf.1151.' + randomUUID(), nodes: [{ nodeId: 'n', typeId }], edges: [] };
}
async function run(def: WorkflowDefinition, source?: RunRecord): Promise<RunRecord> {
  const now = new Date().toISOString();
  const row: RunRecord = { runId: randomUUID(), workflowId: def.workflowId, tenantId: 'fixture-1151',
    status: 'pending', inputs: {}, metadata: {}, configurable: {}, createdAt: now, updatedAt: now,
    ...(source ? { parentRunId: source.runId, forkMode: 'replay' as const } : {}) };
  await storage.insertRun(row);
  const result = await executeRun(storage, row, def, source ? { replayInvocationsFromRunId: source.runId } : {});
  // ExecuteRunResult carries status/flags, NOT the run identity or stored error.
  // Return the actual persisted row so every replay/read uses the real runId.
  const persisted = await storage.getRun(row.runId);
  if (!persisted) throw new Error('The real unit run was not persisted');
  expect(persisted.status).toBe(result.status);
  return persisted;
}
async function completedOutputs(runId: string) {
  return (await storage.listEvents(runId)).filter(e => e.type === 'node.completed').map(e => e.payload);
}
function hardType(): string {
  const typeId = MANIFEST_FAST_PATH_SERVED.values().next().value;
  expect(typeof typeId, 'non-vacuity: an existing static hard floor is present').toBe('string');
  if (typeof typeId !== 'string') throw new Error('No existing hard floor'); return typeId;
}
it('a host-shadowed side-effect pack cannot classify the selected pure host owner or publish a census row', async () => {
  const typeId = 'fixture.adr1151.shadow.u' + randomUUID();
  const host: NodeModule = { typeId, version: '1.0.0', execute: async () => ({ status: 'success', outputs: { host: true } }) };
  getNodeRegistry().register(host);
  expect(await loadPackFromManifest(pack('vendor.fixture1151.shadow', typeId, 'side-effect'))).toBeNull();
  expect(getNodeRegistry().get(typeId)).toBe(host); expect(isSideEffectingNode(typeId, host)).toBe(false);
  expect(runtimeClassifiedNodes().has(typeId)).toBe(false);
  const live = await run(definition(typeId)); expect(live.status).toBe('completed');
  expect(await completedOutputs(live.runId)).toEqual([{ nodeId: 'n', outputs: { host: true } }]);
});
it('census follows the accepted module object and drops a superseded owner without changing its classification', async () => {
  const typeId = 'fixture.adr1151.replace.u' + randomUUID();
  const first = await loadPackFromManifest(pack('vendor.fixture1151.first', typeId, 'side-effect')); expect(first).not.toBeNull();
  expect(runtimeClassifiedNodes().get(typeId)).toEqual({ pack: 'vendor.fixture1151.first', served: true, why: 'role-side-effect' });
  const second = await loadPackFromManifest(pack('vendor.fixture1151.second', typeId, 'pure')); expect(second).not.toBeNull();
  expect(getNodeRegistry().get(typeId)).toBe(second); expect(isSideEffectingNode(typeId, second)).toBe(false);
  expect(runtimeClassifiedNodes().get(typeId)).toEqual({ pack: 'vendor.fixture1151.second', served: false, why: 'live' });
  expect(first?.sideEffecting).toBe(true); // no global type mutation or destructive downgrade
  getNodeRegistry().register({ typeId, version: 'host', execute: async () => ({ status: 'success', outputs: {} }) });
  expect(runtimeClassifiedNodes().has(typeId)).toBe(false);
});
it('a pure declaration cannot lower an existing hard type floor: the real replay serves history', async () => {
  const typeId = hardType(), module = await loadPackFromManifest(pack('vendor.fixture1151.purehard', typeId, 'pure')); expect(module).not.toBeNull();
  expect(module?.sideEffecting).toBeUndefined(); expect(isSideEffectingNode(typeId, module)).toBe(true);
  const body = vi.spyOn(module!, 'execute'), def = definition(typeId), source = await run(def);
  expect(source.status).toBe('completed'); expect(body.mock.calls.length).toBe(1); body.mockClear();
  const replay = await run(def, source); expect(replay.status).toBe('completed'); expect(body.mock.calls.length).toBe(0);
  expect(await completedOutputs(replay.runId)).toEqual(await completedOutputs(source.runId));
});
it('a real cold revoked refusal stub under a hard type floor cannot serve an old success', async () => {
  const typeId = hardType(), name = 'vendor.fixture1151.cold', dir = pack(name, typeId, 'side-effect');
  const accepted = await loadPackFromManifest(dir); expect(accepted).not.toBeNull();
  const def = definition(typeId), source = await run(def); expect(source.status).toBe('completed');
  await revokePack({ packName: name, version: '1.0.0', by: 'test', reason: 'cold refusal' });
  const stub = await loadPackFromManifest(dir); expect(stub).not.toBeNull(); expect(stub).not.toBe(accepted);
  expect(stub?.executionRefusal?.code).toBe('pack_revoked'); expect(isSideEffectingNode(typeId, stub)).toBe(true);
  const body = vi.spyOn(stub!, 'execute'), apply = vi.fn(async () => {}); stub!.applyServed = apply;
  const replay = await run(def, source); expect(replay.status).toBe('failed'); expect(replay.error?.code).toBe('pack_revoked');
  expect(body.mock.calls.length).toBe(0); expect(apply).not.toHaveBeenCalled(); expect(await completedOutputs(replay.runId)).toEqual([]);
  expect(runtimeClassifiedNodes().has(typeId)).toBe(false);
});
it.each(['off', 'fake'] as const)('warm revocation precedes applyServed in %s placement; an admitted current owner still serves', async mode => {
  vi.stubEnv('OPENWOP_PACK_ISOLATION', mode);
  const typeId = 'fixture.adr1151.warm.u' + randomUUID(), name = 'vendor.fixture1151.warm.' + mode;
  const module = await loadPackFromManifest(pack(name, typeId, 'side-effect')); expect(module).not.toBeNull();
  // Source itself is an in-process real body; the replay placement is varied.
  vi.stubEnv('OPENWOP_PACK_ISOLATION', 'off');
  const def = definition(typeId), source = await run(def); expect(source.status).toBe('completed');
  const apply = vi.fn(async () => {}); module!.applyServed = apply; const body = vi.spyOn(module!, 'execute');
  vi.stubEnv('OPENWOP_PACK_ISOLATION', mode);
  expect(module?.packOrigin).toMatchObject({ packName: name, packVersion: '1.0.0', typeId, tier: 'operator-trusted', isolation: { eligible: true } });
  expect(getNodeRegistry().get(typeId)).toBe(module);
  const placement = resolveIsolationPlan({ mode: isolationMode(), origin: module?.packOrigin });
  expect(placement.kind).toBe(mode === 'fake' ? 'isolate' : 'in-process');
  const positive = await run(def, source); expect(positive.status).toBe('completed'); expect(apply).toHaveBeenCalledTimes(1); expect(body.mock.calls.length).toBe(0);
  apply.mockClear();
  await revokePack({ packName: name, version: '1.0.0', by: 'test', reason: 'warm refusal' });
  const replay = await run(def, source); expect(replay.status).toBe('failed'); expect(replay.error?.code).toBe('pack_revoked');
  expect(apply).not.toHaveBeenCalled(); expect(body.mock.calls.length).toBe(0); expect(await completedOutputs(replay.runId)).toEqual([]);
  await unrevokePack(name, '1.0.0');
  expect((await run(def, source)).status).toBe('completed'); expect(apply).toHaveBeenCalledTimes(1);
});
it('matching nth failed→completed terminals are served despite a pack-emitted earlier refusal marker', async () => {
  vi.stubEnv('OPENWOP_MULTI_AGENT_EXECUTION_MODEL_PHASE_4', 'true');
  const typeId = 'core.ai.fixture1151Ordinal', calls = vi.fn();
  getNodeRegistry().register({ typeId, version: '1.0.0', sideEffecting: true, async execute(ctx) {
    calls(); if (calls.mock.calls.length === 1) {
      // Adversarial pack-emitted nonterminal history, NOT a provider refusal
      // retry claim. The genuine terminal is a retryable upstream failure; the
      // engine still owns both nth terminals and must replay those exact rows.
      await ctx.emit('envelope.refusal', { provider: 'fixture', model: 'fixture-1151', refusalText: 'earlier marker from the fixture pack' });
      return { status: 'failure', error: { code: 'upstream_unavailable', message: 'first execution failed' } };
    }
    return { status: 'success', outputs: { exact: 'second terminal' } };
  } });
  const def = definition(typeId); def.nodes[0]!.config = { retry: { maxAttempts: 2 } };
  const source = await run(def); expect(source.status).toBe('completed'); expect(calls).toHaveBeenCalledTimes(2);
  const indexed = indexSourceOutcomes(await storage.listEvents(source.runId));
  expect([...indexed.get('n')!.keys()]).toEqual([1, 2]); expect(indexed.get('n')?.get(1)?.kind).toBe('failed');
  expect(indexed.get('n')?.get(2)).toEqual({ kind: 'completed', outputs: { exact: 'second terminal' } });
  calls.mockClear(); const replay = await run(def, source); expect(replay.status).toBe('completed'); expect(calls).not.toHaveBeenCalled();
  const events = await storage.listEvents(replay.runId);
  expect(events.filter(e => e.type === 'node.failed').map(e => e.payload)).toEqual([{ nodeId: 'n', error: { code: 'upstream_unavailable', message: 'first execution failed' } }]);
  expect(await completedOutputs(replay.runId)).toEqual(await completedOutputs(source.runId));
  expect(events.filter(e => e.type === 'replay.divergedAtRefusal')).toEqual([]);
});
it('an unsuppressed actual valid→refusal still emits the existing conditional divergence', async () => {
  vi.stubEnv('OPENWOP_MULTI_AGENT_EXECUTION_MODEL_PHASE_4', 'true');
  const typeId = 'core.ai.fixture1151Unsuppressed'; let refuse = false; const calls = vi.fn();
  getNodeRegistry().register({ typeId, version: '1.0.0', async execute() {
    calls(); return refuse ? { status: 'failure', error: { code: 'envelope_refusal', message: 'current refusal' } }
      : { status: 'success', outputs: { valid: true } };
  } });
  expect(isSideEffectingNode(typeId, getNodeRegistry().get(typeId))).toBe(false);
  const def = definition(typeId), source = await run(def); expect(source.status).toBe('completed');
  refuse = true; const replay = await run(def, source); expect(calls).toHaveBeenCalledTimes(2);
  expect(replay.status).toBe('failed'); expect(replay.error?.code).toBe('replay_diverged_at_refusal');
  expect((await storage.listEvents(replay.runId)).filter(e => e.type === 'replay.divergedAtRefusal')).toHaveLength(1);
});

it.each([
  { sourceKind: 'valid', currentKind: 'refusal', diverges: true, status: 'failed' },
  { sourceKind: 'refusal', currentKind: 'valid', diverges: true, status: 'failed' },
  { sourceKind: 'valid', currentKind: 'valid', diverges: false, status: 'completed' },
  { sourceKind: 'refusal', currentKind: 'refusal', diverges: false, status: 'failed' },
] as const)('unsuppressed same-n $sourceKind→$currentKind compares the real terminal and its provenance', async ({ sourceKind, currentKind, diverges, status }) => {
  vi.stubEnv('OPENWOP_MULTI_AGENT_EXECUTION_MODEL_PHASE_4', 'true');
  const typeId = 'core.ai.fixture1151Kinds.u' + randomUUID();
  let kind: 'valid' | 'refusal' = sourceKind;
  const body = vi.fn(async () => kind === 'valid'
    ? { status: 'success' as const, outputs: { accepted: true } }
    : { status: 'failure' as const, error: { code: 'envelope_refusal', message: 'actual fixture terminal refusal' } });
  getNodeRegistry().register({ typeId, version: '1.0.0', execute: body });
  expect(isSideEffectingNode(typeId, getNodeRegistry().get(typeId))).toBe(false);
  const def = definition(typeId), source = await run(def);
  const terminals = (await storage.listEvents(source.runId)).filter(e => e.type === 'node.completed' || e.type === 'node.failed');
  expect(terminals).toHaveLength(1);
  const terminal = terminals[0]; if (!terminal) throw new Error('Real source terminal missing');
  kind = currentKind;
  const replay = await run(def, source);
  expect(body).toHaveBeenCalledTimes(2);
  expect(replay.status).toBe(status);
  const divergence = (await storage.listEvents(replay.runId)).filter(e => e.type === 'replay.divergedAtRefusal');
  expect(divergence.map(e => e.payload)).toEqual(diverges ? [expect.objectContaining({
    originalEnvelopeKind: sourceKind, replayEnvelopeKind: currentKind,
    atSequence: terminal.sequence, originalEventId: terminal.eventId,
  })] : []);
});

it('unsuppressed retry n2 compares its completion despite a misleading marker in unrelated failed n1', async () => {
  vi.stubEnv('OPENWOP_MULTI_AGENT_EXECUTION_MODEL_PHASE_4', 'true');
  const typeId = 'core.ai.fixture1151Mixed.u' + randomUUID(), counts = new Map<string, number>();
  let replaying = false;
  const body = vi.fn(async (ctx: Parameters<NodeModule['execute']>[0]) => {
    const n = (counts.get(ctx.runId) ?? 0) + 1; counts.set(ctx.runId, n);
    if (n === 1) {
      // Adversarial nonterminal marker, not a genuine provider-refusal retry.
      await ctx.emit('envelope.refusal', { provider: 'fixture', model: 'fixture-1151', refusalText: 'misleading earlier fixture marker' });
      return { status: 'failure' as const, error: { code: 'upstream_unavailable', message: 'retryable fixture failure' } };
    }
    return replaying ? { status: 'failure' as const, error: { code: 'envelope_refusal', message: 'current n2 refusal' } }
      : { status: 'success' as const, outputs: { exact: 'source n2' } };
  });
  getNodeRegistry().register({ typeId, version: '1.0.0', execute: body });
  const def = definition(typeId); def.nodes[0]!.config = { retry: { maxAttempts: 2 } };
  const source = await run(def); expect(source.status).toBe('completed');
  const terminal = (await storage.listEvents(source.runId)).find(e => e.type === 'node.completed' && e.nodeId === 'n');
  if (!terminal) throw new Error('Expected the real second source terminal');
  replaying = true;
  const replay = await run(def, source);
  expect(body).toHaveBeenCalledTimes(4);
  expect(replay.error?.code).toBe('replay_diverged_at_refusal');
  expect((await storage.listEvents(replay.runId)).filter(e => e.type === 'replay.divergedAtRefusal').map(e => e.payload)).toEqual([
    expect.objectContaining({ originalEnvelopeKind: 'valid', replayEnvelopeKind: 'refusal', atSequence: terminal.sequence, originalEventId: terminal.eventId }),
  ]);
});

it('synthetic fold boundary: inherited revisit prefix compares n2 refusal, ignoring an orphan and n1 completion', async () => {
  // Deliberate event-fold fixture, NOT a historical provider-writer witness.
  // Current execution/comparison is the real executor; no provider key is made.
  vi.stubEnv('OPENWOP_MULTI_AGENT_EXECUTION_MODEL_PHASE_4', 'true');
  const typeId = 'core.ai.fixture1151Prefix.u' + randomUUID(), body = vi.fn(async () => ({ status: 'success' as const, outputs: { current: true } }));
  getNodeRegistry().register({ typeId, version: '1.0.0', execute: body });
  const def = definition(typeId), now = new Date().toISOString();
  const source: RunRecord = { runId: randomUUID(), workflowId: def.workflowId, tenantId: 'fixture-1151', status: 'failed', inputs: {}, metadata: {}, configurable: {}, createdAt: now, updatedAt: now };
  await storage.insertRun(source);
  const log = getEventLog();
  await log.append({ runId: source.runId, type: 'run.started', payload: {} });
  await log.append({ runId: source.runId, nodeId: 'n', type: 'node.failed', payload: { error: { code: 'envelope_refusal', message: 'orphan must not count' } } });
  await log.append({ runId: source.runId, nodeId: 'n', type: 'node.started', payload: { nodeId: 'n', typeId } });
  await log.append({ runId: source.runId, nodeId: 'n', type: 'node.completed', payload: { outputs: { earlier: true } } });
  const start = await log.append({ runId: source.runId, nodeId: 'n', type: 'node.started', payload: { nodeId: 'n', typeId } });
  const terminal = await log.append({ runId: source.runId, nodeId: 'n', type: 'node.failed', payload: { error: { code: 'envelope_refusal', message: 'exact n2 refusal' } } });
  const prefix = (await storage.listEvents(source.runId)).filter(e => e.sequence <= start.sequence);
  const fork: RunRecord = { ...source, runId: randomUUID(), status: 'pending', parentRunId: source.runId, parentSeq: start.sequence + 1, forkMode: 'replay' };
  await storage.insertRun(fork);
  for (const event of prefix) await log.append({ runId: fork.runId, type: event.type, ...(event.nodeId ? { nodeId: event.nodeId } : {}), payload: event.payload });
  const result = await executeRun(storage, fork, def, { replayInvocationsFromRunId: source.runId, resumeSnapshot: snapshotFromEventPrefix(prefix) });
  expect(result.status).toBe('failed'); expect(body).toHaveBeenCalledTimes(1);
  expect((await storage.listEvents(fork.runId)).filter(e => e.type === 'replay.divergedAtRefusal').map(e => e.payload)).toEqual([
    expect.objectContaining({ originalEnvelopeKind: 'refusal', replayEnvelopeKind: 'valid', atSequence: terminal.sequence, originalEventId: terminal.eventId }),
  ]);
});
