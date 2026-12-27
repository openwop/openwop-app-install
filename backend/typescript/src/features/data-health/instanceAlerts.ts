/**
 * ADR 1242 D2 (P1c) — the instance-scoped evaluation of check-sourced signals.
 *
 * Every process evaluates its own facts: the tenant-context latch, the RLS
 * shadow counters and reconcile state, and the collection-schema counts. Each
 * is in process memory, so another instance cannot see them and the install
 * pass (one instance per slot) cannot either.
 *
 * It runs on the first request after each interval, inside that request (a
 * per-request tick, `observability/requestTicks.ts`). It is bounded and reads
 * no storage: the three checks read in-memory counters and the environment.
 *
 * One gap, recorded in the ADR: `rls-shadow` uses the isolation posture to say
 * `not-observable`, and reading the posture is a catalog query. The tick passes
 * the posture this process last read for a report, or none. Without one it
 * cannot say `not-observable`; that code maps to the install-scoped
 * `data.isolation.posture`, which the install pass evaluates with the posture
 * read, so no signal is lost. An instance with a failed or pending table change
 * may then also raise `data.rls.reconcile`, which is true on that instance.
 */
import { createLogger } from '../../observability/logger.js';
import { resolveRecoveryTier, type RecoveryTier } from '../../host/recoveryTier.js';
import { hostExtSchemaSnapshot } from '../../host/hostExtSchema.js';
import { hostExtValueCapSnapshot } from '../../host/hostExtPersistence.js';
import { evaluateAlerts, parseAlertOverrides, type AlertInputCheck } from './alertCatalog.js';
import { alertIntervalMs, heldSignals, stepAlertEdges, type AlertTransition } from './alertState.js';
import { dataAlertsOff, emitAlertTransition, inGate } from './alertPass.js';
import { getInstanceAlertState, setInstanceAlertState } from './instanceAlertState.js';
import { collectionSchemaCheck, lastReadIsolationPosture, rlsShadowCheck, storageKindOf, tenantContextCheck, valueCapCheck } from './service.js';
import { alertLogCount } from '../../observability/alertSignalWindow.js';

const log = createLogger('data-health.alerts');

/** The check ids whose signals are instance-scoped and check-sourced (D5). */
export const INSTANCE_CHECK_IDS = ['tenant-context', 'rls-shadow', 'collection-schemas', 'value-cap'] as const;

export interface InstanceTickDeps {
  env?: NodeJS.ProcessEnv;
  /** A test may substitute the checks; production reads the in-memory ones. */
  checks?: () => AlertInputCheck[];
  /** A test may substitute the emitter. */
  emit?: (t: AlertTransition, tier: RecoveryTier) => void;
  /** ADR 1242 P4 — the log counts (default: this process's `alertLogCount`). */
  logCount?: (msg: string, window: '15m' | '1h') => number;
}

export type InstanceTickResult =
  | { ran: true; transitions: number; firing: number }
  | { ran: false; reason: 'off' | 'gate' | 'interval' };

/** The checks this process can answer from memory alone. */
export function instanceChecks(env: NodeJS.ProcessEnv): AlertInputCheck[] {
  const kind = storageKindOf(env);
  return [
    tenantContextCheck(kind, env),
    rlsShadowCheck(kind, { env, posture: lastReadIsolationPosture() }),
    collectionSchemaCheck(hostExtSchemaSnapshot()),
    valueCapCheck(hostExtValueCapSnapshot()),
  ];
}

/**
 * Evaluate this instance's signals if an interval has passed since the last
 * evaluation (or none has run). Synchronous: it runs inside a request.
 */
export function instanceAlertTick(now: number, deps: InstanceTickDeps = {}): InstanceTickResult {
  const env = deps.env ?? process.env;
  if (dataAlertsOff(env)) return { ran: false, reason: 'off' };
  if (inGate(env)) return { ran: false, reason: 'gate' };

  const prev = getInstanceAlertState();
  if (prev.evaluatedAt !== undefined && now - prev.evaluatedAt < alertIntervalMs(env)) {
    return { ran: false, reason: 'interval' };
  }
  // Claim the interval before evaluating, so a request arriving meanwhile skips.
  setInstanceAlertState({ ...prev, evaluatedAt: now });

  const tier = resolveRecoveryTier(env).tier;
  const checks = (deps.checks ?? (() => instanceChecks(env)))();
  const evaluation = evaluateAlerts({ checks }, tier, now, {
    since: prev.since,
    overrides: parseAlertOverrides(env),
    logCount: deps.logCount ?? ((msg, window) => alertLogCount(msg, window, now)),
  }, { scope: 'instance' });
  const { edges, transitions } = stepAlertEdges(prev.edges, evaluation.firing, heldSignals(evaluation), now);

  const emit = deps.emit ?? emitAlertTransition;
  for (const t of transitions) emit(t, tier);
  setInstanceAlertState({ evaluatedAt: now, edges, since: prev.since });

  const firing = Object.values(edges).filter((e) => e.phase === 'firing' || e.phase === 'clearing').length;
  if (transitions.length > 0) log.info('app_alert_instance_evaluated', { transitions: transitions.length, firing });
  return { ran: true, transitions: transitions.length, firing };
}
