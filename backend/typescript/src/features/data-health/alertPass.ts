/**
 * ADR 1242 D2/D3 (P1) — one install-scoped alert pass.
 *
 * Claim the slot, build the shallow report, evaluate it, step the edges, emit
 * the `app_alert` lines and the heartbeat, then compare-and-swap the new state.
 * All inside the caller's request (D3): nothing here outlives it.
 *
 * Storage: the state is one row in the key-value store
 * (`ALERT_INSTALL_STATE_KEY`), not in `__app_meta` as the ADR text says,
 * because the slot claim and the write-back need a compare-and-swap and
 * `__app_meta` has none (`Storage.getAppMeta`/`setAppMeta` only). This is the
 * storage-growth gauge's lease shape. An older binary never reads the key.
 *
 * Write order (D2): emit, then CAS. If the CAS loses, another pass won the next
 * slot; the next pass may repeat a line. At least once, never lost.
 */
import type { Storage } from '../../storage/storage.js';
import { createLogger } from '../../observability/logger.js';
import { addCount } from '../../observability/metrics.js';
import { resolveRecoveryTier, type RecoveryTier } from '../../host/recoveryTier.js';
import { evaluateAlerts, parseAlertOverrides, toAppAlertLine, type AlertCondition } from './alertCatalog.js';
import {
  ALERT_INSTALL_STATE_KEY,
  alertCensusMs,
  alertIntervalMs,
  firingEdges,
  firingFrom,
  heldSignals,
  nextCursors,
  parseInstallState,
  slotStartMs,
  stepAlertEdges,
  type AlertTransition,
  type InstallAlertState,
} from './alertState.js';
import { buildDataHealthReport, secretKeysCensusCheck } from './service.js';
import { getInstanceAlertState } from './instanceAlertState.js';
import type { AlertInputCheck } from './alertCatalog.js';

const log = createLogger('data-health.alerts');

export type AlertPassResult =
  | { ran: true; slotStartMs: number; firing: number; transitions: number }
  | { ran: false; reason: 'off' | 'gate' | 'slot-taken'; slotStartMs?: number; firing?: number };

/** `OPENWOP_DATA_ALERTS=off` stops every line (D7 `alerting/off`). */
export function dataAlertsOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENWOP_DATA_ALERTS === 'off';
}

/** D7 — nothing pages from inside a gate. `ci.sh` exports the marker (P5). */
export function inGate(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.OPENWOP_IN_GATE;
  return v !== undefined && v !== '' && v !== '0';
}

/** Write one `app_alert` line and count it. `warn` for a ticket, `error` for a page. */
export function emitAlertTransition(t: AlertTransition, tier: RecoveryTier): void {
  const line = toAppAlertLine(t.cond, tier, t.state);
  const fields: Record<string, unknown> = { ...line };
  if (line.alertSeverity === 'page') log.error('app_alert', fields);
  else log.warn('app_alert', fields);
  addCount('openwop.app_alert.transitions', 1, { signal: line.signal, alert_severity: line.alertSeverity, state: line.state });
}

export interface AlertPassDeps {
  storage: Storage;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** A test may substitute the report; production builds the shallow one. */
  buildReport?: () => Promise<{ checks: ReadonlyArray<{ id: string; code: string; status: 'ok' | 'info' | 'attention' | 'unknown'; params?: Readonly<Record<string, string | number | boolean>> }> }>;
  /** A test may substitute the deep-only census (today `secret-keys`). */
  census?: () => Promise<AlertInputCheck[]>;
  /** A test may substitute the emitter to fail it (the at-least-once case). */
  emit?: (t: AlertTransition, tier: RecoveryTier) => void;
}

/**
 * Run one install pass if this caller wins the slot. Returns `ran: false` when
 * alerts are off, under a gate marker, or when the slot is already claimed.
 */
export async function runInstallAlertPass(deps: AlertPassDeps): Promise<AlertPassResult> {
  const env = deps.env ?? process.env;
  if (dataAlertsOff(env)) return { ran: false, reason: 'off' };
  if (inGate(env)) return { ran: false, reason: 'gate' };

  const now = (deps.now ?? Date.now)();
  const intervalMs = alertIntervalMs(env);
  const slot = slotStartMs(now, intervalMs);
  const { storage } = deps;

  // ── claim the slot ──
  const raw = await storage.kvGet(ALERT_INSTALL_STATE_KEY);
  const { state: prev, corrupt } = parseInstallState(raw);
  if (corrupt) log.warn('app_alert_state_unreadable', { key: ALERT_INSTALL_STATE_KEY });
  if (prev.slotStartMs >= slot) {
    return { ran: false, reason: 'slot-taken', slotStartMs: prev.slotStartMs, firing: firingFrom(prev.edges).length };
  }
  const claimed: InstallAlertState = { ...prev, slotStartMs: slot };
  const claimedRaw = JSON.stringify(claimed);
  if (!(await storage.kvCompareAndSwap(ALERT_INSTALL_STATE_KEY, raw, claimedRaw)).swapped) {
    return { ran: false, reason: 'slot-taken', slotStartMs: slot };
  }

  // ── evaluate ──
  const tier = resolveRecoveryTier(env).tier;
  const report = deps.buildReport
    ? await deps.buildReport()
    : await buildDataHealthReport({ storage, env, now: () => new Date(now) }, { deep: false });
  // The deep-only census (P1b): `secret-keys` reads every stored secret, so it
  // runs at most every census interval and its last result is reused between.
  let census = prev.census;
  if (census === undefined || now - census.at >= alertCensusMs(env)) {
    const run = deps.census ?? (async () => { const c = await secretKeysCensusCheck(storage); return c === null ? [] : [c]; });
    census = { at: now, checks: await run() };
  }
  const censusIds = new Set(census.checks.map((c) => c.id));
  const checks = [...report.checks.filter((c) => !censusIds.has(c.id)), ...census.checks];
  const evaluated = { checks };
  const evaluation = evaluateAlerts(evaluated, tier, now, {
    previous: prev.previous,
    since: prev.since,
    overrides: parseAlertOverrides(env),
  }, { scope: 'install' });
  const { edges, transitions } = stepAlertEdges(prev.edges, evaluation.firing, heldSignals(evaluation), now);
  const cursors = nextCursors(evaluated, evaluation, prev.since, now);
  const firing: AlertCondition[] = firingFrom(edges);

  // ── emit, then CAS ──
  const emit = deps.emit ?? emitAlertTransition;
  for (const t of transitions) emit(t, tier);
  log.info('app_alert_heartbeat', { firing: firing.length, slotStartMs: slot });

  const next: InstallAlertState = { ...claimed, passAt: now, edges, previous: cursors.previous, since: cursors.since, census };
  const wrote = await storage.kvCompareAndSwap(ALERT_INSTALL_STATE_KEY, claimedRaw, JSON.stringify(next));
  if (!wrote.swapped) {
    // Another pass claimed a later slot while this one ran. Its state wins; the
    // next pass may repeat a line this one wrote (at least once, never lost).
    log.warn('app_alert_state_superseded', { slotStartMs: slot });
  }
  return { ran: true, slotStartMs: slot, firing: firing.length, transitions: transitions.length };
}

/** What readers see (D2: "readers see the last pass"). Never recomputed. */
export async function readInstallAlertState(storage: Storage): Promise<InstallAlertState> {
  return parseInstallState(await storage.kvGet(ALERT_INSTALL_STATE_KEY)).state;
}

/** One alert in the alerts-token body (D8): catalog names only. */
export interface AlertsBodyEntry {
  signal: string;
  severity: AlertCondition['severity'];
  scope: AlertCondition['scope'];
  state: 'firing';
  since: string | null;
}

/** The body of `GET …/data-health/alerts` (D8). */
export interface AlertsBody {
  evaluatedAt: string | null;
  slotStartMs: number | null;
  tier: RecoveryTier;
  alerts: AlertsBodyEntry[];
}

/**
 * ADR 1242 D8 — what the alerts token may read: the stored last-pass state
 * plus this instance's own instance-scoped state, labelled. Built field by
 * field, so no `detail`, `params`, `checkId`, `code` or tenant data can leak
 * in through a spread.
 */
export async function readAlertsBody(storage: Storage, env: NodeJS.ProcessEnv = process.env): Promise<AlertsBody> {
  const state = await readInstallAlertState(storage);
  const entry = ({ cond, firedAt }: { cond: AlertCondition; firedAt?: number }): AlertsBodyEntry => ({
    signal: cond.signal,
    severity: cond.severity,
    scope: cond.scope,
    state: 'firing',
    since: firedAt === undefined ? null : new Date(firedAt).toISOString(),
  });
  const instance = getInstanceAlertState();
  return {
    evaluatedAt: state.passAt === null ? null : new Date(state.passAt).toISOString(),
    slotStartMs: state.slotStartMs > 0 ? state.slotStartMs : null,
    tier: resolveRecoveryTier(env).tier,
    alerts: [...firingEdges(state.edges).map(entry), ...firingEdges(instance.edges).map(entry)],
  };
}
