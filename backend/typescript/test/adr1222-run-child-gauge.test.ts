/**
 * ADR 1222 P2 (D2) — the nightly run-child orphan gauge and its Data Health check.
 *
 * On SQLite (the Postgres SQL is the same text; it runs for real in
 * `adr1222-run-child-fk-postgres-live.test.ts`):
 *  - an orphan in EACH cascade table is counted (one case per table);
 *  - a pass reads at most `perTable` distinct runs per table (bounded), the
 *    cursor resumes where it stopped, and wraps at the end of the table;
 *  - `complete` needs a full cycle with no orphan, and an orphan found later
 *    takes it away again;
 *  - Data Health maps the state to `not-run`, `scanning`, `orphans` and `clean`,
 *    and labels SQLite `application` enforced (D4).
 *
 * Red when (sabotage-witnessed): the gauge walks `events` only (every other
 * table's case reds); the cursor is not stored (the bounded/resume case reds).
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import type { Storage } from '../src/storage/storage.js';
import { RUN_CHILD_TABLES, type RunChildTable } from '../src/storage/runChildren.js';
import { RUN_CHILD_GAUGE_KEY, readRunChildGaugeState, runRunChildGauge, runChildTableComplete } from '../src/host/runChildGauge.js';
import { runChildIntegrityCheck } from '../src/features/data-health/service.js';

const OLD = '2000-01-01T00:00:00.000Z';

const SEED: Readonly<Record<RunChildTable, (runId: string) => Record<string, string | number>>> = {
  events: (r) => ({ event_id: `ev-${r}`, run_id: r, sequence: 0, type: 'run.started', timestamp: OLD }),
  interrupts: (r) => ({ interrupt_id: `int-${r}`, run_id: r, node_id: 'n', kind: 'approval', token: `tok-${r}`, created_at: OLD }),
  invocation_log: (r) => ({ run_id: r, node_id: 'n', attempt: 1, invocation_id: 'i', created_at: OLD }),
  invocation_claim: (r) => ({ run_id: r, node_id: 'n', invocation_id: 'i', claimed_at: 1 }),
  effect_escape_ledger: (r) => ({ run_id: r, node_id: 'n', invocation_id: 'i', effect_kind: 'http', created_at: OLD }),
  annotations: (r) => ({ annotation_id: `ann-${r}`, run_id: r, tenant_id: 't', payload: '{}', created_at: OLD }),
  agent_run_activity: (r) => ({ run_id: r, tenant_id: 't', roster_id: 'ros', source: 'heartbeat', created_at: OLD }),
  dispatch_outbox: (r) => ({ run_id: r, tenant_id: 't', workflow_id: 'wf', status: 'dead', next_attempt_at: 1, created_at: OLD, updated_at: OLD }),
};

function open(): { s: Storage; db: Database.Database } {
  const path = join(mkdtempSync(join(tmpdir(), 'adr1222-gauge-')), 'db.sqlite');
  const s = openSqliteStorage(path);
  return { s, db: new Database(path) };
}

function child(db: Database.Database, table: RunChildTable, runId: string): void {
  const row = SEED[table](runId);
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
}

async function live(s: Storage, runId: string): Promise<void> {
  await s.insertRun({ runId, workflowId: 'wf', tenantId: 't', status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: OLD, updatedAt: OLD });
}

describe('ADR 1222 D2 — an orphan in each cascade table is counted', () => {
  it.each([...RUN_CHILD_TABLES])('%s', async (table) => {
    const { s, db } = open();
    await live(s, 'run-live');
    child(db, table, 'run-live');
    child(db, table, 'run-gone'); // its run row was never written: an orphan
    const counts = await runRunChildGauge(s);
    const state = (await readRunChildGaugeState(s))!;
    expect(state.tables[table]).toMatchObject({ lastPassRuns: 2, lastPassOrphanRuns: 1, lastCycleOrphanRuns: 1 });
    for (const other of RUN_CHILD_TABLES.filter((t) => t !== table)) expect(state.tables[other]?.lastPassOrphanRuns, other).toBe(0);
    expect(counts.orphanRuns).toBe(1);
    db.close();
    await s.close();
  });
});

describe('ADR 1222 D2 — bounded, resumable, wrapping', () => {
  it('reads at most perTable distinct runs a pass, resumes from the cursor, and wraps at the end', async () => {
    const { s, db } = open();
    // 7 distinct runs in `events` (two rows each, so DISTINCT matters): 5 live, 2 orphaned.
    const runs = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => `run-${x}`);
    for (const r of runs) {
      if (r !== 'run-c' && r !== 'run-f') await live(s, r);
      child(db, 'events', r);
      db.prepare(`INSERT INTO events (event_id, run_id, sequence, type, timestamp) VALUES (?, ?, 1, 'x', ?)`).run(`ev2-${r}`, r, OLD);
    }
    await runRunChildGauge(s, { perTable: 3 });
    let ev = (await readRunChildGaugeState(s))!.tables.events!;
    expect(ev).toMatchObject({ lastPassRuns: 3, cursor: 'run-c', cycleOrphanRuns: 1, lastCycleOrphanRuns: null, cycles: 0 });
    await runRunChildGauge(s, { perTable: 3 });
    ev = (await readRunChildGaugeState(s))!.tables.events!;
    expect(ev).toMatchObject({ lastPassRuns: 3, cursor: 'run-f', cycleOrphanRuns: 2, cycles: 0 });
    await runRunChildGauge(s, { perTable: 3 });
    ev = (await readRunChildGaugeState(s))!.tables.events!;
    expect(ev).toMatchObject({ lastPassRuns: 1, cursor: '', cycleOrphanRuns: 0, lastCycleOrphanRuns: 2, cycles: 1 });
    expect(runChildTableComplete(ev)).toBe(false);
    db.close();
    await s.close();
  });

  it('complete: a full clean cycle; an orphan found later takes it away', async () => {
    const { s, db } = open();
    await live(s, 'run-1');
    child(db, 'annotations', 'run-1');
    await runRunChildGauge(s, { perTable: 10 });
    expect(runChildTableComplete((await readRunChildGaugeState(s))!.tables.annotations)).toBe(true);
    child(db, 'annotations', 'run-0-gone'); // sorts before run-1
    await runRunChildGauge(s, { perTable: 10 });
    expect(runChildTableComplete((await readRunChildGaugeState(s))!.tables.annotations)).toBe(false);
    db.close();
    await s.close();
  });
});

describe('ADR 1222 D2 — Data Health `run-child-integrity`', () => {
  it('not-run → scanning → orphans → clean, SQLite labelled application-enforced', async () => {
    const { s, db } = open();
    let c = await runChildIntegrityCheck(s, 'sqlite');
    expect([c.status, c.code, c.params?.enforcement]).toEqual(['info', 'not-run', 'application']);

    // A partial pass (perTable 1 over 2 runs): nothing complete yet, no orphan.
    await live(s, 'run-1'); await live(s, 'run-2');
    child(db, 'events', 'run-1'); child(db, 'events', 'run-2');
    await runRunChildGauge(s, { perTable: 1 });
    c = await runChildIntegrityCheck(s, 'sqlite');
    expect([c.status, c.code]).toEqual(['info', 'scanning']);

    child(db, 'interrupts', 'run-gone');
    await runRunChildGauge(s, { perTable: 5 });
    c = await runChildIntegrityCheck(s, 'sqlite');
    expect([c.status, c.code, c.params?.orphanRuns, c.params?.orphanTables]).toEqual(['info', 'orphans', 1, 1]);

    db.prepare(`DELETE FROM interrupts WHERE run_id = 'run-gone'`).run();
    await runRunChildGauge(s, { perTable: 5 }); // the clean cycle
    c = await runChildIntegrityCheck(s, 'sqlite');
    expect([c.status, c.code, c.params?.completeTables]).toEqual(['ok', 'clean', RUN_CHILD_TABLES.length]);
    db.close();
    await s.close();
  });

  it('stores counts and cursors only (no tenant id, no content)', async () => {
    const { s, db } = open();
    child(db, 'annotations', 'run-orphan');
    await runRunChildGauge(s);
    const raw = (await s.kvGet(RUN_CHILD_GAUGE_KEY))!;
    expect(raw).not.toContain('"t"');
    expect(raw).not.toContain('payload');
    db.close();
    await s.close();
  });
});
