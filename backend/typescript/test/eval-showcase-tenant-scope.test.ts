/**
 * ADR 1185 / ADR 1189 — work that outlives a request, or starts at boot, carries
 * its own tenant scope.
 *
 * WHY THIS EXISTS. Under enforced row-level security an ambient storage call
 * (by run id) needs a tenant scope; with none it is refused, and with a request
 * scope whose response has finished it is refused as after-response.
 *  - `createEvalRun` starts `runAgentEval` with `setImmediate` inside the
 *    request's scope, which ends when the response is sent; the eval's lease,
 *    renewals, getRun, updateRun and appendEvent all came after.
 *  - Boot calls `seedShowcaseWorkforces` outside any scope: `insertRun` names its
 *    tenant and passed, but `deleteRun` and `appendEventsBatch` would be refused,
 *    leaving showcase runs with no events that the next boot never repairs.
 * Both now run under their run's tenant (the `executeRun` shape). This test
 * starts each from OUTSIDE any scope, as the timer and boot do, and records the
 * scope every storage call saw.
 *
 * Found by the architecture review of the RLS run-lifecycle replay (ADR 1185).
 * Sabotage witnesses: calling the inner function directly (dropping either
 * `runUnderWorkerContract`) reds the matching case: its calls see no tenant.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { createApp } from '../src/index.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { buildRunRecord } from '../src/host/runDispatch.js';
import { runAgentEval, AGENT_SUITE_KIND, type AgentEvalContext } from '../src/host/evals/agentEvalRun.js';
import { evalWorkflowId, validateEvalSuite } from '../src/host/evals/suiteStore.js';
import type { AgentDispatchResult } from '../src/host/agentDispatch.js';
import { seedShowcaseWorkforces, SHOWCASE_TENANT } from '../src/host/workforceService.js';
import { currentSeatDbScope } from '../src/storage/eventEraAdapter.js';
import type { Storage } from '../src/storage/storage.js';

const TENANT = 'default';
const AGENT = 'eval.scope-agent';
let server: Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  server = await new Promise<Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  getAgentRegistry().register({
    agentId: AGENT, persona: 'Eval subject', modelClass: 'research', systemPrompt: 'Answer.',
    packName: 'test', packVersion: '0', toolAllowlist: [], confidence: { defaultThreshold: 0.1 },
  });
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

/** The storage, with the scope each call of `methods` ran under recorded. */
function spied(inner: Storage, methods: readonly string[]): { storage: Storage; seen: Array<{ method: string; tenantId: string | undefined; hostJob: string | undefined }> } {
  const seen: Array<{ method: string; tenantId: string | undefined; hostJob: string | undefined }> = [];
  const storage = new Proxy(inner, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof value !== 'function' || !methods.includes(prop)) return value;
      return (...args: unknown[]) => {
        const scope = currentSeatDbScope();
        seen.push({ method: prop, tenantId: scope?.tenantId, hostJob: scope?.hostJob });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { storage, seen };
}

describe('work that outlives a request, or starts at boot, carries its tenant', () => {
  it('an eval run started outside any scope runs every storage call under the run\'s tenant', async () => {
    const suite = validateEvalSuite({ suiteId: 'test.acme.evals.scope', version: '1.0.0', modes: ['golden'], tasks: [{ taskId: 't', input: { q: 't' }, expected: { kind: 'golden', match: { strategy: 'contains', value: 'ok' } } }] });
    const ref = `${suite.suiteId}@${suite.version}`;
    const run = buildRunRecord({ workflowId: evalWorkflowId(ref), tenantId: TENANT, inputs: {}, metadata: {}, configurable: {}, now: new Date().toISOString() });
    run.metadata = { mode: 'eval', eval: { kind: AGENT_SUITE_KIND, suiteRef: ref, suiteSource: 'tenant', agentId: AGENT, rfc0244Wire: true } };
    await hostExtStorage().insertRun(run);
    const { storage, seen } = spied(hostExtStorage(), ['getRun', 'updateRun', 'appendEvent', 'mergeRunMetadata', 'setRunDispatchLease', 'renewRunDispatchLeaseIfOwner']);
    const answer: AgentDispatchResult = { agentId: AGENT, persona: 'p', modelClass: 'research', status: 'completed', toolSurface: [], confidence: 1, threshold: 0, events: [], result: 'ok' };
    const dispatch: NonNullable<AgentEvalContext['dispatch']> = async () => answer;
    expect(currentSeatDbScope()).toBeUndefined(); // the test body is outside any scope, like the timer
    await runAgentEval({ storage, run, suite, dispatch });
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.filter((s) => s.tenantId !== TENANT)).toEqual([]);
    expect(seen.some((s) => s.method === 'setRunDispatchLease')).toBe(true);
  });

  it('the showcase seed started outside any scope runs as the showcase tenant, including its repair', async () => {
    const { storage, seen } = spied(hostExtStorage(), ['insertRun', 'deleteRun', 'appendEventsBatch']);
    expect(currentSeatDbScope()).toBeUndefined(); // boot calls it outside any scope
    const first = await seedShowcaseWorkforces(storage, Date.now());
    expect(first.runs).toBeGreaterThan(0);
    // Break it (one run gone) so the next boot repairs: that is the deleteRun path.
    const one = (await hostExtStorage().listRuns({ tenantId: SHOWCASE_TENANT, limit: 1 }))[0];
    if (!one) throw new Error('the showcase seed wrote no run');
    const { runUnderWorkerContract } = await import('../src/storage/eventEraAdapter.js');
    await runUnderWorkerContract(() => hostExtStorage().deleteRun(one.runId), { tenantId: SHOWCASE_TENANT });
    seen.length = 0;
    const second = await seedShowcaseWorkforces(storage, Date.now());
    expect(second.healed).toBe(true);
    expect(seen.map((s) => s.method)).toEqual(expect.arrayContaining(['deleteRun', 'appendEventsBatch', 'insertRun']));
    expect(seen.filter((s) => s.tenantId !== SHOWCASE_TENANT)).toEqual([]);
  }, 60_000); // seeds the showcase twice: past the default 15 s in two full gates on the CI VM
});
