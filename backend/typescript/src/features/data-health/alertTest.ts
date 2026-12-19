/**
 * ADR 1242 D7 — the test alert. `POST /host/openwop-app/data-health/test-alert`
 * writes two `app_alert` lines, one `page` and one `ticket`, so an operator can
 * prove both routes reach a person. The operator then reports when each
 * arrived (`kind: 'alert-test'` on the recovery-observations route), which is
 * what moves the `alerting` check to `tested`.
 *
 * At most one test per 5 minutes per install, claimed by a compare-and-swap so
 * two instances cannot both send. Nothing is written when alerts are off or
 * under a gate marker (D7: never page from inside a gate).
 */
import type { Storage } from '../../storage/storage.js';
import { createLogger } from '../../observability/logger.js';
import { addCount } from '../../observability/metrics.js';
import { resolveRecoveryTier } from '../../host/recoveryTier.js';
import { ALERT_TEST_SIGNALS, toTestAlertLine } from './alertCatalog.js';
import { dataAlertsOff, inGate } from './alertPass.js';

const log = createLogger('data-health.alerts');

/** The install-wide claim: the last test's emission time, epoch ms. */
export const ALERT_TEST_CLAIM_KEY = 'app-alerts:test-alert-at';
export const ALERT_TEST_MIN_GAP_MS = 5 * 60 * 1000;

export type TestAlertResult =
  | { emitted: true; at: string; signals: string[] }
  | { emitted: false; reason: 'off' | 'gate' }
  | { emitted: false; reason: 'too-soon'; retryAfterSeconds: number };

export interface TestAlertDeps {
  storage: Storage;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export async function sendTestAlerts(deps: TestAlertDeps): Promise<TestAlertResult> {
  const env = deps.env ?? process.env;
  if (dataAlertsOff(env)) return { emitted: false, reason: 'off' };
  if (inGate(env)) return { emitted: false, reason: 'gate' };
  const now = (deps.now ?? Date.now)();

  const raw = await deps.storage.kvGet(ALERT_TEST_CLAIM_KEY);
  const last = raw === null ? NaN : Number(raw);
  if (Number.isFinite(last) && now - last < ALERT_TEST_MIN_GAP_MS) {
    return { emitted: false, reason: 'too-soon', retryAfterSeconds: Math.ceil((last + ALERT_TEST_MIN_GAP_MS - now) / 1000) };
  }
  if (!(await deps.storage.kvCompareAndSwap(ALERT_TEST_CLAIM_KEY, raw, String(now))).swapped) {
    // Another request claimed it between the read and the swap.
    return { emitted: false, reason: 'too-soon', retryAfterSeconds: Math.ceil(ALERT_TEST_MIN_GAP_MS / 1000) };
  }

  const tier = resolveRecoveryTier(env).tier;
  for (const t of ALERT_TEST_SIGNALS) {
    const line = toTestAlertLine(t, tier);
    const fields: Record<string, unknown> = { ...line };
    if (line.alertSeverity === 'page') log.error('app_alert', fields);
    else log.warn('app_alert', fields);
    addCount('openwop.app_alert.transitions', 1, { signal: line.signal, alert_severity: line.alertSeverity, state: line.state });
  }
  return { emitted: true, at: new Date(now).toISOString(), signals: ALERT_TEST_SIGNALS.map((t) => t.name) };
}
