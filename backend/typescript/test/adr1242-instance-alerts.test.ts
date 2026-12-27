/**
 * ADR 1242 D2 (P1c) — instance-scoped evaluation of check-sourced signals.
 *
 * Every process evaluates its own `tenant-context`, `rls-shadow` and
 * `collection-schemas` facts on the first request after each interval, inside
 * that request, from memory. What this pins:
 *  - a zero-target signal (`tenant-context/latched-off`) fires on the first
 *    evaluation;
 *  - nothing is re-evaluated inside the interval;
 *  - a fresh process never emits `resolved`;
 *  - `rls-shadow/pending` fires after 4 evaluations, `failed` at once;
 *  - install-scoped codes never fire here (`not-observable` is the install
 *    pass's `data.isolation.posture`);
 *  - off and the gate marker evaluate nothing;
 *  - a request runs the tick, a failing tick never fails a request, and the
 *    report shows the serving instance's state.
 *
 * Sabotage witnesses (run by hand, recorded in the PR):
 *  - drop the interval check in `instanceAlertTick` → "does not evaluate again
 *    inside the interval" goes red;
 *  - evaluate with `scope: 'install'` → "latched-off fires on the first
 *    evaluation" and "install-scoped codes never fire here" go red.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { ALERT_CATALOG, type AlertInputCheck } from '../src/features/data-health/alertCatalog.js';
import { REMINDER_MS, type AlertTransition } from '../src/features/data-health/alertState.js';
import { INSTANCE_CHECK_IDS, instanceAlertTick, instanceChecks } from '../src/features/data-health/instanceAlerts.js';
import { __resetInstanceAlertStateForTest, getInstanceAlertState, instanceAlertsReport } from '../src/features/data-health/instanceAlertState.js';
import { __resetRequestTicksForTest, registerRequestTick, requestTickNames, runRequestTicks } from '../src/observability/requestTicks.js';
import { __resetAlertSignalWindow, alertLogCount, countAlertLogEvent, ALERT_LOG_MAX_EVENTS } from '../src/observability/alertSignalWindow.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
const ENV: NodeJS.ProcessEnv = { OPENWOP_RECOVERY_TIER: 'small-team' };

const ok = (id: string, code: string): AlertInputCheck => ({ id, code, status: 'info' });
const att = (id: string, code: string): AlertInputCheck => ({ id, code, status: 'attention' });
const clean = (): AlertInputCheck[] => [ok('tenant-context', 'counting'), ok('rls-shadow', 'shadow'), ok('collection-schemas', 'ok')];

function tick(now: number, checks: AlertInputCheck[], env: NodeJS.ProcessEnv = ENV) {
  const lines: AlertTransition[] = [];
  const r = instanceAlertTick(now, { env, checks: () => checks, emit: (t) => { lines.push(t); } });
  return { r, lines };
}

describe('ADR 1242 P1c — instance alert tick', () => {
  beforeEach(() => { __resetInstanceAlertStateForTest(); __resetAlertSignalWindow(); });

  it('latched-off fires on the first evaluation, as a page on small-team', () => {
    const { r, lines } = tick(T0, [att('tenant-context', 'latched-off')]);
    expect(r).toMatchObject({ ran: true, transitions: 1, firing: 1 });
    expect(lines.map((l) => [l.cond.signal, l.cond.severity, l.cond.scope, l.state])).toEqual([
      ['data.tenant.context-latched', 'page', 'instance', 'firing'],
    ]);
  });

  it('does not evaluate again inside the interval, then reminds only after 24 h', () => {
    tick(T0, [att('tenant-context', 'latched-off')]);
    const inside = tick(T0 + 14 * MIN, [att('tenant-context', 'latched-off'), att('rls-shadow', 'violations')]);
    expect(inside.r).toEqual({ ran: false, reason: 'interval' });
    expect(inside.lines).toEqual([]);
    expect(getInstanceAlertState().evaluatedAt).toBe(T0);

    const next = tick(T0 + 15 * MIN, [att('tenant-context', 'latched-off')]);
    expect(next.r).toMatchObject({ ran: true, transitions: 0 });
    const later = tick(T0 + REMINDER_MS, [att('tenant-context', 'latched-off')]);
    expect(later.lines.map((l) => l.state)).toEqual(['reminder']);
  });

  it('a fresh process never emits resolved, and clean checks emit nothing', () => {
    const { r, lines } = tick(T0, clean());
    expect(r).toMatchObject({ ran: true, transitions: 0, firing: 0 });
    expect(lines).toEqual([]);
  });

  it('a firing signal resolves after its clean evaluations on the same process', () => {
    tick(T0, [att('tenant-context', 'latched-off')]);
    const a = tick(T0 + 15 * MIN, clean());
    const b = tick(T0 + 30 * MIN, clean());
    expect([...a.lines, ...b.lines].map((l) => [l.cond.signal, l.state])).toEqual([['data.tenant.context-latched', 'resolved']]);
  });

  it('rls-shadow pending fires after 4 evaluations, not 3; failed fires at once', () => {
    const states: string[][] = [];
    for (let i = 0; i < 4; i++) states.push(tick(T0 + i * 15 * MIN, [att('rls-shadow', 'pending')]).lines.map((l) => `${l.cond.signal}:${l.state}`));
    expect(states).toEqual([[], [], [], ['data.rls.reconcile:firing']]);

    __resetInstanceAlertStateForTest();
    expect(tick(T0, [att('rls-shadow', 'failed')]).lines.map((l) => l.cond.signal)).toEqual(['data.rls.reconcile']);
  });

  it('P4: a counted tenant_scope_refused pages on the first evaluation, named by its message, never by a path', () => {
    countAlertLogEvent('tenant_scope_refused', T0 - 5 * MIN);
    const { lines } = tick(T0, clean());
    expect(lines.map((l) => [l.cond.signal, l.cond.severity, l.cond.scope, l.cond.checkId, l.cond.code, l.cond.observed, l.state])).toEqual([
      ['data.tenant.scope-refused', 'page', 'instance', 'log', 'tenant_scope_refused', 1, 'firing'],
    ]);
  });

  it('P4: pool pressure needs 3 windows inside 15 minutes; older ones and 2 do not count', () => {
    countAlertLogEvent('pg_pool_pressure', T0 - 20 * MIN); // outside the 15-minute window
    countAlertLogEvent('pg_pool_pressure', T0 - 4 * MIN);
    countAlertLogEvent('pg_pool_pressure', T0 - 2 * MIN);
    expect(alertLogCount('pg_pool_pressure', '15m', T0)).toBe(2);
    const quiet = [tick(T0, clean()), tick(T0 + 15 * MIN, clean()), tick(T0 + 30 * MIN, clean())].flatMap((t) => t.lines);
    expect(quiet).toEqual([]);

    __resetInstanceAlertStateForTest();
    const t1 = T0 + 60 * MIN;
    for (const ago of [1, 2, 3]) countAlertLogEvent('pg_pool_pressure', t1 - ago * MIN);
    const fired: string[] = [];
    for (let i = 0; i < 3 && fired.length === 0; i++) {
      for (const k of [1, 2, 3]) countAlertLogEvent('pg_pool_pressure', t1 + i * 15 * MIN - k * MIN);
      fired.push(...tick(t1 + i * 15 * MIN, clean()).lines.filter((l) => l.state === 'firing').map((l) => `${l.cond.signal}:${l.cond.severity}`));
    }
    expect(fired).toEqual(['data.pool.pressure:ticket']);
  });

  it('P4: the evaluation tier keeps pool pressure quiet; the window keeps at most its cap', () => {
    for (const k of [1, 2, 3, 4]) countAlertLogEvent('pg_pool_pressure', T0 - k * MIN);
    const env = { OPENWOP_RECOVERY_TIER: 'evaluation' };
    expect([...tick(T0, clean(), env).lines, ...tick(T0 + 15 * MIN, clean(), env).lines]).toEqual([]);
    for (let i = 0; i < ALERT_LOG_MAX_EVENTS + 50; i++) countAlertLogEvent('integrity_gauge_failed', T0);
    expect(alertLogCount('integrity_gauge_failed', '1h', T0)).toBe(ALERT_LOG_MAX_EVENTS);
    expect(alertLogCount('integrity_gauge_failed', '1h', T0 + 61 * MIN)).toBe(0);
  });

  it('install-scoped codes never fire here', () => {
    // Twice: the install signal they map to fires on its second evaluation.
    const installOnly = [att('rls-shadow', 'not-observable'), att('db-isolation-posture', 'superuser')];
    const lines = [...tick(T0, installOnly).lines, ...tick(T0 + 15 * MIN, installOnly).lines];
    expect(lines).toEqual([]);
  });

  it('off and the gate marker evaluate nothing and leave the state alone', () => {
    expect(tick(T0, [att('tenant-context', 'latched-off')], { ...ENV, OPENWOP_DATA_ALERTS: 'off' }).r).toEqual({ ran: false, reason: 'off' });
    expect(tick(T0, [att('tenant-context', 'latched-off')], { ...ENV, OPENWOP_IN_GATE: '1' }).r).toEqual({ ran: false, reason: 'gate' });
    expect(getInstanceAlertState()).toEqual({ edges: {}, since: {} });
  });

  it('the report shows what is firing on this instance', () => {
    expect(instanceAlertsReport()).toEqual({ evaluatedAt: null, firing: [] });
    tick(T0, [att('tenant-context', 'latched-off')]);
    expect(instanceAlertsReport()).toEqual({
      evaluatedAt: new Date(T0).toISOString(),
      firing: [{ signal: 'data.tenant.context-latched', alertSeverity: 'page', checkId: 'tenant-context', code: 'latched-off', since: new Date(T0).toISOString() }],
    });
  });

  it('the default checks are the three in-memory ones', () => {
    expect(instanceChecks({ OPENWOP_STORAGE_DSN: 'memory://' }).map((c) => c.id)).toEqual([...INSTANCE_CHECK_IDS]);
  });
});

describe('ADR 1242 P1c — the instance tick keeps no cursor, so no instance signal may need one', () => {
  // Review note on #6882: `instanceAlertTick` passes `prev.since` back
  // unchanged and keeps no `previous` params. That is right only while no
  // signal the tick evaluates waits for a condition to HOLD (`held-for`) or to
  // GROW (`grew`): such a signal would hold forever and never fire. Adding one
  // must first teach the tick to keep those cursors; this pin makes that a red
  // test, not a silent never-fires.
  it('no catalog match on an instance check uses held-for or grew', () => {
    const ids: readonly string[] = INSTANCE_CHECK_IDS;
    const offending = ALERT_CATALOG.flatMap((sig) => (sig.source.kind === 'check'
      ? sig.source.match
        .filter((m) => ids.includes(m.checkId) && (m.when?.kind === 'held-for' || m.when?.kind === 'grew'))
        .map((m) => `${sig.name} (${m.checkId}: ${m.when?.kind})`)
      : []));
    expect(offending).toEqual([]);
  });

  it('the pin sees what it guards: every instance check id is matched by some signal', () => {
    const matched = new Set(ALERT_CATALOG.flatMap((sig) => (sig.source.kind === 'check' ? sig.source.match.map((m) => m.checkId) : [])));
    expect(INSTANCE_CHECK_IDS.filter((id) => !matched.has(id))).toEqual([]);
  });
});

describe('ADR 1242 P1c — request ticks', () => {
  it('a tick registered twice by name runs once, and a throwing tick does not stop the others', () => {
    __resetRequestTicksForTest();
    const seen: string[] = [];
    registerRequestTick('a', () => { seen.push('a1'); });
    registerRequestTick('a', () => { seen.push('a2'); });
    registerRequestTick('boom', () => { throw new Error('boom'); });
    registerRequestTick('b', (now) => { seen.push(`b${now}`); });
    expect(() => runRequestTicks(7)).not.toThrow();
    expect(seen).toEqual(['a2', 'b7']);
    expect(requestTickNames()).toEqual(['a', 'boom', 'b']);
    __resetRequestTicksForTest();
  });
});

describe('ADR 1242 P1c — a request evaluates this instance (HTTP)', () => {
  let server: http.Server;
  let BASE: string;
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_IN_GATE', 'OPENWOP_DATA_ALERTS'];

  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    delete process.env.OPENWOP_IN_GATE;
    delete process.env.OPENWOP_DATA_ALERTS;
    __resetInstanceAlertStateForTest();
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => {
      server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
    });
  });
  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('an unauthenticated request runs the tick, and the report carries alerts.instance', async () => {
    expect(requestTickNames()).toContain('data-health.instance-alerts');
    expect(getInstanceAlertState().evaluatedAt).toBeUndefined();
    await fetch(`${BASE}/.well-known/openwop`);
    expect(typeof getInstanceAlertState().evaluatedAt).toBe('number');

    const r = await fetch(`${BASE}/host/openwop-app/data-health`, { headers: { authorization: 'Bearer dev-token' } });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { alerts: { instance: { evaluatedAt: string | null; firing: unknown[] } } };
    expect(body.alerts.instance.evaluatedAt).not.toBeNull();
    expect(body.alerts.instance.firing).toEqual([]);
  });
});
