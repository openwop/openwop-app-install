/**
 * ADR 1214 P1 — a refresh the provider could not answer is retried, not a reconnect.
 *
 *  - D1: every outcome of the token request is classified `transient` or
 *    `permanent` (the table below). The egress guard's own refusals are permanent.
 *  - D2: a transient failure leaves the row `active`, records `lastRefreshFailure`,
 *    and hands back the stored token while it still works; a permanent one flips
 *    the row to `needs-reconsent` as before. `credentialStatusFor` says
 *    `unavailable`, not `expired`, for an active row whose refresh failed.
 *  - D3: while the backoff runs, nothing calls the provider, and the daemon's
 *    due-list skips the row. A success clears the record.
 *  - D6: `OPENWOP_OAUTH_REFRESH_RETRY=off` restores the old behaviour.
 *
 * Sabotage-witnessed (each red on its own):
 *   - classify every failure permanent: the transient table rows and every D2/D3
 *     case go red;
 *   - classify every failure transient: the permanent table rows and the
 *     invalid_grant case go red;
 *   - drop the backoff gate in `liveSecretFor`: the "no provider call" case goes red.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

type Next = () => Response | Promise<Response>;
const egress = vi.hoisted(() => ({ calls: 0, next: null as null | (() => unknown) }));
vi.mock('../src/host/webhookEgressGuard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/host/webhookEgressGuard.js')>();
  return {
    ...actual,
    guardedEgressFetch: vi.fn(async () => {
      egress.calls += 1;
      if (!egress.next) throw new Error('test: no token-endpoint response queued');
      return (egress.next as Next)();
    }),
  };
});

import { createApp } from '../src/index.js';
import { WebhookEgressDeniedError } from '../src/host/webhookEgressGuard.js';
import { refreshAccessToken, isTransientTokenError } from '../src/features/connections/oauthFlow.js';
import {
  credentialStatusFor,
  getConnection,
  listExpiringOAuthConnections,
  refreshBackoffMs,
  resolveConnectionCredential,
  upsertOAuthConnection,
} from '../src/features/connections/connectionsService.js';
import { credentialFixSteps } from '../src/features/assistant/actionExecution.js';

const TENANT = 'default';
const FIXED = { fixedEndpoint: 'test: selection only' } as const;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const html = (status: number): Response => new Response('<html>busy</html>', { status, headers: { 'content-type': 'text/html' } });
const fetchFailed = (cause: Error): TypeError => new TypeError('fetch failed', { cause });
const timeout = (): Error => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const ok = (): Response => json(200, { access_token: `at-new-${egress.calls}`, refresh_token: 'rt-2', expires_in: 3600, scope: 'chat:write' });

function respond(fn: () => Response): void { egress.next = fn; }
function fail(fn: () => Error): void { egress.next = () => { throw fn(); }; }

beforeAll(async () => {
  process.env.OPENWOP_OAUTH_SLACK_CLIENT_ID = 'cid';
  process.env.OPENWOP_OAUTH_SLACK_CLIENT_SECRET = 'csecret';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
});

afterEach(() => {
  egress.next = null;
  delete process.env.OPENWOP_OAUTH_REFRESH_RETRY;
  vi.useRealTimers();
});

/** A slack connection for `userId` whose access token expires `inMs` from now. */
async function connect(userId: string, inMs: number) {
  return upsertOAuthConnection({
    tenantId: TENANT,
    provider: 'slack',
    userId,
    tokens: { accessToken: 'at-old', refreshToken: 'rt-1', tokenType: 'Bearer', scopes: ['chat:write'], expiresAt: new Date(Date.now() + inMs).toISOString() },
  });
}
const resolve = (userId: string) => resolveConnectionCredential({ egress: FIXED, tenantId: TENANT, provider: 'slack', actingUserId: userId });
const secretOf = (r: Awaited<ReturnType<typeof resolve>>): string | undefined => (r && 'secret' in r ? r.secret : undefined);

describe('D1 — each token-request outcome is classified', () => {
  const rows: Array<{ name: string; arm: () => void; transient: boolean; reason?: string; oauthError?: string }> = [
    { name: 'network failure (connection reset)', arm: () => fail(() => fetchFailed(new Error('ECONNRESET'))), transient: true, reason: 'network' },
    { name: 'timeout', arm: () => fail(timeout), transient: true, reason: 'timeout' },
    { name: 'HTTP 503 with an HTML page', arm: () => respond(() => html(503)), transient: true, reason: 'http_5xx' },
    { name: 'HTTP 502 with a JSON body and no error', arm: () => respond(() => json(502, {})), transient: true, reason: 'http_5xx' },
    { name: 'HTTP 429', arm: () => respond(() => json(429, {})), transient: true, reason: 'http_429' },
    { name: 'error=temporarily_unavailable', arm: () => respond(() => json(503, { error: 'temporarily_unavailable' })), transient: true, reason: 'provider_unavailable' },
    { name: 'error=server_error on a 400', arm: () => respond(() => json(400, { error: 'server_error' })), transient: true, reason: 'provider_unavailable' },
    { name: 'error=invalid_grant', arm: () => respond(() => json(400, { error: 'invalid_grant' })), transient: false, oauthError: 'invalid_grant' },
    { name: 'error=invalid_client on a 401', arm: () => respond(() => json(401, { error: 'invalid_client' })), transient: false, oauthError: 'invalid_client' },
    { name: 'a named refusal on a 503 (the name wins)', arm: () => respond(() => json(503, { error: 'invalid_grant' })), transient: false, oauthError: 'invalid_grant' },
    { name: 'Slack 200 with ok:false', arm: () => respond(() => json(200, { ok: false, error: 'invalid_refresh_token' })), transient: false, oauthError: 'other' },
    { name: 'HTTP 400 with an HTML page', arm: () => respond(() => html(400)), transient: false },
    { name: 'HTTP 200 with an HTML page', arm: () => respond(() => html(200)), transient: false },
    { name: 'the egress guard denies a private address', arm: () => fail(() => fetchFailed(new WebhookEgressDeniedError('10.0.0.1', '10.0.0.1'))), transient: false },
    { name: 'the egress guard refuses a non-https endpoint', arm: () => fail(() => new Error('guardedEgressFetch: endpoint must be https')), transient: false },
    { name: 'the token endpoint redirects', arm: () => fail(() => fetchFailed(new Error('unexpected redirect'))), transient: false },
  ];
  for (const row of rows) {
    it(`${row.name} → ${row.transient ? 'transient' : 'permanent'}`, async () => {
      row.arm();
      const err = await refreshAccessToken({ provider: 'slack', refreshToken: 'rt-1', scopes: ['chat:write'] }).then(() => null, (e: unknown) => e);
      expect(err, 'the request must fail').not.toBeNull();
      expect((err as { code?: string }).code, 'the thrown code is unchanged').toBe('token_exchange_failed');
      expect(isTransientTokenError(err)).toBe(row.transient);
      expect((err as { reason?: string }).reason).toBe(row.reason);
      expect((err as { oauthError?: string }).oauthError).toBe(row.oauthError);
    });
  }
});

describe('D2/D3 — a transient failure keeps the connection', () => {
  it('a still-valid token is handed back, the row stays active and the failure is recorded', async () => {
    // Inside the 60 s refresh skew: due for a refresh, still usable.
    const c = await connect('u-1214-valid', 30_000);
    fail(() => fetchFailed(new Error('ECONNRESET')));
    expect(secretOf(await resolve('u-1214-valid'))).toBe('at-old');
    const row = await getConnection(TENANT, c.connectionId);
    expect(row?.status).toBe('active');
    expect(row?.lastRefreshFailure).toMatchObject({ attempts: 1, reason: 'network' });
  });

  // ADR 1214 P2 — this case used to expect `null`; the resolver now names the outage
  // (`{ unavailable }`) so callers can stop reporting "not connected". Same row state.
  it('an expired token resolves to `unavailable`, the row stays active and the status is `unavailable`', async () => {
    const c = await connect('u-1214-expired', -60_000);
    respond(() => html(503));
    expect(await resolve('u-1214-expired')).toEqual({ unavailable: expect.objectContaining({ connectionId: c.connectionId, provider: 'slack' }) });
    expect((await getConnection(TENANT, c.connectionId))?.status).toBe('active');
    expect(await credentialStatusFor({ tenantId: TENANT, provider: 'slack', actingUserId: 'u-1214-expired', scopes: ['chat:write'] }))
      .toEqual({ status: 'unavailable', connectionId: c.connectionId });
    expect(credentialFixSteps('email.send', 'unavailable')).toContain('does not need reconnecting');
  });

  it('while the backoff runs, nothing calls the provider and the daemon skips the row', async () => {
    const c = await connect('u-1214-backoff', -60_000);
    respond(() => html(503));
    await resolve('u-1214-backoff');
    const callsAfterFirst = egress.calls;
    await resolve('u-1214-backoff');
    await resolve('u-1214-backoff');
    expect(egress.calls, 'a resolve inside the backoff must not call the token endpoint').toBe(callsAfterFirst);
    const row = await getConnection(TENANT, c.connectionId);
    const next = new Date(row!.lastRefreshFailure!.nextAttemptAt).getTime();
    const due = (now: number) => listExpiringOAuthConnections(5 * 60_000, now).then((rows) => rows.some((r) => r.connectionId === c.connectionId));
    expect(await due(next - 1)).toBe(false);
    expect(await due(next + 1)).toBe(true);
  });

  it('once the backoff is over, a success clears the record; a second failure counts up', async () => {
    const c = await connect('u-1214-recover', -60_000);
    respond(() => html(503));
    await resolve('u-1214-recover');
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = await getConnection(TENANT, c.connectionId);
    vi.setSystemTime(new Date(first!.lastRefreshFailure!.nextAttemptAt).getTime() + 1);
    await resolve('u-1214-recover');
    expect((await getConnection(TENANT, c.connectionId))?.lastRefreshFailure?.attempts).toBe(2);
    const second = await getConnection(TENANT, c.connectionId);
    vi.setSystemTime(new Date(second!.lastRefreshFailure!.nextAttemptAt).getTime() + 1);
    respond(ok);
    expect(secretOf(await resolve('u-1214-recover'))).toMatch(/^at-new-/);
    const row = await getConnection(TENANT, c.connectionId);
    expect(row?.status).toBe('active');
    expect(row?.lastRefreshFailure, 'a successful refresh ends the episode').toBeUndefined();
  });

  it('a refusal still asks for a reconnect, even after transient failures', async () => {
    const c = await connect('u-1214-refused', -60_000);
    respond(() => html(503));
    await resolve('u-1214-refused');
    vi.useFakeTimers({ toFake: ['Date'] });
    const row = await getConnection(TENANT, c.connectionId);
    vi.setSystemTime(new Date(row!.lastRefreshFailure!.nextAttemptAt).getTime() + 1);
    respond(() => json(400, { error: 'invalid_grant' }));
    expect(await resolve('u-1214-refused')).toBeNull();
    expect((await getConnection(TENANT, c.connectionId))?.status).toBe('needs-reconsent');
  });
});

describe('D6 — the off-switch', () => {
  it('OPENWOP_OAUTH_REFRESH_RETRY=off flips the row on a transient failure, as before ADR 1214', async () => {
    process.env.OPENWOP_OAUTH_REFRESH_RETRY = 'off';
    const c = await connect('u-1214-off', -60_000);
    respond(() => html(503));
    expect(await resolve('u-1214-off')).toBeNull();
    const row = await getConnection(TENANT, c.connectionId);
    expect(row?.status).toBe('needs-reconsent');
    expect(row?.lastRefreshFailure).toBeUndefined();
  });
});

describe('D3 — the backoff schedule', () => {
  it('doubles from 60 s, caps at 30 min, and jitters within [base/2, base]', () => {
    const lo = () => 0;
    const hi = () => 1;
    expect([1, 2, 3, 4, 5].map((n) => refreshBackoffMs(n, hi))).toEqual([60_000, 120_000, 240_000, 480_000, 960_000]);
    expect(refreshBackoffMs(6, hi)).toBe(30 * 60_000);
    expect(refreshBackoffMs(40, hi)).toBe(30 * 60_000);
    expect(refreshBackoffMs(1, lo)).toBe(30_000);
    expect(refreshBackoffMs(6, lo)).toBe(15 * 60_000);
  });
});
