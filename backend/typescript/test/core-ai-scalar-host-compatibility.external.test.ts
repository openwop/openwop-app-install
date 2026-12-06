/** SOURCE-ONLY authored proposal. Real loader/validator/storage/executor/AI log.
 * External unsigned pack executes only under explicit test-local break-glass.
 * This is not signature, HTTP authorization or concurrent-version qualification.
 */
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { cpSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DispatchRequest, DispatchResult } from '../src/providers/dispatch.js';
import { executeRun } from '../src/executor/executor.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { setEventLogBackend } from '../src/executor/eventLog.js';
import { setSuspendBackend } from '../src/executor/suspendManager.js';
import { ensureInvocationLogInstalled } from '../src/bootstrap/invocationLog.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { setDurableStorage } from '../src/host/durable/durableStore.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { loadPackRevocations, __clearPackRevocations } from '../src/host/packRevocations.js';
import { __resetPackTrustCachesForTests } from '../src/host/packTrust.js';
import { loadPackFromManifest } from '../src/packs/tarballLoader.js';
import { validateWorkflowDefinition } from '../src/host/workflowDefinitionValidation.js';
import { registerWorkflowDurable, readRegisteredWorkflowFresh } from '../src/host/workflowsRegistry.js';
import { buildNodeCatalog } from '../src/host/nodeCatalogBuilder.js';
import { chainRequirements, type WorkflowChain } from '../src/host/workflowChainPackLoader.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { candidateOverlay } from './support/coreAiScalarOverlay.js';

const dispatch = vi.hoisted(() => vi.fn<(req: DispatchRequest) => Promise<DispatchResult>>());
vi.mock('../src/providers/dispatch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/providers/dispatch.js')>(), dispatchChat: dispatch,
}));
const CHAT = 'core.ai.chatCompletion';
const TEXT = '  SYNTHETIC precise source\nNo customer claim. 🌱  ';
const REPLY = 'SYNTHETIC recorded answer';
const policyResolver = { async resolveForRun() { return []; } };
let temp: string | undefined;
let storage: Storage | undefined;
let newDir = '';
let oldDir = '';
const registry = getNodeRegistry();
const prior = registry.listTypeIds().map((id) => registry.get(id)).filter((m) => m !== null);
function db(): Storage { if (!storage) throw new Error('owned memory storage missing'); return storage; }
function definition(kind: string, targetInput?: string) {
  // The raw historical field is deliberate: validator behavior is characterized.
  return {
    workflowId: `synthetic.scalar.${kind}.${randomUUID()}`,
    nodes: [
      { nodeId: 'gather', typeId: 'synthetic.scalar.gather', inputs: {}, config: {} },
      { nodeId: 'brief', typeId: CHAT, version: '1.0.0', inputs: {}, config: { provider: 'mock', model: 'mock-1' } },
    ],
    edges: [{ edgeId: 'g-b', sourceNodeId: 'gather', targetNodeId: 'brief', sourceOutput: 'augmentedPrompt', ...(targetInput ? { targetInput } : {}) }],
  };
}
async function saved(raw: unknown) {
  const def = validateWorkflowDefinition(raw);
  await registerWorkflowDurable(def);
  const row = await readRegisteredWorkflowFresh(def.workflowId);
  expect(row.raw).not.toBeNull(); expect(row.def).toEqual(def);
  if (!row.def) throw new Error('durable definition absent');
  return row.def;
}
async function run(def: WorkflowDefinition, extra: Partial<RunRecord> = {}) {
  const now = new Date().toISOString();
  const record: RunRecord = { runId: randomUUID(), workflowId: def.workflowId, tenantId: 'synthetic-scalar-qa', status: 'pending', inputs: {}, metadata: {}, configurable: {}, createdAt: now, updatedAt: now, ...extra };
  await db().insertRun(record);
  return record;
}
async function answer(id: string) {
  const events = await db().listEvents(id);
  const done = events.find((e) => e.type === 'node.completed' && e.nodeId === 'brief');
  expect(done, 'actual completed event required').toBeDefined();
  if (!done || !done.payload || typeof done.payload !== 'object' || !('outputs' in done.payload)) throw new Error('completed outputs absent');
  const outputs = done.payload.outputs;
  if (!outputs || typeof outputs !== 'object' || !('content' in outputs)) throw new Error('content absent');
  return outputs.content;
}
async function load(dir: string) {
  __resetPackTrustCachesForTests();
  expect(await loadPackFromManifest(dir)).not.toBeNull();
  const module = await registry.resolve(CHAT);
  expect(module?.packOrigin?.packDir).toBe(dir);
  expect(module?.packOrigin?.tier).toBe('untrusted');
  return module;
}
beforeAll(async () => {
  // No application boot, vault, keys, DSN discovery or real vendor dispatch.
  vi.stubEnv('OPENWOP_RELEASE_BUS', 'off');
  vi.stubEnv('OPENWOP_PACK_TRUST_ALLOW_UNSIGNED', 'true');
  vi.stubEnv('OPENWOP_PACK_ISOLATION', 'off');
  vi.stubEnv('OPENWOP_MOCK_PROVIDER_ENABLED', 'true');
  vi.stubEnv('OPENWOP_STORAGE_DSN', 'memory://');
  vi.stubGlobal('fetch', async () => { throw new Error('all network forbidden'); });
  dispatch.mockImplementation(async (request) => ({ provider: request.provider, model: request.model, completion: REPLY, usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }));
  temp = mkdtempSync(join(tmpdir(), 'owp-scalar-compat-'));
  const overlay = candidateOverlay();
  newDir = join(temp, 'catalog', 'core.openwop.ai'); oldDir = join(temp, 'old');
  vi.stubEnv('OPENWOP_PACK_DIR', join(temp, 'catalog'));
  cpSync(overlay.root, newDir, { recursive: true });
  // Actual immutable app-vendored1.5 source, not an authored approximation.
  cpSync(new URL('../../../packs/core.openwop.ai/', import.meta.url), oldDir, { recursive: true });
  expect(JSON.parse(readFileSync(join(oldDir, 'pack.json'), 'utf8')).version).toBe('1.5.0');
  storage = await openStorage('memory://');
  setEventLogBackend(db()); setSuspendBackend(db()); ensureInvocationLogInstalled(db());
  initHostExtPersistence(db()); setDurableStorage(db());
  initInMemorySurfaces({ dataDir: join(temp, 'data') });
  await __clearPackRevocations(); await loadPackRevocations();
  registry.register({ typeId: 'synthetic.scalar.gather', version: '1.0.0', async execute() { return { status: 'success', outputs: { augmentedPrompt: TEXT, contexts: [], citations: [] } }; } });
  await load(newDir);
});
afterAll(async () => {
  // File isolated by Vitest's default isolation; restore prior registered modules.
  for (const module of prior) registry.register(module);
  setDurableStorage(null); __resetHostExtPersistence();
  try { if (storage) await storage.close(); } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
    vi.unstubAllGlobals(); vi.unstubAllEnvs(); __resetPackTrustCachesForTests();
  }
  candidateOverlay();
});
it('saved legacy version field is dropped while normalized exact node pin survives validation', async () => {
  const raw = definition('legacy');
  expect(raw.nodes[1]?.version).toBe('1.0.0');
  const def = await saved(raw);
  expect(def.nodes.find((n) => n.nodeId === 'brief')).not.toHaveProperty('version');
  const pinned = definition('pinned');
  const brief = pinned.nodes.find((n) => n.nodeId === 'brief');
  if (!brief) throw new Error('fixture missing brief');
  brief.typeId = `${CHAT}@1.0.0`;
  const normalized = await saved(pinned);
  expect(normalized.nodes.find((n) => n.nodeId === 'brief')?.typeId).toBe(CHAT);
  expect(normalized.metadata).toMatchObject({ nodePins: { [CHAT]: '1.0.0' } });
});
it('actual chain readiness rejects descriptor1.1 but admits candidate descriptor1.0, independently of module root version', async () => {
  const overlay = candidateOverlay();
  const descriptor = overlay.pack.nodes.find((n) => n.typeId === CHAT);
  if (!descriptor) throw new Error('candidate descriptor absent');
  const chain: WorkflowChain = { chainId: 'synthetic.scalar', version: '1.0.0', label: 'Synthetic', description: 'Synthetic', parameters: {}, dag: { nodes: [{ id: 'brief', typeId: CHAT, config: {} }] }, nodePins: { [CHAT]: '1.0.0' } };
  const negative = chainRequirements(chain, new Set([CHAT]), () => true, () => null, () => ({ version: '1.1.0' }));
  expect(negative.pinMismatches).toEqual([{ typeId: CHAT, pinned: '1.0.0', installed: '1.1.0', label: CHAT }]);
  const catalog = buildNodeCatalog();
  const installed = catalog.find((n) => n.typeId === CHAT);
  expect(installed?.packName).toBe('core.openwop.ai');
  expect(installed?.version).toBe('1.0.0');
  const positive = chainRequirements(chain, new Set(catalog.map((n) => n.typeId)), () => true, () => null, (id) => catalog.find((n) => n.typeId === id));
  expect(positive.missingNodeTypeIds).toEqual([]); expect(positive.pinMismatches).toEqual([]);
  const module = await registry.resolve(CHAT);
  expect(module?.version).toBe('1.6.1'); // actual loader exposes ROOT version.
  expect(descriptor.version).toBe('1.0.0'); // readiness uses descriptor, not module.
});
it('actual saved-definition executor forwards scalar text through the candidate loader to one captured dispatch', async () => {
  dispatch.mockClear(); await load(newDir);
  const def = await saved(definition('execute'));
  const record = await run(def);
  expect((await executeRun(db(), record, def, { policyResolver })).status).toBe('completed');
  expect(dispatch).toHaveBeenCalledTimes(1);
  const first = dispatch.mock.calls[0]; if (!first) throw new Error('no dispatch');
  expect(first[0].messages).toEqual([{ role: 'user', content: TEXT }]);
  expect(await answer(record.runId)).toBe(REPLY);
});
it('old1.5 recorded answer replays under candidate1.6 with zero new provider dispatches', async () => {
  dispatch.mockClear(); await load(oldDir);
  const def = await saved(definition('replay', 'prompt'));
  const source = await run(def);
  expect((await executeRun(db(), source, def, { policyResolver })).status).toBe('completed');
  expect(dispatch).toHaveBeenCalledTimes(1);
  const sourceAnswer = await answer(source.runId); expect(sourceAnswer).toBe(REPLY);
  await load(newDir); dispatch.mockClear();
  // Any unrecorded replay dispatch is a hard failure, not an alternate answer.
  dispatch.mockImplementation(async () => { throw new Error('replay dispatched instead of reading its record'); });
  try {
    const fork = await run(def, { parentRunId: source.runId, forkMode: 'replay' });
    expect((await executeRun(db(), fork, def, { policyResolver, replayInvocationsFromRunId: source.runId })).status).toBe('completed');
    expect(dispatch).toHaveBeenCalledTimes(0);
    expect(await answer(fork.runId)).toBe(sourceAnswer);
  } finally {
    dispatch.mockImplementation(async (request) => ({ provider: request.provider, model: request.model, completion: REPLY, usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' }));
  }
});
