/**
 * ADR 1189 (ISO-5) grade fix TXC-5 — `executeRun` binds the RUN's tenant to the
 * database work it does, whichever request launched it.
 *
 * `routes/runs.ts` launches `void executeRun(...)` from inside a request, whose
 * tenant the negotiator parks in AsyncLocalStorage. A run of tenant B launched
 * from a request of tenant A (an admin, a cross-workspace trigger, a resume)
 * must stamp B on its transactions, not A. The only earlier test called
 * `runUnderWorkerContract` directly, so dropping the `{ tenantId: run.tenantId }`
 * argument at the one call site in `executor.ts` stayed green.
 *
 * Red when (sabotage-witnessed): `executeRun` passes no `{ tenantId }` (the node
 * then opens a host-job transaction); `executeRun` stops entering the worker
 * contract (the node then binds the request's tenant A and counts a mismatch).
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeRun } from '../src/executor/executor.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { openStorage } from '../src/storage/index.js';
import { setEventLogBackend } from '../src/executor/eventLog.js';
import { setSuspendBackend } from '../src/executor/suspendManager.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { runUnderContract } from '../src/storage/eventEraAdapter.js';
import {
  beginTenantTx,
  resetTenantContextLatchForTests,
  resetTenantTxCountsForTests,
  resolveTxScope,
  tenantTxCounts,
} from '../src/storage/tenantTxContext.js';
import type { WorkflowDefinition } from '../src/executor/types.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';

const storage: Storage = await openStorage('memory://');
setEventLogBackend(storage);
setSuspendBackend(storage);
initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-adr1189-exec-')) });

const RUN_TENANT = 'tenant-b';
const REQUEST_TENANT = 'tenant-a';

/** What the node saw: the statements its transaction opened with. */
let sent: Array<{ sql: string; params?: unknown[] }> = [];

beforeAll(() => {
  getNodeRegistry().register({
    typeId: 'test.adr1189-observe-tenant',
    version: '1.0.0',
    async execute() {
      // A declared-tenant resolve, as every run-scoped storage method makes it:
      // a different ambient tenant would count a mismatch.
      resolveTxScope({ tenantId: RUN_TENANT });
      const client = { query: async (sql: string, params?: unknown[]) => { sent.push(params ? { sql, params } : { sql }); return { rows: [] }; } };
      await beginTenantTx(client, 'adr1189ExecuteRunNode');
      return { status: 'success', outputs: { output: null } };
    },
  });
});

beforeEach(() => {
  delete process.env.OPENWOP_DB_TENANT_CONTEXT;
  resetTenantTxCountsForTests();
  resetTenantContextLatchForTests();
  sent = [];
});

let seq = 0;
async function newRun(): Promise<RunRecord> {
  const now = new Date().toISOString();
  const run: RunRecord = { runId: `run-adr1189-exec-${++seq}`, workflowId: 'wf.adr1189-exec', tenantId: RUN_TENANT, status: 'pending', inputs: {}, metadata: {}, configurable: {}, createdAt: now, updatedAt: now };
  await storage.insertRun(run);
  return run;
}
const def: WorkflowDefinition = { workflowId: 'wf.adr1189-exec', nodes: [{ nodeId: 'a', typeId: 'test.adr1189-observe-tenant' }], edges: [] };

describe('ADR 1189 TXC-5 — executeRun binds the run\'s tenant', () => {
  it('a run of tenant B launched inside a request of tenant A stamps B, and counts no mismatch', async () => {
    const run = await newRun();
    const result = await runUnderContract(2, () => executeRun(storage, run, def), () => REQUEST_TENANT);
    expect(result.status).toBe('completed');
    expect(sent).toEqual([
      { sql: 'BEGIN' },
      { sql: `SELECT set_config('app.tenant_id', $1, true)`, params: [RUN_TENANT] },
    ]);
    expect(tenantTxCounts().mismatches).toBe(0);
  });
});
