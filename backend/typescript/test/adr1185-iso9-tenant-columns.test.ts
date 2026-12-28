/**
 * ADR 1185 ISO-9 (Data A+ Wave 3 P6) — nullable tenant columns on
 * `chat_messages`, `relay_outbound`, `effect_escape_ledger` and `run_budget`.
 *
 * WHY THIS EXISTS. Those four tables carried no tenant at all: database-enforced
 * isolation (ADR 1185) had nothing to key a policy on, and the shape map parked
 * them in an `iso-9` group. Postgres mig 58 / SQLite mig 60 add the column
 * (expand only), the writers stamp it from the parent row, and the
 * `parent-tenant-columns` conversion (ADR 1164 runner) fills older rows.
 *
 * Lanes: the shared behaviour (`_iso9TenantColumnsSpec.ts`) on the SQLite file
 * adapter here, and on the Postgres adapter against a real server in
 * `adr1185-iso9-tenant-columns-postgres-live.test.ts` (pg-mem cannot run it:
 * `appendChatMessage` takes `pg_advisory_xact_lock(hashtext(…))`). SQLite-only here: the
 * upgrade of a real v59 database, and that the fold and teardown never address
 * these tables BY their unindexed `tenant_id`.
 *
 * Red when: a migration is missing or not re-runnable (M1, M2); a writer stops
 * stamping (spec 1); the conversion misses a table, guesses a deep bucket's
 * tenant, or is not resumable/idempotent (spec 2, 3, U2); the fold leaves a
 * child on the old tenant (spec 4); teardown leaves relay egress behind (spec
 * 5); a bulk operation addresses a parent-tenant table by tenant_id (S1).
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { applyMigrations } from '../src/storage/sqlite/schema.js';
import type { Storage } from '../src/storage/storage.js';
import { PARENT_TENANT_TABLES, isTenantBulkTable } from '../src/storage/auditTenant.js';
import { runBudgetBucketTenant } from '../src/storage/tenantMigration.js';
import { parseParentTenantCursor } from '../src/host/backfill/tenantKeyBackfills.js';
import { legacyDbAtVersion } from './_legacyDbFixture.js';
import { defineIso9Spec } from './_iso9TenantColumnsSpec.js';

const hasCol = (db: Database.Database, t: string): { notnull: number } | undefined =>
  db.prepare(`SELECT "notnull" FROM pragma_table_info(?) WHERE name = 'tenant_id'`).get(t) as { notnull: number } | undefined;

describe('ADR 1185 ISO-9 — SQLite migration 60', () => {
  it('M1. a real v59 database upgrades: the four columns appear nullable and existing rows keep NULL', () => {
    const db = legacyDbAtVersion(59);
    try {
      // What a v59 database really has: no tenant_id on these tables.
      for (const t of PARENT_TENANT_TABLES) db.exec(`ALTER TABLE ${t} DROP COLUMN tenant_id`);
      for (const t of PARENT_TENANT_TABLES) expect(hasCol(db, t), t).toBeUndefined();
      db.prepare(`INSERT INTO run_budget (bucket, window_start, count) VALUES ('tenant-x:0', 0, 3)`).run();
      db.prepare(`INSERT INTO effect_escape_ledger (run_id, node_id, invocation_id, effect_kind, created_at) VALUES ('r', 'n', 'i', 'http', 't')`).run();

      applyMigrations(db);

      expect((db.prepare(`SELECT version FROM __schema_version WHERE id = 1`).get() as { version: number }).version).toBe(69); // 61 once #6516 (messaging_routing_rules.workflow_id nullable) is on top; 62/63 with ADR 1008 (envelope_correlations dropped); 64 with ADR 1221 P2 (host_ext_kv_ns_expires); 65 with `webhooks.created_by`; 66 with ADR 1226 P5a (idx_runs_completed); 67 with ADR 1219 P4 (media_bytes); 68 with MSG-2 (routing-rule target triggers)
      for (const t of PARENT_TENANT_TABLES) expect(hasCol(db, t), t).toEqual({ notnull: 0 });
      expect(db.prepare(`SELECT count, tenant_id FROM run_budget`).all()).toEqual([{ count: 3, tenant_id: null }]);
      expect(db.prepare(`SELECT tenant_id FROM effect_escape_ledger`).all()).toEqual([{ tenant_id: null }]);
    } finally {
      db.close();
    }
  });

  it('M2. re-running migration 60 over an upgraded database is a no-op', () => {
    const db = legacyDbAtVersion(59);
    try {
      applyMigrations(db); // the columns already exist (a re-run after a crash)
      db.prepare(`UPDATE __schema_version SET version = 59 WHERE id = 1`).run();
      expect(() => applyMigrations(db)).not.toThrow();
      for (const t of PARENT_TENANT_TABLES) expect(hasCol(db, t), t).toEqual({ notnull: 0 });
    } finally {
      db.close();
    }
  });
});

describe('ADR 1185 ISO-9 — helpers', () => {
  it('U1. runBudgetBucketTenant parses an autonomous bucket and refuses to guess a deep one', () => {
    expect(runBudgetBucketTenant('tenant-a:1700000000000')).toBe('tenant-a');
    expect(runBudgetBucketTenant('user:u:1:3600000')).toBe('user:u:1');
    expect(runBudgetBucketTenant('deep:tenant-a:conv:3600000')).toBeNull();
    expect(runBudgetBucketTenant('tenant-a:notanumber')).toBeNull();
    expect(runBudgetBucketTenant(':3600000')).toBeNull();
    expect(runBudgetBucketTenant('nocolon')).toBeNull();
  });

  it('U2. the conversion cursor names a table and a key; an unreadable one restarts safely', () => {
    expect(parseParentTenantCursor(null)).toEqual({ table: 'chat_messages', after: null });
    expect(parseParentTenantCursor('relay_outbound|')).toEqual({ table: 'relay_outbound', after: null });
    expect(parseParentTenantCursor('run_budget|a|b:1')).toEqual({ table: 'run_budget', after: 'a|b:1' });
    expect(parseParentTenantCursor('no_such_table|x')).toEqual({ table: 'chat_messages', after: null });
    expect(parseParentTenantCursor('garbage')).toEqual({ table: 'chat_messages', after: null });
  });

  it('U3. the bulk operations never address the parent-tenant tables by tenant_id', () => {
    for (const t of PARENT_TENANT_TABLES) expect(isTenantBulkTable(t), t).toBe(false);
    expect(isTenantBulkTable('chat_sessions')).toBe(true);
    expect(isTenantBulkTable('relay_devices')).toBe(true);
  });
});

describe('ADR 1185 ISO-9 — SQLite adapter (file database)', () => {
  let dir: string;
  let storage: Storage;
  let raw: Database.Database;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'iso9-'));
    const file = join(dir, 'db.sqlite');
    storage = openSqliteStorage(file);
    raw = new Database(file);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    raw.close();
    await storage.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  defineIso9Spec({
    storage: () => storage,
    query: async (sql, params = []) => {
      const st = raw.prepare(sql);
      if (st.reader) return st.all(...params) as Array<Record<string, unknown>>;
      st.run(...params);
      return [];
    },
    // ADR 1222 D4: the SQLite append check runs in the write transaction, so a
    // missing run is refused deterministically under the default `cold`.
    orphanRunChild: 'refused',
    // SQLite has no foreign key on the ledger (D4), so a legacy orphan row can
    // still exist; it goes in raw, past the adapter's check.
    insertLegacyOrphanEscape: async ({ runId, createdAt }) => {
      raw.prepare(`INSERT INTO effect_escape_ledger (run_id, node_id, invocation_id, effect_kind, created_at) VALUES (?, 'n', 'i', 'http', ?)`).run(runId, createdAt);
      return true;
    },
  });

  it('S2. with the run-child check off, an escape for a missing run is written with a NULL tenant, never a guess', async () => {
    // ADR 1222: under the default the append is refused (spec 1). With
    // OPENWOP_PG_RUN_CHILD_FK=off the pre-1222 writer behaviour stands, and its
    // stamp must still be NULL rather than a guessed tenant.
    const offFile = join(dir, 'off.sqlite');
    // The adapter reads the flag once, when it opens.
    vi.stubEnv('OPENWOP_PG_RUN_CHILD_FK', 'off');
    const off = openSqliteStorage(offFile);
    vi.unstubAllEnvs();
    const offRaw = new Database(offFile);
    try {
      await off.appendEffectEscape({ runId: 'run-gone', nodeId: 'n', invocationId: 'i', effectKind: 'http', createdAt: 'T' });
      expect(offRaw.prepare(`SELECT tenant_id FROM effect_escape_ledger WHERE run_id = ?`).all('run-gone')).toEqual([{ tenant_id: null }]);
    } finally {
      offRaw.close();
      await off.close?.();
    }
  });

  it('S1. the fold and teardown never address a parent-tenant table BY tenant_id', async () => {
    await storage.insertRun({ runId: 'run-1', workflowId: 'wf', tenantId: 'anon:s1', status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: 'T', updatedAt: 'T' });
    await storage.appendEffectEscape({ runId: 'run-1', nodeId: 'n', invocationId: 'i', effectKind: 'http', createdAt: 'T' });
    const seen: string[] = [];
    const realPrepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      seen.push(sql);
      return realPrepare.call(this, sql);
    });
    await storage.reassignTenant('anon:s1', 'user:u1');
    await storage.deleteAllTenantData('user:u1');
    vi.restoreAllMocks();
    // The statement's OWN first WHERE leads with tenant_id (a subquery on the
    // parent's indexed tenant_id is the intended route, so it does not count).
    const byTenant = (sql: string): boolean =>
      PARENT_TENANT_TABLES.some((t) => new RegExp(`\\b(UPDATE|DELETE\\s+FROM)\\s+"?${t}"?\\s(?:(?!\\bWHERE\\b)[^;])*\\bWHERE\\s+tenant_id\\b`, 'i').test(sql));
    expect(seen.filter(byTenant)).toEqual([]);
    // Non-vacuous: the fold did re-stamp the escape ledger through its run.
    expect(seen.some((q) => /UPDATE effect_escape_ledger SET tenant_id = \? WHERE run_id = \?/.test(q))).toBe(true);
  });
});
