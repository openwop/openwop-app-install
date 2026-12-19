/**
 * ADR 1242 P1 — the install alert pass: slot, damping, emit-then-CAS.
 *
 * The behaviours the ADR's phase table names for P1:
 *  - first breach with `fireAfter 2` → no line; second → `firing`; same → none;
 *    24 h → `reminder`; two clean → `resolved`; a re-fire inside the gap → none;
 *  - a restarted process (empty state) never emits `resolved`;
 *  - two concurrent passes in one slot → one runs;
 *  - the slot is stored as a time, so a changed interval still compares;
 *  - emit, then CAS: an emit that fails leaves the edges unmoved, so the next
 *    pass writes the line (at least once, never lost).
 *
 * Sabotage witnesses (run by hand, recorded in the PR):
 *  - swap the order in `runInstallAlertPass` so the state CAS runs before the
 *    emit → "a failed emit is repeated by the next pass" goes red;
 *  - store `Math.floor(now / intervalMs)` instead of the slot's start in ms →
 *    "a shorter-then-longer interval still runs the next slot" goes red.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { AlertCondition } from '../src/features/data-health/alertCatalog.js';
import {
  ALERT_INSTALL_STATE_KEY,
  REMINDER_MS,
  alertIntervalMs,
  emptyInstallState,
  parseInstallState,
  slotStartMs,
  stepAlertEdges,
  type SignalEdges,
} from '../src/features/data-health/alertState.js';
import { runInstallAlertPass, type AlertPassDeps } from '../src/features/data-health/alertPass.js';
import type { AlertTransition } from '../src/features/data-health/alertState.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);

const failing: AlertCondition = {
  signal: 'data.conversions.failing', owner: 'data-health', scope: 'install', severity: 'ticket',
  checkId: 'conversions', code: 'failing', observed: 1, threshold: null,
};

function step(prev: SignalEdges, breaching: boolean, now: number, held: string[] = []) {
  return stepAlertEdges(prev, breaching ? [failing] : [], new Set(held), now);
}

describe('ADR 1242 D2 — damping', () => {
  it('fires on the second breach, then reminds at 24 h, then resolves after two clean passes', () => {
    let e: SignalEdges = {};
    let r = step(e, true, T0);
    expect(r.transitions).toEqual([]);
    e = r.edges;
    r = step(e, true, T0 + 15 * MIN);
    expect(r.transitions.map((t) => t.state)).toEqual(['firing']);
    e = r.edges;
    r = step(e, true, T0 + 30 * MIN);
    expect(r.transitions).toEqual([]);
    e = r.edges;
    r = step(e, true, T0 + 15 * MIN + REMINDER_MS);
    expect(r.transitions.map((t) => t.state)).toEqual(['reminder']);
    e = r.edges;
    r = step(e, false, T0 + 26 * HOUR);
    expect(r.transitions).toEqual([]);
    e = r.edges;
    r = step(e, false, T0 + 26 * HOUR + 15 * MIN);
    expect(r.transitions.map((t) => t.state)).toEqual(['resolved']);
    expect(r.transitions[0]!.cond.signal).toBe('data.conversions.failing');
  });

  it('does not re-fire inside the re-fire gap after a resolve', () => {
    let e: SignalEdges = {};
    for (const [b, t] of [[true, 0], [true, 15], [false, 30], [false, 45]] as const) e = step(e, b, T0 + t * MIN).edges;
    expect(e['data.conversions.failing']!.phase).toBe('resolved');
    let r = step(e, true, T0 + 60 * MIN);
    r = step(r.edges, true, T0 + 75 * MIN);
    expect(r.transitions).toEqual([]);
    // Past the 6 h gap it fires again.
    r = step(r.edges, true, T0 + 45 * MIN + 6 * HOUR);
    expect(r.transitions.map((t) => t.state)).toEqual(['firing']);
  });

  it('a held signal neither breaches nor clears', () => {
    let e = step({}, true, T0).edges;
    e = step(e, true, T0 + 15 * MIN).edges;
    const r = step(e, false, T0 + 30 * MIN, ['data.conversions.failing']);
    expect(r.transitions).toEqual([]);
    expect(r.edges['data.conversions.failing']!.phase).toBe('firing');
    expect(r.edges['data.conversions.failing']!.cleans).toBe(0);
  });

  it('a ticket that becomes a page writes a new firing line', () => {
    let e = step({}, true, T0).edges;
    e = step(e, true, T0 + 15 * MIN).edges;
    const r = stepAlertEdges(e, [{ ...failing, severity: 'page' }], new Set(), T0 + 30 * MIN);
    expect(r.transitions.map((t) => [t.state, t.cond.severity])).toEqual([['firing', 'page']]);
  });

  it('a restarted process (empty state) never emits resolved', () => {
    const r = step({}, false, T0);
    expect(r.transitions).toEqual([]);
    expect(r.edges).toEqual({});
  });

  it('an unreadable stored state starts empty and says so', () => {
    expect(parseInstallState('{not json').corrupt).toBe(true);
    expect(parseInstallState(JSON.stringify({ v: 99 })).state).toEqual(emptyInstallState());
    expect(parseInstallState(null)).toEqual({ state: emptyInstallState(), corrupt: false });
  });
});

describe('ADR 1242 D3 — the slot', () => {
  it('is the slot start in epoch ms', () => {
    expect(slotStartMs(T0 + 7 * MIN, 15 * MIN)).toBe(T0);
    expect(alertIntervalMs({})).toBe(15 * MIN);
    expect(() => alertIntervalMs({ OPENWOP_DATA_ALERTS_INTERVAL_MIN: '4' })).toThrow(/at least 5/);
  });
});

describe('ADR 1242 P1 — runInstallAlertPass', () => {
  let storage: Storage;
  let now: number;
  let breaching: boolean;
  let emitted: AlertTransition[];

  beforeEach(async () => {
    storage = await openStorage('memory://');
    now = T0;
    breaching = true;
    emitted = [];
  });
  afterEach(async () => { await storage.close(); });

  const deps = (over: Partial<AlertPassDeps> = {}, env: NodeJS.ProcessEnv = { OPENWOP_RECOVERY_TIER: 'small-team' }): AlertPassDeps => ({
    storage,
    env,
    now: () => now,
    buildReport: async () => ({ checks: [{ id: 'conversions', code: breaching ? 'failing' : 'idle', status: breaching ? 'attention' : 'ok' }] }),
    emit: (t) => { emitted.push(t); },
    ...over,
  });

  it('runs once per slot, and fires on the second slot', async () => {
    expect(await runInstallAlertPass(deps())).toMatchObject({ ran: true, firing: 0 });
    expect(await runInstallAlertPass(deps())).toMatchObject({ ran: false, reason: 'slot-taken' });
    now += 15 * MIN;
    expect(await runInstallAlertPass(deps())).toMatchObject({ ran: true, firing: 1 });
    expect(emitted.map((t) => [t.cond.signal, t.state])).toEqual([['data.conversions.failing', 'firing']]);
  });

  it('two concurrent passes in one slot: exactly one runs', async () => {
    const results = await Promise.all([runInstallAlertPass(deps()), runInstallAlertPass(deps()), runInstallAlertPass(deps())]);
    expect(results.filter((r) => r.ran)).toHaveLength(1);
  });

  it('a shorter-then-longer interval still runs the next slot', async () => {
    const five = { OPENWOP_RECOVERY_TIER: 'small-team', OPENWOP_DATA_ALERTS_INTERVAL_MIN: '5' };
    const fifteen = { OPENWOP_RECOVERY_TIER: 'small-team', OPENWOP_DATA_ALERTS_INTERVAL_MIN: '15' };
    now = T0 + 10 * MIN;
    expect(await runInstallAlertPass(deps({}, five))).toMatchObject({ ran: true });
    now = T0 + 15 * MIN;
    expect(await runInstallAlertPass(deps({}, fifteen))).toMatchObject({ ran: true });
  });

  it('a failed emit is repeated by the next pass (emit, then CAS)', async () => {
    await runInstallAlertPass(deps());
    now += 15 * MIN;
    await expect(runInstallAlertPass(deps({ emit: () => { throw new Error('log sink down'); } }))).rejects.toThrow('log sink down');
    now += 15 * MIN;
    await runInstallAlertPass(deps());
    expect(emitted.map((t) => t.state)).toEqual(['firing']);
  });

  it('writes nothing and emits nothing when off or under a gate', async () => {
    expect(await runInstallAlertPass(deps({}, { OPENWOP_DATA_ALERTS: 'off' }))).toEqual({ ran: false, reason: 'off' });
    expect(await runInstallAlertPass(deps({}, { OPENWOP_IN_GATE: '1' }))).toEqual({ ran: false, reason: 'gate' });
    expect(await storage.kvGet(ALERT_INSTALL_STATE_KEY)).toBeNull();
  });

  it('a pass after recovery resolves, and the evaluation tier never fires this signal', async () => {
    await runInstallAlertPass(deps());
    now += 15 * MIN; await runInstallAlertPass(deps());
    breaching = false;
    now += 15 * MIN; await runInstallAlertPass(deps());
    now += 15 * MIN; await runInstallAlertPass(deps());
    expect(emitted.map((t) => t.state)).toEqual(['firing', 'resolved']);

    emitted = [];
    storage = await openStorage('memory://');
    breaching = true;
    for (let i = 0; i < 3; i++) { now += 15 * MIN; await runInstallAlertPass(deps({}, { OPENWOP_RECOVERY_TIER: 'evaluation' })); }
    expect(emitted).toEqual([]);
  });
});

describe('ADR 1242 P1/P5 — POST /data-health/alerts/evaluate is no longer a session route (HTTP)', () => {
  let server: http.Server;
  let BASE: string;
  const PATH = '/host/openwop-app/data-health/alerts/evaluate';
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_SUPERADMIN_TENANTS', 'OPENWOP_IN_GATE', 'OPENWOP_DATA_ALERTS'];

  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    // The gate marker (P5 exports it from ci.sh) must not hide the route's behaviour here.
    for (const k of KEYS.slice(1)) delete process.env[k];
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => {
      server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
    });
  });
  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  // P5 (D8) moved the route to the alerts token. The P1 superadmin guard is
  // gone: neither an anonymous caller nor a superadmin reaches it, and both get
  // the app's own 404. The token's behaviour (one pass per slot, the refusals)
  // is in test/adr1242-alerts-routes.test.ts.
  it('an anonymous caller gets the no-route 404 and runs no pass', async () => {
    const r = await fetch(`${BASE}${PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(404);
  });

  it('a superadmin bearer gets the same 404: a session never runs a pass', async () => {
    const admin = { authorization: 'Bearer dev-token', 'content-type': 'application/json' };
    const r = await fetch(`${BASE}${PATH}`, { method: 'POST', headers: admin, body: '{}' });
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: 'not_found', message: 'No route matches this request.' });
  });
});
