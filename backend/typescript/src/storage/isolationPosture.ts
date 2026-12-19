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
import { readAmbientMarker, readOtherLogins } from './rlsEnforce.js';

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
  /** The ENFORCING policy (`openwop_tenant`) is on the table: what the DATABASE enforces, whatever this instance's env says. */
  enforcePolicy?: boolean;
  /** RLS-2: PERMISSIVE policies other than the app's own (`openwop_shadow`, `openwop_tenant`). One cancels enforcement. */
  otherPolicies?: number;
  /** Roles other than this login and the owner with privileges on the table (ADR 1185 condition c). Absent: not read. */
  otherLogins?: string[];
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
      /**
       * ADR 1185 condition (b): `app.tenant_bypass` on a new autocommit session
       * ('' = none; a database-, role- or DSN-level default otherwise). Absent: not read.
       */
      ambientMarker?: string;
    };

export async function readPgIsolationPosture(q: Pool, extra: { ambientMarker?: () => Promise<string> } = {}): Promise<DbIsolationPosture> {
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
    const rels = await q.query<{ relname: string; owner: string; owns: boolean; relrowsecurity: boolean; relforcerowsecurity: boolean; enforce: boolean; other_policies: number }>(
      `SELECT c.relname::text AS relname, pg_get_userbyid(c.relowner)::text AS owner,
              pg_has_role(current_user, c.relowner, 'USAGE') AS owns,
              c.relrowsecurity, c.relforcerowsecurity,
              EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'openwop_tenant') AS enforce,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polpermissive
                  AND p.polname NOT IN ('openwop_tenant', 'openwop_shadow')) AS other_policies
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
        enforcePolicy: r.enforce === true, otherPolicies: Number(r.other_policies ?? 0),
      });
    }
    // ADR 1185 conditions (b) and (c), each read on its own: a failure leaves the
    // field absent (not read), and the rest of the posture stands.
    try {
      const others = await readOtherLogins((sql, params) => q.query(sql, params), tables.map((x) => x.table));
      for (const x of tables) x.otherLogins = others[x.table] ?? [];
    } catch { /* absent = not read */ }
    let ambientMarker: string | undefined;
    try {
      ambientMarker = extra.ambientMarker ? await extra.ambientMarker() : await readAmbientMarker((sql, params) => q.query(sql, params));
    } catch { ambientMarker = undefined; }
    return {
      backend: 'postgres', observable: true,
      role: me.role, superuser: me.rolsuper === true, bypassRls: me.rolbypassrls === true, inherit: me.rolinherit === true,
      serverVersion: String(me.server_version),
      tables, missingTables,
      unmappedTables: rels.rows.filter((r) => !mappedSet.has(r.relname)).length,
      ...(ambientMarker !== undefined ? { ambientMarker } : {}),
    };
  } catch (err) {
    // A catalog this backend cannot answer (pg-mem, a proxy, a restricted role).
    return { backend: 'postgres', observable: false, error: err instanceof Error ? err.message : String(err) };
  }
}
