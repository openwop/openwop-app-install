/**
 * ADR 1185, correction 2026-12-03 — what enforcement needs outside the policy
 * itself: every storage method's scope on every statement, a typed refusal when
 * a call has none, and the census that says whether a table is ready.
 *
 * THREE PIECES.
 *
 *  1. METHOD SCOPE. `scopeStorageMethods(impl)` wraps each `Storage` method that
 *     `storageScopeMap.ts` classifies. While a table the method touches is
 *     bound (`OPENWOP_PG_RLS=rehearse|enforce`, or the table carries the
 *     enforcing policy), the call resolves its scope first: the method's own
 *     tenant argument, its declared host reason, or the ambient request / run /
 *     worker scope (ADR 1189). The Postgres adapter then sends that scope with
 *     every statement the call issues (`boundStatementScope`): an autocommit
 *     statement becomes `BEGIN`, the settings, the statement, `COMMIT`.
 *     With nothing bound the wrapper is one `Set.size` read and a direct call.
 *
 *  2. REFUSAL (ADR 1185 D7 correction). A call with no tenant and no host
 *     scope, or whose tenant argument differs from the ambient request tenant,
 *     is COUNTED while its tables are rehearsed and REJECTED, before it takes a
 *     connection, once one of them is enforced (`TenantScopeMissingError`,
 *     `TenantScopeMismatchError`). The database's own answer to such a call is
 *     an empty result, which reads as "not found"; the refusal makes a missed
 *     path an error someone sees.
 *
 *  3. CENSUS AND READINESS. Rehearsal records, per table, which methods ran
 *     with a scope and every would-be refusal, and the database shadow's
 *     cross-tenant warnings join them (`rlsShadowPolicies.ts`). Each instance
 *     merges its record into one `__app_meta` row; the merge is a union of sets
 *     and a max of timestamps, so two instances writing at once lose nothing
 *     the next flush does not restore. `rlsEnforceReadiness` turns that record,
 *     plus what the build itself carries (unclassified and unreplayed methods),
 *     into blocker codes per table. The reconciler asks it before it applies
 *     the enforcing policy, and Data Health shows it.
 *
 * SQLite has no row-level security and never calls any of this.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger } from '../observability/logger.js';
import { currentSeatDbScope } from './eventEraAdapter.js';
import type { Storage } from './storage.js';
import { RLS_SHAPE_MAP } from './postgres/rlsShapeMap.js';
import { RLS_REPLAY_UNCOVERED_METHODS, RLS_UNCLASSIFIED_METHODS, STORAGE_METHOD_SCOPE, type StorageMethodScopeEntry } from './storageScopeMap.js';
import { resolveTxScope, setMethodDeclaredScopeProvider, setTenantContextRequired, tenantContextLatch, type DeclaredTxScope } from './tenantTxContext.js';
import type { EnforceGate } from './postgres/rlsShadowPolicies.js';
import { TenantScopeMismatchError, TenantScopeMissingError, type ScopeMissingReason } from './tenantScopeErrors.js';

const log = createLogger('storage.rls-enforce');

// ── errors (their own module: the HTTP error handler imports them, and must not pull this one in) ──

export { TenantScopeMismatchError, TenantScopeMissingError, type ScopeMissingReason } from './tenantScopeErrors.js';

// ── which tables are bound, and which refuse ────────────────────────────────

const runtime = {
  bind: new Set<string>(),
  enforced: new Set<string>(),
};

/**
 * Set by the reconciler after every pass, and by the adapter at open (from the
 * env and from the catalog, before it serves anything). `bind`: statements of
 * methods on these tables carry their scope. `enforced`: a call with no scope
 * on these is refused, not only counted.
 */
export function setRlsRuntimeTables(next: { bind: readonly string[]; enforced: readonly string[] }): void {
  runtime.bind = new Set(next.bind);
  runtime.enforced = new Set(next.enforced);
  for (const t of runtime.enforced) runtime.bind.add(t);
  // ADR 1189's switch and its deferred probe must not unbind an enforced table.
  setTenantContextRequired(runtime.bind.size > 0);
}

/**
 * Add tables to the bound set without dropping any: the adapter's boot step, an
 * announcement from another instance, and every reconcile whose catalog read
 * FAILED (correction 2026-12-03 review, HIGH-3). A failed read must never turn a
 * refusal off: only a successful catalog read may narrow what is enforced.
 */
export function addRlsBoundTables(bind: readonly string[], enforced: readonly string[] = []): void {
  setRlsRuntimeTables({ bind: [...runtime.bind, ...bind], enforced: [...runtime.enforced, ...enforced] });
}

export function rlsRuntimeTables(): { bind: string[]; enforced: string[] } {
  return { bind: [...runtime.bind].sort(), enforced: [...runtime.enforced].sort() };
}

// ── the method scope ────────────────────────────────────────────────────────

interface MethodScope {
  readonly method: string;
  readonly declared: DeclaredTxScope;
}

const methodContext = new AsyncLocalStorage<MethodScope>();

/**
 * For the adapter's `pool.query` pass-through: the scope to send with an
 * autocommit statement, or undefined when the statement is not inside a bound
 * storage method (it then goes out as it always has).
 */
export function boundStatementScope(): { method: string; declared: DeclaredTxScope } | undefined {
  if (runtime.bind.size === 0) return undefined;
  return methodContext.getStore();
}

function boundTablesOf(entry: StorageMethodScopeEntry): string[] {
  if (entry.tables === 'every-tenant-table') return [...runtime.bind];
  return entry.tables.filter((t) => runtime.bind.has(t));
}

function declaredFor(entry: StorageMethodScopeEntry, args: readonly unknown[]): DeclaredTxScope {
  const s = entry.scope;
  if (s.kind === 'host') {
    const tenantId = s.tenant?.(args);
    return tenantId ? { hostJob: s.reason, tenantId } : { hostJob: s.reason };
  }
  if (s.kind === 'tenant-arg') {
    const tenantId = s.tenant(args);
    if (tenantId) return { tenantId };
    return s.hostWhenNone ? { hostJob: s.hostWhenNone } : {};
  }
  return {};
}

/**
 * Wrap every classified method of `impl`. The result is an own-property object
 * (`withEventEra` documents why a prototype or proxy is not used here). A
 * method the map does not name is left as it is.
 */
export function scopeStorageMethods(impl: Storage): Storage {
  // Registered here, not at module load: this module and `tenantTxContext` can
  // sit on one import cycle, and a call at load time may run before that
  // module's own state exists.
  setMethodDeclaredScopeProvider(() => methodContext.getStore()?.declared);
  const out: Storage = { ...impl };
  for (const [method, entry] of Object.entries(STORAGE_METHOD_SCOPE)) {
    const original: unknown = Reflect.get(impl, method);
    if (typeof original !== 'function') continue;
    const scoped = (...args: unknown[]): unknown => {
      if (runtime.bind.size === 0) return Reflect.apply(original, impl, args);
      return callScoped(method, entry, args, () => Reflect.apply(original, impl, args));
    };
    Reflect.set(out, method, scoped);
  }
  return out;
}

function callScoped(method: string, entry: StorageMethodScopeEntry, args: readonly unknown[], fn: () => unknown): unknown {
  const tables = boundTablesOf(entry);
  if (tables.length === 0) return fn();
  const declared = declaredFor(entry, args);
  const enforced = tables.filter((t) => runtime.enforced.has(t));
  // A tenant argument that is not the request's own tenant. A host job (a
  // worker, or `withHostScope`) is allowed to name any tenant: that is what it
  // declared. Anything else is the wrong-id bug this whole ADR is about.
  if (entry.scope.kind === 'tenant-arg' && declared.tenantId) {
    const ambient = currentSeatDbScope();
    if (ambient?.tenantId && ambient.hostJob === undefined && ambient.tenantId !== declared.tenantId) {
      noteDenial('mismatch', method, tables);
      if (enforced.length > 0) return Promise.reject(new TenantScopeMismatchError(method, enforced));
    }
  }
  // The database refused the tenant setting at boot: nothing this call sends
  // could carry a scope, and on an enforced table that reads as "no rows".
  // Refuse loudly instead.
  if (enforced.length > 0 && tenantContextLatch() !== null) {
    noteDenial('scope-missing', method, tables);
    return Promise.reject(new TenantScopeMissingError(method, enforced, 'setting-refused'));
  }
  const scope = resolveTxScope(declared, { countMismatch: false });
  if (!scope.tenantId && scope.hostJob === undefined) {
    const reason: ScopeMissingReason = scope.untenanted ?? 'none';
    noteDenial(reason === 'none' ? 'scope-missing' : reason, method, tables);
    if (enforced.length > 0) return Promise.reject(new TenantScopeMissingError(method, enforced, reason));
    // Rehearsal: run it as it runs today. Its statements carry no setting, the
    // shadow policy admits them, and the count above is the finding.
    return methodContext.run({ method, declared }, fn);
  }
  noteObserved(method, tables);
  // The scope this call was admitted with is the scope its statements carry. A
  // statement resolves its scope again after it waited for a pooled connection.
  // When the response finished during that wait, the ambient tenant was gone, the
  // statement went out with no setting, and the policy answered "no rows": a run
  // that exists read as missing, with no error (prod 2026-12-27).
  const admitted: DeclaredTxScope = {
    ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
    ...(scope.hostJob !== undefined ? { hostJob: scope.hostJob } : {}),
  };
  return methodContext.run({ method, declared: admitted }, fn);
}

// ── the census (in process) ─────────────────────────────────────────────────

export type DenialKind = 'scope-missing' | 'after-response' | 'unbindable-tenant-id' | 'mismatch' | 'db-cross-tenant' | 'db-null-row';

interface TableCensus {
  /** method → last time it ran with a scope. */
  observed: Map<string, number>;
  /** `<kind>:<method>` → count and last time. */
  denials: Map<string, { count: number; lastAt: number }>;
}

/** Distinct `<kind>:<method>` keys kept per table; the rest fold into `other`. */
export const MAX_DENIAL_KEYS = 128;

const census = {
  startedAt: Date.now(),
  tables: new Map<string, TableCensus>(),
  lastLogAt: new Map<string, number>(),
  /** The adapter's flush, called within `RLS_CENSUS_URGENT_FLUSH_MS` of a new would-be refusal. */
  urgentFlush: null as (() => void) | null,
  urgentTimer: null as ReturnType<typeof setTimeout> | null,
};

/**
 * Review MEDIUM-5: a would-be refusal of a kind and method not seen before is
 * flushed within ten seconds, not at the next five-minute tick, so a gate on
 * another instance cannot pass on a census that is missing it for minutes.
 */
export const RLS_CENSUS_URGENT_FLUSH_MS = 10_000;

/** Registered by the adapter (`null` at close). */
export function setRlsCensusUrgentFlush(fn: (() => void) | null): void {
  census.urgentFlush = fn;
  if (!fn && census.urgentTimer) { clearTimeout(census.urgentTimer); census.urgentTimer = null; }
}

function scheduleUrgentFlush(): void {
  if (!census.urgentFlush || census.urgentTimer) return;
  census.urgentTimer = setTimeout(() => {
    census.urgentTimer = null;
    census.urgentFlush?.();
  }, RLS_CENSUS_URGENT_FLUSH_MS);
  census.urgentTimer.unref?.();
}

function tableCensus(table: string): TableCensus {
  let c = census.tables.get(table);
  if (!c) { c = { observed: new Map(), denials: new Map() }; census.tables.set(table, c); }
  return c;
}

function noteObserved(method: string, tables: readonly string[]): void {
  const now = Date.now();
  for (const t of tables) tableCensus(t).observed.set(method, now);
}

/** Count one would-be refusal. `site` is a storage method, or the database shadow's site. */
export function noteDenial(kind: DenialKind, site: string, tables: readonly string[]): void {
  const now = Date.now();
  let fresh = false;
  for (const t of tables) {
    const c = tableCensus(t);
    const key = `${kind}:${site}`;
    const k = c.denials.has(key) || c.denials.size < MAX_DENIAL_KEYS ? key : `${kind}:other`;
    const cur = c.denials.get(k);
    if (!cur) fresh = true;
    c.denials.set(k, { count: (cur?.count ?? 0) + 1, lastAt: now });
  }
  if (fresh) scheduleUrgentFlush();
  // One line per (kind, site) per minute: enough to find it, never a flood. No tenant ids, no values.
  const logKey = `${kind}:${site}`;
  if (now - (census.lastLogAt.get(logKey) ?? 0) >= 60_000) {
    census.lastLogAt.set(logKey, now);
    log.warn('rls_enforce_would_refuse', { kind, site, tables: [...tables], enforced: tables.filter((t) => runtime.enforced.has(t)) });
  }
}

// ── the persisted census ────────────────────────────────────────────────────

export const RLS_CENSUS_META_KEY = 'rls-enforce-census:v1';
/**
 * A gap between flushes longer than this restarts a table's window, and a census
 * whose last flush is older than this is stale: the gate needs a window that is
 * CURRENT, not one that ended days ago (review HIGH-4; it was 48 h before).
 */
export const RLS_CENSUS_GAP_MS = 60 * 60_000;
export const RLS_CENSUS_FLUSH_MS = 5 * 60_000;
export const RLS_CENSUS_DEFAULT_MIN_HOURS = 4;
export const RLS_CENSUS_DEFAULT_MIN_COVERAGE_PCT = 25;
/** The lowest coverage an operator may set (`OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT`); lower values read as this. */
export const RLS_CENSUS_MIN_COVERAGE_FLOOR_PCT = 10;

export interface PersistedTableCensus {
  /** When this table's current, unbroken rehearsal window began. */
  rehearseSince: string;
  lastFlushAt: string;
  /** method → ISO time it last ran with a scope. */
  observed: Record<string, string>;
  /** `<kind>:<site>` → last time, and the largest count one instance reported. */
  denials: Record<string, { lastAt: string; count: number }>;
}

export interface PersistedCensus {
  v: 1;
  tables: Record<string, PersistedTableCensus>;
}

export function parsePersistedCensus(raw: string | null): PersistedCensus {
  if (!raw) return { v: 1, tables: {} };
  try {
    const doc: unknown = JSON.parse(raw);
    if (typeof doc !== 'object' || doc === null) return { v: 1, tables: {} };
    const tables: unknown = Reflect.get(doc, 'tables');
    if (Reflect.get(doc, 'v') !== 1 || typeof tables !== 'object' || tables === null) return { v: 1, tables: {} };
    const out: PersistedCensus = { v: 1, tables: {} };
    for (const [table, value] of Object.entries(tables)) {
      if (typeof value !== 'object' || value === null) continue;
      const since: unknown = Reflect.get(value, 'rehearseSince');
      const flush: unknown = Reflect.get(value, 'lastFlushAt');
      if (typeof since !== 'string' || typeof flush !== 'string') continue;
      const observed: Record<string, string> = {};
      const denials: Record<string, { lastAt: string; count: number }> = {};
      const o: unknown = Reflect.get(value, 'observed');
      if (typeof o === 'object' && o !== null) for (const [k, v] of Object.entries(o)) if (typeof v === 'string') observed[k] = v;
      const d: unknown = Reflect.get(value, 'denials');
      if (typeof d === 'object' && d !== null) {
        for (const [k, v] of Object.entries(d)) {
          if (typeof v !== 'object' || v === null) continue;
          const lastAt: unknown = Reflect.get(v, 'lastAt');
          const count: unknown = Reflect.get(v, 'count');
          if (typeof lastAt === 'string' && typeof count === 'number') denials[k] = { lastAt, count };
        }
      }
      out.tables[table] = { rehearseSince: since, lastFlushAt: flush, observed, denials };
    }
    return out;
  } catch {
    return { v: 1, tables: {} };
  }
}

/** What the database shadow counted on this instance, as the census reads it. */
export interface DbShadowDenials {
  tables: Array<{ table: string; crossTenant: number; nullRow: number; lastAt: string | null; sites: Array<{ site: string; count: number }> }>;
}

const later = (a: string | undefined, b: string): string => (a !== undefined && a > b ? a : b);

/**
 * Merge this instance's record into the stored one. Pure. Sets are unioned and
 * times take the later value, so applying the same local record twice, or two
 * instances applying theirs in either order, gives the same document.
 *
 * `rehearsing` are the tables this instance is rehearsing right now: only they
 * get a fresh `lastFlushAt`. A table whose last flush is older than
 * `RLS_CENSUS_GAP_MS` starts a new window (its old observations and denials are
 * dropped): rehearsal stopped in between, and what ran then was not counted.
 */
export function mergeCensus(
  stored: PersistedCensus,
  rehearsing: readonly string[],
  now: Date,
  db: DbShadowDenials = { tables: [] },
): PersistedCensus {
  const nowIso = now.toISOString();
  const out: PersistedCensus = { v: 1, tables: { ...stored.tables } };
  for (const table of rehearsing) {
    const prev = out.tables[table];
    const broken = !prev || now.getTime() - Date.parse(prev.lastFlushAt) > RLS_CENSUS_GAP_MS;
    // RLS-5: a first record starts when this process started rehearsing; after a
    // reporting gap the window restarts NOW. The process may have been up (and
    // not reporting) for days, and that time was not counted.
    const next: PersistedTableCensus = broken
      ? { rehearseSince: prev ? nowIso : new Date(Math.min(now.getTime(), census.startedAt)).toISOString(), lastFlushAt: nowIso, observed: {}, denials: {} }
      : { rehearseSince: prev.rehearseSince, lastFlushAt: nowIso, observed: { ...prev.observed }, denials: { ...prev.denials } };
    const local = census.tables.get(table);
    if (local) {
      for (const [method, at] of local.observed) next.observed[method] = later(next.observed[method], new Date(at).toISOString());
      for (const [key, d] of local.denials) {
        const cur = next.denials[key];
        next.denials[key] = { lastAt: later(cur?.lastAt, new Date(d.lastAt).toISOString()), count: Math.max(cur?.count ?? 0, d.count) };
      }
    }
    const shadow = db.tables.find((t) => t.table === table);
    if (shadow && shadow.lastAt !== null) {
      for (const [kind, n] of [['db-cross-tenant', shadow.crossTenant], ['db-null-row', shadow.nullRow]] as const) {
        if (n <= 0) continue;
        const key = `${kind}:${shadow.sites[0]?.site ?? 'unknown'}`;
        const cur = next.denials[key];
        next.denials[key] = { lastAt: later(cur?.lastAt, shadow.lastAt), count: Math.max(cur?.count ?? 0, n) };
      }
    }
    out.tables[table] = next;
  }
  return out;
}

/**
 * Read, merge and write the census row, as ONE locked read-modify-write (review
 * MEDIUM-5): `io.update` runs `fn` on the stored value inside a transaction that
 * holds the row (`SELECT … FOR UPDATE`), so two instances flushing at once
 * cannot lose each other's denials. The merge stays idempotent as well.
 */
export async function flushRlsCensus(
  io: { update: (fn: (raw: string | null) => string) => Promise<void> },
  rehearsing: readonly string[],
  now: Date,
  db: DbShadowDenials = { tables: [] },
): Promise<PersistedCensus> {
  let merged: PersistedCensus = { v: 1, tables: {} };
  await io.update((raw) => {
    merged = mergeCensus(parsePersistedCensus(raw), rehearsing, now, db);
    return JSON.stringify(merged);
  });
  return merged;
}

// ── the cluster-wide enforcement record ─────────────────────────────────────

/**
 * Review HIGH-1 and HIGH-4: one `__app_meta` row every instance reads, written
 * in the same transaction as each policy swap. `generation` goes up on every
 * change, `enforced` is what the swap left, `desired` the mode of the instance
 * that made it, and `escapedAt` records, per table, the last time an enforcing
 * policy was rolled back: the gate then needs a whole fresh rehearsal window
 * that begins after it.
 */
export const RLS_STATE_META_KEY = 'rls-enforce-state:v1';

export interface RlsEnforceState {
  v: 1;
  generation: number;
  desired: string;
  enforced: string[];
  escapedAt: Record<string, string>;
  at: string;
}

export function parseRlsEnforceState(raw: string | null): RlsEnforceState {
  const empty: RlsEnforceState = { v: 1, generation: 0, desired: 'off', enforced: [], escapedAt: {}, at: '' };
  if (!raw) return empty;
  try {
    const doc: unknown = JSON.parse(raw);
    if (typeof doc !== 'object' || doc === null || Reflect.get(doc, 'v') !== 1) return empty;
    const gen: unknown = Reflect.get(doc, 'generation');
    const desired: unknown = Reflect.get(doc, 'desired');
    const enforced: unknown = Reflect.get(doc, 'enforced');
    const esc: unknown = Reflect.get(doc, 'escapedAt');
    const at: unknown = Reflect.get(doc, 'at');
    const escapedAt: Record<string, string> = {};
    if (typeof esc === 'object' && esc !== null) for (const [k, v] of Object.entries(esc)) if (typeof v === 'string') escapedAt[k] = v;
    return {
      v: 1,
      generation: typeof gen === 'number' && Number.isFinite(gen) ? gen : 0,
      desired: typeof desired === 'string' ? desired : 'off',
      enforced: Array.isArray(enforced) ? enforced.filter((x): x is string => typeof x === 'string').sort() : [],
      escapedAt,
      at: typeof at === 'string' ? at : '',
    };
  } catch {
    // Unreadable: no generation, and no escape on record. The gate reads that
    // as "no escape", so the census window alone decides, as before this row.
    return empty;
  }
}

/** The next record after one table's swap. Pure. */
export function nextRlsEnforceState(prev: RlsEnforceState, change: { table: string; to: 'enforce' | 'not-enforced'; desired: string; now: Date }): RlsEnforceState {
  const enforced = new Set(prev.enforced);
  const escapedAt = { ...prev.escapedAt };
  if (change.to === 'enforce') enforced.add(change.table);
  else { enforced.delete(change.table); escapedAt[change.table] = change.now.toISOString(); }
  return { v: 1, generation: prev.generation + 1, desired: change.desired, enforced: [...enforced].sort(), escapedAt, at: change.now.toISOString() };
}

// ── readiness ───────────────────────────────────────────────────────────────

export type EnforceBlocker =
  | 'not-eligible'            // the table is not in a group that can carry a policy yet
  | 'unclassified-methods'    // a storage method on it has no scope declaration (build)
  | 'replay-uncovered'        // a method on it has not run under enforcement in CI (build)
  | 'tenant-context-off'      // transactions cannot carry the tenant on this instance
  | 'login-bypasses-rls'      // the login is a superuser or has BYPASSRLS: enforcing would be a false claim
  | 'census-missing'          // never rehearsed on this install
  | 'census-stale'            // rehearsal last reported more than an hour ago (RLS_CENSUS_GAP_MS)
  | 'census-short'            // the clean window is shorter than the minimum
  | 'census-no-traffic'       // no scoped call was seen: a zero from a probe that never fired
  | 'census-coverage'         // too few of the table's methods were seen
  | 'census-escaped'          // enforcement was rolled back less than a full window ago
  | 'marker-ambient'          // a new session already carries app.tenant_bypass (database, role or DSN default)
  | 'other-login-has-access'  // a role other than this login and the owner holds privileges on the table
  | 'other-policies'          // RLS-2: another PERMISSIVE policy is on the table; permissive policies OR, so it would cancel enforcement
  | 'probe-unreadable';       // RLS-3: the marker or other-login probe could not be read: not known, never a pass

export interface TableReadiness {
  table: string;
  ready: boolean;
  blockers: EnforceBlocker[];
  /** Methods the map classifies for this table. */
  methods: number;
  /** Of those, seen with a scope in the current window. */
  observedMethods: number;
  /** Hours since the window began or the last would-be refusal, whichever is later. Null with no census. */
  cleanHours: number | null;
  minHours: number;
  /** The most recent would-be refusals in the window, newest first (at most 5). */
  lastDenials: Array<{ key: string; lastAt: string; count: number }>;
  unclassified: string[];
  replayUncovered: string[];
}

export interface ReadinessKnobs {
  minHours: number;
  minCoveragePct: number;
  /**
   * `OPENWOP_PG_RLS_CENSUS_ACK_BEFORE=<ISO time>`: the operator has read every
   * DATABASE-shadow finding (`db-cross-tenant`, `db-null-row`) up to this time
   * and judged it expected. The usual case is a request that names another
   * tenant's id and gets a 404 from the route's own ownership check: the read
   * happened, enforcement would only have hidden the row sooner, and nothing a
   * user sees changes. Findings at or before this time no longer hold a table
   * back. A call with NO scope or the WRONG tenant argument can never be
   * acknowledged: under enforcement it is an error a user would hit.
   */
  ackDbBefore?: number;
}

export function readinessKnobs(env: NodeJS.ProcessEnv = process.env): ReadinessKnobs {
  const h = Number(env.OPENWOP_PG_RLS_CENSUS_MIN_HOURS);
  const p = Number(env.OPENWOP_PG_RLS_CENSUS_MIN_COVERAGE_PCT);
  const ack = Date.parse((env.OPENWOP_PG_RLS_CENSUS_ACK_BEFORE ?? '').trim());
  return {
    // Never below one hour: a shorter window is one flush and a half.
    minHours: Number.isFinite(h) && h >= 1 ? h : RLS_CENSUS_DEFAULT_MIN_HOURS,
    // A floor (RLS_CENSUS_MIN_COVERAGE_FLOOR_PCT): 0 % would let a table with one
    // method seen out of dozens pass on traffic that never touched the rest.
    minCoveragePct: Number.isFinite(p) && p >= 0 && p <= 100 ? Math.max(RLS_CENSUS_MIN_COVERAGE_FLOOR_PCT, p) : RLS_CENSUS_DEFAULT_MIN_COVERAGE_PCT,
    // A time in the future would acknowledge findings nobody has read yet.
    ...(Number.isFinite(ack) && ack <= Date.now() ? { ackDbBefore: ack } : {}),
  };
}

/** The classified methods that touch `table` (a method on every tenant table counts for each). */
export function methodsOnTable(table: string): string[] {
  return Object.entries(STORAGE_METHOD_SCOPE)
    .filter(([, e]) => e.tables === 'every-tenant-table' || e.tables.includes(table))
    .map(([m]) => m).sort();
}

/** What the BUILD says about a table, before any install's census: both lists must be empty. */
export function buildBlockers(table: string): { unclassified: string[]; replayUncovered: string[] } {
  const entry = RLS_SHAPE_MAP[table];
  const eligible = entry !== undefined && entry.group === 1;
  if (!eligible) return { unclassified: [], replayUncovered: [] };
  const on = new Set(methodsOnTable(table));
  return {
    unclassified: Object.entries(RLS_UNCLASSIFIED_METHODS).filter(([, tables]) => tables.includes(table)).map(([m]) => m).sort(),
    replayUncovered: RLS_REPLAY_UNCOVERED_METHODS.filter((m) => on.has(m)).sort(),
  };
}

/**
 * Whether `table` may move to `enforce` now. Pure: the stored census, the
 * clock, the knobs and two facts about this instance.
 */
export interface ReadinessFacts {
  tenantContextOn: boolean;
  loginBypassesRls: boolean;
  /** A new session already carries `app.tenant_bypass` (architect condition b). */
  ambientMarker?: boolean;
  /** Roles other than this login and the table's owner with privileges on the table (condition c). */
  otherLogins?: readonly string[];
  /** RLS-2: permissive policies on the table other than the app's own two. */
  otherPolicies?: number;
  /** RLS-3: a probe (marker, other logins) could not be read. A blocker: unknown is never a pass. */
  probeUnreadable?: boolean;
  /** When enforcement on this table was last rolled back (`rls-enforce-state:v1`). */
  escapedAt?: string;
}

export function rlsEnforceReadiness(
  table: string,
  stored: PersistedCensus,
  now: Date,
  facts: ReadinessFacts,
  knobs: ReadinessKnobs = readinessKnobs(),
): TableReadiness {
  const blockers: EnforceBlocker[] = [];
  const entry = RLS_SHAPE_MAP[table];
  const methods = methodsOnTable(table);
  const build = buildBlockers(table);
  if (!entry || entry.group !== 1 || entry.shape !== 'tenant-private' || entry.tenantKey !== 'not-null') blockers.push('not-eligible');
  if (build.unclassified.length > 0) blockers.push('unclassified-methods');
  if (build.replayUncovered.length > 0) blockers.push('replay-uncovered');
  if (!facts.tenantContextOn) blockers.push('tenant-context-off');
  if (facts.loginBypassesRls) blockers.push('login-bypasses-rls');
  if (facts.ambientMarker === true) blockers.push('marker-ambient');
  if ((facts.otherLogins ?? []).length > 0) blockers.push('other-login-has-access');
  if ((facts.otherPolicies ?? 0) > 0) blockers.push('other-policies');
  if (facts.probeUnreadable === true) blockers.push('probe-unreadable');
  const c = stored.tables[table];
  const escapedAt = facts.escapedAt !== undefined && Number.isFinite(Date.parse(facts.escapedAt)) ? Date.parse(facts.escapedAt) : 0;
  let cleanHours: number | null = null;
  let observedMethods = 0;
  let lastDenials: TableReadiness['lastDenials'] = [];
  if (!c) blockers.push('census-missing');
  else {
    // After a rollback the window starts again at the rollback: the census from
    // before it says nothing about the paths that made someone roll back.
    const since = Math.max(Date.parse(c.rehearseSince), escapedAt);
    const acked = (key: string, at: number): boolean => knobs.ackDbBefore !== undefined && key.startsWith('db-') && at <= knobs.ackDbBefore;
    const inWindow = Object.entries(c.denials).filter(([key, d]) => Date.parse(d.lastAt) >= since && !acked(key, Date.parse(d.lastAt)));
    lastDenials = inWindow.map(([key, d]) => ({ key, lastAt: d.lastAt, count: d.count })).sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, 5);
    const lastDenialAt = inWindow.reduce((m, [, d]) => Math.max(m, Date.parse(d.lastAt)), 0);
    cleanHours = Math.max(0, (now.getTime() - Math.max(since, lastDenialAt)) / 3_600_000);
    const classified = new Set(methods);
    observedMethods = Object.entries(c.observed).filter(([m, at]) => classified.has(m) && Date.parse(at) >= since).length;
    if (now.getTime() - Date.parse(c.lastFlushAt) > RLS_CENSUS_GAP_MS) blockers.push('census-stale');
    if (escapedAt > 0 && (now.getTime() - escapedAt) / 3_600_000 < knobs.minHours) blockers.push('census-escaped');
    if (cleanHours < knobs.minHours) blockers.push('census-short');
    if (observedMethods === 0) blockers.push('census-no-traffic');
    else if (methods.length > 0 && (observedMethods / methods.length) * 100 < knobs.minCoveragePct) blockers.push('census-coverage');
  }
  return {
    table, ready: blockers.length === 0, blockers, methods: methods.length, observedMethods,
    cleanHours: cleanHours === null ? null : Math.round(cleanHours * 10) / 10, minHours: knobs.minHours,
    lastDenials, unclassified: build.unclassified, replayUncovered: build.replayUncovered,
  };
}

/** Test seam. */
export function resetRlsEnforceForTests(): void {
  setRlsRuntimeTables({ bind: [], enforced: [] });
  census.startedAt = Date.now();
  census.tables = new Map();
  census.lastLogAt = new Map();
}

/** Test seam and the replay's coverage read: methods seen with a scope, and every would-be refusal, since the last reset. */
export function rlsCensusSnapshot(): { observed: Record<string, string[]>; denials: Record<string, Array<{ key: string; count: number }>> } {
  const observed: Record<string, string[]> = {};
  const denials: Record<string, Array<{ key: string; count: number }>> = {};
  for (const [table, c] of census.tables) {
    observed[table] = [...c.observed.keys()].sort();
    denials[table] = [...c.denials.entries()].map(([key, d]) => ({ key, count: d.count })).sort((a, b) => a.key.localeCompare(b.key));
  }
  return { observed, denials };
}

/** Architect condition (b): what a NEW session's `app.tenant_bypass` reads. Non-empty is ambient. */
export const AMBIENT_MARKER_SQL = `SELECT current_setting('app.tenant_bypass', true) AS v`;

/**
 * Architect condition (c): roles other than `current_user` and the table's owner
 * that hold any privilege on a group-1 table (`PUBLIC` reads as `PUBLIC`). With
 * the marker as the host scope, such a role can set it too, so enforcement then
 * protects nothing against that role: exactly one login is supported.
 *
 * RLS-4: a privilege reaches a role through membership as well as a direct
 * grant, so the walk also follows `pg_auth_members`, recursively, from every
 * grantee AND from the owner (a member of the owning role acts as the owner).
 * Roles `current_user` itself belongs to (itself, a group it gets its own
 * privileges from) are not "other"; their other members are.
 */
export const OTHER_LOGINS_SQL = `WITH RECURSIVE reach(t, owner, r) AS (
    SELECT c.relname::text, c.relowner, a.grantee
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
     WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])
    UNION
    SELECT c.relname::text, c.relowner, c.relowner
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])
    UNION
    SELECT reach.t, reach.owner, m.member FROM reach JOIN pg_auth_members m ON m.roleid = reach.r
  )
SELECT DISTINCT t, CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r)::text END AS r
  FROM reach
 WHERE r <> owner
   AND CASE WHEN r = 0 THEN true ELSE NOT pg_has_role(current_user, r, 'MEMBER') END
 ORDER BY 1, 2`;

type Query = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

/** Per table, the other roles with privileges on it. Throws when the catalog cannot answer. */
export async function readOtherLogins(query: Query, tables: readonly string[]): Promise<Record<string, string[]>> {
  const r = await query(OTHER_LOGINS_SQL, [[...tables]]);
  const out: Record<string, string[]> = {};
  for (const row of r.rows) (out[String(row.t)] ??= []).push(String(row.r));
  return out;
}

/** The marker a new session carries before anything sets it ('' = none). Throws when it cannot be read. */
export async function readAmbientMarker(query: Query): Promise<string> {
  const r = await query(AMBIENT_MARKER_SQL);
  const v: unknown = r.rows[0]?.v;
  return typeof v === 'string' ? v : '';
}

/** How long a Data Health read reuses the ambient-marker probe (it opens a connection outside the pool). */
export const AMBIENT_MARKER_CACHE_MS = 60_000;

/**
 * `fn`'s last SUCCESSFUL result, reused for `ttlMs`. A failure is not cached (the
 * next call tries again), and concurrent callers share one call in flight.
 */
export function cachedFor<T>(ttlMs: number, fn: () => Promise<T>, now: () => number = Date.now): () => Promise<T> {
  let hit: { at: number; value: T } | null = null;
  let inFlight: Promise<T> | null = null;
  return async () => {
    if (hit !== null && now() - hit.at < ttlMs) return hit.value;
    if (inFlight) return inFlight;
    const p = fn().then((value) => { hit = { at: now(), value }; return value; });
    inFlight = p;
    try { return await p; } finally { inFlight = null; }
  };
}

export interface EnforceGateOptions {
  /**
   * Reads `app.tenant_bypass` on a FRESH autocommit connection (the adapter
   * opens one). Absent, the gate reads it on its own client, which is outside
   * any transaction when the gate runs.
   */
  ambientMarker?: () => Promise<string>;
}

/**
 * The reconciler's gate: the stored census, the enforcement record (a recent
 * rollback), this login, the ambient marker and the other roles with access,
 * read on the reconciler's own client. Anything that cannot be read throws,
 * and the reconciler turns a throw into the `gate-unreadable` blocker.
 */
export function enforceGateFromCensus(env: NodeJS.ProcessEnv = process.env, opts: EnforceGateOptions = {}): EnforceGate {
  return async (client, table) => {
    const meta = await client.query(`SELECT key, value FROM __app_meta WHERE key = ANY($1::text[])`, [[RLS_CENSUS_META_KEY, RLS_STATE_META_KEY]]);
    const valueOf = (key: string): string | null => {
      const v: unknown = meta.rows.find((r) => r.key === key)?.value;
      return typeof v === 'string' ? v : null;
    };
    const role = await client.query(`SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`);
    const marker = opts.ambientMarker ? await opts.ambientMarker() : await readAmbientMarker((sql, params) => client.query(sql, params));
    const others = await readOtherLogins((sql, params) => client.query(sql, params), [table]);
    const state = parseRlsEnforceState(valueOf(RLS_STATE_META_KEY));
    return rlsEnforceReadiness(
      table, parsePersistedCensus(valueOf(RLS_CENSUS_META_KEY)), new Date(),
      {
        tenantContextOn: tenantContextLatch() === null, loginBypassesRls: role.rows[0]?.bypass === true,
        ambientMarker: marker !== '', otherLogins: others[table] ?? [],
        ...(state.escapedAt[table] !== undefined ? { escapedAt: state.escapedAt[table] } : {}),
      },
      readinessKnobs(env),
    ).blockers;
  };
}
