/**
 * ADR 1186 (WS14 ANA-1 / ANA-2) — the analytics event outbox, on BOTH adapters.
 *
 * SQLite always runs. Postgres runs against `OPENWOP_PG_TEST_DSN` (a fresh
 * database is created beside it and dropped afterwards), else skips, as the
 * other `*-postgres-live` files do. Both go through `openStorage`, so the real
 * migrations and the event-era wrapper are on the path.
 *
 * Red when: the migration stops creating the table or its indexes (0); the flag
 * stops gating the write (1); a run event's outbox row stops landing with the
 * event, or carries the payload, or takes its tenant from anywhere but the run
 * (2, 3); a failure after the outbox insert stops rolling back BOTH writes (4,
 * 5); a retry with the same dedupe key adds a row (6); a bad row is written
 * instead of refused (7); tenant teardown stops reaching the table (8); a
 * stream delta or other non-lifecycle event writes a row (9); an append marked
 * `analytics: 'skip'` (single or batch, 10b) or a replay fork's event writes a
 * row (10); the pending
 * cap stops bounding the table (11); an outbox insert failure fails the event
 * instead of dropping only its row (12, 13).
 *
 * The route-level fork witness is `adr1186-analytics-outbox-fork.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { __refreshAnalyticsOutboxBudgetsForTests, __setAnalyticsOutboxFaultForTests, analyticsOutboxDropStats, AnalyticsOutboxRowError, type AnalyticsOutboxRow } from '../src/storage/analyticsOutbox.js';

interface OutboxRow {
  tenant_id: string; subject_ref: string; event_type: string; source: string;
  properties: Record<string, unknown>; dedupe_key: string; exported_at: unknown;
}

/** One backend under test: its storage plus a raw read of the table. */
interface Harness {
  storage: Storage;
  outbox(where?: { subjectRef?: string; tenantId?: string }): Promise<OutboxRow[]>;
  eventCount(runId: string): Promise<number>;
  indexes(): Promise<string[]>;
  close(): Promise<void>;
}

const T0 = '2026-11-28T12:00:00.000Z';
let n = 0;
const eid = (): string => `ev-1186-${process.pid}-${Date.now().toString(36)}-${++n}`;
const mkRun = (runId: string, tenantId: string): RunRecord => ({
  runId, workflowId: `wf.${runId}`, tenantId, status: 'pending', inputs: {}, metadata: {}, configurable: {}, createdAt: T0, updatedAt: T0,
});

async function sqliteHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'adr1186-'));
  const file = join(dir, 'db.sqlite');
  const storage = await openStorage(`sqlite://${file}`);
  const raw = new Database(file, { readonly: true });
  return {
    storage,
    async outbox(where = {}) {
      const rows = raw.prepare(
        `SELECT * FROM analytics_event_outbox WHERE (@s IS NULL OR subject_ref = @s) AND (@t IS NULL OR tenant_id = @t) ORDER BY occurred_at, dedupe_key`,
      ).all({ s: where.subjectRef ?? null, t: where.tenantId ?? null }) as Array<OutboxRow & { properties: string }>;
      return rows.map((r) => ({ ...r, properties: JSON.parse(r.properties) as Record<string, unknown> }));
    },
    async eventCount(runId) {
      return (raw.prepare(`SELECT COUNT(*) AS c FROM events WHERE run_id = ?`).get(runId) as { c: number }).c;
    },
    async indexes() {
      return (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'analytics_event_outbox'`).all() as Array<{ name: string }>).map((r) => r.name);
    },
    async close() {
      raw.close();
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const envDsn = process.env.OPENWOP_PG_TEST_DSN;
async function postgresHarness(): Promise<Harness> {
  const dbName = `adr1186_${Date.now().toString(36)}`;
  const dsnFor = (name: string): string => { const u = new URL(envDsn!); u.pathname = `/${name}`; return u.toString(); };
  const admin = new Client({ connectionString: envDsn });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const storage = await openStorage(dsnFor(dbName));
  const raw = new Client({ connectionString: dsnFor(dbName) });
  await raw.connect();
  return {
    storage,
    async outbox(where = {}) {
      return (await raw.query<OutboxRow>(
        `SELECT * FROM analytics_event_outbox WHERE ($1::text IS NULL OR subject_ref = $1) AND ($2::text IS NULL OR tenant_id = $2) ORDER BY occurred_at, dedupe_key`,
        [where.subjectRef ?? null, where.tenantId ?? null],
      )).rows;
    },
    async eventCount(runId) {
      return Number((await raw.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM events WHERE run_id = $1`, [runId])).rows[0]?.c ?? 0);
    },
    async indexes() {
      return (await raw.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename = 'analytics_event_outbox'`)).rows.map((r) => r.indexname);
    },
    async close() {
      await raw.end().catch(() => { /* already closed */ });
      await storage.close().catch(() => { /* already closed */ });
      const a = new Client({ connectionString: envDsn });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}

const BACKENDS: Array<[string, () => Promise<Harness>, boolean]> = [
  ['sqlite', sqliteHarness, false],
  ['postgres (live)', postgresHarness, !envDsn],
];

describe.each(BACKENDS)('ADR 1186 — analytics event outbox (%s)', (_name, open, skip) => {
  let h: Harness;
  const prevFlag = process.env.OPENWOP_ANALYTICS_OUTBOX;
  const prevCap = process.env.OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING;

  beforeAll(async () => { if (!skip) h = await open(); }, 120_000);
  afterAll(async () => {
    if (prevFlag === undefined) delete process.env.OPENWOP_ANALYTICS_OUTBOX;
    else process.env.OPENWOP_ANALYTICS_OUTBOX = prevFlag;
    if (prevCap === undefined) delete process.env.OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING;
    else process.env.OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING = prevCap;
    if (!skip) await h?.close();
  });
  afterEach(() => {
    __setAnalyticsOutboxFaultForTests(null);
    delete process.env.OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING;
    __refreshAnalyticsOutboxBudgetsForTests();
  });

  const on = (): void => { process.env.OPENWOP_ANALYTICS_OUTBOX = 'on'; };
  const off = (): void => { delete process.env.OPENWOP_ANALYTICS_OUTBOX; };

  it.skipIf(skip)('0. the migration creates the table and both indexes', async () => {
    expect(await h.outbox()).toEqual([]);
    const idx = await h.indexes();
    expect(idx).toContain('idx_analytics_outbox_unexported');
    expect(idx).toContain('idx_analytics_outbox_tenant');
  });

  it.skipIf(skip)('1. flag off: run events write no outbox rows (single and batch)', async () => {
    off();
    await h.storage.insertRun(mkRun('off-run', 't-off'));
    await h.storage.appendEvent({ eventId: eid(), runId: 'off-run', type: 'run.started', payload: {}, timestamp: T0 });
    await h.storage.appendEventsBatch([{ eventId: eid(), runId: 'off-run', type: 'node.failed', nodeId: 'a', payload: {}, timestamp: T0 }]);
    expect(await h.eventCount('off-run')).toBe(2);
    process.env.OPENWOP_ANALYTICS_OUTBOX = 'true'; // only exactly `on` enables it
    await h.storage.appendEvent({ eventId: eid(), runId: 'off-run', type: 'node.completed', nodeId: 'a', payload: {}, timestamp: T0 });
    expect(await h.outbox({ subjectRef: 'run:off-run' })).toEqual([]);
  });

  it.skipIf(skip)('2. flag on: each appended event writes one outbox row with the run\'s tenant and no payload', async () => {
    on();
    await h.storage.insertRun(mkRun('on-run', 't-on'));
    const e1 = eid();
    await h.storage.appendEvent({ eventId: e1, runId: 'on-run', type: 'run.started', payload: { secret: 'user prompt' }, timestamp: T0 });
    const rows = await h.outbox({ subjectRef: 'run:on-run' });
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(r.tenant_id).toBe('t-on');
    expect(r.source).toBe('run-events');
    expect(r.dedupe_key).toBe(`run-events:${e1}`);
    expect(r.exported_at).toBeNull();
    expect(r.properties).toEqual({ runId: 'on-run', sequence: 0, eventId: e1 });
    expect(JSON.stringify(r)).not.toContain('user prompt');
  });

  it.skipIf(skip)('3. flag on: a batch across two runs gives each outbox row ITS run\'s tenant', async () => {
    on();
    await h.storage.insertRun(mkRun('mix-1', 't-m1'));
    await h.storage.insertRun(mkRun('mix-2', 't-m2'));
    await h.storage.appendEventsBatch([
      { eventId: eid(), runId: 'mix-2', type: 'node.failed', nodeId: 'x', payload: {}, timestamp: T0 },
      { eventId: eid(), runId: 'mix-1', type: 'node.completed', nodeId: 'y', payload: {}, timestamp: T0 },
      { eventId: eid(), runId: 'mix-2', type: 'node.completed', nodeId: 'x', payload: {}, timestamp: T0 },
    ]);
    const m1 = await h.outbox({ subjectRef: 'run:mix-1' });
    const m2 = await h.outbox({ subjectRef: 'run:mix-2' });
    expect(m1.map((r) => r.tenant_id)).toEqual(['t-m1']);
    expect(m2.map((r) => r.tenant_id)).toEqual(['t-m2', 't-m2']);
    expect(m2.map((r) => r.properties.sequence).sort()).toEqual([0, 1]);
    expect(m1[0]!.properties.nodeId).toBe('y');
  });

  it.skipIf(skip)('4. a failure after the outbox insert rolls back the event AND its outbox row (appendEvent)', async () => {
    on();
    await h.storage.insertRun(mkRun('fault-1', 't-f'));
    __setAnalyticsOutboxFaultForTests((phase) => { if (phase === 'after') throw new Error('forced after outbox insert'); });
    await expect(h.storage.appendEvent({ eventId: eid(), runId: 'fault-1', type: 'run.started', payload: {}, timestamp: T0 }))
      .rejects.toThrow('forced after outbox insert');
    expect(await h.eventCount('fault-1')).toBe(0);
    expect(await h.outbox({ subjectRef: 'run:fault-1' })).toEqual([]);
  });

  it.skipIf(skip)('5. a failure after the outbox insert rolls back the whole batch and its outbox rows', async () => {
    on();
    await h.storage.insertRun(mkRun('fault-2', 't-f'));
    __setAnalyticsOutboxFaultForTests((phase) => { if (phase === 'after') throw new Error('forced after outbox insert'); });
    await expect(h.storage.appendEventsBatch([
      { eventId: eid(), runId: 'fault-2', type: 'node.failed', nodeId: 'a', payload: {}, timestamp: T0 },
      { eventId: eid(), runId: 'fault-2', type: 'node.completed', nodeId: 'a', payload: {}, timestamp: T0 },
    ])).rejects.toThrow('forced after outbox insert');
    expect(await h.eventCount('fault-2')).toBe(0);
    expect(await h.outbox({ subjectRef: 'run:fault-2' })).toEqual([]);
  });

  const kvRow = (key: string, tenantId = 't-kv'): AnalyticsOutboxRow => ({
    tenantId, subjectRef: 'visitor:abc123', eventType: 'pageview', occurredAt: T0, source: 'behavioral',
    properties: { path: '/pricing' }, dedupeKey: `behavioral:${tenantId}:${key}`,
  });

  it.skipIf(skip)('6. the dedupe key makes a retry a no-op', async () => {
    expect(await h.storage.appendAnalyticsOutbox([kvRow('e1'), kvRow('e2')])).toEqual({ inserted: 2 });
    expect(await h.storage.appendAnalyticsOutbox([kvRow('e1'), kvRow('e2'), kvRow('e3')])).toEqual({ inserted: 1 });
    expect((await h.outbox({ tenantId: 't-kv' })).map((r) => r.dedupe_key))
      .toEqual(['behavioral:t-kv:e1', 'behavioral:t-kv:e2', 'behavioral:t-kv:e3']);
  });

  it.skipIf(skip)('7. a bad row is refused and nothing in its call is written', async () => {
    const bad = { ...kvRow('bad-1', 't-bad'), dedupeKey: 'run-events:wrong-source' };
    await expect(h.storage.appendAnalyticsOutbox([kvRow('ok-1', 't-bad'), bad])).rejects.toBeInstanceOf(AnalyticsOutboxRowError);
    const nested = { ...kvRow('bad-2', 't-bad'), properties: { blob: { nested: true } } as unknown as AnalyticsOutboxRow['properties'] };
    await expect(h.storage.appendAnalyticsOutbox([nested])).rejects.toBeInstanceOf(AnalyticsOutboxRowError);
    expect(await h.outbox({ tenantId: 't-bad' })).toEqual([]);
  });

  it.skipIf(skip)('8. tenant teardown deletes the tenant\'s outbox rows and only theirs', async () => {
    on();
    await h.storage.insertRun(mkRun('gone-run', 't-gone'));
    await h.storage.appendEvent({ eventId: eid(), runId: 'gone-run', type: 'run.started', payload: {}, timestamp: T0 });
    await h.storage.appendAnalyticsOutbox([kvRow('g1', 't-gone')]);
    expect(await h.outbox({ tenantId: 't-gone' })).toHaveLength(2);
    const keptBefore = (await h.outbox({ tenantId: 't-on' })).length;
    await h.storage.deleteAllTenantData('t-gone');
    expect(await h.outbox({ tenantId: 't-gone' })).toEqual([]);
    expect(await h.outbox({ tenantId: 't-on' })).toHaveLength(keptBefore);
  });
  it.skipIf(skip)('9. stream deltas and other non-lifecycle events write no row; lifecycle events do', async () => {
    on();
    await h.storage.insertRun(mkRun('chunk-run', 't-chunk'));
    await h.storage.appendEvent({ eventId: eid(), runId: 'chunk-run', type: 'run.started', payload: {}, timestamp: T0 });
    for (let i = 0; i < 5; i++) {
      await h.storage.appendEvent({ eventId: eid(), runId: 'chunk-run', type: 'output.chunk', nodeId: 'llm', payload: { delta: `tok${i}` }, timestamp: T0 });
    }
    await h.storage.appendEventsBatch([
      { eventId: eid(), runId: 'chunk-run', type: 'output.chunk', nodeId: 'llm', payload: { delta: 'b' }, timestamp: T0 },
      { eventId: eid(), runId: 'chunk-run', type: 'node.started', nodeId: 'llm', payload: {}, timestamp: T0 },
      { eventId: eid(), runId: 'chunk-run', type: 'node.completed', nodeId: 'llm', payload: {}, timestamp: T0 },
    ]);
    await h.storage.appendEvent({ eventId: eid(), runId: 'chunk-run', type: 'run.completed', payload: {}, timestamp: T0 });
    expect(await h.eventCount('chunk-run')).toBe(10);
    expect((await h.outbox({ subjectRef: 'run:chunk-run' })).map((r) => r.event_type).sort())
      .toEqual(['node.completed', 'run.completed', 'run.started']);
  });

  it.skipIf(skip)('10. an append marked analytics:skip, and every event of a replay fork, write no row', async () => {
    on();
    await h.storage.insertRun(mkRun('skip-run', 't-skip'));
    await h.storage.appendEvent({ eventId: eid(), runId: 'skip-run', type: 'run.started', payload: {}, timestamp: T0 }, { analytics: 'skip' });
    expect(await h.eventCount('skip-run')).toBe(1);
    expect(await h.outbox({ subjectRef: 'run:skip-run' })).toEqual([]);
    await h.storage.insertRun({ ...mkRun('replay-fork', 't-skip'), parentRunId: 'skip-run', parentSeq: 0, forkMode: 'replay' });
    await h.storage.appendEvent({ eventId: eid(), runId: 'replay-fork', type: 'run.started', payload: {}, timestamp: T0 });
    await h.storage.appendEventsBatch([{ eventId: eid(), runId: 'replay-fork', type: 'node.completed', nodeId: 'a', payload: {}, timestamp: T0 }]);
    expect(await h.outbox({ subjectRef: 'run:replay-fork' })).toEqual([]);
    await h.storage.insertRun({ ...mkRun('branch-fork', 't-skip'), parentRunId: 'skip-run', parentSeq: 0, forkMode: 'branch' });
    await h.storage.appendEvent({ eventId: eid(), runId: 'branch-fork', type: 'run.started', payload: {}, timestamp: T0 });
    expect(await h.outbox({ subjectRef: 'run:branch-fork' })).toHaveLength(1);
  });

  it.skipIf(skip)('10b. a BATCH append marked analytics:skip writes no row; the same batch unmarked does (OUT-1, the demo seed)', async () => {
    on();
    await h.storage.insertRun(mkRun('skip-batch', 't-skipb'));
    const batch = (): Parameters<Storage['appendEventsBatch']>[0] => [
      { eventId: eid(), runId: 'skip-batch', type: 'run.started', payload: {}, timestamp: T0 },
      { eventId: eid(), runId: 'skip-batch', type: 'node.completed', nodeId: 'a', payload: {}, timestamp: T0 },
    ];
    await h.storage.appendEventsBatch(batch(), { analytics: 'skip' });
    expect(await h.eventCount('skip-batch')).toBe(2);
    expect(await h.outbox({ subjectRef: 'run:skip-batch' })).toEqual([]);
    // Control: without the option the same shape does write rows.
    await h.storage.insertRun(mkRun('noskip-batch', 't-skipb'));
    await h.storage.appendEventsBatch(batch().map((e) => ({ ...e, runId: 'noskip-batch' })));
    expect(await h.outbox({ subjectRef: 'run:noskip-batch' })).toHaveLength(2);
  });

  it.skipIf(skip)('11. at the pending cap new rows are skipped and counted; the events still commit', async () => {
    on();
    const pending = (await h.outbox()).filter((r) => r.exported_at === null).length;
    process.env.OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING = String(pending + 1);
    __refreshAnalyticsOutboxBudgetsForTests();
    await h.storage.insertRun(mkRun('cap-run', 't-cap'));
    await h.storage.appendEvent({ eventId: eid(), runId: 'cap-run', type: 'run.started', payload: {}, timestamp: T0 }); // fills the cap
    const fullBefore = analyticsOutboxDropStats().full;
    await h.storage.appendEvent({ eventId: eid(), runId: 'cap-run', type: 'node.completed', nodeId: 'a', payload: {}, timestamp: T0 });
    await h.storage.appendEventsBatch([{ eventId: eid(), runId: 'cap-run', type: 'node.failed', nodeId: 'b', payload: {}, timestamp: T0 }]);
    expect(await h.storage.appendAnalyticsOutbox([kvRow('cap-1', 't-cap')])).toEqual({ inserted: 0 });
    expect(await h.eventCount('cap-run')).toBe(3);
    expect((await h.outbox({ subjectRef: 'run:cap-run' })).map((r) => r.event_type)).toEqual(['run.started']);
    expect(analyticsOutboxDropStats().full - fullBefore).toBe(3);
    // Raising the cap lets writes resume on the next refresh.
    process.env.OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING = String(pending + 100);
    __refreshAnalyticsOutboxBudgetsForTests();
    await h.storage.appendEvent({ eventId: eid(), runId: 'cap-run', type: 'run.completed', payload: {}, timestamp: T0 });
    expect(await h.outbox({ subjectRef: 'run:cap-run' })).toHaveLength(2);
  });

  it.skipIf(skip)('12. an outbox insert failure drops that row only: the event commits (appendEvent)', async () => {
    on();
    await h.storage.insertRun(mkRun('oberr-1', 't-oe'));
    const errBefore = analyticsOutboxDropStats().error;
    __setAnalyticsOutboxFaultForTests((phase) => { if (phase === 'insert') throw new Error('forced outbox insert failure'); });
    const ev = await h.storage.appendEvent({ eventId: eid(), runId: 'oberr-1', type: 'run.started', payload: {}, timestamp: T0 });
    expect(ev.sequence).toBe(0);
    expect(await h.eventCount('oberr-1')).toBe(1);
    expect(await h.outbox({ subjectRef: 'run:oberr-1' })).toEqual([]);
    expect(analyticsOutboxDropStats().error - errBefore).toBe(1);
    // The connection / transaction is healthy afterwards.
    __setAnalyticsOutboxFaultForTests(null);
    await h.storage.appendEvent({ eventId: eid(), runId: 'oberr-1', type: 'run.completed', payload: {}, timestamp: T0 });
    expect(await h.outbox({ subjectRef: 'run:oberr-1' })).toHaveLength(1);
  });

  it.skipIf(skip)('13. an outbox insert failure in a batch keeps every event of the batch', async () => {
    on();
    await h.storage.insertRun(mkRun('oberr-2', 't-oe'));
    __setAnalyticsOutboxFaultForTests((phase) => { if (phase === 'insert') throw new Error('forced outbox insert failure'); });
    const out = await h.storage.appendEventsBatch([
      { eventId: eid(), runId: 'oberr-2', type: 'node.completed', nodeId: 'a', payload: {}, timestamp: T0 },
      { eventId: eid(), runId: 'oberr-2', type: 'node.failed', nodeId: 'b', payload: {}, timestamp: T0 },
    ]);
    expect(out.map((e) => e.sequence)).toEqual([0, 1]);
    expect(await h.eventCount('oberr-2')).toBe(2);
    expect(await h.outbox({ subjectRef: 'run:oberr-2' })).toEqual([]);
  });

  it.skipIf(skip)('14. one invalid row is skipped and counted; the rest of its batch is still written (grade-code ANA-A)', async () => {
    on();
    await h.storage.insertRun(mkRun('inv-1', 't-inv'));
    const before = analyticsOutboxDropStats().invalid;
    const longId = `ev-long-${'x'.repeat(600)}`; // dedupe key over ANALYTICS_OUTBOX_LIMITS.maxKeyChars
    const out = await h.storage.appendEventsBatch([
      { eventId: eid(), runId: 'inv-1', type: 'node.completed', nodeId: 'a', payload: {}, timestamp: T0 },
      { eventId: longId, runId: 'inv-1', type: 'node.failed', nodeId: 'b', payload: {}, timestamp: T0 },
      { eventId: eid(), runId: 'inv-1', type: 'node.completed', nodeId: 'c', payload: {}, timestamp: T0 },
    ]);
    expect(out.map((e) => e.sequence)).toEqual([0, 1, 2]); // every event commits
    const rows = await h.outbox({ subjectRef: 'run:inv-1' });
    expect(rows.map((r) => r.properties.nodeId).sort()).toEqual(['a', 'c']);
    expect(analyticsOutboxDropStats().invalid - before).toBe(1);
    // The single-event path skips the same way.
    await h.storage.appendEvent({ eventId: `${longId}-2`, runId: 'inv-1', type: 'run.completed', payload: {}, timestamp: T0 });
    expect(await h.outbox({ subjectRef: 'run:inv-1' })).toHaveLength(2);
    expect(analyticsOutboxDropStats().invalid - before).toBe(2);
  });
});
