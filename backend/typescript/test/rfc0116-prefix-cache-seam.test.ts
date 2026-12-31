/**
 * RFC 0116 — prompt-prefix cache seam (the live witness driver). Boots the app
 * with the seam enabled and drives the §witness scenario over HTTP: tenant A
 * primes → A hits → tenant B (SAME cachePrefixId) structurally misses. Also
 * asserts the key-gated advert appears when the seam env is on.
 *
 * State note: the seam's `_prefixCacheProbeSeen` (routes/testSeam.ts) is
 * module-level, and case 1 needs ('tenant-A','shared') unprimed. Case 2 is
 * refused before assembly, so no case order can prime it (shuffle-safe).
 * What breaks it: dropping `tenant=` from the scope marker or the scope itself
 * (probes 8fw2g1-seam-marker-notenant / -unscoped), or accepting a body without
 * `cachePrefixId` (8fw2g1-seam-400).
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';

let server: http.Server;
let BASE: string;
const TOKEN = 'dev-token';
const ENV_KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_TEST_SEAM_ENABLED'] as const;
const prevEnv = new Map<string, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  for (const [k, v] of prevEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function jf<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) } });
  return { status: res.status, body: (await res.json().catch(() => undefined)) as T };
}
const probe = (tenant: string, cachePrefixId: string) =>
  jf<{ cacheReadTokens: number; cacheWriteTokens: number; inputTokens: number; outputTokens: number }>(
    '/host/sample/aiProviders/prefix-cache-probe',
    { method: 'POST', body: JSON.stringify({ tenant, cachePrefixId }) },
  );

// ADR 0812 P3c-0 — the `aiProviders.promptPrefixCache` advert block is deleted: the facet exists only
// in the retired v1 document (the v2 `aiProviders` record carries none); the seam witness remains.

describe('RFC 0116 — prefix-cache-probe seam witness (two tenants over HTTP)', () => {
  it('A primes → A hits → B (same cachePrefixId) structurally misses; outcome-invariant', async () => {
    const a1 = await probe('tenant-A', 'shared');
    expect(a1.status).toBe(200);
    expect(a1.body.cacheReadTokens).toBe(0); // prime
    expect(a1.body.cacheWriteTokens).toBeGreaterThan(0);

    const a2 = await probe('tenant-A', 'shared');
    expect(a2.body.cacheReadTokens).toBeGreaterThan(0); // hit
    expect(a2.body, 'prefix reuse is a billed call, not a response-cache hit').not.toHaveProperty('cacheHit');

    const b1 = await probe('tenant-B', 'shared'); // SAME cachePrefixId, different tenant
    expect(b1.body.cacheReadTokens).toBe(0); // cross-tenant structural MISS (the MUST)

    // Outcome-invariance: cachePrefixId is a cost hint only. These two values are
    // the seam's own constants (INPUT/OUTPUT in routes/testSeam.ts); they are kept
    // because they ARE the seam's wire claim to the conformance scenario.
    expect(a2.body.inputTokens).toBe(b1.body.inputTokens);
    expect(a2.body.outputTokens).toBe(b1.body.outputTokens);
  });

  it('rejects a malformed probe (400)', async () => {
    const res = await jf<{ error: string; message: string }>('/host/sample/aiProviders/prefix-cache-probe', { method: 'POST', body: JSON.stringify({ tenant: 'x' }) });
    expect(res.status).toBe(400);
    // The host's non-spec error codes are vendor-prefixed on the way out.
    expect(res.body).toEqual({ error: 'openwop-app.invalid_argument', message: 'tenant + cachePrefixId required' });
  });
});
