/**
 * ADR 1204 — a Meta sign-in stores a long-lived token, only the permissions the
 * person granted, and the real expiry; a Business app signs in by login config.
 *
 * Red when: the long-lived exchange is skipped (a ~1 h token is stored), the
 * requested scopes are recorded instead of the granted ones, the data-access
 * window is ignored, the app secret rides a URL, a failed exchange or grants read
 * still stores a connection, or `config_id` is not sent when one is configured.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as undici from 'undici';

vi.mock('undici', async (orig) => {
  const actual = await orig<typeof import('undici')>();
  return { ...actual, fetch: vi.fn(actual.fetch) };
});
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureSecretResolver } from '../src/byok/secretResolver.js';
import { beginAuthorization, exchangeCodeForTokens } from '../src/features/connections/oauthFlow.js';
import { registerProvider } from '../src/features/connections/providerRegistry.js';
import { ADS_API_VERSIONS } from '../src/host/adsWire.js';
import { __resetOAuthClientStore, setHostOAuthClient, validLoginConfigId } from '../src/features/connections/oauthClientStore.js';

const GRAPH = `https://graph.facebook.com/${ADS_API_VERSIONS.meta.version}`;
const TOKEN = `${GRAPH}/oauth/access_token`;
const NOW_S = Math.floor(Date.now() / 1000);

type Call = { url: string; method: string; body: string; auth: string };
let calls: Call[] = [];
type Route = (c: Call) => { status: number; body: unknown } | undefined;

function serve(route: Route): void {
  vi.mocked(undici.fetch).mockImplementation((async (input: unknown, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => {
    const c: Call = { url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : '', auth: init?.headers?.authorization ?? '' };
    calls.push(c);
    const r = route(c) ?? { status: 404, body: { error: { message: 'unrouted' } } };
    return new undici.Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof undici.fetch);
}

/** The happy path, with knobs. */
const meta = (over: { exchange?: number; perms?: number; debug?: 'ok' | 'down' | 'invalid' } = {}): Route => (c) => {
  const form = new URLSearchParams(c.body);
  if (c.url === TOKEN && form.get('grant_type') === 'authorization_code') return { status: 200, body: { access_token: 'SHORT-TOK', token_type: 'bearer', expires_in: 5400 } };
  if (c.url === TOKEN && form.get('grant_type') === 'fb_exchange_token') {
    return over.exchange ? { status: over.exchange, body: { error: { code: 190 } } } : { status: 200, body: { access_token: 'LONG-TOK', token_type: 'bearer', expires_in: 60 * 86400 } };
  }
  if (c.url === `${GRAPH}/me/permissions`) {
    return over.perms ? { status: over.perms, body: { error: { code: 100 } } } : {
      status: 200,
      body: { data: [{ permission: 'pages_show_list', status: 'granted' }, { permission: 'pages_manage_posts', status: 'declined' }, { permission: 'ads_read', status: 'granted' }, { permission: 'public_profile', status: 'granted' }] },
    };
  }
  if (c.url.startsWith(`${GRAPH}/debug_token?`)) {
    if (over.debug === 'down') return { status: 500, body: {} };
    return { status: 200, body: { data: { is_valid: over.debug !== 'invalid', user_id: '4242', expires_at: NOW_S + 60 * 86400, data_access_expires_at: NOW_S + 20 * 86400 } } };
  }
  return undefined;
};

const exchange = () => exchangeCodeForTokens({ provider: 'meta-ads', code: 'c', codeVerifier: 'v', scopes: ['ads_read', 'pages_manage_posts', 'pages_show_list'], reqOrigin: 'https://host.example' });

beforeAll(async () => {
  const storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  configureSecretResolver({ storage, dataDir: mkdtempSync(join(tmpdir(), 'openwop-adr1204-')) });
  process.env.OPENWOP_OAUTH_META_ADS_CLIENT_ID = '111222333';
  process.env.OPENWOP_OAUTH_META_ADS_CLIENT_SECRET = 'APP-SECRET';
  registerProvider({
    id: 'meta-ads', label: 'Meta Ads', kind: 'oauth2', authFlow: 'pkce', reach: 'openapi', refreshable: true, consumerNodes: [], apiHosts: ['facebook.com'],
    scopes: { read: [{ key: 'ads.read', label: 'r', scopes: ['ads_read'] }], write: [{ key: 'social.publish', label: 'w', scopes: ['pages_manage_posts', 'pages_show_list'] }] },
    defaultScopes: ['ads_read'],
    endpoints: { authorize: `https://www.facebook.com/${ADS_API_VERSIONS.meta.version}/dialog/oauth`, token: TOKEN },
  });
});
afterAll(async () => {
  delete process.env.OPENWOP_OAUTH_META_ADS_CLIENT_ID;
  delete process.env.OPENWOP_OAUTH_META_ADS_CLIENT_SECRET;
  await __resetOAuthClientStore();
});
afterEach(() => { vi.mocked(undici.fetch).mockReset(); calls = []; });

describe('ADR 1204 — Meta sign-in', () => {
  it('stores a long-lived token with only the granted permissions and the earlier expiry', async () => {
    serve(meta());
    const m = await exchange();
    expect(m.accessToken).toBe('LONG-TOK');
    expect(m.scopes).toEqual(['ads_read', 'pages_show_list', 'public_profile']); // declined pages_manage_posts is NOT recorded
    expect(m.refreshToken).toBeUndefined();
    expect(m.externalSubject).toBe('4242');
    // The 20-day data-access window ends before the 60-day token.
    expect(Math.abs(new Date(m.expiresAt!).getTime() - (NOW_S + 20 * 86400) * 1000)).toBeLessThan(5_000);
    // The app secret travels in a POST body, never a URL; debug_token uses the app token.
    const ex = calls.find((c) => new URLSearchParams(c.body).get('grant_type') === 'fb_exchange_token')!;
    expect(ex.method).toBe('POST');
    expect(new URLSearchParams(ex.body).get('fb_exchange_token')).toBe('SHORT-TOK');
    expect(calls.every((c) => !c.url.includes('APP-SECRET'))).toBe(true);
    expect(calls.find((c) => c.url.includes('/debug_token'))!.auth).toBe('Bearer 111222333|APP-SECRET');
    expect(calls.find((c) => c.url.endsWith('/me/permissions'))!.auth).toBe('Bearer LONG-TOK');
  });

  it('fails the sign-in when the token cannot be made long-lived, or the grants cannot be read', async () => {
    serve(meta({ exchange: 400 }));
    await expect(exchange()).rejects.toMatchObject({ code: 'token_exchange_failed' });
    serve(meta({ perms: 400 }));
    await expect(exchange()).rejects.toMatchObject({ code: 'token_exchange_failed' });
    serve(meta({ debug: 'invalid' }));
    await expect(exchange()).rejects.toMatchObject({ code: 'token_exchange_failed' });
  });

  it('an unreachable debug_token keeps the token’s own expiry', async () => {
    serve(meta({ debug: 'down' }));
    const m = await exchange();
    expect(m.accessToken).toBe('LONG-TOK');
    expect(Math.abs(new Date(m.expiresAt!).getTime() - (Date.now() + 60 * 86400 * 1000))).toBeLessThan(5_000);
  });

  it('asks by scope with no login config, and by config_id when one is set; never for offline access', async () => {
    const url = async (includeWrite: boolean) => new URL((await beginAuthorization({ provider: 'meta-ads', tenantId: 't', userId: 'u', reqOrigin: 'https://host.example', includeWrite })).authorizeUrl).searchParams;
    const plain = await url(false);
    expect(plain.get('scope')).toBe('ads_read');
    expect(plain.get('config_id')).toBeNull();
    expect(plain.get('access_type')).toBeNull();
    expect(plain.get('prompt')).toBeNull();

    await setHostOAuthClient({ provider: 'meta-ads', clientId: '111222333', clientSecret: 'APP-SECRET', loginConfig: { read: '5550001', write: '5550002' } });
    const read = await url(false);
    const write = await url(true);
    expect(read.get('config_id')).toBe('5550001');
    expect(write.get('config_id')).toBe('5550002');
    expect(read.get('scope')).toBeNull();
    expect(write.get('scope')).toBeNull();
  });

  it('a login config id is numeric', () => {
    expect(validLoginConfigId('5550001')).toBe(true);
    for (const bad of ['', 'abc', '55 5', '5'.repeat(33), 5550001, null]) expect(validLoginConfigId(bad)).toBe(false);
  });
});
