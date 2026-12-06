/**
 * ADR 1185 ISO-6a — the app-side result-row tenant shadow (Wave 3 ruling §2.1,
 * ADR 1185 D5 correction "two layers").
 *
 * WHAT IT DOES. When a statement runs for a tenant (a request or a run, ADR
 * 1189's scope) and not as a host job, the rows it RETURNS are inspected after
 * the fact. A row whose non-null `tenant_id` is not the scope's tenant is
 * counted as `cross_tenant`, by table, with a bounded sample of statement
 * fingerprints. `'__global__'` (the BYOK global sentinel) is counted apart as
 * `global_read`, the census for ADR 1185 D3's `byok-global-resolve` scope.
 *
 * WHERE. Three hooks, all installed by the adapters:
 *   - Postgres autocommit: the adapter's existing `pool.query` pass-through
 *     (ADR 1189 counting) hands each result promise to `watchPgResult`;
 *   - Postgres transactions: `beginTenantTx` / `beginTenantTxFolded` stamp the
 *     checked-out client (`stampTxClient`), whose `query` is wrapped once; the
 *     stamp ends at COMMIT / ROLLBACK or when the pool releases the client;
 *   - SQLite: `db.prepare` is wrapped once at open (`installSqliteRowShadow`),
 *     so every statement's `.get` / `.all` gets the same check.
 *
 * NEVER CHANGES ANYTHING. The result the caller receives is the same object
 * (Postgres: the same promise; the shadow chains its own `.then` with a no-op
 * rejection handler, so it can neither reject nor add an unhandled rejection).
 * It never throws into a query, never writes durable state, and never logs row
 * data or values: only the table, a statement fingerprint (literals replaced),
 * the call site and counts. Tenant ids are not logged here either.
 *
 * SKIPPED. Rows read under the host-job bypass (ADR 1189's `app.tenant_bypass`
 * scope); statements with no tenant scope (ADR 1189 counts those per site); and
 * rows from a table the RLS shape map marks `host-only`, `tenant-or-shared-read`
 * or `retired`. The table is read from the statement text, and only on a
 * mismatch: the first FROM / JOIN / INTO / UPDATE target the map names. A
 * statement naming no mapped table counts as `unknown`, never silently dropped.
 *
 * WHAT IT CANNOT SEE (layer 6b, the database policies, covers these inside
 * scoped transactions): writes without RETURNING, filters and counts, and rows
 * whose select list omits `tenant_id`. SQLite's `.iterate()` (one call site)
 * is not wrapped.
 *
 * OFF BY DEFAULT. `OPENWOP_TENANT_SHADOW=log` turns it on; anything else is off.
 * The value is read once per process. Off, the Postgres hook costs one boolean
 * read per statement and allocates nothing, a transaction client is never
 * stamped or wrapped, and SQLite's `prepare` is not wrapped at all.
 */
import type { DbTxScope } from './tenantTxContext.js';
import { RLS_SHAPE_MAP } from './postgres/rlsShapeMap.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('storage.tenant-shadow');

export type TenantShadowMode = 'off' | 'log';

/** The BYOK global sentinel (`byok_secrets.tenant_id` default). */
export const GLOBAL_TENANT_SENTINEL = '__global__';

/** Parse `OPENWOP_TENANT_SHADOW`. Only `log` turns the shadow on. */
export function readTenantShadowMode(env: NodeJS.ProcessEnv = process.env): TenantShadowMode {
  return (env.OPENWOP_TENANT_SHADOW ?? '').trim().toLowerCase() === 'log' ? 'log' : 'off';
}

let cachedMode: TenantShadowMode | undefined;

/** The mode for this process, read from the env once. */
export function tenantRowShadowMode(): TenantShadowMode {
  if (cachedMode === undefined) cachedMode = readTenantShadowMode();
  return cachedMode;
}

/** Whether the shadow is on. One cached read: the hot-path check. */
export function tenantRowShadowOn(): boolean {
  return (cachedMode ?? tenantRowShadowMode()) === 'log';
}

// ── classification ──────────────────────────────────────────────────────────

const TABLE_RE = /\b(?:from|join|into|update)\s+(?:only\s+)?"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;

/**
 * The table a statement's rows most likely come from: the first FROM / JOIN /
 * INTO / UPDATE target the shape map names, else `unknown`. Only called on a
 * mismatch, so its cost is off the hot path.
 */
export function statementTable(sql: string): string {
  TABLE_RE.lastIndex = 0;
  for (let m = TABLE_RE.exec(sql); m !== null; m = TABLE_RE.exec(sql)) {
    const name = (m[1] ?? '').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(RLS_SHAPE_MAP, name)) return name;
  }
  return 'unknown';
}

/** A table whose rows the shadow does not judge (host-only, shared-read, retired). */
export function shadowSkipsTable(table: string): boolean {
  const e = Object.prototype.hasOwnProperty.call(RLS_SHAPE_MAP, table) ? RLS_SHAPE_MAP[table] : undefined;
  return e !== undefined && e.shape !== 'tenant-private';
}

/** A statement's shape with no values: string and number literals become `?`,
 *  whitespace collapses, at most 160 characters. Never row data. */
export function statementFingerprint(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

// ── counters (in-process, per instance) ─────────────────────────────────────

/** Distinct tables kept; the rest fold into `other`. */
export const MAX_SHADOW_TABLES = 64;
/** Distinct statement fingerprints kept per table; the rest fold into `other`. */
export const MAX_SHADOW_SAMPLES = 8;
/** At most one log line per table per this many ms. */
export const SHADOW_LOG_INTERVAL_MS = 60_000;

interface TableCounts {
  crossTenant: number;
  globalRead: number;
  lastAt: number;
  lastCrossAt: number;
  samples: Map<string, number>;
  lastLogAt: number;
  suppressed: number;
}

const state = {
  since: Date.now(),
  /** Results inspected (a statement or a SQLite get/all call). */
  inspected: 0,
  /** Mismatched rows dropped because their table is host-only / shared-read / retired. */
  skippedRows: 0,
  tables: new Map<string, TableCounts>(),
};

function tableCounts(table: string): TableCounts {
  const key = state.tables.has(table) || state.tables.size < MAX_SHADOW_TABLES ? table : 'other';
  let c = state.tables.get(key);
  if (!c) {
    c = { crossTenant: 0, globalRead: 0, lastAt: 0, lastCrossAt: 0, samples: new Map(), lastLogAt: 0, suppressed: 0 };
    state.tables.set(key, c);
  }
  return c;
}

function record(table: string, cross: number, global: number, sql: string, site: string | undefined): void {
  const c = tableCounts(table);
  const now = Date.now();
  c.crossTenant += cross;
  c.globalRead += global;
  c.lastAt = now;
  if (cross > 0) c.lastCrossAt = now;
  const fp = statementFingerprint(sql);
  const sample = site ? `${site}: ${fp}` : fp;
  const key = c.samples.has(sample) || c.samples.size < MAX_SHADOW_SAMPLES ? sample : 'other';
  c.samples.set(key, (c.samples.get(key) ?? 0) + 1);
  if (cross === 0) return; // a global read is a census, not a violation: no log line
  if (now - c.lastLogAt < SHADOW_LOG_INTERVAL_MS) { c.suppressed += 1; return; }
  log.warn('rls_shadow_violation', {
    layer: 'app', table, kind: 'cross_tenant', rows: cross, statement: fp,
    ...(site ? { site } : {}), suppressedSinceLast: c.suppressed, totalCrossTenant: c.crossTenant,
  });
  c.lastLogAt = now;
  c.suppressed = 0;
}

/**
 * Inspect a list of rows returned to `tenant`. One property read and compare
 * per row; the statement is classified only once a row mismatches.
 */
export function inspectRows(rows: readonly unknown[], tenant: string, sql: string, site?: string): void {
  state.inspected += 1;
  let cross = 0;
  let global = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === null || typeof row !== 'object') continue;
    const t = (row as { tenant_id?: unknown }).tenant_id;
    if (typeof t !== 'string' || t === tenant) continue;
    if (t === GLOBAL_TENANT_SENTINEL) global += 1; else cross += 1;
  }
  if (cross === 0 && global === 0) return;
  const table = statementTable(sql);
  if (shadowSkipsTable(table)) { state.skippedRows += cross + global; return; }
  record(table, cross, global, sql, site);
}

/** A node-postgres result: one `{ rows }`, or an array of them (multi-statement). */
function inspectPgResult(res: unknown, tenant: string, sql: string, site: string | undefined): void {
  if (Array.isArray(res)) {
    for (const r of res) inspectPgResult(r, tenant, sql, site);
    return;
  }
  if (res === null || typeof res !== 'object') return;
  const rows = (res as { rows?: unknown }).rows;
  if (Array.isArray(rows) && rows.length > 0) inspectRows(rows, tenant, sql, site);
}

function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return v !== null && (typeof v === 'object' || typeof v === 'function') && typeof (v as { then?: unknown }).then === 'function';
}

/** The SQL text of a `query()` first argument (a string or a `{ text }` config). */
export function sqlTextOf(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg !== null && typeof arg === 'object') {
    const text = (arg as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
}

const ignore = (): void => undefined;

/** Whether a scope is one the shadow judges: a tenant, and no host-job bypass. */
export function shadowJudges(scope: DbTxScope): scope is DbTxScope & { tenantId: string } {
  return scope.tenantId !== undefined && scope.hostJob === undefined;
}

/**
 * Watch one Postgres statement's result. `out` is what `query()` returned and
 * is handed back to the caller untouched; this only chains an observer onto it.
 * A callback-style call (no promise) is not watched.
 */
export function watchPgResult(out: unknown, scope: DbTxScope, sqlArg: unknown, site?: string): void {
  if (!shadowJudges(scope) || !isPromiseLike(out)) return;
  const tenant = scope.tenantId;
  void out.then((res) => {
    try { inspectPgResult(res, tenant, sqlTextOf(sqlArg), site); } catch { /* the shadow never fails a query */ }
  }, ignore);
}

// ── Postgres transaction clients ────────────────────────────────────────────

interface TxStamp { tenantId: string; site: string }
const stamps = new WeakMap<object, TxStamp>();
const wrappedClients = new WeakSet<object>();
const TX_END_RE = /^\s*(?:commit|rollback|end|abort)\b/i;

/** The client surface the stamp needs (`pg.PoolClient` satisfies it). */
export interface ShadowTxClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

/**
 * ADR 1185 ISO-6b — the database layer's notices fire outside the query's async
 * context, so the adapter attributes each one to the site `beginTenantTx`
 * stamped on the client. The stamp is kept only while a table is shadowed
 * (`setTxSiteStamping`, set by the policy reconciler), and cleared on release.
 */
let siteStamping = false;
const txSites = new WeakMap<object, string>();

export function setTxSiteStamping(on: boolean): void {
  siteStamping = on;
}

/** The site of the transaction running on `client`, if stamped. */
export function txSiteOf(client: object): string | undefined {
  return txSites.get(client);
}

/**
 * Called by `beginTenantTx` once its BEGIN succeeded. With the shadow on and a
 * judged scope, the client's statements are watched until COMMIT / ROLLBACK
 * (or release). Off, it returns before touching the client (and, with no table
 * shadowed in the database, before recording the site).
 */
export function stampTxClient(client: ShadowTxClient, site: string, scope: DbTxScope): void {
  if (siteStamping) txSites.set(client, site);
  if (!tenantRowShadowOn()) return;
  if (!shadowJudges(scope)) { stamps.delete(client); return; }
  stamps.set(client, { tenantId: scope.tenantId, site });
  if (!wrappedClients.has(client)) wrapTxClient(client);
}

/** The pool released the client: its transaction is over. */
export function clearTxClientStamp(client: object): void {
  stamps.delete(client);
  txSites.delete(client);
}

function wrapTxClient(client: ShadowTxClient): void {
  wrappedClients.add(client);
  const found: unknown = Reflect.get(client, 'query');
  if (typeof found !== 'function') return;
  const original = found;
  const shadowedTxQuery = function shadowedTxQuery(...args: unknown[]): unknown {
    const out: unknown = Reflect.apply(original, client, args);
    const s = stamps.get(client);
    if (s !== undefined) {
      const sql = sqlTextOf(args[0]);
      if (TX_END_RE.test(sql)) stamps.delete(client);
      else watchPgResult(out, { tenantId: s.tenantId }, sql, s.site);
    }
    return out;
  };
  Object.defineProperty(client, 'query', { value: shadowedTxQuery, writable: true, configurable: true, enumerable: false });
}

// ── SQLite ──────────────────────────────────────────────────────────────────

/**
 * Wrap `db.prepare` once, at open, so every statement's `.get` / `.all` result
 * is inspected under the scope `resolveScope` returns at call time. Returns
 * false (and changes nothing) when the shadow is off.
 */
export function installSqliteRowShadow(db: object, resolveScope: () => DbTxScope): boolean {
  if (!tenantRowShadowOn()) return false;
  const found: unknown = Reflect.get(db, 'prepare');
  if (typeof found !== 'function') return false;
  const prepare = found;
  const shadowedPrepare = function shadowedPrepare(...args: unknown[]): unknown {
    const stmt: unknown = Reflect.apply(prepare, db, args);
    if (stmt !== null && typeof stmt === 'object') wrapSqliteStatement(stmt, sqlTextOf(args[0]), resolveScope);
    return stmt;
  };
  Object.defineProperty(db, 'prepare', { value: shadowedPrepare, writable: true, configurable: true, enumerable: false });
  return true;
}

function wrapSqliteStatement(stmt: object, sql: string, resolveScope: () => DbTxScope): void {
  for (const method of ['get', 'all'] as const) {
    const found: unknown = Reflect.get(stmt, method);
    if (typeof found !== 'function') continue;
    const original = found;
    const many = method === 'all';
    const wrapped = function shadowedSqliteRead(...args: unknown[]): unknown {
      const out: unknown = Reflect.apply(original, stmt, args);
      try {
        const scope = resolveScope();
        if (shadowJudges(scope)) {
          if (many) { if (Array.isArray(out) && out.length > 0) inspectRows(out, scope.tenantId, sql); }
          else if (out !== undefined) inspectRows([out], scope.tenantId, sql);
        }
      } catch { /* the shadow never fails a query */ }
      return out;
    };
    Object.defineProperty(stmt, method, { value: wrapped, writable: true, configurable: true, enumerable: false });
  }
}

// ── reading ─────────────────────────────────────────────────────────────────

export interface TenantRowShadowTable {
  table: string;
  crossTenant: number;
  globalRead: number;
  /** ISO time of the last mismatch on this table, or null. */
  lastAt: string | null;
  /** Statement fingerprints (prefixed by the transaction's site when known), most frequent first. */
  samples: Array<{ statement: string; count: number }>;
}

export interface TenantRowShadowSnapshot {
  mode: TenantShadowMode;
  since: string;
  inspected: number;
  skippedRows: number;
  crossTenant: number;
  globalRead: number;
  /** ISO time of the newest cross-tenant row, or null. */
  lastCrossTenantAt: string | null;
  /** Tables with any mismatch, most cross-tenant rows first. */
  tables: TenantRowShadowTable[];
}

/** A copy of the counters (Data Health, tests). */
export function tenantRowShadowSnapshot(): TenantRowShadowSnapshot {
  const tables: TenantRowShadowTable[] = [...state.tables.entries()].map(([table, c]) => ({
    table,
    crossTenant: c.crossTenant,
    globalRead: c.globalRead,
    lastAt: c.lastAt > 0 ? new Date(c.lastAt).toISOString() : null,
    samples: [...c.samples.entries()].map(([statement, count]) => ({ statement, count })).sort((a, b) => b.count - a.count || a.statement.localeCompare(b.statement)),
  })).sort((a, b) => b.crossTenant - a.crossTenant || b.globalRead - a.globalRead || a.table.localeCompare(b.table));
  let lastCross = 0;
  for (const c of state.tables.values()) if (c.lastCrossAt > lastCross) lastCross = c.lastCrossAt;
  return {
    mode: tenantRowShadowMode(),
    since: new Date(state.since).toISOString(),
    inspected: state.inspected,
    skippedRows: state.skippedRows,
    crossTenant: tables.reduce((s, t) => s + t.crossTenant, 0),
    globalRead: tables.reduce((s, t) => s + t.globalRead, 0),
    lastCrossTenantAt: lastCross > 0 ? new Date(lastCross).toISOString() : null,
    tables,
  };
}

/** Test seam: re-read the env and clear the counters. */
export function resetTenantRowShadowForTests(): void {
  cachedMode = undefined;
  state.since = Date.now();
  state.inspected = 0;
  state.skippedRows = 0;
  state.tables = new Map();
}
