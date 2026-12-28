/**
 * ADR 1189 (Data A+ plan ISO-5) — transactions carry the request's tenant.
 *
 * WHAT IT DOES. At the start of every Postgres transaction the adapter opens
 * (`BEGIN`), it sets transaction-local settings from the ambient scope:
 *
 *   - a request or run with a tenant  → `app.tenant_id = <tenant>`
 *   - a host job (interval worker)    → `app.tenant_bypass = 'on'`, `app.tenant_job = <job>`
 *   - neither                         → nothing is set, and the transaction is counted
 *
 * `set_config(…, true)` is `SET LOCAL`: it ends with the transaction, so a
 * pooled connection never carries one tenant into the next checkout (ADR 1185
 * D1, measured there). Autocommit `pool.query` statements are NOT wrapped yet
 * (that is ISO-5c, per port); they are COUNTED here, by scope and, for the
 * untenanted ones, by call site, so ISO-7 can see the gap on Data Health.
 *
 * INERT. No row-level-security policy reads these settings until ISO-6, so this
 * changes no query result. `OPENWOP_DB_TENANT_CONTEXT=off` removes even the
 * extra statement and the counting.
 *
 * FAIL-SAFE (review). The adapter probes `set_config` once at boot; a database
 * that refuses it latches the feature off for the process (`latched-off` on Data
 * Health), so an inert setting can never abort a transaction. A tenant id with a
 * NUL byte (Postgres text cannot hold one) is never bound; it is counted apart.
 * A request's tenant ends with its response: work still running afterwards is
 * counted `after-response` and binds nothing. Detached work must enter
 * `runUnderWorkerContract` with its own scope. One exception (ADR 1238): the
 * async chat turn (`host/conversationExchange.ts`) is a continuation of a
 * protocol request, not a worker, so it enters `withTenantScope(run.tenantId)`
 * instead. That keeps the request's negotiated contract (2) for the turn's
 * event reads, which `runUnderWorkerContract` would reset to the worker
 * contract (1), and rebinds only the tenant, without the request's `ended`.
 * The site is pinned in `test/adr1185-storage-scope-map.test.ts`.
 *
 * THE SCOPE. There is no second `AsyncLocalStorage`: the scope rides the event
 * seat's context (`eventEraAdapter.ts`), which the negotiator enters for every
 * request (tenant read lazily from `req.tenantId`), `runUnderWorkerContract`
 * enters for every interval worker (a host job), and the executor enters with
 * the run's tenant.
 *
 * SQLite and the in-memory store have no session settings and no RLS. They do
 * not call this module; on those backends isolation stays app-layer (ADR 1185 D6).
 */
import { currentSeatDbScope, type RequestDbScope } from './eventEraAdapter.js';
import { stampTxClient, tenantRowShadowOn } from './tenantRowShadow.js';
import { createLogger } from '../observability/logger.js';
import { resolveBatchRequestTimeoutMs, resolveLlmRequestTimeoutMs, resolveRequestTimeoutMs } from '../middleware/requestTimeout.js';

const log = createLogger('storage.tenant-tx-context');

/** `OPENWOP_DB_TENANT_CONTEXT=off|on`, default `on`: the operator's switch
 *  alone. Read per call so a test (or an operator's restart) needs no adapter
 *  reopen. */
export function dbTenantContextSwitchOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.OPENWOP_DB_TENANT_CONTEXT ?? '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false');
}

/** Whether transactions carry the tenant: the switch is on, the boot probe
 *  did not latch the feature off, and no probe is DEFERRED (TXC-2: a probe that
 *  could not reach the database keeps the feature off until a re-probe
 *  succeeds, so an unverified setting never aborts a transaction). */
export function dbTenantContextEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  // ADR 1185 correction 2026-12-03 — while a table is bound for row-level
  // security, only a REFUSAL by the database turns the setting off. A deferred
  // probe (a transient connect failure at boot) must not: with the enforcing
  // policy on a table, a statement that carries no setting reads as an empty
  // table, so "off until a re-probe" would be an outage. If the database then
  // does refuse the setting, the statement fails loudly, which is fail-closed.
  if (requiredByRls) return latch === null;
  return latch === null && deferred === null && dbTenantContextSwitchOn(env);
}

let requiredByRls = false;
/** Set by `storage/rlsEnforce.ts` while any table is bound. */
export function setTenantContextRequired(on: boolean): void {
  requiredByRls = on;
}

/** The scope a bound storage method declared for the call in progress
 *  (`storage/rlsEnforce.ts`). A provider, not an import: that module imports this one. */
let methodDeclaredScope: () => DeclaredTxScope | undefined = () => undefined;
export function setMethodDeclaredScopeProvider(fn: () => DeclaredTxScope | undefined): void {
  methodDeclaredScope = fn;
}

// ── the boot probe and its latch (ADR 1189 review, MEDIUM) ──────────────────

/** Why the feature latched itself off at boot, or null. Per process. */
let latch: { at: string; error: string } | null = null;

/** TXC-2 — a probe that failed BEFORE it could test `set_config` (the connect
 *  or the BEGIN failed: a transient outage, not a refusal). The feature stays
 *  off while this is set, and a timer re-probes. Per process. */
let deferred: { at: string; error: string; attempts: number } | null = null;
let reprobeTimer: ReturnType<typeof setTimeout> | null = null;
/** TXC-2 — re-probe backoff: 30 s doubling to 5 min, at most this many tries. */
const REPROBE_BASE_MS = 30_000;
const REPROBE_MAX_MS = 5 * 60_000;
export const REPROBE_MAX_ATTEMPTS = 50;

/** TXC-2 — the deferred probe, for Data Health: `null` unless the boot probe
 *  could not reach the database and is waiting to re-probe. */
export function tenantContextProbeDeferred(): { at: string; error: string; attempts: number } | null {
  return deferred ? { ...deferred } : null;
}

/** SQLSTATEs that mean the database REFUSED the setting itself (TXC-2): an
 *  unknown/forbidden parameter, missing privilege, an unsupported feature.
 *  Anything else from the probe statement (a dropped connection, a timeout) is
 *  transient and defers instead of latching.
 *
 *  TXC-6 — an error with NO SQLSTATE is transient too. A refusal always comes
 *  from the server, which always sends a code; node-pg's own "Connection
 *  terminated unexpectedly" and a query read timeout carry none. Latching on
 *  those turned the feature off for the life of the process over a blip, and
 *  Data Health then reported a refusal that never happened. Deferring is safe:
 *  the feature stays off until a re-probe succeeds or a real refusal latches. */
const REFUSAL_SQLSTATES = new Set(['42704', '42501', '0A000', '55P02', '22023']);
function isRefusal(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  if (typeof code !== 'string') return false;
  return REFUSAL_SQLSTATES.has(code) || code.startsWith('42');
}

/** The latched-off state, for Data Health. `null` while the feature runs. */
export function tenantContextLatch(): { at: string; error: string } | null {
  return latch ? { ...latch } : null;
}

/** Turn the feature off for this process, as `OPENWOP_DB_TENANT_CONTEXT=off`
 *  does. The first latch wins; later calls change nothing. */
export function latchTenantContextOff(error: string): void {
  if (latch) return;
  latch = { at: new Date().toISOString(), error: error.slice(0, 500) };
}

/** The pooled client the probe checks out (`pg.Pool` satisfies it). */
export interface ProbePool {
  connect(): Promise<TxClient & { release(err?: Error | boolean): void }>;
}

/** The settings the probe sets: every key a transaction can set. */
export const PROBE_SQL = `SELECT set_config('app.tenant_id', 'probe', true), set_config('app.tenant_bypass', 'on', true), set_config('app.tenant_job', 'probe', true)`;

/**
 * TXC-2 (grade fix, 2026-11-29) — ONLY a refusal by the probe statement itself
 * latches. A connect or BEGIN failure (or a transient error from the probe
 * statement: no refusal SQLSTATE) DEFERS: the feature stays off, `onDeferred`
 * is told (the adapter logs `pg_tenant_context_probe_deferred`), and an
 * unref'd timer re-probes with backoff until it succeeds or latches.
 *
 * Probe once at boot, after migrations: `BEGIN; SELECT set_config(…); ROLLBACK`
 * on a pool client. A database that refuses `set_config` on a custom setting
 * (a proxy that forbids it, a server with a restricted `app.*` namespace) would
 * otherwise abort EVERY transaction the adapter opens, turning an inert setting
 * into an outage. On failure the feature latches off for this process, exactly
 * as the switch does, and Data Health says so (`latched-off`). Never throws.
 *
 * Returns `true` when the feature stays on, `false` when it latched off or the
 * switch was already off (no probe is sent then).
 */
export async function probeTenantTxContext(
  pool: ProbePool,
  onLatched: (error: string) => void,
  onDeferred?: (error: string, attempt: number, retryInMs: number | null) => void,
): Promise<boolean> {
  if (!dbTenantContextSwitchOn()) return false;
  if (latch) return false;
  let client: Awaited<ReturnType<ProbePool['connect']>> | undefined;
  let broken = false;
  // Which stage failed: only the probe statement itself can be a refusal.
  let stage: 'connect' | 'begin' | 'probe' = 'connect';
  try {
    client = await pool.connect();
    stage = 'begin';
    await client.query('BEGIN');
    stage = 'probe';
    try {
      await client.query(PROBE_SQL);
    } finally {
      try { await client.query('ROLLBACK'); } catch { broken = true; }
    }
    clearDeferred();
    return true;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (stage === 'probe' && isRefusal(err)) {
      clearDeferred();
      const first = latch === null;
      latchTenantContextOff(error);
      if (first) onLatched(error);
      return false;
    }
    deferProbe(pool, onLatched, onDeferred, error);
    return false;
  } finally {
    // A client whose ROLLBACK failed is in an unknown state: destroy it, never pool it.
    client?.release(broken ? true : undefined);
  }
}

function clearDeferred(): void {
  deferred = null;
  if (reprobeTimer) { clearTimeout(reprobeTimer); reprobeTimer = null; }
}

function deferProbe(
  pool: ProbePool,
  onLatched: (error: string) => void,
  onDeferred: ((error: string, attempt: number, retryInMs: number | null) => void) | undefined,
  error: string,
): void {
  const attempts = (deferred?.attempts ?? 0) + 1;
  deferred = { at: new Date().toISOString(), error: error.slice(0, 500), attempts };
  if (reprobeTimer) { clearTimeout(reprobeTimer); reprobeTimer = null; }
  const retryInMs = attempts >= REPROBE_MAX_ATTEMPTS ? null : Math.min(REPROBE_MAX_MS, REPROBE_BASE_MS * 2 ** (attempts - 1));
  onDeferred?.(error, attempts, retryInMs);
  if (retryInMs === null) return; // stays deferred (off) for the life of the process
  reprobeTimer = setTimeout(() => {
    reprobeTimer = null;
    void probeTenantTxContext(pool, onLatched, onDeferred).catch(() => undefined);
  }, retryInMs);
  reprobeTimer.unref?.();
}

/** What a transaction or statement runs as. */
export interface DbTxScope {
  tenantId?: string;
  hostJob?: string;
  /** Set when the scope carries no tenant for a counted reason (never bound):
   *  - `after-response`: the request's response had finished (detached work);
   *  - `unbindable-tenant-id`: the tenant id contains a NUL byte, which Postgres
   *    text cannot hold, so binding it would abort the transaction. */
  untenanted?: 'after-response' | 'unbindable-tenant-id';
  /** TXC-3 — the request's client went away before its response finished. The
   *  handler may still be running, so the tenant is KEPT and bound; the work is
   *  counted in its own `aborted` bucket. */
  aborted?: true;
}

/** A tenant id Postgres can bind as text. A NUL byte aborts the statement
 *  ("invalid byte sequence for encoding UTF8: 0x00"). */
export function bindableTenantId(tenantId: string): boolean {
  return !tenantId.includes('\0');
}

/**
 * TXC-N3 — how long an ABORTED request keeps its tenant, read when the abort
 * happens: the LONGEST request budget this host grants (the default, LLM and
 * batch timeouts of `middleware/requestTimeout.ts`, whichever is largest), so
 * a handler still inside its own deadline is never cut off.
 *
 * `null` when any of those budgets is `0` (that class of request has no
 * deadline). The scope then ends after `ABORTED_SCOPE_GRACE_CEILING_MS`
 * instead (grade fix TXC-7): it used to be never ended by a timer, so an
 * aborted request of that class kept its tenant, and `req`, for ever.
 *
 * Streaming routes are exempt from the request timeout, so a stream's handler
 * can legitimately outlive this grace. It normally stops on `close`; if it does
 * not, its later work binds no tenant and counts `after-response`. Nothing
 * reads the setting until ISO-6, so that is a counting change only, and
 * ISO-6 must revisit it for streams.
 */
/** TXC-7 — the end of an aborted scope when no request budget bounds it
 *  (a budget of `0`). Long enough for any real handler, so the tenant is kept
 *  while it runs; finite, so the scope and `req` are always released. */
export const ABORTED_SCOPE_GRACE_CEILING_MS = 30 * 60_000;

export function abortedRequestScopeGraceMs(): number | null {
  const budgets = [resolveRequestTimeoutMs(), resolveLlmRequestTimeoutMs(), resolveBatchRequestTimeoutMs()];
  if (budgets.some((ms) => ms === 0)) return null;
  return Math.max(...budgets);
}

/**
 * The request scope the negotiator parks (ADR 1189 review, MEDIUM). The tenant
 * is read lazily from `req.tenantId`; once the response has finished the scope
 * reports `ended` and carries no tenant, so work that outlives the request is
 * not attributed to it. The closures hold `req` only until then: the
 * response's `finish` drops the reference, so a long-lived continuation does
 * not keep the request object alive.
 *
 * TXC-3 (grade fix, 2026-11-29): `close` ends the scope ONLY when the response
 * had finished writing (`writableFinished`). A `close` before that is a client
 * disconnect while the handler still runs: the tenant is kept (the handler's
 * writes are still that tenant's) and the scope reports `aborted`, which the
 * counters keep in their own bucket. It used to end the tenant there, so a
 * slow handler's later writes went out untenanted.
 *
 * TXC-N3 (2026-11-30): an aborted request's scope ENDS after
 * `abortedRequestScopeGraceMs()` (read at the abort; at
 * `ABORTED_SCOPE_GRACE_CEILING_MS` when it is null, TXC-7). Node emits no `finish` for a response
 * whose client went away, and the negotiator cannot await the handler (Express
 * `next()` returns nothing), so a timer is the only end there is. From then on
 * the request's leftover work binds no tenant and is counted `after-response`,
 * exactly like work that outlives a finished response.
 */
export function requestDbScope(
  req: { tenantId?: string },
  res: { once(event: 'finish' | 'close', listener: () => void): unknown; readonly writableFinished?: boolean },
  graceMs: () => number | null = abortedRequestScopeGraceMs,
): RequestDbScope {
  let live: { tenantId?: string } | undefined = req;
  let aborted = false;
  let grace: ReturnType<typeof setTimeout> | null = null;
  const end = (): void => {
    live = undefined;
    if (grace) { clearTimeout(grace); grace = null; }
  };
  res.once('finish', end);
  res.once('close', () => {
    if (res.writableFinished === true) { end(); return; }
    if (live === undefined || aborted) return;
    aborted = true;
    // TXC-N3 — an aborted response never emits `finish`, so without this the
    // scope never ended: detached work kept the tenant (and `req`) for ever and
    // was never counted `after-response`. The handler gets the longest request
    // budget to finish under its tenant, then the scope ends.
    // TXC-7 — a request class with no deadline still ends, at the ceiling.
    const ms = graceMs() ?? ABORTED_SCOPE_GRACE_CEILING_MS;
    grace = setTimeout(end, ms);
    grace.unref?.();
  });
  return { tenantOf: () => live?.tenantId, ended: () => live === undefined, aborted: () => aborted && live !== undefined };
}

/** What a storage method itself knows, which outranks the ambient scope. */
export interface DeclaredTxScope {
  /** The method's own tenant argument (e.g. `insertRun`'s `run.tenantId`). */
  tenantId?: string;
  /** The method is itself cross-tenant (retention prune, tenant fold). */
  hostJob?: string;
}

/**
 * Resolve the scope of a transaction at `site`.
 *
 * - A method that declares a host job is host scope; it takes a tenant only from
 *   its own argument, never from the request that happened to call it.
 * - A declared tenant outranks the ambient one. A DIFFERENT ambient tenant is
 *   counted as a mismatch (ADR 1185 D7 makes that a typed error at ISO-5a; here
 *   it is only measured, so nothing changes).
 */
export function resolveTxScope(declared: DeclaredTxScope = {}, opts: { countMismatch?: boolean } = {}): DbTxScope {
  const scope = resolveRaw(declared, opts.countMismatch !== false);
  if (scope.tenantId === undefined || bindableTenantId(scope.tenantId)) return scope;
  // ADR 1189 review — never bind a tenant id Postgres cannot hold; count it.
  return scope.hostJob !== undefined ? { hostJob: scope.hostJob } : { untenanted: 'unbindable-tenant-id' };
}

function resolveRaw(own: DeclaredTxScope, countMismatch: boolean): DbTxScope {
  // A transaction that declares nothing itself inherits what the storage method
  // running it declared (ADR 1185 correction 2026-12-03). Its own declaration,
  // when it has one, still wins.
  const declared = own.hostJob === undefined && !own.tenantId ? (methodDeclaredScope() ?? own) : own;
  if (declared.hostJob !== undefined) {
    return declared.tenantId ? { tenantId: declared.tenantId, hostJob: declared.hostJob } : { hostJob: declared.hostJob };
  }
  const ambient = currentSeatDbScope();
  if (declared.tenantId) {
    if (countMismatch && ambient?.tenantId && ambient.tenantId !== declared.tenantId) counters.mismatches += 1;
    return ambient?.hostJob !== undefined ? { tenantId: declared.tenantId, hostJob: ambient.hostJob } : { tenantId: declared.tenantId };
  }
  if (!ambient) return {};
  if (ambient.hostJob !== undefined) return { hostJob: ambient.hostJob };
  if (ambient.afterResponse) return { untenanted: 'after-response' };
  if (!ambient.tenantId) return {};
  return ambient.aborted ? { tenantId: ambient.tenantId, aborted: true } : { tenantId: ambient.tenantId };
}

/** A job name as a SQL literal body: plain identifier characters only, so it
 *  can sit inside `'…'` with no escaping and the bypass needs no parameter. */
export function sanitizeJobName(job: string): string {
  const clean = job.replace(/[^A-Za-z0-9:._/-]/g, '_').slice(0, 64);
  return clean.length > 0 ? clean : 'worker';
}

/**
 * The statements that open a transaction under `scope`.
 *
 * - **bypass only:** ONE round trip. No parameter is needed (the job name is
 *   sanitized to identifier characters), so `BEGIN` and the `set_config` calls go
 *   as one simple-protocol message, exactly the cost of the bare `BEGIN`.
 * - **tenant:** TWO round trips, `BEGIN` then one parameterised `SELECT
 *   set_config('app.tenant_id', $1, true)`. A multi-statement message cannot
 *   carry a bind parameter, and a tenant id is caller-derived text, so it is
 *   never spliced into SQL here.
 * - **neither:** `BEGIN` alone, as before.
 */
export function txBeginStatements(scope: DbTxScope): { begin: string; follow?: { sql: string; params: string[] } } {
  if (scope.tenantId) {
    const fold = txFoldColumns(scope, 1);
    return { begin: 'BEGIN', follow: { sql: `SELECT ${fold.sql.slice(2)}`, params: fold.params } };
  }
  if (scope.hostJob !== undefined) return { begin: `BEGIN; SELECT ${bypassColumns(scope.hostJob)}` };
  return { begin: 'BEGIN' };
}

function bypassColumns(job: string): string {
  return `set_config('app.tenant_bypass', 'on', true), set_config('app.tenant_job', '${sanitizeJobName(job)}', true)`;
}

/**
 * The tenant `set_config` as extra SELECT columns (`, set_config(…, $n, true)…`)
 * to append to a site's own first statement, and the parameters they bind from
 * `$firstParam`. Empty when the scope has no tenant (a bypass, if any, then rode
 * the BEGIN message). This is how the hot transactions pay NO extra round trip.
 */
export function txFoldColumns(scope: DbTxScope, firstParam: number): { sql: string; params: string[] } {
  if (!scope.tenantId) return { sql: '', params: [] };
  const bypass = scope.hostJob !== undefined ? `, ${bypassColumns(scope.hostJob)}` : '';
  return { sql: `, set_config('app.tenant_id', $${firstParam}, true)${bypass}`, params: [scope.tenantId] };
}

/** The narrow client surface `beginTenantTx` needs (`pg.PoolClient` satisfies it). */
export interface TxClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

// ── TXC-N6: per-site latches for surface backends' own databases ────────────

/** Sites whose (foreign) database refused the setting. Per process. Never the
 *  main database's latch: one pack DSN must not turn the feature off for it. */
const foreignLatches = new Map<string, { at: string; error: string }>();

function latchForeignSite(site: string, error: string): void {
  if (foreignLatches.has(site)) return;
  const entry = { at: new Date().toISOString(), error: error.slice(0, 500) };
  foreignLatches.set(site, entry);
  log.warn('pg_tenant_context_foreign_latched_off', {
    site, error: entry.error,
    note: 'a surface backend database refused set_config; this site opens bare transactions on this instance (the main database is unaffected)',
  });
}

/** The foreign sites latched off, for tests and diagnostics. */
export function tenantContextForeignLatches(): Array<{ site: string; at: string; error: string }> {
  return [...foreignLatches.entries()].map(([site, v]) => ({ site, ...v }));
}

/** TXC-N6 — what a site outside the adapter adds to `beginTenantTx`. */
export interface BeginTenantTxOptions {
  /**
   * Parameterless statements sent in the SAME message as `BEGIN`, directly
   * after it (`SET LOCAL statement_timeout = 5000`), so a site that used to
   * send `BEGIN; SET LOCAL …` pays no extra round trip. A host constant only:
   * never caller-derived text.
   */
  alsoInBegin?: string;
  /**
   * The client is a surface backend's own pool (pgvector, the SQL surface),
   * whose DSN the boot probe never checked. Two consequences:
   *   - if that database refuses the tenant setting, the transaction is rolled
   *     back and reopened with a bare `BEGIN`, and the setting latches off for
   *     that SITE only (`tenantContextForeignLatches`, logged once as
   *     `pg_tenant_context_foreign_latched_off`), so the inert setting can never
   *     fail the caller's work. The process-wide latch (D8.1, the main
   *     database's) is never touched. Any other error throws, as before;
   *   - the client is not stamped for the ADR 1185 row shadow, which judges the
   *     adapter's own tables only (a pack's SQL table may have any `tenant_id`).
   */
  foreignDb?: true;
}

function withAlsoInBegin(begin: string, also: string | undefined): string {
  if (!also) return begin;
  // `begin` is `BEGIN` or `BEGIN; SELECT <bypass>`: the extra goes right after BEGIN.
  return `BEGIN; ${also}${begin.slice('BEGIN'.length)}`;
}

/**
 * `BEGIN` on `client` with the tenant settings for `site`. Replaces a bare
 * `await client.query('BEGIN')`; the caller's own COMMIT / ROLLBACK is unchanged
 * and ends the settings with the transaction.
 */
export async function beginTenantTx(client: TxClient, site: string, declared?: DeclaredTxScope, opts: BeginTenantTxOptions = {}): Promise<void> {
  const bare = withAlsoInBegin('BEGIN', opts.alsoInBegin);
  const foreign = opts.foreignDb === true;
  if (!dbTenantContextEnabled() || (foreign && foreignLatches.has(site))) {
    await client.query(bare);
    if (!foreign) shadowUncounted(client, site, declared);
    return;
  }
  const scope = resolveTxScope(declared);
  noteScope(foreign ? counters.foreignTx : counters.tx, scope, site);
  const { begin, follow } = txBeginStatements(scope);
  try {
    await client.query(withAlsoInBegin(begin, opts.alsoInBegin));
    if (follow) await client.query(follow.sql, follow.params);
  } catch (err) {
    if (!foreign || !isRefusal(err) || (begin === 'BEGIN' && !follow)) throw err;
    // The setting may be what this database refused. Retry bare: if that works,
    // the setting was the cause and the feature latches off; if not, it was not,
    // and the retry's own error is the caller's.
    await client.query('ROLLBACK');
    await client.query(bare);
    latchForeignSite(site, err instanceof Error ? err.message : String(err));
    return;
  }
  if (!foreign) stampTxClient(client, site, scope);
}

/**
 * ADR 1185 ISO-6a — with the tenant setting off (switch or latch) the row
 * shadow still judges the transaction, so it resolves the scope itself,
 * without counting it (the ADR 1189 counters report `enabled: false` then).
 */
function shadowUncounted(client: TxClient, site: string, declared: DeclaredTxScope | undefined): void {
  if (tenantRowShadowOn()) stampTxClient(client, site, resolveTxScope(declared, { countMismatch: false }));
}

/** The tenant setting, deferred into the site's first statement. */
export interface TenantFold {
  /** SELECT columns to append to the first statement (`''` when none). */
  sql: (firstParam: number) => string;
  /** The parameters those columns bind, in order. */
  params: readonly string[];
}

const NO_FOLD: TenantFold = { sql: () => '', params: [] };

/**
 * `beginTenantTx` for a transaction whose FIRST statement is a parameterised
 * SELECT the site sends anyway (the per-run / per-session advisory lock in
 * `appendEvent`, `appendEventsBatch`, `appendChatMessage`). The tenant
 * `set_config` rides that SELECT as extra columns, so the hottest transactions
 * in the app add no round trip. The setting is in force before any data
 * statement because the lock statement reads no table.
 *
 *     const fold = await beginTenantTxFolded(client, 'appendEvent');
 *     await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), 1)${fold.sql(2)}`, [runId, ...fold.params]);
 */
export async function beginTenantTxFolded(client: TxClient, site: string, declared?: DeclaredTxScope): Promise<TenantFold> {
  if (!dbTenantContextEnabled()) {
    await client.query('BEGIN');
    shadowUncounted(client, site, declared);
    return NO_FOLD;
  }
  const scope = resolveTxScope(declared);
  noteScope(counters.tx, scope, site);
  // With a tenant the BEGIN is bare and the fold carries the tenant (and the
  // bypass, when both). Without one, txBeginStatements folds any bypass into BEGIN.
  await client.query(txBeginStatements(scope).begin);
  // ADR 1185 ISO-6a — the fold's own SELECT returns only set_config columns
  // (no tenant_id), so stamping before it costs nothing and misses nothing.
  stampTxClient(client, site, scope);
  if (!scope.tenantId) return NO_FOLD;
  return { sql: (n) => txFoldColumns(scope, n).sql, params: [scope.tenantId] };
}

// ── counters (in-process, per instance) ─────────────────────────────────────

/** Cap on distinct untenanted call sites kept; the rest fold into `other`. */
export const MAX_UNTENANTED_SITES = 256;

interface ScopeCounts {
  tenant: number;
  bypass: number;
  none: number;
  /** Ran after its request's response finished (no tenant bound). */
  afterResponse: number;
  /** Carried a tenant id with a NUL byte (no tenant bound). */
  unbindable: number;
  /** TXC-3 — ran for a request whose client disconnected before the response
   *  finished (tenant still bound). */
  aborted: number;
  /** Untenanted (no tenant, no bypass) count by call site. */
  noneBySite: Map<string, number>;
  /** After-response count by call site. */
  afterResponseBySite: Map<string, number>;
}

const fresh = (): ScopeCounts => ({ tenant: 0, bypass: 0, none: 0, afterResponse: 0, unbindable: 0, aborted: 0, noneBySite: new Map(), afterResponseBySite: new Map() });

function bump(m: Map<string, number>, site: string | (() => string)): void {
  const name = typeof site === 'function' ? site() : site;
  const key = m.has(name) || m.size < MAX_UNTENANTED_SITES ? name : 'other';
  m.set(key, (m.get(key) ?? 0) + 1);
}

const counters = {
  since: new Date().toISOString(),
  /** Transactions opened through `beginTenantTx`. */
  tx: fresh(),
  /** Autocommit `pool.query` statements (not yet wrapped; ISO-5c). */
  statements: fresh(),
  /** TXC-N8 — transactions on a FOREIGN database (`foreignDb`: pgvector, the SQL
   *  surface). Kept out of `tx`, which reads as the main database's rollout gap:
   *  an untenanted ANN query on the vector database is not a main-database gap. */
  foreignTx: fresh(),
  /** Declared tenant ≠ ambient request tenant. */
  mismatches: 0,
};

function noteScope(c: ScopeCounts, scope: DbTxScope, site: string | (() => string)): void {
  if (scope.tenantId) { if (scope.aborted) c.aborted += 1; else c.tenant += 1; return; }
  if (scope.hostJob !== undefined) { c.bypass += 1; return; }
  if (scope.untenanted === 'after-response') { c.afterResponse += 1; bump(c.afterResponseBySite, site); return; }
  if (scope.untenanted === 'unbindable-tenant-id') { c.unbindable += 1; return; }
  c.none += 1;
  bump(c.noneBySite, site);
}

/**
 * Count one autocommit statement. `site` is a thunk: it is evaluated (a short
 * stack capture) only for an UNTENANTED statement, never on the tenanted or
 * bypass paths. No database round trip either way.
 */
export function noteAutocommitStatement(site: () => string): void {
  if (!dbTenantContextEnabled()) return;
  noteScope(counters.statements, resolveTxScope(), site);
}

/**
 * The calling function's name, for the untenanted-statement counter: the frame
 * directly below `below` (the adapter's `pool.query` wrapper). `Object.getRun`
 * reads as `getRun`; an anonymous frame reads as `<file>:<line>`.
 */
export function callSiteBelow(below: (...args: never[]) => unknown): string {
  const limit = Error.stackTraceLimit;
  const holder: { stack?: string } = {};
  try {
    Error.stackTraceLimit = 1;
    Error.captureStackTrace(holder, below);
  } finally {
    Error.stackTraceLimit = limit;
  }
  const frame = ((holder.stack ?? '').split('\n')[1] ?? '').trim();
  const named = /^at (?:async )?([^\s(]+) \(/.exec(frame)?.[1];
  if (named) return named.replace(/^Object\./, '');
  const file = /([A-Za-z0-9_.-]+\.[cm]?[jt]s):(\d+)/.exec(frame);
  return file ? `${file[1]}:${file[2]}` : 'unknown';
}

export interface TenantTxCounts {
  enabled: boolean;
  /** Set when the boot probe latched the feature off. */
  latchedOff: { at: string; error: string } | null;
  since: string;
  transactions: { tenant: number; bypass: number; none: number };
  statements: { tenant: number; bypass: number; none: number };
  /** Ran after the request's response finished: no tenant bound (its own bucket). */
  afterResponse: { transactions: number; statements: number };
  /** Tenant id carried a NUL byte: no tenant bound (its own bucket). */
  unbindableTenantIds: { transactions: number; statements: number };
  /** TXC-3 — the client disconnected before the response finished; the tenant
   *  WAS bound (its own bucket, not in `transactions.tenant`). */
  abortedRequests: { transactions: number; statements: number };
  /** TXC-2 — the boot probe could not reach the database and is re-probing
   *  (the feature is off meanwhile); `null` otherwise. */
  probeDeferred: { at: string; error: string; attempts: number } | null;
  mismatches: number;
  /** Untenanted call sites, most frequent first: transactions then statements. */
  untenantedTxSites: Array<{ site: string; count: number }>;
  untenantedStatementSites: Array<{ site: string; count: number }>;
  /** After-response call sites, transactions and statements together. */
  afterResponseSites: Array<{ site: string; count: number }>;
  /** TXC-8 — foreign-database sites (a surface backend's own database) that
   *  refused set_config and now open bare transactions on this instance. */
  foreignLatchedSites: Array<{ site: string; at: string; error: string }>;
  /** TXC-N8 — transactions on a foreign database (not latched), counted apart
   *  from `transactions` so they never read as the main database's gap. */
  foreignTransactions: { tenant: number; bypass: number; none: number; afterResponse: number; unbindable: number; aborted: number };
}

const ranked = (m: Map<string, number>): Array<{ site: string; count: number }> =>
  [...m.entries()].map(([site, count]) => ({ site, count })).sort((a, b) => b.count - a.count || a.site.localeCompare(b.site));

/** A copy of the counters (Data Health, tests). */
export function tenantTxCounts(): TenantTxCounts {
  return {
    enabled: dbTenantContextEnabled(),
    latchedOff: tenantContextLatch(),
    since: counters.since,
    transactions: { tenant: counters.tx.tenant, bypass: counters.tx.bypass, none: counters.tx.none },
    statements: { tenant: counters.statements.tenant, bypass: counters.statements.bypass, none: counters.statements.none },
    afterResponse: { transactions: counters.tx.afterResponse, statements: counters.statements.afterResponse },
    unbindableTenantIds: { transactions: counters.tx.unbindable, statements: counters.statements.unbindable },
    abortedRequests: { transactions: counters.tx.aborted, statements: counters.statements.aborted },
    probeDeferred: tenantContextProbeDeferred(),
    mismatches: counters.mismatches,
    untenantedTxSites: ranked(counters.tx.noneBySite),
    untenantedStatementSites: ranked(counters.statements.noneBySite),
    afterResponseSites: ranked(mergeCounts(counters.tx.afterResponseBySite, counters.statements.afterResponseBySite)),
    foreignLatchedSites: tenantContextForeignLatches(),
    foreignTransactions: {
      tenant: counters.foreignTx.tenant, bypass: counters.foreignTx.bypass, none: counters.foreignTx.none,
      afterResponse: counters.foreignTx.afterResponse, unbindable: counters.foreignTx.unbindable, aborted: counters.foreignTx.aborted,
    },
  };
}

function mergeCounts(a: Map<string, number>, b: Map<string, number>): Map<string, number> {
  const out = new Map(a);
  for (const [k, v] of b) out.set(k, (out.get(k) ?? 0) + v);
  return out;
}

/** Test seam. */
export function resetTenantTxCountsForTests(): void {
  counters.since = new Date().toISOString();
  counters.tx = fresh();
  counters.statements = fresh();
  counters.foreignTx = fresh();
  counters.mismatches = 0;
}

/** Test seam: clear the boot probe's latch, and any deferred re-probe. */
export function resetTenantContextLatchForTests(): void {
  latch = null;
  foreignLatches.clear();
  clearDeferred();
}
