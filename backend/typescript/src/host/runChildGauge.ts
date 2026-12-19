/**
 * ADR 1222 D2 — the nightly run-child orphan gauge (`run-children`).
 *
 * For each cascade table in the one run-child list (`storage/runChildren.ts`),
 * walk the distinct `run_id` values through the table's `run_id`-leading index
 * (`Storage.walkRunChildRuns`: one index probe per distinct run, never a table
 * scan) and check each against `runs`. At most `RUN_CHILD_GAUGE_RUNS_PER_TABLE`
 * distinct runs per table per night, from a stored cursor that wraps, so the
 * whole table is covered over successive nights at a bounded cost per night.
 *
 * Per table it keeps:
 *  - `cursor`: where tonight's walk resumes (`''` = the start);
 *  - `cycleOrphanRuns`: orphan runs found in the cycle in progress;
 *  - `lastCycleOrphanRuns`: the count of the last FULL cycle (start → wrap),
 *    `null` until one has finished.
 *
 * `complete` for a table means a full cycle has finished with no orphan, and
 * none has been found since. That is how this module reads the ADR's "the
 * cursor has wrapped once since the last orphan" (note 2026-12-10 in the ADR):
 * a wrap only counts when the whole cycle before it started after the orphan,
 * so a table with an orphan still in it is never `complete`. D3's validation
 * (P8) needs `complete` and zero.
 *
 * Read-only and aggregate: the stored state and the gauge line carry counts and
 * run-id cursors only (no tenant, no content). The same SQL runs on SQLite.
 */
import type { Storage } from '../storage/storage.js';
import { RUN_CHILD_TABLES, type RunChildTable } from '../storage/runChildren.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.runChildGauge');

export const RUN_CHILD_GAUGE_KEY = 'integrity:run-children:v1';
export const RUN_CHILD_GAUGE_RUNS_PER_TABLE = 5_000;

export interface RunChildTableGauge {
  cursor: string;
  cycleOrphanRuns: number;
  lastCycleOrphanRuns: number | null;
  /** Full cycles finished so far. */
  cycles: number;
  /** Distinct runs read by the last pass, and the orphans among them. */
  lastPassRuns: number;
  lastPassOrphanRuns: number;
  /** The last pass failed for this table (its state was kept as it was). */
  failed?: true;
}

export interface RunChildGaugeState {
  at: string;
  tables: Partial<Record<RunChildTable, RunChildTableGauge>>;
}

const fresh = (): RunChildTableGauge => ({ cursor: '', cycleOrphanRuns: 0, lastCycleOrphanRuns: null, cycles: 0, lastPassRuns: 0, lastPassOrphanRuns: 0 });

/** A full cycle found no orphan, and none was found since. */
export function runChildTableComplete(t: RunChildTableGauge | undefined): boolean {
  return t !== undefined && t.lastCycleOrphanRuns === 0 && t.cycleOrphanRuns === 0;
}

/** Orphan runs this table is known to hold: the larger of the last full cycle and the cycle in progress. */
export function runChildTableOrphans(t: RunChildTableGauge | undefined): number {
  return t === undefined ? 0 : Math.max(t.lastCycleOrphanRuns ?? 0, t.cycleOrphanRuns);
}

function parseState(raw: string | null): RunChildGaugeState | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return null;
    const o = v as { at?: unknown; tables?: unknown };
    if (typeof o.at !== 'string' || typeof o.tables !== 'object' || o.tables === null) return null;
    const tables: Partial<Record<RunChildTable, RunChildTableGauge>> = {};
    for (const t of RUN_CHILD_TABLES) {
      const e = (o.tables as Record<string, unknown>)[t];
      if (typeof e !== 'object' || e === null) continue;
      const g = e as Record<string, unknown>;
      const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0);
      tables[t] = {
        cursor: typeof g.cursor === 'string' ? g.cursor : '',
        cycleOrphanRuns: num(g.cycleOrphanRuns),
        lastCycleOrphanRuns: typeof g.lastCycleOrphanRuns === 'number' ? num(g.lastCycleOrphanRuns) : null,
        cycles: num(g.cycles),
        lastPassRuns: num(g.lastPassRuns),
        lastPassOrphanRuns: num(g.lastPassOrphanRuns),
        ...(g.failed === true ? { failed: true as const } : {}),
      };
    }
    return { at: o.at, tables };
  } catch {
    return null;
  }
}

/** The stored gauge state, or null before the first pass. */
export async function readRunChildGaugeState(storage: Pick<Storage, 'kvGet'>): Promise<RunChildGaugeState | null> {
  return parseState(await storage.kvGet(RUN_CHILD_GAUGE_KEY));
}

/**
 * One pass: walk each table from its cursor, at most `perTable` distinct runs,
 * update and store the state, and return the aggregate counts the gauge line logs.
 */
export async function runRunChildGauge(
  storage: Pick<Storage, 'kvGet' | 'kvSet' | 'walkRunChildRuns'>,
  opts: { perTable?: number; now?: () => Date } = {},
): Promise<Record<string, number>> {
  const perTable = Math.max(1, Math.floor(opts.perTable ?? RUN_CHILD_GAUGE_RUNS_PER_TABLE));
  const prior = (await readRunChildGaugeState(storage))?.tables ?? {};
  const tables: Partial<Record<RunChildTable, RunChildTableGauge>> = {};
  let walkedRuns = 0;
  let orphanRuns = 0;
  let failed = 0;
  for (const table of RUN_CHILD_TABLES) {
    const was = prior[table] ?? fresh();
    try {
      const rows = await storage.walkRunChildRuns(table, was.cursor, perTable);
      const orphans = rows.filter((r) => !r.live).length;
      walkedRuns += rows.length;
      orphanRuns += orphans;
      const cycleOrphanRuns = was.cycleOrphanRuns + orphans;
      const wrapped = rows.length < perTable;
      tables[table] = wrapped
        ? { cursor: '', cycleOrphanRuns: 0, lastCycleOrphanRuns: cycleOrphanRuns, cycles: was.cycles + 1, lastPassRuns: rows.length, lastPassOrphanRuns: orphans }
        : { cursor: rows[rows.length - 1]!.runId, cycleOrphanRuns, lastCycleOrphanRuns: was.lastCycleOrphanRuns, cycles: was.cycles, lastPassRuns: rows.length, lastPassOrphanRuns: orphans };
    } catch (err) {
      failed += 1;
      tables[table] = { ...was, failed: true };
      log.warn('run_child_gauge_table_failed', { table, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    }
  }
  const state: RunChildGaugeState = { at: (opts.now ?? (() => new Date()))().toISOString(), tables };
  await storage.kvSet(RUN_CHILD_GAUGE_KEY, JSON.stringify(state));
  const values = RUN_CHILD_TABLES.map((t) => tables[t]);
  return {
    tables: RUN_CHILD_TABLES.length,
    walkedRuns,
    orphanRuns,
    knownOrphanRuns: values.reduce((a, t) => a + runChildTableOrphans(t), 0),
    completeTables: values.filter(runChildTableComplete).length,
    failedTables: failed,
  };
}
