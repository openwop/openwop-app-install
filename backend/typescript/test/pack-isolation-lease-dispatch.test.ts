/**
 * ADR 0585 / CCH95: the actual host parent, registry and result write-behind.
 * Only the adapter leaf is controlled. These are NOT child-process, containment,
 * heartbeat/reclaim, durable-variable or pending-host-call settlement witnesses.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeContext, NodeOutcome } from '../src/executor/types.js';
import { dispatchPackNodeIsolated, type IsolatedDispatchInput } from '../src/host/packIsolationDispatch.js';
import { createFakeIsolationAdapter, type IsolationAdapter } from '../src/host/isolationAdapter.js';
import * as dispatchRegistry from '../src/host/packDispatchRegistry.js';
import {
  LeaseLostError, hasLostDispatchLease, markDispatchLeaseLost,
  __resetLostDispatchLeasesForTest,
} from '../src/host/runEffectContext.js';
import { clearRunVariables, seedRunVariables, snapshotRunVariables } from '../src/host/variablesRuntime.js';
import type { DispatchEnvelope, DispatchResult } from '../src/host/packWorkerContract.js';

type Settlement = { kind: 'outcome'; outcome: NodeOutcome } | { kind: 'error'; error: unknown };
async function settle(promise: Promise<NodeOutcome>): Promise<Settlement> {
  try { return { kind: 'outcome', outcome: await promise }; }
  catch (error) { return { kind: 'error', error }; }
}
function requireLost(value: Settlement, runId: string): LeaseLostError {
  expect(value.kind).toBe('error');
  if (value.kind !== 'error') throw new Error('Expected the host lease-control branch');
  expect(value.error).toBeInstanceOf(LeaseLostError);
  if (!(value.error instanceof LeaseLostError)) throw new Error('Expected original host class');
  expect(value.error.runId).toBe(runId);
  expect(value.error.effectKind).toBe('dispatch');
  return value.error;
}
function requireEnvelope(values: DispatchEnvelope[]): DispatchEnvelope {
  expect(values).toHaveLength(1);
  const value = values[0];
  if (!value) throw new Error('Expected an actually dispatched envelope');
  return value;
}
function workerSuccess(): DispatchResult {
  return { status: 'success', outputs: { worker: 'reached' }, variablesWrites: [{ name: 'proof', value: 'from-worker' }] };
}
const ownedRuns: string[] = [];
function input(adapter: IsolationAdapter): IsolatedDispatchInput {
  const runId = `parent-lease-${randomUUID()}`;
  ownedRuns.push(runId);
  seedRunVariables(runId, [{ name: 'proof', defaultValue: 'before-worker' }], {});
  const ctx: NodeContext = {
    runId, nodeId: 'landing', tenantId: 'parent-lease-tenant',
    inputs: {}, configurable: {}, attempt: 1, secrets: {},
    emit: async () => ({ eventId: 'unused-parent-fixture', sequence: 1 }),
  };
  return {
    ctx,
    module: { typeId: 'community.test.parent-lease', version: '1.0.0', execute: async () => ({ status: 'success', outputs: {} }) },
    origin: {
      packName: 'community.test.parent-lease', packVersion: '1.0.0', packDir: '/unused',
      entryUrl: 'file:///unused/index.mjs', typeId: 'community.test.parent-lease',
      // The controlled adapter is explicitly admitted only for the trusted tier.
      tier: 'operator-trusted', isolation: { eligible: true },
    },
    effectCtx: { runId, replaying: false },
    runMetadata: { authority: { actor: 'parent-fixture', correlationId: 'recorded-parent-fixture' } },
    adapter,
  };
}
function leaf(dispatch: IsolationAdapter['dispatch']): IsolationAdapter {
  return { ...createFakeIsolationAdapter(), dispatch };
}

beforeEach(() => {
  __resetLostDispatchLeasesForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
  __resetLostDispatchLeasesForTest();
  for (const runId of ownedRuns.splice(0)) clearRunVariables(runId);
});

describe('known-loss precedence at the actual isolated parent', () => {
  it('known loss at entry wins over ordinary tier refusal without issuing or invoking an adapter', async () => {
    const issue = vi.spyOn(dispatchRegistry, 'issueDispatch'); // call-through, not substituted admission
    const reached: DispatchEnvelope[] = [];
    const args = input(leaf(async (env) => { reached.push(env); return workerSuccess(); }));
    markDispatchLeaseLost(args.ctx.runId);
    const value = await settle(dispatchPackNodeIsolated({ ...args, origin: { ...args.origin, tier: 'untrusted' } }));
    expect(issue).not.toHaveBeenCalled();
    expect(reached).toHaveLength(0);
    expect(snapshotRunVariables(args.ctx.runId)).toEqual({ proof: 'before-worker' });
    requireLost(value, args.ctx.runId);
  });

  it('loss learned during real recorded-authority lookup is checked after its await before issue', async () => {
    const issue = vi.spyOn(dispatchRegistry, 'issueDispatch');
    const reached: DispatchEnvelope[] = [];
    const args = input(leaf(async (env) => { reached.push(env); return workerSuccess(); }));
    let authorityReads = 0;
    const runMetadata = {
      get authority() {
        authorityReads += 1;
        // Controlled leaf signal in the REAL reader, after entry but before its
        // async caller resumes. This does not simulate a live credential mint.
        markDispatchLeaseLost(args.ctx.runId);
        return { actor: 'parent-fixture', correlationId: 'recorded-parent-fixture' };
      },
    };
    const value = await settle(dispatchPackNodeIsolated({ ...args, runMetadata }));
    expect(authorityReads).toBe(1);
    expect(issue).not.toHaveBeenCalled();
    expect(reached).toHaveLength(0);
    requireLost(value, args.ctx.runId);
  });

  it('known loss before worker success suppresses real submit/write-behind and releases the issued record', async () => {
    const reached: DispatchEnvelope[] = [];
    const args = input(leaf(async (env) => {
      reached.push(env);
      expect(dispatchRegistry.peekDispatch(env.dispatchId)?.state).toBe('pending');
      markDispatchLeaseLost(env.runId);
      return workerSuccess();
    }));
    const value = await settle(dispatchPackNodeIsolated(args));
    const env = requireEnvelope(reached);
    // First semantic oracle: removing only the success check must reach and
    // expose the ACTUAL broker write-behind, not merely change an error name.
    expect(snapshotRunVariables(args.ctx.runId)).toEqual({ proof: 'before-worker' });
    expect(dispatchRegistry.peekDispatch(env.dispatchId)).toBeNull();
    requireLost(value, args.ctx.runId);
  });

  it('known loss before adapter rejection stays control flow and still releases the issued record', async () => {
    const reached: DispatchEnvelope[] = [];
    const adapterFailure = new Error('ordinary adapter rejection after known loss');
    const args = input(leaf(async (env) => {
      reached.push(env);
      markDispatchLeaseLost(env.runId);
      throw adapterFailure;
    }));
    const value = await settle(dispatchPackNodeIsolated(args));
    const env = requireEnvelope(reached);
    expect(snapshotRunVariables(args.ctx.runId)).toEqual({ proof: 'before-worker' });
    expect(dispatchRegistry.peekDispatch(env.dispatchId)).toBeNull();
    const control = requireLost(value, args.ctx.runId);
    expect(control).not.toBe(adapterFailure);
  });

  it('another run loss cannot suppress a current success or its actual nonblank write-behind', async () => {
    const reached: DispatchEnvelope[] = [];
    const args = input(leaf(async (env) => { reached.push(env); return workerSuccess(); }));
    markDispatchLeaseLost(`other-${args.ctx.runId}`);
    const value = await dispatchPackNodeIsolated(args);
    const env = requireEnvelope(reached);
    expect(hasLostDispatchLease(args.ctx.runId)).toBe(false);
    expect(value).toEqual({ status: 'success', outputs: { worker: 'reached' } });
    expect(snapshotRunVariables(args.ctx.runId)).toEqual({ proof: 'from-worker' });
    expect(dispatchRegistry.peekDispatch(env.dispatchId)).toBeNull();
  });

  it('a worker-shaped lease error with no host loss remains the ordinary adapter failure', async () => {
    const reached: DispatchEnvelope[] = [];
    const spoof = Object.assign(new Error('worker spoof'), { name: 'LeaseLostError', runId: 'set-below', effectKind: 'dispatch' });
    const args = input(leaf(async (env) => { reached.push(env); throw spoof; }));
    spoof.runId = args.ctx.runId;
    const value = await dispatchPackNodeIsolated(args);
    const env = requireEnvelope(reached);
    expect(hasLostDispatchLease(args.ctx.runId)).toBe(false);
    expect(value).toEqual({ status: 'failure', error: {
      code: 'pack_isolation_adapter_failed',
      message: "Isolated dispatch of 'community.test.parent-lease' failed in the adapter: worker spoof",
    } });
    expect(snapshotRunVariables(args.ctx.runId)).toEqual({ proof: 'before-worker' });
    expect(dispatchRegistry.peekDispatch(env.dispatchId)).toBeNull();
  });

  it('even the host class without matching host loss grants no parent abandonment authority', async () => {
    const reached: DispatchEnvelope[] = [];
    let candidate: LeaseLostError | undefined;
    const args = input(leaf(async (env) => {
      reached.push(env);
      candidate = new LeaseLostError(env.runId, 'dispatch');
      throw candidate;
    }));
    const value = await dispatchPackNodeIsolated(args);
    const env = requireEnvelope(reached);
    expect(candidate).toBeInstanceOf(LeaseLostError);
    if (!candidate) throw new Error('Expected the adapter to reach its error leaf');
    expect(hasLostDispatchLease(args.ctx.runId)).toBe(false);
    expect(value).toEqual({ status: 'failure', error: {
      code: 'pack_isolation_adapter_failed',
      message: `Isolated dispatch of 'community.test.parent-lease' failed in the adapter: ${candidate.message}`,
    } });
    expect(dispatchRegistry.peekDispatch(env.dispatchId)).toBeNull();
  });

  it('ordinary nonlost adapter rejection retains its existing failure mapping and cleanup', async () => {
    const reached: DispatchEnvelope[] = [];
    const args = input(leaf(async (env) => { reached.push(env); throw new Error('ordinary adapter failure'); }));
    const value = await dispatchPackNodeIsolated(args);
    const env = requireEnvelope(reached);
    expect(value).toEqual({ status: 'failure', error: {
      code: 'pack_isolation_adapter_failed',
      message: "Isolated dispatch of 'community.test.parent-lease' failed in the adapter: ordinary adapter failure",
    } });
    expect(snapshotRunVariables(args.ctx.runId)).toEqual({ proof: 'before-worker' });
    expect(dispatchRegistry.peekDispatch(env.dispatchId)).toBeNull();
  });
});
