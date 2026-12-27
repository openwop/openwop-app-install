/**
 * ADR 0871 — the hourly storage-growth gauge.
 *
 * ADR 0868's `surface_scan_heavy` fires only once a read crosses its threshold,
 * so a quiet log cannot show growth TOWARD a trigger. This logs the sizes the
 * three deferred decisions are measured against, once per UTC hour across all
 * instances:
 *
 *   - `surface_rows_gauge`, one line per durable surface family: tenants holding
 *     rows, the largest tenant's row count, the total, and the tenants at or over
 *     the T1 trigger (ADR 0868 open question 1, a per-tenant row quota);
 *   - `vector_rows_gauge` when pgvector is selected: namespaces, the largest
 *     namespace, the total, the namespaces at or over the T3 trigger, and the
 *     pgvector version (ADR 0867 open question 2, an HNSW index).
 *
 * No line carries a tenant id or a namespace: the database returns aggregates.
 * `scripts/measure-storage-growth.sh` reads these lines back.
 *
 * ADR 1221 D8 / P6 (RET-6) — and, once per UTC day under its OWN lease, rows
 * and bytes per feature-store namespace (`kvNamespaceStats`, time-boxed), each
 * joined to its declared retention class and checked against that class's
 * PROVISIONAL budget. The day's snapshot is stored (90 kept) and read by the
 * Data Health `storage-growth` check. Those lines carry namespace names, never
 * tenant ids. A measurement that times out or throws is stored as `unmeasured`,
 * never as zero rows.
 */
import type { KvPrefixStats, Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { readPgVectorStats } from './vector/pgVectorVector.js';
import { registeredHostExtPrefixes } from './hostExtPersistence.js';
import { collectionDeclaration, declaredCollectionNamespaces } from './dataCatalog.js';
import { countAlertLogEvent } from '../observability/alertSignalWindow.js';

const log = createLogger('host.storageGrowthGauge');

const HOUR_MS = 60 * 60_000;
/** One kv row holding the last hour slot claimed, the `tenantIndexAdoption` lease. */
const LEASE_KEY = 'storage-growth-gauge:slot';

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** T1 — rows one tenant holds in one durable surface family. */
export const surfaceRowTrigger = (): number => envInt('OPENWOP_SURFACE_ROW_TRIGGER', 100_000);
/** T3 — vectors in one (tenant, namespace). */
export const vectorNamespaceTrigger = (): number => envInt('OPENWOP_VECTOR_NAMESPACE_TRIGGER', 50_000);

async function claimSlot(storage: Storage, key: string, slot: number): Promise<boolean> {
  const current = await storage.kvGet(key);
  if (current !== null && Number(current) >= slot) return false;
  return (await storage.kvCompareAndSwap(key, current, String(slot))).swapped;
}

export const storageGrowthGaugeOff = (env: NodeJS.ProcessEnv = process.env): boolean => env.OPENWOP_STORAGE_GROWTH_GAUGE === 'false';

/**
 * One gauge pass. The hourly half runs if this instance wins the hour; the
 * ADR 1221 daily namespace pass runs if it wins the day (its own lease, so the
 * two never block each other). Returns whether the HOURLY half ran.
 * Fail-open per half: a failed surface read does not stop the vector read.
 */
export async function runStorageGrowthGaugeOnce(storage: Storage, now: number = Date.now(), opts: NamespaceGrowthOptions = {}): Promise<boolean> {
  if (storageGrowthGaugeOff()) return false;
  const hourly = await runHourlyGauge(storage, now);
  await runNamespaceGrowthDailyOnce(storage, now, opts).catch((err) =>
    log.warn('namespace_growth_gauge_failed', { error: err instanceof Error ? err.message : String(err) }));
  return hourly;
}

async function runHourlyGauge(storage: Storage, now: number): Promise<boolean> {
  if (!(await claimSlot(storage, LEASE_KEY, Math.floor(now / HOUR_MS)))) return false;

  if (storage.surfaceRowStats) {
    const started = Date.now();
    try {
      const stats = await storage.surfaceRowStats(surfaceRowTrigger());
      const ms = Date.now() - started;
      for (const s of stats) {
        // ADR 1242 P4 — data.storage.tenant-over-trigger counts the lines with a tenant over the trigger.
        if (s.tenantsAtOrOver > 0) countAlertLogEvent('surface_rows_gauge');
        log.info('surface_rows_gauge', {
          family: s.family, tenants: s.tenants, maxTenantRows: s.maxTenantRows,
          totalRows: s.totalRows, tenantsAtOrOverTrigger: s.tenantsAtOrOver,
          trigger: surfaceRowTrigger(), ms,
        });
      }
      if (stats.length === 0) log.info('surface_rows_gauge', { family: null, totalRows: 0, ms });
    } catch (err) {
      log.warn('surface_rows_gauge_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  const started = Date.now();
  try {
    const v = await readPgVectorStats(vectorNamespaceTrigger());
    if (v) {
      log.info('vector_rows_gauge', {
        namespaces: v.namespaces, maxNamespaceRows: v.maxNamespaceRows, totalRows: v.totalRows,
        namespacesAtOrOverTrigger: v.namespacesAtOrOver, trigger: vectorNamespaceTrigger(),
        dim: v.dim, pgvector: v.extversion, ms: Date.now() - started,
      });
    }
  } catch (err) {
    log.warn('vector_rows_gauge_failed', { error: err instanceof Error ? err.message : String(err) });
  }
  return true;
}

// ─── ADR 1221 D8 / P6 — the daily namespace pass ────────────────────────────

const DAY_MS = 24 * HOUR_MS;
const MIB = 1024 * 1024;
/** The daily pass's own lease: the last UTC day claimed. */
const DAY_LEASE_KEY = 'storage-growth-gauge:day';
/** One row per measured day, `…:snapshot:YYYY-MM-DD`. */
export const NAMESPACE_SNAPSHOT_PREFIX = 'storage-growth-gauge:snapshot:';
/** The kept days, oldest first, so pruning and "latest" never list the prefix. */
const SNAPSHOT_INDEX_KEY = 'storage-growth-gauge:snapshots';
export const NAMESPACE_SNAPSHOT_KEEP = 90;
/** D8: the measurement's time box. Postgres also bounds the statement at 30 s
 *  (the pool's `statement_timeout`); this one bounds SQLite and the whole call. */
export const NAMESPACE_STATS_TIMEOUT_MS = 30_000;

export type GrowthClass = 'scratch' | 'event' | 'operational' | 'permanent' | 'undeclared';

/**
 * PROVISIONAL budgets (ADR 1221 D8). Not measured: only the scratch row figure
 * has a precedent (`OPENWOP_SURFACE_ROW_TRIGGER`, 100,000). Until 30 days of
 * snapshots reset them, an over-budget namespace is Data Health `info`, never
 * `attention`. Bytes are value bytes (MiB = 1,048,576).
 *
 * Not built here: D8's scratch extra rule ("expired rows older than two windows
 * > 0") needs the per-namespace expired count of ADR 1221 P2, which does not
 * exist yet; and the per-namespace overrides belong to the page (P5 / RET-7).
 */
export const BUDGETS_PROVISIONAL = true;
export const CLASS_BUDGETS: Readonly<Record<'scratch' | 'event' | 'operational', { rows: number; bytes: number }>> = {
  scratch: { rows: 100_000, bytes: 50 * MIB },
  event: { rows: 2_000_000, bytes: 1024 * MIB },
  operational: { rows: 1_000_000, bytes: 500 * MIB },
};
/** `permanent` has no size budget: 30-day growth over 50% AND over 100 MiB. */
export const PERMANENT_GROWTH_RULE = { days: 30, ratio: 0.5, bytes: 100 * MIB } as const;

export interface NamespaceGroupSnapshot {
  /** The key-prefix group (`hostext:workflow:ownership:`). Never a tenant id. */
  group: string;
  kind: KvPrefixStats['kind'];
  class: GrowthClass;
  rows: number;
  bytes: number;
}

export interface NamespaceOverBudget {
  /** The collection name for a registered group (`workflow:ownership`). */
  namespace: string;
  class: Exclude<GrowthClass, 'undeclared'>;
  rows: number;
  bytes: number;
  /** Which limit it crossed: the row or byte budget, or the permanent growth rule. */
  rule: 'rows' | 'bytes' | 'growth';
}

export type UnmeasuredReason = 'timeout' | 'error' | 'unsupported';

export type NamespaceSnapshot =
  | { version: 1; day: string; at: string; status: 'measured'; tableBytes: number | null; groups: NamespaceGroupSnapshot[]; overBudget: NamespaceOverBudget[]; provisional: boolean }
  /** No `groups`: an unmeasured day has no counts, and is never read as zero. */
  | { version: 1; day: string; at: string; status: 'unmeasured'; reason: UnmeasuredReason };

export interface NamespaceGrowthOptions {
  /** Test seam; defaults to `NAMESPACE_STATS_TIMEOUT_MS`. */
  statsTimeoutMs?: number;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

class StatsTimeout extends Error {}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new StatsTimeout(`timed out after ${ms} ms`)), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function classOf(group: KvPrefixStats): GrowthClass {
  if (group.kind !== 'registered') return 'undeclared';
  const r = collectionDeclaration(group.keyPrefix.slice('hostext:'.length, -1))?.retention;
  return r ? r.kind : 'undeclared';
}

const namespaceOf = (group: string): string => group.startsWith('hostext:') && group.endsWith(':') ? group.slice('hostext:'.length, -1) : group;

/** The groups over their class budget, most bytes first. Exported for tests. */
export function namespacesOverBudget(groups: readonly NamespaceGroupSnapshot[], monthAgo: NamespaceSnapshot | null): NamespaceOverBudget[] {
  const then = monthAgo?.status === 'measured' ? new Map(monthAgo.groups.map((g) => [g.group, g.bytes])) : null;
  const over: NamespaceOverBudget[] = [];
  for (const g of groups) {
    if (g.kind !== 'registered' || g.class === 'undeclared') continue;
    const base = { namespace: namespaceOf(g.group), class: g.class, rows: g.rows, bytes: g.bytes };
    if (g.class === 'permanent') {
      // Needs a MEASURED snapshot 30 days back; absent from a measured one means it had no rows.
      if (!then) continue;
      const was = then.get(g.group) ?? 0;
      const grew = g.bytes - was;
      if (grew > PERMANENT_GROWTH_RULE.bytes && grew > was * PERMANENT_GROWTH_RULE.ratio) over.push({ ...base, rule: 'growth' });
      continue;
    }
    const b = CLASS_BUDGETS[g.class];
    if (g.rows > b.rows) over.push({ ...base, rule: 'rows' });
    else if (g.bytes > b.bytes) over.push({ ...base, rule: 'bytes' });
  }
  return over.sort((a, b) => b.bytes - a.bytes || (a.namespace < b.namespace ? -1 : 1));
}

async function readSnapshotIndex(storage: Storage): Promise<string[]> {
  const raw = await storage.kvGet(SNAPSHOT_INDEX_KEY);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((d): d is string => typeof d === 'string').sort() : [];
  } catch {
    return [];
  }
}

export async function readNamespaceSnapshot(storage: Storage, day: string): Promise<NamespaceSnapshot | null> {
  const raw = await storage.kvGet(`${NAMESPACE_SNAPSHOT_PREFIX}${day}`);
  if (raw === null) return null;
  try {
    const s = JSON.parse(raw) as Partial<NamespaceSnapshot>;
    if (s.version !== 1 || typeof s.day !== 'string') return null;
    if (s.status === 'measured' && Array.isArray(s.groups) && Array.isArray(s.overBudget)) return s as NamespaceSnapshot;
    if (s.status === 'unmeasured') return s as NamespaceSnapshot;
    return null;
  } catch {
    return null;
  }
}

/** The newest stored snapshot, or null before the first daily pass. */
export async function readLatestNamespaceSnapshot(storage: Storage): Promise<NamespaceSnapshot | null> {
  const days = await readSnapshotIndex(storage);
  const last = days[days.length - 1];
  return last ? readNamespaceSnapshot(storage, last) : null;
}

/** The kept days, oldest first (for tests and the page). */
export async function listNamespaceSnapshotDays(storage: Storage): Promise<string[]> {
  return readSnapshotIndex(storage);
}

async function storeSnapshot(storage: Storage, snap: NamespaceSnapshot): Promise<void> {
  await storage.kvSet(`${NAMESPACE_SNAPSHOT_PREFIX}${snap.day}`, JSON.stringify(snap));
  const days = [...new Set([...(await readSnapshotIndex(storage)), snap.day])].sort();
  const drop = days.length > NAMESPACE_SNAPSHOT_KEEP ? days.splice(0, days.length - NAMESPACE_SNAPSHOT_KEEP) : [];
  await storage.kvSet(SNAPSHOT_INDEX_KEY, JSON.stringify(days));
  for (const d of drop) await storage.kvDelete(`${NAMESPACE_SNAPSHOT_PREFIX}${d}`);
}

/**
 * The daily pass, if this instance wins the UTC day. Returns the stored
 * snapshot, or null when another instance has the day (or the gauge is off).
 */
export async function runNamespaceGrowthDailyOnce(storage: Storage, now: number = Date.now(), opts: NamespaceGrowthOptions = {}): Promise<NamespaceSnapshot | null> {
  if (storageGrowthGaugeOff()) return null;
  if (!(await claimSlot(storage, DAY_LEASE_KEY, Math.floor(now / DAY_MS)))) return null;
  const day = dayOf(now);
  const at = new Date(now).toISOString();
  const started = Date.now();

  if (!storage.kvNamespaceStats) {
    const snap: NamespaceSnapshot = { version: 1, day, at, status: 'unmeasured', reason: 'unsupported' };
    await storeSnapshot(storage, snap);
    log.info('namespace_growth_unmeasured', { day, reason: 'unsupported' });
    return snap;
  }

  let stats;
  try {
    const prefixes = [...new Set([...registeredHostExtPrefixes(), ...declaredCollectionNamespaces().map((ns) => `hostext:${ns}:`)])];
    stats = await withTimeout(storage.kvNamespaceStats(prefixes), opts.statsTimeoutMs ?? NAMESPACE_STATS_TIMEOUT_MS);
  } catch (err) {
    // NEVER zero rows: a day we could not measure is stored as such.
    const reason: UnmeasuredReason = err instanceof StatsTimeout ? 'timeout' : 'error';
    const snap: NamespaceSnapshot = { version: 1, day, at, status: 'unmeasured', reason };
    await storeSnapshot(storage, snap);
    log.warn('namespace_growth_unmeasured', { day, reason, ms: Date.now() - started, error: err instanceof Error ? err.message : String(err) });
    return snap;
  }
  const ms = Date.now() - started;

  const groups: NamespaceGroupSnapshot[] = stats.groups.map((g) => ({ group: g.keyPrefix, kind: g.kind, class: classOf(g), rows: g.rows, bytes: g.bytes }));
  const back = async (days: number): Promise<NamespaceSnapshot | null> => readNamespaceSnapshot(storage, dayOf(now - days * DAY_MS));
  const overBudget = namespacesOverBudget(groups, await back(PERMANENT_GROWTH_RULE.days));
  const snap: NamespaceSnapshot = { version: 1, day, at, status: 'measured', tableBytes: stats.tableBytes, groups, overBudget, provisional: BUDGETS_PROVISIONAL };
  await storeSnapshot(storage, snap);

  // One line per class; the 7-day change only when a MEASURED snapshot exists 7 days back.
  const weekAgo = await back(7);
  const totals = (gs: readonly NamespaceGroupSnapshot[]): Map<GrowthClass, { namespaces: number; rows: number; bytes: number }> => {
    const m = new Map<GrowthClass, { namespaces: number; rows: number; bytes: number }>();
    for (const g of gs) {
      const t = m.get(g.class) ?? { namespaces: 0, rows: 0, bytes: 0 };
      t.namespaces += 1; t.rows += g.rows; t.bytes += g.bytes;
      m.set(g.class, t);
    }
    return m;
  };
  const nowTotals = totals(groups);
  const weekTotals = weekAgo?.status === 'measured' ? totals(weekAgo.groups) : null;
  for (const cls of ['scratch', 'event', 'operational', 'permanent', 'undeclared'] as const) {
    const t = nowTotals.get(cls) ?? { namespaces: 0, rows: 0, bytes: 0 };
    const w = weekTotals ? (weekTotals.get(cls) ?? { namespaces: 0, rows: 0, bytes: 0 }) : null;
    log.info('namespace_growth_gauge', {
      day, class: cls, namespaces: t.namespaces, rows: t.rows, bytes: t.bytes,
      ...(w ? { rows7d: t.rows - w.rows, bytes7d: t.bytes - w.bytes } : {}), ms,
    });
  }
  for (const o of overBudget) {
    const budget = o.class === 'permanent' ? null : CLASS_BUDGETS[o.class];
    log.info('namespace_over_budget', {
      day, namespace: o.namespace, class: o.class, rule: o.rule, rows: o.rows, bytes: o.bytes,
      ...(budget ? { budgetRows: budget.rows, budgetBytes: budget.bytes } : { growthDays: PERMANENT_GROWTH_RULE.days }),
      provisional: BUDGETS_PROVISIONAL,
    });
  }
  return snap;
}
