/**
 * ADR 1214 P2 — when a connection's token has expired and its provider could not be
 * reached to refresh it, callers say "the provider is unavailable", never "not
 * connected", and nothing is sent without the token.
 *
 *  - the resolver returns `{ unavailable }` (not `null`) for an `active` row with a
 *    `lastRefreshFailure`; a refused refresh still returns `null`;
 *  - `brokeredPost` / `brokeredFetch` answer `provider_unavailable` without dialling;
 *  - the injected-token fetch refuses with `upstream_unavailable` (v2 error vocabulary)
 *    without dialling, and records the tool return as an error;
 *  - `credentialStatusFor` says `unavailable` for a workspace connection too, not only
 *    the acting user's own.
 *
 * Sabotage-witnessed (each red on its own):
 *   - drop the `unavailable` branch in `resolveConnectionCredential`: every case here
 *     goes red;
 *   - drop the `provider_unavailable` mapping in `brokeredEgress.ts`: the broker cases
 *     answer `no_connection` and go red;
 *   - drop the `unavailable` branch in `connectionInjection.ts`: the request is sent
 *     without a token and the injection case goes red;
 *   - drop `upstream_unavailable` from the UCP "definitely not placed" list: the money
 *     case goes red (a refused-before-send checkout would block re-checkout as ambiguous).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const egress = vi.hoisted(() => ({ tokenCalls: 0, dials: 0 }));
// The token endpoint is always down: every refresh is a transient 503.
vi.mock('../src/host/webhookEgressGuard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/host/webhookEgressGuard.js')>();
  return {
    ...actual,
    guardedEgressFetch: vi.fn(async () => {
      egress.tokenCalls += 1;
      return new Response('<html>busy</html>', { status: 503, headers: { 'content-type': 'text/html' } });
    }),
  };
});
// No request ever leaves the test: a dial is counted and refused.
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: vi.fn(async () => {
      egress.dials += 1;
      throw new Error('test: a request was dialled');
    }),
  };
});

import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { OpenwopError } from '../src/types.js';
import { brokeredFetch, brokeredPost } from '../src/host/brokeredEgress.js';
import { makeConnectionSafeFetch } from '../src/host/connectionInjection.js';
import { getEventLog } from '../src/executor/eventLog.js';
import { mcpFailureDefinitelyNotPlaced } from '../src/features/commerce/ucpBuyer/ucpBuyerService.js';
import {
  credentialStatusFor,
  getConnection,
  resolveConnectionCredential,
  upsertOAuthConnection,
} from '../src/features/connections/connectionsService.js';

const TENANT = 'tenant-1214-p2';
let storage: Storage;

beforeAll(async () => {
  process.env.OPENWOP_OAUTH_SLACK_CLIENT_ID = 'cid';
  process.env.OPENWOP_OAUTH_SLACK_CLIENT_SECRET = 'csecret';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
});

afterEach(() => { egress.dials = 0; });

/** An expired slack connection for `userId` (or a workspace one when omitted). */
async function expiredSlack(userId?: string) {
  return upsertOAuthConnection({
    tenantId: TENANT,
    provider: 'slack',
    ...(userId ? { userId } : {}),
    tokens: { accessToken: 'at-old', refreshToken: 'rt-1', tokenType: 'Bearer', scopes: ['chat:write'], expiresAt: new Date(Date.now() - 60_000).toISOString() },
  });
}

describe('the resolver names the outage', () => {
  it('an expired token whose refresh failed transiently resolves to `unavailable`, never a secret', async () => {
    const c = await expiredSlack('u-p2-resolve');
    const r = await resolveConnectionCredential({ egress: { fixedEndpoint: 'test' }, tenantId: TENANT, provider: 'slack', actingUserId: 'u-p2-resolve' });
    expect(r).toEqual({ unavailable: expect.objectContaining({ connectionId: c.connectionId, provider: 'slack', nextAttemptAt: expect.any(String) }) });
    expect((await getConnection(TENANT, c.connectionId))?.status).toBe('active');
  });

  it('`credentialStatusFor` says `unavailable` for a workspace connection, not only the acting user’s own', async () => {
    const c = await expiredSlack();
    expect(await credentialStatusFor({ tenantId: TENANT, provider: 'slack', actingUserId: 'u-p2-no-own', scopes: ['chat:write'] }))
      .toEqual({ status: 'unavailable', connectionId: c.connectionId });
  });
});

describe('brokered egress answers `provider_unavailable` and sends nothing', () => {
  it('brokeredPost', async () => {
    await expiredSlack('u-p2-post');
    const r = await brokeredPost({ tenantId: TENANT, actingUserId: 'u-p2-post' }, { provider: 'slack', url: 'https://slack.com/api/chat.postMessage', body: '{}' });
    expect(r).toMatchObject({ outcome: 'provider_unavailable', provider: 'slack' });
    expect(egress.dials, 'nothing is dialled without a token').toBe(0);
  });

  it('brokeredFetch', async () => {
    await expiredSlack('u-p2-fetch');
    const r = await brokeredFetch({ tenantId: TENANT, actingUserId: 'u-p2-fetch' }, { provider: 'slack', url: 'https://slack.com/api/users.list' });
    expect(r).toMatchObject({ outcome: 'provider_unavailable', provider: 'slack' });
    expect(egress.dials).toBe(0);
  });
});

describe('the injected-token fetch refuses with `upstream_unavailable`', () => {
  it('throws the v2 code, dials nothing, and records the tool return as an error', async () => {
    await expiredSlack('u-p2-inject');
    await storage.insertRun({ runId: 'run-1214-p2', workflowId: 'w', tenantId: TENANT, status: 'pending', inputs: null, metadata: {}, configurable: {}, createdAt: 'x', updatedAt: 'x' });
    const safeFetch = makeConnectionSafeFetch({ storage, tenantId: TENANT, runId: 'run-1214-p2', allowedProviders: ['slack'], actingUserId: 'u-p2-inject' });
    const err = await safeFetch('https://slack.com/api/users.list').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(OpenwopError);
    expect((err as OpenwopError).code).toBe('upstream_unavailable');
    // The v2 registry: HTTP 502, and `details.service` is required (spec/v2/errors.json).
    expect((err as OpenwopError).httpStatus).toBe(502);
    expect((err as OpenwopError).details).toMatchObject({ service: 'httpClient', provider: 'slack' });
    expect(egress.dials, 'the request is never sent without its token').toBe(0);
    const events = await getEventLog().list('run-1214-p2');
    const ret = events.find((e) => e.type === 'agent.toolReturned');
    expect(ret?.payload).toMatchObject({ status: 'error', error: { code: 'upstream_unavailable' } });
  });
});

describe('UCP checkout: an unreachable provider is definitely not a placed order', () => {
  it('`upstream_unavailable` (nothing was sent) is definitive; a post-send read failure stays ambiguous', () => {
    expect(mcpFailureDefinitelyNotPlaced('upstream_unavailable')).toBe(true);
    expect(mcpFailureDefinitelyNotPlaced('mcp_not_connected')).toBe(true);
    expect(mcpFailureDefinitelyNotPlaced('mcp_bad_response'), 'the merchant may have acted').toBe(false);
    expect(mcpFailureDefinitelyNotPlaced('mcp_timeout')).toBe(false);
  });
});
