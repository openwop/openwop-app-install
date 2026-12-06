/**
 * ADR 1185 ISO-6b + ISO-12 FORCE — database shadow policies on table group 1
 * (Wave 3 ruling §2.2–§2.6, ADR 1185 D4/D5/D6 corrections).
 *
 * WHAT IT DOES. With `OPENWOP_PG_RLS=shadow`, each group-1 table in the RLS
 * shape map (`runs`, `dispatch_outbox`, `idempotent_response`,
 * `workspace_files`, `chat_sessions`) gets ENABLE + FORCE ROW LEVEL SECURITY
 * and ONE permissive policy that admits every row:
 *
 *     CREATE POLICY openwop_shadow ON runs AS PERMISSIVE FOR ALL TO PUBLIC
 *       USING      ((CASE WHEN openwop_rls_shadow_ok(tenant_id) THEN 1
 *                         ELSE openwop_rls_shadow_report('runs', tenant_id, 'r') END) <> 0)
 *       WITH CHECK ((CASE WHEN openwop_rls_shadow_ok(tenant_id) THEN 1
 *                         ELSE openwop_rls_shadow_report('runs', tenant_id, 'w') END) <> 0);
 *
 * `openwop_rls_shadow_ok` (SQL, STABLE, inlinable) is true when the host-job
 * marker is set, when the statement carries no tenant, or when the row is the
 * tenant's own (ADR 1189's transaction-local settings). Only on a mismatch does
 * CASE reach `openwop_rls_shadow_report` (plpgsql), which RAISEs a WARNING (at
 * most 10 per transaction) and returns 1. So no result ever changes; a WARNING
 * reaches the client, where the adapter's notice listener counts it
 * (`noteDbShadowNotice`), and the server log.
 *
 * WHY `CASE … <> 0` AND NOT THE RULING'S `ok(t) OR report(…)` (measured on PG
 * 15, `adr1185-rls-shadow-postgres-live`): the planner estimated the OR form at
 * about a third of the rows (a boolean function call is 0.333), and that alone
 * moved `listRuns` from the early-terminating index walk to a bitmap scan plus
 * a full sort (the 2026-07-14 incident's shape), and the admission count off
 * its index-only path. `x <> 0` on an expression with no statistics is
 * estimated at 0.995, so row estimates, and with them the plans, stay as they
 * were. CASE also guarantees `report` runs only on a mismatch, by its
 * semantics rather than by OR evaluation order.
 *
 * OFF BY DEFAULT. `OPENWOP_PG_RLS` unset or `off` issues no DDL on a fresh
 * install; on one that had shadow on, the reconciler removes the policy, the
 * flags and the two functions. `enforce` (ISO-8) and any unknown value are
 * REFUSED with a typed boot error: an enforce switch before the scoped ports
 * (ISO-5c) would turn every unported read into an empty result.
 * `OPENWOP_PG_RLS_TABLES=<a,b>` narrows the set; set and EMPTY means none (the
 * rollback lever that needs no deploy).
 *
 * LOCKS (the riskiest point). ENABLE / FORCE / CREATE POLICY / DROP POLICY take
 * ACCESS EXCLUSIVE. So the reconciler is compare-first (an unchanged env issues
 * no DDL: it reads `pg_class`, `pg_policy` and the policy's version comment),
 * changes each table in its own short transaction with `SET LOCAL lock_timeout`
 * (2 s), takes the app migration advisory key transaction-locally (try-lock: a
 * concurrent booting instance makes the table `pending`, never a wait), and puts
 * the policy swap and the flag change in one transaction. A table whose lock
 * times out stays as it was, is reported `pending`, and a background timer
 * retries. Boot never waits on any of it (the adapter does not await it).
 *
 * NOT a numbered migration: it follows the env per install with no deploy.
 * pg-mem has no row-level security, so it reports `not-applicable` there.
 */
import { createLogger } from '../../observability/logger.js';
import { RLS_SHAPE_MAP } from './rlsShapeMap.js';
import { APP_MIGRATION_LOCK_ID, MIGRATION_LOCK_CLASS } from './schema.js';
import { setTxSiteStamping } from '../tenantRowShadow.js';
import { beginTenantTx } from '../tenantTxContext.js';

const log = createLogger('storage.rls-shadow');

export const SHADOW_POLICY = 'openwop_shadow';
/** Bumped whenever the policy text below changes, so a reconcile replaces it. */
export const SHADOW_POLICY_VERSION = 'openwop-shadow v1';
export const SHADOW_OK_FN = 'openwop_rls_shadow_ok';
export const SHADOW_REPORT_FN = 'openwop_rls_shadow_report';
/** Warnings per transaction, at most. */
export const SHADOW_WARN_CAP = 10;
export const SHADOW_LOCK_TIMEOUT = '2s';
/** Background retry of `pending` tables and of an unreadable catalog. */
export const SHADOW_RETRY_MS = 3 * 60_000;
/** Retries after an unreadable catalog, at most (a lock wait retries without limit). */
export const SHADOW_CATALOG_RETRIES = 10;

/** The tables this PR may shadow: group 1 of the shape map. */
export function rlsShadowGroup1(): string[] {
  return Object.entries(RLS_SHAPE_MAP).filter(([, e]) => e.group === 1 && e.backends.includes('postgres')).map(([t]) => t).sort();
}

// ── the mode ────────────────────────────────────────────────────────────────

export type PgRlsMode = 'off' | 'shadow';

/** `OPENWOP_PG_RLS` is `enforce` or a value this host does not know. */
export class PgRlsModeRefusedError extends Error {
  readonly code = 'pg_rls_mode_refused';
  constructor(readonly value: string) {
    super(value === 'enforce'
      ? 'OPENWOP_PG_RLS=enforce is not available yet (ADR 1185 ISO-8): it needs the scoped storage ports first. Use off or shadow.'
      : `OPENWOP_PG_RLS=${JSON.stringify(value.slice(0, 40))} is not a known value. Use off or shadow.`);
    this.name = 'PgRlsModeRefusedError';
  }
}

/** Parse `OPENWOP_PG_RLS`. Throws `PgRlsModeRefusedError` on `enforce` or an unknown value. */
export function readPgRlsMode(env: NodeJS.ProcessEnv = process.env): PgRlsMode {
  const v = (env.OPENWOP_PG_RLS ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return 'off';
  if (v === 'shadow') return 'shadow';
  throw new PgRlsModeRefusedError(v);
}

/** The group-1 tables the env asks to shadow (empty when off). */
export function targetShadowTables(env: NodeJS.ProcessEnv = process.env): { tables: string[]; ignored: string[] } {
  if (readPgRlsMode(env) === 'off') return { tables: [], ignored: [] };
  const group1 = rlsShadowGroup1();
  const raw = env.OPENWOP_PG_RLS_TABLES;
  if (raw === undefined) return { tables: group1, ignored: [] };
  const named = raw.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
  return { tables: group1.filter((t) => named.includes(t)), ignored: named.filter((t) => !group1.includes(t)) };
}

// ── the SQL ─────────────────────────────────────────────────────────────────

/** `ok` body: bypass marker, unscoped, or the scope's own row. Inlinable (one SELECT, no SET, not SECURITY DEFINER). */
export const SHADOW_OK_BODY = `SELECT current_setting('app.tenant_bypass', true) = 'on'
    OR NULLIF(current_setting('app.tenant_id', true), '') IS NULL
    OR t = current_setting('app.tenant_id', true)`;

export const SHADOW_REPORT_BODY = `
DECLARE
  n integer := COALESCE(NULLIF(current_setting('app.rls_shadow_warned', true), ''), '0')::integer;
BEGIN
  IF n < ${SHADOW_WARN_CAP} THEN
    PERFORM set_config('app.rls_shadow_warned', (n + 1)::text, true);
    -- Tenant ids never in clear: the server log and every client see this line.
    -- An 8-hex digest still lets an operator match two lines to one tenant pair.
    RAISE WARNING 'rls_shadow_violation table=% kind=% op=% row_tenant=% ctx_tenant=%',
      tbl, CASE WHEN t IS NULL THEN 'null_row' ELSE 'cross_tenant' END, op,
      COALESCE(left(md5(t), 8), '<null>'), COALESCE(left(md5(NULLIF(current_setting('app.tenant_id', true), '')), 8), '<none>');
  END IF;
  RETURN 1;
END`;

/**
 * `report` is PARALLEL RESTRICTED (it calls set_config), so a shadowed table's
 * scan runs in the leader, never in a parallel worker. `ok` is PARALLEL SAFE.
 * The plan-equality test pins that the group-1 shapes keep their index paths.
 */
/**
 * Created, and granted to PUBLIC, in ONE transaction: a policy runs its
 * functions as the querying role, so a role without EXECUTE (an install whose
 * default privileges revoke it from PUBLIC) would get "permission denied" on
 * every read of a shadowed table.
 */
export const CREATE_SHADOW_FUNCTIONS_SQL = [
  `CREATE OR REPLACE FUNCTION ${SHADOW_OK_FN}(t text) RETURNS boolean
     LANGUAGE sql STABLE PARALLEL SAFE AS $owp$${SHADOW_OK_BODY}$owp$`,
  `CREATE OR REPLACE FUNCTION ${SHADOW_REPORT_FN}(tbl text, t text, op text) RETURNS integer
     LANGUAGE plpgsql VOLATILE PARALLEL RESTRICTED AS $owp$${SHADOW_REPORT_BODY}$owp$`,
  `GRANT EXECUTE ON FUNCTION ${SHADOW_OK_FN}(text) TO PUBLIC`,
  `GRANT EXECUTE ON FUNCTION ${SHADOW_REPORT_FN}(text, text, text) TO PUBLIC`,
];

export const DROP_SHADOW_FUNCTIONS_SQL = [
  `DROP FUNCTION IF EXISTS ${SHADOW_REPORT_FN}(text, text, text)`,
  `DROP FUNCTION IF EXISTS ${SHADOW_OK_FN}(text)`,
];

/** A mapped table name is an identifier already; refuse anything else before it reaches DDL. */
function ident(table: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(table) || !Object.prototype.hasOwnProperty.call(RLS_SHAPE_MAP, table)) {
    throw new Error(`not a mapped table: ${table}`);
  }
  return table;
}

export function createShadowPolicySql(table: string): string[] {
  const t = ident(table);
  return [
    `CREATE POLICY ${SHADOW_POLICY} ON ${t} AS PERMISSIVE FOR ALL TO PUBLIC
       USING      ((CASE WHEN ${SHADOW_OK_FN}(tenant_id) THEN 1 ELSE ${SHADOW_REPORT_FN}('${t}', tenant_id, 'r') END) <> 0)
       WITH CHECK ((CASE WHEN ${SHADOW_OK_FN}(tenant_id) THEN 1 ELSE ${SHADOW_REPORT_FN}('${t}', tenant_id, 'w') END) <> 0)`,
    `COMMENT ON POLICY ${SHADOW_POLICY} ON ${t} IS '${SHADOW_POLICY_VERSION}'`,
  ];
}

// ── state, per process ──────────────────────────────────────────────────────

export type ShadowTableState = 'shadow' | 'off' | 'pending' | 'failed';

export interface ShadowTableStatus {
  table: string;
  state: ShadowTableState;
  /** The SQLSTATE (or a short reason) of the last failed change. Never a driver message. */
  error?: string;
  at: string;
}

export interface RlsShadowReconcileResult {
  mode: PgRlsMode;
  /** `not-applicable`: the database has no row-level security (pg-mem). */
  applicable: boolean;
  tables: ShadowTableStatus[];
  /** DDL statements issued by this run (0 on an unchanged env). */
  ddl: number;
  ignoredTables: string[];
  /** The catalog read failed (not a missing catalog): retried a bounded number of times. */
  catalogUnreadable?: true;
}

const dbState = {
  last: null as RlsShadowReconcileResult | null,
  inFlight: null as Promise<RlsShadowReconcileResult | null> | null,
  retry: null as ReturnType<typeof setTimeout> | null,
  /** Set by close(): no retry may be scheduled after it. */
  closed: false,
  catalogRetries: 0,
};

/** The last reconcile's result on this instance, or null if none finished. */
export function lastRlsShadowReconcile(): RlsShadowReconcileResult | null {
  return dbState.last;
}

// ── the reconciler ──────────────────────────────────────────────────────────

/** The client surface the reconciler needs (`pg.PoolClient` satisfies it). */
export interface ReconcileClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  release(err?: Error | boolean): void;
}
export interface ReconcilePool {
  connect(): Promise<ReconcileClient>;
}

interface TableCatalog { rls: boolean; force: boolean; ours: boolean; version: string | null; others: number }

const sqlstate = (err: unknown): string => {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'error';
};

async function readCatalog(c: ReconcileClient, tables: string[]): Promise<{ tables: Map<string, TableCatalog>; fns: Map<string, string> }> {
  const rels = await c.query(
    `SELECT c.relname::text AS t, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = $2) AS ours,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname <> $2) AS others,
            (SELECT d.description FROM pg_policy p JOIN pg_description d ON d.objoid = p.oid AND d.classoid = 'pg_policy'::regclass
              WHERE p.polrelid = c.oid AND p.polname = $2) AS version
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[])`,
    [tables, SHADOW_POLICY],
  );
  const out = new Map<string, TableCatalog>();
  for (const r of rels.rows) {
    out.set(String(r.t), {
      rls: r.rls === true, force: r.force === true, ours: Number(r.ours) > 0,
      version: typeof r.version === 'string' ? r.version : null, others: Number(r.others),
    });
  }
  const fns = await c.query(
    `SELECT p.proname::text AS name, p.prosrc AS src, has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = current_schema() AND p.proname = ANY($1::text[])`,
    [[SHADOW_OK_FN, SHADOW_REPORT_FN]],
  );
  // A function PUBLIC cannot execute counts as not current, so the create + grant runs again.
  return { tables: out, fns: new Map(fns.rows.map((r) => [String(r.name), r.public_exec === true ? String(r.src) : ''])) };
}

/** One short transaction under the lock timeout and the migration try-lock. */
async function inLockedTx(c: ReconcileClient, statements: string[]): Promise<'done' | 'busy'> {
  // ADR 1189 TXC-N6 — a host job; the lock timeout rides the BEGIN message.
  await beginTenantTx(c, 'rlsShadowReconcile', { hostJob: 'rls-shadow-reconcile' }, { alsoInBegin: `SET LOCAL lock_timeout = '${SHADOW_LOCK_TIMEOUT}'` });
  try {
    const got = await c.query('SELECT pg_try_advisory_xact_lock($1, $2) AS locked', [MIGRATION_LOCK_CLASS, APP_MIGRATION_LOCK_ID]);
    if (got.rows[0]?.locked !== true) { await c.query('ROLLBACK'); return 'busy'; }
    for (const s of statements) await c.query(s);
    await c.query('COMMIT');
    return 'done';
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/**
 * Bring each group-1 table to the state the env asks for. Compare-first: an
 * unchanged env issues no DDL. Never throws for a table (it is `pending` or
 * `failed`); throws only `PgRlsModeRefusedError` (before it connects).
 */
export async function reconcileRlsShadow(pool: ReconcilePool, env: NodeJS.ProcessEnv = process.env): Promise<RlsShadowReconcileResult> {
  const mode = readPgRlsMode(env);
  const { tables: want, ignored } = targetShadowTables(env);
  if (ignored.length > 0) log.warn('pg_rls_tables_ignored', { ignored, note: 'only group-1 tables can be shadowed in this release (ADR 1185 ISO-6b)' });
  const group1 = rlsShadowGroup1();
  const at = (): string => new Date().toISOString();
  const c = await pool.connect();
  let broken = false;
  try {
    let catalog: Awaited<ReturnType<typeof readCatalog>>;
    try {
      catalog = await readCatalog(c, group1);
    } catch (err) {
      const code = sqlstate(err);
      // Only "no such relation / function" means this database has no row-level
      // security catalog. Anything else (a dropped connection, a permission
      // error, an emulation that sends no SQLSTATE, such as pg-mem) is a failed
      // read: the tables it would change are `failed`, and it is retried.
      if (code === '42P01' || code === '42883') {
        if (mode === 'shadow') log.warn('pg_rls_shadow_not_applicable', { sqlstate: code, note: 'the database catalog has no row-level security; the database shadow layer is off on this instance' });
        const result: RlsShadowReconcileResult = { mode, applicable: false, tables: [], ddl: 0, ignoredTables: ignored };
        dbState.last = result;
        setTxSiteStamping(false);
        return result;
      }
      // Off, an unreadable catalog only delays removing a policy that may not exist: info, not warn.
      (mode === 'shadow' ? log.warn : log.info)('pg_rls_shadow_failed', { stage: 'catalog', sqlstate: code, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      return finish({ mode, applicable: true, tables: want.map((t) => ({ table: t, state: 'failed', error: code, at: at() })), ddl: 0, ignoredTables: ignored, catalogUnreadable: true }, pool, env);
    }
    let ddl = 0;
    const statuses: ShadowTableStatus[] = [];
    const needFns = want.length > 0;
    // Functions first (no table lock): only when missing or different.
    const fnsCurrent = catalog.fns.get(SHADOW_OK_FN) === SHADOW_OK_BODY && catalog.fns.get(SHADOW_REPORT_FN) === SHADOW_REPORT_BODY;
    if (needFns && !fnsCurrent) {
      const r = await inLockedTx(c, CREATE_SHADOW_FUNCTIONS_SQL);
      if (r === 'busy') {
        const result: RlsShadowReconcileResult = { mode, applicable: true, tables: want.map((t) => ({ table: t, state: 'pending', error: 'migration-lock-busy', at: at() })), ddl, ignoredTables: ignored };
        return finish(result, pool, env);
      }
      ddl += CREATE_SHADOW_FUNCTIONS_SQL.length;
    }
    for (const table of group1) {
      const cur = catalog.tables.get(table);
      if (!cur) continue; // the migrations did not create it (cannot happen on a migrated database)
      const shadow = want.includes(table);
      const stmts: string[] = [];
      if (shadow) {
        if (!cur.ours || cur.version !== SHADOW_POLICY_VERSION) {
          if (cur.ours) stmts.push(`DROP POLICY IF EXISTS ${SHADOW_POLICY} ON ${ident(table)}`);
          stmts.push(...createShadowPolicySql(table));
        }
        if (!cur.rls) stmts.push(`ALTER TABLE ${ident(table)} ENABLE ROW LEVEL SECURITY`);
        if (!cur.force) stmts.push(`ALTER TABLE ${ident(table)} FORCE ROW LEVEL SECURITY`);
      } else if (cur.ours) {
        stmts.push(`DROP POLICY IF EXISTS ${SHADOW_POLICY} ON ${ident(table)}`);
        // The flags are ours to clear only when no other policy relies on them.
        if (cur.others === 0) {
          if (cur.rls) stmts.push(`ALTER TABLE ${ident(table)} DISABLE ROW LEVEL SECURITY`);
          if (cur.force) stmts.push(`ALTER TABLE ${ident(table)} NO FORCE ROW LEVEL SECURITY`);
        }
      }
      if (stmts.length === 0) {
        if (shadow) statuses.push({ table, state: 'shadow', at: at() });
        continue;
      }
      try {
        const r = await inLockedTx(c, stmts);
        if (r === 'busy') {
          statuses.push({ table, state: 'pending', error: 'migration-lock-busy', at: at() });
          log.warn('pg_rls_shadow_pending', { table, reason: 'migration-lock-busy', note: 'another instance holds the migration lock; retrying in the background' });
          continue;
        }
        ddl += stmts.length;
        statuses.push({ table, state: shadow ? 'shadow' : 'off', at: at() });
        log.info(shadow ? 'pg_rls_shadow_applied' : 'pg_rls_shadow_removed', { table, statements: stmts.length });
      } catch (err) {
        const code = sqlstate(err);
        // 55P03 lock_not_available: the 2 s lock_timeout. Retried in the background.
        const state: ShadowTableState = code === '55P03' ? 'pending' : 'failed';
        statuses.push({ table, state, error: code, at: at() });
        log.warn(state === 'pending' ? 'pg_rls_shadow_pending' : 'pg_rls_shadow_failed', { table, stage: 'ddl', sqlstate: code, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      }
    }
    // Off with no shadow policy left anywhere: drop the functions too, so off leaves no trace.
    if (!needFns && catalog.fns.size > 0 && !statuses.some((s) => s.state === 'pending' || s.state === 'failed')) {
      const still = await c.query(`SELECT count(*)::int AS n FROM pg_policy WHERE polname = $1`, [SHADOW_POLICY]);
      if (Number(still.rows[0]?.n ?? 0) === 0) {
        try {
          if (await inLockedTx(c, DROP_SHADOW_FUNCTIONS_SQL) === 'done') ddl += DROP_SHADOW_FUNCTIONS_SQL.length;
        } catch (err) {
          log.warn('pg_rls_shadow_functions_not_dropped', { sqlstate: sqlstate(err) });
        }
      }
    }
    return finish({ mode, applicable: true, tables: statuses, ddl, ignoredTables: ignored }, pool, env);
  } catch (err) {
    broken = true;
    throw err;
  } finally {
    c.release(broken ? true : undefined);
  }
}

function finish(result: RlsShadowReconcileResult, pool: ReconcilePool, env: NodeJS.ProcessEnv): RlsShadowReconcileResult {
  dbState.last = result;
  // The adapter stamps a transaction's site on its client only while a table is shadowed.
  setTxSiteStamping(result.tables.some((t) => t.state === 'shadow' || t.state === 'pending'));
  // A lock wait retries until it clears; an unreadable catalog a bounded number
  // of times. A failed DDL (for example 42501, the login does not own the table)
  // needs a fix and a restart, so it is not retried.
  if (result.catalogUnreadable) dbState.catalogRetries += 1; else dbState.catalogRetries = 0;
  const retry = result.tables.some((t) => t.state === 'pending')
    || (result.catalogUnreadable === true && dbState.catalogRetries <= SHADOW_CATALOG_RETRIES);
  if (retry && dbState.retry === null && !dbState.closed) {
    dbState.retry = setTimeout(() => {
      dbState.retry = null;
      void startRlsShadowReconcile(pool, env);
    }, SHADOW_RETRY_MS);
    dbState.retry.unref?.();
  }
  return result;
}

/**
 * Start a reconcile without waiting for it (boot), unless one is running. The
 * returned promise never rejects; a refused mode is thrown by `readPgRlsMode`
 * at boot, before this is called.
 */
export function startRlsShadowReconcile(pool: ReconcilePool, env: NodeJS.ProcessEnv = process.env): Promise<RlsShadowReconcileResult | null> {
  if (dbState.inFlight) return dbState.inFlight;
  dbState.closed = false;
  const safe: Promise<RlsShadowReconcileResult | null> = reconcileRlsShadow(pool, env).then((r) => r, (err: unknown) => {
    log.error('pg_rls_shadow_reconcile_failed', { error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    return null;
  }).finally(() => { if (dbState.inFlight === safe) dbState.inFlight = null; });
  dbState.inFlight = safe;
  return safe;
}

/** The running reconcile, if any (the adapter's close waits for it; tests too). */
export function rlsShadowReconcileSettled(): Promise<unknown> {
  return dbState.inFlight ?? Promise.resolve();
}

/** Whether a background retry is scheduled (Data Health, tests). */
export function rlsShadowRetryScheduled(): boolean {
  return dbState.retry !== null;
}

/** Stop the background retry (adapter close): no retry is scheduled after this. */
export function stopRlsShadowRetry(): void {
  dbState.closed = true;
  if (dbState.retry) { clearTimeout(dbState.retry); dbState.retry = null; }
}

// ── the notice listener's counters (the database layer of `rls-shadow`) ─────

export const MAX_DB_SHADOW_SITES = 32;
export const DB_SHADOW_LOG_INTERVAL_MS = 60_000;

interface DbTableCounts { crossTenant: number; nullRow: number; reads: number; writes: number; lastAt: number; sites: Map<string, number>; lastLogAt: number; suppressed: number }

const notices = {
  since: Date.now(),
  tables: new Map<string, DbTableCounts>(),
};

const NOTICE_RE = /^rls_shadow_violation table=([a-z_][a-z0-9_]*) kind=(cross_tenant|null_row) op=([rw])\b/;

/**
 * Count one notice from a client. `site` is what `beginTenantTx` stamped on the
 * client (`autocommit` when none). Returns true when it was a shadow warning.
 * Tenant ids in the message are not kept.
 */
export function noteDbShadowNotice(message: string | undefined, site: string | undefined): boolean {
  const m = NOTICE_RE.exec(message ?? '');
  if (!m) return false;
  const table = m[1] ?? 'unknown';
  const cross = m[2] === 'cross_tenant';
  const write = m[3] === 'w';
  let c = notices.tables.get(table);
  if (!c) {
    c = { crossTenant: 0, nullRow: 0, reads: 0, writes: 0, lastAt: 0, sites: new Map(), lastLogAt: 0, suppressed: 0 };
    notices.tables.set(table, c);
  }
  if (cross) c.crossTenant += 1; else c.nullRow += 1;
  if (write) c.writes += 1; else c.reads += 1;
  const now = Date.now();
  c.lastAt = now;
  const s = site ?? 'autocommit';
  const key = c.sites.has(s) || c.sites.size < MAX_DB_SHADOW_SITES ? s : 'other';
  c.sites.set(key, (c.sites.get(key) ?? 0) + 1);
  if (now - c.lastLogAt < DB_SHADOW_LOG_INTERVAL_MS) { c.suppressed += 1; return true; }
  log.warn('rls_shadow_violation', { layer: 'db', table, kind: cross ? 'cross_tenant' : 'null_row', op: write ? 'write' : 'read', site: s, suppressedSinceLast: c.suppressed });
  c.lastLogAt = now;
  c.suppressed = 0;
  return true;
}

export interface DbShadowSnapshot {
  since: string;
  crossTenant: number;
  nullRow: number;
  lastAt: string | null;
  tables: Array<{ table: string; crossTenant: number; nullRow: number; reads: number; writes: number; lastAt: string | null; sites: Array<{ site: string; count: number }> }>;
}

export function dbShadowSnapshot(): DbShadowSnapshot {
  const tables = [...notices.tables.entries()].map(([table, c]) => ({
    table, crossTenant: c.crossTenant, nullRow: c.nullRow, reads: c.reads, writes: c.writes,
    lastAt: c.lastAt > 0 ? new Date(c.lastAt).toISOString() : null,
    sites: [...c.sites.entries()].map(([site, count]) => ({ site, count })).sort((a, b) => b.count - a.count || a.site.localeCompare(b.site)),
  })).sort((a, b) => b.crossTenant - a.crossTenant || b.nullRow - a.nullRow || a.table.localeCompare(b.table));
  let last = 0;
  for (const c of notices.tables.values()) if (c.lastAt > last) last = c.lastAt;
  return {
    since: new Date(notices.since).toISOString(),
    crossTenant: tables.reduce((s, t) => s + t.crossTenant, 0),
    nullRow: tables.reduce((s, t) => s + t.nullRow, 0),
    lastAt: last > 0 ? new Date(last).toISOString() : null,
    tables,
  };
}

/** Test seam. */
export function resetRlsShadowStateForTests(): void {
  stopRlsShadowRetry();
  dbState.closed = false;
  dbState.catalogRetries = 0;
  dbState.last = null;
  dbState.inFlight = null;
  notices.since = Date.now();
  notices.tables = new Map();
  setTxSiteStamping(false);
}
