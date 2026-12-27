/**
 * ADR 1203 (P1 / plan DOC-8) — the TEST-ONLY typed table and its contract spec.
 *
 * `typed_test_event` exists only in tests. Its DDL below is the fixture a
 * production table would put in a numbered migration in BOTH schemas (D2). It is
 * hand-written on purpose, not generated from the declaration: the parity test
 * (`adr1203-typed-table-parity.test.ts`) then checks two independent texts
 * against each other, which is the check a real migration will get.
 *
 * The contract spec runs against any `Storage` that has the fixture: SQLite and
 * pg-mem in the gate, real Postgres in the SEC-6 lane
 * (`adr1203-typed-tables-postgres-live.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import type { Storage } from '../../src/storage/storage.js';
import { TABLE_MAX_ID_LENGTH, type TableDialect } from '../../src/storage/typedTable.js';
import { defineTable, type TypedTable, type TypedTableSpec } from '../../src/host/typedTables.js';
import { initHostExtPersistence } from '../../src/host/hostExtPersistence.js';
import { countRetained, registerRetentionPurger, __resetRetentionPurgers } from '../../src/host/retentionPurger.js';

export interface TestEventRow {
  tenantId: string;
  id: string;
  orgId: string;
  ts: string;
  kind: string;
  amount?: number | null;
  flag?: boolean | null;
  body?: { label?: string } | null;
  tag?: string | null;
}

/** The second test-only table: declares `foldConflict: 'keep-destination'`,
 *  so the fold's declared-policy path is witnessed beside the `refuse`
 *  default of {@link TEST_TABLE}. */
export interface TestNoteRow {
  tenantId: string;
  id: string;
  note: string;
}

export const TEST_TABLE = 'typed_test_event';

export const TEST_TABLE_SPEC: TypedTableSpec<TestEventRow> = {
  name: TEST_TABLE,
  owner: 'test',
  description: 'ADR 1203 P1 test-only typed table. Exists only in tests.',
  pii: [],
  erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'test-only table' },
  columns: {
    orgId: { type: 'text' },
    ts: { type: 'timestamp', ordered: true },
    kind: { type: 'text' },
    // Nullable, so NOT ordered: an ordered column must be NOT NULL (D4).
    amount: { type: 'int', nullable: true },
    flag: { type: 'bool', nullable: true },
    body: {
      type: 'json', nullable: true,
      schema: { type: 'object', properties: { label: { type: 'string' } }, additionalProperties: false },
    },
    // A JSON scalar string: Postgres hands it back already parsed (T-2).
    tag: { type: 'json', nullable: true, schema: { type: 'string' } },
  },
  indexes: {
    typed_test_event_ts: ['ts', 'id'],
    typed_test_event_org_ts: ['orgId', 'ts', 'id'],
    typed_test_event_org_kind_ts: ['orgId', 'kind', 'ts', 'id'],
  },
  timeColumn: 'ts',
  orgColumn: 'orgId',
  maxPage: 50,
};

/** The fixture's DDL, as a migration would write it. */
export const TEST_TABLE_DDL: Readonly<Record<TableDialect, readonly string[]>> = {
  postgres: [
    `CREATE SEQUENCE typed_test_event_version_seq`,
    `CREATE TABLE typed_test_event (
       tenant_id TEXT NOT NULL,
       id TEXT NOT NULL,
       version BIGINT NOT NULL,
       created_at TIMESTAMPTZ NOT NULL,
       updated_at TIMESTAMPTZ NOT NULL,
       org_id TEXT NOT NULL,
       ts TIMESTAMPTZ NOT NULL,
       kind TEXT NOT NULL,
       amount BIGINT,
       flag BOOLEAN,
       body JSONB,
       tag JSONB,
       PRIMARY KEY (tenant_id, id)
     )`,
    `CREATE INDEX typed_test_event_ts ON typed_test_event (tenant_id, ts, id)`,
    `CREATE INDEX typed_test_event_org_ts ON typed_test_event (tenant_id, org_id, ts, id)`,
    `CREATE INDEX typed_test_event_org_kind_ts ON typed_test_event (tenant_id, org_id, kind, ts, id)`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS typed_table_seq (table_name TEXT PRIMARY KEY, last_version INTEGER NOT NULL)`,
    `CREATE TABLE typed_test_event (
       tenant_id TEXT NOT NULL,
       id TEXT NOT NULL,
       version INTEGER NOT NULL,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       org_id TEXT NOT NULL,
       ts TEXT NOT NULL,
       kind TEXT NOT NULL,
       amount INTEGER,
       flag INTEGER,
       body TEXT,
       tag TEXT,
       PRIMARY KEY (tenant_id, id)
     )`,
    `CREATE INDEX typed_test_event_ts ON typed_test_event (tenant_id, ts, id)`,
    `CREATE INDEX typed_test_event_org_ts ON typed_test_event (tenant_id, org_id, ts, id)`,
    `CREATE INDEX typed_test_event_org_kind_ts ON typed_test_event (tenant_id, org_id, kind, ts, id)`,
  ],
};

export function testTable(storage: Storage): TypedTable<TestEventRow> {
  return defineTable<TestEventRow>(TEST_TABLE_SPEC, { storage: () => storage });
}

export const TEST_NOTE_TABLE = 'typed_test_note';

export const TEST_NOTE_SPEC: TypedTableSpec<TestNoteRow> = {
  name: TEST_NOTE_TABLE,
  owner: 'test',
  description: 'ADR 1203 test-only typed table with a declared keep-destination fold policy.',
  pii: [],
  erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'test-only table' },
  columns: { note: { type: 'text' } },
  foldConflict: 'keep-destination',
};

export const TEST_NOTE_DDL: Readonly<Record<TableDialect, readonly string[]>> = {
  postgres: [
    `CREATE SEQUENCE typed_test_note_version_seq`,
    `CREATE TABLE typed_test_note (
       tenant_id TEXT NOT NULL, id TEXT NOT NULL, version BIGINT NOT NULL,
       created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
       note TEXT NOT NULL, PRIMARY KEY (tenant_id, id)
     )`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS typed_table_seq (table_name TEXT PRIMARY KEY, last_version INTEGER NOT NULL)`,
    `CREATE TABLE typed_test_note (
       tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       note TEXT NOT NULL, PRIMARY KEY (tenant_id, id)
     )`,
  ],
};

export function testNoteTable(storage: Storage): TypedTable<TestNoteRow> {
  return defineTable<TestNoteRow>(TEST_NOTE_SPEC, { storage: () => storage });
}

/** ADR 1222 D6 (REF-6) — two test-only tables joined by declared references:
 *  the child's `parentId` cascades and its `linkId` unlinks (each a database
 *  foreign key), its `keepId` is a `keep` reference to the parent and its
 *  `contactId` points at a catalog namespace (neither has a key). */
export interface TestParentRow { tenantId: string; id: string; label: string }
export interface TestChildRow { tenantId: string; id: string; parentId: string; linkId?: string | null; keepId?: string | null; contactId?: string | null }

export const TEST_PARENT_TABLE = 'typed_test_parent';
export const TEST_CHILD_TABLE = 'typed_test_child';

export const TEST_PARENT_SPEC: TypedTableSpec<TestParentRow> = {
  name: TEST_PARENT_TABLE,
  owner: 'test',
  description: 'ADR 1222 D6 test-only parent of typed_test_child.',
  pii: [],
  erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'test-only table' },
  columns: { label: { type: 'text' } },
};

export const TEST_CHILD_SPEC: TypedTableSpec<TestChildRow> = {
  name: TEST_CHILD_TABLE,
  owner: 'test',
  description: 'ADR 1222 D6 test-only child: one cascade key, one unlink key, a keep reference and a catalog reference.',
  pii: [],
  erasure: 'not-subject-keyed',
  retention: { kind: 'permanent', reason: 'test-only table' },
  columns: {
    parentId: { type: 'text' },
    linkId: { type: 'text', nullable: true },
    keepId: { type: 'text', nullable: true },
    contactId: { type: 'text', nullable: true },
  },
  indexes: { typed_test_child_parent: ['parentId', 'id'], typed_test_child_link: ['linkId', 'id'] },
  references: {
    parentId: { target: 'table:typed_test_parent', onDelete: 'cascade' },
    linkId: { target: 'table:typed_test_parent', onDelete: 'unlink' },
    keepId: { target: 'table:typed_test_parent', onDelete: 'keep' },
    contactId: { target: 'crm:contact', onDelete: 'unlink' },
  },
};

const CHILD_FKS = `,
       CONSTRAINT typed_test_child_parent_id_fk FOREIGN KEY (tenant_id, parent_id) REFERENCES typed_test_parent (tenant_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
       CONSTRAINT typed_test_child_link_id_fk FOREIGN KEY (tenant_id, link_id) REFERENCES typed_test_parent (tenant_id, id) DEFERRABLE INITIALLY DEFERRED`;

/** The creating migrations a production pair would ship (D2), keys included (D6).
 *  pg-mem cannot parse `DEFERRABLE INITIALLY DEFERRED`; {@link forPgMem} drops it. */
export const TEST_REF_DDL: Readonly<Record<TableDialect, readonly string[]>> = {
  postgres: [
    `CREATE SEQUENCE typed_test_parent_version_seq`,
    `CREATE TABLE typed_test_parent (
       tenant_id TEXT NOT NULL, id TEXT NOT NULL, version BIGINT NOT NULL,
       created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
       label TEXT NOT NULL, PRIMARY KEY (tenant_id, id)
     )`,
    `CREATE SEQUENCE typed_test_child_version_seq`,
    `CREATE TABLE typed_test_child (
       tenant_id TEXT NOT NULL, id TEXT NOT NULL, version BIGINT NOT NULL,
       created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
       parent_id TEXT NOT NULL, link_id TEXT, keep_id TEXT, contact_id TEXT,
       PRIMARY KEY (tenant_id, id)${CHILD_FKS}
     )`,
    `CREATE INDEX typed_test_child_parent ON typed_test_child (tenant_id, parent_id, id)`,
    `CREATE INDEX typed_test_child_link ON typed_test_child (tenant_id, link_id, id)`,
  ],
  sqlite: [
    `CREATE TABLE IF NOT EXISTS typed_table_seq (table_name TEXT PRIMARY KEY, last_version INTEGER NOT NULL)`,
    `CREATE TABLE typed_test_parent (
       tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       label TEXT NOT NULL, PRIMARY KEY (tenant_id, id)
     )`,
    `CREATE TABLE typed_test_child (
       tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
       parent_id TEXT NOT NULL, link_id TEXT, keep_id TEXT, contact_id TEXT,
       PRIMARY KEY (tenant_id, id)${CHILD_FKS}
     )`,
    `CREATE INDEX typed_test_child_parent ON typed_test_child (tenant_id, parent_id, id)`,
    `CREATE INDEX typed_test_child_link ON typed_test_child (tenant_id, link_id, id)`,
  ],
};

/** pg-mem's parser refuses `DEFERRABLE INITIALLY DEFERRED`: the keys go in
 *  without it there, and the deferral is checked on SQLite and real Postgres. */
export const forPgMem = (sql: string): string => sql.replace(/ DEFERRABLE INITIALLY DEFERRED/g, '');

export function testParentTable(storage: Storage): TypedTable<TestParentRow> {
  return defineTable<TestParentRow>(TEST_PARENT_SPEC, { storage: () => storage });
}
export function testChildTable(storage: Storage): TypedTable<TestChildRow> {
  return defineTable<TestChildRow>(TEST_CHILD_SPEC, { storage: () => storage });
}

const iso = (min: number): string => new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString();

/** The ADR 1203 P13 contract spec, for one backend. `uniq` keeps tenants
 *  distinct when the spec runs twice against one database. */
export function typedTableContract(name: string, getStorage: () => Storage, uniq = ''): void {
  const T = (t: string): string => `${t}${uniq}-${name}`;

  describe(`typed tables contract (${name})`, () => {
    it('round-trips every column type, and the adapter writes version and timestamps', async () => {
      const t = testTable(getStorage());
      const w = await t.insert({ tenantId: T('rt'), id: 'e1', orgId: 'o1', ts: '2026-01-01T00:00:00Z', kind: 'view', amount: 2 ** 53 - 1, flag: true, body: { label: 'nul\u0000 and lone \ud800' } });
      expect(w).not.toBeNull();
      const r = await t.get(T('rt'), 'e1');
      expect(r).toEqual(w);
      expect(r!.ts).toBe('2026-01-01T00:00:00.000Z');
      expect(r!.amount).toBe(2 ** 53 - 1);
      expect(r!.flag).toBe(true);
      expect(r!.body).toEqual({ label: 'nul\ufffd and lone \ufffd' });
      expect(typeof r!.version).toBe('number');
      expect(r!.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(r!.updatedAt).toBe(r!.createdAt);
      const n = await t.insert({ tenantId: T('rt'), id: 'e2', orgId: 'o1', ts: iso(1), kind: 'view', amount: null, flag: false, body: null });
      expect(n).toMatchObject({ amount: null, flag: false, body: null });
    });

    it('refuses bad rows: unknown field, wrong type, int over 2^53 - 1, missing NOT NULL, tenant in the id, bad tenant', async () => {
      const t = testTable(getStorage());
      const base = { tenantId: T('bad'), id: 'x', orgId: 'o', ts: iso(0), kind: 'k' };
      await expect(t.insert({ ...base, nope: 1 } as TestEventRow)).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, amount: 2 ** 53 })).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, amount: 1.5 })).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, ts: 'not a date' })).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, kind: undefined as unknown as string })).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, id: `${T('bad')}:x` })).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, tenantId: '' })).rejects.toThrow(/table_tenant_invalid/);
      await expect(t.insert({ ...base, tenantId: 'a::b' })).rejects.toThrow(/table_tenant_invalid/);
      await expect(t.get('', 'x')).rejects.toThrow(/table_tenant_invalid/);
      // Ids (TT-1): no tenant separator, no control character, bounded length.
      await expect(t.insert({ ...base, id: 'other-tenant::x' })).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, id: 'a\u0000b' })).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, id: 'x'.repeat(TABLE_MAX_ID_LENGTH + 1) })).rejects.toThrow(/table_row_invalid/);
      expect(await t.count(T('bad'))).toBe(0);
    });

    it('enforces the json column schema on write, and refuses a tenant or org key at any depth (T-1, D3)', async () => {
      const t = testTable(getStorage());
      const base = { tenantId: T('json'), id: 'j', orgId: 'o', ts: iso(0), kind: 'k' };
      // The fixture schema closes `body` to { label: string }.
      await expect(t.insert({ ...base, body: { label: 'x', tenantId: 'y' } as TestEventRow['body'] })).rejects.toThrow(/table_row_invalid/);
      await expect(t.insert({ ...base, body: { label: 5 } as never })).rejects.toThrow(/table_row_invalid.*declared schema/);
      await expect(t.insert({ ...base, tag: 7 as never })).rejects.toThrow(/table_row_invalid.*declared schema/);
      // At any depth, even where a schema would admit it: a hand-built def.
      const open = { ...t.def, columns: t.def.columns.map((c) => (c.field === 'body' ? { ...c, schema: { type: 'object' } } : c)) };
      await expect(getStorage().tableInsert(open, { ...base, body: { nested: [{ orgId: 'o2' }] } })).rejects.toThrow(/tenant key at '\/nested\/0\/orgId'/);
      expect(await t.count(T('json'))).toBe(0);
      expect(await t.insert({ ...base, body: { label: 'ok' } })).toMatchObject({ body: { label: 'ok' } });
    });

    it('round-trips JSON scalar strings exactly (T-2)', async () => {
      const t = testTable(getStorage());
      for (const [id, tag] of [['s1', 'abc'], ['s2', '123'], ['s3', 'true'], ['s4', '']] as const) {
        const w = await t.insert({ tenantId: T('scalar'), id, orgId: 'o', ts: iso(0), kind: 'k', tag });
        expect(w!.tag).toBe(tag);
        expect((await t.get(T('scalar'), id))!.tag).toBe(tag);
      }
      const page = await t.query(T('scalar'), { limit: 10 });
      expect(page.rows.map((r) => r.tag)).toEqual(['abc', '123', 'true', '']);
    });

    it('insert without an id gets a generated, opaque one (D5)', async () => {
      const t = testTable(getStorage());
      const a = await t.insert({ tenantId: T('gen'), orgId: 'o', ts: iso(0), kind: 'k' });
      const b = await t.insert({ tenantId: T('gen'), orgId: 'o', ts: iso(0), kind: 'k' });
      expect(a!.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(b!.id).not.toBe(a!.id);
      expect((await t.get(T('gen'), a!.id))!.id).toBe(a!.id);
    });

    it('isolates tenants: no read, count, query, write or delete crosses a tenant', async () => {
      const t = testTable(getStorage());
      await t.insert({ tenantId: T('iso-a'), id: 'same', orgId: 'o', ts: iso(0), kind: 'a' });
      await t.insert({ tenantId: T('iso-b'), id: 'same', orgId: 'o', ts: iso(0), kind: 'b' });
      expect((await t.get(T('iso-a'), 'same'))!.kind).toBe('a');
      expect((await t.get(T('iso-b'), 'same'))!.kind).toBe('b');
      expect(await t.get(T('iso-c'), 'same')).toBeNull();
      expect(await t.count(T('iso-a'))).toBe(1);
      expect((await t.query(T('iso-a'), { limit: 10 })).rows.map((r) => r.kind)).toEqual(['a']);
      expect(await t.delete(T('iso-c'), 'same')).toBe(false);
      expect(await t.put({ tenantId: T('iso-c'), id: 'same', orgId: 'o', ts: iso(0), kind: 'c' }, { expectedVersion: 1 })).toBeNull();
      expect(await t.count(T('iso-c'))).toBe(0);
      expect(await t.delete(T('iso-a'), 'same')).toBe(true);
      expect((await t.get(T('iso-b'), 'same'))!.kind).toBe('b');
    });

    it('insert is insert-if-absent and a lost insert writes nothing', async () => {
      const t = testTable(getStorage());
      const first = await t.insert({ tenantId: T('ins'), id: 'e', orgId: 'o', ts: iso(0), kind: 'first' });
      expect(await t.insert({ tenantId: T('ins'), id: 'e', orgId: 'o', ts: iso(0), kind: 'second' })).toBeNull();
      expect(await t.get(T('ins'), 'e')).toEqual(first);
    });

    it('version CAS: a stale swap loses and writes nothing; delete and recreate never reuses a version (D6)', async () => {
      const t = testTable(getStorage());
      const v1 = (await t.insert({ tenantId: T('cas'), id: 'e', orgId: 'o', ts: iso(0), kind: 'k1' }))!;
      const v2 = (await t.put({ tenantId: T('cas'), id: 'e', orgId: 'o', ts: iso(0), kind: 'k2' }, { expectedVersion: v1.version }))!;
      expect(v2.version).toBeGreaterThan(v1.version);
      expect(v2.createdAt).toBe(v1.createdAt);
      // Stale swap: loses, nothing written.
      expect(await t.put({ tenantId: T('cas'), id: 'e', orgId: 'o', ts: iso(0), kind: 'stale' }, { expectedVersion: v1.version })).toBeNull();
      expect(await t.get(T('cas'), 'e')).toEqual(v2);
      // A swap of an absent row loses.
      expect(await t.put({ tenantId: T('cas'), id: 'absent', orgId: 'o', ts: iso(0), kind: 'k' }, { expectedVersion: v1.version })).toBeNull();
      expect(await t.get(T('cas'), 'absent')).toBeNull();
      // A stale versioned delete loses; the current one wins.
      expect(await t.delete(T('cas'), 'e', { expectedVersion: v1.version })).toBe(false);
      expect(await t.delete(T('cas'), 'e', { expectedVersion: v2.version })).toBe(true);
      // ABA: the recreated row's version is past every version it had, so a
      // swap holding a version from before the delete cannot win.
      const v3 = (await t.insert({ tenantId: T('cas'), id: 'e', orgId: 'o', ts: iso(0), kind: 'k3' }))!;
      expect(v3.version).toBeGreaterThan(v2.version);
      expect(await t.put({ tenantId: T('cas'), id: 'e', orgId: 'o', ts: iso(0), kind: 'aba' }, { expectedVersion: v1.version })).toBeNull();
      expect(await t.put({ tenantId: T('cas'), id: 'e', orgId: 'o', ts: iso(0), kind: 'aba' }, { expectedVersion: v2.version })).toBeNull();
      // Upsert without a version always writes and bumps.
      const v4 = (await t.put({ tenantId: T('cas'), id: 'e', orgId: 'o', ts: iso(0), kind: 'k4' }))!;
      expect(v4.version).toBeGreaterThan(v3.version);
      expect(v4.createdAt).toBe(v3.createdAt);
    });

    it('keyset paging returns every row once, in order, both directions, and refuses a foreign cursor', async () => {
      const t = testTable(getStorage());
      // Ties on ts force the id tiebreak.
      for (let i = 0; i < 23; i++) {
        await t.insert({ tenantId: T('page'), id: `e${String(i).padStart(2, '0')}`, orgId: i % 2 ? 'odd' : 'even', ts: iso(Math.floor(i / 3)), kind: 'k' });
      }
      const walk = async (q: { direction?: 'asc' | 'desc'; where?: { orgId: string } }): Promise<string[]> => {
        const ids: string[] = [];
        let after: string | undefined;
        for (let guard = 0; guard < 20; guard++) {
          const page = await t.query(T('page'), { ...q, orderBy: 'ts', limit: 5, ...(after ? { after } : {}) });
          ids.push(...page.rows.map((r) => r.id));
          if (!page.next) return ids;
          after = page.next;
        }
        throw new Error('paging did not end');
      };
      const asc = await walk({});
      expect(asc).toHaveLength(23);
      expect(new Set(asc).size).toBe(23);
      expect(asc).toEqual([...asc].sort());
      const desc = await walk({ direction: 'desc' });
      expect(desc).toEqual([...asc].reverse());
      const even = await walk({ where: { orgId: 'even' } });
      expect(even).toEqual(asc.filter((id) => Number(id.slice(1)) % 2 === 0));
      // Range on the order column.
      const ranged = await t.query(T('page'), { range: { field: 'ts', gte: iso(2), lt: iso(4) }, limit: 50 });
      expect(ranged.rows.map((r) => r.id)).toEqual(['e06', 'e07', 'e08', 'e09', 'e10', 'e11']);
      expect(await t.count(T('page'), { range: { field: 'ts', lt: iso(2) } })).toBe(6);
      expect(await t.count(T('page'), { where: { orgId: 'odd' } })).toBe(11);
      // By id.
      const byId = await t.query(T('page'), { limit: 50 });
      expect(byId.rows.map((r) => r.id)).toEqual(asc);
      const p1 = await t.query(T('page'), { limit: 5 });
      await expect(t.query(T('page'), { orderBy: 'ts', after: p1.next!, limit: 5 })).rejects.toThrow(/table_query_invalid/);
      await expect(t.query(T('page'), { after: 'garbage', limit: 5 })).rejects.toThrow(/table_query_invalid/);
    });

    it('refuses query shapes no declared index serves, and shapes outside the closed world', async () => {
      const t = testTable(getStorage());
      const tn = T('shape');
      // where kind alone: no index leads with kind.
      await expect(t.query(tn, { where: { kind: 'k' }, limit: 5 })).rejects.toThrow(/table_query_unindexed/);
      // where orgId ordered by id: no (org_id, id) index.
      await expect(t.query(tn, { where: { orgId: 'o' }, limit: 5 })).rejects.toThrow(/table_query_unindexed/);
      // range on updatedAt: ordered, but no index leads with it.
      await expect(t.query(tn, { range: { field: 'updatedAt', gte: iso(0) }, limit: 5 })).rejects.toThrow(/table_query_unindexed/);
      // range on amount: nullable, so not ordered.
      await expect(t.query(tn, { range: { field: 'amount', gte: 1 }, limit: 5 })).rejects.toThrow(/table_query_invalid/);
      await expect(t.count(tn, { where: { kind: 'k' } })).rejects.toThrow(/table_query_unindexed/);
      // where orgId + kind ordered by ts: served.
      await expect(t.query(tn, { where: { orgId: 'o', kind: 'k' }, orderBy: 'ts', limit: 5 })).resolves.toEqual({ rows: [], next: null });
      // Not ordered / json / limits / unknown field / range without its order.
      await expect(t.query(tn, { orderBy: 'kind', limit: 5 })).rejects.toThrow(/table_query_invalid/);
      await expect(t.query(tn, { where: { body: 'x' } as never, limit: 5 })).rejects.toThrow(/table_query_invalid/);
      await expect(t.query(tn, { limit: 0 })).rejects.toThrow(/table_query_invalid/);
      await expect(t.query(tn, { limit: 51 })).rejects.toThrow(/table_query_invalid/);
      await expect(t.query(tn, { where: { nope: 'x' } as never, limit: 5 })).rejects.toThrow(/table_query_invalid/);
      await expect(t.query(tn, { range: { field: 'ts', gte: iso(0) }, orderBy: 'id', limit: 5 })).rejects.toThrow(/table_query_invalid/);
    });

    it('purgeBefore ages out strictly older rows of one tenant in bounded batches; a dry run counts and deletes nothing', async () => {
      const s = getStorage();
      const t = testTable(s);
      for (let i = 0; i < 12; i++) await t.insert({ tenantId: T('purge'), id: `p${i}`, orgId: 'o', ts: iso(i), kind: 'k' });
      await t.insert({ tenantId: T('purge-other'), id: 'p0', orgId: 'o', ts: iso(0), kind: 'k' });

      initHostExtPersistence(s); // the dry run reads the tenant's legal hold
      __resetRetentionPurgers();
      registerRetentionPurger({ feature: 'typed-test', dryRun: 'rows-by-age', purge: (tenant, _c, cutoff) => t.purgeBefore(tenant, cutoff, { batch: 4 }) });
      const dry = await countRetained(T('purge'), 'internal', iso(10));
      __resetRetentionPurgers();
      expect(dry).toEqual([{ feature: 'typed-test', counted: true, wouldDelete: 10 }]);
      expect(await t.count(T('purge'))).toBe(12);

      // A single bounded statement deletes at most its limit, oldest first.
      expect(await s.tablePurgeBefore(t.def, T('purge'), iso(10), { limit: 3 })).toBe(3);
      expect(await t.get(T('purge'), 'p0')).toBeNull();
      expect(await t.get(T('purge'), 'p3')).not.toBeNull();
      // The handle loops batches until done; `=` cutoff is retained.
      expect(await t.purgeBefore(T('purge'), iso(10), { batch: 4 })).toEqual({ deleted: 7 });
      expect((await t.query(T('purge'), { orderBy: 'ts', limit: 50 })).rows.map((r) => r.id)).toEqual(['p10', 'p11']);
      expect(await t.count(T('purge-other'))).toBe(1);
    });

    it('delete fires onDeleted only when a row was removed', async () => {
      const seen: string[] = [];
      const s = getStorage();
      const t = defineTable<TestEventRow>({ ...TEST_TABLE_SPEC, onDeleted: async (tn, id) => { seen.push(`${tn}/${id}`); } }, { storage: () => s });
      await t.insert({ tenantId: T('hook'), id: 'h', orgId: 'o', ts: iso(0), kind: 'k' });
      expect(await t.delete(T('hook'), 'missing')).toBe(false);
      expect(await t.delete(T('hook'), 'h')).toBe(true);
      expect(seen).toEqual([`${T('hook')}/h`]);
    });

    it('grade-data T-8: onDeleted belongs to the table, so a second handle without it still fires it', async () => {
      const seen: string[] = [];
      const s = getStorage();
      defineTable<TestEventRow>({ ...TEST_TABLE_SPEC, onDeleted: async (tn, id) => { seen.push(`${tn}/${id}`); } }, { storage: () => s });
      const other = defineTable<TestEventRow>(TEST_TABLE_SPEC, { storage: () => s }); // identical declaration, no hook
      await other.insert({ tenantId: T('hook2'), id: 'h2', orgId: 'o', ts: iso(0), kind: 'k' });
      expect(await other.delete(T('hook2'), 'h2')).toBe(true);
      expect(seen).toEqual([`${T('hook2')}/h2`]);
    });

    it('tenant teardown and the tenant fold reach the table through introspection (D5)', async () => {
      const s = getStorage();
      const t = testTable(s);
      await t.insert({ tenantId: T('fold-from'), id: 'f1', orgId: 'o', ts: iso(0), kind: 'k' });
      await t.insert({ tenantId: T('fold-from'), id: 'f2', orgId: 'o', ts: iso(1), kind: 'k' });
      await t.insert({ tenantId: T('fold-to'), id: 'f9', orgId: 'o', ts: iso(2), kind: 'k' });
      const folded = await s.reassignTenant(T('fold-from'), T('fold-to'));
      expect(folded.tables[TEST_TABLE]).toBe(2);
      expect(await t.count(T('fold-from'))).toBe(0);
      expect((await t.query(T('fold-to'), { limit: 10 })).rows.map((r) => r.id)).toEqual(['f1', 'f2', 'f9']);

      await t.insert({ tenantId: T('fold-keep'), id: 'k', orgId: 'o', ts: iso(0), kind: 'k' });
      await s.deleteAllTenantData(T('fold-to'));
      expect(await t.count(T('fold-to'))).toBe(0);
      expect(await t.count(T('fold-keep'))).toBe(1);
    });

    it('ADR 1222 D6: a typed-table key refuses a cross-tenant reference, cascades and unlinks as declared, and the fold moves parent and child together', async () => {
      const s = getStorage();
      const parent = testParentTable(s);
      const child = testChildTable(s);
      await parent.insert({ tenantId: T('fk-a'), id: 'p1', label: 'a' });
      await parent.insert({ tenantId: T('fk-a'), id: 'p2', label: 'b' });
      // pg-mem raises a key refusal with no SQLSTATE or constraint name, so the
      // adapter (strict: 23503 on a known key) passes it through unmapped there.
      const refused = name === 'pg-mem' ? /violates foreign key constraint/ : /table_reference_violated/;
      // The key is (tenant_id, parent_id): another tenant cannot name this parent.
      await expect(child.insert({ tenantId: T('fk-b'), id: 'c0', parentId: 'p1' })).rejects.toThrow(refused);
      expect(await child.count(T('fk-b'))).toBe(0);
      // keep and catalog references have no key: a dangling keepId is accepted.
      await child.insert({ tenantId: T('fk-a'), id: 'c1', parentId: 'p1', linkId: 'p2', keepId: 'gone', contactId: 'crm-x' });
      // unlink is NO ACTION: p2 cannot go while c1 links it ...
      await expect(parent.delete(T('fk-a'), 'p2')).rejects.toThrow(refused);
      expect(await parent.get(T('fk-a'), 'p2')).not.toBeNull();
      // ... and can once the link is cleared, which the delete engine does first.
      await child.put({ tenantId: T('fk-a'), id: 'c1', parentId: 'p1', linkId: null, keepId: 'gone', contactId: 'crm-x' });
      expect(await parent.delete(T('fk-a'), 'p2')).toBe(true);
      // cascade: the parent's delete takes the child with it.
      expect(await parent.delete(T('fk-a'), 'p1')).toBe(true);
      expect(await child.get(T('fk-a'), 'c1')).toBeNull();
      // pg-mem cannot hold a deferred key, so either table order breaks a key
      // mid-fold there; SQLite and real Postgres run the fold half.
      if (name === 'pg-mem') return;
      await parent.insert({ tenantId: T('fkf-from'), id: 'p', label: 'x' });
      await child.insert({ tenantId: T('fkf-from'), id: 'c', parentId: 'p' });
      await s.reassignTenant(T('fkf-from'), T('fkf-to'));
      expect(await parent.count(T('fkf-to'))).toBe(1);
      expect(await child.get(T('fkf-to'), 'c')).toMatchObject({ parentId: 'p' });
      expect(await child.count(T('fkf-from'))).toBe(0);
    });

    it('a fold id collision never silently deletes the source row: the default refuses and moves nothing (T-4/TT-1, D5)', async () => {
      const s = getStorage();
      const t = testTable(s);
      await t.insert({ tenantId: T('clash-from'), id: 'f1', orgId: 'o', ts: iso(0), kind: 'source' });
      await t.insert({ tenantId: T('clash-from'), id: 'f2', orgId: 'o', ts: iso(1), kind: 'source' });
      await t.insert({ tenantId: T('clash-to'), id: 'f1', orgId: 'o', ts: iso(0), kind: 'destination' });
      await expect(s.reassignTenant(T('clash-from'), T('clash-to'))).rejects.toThrow(/table_fold_conflict/);
      // Rolled back: both source rows still under the source, the destination untouched.
      expect((await t.get(T('clash-from'), 'f1'))!.kind).toBe('source');
      expect(await t.count(T('clash-from'))).toBe(2);
      expect((await t.get(T('clash-to'), 'f1'))!.kind).toBe('destination');
      expect(await t.count(T('clash-to'))).toBe(1);
      // Clear the clash so the source can fold later in this spec's database.
      await t.delete(T('clash-from'), 'f1');
    });

    it("a table that declares foldConflict 'keep-destination' keeps the destination's row and counts it (D5)", async () => {
      const s = getStorage();
      const t = testTable(s);
      const n = testNoteTable(s);
      await n.insert({ tenantId: T('keep-from'), id: 'n1', note: 'source' });
      await n.insert({ tenantId: T('keep-from'), id: 'n2', note: 'source only' });
      await n.insert({ tenantId: T('keep-to'), id: 'n1', note: 'destination' });
      const folded = await s.reassignTenant(T('keep-from'), T('keep-to'));
      expect(folded.foldCollisions?.[TEST_NOTE_TABLE]).toBe(1);
      expect(folded.tables[TEST_NOTE_TABLE]).toBe(1);
      expect((await n.get(T('keep-to'), 'n1'))!.note).toBe('destination');
      expect((await n.get(T('keep-to'), 'n2'))!.note).toBe('source only');
      expect(await n.count(T('keep-from'))).toBe(0);
      expect(await t.count(T('keep-from'))).toBe(0);
    });
  });
}
