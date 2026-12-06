/**
 * ADR 1185 ISO-12 (observe half) — the Data Health `db-isolation-posture` check,
 * without a real Postgres: every code from a posture reading, SQLite in lockstep
 * (it implements the probe and reports `not-applicable`), and pg-mem, whose
 * catalog cannot answer, reported `unreadable` rather than failing the report.
 * The catalog reads themselves are witnessed on real Postgres by
 * `adr1185-isolation-posture-postgres-live`.
 *
 * Sabotage witnesses (2026-11-30): testing `p.bypassRls` before `p.superuser`
 * in the check → "superuser wins over BYPASSRLS" red; removing the SQLite
 * adapter's `dbIsolationPosture` → "SQLite implements the probe" red;
 * putting the driver error back into `params` and `detail` → "an unreadable
 * catalog" red.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  return { pgMemAdapters: newDb().adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import { openStorage } from '../src/storage/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { DbIsolationPosture, DbIsolationTable } from '../src/storage/isolationPosture.js';
import { buildDataHealthReport, dbIsolationPostureCheck } from '../src/features/data-health/service.js';
import { rlsTablesFor } from '../src/storage/postgres/rlsShapeMap.js';

const table = (name: string, over: Partial<DbIsolationTable> = {}): DbIsolationTable =>
  ({ table: name, owner: 'app', ownedByLogin: true, rowSecurity: false, forceRowSecurity: false, ...over });

const reading = (over: Partial<Extract<DbIsolationPosture, { observable: true }>> = {}): DbIsolationPosture => ({
  backend: 'postgres', observable: true, role: 'app', superuser: false, bypassRls: false, inherit: true,
  serverVersion: '15.20', tables: [table('runs'), table('events', { ownedByLogin: false, owner: 'openwop_owner' })],
  missingTables: [], unmappedTables: 0, ...over,
});

const from = (p: DbIsolationPosture) => ({ dbIsolationPosture: async () => p });

describe('ADR 1185 ISO-12 — db-isolation-posture check codes', () => {
  it('an ordinary login is info: observed, with counts and no attention', async () => {
    const c = await dbIsolationPostureCheck(from(reading({ tables: [table('runs'), table('events', { ownedByLogin: false, owner: 'x', rowSecurity: true, forceRowSecurity: true })] })));
    expect(c).toMatchObject({ id: 'db-isolation-posture', status: 'info', code: 'observed', params: { role: 'app', tables: 2, owned: 1, rls: 1, force: 1, inherit: 1, missing: 0, unmapped: 0 } });
    expect(c.detail).toContain('owns 1 of 2 mapped table(s)');
  });

  it('a superuser is attention, and superuser wins over BYPASSRLS', async () => {
    const c = await dbIsolationPostureCheck(from(reading({ superuser: true, bypassRls: true })));
    expect(c).toMatchObject({ status: 'attention', code: 'superuser', params: { role: 'app' } });
    expect(c.action).toBeTruthy();
  });

  it('a BYPASSRLS login is attention: bypassrls', async () => {
    const c = await dbIsolationPostureCheck(from(reading({ bypassRls: true })));
    expect(c).toMatchObject({ status: 'attention', code: 'bypassrls' });
    expect(c.action).toContain('ALTER ROLE "app" NOBYPASSRLS;');
  });

  it('missing mapped tables are counted and named in the detail', async () => {
    const c = await dbIsolationPostureCheck(from(reading({ missingTables: ['runs'], inherit: false })));
    expect(c).toMatchObject({ code: 'observed', params: { missing: 1, inherit: 0 } });
    expect(c.detail).toContain('1 mapped table(s) are missing');
    expect(c.detail).toContain('does not inherit');
  });

  it('unmapped tables are counted and named in the detail', async () => {
    const c = await dbIsolationPostureCheck(from(reading({ unmappedTables: 3 })));
    expect(c).toMatchObject({ code: 'observed', params: { unmapped: 3 } });
    expect(c.detail).toContain('3 table(s) in the schema are not in the RLS shape map.');
  });

  it('an unreadable catalog is unknown: unreadable, never ok', async () => {
    const c = await dbIsolationPostureCheck(from({ backend: 'postgres', observable: false, error: 'permission denied for pg_roles at db.internal:5432' }));
    expect(c).toMatchObject({ status: 'unknown', code: 'unreadable', detail: 'The database catalog could not be read.' });
    // The driver's message goes to the server log only, never into the report.
    expect(JSON.stringify(c)).not.toContain('db.internal');
    expect(c.params).toBeUndefined();
  });

  it('SQLite, or a storage without the probe, is info: not-applicable', async () => {
    expect(await dbIsolationPostureCheck(from({ backend: 'sqlite' }))).toMatchObject({ status: 'info', code: 'not-applicable' });
    expect(await dbIsolationPostureCheck({})).toMatchObject({ status: 'info', code: 'not-applicable' });
  });
});

describe('ADR 1185 ISO-12 — both adapters implement the probe', () => {
  let sqlite: Storage;
  let pgmem: Storage;
  beforeAll(async () => {
    sqlite = await openStorage('memory://');
    pgmem = await openPostgresStorage('postgres://test/test');
  });
  afterAll(async () => {
    await sqlite.close();
    await pgmem.close();
  });

  it('SQLite implements the probe and reports sqlite', async () => {
    expect(typeof sqlite.dbIsolationPosture).toBe('function');
    expect(await sqlite.dbIsolationPosture!()).toEqual({ backend: 'sqlite' });
  });

  it('the Postgres adapter implements it; on pg-mem it is a reading or an unreadable catalog, never a throw', async () => {
    expect(typeof pgmem.dbIsolationPosture).toBe('function');
    const p = await pgmem.dbIsolationPosture!();
    expect(p.backend).toBe('postgres');
    if (p.backend === 'postgres' && p.observable) {
      // If pg-mem ever answers the catalog, the map must still match its tables.
      expect(p.tables.map((t) => t.table)).toEqual(rlsTablesFor('postgres'));
    } else if (p.backend === 'postgres') {
      expect(p.error.length).toBeGreaterThan(0);
    }
  });

  it('the Data Health report carries the check on SQLite', async () => {
    const r = await buildDataHealthReport({ storage: sqlite, env: {} });
    expect(r.checks.find((c) => c.id === 'db-isolation-posture')).toMatchObject({ status: 'info', code: 'not-applicable' });
  });
});
