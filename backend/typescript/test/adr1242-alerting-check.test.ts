/**
 * ADR 1242 P1b — the `alerting` check (D7), `report.alerts` read from the
 * stored last pass (D2), and the deep-only `secret-keys` census on its own
 * cadence.
 *
 * Sabotage witnesses (run by hand, recorded in the PR):
 *  - make `alertingCheck` return status `ok` for `declared` → "is never ok" red;
 *  - stop reusing the stored census between reruns (append `census.checks`
 *    only on the pass that ran it) → "a census finding keeps breaching between
 *    reruns" red.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { alertingCheck, buildDataHealthReport, parseAlertDelivery } from '../src/features/data-health/service.js';
import { evaluateAlerts, type AlertInputCheck } from '../src/features/data-health/alertCatalog.js';
import { alertCensusMs } from '../src/features/data-health/alertState.js';
import { runInstallAlertPass, type AlertPassDeps } from '../src/features/data-health/alertPass.js';
import type { AlertTransition } from '../src/features/data-health/alertState.js';
import { __resetInstanceAlertStateForTest } from '../src/features/data-health/instanceAlertState.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
const INTERVAL = 15 * MIN;

describe('ADR 1242 D7 — the alerting check', () => {
  const declared = { OPENWOP_ALERT_DELIVERY: 'gcp-monitoring' };

  it('off, unobservable, declared and evaluator-stalled', () => {
    expect(alertingCheck({ OPENWOP_DATA_ALERTS: 'off', ...declared }, { passAt: null }, new Date(T0), INTERVAL)).toMatchObject({ status: 'info', code: 'off' });
    expect(alertingCheck({}, { passAt: null }, new Date(T0), INTERVAL)).toMatchObject({ status: 'unknown', code: 'unobservable' });
    expect(alertingCheck(declared, { passAt: null }, new Date(T0), INTERVAL)).toMatchObject({ status: 'info', code: 'declared' });
    expect(alertingCheck(declared, { passAt: T0 - 45 * MIN }, new Date(T0), INTERVAL)).toMatchObject({ status: 'info', code: 'declared', params: { lastPassAt: new Date(T0 - 45 * MIN).toISOString() } });
    expect(alertingCheck(declared, { passAt: T0 - 46 * MIN }, new Date(T0), INTERVAL)).toMatchObject({
      status: 'attention', code: 'evaluator-stalled', params: { delivery: 'gcp-monitoring', minutes: 46, intervalMinutes: 15 },
    });
  });

  it('is never ok', () => {
    const cases = [
      alertingCheck({ OPENWOP_DATA_ALERTS: 'off' }, { passAt: null }, new Date(T0), INTERVAL),
      alertingCheck({}, { passAt: T0 }, new Date(T0), INTERVAL),
      ...['gcp-monitoring', 'cloudwatch', 'azure-monitor', 'notifier', 'notifier-home', 'otel'].flatMap((d) => [
        alertingCheck({ OPENWOP_ALERT_DELIVERY: d }, { passAt: null }, new Date(T0), INTERVAL),
        alertingCheck({ OPENWOP_ALERT_DELIVERY: d }, { passAt: T0 - MIN }, new Date(T0), INTERVAL),
      ]),
    ];
    expect(cases.map((c) => c.status)).not.toContain('ok');
  });

  it('an unknown delivery form is refused at boot', () => {
    expect(parseAlertDelivery({})).toBeNull();
    expect(parseAlertDelivery({ OPENWOP_ALERT_DELIVERY: 'notifier-home' })).toBe('notifier-home');
    expect(() => parseAlertDelivery({ OPENWOP_ALERT_DELIVERY: 'pagerduty' })).toThrow(/must be one of/);
  });

  // P5 — an operator's report of receiving both test alerts.
  const report = (atMs: number, pageAfterS: number, ticketAfterS: number) => ({
    kind: 'alert-test' as const,
    at: new Date(atMs).toISOString(),
    receivedAt: { page: new Date(atMs + pageAfterS * 1000).toISOString(), ticket: new Date(atMs + ticketAfterS * 1000).toISOString() },
    reportedAt: new Date(atMs + HOUR).toISOString(),
  });
  const DAY = 24 * HOUR;

  it('tested within 100 days, test-stale after; dated by the OLDER of the two receipts', () => {
    expect(alertingCheck(declared, { passAt: T0 - MIN }, new Date(T0), INTERVAL, report(T0 - 10 * DAY, 40, 300))).toMatchObject({
      status: 'info', code: 'tested', params: { delivery: 'gcp-monitoring', days: 9, pageSeconds: 40, ticketSeconds: 300 },
    });
    expect(alertingCheck(declared, { passAt: T0 - MIN }, new Date(T0), INTERVAL, report(T0 - 100 * DAY - 10 * MIN, 0, 30))).toMatchObject({ code: 'tested', params: { days: 100 } });
    // The page arrived inside 100 days but the ticket did not: the older receipt dates the test.
    const r = report(T0 - 101 * DAY, 0, 0);
    r.receivedAt.page = new Date(T0 - 50 * DAY).toISOString();
    expect(alertingCheck(declared, { passAt: T0 - MIN }, new Date(T0), INTERVAL, r)).toMatchObject({ status: 'attention', code: 'test-stale', params: { days: 101 } });
  });

  it('a stalled evaluator reads first; no delivery reads unobservable even with a report', () => {
    const fresh = report(T0 - DAY, 10, 10);
    expect(alertingCheck(declared, { passAt: T0 - 2 * HOUR }, new Date(T0), INTERVAL, fresh)).toMatchObject({ code: 'evaluator-stalled' });
    expect(alertingCheck({}, { passAt: T0 - MIN }, new Date(T0), INTERVAL, fresh)).toMatchObject({ code: 'unobservable' });
    expect(alertingCheck({ OPENWOP_DATA_ALERTS: 'off', ...declared }, { passAt: null }, new Date(T0), INTERVAL, fresh)).toMatchObject({ code: 'off' });
  });

  it('tested is never ok, and test-stale raises a ticket on small-team and production only', () => {
    expect(alertingCheck(declared, { passAt: T0 - MIN }, new Date(T0), INTERVAL, report(T0 - DAY, 1, 1)).status).not.toBe('ok');
    const stale = alertingCheck(declared, { passAt: T0 - MIN }, new Date(T0), INTERVAL, report(T0 - 200 * DAY, 1, 1)) as AlertInputCheck;
    expect(evaluateAlerts({ checks: [stale] }, 'evaluation', T0).firing).toEqual([]);
    for (const tier of ['small-team', 'production'] as const) {
      expect(evaluateAlerts({ checks: [stale] }, tier, T0).firing.map((f) => [f.signal, f.severity])).toEqual([['data.alerting.test-stale', 'ticket']]);
    }
  });

  it('a stalled evaluator is exempt from emission (circular; data.evaluator.silent carries it)', () => {
    const stalled = alertingCheck({ OPENWOP_ALERT_DELIVERY: 'otel' }, { passAt: T0 - 2 * HOUR }, new Date(T0), INTERVAL);
    const ev = evaluateAlerts({ checks: [stalled as AlertInputCheck] }, 'production', T0);
    expect(ev.firing).toEqual([]);
    expect(ev.exempt).toEqual([{ checkId: 'alerting', code: 'evaluator-stalled' }]);
  });
});

describe('ADR 1242 P1b — census cadence and report.alerts', () => {
  let storage: Storage;
  let now: number;
  let emitted: AlertTransition[];
  let censusRuns: number;
  let unreadable: boolean;

  beforeEach(async () => {
    storage = await openStorage('memory://');
    // ADR 1237 P2: the instance-scoped state is process memory, and an earlier
    // app boot in a warm worker evaluated it on a request. Start each case from
    // a fresh process, as the cold run does.
    __resetInstanceAlertStateForTest();
    now = T0;
    emitted = [];
    censusRuns = 0;
    unreadable = true;
  });
  afterEach(async () => { await storage.close(); });

  const env = { OPENWOP_RECOVERY_TIER: 'small-team' };
  const deps = (): AlertPassDeps => ({
    storage,
    env,
    now: () => now,
    buildReport: async () => ({ checks: [{ id: 'database', code: 'postgres', status: 'ok' }] }),
    census: async () => {
      censusRuns += 1;
      return [unreadable
        ? { id: 'secret-keys', code: 'unreadable', status: 'attention', params: { rows: 2 } }
        : { id: 'secret-keys', code: 'complete', status: 'ok', params: { rows: 2 } }];
    },
    emit: (t) => { emitted.push(t); },
  });

  it('runs the census at most every census interval', async () => {
    expect(alertCensusMs({})).toBe(6 * HOUR);
    expect(() => alertCensusMs({ OPENWOP_DATA_ALERTS_CENSUS_HOURS: '0' })).toThrow(/at least 1/);
    for (let i = 0; i < 4; i++) { await runInstallAlertPass(deps()); now += INTERVAL; }
    expect(censusRuns).toBe(1);
    now = T0 + 6 * HOUR;
    await runInstallAlertPass(deps());
    expect(censusRuns).toBe(2);
  });

  it('a census finding keeps breaching between reruns, so it fires on the second pass', async () => {
    await runInstallAlertPass(deps());
    now += INTERVAL;
    await runInstallAlertPass(deps());
    expect(censusRuns).toBe(1);
    expect(emitted.map((t) => [t.cond.signal, t.cond.severity, t.state])).toEqual([['data.secrets.unreadable', 'page', 'firing']]);
  });

  it('report.alerts shows the stored last pass, not a recomputation', async () => {
    await runInstallAlertPass(deps());
    now += INTERVAL;
    await runInstallAlertPass(deps());
    const report = await buildDataHealthReport({ storage, env: { ...env, OPENWOP_ALERT_DELIVERY: 'notifier-home' }, now: () => new Date(now + MIN) });
    expect(report.alerts.lastPassAt).toBe(new Date(now).toISOString());
    expect(report.alerts.intervalMinutes).toBe(15);
    expect(report.alerts.firing).toEqual([{ signal: 'data.secrets.unreadable', alertSeverity: 'page', checkId: 'secret-keys', code: 'unreadable', since: new Date(now).toISOString() }]);
    expect(report.checks.find((c) => c.id === 'alerting')).toMatchObject({ status: 'info', code: 'declared' });
  });

  it('a fresh install reports no pass and no firing alerts', async () => {
    const report = await buildDataHealthReport({ storage, env, now: () => new Date(now) });
    expect(report.alerts).toEqual({ lastPassAt: null, intervalMinutes: 15, firing: [], instance: { evaluatedAt: null, firing: [] } });
    expect(report.checks.find((c) => c.id === 'alerting')).toMatchObject({ status: 'unknown', code: 'unobservable' });
  });
});
