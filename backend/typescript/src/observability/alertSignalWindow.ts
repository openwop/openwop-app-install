/**
 * ADR 1242 D5 (P4) — the instance-scoped log signals, counted where they are logged.
 *
 * Five catalog signals are judged on how many times a log line was written in a
 * window (`tenant_scope_refused`, `pg_pool_pressure`,
 * `delete_engine_shutdown_cap_hit`, `integrity_gauge_failed`, and a
 * `surface_rows_gauge` line with tenants over the trigger). A log line leaves
 * the process, so each site also calls `countAlertLogEvent(msg)` beside it, and
 * the instance alert tick reads the counts back with `alertLogCount`.
 *
 * Process memory only, like the rest of the instance scope: a new process
 * starts at zero and never reports a recovery it did not see. No ids, paths or
 * tenants are kept, only the time of each event. Core module with no imports,
 * so the core sites can call it without importing a feature (ADR 0001).
 */

/** The longest window a catalog log signal uses. Older events are dropped. */
export const ALERT_LOG_KEEP_MS = 60 * 60 * 1000;
/** At most this many timestamps per message; a burst keeps its newest. */
export const ALERT_LOG_MAX_EVENTS = 1024;

export const ALERT_LOG_WINDOW_MS = { '15m': 15 * 60 * 1000, '1h': 60 * 60 * 1000 } as const;
export type AlertLogWindow = keyof typeof ALERT_LOG_WINDOW_MS;

const events = new Map<string, number[]>();

function prune(list: number[], now: number): void {
  const floor = now - ALERT_LOG_KEEP_MS;
  let drop = 0;
  while (drop < list.length && list[drop]! <= floor) drop += 1;
  if (drop > 0) list.splice(0, drop);
  if (list.length > ALERT_LOG_MAX_EVENTS) list.splice(0, list.length - ALERT_LOG_MAX_EVENTS);
}

/** Record one occurrence of `msg` (call it where the line is logged). Never throws. */
export function countAlertLogEvent(msg: string, now: number = Date.now()): void {
  let list = events.get(msg);
  if (list === undefined) { list = []; events.set(msg, list); }
  list.push(now);
  prune(list, now);
}

/** How many times `msg` was recorded in the last `window`, as of `now`. */
export function alertLogCount(msg: string, window: AlertLogWindow, now: number = Date.now()): number {
  const list = events.get(msg);
  if (list === undefined) return 0;
  prune(list, now);
  const floor = now - ALERT_LOG_WINDOW_MS[window];
  let n = 0;
  for (let i = list.length - 1; i >= 0 && list[i]! > floor; i -= 1) n += 1;
  return n;
}

/** Test-only: forget every count. */
export function __resetAlertSignalWindow(): void {
  events.clear();
}
