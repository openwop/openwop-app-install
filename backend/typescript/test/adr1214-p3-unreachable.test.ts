/**
 * ADR 1214 P3 (D4) — Access Hub says "Can't reach <provider>", and "Retry now" makes
 * one real attempt.
 *
 *  - `unreachableOf` is a derived read of `lastRefreshFailure`, never a status: an active
 *    oauth2 row whose access token has expired AND whose last 3+ refreshes failed
 *    transiently. Fewer attempts, an unexpired token or another status show nothing.
 *  - `GET /connections` carries `unreachable` on such a row, and a successful refresh
 *    clears it.
 *  - `POST /connections/:id/test` is the retry: it makes a real attempt during the
 *    backoff, but at most once per `MANUAL_RETRY_FLOOR_MS`, and reports
 *    `providerUnavailable` so the page never says "reconnect".
 *  - The retry shares the route's `authorizeManage` check: another member cannot make
 *    the provider call on someone's personal connection.
 *
 * Sabotage-witnessed (each red on its own):
 *   - `unreachableOf` ignores the attempt count: the "fewer than 3" case goes red;
 *   - the probe drops `manualRetry`: the retry cases make no provider call and go red;
 *   - the probe drops `providerUnavailable`: the response case goes red.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';

const egress = vi.hoisted(() => ({ calls: 0, up: false }));
vi.mock('../src/host/webhookEgressGuard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/host/webhookEgressGuard.js')>();
  return {
    ...actual,
    guardedEgressFetch: vi.fn(async () => {
      egress.calls += 1;
      return egress.up
        ? new Response(JSON.stringify({ access_token: `at-new-${egress.calls}`, refresh_token: 'rt-2', expires_in: 3600, scope: 'chat:write' }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('<html>busy</html>', { status: 503, headers: { 'content-type': 'text/html' } });
    }),
  };
});

import { createApp } from '../src/index.js';
import { createWorkspace, createMember } from '../src/host/accessControlService.js';
import { userIdFor } from '../src/features/users/usersService.js';
import { configureKmsClient, createLocalAesKmsClient, _resetKmsForTesting } from '../src/byok/kmsEncryption.js';
import {
  MANUAL_RETRY_FLOOR_MS,
  UNREACHABLE_AFTER_ATTEMPTS,
  getConnection,
  unreachableOf,
  upsertOAuthConnection,
  type Connection,
} from '../src/features/connections/connectionsService.js';

const C = '/host/openwop-app/connections';
const OWNER = 'oidc:p3-owner';
const OTHER = 'oidc:p3-other';
let server: Server;
let BASE = '';
let WS = '';

async function login(subject: string): Promise<string> {
  const res = await fetch(`${BASE}/host/openwop-app/test/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subject, tenantId: WS, displayName: subject, sharedWorkspace: true }),
  });
  expect(res.status, 'test seam must mint a session').toBeLessThan(300);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function call(path: string, cookie: string, method = 'GET'): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { cookie } });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function listed(cookie: string, connectionId: string): Promise<Record<string, unknown> | undefined> {
  const rows = (await call(C, cookie)).body.connections;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>).find((r) => r.connectionId === connectionId) : undefined;
}

beforeAll(async () => {
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_OAUTH_SLACK_CLIENT_ID = 'cid';
  process.env.OPENWOP_OAUTH_SLACK_CLIENT_SECRET = 'csecret';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
  configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));
  const ws = await createWorkspace({ name: 'ADR 1214 P3 workspace', ownerSubject: 'oidc:p3-ws-owner' });
  WS = ws.orgId ?? ws.tenantId;
  await createMember({ orgId: WS, tenantId: WS, displayName: 'Owner', subject: userIdFor(WS, OWNER), roles: ['editor'] });
  await createMember({ orgId: WS, tenantId: WS, displayName: 'Other', subject: userIdFor(WS, OTHER), roles: ['editor'] });
});

afterEach(() => { egress.up = false; vi.useRealTimers(); });

afterAll(async () => {
  _resetKmsForTesting();
  await new Promise<void>((r) => server.close(() => r()));
});

describe('unreachableOf — the derived read (D4)', () => {
  const NOW = Date.parse('2026-12-09T12:00:00Z');
  const base: Pick<Connection, 'kind' | 'status' | 'expiresAt' | 'lastRefreshFailure'> = {
    kind: 'oauth2', status: 'active', expiresAt: '2026-12-09T11:00:00Z',
    lastRefreshFailure: { at: '2026-12-09T11:58:00Z', attempts: UNREACHABLE_AFTER_ATTEMPTS, reason: 'http_5xx', nextAttemptAt: '2026-12-09T12:06:00Z' },
  };
  it('shows only for an active oauth2 row, token expired, 3+ transient attempts', () => {
    expect(unreachableOf(base, NOW)).toEqual({ lastFailureAt: '2026-12-09T11:58:00Z', attempts: 3, nextAttemptAt: '2026-12-09T12:06:00Z' });
    expect(unreachableOf({ ...base, lastRefreshFailure: { ...base.lastRefreshFailure!, attempts: 2 } }, NOW), 'one or two blips do not show it').toBeUndefined();
    expect(unreachableOf({ ...base, expiresAt: '2026-12-09T13:00:00Z' }, NOW), 'the token still works').toBeUndefined();
    expect(unreachableOf({ ...base, status: 'needs-reconsent' }, NOW)).toBeUndefined();
    expect(unreachableOf({ ...base, kind: 'bearer' }, NOW)).toBeUndefined();
    expect(unreachableOf({ ...base, lastRefreshFailure: undefined }, NOW)).toBeUndefined();
  });
});

describe('Access Hub: the list, the retry and its authority', () => {
  it('three failed retries mark the row unreachable; each reports providerUnavailable; success clears it', async () => {
    const c = await upsertOAuthConnection({
      tenantId: WS, provider: 'slack', userId: userIdFor(WS, OWNER),
      tokens: { accessToken: 'at-old', refreshToken: 'rt-1', tokenType: 'Bearer', scopes: ['chat:write'], expiresAt: new Date(Date.now() - 60_000).toISOString() },
    });
    const owner = await login(OWNER);
    const testPath = `${C}/${encodeURIComponent(c.connectionId)}/test`;
    vi.useFakeTimers({ toFake: ['Date'] });
    let t = Date.now();
    for (let i = 1; i <= UNREACHABLE_AFTER_ATTEMPTS; i++) {
      const before = egress.calls;
      const r = await call(testPath, owner, 'POST');
      expect(r.status).toBe(200);
      expect(r.body, `attempt ${i}`).toEqual({ ok: false, status: 'active', providerUnavailable: true });
      expect(egress.calls, `attempt ${i} must really call the provider, backoff or not`).toBe(before + 1);
      t += MANUAL_RETRY_FLOOR_MS + 1_000;
      vi.setSystemTime(t);
    }
    expect((await listed(owner, c.connectionId))?.unreachable).toMatchObject({ attempts: UNREACHABLE_AFTER_ATTEMPTS, lastFailureAt: expect.any(String) });

    egress.up = true;
    const ok = await call(testPath, owner, 'POST');
    expect(ok.body).toEqual({ ok: true, status: 'active' });
    expect((await listed(owner, c.connectionId))?.unreachable, 'a successful refresh clears it').toBeUndefined();
  });

  it('a second retry inside the floor makes no provider call', async () => {
    const c = await upsertOAuthConnection({
      tenantId: WS, provider: 'slack', userId: userIdFor(WS, OWNER),
      tokens: { accessToken: 'at-old', refreshToken: 'rt-1', tokenType: 'Bearer', scopes: ['chat:write'], expiresAt: new Date(Date.now() - 60_000).toISOString() },
    });
    const owner = await login(OWNER);
    const testPath = `${C}/${encodeURIComponent(c.connectionId)}/test`;
    await call(testPath, owner, 'POST');
    const before = egress.calls;
    await call(testPath, owner, 'POST');
    expect(egress.calls, 'a click loop cannot hammer the provider').toBe(before);
    expect((await getConnection(WS, c.connectionId))?.status).toBe('active');
  });

  it('another member cannot retry (and so cannot make the provider call) on a personal connection', async () => {
    const c = await upsertOAuthConnection({
      tenantId: WS, provider: 'slack', userId: userIdFor(WS, OWNER),
      tokens: { accessToken: 'at-old', refreshToken: 'rt-1', tokenType: 'Bearer', scopes: ['chat:write'], expiresAt: new Date(Date.now() - 60_000).toISOString() },
    });
    const other = await login(OTHER);
    const before = egress.calls;
    const r = await call(`${C}/${encodeURIComponent(c.connectionId)}/test`, other, 'POST');
    expect([403, 404]).toContain(r.status);
    expect(egress.calls).toBe(before);
  });
});
