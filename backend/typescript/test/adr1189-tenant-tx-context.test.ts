/**
 * ADR 1189 (Data A+ plan ISO-5) — transactions carry the request tenant as
 * `app.tenant_id`; host jobs carry `app.tenant_bypass` + `app.tenant_job`.
 *
 * Hermetic: a recording fake client, no database. The pg-mem lane
 * (`adr1189-tenant-tx-context-pgmem.test.ts`) runs the real adapter, and the
 * live lane (`…-postgres-live.test.ts`) reads `current_setting` back on real
 * Postgres, which pg-mem does not implement.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  abortedRequestScopeGraceMs,
  ABORTED_SCOPE_GRACE_CEILING_MS,
  beginTenantTx,
  beginTenantTxFolded,
  callSiteBelow,
  dbTenantContextEnabled,
  noteAutocommitStatement,
  probeTenantTxContext,
  PROBE_SQL,
  requestDbScope,
  resetTenantContextLatchForTests,
  resetTenantTxCountsForTests,
  tenantContextForeignLatches,
  tenantContextLatch,
  resolveTxScope,
  sanitizeJobName,
  tenantContextProbeDeferred,
  tenantTxCounts,
  txBeginStatements,
  txFoldColumns,
} from '../src/storage/tenantTxContext.js';
import { currentContract, runUnderContract, runUnderWorkerContract, WORKER_CONTRACT } from '../src/storage/eventEraAdapter.js';
import { tenantContextCheck } from '../src/features/data-health/service.js';
import { runAnnTransaction } from '../src/host/vector/pgVectorVector.js';
import { resolveBatchRequestTimeoutMs, resolveLlmRequestTimeoutMs, resolveRequestTimeoutMs } from '../src/middleware/requestTimeout.js';

function recordingClient(): { sent: Array<{ sql: string; params?: unknown[] }>; query: (sql: string, params?: unknown[]) => Promise<unknown> } {
  const sent: Array<{ sql: string; params?: unknown[] }> = [];
  return { sent, query: async (sql, params) => { sent.push(params ? { sql, params } : { sql }); return { rows: [] }; } };
}

const ENV = 'OPENWOP_DB_TENANT_CONTEXT';
let saved: string | undefined;
beforeEach(() => { saved = process.env[ENV]; delete process.env[ENV]; resetTenantTxCountsForTests(); resetTenantContextLatchForTests(); });
afterEach(() => { if (saved === undefined) delete process.env[ENV]; else process.env[ENV] = saved; });

describe('ADR 1189 — the switch', () => {
  it('is on by default and off only when asked', () => {
    expect(dbTenantContextEnabled({})).toBe(true);
    expect(dbTenantContextEnabled({ [ENV]: 'on' })).toBe(true);
    for (const v of ['off', 'OFF', '0', 'false']) expect(dbTenantContextEnabled({ [ENV]: v })).toBe(false);
  });
});

describe('ADR 1189 — the scope comes from the seat context', () => {
  it('a request resolves its tenant LAZILY (the auth middleware sets it after the negotiator)', () => {
    const req: { tenantId?: string } = {};
    const seen = runUnderContract(2, () => {
      const before = resolveTxScope();
      req.tenantId = 'tenant-a';
      return { before, after: resolveTxScope() };
    }, () => req.tenantId);
    expect(seen.before).toEqual({});
    expect(seen.after).toEqual({ tenantId: 'tenant-a' });
  });

  it('a worker is a named host job and keeps the worker contract', () => {
    const seen = runUnderContract(2, () => runUnderWorkerContract(() => ({ scope: resolveTxScope(), contract: currentContract() }), { job: 'retention-sweep' }), () => 'tenant-a');
    expect(seen.scope).toEqual({ hostJob: 'retention-sweep' });
    expect(seen.contract).toBe(WORKER_CONTRACT);
  });

  it('an unnamed worker is named after the file that entered it', () => {
    const scope = runUnderWorkerContract(() => resolveTxScope());
    expect(scope.hostJob).toMatch(/^worker:adr1189-tenant-tx-context/);
  });

  it('the executor form carries the run tenant, not a bypass', () => {
    expect(runUnderWorkerContract(() => resolveTxScope(), { tenantId: 'tenant-run' })).toEqual({ tenantId: 'tenant-run' });
  });

  it('a declared tenant outranks the ambient one, and a difference is counted, not refused', () => {
    const scope = runUnderContract(2, () => resolveTxScope({ tenantId: 'tenant-b' }), () => 'tenant-a');
    expect(scope).toEqual({ tenantId: 'tenant-b' });
    expect(tenantTxCounts().mismatches).toBe(1);
  });

  it('a method that declares a host job never takes the calling request\'s tenant', () => {
    expect(runUnderContract(2, () => resolveTxScope({ hostJob: 'tenant-fold' }), () => 'tenant-a')).toEqual({ hostJob: 'tenant-fold' });
    expect(resolveTxScope({ hostJob: 'tenant-teardown', tenantId: 't1' })).toEqual({ hostJob: 'tenant-teardown', tenantId: 't1' });
  });

  it('outside any context there is no scope', () => {
    expect(resolveTxScope()).toEqual({});
  });
});

describe('ADR 1189 — the statements', () => {
  it('a tenant costs ONE parameterised statement after BEGIN, never a spliced literal', () => {
    const s = txBeginStatements({ tenantId: "x'); DROP TABLE runs; --" });
    expect(s.begin).toBe('BEGIN');
    expect(s.follow?.sql).toBe(`SELECT set_config('app.tenant_id', $1, true)`);
    expect(s.follow?.params).toEqual(["x'); DROP TABLE runs; --"]);
  });

  it('a bypass rides the BEGIN round trip (no parameter needed)', () => {
    const s = txBeginStatements({ hostJob: 'retention-prune' });
    expect(s.follow).toBeUndefined();
    expect(s.begin).toBe(`BEGIN; SELECT set_config('app.tenant_bypass', 'on', true), set_config('app.tenant_job', 'retention-prune', true)`);
  });

  it('no scope is a bare BEGIN, as before', () => {
    expect(txBeginStatements({})).toEqual({ begin: 'BEGIN' });
  });

  it('a job name cannot break out of its literal', () => {
    expect(sanitizeJobName("a'b; DROP")).toBe('a_b__DROP');
    expect(sanitizeJobName('')).toBe('worker');
    expect(sanitizeJobName('x'.repeat(100))).toHaveLength(64);
  });

  it('every set_config is transaction-local (is_local = true)', () => {
    const all = [txBeginStatements({ tenantId: 't', hostJob: 'j' }), txBeginStatements({ hostJob: 'j' })]
      .flatMap((s) => [s.begin, s.follow?.sql ?? '']).join(' ');
    const calls = all.match(/set_config\([^)]*\)/g) ?? [];
    expect(calls.length).toBe(5);
    for (const c of calls) expect(c).toMatch(/, true\)$/);
  });
});

describe('ADR 1189 — beginTenantTx', () => {
  it('sets the request tenant inside the transaction', async () => {
    const c = recordingClient();
    await runUnderContract(2, () => beginTenantTx(c, 'site'), () => 'tenant-a');
    expect(c.sent).toEqual([{ sql: 'BEGIN' }, { sql: `SELECT set_config('app.tenant_id', $1, true)`, params: ['tenant-a'] }]);
    expect(tenantTxCounts().transactions).toEqual({ tenant: 1, bypass: 0, none: 0 });
  });

  it('a worker sends ONE message with the bypass marker', async () => {
    const c = recordingClient();
    await runUnderWorkerContract(() => beginTenantTx(c, 'site'), { job: 'webhook-delivery' });
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.sql).toContain(`set_config('app.tenant_bypass', 'on', true)`);
    expect(c.sent[0]!.sql).toContain(`set_config('app.tenant_job', 'webhook-delivery', true)`);
    expect(tenantTxCounts().transactions.bypass).toBe(1);
  });

  it('an untenanted transaction is a bare BEGIN and is counted by site', async () => {
    const c = recordingClient();
    await beginTenantTx(c, 'deleteRun');
    await beginTenantTx(c, 'deleteRun');
    expect(c.sent).toEqual([{ sql: 'BEGIN' }, { sql: 'BEGIN' }]);
    const counts = tenantTxCounts();
    expect(counts.transactions.none).toBe(2);
    expect(counts.untenantedTxSites).toEqual([{ site: 'deleteRun', count: 2 }]);
  });

  it('TXC-N8: a foreign-database transaction is counted apart, never as a main-database gap', async () => {
    const c = recordingClient();
    await beginTenantTx(c, 'pgvectorAnnQuery', undefined, { foreignDb: true });
    await runUnderContract(2, () => beginTenantTx(c, 'pgSqlTransaction', undefined, { foreignDb: true }), () => 'tenant-a');
    const counts = tenantTxCounts();
    expect(counts.transactions).toEqual({ tenant: 0, bypass: 0, none: 0 });
    expect(counts.untenantedTxSites).toEqual([]);
    expect(counts.foreignTransactions).toEqual({ tenant: 1, bypass: 0, none: 1, afterResponse: 0, unbindable: 0, aborted: 0 });
    // ... and shown on the Data Health check, not dropped (review of #7804).
    const check = tenantContextCheck('postgres', {});
    expect([check.params?.txTenant, check.params?.foreignTxTenant, check.params?.foreignTxNone]).toEqual([0, 1, 1]);
    expect(check.detail).toContain('counted apart from the totals above: 1 transaction(s) carried a tenant, 0 ran as a host job, 1 carried neither');
  });

  it('off: a bare BEGIN even with a tenant, and nothing counted', async () => {
    process.env[ENV] = 'off';
    const c = recordingClient();
    await runUnderContract(2, () => beginTenantTx(c, 'site'), () => 'tenant-a');
    expect(c.sent).toEqual([{ sql: 'BEGIN' }]);
    expect(tenantTxCounts().transactions).toEqual({ tenant: 0, bypass: 0, none: 0 });
  });
});

describe('ADR 1189 — the folded form (the hot transactions add no round trip)', () => {
  it('fold columns bind from the given parameter number', () => {
    expect(txFoldColumns({ tenantId: 't' }, 2)).toEqual({ sql: `, set_config('app.tenant_id', $2, true)`, params: ['t'] });
    expect(txFoldColumns({ hostJob: 'j' }, 2)).toEqual({ sql: '', params: [] });
    expect(txFoldColumns({}, 2)).toEqual({ sql: '', params: [] });
  });

  it('with a tenant: a bare BEGIN, and the tenant rides the site\'s first statement', async () => {
    const c = recordingClient();
    const fold = await runUnderContract(2, () => beginTenantTxFolded(c, 'appendEvent'), () => 'tenant-a');
    expect(c.sent).toEqual([{ sql: 'BEGIN' }]);
    expect(`SELECT pg_advisory_xact_lock(hashtext($1), 1)${fold.sql(2)}`).toBe(`SELECT pg_advisory_xact_lock(hashtext($1), 1), set_config('app.tenant_id', $2, true)`);
    expect(fold.params).toEqual(['tenant-a']);
    expect(tenantTxCounts().transactions.tenant).toBe(1);
  });

  it('a worker: the bypass rides BEGIN and the fold is empty', async () => {
    const c = recordingClient();
    const fold = await runUnderWorkerContract(() => beginTenantTxFolded(c, 'appendEvent'), { job: 'sweep' });
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.sql).toContain(`'app.tenant_bypass'`);
    expect(fold.sql(2)).toBe('');
    expect(fold.params).toEqual([]);
  });

  it('off: a bare BEGIN and an empty fold, even with a tenant', async () => {
    process.env[ENV] = 'off';
    const c = recordingClient();
    const fold = await runUnderContract(2, () => beginTenantTxFolded(c, 'appendEvent'), () => 'tenant-a');
    expect(c.sent).toEqual([{ sql: 'BEGIN' }]);
    expect(fold.sql(2)).toBe('');
  });
});

describe('ADR 1189 — the untenanted-statement counter', () => {
  function fakePoolQuery(): void {
    noteAutocommitStatement(() => callSiteBelow(fakePoolQuery));
  }
  function getRunLike(): void { fakePoolQuery(); }

  it('counts statements by scope and names the untenanted call site', () => {
    getRunLike();
    getRunLike();
    runUnderContract(2, () => getRunLike(), () => 'tenant-a');
    runUnderWorkerContract(() => getRunLike(), { job: 'sweep' });
    const c = tenantTxCounts();
    expect(c.statements).toEqual({ tenant: 1, bypass: 1, none: 2 });
    expect(c.untenantedStatementSites).toEqual([{ site: 'getRunLike', count: 2 }]);
  });

  it('takes the call-site name only for an untenanted statement', () => {
    let named = 0;
    runUnderContract(2, () => noteAutocommitStatement(() => { named += 1; return 'x'; }), () => 'tenant-a');
    expect(named).toBe(0);
    noteAutocommitStatement(() => { named += 1; return 'x'; });
    expect(named).toBe(1);
  });

  it('off: counts nothing', () => {
    process.env[ENV] = 'off';
    getRunLike();
    expect(tenantTxCounts().statements.none).toBe(0);
  });
});

describe('ADR 1189 — Data Health surfaces the counters', () => {
  it('postgres: an info check whose params carry the counts and the top untenanted sites', async () => {
    const c = recordingClient();
    await beginTenantTx(c, 'appendChatMessage');
    noteAutocommitStatement(() => 'getRun');
    const check = tenantContextCheck('postgres', {});
    expect(check).toMatchObject({ id: 'tenant-context', status: 'info', code: 'counting' });
    expect(check.params).toMatchObject({ txNone: 1, stmtNone: 1, untenantedTxSites: 'appendChatMessage=1', untenantedStatementSites: 'getRun=1', untenantedStatementSiteCount: 1 });
    for (const v of Object.values(check.params ?? {})) expect(['string', 'number']).toContain(typeof v);
  });

  it('postgres with the switch off, and SQLite, say so', () => {
    expect(tenantContextCheck('postgres', { [ENV]: 'off' }).code).toBe('off');
    expect(tenantContextCheck('sqlite', {}).code).toBe('not-applicable');
  });
});

// ── ADR 1189 review fixes ───────────────────────────────────────────────────

/** A pool whose one client refuses `set_config` (or accepts it, `refuse: false`). */
function probePool(opts: { refuse: boolean; rollbackFails?: boolean }): {
  sent: string[]; releases: Array<Error | boolean | undefined>; pool: Parameters<typeof probeTenantTxContext>[0];
} {
  const sent: string[] = [];
  const releases: Array<Error | boolean | undefined> = [];
  const client = {
    query: async (sql: string): Promise<unknown> => {
      sent.push(sql);
      // What Postgres sends: the refusal carries its SQLSTATE (TXC-6).
      if (sql.includes('set_config') && opts.refuse) throw Object.assign(new Error('unrecognized configuration parameter "app.tenant_id"'), { code: '42704' });
      if (sql === 'ROLLBACK' && opts.rollbackFails) throw new Error('connection lost');
      return { rows: [] };
    },
    release: (err?: Error | boolean): void => { releases.push(err); },
  };
  return { sent, releases, pool: { connect: async () => client } };
}

describe('ADR 1189 review — the boot probe latches the feature off when set_config fails', () => {
  afterEach(() => { resetTenantContextLatchForTests(); });

  it('a database that accepts set_config: BEGIN, the probe, ROLLBACK; the feature stays on', async () => {
    const p = probePool({ refuse: false });
    const latched: string[] = [];
    await expect(probeTenantTxContext(p.pool, (e) => latched.push(e))).resolves.toBe(true);
    expect(p.sent).toEqual(['BEGIN', PROBE_SQL, 'ROLLBACK']);
    expect(PROBE_SQL).toContain(`set_config('app.tenant_id', 'probe', true)`);
    expect(p.releases).toEqual([undefined]);
    expect(latched).toEqual([]);
    expect(tenantContextLatch()).toBeNull();
    expect(dbTenantContextEnabled()).toBe(true);
  });

  it('a refused set_config: rolled back, logged ONCE, latched off exactly as the switch is', async () => {
    const p = probePool({ refuse: true });
    const latched: string[] = [];
    await expect(probeTenantTxContext(p.pool, (e) => latched.push(e))).resolves.toBe(false);
    expect(p.sent).toEqual(['BEGIN', PROBE_SQL, 'ROLLBACK']);
    expect(p.releases).toHaveLength(1);
    expect(latched).toEqual(['unrecognized configuration parameter "app.tenant_id"']);
    expect(tenantContextLatch()?.error).toContain('app.tenant_id');
    expect(dbTenantContextEnabled()).toBe(false);

    // A second probe (another adapter in the same process) does not log again.
    await probeTenantTxContext(probePool({ refuse: true }).pool, (e) => latched.push(e));
    expect(latched).toHaveLength(1);

    // Latched: a tenant transaction is a bare BEGIN and nothing is counted, as with =off.
    const c = recordingClient();
    await runUnderContract(2, () => beginTenantTx(c, 'insertRun'), () => 'tenant-a');
    const fold = await runUnderContract(2, () => beginTenantTxFolded(c, 'appendEvent'), () => 'tenant-a');
    expect(c.sent).toEqual([{ sql: 'BEGIN' }, { sql: 'BEGIN' }]);
    expect(fold.sql(2)).toBe('');
    runUnderContract(2, () => noteAutocommitStatement(() => 'getRun'), () => 'tenant-a');
    expect(tenantTxCounts().transactions).toEqual({ tenant: 0, bypass: 0, none: 0 });
    expect(tenantTxCounts().statements).toEqual({ tenant: 0, bypass: 0, none: 0 });
    expect(tenantTxCounts().latchedOff?.error).toContain('app.tenant_id');
  });

  it('a client whose ROLLBACK failed is destroyed, not returned to the pool', async () => {
    const p = probePool({ refuse: true, rollbackFails: true });
    await probeTenantTxContext(p.pool, () => undefined);
    expect(p.releases).toEqual([true]);
    expect(dbTenantContextEnabled()).toBe(false);
  });

  it('TXC-2: a pool that cannot connect DEFERS (off for now, re-probed), never latches, never throws', async () => {
    const pool = { connect: async (): Promise<never> => { throw new Error('ECONNREFUSED'); } };
    const deferredCalls: Array<[string, number, number | null]> = [];
    const latched: string[] = [];
    await expect(probeTenantTxContext(pool, (e) => latched.push(e), (e, n, ms) => deferredCalls.push([e, n, ms]))).resolves.toBe(false);
    // Grade fix TXC-2 (flipped): a transient connect error is not a refusal.
    expect(tenantContextLatch()).toBeNull();
    expect(latched).toEqual([]);
    expect(tenantContextProbeDeferred()).toMatchObject({ error: 'ECONNREFUSED', attempts: 1 });
    expect(deferredCalls).toEqual([['ECONNREFUSED', 1, 30_000]]);
    // Off while deferred, so an unverified setting never aborts a transaction.
    expect(dbTenantContextEnabled()).toBe(false);
    expect(tenantTxCounts().probeDeferred?.attempts).toBe(1);
    // A later probe that succeeds turns it back on.
    await expect(probeTenantTxContext(probePool({ refuse: false }).pool, () => undefined)).resolves.toBe(true);
    expect(tenantContextProbeDeferred()).toBeNull();
    expect(dbTenantContextEnabled()).toBe(true);
  });

  it('TXC-2: a BEGIN failure defers too; only the probe statement refusing latches', async () => {
    const client = {
      query: async (sql: string): Promise<unknown> => { if (sql === 'BEGIN') throw new Error('terminating connection'); return { rows: [] }; },
      release: (): void => undefined,
    };
    await probeTenantTxContext({ connect: async () => client }, () => undefined);
    expect(tenantContextLatch()).toBeNull();
    expect(tenantContextProbeDeferred()?.error).toBe('terminating connection');
    // A probe statement failing with a transient SQLSTATE (admin shutdown) defers as well.
    resetTenantContextLatchForTests();
    const transient = {
      query: async (sql: string): Promise<unknown> => {
        if (sql.includes('set_config')) throw Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
        return { rows: [] };
      },
      release: (): void => undefined,
    };
    await probeTenantTxContext({ connect: async () => transient }, () => undefined);
    expect(tenantContextLatch()).toBeNull();
    expect(tenantContextProbeDeferred()).not.toBeNull();
    // TXC-6 — an error with NO SQLSTATE (node-pg's "Connection terminated
    // unexpectedly", a read timeout) defers too: only the server refuses.
    resetTenantContextLatchForTests();
    const codeless = {
      query: async (sql: string): Promise<unknown> => {
        if (sql.includes('set_config')) throw new Error('Connection terminated unexpectedly');
        return { rows: [] };
      },
      release: (): void => undefined,
    };
    await probeTenantTxContext({ connect: async () => codeless }, () => undefined);
    expect(tenantContextLatch()).toBeNull();
    expect(tenantContextProbeDeferred()?.error).toBe('Connection terminated unexpectedly');
    // A refusal SQLSTATE latches.
    resetTenantContextLatchForTests();
    const refusing = {
      query: async (sql: string): Promise<unknown> => {
        if (sql.includes('set_config')) throw Object.assign(new Error('permission denied to set parameter'), { code: '42501' });
        return { rows: [] };
      },
      release: (): void => undefined,
    };
    await probeTenantTxContext({ connect: async () => refusing }, () => undefined);
    expect(tenantContextLatch()?.error).toContain('permission denied');
    expect(tenantContextProbeDeferred()).toBeNull();
  });

  it('switch off: no probe is sent, and nothing latches', async () => {
    process.env[ENV] = 'off';
    const p = probePool({ refuse: true });
    await expect(probeTenantTxContext(p.pool, () => undefined)).resolves.toBe(false);
    expect(p.sent).toEqual([]);
    expect(tenantContextLatch()).toBeNull();
  });

  it('Data Health shows the latched state as attention, distinct from off', async () => {
    await probeTenantTxContext(probePool({ refuse: true }).pool, () => undefined);
    const check = tenantContextCheck('postgres', {});
    expect(check).toMatchObject({ id: 'tenant-context', status: 'attention', code: 'latched-off' });
    expect(check.params).toMatchObject({ error: 'unrecognized configuration parameter "app.tenant_id"' });
    expect(typeof check.params?.at).toBe('string');
    // The operator's switch still reads as off, not latched.
    expect(tenantContextCheck('postgres', { [ENV]: 'off' }).code).toBe('off');
  });
});

describe('ADR 1189 review — a tenant id with a NUL byte is never bound', () => {
  const NUL = 'tenant\0evil';

  it('the ambient request tenant: untenanted, counted under its own reason', async () => {
    expect(runUnderContract(2, () => resolveTxScope(), () => NUL)).toEqual({ untenanted: 'unbindable-tenant-id' });
    const c = recordingClient();
    await runUnderContract(2, () => beginTenantTx(c, 'deleteRun'), () => NUL);
    const fold = await runUnderContract(2, () => beginTenantTxFolded(c, 'appendEvent'), () => NUL);
    expect(c.sent).toEqual([{ sql: 'BEGIN' }, { sql: 'BEGIN' }]);
    expect(fold.params).toEqual([]);
    const counts = tenantTxCounts();
    expect(counts.transactions).toEqual({ tenant: 0, bypass: 0, none: 0 });
    expect(counts.unbindableTenantIds).toEqual({ transactions: 2, statements: 0 });
    expect(counts.untenantedTxSites).toEqual([]);
  });

  it('a declared tenant (insertRun\'s run.tenantId) is dropped the same way', async () => {
    const c = recordingClient();
    await beginTenantTx(c, 'insertRun', { tenantId: NUL });
    expect(c.sent).toEqual([{ sql: 'BEGIN' }]);
    expect(tenantTxCounts().unbindableTenantIds.transactions).toBe(1);
  });

  it('a host job keeps its bypass and drops only the tenant', () => {
    expect(resolveTxScope({ hostJob: 'tenant-teardown', tenantId: NUL })).toEqual({ hostJob: 'tenant-teardown' });
  });

  it('an autocommit statement is counted in the same bucket', () => {
    runUnderContract(2, () => noteAutocommitStatement(() => 'getRun'), () => NUL);
    expect(tenantTxCounts().unbindableTenantIds).toEqual({ transactions: 0, statements: 1 });
    expect(tenantTxCounts().statements.none).toBe(0);
  });
});

describe('ADR 1189 review — work that outlives the response loses the tenant', () => {
  function fakeRes(): EventEmitter { return new EventEmitter(); }

  it(`after 'finish': tenantOf is undefined and ended is true`, () => {
    const res = fakeRes();
    const scope = requestDbScope({ tenantId: 'tenant-a' }, res);
    expect(scope.tenantOf()).toBe('tenant-a');
    expect(scope.ended?.()).toBe(false);
    res.emit('finish');
    expect(scope.tenantOf()).toBeUndefined();
    expect(scope.ended?.()).toBe(true);
  });

  it(`TXC-3: 'close' after the response finished writing ends the scope`, () => {
    const res = Object.assign(fakeRes(), { writableFinished: true });
    const scope = requestDbScope({ tenantId: 'tenant-a' }, res);
    res.emit('close');
    expect(scope.tenantOf()).toBeUndefined();
    expect(scope.ended?.()).toBe(true);
  });

  it(`TXC-3: 'close' BEFORE the response finished (a client disconnect) keeps the tenant and counts the work as aborted`, async () => {
    const res = Object.assign(fakeRes(), { writableFinished: false });
    const c = recordingClient();
    await runUnderContract(2, async () => {
      res.emit('close');
      // The handler is still running: its writes are still the tenant's.
      expect(resolveTxScope()).toEqual({ tenantId: 'tenant-a', aborted: true });
      await beginTenantTx(c, 'appendChatMessage');
    }, requestDbScope({ tenantId: 'tenant-a' }, res));
    expect(c.sent).toEqual([{ sql: 'BEGIN' }, { sql: `SELECT set_config('app.tenant_id', $1, true)`, params: ['tenant-a'] }]);
    const counts = tenantTxCounts();
    expect(counts.abortedRequests).toEqual({ transactions: 1, statements: 0 });
    expect(counts.transactions.tenant).toBe(0);
    expect(counts.afterResponse.transactions).toBe(0);
    // A later finish still ends it.
    res.emit('finish');
  });

  it('reads req.tenantId lazily while the response is open', () => {
    const req: { tenantId?: string } = {};
    const scope = requestDbScope(req, fakeRes());
    expect(scope.tenantOf()).toBeUndefined();
    req.tenantId = 'tenant-late';
    expect(scope.tenantOf()).toBe('tenant-late');
  });

  it('a transaction started after the response finished binds nothing and is counted after-response', async () => {
    const res = fakeRes();
    const c = recordingClient();
    function detachedWork(): void { noteAutocommitStatement(() => 'detachedWork'); }
    await runUnderContract(2, async () => {
      await beginTenantTx(c, 'appendChatMessage');
      res.emit('finish');
      // A fire-and-forget continuation of the same request, still in its context.
      await beginTenantTx(c, 'appendChatMessage');
      expect(resolveTxScope()).toEqual({ untenanted: 'after-response' });
      detachedWork();
    }, requestDbScope({ tenantId: 'tenant-a' }, res));
    expect(c.sent).toEqual([
      { sql: 'BEGIN' }, { sql: `SELECT set_config('app.tenant_id', $1, true)`, params: ['tenant-a'] },
      { sql: 'BEGIN' },
    ]);
    const counts = tenantTxCounts();
    expect(counts.transactions).toEqual({ tenant: 1, bypass: 0, none: 0 });
    expect(counts.afterResponse).toEqual({ transactions: 1, statements: 1 });
    expect(counts.afterResponseSites).toEqual([{ site: 'appendChatMessage', count: 1 }, { site: 'detachedWork', count: 1 }]);
    expect(counts.untenantedTxSites).toEqual([]);
  });

  it('a declared tenant still wins after the response, and is not a mismatch', async () => {
    const res = fakeRes();
    // The scope must exist BEFORE the response finishes: it learns of the end from
    // the 'finish' event, which a listener attached afterwards never hears (the
    // negotiator parks the scope at request start). Emitting first left the tenant
    // live, so these cases measured an open request.
    const reqScope = requestDbScope({ tenantId: 'tenant-a' }, res);
    res.emit('finish');
    const scope = runUnderContract(2, () => resolveTxScope({ tenantId: 'tenant-run' }), reqScope);
    expect(scope).toEqual({ tenantId: 'tenant-run' });
    expect(tenantTxCounts().mismatches).toBe(0);
  });

  it('a worker entered from the request is its own host job, finished or not', () => {
    const res = fakeRes();
    res.emit('finish');
    const scope = runUnderContract(2, () => runUnderWorkerContract(() => resolveTxScope(), { job: 'webhook-delivery' }), requestDbScope({ tenantId: 'tenant-a' }, res));
    expect(scope).toEqual({ hostJob: 'webhook-delivery' });
  });

  it('Data Health reports the after-response and NUL buckets', async () => {
    const res = fakeRes();
    // The scope must exist BEFORE the response finishes: it learns of the end from
    // the 'finish' event, which a listener attached afterwards never hears (the
    // negotiator parks the scope at request start). Emitting first left the tenant
    // live, so these cases measured an open request.
    const reqScope = requestDbScope({ tenantId: 'tenant-a' }, res);
    res.emit('finish');
    await runUnderContract(2, () => beginTenantTx(recordingClient(), 'appendChatMessage'), reqScope);
    await runUnderContract(2, () => beginTenantTx(recordingClient(), 'deleteRun'), () => 'a\0b');
    const check = tenantContextCheck('postgres', {});
    expect(check.params).toMatchObject({ txAfterResponse: 1, stmtAfterResponse: 0, afterResponseSites: 'appendChatMessage=1', txUnbindable: 1, stmtUnbindable: 0, txNone: 0 });
  });
});

// ── ADR 1189 grade fix TXC-5 (2026-11-29): written while a peer train held the heavy slot, NOT YET RUN ──

describe('ADR 1189 TXC-5 — two interleaved requests each keep their own tenant', () => {
  it('awaits interleave across two request scopes without crossing tenants', async () => {
    const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
    const seen: Array<[string, unknown]> = [];
    const req = (tenant: string, label: string) => runUnderContract(2, async () => {
      for (let i = 0; i < 3; i += 1) {
        await tick();
        seen.push([label, resolveTxScope()]);
      }
    }, requestDbScope({ tenantId: tenant }, new EventEmitter()));
    await Promise.all([req('tenant-a', 'a'), req('tenant-b', 'b')]);
    expect(seen.filter(([l]) => l === 'a').every(([, x]) => JSON.stringify(x) === JSON.stringify({ tenantId: 'tenant-a' }))).toBe(true);
    expect(seen.filter(([l]) => l === 'b').every(([, x]) => JSON.stringify(x) === JSON.stringify({ tenantId: 'tenant-b' }))).toBe(true);
    // They really did interleave.
    expect(seen.map(([l]) => l).join('')).not.toBe('aaabbb');
  });

  it('one request finishing does not end the other', async () => {
    const resA = new EventEmitter();
    const resB = new EventEmitter();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const b = runUnderContract(2, async () => { await gate; return resolveTxScope(); }, requestDbScope({ tenantId: 'tenant-b' }, resB));
    runUnderContract(2, () => { resA.emit('finish'); }, requestDbScope({ tenantId: 'tenant-a' }, resA));
    release();
    expect(await b).toEqual({ tenantId: 'tenant-b' });
  });
});

describe('ADR 1189 TXC-5 — the negotiator wires requestDbScope at both contract entries', () => {
  it('protocolVersion.ts enters runUnderContract with requestDbScope(req, res) for v1 and v2', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'middleware', 'protocolVersion.ts'), 'utf8');
    const calls = src.match(/runUnderContract\(\s*[12]\s*,\s*next\s*,\s*requestDbScope\(req,\s*res\)\s*\)/g) ?? [];
    expect(calls.length).toBe(2);
    // No bare entry that would run a request with no database scope.
    expect(src.match(/runUnderContract\(\s*[12]\s*,\s*next\s*\)/g) ?? []).toEqual([]);
  });
});

describe('ADR 1189 TXC-4 / TXC-N6 — no bare transaction anywhere in src/', () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  // A bare BEGIN is allowed only here, each for a stated reason.
  const ALLOWED: Record<string, string> = {
    // ADR 1189 "Not covered": the migration runner; ISO-5b moves it to a role instead.
    'storage/postgres/schema.ts': 'migrations',
    // The helper itself, and the boot probe it runs.
    'storage/tenantTxContext.ts': 'the helper',
  };
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : /\.[cm]?ts$/.test(e.name) ? [join(dir, e.name)] : []);
  }
  // TXC-N10 (grade-data) — the whole file, any case, `BEGIN` or `START TRANSACTION`,
  // and the SQL may start on the line after `query(`. A line-by-line, upper-case,
  // BEGIN-only pattern let `client.query(\n  'begin')` through.
  const OPENS_TX = /query\(\s*['"`]\s*(?:BEGIN|START\s+TRANSACTION)\b/gi;
  const bareOpens = (text: string): number[] => [...text.matchAll(OPENS_TX)]
    .map((m) => text.slice(0, m.index).split('\n').length)
    .filter((line) => !/^\s*(\/\/|\*)/.test(text.split('\n')[line - 1] ?? ''));
  it('every query(\'BEGIN…\') in src/ goes through beginTenantTx / beginTenantTxFolded', () => {
    const bare: string[] = [];
    for (const f of walk(SRC)) {
      const rel = relative(SRC, f).split(sep).join('/');
      if (rel in ALLOWED) continue;
      const text = readFileSync(f, 'utf8');
      for (const line of bareOpens(text)) bare.push(`${rel}:${line}: ${(text.split('\n')[line - 1] ?? '').trim()}`);
    }
    expect(bare).toEqual([]);
  });
  it('TXC-N10: the pattern sees lowercase, START TRANSACTION and a statement on the next line', () => {
    expect(bareOpens(`await c.query(\n  'begin');`)).toEqual([1]);
    expect(bareOpens(`await c.query("START  TRANSACTION")`)).toEqual([1]);
    expect(bareOpens(`await c.query(\`BEGIN ISOLATION LEVEL SERIALIZABLE\`)`)).toEqual([1]);
    expect(bareOpens(`// await c.query('BEGIN')`)).toEqual([]);
    expect(bareOpens(`await c.query('BEGINNING')`)).toEqual([]);
  });
  it('the allowlist is live: each allowed file still has a bare BEGIN (else drop it)', () => {
    for (const rel of Object.keys(ALLOWED)) {
      expect(bareOpens(readFileSync(join(SRC, rel), 'utf8')).length, rel).toBeGreaterThan(0);
    }
  });
  it('the sites TXC-N6 named carry a scope', () => {
    const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf8');
    expect(read('storage/postgres/index.ts')).toContain(`beginTenantTx(client, 'kvScanContaining')`);
    expect(read('host/vector/pgVectorVector.ts')).toContain(`beginTenantTx(client, 'pgvectorAnnQuery', opts?.tenantId ? { tenantId: opts.tenantId } : undefined`);
    expect(read('host/vector/pgVectorVector.ts')).toContain(`beginTenantTx(client, 'pgvectorHnswMaintenance', { hostJob: 'pgvector-hnsw-maintenance' }`);
    expect(read('host/sql/pgSql.ts')).toContain(`beginTenantTx(c, 'pgSqlTransaction', { tenantId: scope.tenantId }`);
    expect(read('host/sql/pgSqlRuntime.ts')).toContain(`beginTenantTx(c, 'pgSqlProvision', { tenantId: tenant, hostJob: 'pg-sql-provision' }`);
    expect(read('storage/postgres/rlsShadowPolicies.ts')).toContain(`beginTenantTx(c, 'rlsShadowReconcile', { hostJob: 'rls-shadow-reconcile' }`);
  });
});

describe('ADR 1189 grade fix TXC-N7 — the pgvector ANN transaction binds the vector\'s tenant', () => {
  it('under a host-job scope, the ANN transaction carries the tenant it was given (beside the job)', async () => {
    const c = recordingClient();
    await runUnderWorkerContract(() => runAnnTransaction(c as Parameters<typeof runAnnTransaction>[0], 'SELECT 1', [], 'SET LOCAL x = 1', { tenantId: 'tenant-v' }), { job: 'kb-reindex' });
    expect(c.sent).toHaveLength(4);
    expect(c.sent[0]).toEqual({ sql: 'BEGIN; SET LOCAL x = 1' });
    expect(c.sent[1]!.sql.startsWith(`SELECT set_config('app.tenant_id', $1, true)`)).toBe(true);
    expect(c.sent[1]!.params).toEqual(['tenant-v']);
    expect(c.sent.slice(2)).toEqual([{ sql: 'SELECT 1', params: [] }, { sql: 'COMMIT' }]);
  });
  it('under another request\'s tenant, the vector\'s tenant wins', async () => {
    const c = recordingClient();
    await runUnderContract(2, () => runAnnTransaction(c as Parameters<typeof runAnnTransaction>[0], 'SELECT 1', [], 'SET LOCAL x = 1', { tenantId: 'tenant-v' }), () => 'tenant-a');
    expect(c.sent[1]).toEqual({ sql: `SELECT set_config('app.tenant_id', $1, true)`, params: ['tenant-v'] });
  });
});

describe('ADR 1189 TXC-N6 — beginTenantTx options for sites outside the adapter', () => {
  it('alsoInBegin rides the BEGIN message: bare, bypass, and tenant scopes', async () => {
    const a = recordingClient();
    await beginTenantTx(a, 's', undefined, { alsoInBegin: 'SET LOCAL statement_timeout = 5' });
    expect(a.sent).toEqual([{ sql: 'BEGIN; SET LOCAL statement_timeout = 5' }]);

    const b = recordingClient();
    await beginTenantTx(b, 's', { hostJob: 'hnsw' }, { alsoInBegin: 'SET LOCAL statement_timeout = 5' });
    expect(b.sent).toEqual([{ sql: `BEGIN; SET LOCAL statement_timeout = 5; SELECT set_config('app.tenant_bypass', 'on', true), set_config('app.tenant_job', 'hnsw', true)` }]);

    const c = recordingClient();
    await runUnderContract(2, () => beginTenantTx(c, 's', undefined, { alsoInBegin: 'SET LOCAL x = 1' }), () => 'tenant-a');
    expect(c.sent).toEqual([{ sql: 'BEGIN; SET LOCAL x = 1' }, { sql: `SELECT set_config('app.tenant_id', $1, true)`, params: ['tenant-a'] }]);
  });

  it('alsoInBegin is kept when the feature is off', async () => {
    process.env[ENV] = 'off';
    const c = recordingClient();
    await runUnderContract(2, () => beginTenantTx(c, 's', undefined, { alsoInBegin: 'SET LOCAL x = 1', foreignDb: true }), () => 'tenant-a');
    expect(c.sent).toEqual([{ sql: 'BEGIN; SET LOCAL x = 1' }]);
  });

  function refusingClient(code: string | undefined): { sent: string[]; query: (sql: string, params?: unknown[]) => Promise<unknown> } {
    const sent: string[] = [];
    return {
      sent,
      query: async (sql) => {
        sent.push(sql);
        if (sql.startsWith('SELECT set_config')) throw Object.assign(new Error('unrecognized configuration parameter'), code ? { code } : {});
        return { rows: [] };
      },
    };
  }

  it('foreignDb: a refusal gets a bare transaction and latches THAT SITE off, never the main database', async () => {
    const c = refusingClient('42704');
    await runUnderContract(2, () => beginTenantTx(c, 'pgvectorAnnQuery', undefined, { alsoInBegin: 'SET LOCAL x = 1', foreignDb: true }), () => 'tenant-a');
    expect(c.sent).toEqual(['BEGIN; SET LOCAL x = 1', `SELECT set_config('app.tenant_id', $1, true)`, 'ROLLBACK', 'BEGIN; SET LOCAL x = 1']);
    expect(tenantContextForeignLatches()).toEqual([expect.objectContaining({ site: 'pgvectorAnnQuery', error: expect.stringContaining('unrecognized configuration parameter') })]);
    // The process-wide latch is untouched: the main adapter keeps the tenant.
    expect(tenantContextLatch()).toBeNull();
    expect(dbTenantContextEnabled()).toBe(true);
    const main = recordingClient();
    await runUnderContract(2, () => beginTenantTx(main, 'appendChatMessage'), () => 'tenant-a');
    expect(main.sent).toEqual([{ sql: 'BEGIN' }, { sql: `SELECT set_config('app.tenant_id', $1, true)`, params: ['tenant-a'] }]);
    // Another foreign site is not latched either.
    const other = recordingClient();
    await runUnderContract(2, () => beginTenantTx(other, 'pgSqlTransaction', undefined, { foreignDb: true }), () => 'tenant-a');
    expect(other.sent).toHaveLength(2);
    // The latched site now opens bare at once: no second refusal round trip.
    const again = refusingClient('42704');
    await runUnderContract(2, () => beginTenantTx(again, 'pgvectorAnnQuery', undefined, { alsoInBegin: 'SET LOCAL x = 1', foreignDb: true }), () => 'tenant-a');
    expect(again.sent).toEqual(['BEGIN; SET LOCAL x = 1']);
    // Grade fix TXC-8 — the latch is visible to the operator: in the counters
    // and on the Data Health tenant-context check, not only in a log line.
    expect(tenantTxCounts().foreignLatchedSites).toEqual([expect.objectContaining({ site: 'pgvectorAnnQuery' })]);
    const check = tenantContextCheck('postgres', {});
    expect(check.params?.foreignLatchedSites).toBe('pgvectorAnnQuery');
    expect(check.detail).toContain('pgvectorAnnQuery');
  });

  it('foreignDb: a transient error (no SQLSTATE) is the caller\'s, and latches nothing', async () => {
    const c = refusingClient(undefined);
    await expect(runUnderContract(2, () => beginTenantTx(c, 's', undefined, { foreignDb: true }), () => 'tenant-a')).rejects.toThrow('unrecognized');
    expect(tenantContextLatch()).toBeNull();
  });

  it('the adapter (not foreignDb) never swallows a refusal: the probe owns that', async () => {
    const c = refusingClient('42704');
    await expect(runUnderContract(2, () => beginTenantTx(c, 's'), () => 'tenant-a')).rejects.toThrow('unrecognized');
    expect(tenantContextLatch()).toBeNull();
  });

  it('foreignDb: when the bare retry fails too, the setting was not the cause: its error throws and nothing latches', async () => {
    const sent: string[] = [];
    const c = { query: async (sql: string) => { sent.push(sql); if (sql !== 'ROLLBACK') throw Object.assign(new Error('syntax'), { code: '42601' }); return { rows: [] }; } };
    await expect(beginTenantTx(c, 's', { hostJob: 'j' }, { alsoInBegin: 'SET LOCAL bad', foreignDb: true })).rejects.toThrow('syntax');
    expect(sent).toEqual([`BEGIN; SET LOCAL bad; SELECT set_config('app.tenant_bypass', 'on', true), set_config('app.tenant_job', 'j', true)`, 'ROLLBACK', 'BEGIN; SET LOCAL bad']);
    expect(tenantContextLatch()).toBeNull();
  });
});

describe('ADR 1189 TXC-N3 — an aborted request\'s scope ends after a grace period', () => {
  afterEach(() => { vi.useRealTimers(); });

  const TIMEOUT_ENVS = ['OPENWOP_REQUEST_TIMEOUT_MS', 'OPENWOP_LLM_REQUEST_TIMEOUT_MS', 'OPENWOP_BATCH_REQUEST_TIMEOUT_MS'] as const;
  const savedTimeouts: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of TIMEOUT_ENVS) { savedTimeouts[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => { for (const k of TIMEOUT_ENVS) { if (savedTimeouts[k] === undefined) delete process.env[k]; else process.env[k] = savedTimeouts[k]; } });

  it('the grace is the longest request budget, read from the resolvers', () => {
    expect(abortedRequestScopeGraceMs()).toBe(Math.max(resolveRequestTimeoutMs(), resolveLlmRequestTimeoutMs(), resolveBatchRequestTimeoutMs()));
    process.env.OPENWOP_BATCH_REQUEST_TIMEOUT_MS = '900000';
    expect(abortedRequestScopeGraceMs()).toBe(900_000);
    process.env.OPENWOP_BATCH_REQUEST_TIMEOUT_MS = '10';
    process.env.OPENWOP_LLM_REQUEST_TIMEOUT_MS = '700000';
    expect(abortedRequestScopeGraceMs()).toBe(700_000);
  });

  // Grade fix TXC-7 — this used to assert NO timer, so an aborted request of a
  // class with no deadline kept its tenant (and `req`) for ever. It now ends at
  // the fixed ceiling, and keeps the tenant until then.
  it('a budget of 0 (no deadline) keeps the tenant up to the ceiling, then ends the scope', () => {
    vi.useFakeTimers();
    process.env.OPENWOP_REQUEST_TIMEOUT_MS = '0';
    expect(abortedRequestScopeGraceMs()).toBeNull();
    const res = Object.assign(new EventEmitter(), { writableFinished: false });
    const scope = requestDbScope({ tenantId: 'tenant-a' }, res);
    res.emit('close');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(ABORTED_SCOPE_GRACE_CEILING_MS - 1);
    expect(scope.tenantOf()).toBe('tenant-a');
    expect(scope.aborted?.()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(scope.ended?.()).toBe(true);
    expect(scope.tenantOf()).toBeUndefined();
  });

  it('the grace is read at the abort, not when the scope is made', () => {
    vi.useFakeTimers();
    const res = Object.assign(new EventEmitter(), { writableFinished: false });
    const scope = requestDbScope({ tenantId: 'tenant-a' }, res);
    process.env.OPENWOP_BATCH_REQUEST_TIMEOUT_MS = '900000';
    res.emit('close');
    vi.advanceTimersByTime(899_999);
    expect(scope.tenantOf()).toBe('tenant-a');
    vi.advanceTimersByTime(1);
    expect(scope.ended?.()).toBe(true);
  });

  it('keeps the tenant through the grace, then ends: later work is after-response', async () => {
    vi.useFakeTimers();
    const res = Object.assign(new EventEmitter(), { writableFinished: false });
    const scope = requestDbScope({ tenantId: 'tenant-a' }, res, () => 1_000);
    const c = recordingClient();
    res.emit('close');
    expect(scope.aborted?.()).toBe(true);
    vi.advanceTimersByTime(999);
    expect(scope.tenantOf()).toBe('tenant-a');
    vi.advanceTimersByTime(1);
    expect(scope.ended?.()).toBe(true);
    expect(scope.tenantOf()).toBeUndefined();
    expect(scope.aborted?.()).toBe(false);
    await runUnderContract(2, () => beginTenantTx(c, 'detachedAfterAbort'), scope);
    expect(c.sent).toEqual([{ sql: 'BEGIN' }]);
    const counts = tenantTxCounts();
    expect(counts.afterResponse.transactions).toBe(1);
    expect(counts.afterResponseSites).toEqual([{ site: 'detachedAfterAbort', count: 1 }]);
    expect(counts.abortedRequests.transactions).toBe(0);
  });

  it('a timer is armed only on an abort, and a later finish clears it', () => {
    vi.useFakeTimers();
    const done = Object.assign(new EventEmitter(), { writableFinished: true });
    requestDbScope({ tenantId: 'tenant-a' }, done, () => 1_000);
    done.emit('finish');
    done.emit('close');
    expect(vi.getTimerCount()).toBe(0);

    const res = Object.assign(new EventEmitter(), { writableFinished: false });
    const scope = requestDbScope({ tenantId: 'tenant-a' }, res, () => 1_000);
    expect(vi.getTimerCount()).toBe(0);
    res.emit('close');
    expect(vi.getTimerCount()).toBe(1);
    res.emit('finish');
    expect(vi.getTimerCount()).toBe(0);
    expect(scope.ended?.()).toBe(true);
  });
});
