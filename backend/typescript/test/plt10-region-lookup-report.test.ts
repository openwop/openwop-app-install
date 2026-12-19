/**
 * unique-kill: backend/typescript/src/features/consent/visitorRegion.ts — region lookup reported as on when no country header is configured, or off when it is
 *
 * Campaign Studio PLT-10 — the consent settings read says whether this server is
 * told a visitor's country.
 *
 * Decision (user, 2026-12-18): the region lookup stays OFF, so every visitor is
 * asked. That is the strict state; the settings page must be able to say so
 * rather than show a region list that reads as if it were being applied.
 *
 * Sabotages (each run, each red): `regionLookup` always 'on' reds 1; always 'off'
 * reds 2; a blank header name counted as configured reds 3.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { regionLookupConfigured } from '../src/features/consent/visitorRegion.js';

let BASE: string;
let server: http.Server;
let cookie = '';
let orgId = '';

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const h = res.headers as { getSetCookie?: () => string[] };
  for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}
const policy = () => call('GET', `/host/openwop-app/consent/orgs/${orgId}/policy`);

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_GEO_COUNTRY_HEADER;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'consent']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  expect((await call('POST', '/host/openwop-app/test/login', { email: `plt10-${Date.now()}@acme.test`, tenantId: 'plt10-t' })).status).toBe(201);
  const org = await call('POST', '/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  orgId = String(org.body.orgId);
});
afterAll(async () => { delete process.env.OPENWOP_GEO_COUNTRY_HEADER; await new Promise<void>((res) => server.close(() => res())); });

describe('PLT-10 — the policy read reports the region lookup', () => {
  it('1. with no country header named (the default), it says off', async () => {
    const r = await policy();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.regionLookup).toBe('off');
    expect(r.body.policy).toBeTruthy();
  });

  it('2. with a country header named, it says on', async () => {
    process.env.OPENWOP_GEO_COUNTRY_HEADER = 'X-Test-Country';
    try { expect((await policy()).body.regionLookup).toBe('on'); }
    finally { delete process.env.OPENWOP_GEO_COUNTRY_HEADER; }
  });

  it('3. a blank header name is not a configured lookup', () => {
    process.env.OPENWOP_GEO_COUNTRY_HEADER = '   ';
    try { expect(regionLookupConfigured()).toBe(false); }
    finally { delete process.env.OPENWOP_GEO_COUNTRY_HEADER; }
    expect(regionLookupConfigured()).toBe(false);
  });
});
