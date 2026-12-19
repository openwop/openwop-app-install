/**
 * ADR 1242 D8 / D7 (P5) — the alerts-token routes and the test alert, through
 * the REAL app (createApp + auth middleware + CSRF guard), never a mounted
 * handler: a public-path declaration and a token check are only observable at
 * the HTTP boundary.
 *
 *   GET  /host/openwop-app/data-health/alerts           token only
 *   POST /host/openwop-app/data-health/alerts/evaluate  token only
 *   POST /host/openwop-app/data-health/test-alert       superadmin session, CSRF, audit, 1 per 5 min
 *
 * SABOTAGE RECIPE (P5 row). Copy the file aside, commit first, restore by copy.
 *  A — `alertsToken.ts` `sendAlertsNotFound`: answer `res.status(401)`.
 *      Expected red: every "uniform 404" case.
 *  B — `alertPass.ts` `readAlertsBody`: build each entry as `{ ...cond, state, since }`.
 *      Expected red: "the body holds catalog names only".
 *  C — `alertTest.ts` `sendTestAlerts`: delete the `inGate(env)` line.
 *      Expected red: "refuses under the gate marker and when alerts are off".
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { ALERTS_TOKEN_ENV, loadAlertsToken } from '../src/features/data-health/alertsToken.js';
import { ALERT_TEST_CLAIM_KEY, ALERT_TEST_MIN_GAP_MS, sendTestAlerts } from '../src/features/data-health/alertTest.js';
import { readAlertsBody } from '../src/features/data-health/alertPass.js';
import { ALERT_INSTALL_STATE_KEY, ALERT_STATE_VERSION } from '../src/features/data-health/alertState.js';
import { __resetInstanceAlertStateForTest, setInstanceAlertState } from '../src/features/data-health/instanceAlertState.js';

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
const ALERTS = '/host/openwop-app/data-health/alerts';
const EVALUATE = `${ALERTS}/evaluate`;
const TEST_ALERT = '/host/openwop-app/data-health/test-alert';
const NO_ROUTE = `${ALERTS}/no-such-route`;
const ADMIN = { authorization: 'Bearer dev-token', 'content-type': 'application/json' };
const KEYS = [ALERTS_TOKEN_ENV, 'OPENWOP_STORAGE_DSN', 'OPENWOP_CORS_ORIGINS', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_SUPERADMIN_TENANTS', 'OPENWOP_IN_GATE', 'OPENWOP_DATA_ALERTS'];

async function boot(token: string | undefined): Promise<{ server: http.Server; base: string }> {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  // An explicit credentialed-origin allowlist, as a production install has, so
  // the CSRF origin guard is the real one (unset, it allows any origin here).
  process.env.OPENWOP_CORS_ORIGINS = 'https://app.example';
  for (const k of KEYS.slice(3)) delete process.env[k];
  if (token === undefined) delete process.env[ALERTS_TOKEN_ENV];
  else process.env[ALERTS_TOKEN_ENV] = token;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  return new Promise((res) => {
    const server = app.listen(0, '127.0.0.1', () => res({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

async function body(r: Response): Promise<unknown> {
  return JSON.parse(await r.text()) as unknown;
}

describe('ADR 1242 D8 — the alerts routes, with OPENWOP_ALERTS_TOKEN set (HTTP)', () => {
  let server: http.Server;
  let BASE: string;
  const saved: Record<string, string | undefined> = {};
  let notFound: { status: number; body: unknown };

  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    ({ server, base: BASE } = await boot(TOKEN));
    const r = await fetch(`${BASE}${NO_ROUTE}`);
    notFound = { status: r.status, body: await body(r) };
  });
  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    loadAlertsToken();
  });

  it('the reference refusal is the app\'s own "no route" 404', () => {
    expect(notFound).toEqual({ status: 404, body: { error: 'not_found', message: 'No route matches this request.' } });
  });

  it('uniform 404: no token, a wrong token, a malformed header, and the admin bearer all look like no route', async () => {
    const headers: Array<Record<string, string>> = [
      {},
      { authorization: `Bearer ${TOKEN.slice(0, -1)}x` },
      { authorization: `Bearer ${TOKEN} extra` },
      { authorization: TOKEN },
      { authorization: 'Bearer dev-token' },
    ];
    for (const h of headers) {
      for (const [method, path] of [['GET', ALERTS], ['POST', EVALUATE]] as const) {
        const r = await fetch(`${BASE}${path}`, { method, headers: { ...h, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
        expect({ status: r.status, body: await body(r) }, `${method} ${path} ${JSON.stringify(h)}`).toEqual(notFound);
      }
    }
  });

  it('a cookie-only request (a superadmin session) gets the same 404', async () => {
    const mint = await fetch(`${BASE}/host/openwop-app/me/workspaces`);
    const cookie = /(__session=[^;]+)/.exec(mint.headers.get('set-cookie') ?? '')?.[1] ?? '';
    expect(cookie).not.toBe('');
    const who = await fetch(`${BASE}/host/openwop-app/me/workspaces`, { headers: { cookie } });
    process.env.OPENWOP_SUPERADMIN_TENANTS = ((await who.json()) as { personal: string }).personal;
    try {
      // The session really is a superadmin: it reads the report.
      expect((await fetch(`${BASE}/host/openwop-app/data-health`, { headers: { cookie } })).status).toBe(200);
      for (const [method, path] of [['GET', ALERTS], ['POST', EVALUATE]] as const) {
        const r = await fetch(`${BASE}${path}`, { method, headers: { cookie, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
        expect({ status: r.status, body: await body(r) }, `${method} ${path}`).toEqual(notFound);
      }
    } finally {
      delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    }
  });

  it('the token reads the stored state, uncached, with exactly the D8 fields', async () => {
    const r = await fetch(`${BASE}${ALERTS}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const b = (await r.json()) as Record<string, unknown>;
    expect(Object.keys(b).sort()).toEqual(['alerts', 'evaluatedAt', 'slotStartMs', 'tier']);
    expect(Array.isArray(b.alerts)).toBe(true);
  });

  it('the token runs one pass per slot; the second call in the slot does not run', async () => {
    const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    const first = await fetch(`${BASE}${EVALUATE}`, { method: 'POST', headers: auth, body: '{}' });
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const a = (await first.json()) as Record<string, unknown>;
    expect(a).toMatchObject({ ran: true });
    const b = (await (await fetch(`${BASE}${EVALUATE}`, { method: 'POST', headers: auth, body: '{}' })).json()) as Record<string, unknown>;
    expect(b).toMatchObject({ ran: false, reason: 'slot-taken', slotStartMs: a.slotStartMs });
    // The read route now names the pass.
    const read = (await (await fetch(`${BASE}${ALERTS}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as Record<string, unknown>;
    expect(read.slotStartMs).toBe(a.slotStartMs);
    expect(typeof read.evaluatedAt).toBe('string');
  });

  it('the alerts token reaches nothing outside the alerts subtree', async () => {
    const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    const report = await fetch(`${BASE}/host/openwop-app/data-health`, { headers: auth });
    expect(report.status).toBe(401);
    const test = await fetch(`${BASE}${TEST_ALERT}`, { method: 'POST', headers: auth, body: '{}' });
    expect(test.status).toBe(401);
  });

  it('the test alert: superadmin only, CSRF-checked, audited, once per 5 minutes', async () => {
    const storage = hostExtStorage();
    await storage.kvDelete(ALERT_TEST_CLAIM_KEY);
    // Not a superadmin: an anonymous cookie session.
    const mint = await fetch(`${BASE}/host/openwop-app/me/workspaces`);
    const cookie = /(__session=[^;]+)/.exec(mint.headers.get('set-cookie') ?? '')?.[1] ?? '';
    expect((await fetch(`${BASE}${TEST_ALERT}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
    // A superadmin cookie posted cross-site: the global CSRF origin guard refuses it.
    const who = await fetch(`${BASE}/host/openwop-app/me/workspaces`, { headers: { cookie } });
    process.env.OPENWOP_SUPERADMIN_TENANTS = ((await who.json()) as { personal: string }).personal;
    try {
      const csrf = await fetch(`${BASE}${TEST_ALERT}`, { method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
      expect(csrf.status).toBe(403);
      expect(((await csrf.json()) as { details?: { code?: string } }).details?.code).toBe('csrf_origin_rejected');
    } finally {
      delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    }
    // Nothing was sent by the refused calls.
    expect(await storage.kvGet(ALERT_TEST_CLAIM_KEY)).toBeNull();

    const ok = await fetch(`${BASE}${TEST_ALERT}`, { method: 'POST', headers: ADMIN, body: '{}' });
    expect(ok.status).toBe(200);
    const sent = (await ok.json()) as { emitted: boolean; at: string; signals: string[] };
    expect(sent).toMatchObject({ emitted: true, signals: ['data.alerting.test-page', 'data.alerting.test-ticket'] });
    const audit = await storage.listAudit({ actionPrefix: 'data_health.alert_test', limit: 10 });
    expect(audit.map((a) => a.action)).toContain('data_health.alert_test');

    const again = await fetch(`${BASE}${TEST_ALERT}`, { method: 'POST', headers: ADMIN, body: '{}' });
    expect(again.status).toBe(429);
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('the operator reports both receipts; the report is closed-world and audited', async () => {
    const at = new Date(Date.now() - 120_000).toISOString();
    const page = new Date(Date.now() - 90_000).toISOString();
    const ticket = new Date(Date.now() - 30_000).toISOString();
    const r = await fetch(`${BASE}/host/openwop-app/data-health/recovery-observations`, {
      method: 'POST', headers: ADMIN, body: JSON.stringify({ kind: 'alert-test', at, receivedAt: { page, ticket } }),
    });
    expect(r.status).toBe(200);
    const audit = await hostExtStorage().listAudit({ actionPrefix: 'data_health.alert_test_reported', limit: 10 });
    expect(audit).toHaveLength(1);
    const bad = await fetch(`${BASE}/host/openwop-app/data-health/recovery-observations`, {
      method: 'POST', headers: ADMIN, body: JSON.stringify({ kind: 'alert-test', at, receivedAt: { page } }),
    });
    expect(bad.status).toBe(400);
  });
});

describe('ADR 1242 D8 — with OPENWOP_ALERTS_TOKEN unset, the alerts routes do not exist (HTTP)', () => {
  let server: http.Server;
  let BASE: string;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    ({ server, base: BASE } = await boot(undefined));
  });
  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    loadAlertsToken();
  });

  it('any bearer, including the one a configured install would accept, gets the no-route 404', async () => {
    const expected = { status: 404, body: { error: 'not_found', message: 'No route matches this request.' } };
    const headers: Array<Record<string, string>> = [{}, { authorization: `Bearer ${TOKEN}` }, { authorization: 'Bearer ' }];
    for (const h of headers) {
      for (const [method, path] of [['GET', ALERTS], ['POST', EVALUATE]] as const) {
        const r = await fetch(`${BASE}${path}`, { method, headers: { ...h, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
        expect({ status: r.status, body: await body(r) }, `${method} ${path} ${JSON.stringify(h)}`).toEqual(expected);
      }
    }
  });
});

describe('ADR 1242 D8 — the token itself', () => {
  const saved = process.env[ALERTS_TOKEN_ENV];
  afterAll(() => {
    if (saved === undefined) delete process.env[ALERTS_TOKEN_ENV]; else process.env[ALERTS_TOKEN_ENV] = saved;
    loadAlertsToken();
  });

  it('a set but short token stops the boot', () => {
    process.env[ALERTS_TOKEN_ENV] = 'short-token';
    expect(() => loadAlertsToken()).toThrow(/at least 32 characters/);
  });
});

describe('ADR 1242 D8/D7 — the read model and the test alert (units)', () => {
  let storage: Storage;
  beforeEach(async () => {
    storage = await openStorage('memory://');
    __resetInstanceAlertStateForTest();
  });

  it('the body holds catalog names only: no checkId, code, params, observed or detail', async () => {
    const cond = { signal: 'data.drill.overdue', owner: 'data-health', scope: 'install', severity: 'ticket', checkId: 'restore-drill', code: 'drill-overdue', observed: 140, threshold: null };
    await storage.kvSet(ALERT_INSTALL_STATE_KEY, JSON.stringify({
      v: ALERT_STATE_VERSION, slotStartMs: 1_000_000, passAt: 1_000_500, previous: {}, since: {},
      edges: { 'data.drill.overdue': { phase: 'firing', breaches: 2, cleans: 0, cond, firedAt: 1_000_400 } },
    }));
    setInstanceAlertState({
      edges: { 'data.tenant.context-latched': { phase: 'firing', breaches: 1, cleans: 0, firedAt: 2_000_000, cond: { signal: 'data.tenant.context-latched', owner: 'data-health', scope: 'instance', severity: 'page', checkId: 'tenant-context', code: 'latched-off', observed: 1, threshold: null } } },
      since: {},
    });
    const b = await readAlertsBody(storage, { OPENWOP_RECOVERY_TIER: 'small-team' });
    expect(b).toEqual({
      evaluatedAt: new Date(1_000_500).toISOString(),
      slotStartMs: 1_000_000,
      tier: 'small-team',
      alerts: [
        { signal: 'data.drill.overdue', severity: 'ticket', scope: 'install', state: 'firing', since: new Date(1_000_400).toISOString() },
        { signal: 'data.tenant.context-latched', severity: 'page', scope: 'instance', state: 'firing', since: new Date(2_000_000).toISOString() },
      ],
    });
  });

  it('with no pass yet, the body says so rather than inventing a time', async () => {
    expect(await readAlertsBody(storage, {})).toMatchObject({ evaluatedAt: null, slotStartMs: null, alerts: [] });
  });

  it('refuses under the gate marker and when alerts are off, and claims nothing', async () => {
    expect(await sendTestAlerts({ storage, env: { OPENWOP_IN_GATE: '1' } })).toEqual({ emitted: false, reason: 'gate' });
    expect(await sendTestAlerts({ storage, env: { OPENWOP_DATA_ALERTS: 'off' } })).toEqual({ emitted: false, reason: 'off' });
    expect(await storage.kvGet(ALERT_TEST_CLAIM_KEY)).toBeNull();
  });

  it('one test per 5 minutes per install; the gap is measured from the last send', async () => {
    const t0 = 1_700_000_000_000;
    expect(await sendTestAlerts({ storage, env: {}, now: () => t0 })).toMatchObject({ emitted: true, at: new Date(t0).toISOString() });
    expect(await sendTestAlerts({ storage, env: {}, now: () => t0 + 60_000 })).toEqual({ emitted: false, reason: 'too-soon', retryAfterSeconds: 240 });
    expect(await sendTestAlerts({ storage, env: {}, now: () => t0 + ALERT_TEST_MIN_GAP_MS })).toMatchObject({ emitted: true });
  });

  it('two concurrent sends in one window: exactly one is emitted', async () => {
    const now = () => 1_700_000_000_000;
    const rs = await Promise.all([sendTestAlerts({ storage, env: {}, now }), sendTestAlerts({ storage, env: {}, now })]);
    expect(rs.filter((r) => r.emitted)).toHaveLength(1);
  });
});
