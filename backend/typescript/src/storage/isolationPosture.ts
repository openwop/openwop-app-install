/**
 * ADR 1185 ISO-12 (observe half) — what the database login can do to tenant
 * isolation, read from the catalog. READ-ONLY: two catalog queries, no DDL, no
 * setting changed, no table row read.
 *
 * Why it exists before any policy does: row-level security never applies to a
 * superuser or a `BYPASSRLS` role, and without `FORCE` a table's owner bypasses
 * its own policies (ADR 1185 D4). On most installs the DSN's login ran the
 * migrations, so it owns every table. An operator can see and fix that posture
 * now, before ISO-6b puts a shadow policy on anything, and the later
 * `rls-shadow` check can report `not-observable` from the same reading.
 *
 * Both adapters implement it (`Storage.dbIsolationPosture`): Postgres reads the
 * catalog; SQLite (and `memory://`, which is SQLite) reports `sqlite`, because it
 * has no row-level security and isolation there is app-layer only.
 */
import type { Pool } from 'pg';
import { rlsTablesFor } from './postgres/rlsShapeMap.js';

export interface DbIsolationTable {
  table: string;
  owner: string;
  /**
   * The login has the owner's privileges: it IS the owner, or it is a member of
   * the owning role with INHERIT (`pg_has_role(current_user, relowner, 'USAGE')`).
   * Either way it bypasses the table's policies unless the table has FORCE.
   * A superuser has every role's privileges, so it reads true everywhere.
   */
  ownedByLogin: boolean;
  rowSecurity: boolean;
  forceRowSecurity: boolean;
}

export type DbIsolationPosture =
  | { backend: 'sqlite' }
  | { backend: 'postgres'; observable: false; error: string }
  | {
      backend: 'postgres';
      observable: true;
      role: string;
      superuser: boolean;
      bypassRls: boolean;
      /** `rolinherit`: the login gets the privileges of roles it is a member of without SET ROLE. */
      inherit: boolean;
      serverVersion: string;
      /** Every table the RLS shape map names for Postgres, as found. */
      tables: DbIsolationTable[];
      /** Mapped tables this database does not have. */
      missingTables: string[];
      /** How many tables in the app's schema the map does not name (pgvector stores, operator tables, …). */
      unmappedTables: number;
    };

export async function readPgIsolationPosture(q: Pool): Promise<DbIsolationPosture> {
  try {
    const roles = await q.query<{ role: string; rolsuper: boolean; rolbypassrls: boolean; rolinherit: boolean; server_version: string }>(
      `SELECT current_user::text AS role, r.rolsuper, r.rolbypassrls, r.rolinherit,
              current_setting('server_version') AS server_version
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    const me = roles.rows[0];
    if (!me || typeof me.role !== 'string') {
      return { backend: 'postgres', observable: false, error: 'pg_roles has no row for the current user' };
    }
    // `owns` is the EFFECTIVE owner test, not a name match: a login that is an
    // INHERIT member of the owning role gets the owner's privileges, so it
    // bypasses the table's policies exactly as the owner does.
    const rels = await q.query<{ relname: string; owner: string; owns: boolean; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relname::text AS relname, pg_get_userbyid(c.relowner)::text AS owner,
              pg_has_role(current_user, c.relowner, 'USAGE') AS owns,
              c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname = current_schema()`,
    );
    const found = new Map(rels.rows.map((r) => [r.relname, r]));
    const mapped = rlsTablesFor('postgres');
    const mappedSet = new Set(mapped);
    const tables: DbIsolationTable[] = [];
    const missingTables: string[] = [];
    for (const t of mapped) {
      const r = found.get(t);
      if (!r) { missingTables.push(t); continue; }
      tables.push({
        table: t, owner: r.owner, ownedByLogin: r.owns === true,
        rowSecurity: r.relrowsecurity === true, forceRowSecurity: r.relforcerowsecurity === true,
      });
    }
    return {
      backend: 'postgres', observable: true,
      role: me.role, superuser: me.rolsuper === true, bypassRls: me.rolbypassrls === true, inherit: me.rolinherit === true,
      serverVersion: String(me.server_version),
      tables, missingTables,
      unmappedTables: rels.rows.filter((r) => !mappedSet.has(r.relname)).length,
    };
  } catch (err) {
    // A catalog this backend cannot answer (pg-mem, a proxy, a restricted role).
    return { backend: 'postgres', observable: false, error: err instanceof Error ? err.message : String(err) };
  }
}
