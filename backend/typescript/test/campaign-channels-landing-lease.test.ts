/**
 * ADR 0162 / ADR 0585 R2 — trusted CMS lease control through the NORMAL pack
 * loader and real executor, not just a publisher-only rejects assertion.
 *
 * createApp owns real memory:// SQLite and composes actual feature gates. The
 * test-only forwarder holds a real CMS call, then uses the existing controlled
 * markDispatchLeaseLost API. This is NOT a real multi-instance lease reclaim.
 * No synthetic source terminal or fixture-assigned sideEffecting flag is used.
 */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import type { NodeContext, NodeModule, NodeOutcome, WorkflowDefinition } from '../src/executor/types.js';
import { executeRun } from '../src/executor/executor.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { loadPackFromManifest } from '../src/packs/tarballLoader.js';
import { isolationMode, resolveIsolationPlan } from '../src/host/packIsolationPolicy.js';
import { createOrg } from '../src/host/accessControlService.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { effectCountForRun, hasLostDispatchLease, LeaseLostError, markDispatchLeaseLost } from '../src/host/runEffectContext.js';
import { obligationsForRun } from '../src/host/compensationLedger.js';
import { listPages } from '../src/features/cms/cmsService.js';

const TYPE = 'feature.campaign-channels.nodes.publish-landing-page';
const FORWARDER = 'test.cch-lease.forwarder';
const INVERSE = 'test.cch-lease.inverse-observer';
const TENANT = `org:cch-lease-${randomUUID()}`;
const ACTOR = 'cch-lease-owner';
const PACK_DIR = fileURLToPath(new URL('../../../packs/feature.campaign-channels.nodes', import.meta.url));
const oldDSN = process.env.OPENWOP_STORAGE_DSN;
let storage: Storage | undefined;
let inverseCalls = 0;

function activeStorage(): Storage {
  if (!storage) throw new Error('No actual app SQLite storage');
  return storage;
}
function publisher(): NodeModule {
  const module = getNodeRegistry().get(TYPE);
  if (!module || !module.packOrigin) throw new Error('Actual selected publisher is unavailable');
  if (realpathSync(module.packOrigin.packDir) !== realpathSync(PACK_DIR)) throw new Error('Wrong selected pack source');
  // Observe effective placement, never set OPENWOP_PACK_ISOLATION=off. This test
  // cannot qualify host-class transport through the separate worker ABI.
  if (resolveIsolationPlan({ mode: isolationMode(), origin: module.packOrigin }).kind !== 'in-process') {
    throw new Error('This trusted-class witness requires actual in-process placement');
  }
  return module;
}
function barrier() {
  const state: { release?: () => void } = {};
  const promise = new Promise<void>(resolve => { state.release = resolve; });
  const release = state.release;
  if (!release) throw new Error('Barrier initialization did not provide release');
  return { promise, release };
}
type Fault = 'guard-loss' | 'forged-name' | 'unmarked-host-class' | 'other-run-host-class';
interface Observation {
  fault: Fault;
  entered: boolean;
  closed: boolean;
  release: ReturnType<typeof barrier>;
  seamError?: unknown;
  loaderError?: unknown;
  loaderResult?: NodeOutcome;
  task?: Promise<NodeOutcome>;
  execution?: ReturnType<typeof executeRun>;
}
const observations = new Map<string, Observation>();

async function forward(ctx: NodeContext, state: Observation): Promise<NodeOutcome> {
  const cms = ctx.features?.cms;
  const create = cms?.createDraftPage;
  if (!cms || typeof create !== 'function') throw new Error('Actual CMS surface missing');
  const modified: NodeContext = { ...ctx, features: { ...ctx.features, cms: { ...cms,
    createDraftPage: async (args) => {
      state.entered = true;
      await state.release.promise;
      if (state.fault === 'guard-loss') {
        markDispatchLeaseLost(ctx.runId);
        // Original feature gate + translator check + ACTUAL CMS guard. The
        // LeaseLostError is created by the guard, never synthesized here.
        try { return await create(args); }
        catch (error) { state.seamError = error; throw error; }
      }
      // Deliberate error-boundary negatives, not real guard/reclaim evidence.
      const error = state.fault === 'forged-name'
        ? Object.assign(new Error('forged lease-control name'), { name: 'LeaseLostError', runId: ctx.runId, effectKind: 'cms-write' })
        : new LeaseLostError(state.fault === 'other-run-host-class' ? `other-${ctx.runId}` : ctx.runId, 'cms-write');
      if (state.fault === 'other-run-host-class') markDispatchLeaseLost(`other-${ctx.runId}`);
      state.seamError = error;
      throw error;
    },
  } } };
  try {
    const outcome = await publisher().execute(modified);
    state.loaderResult = outcome;
    return outcome;
  } catch (error) {
    state.loaderError = error;
    throw error;
  } finally { state.closed = true; }
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  // createApp assigns its Storage-typed owner directly at index.ts:821. This
  // internal handle is not an HTTP body or a fabricated interface/test store.
  const actual: Storage = app.locals.storage;
  if (!actual || typeof actual.insertRun !== 'function' || typeof actual.listEvents !== 'function') throw new Error('Missing app storage owner');
  storage = actual;
  if (!(await loadPackFromManifest(PACK_DIR))) throw new Error('Normal trusted loader refused actual pack source');
  publisher();
  getNodeRegistry().register({ typeId: FORWARDER, version: '1.0.0', execute(ctx) {
    const state = observations.get(ctx.runId);
    if (!state) throw new Error('No owned lease observation for actual run');
    const task = forward(ctx, state);
    state.task = task; // the actual promise returned to runOneNode, not a timer
    return task;
  } });
  getNodeRegistry().register({ typeId: INVERSE, version: '1.0.0', async execute() {
    inverseCalls += 1;
    return { status: 'success', outputs: { observedInverse: true } };
  } });
});
afterAll(async () => {
  for (const state of observations.values()) state.release.release();
  const pending: Promise<unknown>[] = [];
  for (const state of observations.values()) {
    if (state.task) pending.push(state.task);
    if (state.execution) pending.push(state.execution);
  }
  await Promise.allSettled(pending);
  const active = storage;
  storage = undefined;
  try { if (active) await active.close(); }
  finally {
    if (oldDSN === undefined) delete process.env.OPENWOP_STORAGE_DSN;
    else process.env.OPENWOP_STORAGE_DSN = oldDSN;
  }
});

function inputs(orgId: string, title: string) {
  return { orgId, draft: { channel: 'landing_page', title, sections: [{ heading: title, body: `Body for ${title}` }] } };
}
async function fixture(options: { fault?: Fault; pendingTail?: boolean; normalFailure?: boolean } = {}) {
  const org = await createOrg({ tenantId: TENANT, createdBy: ACTOR, name: 'Lease source fixture', ownerSubject: ACTOR });
  const runId = `cch-lease-${randomUUID()}`;
  const workflowId = `wf.${runId}`;
  const state: Observation = { fault: options.fault ?? 'guard-loss', entered: false, closed: false, release: barrier() };
  const definition: WorkflowDefinition = {
    workflowId,
    nodes: [
      { nodeId: 'prefix', typeId: TYPE, inputs: inputs(org.orgId, 'Committed prefix'), config: {},
        compensation: { nodeTypeId: INVERSE, requiresApproval: false } },
      { nodeId: 'landing', typeId: options.normalFailure ? 'core.fail' : FORWARDER,
        inputs: inputs(org.orgId, 'Losing owner must not write'), config: { code: 'fixture_failure' } },
      ...(options.pendingTail ? [{ nodeId: 'tail', typeId: 'core.noop', config: {} }] : []),
    ],
    edges: [], // existing implicit linear edges, not an unordered second root
    settings: { compensation: { triggers: ['node-failure'] } },
  };
  const now = new Date().toISOString();
  const run: RunRecord = { runId, tenantId: TENANT, workflowId, status: 'pending', inputs: {}, configurable: {},
    metadata: { actingUserId: ACTOR }, createdAt: now, updatedAt: now };
  // Genuine pending run only. All terminals/obligations below come from the
  // actual executor; no source terminal, effect flag or outcome is seeded.
  await insertRunWithStartContext(activeStorage(), run, { definition, admission: { plan: 'exempt:test-fixture' } });
  observations.set(runId, state);
  return { orgId: org.orgId, run, definition, state };
}
async function taskSettled(state: Observation) {
  const task = state.task;
  if (!task) throw new Error('Actual normal-loader forwarder task was never reached');
  const settled = await Promise.allSettled([task]);
  const first = settled[0];
  if (!first) throw new Error('No actual task settlement');
  expect(state.closed).toBe(true);
  return first;
}

// Existing ordinary live/replay/auth/ENOENT positives remain in the two R1
// files, byte-identical. These additions isolate lease transport and ordering.
describe('ADR 0162 / 0585 — normal-loader trusted lease control', () => {
  it.each([false, true])('controlled real guard loss quietly abandons (pendingTail=%s), without terminal or compensation', async (pendingTail) => {
    const f = await fixture({ pendingTail });
    const inverseBefore = inverseCalls;
    const execution = executeRun(activeStorage(), f.run, f.definition);
    f.state.execution = execution;
    try {
      await vi.waitFor(() => expect(f.state.entered).toBe(true), { timeout: 5000, interval: 25 });
      const before = await listPages(TENANT, f.orgId);
      expect(before).toHaveLength(1);
      // Rescue: main's CMS2WF-6 key (node + brief + content), not Codex's per-run pageId.
      expect(before[0]?.pageId).toMatch(/^page:prefix:/);
      expect(before[0]?.status).toBe('draft');
      expect(before[0]?.sections[0]?.data.heading).toBe('Committed prefix');
      const owed = await obligationsForRun(TENANT, f.run.runId);
      expect(owed).toHaveLength(1); // genuine committed effect, not a fake obligation
      expect(owed[0]?.state).toBe('requested');
      const allowedBefore = effectCountForRun(f.run.runId);
      expect(allowedBefore).toBe(1);
      f.state.release.release();
      const result = await execution;
      const body = await taskSettled(f.state);
      const signal = f.state.seamError;
      if (!(signal instanceof LeaseLostError)) throw new Error('Actual CMS guard did not produce the trusted host class');
      expect(f.state.loaderError, 'the original host control object must cross both pack boundaries').toBe(signal);
      expect(body.status, 'trusted control cannot become a pack failure outcome').toBe('rejected');
      if (body.status !== 'rejected') throw new Error('No rejected task reason to inspect');
      expect(signal.runId).toBe(f.run.runId);
      expect(signal.effectKind).toBe('cms-write');
      expect(hasLostDispatchLease(f.run.runId)).toBe(true);
      expect(f.state.loaderError).toBe(signal); // ORIGINAL object through BOTH boundaries
      expect(body.reason).toBe(signal);
      expect(f.state.loaderResult).toBeUndefined();
      expect(result).toMatchObject({ status: 'running', abandonedLeaseLost: true });
      const row = await activeStorage().getRun(f.run.runId);
      if (!row) throw new Error('Genuine run row vanished');
      expect(row.status).toBe('running');
      expect(row.error).toBeUndefined();
      const events = await activeStorage().listEvents(f.run.runId);
      expect(events.filter(e => e.type === 'node.completed' && e.nodeId === 'prefix')).toHaveLength(1);
      expect(events.filter(e => e.type === 'node.started' && e.nodeId === 'landing')).toHaveLength(1);
      expect(events.filter(e => e.nodeId === 'landing' && (e.type === 'node.failed' || e.type === 'node.completed'))).toEqual([]);
      expect(events.filter(e => ['run.failed', 'run.completed', 'run.cancelled'].includes(e.type))).toEqual([]);
      expect(events.filter(e => e.type.startsWith('compensation.'))).toEqual([]);
      expect(events.filter(e => e.nodeId === 'tail')).toEqual([]);
      expect(await listPages(TENANT, f.orgId)).toEqual(before);
      expect(effectCountForRun(f.run.runId)).toBe(allowedBefore);
      expect(await obligationsForRun(TENANT, f.run.runId)).toEqual(owed);
      expect(inverseCalls).toBe(inverseBefore);
    } finally {
      f.state.release.release();
      await Promise.allSettled([execution]);
      if (f.state.task) await Promise.allSettled([f.state.task]);
      observations.delete(f.run.runId);
    }
  });

  it.each(['forged-name', 'unmarked-host-class', 'other-run-host-class'] as const)('%s cannot acquire current-run abandonment authority', async (fault) => {
    const f = await fixture({ fault });
    const execution = executeRun(activeStorage(), f.run, f.definition);
    f.state.execution = execution;
    try {
      await vi.waitFor(() => expect(f.state.entered).toBe(true), { timeout: 5000, interval: 25 });
      f.state.release.release();
      const result = await execution;
      const body = await taskSettled(f.state);
      expect(body.status).toBe('fulfilled'); // loader retains an ordinary outcome
      expect(f.state.loaderError).toBeUndefined();
      const outcome = f.state.loaderResult;
      if (!outcome || outcome.status !== 'failure') throw new Error('Control imitation did not stay a failure');
      expect(outcome.error.code).toBe(fault === 'other-run-host-class' ? 'publish_failed' : 'pack_node_error');
      expect(hasLostDispatchLease(f.run.runId)).toBe(false);
      expect(result.abandonedLeaseLost).toBeUndefined();
      expect(result.status).toBe('failed');
      const events = await activeStorage().listEvents(f.run.runId);
      expect(events.filter(e => e.type === 'node.failed' && e.nodeId === 'landing')).toHaveLength(1);
      expect(events.filter(e => e.type === 'run.failed')).toHaveLength(1);
    } finally {
      f.state.release.release();
      await Promise.allSettled([execution]);
      if (f.state.task) await Promise.allSettled([f.state.task]);
      observations.delete(f.run.runId);
    }
  });

  it('non-lost ordinary failure still finalizes and actually invokes the declared inverse', async () => {
    const f = await fixture({ normalFailure: true });
    const inverseBefore = inverseCalls;
    try {
      expect(hasLostDispatchLease(f.run.runId)).toBe(false);
      const execution = executeRun(activeStorage(), f.run, f.definition);
      f.state.execution = execution;
      const result = await execution;
      expect(result.status).toBe('failed');
      expect(result.abandonedLeaseLost).toBeUndefined();
      const owed = await obligationsForRun(TENANT, f.run.runId);
      expect(owed).toHaveLength(1);
      expect(owed[0]?.state).toBe('completed');
      expect(inverseCalls).toBe(inverseBefore + 1);
      const events = await activeStorage().listEvents(f.run.runId);
      expect(events.some(e => e.type.startsWith('compensation.'))).toBe(true);
      expect(events.filter(e => e.type === 'run.failed')).toHaveLength(1);
    } finally {
      f.state.release.release();
      if (f.state.execution) await Promise.allSettled([f.state.execution]);
      observations.delete(f.run.runId);
    }
  });
});
