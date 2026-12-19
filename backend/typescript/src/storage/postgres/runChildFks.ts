/**
 * ADR 1222 D3 — Postgres foreign keys from the run's child tables to `runs`,
 * `NOT VALID`, applied by a boot reconciler (the ISO-6b shape of
 * `rlsShadowPolicies.ts`), never by a numbered migration.
 *
 *     ALTER TABLE <child> ADD CONSTRAINT openwop_run_child_fk_<child>
 *       FOREIGN KEY (run_id) REFERENCES runs (run_id) ON DELETE CASCADE NOT VALID
 *
 * WHY A RECONCILER. `ADD CONSTRAINT … FOREIGN KEY` takes SHARE ROW EXCLUSIVE on
 * the child AND on `runs`. A numbered migration that waited for that lock
 * behind a rolling deploy's old revision would hold boot. Here each table is
 * its own short transaction under `SET LOCAL lock_timeout = '2s'` and the app
 * migration try-lock; a lock that does not come leaves the table `pending`, and
 * a timer retries every 3 minutes. Boot never awaits it.
 *
 * WHY `NOT VALID`. It scans nothing, so the lock is held for milliseconds, and
 * it rejects nothing that exists: existing orphans stay (ADR 1222 D5 cleans
 * them). New rows are enforced from the moment it commits, so an append for a
 * deleted run is a 23503 the adapter maps to `RunChildRunMissingError`.
 *
 * NEVER VALIDATES. `VALIDATE CONSTRAINT` is ADR 1222 P8 and needs the D2 gauge
 * to read complete and zero, and the operator's cleanup (P7). Nothing in this
 * module issues it; a ratchet (`adr1222-run-children.test.ts`) keeps it so.
 *
 * `OPENWOP_PG_RUN_CHILD_FK` = `off` | `cold` (default) | `all`. `off` drops the
 * constraints (metadata only). Compare-first against `pg_constraint`: an
 * unchanged env issues no DDL. A database whose catalog cannot answer (pg-mem)
 * reports `applicable: false` and is left alone.
 */
import { createLogger } from '../../observability/logger.js';
import { APP_MIGRATION_LOCK_ID, MIGRATION_LOCK_CLASS } from './schema.js';
import { beginTenantTx } from '../tenantTxContext.js';
import { RUN_CHILD_FK_TIER, RUN_CHILD_TABLES, readRunChildFkMode, runChildFkName, runChildKeyedTables, type RunChildFkMode, type RunChildTable } from '../runChildren.js';

const log = createLogger('storage.run-child-fk');

export const RUN_CHILD_FK_LOCK_TIMEOUT = '2s';
export const RUN_CHILD_FK_RETRY_MS = 3 * 60_000;

/** The `ADD CONSTRAINT` statement for one table. `NOT VALID` is load-bearing. */
export function addRunChildFkSql(table: RunChildTable): string {
  return `ALTER TABLE ${table} ADD CONSTRAINT ${runChildFkName(table)} FOREIGN KEY (run_id) REFERENCES runs (run_id) ON DELETE CASCADE NOT VALID`;
}

export function dropRunChildFkSql(table: RunChildTable): string {
  return `ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${runChildFkName(table)}`;
}

/** Tables that can carry a key at all (`RUN_CHILD_FK_TIER` not null). */
export function runChildFkCandidates(): RunChildTable[] {
  return RUN_CHILD_TABLES.filter((t) => RUN_CHILD_FK_TIER[t] !== null);
}

export type RunChildFkState = 'keyed' | 'off' | 'pending' | 'failed';

export interface RunChildFkTableStatus {
  table: RunChildTable;
  state: RunChildFkState;
  /** The constraint is in the catalog now (whatever `state` says). */
  present: boolean;
  /** `pg_constraint.convalidated`. Always false from this module (P8 validates). */
  validated: boolean;
  /** SQLSTATE or reason of a pending/failed change. */
  error?: string;
  at: string;
}

export interface RunChildFkReconcileResult {
  mode: RunChildFkMode;
  /** false: the catalog could not answer (pg-mem); nothing was changed. */
  applicable: boolean;
  tables: RunChildFkTableStatus[];
  /** DDL statements this pass issued (0 on an unchanged env). */
  ddl: number;
}

export interface FkReconcileClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  release(err?: Error | boolean): void;
}
export interface FkReconcilePool {
  connect(): Promise<FkReconcileClient>;
}

const sqlstate = (err: unknown): string => {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'error';
};

/** The run-child constraints on the catalog now, by table. Throws on an unreadable catalog. */
async function readFkCatalog(c: FkReconcileClient): Promise<Map<string, { validated: boolean }>> {
  const names = runChildFkCandidates().map(runChildFkName);
  const r = await c.query(
    `SELECT t.relname::text AS t, c.convalidated AS validated
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema() AND c.contype = 'f' AND c.conname::text = ANY($1::text[])`,
    [names],
  );
  return new Map(r.rows.map((row) => [String(row.t), { validated: row.validated === true }]));
}

/** One short transaction under the lock timeout and the migration try-lock. */
async function inLockedTx(c: FkReconcileClient, statement: string): Promise<'done' | 'busy'> {
  await beginTenantTx(c, 'runChildFkReconcile', { hostJob: 'run-child-fk-reconcile' }, { alsoInBegin: `SET LOCAL lock_timeout = '${RUN_CHILD_FK_LOCK_TIMEOUT}'` });
  try {
    const got = await c.query('SELECT pg_try_advisory_xact_lock($1, $2) AS locked', [MIGRATION_LOCK_CLASS, APP_MIGRATION_LOCK_ID]);
    if (got.rows[0]?.locked !== true) { await c.query('ROLLBACK'); return 'busy'; }
    await c.query(statement);
    await c.query('COMMIT');
    return 'done';
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/**
 * Bring each candidate table to what `OPENWOP_PG_RUN_CHILD_FK` asks for. Never
 * throws for a table (it is `pending` or `failed`); throws only the mode's
 * refusal (before it connects).
 */
export async function reconcileRunChildFks(pool: FkReconcilePool, env: NodeJS.ProcessEnv = process.env): Promise<RunChildFkReconcileResult> {
  const mode = readRunChildFkMode(env);
  const want = new Set(runChildKeyedTables(mode));
  const at = (): string => new Date().toISOString();
  const c = await pool.connect();
  let broken = false;
  try {
    let catalog: Map<string, { validated: boolean }>;
    try {
      catalog = await readFkCatalog(c);
    } catch (err) {
      // pg-mem (and any catalog that cannot answer) — leave the schema alone.
      log.info('pg_run_child_fk_not_applicable', { sqlstate: sqlstate(err), error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
      return { mode, applicable: false, tables: [], ddl: 0 };
    }
    const statuses: RunChildFkTableStatus[] = [];
    let ddl = 0;
    for (const table of runChildFkCandidates()) {
      const now = catalog.get(table);
      const wanted = want.has(table);
      if (wanted === (now !== undefined)) {
        statuses.push({ table, state: wanted ? 'keyed' : 'off', present: now !== undefined, validated: now?.validated ?? false, at: at() });
        continue;
      }
      try {
        const outcome = await inLockedTx(c, wanted ? addRunChildFkSql(table) : dropRunChildFkSql(table));
        if (outcome === 'busy') {
          statuses.push({ table, state: 'pending', present: now !== undefined, validated: now?.validated ?? false, error: 'migration-lock-busy', at: at() });
          log.warn('pg_run_child_fk_pending', { table, reason: 'migration-lock-busy' });
          continue;
        }
        ddl += 1;
        statuses.push({ table, state: wanted ? 'keyed' : 'off', present: wanted, validated: false, at: at() });
        log.info(wanted ? 'pg_run_child_fk_added' : 'pg_run_child_fk_dropped', { table, notValid: wanted });
      } catch (err) {
        const code = sqlstate(err);
        // 55P03 lock_not_available: the 2 s lock_timeout. Retried in the background.
        const state: RunChildFkState = code === '55P03' ? 'pending' : 'failed';
        statuses.push({ table, state, present: now !== undefined, validated: now?.validated ?? false, error: code, at: at() });
        log.warn(state === 'pending' ? 'pg_run_child_fk_pending' : 'pg_run_child_fk_failed', { table, sqlstate: code, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      }
    }
    return { mode, applicable: true, tables: statuses, ddl };
  } catch (err) {
    broken = true;
    throw err;
  } finally {
    c.release(broken ? true : undefined);
  }
}

let lastResult: RunChildFkReconcileResult | null = null;

/** The last reconcile's result in this process (Data Health), or null. */
export function lastRunChildFkReconcile(): RunChildFkReconcileResult | null {
  return lastResult;
}

/**
 * The adapter's handle: `start()` runs a pass without being awaited by boot and
 * schedules a retry while any table is `pending`; `stop()` cancels the retry
 * (adapter close); `settled()` is the running pass, if any.
 */
export function createRunChildFkReconciler(pool: FkReconcilePool, env: NodeJS.ProcessEnv = process.env, retryMs: number = RUN_CHILD_FK_RETRY_MS) {
  let inFlight: Promise<RunChildFkReconcileResult | null> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const start = (): Promise<RunChildFkReconcileResult | null> => {
    if (inFlight) return inFlight;
    const p: Promise<RunChildFkReconcileResult | null> = reconcileRunChildFks(pool, env).then((r) => {
      lastResult = r;
      if (r.tables.some((t) => t.state === 'pending') && retry === null && !closed) {
        retry = setTimeout(() => { retry = null; void start(); }, retryMs);
        retry.unref?.();
      }
      return r;
    }, (err: unknown) => {
      log.error('pg_run_child_fk_reconcile_failed', { error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      return null;
    }).finally(() => { if (inFlight === p) inFlight = null; });
    inFlight = p;
    return p;
  };
  return {
    start,
    stop(): void {
      closed = true;
      if (retry) { clearTimeout(retry); retry = null; }
    },
    settled(): Promise<unknown> {
      return inFlight ?? Promise.resolve();
    },
    retryScheduled(): boolean {
      return retry !== null;
    },
  };
}
