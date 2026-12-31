/**
 * Storage adapter parity — SQLite vs Postgres (via pg-mem).
 *
 * The workflow-engine ships two storage backends:
 *   - sqlite (better-sqlite3) — `src/storage/sqlite/index.ts`
 *     The default for local dev + the single-process tier of app.openwop.dev.
 *   - postgres (pg) — `src/storage/postgres/index.ts`
 *     The Cloud SQL target for the multi-process / signed-in tier.
 *
 * Both implement the same `Storage` interface in `src/storage/storage.ts`.
 * This file runs the same operations against both and asserts identical
 * observable behavior, guarding the contract:
 *
 *   "the executor + routes don't care about the backing store"
 *
 * Coverage (each with the decision it guards):
 *   - runs lifecycle (insert → get → update → list), the ADR 0551 P1 dispatch
 *     outbox, ADR 0287 retention of a run's artifact rows, `listRunsByParent`,
 *     `listRunSummaries` (#4531)
 *   - events atomic append + sequence ordering, `findFirstEventByPayload` (ADR 0754)
 *   - interrupts insert → tokenized lookup → resolve
 *   - idempotency claim (insert-or-return-existing)
 *   - the auto-title claim (ADR 1019 D2)
 *   - webhooks: WHD-16 (delete drops pending deliveries), ADR 0747 / RFC 0201
 *     rotation, WHROT-1..3 (no secret copy outlives its use)
 *   - audit append, read back through `listAudit`
 *   - secrets upsert → get → delete → list; tenant-scoped secrets isolation
 *   - tenant hard delete cascade (ADR 0284)
 *   - tenant reassign (ADR 0003 Phase 4c, incl. the 2026-11-03 bounded fold read)
 *   - request-notification retirement (ADR 1114)
 *
 * ADR 1200 SEC-7 (end of this file): the method-complete contract suite. Its
 * cases live in `test/support/storageContractCases.ts`, organised by the SEC-5
 * ports, and run here on SQLite and pg-mem and on a real Postgres in
 * `storage-contract-postgres-live.test.ts` (the SEC-6 lane). A coverage ratchet
 * keyed on `STORAGE_PORT_METHODS` holds every `Storage` method to a case or a
 * shrink-only, reasoned not-yet-covered entry.
 *
 * Sabotage probes (grade-tests wave 119, `w119g2-sap-*`): each named statement
 * broken in ONE adapter reds that adapter's case — e.g. the title claim's
 * source guard, the ADR 1114 interrupt / archived / already-stamped / request-only
 * filters, the audit `resource`/`payload` columns, the teardown's interrupt and
 * secret counts, the fold read's value needle, the WHD-16 pending delete, the
 * rotation's `previous_secret = secret`, the dead transition's secret blank (read
 * BEFORE the backfill runs, so the backfill cannot mask it), the late-failure
 * `status != 'delivered'` guard, the open-interrupt filter.
 *
 * `TST-OAP-1` (closed 2026-11-24, user decision): every `PG_MEM_INCOMPAT` postgres
 * half used to `return` early and REPORT AS PASSED, so 12 green cases asserted
 * nothing and the reporter could not tell. They are now `it.for` cases whose
 * postgres half calls `ctx.skip()`, so they report as SKIPPED. They run against a
 * real Postgres only in the testcontainers twin (`ci:full`).
 *
 * Ceiling (recorded, `TST-OAP-2`): the reassign scaffolding exclusion is a
 * cross-file double guard (the SQL `NOT LIKE` here and the prefix list in
 * `storage/tenantMigration.ts`), so no one-edit probe can red it.
 *
 * Postgres backend is exercised via `pg-mem` (in-memory Postgres
 * implementation, dev dependency). No live Postgres required.
 *
 * Sequence assertions use deltas, not absolute values: both backends
 * implement strict monotonicity per-runId, but the starting offset
 * (`0` vs `1`) is impl-defined. The contract is "+1 per append," not
 * "starts at 0."
 *
 * @see src/storage/storage.ts
 * @see src/storage/sqlite/index.ts
 * @see src/storage/postgres/index.ts
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import ts from 'typescript';

// Inject pg-mem as the `pg` module BEFORE any import of the storage
// adapter resolves the real `pg`. `vi.hoisted` lets us create the
// pg-mem singleton at the top of the hoisted block so the factory can
// reference it without TDZ error.
const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb, DataType } = require('pg-mem') as typeof import('pg-mem');
  const db = newDb();
  // pg-mem has no `strpos`, which real Postgres ships; the tenant fold's bounded read
  // uses it (ADR 0003 4c correction, 2026-11-03). Same semantics: 1-based, 0 = absent.
  db.public.registerFunction({ name: 'strpos', args: [DataType.text, DataType.text], returns: DataType.integer, implementation: (s: string, sub: string) => s.indexOf(sub) + 1 });
  // pg-mem has no octet_length; Postgres counts UTF-8 bytes, so this does too.
  db.public.registerFunction({ name: 'octet_length', args: [DataType.text], returns: DataType.integer, implementation: (s: string) => Buffer.byteLength(s, 'utf8') });
  return { pgMemAdapters: db.adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord, InterruptRecord, WebhookSubscriptionRecord } from '../src/types.js';
import { STORAGE_PORT_METHODS, type StoragePortMethod } from '../src/storage/ports.js';
import { registerStorageContractCases, STORAGE_CONTRACT_CASE_TITLES } from './support/storageContractCases.js';

const baseTime = '2026-05-18T10:00:00.000Z';

function mkRun(suffix: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: `run-${suffix}`,
    workflowId: `wf.${suffix}`,
    tenantId: 'tenant-a',
    status: 'pending',
    inputs: { hello: suffix },
    metadata: {},
    configurable: {},
    createdAt: baseTime,
    updatedAt: baseTime,
    ...overrides,
  };
}

function mkInterrupt(runId: string, nodeId: string): InterruptRecord {
  return {
    interruptId: `int-${runId}-${nodeId}`,
    runId,
    nodeId,
    kind: 'approval',
    token: `tok-${runId}-${nodeId}`,
    data: { prompt: 'go?' },
    createdAt: baseTime,
  };
}

function mkWebhook(id: string): WebhookSubscriptionRecord {
  return {
    subscriptionId: `sub-${id}`,
    tenantId: 'default',
    url: `https://example.test/webhook/${id}`,
    events: ['run.completed', 'run.failed'],
    secret: 'whsec_test',
    createdAt: baseTime,
  };
}

// Vitest collects tests synchronously at parse time, so `it.each` MUST
// receive a static array. We use a backend-name list and look up the
// live Storage via the map populated in beforeAll.
const backendNames = ['sqlite', 'postgres'] as const;
type BackendName = (typeof backendNames)[number];
const storages = new Map<BackendName, Storage>();

beforeAll(async () => {
  storages.set('sqlite', await openSqliteStorage(':memory:'));
  storages.set('postgres', await openPostgresStorage('postgres://test/test'));
});

afterAll(async () => {
  for (const s of storages.values()) {
    try {
      await s.close();
    } catch {
      // close errors aren't load-bearing here.
    }
  }
});

function S(name: BackendName): Storage {
  const s = storages.get(name);
  if (!s) throw new Error(`storage for ${name} not initialized`);
  return s;
}

/** pg-mem incompatibility filter. Some Postgres-adapter SQL patterns
 *  rely on real-Postgres behavior pg-mem doesn't fully model (JSONB
 *  array param auto-stringification; `WITH ... INSERT ... RETURNING`
 *  CTE atomicity; `INSERT ... ON CONFLICT DO NOTHING RETURNING`
 *  ordering; cascading DELETE coverage). Running against a real
 *  Postgres (via testcontainers or live Cloud SQL) would exercise
 *  these — the parity harness is set up for that future drop-in.
 *
 *  Affected tests are listed here; each one's postgres half is SKIPPED
 *  (`ctx.skip()`, reported as skipped, never as passed) through
 *  `trackedSkipPgMem`, its sqlite half still runs. The set is the
 *  whole list (no count is kept here, so none can go stale). */
const PG_MEM_INCOMPAT = new Set<string>([
  'appendEvent assigns +1 per call (impl-defined offset)',
  'listEvents returns sequence-ordered events',
  'getMaxSequence increases monotonically per append',
  // ADR 0754 — needs appendEvent (above); real Postgres runs it in the
  // testcontainers parity file.
  'findFirstEventByPayload finds the first matching event',
  'first call claims; second returns existing',
  'putOnce upgrades the pending placeholder',
  'insertWebhook → getWebhook round-trips',
  'deleteWebhook removes the row',
  // WHD-16 — a data-modifying CTE (`WITH … DELETE … DELETE`), which pg-mem
  // rejects; the statement was run against a REAL Postgres 16 when it landed.
  'deleteWebhook drops pending deliveries',
  'deleteAllTenantData cascades runs + events + interrupts + secrets',
  // ADR 0551 P1 — the outbox claim uses `FOR UPDATE SKIP LOCKED`, which pg-mem
  // rejects outright (it refuses ASTs it would silently ignore). The claim is
  // covered against a REAL Postgres in the testcontainers parity file; the
  // sqlite half runs here.
  'dispatch outbox claim \u2192 reschedule \u2192 complete',
  // ADR 1114 — pg-mem joins `jsonb || jsonb` as text ("invalid input syntax for type
  // json") and has no jsonb_build_object; the testcontainers file runs it on Postgres 16.
  'resolveRequestNotifications stamps only open request rows',
]);
// Every skip goes through this one call with the key as a LITERAL, so the
// integrity guard at the end of the file can match keys to call sites from
// this file's source (order-independent; see the guard's comment).
function trackedSkipPgMem(name: BackendName, testName: string): boolean {
  return name === 'postgres' && PG_MEM_INCOMPAT.has(testName);
}

describe('Storage parity: runs lifecycle', () => {
  it.each(backendNames)('%s: insertRun → getRun returns identical record', async (name) => {
    const s = S(name);
    const run = mkRun(`parity-1-${name}`);
    await s.insertRun(run);
    const got = await s.getRun(run.runId);
    expect(got).not.toBeNull();
    expect(got?.runId).toBe(run.runId);
    expect(got?.workflowId).toBe(run.workflowId);
    expect(got?.tenantId).toBe(run.tenantId);
    expect(got?.status).toBe('pending');
    expect(got?.inputs).toEqual({ hello: `parity-1-${name}` });
  });

  it.each(backendNames)('%s: updateRun patches fields atomically', async (name) => {
    const s = S(name);
    const run = mkRun(`parity-update-${name}`);
    await s.insertRun(run);
    await s.updateRun(run.runId, { status: 'running', currentNodeId: 'node-2' });
    const got = await s.getRun(run.runId);
    expect(got?.status).toBe('running');
    expect(got?.currentNodeId).toBe('node-2');
    expect(got?.workflowId).toBe(run.workflowId);
  });

  it.each(backendNames)('%s: getRun returns null for unknown id', async (name) => {
    const got = await S(name).getRun('run-does-not-exist');
    expect(got).toBeNull();
  });

  // ADR 0551 P1 — the dispatch outbox has to behave identically on both
  // adapters, because the durability guarantee is stated per deployment and
  // Postgres is the one production actually runs. The claim path in particular
  // is written twice (one sqlite write transaction vs `FOR UPDATE SKIP
  // LOCKED`), which is exactly the shape that drifts unnoticed.
  it.each(backendNames)('%s: insertRun with a dispatch intent writes both rows', async (name) => {
    const s = S(name);
    const run = mkRun(`parity-outbox-${name}`);
    await s.insertRun(run, { dispatchOutbox: { nextAttemptAt: 1_000 } });

    expect((await s.getRun(run.runId))?.runId).toBe(run.runId);
    expect(await s.getDispatchOutbox(run.runId)).toMatchObject({
      runId: run.runId,
      tenantId: run.tenantId,
      workflowId: run.workflowId,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: 1_000,
      claimedBy: null,
      claimExpiresAt: null,
    });
  });

  it.each(backendNames)('%s: insertRun without a dispatch intent writes no outbox row', async (name) => {
    const s = S(name);
    const run = mkRun(`parity-no-outbox-${name}`);
    await s.insertRun(run);
    expect(await s.getDispatchOutbox(run.runId)).toBeNull();
  });

  it.for(backendNames)('%s: dispatch outbox claim → reschedule → complete', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'dispatch outbox claim → reschedule → complete')) return ctx.skip();
    const s = S(name);
    const run = mkRun(`parity-outbox-claim-${name}`);
    await s.insertRun(run, { dispatchOutbox: { nextAttemptAt: 1_000 } });

    // Not due yet.
    expect(await s.claimDispatchOutbox('w1', 999, 60_000, 10)).toEqual([]);
    // Due → claimed, with a lease.
    const claimed = await s.claimDispatchOutbox('w1', 1_000, 60_000, 10);
    expect(claimed.map((r) => r.runId)).toContain(run.runId);
    expect((await s.getDispatchOutbox(run.runId))?.claimExpiresAt).toBe(61_000);
    // Leased → invisible to the next claimer.
    expect((await s.claimDispatchOutbox('w2', 1_001, 60_000, 10)).map((r) => r.runId)).not.toContain(run.runId);

    await s.rescheduleDispatchOutbox(run.runId, 5_000, false, 'try again');
    expect(await s.getDispatchOutbox(run.runId)).toMatchObject({
      status: 'pending', attempts: 1, nextAttemptAt: 5_000, claimedBy: null, claimExpiresAt: null, lastError: 'try again',
    });

    await s.rescheduleDispatchOutbox(run.runId, 9_000, true, 'gave up');
    expect((await s.getDispatchOutbox(run.runId))?.status).toBe('dead');
    // A dead row is never claimed again, however far the clock advances.
    expect((await s.claimDispatchOutbox('w3', 10_000_000, 60_000, 10)).map((r) => r.runId)).not.toContain(run.runId);

    await s.completeDispatchOutbox(run.runId);
    expect(await s.getDispatchOutbox(run.runId)).toBeNull();
    // Idempotent — a duplicate delivery must not fail on the second retire.
    await s.completeDispatchOutbox(run.runId);
  });

  it.each(backendNames)('%s: listRuns filters by tenantId', async (name) => {
    const s = S(name);
    await s.insertRun(mkRun(`list-a-1-${name}`, { tenantId: `list-tenant-a-${name}` }));
    await s.insertRun(mkRun(`list-a-2-${name}`, { tenantId: `list-tenant-a-${name}` }));
    await s.insertRun(mkRun(`list-b-1-${name}`, { tenantId: `list-tenant-b-${name}` }));
    const aRuns = await s.listRuns({ tenantId: `list-tenant-a-${name}` });
    const bRuns = await s.listRuns({ tenantId: `list-tenant-b-${name}` });
    expect(aRuns.length).toBe(2);
    expect(bRuns.length).toBe(1);
    expect(aRuns.every((r) => r.tenantId === `list-tenant-a-${name}`)).toBe(true);
  });

  // ADR 0287 correction — retention must retire a run's ARTIFACT rows
  // (hostext:runartifact:<runId>:<nodeId>) with the run: the original cascade
  // deleted only the three exact-key write-throughs, stranding every artifact
  // forever (48k orphans-in-waiting found in prod 2026-07-15). Another run's
  // artifacts and non-artifact kv must survive.
  it.each(backendNames)('%s: pruneTerminalRuns retires the run\'s artifact kv rows only', async (name) => {
    const s = S(name);
    const old = mkRun(`art-old-${name}`, { status: 'completed', createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-02T00:00:00.000Z' });
    const kept = mkRun(`art-kept-${name}`, { status: 'running' });
    await s.insertRun(old);
    await s.insertRun(kept);
    await s.kvSet(`hostext:runartifact:${old.runId}:node-a`, '{"a":1}');
    await s.kvSet(`hostext:runartifact:${old.runId}:node-b`, '{"b":2}');
    await s.kvSet(`hostext:runartifact:${kept.runId}:node-a`, '{"keep":true}');
    await s.kvSet(`hostext:runartifactother:${old.runId}`, '{"not-an-artifact-collection":true}');
    const res = await s.pruneTerminalRuns('2021-01-01T00:00:00.000Z', 10);
    // The ARTIFACT cascade (per-run LIKE deletes — the new behavior under test)
    // is asserted on BOTH backends below. The run-row + `= ANY(...)` child
    // deletes are asserted on sqlite only: pg-mem does not implement
    // `DELETE … WHERE x = ANY($1)` (silent no-op), so real-Postgres coverage
    // for those lives in the live-container retention test (ci:full).
    expect(res.childRows).toBeGreaterThanOrEqual(2);
    if (name === 'sqlite') {
      expect(res.runs).toBe(1);
      expect(await s.getRun(old.runId)).toBeNull();
    }
    expect(await s.kvGet(`hostext:runartifact:${old.runId}:node-a`)).toBeNull();
    expect(await s.kvGet(`hostext:runartifact:${old.runId}:node-b`)).toBeNull();
    expect(await s.kvGet(`hostext:runartifact:${kept.runId}:node-a`)).not.toBeNull();
    expect(await s.kvGet(`hostext:runartifactother:${old.runId}`)).not.toBeNull();
  });

  // listRunsByParent replaced the O(tenant) listRuns+filter child scan in the
  // run snapshot + cancel cascade (the 2026-07-14 statement-timeout incident) —
  // it must return exactly the children of the given parent, nothing else.
  it.each(backendNames)('%s: listRunsByParent returns only that parent\'s children', async (name) => {
    const s = S(name);
    const parent = mkRun(`byparent-parent-${name}`);
    await s.insertRun(parent);
    await s.insertRun(mkRun(`byparent-child-1-${name}`, { parentRunId: parent.runId }));
    await s.insertRun(mkRun(`byparent-child-2-${name}`, { parentRunId: parent.runId }));
    await s.insertRun(mkRun(`byparent-other-${name}`, { parentRunId: `byparent-not-this-${name}` }));
    await s.insertRun(mkRun(`byparent-orphan-${name}`));
    const children = await s.listRunsByParent(parent.runId);
    expect(children.map((r) => r.runId).sort()).toEqual([
      `run-byparent-child-1-${name}`,
      `run-byparent-child-2-${name}`,
    ]);
    expect(await s.listRunsByParent(`byparent-no-children-${name}`)).toEqual([]);
  });

  // #4531 — the my-runs read: bounded scan, owner superset predicate, five columns.
  it.each(backendNames)('%s: listRunSummaries filters inside a bounded scan and projects five columns', async (name) => {
    const s = S(name);
    const T = `summ-${name}`;
    const at = (i: number) => new Date(Date.UTC(2026, 4, 18, 11, 0, i)).toISOString();
    const own = { owner: { principal: 'p-alice', subject: { issuer: 'x', subjectId: 'p-alice', lane: 'api-key', kind: 'user' } } };
    await s.insertRun(mkRun(`summ-1-${name}`, { tenantId: T, createdAt: at(1), metadata: { ...own, secret: 'no' } }));
    await s.insertRun(mkRun(`summ-2-${name}`, { tenantId: T, createdAt: at(2), metadata: { actingUserId: 'user:alice' } }));
    await s.insertRun(mkRun(`summ-3-${name}`, { tenantId: T, createdAt: at(3), metadata: { principalKind: 'anonymous', anonPrincipal: 'p-alice' } }));
    await s.insertRun(mkRun(`summ-4-${name}`, { tenantId: T, createdAt: at(4), metadata: { actingUserId: 'user:bob' } }));
    await s.insertRun(mkRun(`summ-5-${name}`, { tenantId: T, createdAt: at(5), metadata: {} }));
    const owner = { principal: 'p-alice', subject: 'user:alice' };
    const all = await s.listRunSummaries({ tenantId: T, owner, scanCap: 10, limit: 10 });
    expect(all.runs.map((r) => r.runId)).toEqual([`run-summ-3-${name}`, `run-summ-2-${name}`, `run-summ-1-${name}`]);
    expect(all.scanExhausted).toBe(false);
    const first = all.runs[2]!;
    expect(first).toEqual({ runId: `run-summ-1-${name}`, workflowId: `wf.summ-1-${name}`, status: 'pending', tenantId: T, createdAt: at(1), metadata: own });
    // The inner LIMIT bounds the scan: the newest 2 rows hold none of alice's but #3.
    const capped = await s.listRunSummaries({ tenantId: T, owner, scanCap: 2, limit: 10 });
    expect(capped.runs).toEqual([]);
    expect(capped.scanExhausted).toBe(true);
    // No owner: every scanned row, newest first, outer limit applied.
    const whole = await s.listRunSummaries({ tenantId: T, scanCap: 5, limit: 2 });
    expect(whole.runs.map((r) => r.runId)).toEqual([`run-summ-5-${name}`, `run-summ-4-${name}`]);
    expect(whole.scanExhausted).toBe(false);
  });
});

describe('Storage parity: events monotonic sequence', () => {
  it.for(backendNames)('%s: appendEvent assigns +1 per call (impl-defined offset)', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'appendEvent assigns +1 per call (impl-defined offset)')) return ctx.skip();
    const s = S(name);
    const run = mkRun(`event-seq-${name}`);
    await s.insertRun(run);
    const e1 = await s.appendEvent({ runId: run.runId, type: 'run.started', payload: {}, timestamp: baseTime, eventId: 'e1' });
    const e2 = await s.appendEvent({ runId: run.runId, type: 'node.started', payload: { nodeId: 'n1' }, timestamp: baseTime, eventId: 'e2' });
    const e3 = await s.appendEvent({ runId: run.runId, type: 'run.completed', payload: {}, timestamp: baseTime, eventId: 'e3' });
    // Both backends: strict monotonicity per-runId, +1 per append.
    // Offset (0 vs 1) is impl-defined.
    expect(e2.sequence - e1.sequence).toBe(1);
    expect(e3.sequence - e2.sequence).toBe(1);
    expect(e1.sequence).toBeGreaterThanOrEqual(0);
  });

  it.for(backendNames)('%s: listEvents returns sequence-ordered events', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'listEvents returns sequence-ordered events')) return ctx.skip();
    const s = S(name);
    const run = mkRun(`event-list-${name}`);
    await s.insertRun(run);
    await s.appendEvent({ runId: run.runId, type: 'run.started', payload: {}, timestamp: baseTime, eventId: 'el1' });
    await s.appendEvent({ runId: run.runId, type: 'run.completed', payload: {}, timestamp: baseTime, eventId: 'el2' });
    const events = await s.listEvents(run.runId);
    expect(events.length).toBe(2);
    expect(events[0]?.type).toBe('run.started');
    expect(events[1]?.type).toBe('run.completed');
    expect(events[0]?.sequence ?? Number.MAX_SAFE_INTEGER).toBeLessThan(events[1]?.sequence ?? -1);
  });

  it.for(backendNames)('%s: findFirstEventByPayload finds the first matching event', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'findFirstEventByPayload finds the first matching event')) return ctx.skip();
    const s = S(name);
    const run = mkRun(`event-find-${name}`);
    await s.insertRun(run);
    await s.appendEvent({ runId: run.runId, type: 'artifact.created', payload: { artifactId: 'a-1', n: 1 }, timestamp: baseTime, eventId: 'ef1' });
    await s.appendEvent({ runId: run.runId, type: 'node.completed', payload: { artifactId: 'a-2' }, timestamp: baseTime, eventId: 'ef2' });
    await s.appendEvent({ runId: run.runId, type: 'artifact.created', payload: { artifactId: 'a-2', n: 3 }, timestamp: baseTime, eventId: 'ef3' });
    await s.appendEvent({ runId: run.runId, type: 'artifact.created', payload: { artifactId: 'a-2', n: 4 }, timestamp: baseTime, eventId: 'ef4' });
    // The first of the right TYPE, not the first mention of the value.
    expect((await s.findFirstEventByPayload(run.runId, 'artifact.created', 'artifactId', 'a-2'))?.payload).toEqual({ artifactId: 'a-2', n: 3 });
    await s.appendEvent({ runId: run.runId, nodeId: 'target', type: 'artifact.created', payload: { artifactId: 'a-2', n: 5 }, timestamp: baseTime, eventId: 'ef5' });
    await s.appendEvent({ runId: run.runId, nodeId: 'other', type: 'artifact.created', payload: { artifactId: 'a-2', n: 6 }, timestamp: baseTime, eventId: 'ef6' });
    expect((await s.findFirstEventByPayload(run.runId, 'artifact.created', 'artifactId', 'a-2', { newestFirst: true }))?.eventId).toBe('ef6');
    expect((await s.findFirstEventByPayload(run.runId, 'artifact.created', 'artifactId', 'a-2', { newestFirst: true, nodeId: 'target' }))?.eventId).toBe('ef5');
    expect((await s.findFirstEventByPayload(run.runId, 'artifact.created', 'artifactId', 'a-2', { nodeId: 'target' }))?.eventId).toBe('ef5');
    expect(await s.findFirstEventByPayload(run.runId, 'artifact.created', 'artifactId', 'nope')).toBeNull();
    expect(await s.findFirstEventByPayload('no-such-run', 'artifact.created', 'artifactId', 'a-1')).toBeNull();
    await expect(s.findFirstEventByPayload(run.runId, 'artifact.created', "x') OR 1=1 --", 'a-1')).rejects.toThrow(/invalid payload key/);
  });

  it.for(backendNames)('%s: getMaxSequence increases monotonically per append', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'getMaxSequence increases monotonically per append')) return ctx.skip();
    const s = S(name);
    const run = mkRun(`event-max-${name}`);
    await s.insertRun(run);
    const initialMax = await s.getMaxSequence(run.runId);
    await s.appendEvent({ runId: run.runId, type: 'run.started', payload: {}, timestamp: baseTime, eventId: 'em1' });
    const afterFirst = await s.getMaxSequence(run.runId);
    expect(afterFirst).toBeGreaterThan(initialMax);
    await s.appendEvent({ runId: run.runId, type: 'node.started', payload: {}, timestamp: baseTime, eventId: 'em2' });
    const afterSecond = await s.getMaxSequence(run.runId);
    expect(afterSecond - afterFirst).toBe(1);
  });
});

describe('Storage parity: interrupts', () => {
  it.each(backendNames)('%s: insertInterrupt → getInterruptByToken round-trips', async (name) => {
    const s = S(name);
    const run = mkRun(`int-${name}`);
    await s.insertRun(run);
    const int = mkInterrupt(run.runId, 'n1');
    await s.insertInterrupt(int);
    const got = await s.getInterruptByToken(int.token);
    expect(got).not.toBeNull();
    expect(got?.interruptId).toBe(int.interruptId);
    expect(got?.runId).toBe(run.runId);
    expect(got?.kind).toBe('approval');
  });

  it.each(backendNames)('%s: resolveInterrupt updates resolvedAt + resolvedValue', async (name) => {
    const s = S(name);
    const run = mkRun(`int-resolve-${name}`);
    await s.insertRun(run);
    const int = mkInterrupt(run.runId, 'n2');
    await s.insertInterrupt(int);
    await s.resolveInterrupt(int.interruptId, { decision: 'approve' }, baseTime);
    const got = await s.getInterrupt(int.interruptId);
    expect(got?.resolvedAt).toBe(baseTime);
    expect((got?.resolvedValue as Record<string, unknown> | undefined)?.decision).toBe('approve');
  });

  it.each(backendNames)('%s: listOpenInterrupts excludes resolved', async (name) => {
    const s = S(name);
    const run = mkRun(`int-open-${name}`);
    await s.insertRun(run);
    const i1 = mkInterrupt(run.runId, `open-1-${name}`);
    const i2 = mkInterrupt(run.runId, `open-2-${name}`);
    await s.insertInterrupt(i1);
    await s.insertInterrupt(i2);
    await s.resolveInterrupt(i1.interruptId, { ok: true }, baseTime);
    const open = await s.listOpenInterrupts(run.runId);
    const ids = open.map((i) => i.interruptId);
    // The run is this case's own, so the open set is exact.
    expect(ids).toEqual([i2.interruptId]);
  });
});

describe('Storage parity: idempotency claim', () => {
  it.for(backendNames)('%s: first call claims; second returns existing', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'first call claims; second returns existing')) return ctx.skip();
    const s = S(name);
    const key = `idem-${name}-${Math.random().toString(36).slice(2)}`;
    const first = await s.claimOnce(key, baseTime);
    expect(first.claimed).toBe(true);
    expect(first.existing).toBeNull();
    const second = await s.claimOnce(key, baseTime);
    expect(second.claimed).toBe(false);
    expect(second.existing?.key).toBe(key);
  });

  it.for(backendNames)('%s: putOnce upgrades the pending placeholder', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'putOnce upgrades the pending placeholder')) return ctx.skip();
    const s = S(name);
    const key = `idem-upgrade-${name}-${Math.random().toString(36).slice(2)}`;
    await s.claimOnce(key, baseTime);
    await s.putOnce({
      key,
      responseBody: '{"runId":"r-upgrade"}',
      responseStatus: 201,
      createdAt: baseTime,
    });
    const second = await s.claimOnce(key, baseTime);
    expect(second.existing?.responseBody).toBe('{"runId":"r-upgrade"}');
    expect(second.existing?.responseStatus).toBe(201);
  });
});

describe('Storage parity: chat-session title claim (ADR 1019 D2)', () => {
  it.each(backendNames)('%s: claims NULL→claimed without touching title/updated_at; refuses a mismatch', async (name) => {
    const s = S(name);
    const sessionId = `cs-claim-${name}-${Math.random().toString(36).slice(2)}`;
    const tenantId = `t-claim-${name}`;
    await s.createChatSession({ sessionId, tenantId, title: 'placeholder', createdAt: baseTime, updatedAt: baseTime, messageCount: 1 });
    expect(await s.claimChatSessionTitleSource(tenantId, sessionId, 'default', 'claimed')).toBe(true);
    const claimed = await s.getChatSession(tenantId, sessionId);
    expect(claimed?.title).toBe('placeholder');
    expect(claimed?.titleSource).toBe('claimed');
    expect(new Date(claimed!.updatedAt).getTime()).toBe(new Date(baseTime).getTime());
    expect(await s.claimChatSessionTitleSource(tenantId, sessionId, 'default', 'claimed')).toBe(false);
    expect(await s.casChatSessionTitle(tenantId, sessionId, { title: 'Auto', titleSource: 'auto', updatedAt: baseTime }, 'claimed')).toBe(true);
    const titled = await s.getChatSession(tenantId, sessionId);
    expect([titled?.title, titled?.titleSource]).toEqual(['Auto', 'auto']);
    // The CAS refuses a stale expectation too, and writes nothing.
    expect(await s.casChatSessionTitle(tenantId, sessionId, { title: 'Late', titleSource: 'auto', updatedAt: baseTime }, 'claimed')).toBe(false);
    expect((await s.getChatSession(tenantId, sessionId))?.title).toBe('Auto');
  });
});

describe('Storage parity: webhooks', () => {
  it.for(backendNames)('%s: insertWebhook → getWebhook round-trips', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'insertWebhook → getWebhook round-trips')) return ctx.skip();
    const s = S(name);
    const wh = mkWebhook(`${name}-1`);
    await s.insertWebhook(wh);
    const got = await s.getWebhook(wh.subscriptionId);
    expect(got?.url).toBe(wh.url);
    expect(got?.events).toEqual(wh.events);
  });

  it.for(backendNames)('%s: deleteWebhook removes the row', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'deleteWebhook removes the row')) return ctx.skip();
    const s = S(name);
    const wh = mkWebhook(`${name}-delete`);
    await s.insertWebhook(wh);
    await s.deleteWebhook(wh.subscriptionId);
    expect(await s.getWebhook(wh.subscriptionId)).toBeNull();
  });

  // WHD-16 — unregistering STOPS delivery. Pending rows of a deleted
  // subscription kept POSTing to the withdrawn URL and starved live
  // subscriptions (MEASURED in production: 1,600 failed attempts to one dead
  // receiver in 20 min, after its subscriptions were deleted).
  it.for(backendNames)('%s: deleteWebhook drops that subscription’s PENDING deliveries only', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'deleteWebhook drops pending deliveries')) return ctx.skip();
    const s = S(name);
    const gone = mkWebhook(`${name}-gone`);
    const kept = mkWebhook(`${name}-kept`);
    await s.insertWebhook(gone);
    await s.insertWebhook(kept);
    const t = 1_700_000_000_000;
    const row = (id: string, sub: string, status: 'pending' | 'delivered' | 'dead') => ({
      deliveryId: `${name}-dw-${id}`, subscriptionId: sub, url: 'https://x.test/hook', secret: 's', eventType: 'run.completed',
      payload: '{}', status, attempts: 1, maxAttempts: 5, nextAttemptAt: t, createdAt: t, updatedAt: t,
    });
    await s.enqueueWebhookDelivery(row('p1', gone.subscriptionId, 'pending'));
    await s.enqueueWebhookDelivery(row('p2', gone.subscriptionId, 'pending'));
    await s.enqueueWebhookDelivery(row('dead', gone.subscriptionId, 'dead'));
    await s.enqueueWebhookDelivery(row('other', kept.subscriptionId, 'pending'));

    await s.deleteWebhook(gone.subscriptionId);

    const claimed = await s.claimDueWebhookDeliveries(`w-${name}`, t + 1, 60_000, 50);
    // Scoped to THIS case's ids: the storage is file-shared, and the WHROT-3
    // case's still-pending `${name}-w3-live` row matched a bare `${name}-`
    // prefix whenever shuffle ran that case first (wave 61).
    const mine = claimed.filter((c) => c.deliveryId.startsWith(`${name}-dw-`)).map((c) => c.deliveryId);
    expect(mine, 'only the surviving subscription’s pending row is still deliverable').toEqual([`${name}-dw-other`]);
    // History survives: the dead row is not a pending delivery, so it stays.
    expect(await s.pruneWebhookDeliveries(t + 1)).toBeGreaterThanOrEqual(1);
  });

  // RFC 0201 §E.20 / ADR 0747 — rotation is ONE statement, so a second rotation
  // inside an overlap retires the OLDEST secret; and the opt-in list survives
  // the round trip (absent stays absent — §B.8).
  it.each(backendNames)('%s: rotateWebhookSecret shifts current → previous in one statement', async (name) => {
    const s = S(name);
    const plain = mkWebhook(`${name}-plain`);
    await s.insertWebhook(plain);
    expect((await s.getWebhook(plain.subscriptionId))?.signatureAlgorithms).toBeUndefined();
    const wh = { ...mkWebhook(`${name}-rot`), secret: 's1', signatureAlgorithms: ['v1', 'standard-webhooks-1'] };
    await s.insertWebhook(wh);
    expect(await s.rotateWebhookSecret(wh.subscriptionId, { secret: 's2', rotatedAt: 10, previousSecretExpiresAt: 70 })).toBe(true);
    expect(await s.rotateWebhookSecret(wh.subscriptionId, { secret: 's3', rotatedAt: 20, previousSecretExpiresAt: 80 })).toBe(true);
    const got = await s.getWebhook(wh.subscriptionId);
    expect(got?.signatureAlgorithms).toEqual(['v1', 'standard-webhooks-1']);
    expect([got?.secret, got?.previousSecret, got?.rotatedAt, got?.previousSecretExpiresAt]).toEqual(['s3', 's2', 20, 80]);
    expect(await s.rotateWebhookSecret(`${name}-missing`, { secret: 'x', rotatedAt: 1, previousSecretExpiresAt: 2 })).toBe(false);
  });

  // `/grade-data` 2026-09-26 WHROT-1 — a retired previous secret leaves the row
  // once its overlap ends; an in-overlap one (and the rotation history) stays.
  it.each(backendNames)('%s: retireExpiredWebhookSecrets clears only lapsed previous secrets', async (name) => {
    const s = S(name);
    const lapsed = { ...mkWebhook(`${name}-lapsed`), secret: 'a1', signatureAlgorithms: ['v1', 'standard-webhooks-1'] };
    const live = { ...mkWebhook(`${name}-live`), secret: 'b1', signatureAlgorithms: ['v1', 'standard-webhooks-1'] };
    await s.insertWebhook(lapsed);
    await s.insertWebhook(live);
    await s.rotateWebhookSecret(lapsed.subscriptionId, { secret: 'a2', rotatedAt: 10, previousSecretExpiresAt: 50 });
    await s.rotateWebhookSecret(live.subscriptionId, { secret: 'b2', rotatedAt: 10, previousSecretExpiresAt: 500 });
    expect(await s.retireExpiredWebhookSecrets(100)).toBeGreaterThanOrEqual(1);
    const a = await s.getWebhook(lapsed.subscriptionId);
    expect([a?.secret, a?.previousSecret, a?.rotatedAt, a?.previousSecretExpiresAt]).toEqual(['a2', undefined, 10, 50]);
    expect((await s.getWebhook(live.subscriptionId))?.previousSecret).toBe('b1');
  });

  // WHROT-2 — a delivered row keeps no copy of the secret it was enqueued with.
  it.each(backendNames)('%s: markWebhookDeliveryDelivered blanks the enqueue-time secret copy', async (name) => {
    const s = S(name);
    const t = 1_700_000_000_000;
    const deliveryId = `${name}-blank`;
    await s.enqueueWebhookDelivery({
      deliveryId, subscriptionId: `${name}-blank-sub`, url: 'https://x.test/hook', secret: 'sealed-copy', eventType: 'run.completed',
      payload: '{}', status: 'pending', attempts: 0, maxAttempts: 5, nextAttemptAt: t, createdAt: t, updatedAt: t,
    });
    await s.markWebhookDeliveryDelivered(deliveryId, t + 1);
    const got = (await s.listWebhookDeliveries({ limit: 500 })).find((d) => d.deliveryId === deliveryId);
    expect(got?.status).toBe('delivered');
    expect(got?.secret).toBe('');
    // A lapsed-lease worker's late failure must not re-arm the delivered row.
    await s.rescheduleWebhookDelivery(deliveryId, t + 2, t + 3, false, 'late failure');
    const after = (await s.listWebhookDeliveries({ limit: 500 })).find((d) => d.deliveryId === deliveryId);
    expect(after?.status).toBe('delivered');
  });

  // WHROT-3 — a row reaching `dead` drops its copy too (a manual retry signs from
  // the subscription), and the backfill reaches terminal rows written before
  // either transition blanked. `pending` rows keep theirs (pre-0747 rollback).
  it.each(backendNames)('%s: dead transition + backfill blank terminal secret copies, pending keeps its copy', async (name) => {
    const s = S(name);
    const t = 1_700_000_000_000;
    const row = (id: string, status: 'pending' | 'delivered' | 'dead') => ({
      deliveryId: `${name}-w3-${id}`, subscriptionId: `${name}-w3-sub`, url: 'https://x.test/hook', secret: 'sealed-copy', eventType: 'run.completed',
      payload: '{}', status, attempts: 0, maxAttempts: 5, nextAttemptAt: t, createdAt: t, updatedAt: t,
    });
    for (const [id, st] of [['dying', 'pending'], ['old-dead', 'dead'], ['old-done', 'delivered'], ['live', 'pending']] as const) {
      await s.enqueueWebhookDelivery(row(id, st));
    }
    await s.rescheduleWebhookDelivery(`${name}-w3-dying`, t + 1, t + 2, true, 'gave up');
    // The dead transition blanks on its own: read BEFORE the backfill, which would
    // otherwise blank the same row and hide a transition that kept the copy.
    const dying = (await s.listWebhookDeliveries({ limit: 500 })).find((d) => d.deliveryId === `${name}-w3-dying`);
    expect([dying?.status, dying?.secret], 'the dead transition itself drops the copy').toEqual(['dead', '']);
    let drained = 0;
    for (let n = await s.blankTerminalDeliverySecrets(1); n > 0; n = await s.blankTerminalDeliverySecrets(1)) drained += n;
    expect(drained).toBeGreaterThanOrEqual(2);
    const byId = new Map((await s.listWebhookDeliveries({ limit: 500 })).map((d) => [d.deliveryId, d]));
    expect(byId.get(`${name}-w3-dying`)?.status).toBe('dead');
    expect([`${name}-w3-dying`, `${name}-w3-old-dead`, `${name}-w3-old-done`].map((id) => byId.get(id)?.secret)).toEqual(['', '', '']);
    expect(byId.get(`${name}-w3-live`)?.secret).toBe('sealed-copy');
  });
});

describe('Storage parity: BYOK secrets', () => {
  it.each(backendNames)('%s: upsert → get → list → delete cycle', async (name) => {
    const s = S(name);
    const ref = `byok-${name}-${Math.random().toString(36).slice(2)}`;
    await s.upsertEncryptedSecret(ref, '{"encrypted":"opaque"}', baseTime);
    expect(await s.getEncryptedSecret(ref)).toBe('{"encrypted":"opaque"}');
    const refs = await s.listSecretRefs();
    expect(refs).toContain(ref);
    await s.deleteSecret(ref);
    expect(await s.getEncryptedSecret(ref)).toBeNull();
    expect(await s.listSecretRefs()).not.toContain(ref);
  });

  it.each(backendNames)('%s: tenant-scoped secrets isolate across tenants', async (name) => {
    const s = S(name);
    const ref = `tenant-byok-${name}-${Math.random().toString(36).slice(2)}`;
    await s.upsertTenantSecret(`iso-a-${name}`, ref, '{"v":"A"}', baseTime);
    await s.upsertTenantSecret(`iso-b-${name}`, ref, '{"v":"B"}', baseTime);
    expect(await s.getTenantSecret(`iso-a-${name}`, ref)).toBe('{"v":"A"}');
    expect(await s.getTenantSecret(`iso-b-${name}`, ref)).toBe('{"v":"B"}');
  });
});

describe('Storage parity: audit append', () => {
  // Title kept (a probe keys on it). The append is READ BACK through
  // `listAudit`'s exact `resource` pushdown: a write that silently drops the
  // row, or a field, now fails here instead of passing on "no throw".
  it.each(backendNames)('%s: appendAudit is write-only (no throw)', async (name) => {
    const resource = `run:r-audit-${name}`;
    await expect(
      S(name).appendAudit({
        timestamp: baseTime,
        principalId: 'pid-1',
        action: 'run.create',
        resource,
        outcome: 'success',
        payload: { workflowId: 'wf.audit' },
      }),
    ).resolves.toBeUndefined();
    const rows = await S(name).listAudit({ actionPrefix: 'run.create', resource });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      principalId: 'pid-1',
      action: 'run.create',
      resource,
      outcome: 'success',
      payload: { workflowId: 'wf.audit' },
    });
    expect(typeof rows[0]?.auditId).toBe('string');
  });
});

describe('Storage parity: tenant hard delete cascade', () => {
  it.for(backendNames)('%s: deleteAllTenantData cascades runs + events + interrupts + secrets', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'deleteAllTenantData cascades runs + events + interrupts + secrets')) return ctx.skip();
    const s = S(name);
    const T = `del-tenant-${name}-${Math.random().toString(36).slice(2)}`;
    const r1 = mkRun(`del-1-${name}`, { tenantId: T });
    const r2 = mkRun(`del-2-${name}`, { tenantId: T });
    await s.insertRun(r1);
    await s.insertRun(r2);
    await s.appendEvent({ runId: r1.runId, type: 'run.started', payload: {}, timestamp: baseTime, eventId: `del-ev-${name}-1` });
    await s.insertInterrupt(mkInterrupt(r1.runId, `del-n1-${name}`));
    await s.upsertTenantSecret(T, 'del-ref', '{"v":"x"}', baseTime);

    const counts = await s.deleteAllTenantData(T);
    // `T` is unique to this case, so the counts are exact.
    expect(counts.runs).toBe(2);
    expect(counts.events).toBe(1);
    expect(counts.interrupts).toBe(1);
    expect(counts.secrets).toBe(1);

    expect(await s.getRun(r1.runId)).toBeNull();
    expect(await s.getRun(r2.runId)).toBeNull();
    // The children are read back, not only counted.
    expect(await s.listEvents(r1.runId)).toEqual([]);
    expect(await s.getInterrupt(mkInterrupt(r1.runId, `del-n1-${name}`).interruptId)).toBeNull();
    expect(await s.getTenantSecret(T, 'del-ref')).toBeNull();
  });
});

describe('Storage parity: tenant reassign (anon → user migration)', () => {
  it.each(backendNames)('%s: reassignTenant moves runs without losing data', async (name) => {
    const s = S(name);
    const fromT = `anon-${name}-${Math.random().toString(36).slice(2)}`;
    const toT = `user-${name}-${Math.random().toString(36).slice(2)}`;
    await s.insertRun(mkRun(`reassign-1-${name}`, { tenantId: fromT }));
    await s.insertRun(mkRun(`reassign-2-${name}`, { tenantId: fromT }));
    const counts = await s.reassignTenant(fromT, toT);
    expect(counts.runs).toBe(2);
    expect((await s.listRuns({ tenantId: fromT })).length).toBe(0);
    expect((await s.listRuns({ tenantId: toT })).length).toBe(2);
  });

  // ADR 0003 Phase 4c: reassignTenant must move EVERY tenant-scoped column store
  // (not just runs+workflows), else an anon→user signup strands notifications +
  // push subscriptions in the dead anon tenant.
  it.each(backendNames)('%s: reassignTenant also moves notifications + push subscriptions', async (name) => {
    const s = S(name);
    const now = new Date().toISOString();
    const fromT = `anon-${name}-${Math.random().toString(36).slice(2)}`;
    const toT = `user-${name}-${Math.random().toString(36).slice(2)}`;

    await s.insertNotification({ notificationId: `n-${name}`, tenantId: fromT, type: 'system', priority: 'normal', status: 'unread', title: 't', message: 'm', createdAt: now });
    await s.insertPushSubscription({ subscriptionId: `ps-${name}`, tenantId: fromT, endpoint: `https://push.example/${name}`, p256dhKey: 'k', authKey: 'a', createdAt: now });

    const counts = await s.reassignTenant(fromT, toT);
    expect(counts.notifications).toBe(1);
    expect(counts.pushSubscriptions).toBe(1);

    // Source tenant fully drained; destination has them all.
    expect((await s.listNotifications({ tenantId: fromT })).length).toBe(0);
    expect((await s.listNotifications({ tenantId: toT })).length).toBe(1);
    expect((await s.listPushSubscriptions(fromT)).length).toBe(0);
    expect((await s.listPushSubscriptions(toT)).length).toBe(1);
  });

  // ADR 1114 (#5868) — retiring a finished step's requests, the same on both adapters:
  // one interrupt's row stamped and read, metadata merged; non-request, archived and
  // already-stamped rows untouched; a run end stamps the rest; a repeat is a no-op.
  it.for(backendNames)('%s: resolveRequestNotifications stamps only open request rows', async (name, ctx) => {
    if (trackedSkipPgMem(name, 'resolveRequestNotifications stamps only open request rows')) return ctx.skip();
    const s = S(name);
    const t = `rr-${name}-${Math.random().toString(36).slice(2)}`;
    const base = { tenantId: t, type: 'openwop-app.workflow.approval-needed', priority: 'high' as const, status: 'unread' as const, title: 't', message: 'm', createdAt: new Date().toISOString(), runId: 'run-1' };
    await s.insertNotification({ ...base, notificationId: `${t}-a`, interruptId: 'i1', metadata: { kind: 'approval' } });
    await s.insertNotification({ ...base, notificationId: `${t}-b`, interruptId: 'i2' });
    await s.insertNotification({ ...base, notificationId: `${t}-c`, type: 'workflow.failed' });
    await s.insertNotification({ ...base, notificationId: `${t}-d`, interruptId: 'i3', status: 'archived' });
    const at = '2026-11-13T01:00:00.000Z';

    expect(await s.resolveRequestNotifications({ tenantId: t, runId: 'run-1', interruptId: 'i1', resolution: { state: 'approved', at } })).toBe(1);
    const a = await s.getNotification(`${t}-a`);
    expect(a?.status).toBe('read');
    expect(a?.readAt).toBe(at);
    expect(a?.metadata).toEqual({ kind: 'approval', resolution: { state: 'approved', at } });
    expect((await s.getNotification(`${t}-b`))?.status).toBe('unread');

    expect(await s.resolveRequestNotifications({ tenantId: t, runId: 'run-1', resolution: { state: 'run-ended', at } })).toBe(1);
    expect((await s.getNotification(`${t}-b`))?.metadata).toEqual({ resolution: { state: 'run-ended', at } });
    expect((await s.getNotification(`${t}-a`))?.metadata?.resolution).toEqual({ state: 'approved', at });
    expect((await s.getNotification(`${t}-c`))?.metadata?.resolution).toBeUndefined();
    expect((await s.getNotification(`${t}-d`))?.metadata?.resolution).toBeUndefined();
    // Status moves only on the stamped rows.
    expect(await Promise.all(['a', 'b', 'c', 'd'].map(async (x) => (await s.getNotification(`${t}-${x}`))?.status))).toEqual(['read', 'read', 'unread', 'archived']);
    expect(await s.resolveRequestNotifications({ tenantId: t, runId: 'run-1', resolution: { state: 'run-ended', at } })).toBe(0);
  });

  // ADR 0003 Phase 4c: reassignTenant must ALSO re-key host-ext content rows
  // (CRM/kanban/KB… in host_ext_kv) by their JSON tenantId/orgId — but MUST NOT
  // touch the access-control scaffolding (personal-workspace org + deterministic
  // owner member) whose ROW KEY encodes the tenant (the destination re-seeds it).
  it.each(backendNames)('%s: reassignTenant re-keys host-ext content (tenantId+orgId) but skips access scaffolding', async (name) => {
    const s = S(name);
    const fromT = `anon-${name}-${Math.random().toString(36).slice(2)}`;
    const toT = `user-${name}-${Math.random().toString(36).slice(2)}`;

    // Content: a kanban board scoped to the personal workspace (orgId == tenant).
    await s.kvSet(`hostext:kanban:board:b-${name}`, JSON.stringify({ boardId: `b-${name}`, tenantId: fromT, orgId: fromT, title: 'My board' }));
    // Content with NO orgId (only tenantId) — must still move.
    await s.kvSet(`hostext:roster:r-${name}`, JSON.stringify({ rosterId: `r-${name}`, tenantId: fromT, name: 'Agent' }));
    // Content scoped to a DIFFERENT org (a shared workspace) — orgId must be left alone.
    await s.kvSet(`hostext:kanban:board:shared-${name}`, JSON.stringify({ boardId: `shared-${name}`, tenantId: fromT, orgId: `ws-other-${name}`, title: 'Shared' }));
    // Access-control scaffolding — EXCLUDED (key encodes the tenant).
    await s.kvSet(`hostext:access-orgs:${fromT}`, JSON.stringify({ orgId: fromT, tenantId: fromT, name: 'Personal workspace' }));
    await s.kvSet(`hostext:access-members:mbr-${name}`, JSON.stringify({ memberId: `mbr-${name}`, tenantId: fromT, orgId: fromT, subject: `session:${name}`, roles: ['owner'] }));

    const counts = await s.reassignTenant(fromT, toT);
    expect(counts.hostExt).toBe(3); // board + roster + shared-board (all carry tenantId === from)

    const board = JSON.parse((await s.kvGet(`hostext:kanban:board:b-${name}`))!) as { tenantId: string; orgId: string };
    expect(board.tenantId).toBe(toT);
    expect(board.orgId).toBe(toT); // orgId == tenant → re-keyed

    const roster = JSON.parse((await s.kvGet(`hostext:roster:r-${name}`))!) as { tenantId: string };
    expect(roster.tenantId).toBe(toT);

    const shared = JSON.parse((await s.kvGet(`hostext:kanban:board:shared-${name}`))!) as { tenantId: string; orgId: string };
    expect(shared.tenantId).toBe(toT); // tenant moves
    expect(shared.orgId).toBe(`ws-other-${name}`); // foreign org left untouched

    // Scaffolding untouched — the destination re-seeds its own canonical workspace.
    const org = JSON.parse((await s.kvGet(`hostext:access-orgs:${fromT}`))!) as { tenantId: string };
    expect(org.tenantId).toBe(fromT);
    const member = JSON.parse((await s.kvGet(`hostext:access-members:mbr-${name}`))!) as { tenantId: string };
    expect(member.tenantId).toBe(fromT);
  });

  // ADR 0003 Phase 4c: introspection genuinely broadened coverage — a chat_session
  // (a table the OLD explicit reassign did NOT touch) now migrates, proving the
  // schema-introspected table set closed the silent-strand gap.
  it.each(backendNames)('%s: reassignTenant covers tables beyond the old hardcoded set (chat_sessions)', async (name) => {
    const s = S(name);
    const now = new Date().toISOString();
    const fromT = `anon-chat-${name}-${Math.random().toString(36).slice(2)}`;
    const toT = `user-chat-${name}-${Math.random().toString(36).slice(2)}`;
    await s.createChatSession({ sessionId: `cs-${name}`, tenantId: fromT, title: 'Anon chat', createdAt: now, updatedAt: now, messageCount: 0 });

    const counts = await s.reassignTenant(fromT, toT);
    expect(counts.tables.chat_sessions).toBe(1);
    expect((await s.listChatSessions(fromT)).length).toBe(0);
    expect((await s.listChatSessions(toT)).length).toBe(1);
  });

  // ADR 0003 Phase 4c: the whole re-key is ONE transaction → idempotent. A second
  // run finds nothing under the source and is a clean no-op (signup/bind retries).
  it.each(backendNames)('%s: reassignTenant is idempotent on re-run', async (name) => {
    const s = S(name);
    const fromT = `anon-idem-${name}-${Math.random().toString(36).slice(2)}`;
    const toT = `user-idem-${name}-${Math.random().toString(36).slice(2)}`;
    await s.insertRun(mkRun(`idem-${name}`, { tenantId: fromT }));
    await s.kvSet(`hostext:kanban:board:idem-${name}`, JSON.stringify({ boardId: `idem-${name}`, tenantId: fromT }));

    const first = await s.reassignTenant(fromT, toT);
    expect(first.runs).toBe(1);
    expect(first.hostExt).toBe(1);

    const second = await s.reassignTenant(fromT, toT);
    expect(second.runs).toBe(0);
    expect(second.hostExt).toBe(0);
    // Destination still has exactly the migrated data (not duplicated).
    expect((await s.listRuns({ tenantId: toT })).length).toBe(1);
  });
});

describe('Storage parity: PG_MEM_INCOMPAT skip-set integrity guard', () => {
  // Guard against silent breakage in BOTH directions, read from this file's
  // own source so it holds in any case order (the old guard relied on running
  // LAST and went red under `--sequence.shuffle`, wave 61):
  //   - a key that no literal `trackedSkipPgMem` call names is orphaned (a
  //     renamed case whose postgres half stopped being skipped);
  //   - a call whose key is NOT in the set is dead: it reads as a skip and
  //     skips nothing (four such calls existed until wave 61).
  it('every PG_MEM_INCOMPAT key matches at least one collected test', () => {
    const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const called = new Set([...src.matchAll(/trackedSkipPgMem\(name, '([^']+)'\)/g)].map((m) => m[1]));
    expect(called.size).toBeGreaterThan(0);
    const orphaned = [...PG_MEM_INCOMPAT].filter((key) => !called.has(key));
    expect(
      orphaned,
      `PG_MEM_INCOMPAT keys with no matching test (likely renamed): ${orphaned.join(', ')}`,
    ).toEqual([]);
    const dead = [...called].filter((key) => !PG_MEM_INCOMPAT.has(key));
    expect(dead, `trackedSkipPgMem keys not in PG_MEM_INCOMPAT (the call skips nothing): ${dead.join(', ')}`).toEqual([]);
  });
});


  // Grade-pass DEL-1 — deleteRun (the API delete + workforce teardown path)
  // must cascade exactly like retention: envelope correlations, the agent
  // activity row, and the run's ARTIFACT kv rows all retire with the run;
  // another run's artifacts survive.
  it.each(backendNames)('%s: deleteRun retires artifact kv rows with the run', async (name) => {
    const s = S(name);
    const doomed = mkRun(`del-doomed-${name}`, { status: 'completed' });
    const kept = mkRun(`del-kept-${name}`);
    await s.insertRun(doomed);
    await s.insertRun(kept);
    await s.kvSet(`hostext:runartifact:${doomed.runId}:node-a`, '{"a":1}');
    await s.kvSet(`hostext:runartifact:${kept.runId}:node-a`, '{"keep":true}');
    expect(await s.deleteRun(doomed.runId)).toBe(true);
    expect(await s.getRun(doomed.runId)).toBeNull();
    expect(await s.kvGet(`hostext:runartifact:${doomed.runId}:node-a`)).toBeNull();
    expect(await s.kvGet(`hostext:runartifact:${kept.runId}:node-a`)).not.toBeNull();
  });

// ── ADR 1200 SEC-7: the method-complete contract suite ───────────────────────
//
// The port-organised cases live in `test/support/storageContractCases.ts` so the
// SEC-6 real-Postgres lane runs the SAME list (`storage-contract-postgres-live`).
// Here they run on SQLite and on pg-mem.

/** Contract cases pg-mem cannot run; each one's pg-mem half reports SKIPPED. The
 *  real-Postgres leg runs every one of them. Keys are case titles. */
const CONTRACT_PG_MEM_INCOMPAT: ReadonlyMap<string, string> = new Map([
  ['routing rules: a rule with neither a workflow nor an agent is refused, on insert and on update (MSG-2)', 'pg-mem cannot parse `ADD CONSTRAINT … NOT VALID`, so mig 66 skips it there; SQLite and the real-Postgres lane run it'],
  ['kvListByIndex: one tenant\'s matching rows in key order, keyset paged, versions reported; a row with no JSONB copy is not missed', 'pg-mem cannot build the declared index (no CREATE INDEX CONCURRENTLY, ADR 1220 D3); SQLite and real Postgres run it'],
  ['declared host_ext_kv indexes: build, list valid, build again is a no-op, drop; a foreign name is refused', 'pg-mem has no pg_index catalog and no CREATE INDEX CONCURRENTLY (ADR 1220 D3: the reconciler reports unsupported there); SQLite and real Postgres run it'],
  ['cleanRunChildOrphans never counts or deletes a live run\'s rows, with or without holds (ADR 1222 P7c)', 'pg-mem silently matches nothing for `= ANY($1)` and cannot parse `count(*) FILTER`; SQLite and real Postgres run it'],
  ['media bytes: put, whole read, ranged read, replace and delete, each under its own tenant', 'pg-mem does not round-trip a bytea parameter byte for byte; the real-Postgres lane runs it (ADR 1219 P4)'],
  ['retention candidates by cap: archived then read past the overflow, never unread (ADR 0566)', 'pg-mem cannot parse `IS NOT DISTINCT FROM` (the NULL-recipient group join); the real-Postgres lane runs it'],
  ['managed usage: sum over alsoLike buckets, bucket listing, erasure with alsoLike', 'pg-mem cannot parse `LIKE … ESCAPE` (the literal-prefix match)'],
  ['managed usage: an escaped LIKE wildcard in alsoLike matches only literally', 'pg-mem cannot parse `LIKE … ESCAPE` (the literal-prefix match)'],
  ['getRunsByIds returns the found runs only; empty in, empty out', 'pg-mem silently matches nothing for `= ANY($1)`'],
  ['mergeRunMetadata merges top-level keys, null deletes, ifAbsentKey refuses an overwrite', 'pg-mem has no jsonb `?` operator'],
  ['countActiveRunsByNode counts non-terminal runs per revision, node and read projection, per tenant', 'pg-mem has no jsonb `?` operator or jsonb_object_agg over unnest (ADR 1254; the real-Postgres lane runs it)'],
  ['listTenantActivity: run-anchored, scheduler runs are not human activity', 'pg-mem has no `timestamptz AT TIME ZONE text`'],
  ['removal stamps: past-removal feed, live dependents, clearRunRemoval', 'pg-mem silently matches nothing for `= ANY($1)` / the removal_at range read'],
  ['countAdmissionHolding counts admitted pending/running runs only', 'pg-mem has no hashtext() (the per-key advisory lock)'],
  ['claimOrphanedRuns claims stale unleased pending/running runs and leases them', 'pg-mem rejects `FOR UPDATE SKIP LOCKED`'],
  ['dispatch outbox: dead rows list, stats count them, redrive is a one-shot CAS', 'pg-mem miscounts the FILTER aggregate in dispatchOutboxStats'],
  ['appendEventsBatch continues the sequence; runLogClosedBy reports the closer', 'pg-mem has no hashtext() (the per-key advisory lock)'],
  ['HTTP ledger: claim → in-flight → complete → replay; mismatch; release; tenant-keyed', 'pg-mem has no hashtext() (the per-key advisory lock)'],
  ['HTTP ledger prune and fire-once prune remove only rows older than the cutoff', 'pg-mem has no hashtext() (the per-key advisory lock)'],
  ['invocation log: put → get by attempt, latest, cache key, run effects', 'pg-mem does not see the migrated unique index the ON CONFLICT names'],
  ['run effects: one keyed row per native call, the locator excluded', 'pg-mem does not see the migrated unique index the ON CONFLICT names'],
  ['invocation claim: one winner, takeover only when stale and unresolved, release', 'pg-mem `INSERT … ON CONFLICT DO UPDATE … WHERE` admits a held claim'],
  ['messaging upserts: an id of another tenant is not saved over, and the owner still can', 'pg-mem ignores the `WHERE` of `INSERT … ON CONFLICT DO UPDATE … WHERE`; SQLite and real Postgres run it'],
  ['workspace files: CAS put, owner-scoped get/list/delete', 'pg-mem cannot parse `LIKE … ESCAPE` (the literal-prefix match)'],
  ['chat messages: append, page, count, get, edit, search, tenant-scoped delete', 'pg-mem has no hashtext() (the per-key advisory lock)'],
  ['chat DSAR: list by author, redact to tombstones, other authors and tenants kept', 'pg-mem has no hashtext() (the per-key advisory lock)'],
  ['request rows: unstamped listing and the host-wide stamp by kind', 'pg-mem joins `jsonb || jsonb` as text (invalid input syntax for type json)'],
  ['kvList / kvListPage / kvCount: prefix-bounded, byte-ordered, cursor resumes exactly', 'pg-mem cannot parse `LIKE … ESCAPE` (the literal-prefix match)'],
  ['kvListContaining / kvScanContaining: literal needle, limit, scan cap, tenant + exclude', 'pg-mem cannot parse `LIKE … ESCAPE` (the literal-prefix match)'],
  ['kvCompareAndSwap / kvCompareAndDelete: text and version guards', 'pg-mem `INSERT … ON CONFLICT DO NOTHING` inserts over an existing key'],
  ['kvFenced: a matching fence inserts if absent, once', 'pg-mem `INSERT … ON CONFLICT DO NOTHING` inserts over an existing key (same as the unfenced CAS case)'],
  ['kvCountOlderThan counts by last write time under the prefix', 'pg-mem cannot parse `LIKE … ESCAPE` (the literal-prefix match)'],
  ['kvExpiredPage / kvCountExpired: one selection, holds excluded, untenanted kept, keyset by (expires_at, key)', 'pg-mem returns no rows for `ns = $1 AND expires_at < $2 AND <the hold term>`, though each term alone matches, and with no held tenant too (measured 2026-12-22); SQLite and real Postgres run it'],
  ['kvNamespaceStats groups by the longest registered prefix', 'pg-mem cannot parse the grouped `unnest(ARRAY[…])` statement'],
  ['stamp backfill: unstamped page, stamp batch, count drops to zero', 'pg-mem cannot parse the keyset page (`ORDER BY k USING ~<~`)'],
  ['JSON copy verification sweep (Postgres only): pages rows that have a copy, keeps a true copy, writes nothing', 'pg-mem cannot parse the `~>~` keyset page with `IS DISTINCT FROM` on jsonb; SQLite asserts the method is absent and the real-Postgres lane runs it'],
  ['JSON copy backfill (Postgres only): list, count over cap, fill, count', 'pg-mem cannot parse the size-capped page (`null::bigint` CASE)'],
  ['listHostExtTenantActivity anchors tenants on a JSON tenantId', 'pg-mem has no `timestamptz AT TIME ZONE text`'],
  ['relay outbound queue: oldest first, ack, delete, prune honours legal hold', 'pg-mem silently matches nothing for `= ANY($2)` (the ack)'],
  ['user agents: insert, tenant-scoped get/list, CAS update, delete', 'pg-mem cannot parse the null-safe CAS `IS NOT DISTINCT FROM` update'],
  ['agent run activity: attributed runs by roster, orphans removed', 'pg-mem cannot resolve the correlated `a.run_id` in the join'],
  ['withMigrationLock runs the callback and returns its value, serially', 'pg-mem has no advisory locks, so the lock cannot serialize'],
  ['ADR 1165 backfills drain to a null cursor and leave no derivable tenant missing', 'pg-mem has no jsonb_typeof()'],
  ['surfaceRowStats aggregates hostsurf rows per family without naming tenants', 'pg-mem cannot parse `count(*) FILTER (WHERE …)`'],
  ['append dedupes, pending → exported → pruned, tenant presence, tenant delete', 'pg-mem `INSERT … ON CONFLICT DO NOTHING` inserts the duplicate dedupe key'],
  ['outbox claim → complete: due rows only, leased rows hidden, complete is idempotent', 'pg-mem rejects `FOR UPDATE SKIP LOCKED`'],
  ['findFirstEventByPayload: first of the type, newest-first, node filter, key grammar', 'pg-mem has no hashtext() (the per-key advisory lock)'],
  ['fire-once: claim inserts once, putOnce upgrades the placeholder', 'pg-mem `INSERT … ON CONFLICT DO NOTHING RETURNING` reports a second insert'],
  ['list by tenant, recipient and status; request rows stamped per interrupt', 'pg-mem joins `jsonb || jsonb` as text (invalid input syntax for type json)'],
  ['delivery queue: claim leases, reschedule, dead blanks the secret, backfill, prune keeps pending', 'pg-mem rejects `FOR UPDATE SKIP LOCKED`'],
  ['listAudit reads back by resource, action prefix and tenant', 'pg-mem has no jsonb_typeof()'],
  ['deleteAllTenantData removes the tenant across tables, other tenants untouched', 'pg-mem has no hashtext() (the per-key advisory lock)'],
  ['pruneTerminalRuns retires old terminal runs with their children; holds and live runs stay', 'pg-mem silently matches nothing for `DELETE … WHERE x = ANY($1)`'],
  ['walkRunChildRuns walks distinct run ids in order from a cursor, each with whether its run exists (ADR 1222 D2)', 'pg-mem has no WITH RECURSIVE (the loose index scan); real Postgres runs it in adr1222-run-child-fk-postgres-live'],
  ['publish reaches a subscriber of the channel only; unsubscribe stops it', 'pg-mem has no LISTEN/NOTIFY'],
]);

registerStorageContractCases({ label: 'sqlite', kind: 'sqlite', storage: () => S('sqlite') });
registerStorageContractCases({
  label: 'postgres (pg-mem)', kind: 'postgres', storage: () => S('postgres'),
  skipCase: (title) => CONTRACT_PG_MEM_INCOMPAT.has(title),
});

/**
 * The SHRINK-ONLY list of `Storage` methods the contract suite does not yet
 * exercise, each with its reason. A method leaves this list when a case calls
 * it; the ratchet below fails while a listed method is already called, so the
 * list cannot keep an entry the suite has outgrown. A new `Storage` method must
 * be covered by a case or added here with a reason (SEC-5 maps it to a port).
 *
 * A reason starting `divergence:` records a SQLite/Postgres behaviour
 * difference the suite found but does not repair itself.
 */
const TYPED_TABLES_COVERED =
  'ADR 1203 tables port: needs the test-only typed_test_event DDL, which the shared contract backends do not create; covered method-complete by typedTableContract (test/helpers/adr1203TypedTableFixture.ts) on SQLite and pg-mem (adr1203-typed-tables.test.ts) and real Postgres (adr1203-typed-tables-postgres-live.test.ts)';

const STORAGE_CONTRACT_NOT_YET_COVERED: Readonly<Partial<Record<StoragePortMethod, string>>> = {
  close: 'the backends are shared by every case; each registering file closes its storage in afterAll',
  // SP-1 (grade fix) — the seven typed-table methods share one reason.
  tableGet: TYPED_TABLES_COVERED,
  tableInsert: TYPED_TABLES_COVERED,
  tablePut: TYPED_TABLES_COVERED,
  tableDelete: TYPED_TABLES_COVERED,
  tableQuery: TYPED_TABLES_COVERED,
  tableCount: TYPED_TABLES_COVERED,
  tablePurgeBefore: TYPED_TABLES_COVERED,
  // ADR 1220 P8c: Postgres only (SQLite has no partial no-copy index to build).
  ensureHostExtNoCopyIndex: 'Postgres-only optional method; storage-contract-postgres-live "ADR 1220 P8c" builds it on real Postgres and checks the no-copy leg plans on it',
};

/** Methods called on the storage under test (`s.<m>(` / `s.<m>!(`) in the
 *  contract module, read from its source (AST, so a comment or a string cannot
 *  count). Only the contract module counts: its cases are the ones the SEC-6
 *  real-Postgres leg runs too. The older cases above, in this file, run on
 *  SQLite and pg-mem only (real Postgres in the testcontainers twin). */
function contractCalledMethods(): Set<string> {
  const files = [join(process.cwd(), 'test/support/storageContractCases.ts')];
  const called = new Set<string>();
  for (const file of files) {
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        let callee: ts.Expression = node.expression;
        if (ts.isNonNullExpression(callee)) callee = callee.expression;
        if (ts.isPropertyAccessExpression(callee)) {
          const recv = callee.expression;
          const isS = ts.isIdentifier(recv) && recv.text === 's';
          if (isS) called.add(callee.name.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return called;
}

describe('Storage contract coverage ratchet (ADR 1200 SEC-7)', () => {
  const all = Object.values(STORAGE_PORT_METHODS).flat() as string[];
  const called = contractCalledMethods();
  const allow = STORAGE_CONTRACT_NOT_YET_COVERED as Record<string, string>;

  it('reads the port map and finds calls', () => {
    // Floors, so a parse that finds nothing cannot pass the checks below.
    expect(all.length).toBeGreaterThan(200);
    expect(called.size).toBeGreaterThan(50);
  });

  it('every Storage method is exercised by the suite or allowlisted with a reason', () => {
    const neither = all.filter((m) => !called.has(m) && !(m in allow));
    expect(neither, `cover these in test/support/storageContractCases.ts, or allowlist them with a reason: ${neither.join(', ')}`).toEqual([]);
    const noReason = Object.entries(allow).filter(([, why]) => why.trim().length < 10).map(([m]) => m);
    expect(noReason).toEqual([]);
  });

  it('the not-yet-covered list only shrinks: no listed method is already exercised', () => {
    const stale = Object.keys(allow).filter((m) => called.has(m));
    expect(stale, `remove these from STORAGE_CONTRACT_NOT_YET_COVERED, the suite covers them: ${stale.join(', ')}`).toEqual([]);
    const unknown = Object.keys(allow).filter((m) => !all.includes(m));
    expect(unknown).toEqual([]);
  });

  it('every CONTRACT_PG_MEM_INCOMPAT key names a registered contract case, with a reason', () => {
    expect(STORAGE_CONTRACT_CASE_TITLES.size).toBeGreaterThan(20);
    const orphaned = [...CONTRACT_PG_MEM_INCOMPAT.keys()].filter((k) => !STORAGE_CONTRACT_CASE_TITLES.has(k));
    expect(orphaned).toEqual([]);
    expect([...CONTRACT_PG_MEM_INCOMPAT.values()].filter((why) => why.length < 10)).toEqual([]);
  });
});
