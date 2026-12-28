/**
 * ADR 1222 P1 (D1, ENG-4) + the gate half of P3 (D3/D4) — the ONE run-child list.
 *
 * 1. Ratchet: every table with a `run_id` column, in BOTH migrated schemas
 *    (SQLite, and Postgres through pg-mem), is classified in
 *    `RUN_ID_TABLE_CLASS` (`cascade` or `soft`), and no entry is stale. A new
 *    `run_id` table with no class fails here.
 * 2. Leftovers: on BOTH adapters, `deleteRun`, `pruneTerminalRuns` and
 *    `deleteAllTenantData` leave no row in any `cascade` table and no run-keyed
 *    kv row (keys and patterns), while a decoy run of another tenant keeps all
 *    of its rows. The seed is a typed `Record<RunChildTable, …>`, so a table
 *    added to the list without a seed is a type error, not a silent pass.
 * 3. D4: on SQLite a child append for a missing run is `RunChildRunMissingError`
 *    (`run_not_found`) for every keyed table, and `OPENWOP_PG_RUN_CHILD_FK=off`
 *    turns the check off.
 * 4. D3 static half: the reconciler's DDL is `NOT VALID` and nothing in it
 *    validates (validation is P8).
 *
 * Red when (sabotage-witnessed, see the ADR's implementation record): a table
 * is dropped from `RUN_CHILD_TABLES` (the leftover cases of the sites that read
 * it red; `envelope_correlations` did so on all three sites, both adapters,
 * until ADR 1008 dropped it: SQLite mig 62, Postgres mig 61); a
 * `run_id` table is added unclassified (the ratchet); the per-run kv patterns
 * are skipped; the SQLite append check is removed (section 3).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  return { pgMemAdapters: newDb().adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import Database from 'better-sqlite3';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { applyMigrations } from '../src/storage/sqlite/schema.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import {
  RUN_CHILD_TABLES, RUN_ID_TABLE_CLASS, RUN_CHILD_TENANT_TABLES, RunChildRunMissingError, RunChildFkModeRefusedError,
  readRunChildFkMode, runChildKeyedTables, runChildKvKeys, type RunChildTable,
} from '../src/storage/runChildren.js';
import { RUN_CHILD_TENANT_TABLES as AUDIT_RUN_CHILD_TENANT_TABLES } from '../src/storage/auditTenant.js';
import { addRunChildFkSql, runChildFkCandidates } from '../src/storage/postgres/runChildFks.js';

const OLD = '2000-01-01T00:00:00.000Z';
/** ADR 1008: run-keyed tables the migrations dropped. */
const DROPPED_TABLES = ['envelope_correlations'] as const;

function mkRun(runId: string, tenantId: string): RunRecord {
  return { runId, workflowId: 'wf.adr1222', tenantId, status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: OLD, updatedAt: OLD };
}

/** One row per cascade table: its NOT NULL columns, in both dialects' value forms. */
const SEED: Readonly<Record<RunChildTable, (runId: string, tenantId: string) => Record<string, string | number>>> = {
  events: (r, t) => ({ event_id: `ev-${r}`, run_id: r, sequence: 0, type: 'run.started', timestamp: OLD, payload: '{}', tenant_id: t }),
  interrupts: (r, t) => ({ interrupt_id: `int-${r}`, run_id: r, node_id: 'n', kind: 'approval', token: `tok-${r}`, created_at: OLD, tenant_id: t }),
  invocation_log: (r, t) => ({ run_id: r, node_id: 'n', attempt: 1, invocation_id: 'i', created_at: OLD, tenant_id: t }),
  invocation_claim: (r, t) => ({ run_id: r, node_id: 'n', invocation_id: 'i', claimed_at: 1, tenant_id: t }),
  effect_escape_ledger: (r, t) => ({ run_id: r, node_id: 'n', invocation_id: 'i', effect_kind: 'http', created_at: OLD, tenant_id: t }),
  annotations: (r, t) => ({ annotation_id: `ann-${r}`, run_id: r, tenant_id: t, payload: '{}', created_at: OLD }),
  agent_run_activity: (r, t) => ({ run_id: r, tenant_id: t, roster_id: 'ros', source: 'heartbeat', created_at: OLD }),
  dispatch_outbox: (r, t) => ({ run_id: r, tenant_id: t, workflow_id: 'wf.adr1222', status: 'dead', next_attempt_at: 1, created_at: OLD, updated_at: OLD }),
};

/** The seeded tables, from the SEED's own keys rather than the list under test,
 *  so a table dropped from `RUN_CHILD_TABLES` is still seeded and still checked. */
const SEEDED = Object.keys(SEED) as RunChildTable[];

/** Every run-keyed kv row a run can own: the exact keys and one row under each pattern. */
function kvRowsOf(runId: string, tenantId: string): string[] {
  return [
    ...runChildKvKeys(runId),
    `hostext:runartifact:${runId}:node-a`,
    `hostext:runclarify:${runId}:node-a:1`,
    `hostext:agent:tool-boundary:${tenantId}:${runId}:w:1`,
    `hostext:agent:tool-boundary:${tenantId}:${runId}:#cap`,
    `hostext:agent:tool-boundary:${tenantId}:#x:${runId}:w:1`,
    `hostext:agent:tool-boundary:${tenantId}:#x:src:#frozen:${runId}:t`,
    `hostext:agent:tool-boundary-run:${tenantId}:agent-a:${runId}`,
  ];
}

interface Raw {
  /** The tables this backend's emulator can hold a row in. */
  tables: readonly RunChildTable[];
  exec(sql: string, params: unknown[]): Promise<void>;
  count(sql: string, params: unknown[]): Promise<number>;
  close(): Promise<void>;
}

function sqliteRaw(db: Database.Database): Raw {
  return {
    tables: SEEDED,
    exec: async (sql, params) => { db.prepare(sql.replace(/\$\d+/g, '?')).run(...params); },
    count: async (sql, params) => Number((db.prepare(sql.replace(/\$\d+/g, '?')).get(...params) as { n: number }).n),
    close: async () => { db.close(); },
  };
}

function pgRaw(): Raw {
  const pool = new pgMemAdapters.Pool();
  return {
    // pg-mem keeps `invocation_log`'s primary key on the column Postgres mig 37
    // renamed, so it cannot store a row there at all (a raw insert and the
    // adapter's upsert both fail). The real-Postgres lane seeds it
    // (`adr1222-run-child-fk-postgres-live.test.ts`, case 6).
    tables: SEEDED.filter((t) => t !== 'invocation_log'),
    exec: async (sql, params) => { await pool.query(sql, params); },
    count: async (sql, params) => Number((await pool.query(sql, params)).rows[0].n),
    close: async () => { await pool.end(); },
  };
}

async function seedRun(s: Storage, raw: Raw, runId: string, tenantId: string): Promise<void> {
  await s.insertRun(mkRun(runId, tenantId));
  for (const table of raw.tables) {
    const row = SEED[table](runId, tenantId);
    const cols = Object.keys(row);
    await raw.exec(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`, cols.map((c) => row[c]));
  }
  for (const k of kvRowsOf(runId, tenantId)) await s.kvSet(k, '{}');
}

/** Tables (and `kv`) still holding a row of `runId`. */
async function leftovers(s: Storage, raw: Raw, runId: string, tenantId: string): Promise<string[]> {
  const out: string[] = [];
  for (const table of raw.tables) {
    if (await raw.count(`SELECT count(*) AS n FROM ${table} WHERE run_id = $1`, [runId]) > 0) out.push(table);
  }
  for (const k of kvRowsOf(runId, tenantId)) if ((await s.kvGet(k)) !== null) out.push(`kv:${k}`);
  return out;
}

// pg-mem holds ONE database per test file and cannot re-run the migrations
// (it rejects a repeated `CREATE TABLE IF NOT EXISTS` with constraints), so the
// Postgres adapter is opened once and shared.
let pgStorage: Storage;
beforeAll(async () => { pgStorage = await openPostgresStorage('postgres://test/test'); });
afterAll(async () => { await pgStorage?.close(); });

// ── 1. the ratchet ────────────────────────────────────────────────────────────

describe('ADR 1222 D1 — every run_id table is classified, on both schemas', () => {

  const sqliteRunIdTables = (): string[] => {
    const db = new Database(':memory:');
    applyMigrations(db);
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((r) => r.name);
    const out = tables.filter((t) => (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(t) as Array<{ name: string }>).some((c) => c.name === 'run_id'));
    db.close();
    return out.filter((t) => t !== 'runs').sort();
  };
  const pgRunIdTables = async (): Promise<string[]> => {
    const pool = new pgMemAdapters.Pool();
    const { rows } = await pool.query(`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'run_id'`);
    await pool.end();
    return [...new Set((rows as Array<{ table_name: string }>).map((r) => r.table_name))].filter((t) => t !== 'runs').sort();
  };

  it('SQLite: no run_id table is unclassified', () => {
    const unclassified = sqliteRunIdTables().filter((t) => RUN_ID_TABLE_CLASS[t] === undefined);
    expect(unclassified, 'classify each in storage/runChildren.ts as cascade (RUN_CHILD_TABLES) or soft (RUN_SOFT_POINTER_TABLES)').toEqual([]);
  });

  it('Postgres: no run_id table is unclassified, and both schemas name the same tables', async () => {
    const pg = await pgRunIdTables();
    expect(pg.filter((t) => RUN_ID_TABLE_CLASS[t] === undefined)).toEqual([]);
    expect(pg).toEqual(sqliteRunIdTables());
  });

  it('ADR 1008: a dropped table is gone from both schemas, and no code outside the migrations names it in SQL', async () => {
    // Postgres mig 61 may drop `envelope_correlations` only because no binary
    // from mig 60 on names it in SQL. A statement that did would fail once the
    // table is gone.
    for (const t of DROPPED_TABLES) {
      expect(sqliteRunIdTables(), t).not.toContain(t);
      expect(await pgRunIdTables(), t).not.toContain(t);
    }
    const src = join(__dirname, '..', 'src');
    const files = (readdirSync(src, { recursive: true }) as string[])
      .filter((f) => /\.ts$/.test(f) && !/(^|\/)schema\.ts$/.test(f));
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(join(src, f), 'utf8');
      for (const t of DROPPED_TABLES) {
        if (new RegExp(`\\b(?:FROM|INTO|UPDATE|TABLE|JOIN)\\s+${t}\\b`, 'i').test(text)) hits.push(`${f}: ${t}`);
      }
    }
    expect(hits).toEqual([]);
    for (const t of DROPPED_TABLES) expect((RUN_CHILD_TABLES as readonly string[]).includes(t), t).toBe(false);
  });

  it('no classified entry is stale', async () => {
    const live = new Set(await pgRunIdTables());
    expect(Object.keys(RUN_ID_TABLE_CLASS).filter((t) => !live.has(t))).toEqual([]);
  });

  it('the tenant-column subset is the same list ADR 1165 code reads', () => {
    expect(AUDIT_RUN_CHILD_TENANT_TABLES).toBe(RUN_CHILD_TENANT_TABLES);
    for (const t of RUN_CHILD_TENANT_TABLES) expect(RUN_ID_TABLE_CLASS[t]).toBe('cascade');
  });
});

// ── 2. leftovers, both adapters, every site ───────────────────────────────────

const backends = ['sqlite', 'postgres'] as const;

describe.each(backends)('ADR 1222 D1 — %s: every run-destroying site removes every classified child', (name) => {
  let s: Storage;
  let raw: Raw;
  let n = 0;
  beforeAll(async () => {
    if (name === 'sqlite') {
      const dir = (await import('node:fs')).mkdtempSync(join((await import('node:os')).tmpdir(), 'adr1222-'));
      const path = join(dir, 'db.sqlite');
      s = openSqliteStorage(path);
      raw = sqliteRaw(new Database(path));
    } else {
      s = pgStorage;
      raw = pgRaw();
    }
  });
  afterAll(async () => { await raw?.close(); if (name === 'sqlite') await s?.close(); });

  const ids = (): { doomed: string; decoy: string; tenant: string; other: string } => {
    n += 1;
    return { doomed: `r-${name}-${n}-doomed`, decoy: `r-${name}-${n}-decoy`, tenant: `t-${name}-${n}`, other: `t-${name}-${n}-other` };
  };

  it('the seed fills every table and kv row (not vacuous)', async () => {
    expect([...SEEDED].sort()).toEqual([...RUN_CHILD_TABLES].sort());
    const { doomed, tenant } = ids();
    await seedRun(s, raw, doomed, tenant);
    expect((await leftovers(s, raw, doomed, tenant)).length).toBe(raw.tables.length + kvRowsOf(doomed, tenant).length);
  });

  it('deleteRun', async () => {
    const { doomed, decoy, tenant, other } = ids();
    await seedRun(s, raw, doomed, tenant);
    await seedRun(s, raw, decoy, other);
    expect(await s.deleteRun(doomed)).toBe(true);
    expect(await leftovers(s, raw, doomed, tenant)).toEqual([]);
    expect((await leftovers(s, raw, decoy, other)).length).toBe(raw.tables.length + kvRowsOf(decoy, other).length);
  });

  // pg-mem answers `run_id = ANY($1)` through a single-column index as empty,
  // and the prune deletes its batch (the runs rows included) that way, so on
  // pg-mem it never removes a run. The real-Postgres lane runs this site
  // (`adr1222-run-child-fk-postgres-live.test.ts`, case 6).
  it.skipIf(name === 'postgres')('pruneTerminalRuns (retention)', async () => {
    const { doomed, tenant } = ids();
    await seedRun(s, raw, doomed, tenant);
    // Earlier cases leave terminal runs too; prune until this one is gone.
    for (let i = 0; i < 20 && (await s.getRun(doomed)); i += 1) await s.pruneTerminalRuns(new Date().toISOString(), 50);
    expect(await s.getRun(doomed)).toBeNull();
    expect(await leftovers(s, raw, doomed, tenant)).toEqual([]);
  });

  it('deleteAllTenantData (account teardown) — the erasure-tenant witness', async () => {
    const { doomed, decoy, tenant, other } = ids();
    await seedRun(s, raw, doomed, tenant);
    await seedRun(s, raw, decoy, other);
    // Issue 7539 — the preview counts exactly this tenant's rows, and nothing once they are gone.
    const preview = (await s.countTenantData(tenant)).rows;
    expect(preview).toEqual({ runs: 1, ...Object.fromEntries(raw.tables.map((t) => [t, 1])) });
    expect((await s.countTenantData(tenant)).rows, 'counting changes nothing').toEqual(preview);
    const removed = await s.deleteAllTenantData(tenant);
    expect({ runs: removed.runs, events: removed.events, interrupts: removed.interrupts }).toEqual({ runs: preview.runs, events: preview.events, interrupts: preview.interrupts });
    expect((await s.countTenantData(tenant)).rows).toEqual({});
    expect(await leftovers(s, raw, doomed, tenant)).toEqual([]);
    expect((await leftovers(s, raw, decoy, other)).length).toBe(raw.tables.length + kvRowsOf(decoy, other).length);
  });
});

// ── 3. D4: the SQLite append check ───────────────────────────────────────────

describe('ADR 1222 D4 — SQLite refuses a child append for a missing run', () => {
  const saved = process.env.OPENWOP_PG_RUN_CHILD_FK;
  afterEach(() => {
    if (saved === undefined) delete process.env.OPENWOP_PG_RUN_CHILD_FK; else process.env.OPENWOP_PG_RUN_CHILD_FK = saved;
  });

  const appends = (s: Storage, runId: string): Record<'interrupts' | 'annotations' | 'agent_run_activity' | 'effect_escape_ledger', () => Promise<unknown>> => ({
    interrupts: () => s.insertInterrupt({ interruptId: `i-${runId}`, runId, nodeId: 'n', kind: 'approval', token: `tok-${runId}`, data: null, createdAt: OLD }),
    annotations: () => s.insertAnnotation({ annotationId: `a-${runId}`, runId, tenantId: 't', payload: {}, createdAt: OLD }),
    agent_run_activity: () => s.recordAgentRunAttribution({ runId, tenantId: 't', rosterId: 'r', source: 'heartbeat', createdAt: OLD }),
    effect_escape_ledger: () => s.appendEffectEscape({ runId, nodeId: 'n', invocationId: 'i', effectKind: 'http', createdAt: OLD }),
  });

  it('default (cold): each cold table refuses with run_not_found, and accepts once the run exists', async () => {
    delete process.env.OPENWOP_PG_RUN_CHILD_FK;
    const s = openSqliteStorage(':memory:');
    expect(Object.keys(appends(s, 'x')).sort()).toEqual(runChildKeyedTables('cold').sort());
    for (const [table, write] of Object.entries(appends(s, 'r-missing'))) {
      const err = await write().then(() => null, (e: unknown) => e);
      expect(err, table).toBeInstanceOf(RunChildRunMissingError);
      expect((err as RunChildRunMissingError).code).toBe('run_not_found');
    }
    await s.insertRun(mkRun('r-present', 't'));
    for (const [table, write] of Object.entries(appends(s, 'r-present'))) await expect(write(), table).resolves.not.toThrow();
    await s.close();
  });

  it('off: no check (the rollback switch covers both backends)', async () => {
    process.env.OPENWOP_PG_RUN_CHILD_FK = 'off';
    const s = openSqliteStorage(':memory:');
    for (const [table, write] of Object.entries(appends(s, 'r-missing-off'))) await expect(write(), table).resolves.not.toThrow();
    // The orphan sweep for rows that predate the check (the contract case can no
    // longer write one with the check on): it removes the orphan, then finds none.
    expect(await s.deleteOrphanAgentRunActivity()).toBe(1);
    expect(await s.deleteOrphanAgentRunActivity()).toBe(0);
    await s.close();
  });

  it('an unknown mode refuses the boot', () => {
    process.env.OPENWOP_PG_RUN_CHILD_FK = 'validate';
    expect(() => openSqliteStorage(':memory:')).toThrow(RunChildFkModeRefusedError);
    expect(readRunChildFkMode({ OPENWOP_PG_RUN_CHILD_FK: 'ALL' })).toBe('all');
    expect(readRunChildFkMode({})).toBe('cold');
  });
});

// ── 4. D3 static half ─────────────────────────────────────────────────────────

describe('ADR 1222 D3 — the reconciler adds NOT VALID keys and never validates', () => {
  it('cold = the four low-write tables; all adds the three hot ones; dispatch_outbox has none', () => {
    // ADR 1008 P1: `envelope_correlations` was the fifth; it left the list.
    expect(runChildKeyedTables('cold').sort()).toEqual(['agent_run_activity', 'annotations', 'effect_escape_ledger', 'interrupts']);
    expect(runChildKeyedTables('all').sort()).toEqual([...runChildKeyedTables('cold'), 'events', 'invocation_claim', 'invocation_log'].sort());
    expect(runChildKeyedTables('off')).toEqual([]);
    expect(runChildFkCandidates()).not.toContain('dispatch_outbox');
  });

  it('every ADD is NOT VALID with ON DELETE CASCADE, and the module issues no VALIDATE (that is P8)', () => {
    for (const t of runChildFkCandidates()) expect(addRunChildFkSql(t)).toMatch(/REFERENCES runs \(run_id\) ON DELETE CASCADE NOT VALID$/);
    const src = readFileSync(join(__dirname, '../src/storage/postgres/runChildFks.ts'), 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n');
    expect(src).not.toMatch(/VALIDATE\s+CONSTRAINT/i);
  });
});
