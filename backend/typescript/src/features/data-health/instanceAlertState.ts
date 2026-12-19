/**
 * ADR 1242 D2 (P1c) — this process's instance-scoped alert state, in memory.
 *
 * Kept apart from the tick (`instanceAlerts.ts`) so the report builder can read
 * it without importing the check builders it already owns (no import cycle).
 *
 * A process starts with no state, so it never emits `resolved` for something it
 * did not itself see firing (D2: "instance state never invents a recovery").
 * Nothing here is persisted: a restart starts empty, and that is silent.
 */
import { firingEdges, type SignalEdges } from './alertState.js';
import type { AlertSeverity } from './alertCatalog.js';

export interface InstanceAlertState {
  /** When this process last evaluated, epoch ms; undefined before its first evaluation. */
  evaluatedAt?: number;
  edges: SignalEdges;
  since: Record<string, number>;
}

let state: InstanceAlertState = { edges: {}, since: {} };

export function getInstanceAlertState(): InstanceAlertState {
  return state;
}

export function setInstanceAlertState(next: InstanceAlertState): void {
  state = next;
}

/** Tests only: a fresh process. */
export function __resetInstanceAlertStateForTest(): void {
  state = { edges: {}, since: {} };
}

export interface InstanceAlertsReport {
  /** ISO time of this instance's last evaluation; null before its first. */
  evaluatedAt: string | null;
  firing: Array<{ signal: string; alertSeverity: AlertSeverity; checkId: string; code: string; since: string | null }>;
}

/** What readers see for the serving instance (D2: "labelled scope: instance"). */
export function instanceAlertsReport(): InstanceAlertsReport {
  const s = state;
  return {
    evaluatedAt: s.evaluatedAt === undefined ? null : new Date(s.evaluatedAt).toISOString(),
    firing: firingEdges(s.edges).map(({ cond, firedAt }) => ({
      signal: cond.signal, alertSeverity: cond.severity, checkId: cond.checkId, code: cond.code,
      since: firedAt === undefined ? null : new Date(firedAt).toISOString(),
    })),
  };
}
