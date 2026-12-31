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
 * flags and the two functions. An unknown value is REFUSED with a typed boot
 * error. `rehearse` and `enforce` (ADR 1185 correction 2026-12-03) are described
 * at `PgRlsMode`; `enforce` is applied per table and only past its gate.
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
import { beginTenantTx, dbTenantContextSwitchOn } from '../tenantTxContext.js';
import { addRlsBoundTables, nextRlsEnforceState, parseRlsEnforceState, RLS_STATE_META_KEY, setRlsRuntimeTables } from '../rlsEnforce.js';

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

/** The tables of one rollout group of the shape map that Postgres creates. */
function rlsGroupTables(groups: readonly number[]): string[] {
  return Object.entries(RLS_SHAPE_MAP).filter(([, e]) => typeof e.group === 'number' && groups.includes(e.group) && e.backends.includes('postgres')).map(([t]) => t).sort();
}

/** Group 1 of the shape map: the tables every install with `OPENWOP_PG_RLS` set gets. */
export function rlsShadowGroup1(): string[] {
  return rlsGroupTables([1]);
}

/**
 * ADR 1185 group 2, step two — the rollout groups this build can put a policy
 * on. Group 3 waits for its ports (ISO-5c) and group 4 is `host_ext_kv`.
 */
export const RLS_SHADOW_GROUPS_AVAILABLE: readonly number[] = Object.freeze([1, 2]);

/**
 * Every table the reconciler manages: all available groups, whatever the env
 * asks for. A table outside the selected groups is still read and, if it
 * carries our shadow policy, has it removed. So setting the groups back to `1`
 * takes group 2's policies off, as `OPENWOP_PG_RLS=off` does for group 1.
 */
export function rlsShadowManagedTables(): string[] {
  return rlsGroupTables(RLS_SHADOW_GROUPS_AVAILABLE);
}

/**
 * `OPENWOP_PG_RLS_GROUPS`: a comma list of the rollout groups to put a policy
 * on. Unset means `1`, which is what every install ran before this setting
 * existed. Groups are cumulative, so the list must include 1. An unknown
 * group, or a list without 1, is refused like an unknown `OPENWOP_PG_RLS`.
 */
export function readRlsShadowGroups(env: NodeJS.ProcessEnv = process.env): number[] {
  const raw = env.OPENWOP_PG_RLS_GROUPS;
  if (raw === undefined || raw.trim() === '') return [1];
  const parts = raw.split(',').map((x) => x.trim()).filter((x) => x.length > 0);
  const out: number[] = [];
  for (const p of parts) {
    const n = /^[0-9]+$/.test(p) ? Number(p) : NaN;
    if (!RLS_SHADOW_GROUPS_AVAILABLE.includes(n)) {
      throw new PgRlsModeRefusedError(raw, `OPENWOP_PG_RLS_GROUPS=${JSON.stringify(raw.slice(0, 40))} names a group this build cannot cover. Use a list of ${RLS_SHADOW_GROUPS_AVAILABLE.join(', ')}.`);
    }
    if (!out.includes(n)) out.push(n);
  }
  if (!out.includes(1)) {
    throw new PgRlsModeRefusedError(raw, `OPENWOP_PG_RLS_GROUPS=${JSON.stringify(raw.slice(0, 40))} leaves out group 1. Groups are rolled out in order, so the list must include 1.`);
  }
  return out.sort((a, b) => a - b);
}

/** The tables of the groups the env selects (group 1 when unset). */
export function rlsShadowSelectedTables(env: NodeJS.ProcessEnv = process.env): string[] {
  return rlsGroupTables(readRlsShadowGroups(env));
}

// ── the mode ────────────────────────────────────────────────────────────────

/**
 * `off` and `shadow` are as ISO-6b built them. ADR 1185 correction 2026-12-03:
 *  - `rehearse` keeps the shadow policy (every row admitted, mismatches warned)
 *    and turns on everything enforcement needs in the adapter: every statement
 *    of a storage method that touches a rehearsed table runs in a transaction
 *    that carries the method's scope, and a call with no scope or the wrong
 *    tenant is COUNTED. It is enforcement without the consequences, and its
 *    counts are the live census the enforce gate reads.
 *  - `enforce` swaps a table's shadow policy for the enforcing one, per table,
 *    only when that table's gate passes (`rlsEnforce.ts`); a table whose gate
 *    does not pass stays in rehearsal and is reported `blocked`.
 */
export type PgRlsMode = 'off' | 'shadow' | 'rehearse' | 'enforce';

/** The policy that enforces (ADR 1185 D1, in the CASE form the D5 correction measured). */
export const ENFORCE_POLICY = 'openwop_tenant';
/** v2: tenant first (architect condition a). A v1 policy on a table is replaced at the next reconcile. */
export const ENFORCE_POLICY_VERSION = 'openwop-tenant v2';

/** `OPENWOP_PG_RLS` is a value this host does not know, or one its other settings contradict. */
export class PgRlsModeRefusedError extends Error {
  readonly code = 'pg_rls_mode_refused';
  constructor(readonly value: string, why?: string) {
    super(why ?? `OPENWOP_PG_RLS=${JSON.stringify(value.slice(0, 40))} is not a known value. Use off, shadow, rehearse or enforce.`);
    this.name = 'PgRlsModeRefusedError';
  }
}

/**
 * Parse `OPENWOP_PG_RLS`. Throws `PgRlsModeRefusedError` on an unknown value,
 * and on `rehearse` / `enforce` with `OPENWOP_DB_TENANT_CONTEXT=off`: both need
 * every statement to carry its tenant, so that pair can only mean a mistake,
 * and under `enforce` it would read as an empty database.
 */
export function readPgRlsMode(env: NodeJS.ProcessEnv = process.env): PgRlsMode {
  const v = (env.OPENWOP_PG_RLS ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return 'off';
  if (v === 'shadow') return 'shadow';
  if (v === 'rehearse' || v === 'enforce') {
    if (!dbTenantContextSwitchOn(env)) {
      throw new PgRlsModeRefusedError(v, `OPENWOP_PG_RLS=${v} needs transactions to carry the tenant, and OPENWOP_DB_TENANT_CONTEXT=off turns that off. Unset one of them.`);
    }
    return v;
  }
  throw new PgRlsModeRefusedError(v);
}

/**
 * The mode after the rollback lever: `OPENWOP_PG_RLS_ESCAPE=1` turns `enforce`
 * back into `rehearse` (ADR 1185 D6). The adapter keeps sending every scope, so
 * the switch is a policy swap and nothing else; the census keeps running.
 */
export function effectivePgRlsMode(env: NodeJS.ProcessEnv = process.env): PgRlsMode {
  const mode = readPgRlsMode(env);
  return mode === 'enforce' && rlsRollbackAllowed(env) ? 'rehearse' : mode;
}

/**
 * Review HIGH-1 — enforcement is ONE decision for the whole database, not one
 * per process. A boot that does not ask for `enforce` (an operator script, a
 * superseded revision still alive, a table left out of
 * `OPENWOP_PG_RLS_ENFORCE_TABLES`) never drops an enforcing policy on its own:
 * it binds the table from the catalog, logs `pg_rls_enforce_kept`, and leaves
 * the policy. Only `OPENWOP_PG_RLS_ESCAPE=1` rolls a table back, whatever
 * `OPENWOP_PG_RLS` says. The flag is the one rollback lever (no second flag).
 */
export function rlsRollbackAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const esc = (env.OPENWOP_PG_RLS_ESCAPE ?? '').trim().toLowerCase();
  return esc === '1' || esc === 'true' || esc === 'on';
}

/** Whether the adapter binds a scope to every statement of a method on these tables. */
export function rlsModeBinds(mode: PgRlsMode): boolean {
  return mode === 'rehearse' || mode === 'enforce';
}

/** The tables of the selected groups the env asks to shadow (empty when off). */
export function targetShadowTables(env: NodeJS.ProcessEnv = process.env): { tables: string[]; ignored: string[] } {
  if (readPgRlsMode(env) === 'off') return { tables: [], ignored: [] };
  const selected = rlsShadowSelectedTables(env);
  const raw = env.OPENWOP_PG_RLS_TABLES;
  if (raw === undefined) return { tables: selected, ignored: [] };
  const named = raw.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0);
  return { tables: selected.filter((t) => named.includes(t)), ignored: named.filter((t) => !selected.includes(t)) };
}

/**
 * The tables `enforce` is asked for: every targeted table, or the ones
 * `OPENWOP_PG_RLS_ENFORCE_TABLES=<a,b>` names (the per-table stage; set and
 * empty = none). The rest of the targeted tables stay in rehearsal. Empty
 * unless the effective mode is `enforce`.
 */
export function targetEnforceTables(env: NodeJS.ProcessEnv = process.env): string[] {
  if (effectivePgRlsMode(env) !== 'enforce') return [];
  const { tables } = targetShadowTables(env);
  const raw = env.OPENWOP_PG_RLS_ENFORCE_TABLES;
  if (raw === undefined) return tables;
  const named = raw.split(',').map((x) => x.trim().toLowerCase()).filter((x) => x.length > 0);
  return tables.filter((t) => named.includes(t));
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

/**
 * The enforcing policy (ADR 1185 D1). A row is visible, and writable, when the
 * transaction carries its tenant, or carries NO tenant and the host-job marker.
 * No tenant and no marker means no rows. It calls no function, so it needs no
 * EXECUTE grant.
 *
 * TENANT FIRST (architect condition a, review 2026-12-03): when `app.tenant_id`
 * is set, only the tenant is checked and the marker is ignored. A transaction
 * that carries both (`{ tenantId, hostJob }`: teardown, a worker naming its
 * tenant, a host scope naming one) stays held to that tenant; the marker opens
 * every row only to a transaction that names no tenant at all.
 *
 * The CASE form is the one ISO-6b measured: `tenant_id = <setting> OR <marker>`
 * would be estimated at about a third of the table (the marker test has no
 * statistics), which is the estimate that moved `listRuns` to a bitmap scan
 * plus a full sort. `… <> 0` is estimated at 0.995, so plans stay as they are
 * without a policy; the app's own `tenant_id = $n` filter still picks the index.
 *
 * The marker is ADR 1189's `app.tenant_bypass`, not ADR 1185 D2's host ROLE
 * (correction 2026-12-03 says why, and what the roles still add).
 */
export const ENFORCE_PREDICATE = `(CASE WHEN NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL
               THEN CASE WHEN tenant_id = NULLIF(current_setting('app.tenant_id', true), '') THEN 1 ELSE 0 END
             WHEN current_setting('app.tenant_bypass', true) = 'on' THEN 1 ELSE 0 END) <> 0`;

export function createEnforcePolicySql(table: string): string[] {
  const t = ident(table);
  return [
    `CREATE POLICY ${ENFORCE_POLICY} ON ${t} AS PERMISSIVE FOR ALL TO PUBLIC
       USING      (${ENFORCE_PREDICATE})
       WITH CHECK (${ENFORCE_PREDICATE})`,
    `COMMENT ON POLICY ${ENFORCE_POLICY} ON ${t} IS '${ENFORCE_POLICY_VERSION}'`,
  ];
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

export type ShadowTableState = 'shadow' | 'enforce' | 'off' | 'pending' | 'failed';

export interface ShadowTableStatus {
  table: string;
  state: ShadowTableState;
  /** `enforce` was asked for this table and its gate refused: the blocker codes. It stays in rehearsal. */
  blocked?: string[];
  /** The enforcing policy is on the table right now, whatever `state` says (a pending or failed swap). */
  enforcedInDb?: true;
  /** This boot did not ask to enforce the table and left its enforcing policy in place (review HIGH-1). */
  kept?: true;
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

interface TableCatalog { rls: boolean; force: boolean; ours: boolean; version: string | null; enforce: boolean; enforceVersion: string | null; others: number; otherPermissive: number }

/**
 * Decides, per table, whether `enforce` may be applied NOW. Returns the blocker
 * codes (empty = go). Called only for a table that is not enforced yet: a table
 * already enforced stays enforced, because the census a gate reads cannot be
 * produced under enforcement.
 */
export type EnforceGate = (client: ReconcileClient, table: string) => Promise<string[]>;

export interface ReconcileOptions {
  /** Absent means no table may move to `enforce` (blocker `no-gate`). */
  enforceGate?: EnforceGate;
  /**
   * Review HIGH-2 — called with the tables about to be enforced, BEFORE their
   * DDL. The adapter publishes them to every instance and waits a few seconds,
   * so an instance that booted before enforcement binds them before any of its
   * statements can read an empty table.
   */
  announce?: (tables: string[]) => Promise<void>;
  /** Called after a pass that changed which tables are enforced, with the new set. */
  enforcedChanged?: (enforced: string[]) => void;
}

const sqlstate = (err: unknown): string => {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'error';
};

async function readCatalog(c: ReconcileClient, tables: string[]): Promise<{ tables: Map<string, TableCatalog>; fns: Map<string, string> }> {
  const rels = await c.query(
    `SELECT c.relname::text AS t, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = $2) AS ours,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = $3) AS enforce,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname NOT IN ($2, $3)) AS others,
            (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname NOT IN ($2, $3) AND p.polpermissive) AS other_permissive,
            (SELECT d.description FROM pg_policy p JOIN pg_description d ON d.objoid = p.oid AND d.classoid = 'pg_policy'::regclass
              WHERE p.polrelid = c.oid AND p.polname = $2) AS version,
            (SELECT d.description FROM pg_policy p JOIN pg_description d ON d.objoid = p.oid AND d.classoid = 'pg_policy'::regclass
              WHERE p.polrelid = c.oid AND p.polname = $3) AS enforce_version
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[])`,
    [tables, SHADOW_POLICY, ENFORCE_POLICY],
  );
  const out = new Map<string, TableCatalog>();
  for (const r of rels.rows) {
    out.set(String(r.t), {
      rls: r.rls === true, force: r.force === true, ours: Number(r.ours) > 0,
      version: typeof r.version === 'string' ? r.version : null,
      enforce: Number(r.enforce) > 0, enforceVersion: typeof r.enforce_version === 'string' ? r.enforce_version : null,
      others: Number(r.others), otherPermissive: Number(r.other_permissive),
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
async function inLockedTx(c: ReconcileClient, statements: string[], also?: (c: ReconcileClient) => Promise<void>): Promise<'done' | 'busy'> {
  // ADR 1189 TXC-N6 — a host job; the lock timeout rides the BEGIN message.
  await beginTenantTx(c, 'rlsShadowReconcile', { hostJob: 'rls-shadow-reconcile' }, { alsoInBegin: `SET LOCAL lock_timeout = '${SHADOW_LOCK_TIMEOUT}'` });
  try {
    const got = await c.query('SELECT pg_try_advisory_xact_lock($1, $2) AS locked', [MIGRATION_LOCK_CLASS, APP_MIGRATION_LOCK_ID]);
    if (got.rows[0]?.locked !== true) { await c.query('ROLLBACK'); return 'busy'; }
    for (const s of statements) await c.query(s);
    if (also) await also(c);
    await c.query('COMMIT');
    return 'done';
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/**
 * The enforcement record (`rls-enforce-state:v1`), updated inside the swap's own
 * transaction: the row is locked for the read-modify-write, and it commits or
 * rolls back with the policy change it describes.
 */
async function recordEnforceChange(c: ReconcileClient, table: string, to: 'enforce' | 'not-enforced', desired: string): Promise<void> {
  const now = new Date();
  await c.query(`INSERT INTO __app_meta (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`, [RLS_STATE_META_KEY, '', now.toISOString()]);
  const cur = await c.query(`SELECT value FROM __app_meta WHERE key = $1 FOR UPDATE`, [RLS_STATE_META_KEY]);
  const raw: unknown = cur.rows[0]?.value;
  const next = nextRlsEnforceState(parseRlsEnforceState(typeof raw === 'string' ? raw : null), { table, to, desired, now });
  await c.query(`UPDATE __app_meta SET value = $2, updated_at = $3 WHERE key = $1`, [RLS_STATE_META_KEY, JSON.stringify(next), now.toISOString()]);
}

/**
 * Bring each group-1 table to the state the env asks for. Compare-first: an
 * unchanged env issues no DDL. Never throws for a table (it is `pending` or
 * `failed`); throws only `PgRlsModeRefusedError` (before it connects).
 *
 * Per table the target is `off`, `shadow` (also what `rehearse` wants: the
 * difference is in the adapter) or `enforce`. `enforce` is applied to a table
 * only when it is enforced already or `opts.enforceGate` returns no blocker;
 * otherwise the table gets (or keeps) the shadow policy and its status carries
 * `blocked`. The swap between the two policies is one transaction, so a table
 * is never without a policy while its flags are on.
 */
export async function reconcileRlsShadow(pool: ReconcilePool, env: NodeJS.ProcessEnv = process.env, opts: ReconcileOptions = {}): Promise<RlsShadowReconcileResult> {
  const mode = readPgRlsMode(env);
  const effective = effectivePgRlsMode(env);
  const { tables: want, ignored } = targetShadowTables(env);
  if (ignored.length > 0) log.warn('pg_rls_tables_ignored', { ignored, note: 'only tables of the groups in OPENWOP_PG_RLS_GROUPS (default 1) can carry a policy (ADR 1185)' });
  const enforceWant = targetEnforceTables(env);
  // Every managed table, not only the selected groups: a table whose group was
  // deselected must have its policy removed, and that needs it in the catalog read.
  const managed = rlsShadowManagedTables();
  const at = (): string => new Date().toISOString();
  const c = await pool.connect();
  let broken = false;
  try {
    let catalog: Awaited<ReturnType<typeof readCatalog>>;
    try {
      catalog = await readCatalog(c, managed);
    } catch (err) {
      const code = sqlstate(err);
      // Only "no such relation / function" means this database has no row-level
      // security catalog. Anything else (a dropped connection, a permission
      // error, an emulation that sends no SQLSTATE, such as pg-mem) is a failed
      // read: the tables it would change are `failed`, and it is retried.
      if (code === '42P01' || code === '42883') {
        if (mode !== 'off') log.warn('pg_rls_shadow_not_applicable', { sqlstate: code, note: 'the database catalog has no row-level security; the database layer is off on this instance' });
        const result: RlsShadowReconcileResult = { mode, applicable: false, tables: [], ddl: 0, ignoredTables: ignored };
        dbState.last = result;
        setTxSiteStamping(false);
        setRlsRuntimeTables({ bind: [], enforced: [] });
        return result;
      }
      // Off, an unreadable catalog only delays removing a policy that may not exist: info, not warn.
      (mode !== 'off' ? log.warn : log.info)('pg_rls_shadow_failed', { stage: 'catalog', sqlstate: code, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      return finish({ mode, applicable: true, tables: want.map((t) => ({ table: t, state: 'failed', error: code, at: at() })), ddl: 0, ignoredTables: ignored, catalogUnreadable: true }, pool, env, opts);
    }
    let ddl = 0;
    const statuses: ShadowTableStatus[] = [];
    const rollback = rlsRollbackAllowed(env);
    // Per-table target. A table that is enforced already never asks the gate again.
    const target = new Map<string, { want: 'off' | 'shadow' | 'enforce'; blocked?: string[]; kept?: true }>();
    const keep = (table: string, cur: TableCatalog, otherwise: 'off' | 'shadow'): boolean => {
      // Review HIGH-1: only the rollback flag takes an enforcing policy off.
      if (!cur.enforce || rollback) return false;
      target.set(table, { want: 'enforce', kept: true });
      log.warn('pg_rls_enforce_kept', { table, mode, wanted: otherwise, note: 'this boot does not ask to enforce the table, and only OPENWOP_PG_RLS_ESCAPE=1 removes an enforcing policy; the table stays enforced and is bound here (ADR 1185 correction 2026-12-03, review)' });
      return true;
    };
    for (const table of managed) {
      const cur = catalog.tables.get(table);
      if (!cur) continue; // the migrations did not create it (cannot happen on a migrated database)
      if (!want.includes(table)) { if (!keep(table, cur, 'off')) target.set(table, { want: 'off' }); continue; }
      if (effective !== 'enforce' || !enforceWant.includes(table)) { if (!keep(table, cur, 'shadow')) target.set(table, { want: 'shadow' }); continue; }
      if (cur.enforce) { target.set(table, { want: 'enforce' }); continue; }
      let blockers: string[];
      try {
        blockers = opts.enforceGate ? await opts.enforceGate(c, table) : ['no-gate'];
      } catch (err) {
        // A gate that cannot be read is a blocker, never a pass.
        log.warn('pg_rls_enforce_gate_failed', { table, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
        blockers = ['gate-unreadable'];
      }
      // RLS-2: permissive policies OR together, so any other permissive policy on
      // the table admits whatever it admits, and the enforcing one protects nothing.
      if (cur.otherPermissive > 0 && !blockers.includes('other-policies')) blockers = [...blockers, 'other-policies'];
      if (blockers.length === 0) target.set(table, { want: 'enforce' });
      else {
        target.set(table, { want: 'shadow', blocked: blockers });
        log.warn('pg_rls_enforce_blocked', { table, blockers, note: 'OPENWOP_PG_RLS=enforce was asked for this table and its gate did not pass; it stays in rehearsal (ADR 1185 correction 2026-12-03)' });
      }
    }
    const needFns = [...target.values()].some((t) => t.want === 'shadow');
    // Review HIGH-2: tell every instance first, give them a moment to bind, then apply.
    const toEnforce = managed.filter((t) => target.get(t)?.want === 'enforce' && catalog.tables.get(t)?.enforce !== true);
    if (toEnforce.length > 0 && opts.announce) {
      try {
        await opts.announce(toEnforce);
      } catch (err) {
        log.warn('pg_rls_enforce_announce_failed', { tables: toEnforce, error: err instanceof Error ? err.message.slice(0, 300) : String(err), note: 'other instances learn of it at their next catalog read (at most 60 s)' });
      }
    }
    // Functions first (no table lock): only when missing or different.
    const fnsCurrent = catalog.fns.get(SHADOW_OK_FN) === SHADOW_OK_BODY && catalog.fns.get(SHADOW_REPORT_FN) === SHADOW_REPORT_BODY;
    if (needFns && !fnsCurrent) {
      const r = await inLockedTx(c, CREATE_SHADOW_FUNCTIONS_SQL);
      if (r === 'busy') {
        const result: RlsShadowReconcileResult = {
          mode, applicable: true, ddl, ignoredTables: ignored,
          tables: want.map((t) => ({ table: t, state: 'pending', error: 'migration-lock-busy', at: at(), ...(catalog.tables.get(t)?.enforce ? { enforcedInDb: true as const } : {}) })),
        };
        return finish(result, pool, env, opts);
      }
      ddl += CREATE_SHADOW_FUNCTIONS_SQL.length;
    }
    for (const table of managed) {
      const cur = catalog.tables.get(table);
      const tgt = target.get(table);
      if (!cur || !tgt) continue;
      const t = ident(table);
      const stmts: string[] = [];
      if (tgt.want === 'shadow') {
        if (cur.enforce) stmts.push(`DROP POLICY IF EXISTS ${ENFORCE_POLICY} ON ${t}`);
        if (!cur.ours || cur.version !== SHADOW_POLICY_VERSION) {
          if (cur.ours) stmts.push(`DROP POLICY IF EXISTS ${SHADOW_POLICY} ON ${t}`);
          stmts.push(...createShadowPolicySql(table));
        }
      } else if (tgt.want === 'enforce') {
        if (!cur.enforce || cur.enforceVersion !== ENFORCE_POLICY_VERSION) {
          if (cur.enforce) stmts.push(`DROP POLICY IF EXISTS ${ENFORCE_POLICY} ON ${t}`);
          stmts.push(...createEnforcePolicySql(table));
        }
        // The shadow policy is permissive and admits every row: it must go in the same transaction.
        if (cur.ours) stmts.push(`DROP POLICY IF EXISTS ${SHADOW_POLICY} ON ${t}`);
      }
      if (tgt.want !== 'off') {
        if (!cur.rls) stmts.push(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
        if (!cur.force) stmts.push(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY`);
      } else if (cur.ours || cur.enforce) {
        // The flags come off BEFORE the policies go: with the flags on and no
        // policy, a table denies every row (the default-deny of row security).
        if (cur.others === 0) {
          if (cur.force) stmts.push(`ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY`);
          if (cur.rls) stmts.push(`ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY`);
        }
        if (cur.ours) stmts.push(`DROP POLICY IF EXISTS ${SHADOW_POLICY} ON ${t}`);
        if (cur.enforce) stmts.push(`DROP POLICY IF EXISTS ${ENFORCE_POLICY} ON ${t}`);
      }
      const blocked = tgt.blocked ? { blocked: tgt.blocked } : {};
      const kept = tgt.kept ? { kept: true as const } : {};
      if (stmts.length === 0) {
        if (tgt.want !== 'off') statuses.push({ table, state: tgt.want, at: at(), ...blocked, ...kept, ...(tgt.want === 'enforce' ? { enforcedInDb: true as const } : {}) });
        continue;
      }
      const stillEnforced = cur.enforce ? { enforcedInDb: true as const } : {};
      // The record changes with the policy, in the same transaction.
      const change: 'enforce' | 'not-enforced' | null = tgt.want === 'enforce' && !cur.enforce ? 'enforce' : tgt.want !== 'enforce' && cur.enforce ? 'not-enforced' : null;
      try {
        const r = await inLockedTx(c, stmts, change ? (tx) => recordEnforceChange(tx, table, change, mode) : undefined);
        if (r === 'busy') {
          statuses.push({ table, state: 'pending', error: 'migration-lock-busy', at: at(), ...blocked, ...stillEnforced });
          log.warn('pg_rls_shadow_pending', { table, reason: 'migration-lock-busy', note: 'another instance holds the migration lock; retrying in the background' });
          continue;
        }
        ddl += stmts.length;
        statuses.push({ table, state: tgt.want, at: at(), ...blocked, ...kept, ...(tgt.want === 'enforce' ? { enforcedInDb: true as const } : {}) });
        log.info(tgt.want === 'enforce' ? 'pg_rls_enforce_applied' : tgt.want === 'shadow' ? 'pg_rls_shadow_applied' : 'pg_rls_shadow_removed', { table, statements: stmts.length, ...(cur.enforce && tgt.want !== 'enforce' ? { rolledBackFrom: 'enforce' } : {}) });
      } catch (err) {
        const code = sqlstate(err);
        // 55P03 lock_not_available: the 2 s lock_timeout. Retried in the background.
        const state: ShadowTableState = code === '55P03' ? 'pending' : 'failed';
        statuses.push({ table, state, error: code, at: at(), ...blocked, ...stillEnforced });
        log.warn(state === 'pending' ? 'pg_rls_shadow_pending' : 'pg_rls_shadow_failed', { table, stage: 'ddl', sqlstate: code, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      }
    }
    // No shadow policy wanted or left anywhere: drop the functions too, so off leaves no trace.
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
    const before = managed.filter((t) => catalog.tables.get(t)?.enforce === true);
    const after = statuses.filter((s) => s.enforcedInDb === true).map((s) => s.table).sort();
    if (opts.enforcedChanged && (before.length !== after.length || before.some((t) => !after.includes(t)))) opts.enforcedChanged(after);
    return finish({ mode, applicable: true, tables: statuses, ddl, ignoredTables: ignored }, pool, env, opts);
  } catch (err) {
    broken = true;
    throw err;
  } finally {
    c.release(broken ? true : undefined);
  }
}

function finish(result: RlsShadowReconcileResult, pool: ReconcilePool, env: NodeJS.ProcessEnv, opts: ReconcileOptions): RlsShadowReconcileResult {
  dbState.last = result;
  // The adapter stamps a transaction's site on its client only while a table carries a policy.
  setTxSiteStamping(result.tables.some((t) => t.state === 'shadow' || t.state === 'enforce' || t.state === 'pending'));
  // What the adapter binds and what it refuses. A table whose enforcing policy
  // is still on (a pending or failed swap back) keeps being bound: an unbound
  // statement on it would read as an empty table.
  const binds = rlsModeBinds(effectivePgRlsMode(env));
  const next = {
    bind: result.tables.filter((t) => t.enforcedInDb === true || (binds && t.state !== 'off')).map((t) => t.table),
    enforced: result.tables.filter((t) => t.enforcedInDb === true).map((t) => t.table),
  };
  // Review HIGH-3: a pass that could not read the catalog does not know what is
  // enforced, so it may only ADD to what this instance binds and refuses. Only a
  // successful read may narrow it.
  if (result.catalogUnreadable) addRlsBoundTables(next.bind, next.enforced);
  else setRlsRuntimeTables(next);
  // A lock wait retries until it clears; an unreadable catalog a bounded number
  // of times. A failed DDL (for example 42501, the login does not own the table)
  // needs a fix and a restart, so it is not retried.
  if (result.catalogUnreadable) dbState.catalogRetries += 1; else dbState.catalogRetries = 0;
  const retry = result.tables.some((t) => t.state === 'pending')
    || (result.catalogUnreadable === true && dbState.catalogRetries <= SHADOW_CATALOG_RETRIES);
  if (retry && dbState.retry === null && !dbState.closed) {
    dbState.retry = setTimeout(() => {
      dbState.retry = null;
      void startRlsShadowReconcile(pool, env, opts);
    }, SHADOW_RETRY_MS);
    dbState.retry.unref?.();
  }
  return result;
}

/** Only "no such relation / function" means this database has no row-level security catalog. */
function catalogAbsent(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  if (code === '42P01' || code === '42883') return true;
  // pg-mem (the unit tests' emulator) sends no SQLSTATE; it names the missing
  // catalog relation instead. A real server always sends one, and a dropped
  // connection's message never matches this, so it still rethrows.
  return code === undefined && err instanceof Error && /^relation "pg_policy" does not exist/.test(err.message);
}

type CatalogQuery = { query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };

/**
 * The tables that carry the ENFORCING policy right now (one catalog read), and
 * whether this database has a row-level security catalog at all.
 * `applicable: false` only for a missing catalog (42P01 / 42883). Any other
 * failure THROWS (review HIGH-3): a boot that cannot tell whether a table is
 * enforced must not serve as if none were.
 */
export async function readEnforcedCatalog(pool: CatalogQuery): Promise<{ applicable: boolean; tables: string[] }> {
  try {
    const r = await pool.query(
      `SELECT c.relname::text AS t FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND p.polname = $1`,
      [ENFORCE_POLICY],
    );
    return { applicable: true, tables: r.rows.map((x) => String(x.t)).filter((t) => Object.prototype.hasOwnProperty.call(RLS_SHAPE_MAP, t)).sort() };
  } catch (err) {
    if (catalogAbsent(err)) return { applicable: false, tables: [] };
    throw err;
  }
}

/**
 * The tables that carry the ENFORCING policy right now. The adapter awaits this
 * before it serves anything, so a boot that follows an enforcing one binds those
 * tables from its first statement, whatever its own env says. Empty only on a
 * database with no row-level security catalog; any other error is thrown.
 */
export async function enforcedTablesInCatalog(pool: CatalogQuery): Promise<string[]> {
  return (await readEnforcedCatalog(pool)).tables;
}

/**
 * Start a reconcile without waiting for it (boot), unless one is running. The
 * returned promise never rejects; a refused mode is thrown by `readPgRlsMode`
 * at boot, before this is called.
 */
export function startRlsShadowReconcile(pool: ReconcilePool, env: NodeJS.ProcessEnv = process.env, opts: ReconcileOptions = {}): Promise<RlsShadowReconcileResult | null> {
  if (dbState.inFlight) return dbState.inFlight;
  dbState.closed = false;
  const safe: Promise<RlsShadowReconcileResult | null> = reconcileRlsShadow(pool, env, opts).then((r) => r, (err: unknown) => {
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
  setRlsRuntimeTables({ bind: [], enforced: [] });
}
