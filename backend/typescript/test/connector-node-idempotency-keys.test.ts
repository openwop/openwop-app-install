/**
 * Data-catalog audit fix — the once-only ledgers behind the three non-idempotent
 * connector writes (`erp:posted`, `hris:timeoff`, `tickets:created`) were keyed on
 * CONTENT only (tenant + provider + party + amount / date / summary), with no run, no
 * node and no business identifier, and kept forever. So:
 *
 *   - a second REAL vendor bill for the same vendor and amount (next month's rent) was
 *     reported `applied:true, reused:true` and never posted — money;
 *   - a resubmitted time-off request for the same day, or a new ticket with the same
 *     summary, was silently swallowed.
 *
 * The ledger exists for retry safety: a `config.retry` re-attempt or a same-runId
 * recovery of the SAME node execution must not write twice. Replay forks are not the
 * ledger's job — the three nodes are classified side-effecting (ADR 0341), so a replay
 * serves the source run's recorded outcome and never executes them.
 *
 * Red when: the key drops the run or node (distinct runs collide again); it includes
 * `attempt` (a retry double-posts); it ignores the loopback round; a caller-supplied
 * business id stops deduping across runs; or the classification is removed.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { createApp } from '../src/index.js';
import { ensureNodesRegistered } from '../src/bootstrap/nodes.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { isSideEffectingNode } from '../src/executor/sideEffects.js';
import type { NodeContext } from '../src/executor/types.js';

function makeCtx(over: Partial<NodeContext>): NodeContext {
  const base: NodeContext = {
    runId: 'run_1', nodeId: 'n1', tenantId: 'demo', inputs: {}, configurable: {},
    attempt: 1, secrets: {}, emit: async () => ({ eventId: 'e1', sequence: 1 }),
  };
  return { ...base, ...over };
}
const outputsOf = (res: { status: string; outputs?: unknown }): Record<string, unknown> => {
  if (res.status !== 'success') throw new Error(`expected success, got ${res.status}`);
  return (res.outputs ?? {}) as Record<string, unknown>;
};

/** One shared recording double per test, so `calls` counts every real write. */
function recorder(provider: string, data: (n: number) => unknown) {
  const calls: Array<{ url: string; body?: string }> = [];
  return {
    calls,
    surface: {
      resolveForCapability: async () => provider,
      resolveAllForCapability: async () => [provider],
      invoke: async (_id: string, req: { url: string; body?: string }) => {
        calls.push({ url: req.url, ...(req.body ? { body: req.body } : {}) });
        return { ok: true, status: 200, data: data(calls.length) };
      },
    },
  };
}

const ERP = 'core.openwop.connectors.erp-action';
const HRIS = 'core.openwop.connectors.hris-action';
const TICKET = 'core.openwop.connectors.ticket-create';
const node = (typeId: string) => getNodeRegistry().get(typeId)!;

const bill = { action: 'post-bill', dryRun: false, baseUrl: 'https://acct.suitetalk.api.netsuite.com', vendorId: 'V-1', amount: '4200' };
const timeOff = { action: 'submit-time-off', dryRun: false, baseUrl: 'https://acme.workday.com/ccx/api/absenceManagement/v1/acme', workerId: 'W-1', date: '2026-07-04', timeOffType: 'PTO' };
const ticket = { baseUrl: 'https://acme.atlassian.net', project: 'OPS', summary: 'Printer on 3 is jammed' };

beforeAll(async () => {
  await createApp({ port: 18991, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  ensureNodesRegistered();
});

describe('erp-action post-bill — distinct bills post, retries do not', () => {
  const erp = () => recorder('netsuite', (n) => ({ id: `REC-${n}` }));

  it('(a) two distinct bills, same vendor + amount, in different runs: BOTH post', async () => {
    const c = erp();
    const first = outputsOf(await node(ERP).execute(makeCtx({ tenantId: 'k-erp-a', runId: 'run_jan', config: bill, connectors: c.surface })));
    const second = outputsOf(await node(ERP).execute(makeCtx({ tenantId: 'k-erp-a', runId: 'run_feb', config: bill, connectors: c.surface })));
    expect(first).toMatchObject({ applied: true, reused: false, recordId: 'REC-1' });
    expect(second).toMatchObject({ applied: true, reused: false, recordId: 'REC-2' });
    expect(c.calls.length).toBe(2);
  });

  it('(a) two bills from one node across loopback rounds of the same run: BOTH post', async () => {
    const c = erp();
    await node(ERP).execute(makeCtx({ tenantId: 'k-erp-loop', loopback: { round: 0, maxIterations: 3, exhausted: false }, config: bill, connectors: c.surface }));
    await node(ERP).execute(makeCtx({ tenantId: 'k-erp-loop', loopback: { round: 1, maxIterations: 3, exhausted: false }, config: bill, connectors: c.surface }));
    expect(c.calls.length).toBe(2);
  });

  it('(b) a retry of the same node execution (attempt 2, same run + node) posts ONCE', async () => {
    const c = erp();
    await node(ERP).execute(makeCtx({ tenantId: 'k-erp-b', runId: 'run_r', attempt: 1, config: bill, connectors: c.surface }));
    const retry = outputsOf(await node(ERP).execute(makeCtx({ tenantId: 'k-erp-b', runId: 'run_r', attempt: 2, config: bill, connectors: c.surface })));
    expect(retry).toMatchObject({ applied: true, reused: true, recordId: 'REC-1' });
    expect(c.calls.length).toBe(1);
  });

  it('a caller-supplied invoice number dedupes ACROSS runs, and distinct numbers both post', async () => {
    const c = erp();
    await node(ERP).execute(makeCtx({ tenantId: 'k-erp-inv', runId: 'run_1', config: { ...bill, invoiceNumber: 'INV-100' }, connectors: c.surface }));
    const again = outputsOf(await node(ERP).execute(makeCtx({ tenantId: 'k-erp-inv', runId: 'run_2', nodeId: 'other', config: { ...bill, invoiceNumber: 'INV-100' }, connectors: c.surface })));
    expect(again).toMatchObject({ reused: true, recordId: 'REC-1' });
    await node(ERP).execute(makeCtx({ tenantId: 'k-erp-inv', runId: 'run_1', config: { ...bill, invoiceNumber: 'INV-101' }, connectors: c.surface }));
    expect(c.calls.length).toBe(2);
  });

  it('the same invoice number from two vendors is two bills', async () => {
    const c = erp();
    await node(ERP).execute(makeCtx({ tenantId: 'k-erp-v', config: { ...bill, invoiceNumber: '1001' }, connectors: c.surface }));
    await node(ERP).execute(makeCtx({ tenantId: 'k-erp-v', config: { ...bill, vendorId: 'V-2', invoiceNumber: '1001' }, connectors: c.surface }));
    expect(c.calls.length).toBe(2);
  });
});

describe('hris-action submit-time-off — resubmits go through, retries do not', () => {
  const hr = () => recorder('workday', () => ({}));

  it('(c) a resubmitted request for the same worker + day in a new run is SUBMITTED', async () => {
    const c = hr();
    await node(HRIS).execute(makeCtx({ tenantId: 'k-hr-a', runId: 'run_first', config: timeOff, connectors: c.surface }));
    const resubmit = outputsOf(await node(HRIS).execute(makeCtx({ tenantId: 'k-hr-a', runId: 'run_resubmit', config: timeOff, connectors: c.surface })));
    expect(resubmit).toMatchObject({ applied: true, reused: false });
    expect(c.calls.length).toBe(2);
  });

  it('(c) a retry of the same node execution submits ONCE', async () => {
    const c = hr();
    await node(HRIS).execute(makeCtx({ tenantId: 'k-hr-b', attempt: 1, config: timeOff, connectors: c.surface }));
    expect(outputsOf(await node(HRIS).execute(makeCtx({ tenantId: 'k-hr-b', attempt: 2, config: timeOff, connectors: c.surface })))).toMatchObject({ applied: true, reused: true });
    expect(c.calls.length).toBe(1);
  });

  it('a caller-supplied requestId dedupes across runs', async () => {
    const c = hr();
    await node(HRIS).execute(makeCtx({ tenantId: 'k-hr-id', runId: 'run_1', config: { ...timeOff, requestId: 'REQ-7' }, connectors: c.surface }));
    await node(HRIS).execute(makeCtx({ tenantId: 'k-hr-id', runId: 'run_2', config: { ...timeOff, requestId: 'REQ-7' }, connectors: c.surface }));
    expect(c.calls.length).toBe(1);
  });
});

describe('ticket-create — identical new tickets are created, retries are not', () => {
  const jira = () => recorder('jira', (n) => ({ id: String(n), key: `OPS-${n}` }));

  it('(c) an identical ticket raised by a new run is CREATED', async () => {
    const c = jira();
    await node(TICKET).execute(makeCtx({ tenantId: 'k-t-a', runId: 'run_mon', config: ticket, connectors: c.surface }));
    const tue = outputsOf(await node(TICKET).execute(makeCtx({ tenantId: 'k-t-a', runId: 'run_tue', config: ticket, connectors: c.surface })));
    expect(tue).toMatchObject({ created: true, reused: false, key: 'OPS-2' });
    expect(c.calls.length).toBe(2);
  });

  it('(c) a retry of the same node execution creates ONE ticket', async () => {
    const c = jira();
    await node(TICKET).execute(makeCtx({ tenantId: 'k-t-b', attempt: 1, config: ticket, connectors: c.surface }));
    expect(outputsOf(await node(TICKET).execute(makeCtx({ tenantId: 'k-t-b', attempt: 3, config: ticket, connectors: c.surface })))).toMatchObject({ created: true, reused: true, key: 'OPS-1' });
    expect(c.calls.length).toBe(1);
  });

  it('a caller-supplied externalId dedupes across runs', async () => {
    const c = jira();
    await node(TICKET).execute(makeCtx({ tenantId: 'k-t-id', runId: 'run_1', config: { ...ticket, externalId: 'ALERT-55' }, connectors: c.surface }));
    await node(TICKET).execute(makeCtx({ tenantId: 'k-t-id', runId: 'run_2', config: { ...ticket, externalId: 'ALERT-55' }, connectors: c.surface }));
    expect(c.calls.length).toBe(1);
  });
});

describe('replay safety does not rest on the ledger', () => {
  it.each([ERP, HRIS, TICKET])('%s is classified side-effecting, so a replay fork serves the recorded outcome', (typeId) => {
    expect(isSideEffectingNode(typeId, node(typeId))).toBe(true);
  });
});
